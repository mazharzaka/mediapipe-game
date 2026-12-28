import { tool } from "ai";
import { z } from "zod";
import { exec, execFile, execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";
import { buildToolResult } from "../utils/windowsShell.js";
import {
  getDb,
  getAlias,
  listAliases,
  deleteAlias,
  listAppAliases,
  deleteAppAlias,
  clearPendingAppSuggestion,
  normalizeLookupText,
} from "../memoryStore.js";

const PROTECTED_PROCESSES = new Set([
  "explorer.exe",
  "node.exe",
  "svchost.exe",
  "csrss.exe",
  "wininit.exe",
  "lsass.exe",
  "dwm.exe",
  "services.exe",
  "winlogon.exe",
]);

export const SYSTEM_APPS = {
  notepad: "notepad.exe",
  "نوت باد": "notepad.exe",
  "النوت باد": "notepad.exe",
  نوتباد: "notepad.exe",
  النوتباد: "notepad.exe",
  المفكرة: "notepad.exe",
  مفكرة: "notepad.exe",
  calc: "calc.exe",
  calculator: "calc.exe",
  "الآلة الحاسبة": "calc.exe",
  "الاله الحاسبه": "calc.exe",
  حاسبة: "calc.exe",
  حاسبه: "calc.exe",
  mspaint: "mspaint.exe",
  paint: "mspaint.exe",
  الرسام: "mspaint.exe",
  رسام: "mspaint.exe",
  taskmgr: "taskmgr.exe",
  "تاسك مانجر": "taskmgr.exe",
  "مدير المهام": "taskmgr.exe",
  explorer: "explorer.exe",
  "ماي بي سي": "explorer.exe",
  "this pc": "explorer.exe",
  "ذيس بي سي": "explorer.exe",
  اكسبلورر: "explorer.exe",
  الملفات: "explorer.exe",
  cmd: "cmd.exe",
  ترمينال: "cmd.exe",
  "سي ام دي": "cmd.exe",
  "سي إم دي": "cmd.exe",
  powershell: "powershell.exe",
  "باور شيل": "powershell.exe",
  "control panel": "control.exe",
  "لوحة التحكم": "control.exe",
  chrome: "chrome.exe",
  كروم: "chrome.exe",
  "جوجل كروم": "chrome.exe",
  edge: "msedge.exe",
  msedge: "msedge.exe",
  ايدج: "msedge.exe",
  vscode:
    "C:\\Users\\mazha\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Visual Studio Code\\Visual Studio Code.lnk",
  code: "C:\\Users\\mazha\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Visual Studio Code\\Visual Studio Code.lnk",
  "في اس كود":
    "C:\\Users\\mazha\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Visual Studio Code\\Visual Studio Code.lnk",
  "فيجوال ستوديو":
    "C:\\Users\\mazha\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Visual Studio Code\\Visual Studio Code.lnk",
  "فيجوال ستوديو كود":
    "C:\\Users\\mazha\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Visual Studio Code\\Visual Studio Code.lnk",
  cursor: "C:\\Users\\mazha\\OneDrive\\Desktop\\Cursor.lnk",
  كيرسور: "C:\\Users\\mazha\\OneDrive\\Desktop\\Cursor.lnk",
  antigravity: "C:\\Users\\mazha\\OneDrive\\Desktop\\Antigravity IDE.lnk",
  "انتي جرافيتي": "C:\\Users\\mazha\\OneDrive\\Desktop\\Antigravity IDE.lnk",
  انتيجرافيتي: "C:\\Users\\mazha\\OneDrive\\Desktop\\Antigravity IDE.lnk",
  postman: "C:\\Users\\mazha\\OneDrive\\Desktop\\Postman.lnk",
  بوستمان: "C:\\Users\\mazha\\OneDrive\\Desktop\\Postman.lnk",
  "بوست مان": "C:\\Users\\mazha\\OneDrive\\Desktop\\Postman.lnk",
  figma: "C:\\Users\\mazha\\OneDrive\\Desktop\\Figma.lnk",
  فيجما: "C:\\Users\\mazha\\OneDrive\\Desktop\\Figma.lnk",
  mongodb: "C:\\Users\\mazha\\OneDrive\\Desktop\\MongoDBCompass.lnk",
  مونجو: "C:\\Users\\mazha\\OneDrive\\Desktop\\MongoDBCompass.lnk",
  "مونجو كومباس": "C:\\Users\\mazha\\OneDrive\\Desktop\\MongoDBCompass.lnk",
  erp: "C:\\Users\\mazha\\OneDrive\\Desktop\\erp_2018.exe - Shortcut.lnk",
  "اي ار بي":
    "C:\\Users\\mazha\\OneDrive\\Desktop\\erp_2018.exe - Shortcut.lnk",
  النظام: "C:\\Users\\mazha\\OneDrive\\Desktop\\erp_2018.exe - Shortcut.lnk",
  motrix:
    "C:\\Users\\mazha\\OneDrive\\Desktop\\Motrix-1.8.19-x64.exe - Shortcut.lnk",
  موتريكس:
    "C:\\Users\\mazha\\OneDrive\\Desktop\\Motrix-1.8.19-x64.exe - Shortcut.lnk",
  rustdesk: "C:\\Program Files\\RustDesk\\RustDesk.exe",
  "راست ديسك": "C:\\Program Files\\RustDesk\\RustDesk.exe",
  vlc: "C:\\Program Files\\VideoLAN\\VLC\\vlc.exe",
  "في ال سي": "C:\\Program Files\\VideoLAN\\VLC\\vlc.exe",
  word: "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Word.lnk",
  وورد: "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Word.lnk",
  excel: "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Excel.lnk",
  اكسيل: "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Excel.lnk",
  اكسل: "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Excel.lnk",
  powerpoint:
    "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\PowerPoint.lnk",
  باوربوينت:
    "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\PowerPoint.lnk",
  zk: "zk",
  zktime: "zk",
  "زد كي": "zk",
  anydesk: "anydesk",
  "اني ديسك": "anydesk",
};

// Map logical app names to actual Windows process image names for tasklist/taskkill
export const PROCESS_IMAGE_MAP = {
  calc: ["CalculatorApp.exe", "calc.exe"],
  calculator: ["CalculatorApp.exe", "calc.exe"],
  "calc.exe": ["CalculatorApp.exe", "calc.exe"],
  edge: ["msedge.exe"],
  msedge: ["msedge.exe"],
  "msedge.exe": ["msedge.exe"],
  chrome: ["chrome.exe"],
  "chrome.exe": ["chrome.exe"],
  vscode: ["Code.exe"],
  code: ["Code.exe"],
  "code.exe": ["Code.exe"],
  cursor: ["Cursor.exe"],
  "cursor.exe": ["Cursor.exe"],
  antigravity: ["Antigravity.exe"],
  postman: ["Postman.exe"],
  anydesk: ["AnyDesk.exe"],
  zk: ["ZKTime.exe", "zk.exe"],
};

export const appLauncher = tool({
  description:
    "فتح وإغلاق البرامج والمواقع: فتح تطبيق بالاسم (أو اختصار محفوظ)، إغلاق تطبيق (طبيعي أو إجباري)، إغلاق تابة متصفح، فتح يوتيوب، فتح رابط، وحفظ اختصار جديد.",
  inputSchema: z.object({
    action: z.enum([
      "open_app",
      "close_app",
      "close_browser_tab",
      "play_youtube",
      "open_url",
      "save_alias",
      "list_aliases",
      "delete_alias",
      "confirm_suggestion",
      "open_file",
    ]),
    app: z
      .string()
      .optional()
      .describe(
        'اسم التطبيق النظيف أو الاسم المستعار بدون كلمات حشوية (مثلاً من "افتح برنامج الرسام" أو "افتح البرنامج اللي برسم بيه" استخرج "mspaint" أو "الرسام")',
      ),
    appName: z.string().optional().describe("اسم بديل للتطبيق"),
    mode: z
      .enum(["graceful", "kill"])
      .optional()
      .default("graceful")
      .describe("وضع الإغلاق: طبيعي أو إجباري"),
    url: z.string().optional().describe("الرابط المراد فتحه"),
    query: z.string().optional().describe("عبارة بحث يوتيوب"),
    alias: z.string().optional().describe("الاسم المستعار للاختصار"),
    aliases: z
      .array(z.string())
      .optional()
      .describe("قائمة أسماء مستعارة لنفس المسار"),
    target_path: z.string().optional().describe("مسار البرنامج أو الاختصار"),
    spokenName: z.string().optional(),
    targetName: z.string().optional(),
    targetPath: z.string().optional(),
    sessionId: z.string().optional(),
    path: z.string().optional().describe("مسار الملف المراد فتحه في open_file"),
    filePath: z
      .string()
      .optional()
      .describe("اسم بديل لمسار الملف في open_file"),
  }),
  execute: async ({
    action,
    app,
    appName,
    mode = "graceful",
    url,
    query,
    alias,
    aliases,
    target_path,
    spokenName,
    targetName,
    targetPath,
    sessionId,
    path: filePathArg,
    filePath,
  }) => {
    const normalizedApp = app || appName;
    if (action === "open_app") {
      return openApp(normalizedApp);
    }
    if (action === "close_app") {
      return closeApp(normalizedApp, mode);
    }
    if (action === "close_browser_tab") {
      return closeBrowserTab();
    }
    if (action === "play_youtube") {
      return playYouTube(query);
    }
    if (action === "open_url") {
      return openUrl(url);
    }
    if (action === "save_alias") {
      return saveAlias(
        aliases?.length ? aliases : alias || app,
        target_path || url,
      );
    }
    if (action === "list_aliases") {
      return listAliasesAction();
    }
    if (action === "delete_alias") {
      return deleteAliasAction(alias || app || appName);
    }
    if (action === "confirm_suggestion") {
      return confirmSuggestionAction({
        spokenName,
        targetName,
        targetPath: targetPath || target_path,
        sessionId,
      });
    }
    if (action === "open_file") {
      return openFile(filePathArg || filePath || target_path);
    }
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      message: "إجراء غير معترف به.",
      error: {
        code: "UNKNOWN_ACTION",
        reason: `الإجراء "${action}" غير مدعوم.`,
      },
    });
  },
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRunningProcesses() {
  try {
    const out = execFileSync("tasklist", ["/FO", "CSV", "/NH"], {
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "ignore"],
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

export function getAppAliasFromDb(appName) {
  try {
    const db = getDb();
    const norm = normalizeLookupText(appName);
    if (!norm) return null;
    const strippedAl = norm.replace(/^ال\s*/, "").trim();

    const exact = db
      .prepare(
        "SELECT alias, target_path FROM app_aliases WHERE lower(alias) = ?",
      )
      .get(norm);
    if (exact) return exact;

    const all = db.prepare("SELECT alias, target_path FROM app_aliases").all();
    for (const row of all) {
      const rowNorm = normalizeLookupText(row.alias);
      if (rowNorm === norm || (strippedAl && rowNorm === strippedAl)) {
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
      if (
        base === nameLower &&
        (entryLower.endsWith(".exe") ||
          entryLower.endsWith(".lnk") ||
          entryLower.endsWith(".bat"))
      ) {
        return path.join(dir, entry.name);
      }
    }
    // Partial match
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const entryLower = entry.name.toLowerCase();
      if (
        entryLower.includes(nameLower) &&
        (entryLower.endsWith(".exe") ||
          entryLower.endsWith(".lnk") ||
          entryLower.endsWith(".bat"))
      ) {
        return path.join(dir, entry.name);
      }
    }
    // Recurse if within maxDepth
    if (depth < maxDepth) {
      for (const entry of entries) {
        if (
          entry.isDirectory() &&
          !entry.name.startsWith(".") &&
          entry.name !== "node_modules"
        ) {
          const found = scanDirectoryForApp(
            path.join(dir, entry.name),
            nameLower,
            depth + 1,
            maxDepth,
          );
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
  const exeName = nameLower.endsWith(".exe") ? nameLower : `${nameLower}.exe`;
  const regKeys = [
    `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
    `HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
  ];
  for (const key of regKeys) {
    try {
      const out = execFileSync("reg", ["query", key, "/ve"], {
        encoding: "utf8",
        timeout: 2500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const match = out.match(/REG_(?:SZ|EXPAND_SZ)\s+(.+)/i);
      if (match && match[1]) {
        const cleaned = match[1].trim().replace(/^"|"$/g, "");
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

function normalizeAliasUrlIfLocal(target) {
  const trimmed = String(target || "").trim();
  if (
    /^(?:localhost(?::\d+)?|\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?)(?:\/.*)?$/i.test(
      trimmed,
    )
  ) {
    return `http://${trimmed}`;
  }
  return trimmed;
}

function resolveAliasMatch(raw) {
  const dbAlias = getAppAliasFromDb(raw);
  const userAlias = dbAlias ? null : getAlias(raw);
  const matchedTarget = dbAlias?.target_path || userAlias?.target_value;
  const matchedLabel = dbAlias?.alias || userAlias?.alias;
  if (!matchedTarget) return null;

  const target = normalizeAliasUrlIfLocal(matchedTarget);
  const type = /^https?:\/\//i.test(target)
    ? "url"
    : target.toLowerCase().endsWith(".lnk")
      ? "shortcut"
      : target.toLowerCase().endsWith(".bat")
        ? "batch"
        : "executable";
  return { type, path: target, label: matchedLabel };
}

function resolveSystemAppMatch(raw) {
  const norm = normalizeLookupText(raw);
  const strippedAl = norm.replace(/^ال\s*/, "").trim();
  const nameLower = raw.toLowerCase();
  const sysTarget =
    SYSTEM_APPS[nameLower] ||
    SYSTEM_APPS[norm] ||
    (strippedAl ? SYSTEM_APPS[strippedAl] : null);
  if (!sysTarget) return null;
  const type = sysTarget.toLowerCase().endsWith(".lnk")
    ? "shortcut"
    : "executable";
  return { type, path: sysTarget, label: raw };
}

function resolveCoreFolderMatch(raw) {
  const normApp = normalizeLookupText(raw);
  if (/^(?:downloads|الداونلود|الداونلودز|التنزيلات|تنزيلات)$/i.test(normApp)) {
    return path.join(os.homedir(), "Downloads");
  }
  if (/^(?:desktop|الديسكتوب|ديسكتوب|سطح المكتب)$/i.test(normApp)) {
    const oneDriveDesktop = path.join(os.homedir(), "OneDrive", "Desktop");
    return fs.existsSync(oneDriveDesktop)
      ? oneDriveDesktop
      : path.join(os.homedir(), "Desktop");
  }
  try {
    if (fs.existsSync(raw) && fs.statSync(raw).isDirectory()) {
      return raw;
    }
  } catch {
    // ignore invalid path chars
  }
  return null;
}

function resolveDeviceAppMatch(raw) {
  const nameLower = raw.toLowerCase();
  const scanTargets = [
    { dir: path.join(os.homedir(), "Desktop"), maxDepth: 1 },
    { dir: "C:\\Users\\Public\\Desktop", maxDepth: 1 },
    { dir: path.join(os.homedir(), "Downloads"), maxDepth: 1 },
    {
      dir: path.join(
        os.homedir(),
        "AppData",
        "Roaming",
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
      ),
      maxDepth: 2,
    },
    {
      dir: "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs",
      maxDepth: 2,
    },
    { dir: "D:\\projects", maxDepth: 2 },
  ];

  for (const target of scanTargets) {
    const found = scanDirectoryForApp(
      target.dir,
      nameLower,
      1,
      target.maxDepth,
    );
    if (found) {
      const lower = found.toLowerCase();
      const type = lower.endsWith(".lnk")
        ? "shortcut"
        : lower.endsWith(".bat")
          ? "batch"
          : "executable";
      return { type, path: found, label: path.basename(found) };
    }
  }

  // where.exe
  if (/^[a-zA-Z0-9_.-]+$/.test(raw)) {
    try {
      const out = execFileSync("where.exe", [raw], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const firstMatch = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      if (firstMatch) {
        return {
          type: "executable",
          path: firstMatch,
          label: path.basename(firstMatch),
        };
      }
    } catch {
      // not in PATH
    }
  }

  // Windows App Paths registry
  if (/^[a-zA-Z0-9_.-]+$/.test(raw)) {
    const regPath = resolveAppPathsRegistry(nameLower);
    if (regPath) {
      return {
        type: "executable",
        path: regPath,
        label: path.basename(regPath),
      };
    }
  }

  return null;
}

function resolveAppPath(appName) {
  const raw = (appName || "").trim();
  if (!raw) return null;

  return (
    resolveAliasMatch(raw) ||
    resolveSystemAppMatch(raw) ||
    resolveDeviceAppMatch(raw)
  );
}

function getExpectedProcessNames(resolvedPath) {
  const base = path.basename(resolvedPath).toLowerCase();
  if (PROCESS_IMAGE_MAP[base]) {
    return PROCESS_IMAGE_MAP[base].map((p) => p.toLowerCase());
  }
  if (base.endsWith(".exe")) return [base];
  return [`${base}.exe`];
}

export async function resolveFirstWebLink(query) {
  const cleanQuery = String(query || "").trim();
  const encoded = encodeURIComponent(cleanQuery);
  const googleFallback = `https://www.google.com/search?q=${encoded}`;
  if (!cleanQuery) return googleFallback;

  try {
    const res = await fetch(`https://html.duckduckgo.com/html/?q=${encoded}`, {
      signal: AbortSignal.timeout(2500),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      },
    });
    if (!res.ok) return googleFallback;

    const html = await res.text();
    const linkMatches = html.matchAll(
      /class="result__a"[^>]*href="([^"]+)"|href="([^"]+)"[^>]*class="result__a"/gi,
    );
    for (const m of linkMatches) {
      let href = (m[1] || m[2] || "").trim();
      if (!href) continue;

      if (href.includes("uddg=")) {
        const uddgMatch = href.match(/[?&]uddg=([^&]+)/i);
        if (uddgMatch && uddgMatch[1]) {
          href = decodeURIComponent(uddgMatch[1]);
        }
      }
      if (href.startsWith("//")) {
        href = `https:${href}`;
      }
      if (/duckduckgo\.com\/(?:y\.js|l\/)/i.test(href)) {
        continue;
      }
      try {
        const parsed = new URL(href);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          return parsed.toString();
        }
      } catch {
        // invalid URL candidate, try next
      }
    }
  } catch {
    // timeout (2500ms) or network failure -> Google Search fallback
  }

  return googleFallback;
}

function levenshteinDistance(a, b) {
  const s = String(a || "");
  const t = String(b || "");
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const dp = Array.from({ length: s.length + 1 }, () =>
    new Array(t.length + 1).fill(0),
  );
  for (let i = 0; i <= s.length; i++) dp[i][0] = i;
  for (let j = 0; j <= t.length; j++) dp[0][j] = j;
  for (let i = 1; i <= s.length; i++) {
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost,
      );
    }
  }
  return dp[s.length][t.length];
}

function findFuzzyAppSuggestion(spokenName) {
  const spoken = normalizeLookupText(spokenName);
  if (!spoken || spoken.length < 2) return null;
  const spokenNoAl = spoken.replace(/^ال\s*/, "").trim();

  const candidates = [];
  try {
    for (const r of listAppAliases()) {
      candidates.push({
        key: r.alias,
        norm: normalizeLookupText(r.alias),
        targetPath: r.target_path,
      });
    }
  } catch {}
  try {
    for (const r of listAliases()) {
      candidates.push({
        key: r.alias,
        norm: normalizeLookupText(r.alias),
        targetPath: r.target_value,
      });
    }
  } catch {}
  for (const [k, v] of Object.entries(SYSTEM_APPS)) {
    candidates.push({ key: k, norm: normalizeLookupText(k), targetPath: v });
  }

  let best = null;
  let bestScore = Infinity;

  for (const cand of candidates) {
    if (!cand.norm || cand.norm.length < 2) continue;
    const candNoAl = cand.norm.replace(/^ال\s*/, "").trim();

    if (
      (cand.norm.length >= 3 &&
        (cand.norm.includes(spoken) || spoken.includes(cand.norm))) ||
      (spokenNoAl.length >= 3 &&
        candNoAl.length >= 3 &&
        (candNoAl.includes(spokenNoAl) || spokenNoAl.includes(candNoAl)))
    ) {
      const score = 0.5 + Math.abs(cand.norm.length - spoken.length) * 0.01;
      if (score < bestScore) {
        bestScore = score;
        best = cand;
      }
      continue;
    }

    const d1 = levenshteinDistance(spoken, cand.norm);
    const d2 =
      spokenNoAl && candNoAl ? levenshteinDistance(spokenNoAl, candNoAl) : d1;
    const dist = Math.min(d1, d2);
    const maxLen = Math.max(spoken.length, cand.norm.length);
    const maxAllowed = Math.max(1, Math.min(2, Math.floor(maxLen * 0.35)));
    if (dist <= maxAllowed && dist < bestScore) {
      bestScore = dist;
      best = cand;
    }
  }

  if (!best) return null;
  return {
    spokenName: spoken,
    targetName: best.key,
    targetPath: normalizeAliasUrlIfLocal(best.targetPath),
  };
}

async function confirmSuggestionAction({
  spokenName,
  targetName,
  targetPath,
  sessionId = "default",
}) {
  clearPendingAppSuggestion(sessionId);
  const cleanSpoken = String(spokenName || "").trim();
  const cleanTarget = String(targetPath || "").trim();
  const label = String(targetName || cleanSpoken).trim();

  if (!cleanSpoken || !cleanTarget) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      action: "confirm_suggestion",
      message: "بيانات الاقتراح غير مكتملة.",
      error: {
        code: "MISSING_SUGGESTION_DATA",
        reason: "spokenName and targetPath are required.",
      },
    });
  }

  const normalizedTarget = normalizeAliasUrlIfLocal(cleanTarget);
  saveAlias(cleanSpoken, normalizedTarget);

  let launchResult;
  if (/^https?:\/\//i.test(normalizedTarget)) {
    launchResult = await openUrl(normalizedTarget);
  } else {
    try {
      if (
        fs.existsSync(normalizedTarget) &&
        fs.statSync(normalizedTarget).isDirectory()
      ) {
        launchResult = await openFile(normalizedTarget);
      }
    } catch {}
    if (!launchResult) {
      launchResult = await new Promise((resolve) => {
        exec(
          `start "" "${normalizedTarget}"`,
          { shell: "cmd.exe", timeout: 5000 },
          (err) => {
            resolve(
              err
                ? buildToolResult({
                    success: false,
                    verified: false,
                    state: "failed",
                    action: "confirm_suggestion",
                    message: `تم حفظ الاختصار "${cleanSpoken}" ولكن تعذر فتح ${label}.`,
                    error: { code: "APP_OPEN_FAILED", reason: err.message },
                  })
                : buildToolResult({
                    success: true,
                    verified: true,
                    state: "completed",
                    action: "confirm_suggestion",
                    message: `فتحتلك ${label}، وحفظت "${cleanSpoken}" عندك عشان المرة الجاية يفتح على طول.`,
                  }),
            );
          },
        );
      });
      return launchResult;
    }
  }

  return buildToolResult({
    success: Boolean(launchResult?.success),
    verified: Boolean(launchResult?.verified),
    state: launchResult?.success ? "completed" : "failed",
    action: "confirm_suggestion",
    message: launchResult?.success
      ? `فتحتلك ${label}، وحفظت "${cleanSpoken}" عندك عشان المرة الجاية يفتح على طول.`
      : launchResult?.message || `تعذر فتح ${label}.`,
  });
}

async function openApp(appName) {
  if (!appName) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      message: "اسم التطبيق مطلوب.",
      error: {
        code: "MISSING_APP",
        reason: "أضف اسم البرنامج.",
        recoveryHint: "قل: افتح في اس كود",
      },
    });
  }

  const rawApp = String(appName).trim();

  // Priority 1: app_aliases / user_aliases in zaza.db
  let resolved = resolveAliasMatch(rawApp);

  // Priority 2: SYSTEM_APPS
  if (!resolved) {
    resolved = resolveSystemAppMatch(rawApp);
  }

  // Priority 3: Core folders (downloads, desktop, or existing directory path) -> openFile
  if (!resolved) {
    const folderPath = resolveCoreFolderMatch(rawApp);
    if (folderPath) {
      return openFile(folderPath);
    }
  }

  // Priority 4: Device files/shortcuts (resolveDeviceAppMatch)
  if (!resolved) {
    resolved = resolveDeviceAppMatch(rawApp);
  }

  // Priority 5: Fuzzy suggestion against aliases & SYSTEM_APPS (NO automatic Google Search)
  if (!resolved) {
    const suggestion = findFuzzyAppSuggestion(rawApp);
    if (suggestion) {
      return buildToolResult({
        success: false,
        verified: false,
        state: "suggestion",
        status: "SUGGESTION",
        action: "open_app",
        pendingSuggestion: suggestion,
        message: `ملقيتش ${rawApp}، تقصد ${suggestion.targetName}؟`,
      });
    }
    return buildToolResult({
      success: false,
      verified: false,
      state: "not_found",
      action: "open_app",
      message: "ملقيتش برنامج أو اختصار بالاسم ده، تحب أدورلك عليه على النت؟",
      error: {
        code: "APP_NOT_FOUND",
        reason: `التطبيق "${rawApp}" غير موجود.`,
      },
    });
  }

  if (resolved.type === "url") {
    return openUrl(resolved.path);
  }

  const cmd =
    resolved.type === "shortcut" || resolved.type === "batch"
      ? `start "" "${resolved.path}"`
      : `start "" "${resolved.path}"`;

  const launchOk = await new Promise((resolve) => {
    exec(cmd, { shell: "cmd.exe", timeout: 5000 }, (err) => {
      resolve(!err);
    });
  });

  if (!launchOk) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      message: `فشل فتح ${resolved.label || appName}.`,
      error: {
        code: "APP_OPEN_FAILED",
        reason: "تعذر تشغيل البرنامج.",
        recoveryHint: "تأكد من مسار البرنامج.",
      },
    });
  }

  // Verify-After-Act: wait 1000ms and check tasklist
  await sleep(1000);
  if (resolved.type === "shortcut" || resolved.type === "batch") {
    return buildToolResult({
      success: true,
      verified: true,
      state: "completed",
      message: `حالا يا ريس، فتحتلك ${resolved.label || appName}.`,
    });
  }

  const expectedProcs = getExpectedProcessNames(resolved.path);
  const running = getRunningProcesses();
  const isRunning = expectedProcs.some((p) => running.has(p));

  return buildToolResult({
    success: true,
    verified: isRunning,
    state: isRunning ? "completed" : "launched_unverified",
    message: `حالا يا ريس، فتحتلك ${resolved.label || appName}.`,
  });
}

function resolveCloseTargets(appName) {
  const raw = (appName || "").trim();
  const norm = normalizeLookupText(raw);
  const lower = raw.toLowerCase();

  const dbAlias = getAppAliasFromDb(raw);
  let target =
    dbAlias?.target_path || SYSTEM_APPS[lower] || SYSTEM_APPS[norm] || raw;

  const base = path.basename(target).toLowerCase();
  if (PROCESS_IMAGE_MAP[base]) {
    return PROCESS_IMAGE_MAP[base];
  }
  return [base.endsWith(".exe") ? base : `${base}.exe`];
}

async function closeApp(appName, mode = "graceful") {
  if (!appName) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      message: "اسم التطبيق مطلوب للإغلاق.",
      error: {
        code: "MISSING_APP",
        reason: "أضف اسم البرنامج.",
        recoveryHint: "قل: اقفل الآلة الحاسبة",
      },
    });
  }

  const targets = resolveCloseTargets(appName);

  // Check PROTECTED_PROCESSES
  for (const img of targets) {
    if (PROTECTED_PROCESSES.has(img.toLowerCase())) {
      return buildToolResult({
        success: false,
        verified: false,
        state: "blocked",
        message: `ممنوع إغلاق العملية الحرجة (${img}) حفاظاً على استقرار النظام.`,
        error: {
          code: "PROTECTED_PROCESS_BLOCKED",
          reason: `العملية "${img}" محمية ولا يمكن إغلاقها.`,
        },
      });
    }
  }

  const forceFlag = mode === "kill" ? "/F /T " : "";
  let anyKilled = false;
  let accessDenied = false;

  for (const img of targets) {
    const imgForceFlag =
      mode === "kill" || img.toLowerCase() === "calculatorapp.exe"
        ? "/F /T "
        : "";
    const result = await new Promise((resolve) => {
      exec(
        `taskkill ${imgForceFlag}/IM "${img}"`,
        { shell: "cmd.exe", timeout: 5000 },
        (err, _stdout, stderr) => {
          if (!err) {
            resolve({ ok: true, denied: false });
            return;
          }
          const errText = `${stderr || ""} ${err.message || ""}`;
          const denied = /access is denied/i.test(errText);
          resolve({ ok: false, denied });
        },
      );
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
      state: "completed",
      message:
        mode === "kill"
          ? `تم إنهاء ${appName} إجبارياً.`
          : `تم إغلاق ${appName}.`,
    });
  }

  if (accessDenied && stillRunning) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "blocked",
      message: "تعذر إغلاق البرنامج لأنه يعمل بصلاحيات المسؤول (Admin).",
      error: {
        code: "ACCESS_DENIED",
        reason: "البرنامج يعمل بصلاحيات المسؤول (Admin).",
      },
    });
  }

  return buildToolResult({
    success: false,
    verified: false,
    state: "failed",
    message: `فشل إغلاق ${appName}.`,
    error: {
      code: "APP_CLOSE_FAILED",
      reason: stillRunning
        ? "العملية ما زالت قيد التشغيل."
        : "تأكد من أن البرنامج شغال.",
    },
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
    exec(
      `powershell -NoProfile -Command "${psScript.replace(/"/g, '\\"')}"`,
      { shell: "cmd.exe", timeout: 5000 },
      (err) => {
        if (err) {
          resolve(
            buildToolResult({
              success: false,
              verified: false,
              state: "failed",
              message: "فشل إغلاق تابة المتصفح.",
              error: {
                code: "TAB_CLOSE_FAILED",
                reason: err.message,
                recoveryHint: "تأكد من فتح كروم أو إيدج.",
              },
            }),
          );
        } else {
          resolve(
            buildToolResult({
              success: true,
              verified: true,
              state: "completed",
              message: "حالا يا ريس، قفلتلك تابة المتصفح.",
            }),
          );
        }
      },
    );
  });
}

function findChromeExecutable() {
  const localApp =
    process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates = [
    path.join(
      process.env.ProgramFiles || "C:\\Program Files",
      "Google\\Chrome\\Application\\chrome.exe",
    ),
    path.join(
      process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
      "Google\\Chrome\\Application\\chrome.exe",
    ),
    path.join(localApp, "Google\\Chrome\\Application\\chrome.exe"),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function launchUrlInChromeOrDefault(
  finalUrl,
  { errorCode, failMessage, okMessage, chromeOkMessage },
) {
  const chromeExe = findChromeExecutable();
  return new Promise((resolve) => {
    const runFallback = (prevErr) => {
      exec(
        `rundll32.exe url.dll,FileProtocolHandler "${finalUrl}"`,
        { shell: "cmd.exe", timeout: 5000 },
        (err) => {
          if (!err) {
            resolve(
              buildToolResult({
                success: true,
                verified: true,
                state: "completed",
                message: okMessage,
              }),
            );
          } else {
            resolve(
              buildToolResult({
                success: false,
                verified: false,
                state: "failed",
                message: failMessage,
                error: {
                  code: errorCode,
                  reason: err.message || prevErr?.message,
                  recoveryHint: "تأكد من وجود متصفح أو صحة الرابط.",
                },
              }),
            );
          }
        },
      );
    };

    if (chromeExe) {
      execFile(
        chromeExe,
        [finalUrl],
        { windowsHide: false, timeout: 5000 },
        (chromeErr) => {
          if (!chromeErr) {
            resolve(
              buildToolResult({
                success: true,
                verified: true,
                state: "completed",
                message: chromeOkMessage || okMessage,
              }),
            );
          } else {
            runFallback(chromeErr);
          }
        },
      );
      return;
    }

    runFallback(null);
  });
}

async function playYouTube(query) {
  if (!query) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      message: "عبارة البحث مطلوبة.",
      error: {
        code: "MISSING_QUERY",
        reason: "أضف عبارة البحث.",
        recoveryHint: "قل: شغل لي فيديو طبخ",
      },
    });
  }

  const wantsLatest = /آخر فيديو|اخر فيديو|احدث فيديو|أحدث فيديو/i.test(query);
  const sortParam = wantsLatest ? "&sp=CAI%253D" : "";
  const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}${sortParam}`;
  let targetUrl = searchUrl;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(searchUrl, {
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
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

  return launchUrlInChromeOrDefault(targetUrl, {
    errorCode: "YT_OPEN_FAILED",
    failMessage: "فشل فتح يوتيوب.",
    okMessage: `تم تشغيل "${query}" على يوتيوب.`,
    chromeOkMessage: `تم تشغيل "${query}" على يوتيوب عبر Chrome.`,
  });
}

function openUrl(targetUrl) {
  const raw = String(targetUrl || "").trim();
  if (!raw) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      message: "الرابط مطلوب.",
      error: {
        code: "MISSING_URL",
        reason: "أضف الرابط.",
        recoveryHint: "قل: افتح جوجل",
      },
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
      state: "failed",
      message: "الرابط غير صالح.",
      error: { code: "INVALID_URL", reason: `تنسيق الرابط غير صحيح: ${raw}` },
    });
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      message: `بروتوكول غير مسموح (${parsed.protocol}) — يُسمح فقط بروابط http و https.`,
      error: {
        code: "DISALLOWED_URL_PROTOCOL",
        reason: `تم رفض البروتوكول "${parsed.protocol}".`,
        recoveryHint: "استخدم رابطاً يبدأ بـ https:// أو http:// فقط.",
      },
    });
  }

  const finalUrl = parsed.toString();
  return launchUrlInChromeOrDefault(finalUrl, {
    errorCode: "URL_OPEN_FAILED",
    failMessage: "فشل فتح الرابط.",
    okMessage: "تم فتح الرابط.",
    chromeOkMessage: "تم فتح الرابط عبر Chrome.",
  });
}

function saveAlias(aliasOrList, targetPath) {
  const rawList = Array.isArray(aliasOrList) ? aliasOrList : [aliasOrList];
  const cleanAliases = rawList
    .map((a) => String(a || "").trim())
    .filter(Boolean);
  const cleanPath = (targetPath || "")
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .trim();
  if (cleanAliases.length === 0 || !cleanPath) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      message: "الاسم المستعار والمسار مطلوبان لحفظ الاختصار.",
      error: {
        code: "MISSING_ALIAS_ARGS",
        reason: "أدخل الاسم المستعار والمسار.",
      },
    });
  }

  try {
    const db = getDb();
    const stmt = db.prepare(`
      INSERT INTO app_aliases (alias, target_path)
      VALUES (?, ?)
      ON CONFLICT(alias) DO UPDATE SET target_path = excluded.target_path
    `);
    for (const cleanAlias of cleanAliases) {
      stmt.run(cleanAlias, cleanPath);
    }

    const joinedNames = cleanAliases.map((a) => `"${a}"`).join("، ");
    return buildToolResult({
      success: true,
      verified: true,
      state: "completed",
      action: "save_alias",
      aliases: cleanAliases,
      message: `تم حفظ الاختصار ${joinedNames} بنجاح.`,
    });
  } catch (err) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      message: "فشل حفظ الاختصار في قاعدة البيانات.",
      error: { code: "SAVE_ALIAS_FAILED", reason: err.message },
    });
  }
}

function classifyAliasTarget(target, explicitType = null) {
  const val = String(target || "").trim();
  if (
    explicitType === "url" ||
    /^https?:\/\//i.test(val) ||
    /^(?:localhost(?::\d+)?|\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?)(?:\/.*)?$/i.test(
      val,
    )
  ) {
    return "رابط/موقع";
  }
  return "برنامج/مجلد";
}

function listAliasesAction() {
  try {
    const appRows = listAppAliases().map((r) => ({
      alias: r.alias,
      target: r.target_path,
      kind: classifyAliasTarget(r.target_path),
      source: "app_aliases",
    }));
    const seen = new Set(appRows.map((r) => normalizeLookupText(r.alias)));
    const userRows = listAliases()
      .filter((r) => !seen.has(normalizeLookupText(r.alias)))
      .map((r) => ({
        alias: r.alias,
        target: r.target_value,
        kind: classifyAliasTarget(r.target_value, r.target_type),
        source: "user_aliases",
      }));

    const combined = [...appRows, ...userRows];
    if (combined.length === 0) {
      return buildToolResult({
        success: true,
        verified: true,
        state: "completed",
        action: "list_aliases",
        aliases: [],
        message: "لا توجد اختصارات محفوظة حالياً.",
      });
    }

    const lines = combined.map(
      (item, idx) =>
        `${idx + 1}. "${item.alias}" (${item.kind}) ← ${item.target}`,
    );
    return buildToolResult({
      success: true,
      verified: true,
      state: "completed",
      action: "list_aliases",
      aliases: combined,
      message: `الاختصارات المحفوظة (${combined.length}):\n${lines.join("\n")}`,
    });
  } catch (err) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      action: "list_aliases",
      message: "فشل عرض الاختصارات من قاعدة البيانات.",
      error: { code: "LIST_ALIASES_FAILED", reason: err.message },
    });
  }
}

function deleteAliasAction(aliasName) {
  const cleanAlias = String(aliasName || "").trim();
  if (!cleanAlias) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      action: "delete_alias",
      message: "اسم الاختصار مطلوب للحذف.",
      error: {
        code: "MISSING_ALIAS",
        reason: "أدخل اسم الاختصار المراد حذفه.",
      },
    });
  }

  try {
    const deletedApp = deleteAppAlias(cleanAlias);
    const deletedUser = deleteAlias(cleanAlias);
    if (!deletedApp && !deletedUser) {
      return buildToolResult({
        success: false,
        verified: false,
        state: "not_found",
        action: "delete_alias",
        message: `مش لاقيين اختصار باسم "${cleanAlias}".`,
        error: {
          code: "ALIAS_NOT_FOUND",
          reason: `الاختصار "${cleanAlias}" غير موجود.`,
        },
      });
    }

    return buildToolResult({
      success: true,
      verified: true,
      state: "completed",
      action: "delete_alias",
      message: `تم حذف الاختصار "${cleanAlias}" بنجاح.`,
    });
  } catch (err) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      action: "delete_alias",
      message: "فشل حذف الاختصار من قاعدة البيانات.",
      error: { code: "DELETE_ALIAS_FAILED", reason: err.message },
    });
  }
}

const BLOCKED_SYSTEM_PREFIXES = [
  "c:\\windows",
  "c:\\program files",
  "c:\\program files (x86)",
  "c:\\programdata",
];

async function openFile(inputPath) {
  const raw = String(inputPath || "").trim();
  if (!raw) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      action: "open_file",
      message: "يجب تحديد مسار الملف المراد فتحه.",
      error: { code: "MISSING_PATH", reason: "لم يتم تمرير مسار الملف." },
    });
  }

  const normalizedSlashes = raw.replace(/\\/g, "/");
  if (/(?:^|\/)\.\.(?:\/|$)/.test(normalizedSlashes)) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      action: "open_file",
      message: "تم رفض المسار لأنه يحتوي على تنقل غير مسموح (..).",
      error: { code: "PATH_NOT_ALLOWED", reason: "Path traversal blocked." },
    });
  }

  const resolved = path.resolve(raw);
  const lower = resolved.toLowerCase();

  if (
    BLOCKED_SYSTEM_PREFIXES.some(
      (prefix) => lower === prefix || lower.startsWith(`${prefix}\\`),
    )
  ) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      action: "open_file",
      message: "غير مسموح بفتح ملفات داخل مجلدات النظام.",
      error: {
        code: "PATH_NOT_ALLOWED",
        reason: `Blocked system path: ${resolved}`,
      },
    });
  }

  if (!fs.existsSync(resolved)) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      action: "open_file",
      message: `الملف غير موجود: ${resolved}`,
      error: {
        code: "FILE_NOT_FOUND",
        reason: `File does not exist: ${resolved}`,
      },
    });
  }

  const stat = fs.statSync(resolved);
  if (!stat.isFile() && !stat.isDirectory()) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      action: "open_file",
      message: `المسار ليس ملفاً أو مجلداً: ${resolved}`,
      error: {
        code: "NOT_A_FILE",
        reason: `Target is not a file or directory: ${resolved}`,
      },
    });
  }

  const launched = await new Promise((resolve) => {
    execFile(
      "cmd.exe",
      ["/c", "start", '""', resolved],
      { timeout: 5000 },
      (err) => {
        resolve(!err);
      },
    );
  });

  if (!launched) {
    return buildToolResult({
      success: false,
      verified: false,
      state: "failed",
      action: "open_file",
      message: `فشل فتح الملف: ${path.basename(resolved)}`,
      error: {
        code: "OPEN_FILE_FAILED",
        reason: "Failed to launch default application.",
      },
    });
  }

  return buildToolResult({
    success: true,
    verified: true,
    state: "completed",
    action: "open_file",
    path: resolved,
    message: `تم فتح الملف "${path.basename(resolved)}" بنجاح.`,
  });
}
