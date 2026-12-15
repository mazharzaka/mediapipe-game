import { tool } from 'ai';
import { z } from 'zod';
import { exec, execFile, execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { buildToolResult } from '../utils/windowsShell.js';

const ALIASES_PATH = path.resolve(process.cwd(), 'server/config/appAliases.json');
const ZAZA_PROCESS_NAMES = ['node.exe', 'vite.exe', 'electron.exe'];

export const appLauncher = tool({
  description:
    'فتح وإغلاق البرامج والمواقع: فتح تطبيق بالاسم (بما في ذلك اختصارات الديسكتوب والتحميلات)، إغلاق تطبيق، إغلاق تابة متصفح، فتح يوتيوب، وفتح رابط.',
  inputSchema: z.object({
    action: z.enum(['open_app', 'close_app', 'close_browser_tab', 'play_youtube', 'open_url']),
    app: z.string().optional().describe('اسم التطبيق أو الاسم المستعار'),
    url: z.string().optional().describe('الرابط المراد فتحه'),
    query: z.string().optional().describe('عبارة بحث يوتيوب'),
  }),
  execute: async ({ action, app, url, query }) => {
    if (action === 'open_app') {
      return openApp(app);
    }
    if (action === 'close_app') {
      return closeApp(app);
    }
    if (action === 'close_browser_tab') {
      return closeBrowserTab();
    }
    if (action === 'play_youtube') {
      return playYouTube(query);
    }
    if (action === 'open_url') {
      return openUrl(url);
    }
    return buildToolResult({
      success: false, verified: false, state: 'failed',
      message: 'إجراء غير معترف به.',
      error: { code: 'UNKNOWN_ACTION', reason: `الإجراء "${action}" غير مدعوم.` },
    });
  },
});

function loadAliases() {
  try {
    if (!fs.existsSync(ALIASES_PATH)) return { aliases: {}, builtIn: {} };
    const raw = fs.readFileSync(ALIASES_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return { aliases: {}, builtIn: {} };
  }
}

function resolveAppPath(appName) {
  const aliases = loadAliases();
  const norm = (appName || '').trim();
  if (!norm) return null;

  for (const [key, val] of Object.entries(aliases.aliases || {})) {
    if (key === norm || norm.includes(key) || key.includes(norm)) {
      return { type: val.type, path: val.path, label: val.label || key };
    }
  }

  for (const [key, val] of Object.entries(aliases.builtIn || {})) {
    if (key === norm || norm.includes(key) || key.includes(norm)) {
      return { type: val.type, path: val.path, label: val.label || key };
    }
  }

  const searchDirs = [
    path.join(os.homedir(), 'Desktop'),
    path.join(os.homedir(), 'Downloads'),
    path.join(os.homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    'C:\\Users\\Public\\Desktop',
  ];

  const SYSTEM_APPS = {
    notepad: 'notepad.exe',
    'نوت باد': 'notepad.exe',
    'نوتباد': 'notepad.exe',
    'المفكرة': 'notepad.exe',
    calc: 'calc.exe',
    calculator: 'calc.exe',
    'الآلة الحاسبة': 'calc.exe',
    mspaint: 'mspaint.exe',
    paint: 'mspaint.exe',
    'الرسام': 'mspaint.exe',
    cmd: 'cmd.exe',
  };

  const nameLower = norm.toLowerCase();
  const sysExe = SYSTEM_APPS[nameLower];
  if (sysExe) {
    return { type: 'executable', path: sysExe, label: sysExe };
  }

  for (const dir of searchDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const entryLower = entry.name.toLowerCase();
        if (entryLower.includes(nameLower) && (entryLower.endsWith('.exe') || entryLower.endsWith('.lnk'))) {
          return { type: entryLower.endsWith('.lnk') ? 'shortcut' : 'executable', path: full, label: entry.name };
        }
      }
    } catch { }
  }

  // Fallback: search Windows PATH via where.exe
  if (/^[a-zA-Z0-9_.-]+$/.test(norm)) {
    try {
      const out = execFileSync('where.exe', [norm], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
      const firstMatch = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      if (firstMatch) {
        return { type: 'executable', path: firstMatch, label: path.basename(firstMatch) };
      }
    } catch { }
  }

  return null;
}

async function openApp(appName) {
  if (!appName) {
    return buildToolResult({ success: false, verified: false, state: 'failed', message: 'اسم التطبيق مطلوب.', error: { code: 'MISSING_APP', reason: 'أضف اسم البرنامج.', recoveryHint: 'قل: افتح في اس كود' } });
  }

  const resolved = resolveAppPath(appName);
  if (!resolved) {
    return buildToolResult({ success: false, verified: false, state: 'not_found', message: `مش لاقيين برنامج "${appName}" يا ريس.`, error: { code: 'APP_NOT_FOUND', reason: `التطبيق "${appName}" غير موجود.` } });
  }

  const cmd = resolved.type === 'url'
    ? `rundll32.exe url.dll,FileProtocolHandler "${resolved.path}"`
    : `"${resolved.path}"`;

  return new Promise((resolve) => {
    exec(cmd, { shell: 'cmd.exe', timeout: 5000 }, (err) => {
      if (err) {
        resolve(buildToolResult({ success: false, verified: false, state: 'failed', message: `فشل فتح ${resolved.label || appName}.`, error: { code: 'APP_OPEN_FAILED', reason: err.message, recoveryHint: 'تأكد من مسار البرنامج.' } }));
      } else {
        resolve(buildToolResult({ success: true, verified: true, state: 'completed', message: `حالا يا ريس، فتحتلك ${resolved.label || appName}.` }));
      }
    });
  });
}

function closeApp(appName) {
  if (!appName) {
    return buildToolResult({ success: false, verified: false, state: 'failed', message: 'اسم التطبيق مطلوب للإغلاق.', error: { code: 'MISSING_APP', reason: 'أضف اسم البرنامج.', recoveryHint: 'قل: اقفل الآلة الحاسبة' } });
  }

  const norm = appName.toLowerCase();
  if (ZAZA_PROCESS_NAMES.some((p) => norm.includes(p))) {
    return buildToolResult({ success: false, verified: false, state: 'blocked', message: 'لا puedo إغلاق عملية زازا نفسها.', error: { code: 'SELF_TERMINATION_BLOCKED', reason: 'إغلاق عملية الخادم محظور للأمان.' } });
  }

  const imgName = norm.includes('.exe') ? norm : `${norm}.exe`;
  return new Promise((resolve) => {
    exec(`taskkill /IM "${imgName}" /F`, { shell: 'cmd.exe', timeout: 5000 }, (err, stdout) => {
      if (err) {
        resolve(buildToolResult({ success: false, verified: false, state: 'failed', message: `فشل إغلاق ${appName}.`, error: { code: 'APP_CLOSE_FAILED', reason: err.message, recoveryHint: 'تأكد من أن البرنامج شغال.' } }));
      } else {
        resolve(buildToolResult({ success: true, verified: true, state: 'completed', message: `تم إغلاق ${appName}.` }));
      }
    });
  });
}

function closeBrowserTab() {
  const psScript = `
$sig = '[DllImport("user32.dll")] public static extern IntPtr FindWindow(string lpClassName, string lpWindowName); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);';
Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public class B { $sig }" -ErrorAction SilentlyContinue;
$procs = Get-Process -Name chrome,msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1;
if ($procs) {
  [B]::SetForegroundWindow($procs.MainWindowHandle) | Out-Null;
  Start-Sleep -Milliseconds 300;
  [B]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero);
  [B]::keybd_event(0x57, 0, 0, [UIntPtr]::Zero);
  [B]::keybd_event(0x57, 0, 2, [UIntPtr]::Zero);
  [B]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero);
}
`;

  return new Promise((resolve) => {
    exec(`powershell -NoProfile -Command "${psScript.replace(/"/g, '\\"')}"`, { shell: 'cmd.exe', timeout: 5000 }, (err) => {
      if (err) {
        resolve(buildToolResult({ success: false, verified: false, state: 'failed', message: 'فشل إغلاق تابة المتصفح.', error: { code: 'TAB_CLOSE_FAILED', reason: err.message, recoveryHint: 'تأكد من فتح كروم أو إيدج.' } }));
      } else {
        resolve(buildToolResult({ success: true, verified: true, state: 'completed', message: 'حالا يا ريس، قفلتلك تابة الكروم.' }));
      }
    });
  });
}

function playYouTube(query) {
  if (!query) {
    return buildToolResult({ success: false, verified: false, state: 'failed', message: 'عبارة البحث مطلوبة.', error: { code: 'MISSING_QUERY', reason: 'أضف عبارة البحث.', recoveryHint: 'قل: شغل لي فيديو طبخ' } });
  }
  const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  return new Promise((resolve) => {
    exec(`rundll32.exe url.dll,FileProtocolHandler "${searchUrl}"`, { shell: 'cmd.exe', timeout: 5000 }, (err) => {
      if (err) {
        resolve(buildToolResult({ success: false, verified: false, state: 'failed', message: 'فشل فتح يوتيوب.', error: { code: 'YT_OPEN_FAILED', reason: err.message, recoveryHint: 'تأكد من وجود متصفح.' } }));
      } else {
        resolve(buildToolResult({ success: true, verified: true, state: 'completed', message: `تم فتح نتائج البحث على يوتيوب لـ "${query}".` }));
      }
    });
  });
}

function openUrl(targetUrl) {
  if (!targetUrl) {
    return buildToolResult({ success: false, verified: false, state: 'failed', message: 'الرابط مطلوب.', error: { code: 'MISSING_URL', reason: 'أضف الرابط.', recoveryHint: 'قل: افتح جوجل' } });
  }
  const finalUrl = targetUrl.startsWith('http') ? targetUrl : `https://${targetUrl}`;
  return new Promise((resolve) => {
    exec(`rundll32.exe url.dll,FileProtocolHandler "${finalUrl}"`, { shell: 'cmd.exe', timeout: 5000 }, (err) => {
      if (err) {
        resolve(buildToolResult({ success: false, verified: false, state: 'failed', message: 'فشل فتح الرابط.', error: { code: 'URL_OPEN_FAILED', reason: err.message, recoveryHint: 'تأكد من صحة الرابط.' } }));
      } else {
        resolve(buildToolResult({ success: true, verified: true, state: 'completed', message: 'تم فتح الرابط.' }));
      }
    });
  });
}