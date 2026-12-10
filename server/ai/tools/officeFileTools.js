import { tool } from 'ai';
import { z } from 'zod';
import XLSX from 'xlsx';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { buildToolResult, openWithWindowsShell } from '../utils/windowsShell.js';

/**
 * Resolve a file/folder path: if relative, resolve against user's Desktop directory.
 */
function resolveDesktopOrPath(targetPath) {
  const raw = (targetPath || '').trim();
  if (!raw) return path.join(os.homedir(), 'Desktop');
  if (path.isAbsolute(raw)) return raw;
  return path.join(os.homedir(), 'Desktop', raw);
}

/**
 * Compute simple Levenshtein edit distance for filename similarity matching.
 */
function editDistance(a, b) {
  const s = a.toLowerCase();
  const t = b.toLowerCase();
  const dp = Array.from({ length: s.length + 1 }, () => new Array(t.length + 1).fill(0));
  for (let i = 0; i <= s.length; i++) dp[i][0] = i;
  for (let j = 0; j <= t.length; j++) dp[0][j] = j;
  for (let i = 1; i <= s.length; i++) {
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[s.length][t.length];
}

export function normalizeSearchText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\u064B-\u065F]/g, '')
    .replace(/[._-]+/g, ' ')
    .trim();
}

export function tokenizeSearchText(text) {
  return normalizeSearchText(text)
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

function tokenMatchScore(queryTokens, candidateName) {
  if (!queryTokens.length) return 0;
  const candNorm = normalizeSearchText(candidateName.replace(/\.[^.]+$/, ''));
  const candTokens = candNorm.split(/\s+/).filter(Boolean);
  let matched = 0;

  for (const qt of queryTokens) {
    const exact = candTokens.some((ct) => ct === qt || ct.includes(qt) || qt.includes(ct));
    if (exact) {
      matched += 1;
      continue;
    }
    // Handle Arabic plural/singular stem overlap (e.g. مطعم vs مطاعم)
    if (qt.length >= 3) {
      const prefix = qt.slice(0, 2);
      const suffix = qt.slice(-1);
      if (candTokens.some((ct) => ct.length >= 3 && ct.startsWith(prefix) && ct.endsWith(suffix))) {
        matched += 0.85;
      }
    }
  }
  return matched / queryTokens.length;
}

/**
 * Return all existing Desktop, Downloads, and/or Documents directories on Windows,
 * including OneDrive and any OneDrive* folders inside os.homedir().
 * @param {'all' | 'desktop' | 'downloads' | 'documents'} [scope='all']
 * @returns {string[]}
 */
export function getDesktopAndDownloadDirs(scope = 'all') {
  const home = os.homedir();
  const candidates = [];
  const includeDesktop = scope === 'all' || scope === 'desktop';
  const includeDownloads = scope === 'all' || scope === 'downloads';
  const includeDocuments = scope === 'all' || scope === 'documents';

  if (includeDesktop) {
    candidates.push(path.join(home, 'Desktop'));
    candidates.push(path.join(home, 'OneDrive', 'Desktop'));
  }
  if (includeDownloads) {
    candidates.push(path.join(home, 'Downloads'));
    candidates.push(path.join(home, 'OneDrive', 'Downloads'));
  }
  if (includeDocuments) {
    candidates.push(path.join(home, 'Documents'));
    candidates.push(path.join(home, 'OneDrive', 'Documents'));
  }

  try {
    const homeEntries = fs.readdirSync(home, { withFileTypes: true });
    for (const ent of homeEntries) {
      if (!ent.isDirectory()) continue;
      if (/^OneDrive/i.test(ent.name)) {
        if (includeDesktop) candidates.push(path.join(home, ent.name, 'Desktop'));
        if (includeDownloads) candidates.push(path.join(home, ent.name, 'Downloads'));
        if (includeDocuments) candidates.push(path.join(home, ent.name, 'Documents'));
      }
    }
  } catch (_) {}

  const seen = new Set();
  const result = [];
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    const key = resolved.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (fs.existsSync(resolved)) {
      result.push(resolved);
    }
  }
  return result;
}

/**
 * Find the best token-matched file across Desktop and Downloads (or custom dirs)
 * regardless of word order or Arabic alef hamza (أ/إ/ا).
 */
export function findBestTokenMatch(targetName, customDirs = null) {
  const dirs = customDirs || getDesktopAndDownloadDirs('all');
  const queryTokens = tokenizeSearchText(targetName);
  if (!queryTokens.length) return null;

  let best = null;
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      const entries = fs.readdirSync(dir);
      for (const name of entries) {
        const score = tokenMatchScore(queryTokens, name);
        if (score >= 0.75 && (!best || score > best.score)) {
          best = { path: path.join(dir, name), name, score };
        }
      }
    } catch {
      // ignore unreadable dir
    }
  }
  return best;
}

/**
 * Find up to `limit` closest matching filenames in a directory (falling back to Desktop).
 */
function findClosestFiles(targetName, preferredDir, limit = 3) {
  const desktopDir = path.join(os.homedir(), 'Desktop');
  const searchDir = fs.existsSync(preferredDir) ? preferredDir : desktopDir;
  if (!fs.existsSync(searchDir)) return [];

  try {
    const entries = fs.readdirSync(searchDir);
    if (!entries.length) return [];

    const needle = String(targetName || '').toLowerCase();
    return entries
      .map((name) => {
        const lower = name.toLowerCase();
        const containsBonus = lower.includes(needle) || needle.includes(lower) ? -100 : 0;
        return { name, score: editDistance(needle, lower) + containsBonus };
      })
      .sort((a, b) => a.score - b.score)
      .slice(0, limit)
      .map((item) => item.name);
  } catch {
    return [];
  }
}

/**
 * AI Tool: Read, create, or update a specific cell in an Excel (.xlsx) workbook
 */
export const updateExcelCell = tool({
  description:
    'قراءة أو إنشاء أو تعديل خلية معينة في ملف إكسيل (.xlsx) على سطح المكتب (Desktop) أو مسار محدد (مثل Book1.xlsx) مع إمكانية فتح الملف بعد الحفظ. أمثلة: "اكتب 500 في خلية A1 في Book1.xlsx" (fileName: "Book1.xlsx", cell: "A1", value: 500).',
  inputSchema: z.object({
    fileName: z
      .string()
      .describe('اسم ملف الإكسيل (مثل Book1.xlsx أو _test_stage6.xlsx) أو مساره الكامل'),
    cell: z
      .string()
      .describe('عنوان الخلية المطلوب تعديلها بصيغة صحيحة (مثل A1 أو B3 أو AA10)'),
    value: z
      .string()
      .describe('القيمة المراد كتابتها في الخلية (رقم أو نص مثل 500)'),
    sheetName: z
      .string()
      .optional()
      .describe('اسم ورقة العمل (اختياري، الافتراضي أول ورقة أو Sheet1)'),
    openAfterSave: z
      .boolean()
      .optional()
      .describe('ضع true إذا طلب المستخدم فتح ملف الإكسيل في البرنامج بعد الحفظ'),
  }),
  execute: async ({ fileName, cell, value, sheetName, openAfterSave = false }) => {
    try {
      const cellRef = String(cell || '').trim().toUpperCase();
      if (!/^[A-Z]{1,3}[1-9]\d{0,5}$/.test(cellRef)) {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'invalid_input',
          error: {
            code: 'INVALID_CELL',
            reason: `عنوان الخلية غير صالح: "${cell}". يجب أن يكون مثل A1 أو B3.`,
            recoveryHint: 'استخدم عنوان خلية إكسيل صحيح مثل A1 أو B2.',
          },
          message: `عنوان الخلية غير صالح: "${cell}".`,
        });
      }

      let cleanFileName = (fileName || 'Book1.xlsx').trim();
      if (!cleanFileName.toLowerCase().endsWith('.xlsx')) {
        cleanFileName += '.xlsx';
      }

      const resolvedPath = resolveDesktopOrPath(cleanFileName);
      const dir = path.dirname(resolvedPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      // Convert numeric strings cleanly to numbers
      let parsedValue = value;
      if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value.trim()))) {
        parsedValue = Number(value.trim());
      }

      let wb;
      let fileCreated = false;
      if (fs.existsSync(resolvedPath)) {
        wb = XLSX.readFile(resolvedPath);
      } else {
        wb = XLSX.utils.book_new();
        fileCreated = true;
      }

      const targetSheetName = sheetName?.trim() || wb.SheetNames[0] || 'Sheet1';
      let ws = wb.Sheets[targetSheetName];
      if (!ws) {
        ws = XLSX.utils.aoa_to_sheet([[]]);
        XLSX.utils.book_append_sheet(wb, ws, targetSheetName);
      }

      XLSX.utils.sheet_add_aoa(ws, [[parsedValue]], { origin: cellRef });
      XLSX.writeFile(wb, resolvedPath);

      const existsAfterWrite = fs.existsSync(resolvedPath);

      if (openAfterSave && existsAfterWrite) {
        await openWithWindowsShell(resolvedPath);
      }

      return buildToolResult({
        success: existsAfterWrite,
        verified: existsAfterWrite,
        state: existsAfterWrite ? 'completed' : 'failed',
        fileCreated,
        filePath: resolvedPath,
        sheet: targetSheetName,
        cell: cellRef,
        value: parsedValue,
        message: `تم ${fileCreated ? 'إنشاء وحفظ' : 'تحديث'} خلية ${cellRef} بقيمة (${parsedValue}) في الملف "${path.basename(resolvedPath)}" بنجاح.`,
      });
    } catch (err) {
      if (err?.code === 'EBUSY') {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'locked',
          error: {
            code: 'FILE_LOCKED',
            reason: `الملف "${path.basename(fileName || 'Book1.xlsx')}" مفتوح ومقفول حالياً في برنامج آخر.`,
            recoveryHint: 'يرجى إغلاق الملف من برنامج Excel أولاً ثم إعادة المحاولة.',
          },
          message: 'الملف مقفول حالياً، اقفله من Excel الأول وجرب تاني.',
        });
      }

      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        error: {
          code: err?.code || 'EXCEL_WRITE_ERROR',
          reason: err.message,
          recoveryHint: 'تأكد من صحة اسم الملف وعنوان الخلية.',
        },
        message: `فشل تعديل ملف الإكسيل: ${err.message}`,
      });
    }
  },
});

/**
 * AI Tool: File & Desktop Operations with discriminatedUnion Poka-Yoke schema & HITL protection
 */
export const fileOperation = tool({
  description:
    'التعامل مع الملفات والمجلدات على سطح المكتب: list_desktop لعرض ملفات الديسكتوب (بدون target)، open لفتح ملف أو مجلد (يتطلب target)، create_folder لإنشاء مجلد (يتطلب target)، delete لحذف ملف أو مجلد (يتطلب target وموافقة المستخدم).',
  inputSchema: z.object({
    action: z
      .enum(['open', 'list_desktop', 'create_folder', 'delete'])
      .describe('نوع العملية على الملفات: open أو list_desktop أو create_folder أو delete'),
    target: z
      .string()
      .optional()
      .describe('اسم الملف أو المجلد على الديسكتوب أو مساره الكامل (مطلوب لـ open و create_folder و delete)'),
  }),
  execute: async ({ action, target }, { serverConfirmed = false } = {}) => {
    const desktopDir = path.join(os.homedir(), 'Desktop');

    if (action === 'list_desktop') {
      try {
        const entries = fs.readdirSync(desktopDir);
        return buildToolResult({
          success: true,
          verified: true,
          state: 'completed',
          action: 'list_desktop',
          directory: desktopDir,
          count: entries.length,
          files: entries.slice(0, 50),
          message: `يوجد ${entries.length} عنصر على سطح المكتب.`,
        });
      } catch (err) {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'failed',
          error: {
            code: 'LIST_DESKTOP_FAILED',
            reason: err.message,
            recoveryHint: 'تأكد من وجود مجلد سطح المكتب وإمكانية قراءته.',
          },
          message: `تعذر قراءة سطح المكتب: ${err.message}`,
        });
      }
    }

    if (!target || !target.trim()) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'invalid_input',
        error: {
          code: 'MISSING_TARGET',
          reason: 'يجب تحديد اسم الملف أو المجلد المستهدف (target).',
          recoveryHint: 'مرّر اسم الملف أو مساره الكامل في الحقل target.',
        },
        message: 'يجب تحديد اسم الملف أو المجلد المستهدف.',
      });
    }

    let resolvedPath = resolveDesktopOrPath(target);

    if (action === 'open') {
      if (!fs.existsSync(resolvedPath)) {
        const tokenMatch = findBestTokenMatch(target, [
          path.dirname(resolvedPath),
          path.join(os.homedir(), 'Desktop'),
          path.join(os.homedir(), 'Downloads'),
        ]);
        if (tokenMatch) {
          resolvedPath = tokenMatch.path;
        }
      }
      if (!fs.existsSync(resolvedPath)) {
        const closest = findClosestFiles(path.basename(resolvedPath), path.dirname(resolvedPath), 3);
        const hint = closest.length > 0
          ? `أقرب ملفات مشابهة: ${closest.join('، ')}`
          : 'تأكد من اسم الملف أو اعرض محتويات الديسكتوب عبر list_desktop.';

        return buildToolResult({
          success: false,
          verified: false,
          state: 'not_found',
          action: 'open',
          path: resolvedPath,
          similarFiles: closest,
          error: {
            code: 'FILE_NOT_FOUND',
            reason: `الملف أو المجلد غير موجود: ${resolvedPath}`,
            recoveryHint: hint,
          },
          message: `الملف غير موجود. ${hint}`,
        });
      }

      // Check for EBUSY file lock before opening regular files
      try {
        const stat = fs.statSync(resolvedPath);
        if (stat.isFile()) {
          const fd = fs.openSync(resolvedPath, 'r+');
          fs.closeSync(fd);
        }
      } catch (lockErr) {
        if (lockErr?.code === 'EBUSY') {
          return buildToolResult({
            success: false,
            verified: false,
            state: 'locked',
            action: 'open',
            path: resolvedPath,
            error: {
              code: 'FILE_LOCKED',
              reason: `الملف "${path.basename(resolvedPath)}" مقفول حالياً من برنامج آخر.`,
              recoveryHint: 'يرجى إغلاق الملف من برنامج Excel أولاً ثم إعادة المحاولة.',
            },
            message: 'الملف مقفول حالياً، اقفله من Excel الأول وجرب تاني.',
          });
        }
      }

      const shellRes = await openWithWindowsShell(resolvedPath);
      if (!shellRes.success) {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'failed',
          action: 'open',
          path: resolvedPath,
          error: shellRes.error,
          message: `فشل فتح الملف: ${shellRes.error?.reason || 'خطأ غير معروف'}`,
        });
      }

      return buildToolResult({
        success: true,
        verified: true,
        state: 'opened',
        action: 'open',
        path: resolvedPath,
        method: shellRes.method,
        message: `تم فتح "${path.basename(resolvedPath)}" بنجاح.`,
      });
    }

    if (action === 'create_folder') {
      try {
        fs.mkdirSync(resolvedPath, { recursive: true });
        const verified = fs.existsSync(resolvedPath);
        return buildToolResult({
          success: verified,
          verified,
          state: verified ? 'created' : 'failed',
          action: 'create_folder',
          path: resolvedPath,
          message: `تم إنشاء المجلد "${path.basename(resolvedPath)}" بنجاح.`,
        });
      } catch (err) {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'failed',
          error: {
            code: err?.code || 'CREATE_FOLDER_FAILED',
            reason: err.message,
            recoveryHint: 'تأكد من صلاحيات الكتابة وصحة اسم المجلد.',
          },
          message: `فشل إنشاء المجلد: ${err.message}`,
        });
      }
    }

    if (action === 'delete') {
      if (serverConfirmed !== true) {
        console.warn(`[officeFileTools:fileOperation] Blocked unconfirmed file delete: ${resolvedPath}`);
        const actionId = crypto.randomUUID();
        return buildToolResult({
          success: false,
          verified: false,
          state: 'awaiting_confirmation',
          status: 'awaiting_confirmation',
          requiresConfirmation: true,
          action: 'delete',
          target: resolvedPath,
          pendingAction: {
            id: actionId,
            toolName: 'fileOperation',
            realAction: 'delete',
            action: 'delete',
            args: { action, target },
            title: `تأكيد حذف الملف: ${path.basename(resolvedPath)}`,
            reason: `حذف الملف أو المجلد (${resolvedPath}) إجراء حساس لا يمكن التراجع عنه`,
          },
          error: {
            code: 'CONFIRMATION_REQUIRED',
            reason: 'حذف الملف يتطلب موافقة المستخدم الصريحة أولاً.',
            recoveryHint: 'اضغط على زر الموافقة في الواجهة للمتابعة.',
          },
          message: `حذف "${path.basename(resolvedPath)}" يتطلب تأكيدك الصريح عبر زر الموافقة أولاً.`,
        });
      }

      try {
        if (!fs.existsSync(resolvedPath)) {
          return buildToolResult({
            success: false,
            verified: false,
            state: 'not_found',
            error: {
              code: 'FILE_NOT_FOUND',
              reason: `الملف المطلوب حذفه غير موجود: ${resolvedPath}`,
              recoveryHint: 'تأكد من المسار أو اسم الملف.',
            },
            message: `الملف المطلوب حذفه غير موجود: ${resolvedPath}`,
          });
        }
        fs.rmSync(resolvedPath, { recursive: true, force: true });
        if (fs.existsSync(resolvedPath)) {
          return buildToolResult({
            success: false,
            verified: false,
            state: 'failed',
            error: {
              code: 'DELETE_VERIFY_FAILED',
              reason: `فشل التحقق من حذف "${path.basename(resolvedPath)}" من القرص.`,
              recoveryHint: 'تأكد من إغلاق الملف من أي برنامج يستخدمه وحاول مجدداً.',
            },
            message: `فشل التحقق من حذف "${path.basename(resolvedPath)}" من القرص.`,
          });
        }
        return buildToolResult({
          success: true,
          verified: true,
          state: 'deleted',
          action: 'delete',
          path: resolvedPath,
          message: `تم حذف "${path.basename(resolvedPath)}" بنجاح.`,
        });
      } catch (err) {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'failed',
          error: {
            code: err?.code || 'DELETE_FAILED',
            reason: err.message,
            recoveryHint: 'تأكد من أن الملف غير مفتوح في برنامج آخر.',
          },
          message: `فشل حذف الملف: ${err.message}`,
        });
      }
    }

    return buildToolResult({
      success: false,
      verified: false,
      state: 'invalid_action',
      error: {
        code: 'UNKNOWN_ACTION',
        reason: `عملية غير معروفة: ${action}`,
        recoveryHint: 'استخدم أحد الإجراءات: list_desktop, open, create_folder, delete.',
      },
      message: `عملية غير معروفة: ${action}`,
    });
  },
});
