import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { embed, embedMany } from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { env } from "../config/env.js";

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const EMBEDDING_MODEL_ID = "gemini-embedding-001";
export const TOOL_VECTORS_PATH = path.resolve(__dirname, "../data/tool-vectors.json");

/**
 * 3 Core Tool Boxes (ZAZA architecture v2): system_power, media_control, app_launcher.
 * Placeholders reserved for future: screen_workspace, filesystem_mcp.
 * Old tool files remain on disk but are disconnected from TOOL_BOXES.
 */
export const TOOL_BOXES = {
  system_power: {
    description:
      "Windows system admin: power control (lock, sleep, restart, shutdown), system health (RAM, disk, CPU), and network check (ping, TCP port, hosts).",
    tools: ["system_admin"],
    keywords: [
      "لوك", "اقفل الشاشة", "سكون", "ريستارت", "إعادة تشغيل", "إطفاء", "أطفي", "أطفئ",
      "الرامات", "الرام", "المعالج", "البروسيسور", "الهارد", "القرص", "حالة الجهاز",
      "شبكة", "إنترنت", "بنج", "اتشيك", "فحص الشبكه", "بنج على السيرفر", "حاله الاجهزه", "الايبيهات", "شوف كل الاجهزه",
    ],
    examples: [
      { text: "لوك الشاشة", tool: "system_admin" },
      { text: "اقفل الشاشة دلوقتي", tool: "system_admin" },
      { text: "أدخل الجهاز وضع السكون", tool: "system_admin" },
      { text: "متأكد أعمل ريستارت؟", tool: "system_admin" },
      { text: "أطفي الجهاز بعد ما أوافق", tool: "system_admin" },
      { text: "الرامات عاملة كام", tool: "system_admin" },
      { text: "مساحة الهارد والقرص C", tool: "system_admin" },
      { text: "استهلاك المعالج كام", tool: "system_admin" },
      { text: "افحص الشبكة والإنترنت", tool: "system_admin" },
      { text: "اتشيك على 11.25", tool: "system_admin" },
      { text: "شوف كل الاجهزه", tool: "system_admin" },
      { text: "فحص الشبكه", tool: "system_admin" },
      { text: "بنج على السيرفر", tool: "system_admin" },
      { text: "حاله الاجهزه والايبيهات", tool: "system_admin" },
    ],
  },
  media_control: {
    description:
      "Media, audio, brightness, and display control: volume up/down/set/mute/output, playback, brightness %, and display modes (internal, external, clone, extend, screen_off, night_light).",
    tools: ["mediaControl"],
    keywords: [
      "الصوت", "رفع الصوت", "خفض الصوت", "كتم", "إيقاف الكتم", "السماعة", "الهيدفون", "السبيكر",
      "تشغيل", "إيقاف مؤقت", "ملء الشاشة", "تكبير الشاشة", "التالي", "السابق", "اللي بعده", "اللي قبله",
      "الإضاءة", "السطوع", "نور الشاشة", "الشاشة التانية", "extend", "clone", "زي بعض", "الوضع الليلي",
      "الشاشتين نفس الحاجة", "الشاشتين زي بعض", "مع بعض", "الشاشتين مع بعض", "شغل الشاشتين مع بعض",
      "كلون", "كرّرها", "كرر الشاشه",
      "الشاشة الأساسية", "شاشة اللابتوب", "الشاشة الرئيسية", "internal",
      "الشاشة الخارجية", "السكندري", "الثانية", "التانية", "external",
      "شغل الشاشتين", "افتح الشاشتين", "الشاشتين", "ابسطها", "وسعها", "إكستند", "اكستند", "إكستنت",
      "نفس الحاجة", "افتح شاشة اللابتوب", "افتح الشاشة التانية", "افتح الشاشتين نفس الحاجة",
      "lock_screen", "اقفل الشاشة", "اقفل الشاشتين", "قفل الشاشة", "اقفل الجهاز", "لوك",
    ],
    examples: [
      { text: "ارفع الصوت شوية", tool: "mediaControl" },
      { text: "خلي الصوت 50%", tool: "mediaControl" },
      { text: "اكتم الصوت", tool: "mediaControl" },
      { text: "شغل السماعة", tool: "mediaControl" },
      { text: "افصل السماعة", tool: "mediaControl" },
      { text: "وقف التشغيل", tool: "mediaControl" },
      { text: "أشغل الفيديو", tool: "mediaControl" },
      { text: "اللي بعده", tool: "mediaControl" },
      { text: "خلي الإضاءة 60%", tool: "mediaControl" },
      { text: "شغل الشاشة التانية", tool: "mediaControl" },
      { text: "خلي الشاشتين extend", tool: "mediaControl" },
      { text: "شغل الشاشتين زي بعض", tool: "mediaControl" },
      { text: "شغل الشاشتين مع بعض", tool: "mediaControl" },
      { text: "شغل الشاشتين نفس الحاجة", tool: "mediaControl" },
      { text: "كلون", tool: "mediaControl" },
      { text: "كرّرها", tool: "mediaControl" },
      { text: "كرر الشاشه", tool: "mediaControl" },
      { text: "شغل الشاشة الأساسية", tool: "mediaControl" },
      { text: "شغل شاشة اللابتوب", tool: "mediaControl" },
      { text: "الشاشة الرئيسية", tool: "mediaControl" },
      { text: "internal", tool: "mediaControl" },
      { text: "شغل الشاشة الخارجية", tool: "mediaControl" },
      { text: "السكندري", tool: "mediaControl" },
      { text: "الثانية", tool: "mediaControl" },
      { text: "التانية", tool: "mediaControl" },
      { text: "external", tool: "mediaControl" },
      { text: "شغل الشاشتين", tool: "mediaControl" },
      { text: "ابسطها", tool: "mediaControl" },
      { text: "وسعها", tool: "mediaControl" },
      { text: "إكستند", tool: "mediaControl" },
      { text: "إكستنت", tool: "mediaControl" },
    ],
  },
  app_launcher: {
    description:
      "Launch and close applications: open app by name/alias, close app, close browser tab, play YouTube, open URL.",
    tools: ["appLauncher"],
    keywords: [
      "افتح", "برنامج", "تطبيق", "في اس كود", "كروم", "آلة حاسبة", "تيرمنال",
      "أغلق", "أقفل", "التطبيق", "تاب الكروم", "تاجة", "يوتيوب", "رابط", "موقع",
      "افتح يوتيوب", "ابحث في يوتيوب",
    ],
    examples: [
      { text: "افتح في اس كود", tool: "appLauncher" },
      { text: "أغلق الآلة الحاسبة", tool: "appLauncher" },
      { text: "أقفل تاب الكروم", tool: "appLauncher" },
      { text: "شغل لي فيديو طبخ على يوتيوب", tool: "appLauncher" },
      { text: "افتح رابط جوجل", tool: "appLauncher" },
      { text: "افتح المبيعات", tool: "appLauncher" },
    ],
  },
  unsupported: {
    description:
      "General questions, stock prices, sports matches, news, weather, or unsupported requests outside Windows/media/app control.",
    tools: ["reportUnsupportedTask"],
    keywords: ["سعر سهم", "البورصة", "مين هيلعب", "أخبار", "الطقس"],
    examples: [
      { text: "سعر سهم", tool: "reportUnsupportedTask" },
      { text: "سعر سهم أبل كام", tool: "reportUnsupportedTask" },
      { text: "مين هيلعب", tool: "reportUnsupportedTask" },
      { text: "مين هيلعب النهاردة", tool: "reportUnsupportedTask" },
      { text: "أخبار الطقس إيه", tool: "reportUnsupportedTask" },
    ],
  },
  screen_workspace: {
    description:
      "Windows screenshot capture only: take_screenshot (capture screen as compressed JPEG to UI, save and send screenshot).",
    tools: ["screen_workspace"],
    keywords: [
      "سكرين شوت", "سكرين", "لقطة", "التقاط", "screenshot",
    ],
    examples: [
      { text: "سكرين شوت", tool: "screen_workspace" },
      { text: "ابعتلي سكرين", tool: "screen_workspace" },
      { text: "التقاط لقطة", tool: "screen_workspace" },
      { text: "take a screenshot", tool: "screen_workspace" },
    ],
  },
  filesystem_mcp: {
    description:
      "Safe local filesystem tools restricted to Desktop, Downloads, and Documents: list_directory, search_files (by name/extension), read_text_file (.txt/.md/.json/.csv/.log up to 20KB), and create_or_organize_file (mkdir/move/copy without permanent delete).",
    tools: ["filesystem_mcp"],
    keywords: [
      "الداونلودز", "التنزيلات", "الديسكتوب", "سطح المكتب", "المستندات", "documents", "downloads", "desktop",
      "ملفات الديسكتوب", "ملفات الداونلودز", "اخر ملفات نزلت", "دور على ملف", "ابحث عن ملف",
      "ملف pdf", "ملف xlsx", "ملف docx", "اقرا ملف", "انشئ مجلد", "انقل ملف", "انسخ ملف",
    ],
    examples: [
      { text: "إيه اللي في الداونلودز", tool: "filesystem_mcp" },
      { text: "افتحلي ملفات الديسكتوب", tool: "filesystem_mcp" },
      { text: "وريني مجلد Documents", tool: "filesystem_mcp" },
      { text: "دور على ملف PDF", tool: "filesystem_mcp" },
      { text: "هاتلي آخر ملفات نزلت", tool: "filesystem_mcp" },
      { text: "اقرأ ملف الملاحظات من المستندات", tool: "filesystem_mcp" },
      { text: "أنشئ مجلد جديد على الديسكتوب", tool: "filesystem_mcp" },
    ],
  },
};

let memoryCache = null;
const queryVectorCache = new Map();

function computeBoxesHash() {
  return crypto.createHash("sha256").update(JSON.stringify(TOOL_BOXES)).digest("hex").slice(0, 16);
}

function getEmbeddingModel() {
  const apiKey = (env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("GOOGLE_GENERATIVE_AI_API_KEY_MISSING");
  }
  const google = createGoogleGenerativeAI({ apiKey });
  return google.textEmbeddingModel(EMBEDDING_MODEL_ID);
}

function normalizeArabicText(text) {
  return String(text || "")
    .replace(/[\u064B-\u065F\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/[ة]/g, "ه")
    .replace(/[ى]/g, "ي")
    .toLowerCase()
    .trim();
}

const COMPOSITE_CONNECTOR_REGEX =
  /(?:^|\s)(?:وبعدين|بعدين|وبعد\s+كده|وبعدها|ثم)(?=\s|$)|\s+(?:وقولي|وقول\s+لي|وقل\s+لي|ووريني|واعرضلي|واعرض\s+لي|وشوفلي|وشوف\s+لي|ولخصلي|ولخص\s+لي|واشرحلي|واشرح\s+لي|وبلغني)(?=\s|$)|\b(?:and\s+then|then)\b/i;

const COMPOSITE_CHAINED_VERBS_REGEX =
  /(?:^|\s)(?:افتح|شغل|هات|جيب|اقرا|اعرض|وريني|شوف|افحص|بص|التقط|ابحث|دور|انشئ|اعمل|عدل|حدث|اكتب|سجل|امسح|احذف|اقفل|قفل|صغر|كبر|نزل|ارفع|علي|وطي|اكتم|وقف|نفذ|رستر)(?:ه|ها|هم|لي|لنا|ني|ك)?(?=\s).+?\s+و(?:افتح|شغل|هات|جيب|اقرا|اعرض|وريني|شوف|افحص|بص|ابحث|دور|انشئ|اعمل|عدل|حدث|اكتب|سجل|لخص|ترجم|اشرح|احسب|امسح|احذف|اقفل|قفل|صغر|كبر|نزل|ارفع|علي|وطي|اكتم|ميوت|وقف|نفذ|قول|ابعت|ارسل)(?:ه|ها|هم|لي|لنا|ني|ك)?(?=\s|$)|(?:^|\s)(?:open|read|fetch|get|list|show|check|run|play)\b.+?\s+and\s+(?:open|close|edit|update|write|summarize|check|play|mute|delete|run|list|show)\b/i;

/**
 * Detects multi-step composite commands (P1-C), e.g.:
 * "هات ... وعدّل", "اقرأ ... ولخص", "افتح ... واكتب", "شوف ... واقفل",
 * or sequential connectors like "وبعدين", "ثم", "وقولي".
 */
export function isCompositeCommand(query) {
  const norm = normalizeArabicText(query)
    .replace(/[؟?!.,،؛:"'()\[\]{}]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!norm) return false;
  return COMPOSITE_CONNECTOR_REGEX.test(norm) || COMPOSITE_CHAINED_VERBS_REGEX.test(norm);
}

/**
 * Checks whether the query contains an explicit OS/device/power/screen target
 * required before exposing computer power controls (controlPower).
 */
export function hasExplicitPowerTarget(query) {
  const norm = normalizeArabicText(query);
  if (!norm) return false;
  const hasLockOrPowerVerb =
    /(?:لوك|اقفل\s*الشاشه|قفل\s*الشاشه|سكون|سليب|ريستارت|رستر|اعاده\s+تشغيل|ايقاف\s+تشغيل|\b(?:shutdown|restart|reboot|sleep|hibernate|lock)\b)/i.test(
      norm
    );
  const isDisplayMedia =
    !hasLockOrPowerVerb &&
    /(?:شاشه\s*اللابتوب|شاشه\s*اللاب\s*توب|الشاشه\s*الاساسيه|الشاشه\s*الرئيسيه|الشاشه\s*التانيه|الشاشه\s*الثانيه|الشاشه\s*الخارجيه|السكندري|الشاشتين|نفس\s*الحاجه|كلون|كررها|كرر\s*الشاشه|ابسطها|وسعها|اكستند|اكستنت|التانيه|الثانيه|الاولانيه|زي\s*بعض|extend|clone|internal|external|نور\s*الشاشه|اضاءه|سطوع)/i.test(
      norm
    );
  if (isDisplayMedia) return false;
  const hasLockScreen = /(?:لوك\s*الشاشه|اقفل\s*الشاشه|قفل\s*الشاشه|\block\b)/i.test(norm);
  if (hasLockScreen) return true;
  return /(?:جهاز|اجهزه|كمبيوتر|حاسوب|لابتوب|لاب\s*توب|ويندوز|سيستم|نظام|لوك|سكون|سليب|ريستارت|رستر|اعاده\s+تشغيل|ايقاف\s+تشغيل|الغي\s+(?:القفل|ايقاف|الاغلاق)|طاقه|سله\s*(?:المهملات)?|ريسايكل|تاسك\s*مانجر|مدير\s*المهام|رام|رامات|معالج|بروسيسور|بطاريه|مساحه|بارت[يى]?شن|قرص|هارد|شبكه|انترنت|نت|بنج|ايبيهات|اتشيك|شيك|سيرفر|بورت|\d{1,3}\.\d{1,3}|اجباري|بالعافيه|\b(?:shutdown|restart|reboot|sleep|hibernate|lock|pc|computer|laptop|windows|ram|cpu|battery|disk|ping|taskmgr|recycle)\b)/i.test(
    norm
  );
}

/**
 * Loads cached box/example vectors from server/data/tool-vectors.json,
 * or computes them once via embedMany(gemini-embedding-001) and persists them.
 */
export async function ensureToolVectors() {
  const currentHash = computeBoxesHash();
  if (memoryCache && memoryCache.hash === currentHash) {
    return memoryCache;
  }

  try {
    if (fs.existsSync(TOOL_VECTORS_PATH)) {
      const raw = fs.readFileSync(TOOL_VECTORS_PATH, "utf8");
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        parsed.hash === currentHash &&
        parsed.model === EMBEDDING_MODEL_ID &&
        Array.isArray(parsed.entries) &&
        parsed.entries.length > 0
      ) {
        memoryCache = parsed;
        return memoryCache;
      }
    }
  } catch {
    // Recompute if cache file is corrupted
  }

  const model = getEmbeddingModel();
  const items = [];
  for (const [boxId, box] of Object.entries(TOOL_BOXES)) {
    items.push({ box: boxId, tool: box.tools[0], text: box.description, isDescription: true });
    for (const ex of box.examples) {
      items.push({ box: boxId, tool: ex.tool, text: ex.text, isDescription: false });
    }
  }

  const { embeddings } = await embedMany({
    model,
    values: items.map((i) => i.text),
    abortSignal: AbortSignal.timeout(8000),
  });

  const payload = {
    hash: currentHash,
    model: EMBEDDING_MODEL_ID,
    createdAt: new Date().toISOString(),
    entries: items.map((item, idx) => ({
      box: item.box,
      tool: item.tool,
      text: item.text,
      isDescription: item.isDescription,
      embedding: embeddings[idx],
    })),
  };

  try {
    const dataDir = path.dirname(TOOL_VECTORS_PATH);
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    fs.writeFileSync(TOOL_VECTORS_PATH, JSON.stringify(payload), "utf8");
  } catch (err) {
    console.warn("[SemanticRouter] Failed to persist tool-vectors.json:", err.message);
  }

  memoryCache = payload;
  return memoryCache;
}

/**
 * Safe keyword-based fallback when Google Embedding API is unavailable (503 / 429 / offline).
 */
export function keywordFallbackRoute(query, availableTools = null, topK = null) {
  const start = performance.now();
  const isComposite = isCompositeCommand(query);
  const complexity = isComposite ? "composite" : "simple";
  const maxSteps = isComposite ? 5 : 1;
  const effectiveTopK =
    typeof topK === "number" && topK > 0
      ? isComposite
        ? Math.max(topK, 4)
        : topK
      : isComposite
        ? 4
        : 3;

  const normQuery = normalizeArabicText(query);
  const allowPowerBox = hasExplicitPowerTarget(query);
  const isDisplayControlQuery =
    /(?:شاشه|شاشتين|الشاشه\s*التانيه|نفس\s*الحاجه|زي\s*بعض)/i.test(normQuery) &&
    !/(?:سكرين|لقطه|صور\s*الشاشه|وريني\s*الشاشه|screenshot)/i.test(normQuery);
  const queryTokens = new Set(normQuery.split(/\s+/).filter((t) => t.length >= 2));

  const boxScores = Object.entries(TOOL_BOXES)
    .filter(([boxId]) => (boxId !== "system_power" || allowPowerBox) && (!isDisplayControlQuery || boxId !== "screen_workspace"))
    .map(([boxId, box]) => {
    let score = 0;
    for (const kw of box.keywords) {
      const normKw = normalizeArabicText(kw);
      if (normQuery.includes(normKw)) {
        score += normKw.includes(" ") ? 2.5 : 1.5;
      }
    }
    const toolHits = {};
    for (const t of box.tools) toolHits[t] = 0;

    for (const ex of box.examples) {
      const exTokens = normalizeArabicText(ex.text).split(/\s+/);
      let overlap = 0;
      for (const tok of exTokens) {
        if (queryTokens.has(tok)) overlap += 1;
      }
      if (overlap > 0) {
        score += overlap * 0.6;
        toolHits[ex.tool] = (toolHits[ex.tool] || 0) + overlap;
      }
    }

    const sortedBoxTools = [...box.tools].sort((a, b) => (toolHits[b] || 0) - (toolHits[a] || 0));
    return {
      box: boxId,
      score,
      tools: sortedBoxTools,
    };
  });

  boxScores.sort((a, b) => b.score - a.score);
  const topBoxes = boxScores.slice(0, effectiveTopK);

  const selectedToolNames = selectTopToolsFromBoxes(topBoxes, availableTools, effectiveTopK);
  const toolsSubset = pickToolObjects(selectedToolNames, availableTools);

  return {
    topBoxes,
    topToolNames: selectedToolNames,
    tools: toolsSubset,
    primaryDomain: topBoxes[0]?.box || "system_cli",
    isComposite,
    complexity,
    maxSteps,
    method: "keyword-fallback",
    latencyMs: Math.round((performance.now() - start) * 100) / 100,
  };
}

function selectTopToolsFromBoxes(rankedBoxes, availableTools, maxTools = 3) {
  const allowed = availableTools ? new Set(Object.keys(availableTools)) : null;
  const picked = [];

  // Pass 1: take the best matching tool from each of the Top-K boxes
  for (const b of rankedBoxes) {
    if (picked.length >= maxTools) break;
    const candidate = b.tools.find((t) => (!allowed || allowed.has(t)) && !picked.includes(t));
    if (candidate) picked.push(candidate);
  }

  // Pass 2: fill remaining slots (up to maxTools) from top boxes in rank order
  if (picked.length < maxTools) {
    for (const b of rankedBoxes) {
      for (const t of b.tools) {
        if (picked.length >= maxTools) break;
        if ((!allowed || allowed.has(t)) && !picked.includes(t)) {
          picked.push(t);
        }
      }
    }
  }

  return picked;
}

function pickToolObjects(toolNames, availableTools) {
  if (!availableTools) return {};
  const subset = {};
  for (const name of toolNames) {
    if (availableTools[name]) {
      subset[name] = availableTools[name];
    }
  }
  return subset;
}

/**
 * Routes a user query to the Top-3 closest boxes/tools for simple commands (1-Step),
 * or expands to Top-4 tools with complexity='composite' and maxSteps=5 for composite commands,
 * using gemini-embedding-001 + cached local vectors, with automatic keyword fallback.
 */
const PRONOUN_SHORT_CMD_RE = /^(?:شغله|شغلها|افتحه|افتحها|رجعه|رجعها|اقفله|اقفلها|كمله|كملها|وقفه|وقفها)(?:\s+(?:تاني|دلوقتي|لو سمحت))?$/i;
const AUDIO_CONTEXT_RE = /(?:اكتم|كتم|ميوت|mute|وطي|علي|صوت|volume|audio|سماعه|سماعة)/i;

function extractLastHistoryText(recentHistory = []) {
  if (!Array.isArray(recentHistory) || recentHistory.length === 0) return "";
  for (let i = recentHistory.length - 1; i >= 0; i--) {
    const item = recentHistory[i];
    if (typeof item === "string" && item.trim()) return item.trim();
    if (item && typeof item.content === "string" && item.content.trim()) {
      return item.content.trim();
    }
    if (item && typeof item.text === "string" && item.text.trim()) {
      return item.text.trim();
    }
  }
  return "";
}

export async function routeSemantic(query, availableTools = null, topK = null, recentHistory = []) {
  const start = performance.now();
  const cleanQuery = String(query || "").trim();
  const isComposite = isCompositeCommand(cleanQuery);
  const complexity = isComposite ? "composite" : "simple";
  const maxSteps = isComposite ? 5 : 1;
  const effectiveTopK =
    typeof topK === "number" && topK > 0
      ? isComposite
        ? Math.max(topK, 4)
        : topK
      : isComposite
        ? 4
        : 3;

  if (!cleanQuery) {
    return keywordFallbackRoute("", availableTools, effectiveTopK);
  }

  // Zero-token fast-path for power actions: "لوك", "اقفل الشاشة" -> systemPower.lock (no LLM call)
  const normQuery = normalizeArabicText(cleanQuery);
  const ZERO_TOKEN_POWER_RE = /^(?:لوك|lock|اقفل\s*(?:الشاشة)?|قفل\s*(?:الشاشة)?)\s*$/i;
  if (ZERO_TOKEN_POWER_RE.test(normQuery)) {
    const lockTool = availableTools?.system_admin || availableTools?.systemPower || (await (import('./tools/systemPowerTool.js'))).system_admin;
    return {
      topBoxes: [{ box: "system_power", score: 1.0, tools: ["system_admin"] }],
      topToolNames: ["system_admin"],
      tools: { system_admin: lockTool },
      primaryDomain: "system_power",
      isComposite: false,
      complexity: "simple",
      maxSteps: 1,
      method: "zero-token-fastpath",
      fastPathAction: "lock",
      latencyMs: 0,
    };
  }

  // Context-aware override for short pronoun commands (e.g. "شغله", "افتحه", "رجعه", "اقفله")
  const normShort = normalizeArabicText(cleanQuery);
  if (PRONOUN_SHORT_CMD_RE.test(normShort)) {
    const prevText = normalizeArabicText(extractLastHistoryText(recentHistory));
    if (prevText && AUDIO_CONTEXT_RE.test(prevText)) {
      const targetTools = ["mediaControl", "system_admin", "appLauncher"].filter(
        (t) => !availableTools || Object.prototype.hasOwnProperty.call(availableTools, t)
      );
      return {
        topBoxes: [{ box: "system_cli", score: 0.99, tools: targetTools }],
        topToolNames: targetTools,
        tools: pickToolObjects(targetTools, availableTools),
        primaryDomain: "system_cli",
        isComposite: false,
        complexity: "simple",
        maxSteps: 1,
        method: "context_override",
        latencyMs: Math.round((performance.now() - start) * 100) / 100,
      };
    }
  }

  try {
    const vectorStore = await ensureToolVectors();

    let queryEmbedding = queryVectorCache.get(cleanQuery);
    if (!queryEmbedding) {
      const model = getEmbeddingModel();
      const { embedding } = await embed({
        model,
        value: cleanQuery,
        abortSignal: AbortSignal.timeout(3500),
      });
      queryEmbedding = embedding;
      if (queryVectorCache.size >= 200) {
        const firstKey = queryVectorCache.keys().next().value;
        queryVectorCache.delete(firstKey);
      }
      queryVectorCache.set(cleanQuery, queryEmbedding);
    }

    const boxBestScore = {};
    const toolBestScore = {};

    for (const entry of vectorStore.entries) {
      const sim = cosineSimilarity(queryEmbedding, entry.embedding);
      if (boxBestScore[entry.box] === undefined || sim > boxBestScore[entry.box]) {
        boxBestScore[entry.box] = sim;
      }
      if (!entry.isDescription) {
        if (toolBestScore[entry.tool] === undefined || sim > toolBestScore[entry.tool]) {
          toolBestScore[entry.tool] = sim;
        }
      }
    }

    const allowPowerBox = hasExplicitPowerTarget(cleanQuery);
    const hasIpTarget = /\b\d{1,3}\.\d{1,3}(?:\.\d{1,3}\.\d{1,3})?(?::\d+)?\b/.test(cleanQuery);
    const normClean = normalizeArabicText(cleanQuery);
    const isDualScreenDisplayQuery = /(?:الشاشتين|شاشتين)/i.test(normClean);
    const isDisplayControlQuery =
      /(?:شاشه|شاشتين|الشاشه\s*التانيه|نفس\s*الحاجه|زي\s*بعض)/i.test(normClean) &&
      !/(?:سكرين|لقطه|صور\s*الشاشه|وريني\s*الشاشه|screenshot)/i.test(normClean);
    const hasVisionKw =
      !isDualScreenDisplayQuery &&
      !isDisplayControlQuery &&
      /(?:شاشه|شايف|قدامك|بص|اقرا|مكبر|زوم)/i.test(normClean);
    const rankedBoxes = Object.entries(TOOL_BOXES)
      .filter(([boxId]) => (boxId !== "system_power" || allowPowerBox) && (!isDisplayControlQuery || boxId !== "screen_workspace"))
      .map(([boxId, box]) => {
        const sortedTools = [...box.tools].sort(
          (a, b) => (toolBestScore[b] || 0) - (toolBestScore[a] || 0)
        );
        let rawScore = boxBestScore[boxId] || 0;
        if (boxId === "system_power" && hasIpTarget) {
          rawScore = Math.max(rawScore, 0.92);
        }
        return {
          box: boxId,
          score: Math.round(rawScore * 10000) / 10000,
          tools: sortedTools,
        };
      })
      .sort((a, b) => b.score - a.score);

    const topBoxes = rankedBoxes.slice(0, effectiveTopK);
    const spScore = rankedBoxes.find((b) => b.box === "system_power")?.score;
    const mcScore = rankedBoxes.find((b) => b.box === "media_control")?.score;
    const topTwoArePowerAndMedia =
      (topBoxes[0]?.box === "system_power" && topBoxes[1]?.box === "media_control") ||
      (topBoxes[0]?.box === "media_control" && topBoxes[1]?.box === "system_power");
    if (
      topTwoArePowerAndMedia &&
      spScore !== undefined &&
      mcScore !== undefined &&
      Math.abs(spScore - mcScore) < 0.08
    ) {
      return {
        topBoxes,
        topToolNames: [],
        tools: {},
        primaryDomain: "ambiguous",
        ambiguous: true,
        clarificationPrompt:
          "قصدك إطفاء/تغيير وضع شاشة العرض (mediaControl) ولا قفل/إيقاف تشغيل الويندوز (system_admin)؟",
        fromCache: true,
      };
    }
    const allowed = availableTools ? new Set(Object.keys(availableTools)) : null;

    // Weight each tool by its own best example similarity + its parent box's score
    // so tools from the top-ranked box are prioritized over stray hits in lower boxes.
    const boxScoreMap = Object.fromEntries(rankedBoxes.map((b) => [b.box, b.score]));
    const toolWeightedScore = {};
    const topBoxScore = topBoxes[0]?.score || 0;

    for (const b of topBoxes) {
      // Do not leak heavy vision tools into non-vision queries unless vision is #1, very close, or explicitly mentioned
      if (
        b.box === "vision" &&
        topBoxes[0]?.box !== "vision" &&
        !hasVisionKw &&
        topBoxScore - b.score > 0.02
      ) {
        continue;
      }
      for (const t of b.tools) {
        if (allowed && !allowed.has(t)) continue;
        const rawToolScore = toolBestScore[t] || 0;
        const weighted = rawToolScore * 0.7 + (boxScoreMap[b.box] || 0) * 0.3;
        if (toolWeightedScore[t] === undefined || weighted > toolWeightedScore[t]) {
          toolWeightedScore[t] = weighted;
        }
      }
    }

    const topToolNames = Object.keys(toolWeightedScore)
      .sort((a, b) => toolWeightedScore[b] - toolWeightedScore[a])
      .slice(0, effectiveTopK);

    // For composite multi-step queries, ensure Box #2's best tool is also represented if eligible
    if (isComposite && topBoxes[1]) {
      const skipSecondVision =
        topBoxes[1].box === "vision" &&
        topBoxes[0]?.box !== "vision" &&
        !hasVisionKw &&
        topBoxScore - topBoxes[1].score > 0.02;
      if (!skipSecondVision) {
        const secondBoxTool = topBoxes[1].tools.find(
          (t) => (!allowed || allowed.has(t)) && !topToolNames.includes(t)
        );
        if (secondBoxTool) {
          if (topToolNames.length >= effectiveTopK) topToolNames.pop();
          topToolNames.push(secondBoxTool);
        }
      }
    }

    // Ensure Box #1's best tool is always included if available
    const bestBoxTool = topBoxes[0]?.tools.find((t) => !allowed || allowed.has(t));
    if (bestBoxTool && !topToolNames.includes(bestBoxTool)) {
      if (topToolNames.length >= effectiveTopK) topToolNames.pop();
      topToolNames.unshift(bestBoxTool);
    }

    const toolsSubset = pickToolObjects(topToolNames, availableTools);

    return {
      topBoxes,
      topToolNames,
      tools: toolsSubset,
      primaryDomain: topBoxes[0]?.box || "system_cli",
      isComposite,
      complexity,
      maxSteps,
      method: "semantic",
      latencyMs: Math.round((performance.now() - start) * 100) / 100,
    };
  } catch (err) {
    console.warn(
      `[SemanticRouter] Embedding failed (${err.message || err}), using keyword fallback.`
    );
    return keywordFallbackRoute(cleanQuery, availableTools, effectiveTopK);
  }
}
