import { tool } from 'ai';
import { z } from 'zod';
import { exec, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { buildToolResult, openWithWindowsShell } from '../utils/windowsShell.js';

/**
 * Locate Google Chrome executable across standard Windows installation directories.
 */
export function findWindowsChromeExecutable() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
      : '',
  ].filter(Boolean);

  for (const exePath of candidates) {
    if (fs.existsSync(exePath)) {
      return exePath;
    }
  }
  return null;
}

/**
 * Bring Chrome (or active browser window) to the foreground using Win32 ShowWindow(hWnd, 9) + SetForegroundWindow(hWnd).
 */
export function bringBrowserWindowToFront(preferredTitlePattern = 'YouTube|Chrome') {
  const safePattern = String(preferredTitlePattern || 'Chrome').replace(/'/g, "''");
  const psScript = [
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class Win32BringFront {',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);',
    '}',
    '"@;',
    'Start-Sleep -Milliseconds 350;',
    '$procs = Get-Process -Name chrome,msedge,brave,firefox -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 };',
    'if ($procs) {',
    `  $win = $procs | Where-Object { $_.MainWindowTitle -match '${safePattern}' } | Select-Object -First 1;`,
    '  if (-not $win) { $win = $procs | Select-Object -First 1 }',
    '  [Win32BringFront]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero);',
    '  [Win32BringFront]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero);',
    '  [Win32BringFront]::ShowWindow($win.MainWindowHandle, 9) | Out-Null;',
    '  [Win32BringFront]::SetForegroundWindow($win.MainWindowHandle) | Out-Null;',
    '  Write-Output ("FOCUSED:" + $win.MainWindowTitle);',
    '}',
  ].join('\n');

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    exec(
      `powershell -NoProfile -EncodedCommand ${encoded}`,
      { shell: 'cmd.exe', timeout: 5000 },
      (err, stdout) => {
        resolve({
          focused: !err && Boolean((stdout || '').includes('FOCUSED:')),
          windowTitle: (stdout || '').split('FOCUSED:')[1]?.trim() || null,
        });
      }
    );
  });
}

/**
 * Launch a URL reliably in Windows foreground via openWithWindowsShell (explorer.exe + Start-Process fallback),
 * with Chrome direct spawn for extra flags like --incognito, followed by foreground window focus.
 */
export async function launchUrlInChromeForeground(targetUrl, extraChromeArgs = [], focusPattern = 'Chrome') {
  const safeUrl = String(targetUrl || '').trim();
  if (!safeUrl) {
    return {
      success: false,
      verified: false,
      error: {
        code: 'EMPTY_URL',
        reason: 'الرابط المطلوب فتحه فارغ.',
        recoveryHint: 'مرّر رابطاً صحيحاً.',
      },
    };
  }

  const chromeExe = findWindowsChromeExecutable();

  // If extra Chrome arguments (e.g. --incognito) are requested, launch Chrome directly with them
  if (extraChromeArgs.length > 0 && chromeExe) {
    const launched = await new Promise((resolve) => {
      try {
        const child = spawn(chromeExe, [...extraChromeArgs, safeUrl], {
          detached: true,
          shell: false,
          windowsHide: false,
          stdio: 'ignore',
        });

        let settled = false;
        child.once('error', (err) => {
          if (!settled) {
            settled = true;
            resolve({ ok: false, error: err.message });
          }
        });

        child.once('spawn', () => {
          child.unref();
          if (!settled) {
            settled = true;
            resolve({ ok: true, method: 'chrome_spawn', executable: chromeExe, pid: child.pid });
          }
        });
      } catch (err) {
        resolve({ ok: false, error: err.message });
      }
    });

    if (launched.ok) {
      const focusInfo = await bringBrowserWindowToFront(focusPattern);
      return {
        success: true,
        verified: true,
        method: launched.method,
        executable: launched.executable,
        pid: launched.pid,
        foreground: focusInfo.focused,
      };
    }
  }

  // Primary Windows foreground launch via unified openWithWindowsShell (url_protocol_handler -> Start-Process fallback)
  const shellRes = await openWithWindowsShell(safeUrl);
  if (shellRes.success && shellRes.verified) {
    const focusInfo = await bringBrowserWindowToFront(focusPattern);
    return {
      success: true,
      verified: true,
      method: shellRes.method,
      url: shellRes.url || safeUrl,
      foreground: focusInfo.focused,
    };
  }

  // Secondary fallback: direct Chrome spawn if Windows Shell failed
  if (chromeExe) {
    const launched = await new Promise((resolve) => {
      try {
        const child = spawn(chromeExe, [safeUrl], {
          detached: true,
          shell: false,
          windowsHide: false,
          stdio: 'ignore',
        });
        let settled = false;
        child.once('error', (err) => {
          if (!settled) {
            settled = true;
            resolve({
              success: false,
              verified: false,
              error: {
                code: 'CHROME_SPAWN_FAILED',
                reason: err.message,
                recoveryHint: 'تأكد من تثبيت متصفح Chrome أو المتصفح الافتراضي.',
              },
            });
          }
        });
        child.once('spawn', () => {
          child.unref();
          if (!settled) {
            settled = true;
            resolve({
              success: true,
              verified: true,
              method: 'chrome_spawn',
              executable: chromeExe,
              pid: child.pid,
            });
          }
        });
      } catch (err) {
        resolve({
          success: false,
          verified: false,
          error: {
            code: 'CHROME_SPAWN_FAILED',
            reason: err.message,
            recoveryHint: 'تأكد من تثبيت متصفح Chrome.',
          },
        });
      }
    });
    if (launched.success) {
      const focusInfo = await bringBrowserWindowToFront(focusPattern);
      return { ...launched, foreground: focusInfo.focused };
    }
  }

  return shellRes;
}

/**
 * AI Tool: Open YouTube homepage or search YouTube, extract clean VIDEO_ID, open in foreground
 */
export const playYoutubeVideo = tool({
  description:
    'فتح موقع يوتيوب (الصفحة الرئيسية) أو البحث عن فيديو/ماتش/أغنية محددة بالاسم على يوتيوب وتشغيلها في مقدمة ويندوز. أمثلة: "افتح لي اليوتيوب" (query: ""), "هات لي ماتش برشلونة" (query: "ماتش برشلونة"), "play Barcelona match". تحذير: لا تستخدم هذه الأداة لأي أمر يحتوي على إشارة مكانية على الشاشة مثل "أول فيديو على اليمين" أو "التاني على الشمال".',
  inputSchema: z.object({
    query: z
      .string()
      .optional()
      .describe('اسم الفيديو أو الماتش أو الأغنية للبحث (مثل: "ماتش برشلونة"، "سورة الكهف")، أو اتركه فارغاً "" لفتح الصفحة الرئيسية ليوتيوب مباشرة'),
  }),
  execute: async ({ query = '' }) => {
    const cleanQuery = String(query || '')
      .replace(/["'`<>]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    console.log(`[Tool:playYoutubeVideo] Executing with query: "${cleanQuery}"`);

    const isHomepageRequest =
      !cleanQuery ||
      /^(?:(?:افتح|شغل|هات)(?:\s+(?:لي|لنا))?\s+)?(?:ال)?(?:يوتيوب|يوتوب|youtube(?:\.com)?)(?:\s+(?:الرئيسي[ةه]|العادي|فقط|بس))?$/i.test(
        cleanQuery,
      ) ||
      /^(?:home|homepage|الرئيسي[ةه])$/i.test(cleanQuery);

    if (isHomepageRequest) {
      const homeUrl = 'https://www.youtube.com/';
      const launchResult = await launchUrlInChromeForeground(homeUrl, [], 'YouTube|Chrome');
      console.log(`[Tool:playYoutubeVideo] Homepage launch result: success=${launchResult.success}, method=${launchResult.method}`);
      if (!launchResult.success) {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'failed',
          action: 'open_youtube_home',
          details: { query: cleanQuery || 'YouTube', url: homeUrl },
          error: launchResult.error,
          query: cleanQuery || 'YouTube',
          url: homeUrl,
          message: `فشل فتح يوتيوب في المتصفح: ${launchResult.error?.reason || launchResult.error}`,
        });
      }
      return buildToolResult({
        success: true,
        verified: true,
        state: 'opened',
        action: 'open_youtube_home',
        details: { url: homeUrl, method: launchResult.method, foreground: Boolean(launchResult.foreground) },
        query: cleanQuery || 'YouTube',
        videoId: null,
        url: homeUrl,
        directVideo: false,
        homepage: true,
        method: launchResult.method,
        pid: launchResult.pid || null,
        foreground: Boolean(launchResult.foreground),
        message: 'تم فتح يوتيوب في المقدمة يا باشا.',
      });
    }

    const fallbackSearchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(cleanQuery)}`;
    let videoUrl = fallbackSearchUrl;
    let videoId = null;
    let directVideo = false;

    try {
      const response = await fetch(fallbackSearchUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept-Language': 'ar,en;q=0.9',
        },
        signal: AbortSignal.timeout(6500),
      });

      if (response.ok) {
        const html = await response.text();
        const watchMatch = html.match(/\/watch\?v=([a-zA-Z0-9_-]{11})/);
        const shortsMatch = !watchMatch ? html.match(/\/shorts\/([a-zA-Z0-9_-]{11})/) : null;

        if (watchMatch && watchMatch[1]) {
          videoId = watchMatch[1];
          videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
          directVideo = true;
        } else if (shortsMatch && shortsMatch[1]) {
          videoId = shortsMatch[1];
          videoUrl = `https://www.youtube.com/shorts/${videoId}`;
          directVideo = true;
        }
      }
    } catch (fetchErr) {
      console.warn('[Tool:playYoutubeVideo] Fetch fallback to search URL:', fetchErr.message);
    }

    const launchResult = await launchUrlInChromeForeground(videoUrl, [], 'YouTube|Chrome');
    const finalOpenedUrl = launchResult.url || videoUrl;
    const isVerifiedHttps =
      Boolean(launchResult.success) &&
      Boolean(launchResult.verified) &&
      finalOpenedUrl.startsWith('https://');

    console.log(`[Tool:playYoutubeVideo] Video launch result: success=${launchResult.success}, verified=${isVerifiedHttps}, url=${finalOpenedUrl}, method=${launchResult.method}`);
    if (!isVerifiedHttps) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'play_youtube_video',
        details: { query: cleanQuery, url: finalOpenedUrl, videoId },
        error: launchResult.error || {
          code: 'YOUTUBE_LAUNCH_UNVERIFIED',
          reason: 'تعذر التحقق من فتح رابط يوتيوب بصيغة https://.',
          recoveryHint: 'تأكد من وجود متصفح افتراضي وحاول مرة أخرى.',
        },
        query: cleanQuery,
        url: finalOpenedUrl,
        message: `فشل فتح يوتيوب في المتصفح: ${launchResult.error?.reason || 'تعذر التحقق من الرابط'}`,
      });
    }

    return buildToolResult({
      success: true,
      verified: true,
      state: directVideo ? 'playing' : 'search_opened',
      action: 'play_youtube_video',
      details: { query: cleanQuery, videoId, url: finalOpenedUrl, directVideo, method: launchResult.method },
      query: cleanQuery,
      videoId,
      url: finalOpenedUrl,
      directVideo,
      method: launchResult.method,
      pid: launchResult.pid || null,
      foreground: Boolean(launchResult.foreground),
      message: directVideo
        ? `تم تشغيل فيديو يوتيوب في المقدمة: ${finalOpenedUrl}`
        : `تم فتح نتائج بحث يوتيوب في المقدمة عن: "${cleanQuery}"`,
    });
  },
});

const INTENSITY_PULSES = {
  slight: 3,
  medium: 7,
  high: 15,
};

/**
 * AI Tool: Control Windows Media Playback and Volume via Virtual Key Codes
 */
export const controlMediaPlayback = tool({
  description:
    'التحكم الفوري في الصوت وتشغيل الوسائط على ويندوز: play_pause (تشغيل/إيقاف)، mute (كتم الصوت)، volume_up (رفع الصوت)، volume_down (خفض الصوت)، next (التالي). يدعم intensity (slight | medium | high) لتحديد شدة رفع أو خفض الصوت.',
  inputSchema: z.object({
    action: z
      .enum(['play_pause', 'mute', 'volume_up', 'volume_down', 'next'])
      .describe('إجراء التحكم في الميديا والصوت (play_pause | mute | volume_up | volume_down | next)'),
    intensity: z
      .enum(['slight', 'medium', 'high'])
      .optional()
      .describe('شدة التغيير عند رفع أو خفض الصوت: slight (بسيطة), medium (متوسطة), high (عالية)'),
    repeat: z
      .number()
      .optional()
      .describe('عدد النبضات المتتالية (1 إلى 20)'),
  }),
  execute: async ({ action, intensity, repeat }) => {
    const keyMap = {
      play_pause: 179, // 0xB3 VK_MEDIA_PLAY_PAUSE
      mute: 173,       // 0xAD VK_VOLUME_MUTE
      volume_down: 174,// 0xAE VK_VOLUME_DOWN
      volume_up: 175,  // 0xAF VK_VOLUME_UP
      next: 176,       // 0xB0 VK_MEDIA_NEXT_TRACK
    };

    const charCode = keyMap[action];
    if (!charCode) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'invalid_action',
        action,
        details: {},
        error: {
          code: 'UNSUPPORTED_MEDIA_ACTION',
          reason: `إجراء غير مدعوم: ${action}`,
          recoveryHint: 'استخدم play_pause أو mute أو volume_up أو volume_down أو next.',
        },
        message: `إجراء غير مدعوم: ${action}`,
      });
    }

    const isVolumeStep = action === 'volume_up' || action === 'volume_down';
    const intensityPulses = intensity ? INTENSITY_PULSES[intensity] : undefined;
    const defaultPulses = isVolumeStep ? (intensityPulses ?? 7) : 1;
    const count = Math.max(1, Math.min(repeat && repeat > 0 ? repeat : defaultPulses, 20));
    const psCmd = `powershell -NoProfile -Command "$w = New-Object -ComObject WScript.Shell; for($i=0; $i -lt ${count}; $i++) { $w.SendKeys([char]${charCode}); Start-Sleep -Milliseconds 35 }"`;

    console.log(`[Tool:controlMediaPlayback] Executing action=${action}, pulses=${count}`);
    return new Promise((resolve) => {
      exec(psCmd, { shell: 'cmd.exe', timeout: 5000 }, (err) => {
        if (err) {
          resolve(
            buildToolResult({
              success: false,
              verified: false,
              state: 'failed',
              action,
              details: { pulses: count },
              error: {
                code: 'MEDIA_KEY_FAILED',
                reason: err.message,
                recoveryHint: 'حاول مرة أخرى وتأكد من أن النظام يستجيب لأوامر الوسائط.',
              },
              message: `فشل تنفيذ أمر الميديا (${action}): ${err.message}`,
            })
          );
        } else {
          resolve(
            buildToolResult({
              success: true,
              verified: true,
              state: 'completed',
              action,
              details: { pulses: count, intensity: intensity || null },
              pulses: count,
              repeat: count,
              message: `تم تنفيذ أمر الميديا (${action}) بنجاح (${count} نبضات).`,
            })
          );
        }
      });
    });
  },
});
