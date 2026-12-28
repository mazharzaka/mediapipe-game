import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  getAlias,
  getPendingAppSuggestion,
  clearPendingAppSuggestion,
  normalizeLookupText,
} from "./memoryStore.js";
import { hasConfirmedAppMatch, getAppAliasFromDb } from "./tools/appLauncherTool.js";
import { getDesktopAndDownloadDirs } from "./tools/officeFileTools.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ALIASES_FILE_PATH = path.resolve(__dirname, "../data/aliases.json");

function pickReply(options) {
  return options[Math.floor(Math.random() * options.length)];
}

const DEFAULT_ALIASES = {
  erp: {
    url: "https://erp.example.com",
    path: "",
  },
};

function resolveTelegramTarget() {
  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const progFiles = process.env.ProgramFiles || "C:\\Program Files";

  const candidates = [
    path.join(appData, "Telegram Desktop", "Telegram.exe"),
    path.join(localApp, "Telegram Desktop", "Telegram.exe"),
    path.join(progFiles, "Telegram Desktop", "Telegram.exe"),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return {
        type: "executable",
        executable: candidate,
        appName: "Telegram",
        tokensUsed: 0,
        reply: "فتحتلك تيليجرام يا باشا.",
      };
    }
  }

  return {
    type: "url",
    url: "https://web.telegram.org",
    tokensUsed: 0,
    reply: "فتحتلك تيليجرام ويب يا باشا.",
  };
}

function loadOrInitAliases() {
  try {
    const dataDir = path.dirname(ALIASES_FILE_PATH);
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    if (!fs.existsSync(ALIASES_FILE_PATH)) {
      fs.writeFileSync(ALIASES_FILE_PATH, JSON.stringify(DEFAULT_ALIASES, null, 2), "utf8");
      return DEFAULT_ALIASES;
    }
    const raw = fs.readFileSync(ALIASES_FILE_PATH, "utf8");
    return JSON.parse(raw);
  } catch {
    return DEFAULT_ALIASES;
  }
}

function resolveErpTarget() {
  const envUrl = (process.env.ERP_URL || "").trim();
  if (envUrl) {
    return {
      type: "url",
      url: envUrl,
      tokensUsed: 0,
      reply: "فتحتلك نظام الـ ERP يا باشا.",
    };
  }

  const envPath = (process.env.ERP_PATH || "").trim();
  if (envPath) {
    return {
      type: "executable",
      executable: envPath,
      appName: "ERP",
      tokensUsed: 0,
      reply: "فتحتلك نظام الـ ERP يا باشا.",
    };
  }

  const aliases = loadOrInitAliases();
  const erpAlias = aliases?.erp;
  if (typeof erpAlias === "string" && erpAlias.trim()) {
    const val = erpAlias.trim();
    if (/^https?:\/\//i.test(val)) {
      return { type: "url", url: val, tokensUsed: 0, reply: "فتحتلك نظام الـ ERP يا باشا." };
    }
    return { type: "executable", executable: val, appName: "ERP", tokensUsed: 0, reply: "فتحتلك نظام الـ ERP يا باشا." };
  }

  if (erpAlias && typeof erpAlias === "object") {
    if (erpAlias.path && String(erpAlias.path).trim()) {
      return {
        type: "executable",
        executable: String(erpAlias.path).trim(),
        appName: "ERP",
        tokensUsed: 0,
        reply: "فتحتلك نظام الـ ERP يا باشا.",
      };
    }
    if (erpAlias.url && String(erpAlias.url).trim()) {
      return {
        type: "url",
        url: String(erpAlias.url).trim(),
        tokensUsed: 0,
        reply: "فتحتلك نظام الـ ERP يا باشا.",
      };
    }
  }

  return {
    type: "url",
    url: DEFAULT_ALIASES.erp.url,
    tokensUsed: 0,
    reply: "فتحتلك نظام الـ ERP يا باشا.",
  };
}

/**
 * ZAZA (ظاظا) Wake-Word Normalization & Zero-Token Local Fast Path
 * Handles all Egyptian Arabic & English phonetic variations of ZAZA
 * and executes instant local commands (< 10ms, 0 LLM tokens).
 */

export const WAKE_WORD_DETECT_REGEX =
  /(?:^|\s)(?:(?:إيه|ايه|ألو|الو|يا|ازيك|إزيك|هاي|هالو|hey|hi|ok|okay|yo)\s+)*(?:ظاظا|ظاظه|ظاظة|زازا|زازه|زازة|زوزو|زوزه|زوزة|ذاذا|سازه|زاقا|زاكا|زكا|زكى|زكي|زادكا|zaza|zozo|zaka|zaqa)(?=$|\s|[،,!\.\?])/i;

export const WAKE_WORD_STRIP_REGEX =
  /^(?:(?:إيه|ايه|ألو|الو|يا|ازيك|إزيك|هاي|هالو|hey|hi|ok|okay|yo)\s+)*(?:ظاظا|ظاظه|ظاظة|زازا|زازه|زازة|زوزو|زوزه|زوزة|ذاذا|سازه|زاقا|زاكا|زكا|زكى|زكي|زادكا|zaza|zozo|zaka|zaqa)[،,!\.\?\s]*/i;

/**
 * Spatial & Visual Screen Intent Detector:
 * Returns true if the user refers to visual/spatial elements currently visible on screen
 * (e.g. "من ناحية اليمين", "على الشمال", "أول فيديو قدامك", "التاني", "اضغط على", "دوس على",
 *  "إنت شايف إيه", "بص على الشاشة", "اقرأ الشاشة").
 * Must be routed to Vision + Screen interaction — NEVER to YouTube search!
 */
export function isSpatialOrVisualScreenIntent(rawText) {
  if (!rawText || typeof rawText !== "string") return false;
  const normalized = rawText
    .replace(/[\u064B-\u065F\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/[ة]/g, "ه")
    .replace(/\s+/g, " ")
    .trim();

  if (!normalized) return false;

  const spatialVisualRegex =
    /(?:من\s+ناحي[هة]\s+(?:اليمين|الشمال|اليسار)|(?:على|عال)\s*(?:اليمين|الشمال|اليسار)|ناحي[هة]\s+(?:اليمين|الشمال|اليسار)|(?:اول|تاني|ثاني|تالت|ثالث)\s+(?:فيديو|واحد|نتيج[هة]|اختيار|زر|زرار)\s*(?:قدامك|على\s+الشاش[هة]|من\s+ناحي[هة]|على\s+(?:اليمين|الشمال|اليسار)|فوق|تحت)?|(?:ال)?(?:تاني|ثاني|تالت|ثالث)\s+(?:من\s+)?(?:اليمين|الشمال|اليسار|فوق|تحت|قدامك)|(?:اضغط|دوس|كليك|انقر)\s+على|(?:انت\s+)?شايف\s+ايه|بص\s+على\s+الشاش[هة]|اقر[اأ]\s+الشاش[هة]|ايه\s+(?:اللي\s+)?(?:على\s+الشاش[هة]|قدامك|قدامي|مفتوح\s+قدامي)|what\s+(?:do\s+you\s+see|is\s+on\s+(?:the\s+)?screen)|click\s+on\s+(?:the\s+)?(?:first|second|right|left))/i;

  return spatialVisualRegex.test(normalized);
}

/**
 * Detects whether the transcript contains any ZAZA wake-word variant.
 */
export function hasWakeWord(text) {
  if (!text || typeof text !== "string") return false;
  return WAKE_WORD_DETECT_REGEX.test(text.trim());
}

/**
 * Strips leading greeting + ZAZA wake-word prefix from a transcript.
 * Returns empty string if the user only called the wake word with no trailing command.
 */
export function stripWakeWord(text) {
  if (!text || typeof text !== "string") return "";
  const trimmed = text.trim();
  if (!trimmed) return "";

  if (WAKE_WORD_STRIP_REGEX.test(trimmed)) {
    return trimmed.replace(WAKE_WORD_STRIP_REGEX, "").trim();
  }

  const match = trimmed.match(WAKE_WORD_DETECT_REGEX);
  if (match && typeof match.index === "number") {
    const before = trimmed.slice(0, match.index).trim();
    const after = trimmed
      .slice(match.index + match[0].length)
      .replace(/^[،,!\.\?\s]+/, "")
      .trim();
    return `${before} ${after}`.replace(/\s+/g, " ").trim();
  }

  return trimmed;
}

function buildAliasFastPathMatch(aliasRow) {
  if (!aliasRow || !aliasRow.target_value) return null;
  const aliasName = aliasRow.alias;
  const tType = String(aliasRow.target_type || "auto").toLowerCase().trim();
  const tVal = String(aliasRow.target_value).trim();
  const reply = aliasRow.reply_text || `فتحتلك ${aliasName} يا باشا.`;

  // Allow environment variable overrides specifically for default "erp" alias if set
  if (aliasName === "erp" || aliasName === "ايه ار بي") {
    const envUrl = (process.env.ERP_URL || "").trim();
    const envPath = (process.env.ERP_PATH || "").trim();
    if (envUrl && tVal === "https://erp.example.com") {
      return { type: "url", url: envUrl, alias: aliasName, tokensUsed: 0, reply };
    }
    if (envPath && tVal === "https://erp.example.com") {
      return {
        type: "executable",
        executable: envPath,
        appName: "ERP",
        alias: aliasName,
        tokensUsed: 0,
        reply,
      };
    }
  }

  if (tType === "url" || (tType === "auto" && /^https?:\/\//i.test(tVal))) {
    return { type: "url", url: tVal, alias: aliasName, tokensUsed: 0, reply };
  }
  if (tType === "app") {
    return { type: "app", appName: tVal, alias: aliasName, tokensUsed: 0, reply };
  }
  if (tType === "executable" || (tType === "auto" && /\.exe$/i.test(tVal))) {
    return {
      type: "executable",
      executable: tVal,
      appName: aliasName,
      alias: aliasName,
      tokensUsed: 0,
      reply,
    };
  }
  if (tType === "powershell") {
    return { type: "powershell", script: tVal, alias: aliasName, tokensUsed: 0, reply };
  }
  // "file" or "folder" or fallback path
  return { type: "folder", path: tVal, alias: aliasName, tokensUsed: 0, reply };
}

function matchUserAliasCommand(lower) {
  // 1. Verb-first ("افتح X", "شغل X", "هات X", "open X", "run X")
  let candidate = null;
  const verbMatch = lower.match(/^(?:افتح|شغل|هات|جيب|open|run|launch)\s+(.+)$/i);
  if (verbMatch) {
    candidate = verbMatch[1].replace(/^ال\s+/, "ال").trim();
  } else {
    // 2. Noun-first ("X افتحه", "X شغله")
    const nounMatch = lower.match(/^(.+?)\s+(?:افتحه|افتحها|شغله|شغلها|افتح|شغل)$/i);
    if (nounMatch) {
      candidate = nounMatch[1].replace(/^ال\s+/, "ال").trim();
    }
  }

  if (candidate) {
    const aliasRow = getAlias(candidate);
    if (aliasRow) {
      return buildAliasFastPathMatch(aliasRow);
    }
    const appAliasRow = getAppAliasFromDb(candidate);
    if (appAliasRow) {
      return {
        type: "appLauncher",
        tool: "appLauncher",
        args: { action: "open_app", app: appAliasRow.alias },
        tokensUsed: 0,
        reply: `فتحتلك ${appAliasRow.alias} يا باشا.`,
      };
    }
  }

  // 3. Direct bare alias phrase if explicitly saved in user_aliases or app_aliases
  const directRow = getAlias(lower);
  if (directRow) {
    return buildAliasFastPathMatch(directRow);
  }
  const directAppAlias = getAppAliasFromDb(lower);
  if (directAppAlias) {
    return {
      type: "appLauncher",
      tool: "appLauncher",
      args: { action: "open_app", app: directAppAlias.alias },
      tokensUsed: 0,
      reply: `فتحتلك ${directAppAlias.alias} يا باشا.`,
    };
  }

  return null;
}

export const GREETING_FAST_REPLIES = [
  "أهلاً بيك يا ريس، أؤمرني!",
  "إزيك يا هندسة، تحت أمرك!",
  "أهلاً يا باشا، معاك ظاظا، عايزني أعمل إيه؟",
  "ألو يا كبير، سامعك كويس، قولّي طلبك.",
  "وعليكم السلام يا باشا، إزاي أقدر أساعدك؟",
];

export const UNCLEAR_SPEECH_REPLIES = [
  "الصوت مكنش واضح أوي يا ريس، ممكن تقول تاني؟",
  "مسمعتكش كويس يا هندسة، تقصد إيه؟",
  "معلش الصوت مكنش واضح، ممكن تعيد طلبك تاني؟",
];

const ARABIC_SPOKEN_LETTER_NAMES = new Set([
  "الف", "همزه", "باء", "به", "تاء", "ته", "ثاء", "ثه",
  "جيم", "حاء", "خاء", "دال", "ذال", "راء", "ره", "زاي", "زين",
  "سين", "شين", "صاد", "ضاد", "طاء", "طه", "ظاء", "عين", "غين",
  "فاء", "فه", "قاف", "كاف", "لام", "ميم", "نون", "هاء", "هه",
  "واو", "ياء", "يه",
]);

const NOISE_STOP_PARTICLES = new Set([
  "في", "من", "علي", "على", "عن", "الي", "الى", "مع", "ده", "دي",
  "دول", "اللي", "ان", "ما", "لا", "بس", "كل", "اي", "ال", "و", "ف", "ب", "او",
]);

const VALID_COMMAND_VERB_REGEX =
  /(?:^|\s)[وفب]?(?:افتح|شغل|ابدا|خش|ادخل|روح|وديني|هات|جيب|حمل|نزل|سطب|اقفل|قفل|اغلق|اطفي|طفي|وقف|ستوب|بوز|كمل|اقتل|انهي|موت|الغي|امسح|احذف|حذف|شيل|فرغ|تفرغ|فضي|تفضي|نظف|تنظف|خلصت|خلصنا|خلاص|كفايه|علي|زود|ارفع|وطي|قلل|اكتم|ميوت|فك|التالي|السابق|قدم|رجع|انزل|اطلع|طلع|سكرول|كبر|صغر|زوم|اظهر|اخفي|اعمل|انشئ|كريت|عدل|غير|حدث|خلي|حط|اكتب|سجل|ضف|ضيف|احفظ|سيب|اقرا|بص|شوف|افحص|اتشيك|شيك|اختبر|راجع|دور|ابحث|بحث|سرش|لخص|ترجم|اشرح|احسب|وريني|اعرض|فرجني|قول|كلم|ساعد|نفذ|جرب|رتب|نظم|انسخ|الصق|ارسل|ابعت|رستر|لوك|سليب|اجباري)(?:ه|ها|هم|لي|لنا|ني|ك)?(?=\s|$)|(?:^|\s)(?:open|run|launch|start|play|pause|resume|stop|close|quit|exit|kill|delete|remove|cancel|mute|unmute|next|prev|previous|scroll|zoom|minimize|maximize|create|make|edit|update|write|read|summarize|search|find|check|show|list|tell|execute|lock|sleep|restart|shutdown|click|ping|empty|clear)(?=\s|$)/i;

const VALID_INTERROGATIVE_REGEX =
  /(?:^|\s)(?:ايه|كام|كم|فين|امتي|امتا|ازاي|ليه|مين|هل|ماذا|متي|اين|كيف|بكام|سعر|نتيجه|اخبار|طقس|حاله|شايف|شغال|موجود|ولا\s+لا|what|how|where|when|who|why|which)(?=\s|$)/i;

const VALID_SYSTEM_TARGET_REGEX =
  /(?:^|\s)(?:ال)?(?:صوت|سماعه|سماعات|سبيكر|هيدفون|مايك|ميكروفون|فيديو|يوتيوب|جوجل|فيسبوك|فيس|واتساب|واتس|تيليجرام|تلجرام|لينكد|انستجرام|تويتر|جيت\s*هاب|نتفليكس|شات\s*جي\s*بي\s*تي|متصفح|كروم|ايدج|فايرفوكس|تاب|تبويب|صفحه|موقع|لينك|رابط|شاشه|شاشات|سكرين|لقطه|نافذه|ويندو|جهاز|كمبيوتر|حاسوب|لابتوب|ويندوز|سيستم|نظام|رام|رامات|معالج|بروسيسور|بروسيس|بطاريه|مساحه|بارتشن|بارتيشن|قرص|هارد|سله|مهملات|ريسايكل|شبكه|انترنت|نت|بنج|فلاش|ايبيهات|عمليه|تيرمنال|تيرمينال|ترمنال|بورت|كود|فيجوال|انتيجرافيتي|انتي\s*جرافيتي|انتي\s*جرافتي|حاسبه|نوتباد|نوت\s*باد|تاسك|مانجر|اعدادات|ملف|ملفات|فولدر|مجلد|شيت|اكسيل|خليه|ديسكتوب|مكتب|مستندات|دوكيومنتس|تنزيلات|داونلودز|داونلود|دونلود|صور|مكبر|عدسه|يمين|شمال|يسار|فوق|تحت|قدامك|قدامي|اول|تاني|ثاني|تالت|ثالث|بعده|قبله|ساعه|وقت|نوافذ|ماتش|ماتشات|مباريات|مباراه|دولار|ذهب|دهب|يورو|ريال|ملخص|اغنيه|موسيقي|قران|سوره|فيلم|مسلسل|حلقه|حلقات|كورس|لعبه|توكنز|توكن|تقرير|تقارير|فاتوره|فواتير|ميزانيه|مرتبات|مصروفات|كرفان|بوك|تيست|ريستارت)(?=\s|$)|(?:\.(?:xlsx|xls|csv|pdf|txt|docx|doc|pptx|json|exe|md)\b)|(?:^|\s)(?:youtube|google|facebook|whatsapp|telegram|linkedin|github|chatgpt|chrome|browser|tab|screen|screenshot|display|window|desktop|minimize|maximize|restore|snap|documents|downloads|pictures|settings|excel|vscode|antigravity|terminal|cmd|powershell|calculator|calc|notepad|taskmgr|port|cpu|ram|disk|battery|ping|recycle|erp|mic|microphone)(?=\s|$)/i;

const DISPLAY_MODE_ALLOW_REGEX =
  /(?:^|\s)(?:كلون|كررها|كرر|ابسطها|وسعها|اكستند|اكستنت|السكندري|الثانيه|التانيه|الشاشتين|شاشتين|نفس\s+الحاجه|زي\s+بعض|extend|clone|duplicate|internal|external)(?=\s|$)/i;

/**
 * Detects garbled, truncated, or meaningless microphone noise transcripts
 * (e.g. "صدام", "الف لام ميم ط", "خادم المط", disconnected letters, vocal fillers)
 * while preserving contextual commands ("خلاص اقفله", "اقفلها"), questions ("الساعة كام"),
 * and system/app/file directives.
 */
export function isUnclearOrNoisySpeech(normalizedLower, rawText = "") {
  if (!normalizedLower || typeof normalizedLower !== "string") return false;
  const text = normalizedLower.replace(/[ى]/g, "ي").replace(/\s+/g, " ").trim();
  if (!text) return false;

  // Never reject questions ending with ? / ؟ or commands starting with open/play/search verbs
  if (/[؟?]\s*$/.test(String(rawText || "").trim())) {
    return false;
  }
  if (/^(?:افتح|شغل|ابحث|دور|سيرش|open|search|find)(?:\s|$)/i.test(text)) {
    return false;
  }

  // 1. Pure vocal filler sounds or single isolated character ("ط", "ممم", "اااه", "همم")
  if (
    text.length <= 1 ||
    /^(?:ا+|م+|ه+|و+|ي+|اه+|هم+|ام+|مم+|اا+|uh+|um+|hmm+)$/i.test(text)
  ) {
    return true;
  }

  const words = text.split(/\s+/).filter(Boolean);

  // 2. Disconnected characters or spoken Arabic letter sequences (e.g. "الف لام ميم ط", "ب ت ث")
  const letterTokens = words.filter(
    (w) => w.length === 1 || ARABIC_SPOKEN_LETTER_NAMES.has(w)
  );
  if (
    words.length >= 2 &&
    letterTokens.length >= 2 &&
    letterTokens.length / words.length >= 0.6
  ) {
    return true;
  }

  // 3. Check for any actionable command verb, interrogative/question word, known OS/domain target, or Franco/Latin phrase
  const hasCommandVerb = VALID_COMMAND_VERB_REGEX.test(text);
  const hasInterrogative = VALID_INTERROGATIVE_REGEX.test(text);
  const hasSystemTarget = VALID_SYSTEM_TARGET_REGEX.test(text);
  const isFrancoOrLatinCommand =
    words.length >= 2 && /[a-z]/i.test(text) && (/[2356789]/.test(text) || words.filter((w) => /^[a-z0-9]{2,}$/i.test(w)).length >= 2);
  const isDisplayModeToken = DISPLAY_MODE_ALLOW_REGEX.test(text);

  if (hasCommandVerb || hasInterrogative || hasSystemTarget || isFrancoOrLatinCommand || isDisplayModeToken) {
    return false;
  }

  // 4. Allow phrases with 2+ clear content words; only reject single-word / 0-1 content-word noise
  const contentWords = words.filter((w) => !NOISE_STOP_PARTICLES.has(w) && w.length >= 2);
  if (contentWords.length >= 2) {
    return false;
  }

  return true;
}

/**
 * Normalizes Arabic/English text for deterministic fast-path matching:
 * strips parenthetical hints like "(Lock)" or "(Recycle Bin)", removes diacritics,
 * unifies ة -> ه and أ/إ/آ -> ا, and collapses whitespace.
 */
export function normalizeFastPathText(rawText) {
  if (!rawText || typeof rawText !== "string") return "";
  const withoutParens = rawText.replace(/\([^)]*\)/g, " ").trim();
  const base = withoutParens ? withoutParens : rawText.replace(/[()]/g, " ");
  return base
    .replace(/[\u064B-\u065F\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/[ة]/g, "ه")
    .replace(/[ى]/g, "ي")
    .replace(/[؟?!,،؛"'\[\]{}]+/g, " ")
    .replace(/(?<!\d):|:(?!\d)/g, " ")
    .replace(/(?:^|\s)\.+|\.(?=\s|$)/g, " ")
    .replace(/\bdesk\s+top\b/gi, "desktop")
    .replace(/الديسك\s+توب/g, "الديسكتوب")
    .replace(/ديسك\s+توب/g, "ديسكتوب")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Matches direct system_admin commands in zero tokens.
 */
function matchSystemAdminFastPath(lower) {
  if (!lower) return null;

  // 1. Lock Screen (immediate - single source of truth in system_admin)
  if (["اقفل الشاشه", "اقفل الشاشتين", "قفل الشاشه", "اعمل لوك", "لوك", "لوك الشاشه", "lock", "lock screen"].includes(lower)) {
    return {
      type: "system_admin",
      tool: "system_admin",
      action: "lock",
      args: { action: "power_control", mode: "lock" },
      requiresConfirmation: false,
      tokensUsed: 0,
      reply: "تمام، حالا هقفل لك الشاشة.",
    };
  }

  // 2. Sleep / Restart / Shutdown (direct HITL pendingAction without LLM)
  const buildPowerPending = (mode, title, prompt) => ({
    type: "system_admin",
    tool: "system_admin",
    action: mode,
    args: { action: "power_control", mode },
    requiresConfirmation: true,
    pendingAction: {
      id: `power_${mode}_${Date.now()}`,
      toolName: "system_admin",
      realAction: mode,
      action: "power_control",
      args: { action: "power_control", mode },
      title,
      reason: `طلب ${title}`,
      confirmationPrompt: prompt,
    },
    tokensUsed: 0,
    reply: prompt,
  });

  if (
    [
      "سليب",
      "اعمل سليب",
      "خلي الجهاز يعمل سليب",
      "دخل الجهاز وضع السكون",
      "نيم الجهاز",
      "نيم الكمبيوتر",
      "وضع السكون",
      "سكون",
      "sleep",
    ].includes(lower)
  ) {
    return buildPowerPending(
      "sleep",
      "تفعيل وضع السكون (Sleep)",
      "متأكد إنك عايز تدخل الجهاز وضع السكون؟"
    );
  }

  if (
    [
      "اعمل ريستارت",
      "ريستارت",
      "اعمل ريستارت للجهاز",
      "اعمل ريستارت للكمبيوتر",
      "ريستارت للجهاز",
      "ريستارت للكمبيوتر",
      "رستر الجهاز",
      "رستر الكمبيوتر",
      "اعاده تشغيل الجهاز",
      "اعاده تشغيل الكمبيوتر",
      "restart",
    ].includes(lower)
  ) {
    return buildPowerPending(
      "restart",
      "إعادة تشغيل الكمبيوتر (Restart)",
      "متأكد إنك عايز تعمل ريستارت للجهاز؟"
    );
  }

  if (
    [
      "اقفل الجهاز",
      "اقفل الكمبيوتر",
      "اطفي الجهاز",
      "اطفي الكمبيوتر",
      "طفي الجهاز",
      "طفي الكمبيوتر",
      "ايقاف تشغيل الجهاز",
      "ايقاف تشغيل الكمبيوتر",
      "shutdown",
    ].includes(lower)
  ) {
    return buildPowerPending(
      "shutdown",
      "إيقاف تشغيل الكمبيوتر (Shutdown)",
      "متأكد إنك عايز تطفي الجهاز؟"
    );
  }

  // 3. System Health (RAM / CPU / Disk)
  if (
    /^(?:ال?رامات?(?:\s+(?:عامله|فيها|واصله))?\s*كام|استهلاك\s+ال?رامات?|حاله\s+ال?رامات?|ram)$/i.test(
      lower
    )
  ) {
    return {
      type: "system_admin",
      tool: "system_admin",
      action: "system_health",
      args: { action: "system_health", metric: "ram" },
      requiresConfirmation: false,
      tokensUsed: 0,
      reply: "جاري فحص استهلاك الرامات...",
    };
  }

  if (/^(?:ال?معالج\s*كام|ال?بروسيسور\s*كام|(?:استهلاك|حال[هة])\s+ال?(?:معالج|بروسيسور)(?:\s+cpu)?|حال[هة]\s+cpu|cpu)$/i.test(lower)) {
    return {
      type: "system_admin",
      tool: "system_admin",
      action: "system_health",
      args: { action: "system_health", metric: "cpu" },
      requiresConfirmation: false,
      tokensUsed: 0,
      reply: "جاري فحص استهلاك المعالج...",
    };
  }

  if (
    /^(?:مساحه\s+(?:بارت[يى]?شن\s+)?(?:سي|دي|c|d)|مساحه\s+(?:ال?هارد|ال?قرص)(?:\s+(?:سي|دي|c|d))?(?:\s+(?:فاضي[هة]?|قد\s*ايه|كام|متاح[هة]?))*|disk\s*space)$/i.test(
      lower
    )
  ) {
    return {
      type: "system_admin",
      tool: "system_admin",
      action: "system_health",
      args: { action: "system_health", metric: "disk" },
      requiresConfirmation: false,
      tokensUsed: 0,
      reply: "جاري فحص مساحة الأقراص...",
    };
  }

  // 6. Network Check (target IP/shorthand, all hosts, or internet check)
  const netTargetMatch = lower.match(
    /^(?:اتشيك|شيك|افحص|بنج|ping)\s+(?:على\s+|علي\s+)?(\d{1,3}(?:[.\s]\d{1,3}){1,3}(?::\d+)?)$/i
  );
  if (netTargetMatch) {
    let normalizedTarget = netTargetMatch[1].trim().replace(/\s+/g, ".");
    const octets = normalizedTarget.split(".");
    if (octets.length === 2) {
      normalizedTarget = `150.200.${normalizedTarget}`;
    }
    return {
      type: "system_admin",
      tool: "system_admin",
      action: "network_check",
      args: { action: "network_check", target: normalizedTarget },
      requiresConfirmation: false,
      tokensUsed: 0,
      reply: `جاري فحص ${normalizedTarget}...`,
    };
  }

  if (
    /^(?:شوف|افحص|اتشيك\s+على|اتشيك\s+علي|شيك\s+على|شيك\s+علي)\s+(?:كل\s+)?(?:الايبيهات|الاجهزه|الشبكه)$/i.test(
      lower
    )
  ) {
    return {
      type: "system_admin",
      tool: "system_admin",
      action: "network_check",
      args: { action: "network_check", target: "all" },
      requiresConfirmation: false,
      tokensUsed: 0,
      reply: "جاري فحص كل أجهزة الشبكة...",
    };
  }

  if (/^(?:اختبر|افحص|شوف|اتاكد\s+من)\s+(?:ال)?(?:نت|انترنت)(?:\s+شغال)?$/i.test(lower)) {
    return {
      type: "system_admin",
      tool: "system_admin",
      action: "network_check",
      args: { action: "network_check" },
      requiresConfirmation: false,
      tokensUsed: 0,
      reply: "جاري اختبار اتصال الإنترنت...",
    };
  }

  return null;
}

function matchFilesystemFastPath(lower) {
  if (!lower) return null;

  // 1. Latest downloads ("هاتلي آخر ملفات نزلت" / "اخر ملفات نزلت")
  if (
    /^(?:هات|هاتلي|وريني|اعرض|اعرضلي|شوف|شوفلي)?\s*(?:اخر|احدث)\s*(?:ملفات|الملفات)(?:\s+(?:نزلت|اتحملت|في\s+الداونلودز|في\s+التنزيلات))?$/i.test(
      lower
    )
  ) {
    return {
      type: "filesystem_mcp",
      tool: "filesystem_mcp",
      action: "list_directory",
      args: { action: "list_directory", path: "downloads", sortBy: "modified", limit: 15 },
      tokensUsed: 0,
      reply: "جاري عرض أحدث الملفات في الداونلودز...",
    };
  }

  // 2. List Downloads / Desktop / Documents
  const listDirMatch = lower.match(
    /^(?:ايه\s+(?:اللي\s+)?في|افتحلي\s+ملفات|افتح\s+ملفات|وريني\s+(?:مجلد|فولدر|ملفات)?|اعرضلي\s+(?:مجلد|فولدر|ملفات)?|شوفلي\s+(?:مجلد|فولدر|ملفات)?|هاتلي\s+ملفات|ملفات|مجلد|فولدر)\s+(الداونلودز|داونلودز|الداونلود|داونلود|الدونلود|دونلود|التنزيلات|تنزيلات|downloads|الديسكتوب|ديسكتوب|سطح\s+المكتب|desktop|المستندات|مستندات|الدوكيومنتس|دوكيومنتس|documents)$/i
  );
  if (listDirMatch) {
    const rawTarget = listDirMatch[1].toLowerCase().trim();
    let rootKey = "downloads";
    if (/(?:ديسكتوب|سطح\s+المكتب|desktop)/i.test(rawTarget)) rootKey = "desktop";
    else if (/(?:مستندات|دوكيومنتس|documents)/i.test(rawTarget)) rootKey = "documents";

    return {
      type: "filesystem_mcp",
      tool: "filesystem_mcp",
      action: "list_directory",
      args: { action: "list_directory", path: rootKey, sortBy: "modified", limit: 30 },
      tokensUsed: 0,
      reply: `جاري استعراض مجلد ${rootKey}...`,
    };
  }

  // 3. Search files by extension ("دور على ملف PDF" / "ابحث عن ملفات xlsx" / "دور علي بي دي اف")
  const searchExtMatch = lower.match(
    /^(?:دور|ابحث)\s+(?:علي|عن)\s+(?:(?:ملف|ملفات)\s+)?(pdf|بي\s*دي\s*اف|xlsx|xls|docx|doc|png|jpg|jpeg|txt|csv|json|md|log)$/i
  );
  if (searchExtMatch) {
    const rawExt = searchExtMatch[1].toLowerCase().trim();
    const ext = /بي\s*دي\s*اف/.test(rawExt) ? "pdf" : rawExt;
    return {
      type: "filesystem_mcp",
      tool: "filesystem_mcp",
      action: "search_files",
      args: { action: "search_files", extension: ext, maxDepth: 3, limit: 20 },
      tokensUsed: 0,
      reply: `جاري البحث عن ملفات ${ext.toUpperCase()}...`,
    };
  }

  // 4. Search files by name ("دور على ملف <name>" / "ابحث عن ملف <name>")
  const searchNameMatch = lower.match(/^(?:دور|ابحث)\s+(?:على|علي|عن)\s+(?:ملف|ملفات)\s+(.+)$/i);
  if (searchNameMatch) {
    const q = searchNameMatch[1].trim();
    if (q.length >= 2) {
      return {
        type: "filesystem_mcp",
        tool: "filesystem_mcp",
        action: "search_files",
        args: { action: "search_files", query: q, maxDepth: 3, limit: 20 },
        tokensUsed: 0,
        reply: `جاري البحث عن "${q}"...`,
      };
    }
  }

  return null;
}

function matchScreenWorkspaceFastPath(lower) {
  if (!lower) return null;

  // 1a. Open Screenshot (latest or specific)
  const openShotMatch = lower.match(
    /^(?:افتح|افتحلي|open)\s+(?:اخر\s+|احدث\s+|ال)?(?:سكرين\s*شوت|لقط[هة](?:\s+الشاش[هة])?|screenshot)(?:\s+(.+))?$/i
  );
  if (openShotMatch) {
    const extra = (openShotMatch[1] || "").trim();
    const args = { action: "open_screenshot" };
    if (extra && !/^(?:الاخير[هة]?|الجديد[هة]?|last|latest)$/i.test(extra)) {
      args.fileName = extra;
    }
    return {
      type: "screen_workspace",
      tool: "screen_workspace",
      action: "open_screenshot",
      args,
      tokensUsed: 0,
      reply: "جاري فتح لقطة الشاشة...",
    };
  }

  // 1. Screenshot
  if (
    /^(?:خد|اعمل|ابعت|ابعتلي|ارسل|ارسللي|صور|وريني|هات|هاتلي)?\s*(?:لقطه|سكرين\s*شوت|سكرين|screenshot|take\s*(?:a\s*)?screenshot)$/i.test(
      lower
    ) &&
    /(?:سكرين|لقطه|screenshot)/i.test(lower)
  ) {
    return {
      type: "screen_workspace",
      tool: "screen_workspace",
      action: "take_screenshot",
      args: { action: "take_screenshot" },
      tokensUsed: 0,
      reply: "تم التقاط لقطة الشاشة وإرسالها للواجهة.",
    };
  }

  // 2. Show Desktop / Minimize All
  if (
    [
      "اظهر سطح المكتب",
      "اظهر الديسكتوب",
      "وريني الديسكتوب",
      "اخفي كل النوافذ",
      "نزل كل النوافذ",
      "صغر كل النوافذ",
      "show desktop",
      "minimize all",
    ].includes(lower)
  ) {
    return {
      type: "screen_workspace",
      tool: "screen_workspace",
      action: "window_action",
      args: { action: "window_action", operation: "show_desktop" },
      tokensUsed: 0,
      reply: "تمام يا ريس، أظهرتلك سطح المكتب.",
    };
  }

  // 3. Window Actions (maximize / minimize / restore / snap_left / snap_right)
  if (["كبر النافذه", "كبر الويندو", "maximize", "maximize window"].includes(lower)) {
    return {
      type: "screen_workspace",
      tool: "screen_workspace",
      action: "window_action",
      args: { action: "window_action", operation: "maximize" },
      tokensUsed: 0,
      reply: "كبّرتلك النافذة يا ريس.",
    };
  }
  if (["صغر النافذه", "صغر الويندو", "نزل النافذه", "minimize", "minimize window"].includes(lower)) {
    return {
      type: "screen_workspace",
      tool: "screen_workspace",
      action: "window_action",
      args: { action: "window_action", operation: "minimize" },
      tokensUsed: 0,
      reply: "صغّرتلك النافذة يا ريس.",
    };
  }
  if (["رجع النافذه", "استرجع النافذه", "رجع الويندو", "restore", "restore window"].includes(lower)) {
    return {
      type: "screen_workspace",
      tool: "screen_workspace",
      action: "window_action",
      args: { action: "window_action", operation: "restore" },
      tokensUsed: 0,
      reply: "رجّعتلك النافذة لوضعها الطبيعي.",
    };
  }
  if (["هاتها يمين", "حطها يمين", "وديها يمين", "ثبتها يمين", "snap right"].includes(lower)) {
    return {
      type: "screen_workspace",
      tool: "screen_workspace",
      action: "window_action",
      args: { action: "window_action", operation: "snap_right" },
      tokensUsed: 0,
      reply: "ثبّتلك النافذة يمين الشاشة.",
    };
  }
  if (
    ["هاتها شمال", "هاتها يسار", "حطها شمال", "وديها شمال", "ثبتها شمال", "snap left"].includes(
      lower
    )
  ) {
    return {
      type: "screen_workspace",
      tool: "screen_workspace",
      action: "window_action",
      args: { action: "window_action", operation: "snap_left" },
      tokensUsed: 0,
      reply: "ثبّتلك النافذة شمال الشاشة.",
    };
  }

  // 4. Display Info (explicit screen/display queries only; "ايه اللي مفتوح قدامي" goes to Vision)
  if (
    /^(?:كام\s+شاشه\s+عندي|عندي\s+كام\s+شاشه|دقه\s+الشاشه|معلومات\s+الشاشه|display\s+info|screen\s+info)$/i.test(
      lower
    )
  ) {
    return {
      type: "screen_workspace",
      tool: "screen_workspace",
      action: "display_info",
      args: { action: "display_info" },
      tokensUsed: 0,
      reply: "جاري قراءة معلومات الشاشة...",
    };
  }

  // 5. Move window to primary / secondary monitor
  const moveSecondaryMatch = lower.match(
    /^(?:حط|انقل|ودي|هات|خلي)\s+(.+?)\s+(?:علي|على|الي|الى|ل)\s*(?:الشاشه\s+التانيه|الشاشه\s+الثانيه|الشاشه\s+الخارجيه|السكندري|secondary(?:\s+monitor)?)$/i
  );
  if (moveSecondaryMatch) {
    const targetApp = moveSecondaryMatch[1].trim();
    if (targetApp) {
      return {
        type: "screen_workspace",
        tool: "screen_workspace",
        action: "move_to_monitor",
        args: { action: "move_to_monitor", targetApp, monitor: "secondary", maximize: true },
        tokensUsed: 0,
        reply: `جاري نقل ${targetApp} على الشاشة التانية...`,
      };
    }
  }

  const movePrimaryMatch = lower.match(
    /^(?:حط|انقل|ودي|هات|خلي)\s+(.+?)\s+(?:علي|على|الي|الى|ل)\s*(?:شاشه\s+اللابتوب|الشاشه\s+الاساسيه|الشاشه\s+الرئيسيه|primary(?:\s+monitor)?)$/i
  );
  if (movePrimaryMatch) {
    const targetApp = movePrimaryMatch[1].trim();
    if (targetApp) {
      return {
        type: "screen_workspace",
        tool: "screen_workspace",
        action: "move_to_monitor",
        args: { action: "move_to_monitor", targetApp, monitor: "primary", maximize: true },
        tokensUsed: 0,
        reply: `جاري نقل ${targetApp} على شاشة اللابتوب...`,
      };
    }
  }

  return null;
}

/**
 * Zero-Token Local Fast Path Matcher:
 * Matches greetings, user_aliases, unclear/noisy mic transcripts, and deterministic single-intent
 * literal media/OS commands without consuming any Gemini or Groq API quota (< 10ms, 0 tokens).
 * Context-dependent or open colloquial phrases pass directly to the LLM with [Active Context].
 */
export function matchZeroTokenFastPath(rawPrompt, options = {}) {
  if (!rawPrompt || typeof rawPrompt !== "string") return null;
  const rawTrimmed = rawPrompt.trim();
  if (!rawTrimmed) return null;

  const sessionId = options?.sessionId || "default";
  const rawWithoutWake = stripWakeWord(rawTrimmed) || rawTrimmed;

  // 0. Direct save_alias on rawWithoutWake (preserves http://, C:\, and commas without LLM translation)
  const rawSaveMatch =
    rawWithoutWake.match(/^(?:احفظ|سجل|ضيف|أضف|اضف|ضف)\s+اختصار\s+(.+?)\s+(?:على|علي|الى|إلى)\s+(.+)$/i) ||
    rawWithoutWake.match(/^(?:خلي|خلّي|خلى)\s+(.+?)\s+يفتح\s+(.+)$/i);
  if (rawSaveMatch) {
    const rawAliasPart = rawSaveMatch[1].trim();
    const cleanPath = rawSaveMatch[2].trim().replace(/^["']+|["']+$/g, "").trim();
    const aliasList = rawAliasPart
      .split(/\s*[,،]\s*|\s+و\s+/)
      .map((a) => normalizeLookupText(a))
      .filter(Boolean);
    if (aliasList.length > 0 && cleanPath) {
      const joined = aliasList.map((a) => `"${a}"`).join("، ");
      return {
        type: "appLauncher",
        tool: "appLauncher",
        args: {
          action: "save_alias",
          alias: aliasList[0],
          ...(aliasList.length > 1 ? { aliases: aliasList } : {}),
          target_path: cleanPath,
        },
        tokensUsed: 0,
        reply: `تم حفظ الاختصار ${joined} يا ريس.`,
      };
    }
  }

  // 0a. Zero-Token Greeting & Wake-Word-Only Filter
  const rawNorm = normalizeFastPathText(rawTrimmed);

  // Check pending app suggestion confirmation ("آه" / "ايوه" / "نعم" / "تمام" / "يس")
  const pendingSuggestion = getPendingAppSuggestion(sessionId);
  if (pendingSuggestion) {
    if (/^(?:اه|ايوه|نعم|تمام|يس|ماشي|اوك|ok|yes|yeah)$/i.test(rawNorm)) {
      return {
        type: "appLauncher",
        tool: "appLauncher",
        args: {
          action: "confirm_suggestion",
          spokenName: pendingSuggestion.spokenName,
          targetName: pendingSuggestion.targetName,
          targetPath: pendingSuggestion.targetPath,
          sessionId,
        },
        tokensUsed: 0,
        reply: `فتحتلك ${pendingSuggestion.targetName}، وحفظت "${pendingSuggestion.spokenName}" عندك عشان المرة الجاية يفتح على طول.`,
      };
    }
    clearPendingAppSuggestion(sessionId);
  }

  if (
    rawNorm &&
    (/^(?:الو|ازيك(?:\s+عامل\s+ايه)?|عامل\s+ايه|اخبارك\s+ايه|سلام\s+عليكم|السلام\s+عليكم|صباح\s+(?:الخير|الفل)|مساء\s+(?:الخير|الفل)|يا\s*ظاظا|ظاظا|تست|test|hello|hi|hey)$/i.test(
      rawNorm
    ) ||
      (hasWakeWord(rawTrimmed) && stripWakeWord(rawTrimmed) === ""))
  ) {
    return {
      type: "greeting",
      tokensUsed: 0,
      reply: pickReply(GREETING_FAST_REPLIES),
    };
  }

  // Strip optional ZAZA wake word first before diacritic/alef normalization
  let cleaned = normalizeFastPathText(stripWakeWord(rawTrimmed))
    .replace(
      /(?<=^|\s)(?:لي|لنا|لو\s*سمحت|بعد\s*اذنك|من\s*فضلك|ممكن|يا\s*ريس|يا\s*باشا|يا\s*هندسه|يا\s*كبير|يا\s*بطل|يا\s*برنس|يا\s*صاحبي|يا\s*ظاظا|حالا|دلوقتي|بسرعه)(?=\s|$)/gi,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();

  // If the transcript only contained truncated politeness words ("لو سمحت يا ريس...") with no command
  if (!cleaned) {
    return {
      type: "unclear_speech",
      tokensUsed: 0,
      reply: pickReply(UNCLEAR_SPEECH_REPLIES),
    };
  }

  // Normalize extra "الـ" on known site names
  const siteAlMap = {
    "اليوتيوب": "يوتيوب",
    "الفيسبوك": "فيسبوك",
    "الفيس بوك": "فيسبوك",
    "الجوجل": "جوجل",
    "الواتساب": "واتساب",
    "الانستجرام": "انستجرام",
    "التويتر": "تويتر",
    "اللينكد ان": "لينكد ان",
    "الجيت هاب": "جيت هاب",
    "النتفليكس": "نتفليكس",
  };
  for (const [k, v] of Object.entries(siteAlMap)) {
    if (cleaned.includes(k)) {
      cleaned = cleaned.replaceAll(k, v);
    }
  }

  // Do NOT hijack compound/composite multi-step commands (e.g. "شغل ملخص ماتش وعلي الصوت", "افتح ... وبعدين ...")
  if (
    /(?:^|\s)(?:وبعدين|بعدين|ثم|وقولي|وقول\s+لي)(?:\s|$)|\s+و(?:شغل|افتح|اقفل|قفل|اعمل|انشئ|جيب|هات|بص|شوف|افحص|اقرا|لخص|عدل|حدث|اكتب|سجل|امسح|احذف|علي|وطي|اكتم)(?:ه|ها|هم|لي|لنا|ني)?(?:\s|$)/i.test(
      cleaned
    )
  ) {
    return null;
  }

  const lower = cleaned.toLowerCase();

  // 0b. Check SQLite user_aliases first (0 tokens, literal saved aliases only)
  const aliasMatch = matchUserAliasCommand(lower);
  if (aliasMatch) {
    return aliasMatch;
  }

  // 0c. Noise / Unclear Speech Gate (0 tokens — blocks garbled mic inputs before Semantic Router)
  if (isUnclearOrNoisySpeech(lower, rawTrimmed)) {
    return {
      type: "unclear_speech",
      tokensUsed: 0,
      reply: pickReply(UNCLEAR_SPEECH_REPLIES),
    };
  }

  // 1. Volume Up / Down / Exact / Mute / Output
  if (["اعلي الصوت", "علي الصوت", "علي", "زود الصوت", "ارفع الصوت", "علي شويه", "علي الصوت شويه"].includes(lower)) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "volume", mode: "up" },
      tokensUsed: 0,
      reply: pickReply(["علّيتلك الصوت يا ريس.", "تمام يا هندسة، رفعت الصوت.", "عيوني ليك، الصوت أعلى دلوقتي.", "حاضر يا باشا، زوّدتلك الصوت."]),
    };
  }

  if (["وطي الصوت", "وطي", "قلل الصوت", "نزل الصوت", "وطي شويه", "وطي الصوت شويه"].includes(lower)) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "volume", mode: "down" },
      tokensUsed: 0,
      reply: pickReply(["وطّيتلك الصوت يا ريس.", "تمام يا هندسة، قللت الصوت.", "عيوني ليك، الصوت أهدى دلوقتي.", "حاضر يا باشا، نزّلتلك الصوت."]),
    };
  }

  const volSetMatch = lower.match(/^(?:خلي|ظبط|اضبط|حط)\s+الصوت\s+(?:على\s+|علي\s+)?(\d{1,3})\s*%?$/);
  if (volSetMatch) {
    const pct = Math.max(0, Math.min(100, Number(volSetMatch[1])));
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "volume", mode: "set", percent: pct },
      tokensUsed: 0,
      reply: `جاري ضبط الصوت على ${pct}%...`,
    };
  }

  if (["ميوت", "اعمل ميوت", "اكتم الصوت", "كتم الصوت", "اكتم", "mute"].includes(lower)) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "volume", mode: "mute" },
      tokensUsed: 0,
      reply: pickReply(["كتمتلك الصوت يا ريس.", "تمام يا هندسة، عملت ميوت."]),
    };
  }

  if (/^(?:افتح الصوت|شغل الصوت|فك الكتم|الغي الكتم|رجع الصوت|شيل الكتم|فك الميوت|الغي الميوت|شيل الميوت|unmute)$/i.test(lower)) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "volume", mode: "unmute" },
      tokensUsed: 0,
      reply: pickReply(["فتحتلك الصوت يا ريس.", "تمام يا هندسة، لغيت الكتم."]),
    };
  }

  if (["شغل السماعه", "شغل الهيدفون", "حول على السماعه"].includes(lower)) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "volume", mode: "output", device: "headphones" },
      tokensUsed: 0,
      reply: "جاري التحقق من السماعة...",
    };
  }

  if (["افصل السماعه", "رجع الصوت على اللابتوب", "شغل السبيكر", "شغل سماعه اللابتوب"].includes(lower)) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "volume", mode: "output", device: "speakers" },
      tokensUsed: 0,
      reply: "جاري تحويل الصوت على سماعات الجهاز...",
    };
  }

  // 2. Brightness
  const brightSetMatch = lower.match(/^(?:خلي|ظبط|اضبط)\s+(?:ال)?(?:اضاءه|سطوع|نور\s*الشاشه)\s+(?:على\s+|علي\s+)?(\d{1,3})\s*%?$/);
  if (brightSetMatch) {
    const pct = Math.max(0, Math.min(100, Number(brightSetMatch[1])));
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "brightness", mode: "set", percent: pct },
      tokensUsed: 0,
      reply: `جاري ضبط الإضاءة على ${pct}%...`,
    };
  }

  // 3. Display Modes (strict order: clone -> internal -> external -> extend; allows 1 trailing extra word)
  const displayLeadPrefixRe = /^(?:(?:افتح|شغل|خلي|حول(?:\s+(?:على|علي|ل))?|اعمل)\s+)?/;
  const matchesDisplayPhrases = (phrases) => {
    const stripped = lower.replace(displayLeadPrefixRe, "");
    const candidates = stripped && stripped !== lower ? [lower, stripped] : [lower];
    for (const phrase of phrases) {
      for (const candidate of candidates) {
        if (candidate === phrase) return true;
        if (candidate.startsWith(`${phrase} `)) {
          const extra = candidate.slice(phrase.length + 1).trim();
          if (extra && !/\s/.test(extra)) return true;
        }
      }
    }
    return false;
  };

  if (
    matchesDisplayPhrases([
      "شغل الشاشتين مع بعض",
      "الشاشتين مع بعض",
      "الشاشتين نفس الحاجه",
      "نفس الحاجه",
      "الشاشتين زي بعض",
      "شغل الشاشتين زي بعض",
      "زي بعض",
      "كلون",
      "كررها",
      "كرر الشاشه",
      "clone",
      "duplicate",
    ])
  ) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "display_mode", mode: "clone" },
      tokensUsed: 0,
      reply: "جاري تفعيل وضع التكرار (Clone)...",
    };
  }
  if (
    matchesDisplayPhrases([
      "الشاشه الاساسيه",
      "شاشه اللابتوب",
      "الشاشه الرئيسيه",
      "الشاشه الرئيسيه فقط",
      "الشاشه الاولانيه فقط",
      "internal",
      "internal display",
    ])
  ) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "display_mode", mode: "internal" },
      tokensUsed: 0,
      reply: "جاري التحويل للشاشة الرئيسية فقط...",
    };
  }
  if (
    matchesDisplayPhrases([
      "الشاشه التانيه",
      "شغل الشاشه التانيه",
      "الشاشه التانيه فقط",
      "الشاشه الخارجيه",
      "السكندري",
      "الثانيه",
      "التانيه",
      "external",
      "external display",
    ])
  ) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "display_mode", mode: "external" },
      tokensUsed: 0,
      reply: "جاري التحويل للشاشة الثانية...",
    };
  }
  if (
    matchesDisplayPhrases([
      "افتح الشاشتين",
      "شغل الشاشتين",
      "الشاشتين",
      "خلي الشاشتين extend",
      "شغل الشاشتين extend",
      "توسيع الشاشه",
      "ابسطها",
      "وسعها",
      "اكستند",
      "اكستنت",
      "extend",
    ])
  ) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "display_mode", mode: "extend" },
      tokensUsed: 0,
      reply: "جاري تفعيل وضع التوسيع (Extend)...",
    };
  }

  // Wake Screen ("شغل الشاشة") — lock_screen is handled exclusively in matchSystemAdminFastPath
  if (["شغل الشاشه", "افتح الشاشه", "صحي الشاشه"].includes(lower)) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "display_mode", mode: "wake_screen" },
      tokensUsed: 0,
      reply: "حركتلك الماوس عشان الشاشة تنور.",
    };
  }

  // Ambiguity Guard: "اطفي الشاشه"
  if (["اطفي الشاشه", "طفي الشاشه"].includes(lower)) {
    return {
      type: "clarification",
      ambiguous: true,
      tokensUsed: 0,
      reply: "قصدك إطفاء شاشة العرض فقط (Screen Off) ولا قفل/إيقاف تشغيل الويندوز؟",
    };
  }

  // 4. Playback via mediaControl
  if (["وقف الفيديو", "وقف الاغنيه", "وقف الاغنية", "وقف الأغنية", "وقف الموسيقى", "وقف الموسيقي", "ايقاف مؤقت", "وقف", "شغل الفيديو", "كمل الفيديو", "كمل", "بوز", "ستوب", "pause", "play", "resume"].includes(lower)) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "playback", mode: "play_pause" },
      tokensUsed: 0,
      reply: pickReply(["تمام يا ريس، ظبطتلك التشغيل.", "عيوني ليك، تم تنفيذ أمر الميديا."]),
    };
  }

  if (["التالي", "الفيديو اللي بعده", "اللي بعده", "next"].includes(lower)) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "playback", mode: "next" },
      tokensUsed: 0,
      reply: pickReply(["جبتلك الفيديو اللي بعده يا ريس.", "تمام يا هندسة، نقلت على التالي."]),
    };
  }
  if (["السابق", "الفيديو اللي قبله", "اللي قبله", "previous", "prev"].includes(lower)) {
    return {
      type: "mediaControl",
      tool: "mediaControl",
      args: { action: "playback", mode: "previous" },
      tokensUsed: 0,
      reply: pickReply(["رجعتلك للفيديو اللي قبله يا ريس.", "تمام يا هندسة، رجعنا للسابق."]),
    };
  }

  // 5a. App Launcher (0 tokens) - placed after system_admin and mediaControl
  if (["اقفل التاب", "قفل التاب", "اقفل تاب الكروم", "اقفل التابه", "اقفل تاب المتصفح", "close tab"].includes(lower)) {
    return {
      type: "appLauncher",
      tool: "appLauncher",
      args: { action: "close_browser_tab" },
      tokensUsed: 0,
      reply: "حالا يا ريس، قفلتلك التاب.",
    };
  }

  if (["افتح يوتيوب", "شغل يوتيوب"].includes(lower)) {
    return {
      type: "appLauncher",
      tool: "appLauncher",
      args: { action: "open_url", url: "https://www.youtube.com" },
      tokensUsed: 0,
      reply: "فتحتلك يوتيوب يا ريس.",
    };
  }
  if (["افتح جوجل", "افتح قوقل"].includes(lower)) {
    return {
      type: "appLauncher",
      tool: "appLauncher",
      args: { action: "open_url", url: "https://www.google.com" },
      tokensUsed: 0,
      reply: "فتحتلك جوجل يا ريس.",
    };
  }
  if (["افتح جيت هب", "افتح جيتهاب", "افتح github"].includes(lower)) {
    return {
      type: "appLauncher",
      tool: "appLauncher",
      args: { action: "open_url", url: "https://github.com" },
      tokensUsed: 0,
      reply: "فتحتلك جيت هب يا ريس.",
    };
  }

  // Google Search fast-path (explicit Google search only — no automatic prices/matches) -> appLauncher (open_url)
  const googleSearchInMatch = lower.match(
    /^(?:ابحث|دور|سيرش)\s+(?:في\s+جوجل(?:\s+(?:عن|علي|على))?|(?:عن|علي|على)\s+جوجل(?:\s+(?:عن|علي|على))?)\s+(.+)$/i
  );
  const googleSearchTrailMatch = lower.match(
    /^(?:ابحث|دور|سيرش)\s+(?:عن|علي|على)\s+(.+?)\s+في\s+جوجل$/i
  );
  const googleQuery = (
    googleSearchInMatch?.[1] ||
    googleSearchTrailMatch?.[1] ||
    ""
  ).trim();
  if (googleQuery) {
    return {
      type: "appLauncher",
      tool: "appLauncher",
      args: {
        action: "open_url",
        url: `https://www.google.com/search?q=${encodeURIComponent(googleQuery)}`,
      },
      tokensUsed: 0,
      reply: `ببحثلك عن "${googleQuery}" في جوجل يا ريس.`,
    };
  }

  // YouTube fast-path -> appLauncher (play_youtube)
  const hasBlockedLiveQueryWord = /(?:ماتشات|مواعيد|سعر|الدولار|بكام|عامل\s+كام)/i.test(lower);
  const hasExplicitYtIntent = /(?:ملخص|يوتيوب)/i.test(lower);
  if (!hasBlockedLiveQueryWord || hasExplicitYtIntent) {
    const ytOnYoutubeMatch = lower.match(/^(?:افتح|شغل|هات)\s+(.+?)\s+(?:على|علي|في)\s+يوتيوب$/i);
    const ytMediaPrefixMatch = lower.match(
      /^(?:افتح|شغل)\s+(?:فيديو|اغنيه|ملخص|تلاوه|قناه)\s+(.+)$/i
    );
    const ytQuery = (ytOnYoutubeMatch?.[1] || ytMediaPrefixMatch?.[1] || "").trim();
    if (ytQuery) {
      return {
        type: "appLauncher",
        tool: "appLauncher",
        args: { action: "play_youtube", query: ytQuery },
        tokensUsed: 0,
        reply: `حالا يا ريس، بشغّلك "${ytQuery}" على يوتيوب.`,
      };
    }
  }

  if (
    [
      "وريني الاختصارات",
      "ايه الاختصارات المحفوظه",
      "اعرض الاختصارات",
      "اعرضلي الاختصارات",
      "الاختصارات المحفوظه",
    ].includes(lower)
  ) {
    return {
      type: "appLauncher",
      tool: "appLauncher",
      args: { action: "list_aliases" },
      tokensUsed: 0,
      reply: "جاري عرض الاختصارات المحفوظة...",
    };
  }

  const deleteAliasMatch =
    lower.match(
      /^(?:امسح|احذف|حذف|شيل|ازل|الغ|الغي)\s+(?:ال)?اختصار\s+(.+?)(?:\s+من\s+(?:ال)?اختصارات)?$/i
    ) ||
    lower.match(/^(?:امسح|احذف|حذف|شيل|ازل|الغ|الغي)\s+(.+?)\s+من\s+(?:ال)?اختصارات$/i);
  if (deleteAliasMatch) {
    const cleanAlias = deleteAliasMatch[1].trim();
    return {
      type: "appLauncher",
      tool: "appLauncher",
      args: { action: "delete_alias", alias: cleanAlias },
      requiresConfirmation: false,
      tokensUsed: 0,
      reply: `تم حذف الاختصار "${cleanAlias}" يا ريس.`,
    };
  }

  const saveAliasMatch = lower.match(/^(?:احفظ|سجل|ضيف|اضف|ضف)\s+اختصار\s+(.+?)\s+(?:على|علي|الى|إلى)\s+(.+)$/i);
  if (saveAliasMatch) {
    const cleanAlias = saveAliasMatch[1].trim();
    const cleanPath = saveAliasMatch[2].trim().replace(/^["']+|["']+$/g, '').trim();
    return {
      type: "appLauncher",
      tool: "appLauncher",
      args: {
        action: "save_alias",
        alias: cleanAlias,
        target_path: cleanPath,
      },
      tokensUsed: 0,
      reply: `تم حفظ الاختصار "${cleanAlias}" يا ريس.`,
    };
  }

  const nameAliasMatch = lower.match(/^سمي\s+(.+?)\s+باسم\s+(.+)$/i);
  if (nameAliasMatch) {
    const cleanPath = nameAliasMatch[1].trim().replace(/^["']+|["']+$/g, '').trim();
    const cleanAlias = nameAliasMatch[2].trim();
    return {
      type: "appLauncher",
      tool: "appLauncher",
      args: {
        action: "save_alias",
        alias: cleanAlias,
        target_path: cleanPath,
      },
      tokensUsed: 0,
      reply: `تم حفظ الاختصار "${cleanAlias}" يا ريس.`,
    };
  }

  const protectedCoreTargetsRe =
    /(الجهاز|الكمبيوتر|الشاشه|الشاشتين|سطح المكتب|الديسكتوب|الصوت|الاضاءه|السطوع|سكون|نوم|السكون)/;

  const killAppMatch = lower.match(/^(?:اقتل|اعمل كيل لـ?|كيل)\s+(.+)$/);
  if (killAppMatch) {
    const targetApp = killAppMatch[1].trim();
    if (!protectedCoreTargetsRe.test(targetApp)) {
      return {
        type: "appLauncher",
        tool: "appLauncher",
        args: { action: "close_app", app: targetApp, mode: "kill" },
        tokensUsed: 0,
        reply: `تم إنهاء ${targetApp} إجبارياً.`,
      };
    }
  }

  const closeAppMatch = lower.match(/^(?:اقفل|اغلق|قفل)\s+(.+)$/);
  if (closeAppMatch) {
    const targetApp = closeAppMatch[1].trim();
    if (
      !protectedCoreTargetsRe.test(targetApp) &&
      !/(التاب|التابه|تاب|الجلسه)/.test(targetApp) &&
      hasConfirmedAppMatch(targetApp)
    ) {
      return {
        type: "appLauncher",
        tool: "appLauncher",
        args: { action: "close_app", app: targetApp, mode: "graceful" },
        tokensUsed: 0,
        reply: `تم إغلاق ${targetApp}.`,
      };
    }
  }

  const openAppMatch = lower.match(/^(?:افتح|شغل)\s+(.+)$/);
  if (openAppMatch) {
    const targetApp = openAppMatch[1].trim();
    if (
      !protectedCoreTargetsRe.test(targetApp) &&
      !/(الميديا|سكرين|لقطه|screenshot|يوتيوب|فيديو|اغنيه|قران|موسيقي|الموسيقي|الاغنيه)/.test(targetApp) &&
      hasConfirmedAppMatch(targetApp)
    ) {
      return {
        type: "appLauncher",
        tool: "appLauncher",
        args: { action: "open_app", app: targetApp },
        tokensUsed: 0,
        reply: `حالا يا ريس، فتحتلك ${targetApp}.`,
      };
    }
  }

  // 5b. Local Time / Clock (0 tokens)
  if (["الساعه كام", "الوقت كام", "الساعه كام دلوقتي", "الوقت كام دلوقتي", "الساعه", "what time is it"].includes(lower)) {
    const nowStr = new Date().toLocaleTimeString("ar-EG", {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
    return {
      type: "clock",
      tokensUsed: 0,
      reply: pickReply([`الساعة دلوقتي ${nowStr} يا ريس.`, `دلوقتي الساعة ${nowStr} يا هندسة.`, `الساعة ${nowStr} حالياً يا باشا.`]),
    };
  }

  // 5c. Screen Workspace Fast-Path (take_screenshot, window_action, display_info)
  const screenWorkspaceMatch = matchScreenWorkspaceFastPath(lower);
  if (screenWorkspaceMatch) {
    return screenWorkspaceMatch;
  }

  // 5d. Filesystem MCP Fast-Path (list_directory, search_files)
  const filesystemMatch = matchFilesystemFastPath(lower);
  if (filesystemMatch) {
    return filesystemMatch;
  }

  // 6. Scroll Down / Up
  if (["انزل تحت", "انزل", "سكرول تحت", "نزل الصفحه", "scroll down"].includes(lower)) {
    return {
      type: "scroll",
      action: "scroll_down",
      direction: "down",
      amount: 5,
      tokensUsed: 0,
      reply: "نزلتلك الصفحة لتحت.",
    };
  }
  if (["اطلع فوق", "اطلع", "سكرول فوق", "طلع الصفحه", "scroll up"].includes(lower)) {
    return {
      type: "scroll",
      action: "scroll_up",
      direction: "up",
      amount: 5,
      tokensUsed: 0,
      reply: "طلعتلك الصفحة لفوق.",
    };
  }

  // 7. Unified system_admin Fast-Path (power_control, system_health, network_check)
  const systemAdminMatch = matchSystemAdminFastPath(lower);
  if (systemAdminMatch) {
    return systemAdminMatch;
  }

  // 8. Simple Browser Tab Commands (requires browser foreground check in socketHandler)
  if (["تاب جديد", "افتح تاب جديد", "new tab"].includes(lower)) {
    return {
      type: "tab",
      action: "new_tab",
      requiresBrowserForeground: true,
      tokensUsed: 0,
      reply: "فتحتلك تاب جديد.",
    };
  }

  // 9. Explicit Port Commands (e.g. "port 3000" or "بورت 3000")
  if (lower.startsWith("port ") || lower.startsWith("بورت ")) {
    const portNum = parseInt(lower.split(/\s+/)[1], 10);
    if (Number.isInteger(portNum) && portNum > 0 && portNum <= 65535) {
      return {
        type: "port",
        port: portNum,
        tokensUsed: 0,
        reply: `بشوفلك بورت ${portNum} شغال عليه ايه.`,
      };
    }
  }

  // 10. Open Fixed Apps, Basic Folders, Known Websites, Telegram & ERP (0 tokens)
  // Supports both verb-first ("افتح / شغل + الاسم") and noun-first ("الاسم + افتحه / افتحها / شغله / شغلها")
  let openTarget = null;
  const verbFirstMatch = lower.match(/^(?:افتح|شغل|open)\s+(.+)$/);
  if (verbFirstMatch) {
    openTarget = verbFirstMatch[1].trim();
  } else {
    const nounFirstMatch = lower.match(/^(.+?)\s+(?:افتحه|افتحها|شغله|شغلها|افتح|شغل)$/);
    if (nounFirstMatch) {
      openTarget = nounFirstMatch[1].trim();
    }
  }

  if (openTarget) {
    // Strip optional leading "على" if someone says "افتح على جوجل"
    const target = openTarget.replace(/^ال\s+/, "ال").trim();

    const appMap = {
      "في اس كود": "VS Code",
      "الكود": "VS Code",
      "vs code": "VS Code",
      "vscode": "VS Code",
      "انتيجرافيتي": "Antigravity",
      "انتي جرافيتي": "Antigravity",
      "antigravity": "Antigravity",
      "كروم": "Chrome",
      "جوجل كروم": "Chrome",
      "chrome": "Chrome",
      "تيرمينال": "Terminal",
      "التيرمينال": "Terminal",
      "terminal": "Terminal",
      "حاسبه": "Calculator",
      "الحاسبه": "Calculator",
      "اله حاسبه": "Calculator",
      "الاله الحاسبه": "Calculator",
      "calculator": "Calculator",
      "calc": "Calculator",
      "ملفات": "Explorer",
      "الملفات": "Explorer",
      "explorer": "Explorer",
      "نوتباد": "Notepad",
      "النوتباد": "Notepad",
      "نوت باد": "Notepad",
      "النوت باد": "Notepad",
      "notepad": "Notepad",
    };
    if (appMap[target]) {
      const mappedLabel = appMap[target];
      const launcherApp =
        mappedLabel === "VS Code"
          ? "vscode"
          : mappedLabel === "Terminal"
            ? "cmd"
            : mappedLabel;
      return {
        type: "appLauncher",
        tool: "appLauncher",
        args: { action: "open_app", app: launcherApp },
        tokensUsed: 0,
        reply: pickReply([
          `فتحتلك ${mappedLabel} يا ريس.`,
          `أيوه يا هندسة، ${mappedLabel} شغال دلوقتي.`,
          `تمام يا باشا، فتحتلك ${mappedLabel} حالاً.`,
          `عيوني ليك، ${mappedLabel} جاهز قدامك.`,
        ]),
      };
    }

    const shellOpenMap = {
      "اعدادات": { target: "ms-settings:", label: "الإعدادات" },
      "الاعدادات": { target: "ms-settings:", label: "الإعدادات" },
      "settings": { target: "ms-settings:", label: "Settings" },
      "مستندات": { target: "shell:MyDocuments", label: "المستندات" },
      "المستندات": { target: "shell:MyDocuments", label: "المستندات" },
      "دوكيومنتس": { target: "shell:MyDocuments", label: "المستندات" },
      "الدوكيومنتس": { target: "shell:MyDocuments", label: "المستندات" },
      "documents": { target: "shell:MyDocuments", label: "Documents" },
      "صور": { target: "shell:MyPictures", label: "الصور" },
      "الصور": { target: "shell:MyPictures", label: "الصور" },
      "pictures": { target: "shell:MyPictures", label: "Pictures" },
    };
    if (shellOpenMap[target]) {
      return {
        type: "shell_open",
        target: shellOpenMap[target].target,
        tokensUsed: 0,
        reply: pickReply([
          `فتحتلك ${shellOpenMap[target].label} يا ريس.`,
          `تمام يا هندسة، ${shellOpenMap[target].label} قدامك دلوقتي.`,
          `عيوني ليك، فتحتلك ${shellOpenMap[target].label} حالاً.`,
          `حاضر يا باشا، ${shellOpenMap[target].label} مفتوحة.`,
        ]),
      };
    }

    if (["تيليجرام", "التيليجرام", "تلجرام", "التلجرام", "telegram"].includes(target)) {
      return resolveTelegramTarget();
    }

    if (["erp", "الerp", "ال erp", "ايه ار بي", "الايه ار بي"].includes(target)) {
      return resolveErpTarget();
    }

    const desktopDir = getDesktopAndDownloadDirs("desktop")[0] || path.join(os.homedir(), "Desktop");
    const downloadsDir = getDesktopAndDownloadDirs("downloads")[0] || path.join(os.homedir(), "Downloads");
    const folderMap = {
      "ديسكتوب": { path: desktopDir, label: "الديسكتوب" },
      "الديسكتوب": { path: desktopDir, label: "الديسكتوب" },
      "سطح المكتب": { path: desktopDir, label: "سطح المكتب" },
      "desktop": { path: desktopDir, label: "Desktop" },
      "داونلودز": { path: downloadsDir, label: "التنزيلات" },
      "الداونلودز": { path: downloadsDir, label: "التنزيلات" },
      "تنزيلات": { path: downloadsDir, label: "التنزيلات" },
      "التنزيلات": { path: downloadsDir, label: "التنزيلات" },
      "downloads": { path: downloadsDir, label: "Downloads" },
    };
    // Fast-Path: "افتح صورة [اسم] على الديسكتوب" / "افتح ملف [اسم] على الداونلود"
    const fileOnFolderMatch = target.match(
      /^(?:صوره|صورة|ملف|فايل)\s*(.*?)\s*(?:على|علي|في|من)\s+(ديسكتوب|الديسكتوب|سطح المكتب|desktop|داونلودز|الداونلودز|تنزيلات|التنزيلات|downloads)$/i
    );
    if (fileOnFolderMatch) {
      const queryPart = (fileOnFolderMatch[1] || "").trim().toLowerCase();
      const folderKey = (fileOnFolderMatch[2] || "").trim().toLowerCase();
      const isDesktopKey = ["ديسكتوب", "الديسكتوب", "سطح المكتب", "desktop"].includes(folderKey);
      const searchDirs = getDesktopAndDownloadDirs(isDesktopKey ? "desktop" : "downloads");
      if (searchDirs.length === 0 && folderMap[folderKey]?.path) {
        searchDirs.push(folderMap[folderKey].path);
      }
      const imageExts = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".ico", ".tiff", ".tif", ".heic", ".avif"]);
      const isImageReq = /^(?:صوره|صورة)/i.test(target);

      for (const baseFolder of searchDirs) {
        if (!baseFolder || !fs.existsSync(baseFolder)) continue;
        try {
          const topEntries = fs.readdirSync(baseFolder, { withFileTypes: true });
          const files = topEntries
            .filter((e) => e.isFile())
            .map((e) => ({ name: e.name, fullPath: path.join(baseFolder, e.name) }));

          // Include at most 1 level of subdirectories
          for (const sub of topEntries.filter((e) => e.isDirectory())) {
            const subPath = path.join(baseFolder, sub.name);
            try {
              const subEntries = fs.readdirSync(subPath, { withFileTypes: true });
              for (const se of subEntries) {
                if (se.isFile()) {
                  files.push({ name: se.name, fullPath: path.join(subPath, se.name) });
                }
              }
            } catch {}
          }

          const candidates = isImageReq
            ? files.filter((f) => imageExts.has(path.extname(f.name).toLowerCase()))
            : files;
          const matched = queryPart
            ? candidates.find((f) => f.name.toLowerCase().includes(queryPart))
            : candidates[0];
          if (matched) {
            return {
              type: "folder",
              path: matched.fullPath,
              tokensUsed: 0,
              reply: `فتحتلك "${matched.name}" يا باشا.`,
            };
          }
        } catch {}
      }
    }

    if (folderMap[target]) {
      return {
        type: "folder",
        path: folderMap[target].path,
        tokensUsed: 0,
        reply: `فتحتلك ${folderMap[target].label} يا باشا.`,
      };
    }

    const urlMap = {
      "يوتيوب": "https://www.youtube.com",
      "youtube": "https://www.youtube.com",
      "جوجل": "https://www.google.com",
      "google": "https://www.google.com",
      "فيسبوك": "https://www.facebook.com",
      "facebook": "https://www.facebook.com",
      "لينكد ان": "https://www.linkedin.com",
      "linkedin": "https://www.linkedin.com",
      "جيت هاب": "https://github.com",
      "github": "https://github.com",
      "شات جي بي تي": "https://chatgpt.com",
      "chatgpt": "https://chatgpt.com",
      "واتساب": "https://web.whatsapp.com",
      "whatsapp": "https://web.whatsapp.com",
      "انستجرام": "https://www.instagram.com",
      "instagram": "https://www.instagram.com",
    };
    const hasSearchOrVideoIntent =
      /(?:ابحث|بحث|دور|فيديو|حلقات|حلقه|ماتش|اغنيه|قران|فيلم|مسلسل|سعر|كام|اخبار|search|watch|play)/i.test(
        lower
      );
    if (!hasSearchOrVideoIntent && urlMap[target]) {
      return {
        type: "url",
        url: urlMap[target],
        tokensUsed: 0,
        reply: pickReply([
          `فتحتلك ${target} يا ريس.`,
          `تمام يا هندسة، ${target} قدامك دلوقتي.`,
          `عيوني ليك، فتحتلك ${target} حالاً.`,
          `حاضر يا باشا، ${target} فتح معاك.`,
        ]),
      };
    }
  }

  // Time & Date FastPath (0 tokens)
  if (
    /^(?:هي |هو )?(?:الساعه كام|الساعة كام|كام الساعه|كام الساعة|الوقت كام|الوقت الحالي|التاريخ النهارده|تاريخ النهارده|النهارده كام|النهارده ايه)(?:\s+دلوقتي)?$/i.test(
      rawNorm
    )
  ) {
    const now = new Date();
    const timeStr = now.toLocaleTimeString("ar-EG", {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
    const dateStr = now.toLocaleDateString("ar-EG", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });
    return {
      type: "time_date",
      tokensUsed: 0,
      reply: `الساعة دلوقتي ${timeStr}، والنهاردة ${dateStr}.`,
    };
  }

  // Audit Report FastPath (0 tokens)
  if (
    /^(?:طلعلي |اعرضلي |هاتلي |افتحلي |عايز )?(?:تقرير الاداء|تقرير الأداء|تقرير التوكنز|تقرير المراقبه|تقرير المراقبة|audit report)$/i.test(
      rawNorm
    )
  ) {
    return {
      type: "audit_report",
      tokensUsed: 0,
      reply: "تم تجهيز تقرير الأداء والتوكنز لآخر 7 أيام وفتحتهولك في الإكسل.",
    };
  }

  // Generic Fallbacks (placed AFTER all 3 core boxes, filesystem_mcp, YouTube, and fixed maps)
  // 1) "افتح <target>" -> appLauncher (open_app: aliases -> SYSTEM_APPS/disk -> resolveFirstWebLink)
  const genericOpenMatch = lower.match(/^(?:افتح|open)\s+(.+)$/i);
  if (genericOpenMatch) {
    const targetApp = genericOpenMatch[1].trim();
    if (
      targetApp &&
      !/(الجهاز|الكمبيوتر|الشاشه|الشاشتين|سطح المكتب|الديسكتوب|الصوت|الاضاءه|السطوع|سكون|نوم|السكون|سكرين|لقطه|screenshot|ملفات|اعدادات|الاعدادات|مستندات|المستندات|صور|الصور)/.test(
        targetApp
      )
    ) {
      return {
        type: "appLauncher",
        tool: "appLauncher",
        args: { action: "open_app", app: targetApp },
        tokensUsed: 0,
        reply: `حالا يا ريس، بفتحلك ${targetApp}.`,
      };
    }
  }

  // 2) Explicit search ONLY ("دور على/علي", "ابحث عن/على", "شوفلي/شوف لي/شوف", "سيرش/search") -> Google Search in Chrome
  const explicitWebSearchMatch = lower.match(
    /^(?:دور\s+(?:على|علي)|ابحث\s+(?:عن|على|علي)|شوف\s*لي|شوف|سيرش|search(?:\s+for)?)\s+(.+)$/i
  );
  const webSearchQuery = explicitWebSearchMatch?.[1]?.trim() || "";
  if (webSearchQuery) {
    return {
      type: "appLauncher",
      tool: "appLauncher",
      args: {
        action: "open_url",
        url: `https://www.google.com/search?q=${encodeURIComponent(webSearchQuery)}`,
      },
      tokensUsed: 0,
      reply: `ببحثلك عن "${webSearchQuery}" في جوجل يا ريس.`,
    };
  }

  return null;
}

export const tryFastPath = matchZeroTokenFastPath;
