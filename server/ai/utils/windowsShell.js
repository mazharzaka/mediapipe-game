import { execFile } from 'child_process';
import fs from 'fs';

/**
 * Standard tool result builder enforcing the unified contract:
 * { success, verified, state, error?: { code, reason, recoveryHint }, ...extra }
 */
export function buildToolResult({
  success,
  verified = false,
  state,
  error = null,
  ...extra
}) {
  const result = {
    success: Boolean(success),
    verified: Boolean(verified),
    state: state || (success ? 'completed' : 'failed'),
    ...extra,
  };

  if (error) {
    result.error =
      typeof error === 'object' && error !== null
        ? {
            code: error.code || 'TOOL_ERROR',
            reason: error.reason || error.message || 'حدث خطأ غير متوقع.',
            recoveryHint: error.recoveryHint || 'حاول مرة أخرى أو راجع المدخلات.',
          }
        : {
            code: 'TOOL_ERROR',
            reason: String(error),
            recoveryHint: 'حاول مرة أخرى أو راجع المدخلات.',
          };
  }

  return result;
}

/**
 * Opens a web URL (https?://) exclusively via rundll32.exe url.dll,FileProtocolHandler
 * with PowerShell Start-Process as fallback. Never passes URLs to explorer.exe.
 */
async function openUrlWithProtocolHandler(rawUrl) {
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return {
      success: false,
      verified: false,
      method: null,
      error: {
        code: 'INVALID_URL',
        reason: `الرابط غير صالح: ${rawUrl}`,
        recoveryHint: 'تأكد من أن الرابط يبدأ بـ https:// أو http:// ومُنسق بشكل صحيح.',
      },
    };
  }

  const finalUrl = parsedUrl.toString();

  // Primary: rundll32.exe url.dll,FileProtocolHandler (handles ?, =, &, and encoded Arabic queries cleanly)
  const rundllRes = await new Promise((resolve) => {
    try {
      execFile(
        'rundll32.exe',
        ['url.dll,FileProtocolHandler', finalUrl],
        { windowsHide: false, timeout: 6000 },
        (err) => {
          if (err) {
            resolve({ ok: false, error: err });
          } else {
            resolve({ ok: true, method: 'url_protocol_handler' });
          }
        }
      );
    } catch (err) {
      resolve({ ok: false, error: err });
    }
  });

  if (rundllRes.ok) {
    return {
      success: true,
      verified: true,
      method: rundllRes.method,
      url: finalUrl,
    };
  }

  // Fallback 1: Chrome executable
  const chromeExe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const chromeRes = await new Promise((resolve) => {
    try {
      execFile(chromeExe, [finalUrl], { windowsHide: false, timeout: 6000 }, (err) => {
        resolve(err ? { ok: false, error: err } : { ok: true, method: 'chrome_exe' });
      });
    } catch (err) {
      resolve({ ok: false, error: err });
    }
  });

  if (chromeRes.ok) {
    return {
      success: true,
      verified: true,
      method: chromeRes.method,
      url: finalUrl,
    };
  }

  // Fallback 2: PowerShell Start-Process
  const escaped = finalUrl.replace(/'/g, "''");
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', `Start-Process '${escaped}'`],
      { timeout: 6000 },
      (err, _stdout, stderr) => {
        if (err) {
          resolve({
            success: false,
            verified: false,
            method: 'powershell_start_process',
            url: finalUrl,
            error: {
              code: 'URL_OPEN_FAILED',
              reason: stderr?.trim() || err.message,
              recoveryHint: 'تأكد من وجود متصفح افتراضي مثبت على النظام.',
            },
          });
        } else {
          resolve({
            success: true,
            verified: true,
            method: 'powershell_start_process',
            url: finalUrl,
          });
        }
      }
    );
  });
}

/**
 * Opens a URL or local file/folder on Windows.
 * - URLs (/^https?:\/\//i): validated with new URL() and opened via rundll32 url.dll,FileProtocolHandler (never explorer.exe).
 * - Local paths: verified with fs.existsSync() first, then opened via explorer.exe with Start-Process fallback.
 */
export async function openWithWindowsShell(target) {
  const safeTarget = String(target || '').trim();
  if (!safeTarget) {
    return {
      success: false,
      verified: false,
      method: null,
      error: {
        code: 'EMPTY_TARGET',
        reason: 'المسار أو الرابط المطلوب فتحه فارغ.',
        recoveryHint: 'مرّر رابطاً أو مسار ملف صالحاً.',
      },
    };
  }

  // 1. Web URLs: strict protocol handler path (NEVER explorer.exe)
  if (/^https?:\/\//i.test(safeTarget)) {
    return openUrlWithProtocolHandler(safeTarget);
  }

  // 2. Local files / folders: must exist on disk before launching
  if (!fs.existsSync(safeTarget)) {
    return {
      success: false,
      verified: false,
      method: null,
      error: {
        code: 'FILE_NOT_FOUND',
        reason: `المسار غير موجود على القرص: ${safeTarget}`,
        recoveryHint: 'تأكد من صحة اسم الملف أو المجلد.',
      },
    };
  }

  // Primary for local files/folders: explorer.exe
  const explorerRes = await new Promise((resolve) => {
    try {
      execFile('explorer.exe', [safeTarget], { windowsHide: false, timeout: 6000 }, (err) => {
        // explorer.exe often exits with code 1 even when opening a folder/file successfully
        if (err && err.code !== 1 && err.code !== '1') {
          resolve({ ok: false, error: err });
        } else {
          resolve({ ok: true, method: 'explorer_exe' });
        }
      });
    } catch (err) {
      resolve({ ok: false, error: err });
    }
  });

  if (explorerRes.ok) {
    return {
      success: true,
      verified: true,
      method: explorerRes.method,
    };
  }

  // Fallback for local files/folders: PowerShell Start-Process
  const escaped = safeTarget.replace(/'/g, "''");
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', `Start-Process -FilePath '${escaped}'`],
      { timeout: 6000 },
      (err, _stdout, stderr) => {
        if (err) {
          resolve({
            success: false,
            verified: false,
            method: 'powershell_start_process',
            error: {
              code: err.code === 'EBUSY' ? 'FILE_LOCKED' : 'SHELL_OPEN_FAILED',
              reason: stderr?.trim() || err.message,
              recoveryHint: 'تأكد من صحة المسار وأعد المحاولة.',
            },
          });
        } else {
          resolve({
            success: true,
            verified: true,
            method: 'powershell_start_process',
          });
        }
      }
    );
  });
}

const SUPPORTED_BROWSERS = ['chrome', 'msedge', 'brave', 'firefox'];

/**
 * Checks the current Windows foreground window via GetForegroundWindow
 * and reports whether it belongs to a supported browser.
 */
export async function getForegroundWindowInfo() {
  const psScript = [
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class Win32FgCheck {',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
    '}',
    '"@;',
    '$hwnd = [Win32FgCheck]::GetForegroundWindow();',
    'if ($hwnd -eq [IntPtr]::Zero) { Write-Output "NONE|"; exit 0 }',
    '$pidOut = 0;',
    '[Win32FgCheck]::GetWindowThreadProcessId($hwnd, [ref]$pidOut) | Out-Null;',
    '$proc = Get-Process -Id $pidOut -ErrorAction SilentlyContinue;',
    'if ($proc) { Write-Output ($proc.ProcessName + "|" + $proc.MainWindowTitle) } else { Write-Output "UNKNOWN|" }',
  ].join('\n');

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { timeout: 3000 },
      (err, stdout) => {
        if (err) {
          resolve({ processName: '', windowTitle: '', isBrowser: false, error: err.message });
          return;
        }
        const raw = (stdout || '').trim();
        const [procPart = '', ...titleParts] = raw.split('|');
        const processName = procPart.trim().toLowerCase();
        const windowTitle = titleParts.join('|').trim();
        const isBrowser = SUPPORTED_BROWSERS.some((b) => processName.includes(b));
        resolve({ processName, windowTitle, isBrowser });
      }
    );
  });
}
