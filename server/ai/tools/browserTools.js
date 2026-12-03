import { tool } from 'ai';
import { z } from 'zod';
import { exec } from 'child_process';
import { launchUrlInChromeForeground } from './youtubeTools.js';
import { buildToolResult, getForegroundWindowInfo } from '../utils/windowsShell.js';

/**
 * Smart URL resolver for Egyptian Arabic & English website names, LinkedIn Profile, and search queries.
 */
export function resolveSmartUrl(rawInput) {
  const raw = (rawInput || '').trim();
  if (!raw) return '';

  const lower = raw.toLowerCase();

  // 1. LinkedIn personal profile ("بروفايلي على لينكد إن" / "linkedin profile" / "حسابي في لينكد إن")
  const mentionsLinkedIn =
    /linkedin|لينكد\s*ان|لينكد\s*إن|لينكدان|لينكدإن/i.test(raw);
  const mentionsProfile =
    /بروفايل|بروفايلي|صفحتي|حسابي|اكونتي|أكونتي|profile|\/in\/me/i.test(raw);

  if (mentionsLinkedIn && mentionsProfile) {
    return 'https://www.linkedin.com/in/me/';
  }

  // 2. Direct full URLs
  if (/^https?:\/\//i.test(raw)) {
    return raw;
  }

  // 3. Well-known platforms in Arabic or English
  if (mentionsLinkedIn || /^linkedin(?:\.com)?$/i.test(lower)) {
    return 'https://www.linkedin.com/';
  }
  if (/github|جيت\s*هاب|جيتهاب|جت\s*هاب/i.test(raw)) {
    return 'https://github.com/';
  }
  if (/chatgpt|شات\s*جي\s*بي\s*تي|تشات\s*جي\s*بي\s*تي|جي\s*بي\s*تي/i.test(raw)) {
    return 'https://chatgpt.com/';
  }
  if (/^(?:يوتيوب|اليوتيوب|youtube(?:\.com)?)$/i.test(raw)) {
    return 'https://www.youtube.com/';
  }
  if (/فيسبوك|فيس\s*بوك|^facebook(?:\.com)?$/i.test(raw)) {
    return 'https://www.facebook.com/';
  }
  if (/^(?:جوجل|غوغل|google(?:\.com)?)$/i.test(raw)) {
    return 'https://www.google.com/';
  }
  if (/واتساب|واتس\s*اب|whatsapp/i.test(raw)) {
    return 'https://web.whatsapp.com/';
  }

  // 4. Domain-like strings (e.g. "npmjs.com", "vercel.com/dashboard")
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(raw) && !raw.includes(' ')) {
    return `https://${raw}`;
  }

  // 5. Fallback to Google Search
  return `https://www.google.com/search?q=${encodeURIComponent(raw)}`;
}

/**
 * Normalize Arabic/English target tab title to browser MainWindowTitle keyword
 */
export function normalizeTabTargetTitle(rawTarget) {
  const raw = (rawTarget || '').trim();
  if (!raw) return '';
  if (/يوتيوب|اليوتيوب|youtube/i.test(raw)) return 'YouTube';
  if (/لينكد|linkedin/i.test(raw)) return 'LinkedIn';
  if (/جيت\s*هاب|جيتهاب|github/i.test(raw)) return 'GitHub';
  if (/شات\s*جي\s*بي\s*تي|chatgpt/i.test(raw)) return 'ChatGPT';
  if (/فيسبوك|فيس\s*بوك|facebook/i.test(raw)) return 'Facebook';
  if (/جوجل|غوغل|google/i.test(raw)) return 'Google';
  if (/واتساب|whatsapp/i.test(raw)) return 'WhatsApp';
  return raw;
}

/**
 * AI Tool: Open a URL, known platform, LinkedIn profile, or search query in Google Chrome
 */
export const openBrowserUrl = tool({
  description:
    'فتح المواقع الإلكترونية أو روابط البحث في Google Chrome (مثل https://www.linkedin.com/in/me/ عند طلب بروفايل أو حساب لينكد إن، https://github.com لجيت هاب، https://chatgpt.com لشات جي بي تي) مع دعم incognito: true للتصفح الخفي. أمثلة: "افتح لينكد إن" (url: "linkedin"), "افتح جيت هاب" (url: "github"), "open google incognito" (url: "google", incognito: true).',
  inputSchema: z.object({
    url: z
      .string()
      .min(1)
      .describe(
        'رابط الموقع (مثل https://www.linkedin.com/in/me/ لبروفايل لينكد إن، https://github.com، https://chatgpt.com) أو اسم الموقع أو جملة البحث'
      ),
    incognito: z
      .boolean()
      .optional()
      .default(false)
      .describe('ضع true لفتح الموقع في وضع التصفح الخفي (Incognito Mode)'),
  }),
  execute: async ({ url, incognito = false }) => {
    const targetUrl = resolveSmartUrl(url);
    if (!targetUrl) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'invalid_input',
        action: 'open_browser_url',
        details: { rawUrl: url },
        error: {
          code: 'EMPTY_URL',
          reason: 'الرابط أو اسم الموقع فارغ.',
          recoveryHint: 'يرجى تحديد رابط الموقع أو كلمة البحث.',
        },
        message: 'يرجى تحديد رابط الموقع أو كلمة البحث.',
      });
    }

    const extraArgs = incognito ? ['--incognito'] : [];
    console.log(`[Tool:openBrowserUrl] Opening ${targetUrl} (incognito=${Boolean(incognito)})`);

    const launchRes = await launchUrlInChromeForeground(targetUrl, extraArgs, 'Chrome');
    if (!launchRes.success) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'open_browser_url',
        details: { url: targetUrl, incognito: Boolean(incognito) },
        error: launchRes.error,
        url: targetUrl,
        incognito: Boolean(incognito),
        message: `فشل فتح المتصفح: ${launchRes.error?.reason || launchRes.error}`,
      });
    }

    return buildToolResult({
      success: true,
      verified: true,
      state: 'opened',
      action: 'open_browser_url',
      details: { url: targetUrl, incognito: Boolean(incognito), method: launchRes.method, foreground: Boolean(launchRes.foreground) },
      url: targetUrl,
      incognito: Boolean(incognito),
      method: launchRes.method,
      pid: launchRes.pid || null,
      foreground: Boolean(launchRes.foreground),
      message: `تم فتح ${targetUrl}${incognito ? ' في وضع التصفح الخفي (Incognito)' : ''} بنجاح.`,
    });
  },
});

/**
 * AI Tool: Execute browser tab actions with GetForegroundWindow guard before sending Ctrl+W
 */
export const browserTabAction = tool({
  description:
    'التحكم في تبويبات المتصفح: close_current_tab لإغلاق التاب الحالي (يرفض التنفيذ إذا لم تكن النافذة الأمامية متصفحاً) أو إغلاق تاب موقع محدد بتمرير targetTitle (مثل YouTube أو LinkedIn)، new_tab لفتح تاب جديد، reopen_closed_tab لإعادة فتح تاب مغلق، refresh_tab لتحديث الصفحة.',
  inputSchema: z.object({
    action: z
      .enum(['close_current_tab', 'new_tab', 'reopen_closed_tab', 'refresh_tab'])
      .describe('الإجراء المطلوب على التبويب'),
    targetTitle: z
      .string()
      .optional()
      .describe(
        'اختياري: اسم الموقع المراد إغلاق التاب الخاص به إذا حدده المستخدم (مثل YouTube أو LinkedIn أو GitHub)'
      ),
  }),
  execute: async ({ action, targetTitle }) => {
    const cleanTarget = normalizeTabTargetTitle(targetTitle);

    // Targeted tab closing: locate browser window with matching MainWindowTitle, bring to foreground, verify, send Ctrl+W
    if (action === 'close_current_tab' && cleanTarget) {
      const safePattern = cleanTarget.replace(/'/g, "''");
      const psTargetedScript = [
        'Add-Type -TypeDefinition @"',
        'using System;',
        'using System.Runtime.InteropServices;',
        'public class Win32TabFocus {',
        '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
        '  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);',
        '}',
        '"@;',
        `$procs = Get-Process -Name chrome,msedge,brave,firefox -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -match '${safePattern}' };`,
        'if (-not $procs) { Write-Output "NOT_FOUND"; exit 0 }',
        '$win = $procs | Select-Object -First 1;',
        '[Win32TabFocus]::ShowWindowAsync($win.MainWindowHandle, 9) | Out-Null;',
        '[Win32TabFocus]::SetForegroundWindow($win.MainWindowHandle) | Out-Null;',
        'Start-Sleep -Milliseconds 180;',
        "(New-Object -ComObject WScript.Shell).SendKeys('^w');",
        'Write-Output ("CLOSED:" + $win.MainWindowTitle);',
      ].join('\n');

      const encodedCommand = Buffer.from(psTargetedScript, 'utf16le').toString('base64');

      return new Promise((resolve) => {
        exec(
          `powershell -NoProfile -EncodedCommand ${encodedCommand}`,
          { shell: 'cmd.exe', timeout: 7000 },
          (err, stdout) => {
            if (err) {
              resolve(
                buildToolResult({
                  success: false,
                  verified: false,
                  state: 'failed',
                  action,
                  targetTitle: cleanTarget,
                  error: {
                    code: 'TAB_CLOSE_FAILED',
                    reason: err.message,
                    recoveryHint: 'تأكد من أن المتصفح مفتوح وحاول مرة أخرى.',
                  },
                  message: `تعذر البحث عن نافذة (${cleanTarget}): ${err.message}`,
                })
              );
              return;
            }

            const out = (stdout || '').trim();
            if (out.includes('NOT_FOUND') || !out.includes('CLOSED:')) {
              resolve(
                buildToolResult({
                  success: false,
                  verified: false,
                  state: 'not_found',
                  action,
                  targetTitle: cleanTarget,
                  found: false,
                  error: {
                    code: 'TAB_NOT_FOUND',
                    reason: `لم يتم العثور على تبويب نشط بعنوان "${cleanTarget}" في المتصفح.`,
                    recoveryHint: 'تأكد أن التبويب مفتوح أو نشط في المتصفح.',
                  },
                  message: `لم يتم العثور على تبويب نشط بعنوان "${cleanTarget}" في المتصفح حالياً.`,
                })
              );
              return;
            }

            const closedTitle = out.split('CLOSED:')[1]?.trim() || cleanTarget;
            resolve(
              buildToolResult({
                success: true,
                verified: true,
                state: 'closed',
                action,
                targetTitle: cleanTarget,
                closedWindow: closedTitle,
                message: `تم تفعيل نافذة (${closedTitle}) وإغلاق تبويب ${cleanTarget} بنجاح.`,
              })
            );
          }
        );
      });
    }

    const sendKeyMap = {
      close_current_tab: '^w',
      new_tab: '^t',
      reopen_closed_tab: '^+t',
      refresh_tab: '{F5}',
    };

    const keys = sendKeyMap[action];
    if (!keys) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'invalid_action',
        error: {
          code: 'UNSUPPORTED_TAB_ACTION',
          reason: `إجراء تاب غير مدعوم: ${action}`,
          recoveryHint: 'استخدم close_current_tab أو new_tab أو reopen_closed_tab أو refresh_tab.',
        },
        message: `إجراء تاب غير مدعوم: ${action}`,
      });
    }

    // Ground-truth Foreground Window check: refuse Ctrl+W (and tab shortcuts) if active window is not a browser
    const fgInfo = await getForegroundWindowInfo();
    if (!fgInfo.isBrowser) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'blocked',
        action,
        foregroundProcess: fgInfo.processName || null,
        error: {
          code: 'NOT_BROWSER_FOREGROUND',
          reason: `النافذة النشطة حالياً (${fgInfo.processName || 'غير معروفة'}) ليست متصفحاً مدعوماً (chrome, msedge, brave, firefox)، تم رفض إرسال الاختصار لحماية نوافذك.`,
          recoveryHint: 'اجعل نافذة المتصفح هي النافذة النشطة أولاً ثم أعد المحاولة.',
        },
        message: 'مفيش متصفح في المقدمة دلوقتي، افتح المتصفح الأول عشان مقفلش برنامج تاني بالغلط.',
      });
    }

    const psCmd = `powershell -NoProfile -Command "(New-Object -ComObject WScript.Shell).SendKeys('${keys}')"`;

    return new Promise((resolve) => {
      exec(psCmd, { shell: 'cmd.exe', timeout: 5000 }, (err) => {
        if (err) {
          resolve(
            buildToolResult({
              success: false,
              verified: false,
              state: 'failed',
              action,
              error: {
                code: 'TAB_ACTION_FAILED',
                reason: err.message,
                recoveryHint: 'تأكد من أن المتصفح نشط وحاول مرة أخرى.',
              },
              message: `فشل تنفيذ إجراء التبويب (${action}): ${err.message}`,
            })
          );
        } else {
          resolve(
            buildToolResult({
              success: true,
              verified: true,
              state: 'completed',
              action,
              foregroundProcess: fgInfo.processName,
              message: `تم تنفيذ (${action}) على المتصفح بنجاح.`,
            })
          );
        }
      });
    });
  },
});
