import { execFile } from 'child_process';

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
 * Opens a URL, file, or folder on Windows using execFile('explorer.exe', [target], { windowsHide: false })
 * with PowerShell Start-Process as fallback, avoiding cmd.exe start issues with spaces and '&'.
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

  // Primary: explorer.exe (handles URLs, files, folders, and spaces/ampersands safely via argv)
  const explorerRes = await new Promise((resolve) => {
    try {
      execFile('explorer.exe', [safeTarget], { windowsHide: false, timeout: 6000 }, (err) => {
        // Note: explorer.exe frequently exits with code 1 even when it successfully hands off to the shell.
        // Only treat ENOENT/EACCES/EBUSY/spawn failures or non-1 errors as actual failures.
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

  // Fallback: PowerShell Start-Process
  const escaped = safeTarget.replace(/'/g, "''");
  const psRes = await new Promise((resolve) => {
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
              recoveryHint: 'تأكد من صحة المسار أو الرابط وأعد المحاولة.',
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

  return psRes;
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
