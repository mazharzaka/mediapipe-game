import { DatabaseSync } from "node:sqlite";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_DB_PATH = path.resolve(__dirname, "../data/zaza.db");
export const SLIDING_WINDOW_LIMIT = 2;
export const COMPACTION_THRESHOLD = 10;

let dbInstance = null;
let lastFileIndexScanAt = 0;
const FILE_INDEX_TTL_MS = 60 * 1000;

const IMPORTANT_EXTENSIONS = new Set([
  ".pdf", ".xlsx", ".xls", ".csv", ".docx", ".doc", ".pptx", ".ppt",
  ".txt", ".md", ".json", ".png", ".jpg", ".jpeg", ".webp",
  ".mp4", ".mp3", ".zip", ".rar", ".7z", ".py", ".js", ".ts", ".html",
]);

const IGNORED_NAMES = new Set([
  "desktop.ini",
  "thumbs.db",
  ".ds_store",
  "node_modules",
  ".git",
]);

export function normalizeLookupText(raw) {
  return String(raw || "")
    .replace(/[\u064B-\u065F\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/[ة]/g, "ه")
    .replace(/[ى]/g, "ي")
    .replace(/[؟?!.,،؛:"'()\[\]{}_\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function normalizeAliasKey(alias) {
  return normalizeLookupText(alias);
}

/**
 * Initializes (or returns) the singleton SQLite database at server/data/zaza.db with WAL mode
 * and creates the 4 required tables: messages, active_state, user_aliases, file_index.
 */
export function getDb() {
  if (dbInstance) return dbInstance;

  const dbPath = process.env.ZAZA_DB_PATH
    ? path.resolve(process.env.ZAZA_DB_PATH)
    : DEFAULT_DB_PATH;
  const dataDir = path.dirname(dbPath);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA busy_timeout = 3000;");
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL DEFAULT 'default',
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      summary TEXT DEFAULT NULL,
      is_compacted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, id);

    CREATE TABLE IF NOT EXISTS active_state (
      session_id TEXT PRIMARY KEY,
      last_opened_file TEXT DEFAULT NULL,
      last_opened_app TEXT DEFAULT NULL,
      last_opened_url TEXT DEFAULT NULL,
      last_tool TEXT DEFAULT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS user_aliases (
      alias TEXT PRIMARY KEY,
      target_type TEXT NOT NULL,
      target_value TEXT NOT NULL,
      reply_text TEXT DEFAULT NULL
    );

    CREATE TABLE IF NOT EXISTS app_aliases (
      alias TEXT PRIMARY KEY,
      target_path TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS file_index (
      path TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      ext TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_file_index_norm ON file_index(normalized_name);

    CREATE TABLE IF NOT EXISTS request_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      user_query TEXT NOT NULL,
      route_type TEXT,
      model_used TEXT,
      tools_called TEXT,
      tool_args TEXT,
      tool_results TEXT,
      total_tokens INTEGER DEFAULT 0,
      latency_ms INTEGER DEFAULT 0,
      status TEXT,
      error_reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_request_logs_created_at ON request_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_request_logs_status ON request_logs(status);

    CREATE TABLE IF NOT EXISTS indexed_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT UNIQUE NOT NULL,
      file_name TEXT NOT NULL,
      file_type TEXT,
      mtime_ms INTEGER,
      chunk_count INTEGER DEFAULT 0,
      indexed_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS document_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id INTEGER NOT NULL,
      chunk_index INTEGER NOT NULL,
      context_header TEXT,
      chunk_text TEXT NOT NULL,
      embedding_json TEXT NOT NULL,
      FOREIGN KEY(doc_id) REFERENCES indexed_documents(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_document_chunks_doc_id ON document_chunks(doc_id);
  `);

  // Safe migration check in case an older messages table lacked is_compacted
  try {
    const cols = db.prepare("PRAGMA table_info(messages)").all();
    if (!cols.some((c) => c.name === "is_compacted")) {
      db.exec("ALTER TABLE messages ADD COLUMN is_compacted INTEGER NOT NULL DEFAULT 0;");
    }
  } catch (_) {}

  try {
    const logCols = db.prepare("PRAGMA table_info(request_logs)").all();
    if (!logCols.some((c) => c.name === "tool_args")) {
      db.exec("ALTER TABLE request_logs ADD COLUMN tool_args TEXT;");
    }
    if (!logCols.some((c) => c.name === "tool_results")) {
      db.exec("ALTER TABLE request_logs ADD COLUMN tool_results TEXT;");
    }
  } catch (_) {}

  seedDefaultAliases(db);
  dbInstance = db;
  return dbInstance;
}

function seedDefaultAliases(db) {
  const erpPath = (process.env.ERP_PATH || "").trim();
  const erpUrl = (process.env.ERP_URL || "").trim() || "https://erp.example.com";

  const defaults = [
    {
      alias: "erp",
      target_type: erpPath ? "executable" : "url",
      target_value: erpPath || erpUrl,
      reply_text: "فتحتلك نظام الـ ERP يا باشا.",
    },
    {
      alias: "ايه ار بي",
      target_type: erpPath ? "executable" : "url",
      target_value: erpPath || erpUrl,
      reply_text: "فتحتلك نظام الـ ERP يا باشا.",
    },
  ];

  const stmt = db.prepare(`
    INSERT OR IGNORE INTO user_aliases (alias, target_type, target_value, reply_text)
    VALUES (?, ?, ?, ?)
  `);

  for (const item of defaults) {
    stmt.run(normalizeAliasKey(item.alias), item.target_type, item.target_value, item.reply_text);
  }
}

// ============================================================================
// 1. User Aliases API (setAlias, getAlias, listAliases, deleteAlias)
// ============================================================================

export function setAlias(aliasOrObj, targetType, targetValue, replyText = null) {
  const db = getDb();
  let alias = aliasOrObj;
  let tType = targetType;
  let tVal = targetValue;
  let rText = replyText;

  if (aliasOrObj && typeof aliasOrObj === "object") {
    alias = aliasOrObj.alias;
    tType = aliasOrObj.targetType ?? aliasOrObj.target_type;
    tVal = aliasOrObj.targetValue ?? aliasOrObj.target_value;
    rText = aliasOrObj.replyText ?? aliasOrObj.reply_text ?? null;
  }

  const key = normalizeAliasKey(alias);
  if (!key || !tType || !tVal) {
    throw new Error("setAlias requires alias, targetType, and targetValue");
  }

  db.prepare(`
    INSERT INTO user_aliases (alias, target_type, target_value, reply_text)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(alias) DO UPDATE SET
      target_type = excluded.target_type,
      target_value = excluded.target_value,
      reply_text = excluded.reply_text
  `).run(key, String(tType).trim(), String(tVal).trim(), rText ? String(rText).trim() : null);

  return getAlias(key);
}

export function getAlias(alias) {
  const db = getDb();
  const key = normalizeAliasKey(alias);
  if (!key) return null;

  const stmt = db.prepare(
    "SELECT alias, target_type, target_value, reply_text FROM user_aliases WHERE alias = ?"
  );
  let row = stmt.get(key);
  if (row) return { ...row };

  // Also check without leading Arabic definite article "ال" (e.g. "الerp" or "ال erp" -> "erp")
  const strippedAl = key.replace(/^ال\s*/, "").trim();
  if (strippedAl && strippedAl !== key) {
    row = stmt.get(strippedAl);
    if (row) return { ...row };
  }

  return null;
}

export function deleteAlias(alias) {
  const db = getDb();
  const key = normalizeAliasKey(alias);
  if (!key) return false;
  const info = db.prepare("DELETE FROM user_aliases WHERE alias = ?").run(key);
  return (info?.changes || 0) > 0;
}

export function listAliases() {
  const db = getDb();
  return db
    .prepare("SELECT alias, target_type, target_value, reply_text FROM user_aliases ORDER BY alias ASC")
    .all()
    .map((r) => ({ ...r }));
}

export function listAppAliases() {
  const db = getDb();
  return db
    .prepare("SELECT alias, target_path, created_at FROM app_aliases ORDER BY alias ASC")
    .all()
    .map((r) => ({ ...r }));
}

export function deleteAppAlias(alias) {
  const db = getDb();
  const raw = String(alias || "").trim();
  const norm = normalizeLookupText(raw);
  if (!norm) return false;

  const exact = db.prepare("DELETE FROM app_aliases WHERE lower(alias) = ?").run(norm);
  if ((exact?.changes || 0) > 0) return true;

  const all = db.prepare("SELECT alias FROM app_aliases").all();
  for (const row of all) {
    if (normalizeLookupText(row.alias) === norm) {
      const info = db.prepare("DELETE FROM app_aliases WHERE alias = ?").run(row.alias);
      if ((info?.changes || 0) > 0) return true;
    }
  }
  return false;
}

const pendingAppSuggestions = new Map();
const SUGGESTION_TTL_MS = 2 * 60 * 1000;

export function setPendingAppSuggestion(sessionId = "default", suggestion = null) {
  const sid = String(sessionId || "default").trim() || "default";
  if (!suggestion || !suggestion.spokenName || !suggestion.targetPath) {
    pendingAppSuggestions.delete(sid);
    return;
  }
  pendingAppSuggestions.set(sid, {
    ...suggestion,
    createdAt: Date.now(),
  });
}

export function getPendingAppSuggestion(sessionId = "default") {
  const sid = String(sessionId || "default").trim() || "default";
  const item = pendingAppSuggestions.get(sid);
  if (!item) return null;
  if (Date.now() - item.createdAt > SUGGESTION_TTL_MS) {
    pendingAppSuggestions.delete(sid);
    return null;
  }
  return item;
}

export function clearPendingAppSuggestion(sessionId = "default") {
  const sid = String(sessionId || "default").trim() || "default";
  pendingAppSuggestions.delete(sid);
}

// ============================================================================
// 2. Active State API (Session tracking for pronoun resolution)
// ============================================================================

export function getActiveState(sessionId = "default") {
  const db = getDb();
  const sid = String(sessionId || "default").trim() || "default";
  const row = db
    .prepare(
      `SELECT session_id, last_opened_file, last_opened_app, last_opened_url, last_tool, updated_at
       FROM active_state WHERE session_id = ?`
    )
    .get(sid);

  if (!row) {
    return {
      session_id: sid,
      last_opened_file: null,
      last_opened_app: null,
      last_opened_url: null,
      last_tool: null,
      updated_at: null,
    };
  }
  return { ...row };
}

export function updateActiveState(sessionId = "default", patch = {}) {
  const db = getDb();
  const sid = String(sessionId || "default").trim() || "default";
  const current = getActiveState(sid);

  const nextFile =
    Object.prototype.hasOwnProperty.call(patch, "last_opened_file")
      ? patch.last_opened_file
      : current.last_opened_file;
  const nextApp =
    Object.prototype.hasOwnProperty.call(patch, "last_opened_app")
      ? patch.last_opened_app
      : current.last_opened_app;
  const nextUrl =
    Object.prototype.hasOwnProperty.call(patch, "last_opened_url")
      ? patch.last_opened_url
      : current.last_opened_url;
  const nextTool =
    Object.prototype.hasOwnProperty.call(patch, "last_tool")
      ? patch.last_tool
      : current.last_tool;

  db.prepare(`
    INSERT INTO active_state (session_id, last_opened_file, last_opened_app, last_opened_url, last_tool, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(session_id) DO UPDATE SET
      last_opened_file = excluded.last_opened_file,
      last_opened_app = excluded.last_opened_app,
      last_opened_url = excluded.last_opened_url,
      last_tool = excluded.last_tool,
      updated_at = datetime('now')
  `).run(sid, nextFile ?? null, nextApp ?? null, nextUrl ?? null, nextTool ?? null);

  return getActiveState(sid);
}

export function clearActiveState(sessionId = "default") {
  const db = getDb();
  const sid = String(sessionId || "default").trim() || "default";
  db.prepare("DELETE FROM active_state WHERE session_id = ?").run(sid);
}

/**
 * Automatically updates active_state (and file_index if a file was created/updated)
 * whenever a tool succeeds in FastPath, Agent, or SocketHandler.
 */
export function recordToolExecutionState(sessionId = "default", toolName, args = {}, result = {}) {
  if (!toolName) return null;
  const succeeded = result && result.success !== false && !result.error;
  if (!succeeded) return getActiveState(sessionId);

  const sid = String(sessionId || "default").trim() || "default";
  const patch = { last_tool: toolName };

  if (toolName === "fileOperation") {
    const action = args?.action || result?.action;
    const targetPath = result?.path || args?.target || null;
    if ((action === "open" || action === "create_folder") && targetPath) {
      patch.last_opened_file = String(targetPath);
      upsertFileIndexEntry(String(targetPath));
    } else if (action === "delete" && targetPath) {
      const current = getActiveState(sid);
      if (
        current.last_opened_file &&
        path.basename(current.last_opened_file).toLowerCase() ===
          path.basename(String(targetPath)).toLowerCase()
      ) {
        patch.last_opened_file = null;
      }
      removeFileIndexEntry(String(targetPath));
    }
  } else if (toolName === "updateExcelCell") {
    const excelPath = result?.filePath || args?.fileName || null;
    if (excelPath) {
      patch.last_opened_file = String(excelPath);
      upsertFileIndexEntry(String(excelPath));
    }
  } else if (toolName === "openApplication") {
    const appName = args?.app || result?.app || args?.executable || args?.target || null;
    if (appName) {
      patch.last_opened_app = String(appName);
    }
    if (args?.path) {
      patch.last_opened_file = String(args.path);
    }
  } else if (toolName === "openBrowserUrl" || toolName === "playYoutubeVideo") {
    const urlVal = result?.url || args?.url || args?.query || null;
    if (urlVal) {
      patch.last_opened_url = String(urlVal);
    }
  } else if (toolName === "closeTarget" || toolName === "closeActiveTarget") {
    const kind = args?.targetType || args?.targetKind;
    if (kind === "file") patch.last_opened_file = null;
    else if (kind === "app") patch.last_opened_app = null;
    else if (kind === "url") patch.last_opened_url = null;
  }

  return updateActiveState(sid, patch);
}

/**
 * Builds a very short single-line Active Context hint for the System Prompt.
 * Example: [Active Context: lastFile="carvan.pdf", lastApp="Calculator"]
 */
export function formatActiveStatePromptLine(sessionId = "default") {
  const state = getActiveState(sessionId);
  const parts = [];
  const hasFile = Boolean(state.last_opened_file);
  const hasApp = Boolean(
    state.last_opened_app && !String(state.last_opened_app).startsWith("shell:")
  );

  if (hasFile) {
    const base = path.basename(state.last_opened_file);
    parts.push(`lastFile="${base}"`);
  }
  if (hasApp) {
    parts.push(`lastApp="${state.last_opened_app}"`);
  }
  if (hasFile && hasApp) {
    if (state.last_tool === "fileOperation" || state.last_tool === "updateExcelCell") {
      parts.push('activeTarget="file"');
    } else if (state.last_tool === "openApplication") {
      parts.push('activeTarget="app"');
    }
  }
  if (parts.length === 0) return "";
  return `[Active Context: ${parts.join(", ")}]`;
}

// ============================================================================
// 3. Messages, Sliding Window (max 6) & Compaction (> 10 uncompacted -> 2-line summary)
// ============================================================================

function clipText(str, maxLen = 45) {
  const clean = String(str || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 1) + "…";
}

/**
 * Generates a strict 2-line compacted summary combining any prior summary + older messages.
 */
export function buildTwoLineSummary(previousSummary, olderMessages = []) {
  const userSnippets = [];
  const assistantSnippets = [];

  if (previousSummary) {
    const prevLines = String(previousSummary)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (prevLines[0]) {
      const stripped0 = prevLines[0].replace(/^طلبات سابقة:\s*/, "").trim();
      if (stripped0) userSnippets.push(clipText(stripped0, 60));
    }
    if (prevLines[1]) {
      const stripped1 = prevLines[1].replace(/^نتائج سابقة:\s*/, "").trim();
      if (stripped1) assistantSnippets.push(clipText(stripped1, 60));
    }
  }

  for (const m of olderMessages) {
    const text = clipText(m.content, 36);
    if (!text) continue;
    if (m.role === "user") {
      if (!userSnippets.includes(text)) userSnippets.push(text);
    } else {
      if (!assistantSnippets.includes(text)) assistantSnippets.push(text);
    }
  }

  const line1Body = userSnippets.slice(-4).join(" | ") || "محادثة عامة";
  const line2Body = assistantSnippets.slice(-4).join(" | ") || "تم التنفيذ";

  return `طلبات سابقة: ${clipText(line1Body, 150)}\nنتائج سابقة: ${clipText(line2Body, 150)}`;
}

export function addMessage(sessionId = "default", role, content, summary = null) {
  const db = getDb();
  const sid = String(sessionId || "default").trim() || "default";
  const cleanContent = String(content ?? "").trim();
  if (!cleanContent) return null;

  const normalizedRole = role === "user" ? "user" : "assistant";
  const res = db
    .prepare(
      `INSERT INTO messages (session_id, role, content, summary, is_compacted, created_at)
       VALUES (?, ?, ?, ?, 0, datetime('now'))`
    )
    .run(sid, normalizedRole, cleanContent, summary);

  // Trigger automatic compaction whenever uncompacted messages exceed COMPACTION_THRESHOLD (10)
  compactSessionIfNeeded(sid);

  return Number(res.lastInsertRowid);
}

export function getLatestSummary(sessionId = "default") {
  const db = getDb();
  const sid = String(sessionId || "default").trim() || "default";
  const row = db
    .prepare(
      `SELECT summary FROM messages
       WHERE session_id = ? AND summary IS NOT NULL AND trim(summary) != ''
       ORDER BY id DESC LIMIT 1`
    )
    .get(sid);
  return row?.summary || null;
}

/**
 * Checks if uncompacted messages for `sessionId` exceed `threshold` (default 10).
 * If so, summarizes older messages (leaving `keepLive` = 6 live messages) into a 2-line `summary`
 * and persists it in SQLite `messages`.
 */
export function compactSessionIfNeeded(
  sessionId = "default",
  threshold = COMPACTION_THRESHOLD,
  keepLive = SLIDING_WINDOW_LIMIT
) {
  const db = getDb();
  const sid = String(sessionId || "default").trim() || "default";

  const uncompacted = db
    .prepare(
      `SELECT id, role, content FROM messages
       WHERE session_id = ? AND is_compacted = 0
       ORDER BY id ASC`
    )
    .all(sid);

  if (uncompacted.length <= threshold) {
    return {
      compacted: false,
      compactedCount: 0,
      liveCount: uncompacted.length,
      summary: getLatestSummary(sid),
    };
  }

  const olderToCompact = uncompacted.slice(0, Math.max(0, uncompacted.length - keepLive));
  if (olderToCompact.length === 0) {
    return {
      compacted: false,
      compactedCount: 0,
      liveCount: uncompacted.length,
      summary: getLatestSummary(sid),
    };
  }

  const prevSummary = getLatestSummary(sid);
  const newSummary = buildTwoLineSummary(prevSummary, olderToCompact);
  const lastOlderId = olderToCompact[olderToCompact.length - 1].id;

  db.exec("BEGIN");
  try {
    const markStmt = db.prepare("UPDATE messages SET is_compacted = 1 WHERE id = ?");
    for (const row of olderToCompact) {
      markStmt.run(row.id);
    }
    db.prepare("UPDATE messages SET summary = ? WHERE id = ?").run(newSummary, lastOlderId);
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch (_) {}
    throw err;
  }

  return {
    compacted: true,
    compactedCount: olderToCompact.length,
    liveCount: uncompacted.length - olderToCompact.length,
    summary: newSummary,
  };
}

/**
 * Retrieves the Sliding Window context for `sessionId`:
 * At most `limit` (6) live messages + the latest 2-line compacted summary.
 */
export function getSlidingWindowContext(sessionId = "default", limit = SLIDING_WINDOW_LIMIT) {
  const db = getDb();
  const sid = String(sessionId || "default").trim() || "default";

  compactSessionIfNeeded(sid, COMPACTION_THRESHOLD, limit);

  const rows = db
    .prepare(
      `SELECT id, role, content, created_at FROM messages
       WHERE session_id = ? AND is_compacted = 0
       ORDER BY id DESC LIMIT ?`
    )
    .all(sid, limit)
    .reverse();

  const totalCountRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ?")
    .get(sid);

  return {
    messages: rows.map((r) => ({
      role: r.role === "user" ? "user" : "assistant",
      content: r.content,
    })),
    summary: getLatestSummary(sid),
    totalStoredMessages: Number(totalCountRow?.cnt || 0),
    liveCount: rows.length,
  };
}

export function clearSessionMessages(sessionId = "default") {
  const db = getDb();
  const sid = String(sessionId || "default").trim() || "default";
  db.prepare("DELETE FROM messages WHERE session_id = ?").run(sid);
}

// ============================================================================
// 4. File Index API (Desktop, Documents, Downloads -> Top-5 JIT Retrieval)
// ============================================================================

export function upsertFileIndexEntry(filePath) {
  if (!filePath) return;
  try {
    const db = getDb();
    const resolved = path.resolve(String(filePath));
    const name = path.basename(resolved);
    if (!name || IGNORED_NAMES.has(name.toLowerCase())) return;
    const ext = path.extname(name).toLowerCase();
    const norm = normalizeLookupText(name.replace(/\.[^.]+$/, "") + " " + ext.replace(".", ""));
    db.prepare(`
      INSERT INTO file_index (path, name, normalized_name, ext, updated_at)
      VALUES (?, ?, ?, ?, datetime('now'))
      ON CONFLICT(path) DO UPDATE SET
        name = excluded.name,
        normalized_name = excluded.normalized_name,
        ext = excluded.ext,
        updated_at = datetime('now')
    `).run(resolved, name, norm, ext);
  } catch (_) {}
}

export function removeFileIndexEntry(filePath) {
  if (!filePath) return;
  try {
    const db = getDb();
    const resolved = path.resolve(String(filePath));
    db.prepare("DELETE FROM file_index WHERE path = ?").run(resolved);
  } catch (_) {}
}

/**
 * Indexes important files and folders across Desktop, Documents, and Downloads.
 * Cached with a 60-second TTL unless `force: true` is passed.
 */
export function refreshFileIndex({ force = false, extraDirs = [] } = {}) {
  const db = getDb();
  const now = Date.now();

  if (!force && now - lastFileIndexScanAt < FILE_INDEX_TTL_MS) {
    const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM file_index").get();
    if (Number(countRow?.cnt || 0) > 0) {
      return Number(countRow.cnt);
    }
  }

  const home = os.homedir();
  const roots = [
    path.join(home, "Desktop"),
    path.join(home, "Documents"),
    path.join(home, "Downloads"),
    ...extraDirs,
  ];

  const collected = [];
  const maxEntries = 500;

  for (const rootDir of roots) {
    if (!rootDir || !fs.existsSync(rootDir)) continue;
    let dirents = [];
    try {
      dirents = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const d of dirents) {
      if (collected.length >= maxEntries) break;
      if (!d?.name || d.name.startsWith(".") || IGNORED_NAMES.has(d.name.toLowerCase())) {
        continue;
      }
      const fullPath = path.join(rootDir, d.name);
      const ext = d.isDirectory() ? "folder" : path.extname(d.name).toLowerCase();

      if (d.isDirectory() || IMPORTANT_EXTENSIONS.has(ext) || rootDir.endsWith("Desktop")) {
        collected.push({ fullPath, name: d.name, ext });
      }

      // Shallow 1-level scan inside Desktop subfolders for important files
      if (d.isDirectory() && rootDir.endsWith("Desktop") && collected.length < maxEntries) {
        try {
          const subEntries = fs.readdirSync(fullPath, { withFileTypes: true }).slice(0, 25);
          for (const sub of subEntries) {
            if (collected.length >= maxEntries) break;
            if (!sub?.name || sub.name.startsWith(".") || IGNORED_NAMES.has(sub.name.toLowerCase())) {
              continue;
            }
            const subExt = sub.isDirectory() ? "folder" : path.extname(sub.name).toLowerCase();
            if (IMPORTANT_EXTENSIONS.has(subExt)) {
              collected.push({
                fullPath: path.join(fullPath, sub.name),
                name: sub.name,
                ext: subExt,
              });
            }
          }
        } catch (_) {}
      }
    }
  }

  db.exec("BEGIN");
  try {
    const stmt = db.prepare(`
      INSERT INTO file_index (path, name, normalized_name, ext, updated_at)
      VALUES (?, ?, ?, ?, datetime('now'))
      ON CONFLICT(path) DO UPDATE SET
        name = excluded.name,
        normalized_name = excluded.normalized_name,
        ext = excluded.ext,
        updated_at = datetime('now')
    `);

    for (const item of collected) {
      const baseNoExt = item.name.replace(/\.[^.]+$/, "");
      const norm = normalizeLookupText(`${baseNoExt} ${item.ext.replace(".", "")}`);
      stmt.run(item.fullPath, item.name, norm, item.ext);
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch (_) {}
  }

  lastFileIndexScanAt = now;
  return collected.length;
}

const FILE_QUERY_STOPWORDS = new Set([
  "افتح", "شغل", "هات", "اعرض", "وريني", "امسح", "احذف", "حذف", "عدل", "تعديل",
  "ملف", "ملفات", "فولدر", "مجلد", "شيت", "في", "من", "علي", "على", "اللي",
  "الديسكتوب", "ديسكتوب", "سطح", "المكتب", "المستندات", "التنزيلات", "داونلودز",
  "لي", "لنا", "يا", "باشا", "ريس", "هندسه", "كبير", "ظاظا", "ده", "دي",
]);

const ARABIC_PHONETIC_TO_LATIN = [
  ["كرفان", "caravan"],
  ["كارافان", "caravan"],
  ["كارفان", "caravan"],
  ["تيست", "test"],
  ["تست", "test"],
  ["تقرير", "report"],
  ["تقارير", "reports"],
  ["فاتوره", "invoice"],
  ["فواتير", "invoices"],
  ["ميزانيه", "budget"],
  ["مرتبات", "salary"],
  ["مصروفات", "expenses"],
  ["بوك", "book"],
];

/**
 * Just-in-Time (JIT) File Search in SQLite `file_index`:
 * Returns at most `limit` (default 5) closest matching files to the user's query.
 */
export function searchFileIndex(query, limit = 5) {
  refreshFileIndex({ force: false });
  const db = getDb();

  const normQuery = normalizeLookupText(query);
  const rawTokens = normQuery
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !FILE_QUERY_STOPWORDS.has(t));

  const expandedTokens = new Set(rawTokens);
  for (const tok of rawTokens) {
    const strippedAl = tok.replace(/^ال/, "");
    if (strippedAl.length >= 2) expandedTokens.add(strippedAl);
    for (const [ar, en] of ARABIC_PHONETIC_TO_LATIN) {
      if (tok.includes(ar) || strippedAl === ar) {
        expandedTokens.add(en);
        // Also add partial stem (e.g. carvan / caravan)
        if (en === "caravan") expandedTokens.add("carvan");
      }
    }
  }

  // Extension hints from Arabic/English query words
  const preferredExts = new Set();
  if (/(?:اكسيل|شيت|excel|xlsx|csv|خليه)/i.test(normQuery)) {
    preferredExts.add(".xlsx");
    preferredExts.add(".xls");
    preferredExts.add(".csv");
  }
  if (/(?:بي دي اف|pdf)/i.test(normQuery)) {
    preferredExts.add(".pdf");
  }
  if (/(?:وورد|word|doc)/i.test(normQuery)) {
    preferredExts.add(".docx");
    preferredExts.add(".doc");
  }
  if (/(?:تكست|نص|txt|نوت)/i.test(normQuery)) {
    preferredExts.add(".txt");
    preferredExts.add(".md");
  }

  const allRows = db
    .prepare("SELECT path, name, normalized_name, ext FROM file_index")
    .all();

  if (allRows.length === 0) return [];

  const scored = [];
  for (const row of allRows) {
    let score = 0;
    const normName = row.normalized_name || normalizeLookupText(row.name);
    const lowerName = row.name.toLowerCase();

    for (const tok of expandedTokens) {
      if (normName === tok || lowerName.startsWith(tok)) {
        score += 10;
      } else if (normName.includes(tok) || lowerName.includes(tok)) {
        score += 6;
      }
    }

    if (preferredExts.has(row.ext)) {
      score += 4;
    }

    // Slight preference for Desktop files when tied
    if (row.path.toLowerCase().includes("desktop")) {
      score += 0.5;
    }

    if (score > 0 || expandedTokens.size === 0) {
      scored.push({
        path: row.path,
        name: row.name,
        ext: row.ext,
        score,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

function compactTelemetryJson(value, maxLen = 500) {
  if (value == null) return null;
  try {
    const str = typeof value === "string" ? value : JSON.stringify(value);
    return str.length > maxLen ? `${str.slice(0, maxLen)}...` : str;
  } catch {
    return null;
  }
}

/**
 * Safely log request telemetry into request_logs without throwing or blocking response.
 */
export function logRequestTelemetry(entry = {}) {
  try {
    const db = getDb();
    const sessionId = entry.sessionId ? String(entry.sessionId) : "default";
    const userQuery = entry.userQuery != null ? String(entry.userQuery) : "";
    const routeType = entry.routeType ? String(entry.routeType) : null;
    const modelUsed = entry.modelUsed ? String(entry.modelUsed) : null;
    const toolsCalled = Array.isArray(entry.toolsCalled)
      ? JSON.stringify(entry.toolsCalled)
      : entry.toolsCalled != null
        ? String(entry.toolsCalled)
        : null;
    const toolArgs = compactTelemetryJson(entry.toolArgs, 500);
    const toolResults = compactTelemetryJson(entry.toolResults, 500);
    const totalTokens = Number.isFinite(Number(entry.totalTokens))
      ? Math.max(0, Math.round(Number(entry.totalTokens)))
      : 0;
    const latencyMs = Number.isFinite(Number(entry.latencyMs))
      ? Math.max(0, Math.round(Number(entry.latencyMs)))
      : 0;
    const status = entry.status ? String(entry.status) : "success";
    const errorReason = entry.errorReason ? String(entry.errorReason) : null;

    db.prepare(`
      INSERT INTO request_logs (
        session_id, user_query, route_type, model_used,
        tools_called, tool_args, tool_results, total_tokens, latency_ms, status, error_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionId,
      userQuery,
      routeType,
      modelUsed,
      toolsCalled,
      toolArgs,
      toolResults,
      totalTokens,
      latencyMs,
      status,
      errorReason
    );
  } catch (err) {
    console.warn("[Telemetry] logRequestTelemetry failed:", err?.message || err);
  }
}

/**
 * Return aggregated KPIs and ordered request_logs for the past N days.
 */
export function getAuditReport({ days = 7 } = {}) {
  const safeDays = Math.max(1, Math.min(365, Number.parseInt(days, 10) || 7));
  const db = getDb();
  const modifier = `-${safeDays} days`;

  const rows = db
    .prepare(
      `SELECT id, session_id, user_query, route_type, model_used, tools_called,
              total_tokens, latency_ms, status, error_reason, created_at
       FROM request_logs
       WHERE created_at >= datetime('now', ?)
       ORDER BY created_at DESC, id DESC`
    )
    .all(modifier);

  const totalRequests = rows.length;
  let successCount = 0;
  let zeroTokenCount = 0;
  let totalTokensSum = 0;
  let totalLatencySum = 0;

  for (const r of rows) {
    if (r.status === "success") successCount += 1;
    const tokens = Number(r.total_tokens) || 0;
    const latency = Number(r.latency_ms) || 0;
    if (tokens === 0) zeroTokenCount += 1;
    totalTokensSum += tokens;
    totalLatencySum += latency;
  }

  const summary = {
    days: safeDays,
    totalRequests,
    successRate: totalRequests > 0 ? Number(((successCount / totalRequests) * 100).toFixed(2)) : 0,
    avgTokens: totalRequests > 0 ? Math.round(totalTokensSum / totalRequests) : 0,
    avgLatencyMs: totalRequests > 0 ? Math.round(totalLatencySum / totalRequests) : 0,
    zeroTokenRate: totalRequests > 0 ? Number(((zeroTokenCount / totalRequests) * 100).toFixed(2)) : 0,
  };

  return {
    summary,
    logs: rows,
  };
}

/**
 * Upsert an indexed document and replace its chunks atomically.
 */
export function upsertIndexedDocument({ filePath, fileName, fileType, mtimeMs, chunks = [] }) {
  const db = getDb();
  const absPath = path.resolve(String(filePath));
  const safeMtime = Math.round(Number(mtimeMs) || 0);
  const chunkCount = Array.isArray(chunks) ? chunks.length : 0;

  db.exec("BEGIN TRANSACTION;");
  try {
    const existing = db
      .prepare("SELECT id FROM indexed_documents WHERE file_path = ?")
      .get(absPath);

    let docId;
    if (existing) {
      docId = existing.id;
      db.prepare("DELETE FROM document_chunks WHERE doc_id = ?").run(docId);
      db.prepare(
        `UPDATE indexed_documents
         SET file_name = ?, file_type = ?, mtime_ms = ?, chunk_count = ?, indexed_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(fileName, fileType || null, safeMtime, chunkCount, docId);
    } else {
      const res = db
        .prepare(
          `INSERT INTO indexed_documents (file_path, file_name, file_type, mtime_ms, chunk_count)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(absPath, fileName, fileType || null, safeMtime, chunkCount);
      docId = Number(res.lastInsertRowid);
    }

    const insertChunk = db.prepare(
      `INSERT INTO document_chunks (doc_id, chunk_index, context_header, chunk_text, embedding_json)
       VALUES (?, ?, ?, ?, ?)`
    );
    for (let i = 0; i < chunkCount; i++) {
      const ch = chunks[i];
      insertChunk.run(
        docId,
        ch.chunkIndex ?? i,
        ch.contextHeader || null,
        ch.chunkText || "",
        JSON.stringify(ch.embedding || [])
      );
    }

    db.exec("COMMIT;");
    return docId;
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }
}

export function getIndexedDocumentByPath(filePath) {
  const db = getDb();
  const absPath = path.resolve(String(filePath));
  return db.prepare("SELECT * FROM indexed_documents WHERE file_path = ?").get(absPath) || null;
}

export function listIndexedDocuments() {
  const db = getDb();
  return db
    .prepare("SELECT * FROM indexed_documents ORDER BY indexed_at DESC, id DESC")
    .all();
}

export function deleteIndexedDocumentByPath(filePath) {
  const db = getDb();
  const absPath = path.resolve(String(filePath));
  return db.prepare("DELETE FROM indexed_documents WHERE file_path = ?").run(absPath);
}

export function getAllDocumentChunks(filePath = null) {
  const db = getDb();
  const rows = filePath
    ? db
        .prepare(
          `SELECT c.id, c.doc_id, c.chunk_index, c.context_header, c.chunk_text, c.embedding_json,
                  d.file_path, d.file_name, d.file_type
           FROM document_chunks c
           JOIN indexed_documents d ON d.id = c.doc_id
           WHERE d.file_path = ?
           ORDER BY c.chunk_index ASC`
        )
        .all(path.resolve(String(filePath)))
    : db
        .prepare(
          `SELECT c.id, c.doc_id, c.chunk_index, c.context_header, c.chunk_text, c.embedding_json,
                  d.file_path, d.file_name, d.file_type
           FROM document_chunks c
           JOIN indexed_documents d ON d.id = c.doc_id
           ORDER BY d.id DESC, c.chunk_index ASC`
        )
        .all();

  return rows.map((r) => {
    let embedding = [];
    try {
      embedding = JSON.parse(r.embedding_json || "[]");
    } catch (_) {
      embedding = [];
    }
    return {
      ...r,
      embedding,
    };
  });
}
