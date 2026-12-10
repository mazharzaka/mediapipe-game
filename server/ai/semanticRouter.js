import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { embed, embedMany, cosineSimilarity } from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { env } from "../config/env.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const EMBEDDING_MODEL_ID = "gemini-embedding-001";
export const TOOL_VECTORS_PATH = path.resolve(__dirname, "../data/tool-vectors.json");

/**
 * 6 Tool Boxes with technical descriptions and 6-8 realistic Egyptian Arabic (ar-EG) examples.
 */
export const TOOL_BOXES = {
  browser: {
    description:
      "Web browser navigation, Google search queries, opening websites/URLs, and managing browser tabs (switch, close, reload, new tab).",
    tools: ["openBrowserUrl", "browserTabAction"],
    keywords: [
      "جوجل", "google", "ابحث", "بحث", "دور", "سعر", "موقع", "لينك", "رابط",
      "متصفح", "كروم", "تاب", "تبويب", "صفحه", "اخبار", "الطقس", "تخفي", "incognito",
    ],
    examples: [
      { text: "سعر الدولار كام من على جوجل", tool: "openBrowserUrl" },
      { text: "ابحث في جوجل عن أخبار الطقس النهاردة", tool: "openBrowserUrl" },
      { text: "دور على نتيجة ماتش الأهلي على جوجل", tool: "openBrowserUrl" },
      { text: "افتح موقع أمازون في وضع التخفي", tool: "openBrowserUrl" },
      { text: "اقفل التاب المفتوح ده دلوقتي", tool: "browserTabAction" },
      { text: "هاتلي تاب يوتيوب المفتوح في المتصفح", tool: "browserTabAction" },
      { text: "اعمل ريفريش للصفحة المفتوحة", tool: "browserTabAction" },
    ],
  },
  youtube: {
    description:
      "Searching and playing YouTube videos, music, matches, and controlling media playback (play, pause, next, volume up/down, mute).",
    tools: ["playYoutubeVideo", "controlMediaPlayback"],
    keywords: [
      "يوتيوب", "youtube", "فيديو", "حلقات", "حلقه", "ماتش", "ملخص", "اغنيه",
      "موسيقى", "قران", "صوت", "علي", "وطي", "ميوت", "اكتم", "وقف", "كمل", "التالي",
    ],
    examples: [
      { text: "شغل لي حلقات ابو عربي على اليوتيوب", tool: "playYoutubeVideo" },
      { text: "شغل ملخص ماتش برشلونة واتلتيكو مدريد على اليوتيوب", tool: "playYoutubeVideo" },
      { text: "هات أغنية عمرو دياب الجديدة على يوتيوب", tool: "playYoutubeVideo" },
      { text: "دور على كورس برمجة بايثون على اليوتيوب", tool: "playYoutubeVideo" },
      { text: "علي الصوت شوية لو سمحت", tool: "controlMediaPlayback" },
      { text: "وطي الصوت خالص", tool: "controlMediaPlayback" },
      { text: "وقف الفيديو اللي شغال دلوقتي", tool: "controlMediaPlayback" },
    ],
  },
  system_cli: {
    description:
      "Windows OS applications launcher and closer, system health metrics (RAM, CPU, uptime), listing or killing running processes, checking network ports, and terminal commands.",
    tools: ["openApplication", "closeTarget", "getSystemStatus", "listOrKillProcess", "runTerminalCommand", "controlMediaPlayback"],
    keywords: [
      "جهاز", "مهنج", "بطيء", "رامات", "رام", "معالج", "بروسيسور", "حاله",
      "برنامج", "تطبيق", "تيرمنال", "بورت", "port", "عمليه", "بروسيس", "اقفل برنامج",
      "tasklist", "cpu", "ram", "في اس كود", "cmd", "امر", "حاسبه", "نوتباد",
    ],
    examples: [
      { text: "الجهاز مهنج شوفلي الرامات", tool: "getSystemStatus" },
      { text: "حالة الجهاز والرامات والمعالج ايه دلوقتي", tool: "getSystemStatus" },
      { text: "افتح برنامج في اس كود على المشروع", tool: "openApplication" },
      { text: "اقفل الآلة الحاسبة", tool: "closeTarget" },
      { text: "اقفل برنامج النوتباد المفتوح", tool: "closeTarget" },
      { text: "ايه البرامج اللي شغالة وواكلة الرامات", tool: "listOrKillProcess" },
      { text: "شوف بورت 3000 شغال عليه ايه", tool: "listOrKillProcess" },
      { text: "نفذ أمر node -v في التيرمنال", tool: "runTerminalCommand" },
    ],
  },
  file_office: {
    description:
      "File system operations on Desktop/Documents (list, create folder, open file/folder, close active open file window when finished, delete file with confirmation) and Excel spreadsheet editing.",
    tools: ["fileOperation", "updateExcelCell", "searchDocumentContent", "closeTarget"],
    keywords: [
      "ملف", "ملفات", "فولدر", "مجلد", "امسح", "احذف", "حذف", "انشئ", "اعمل",
      "ديسكتوب", "سطح المكتب", "مستندات", "documents", "اكسيل", "إكسيل", "شيت",
      "خليه", "excel", "xlsx", "csv", "txt", "pdf", "تيست", "خلصت", "خلاص", "اقفله", "اقفلها", "اقفل",
    ],
    examples: [
      { text: "امسح ملف تيست", tool: "fileOperation" },
      { text: "احذف ملف التقرير القديم من على الديسكتوب", tool: "fileOperation" },
      { text: "اعرضلي الملفات الموجودة على سطح المكتب", tool: "fileOperation" },
      { text: "اعمل فولدر جديد اسمه شغل على الديسكتوب", tool: "fileOperation" },
      { text: "افتح ملف الفواتير اللي على الديسكتوب", tool: "fileOperation" },
      { text: "خلاص انا خلصت", tool: "closeTarget" },
      { text: "يلا يا ريس اقفل", tool: "closeTarget" },
      { text: "اقفله دلوقتي", tool: "closeTarget" },
      { text: "اقفل الملف المفتوح قدامي", tool: "closeTarget" },
      { text: "عدل الخلية B2 في شيت الإكسيل وخليها 500", tool: "updateExcelCell" },
      { text: "اعمل ملف إكسيل جديد للمصروفات", tool: "updateExcelCell" },
    ],
  },
  power: {
    description:
      "Computer power management ONLY when the computer/device or screen is explicitly specified: lock screen, sleep mode, restart computer, shutdown computer, and cancel scheduled shutdown.",
    tools: ["controlPower"],
    keywords: [
      "اقفل الجهاز", "اقفل الكمبيوتر", "اطفي الجهاز", "اطفي الكمبيوتر", "طفي الجهاز", "طفي الكمبيوتر",
      "ريستارت", "اعاده تشغيل", "سكون", "سليب", "sleep", "shutdown", "restart", "لوك", "قفل الشاشه", "الغي القفل", "طاقه",
    ],
    examples: [
      { text: "اقفل الجهاز خالص دلوقتي", tool: "controlPower" },
      { text: "اقفل الكمبيوتر واطفيه", tool: "controlPower" },
      { text: "اعمل ريستارت للكمبيوتر", tool: "controlPower" },
      { text: "دخل الجهاز في وضع السكون سليب", tool: "controlPower" },
      { text: "اقفل الشاشة لوك", tool: "controlPower" },
      { text: "الغي إيقاف التشغيل المجدول", tool: "controlPower" },
      { text: "اطفي الكمبيوتر بعد 5 دقايق", tool: "controlPower" },
    ],
  },
  vision: {
    description:
      "Screen capture and visual analysis (reading text on screen, describing open windows, spatial UI questions) and Windows Magnifier zoom control.",
    tools: ["captureAndAnalyzeScreen", "controlMagnifier"],
    keywords: [
      "شايف", "شاشه", "الشاشه", "قدامك", "بص", "اقرا", "صوره", "سكرين",
      "مكبر", "زوم", "كبر", "صغر", "يمين", "شمال", "فوق", "تحت", "الخطا",
    ],
    examples: [
      { text: "شايف ايه قدامك على الشاشة دلوقتي", tool: "captureAndAnalyzeScreen" },
      { text: "اقرأ الكلام المكتوب في الشاشة قدامك", tool: "captureAndAnalyzeScreen" },
      { text: "بص على الشاشة وقولي الخطأ فين", tool: "captureAndAnalyzeScreen" },
      { text: "ايه أول فيديو على اليمين قدامك", tool: "captureAndAnalyzeScreen" },
      { text: "كبر الشاشة بالمكبر عشان مش شايف", tool: "controlMagnifier" },
      { text: "اقفل المكبر ورجع الشاشة طبيعي", tool: "controlMagnifier" },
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
  return /(?:جهاز|كمبيوتر|حاسوب|لابتوب|لاب\s*توب|ويندوز|سيستم|نظام|شاشه|لوك|سكون|سليب|ريستارت|رستر|اعاده\s+تشغيل|ايقاف\s+تشغيل|الغي\s+(?:القفل|ايقاف|الاغلاق)|طاقه|\b(?:shutdown|restart|reboot|sleep|hibernate|lock|pc|computer|laptop|windows)\b)/i.test(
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
  const queryTokens = new Set(normQuery.split(/\s+/).filter((t) => t.length >= 2));

  const boxScores = Object.entries(TOOL_BOXES)
    .filter(([boxId]) => boxId !== "power" || allowPowerBox)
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

  // Context-aware override for short pronoun commands (e.g. "شغله", "افتحه", "رجعه", "اقفله")
  const normShort = normalizeArabicText(cleanQuery);
  if (PRONOUN_SHORT_CMD_RE.test(normShort)) {
    const prevText = normalizeArabicText(extractLastHistoryText(recentHistory));
    if (prevText && AUDIO_CONTEXT_RE.test(prevText)) {
      const targetTools = ["controlMediaPlayback", "runTerminalCommand", "openApplication"].filter(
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
    const hasVisionKw = /(?:شاشه|شايف|قدامك|بص|اقرا|مكبر|زوم)/i.test(
      normalizeArabicText(cleanQuery)
    );
    const rankedBoxes = Object.entries(TOOL_BOXES)
      .filter(([boxId]) => boxId !== "power" || allowPowerBox)
      .map(([boxId, box]) => {
        const sortedTools = [...box.tools].sort(
          (a, b) => (toolBestScore[b] || 0) - (toolBestScore[a] || 0)
        );
        return {
          box: boxId,
          score: Math.round((boxBestScore[boxId] || 0) * 10000) / 10000,
          tools: sortedTools,
        };
      })
      .sort((a, b) => b.score - a.score);

    const topBoxes = rankedBoxes.slice(0, effectiveTopK);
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
