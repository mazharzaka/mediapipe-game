import { tool } from 'ai';
import { z } from 'zod';
import { exec, execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { buildToolResult } from '../utils/windowsShell.js';
import { getDb, normalizeLookupText } from '../memoryStore.js';

const PROTECTED_PROCESSES = new Set([
  'explorer.exe',
  'node.exe',
  'svchost.exe',
  'csrss.exe',
  'wininit.exe',
  'lsass.exe',
  'dwm.exe',
  'services.exe',
  'winlogon.exe',
]);

const SYSTEM_APPS = {
  notepad: 'notepad.exe',
  'نوت باد': 'notepad.exe',
  'النوت باد': 'notepad.exe',
  'نوتباد': 'notepad.exe',
  'النوتباد': 'notepad.exe',
  'المفكرة': 'notepad.exe',
  'مفكرة': 'notepad.exe',
  calc: 'calc.exe',
  calculator: 'calc.exe',
  'الآلة الحاسبة': 'calc.exe',
  'الاله الحاسبه': 'calc.exe',
  'حاسبة': 'calc.exe',
  'حاسبه': 'calc.exe',
  mspaint: 'mspaint.exe',
  paint: 'mspaint.exe',
  'الرسام': 'mspaint.exe',
  'رسام': 'mspaint.exe',
  taskmgr: 'taskmgr.exe',
  'تاسك مانجر': 'taskmgr.exe',
  'مدير المهام': 'taskmgr.exe',
  explorer: 'explorer.exe',
  'ماي بي سي': 'explorer.exe',
  'اكسبلورر': 'explorer.exe',
  'الملفات': 'explorer.exe',
  cmd: 'cmd.exe',
  'ترمينال': 'cmd.exe',
  chrome: 'chrome.exe',
  'كروم': 'chrome.exe',
  'جوجل كروم': 'chrome.exe',
  edge: 'msedge.exe',
  msedge: 'msedge.exe',
  'ايدج': 'msedge.exe',
  vscode: 'code',
  code: 'code',
  'في اس كود': 'code',
  'فيجوال ستوديو': 'code',
  cursor: 'cursor',
  'كيرسور': 'cursor',
  antigravity: 'antigravity',
  'انتي جرافيتي': 'antigravity',
  postman: 'postman',
  'بوستمان': 'postman',
  zk: 'zk',
  zktime: 'zk',
  'زد كي': 'zk',
  anydesk: 'anydesk',
  'اني ديسك': 'anydesk',
};

// Map logical app names to actual Windows process image names for tasklist/taskkill
const PROCESS_IMAGE_MAP = {
  'calc': ['CalculatorApp.exe', 'calc.exe'],
  'calculator': ['CalculatorApp.exe', 'calc.exe'],
  'calc.exe': ['CalculatorApp.exe', 'calc.exe'],
  'edge': ['msedge.exe'],
  'msedge': ['msedge.exe'],
  'msedge.exe': ['msedge.exe'],
  'chrome': ['chrome.exe'],
  'chrome.exe': ['chrome.exe'],
  'vscode': ['Code.exe'],
  'code': ['Code.exe'],
  'code.exe': ['Code.exe'],
  'cursor': ['Cursor.exe'],
  'cursor.exe': ['Cursor.exe'],
  'antigravity': ['Antigravity.exe'],
  'postman': ['Postman.exe'],
  'anydesk': ['AnyDesk.exe'],
  'zk': ['ZKTime.exe', 'zk.exe'],
};

export const appLauncher = tool({
  description:
    'فتح وإغلاق البرامج والمواقع: فتح تطبيق بالاسم (أو اختصار محفوظ)، إغلاق تطبيق (طبيعي أو إجباري)، إغلاق تابة متصفح، فتح يوتيوب، فتح رابط، وحفظ اختصار جديد.',
  inputSchema: z.object({
    action: z.enum([
      'open_app',
      'close_app',
      'close_browser_tab',
      'play_youtube',
      'open_url',
      'save_alias',
    ]),
    app: z.string().optional().describe('اسم التطبيق النظيف أو الاسم المستعار بدون كلمات حشوية (مثلاً من "افتح برنامج الرسام" أو "افتح البرنامج اللي برسم بيه" استخرج "mspaint" أو "الرسام")'),
    mode: z.enum(['graceful', 'kill']).optional().default('graceful').describe('وضع الإغلاق: طبيعي أو إجباري'),
    url: z.string().optional().describe('الرابط المراد فتحه'),
    query: z.string().optional().describe('عبارة بحث يوتيوب'),
    alias: z.string().optional().describe('الاسم المستعار للاختصار'),
    target_path: z.string().optional().describe('مسار البرنامج أو الاختصار'),
  }),
  execute: async ({ action, app, mode = 'graceful', url, query, alias, target_path }) => {
    if (action === 'open_app') {
      return openApp(app);
    }
    if (action === 'close_app') {
      return closeApp(app, mode);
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
    if (action === 'save_alias') {
      return saveAlias(alias || app, target_path || url);
    }
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: 'إجراء غير معترف به.',
      error: { code: 'UNKNOWN_ACTION', reason: `الإجراء "${action}" غير مدعوم.` },
    });
  },
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRunningProcesses() {
  try {
    const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const procs = new Set();
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^"([^"]+)"/);
      if (m) procs.add(m[1].toLowerCase());
    }
    return procs;
  } catch {
    return new Set();
  }
}

function getAppAliasFromDb(appName) {
  try {
    const db = getDb();
    const norm = normalizeLookupText(appName);
    const exact = db.prepare('SELECT alias, target_path FROM app_aliases WHERE lower(alias) = ?').get(norm);
    if (exact) return exact;

    const all = db.prepare('SELECT alias, target_path FROM app_aliases').all();
    for (const row of all) {
      if (normalizeLookupText(row.alias) === norm) {
        return row;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function scanDirectoryForApp(dir, nameLower, depth = 1, maxDepth = 1) {
  if (!fs.existsSync(dir)) return null;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    // Exact match first
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const entryLower = entry.name.toLowerCase();
      const base = path.basename(entryLower, path.extname(entryLower));
      if (base === nameLower && (entryLower.endsWith('.exe') || entryLower.endsWith('.lnk') || entryLower.endsWith('.bat'))) {
        return path.join(dir, entry.name);
      }
    }
    // Partial match
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const entryLower = entry.name.toLowerCase();
      if (entryLower.includes(nameLower) && (entryLower.endsWith('.exe') || entryLower.endsWith('.lnk') || entryLower.endsWith('.bat'))) {
        return path.join(dir, entry.name);
      }
    }
    // Recurse if within maxDepth
    if (depth < maxDepth) {
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
          const found = scanDirectoryForApp(path.join(dir, entry.name), nameLower, depth + 1, maxDepth);
          if (found) return found;
        }
      }
    }
  } catch {
    // ignore permission errors
  }
  return null;
}

function resolveAppPathsRegistry(nameLower) {
  const exeName = nameLower.endsWith('.exe') ? nameLower : `${nameLower}.exe`;
  const regKeys = [
    `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
    `HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
  ];
  for (const key of regKeys) {
    try {
      const out = execFileSync('reg', ['query', key, '/ve'], {
        encoding: 'utf8',
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const match = out.match(/REG_(?:SZ|EXPAND_SZ)\s+(.+)/i);
      if (match && match[1]) {
        const cleaned = match[1].trim().replace(/^"|"$/g, '');
        if (cleaned) return cleaned;
      }
    } catch {
      // not found in this key
    }
  }
  return null;
}

export function hasConfirmedAppMatch(appName) {
  return resolveAppPath(appName) !== null;
}

function resolveAppPath(appName) {
  const raw = (appName || '').trim();
  if (!raw) return null;

  // 1. Check app_aliases in zaza.db
  const dbAlias = getAppAliasFromDb(raw);
  if (dbAlias && dbAlias.target_path) {
    const target = dbAlias.target_path.trim();
    const type = /^https?:\/\//i.test(target)
      ? 'url'
      : target.toLowerCase().endsWith('.lnk')
        ? 'shortcut'
        : target.toLowerCase().endsWith('.bat')
          ? 'batch'
          : 'executable';
    return { type, path: target, label: dbAlias.alias };
  }

  // 2. Check SYSTEM_APPS dictionary
  const norm = normalizeLookupText(raw);
  const nameLower = raw.toLowerCase();
  const sysTarget = SYSTEM_APPS[nameLower] || SYSTEM_APPS[norm];
  if (sysTarget) {
    return { type: 'executable', path: sysTarget, label: raw };
  }

  // 3. Dynamic Scanner: Desktop, Downloads, Start Menu (ProgramData & AppData), D:\projects (depth 2)
  const scanTargets = [
    { dir: path.join(os.homedir(), 'Desktop'), maxDepth: 1 },
    { dir: 'C:\\Users\\Public\\Desktop', maxDepth: 1 },
    { dir: path.join(os.homedir(), 'Downloads'), maxDepth: 1 },
    { dir: path.join(os.homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs'), maxDepth: 2 },
    { dir: 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs', maxDepth: 2 },
    { dir: 'D:\\projects', maxDepth: 2 },
  ];

  for (const target of scanTargets) {
    const found = scanDirectoryForApp(target.dir, nameLower, 1, target.maxDepth);
    if (found) {
      const lower = found.toLowerCase();
      const type = lower.endsWith('.lnk') ? 'shortcut' : lower.endsWith('.bat') ? 'batch' : 'executable';
      return { type, path: found, label: path.basename(found) };
    }
  }

  // 4. where.exe
  if (/^[a-zA-Z0-9_.-]+$/.test(raw)) {
    try {
      const out = execFileSync('where.exe', [raw], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const firstMatch = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      if (firstMatch) {
        return { type: 'executable', path: firstMatch, label: path.basename(firstMatch) };
      }
    } catch {
      // not in PATH
    }
  }

  // 5. Windows App Paths registry
  if (/^[a-zA-Z0-9_.-]+$/.test(raw)) {
    const regPath = resolveAppPathsRegistry(nameLower);
    if (regPath) {
      return { type: 'executable', path: regPath, label: path.basename(regPath) };
    }
  }

  return null;
}

function getExpectedProcessNames(resolvedPath) {
  const base = path.basename(resolvedPath).toLowerCase();
  if (PROCESS_IMAGE_MAP[base]) {
    return PROCESS_IMAGE_MAP[base].map((p) => p.toLowerCase());
  }
  if (base.endsWith('.exe')) return [base];
  return [`${base}.exe`];
}

async function openApp(appName) {
  if (!appName) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: 'اسم التطبيق مطلوب.',
      error: { code: 'MISSING_APP', reason: 'أضف اسم البرنامج.', recoveryHint: 'قل: افتح في اس كود' },
    });
  }

  const resolved = resolveAppPath(appName);
  if (!resolved) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'not_found',
      message: `مش لاقيين برنامج "${appName}" يا ريس.`,
      error: { code: 'APP_NOT_FOUND', reason: `التطبيق "${appName}" غير موجود.` },
    });
  }

  if (resolved.type === 'url') {
    return openUrl(resolved.path);
  }

  const cmd = resolved.type === 'shortcut' || resolved.type === 'batch'
    ? `start "" "${resolved.path}"`
    : `start "" "${resolved.path}"`;

  const launchOk = await new Promise((resolve) => {
    exec(cmd, { shell: 'cmd.exe', timeout: 5000 }, (err) => {
      resolve(!err);
    });
  });

  if (!launchOk) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: `فشل فتح ${resolved.label || appName}.`,
      error: { code: 'APP_OPEN_FAILED', reason: 'تعذر تشغيل البرنامج.', recoveryHint: 'تأكد من مسار البرنامج.' },
    });
  }

  // Verify-After-Act: wait 1000ms and check tasklist
  await sleep(1000);
  if (resolved.type === 'shortcut' || resolved.type === 'batch') {
    return buildToolResult({
      success: true,
      verified: true,
      state: 'completed',
      message: `حالا يا ريس، فتحتلك ${resolved.label || appName}.`,
    });
  }

  const expectedProcs = getExpectedProcessNames(resolved.path);
  const running = getRunningProcesses();
  const isRunning = expectedProcs.some((p) => running.has(p));

  return buildToolResult({
    success: true,
    verified: isRunning,
    state: isRunning ? 'completed' : 'launched_unverified',
    message: `حالا يا ريس، فتحتلك ${resolved.label || appName}.`,
  });
}

function resolveCloseTargets(appName) {
  const raw = (appName || '').trim();
  const norm = normalizeLookupText(raw);
  const lower = raw.toLowerCase();

  const dbAlias = getAppAliasFromDb(raw);
  let target = dbAlias?.target_path || SYSTEM_APPS[lower] || SYSTEM_APPS[norm] || raw;

  const base = path.basename(target).toLowerCase();
  if (PROCESS_IMAGE_MAP[base]) {
    return PROCESS_IMAGE_MAP[base];
  }
  return [base.endsWith('.exe') ? base : `${base}.exe`];
}

async function closeApp(appName, mode = 'graceful') {
  if (!appName) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: 'اسم التطبيق مطلوب للإغلاق.',
      error: { code: 'MISSING_APP', reason: 'أضف اسم البرنامج.', recoveryHint: 'قل: اقفل الآلة الحاسبة' },
    });
  }

  const targets = resolveCloseTargets(appName);

  // Check PROTECTED_PROCESSES
  for (const img of targets) {
    if (PROTECTED_PROCESSES.has(img.toLowerCase())) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'blocked',
        message: `ممنوع إغلاق العملية الحرجة (${img}) حفاظاً على استقرار النظام.`,
        error: { code: 'PROTECTED_PROCESS_BLOCKED', reason: `العملية "${img}" محمية ولا يمكن إغلاقها.` },
      });
    }
  }

  const forceFlag = mode === 'kill' ? '/F /T ' : '';
  let anyKilled = false;
  let accessDenied = false;

  for (const img of targets) {
    const imgForceFlag = mode === 'kill' || img.toLowerCase() === 'calculatorapp.exe' ? '/F /T ' : '';
    const result = await new Promise((resolve) => {
      exec(`taskkill ${imgForceFlag}/IM "${img}"`, { shell: 'cmd.exe', timeout: 5000 }, (err, _stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, denied: false });
          return;
        }
        const errText = `${stderr || ''} ${err.message || ''}`;
        const denied = /access is denied/i.test(errText);
        resolve({ ok: false, denied });
      });
    });
    if (result.ok) anyKilled = true;
    if (result.denied) accessDenied = true;
  }

  // Verify-After-Act: wait 600ms and check tasklist
  await sleep(600);
  const running = getRunningProcesses();
  const stillRunning = targets.some((img) => running.has(img.toLowerCase()));

  if (!stillRunning && anyKilled) {
    return buildToolResult({
      success: true,
      verified: true,
      state: 'completed',
      message: mode === 'kill' ? `تم إنهاء ${appName} إجبارياً.` : `تم إغلاق ${appName}.`,
    });
  }

  if (accessDenied && stillRunning) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'blocked',
      message: 'تعذر إغلاق البرنامج لأنه يعمل بصلاحيات المسؤول (Admin).',
      error: { code: 'ACCESS_DENIED', reason: 'البرنامج يعمل بصلاحيات المسؤول (Admin).' },
    });
  }

  return buildToolResult({
    success: false,
    verified: false,
    state: 'failed',
    message: `فشل إغلاق ${appName}.`,
    error: { code: 'APP_CLOSE_FAILED', reason: stillRunning ? 'العملية ما زالت قيد التشغيل.' : 'تأكد من أن البرنامج شغال.' },
  });
}

function closeBrowserTab() {
  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
$sig = '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);'
Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public class BWin { $sig }" -ErrorAction SilentlyContinue
$procs = Get-Process -Name chrome,msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($procs) {
  [BWin]::SetForegroundWindow($procs.MainWindowHandle) | Out-Null
  Start-Sleep -Milliseconds 250
  [System.Windows.Forms.SendKeys]::SendWait('^w')
} else {
  exit 1
}
`;

  return new Promise((resolve) => {
    exec(`powershell -NoProfile -Command "${psScript.replace(/"/g, '\\"')}"`, { shell: 'cmd.exe', timeout: 5000 }, (err) => {
      if (err) {
        resolve(buildToolResult({
          success: false,
          verified: false,
          state: 'failed',
          message: 'فشل إغلاق تابة المتصفح.',
          error: { code: 'TAB_CLOSE_FAILED', reason: err.message, recoveryHint: 'تأكد من فتح كروم أو إيدج.' },
        }));
      } else {
        resolve(buildToolResult({
          success: true,
          verified: true,
          state: 'completed',
          message: 'حالا يا ريس، قفلتلك تابة المتصفح.',
        }));
      }
    });
  });
}

async function playYouTube(query) {
  if (!query) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: 'عبارة البحث مطلوبة.',
      error: { code: 'MISSING_QUERY', reason: 'أضف عبارة البحث.', recoveryHint: 'قل: شغل لي فيديو طبخ' },
    });
  }

  const wantsLatest = /آخر فيديو|اخر فيديو|احدث فيديو|أحدث فيديو/i.test(query);
  const sortParam = wantsLatest ? '&sp=CAI%253D' : '';
  const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}${sortParam}`;
  let targetUrl = searchUrl;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(searchUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
    });
    clearTimeout(timer);
    if (res.ok) {
      const html = await res.text();
      const match = html.match(/"videoId":"([a-zA-Z0-9_-]{11})"/);
      if (match && match[1]) {
        targetUrl = `https://www.youtube.com/watch?v=${match[1]}`;
      }
    }
  } catch {
    // Fallback to searchUrl
  }

  return new Promise((resolve) => {
    exec(`rundll32.exe url.dll,FileProtocolHandler "${targetUrl}"`, { shell: 'cmd.exe', timeout: 5000 }, (err) => {
      if (err) {
        resolve(buildToolResult({
          success: false,
          verified: false,
          state: 'failed',
          message: 'فشل فتح يوتيوب.',
          error: { code: 'YT_OPEN_FAILED', reason: err.message, recoveryHint: 'تأكد من وجود متصفح.' },
        }));
      } else {
        resolve(buildToolResult({
          success: true,
          verified: true,
          state: 'completed',
          message: `تم تشغيل "${query}" على يوتيوب.`,
        }));
      }
    });
  });
}

function openUrl(targetUrl) {
  const raw = String(targetUrl || '').trim();
  if (!raw) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: 'الرابط مطلوب.',
      error: { code: 'MISSING_URL', reason: 'أضف الرابط.', recoveryHint: 'قل: افتح جوجل' },
    });
  }

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw);
  const candidate = hasScheme ? raw : `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: 'الرابط غير صالح.',
      error: { code: 'INVALID_URL', reason: `تنسيق الرابط غير صحيح: ${raw}` },
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: `بروتوكول غير مسموح (${parsed.protocol}) — يُسمح فقط بروابط http و https.`,
      error: {
        code: 'DISALLOWED_URL_PROTOCOL',
        reason: `تم رفض البروتوكول "${parsed.protocol}".`,
        recoveryHint: 'استخدم رابطاً يبدأ بـ https:// أو http:// فقط.',
      },
    });
  }

  const finalUrl = parsed.toString();
  return new Promise((resolve) => {
    exec(`rundll32.exe url.dll,FileProtocolHandler "${finalUrl}"`, { shell: 'cmd.exe', timeout: 5000 }, (err) => {
      if (err) {
        resolve(buildToolResult({
          success: false,
          verified: false,
          state: 'failed',
          message: 'فشل فتح الرابط.',
          error: { code: 'URL_OPEN_FAILED', reason: err.message, recoveryHint: 'تأكد من صحة الرابط.' },
        }));
      } else {
        resolve(buildToolResult({
          success: true,
          verified: true,
          state: 'completed',
          message: 'تم فتح الرابط.',
        }));
      }
    });
  });
}

function saveAlias(alias, targetPath) {
  const cleanAlias = (alias || '').trim();
  const cleanPath = (targetPath || '').trim().replace(/^["']+|["']+$/g, '').trim();
  if (!cleanAlias || !cleanPath) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: 'الاسم المستعار والمسار مطلوبان لحفظ الاختصار.',
      error: { code: 'MISSING_ALIAS_ARGS', reason: 'أدخل الاسم المستعار والمسار.' },
    });
  }

  try {
    const db = getDb();
    db.prepare(`
      INSERT INTO app_aliases (alias, target_path)
      VALUES (?, ?)
      ON CONFLICT(alias) DO UPDATE SET target_path = excluded.target_path
    `).run(cleanAlias, cleanPath);

    return buildToolResult({
      success: true,
      verified: true,
      state: 'completed',
      message: `تم حفظ الاختصار "${cleanAlias}" بنجاح.`,
    });
  } catch (err) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: 'فشل حفظ الاختصار في قاعدة البيانات.',
      error: { code: 'SAVE_ALIAS_FAILED', reason: err.message },
    });
  }
}
