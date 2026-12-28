import { tool } from 'ai';
import { z } from 'zod';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildToolResult } from '../utils/windowsShell.js';

export const ALLOWED_ROOTS = Object.freeze({
  desktop: path.resolve(os.homedir(), 'Desktop'),
  downloads: path.resolve(os.homedir(), 'Downloads'),
  documents: path.resolve(os.homedir(), 'Documents'),
  temp: path.resolve(os.tmpdir()),
});

const ALLOWED_TEXT_EXTENSIONS = new Set(['.txt', '.md', '.json', '.csv', '.log']);
const MAX_TEXT_FILE_BYTES = 20 * 1024; // 20 KB
const MAX_LIST_ITEMS = 50;
const MAX_SEARCH_RESULTS = 20;
const MAX_SEARCH_DEPTH = 3;

const ROOT_ALIASES = {
  desktop: 'desktop',
  'ديسكتوب': 'desktop',
  'الديسكتوب': 'desktop',
  'سطح المكتب': 'desktop',
  downloads: 'downloads',
  'داونلود': 'downloads',
  'داونلودز': 'downloads',
  'الداونلودز': 'downloads',
  'تنزيلات': 'downloads',
  'التنزيلات': 'downloads',
  documents: 'documents',
  'دوكيومنتس': 'documents',
  'الدوكيومنتس': 'documents',
  'مستندات': 'documents',
  'المستندات': 'documents',
};

function isPathInsideRoot(candidatePath, rootPath) {
  const normCandidate = path.resolve(candidatePath).toLowerCase();
  const normRoot = path.resolve(rootPath).toLowerCase();
  if (normCandidate === normRoot) return true;
  const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normCandidate.startsWith(rootWithSep);
}

function isSensitivePath(rawPath, resolvedPath) {
  const checkStr = `${rawPath || ''} ${resolvedPath || ''}`.toLowerCase();
  const base = path.basename(resolvedPath || '').toLowerCase();

  // Block .env files and SQLite database files anywhere
  if (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) {
    return true;
  }
  if (/\.(?:db|db-wal|db-shm|sqlite|sqlite3)$/i.test(base)) {
    return true;
  }
  if (/[/\\]server[/\\]data[/\\]/i.test(checkStr)) {
    return true;
  }
  if (/^[a-z]:\\windows(?:\\|$)/i.test(resolvedPath || '')) {
    return true;
  }
  return false;
}

/**
 * Resolves a user-supplied path against ALLOWED_ROOTS (Desktop, Downloads, Documents).
 * Blocks `..` traversal, paths outside ALLOWED_ROOTS, symlinks escaping roots, and sensitive files.
 */
export function resolveSafePath(inputPath, defaultRootKey = 'downloads') {
  const raw = String(inputPath || '').trim();

  if (!raw) {
    const fallback = ALLOWED_ROOTS[defaultRootKey] || ALLOWED_ROOTS.downloads;
    return { ok: true, resolved: fallback };
  }

  // Explicitly block any parent directory traversal segments
  const normalizedSlashes = raw.replace(/\\/g, '/');
  if (/(?:^|\/)\.\.(?:\/|$)/.test(normalizedSlashes)) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_BLOCKED',
      reason: 'تم رفض المسار لأنه يحتوي على تنقل غير مسموح (..).',
    };
  }

  // Check friendly root alias (exact match or alias/subpath)
  const lowerRaw = raw.toLowerCase();
  let candidate;
  if (ROOT_ALIASES[lowerRaw]) {
    candidate = ALLOWED_ROOTS[ROOT_ALIASES[lowerRaw]];
  } else {
    const parts = normalizedSlashes.split('/');
    const firstKey = ROOT_ALIASES[parts[0].toLowerCase()];
    if (firstKey) {
      candidate = path.resolve(ALLOWED_ROOTS[firstKey], ...parts.slice(1));
    } else if (path.isAbsolute(raw)) {
      candidate = path.resolve(raw);
    } else {
      const baseRoot = ALLOWED_ROOTS[defaultRootKey] || ALLOWED_ROOTS.downloads;
      candidate = path.resolve(baseRoot, raw);
    }
  }

  if (isSensitivePath(raw, candidate)) {
    return {
      ok: false,
      code: 'SENSITIVE_PATH_BLOCKED',
      reason: 'غير مسموح بالوصول إلى ملفات البيئة (.env) أو قواعد البيانات أو ملفات النظام.',
    };
  }

  const allowedRootsList = Object.values(ALLOWED_ROOTS);
  const insideAllowed = allowedRootsList.some((root) => isPathInsideRoot(candidate, root));
  if (!insideAllowed) {
    return {
      ok: false,
      code: 'PATH_NOT_ALLOWED',
      reason: 'المسار خارج المجلدات المسموح بها (Desktop, Downloads, Documents فقط).',
    };
  }

  // If the target exists on disk, verify realpath (prevents symlink escape)
  try {
    if (fs.existsSync(candidate)) {
      const real = fs.realpathSync(candidate);
      if (isSensitivePath(raw, real) || !allowedRootsList.some((r) => isPathInsideRoot(real, r))) {
        return {
          ok: false,
          code: 'SYMLINK_ESCAPE_BLOCKED',
          reason: 'المسار الحقيقي يخرج عن المجلدات المسموح بها.',
        };
      }
    }
  } catch {
    // Ignore realpath permission issues; subsequent fs call will handle cleanly
  }

  return { ok: true, resolved: candidate };
}

function handleListDirectory({ targetPath, sortBy = 'modified', limit = MAX_LIST_ITEMS }) {
  const safe = resolveSafePath(targetPath, 'downloads');
  if (!safe.ok) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'list_directory',
      message: safe.reason,
      error: { code: safe.code, reason: safe.reason },
    });
  }

  const dirPath = safe.resolved;
  if (!fs.existsSync(dirPath)) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'list_directory',
      path: dirPath,
      message: 'المجلد غير موجود.',
      error: { code: 'DIR_NOT_FOUND', reason: `المجلد غير موجود: ${dirPath}` },
    });
  }

  const stat = fs.statSync(dirPath);
  if (!stat.isDirectory()) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'list_directory',
      path: dirPath,
      message: 'المسار المحدد ليس مجلداً.',
      error: { code: 'NOT_A_DIRECTORY', reason: `المسار ليس مجلداً: ${dirPath}` },
    });
  }

  const cappedLimit = Math.max(1, Math.min(MAX_LIST_ITEMS, Number(limit) || MAX_LIST_ITEMS));
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const items = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.toLowerCase() === 'desktop.ini') continue;
    const full = path.join(dirPath, entry.name);
    if (isSensitivePath(entry.name, full)) continue;
    try {
      const s = fs.statSync(full);
      items.push({
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : 'file',
        sizeBytes: entry.isDirectory() ? 0 : s.size,
        modifiedAt: s.mtime.toISOString(),
        _mtimeMs: s.mtimeMs,
      });
    } catch {
      // Skip inaccessible entry
    }
  }

  if (sortBy === 'name') {
    items.sort((a, b) => a.name.localeCompare(b.name));
  } else if (sortBy === 'size') {
    items.sort((a, b) => b.sizeBytes - a.sizeBytes);
  } else {
    items.sort((a, b) => b._mtimeMs - a._mtimeMs);
  }

  const sliced = items.slice(0, cappedLimit).map(({ _mtimeMs, ...rest }) => rest);
  const previewNames = sliced
    .slice(0, 6)
    .map((i) => `${i.type === 'directory' ? '📁' : '📄'} ${i.name}`)
    .join('، ');

  return buildToolResult({
    success: true,
    verified: true,
    state: 'completed',
    action: 'list_directory',
    path: dirPath,
    totalCount: items.length,
    returnedCount: sliced.length,
    items: sliced,
    message:
      sliced.length === 0
        ? `المجلد (${path.basename(dirPath)}) فاضي حالياً.`
        : `لقيت ${items.length} عنصر في ${path.basename(dirPath)}${previewNames ? `: ${previewNames}${items.length > 6 ? '...' : ''}` : ''}`,
  });
}

function handleSearchFiles({ query = '', extension = '', targetPath = '', maxDepth = MAX_SEARCH_DEPTH, limit = MAX_SEARCH_RESULTS }) {
  const cleanQuery = String(query || '').trim().toLowerCase();
  const cleanExt = String(extension || '')
    .trim()
    .toLowerCase()
    .replace(/^\./, '');

  if (!cleanQuery && !cleanExt) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'search_files',
      message: 'يرجى تحديد اسم ملف أو امتداد للبحث عنه.',
      error: { code: 'MISSING_SEARCH_CRITERIA', reason: 'لم يتم تحديد query أو extension للبحث.' },
    });
  }

  let rootsToScan = [];
  if (targetPath && targetPath.toLowerCase() !== 'all') {
    const safe = resolveSafePath(targetPath, 'downloads');
    if (!safe.ok) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'search_files',
        message: safe.reason,
        error: { code: safe.code, reason: safe.reason },
      });
    }
    rootsToScan = [safe.resolved];
  } else {
    rootsToScan = Object.values(ALLOWED_ROOTS).filter((r) => fs.existsSync(r));
  }

  const depthLimit = Math.max(1, Math.min(MAX_SEARCH_DEPTH, Number(maxDepth) || MAX_SEARCH_DEPTH));
  const resultLimit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Number(limit) || MAX_SEARCH_RESULTS));
  const matches = [];

  function walk(dir, depth) {
    if (depth > depthLimit || matches.length >= resultLimit * 3) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (isSensitivePath(entry.name, full)) continue;

      const lowerName = entry.name.toLowerCase();
      if (entry.isDirectory()) {
        if (cleanQuery && !cleanExt && lowerName.includes(cleanQuery)) {
          try {
            const s = fs.statSync(full);
            matches.push({
              name: entry.name,
              path: full,
              type: 'directory',
              sizeBytes: 0,
              modifiedAt: s.mtime.toISOString(),
              _mtimeMs: s.mtimeMs,
            });
          } catch {}
        }
        if (depth < depthLimit) {
          walk(full, depth + 1);
        }
      } else {
        const ext = path.extname(lowerName).replace(/^\./, '');
        const extOk = !cleanExt || ext === cleanExt;
        const nameOk = !cleanQuery || lowerName.includes(cleanQuery);
        if (extOk && nameOk) {
          try {
            const s = fs.statSync(full);
            matches.push({
              name: entry.name,
              path: full,
              type: 'file',
              sizeBytes: s.size,
              modifiedAt: s.mtime.toISOString(),
              _mtimeMs: s.mtimeMs,
            });
          } catch {}
        }
      }
    }
  }

  for (const r of rootsToScan) {
    walk(r, 1);
  }

  matches.sort((a, b) => b._mtimeMs - a._mtimeMs);
  const top = matches.slice(0, resultLimit).map(({ _mtimeMs, ...rest }) => rest);
  const label = cleanExt ? `*.${cleanExt}` : cleanQuery;
  const preview = top
    .slice(0, 5)
    .map((f) => f.name)
    .join('، ');

  return buildToolResult({
    success: true,
    verified: true,
    state: 'completed',
    action: 'search_files',
    query: cleanQuery || undefined,
    extension: cleanExt || undefined,
    count: top.length,
    results: top,
    message:
      top.length === 0
        ? `ملقتش ملفات مطابقة لـ "${label}" في المجلدات المسموح بها.`
        : `لقيت ${top.length} نتيجة لـ "${label}": ${preview}${top.length > 5 ? '...' : ''}`,
  });
}

function handleReadTextFile({ targetPath }) {
  if (!targetPath || !String(targetPath).trim()) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'read_text_file',
      message: 'يجب تحديد مسار الملف النصي المراد قراءته.',
      error: { code: 'MISSING_PATH', reason: 'لم يتم تمرير مسار الملف.' },
    });
  }

  const safe = resolveSafePath(targetPath, 'documents');
  if (!safe.ok) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'read_text_file',
      message: safe.reason,
      error: { code: safe.code, reason: safe.reason },
    });
  }

  const filePath = safe.resolved;
  const ext = path.extname(filePath).toLowerCase();
  if (!ALLOWED_TEXT_EXTENSIONS.has(ext)) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'read_text_file',
      path: filePath,
      message: `امتداد الملف (${ext || 'بدون امتداد'}) غير مسموح به للقراءة النصية. الامتدادات المسموحة: .txt, .md, .json, .csv, .log`,
      error: {
        code: 'DISALLOWED_EXTENSION',
        reason: 'يُسمح فقط بقراءة الملفات النصية الخفيفة (.txt, .md, .json, .csv, .log).',
      },
    });
  }

  if (!fs.existsSync(filePath)) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'read_text_file',
      path: filePath,
      message: 'الملف غير موجود.',
      error: { code: 'FILE_NOT_FOUND', reason: `الملف غير موجود: ${filePath}` },
    });
  }

  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'read_text_file',
      path: filePath,
      message: 'المسار المحدد ليس ملفاً.',
      error: { code: 'NOT_A_FILE', reason: `المسار ليس ملفاً: ${filePath}` },
    });
  }

  if (stat.size > MAX_TEXT_FILE_BYTES) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'read_text_file',
      path: filePath,
      sizeBytes: stat.size,
      message: `حجم الملف (${Math.round(stat.size / 1024)}KB) أكبر من الحد الأقصى المسموح (20KB).`,
      error: {
        code: 'FILE_TOO_LARGE',
        reason: `الحد الأقصى لقراءة الملفات النصية هو 20KB.`,
      },
    });
  }

  const content = fs.readFileSync(filePath, 'utf8');
  return buildToolResult({
    success: true,
    verified: true,
    state: 'completed',
    action: 'read_text_file',
    path: filePath,
    sizeBytes: stat.size,
    lineCount: content ? content.split(/\r?\n/).length : 0,
    content,
    message: `تم قراءة الملف "${path.basename(filePath)}" (${stat.size} بايت).`,
  });
}

function handleCreateOrOrganizeFile({ operation, sourcePath, targetPath, content = '', overwrite = false }) {
  if (!operation) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'create_or_organize_file',
      message: 'يجب تحديد نوع العملية (mkdir أو write أو move أو copy).',
      error: { code: 'MISSING_OPERATION', reason: 'لم يتم تحديد operation.' },
    });
  }

  const safeTarget = resolveSafePath(targetPath, 'documents');
  if (!safeTarget.ok || !targetPath) {
    const reason = safeTarget.ok ? 'يجب تحديد المسار الهدف (targetPath).' : safeTarget.reason;
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'create_or_organize_file',
      operation,
      message: reason,
      error: { code: safeTarget.ok ? 'MISSING_TARGET' : safeTarget.code, reason },
    });
  }

  if (operation === 'mkdir') {
    fs.mkdirSync(safeTarget.resolved, { recursive: true });
    const exists = fs.existsSync(safeTarget.resolved);
    return buildToolResult({
      success: exists,
      verified: exists,
      state: exists ? 'completed' : 'failed',
      action: 'create_or_organize_file',
      operation: 'mkdir',
      targetPath: safeTarget.resolved,
      message: exists
        ? `تم إنشاء المجلد "${path.basename(safeTarget.resolved)}" بنجاح.`
        : `فشل التحقق من إنشاء المجلد "${path.basename(safeTarget.resolved)}".`,
    });
  }

  if (operation === 'write' || operation === 'write_file') {
    fs.mkdirSync(path.dirname(safeTarget.resolved), { recursive: true });
    fs.writeFileSync(safeTarget.resolved, String(content ?? ''), 'utf8');
    const exists = fs.existsSync(safeTarget.resolved);
    return buildToolResult({
      success: exists,
      verified: exists,
      state: exists ? 'completed' : 'failed',
      action: 'create_or_organize_file',
      operation: 'write',
      targetPath: safeTarget.resolved,
      message: exists
        ? `تم كتابة الملف "${path.basename(safeTarget.resolved)}" بنجاح.`
        : `فشل التحقق من كتابة الملف "${path.basename(safeTarget.resolved)}".`,
    });
  }

  // move / copy require valid sourcePath
  const safeSource = resolveSafePath(sourcePath, 'documents');
  if (!safeSource.ok || !sourcePath) {
    const reason = safeSource.ok ? 'يجب تحديد المسار المصدر (sourcePath).' : safeSource.reason;
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'create_or_organize_file',
      operation,
      message: reason,
      error: { code: safeSource.ok ? 'MISSING_SOURCE' : safeSource.code, reason },
    });
  }

  if (!fs.existsSync(safeSource.resolved)) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'create_or_organize_file',
      operation,
      sourcePath: safeSource.resolved,
      message: 'الملف المصدر غير موجود.',
      error: { code: 'SOURCE_NOT_FOUND', reason: `المصدر غير موجود: ${safeSource.resolved}` },
    });
  }

  if (fs.existsSync(safeTarget.resolved) && overwrite !== true) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'create_or_organize_file',
      operation,
      targetPath: safeTarget.resolved,
      message: `الملف الهدف "${path.basename(safeTarget.resolved)}" موجود بالفعل. حدد overwrite=true للكتابة فوقه.`,
      error: {
        code: 'TARGET_ALREADY_EXISTS',
        reason: 'تم منع الكتابة فوق ملف موجود حفاظاً على بياناتك.',
      },
    });
  }

  fs.mkdirSync(path.dirname(safeTarget.resolved), { recursive: true });

  if (operation === 'copy' || operation === 'copy_file') {
    fs.copyFileSync(safeSource.resolved, safeTarget.resolved);
    const exists = fs.existsSync(safeTarget.resolved);
    return buildToolResult({
      success: exists,
      verified: exists,
      state: exists ? 'completed' : 'failed',
      action: 'create_or_organize_file',
      operation: 'copy',
      sourcePath: safeSource.resolved,
      targetPath: safeTarget.resolved,
      message: exists
        ? `تم نسخ "${path.basename(safeSource.resolved)}" إلى "${path.basename(safeTarget.resolved)}".`
        : `فشل التحقق من نسخ الملف إلى "${path.basename(safeTarget.resolved)}".`,
    });
  }

  if (operation === 'move' || operation === 'move_file') {
    fs.copyFileSync(safeSource.resolved, safeTarget.resolved);
    if (!fs.existsSync(safeTarget.resolved)) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'create_or_organize_file',
        operation: 'move',
        sourcePath: safeSource.resolved,
        targetPath: safeTarget.resolved,
        message: 'فشل التحقق من وجود الملف في الوجهة قبل حذف المصدر.',
        error: { code: 'MOVE_VERIFY_FAILED', reason: 'Destination file missing after copy.' },
      });
    }
    fs.unlinkSync(safeSource.resolved);
    return buildToolResult({
      success: true,
      verified: true,
      state: 'completed',
      action: 'create_or_organize_file',
      operation: 'move',
      sourcePath: safeSource.resolved,
      targetPath: safeTarget.resolved,
      message: `تم نقل "${path.basename(safeSource.resolved)}" إلى "${path.basename(safeTarget.resolved)}".`,
    });
  }

  return buildToolResult({
    success: false,
    verified: false,
    state: 'failed',
    action: 'create_or_organize_file',
    message: 'عملية غير مدعومة (العمليات المتاحة: mkdir, move, copy فقط بدون حذف).',
    error: { code: 'UNKNOWN_OPERATION', reason: `العملية "${operation}" غير مدعومة.` },
  });
}

export const filesystem_mcp = tool({
  description:
    'أداة إدارة والبحث في الملفات المحلية بأمان داخل Desktop وDownloads وDocuments فقط: استعراض مجلد (list_directory)، بحث عن ملفات (search_files)، قراءة ملف نصي خفيف (read_text_file)، وإنشاء مجلد أو نقل/نسخ ملف بدون حذف (create_or_organize_file).',
  inputSchema: z.object({
    action: z
      .enum(['list_directory', 'search_files', 'read_text_file', 'create_or_organize_file'])
      .describe('الإجراء المطلوب على الملفات'),
    path: z
      .string()
      .optional()
      .describe('المسار أو اسم المجلد (desktop / downloads / documents أو مسار داخلهم)'),
    query: z.string().optional().describe('اسم أو جزء من اسم الملف للبحث عنه في search_files'),
    extension: z.string().optional().describe('امتداد الملف للبحث (مثل pdf, xlsx, docx, png)'),
    sortBy: z
      .enum(['modified', 'name', 'size'])
      .optional()
      .describe('طريقة ترتيب list_directory (افتراضي modified الأحدث أولاً)'),
    maxDepth: z.number().int().min(1).max(3).optional().describe('أقصى عمق للبحث (افتراضي 3)'),
    limit: z.number().int().min(1).max(50).optional().describe('الحد الأقصى للنتائج'),
    operation: z
      .enum(['mkdir', 'write', 'write_file', 'move', 'move_file', 'copy', 'copy_file'])
      .optional()
      .describe('نوع العملية لـ create_or_organize_file (بدون حذف)'),
    filePath: z.string().optional().describe('اسم بديل للمسار'),
    sourcePath: z.string().optional().describe('المسار المصدر لـ move أو copy'),
    source: z.string().optional().describe('اسم بديل للمسار المصدر'),
    from: z.string().optional().describe('اسم بديل للمسار المصدر'),
    targetPath: z.string().optional().describe('المسار الهدف لـ mkdir أو move أو copy'),
    destination: z.string().optional().describe('اسم بديل للمسار الهدف'),
    to: z.string().optional().describe('اسم بديل للمسار الهدف'),
    content: z.string().optional().describe('المحتوى النصي لعملية write'),
    overwrite: z
      .boolean()
      .optional()
      .describe('السماح بالكتابة فوق ملف موجود في move/copy (افتراضي false)'),
  }),
  execute: async ({
    action,
    path: targetDirOrFile,
    filePath,
    query,
    extension,
    sortBy,
    maxDepth,
    limit,
    operation,
    sourcePath,
    source,
    from,
    targetPath,
    destination,
    to,
    content,
    overwrite,
  }) => {
    const normalizedTarget = targetPath || targetDirOrFile || filePath || destination || to;
    const normalizedSource = sourcePath || source || from;

    if (action === 'list_directory') {
      return handleListDirectory({ targetPath: normalizedTarget, sortBy, limit });
    }
    if (action === 'search_files') {
      return handleSearchFiles({
        query,
        extension,
        targetPath: normalizedTarget,
        maxDepth,
        limit,
      });
    }
    if (action === 'read_text_file') {
      return handleReadTextFile({ targetPath: normalizedTarget || normalizedSource });
    }
    if (action === 'create_or_organize_file') {
      return handleCreateOrOrganizeFile({
        operation,
        sourcePath: normalizedSource,
        targetPath: normalizedTarget,
        content,
        overwrite,
      });
    }
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: 'إجراء غير مدعوم في filesystem_mcp.',
      error: { code: 'UNKNOWN_ACTION', reason: `الإجراء "${action}" غير معروف.` },
    });
  },
});

export const filesystemMcp = filesystem_mcp;
