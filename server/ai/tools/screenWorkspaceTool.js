import { tool, generateText } from 'ai';
import { z } from 'zod';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { execFile as nodeExecFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { screen as nutScreen, FileType as NutFileType } from '@nut-tree/nut-js';
import { buildToolResult, openWithWindowsShell } from '../utils/windowsShell.js';
import { SYSTEM_APPS, PROCESS_IMAGE_MAP } from './appLauncherTool.js';
import { getDesktopAndDownloadDirs } from './officeFileTools.js';
import { normalizeLookupText } from '../memoryStore.js';
import { buildCloudLadder } from '../llmClient.js';
import { env } from '../../config/env.js';

let execFileImpl = nodeExecFile;
export function setExecForTests(fn) {
  execFileImpl = typeof fn === 'function' ? fn : nodeExecFile;
}
export function resetExecForTests() {
  execFileImpl = nodeExecFile;
}

let screenSocketEmitter = null;
export function setScreenSocketEmitter(fn) {
  screenSocketEmitter = typeof fn === 'function' ? fn : null;
}

function emitScreenshotEvent(payload) {
  if (typeof screenSocketEmitter === 'function') {
    try {
      screenSocketEmitter(payload);
      return true;
    } catch (err) {
      console.warn('[screen_workspace] Failed to emit zaza:screenshot:', err.message);
    }
  }
  return false;
}

function runPowerShell(script, timeoutMs = 10000) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (err, stdout = '', stderr = '') => {
      if (settled) return;
      settled = true;
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    };
    try {
      const child = execFileImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout, stderr) => finish(err, stdout, stderr)
      );
      if (child && typeof child.on === 'function') {
        child.on('error', (err) => finish(err));
      }
    } catch (err) {
      finish(err);
    }
  });
}

const SCREENSHOT_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

export function getScreenshotsDir() {
  const desktopDir = getDesktopAndDownloadDirs('desktop')[0] || path.join(os.homedir(), 'Desktop');
  const screenshotsDir = path.join(desktopDir, 'Zaza Screenshots');
  fs.mkdirSync(screenshotsDir, { recursive: true });
  return screenshotsDir;
}

function formatScreenshotFilename(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const hh = pad(date.getHours());
  const min = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `zaza-${yyyy}-${mm}-${dd}_${hh}-${min}-${ss}.jpg`;
}

function listSavedScreenshots(screenshotsDir = getScreenshotsDir()) {
  if (!fs.existsSync(screenshotsDir)) return [];
  const entries = fs.readdirSync(screenshotsDir, { withFileTypes: true });
  const files = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!SCREENSHOT_IMAGE_EXTS.has(ext)) continue;
    const filePath = path.join(screenshotsDir, ent.name);
    try {
      const stat = fs.statSync(filePath);
      files.push({ fileName: ent.name, filePath, mtimeMs: stat.mtimeMs, sizeBytes: stat.size });
    } catch {
      // ignore unreadable file
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

async function handleTakeScreenshot(quality = 72) {
  const clampedQuality = Math.max(40, Math.min(95, Math.round(Number(quality) || 72)));
  const screenshotsDir = getScreenshotsDir();
  let fileName = formatScreenshotFilename();
  let filePath = path.join(screenshotsDir, fileName);
  if (fs.existsSync(filePath)) {
    const ext = path.extname(fileName);
    const base = path.basename(fileName, ext);
    fileName = `${base}-${Date.now() % 1000}${ext}`;
    filePath = path.join(screenshotsDir, fileName);
  }

  let width = 0;
  let height = 0;
  let sizeBytes = 0;
  let base64 = '';
  let nutError = null;

  // Prefer native @nut-tree/nut-js capture in live runs to avoid PowerShell AMSI blocks.
  if (execFileImpl === nodeExecFile) {
    try {
      const baseName = path.basename(fileName, path.extname(fileName));
      const capturedPath = await nutScreen.capture(baseName, NutFileType.JPG, screenshotsDir);
      const resolvedPath = capturedPath ? path.resolve(capturedPath) : filePath;
      if (resolvedPath !== filePath && fs.existsSync(resolvedPath)) {
        fs.renameSync(resolvedPath, filePath);
      }
      if (fs.existsSync(filePath)) {
        const buf = fs.readFileSync(filePath);
        if (buf.length > 0) {
          sizeBytes = buf.length;
          base64 = buf.toString('base64');
          try {
            width = await nutScreen.width();
            height = await nutScreen.height();
          } catch {
            // dimensions are optional metadata
          }
        }
      }
    } catch (err) {
      nutError = err;
    }
  }

  if (!base64) {
    const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
try {
  $g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
  $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
  $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${clampedQuality})
  $ms = New-Object System.IO.MemoryStream
  try {
    if ($codec -ne $null) {
      $bmp.Save($ms, $codec, $encParams)
    }
    if ($ms.Length -eq 0) {
      $ms.SetLength(0)
      $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Jpeg)
    }
    $bytes = $ms.ToArray()
    $b64 = [Convert]::ToBase64String($bytes)
    $out = [PSCustomObject]@{
      width = $bounds.Width
      height = $bounds.Height
      sizeBytes = $bytes.Length
      base64 = $b64
    } | ConvertTo-Json -Compress
    Write-Output $out
  } finally {
    $ms.Dispose()
  }
} finally {
  $g.Dispose()
  $bmp.Dispose()
}
`;

    const { err, stdout, stderr } = await runPowerShell(psScript, 20000);
    const shortReason = [nutError?.message, stderr.trim(), err?.message].filter(Boolean).join(' | ').slice(0, 300);
    if (err || !stdout.trim()) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'take_screenshot',
        message: 'تعذر التقاط لقطة الشاشة حالياً.',
        error: {
          code: 'SCREENSHOT_FAILED',
          reason: shortReason || 'لم يتم استلام بيانات الصورة من النظام.',
          recoveryHint: 'تأكد من أن جلسة سطح المكتب غير مقفلة وحاول مرة أخرى.',
        },
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(stdout.trim());
    } catch (parseErr) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'take_screenshot',
        message: 'تعذر قراءة بيانات لقطة الشاشة.',
        error: {
          code: 'SCREENSHOT_PARSE_FAILED',
          reason: [parseErr.message, shortReason].filter(Boolean).join(' | ').slice(0, 300),
        },
      });
    }

    if (!parsed?.base64) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'take_screenshot',
        message: 'تعذر ضغط لقطة الشاشة.',
        error: {
          code: 'SCREENSHOT_EMPTY',
          reason: shortReason || 'بيانات الصورة فارغة.',
        },
      });
    }

    base64 = parsed.base64;
    width = parsed.width || 0;
    height = parsed.height || 0;
    sizeBytes = Number(parsed.sizeBytes) || Math.round((base64.length * 3) / 4);
    fs.writeFileSync(filePath, Buffer.from(base64, 'base64'));
  }

  const dataUrl = `data:image/jpeg;base64,${base64}`;
  const emitted = emitScreenshotEvent({
    id: `shot_${Date.now()}`,
    fileName,
    filePath,
    dataUrl,
    mimeType: 'image/jpeg',
    width,
    height,
    sizeBytes,
    capturedAt: new Date().toISOString(),
  });

  // Return compact metadata ONLY to LLM (never return huge Base64 string to LLM context)
  return buildToolResult({
    success: true,
    verified: emitted,
    state: 'completed',
    action: 'take_screenshot',
    fileName,
    filePath,
    width,
    height,
    sizeKB: Math.max(1, Math.round(sizeBytes / 1024)),
    emittedToUi: emitted,
    message: emitted
      ? `تم التقاط لقطة الشاشة وحفظها في "${fileName}" وإرسالها للواجهة.`
      : `تم التقاط لقطة الشاشة وحفظها في "${fileName}" لكن تعذر إرسالها للواجهة.`,
  });
}

async function handleOpenScreenshot({ fileName, index } = {}) {
  const screenshotsDir = getScreenshotsDir();
  const files = listSavedScreenshots(screenshotsDir);
  if (files.length === 0) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'not_found',
      action: 'open_screenshot',
      errorCode: 'NO_SCREENSHOTS_FOUND',
      message: 'مفيش أي لقطات شاشة محفوظة في فولدر Zaza Screenshots حالياً.',
      error: {
        code: 'NO_SCREENSHOTS_FOUND',
        reason: `No screenshot images found in ${screenshotsDir}.`,
        recoveryHint: 'التقط لقطة شاشة أولاً ثم اطلب فتحها.',
      },
    });
  }

  let target = files[0];
  const requestedName = String(fileName || '').trim().toLowerCase();
  if (requestedName) {
    const matched =
      files.find((f) => f.fileName.toLowerCase() === requestedName) ||
      files.find((f) => f.fileName.toLowerCase().includes(requestedName));
    if (!matched) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'not_found',
        action: 'open_screenshot',
        errorCode: 'NO_SCREENSHOTS_FOUND',
        message: `ملقتش سكرين شوت باسم "${fileName}" في فولدر Zaza Screenshots.`,
        error: {
          code: 'NO_SCREENSHOTS_FOUND',
          reason: `Screenshot "${fileName}" not found in ${screenshotsDir}.`,
        },
      });
    }
    target = matched;
  } else if (Number.isInteger(index) && index >= 1) {
    const idx = Math.min(index - 1, files.length - 1);
    target = files[idx];
  }

  const openRes = await openWithWindowsShell(target.filePath);
  if (!openRes.success) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'open_screenshot',
      fileName: target.fileName,
      filePath: target.filePath,
      message: `تعذر فتح لقطة الشاشة "${target.fileName}".`,
      error: openRes.error || { code: 'OPEN_SCREENSHOT_FAILED', reason: 'Failed to open screenshot.' },
    });
  }

  return buildToolResult({
    success: true,
    verified: true,
    state: 'completed',
    action: 'open_screenshot',
    fileName: target.fileName,
    filePath: target.filePath,
    method: openRes.method,
    message: `فتحتلك لقطة الشاشة "${target.fileName}" يا ريس.`,
  });
}

async function prepareImageForVision(targetPath, maxWidth = 1280, quality = 65) {
  const rawBytes = fs.readFileSync(targetPath);
  if (execFileImpl !== nodeExecFile) {
    return rawBytes;
  }

  const tempOutPath = path.join(
    os.tmpdir(),
    `zaza-vision-${Date.now()}-${Math.floor(Math.random() * 10000)}.jpg`
  );
  const safeSrc = targetPath.replace(/'/g, "''");
  const safeDst = tempOutPath.replace(/'/g, "''");
  const psScript = `
Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile('${safeSrc}')
try {
  $w = $img.Width
  $h = $img.Height
  if ($w -le ${maxWidth} -and (Get-Item '${safeSrc}').Length -le 262144) {
    Write-Output 'SKIP'
    exit 0
  }
  if ($w -gt ${maxWidth}) {
    $nw = ${maxWidth}
    $nh = [int][Math]::Round($h * ${maxWidth} / $w)
  } else {
    $nw = $w
    $nh = $h
  }
  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($img, 0, 0, $nw, $nh)
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${quality})
    if ($codec -ne $null) {
      $bmp.Save('${safeDst}', $codec, $ep)
    } else {
      $bmp.Save('${safeDst}', [System.Drawing.Imaging.ImageFormat]::Jpeg)
    }
    Write-Output 'COMPRESSED'
  } finally {
    $g.Dispose()
    $bmp.Dispose()
  }
} finally {
  $img.Dispose()
}
`;

  try {
    const { err, stdout } = await runPowerShell(psScript, 8000);
    if (!err && stdout.trim() === 'COMPRESSED' && fs.existsSync(tempOutPath)) {
      const compressed = fs.readFileSync(tempOutPath);
      if (compressed.length > 0 && compressed.length < rawBytes.length) {
        return compressed;
      }
    }
  } catch {
    // Fall back to original bytes if compression fails
  } finally {
    try {
      if (fs.existsSync(tempOutPath)) fs.unlinkSync(tempOutPath);
    } catch {
      // ignore temp cleanup errors
    }
  }

  return rawBytes;
}

const VISION_ANALYZE_TIMEOUT_MS = 30000;

async function handleAnalyzeScreenshot(question) {
  const promptText =
    String(question || '').trim() || 'اشرحلي إيه اللي ظاهر في الصورة دي باختصار';
  const screenshotsDir = getScreenshotsDir();
  const files = listSavedScreenshots(screenshotsDir);
  let targetPath = files[0]?.filePath || null;

  if (!targetPath) {
    const shotRes = await handleTakeScreenshot();
    if (!shotRes?.success || !shotRes?.filePath) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'analyze_screenshot',
        message: shotRes?.message || 'تعذر التقاط أو إيجاد لقطة شاشة لتحليلها.',
        error: shotRes?.error || {
          code: 'NO_SCREENSHOTS_FOUND',
          reason: 'No screenshot available to analyze.',
        },
      });
    }
    targetPath = shotRes.filePath;
  }

  const apiKey = env.GOOGLE_GENERATIVE_AI_API_KEY || (process.env.GOOGLE_GENERATIVE_AI_API_KEY || '').trim();
  if (!apiKey) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'analyze_screenshot',
      fileName: path.basename(targetPath),
      filePath: targetPath,
      message: 'مفتاح Google AI غير متاح لتحليل الصورة حالياً.',
      error: { code: 'API_KEY_MISSING', reason: 'GOOGLE_GENERATIVE_AI_API_KEY is missing.' },
    });
  }

  const ladder = buildCloudLadder({ multimodalOnly: true, timeoutMs: VISION_ANALYZE_TIMEOUT_MS });
  const candidateModels =
    ladder.length > 0
      ? ladder.map((c) => c.modelName)
      : ['gemini-3.1-flash-lite', 'gemma-4-31b-it'];

  const imageBytes = await prepareImageForVision(targetPath, 1280, 65);
  const google = createGoogleGenerativeAI({ apiKey });
  let lastErr = null;
  let lastModel = candidateModels[0];

  for (let i = 0; i < candidateModels.length; i++) {
    const modelName = candidateModels[i];
    lastModel = modelName;
    try {
      const { text } = await generateText({
        model: google(modelName),
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: promptText },
              { type: 'image', image: imageBytes },
            ],
          },
        ],
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(VISION_ANALYZE_TIMEOUT_MS),
      });

      const analysis = String(text || '').trim() || 'تم تحليل الصورة بنجاح.';
      return buildToolResult({
        success: true,
        verified: true,
        state: 'completed',
        action: 'analyze_screenshot',
        fileName: path.basename(targetPath),
        filePath: targetPath,
        model: modelName,
        analysis,
        message: analysis,
      });
    } catch (err) {
      lastErr = err;
      // Fast automatic fallback to the next multimodal model on first error/timeout
    }
  }

  return buildToolResult({
    success: false,
    verified: false,
    state: 'failed',
    action: 'analyze_screenshot',
    fileName: path.basename(targetPath),
    filePath: targetPath,
    model: lastModel,
    message: 'تعذر تحليل لقطة الشاشة حالياً.',
    error: {
      code: 'VISION_ANALYSIS_FAILED',
      reason: lastErr?.message || 'Vision model request failed.',
    },
  });
}

function resolveTargetAppCandidates(targetApp) {
  const raw = String(targetApp || '').trim();
  if (!raw) return [];
  const lower = raw.toLowerCase();
  const norm = normalizeLookupText(raw);
  const candidates = new Set([raw]);

  const addName = (val) => {
    if (!val) return;
    const clean = String(val).trim();
    if (!clean) return;
    candidates.add(clean);
    if (clean.toLowerCase().endsWith('.exe')) {
      candidates.add(clean.slice(0, -4));
    }
  };

  addName(SYSTEM_APPS[lower]);
  addName(SYSTEM_APPS[norm]);

  for (const c of Array.from(candidates)) {
    const key = c.toLowerCase();
    const imgs = PROCESS_IMAGE_MAP[key] || PROCESS_IMAGE_MAP[`${key}.exe`];
    if (Array.isArray(imgs)) {
      imgs.forEach(addName);
    }
  }

  return Array.from(candidates);
}

async function handleWindowAction(operation, targetApp = '') {
  if (!operation) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'window_action',
      message: 'يجب تحديد نوع الإجراء على النافذة.',
      error: {
        code: 'MISSING_OPERATION',
        reason: 'لم يتم تحديد operation (minimize / maximize / restore / snap_left / snap_right / show_desktop).',
      },
    });
  }

  const rawTarget = String(targetApp || '').trim();
  const safeTarget = rawTarget.replace(/'/g, "''");

  if (operation === 'show_desktop') {
    const psScript = `(New-Object -ComObject Shell.Application).MinimizeAll(); Write-Output 'OK'`;
    const { err, stderr } = await runPowerShell(psScript, 10000);
    if (err) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'window_action',
        operation,
        message: 'تعذر إظهار سطح المكتب.',
        error: { code: 'SHOW_DESKTOP_FAILED', reason: stderr.trim() || err.message },
      });
    }
    return buildToolResult({
      success: true,
      verified: true,
      state: 'completed',
      action: 'window_action',
      operation,
      message: 'تمام يا ريس، أظهرتلك سطح المكتب.',
    });
  }

  const targetCandidates = resolveTargetAppCandidates(rawTarget);
  const psCandidatesLiteral = targetCandidates.length
    ? `@(${targetCandidates.map((c) => `'${c.replace(/'/g, "''")}'`).join(', ')})`
    : '@()';

  const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class ZazaWinOps {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@
$targetName = '${safeTarget}'
$candidates = ${psCandidatesLiteral}
$hwnd = [IntPtr]::Zero
if ($targetName -ne '') {
  $procs = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 }
  $proc = $null
  foreach ($cand in $candidates) {
    $proc = $procs | Where-Object {
      $_.ProcessName -like "*$cand*" -or $_.MainWindowTitle -like "*$cand*"
    } | Select-Object -First 1
    if ($proc) { break }
  }
  if (-not $proc) {
    Write-Output 'TARGET_NOT_FOUND'
    exit 1
  }
  $hwnd = $proc.MainWindowHandle
  [ZazaWinOps]::ShowWindow($hwnd, 9) | Out-Null
  [ZazaWinOps]::SetForegroundWindow($hwnd) | Out-Null
  Start-Sleep -Milliseconds 120
}
if ($hwnd -eq [IntPtr]::Zero) {
  $hwnd = [ZazaWinOps]::GetForegroundWindow()
}
if ($hwnd -eq [IntPtr]::Zero) {
  Write-Output 'NO_WINDOW'
  exit 1
}
$op = '${operation}'
if ($op -eq 'minimize') {
  [ZazaWinOps]::ShowWindow($hwnd, 6) | Out-Null
} elseif ($op -eq 'maximize') {
  [ZazaWinOps]::ShowWindow($hwnd, 3) | Out-Null
} elseif ($op -eq 'restore') {
  [ZazaWinOps]::ShowWindow($hwnd, 9) | Out-Null
} elseif ($op -eq 'snap_left') {
  [ZazaWinOps]::SetForegroundWindow($hwnd) | Out-Null
  Start-Sleep -Milliseconds 80
  [ZazaWinOps]::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
  [ZazaWinOps]::keybd_event(0x25, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [ZazaWinOps]::keybd_event(0x25, 0, 2, [UIntPtr]::Zero)
  [ZazaWinOps]::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)
} elseif ($op -eq 'snap_right') {
  [ZazaWinOps]::SetForegroundWindow($hwnd) | Out-Null
  Start-Sleep -Milliseconds 80
  [ZazaWinOps]::keybd_event(0x5B, 0, 0, [UIntPtr]::Zero)
  [ZazaWinOps]::keybd_event(0x27, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [ZazaWinOps]::keybd_event(0x27, 0, 2, [UIntPtr]::Zero)
  [ZazaWinOps]::keybd_event(0x5B, 0, 2, [UIntPtr]::Zero)
}
Write-Output 'OK'
`;

  const { err, stdout, stderr } = await runPowerShell(psScript, 8000);
  if (stdout.includes('TARGET_NOT_FOUND')) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'not_found',
      action: 'window_action',
      operation,
      targetApp: rawTarget,
      errorCode: 'TARGET_APP_NOT_FOUND',
      message: `ملقتش نافذة مفتوحة باسم "${rawTarget}".`,
      error: {
        code: 'TARGET_APP_NOT_FOUND',
        reason: `لم يتم العثور على نافذة مفتوحة مطابقة لـ "${rawTarget}".`,
      },
    });
  }
  if (err || stdout.includes('NO_WINDOW')) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'window_action',
      operation,
      targetApp: safeTarget || undefined,
      message: 'تعذر تنفيذ الإجراء على النافذة حالياً.',
      error: {
        code: 'WINDOW_ACTION_FAILED',
        reason: stderr.trim() || err?.message || 'لا توجد نافذة نشطة.',
      },
    });
  }

  const labelMap = {
    minimize: 'صغّرتلك النافذة يا ريس.',
    maximize: 'كبّرتلك النافذة يا ريس.',
    restore: 'رجّعتلك النافذة لوضعها الطبيعي.',
    snap_left: 'ثبّتلك النافذة شمال الشاشة.',
    snap_right: 'ثبّتلك النافذة يمين الشاشة.',
  };

  return buildToolResult({
    success: true,
    verified: true,
    state: 'completed',
    action: 'window_action',
    operation,
    targetApp: safeTarget || undefined,
    message: labelMap[operation] || 'تم تنفيذ إجراء النافذة.',
  });
}

async function handleDisplayInfo() {
  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class ZazaDisplayInfo {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
}
"@
$screens = [System.Windows.Forms.Screen]::AllScreens
$primary = [System.Windows.Forms.Screen]::PrimaryScreen
$hwnd = [ZazaDisplayInfo]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][ZazaDisplayInfo]::GetWindowText($hwnd, $sb, $sb.Capacity)
$title = $sb.ToString().Trim()
$screenList = @()
foreach ($s in $screens) {
  $screenList += [PSCustomObject]@{
    device = $s.DeviceName
    primary = $s.Primary
    width = $s.Bounds.Width
    height = $s.Bounds.Height
  }
}
$result = [PSCustomObject]@{
  screenCount = $screens.Length
  primaryWidth = $primary.Bounds.Width
  primaryHeight = $primary.Bounds.Height
  activeWindowTitle = $title
  screens = $screenList
}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$result | ConvertTo-Json -Compress -Depth 3
`;

  const { err, stdout, stderr } = await runPowerShell(psScript, 8000);
  if (err || !stdout.trim()) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'display_info',
      message: 'تعذر قراءة معلومات الشاشة حالياً.',
      error: {
        code: 'DISPLAY_INFO_FAILED',
        reason: stderr.trim() || err?.message || 'فشل قراءة بيانات الشاشات.',
      },
    });
  }

  let info;
  try {
    info = JSON.parse(stdout.trim());
  } catch (parseErr) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'display_info',
      message: 'تعذر تحليل معلومات الشاشة.',
      error: { code: 'DISPLAY_INFO_PARSE_FAILED', reason: parseErr.message },
    });
  }

  const count = Number(info.screenCount) || 1;
  const resText = `${info.primaryWidth}×${info.primaryHeight}`;
  const titleText = info.activeWindowTitle || 'سطح المكتب';

  return buildToolResult({
    success: true,
    verified: true,
    state: 'completed',
    action: 'display_info',
    screenCount: count,
    primaryResolution: resText,
    primaryWidth: info.primaryWidth,
    primaryHeight: info.primaryHeight,
    activeWindowTitle: titleText,
    screens: info.screens || [],
    message: `عدد الشاشات المتصلة: ${count} | الدقة الأساسية: ${resText} | النافذة النشطة: ${titleText}`,
  });
}

async function handleMoveToMonitor({ targetApp, monitor = 'secondary', maximize = true }) {
  const rawTarget = String(targetApp || '').trim();
  if (!rawTarget) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'move_to_monitor',
      message: 'يجب تحديد اسم البرنامج المراد نقله.',
      error: {
        code: 'MISSING_TARGET_APP',
        reason: 'لم يتم تحديد targetApp.',
      },
    });
  }

  const targetMonitor = monitor === 'primary' ? 'primary' : 'secondary';
  const shouldMax = maximize !== false;
  const targetCandidates = resolveTargetAppCandidates(rawTarget);
  const psCandidatesLiteral = `@(${targetCandidates.map((c) => `'${c.replace(/'/g, "''")}'`).join(', ')})`;

  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class ZazaWinMove {
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
$candidates = ${psCandidatesLiteral}
$procs = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 }
$proc = $null
foreach ($cand in $candidates) {
  $proc = $procs | Where-Object {
    $_.ProcessName -like "*$cand*" -or $_.MainWindowTitle -like "*$cand*"
  } | Select-Object -First 1
  if ($proc) { break }
}
if (-not $proc) {
  Write-Output 'TARGET_NOT_FOUND'
  exit 1
}
$screens = [System.Windows.Forms.Screen]::AllScreens
$targetScreen = $null
if ('${targetMonitor}' -eq 'primary') {
  $targetScreen = $screens | Where-Object { $_.Primary } | Select-Object -First 1
  if (-not $targetScreen -and $screens.Length -gt 0) {
    $targetScreen = $screens[0]
  }
} else {
  $targetScreen = $screens | Where-Object { -not $_.Primary } | Select-Object -First 1
  if (-not $targetScreen) {
    Write-Output 'SECONDARY_MONITOR_NOT_FOUND'
    exit 1
  }
}
$hwnd = $proc.MainWindowHandle
$b = $targetScreen.WorkingArea
[ZazaWinMove]::ShowWindow($hwnd, 9) | Out-Null
Start-Sleep -Milliseconds 60
[ZazaWinMove]::SetWindowPos($hwnd, [IntPtr]::Zero, $b.X, $b.Y, $b.Width, $b.Height, 0x0040) | Out-Null
if (${shouldMax ? '$true' : '$false'}) {
  Start-Sleep -Milliseconds 60
  [ZazaWinMove]::ShowWindow($hwnd, 3) | Out-Null
}
[ZazaWinMove]::SetForegroundWindow($hwnd) | Out-Null
Write-Output 'OK'
`;

  const { err, stdout, stderr } = await runPowerShell(psScript, 10000);
  if (stdout.includes('TARGET_NOT_FOUND')) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'not_found',
      action: 'move_to_monitor',
      targetApp: rawTarget,
      monitor: targetMonitor,
      errorCode: 'TARGET_APP_NOT_FOUND',
      message: `ملقتش نافذة مفتوحة باسم "${rawTarget}".`,
      error: {
        code: 'TARGET_APP_NOT_FOUND',
        reason: `لم يتم العثور على نافذة مفتوحة مطابقة لـ "${rawTarget}".`,
      },
    });
  }
  if (stdout.includes('SECONDARY_MONITOR_NOT_FOUND')) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'move_to_monitor',
      targetApp: rawTarget,
      monitor: targetMonitor,
      errorCode: 'SECONDARY_MONITOR_NOT_FOUND',
      message: 'مفيش شاشة تانية متوصلة حالياً.',
      error: {
        code: 'SECONDARY_MONITOR_NOT_FOUND',
        reason: 'No secondary monitor connected.',
      },
    });
  }
  if (err) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'move_to_monitor',
      targetApp: rawTarget,
      monitor: targetMonitor,
      message: `تعذر نقل "${rawTarget}" للشاشة المطلوبة.`,
      error: {
        code: 'MOVE_TO_MONITOR_FAILED',
        reason: stderr.trim() || err.message,
      },
    });
  }

  return buildToolResult({
    success: true,
    verified: true,
    state: 'completed',
    action: 'move_to_monitor',
    targetApp: rawTarget,
    monitor: targetMonitor,
    maximize: shouldMax,
    message:
      targetMonitor === 'primary'
        ? `نقلتلك "${rawTarget}" على شاشة اللابتوب الأساسية.`
        : `نقلتلك "${rawTarget}" على الشاشة التانية.`,
  });
}

export const screen_workspace = tool({
  description:
    'أداة مساحة العمل والشاشة: التقاط لقطة شاشة وحفظها وإرسالها للواجهة (take_screenshot)، فتح آخر أو معين سكرين شوت (open_screenshot)، تحليل آخر سكرين شوت بصرياً (analyze_screenshot)، التحكم في النوافذ (window_action: minimize/maximize/restore/snap_left/snap_right/show_desktop)، نقل نافذة لشاشة أخرى (move_to_monitor)، ومعرفة معلومات الشاشات والنافذة النشطة (display_info).',
  inputSchema: z.object({
    action: z
      .enum(['take_screenshot', 'open_screenshot', 'analyze_screenshot', 'window_action', 'display_info', 'move_to_monitor'])
      .describe('الإجراء المطلوب: take_screenshot أو open_screenshot أو analyze_screenshot أو window_action أو display_info أو move_to_monitor'),
    operation: z
      .enum(['minimize', 'maximize', 'restore', 'snap_left', 'snap_right', 'show_desktop'])
      .optional()
      .describe('نوع إجراء النافذة عند استدعاء window_action'),
    targetApp: z
      .string()
      .optional()
      .describe('اسم البرنامج/النافذة المستهدفة (اختياري في window_action، وإلزامي في move_to_monitor)'),
    monitor: z
      .enum(['primary', 'secondary'])
      .optional()
      .describe('الشاشة المستهدفة في move_to_monitor: primary (شاشة اللابتوب) أو secondary (الشاشة التانية)'),
    maximize: z
      .boolean()
      .optional()
      .describe('تكبير النافذة بعد النقل في move_to_monitor (افتراضي true)'),
    quality: z
      .number()
      .int()
      .min(40)
      .max(95)
      .optional()
      .describe('جودة ضغط JPEG للقطة الشاشة (افتراضي 72)'),
    fileName: z
      .string()
      .optional()
      .describe('اسم ملف السكرين شوت المراد فتحه في open_screenshot (اختياري)'),
    index: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('ترتيب السكرين شوت من الأحدث (1 = الأحدث) في open_screenshot (اختياري)'),
    question: z
      .string()
      .optional()
      .describe('سؤال أو وصف مطلوب تحليله في الصورة عند استدعاء analyze_screenshot'),
  }),
  execute: async ({ action, operation, targetApp, monitor, maximize, quality, fileName, index, question }) => {
    if (action === 'take_screenshot') {
      return handleTakeScreenshot(quality);
    }
    if (action === 'open_screenshot') {
      return handleOpenScreenshot({ fileName, index });
    }
    if (action === 'analyze_screenshot') {
      return handleAnalyzeScreenshot(question);
    }
    if (action === 'window_action') {
      return handleWindowAction(operation, targetApp);
    }
    if (action === 'display_info') {
      return handleDisplayInfo();
    }
    if (action === 'move_to_monitor') {
      return handleMoveToMonitor({ targetApp, monitor, maximize });
    }
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: 'إجراء غير مدعوم في screen_workspace.',
      error: { code: 'UNKNOWN_ACTION', reason: `الإجراء "${action}" غير معروف.` },
    });
  },
});

export const screenWorkspace = screen_workspace;
