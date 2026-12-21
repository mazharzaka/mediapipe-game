import { tool } from 'ai';
import { z } from 'zod';
import { execFile as nodeExecFile } from 'child_process';
import { buildToolResult } from '../utils/windowsShell.js';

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

async function handleTakeScreenshot(quality = 72) {
  const clampedQuality = Math.max(40, Math.min(95, Math.round(Number(quality) || 72)));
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
    $bmp.Save($ms, $codec, $encParams)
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

  const { err, stdout, stderr } = await runPowerShell(psScript, 12000);
  if (err || !stdout.trim()) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'take_screenshot',
      message: 'تعذر التقاط لقطة الشاشة حالياً.',
      error: {
        code: 'SCREENSHOT_FAILED',
        reason: stderr.trim() || err?.message || 'لم يتم استلام بيانات الصورة من النظام.',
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
        reason: parseErr.message,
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
        reason: 'بيانات الصورة فارغة.',
      },
    });
  }

  const dataUrl = `data:image/jpeg;base64,${parsed.base64}`;
  const sizeBytes = Number(parsed.sizeBytes) || Math.round((parsed.base64.length * 3) / 4);
  const emitted = emitScreenshotEvent({
    id: `shot_${Date.now()}`,
    dataUrl,
    mimeType: 'image/jpeg',
    width: parsed.width || 0,
    height: parsed.height || 0,
    sizeBytes,
    capturedAt: new Date().toISOString(),
  });

  // Return compact metadata ONLY to LLM (never return huge Base64 string to LLM context)
  return buildToolResult({
    success: true,
    verified: true,
    state: 'completed',
    action: 'take_screenshot',
    width: parsed.width || 0,
    height: parsed.height || 0,
    sizeKB: Math.max(1, Math.round(sizeBytes / 1024)),
    emittedToUi: emitted,
    message: 'تم التقاط لقطة الشاشة وإرسالها للواجهة.',
  });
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

  const safeTarget = String(targetApp || '')
    .replace(/'/g, "''")
    .trim();

  if (operation === 'show_desktop') {
    const psScript = `(New-Object -ComObject Shell.Application).ToggleDesktop(); Write-Output 'OK'`;
    const { err, stderr } = await runPowerShell(psScript, 6000);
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
$hwnd = [IntPtr]::Zero
if ($targetName -ne '') {
  $proc = Get-Process | Where-Object {
    $_.MainWindowHandle -ne 0 -and (
      $_.ProcessName -like "*$targetName*" -or $_.MainWindowTitle -like "*$targetName*"
    )
  } | Select-Object -First 1
  if ($proc) {
    $hwnd = $proc.MainWindowHandle
    [ZazaWinOps]::ShowWindow($hwnd, 9) | Out-Null
    [ZazaWinOps]::SetForegroundWindow($hwnd) | Out-Null
    Start-Sleep -Milliseconds 120
  }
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

export const screen_workspace = tool({
  description:
    'أداة مساحة العمل والشاشة: التقاط لقطة شاشة وإرسالها للواجهة (take_screenshot)، التحكم في النوافذ (window_action: minimize/maximize/restore/snap_left/snap_right/show_desktop)، ومعرفة معلومات الشاشات والنافذة النشطة (display_info).',
  inputSchema: z.object({
    action: z
      .enum(['take_screenshot', 'window_action', 'display_info'])
      .describe('الإجراء المطلوب: take_screenshot أو window_action أو display_info'),
    operation: z
      .enum(['minimize', 'maximize', 'restore', 'snap_left', 'snap_right', 'show_desktop'])
      .optional()
      .describe('نوع إجراء النافذة عند استدعاء window_action'),
    targetApp: z
      .string()
      .optional()
      .describe('اسم البرنامج/النافذة المستهدفة (اختياري؛ الافتراضي النافذة النشطة)'),
    quality: z
      .number()
      .int()
      .min(40)
      .max(95)
      .optional()
      .describe('جودة ضغط JPEG للقطة الشاشة (افتراضي 72)'),
  }),
  execute: async ({ action, operation, targetApp, quality }) => {
    if (action === 'take_screenshot') {
      return handleTakeScreenshot(quality);
    }
    if (action === 'window_action') {
      return handleWindowAction(operation, targetApp);
    }
    if (action === 'display_info') {
      return handleDisplayInfo();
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
