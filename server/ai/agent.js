import { spawn } from "child_process";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { streamText, generateText, stepCountIs, tool } from "ai";
import { z } from "zod";
import { env, isAiConfigured } from "../config/env.js";
import { aiTools } from "./tools.js";
import { resolveSmartUrl, normalizeTabTargetTitle } from "./tools/browserTools.js";
import { buildToolResult } from "./utils/windowsShell.js";
import { matchZeroTokenFastPath, tryFastPath } from "./fastPath.js";
import { routeSemantic } from "./semanticRouter.js";
import * as nutService from "../services/nutService.js";

const SYSTEM_PROMPT = `أنت "ظاظا"، مساعد تحكم بالكمبيوتر (Tool-Only).
رد بالعامية المصرية المختصرة (5-10 كلمات، بلا إيموجي).
نفّذ دائماً بأداة مناسبة (للرامات وحالة الجهاز استخدم getSystemStatus فقط)، أو استدعِ reportUnsupportedTask للطلبات الخارجة عن الأدوات.`;

export const reportUnsupportedTask = tool({
  description:
    "استدعِ هذه الأداة للطلبات الخارجة عن الأدوات المتاحة (مثل فحص توكنز Antigravity، برمجة لعبة، أو سؤال معلوماتي عام).",
  inputSchema: z.object({
    requestedAction: z.string().describe("الطلب"),
    reason: z.string().describe("السبب"),
  }),
  execute: async ({ requestedAction, reason }) => {
    return buildToolResult({
      success: false,
      verified: false,
      state: "unsupported",
      requestedAction,
      error: {
        code: "UNSUPPORTED_TASK",
        reason: reason || `الطلب "${requestedAction}" خارج الصناديق الـ 6 المتاحة حالياً.`,
        recoveryHint:
          "يمكنني مساعدتك فقط في: المتصفح، يوتيوب والصوت، الملفات والإكسيل، التطبيقات والتيرمنال، الطاقة، أو قراءة الشاشة.",
      },
      message: `مقدرش أنفذ "${requestedAction}" لأن مفيش أداة متاحة ليه ضمن الصناديق الحالية.`,
    });
  },
});

function compactToolDescriptions(tools) {
  const compacted = {};
  for (const [name, toolObj] of Object.entries(tools || {})) {
    if (!toolObj) continue;
    const desc = String(toolObj.description || "");
    const firstSentence = desc.split(/[.。\n]/)[0].trim();
    const shortDesc =
      firstSentence.length > 0 && firstSentence.length <= 180
        ? firstSentence
        : desc.slice(0, 180).trim();
    compacted[name] = {
      ...toolObj,
      description: shortDesc || name,
    };
  }
  return compacted;
}

function withMandatoryTools(tools, domain = null) {
  const base = tools && Object.keys(tools).length > 0 ? { ...tools } : { ...aiTools };
  if (domain === "system_cli" && !base.getSystemStatus && aiTools.getSystemStatus) {
    base.getSystemStatus = aiTools.getSystemStatus;
  }
  if (!base.reportUnsupportedTask) {
    base.reportUnsupportedTask = reportUnsupportedTask;
  }
  return compactToolDescriptions(base);
}

function formatMessages(history, prompt) {
  const messages = [];
  if (Array.isArray(history)) {
    for (const msg of history) {
      if (msg && msg.role && msg.content) {
        messages.push({
          role: msg.role === "user" ? "user" : "assistant",
          content: String(msg.content),
        });
      }
    }
  }
  messages.push({ role: "user", content: String(prompt) });
  return messages;
}

export const PRIMARY_TOOL_MODEL = "gemini-3.1-flash-lite";
export const FALLBACK_MODELS = ["openai/gpt-oss-120b"];
export const PRIMARY_TIMEOUT_MS = 4500;
export const FALLBACK_TIMEOUT_MS = 25000;
export const CIRCUIT_COOLDOWN_MS = 60000;

let primaryCircuitOpenUntil = 0;

export function isPrimaryCircuitOpen() {
  return Date.now() < primaryCircuitOpenUntil;
}

export function tripPrimaryCircuit(reason = "") {
  primaryCircuitOpenUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
  console.warn(
    `[CircuitBreaker] Tripped for ${PRIMARY_TOOL_MODEL} (cooldown 60s). Reason: ${reason}`
  );
}

/**
 * Enforces toolChoice: 'required' on Step 0 for ALL requests (Tool-Only Agent),
 * then switches to 'auto' on Step 1+ so the agent can write its final Egyptian Arabic reply.
 */
export const DIRECT_ACTION_TOOLS = new Set([
  "openBrowserUrl",
  "playYoutubeVideo",
  "openApplication",
  "controlMediaPlayback",
  "browserTabAction",
  "controlPower",
]);

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

export function formatDirectActionReply(toolCalls = [], toolResults = []) {
  const firstCall = toolCalls[0];
  if (!firstCall) return "تمام يا باشا، نفذت طلبك.";

  const toolName = firstCall.toolName;
  const args = firstCall.args || firstCall.input || {};
  const out = toolResults[0]?.result ?? toolResults[0]?.output ?? {};

  if (toolName === "playYoutubeVideo") {
    const label = args.query || out.title || "الفيديو";
    return pickRandom([
      `شغّلتلك "${label}" على يوتيوب يا ريس`,
      `أيوه يا هندسة، "${label}" شغال معاك دلوقتي`,
      `تمام يا باشا، فتحتلك "${label}" حالاً`,
      `عيوني ليك، شغّلتلك "${label}" على يوتيوب`,
      `حاضر يا كبير، "${label}" بدأ يشتغل`,
    ]);
  }

  if (toolName === "openBrowserUrl") {
    const rawUrl = String(args.url || out.url || "");
    const isGoogleSearch = rawUrl.includes("google.com/search") || !rawUrl.startsWith("http");
    const target = isGoogleSearch ? "البحث على جوجل" : "الموقع";
    return pickRandom([
      `فتحتلك ${target} يا هندسة`,
      `أيوه يا ريس، الصفحة قدامك دلوقتي`,
      `تمام يا باشا، فتحتلك جوجل حالاً`,
      `عيوني ليك، جاري عرض النتيجة`,
      `حاضر يا كبير، فتحتلك ${target}`,
    ]);
  }

  if (toolName === "openApplication") {
    const app = args.app || out.app || "البرنامج";
    return pickRandom([
      `فتحتلك ${app} يا ريس`,
      `أيوه يا هندسة، ${app} فتح معاك دلوقتي`,
      `تمام يا باشا، شغّلتلك ${app} حالاً`,
      `عيوني ليك، ${app} جاهز قدامك`,
      `حاضر يا كبير، فتحتلك ${app}`,
    ]);
  }

  if (toolName === "controlMediaPlayback") {
    const action = args.action || out.action;
    if (action === "volume_up") {
      return pickRandom([
        "علّيتلك الصوت يا ريس",
        "تمام يا هندسة، رفعت الصوت شوية",
        "عيوني ليك، الصوت أعلى دلوقتي",
        "حاضر يا باشا، زوّدتلك الصوت",
        "أيوه يا كبير، علّيت الصوت",
      ]);
    }
    if (action === "volume_down") {
      return pickRandom([
        "وطّيتلك الصوت يا ريس",
        "تمام يا هندسة، قللت الصوت شوية",
        "عيوني ليك، الصوت أهدى دلوقتي",
        "حاضر يا باشا، نزّلتلك الصوت",
        "أيوه يا كبير، وطّيت الصوت",
      ]);
    }
    if (action === "mute") {
      return pickRandom([
        "كتمتلك الصوت يا ريس",
        "تمام يا هندسة، عملت ميوت",
        "عيوني ليك، الصوت مكتوم دلوقتي",
        "حاضر يا باشا، قفلت الصوت",
        "أيوه يا كبير، كتمت الصوت",
      ]);
    }
    return pickRandom([
      "نفذتلك أمر الميديا يا ريس",
      "تمام يا هندسة، ظبطتلك التشغيل",
      "عيوني ليك، تم تنفيذ الأمر",
      "حاضر يا باشا، الميديا تمام دلوقتي",
      "أيوه يا كبير، خلصتلك طلبك",
    ]);
  }

  if (toolName === "browserTabAction") {
    const target = args.targetTitle ? ` (${args.targetTitle})` : "";
    return pickRandom([
      `ظبطتلك التاب${target} يا ريس`,
      `تمام يا هندسة، نفذت أمر التبويب${target}`,
      `عيوني ليك، التاب${target} اتنفذ حالاً`,
      `حاضر يا باشا، خلصتلك موضوع التاب`,
      `أيوه يا كبير، التبويب تمام دلوقتي`,
    ]);
  }

  if (toolName === "controlPower") {
    return pickRandom([
      "نفذتلك أمر الطاقة يا ريس",
      "تمام يا هندسة، تم تنفيذ أمر الجهاز",
      "عيوني ليك، جاري تنفيذ أمر الطاقة",
      "حاضر يا باشا، الأمر اتنفذ",
      "أيوه يا كبير، تم المطلوب",
    ]);
  }

  return pickRandom([
    "تمام يا باشا، نفذت طلبك",
    "عيوني ليك يا هندسة، كله تمام",
    "حاضر يا ريس، خلصتلك الطلب",
    "أيوه يا كبير، اتنفذ بنجاح",
    "تمام، الأمر شغال معاك دلوقتي",
  ]);
}

function buildSmartStopWhen(maxSteps) {
  return ({ steps }) => {
    if (!Array.isArray(steps) || steps.length === 0) return false;
    if (steps.length >= maxSteps) return true;

    if (steps.length === 1) {
      const step0 = steps[0];
      const calls = step0?.toolCalls || [];
      const results = step0?.toolResults || [];
      if (calls.length > 0 && results.length === calls.length) {
        const allDirectAndSucceeded = calls.every((tc, idx) => {
          if (!DIRECT_ACTION_TOOLS.has(tc.toolName)) return false;
          const out = results[idx]?.output ?? results[idx]?.result;
          return out && out.success !== false && !out.error;
        });
        if (allDirectAndSucceeded) return true;
      }
    }

    return false;
  };
}

export function buildPrepareStep(_domain, tools) {
  const toolKeys = tools ? Object.keys(tools) : [];
  if (toolKeys.length === 0) {
    return undefined;
  }

  return ({ stepNumber }) => ({
    toolChoice: stepNumber === 0 ? "required" : "auto",
  });
}

export async function recoverLeakedJsonTools(rawText, filteredTools) {
  const text = String(rawText || "");
  if (!text.trim() || !filteredTools || Object.keys(filteredTools).length === 0) {
    return {
      wasRecovered: false,
      cleanedText: text,
      recoveredCalls: [],
      recoveredResults: [],
    };
  }

  const availableNames = Object.keys(filteredTools);
  const mentionsTool = availableNames.some((tName) => text.includes(tName));
  if (!mentionsTool || (!text.includes("{") && !text.includes("["))) {
    return {
      wasRecovered: false,
      cleanedText: text,
      recoveredCalls: [],
      recoveredResults: [],
    };
  }

  const candidateBlocks = [];
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fMatch;
  while ((fMatch = fenceRegex.exec(text)) !== null) {
    candidateBlocks.push({ fullMatch: fMatch[0], jsonStr: fMatch[1].trim() });
  }

  if (candidateBlocks.length === 0) {
    const arrayMatch = text.match(/\[\s*\{\s*"(?:name|tool|function)"[\s\S]*?\}\s*\]/);
    if (arrayMatch) {
      candidateBlocks.push({ fullMatch: arrayMatch[0], jsonStr: arrayMatch[0] });
    } else {
      const objMatch = text.match(/\{\s*"(?:name|tool|function)"\s*:\s*"[^"]+"[\s\S]*?\}(?=\s*$|\s*\n)/);
      if (objMatch) {
        candidateBlocks.push({ fullMatch: objMatch[0], jsonStr: objMatch[0] });
      }
    }
  }

  if (candidateBlocks.length === 0) {
    return {
      wasRecovered: false,
      cleanedText: text,
      recoveredCalls: [],
      recoveredResults: [],
    };
  }

  let cleanedText = text;
  const recoveredCalls = [];
  const recoveredResults = [];

  for (const block of candidateBlocks) {
    try {
      const parsed = JSON.parse(block.jsonStr);
      const items = Array.isArray(parsed) ? parsed : [parsed];

      let blockHadValidTool = false;
      for (const item of items) {
        const toolName = item?.name || item?.tool || item?.function;
        const rawArgs = item?.arguments ?? item?.parameters ?? item?.args ?? item?.input ?? {};
        const parsedArgs =
          typeof rawArgs === "string"
            ? (() => {
              try {
                return JSON.parse(rawArgs);
              } catch {
                return {};
              }
            })()
            : rawArgs || {};

        if (toolName && filteredTools[toolName]?.execute) {
          blockHadValidTool = true;
          console.warn(
            `[Agent Leaked JSON Recovery] Intercepted raw JSON tool call "${toolName}" -> executing programmatically!`
          );
          const execOut = await filteredTools[toolName].execute(parsedArgs);
          const callId = `leaked_recovery_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

          recoveredCalls.push({
            type: "tool-call",
            toolCallId: callId,
            toolName,
            args: parsedArgs,
            input: parsedArgs,
            recoveredFromJson: true,
          });

          recoveredResults.push({
            type: "tool-result",
            toolCallId: callId,
            toolName,
            args: parsedArgs,
            input: parsedArgs,
            result: execOut,
            output: execOut,
            recoveredFromJson: true,
          });
        }
      }

      if (blockHadValidTool) {
        cleanedText = cleanedText.replace(block.fullMatch, "").trim();
      }
    } catch (_) {
      // Ignore malformed non-tool JSON snippets
    }
  }

  if (recoveredCalls.length === 0) {
    return {
      wasRecovered: false,
      cleanedText: text,
      recoveredCalls: [],
      recoveredResults: [],
    };
  }

  if (!cleanedText) {
    const messagesFromTools = recoveredResults
      .map((r) => r.result?.message || r.result?.analysis)
      .filter(Boolean);
    cleanedText =
      messagesFromTools.length > 0
        ? messagesFromTools.join("\n")
        : "تمام يا باشا، نفذت طلبك بنجاح.";
  }

  return {
    wasRecovered: true,
    cleanedText,
    recoveredCalls,
    recoveredResults,
  };
}

export function isBadRequestError(err) {
  if (!err) return false;
  const status =
    err.lastError?.statusCode ||
    err.lastError?.status ||
    err.statusCode ||
    err.status;
  if (status === 400) return true;
  const msg = String(err.lastError?.message || err.message || "").toLowerCase();
  return msg.includes("400") || msg.includes("invalid argument") || msg.includes("bad request");
}

export function isDemandOrQuotaError(err) {
  if (!err) return false;
  if (isBadRequestError(err)) return false;
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  const status =
    err.lastError?.statusCode ||
    err.lastError?.status ||
    err.statusCode ||
    err.status;
  if (status === 503 || status === 429) return true;
  const msg = (
    err.lastError?.message ||
    err.message ||
    JSON.stringify(err) ||
    ""
  ).toLowerCase();
  return (
    msg.includes("503") ||
    msg.includes("429") ||
    msg.includes("high demand") ||
    msg.includes("overloaded") ||
    msg.includes("quota") ||
    msg.includes("rate limit") ||
    msg.includes("resource has been exhausted") ||
    msg.includes("unavailable") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("enotfound") ||
    msg.includes("fetch failed") ||
    msg.includes("network") ||
    msg.includes("timeout")
  );
}

export function classifyAiError(error) {
  const errMsg = error?.message || String(error || "");
  const isKeyError =
    /key.*missing|invalid.*key|api_key|API_KEY_INVALID/i.test(errMsg);
  const isDemandError = isDemandOrQuotaError(error);

  if (isKeyError) {
    return {
      code: "API_KEY_INVALID",
      userMessage:
        "مفتاح Google Generative AI غير صالح أو غير مسجل في server/.env.",
      errMsg,
    };
  }
  if (isDemandError) {
    return {
      code: "HIGH_DEMAND",
      userMessage:
        "سيرفرات الذكاء الاصطناعي عليها ضغط مؤقت، تم تجربة البديل أو أعد المحاولة بعد ثوانٍ.",
      errMsg,
    };
  }
  return {
    code: "GENERAL_ERROR",
    userMessage: errMsg,
    errMsg,
  };
}

function resolveProviderModel(targetModel) {
  const isGroqModel =
    targetModel.startsWith("openai/") ||
    targetModel.includes("gpt") ||
    targetModel.includes("llama") ||
    targetModel.includes("oss");

  if (isGroqModel) {
    const groqKey = (process.env.GROQ_API_KEY || "").trim();
    const groq = createGroq({ apiKey: groqKey });
    return groq(targetModel);
  }

  const google = createGoogleGenerativeAI({
    apiKey: env.GOOGLE_GENERATIVE_AI_API_KEY,
  });
  return google(targetModel);
}

/**
 * Executes a one-shot generateText AI completion with the strict 2-model chain:
 * Primary: gemini-3.1-flash-lite -> Fallback (only on network/429/503): openai/gpt-oss-120b
 */
export async function generateAiResponse({
  prompt,
  history = [],
  model = null,
  domain = "system_cli",
  tools = aiTools,
}) {
  if (!isAiConfigured()) {
    throw new Error("GOOGLE_GENERATIVE_AI_API_KEY_MISSING");
  }

  const effectiveTools = withMandatoryTools(tools);
  const primaryModel =
    model && model !== "gemma-4-31b-it" ? model : PRIMARY_TOOL_MODEL;
  const skipPrimary = primaryModel === PRIMARY_TOOL_MODEL && isPrimaryCircuitOpen();
  const candidateModels = skipPrimary
    ? [...FALLBACK_MODELS]
    : [primaryModel, ...FALLBACK_MODELS.filter((m) => m !== primaryModel)];
  const messages = formatMessages(history, prompt);
  const prepareStep = buildPrepareStep(domain, effectiveTools);

  let lastError = null;
  for (let i = 0; i < candidateModels.length; i++) {
    const targetModel = candidateModels[i];
    const timeoutMs =
      domain === "vision" || targetModel !== PRIMARY_TOOL_MODEL
        ? FALLBACK_TIMEOUT_MS
        : PRIMARY_TIMEOUT_MS;
    try {
      return await generateText({
        model: resolveProviderModel(targetModel),
        system: SYSTEM_PROMPT,
        messages,
        tools: effectiveTools,
        maxSteps: 5,
        maxRetries: 0,
        stopWhen: stepCountIs(5),
        ...(prepareStep ? { prepareStep } : {}),
        abortSignal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastError = err;
      if (isBadRequestError(err)) {
        console.error(`[AI 400 Bad Request on ${targetModel}]:`, err.message || err);
        throw err;
      }
      if (isDemandOrQuotaError(err)) {
        if (targetModel === PRIMARY_TOOL_MODEL) {
          tripPrimaryCircuit(err.message || err.name);
        }
        if (i < candidateModels.length - 1) {
          continue;
        }
      }
      throw err;
    }
  }

  throw lastError;
}

const GREETING_REPLIES = [
  "أهلاً بيك يا ريس، أؤمرني!",
  "إزيك يا هندسة، تحت أمرك!",
  "أهلاً يا باشا، معاك ظاظا، عايزني أعمل إيه؟",
  "ألو يا كبير، سامعك كويس، قولّي طلبك.",
  "وعليكم السلام يا باشا، إزاي أقدر أساعدك؟",
];

export function matchGreetingFastPath(rawPrompt) {
  if (!rawPrompt || typeof rawPrompt !== "string") return null;
  const norm = rawPrompt
    .replace(/[\u064B-\u065F\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/[ة]/g, "ه")
    .replace(/[؟?!.,،]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!norm) return null;
  if (/^(?:الو|ازيك(?:\s+عامل\s+ايه)?|سلام\s+عليكم|السلام\s+عليكم|يا\s*ظاظا|ظاظا|تست|test|hello|hi)$/i.test(norm)) {
    return pickRandom(GREETING_REPLIES);
  }
  return null;
}

/**
 * Initializes and returns a streamText-compatible execution (0-token Greeting + FastPath + Top-3 Semantic Router + 1-step Direct Actions)
 */
export function streamAiResponse({
  prompt,
  history = [],
  onError = null,
  model = null,
  tools = aiTools,
  maxSteps = 5,
  domain = "system_cli",
}) {
  const fullStream = (async function* () {
    // 1. 0-token Greeting Filter
    const greetingReply = matchGreetingFastPath(prompt);
    if (greetingReply) {
      yield { type: "text-delta", text: greetingReply };
      return;
    }

    // 2. 0-token FastPath
    const fastPathMatch = tryFastPath(prompt);
    if (fastPathMatch) {
      const fastRes = await executeFastPathMatch(fastPathMatch, tools || aiTools, false);
      const tc = fastRes.toolCalls?.[0];
      const tr = fastRes.toolResults?.[0];
      if (tc) {
        yield { type: "tool-call", toolName: tc.toolName, args: tc.args, input: tc.input };
      }
      if (tr) {
        yield { type: "tool-result", toolName: tr.toolName, args: tr.args, input: tr.input, result: tr.result, output: tr.output };
      }
      if (fastRes.text) {
        yield { type: "text-delta", text: fastRes.text };
      }
      return;
    }

    if (!isAiConfigured()) {
      const err = new Error("GOOGLE_GENERATIVE_AI_API_KEY_MISSING");
      if (onError) onError(err);
      return;
    }

    // 3. Semantic Router: Top-3 tools + reportUnsupportedTask, capped history (last 2 messages)
    let routedTools = tools || aiTools;
    if (Object.keys(routedTools).length > 3) {
      const routed = await routeSemantic(prompt, routedTools, 3);
      if (routed && routed.topToolNames.length > 0) {
        routedTools = routed.tools;
      }
    }

          const effectiveTools = withMandatoryTools(routedTools, domain);
          const isChatOnly = domain === "chat";
          const effectiveSteps = Math.max(2, maxSteps);
          const prepareStep = isChatOnly ? undefined : buildPrepareStep(domain, effectiveTools);
          const recentHistory = Array.isArray(history) ? history.slice(-2) : [];
          const messages = formatMessages(recentHistory, prompt);

          const primaryModel =
            model && model !== "gemma-4-31b-it" ? model : PRIMARY_TOOL_MODEL;
          const skipPrimary =
            domain !== "vision" &&
            primaryModel === PRIMARY_TOOL_MODEL &&
            isPrimaryCircuitOpen();
          const candidateModels =
            domain === "vision"
              ? [primaryModel]
              : skipPrimary
                ? [...FALLBACK_MODELS]
                : [primaryModel, ...FALLBACK_MODELS.filter((m) => m !== primaryModel)];

          for (let i = 0; i < candidateModels.length; i++) {
            const targetModel = candidateModels[i];
            const timeoutMs =
              domain === "vision" || targetModel !== PRIMARY_TOOL_MODEL
                ? FALLBACK_TIMEOUT_MS
                : PRIMARY_TIMEOUT_MS;

            console.log(
              `[AI Agent] Initializing streamText with model: ${targetModel} (domain: ${domain}, steps: ${effectiveSteps}, tools: ${Object.keys(effectiveTools).length})`
            );

            let streamError = null;
            const streamRes = streamText({
              model: resolveProviderModel(targetModel),
              system: SYSTEM_PROMPT,
              messages,
              tools: effectiveTools,
              maxSteps: effectiveSteps,
              maxRetries: 0,
              stopWhen: buildSmartStopWhen(effectiveSteps),
              ...(prepareStep ? { prepareStep } : {}),
              abortSignal: AbortSignal.timeout(timeoutMs),
              onError: ({ error }) => {
                streamError = error;
              },
            });

            let receivedText = false;
            const collectedCalls = [];
            const collectedResults = [];

            try {
              for await (const part of streamRes.fullStream) {
                if (part.type === "error") {
                  streamError = part.error || streamError;
                  break;
                }
                if (part.type === "text-delta") {
                  const chunk = part.text || part.textDelta || part.delta || "";
                  if (chunk) receivedText = true;
                } else if (part.type === "tool-call") {
                  collectedCalls.push(part);
                } else if (part.type === "tool-result") {
                  collectedResults.push(part);
                }
                yield part;
              }

              if (streamError) {
                throw streamError;
              }

              // If 1-step DIRECT_ACTION_TOOLS stopped early with no text, emit random Egyptian reply
              if (!receivedText && collectedCalls.length > 0) {
                const allDirectSucceeded = collectedCalls.every((tc, idx) => {
                  if (!DIRECT_ACTION_TOOLS.has(tc.toolName)) return false;
                  const out = collectedResults[idx]?.result ?? collectedResults[idx]?.output;
                  return out && out.success !== false && !out.error;
                });
                if (allDirectSucceeded) {
            yield {
                    type: "text-delta",
                      text: formatDirectActionReply(collectedCalls, collectedResults),
            };
                }
              }
              return;
            } catch (err) {
              if (isBadRequestError(err)) {
                console.error(`[AI 400 Bad Request on ${targetModel}]:`, err.message || err);
                if (onError) onError(err);
                return;
              }
              if (isDemandOrQuotaError(err)) {
                if (targetModel === PRIMARY_TOOL_MODEL) {
                  tripPrimaryCircuit(err.message || err.name);
                }
                if (i < candidateModels.length - 1 && collectedCalls.length === 0) {
                  console.warn(`[AI Stream] Model ${targetModel} failed (${err.message || err.name}). Falling back to ${candidateModels[i + 1]}...`);
                  continue;
                }
              }
              console.error(`[AI onError] (model: ${targetModel}):`, err);
              if (onError) onError(err);
              return;
            }
  }
  }) ();

return { fullStream };
}

/**
 * Wrap tools for safe dryRun simulation when testing without spawning desktop windows
 */
export function buildDryRunTools(tools) {
  if (!tools) return tools;
  const effectiveTools = {};
  for (const [toolName, toolObj] of Object.entries(tools)) {
    effectiveTools[toolName] = {
      ...toolObj,
      execute: async (args) => {
        if (toolName === "openApplication") {
          return {
            success: true,
            verified: true,
            state: "running",
            dryRun: true,
            app: args?.app,
            path: args?.path || null,
            message: `[محاكاة آمنة dryRun]: تم التحقق واستخراج التطبيق ${args?.app} بنجاح`,
          };
        }
        if (toolName === "playYoutubeVideo") {
          return {
            success: true,
            verified: true,
            state: "opened",
            dryRun: true,
            query: args?.query,
            url: `https://www.youtube.com/results?search_query=${encodeURIComponent(args?.query || "")}`,
            message: `[محاكاة آمنة dryRun]: تم استخراج استعلام يوتيوب "${args?.query}" بنجاح`,
          };
        }
        if (toolName === "openBrowserUrl") {
          const resolvedUrl = resolveSmartUrl(args?.url);
          return {
            success: true,
            verified: true,
            state: "opened",
            dryRun: true,
            rawUrl: args?.url,
            url: resolvedUrl,
            incognito: Boolean(args?.incognito),
            message: `[محاكاة آمنة dryRun]: تم استخراج الرابط ${resolvedUrl} (incognito=${Boolean(args?.incognito)})`,
          };
        }
        if (toolName === "browserTabAction") {
          const normTarget = normalizeTabTargetTitle(args?.targetTitle);
          return {
            success: true,
            verified: true,
            state: "completed",
            dryRun: true,
            action: args?.action,
            targetTitle: normTarget || null,
            message: `[محاكاة آمنة dryRun]: تم استخراج إجراء التاب ${args?.action}${normTarget ? ` للموقع ${normTarget}` : ""}`,
          };
        }
        if (toolName === "controlMediaPlayback" || toolName === "controlMagnifier") {
          const isVol = args?.action === "volume_up" || args?.action === "volume_down";
          return {
            success: true,
            verified: true,
            state: "completed",
            dryRun: true,
            action: args?.action,
            pulses: isVol ? (args?.repeat && args.repeat > 1 ? args.repeat : 7) : 1,
            message: `[محاكاة آمنة dryRun]: تم استخراج إجراء ${args?.action}`,
          };
        }
        if (toolName === "listOrKillProcess" && args?.action === "kill" && !args?.confirmed) {
          return {
            success: false,
            verified: false,
            state: "awaiting_confirmation",
            status: "awaiting_confirmation",
            requiresConfirmation: true,
            action: "kill",
            dryRun: true,
            message: `[محاكاة آمنة dryRun]: تم حجب قتل العملية لحين التأكيد.`,
          };
        }
        if (toolName === "controlPower") {
          if (args?.action === "lock" || args?.action === "sleep" || args?.action === "cancel_shutdown") {
            return {
              success: true,
              verified: true,
              state: "completed",
              dryRun: true,
              action: args?.action,
              message: `[محاكاة آمنة dryRun]: تم محاكاة أمر الطاقة الآمن (${args?.action}).`,
            };
          }
          if (!args?.confirmed) {
            return {
              success: false,
              verified: false,
              state: "awaiting_confirmation",
              status: "awaiting_confirmation",
              requiresConfirmation: true,
              action: args?.action,
              dryRun: true,
              message: `[محاكاة آمنة dryRun]: تم حجب أمر ${args?.action} بنجاح لحين التأكيد.`,
            };
          }
          return {
            success: true,
            verified: true,
            state: "scheduled",
            dryRun: true,
            action: args?.action,
            message: `[محاكاة آمنة dryRun]: أمر ${args?.action} مؤكد.`,
          };
        }
        return await toolObj.execute(args);
      },
    };
  }
  return effectiveTools;
}

async function executeFastPathMatch(fastPathMatch, effectiveTools, dryRun = false) {
  let execResult;
  let toolNameUsed;
  let toolArgsUsed;

  const getTool = (name) => {
    if (effectiveTools?.[name]) return effectiveTools[name];
    if (aiTools?.[name]) {
      return dryRun ? buildDryRunTools({ [name]: aiTools[name] })[name] : aiTools[name];
    }
    return null;
  };

  if (fastPathMatch.type === "scroll") {
    if (!dryRun) {
      await nutService.scroll(fastPathMatch.direction, fastPathMatch.amount || 5);
    }
    execResult = {
      success: true,
      verified: true,
      state: "completed",
      dryRun,
      direction: fastPathMatch.direction,
      amount: fastPathMatch.amount || 5,
    };
    toolNameUsed = "localScroll";
    toolArgsUsed = { direction: fastPathMatch.direction, amount: fastPathMatch.amount || 5 };
  } else if (fastPathMatch.type === "power") {
    toolNameUsed = "controlPower";
    toolArgsUsed = { action: fastPathMatch.action };
    execResult = await getTool("controlPower").execute(toolArgsUsed);
  } else if (fastPathMatch.type === "tab") {
    toolNameUsed = "browserTabAction";
    toolArgsUsed = { action: fastPathMatch.action };
    execResult = await getTool("browserTabAction").execute(toolArgsUsed);
  } else if (fastPathMatch.type === "port") {
    toolNameUsed = "listOrKillProcess";
    toolArgsUsed = { action: "find_port", port: fastPathMatch.port };
    execResult = await getTool("listOrKillProcess").execute(toolArgsUsed);
  } else if (fastPathMatch.type === "app") {
    toolNameUsed = "openApplication";
    toolArgsUsed = { app: fastPathMatch.appName };
    execResult = await getTool("openApplication").execute(toolArgsUsed);
  } else if (fastPathMatch.type === "executable") {
    toolNameUsed = "openApplication";
    toolArgsUsed = { app: fastPathMatch.appName, executable: fastPathMatch.executable };
    if (dryRun) {
      execResult = {
        success: true,
        verified: true,
        state: "running",
        dryRun: true,
        app: fastPathMatch.appName,
        executable: fastPathMatch.executable,
        message: `[محاكاة آمنة dryRun]: تم تجهيز تشغيل ${fastPathMatch.appName} (${fastPathMatch.executable})`,
      };
    } else {
      try {
        const child = spawn(fastPathMatch.executable, [], {
          detached: true,
          stdio: "ignore",
          shell: false,
        });
        child.unref();
        execResult = {
          success: true,
          verified: true,
          state: "running",
          app: fastPathMatch.appName,
          executable: fastPathMatch.executable,
          message: fastPathMatch.reply,
        };
      } catch (err) {
        execResult = buildToolResult({
          success: false,
          verified: false,
          state: "failed",
          error: {
            code: "EXEC_FAILED",
            reason: err.message,
            recoveryHint: "تأكد من وجود البرنامج أو صحة المسار.",
          },
          message: `تعذر تشغيل ${fastPathMatch.appName}: ${err.message}`,
        });
      }
    }
  } else if (fastPathMatch.type === "folder") {
    toolNameUsed = "fileOperation";
    toolArgsUsed = { action: "open", target: fastPathMatch.path };
    execResult = await getTool("fileOperation").execute(toolArgsUsed);
  } else if (fastPathMatch.type === "url") {
    toolNameUsed = "openBrowserUrl";
    toolArgsUsed = { url: fastPathMatch.url };
    execResult = await getTool("openBrowserUrl").execute(toolArgsUsed);
  } else if (fastPathMatch.type === "shell_open") {
    toolNameUsed = "openApplication";
    toolArgsUsed = { target: fastPathMatch.target };
    if (dryRun) {
      execResult = {
        success: true,
        verified: true,
        state: "opened",
        dryRun: true,
        target: fastPathMatch.target,
        message: `[محاكاة آمنة dryRun]: تم فتح ${fastPathMatch.target}`,
      };
    } else {
      const child = spawn("cmd.exe", ["/c", "start", "", fastPathMatch.target], {
        detached: true,
        stdio: "ignore",
        shell: false,
      });
      child.unref();
      execResult = { success: true, verified: true, state: "opened", target: fastPathMatch.target };
    }
  } else if (fastPathMatch.type === "powershell") {
    toolNameUsed = "runTerminalCommand";
    toolArgsUsed = { command: fastPathMatch.script };
    if (dryRun) {
      execResult = {
        success: true,
        verified: true,
        state: "completed",
        dryRun: true,
        message: `[محاكاة آمنة dryRun]: تم تنفيذ أمر PowerShell السريع`,
      };
    } else {
      const child = spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", fastPathMatch.script], {
        detached: true,
        stdio: "ignore",
        shell: false,
      });
      child.unref();
      execResult = { success: true, verified: true, state: "completed" };
    }
  } else if (fastPathMatch.type === "media_key") {
    toolNameUsed = "controlMediaPlayback";
    toolArgsUsed = { action: fastPathMatch.action, vkCode: fastPathMatch.vkCode };
    if (dryRun) {
      execResult = {
        success: true,
        verified: true,
        state: "completed",
        dryRun: true,
        action: fastPathMatch.action,
        vkCode: fastPathMatch.vkCode,
      };
    } else {
      const psScript = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class K { [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo); }'; [K]::keybd_event(${fastPathMatch.vkCode}, 0, 0, [UIntPtr]::Zero); [K]::keybd_event(${fastPathMatch.vkCode}, 0, 2, [UIntPtr]::Zero);`;
      const child = spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", psScript], {
        detached: true,
        stdio: "ignore",
        shell: false,
      });
      child.unref();
      execResult = { success: true, verified: true, state: "completed", action: fastPathMatch.action };
    }
  } else if (fastPathMatch.type === "clock") {
    toolNameUsed = "localClock";
    toolArgsUsed = {};
    execResult = { success: true, verified: true, state: "completed", time: fastPathMatch.reply };
  } else {
    toolNameUsed = "controlMediaPlayback";
    toolArgsUsed = { action: fastPathMatch.action, repeat: fastPathMatch.repeat };
    execResult = await getTool("controlMediaPlayback").execute(toolArgsUsed);
  }

  const callId = `fast_path_${Date.now()}`;
  const replyText = execResult?.success
    ? fastPathMatch.reply
    : execResult?.message || `تعذر تنفيذ الأمر: ${execResult?.error?.reason || "خطأ غير معروف"}`;

  return {
    text: replyText,
    steps: [],
    toolCalls: [
      {
        type: "tool-call",
        toolCallId: callId,
        toolName: toolNameUsed,
        args: toolArgsUsed,
        input: toolArgsUsed,
      },
    ],
    toolResults: [
      {
        type: "tool-result",
        toolCallId: callId,
        toolName: toolNameUsed,
        args: toolArgsUsed,
        input: toolArgsUsed,
        result: execResult,
        output: execResult,
      },
    ],
    usage: { totalTokens: 0 },
    meta: {
      model: "local-fast-path",
      attempts: 0,
      fastPath: true,
      tokensUsed: 0,
    },
  };
}

/**
 * Universal Tool-Only Agent Execution Function:
 * 1) Checks 0-token Fast Path first.
 * 2) Enforces toolChoice: 'required' on Step 0 with reportUnsupportedTask always available.
 * 3) Uses strict 2-model chain: gemini-3.1-flash-lite -> openai/gpt-oss-120b (fallback ONLY on network/429/503).
 */
export async function runAgent({
  prompt,
  history = [],
  model = null,
  domain = "system_cli",
  tools = aiTools,
  maxSteps = 5,
  dryRun = false,
  system = SYSTEM_PROMPT,
}) {
  // 1. Check 0-token Fast Path first
  const fastPathMatch = matchZeroTokenFastPath(prompt);
  if (fastPathMatch) {
    const fastTools = dryRun ? buildDryRunTools(tools || aiTools) : (tools || aiTools);
    return executeFastPathMatch(fastPathMatch, fastTools, dryRun);
  }

  if (!isAiConfigured()) {
    throw new Error("GOOGLE_GENERATIVE_AI_API_KEY_MISSING");
  }

  // 2. Semantic Router: pass ONLY the Top-3 closest tools + reportUnsupportedTask
  let routedTools = tools || aiTools;
  let routingMeta = { method: "pre-filtered", topToolNames: Object.keys(routedTools) };
  if (Object.keys(routedTools).length > 3) {
    const routed = await routeSemantic(prompt, routedTools, 3);
    if (routed && routed.topToolNames.length > 0) {
      routedTools = routed.tools;
      routingMeta = {
        method: routed.method,
        topToolNames: routed.topToolNames,
        routingLatencyMs: routed.latencyMs,
      };
    }
  }

  const mandatoryTools = withMandatoryTools(routedTools, domain);
  const effectiveTools = dryRun ? buildDryRunTools(mandatoryTools) : mandatoryTools;

  const primaryModel =
    model && model !== "gemma-4-31b-it" ? model : PRIMARY_TOOL_MODEL;
  const skipPrimary =
    domain !== "vision" &&
    primaryModel === PRIMARY_TOOL_MODEL &&
    isPrimaryCircuitOpen();

  const candidateModels =
    domain === "vision"
      ? [primaryModel]
      : skipPrimary
        ? [...FALLBACK_MODELS]
        : [primaryModel, ...FALLBACK_MODELS.filter((m) => m !== primaryModel)];

  const messages = formatMessages(history, prompt);
  const effectiveMaxSteps = domain === "vision" ? 2 : Math.max(2, maxSteps);
  const prepareStep = buildPrepareStep(domain, effectiveTools);

  let result = null;
  let usedModel = primaryModel;
  let attempts = 0;
  let lastError = null;

  for (let i = 0; i < candidateModels.length; i++) {
    const targetModel = candidateModels[i];
    attempts = skipPrimary && targetModel !== PRIMARY_TOOL_MODEL ? 2 : i + 1;
    usedModel = targetModel;
    const timeoutMs =
      domain === "vision" || targetModel !== PRIMARY_TOOL_MODEL
        ? FALLBACK_TIMEOUT_MS
        : PRIMARY_TIMEOUT_MS;
    try {
      result = await generateText({
        model: resolveProviderModel(targetModel),
        system,
        messages,
        tools: effectiveTools,
        maxSteps: effectiveMaxSteps,
        maxRetries: 0,
        stopWhen: buildSmartStopWhen(effectiveMaxSteps),
        ...(prepareStep ? { prepareStep } : {}),
        abortSignal: AbortSignal.timeout(timeoutMs),
      });
      break;
    } catch (err) {
      lastError = err;
      if (isBadRequestError(err)) {
        console.error(`[AI 400 Bad Request on ${targetModel}]:`, err.message || err);
        throw err;
      }
      if (isDemandOrQuotaError(err)) {
        if (targetModel === PRIMARY_TOOL_MODEL) {
          tripPrimaryCircuit(err.message || err.name);
        }
        if (i < candidateModels.length - 1) {
          console.warn(`[Agent] Model ${targetModel} failed (${err.message}). Falling back to ${candidateModels[i + 1]}...`);
          continue;
        }
      }
      if (domain === "vision" && isDemandOrQuotaError(err)) {
        console.warn(`[Agent] Vision outer model ${targetModel} unavailable (${err.message}). Falling back to direct captureAndAnalyzeScreen guard...`);
        break;
      }
      throw err;
    }
  }

  if (!result) {
    if (domain === "vision" && effectiveTools?.captureAndAnalyzeScreen?.execute) {
      const args = { question: String(prompt || "صف ما يظهر على الشاشة الحالية بإيجاز واضح.") };
      const execOut = await effectiveTools.captureAndAnalyzeScreen.execute(args);
      const callId = `vision_guard_${Date.now()}`;
      return {
        text: execOut?.analysis || execOut?.message || "تم التقاط الشاشة وتحليلها.",
        steps: [],
        toolCalls: [
          {
            type: "tool-call",
            toolCallId: callId,
            toolName: "captureAndAnalyzeScreen",
            args,
            input: args,
            enforcedByGuard: true,
          },
        ],
        toolResults: [
          {
            type: "tool-result",
            toolCallId: callId,
            toolName: "captureAndAnalyzeScreen",
            args,
            input: args,
            result: execOut,
            output: execOut,
            enforcedByGuard: true,
          },
        ],
        usage: null,
        meta: {
          model: execOut?.model || primaryModel,
          attempts,
          fastPath: false,
        },
      };
    }
    throw lastError;
  }

  let toolCalls = (
    result.toolCalls && result.toolCalls.length > 0
      ? result.toolCalls
      : (result.steps || []).flatMap((s) => s.toolCalls || [])
  ).map((tc) => ({
    ...tc,
    args: tc.args || tc.input || {},
    input: tc.input || tc.args || {},
  }));

  let toolResults = (
    result.toolResults && result.toolResults.length > 0
      ? result.toolResults
      : (result.steps || []).flatMap((s) => s.toolResults || [])
  ).map((tr) => ({
    ...tr,
    result: tr.result !== undefined ? tr.result : tr.output,
    output: tr.output !== undefined ? tr.output : tr.result,
  }));

  let finalText = result.text || "";

  if (toolCalls.length === 0 && finalText) {
    const recovery = await recoverLeakedJsonTools(finalText, effectiveTools);
    if (recovery.wasRecovered) {
      finalText = recovery.cleanedText;
      toolCalls = recovery.recoveredCalls;
      toolResults = recovery.recoveredResults;
    }
  }

  if (domain === "youtube" && toolCalls.length === 0 && effectiveTools?.playYoutubeVideo?.execute) {
    const sanitizedQuery = String(prompt || "")
      .replace(/^(?:افتح|شغل)(?:\s+(?:لي|لنا))?\s+(?:ال)?يوتيوب\s*(?:على|عن)?\s*/i, "")
      .trim();
    const args = { query: sanitizedQuery || "YouTube" };
    const execOut = await effectiveTools.playYoutubeVideo.execute(args);
    const callId = `yt_guard_${Date.now()}`;
    toolCalls.push({
      type: "tool-call",
      toolCallId: callId,
      toolName: "playYoutubeVideo",
      args,
      input: args,
      enforcedByGuard: true,
    });
    toolResults.push({
      type: "tool-result",
      toolCallId: callId,
      toolName: "playYoutubeVideo",
      args,
      input: args,
      result: execOut,
      output: execOut,
      enforcedByGuard: true,
    });
    finalText = execOut?.message || finalText || "تم فتح يوتيوب في المقدمة يا باشا.";
  }

  if (domain === "vision" && toolCalls.length === 0 && effectiveTools?.captureAndAnalyzeScreen?.execute) {
    const args = { question: String(prompt || "صف ما يظهر على الشاشة الحالية بإيجاز واضح.") };
    const execOut = await effectiveTools.captureAndAnalyzeScreen.execute(args);
    const callId = `vision_guard_${Date.now()}`;
    toolCalls.push({
      type: "tool-call",
      toolCallId: callId,
      toolName: "captureAndAnalyzeScreen",
      args,
      input: args,
      enforcedByGuard: true,
    });
    toolResults.push({
      type: "tool-result",
      toolCallId: callId,
      toolName: "captureAndAnalyzeScreen",
      args,
      input: args,
      result: execOut,
      output: execOut,
      enforcedByGuard: true,
    });
    finalText = execOut?.analysis || execOut?.message || finalText || "تم التقاط الشاشة وتحليلها.";
  }

  if (!finalText && toolResults.length > 0) {
    const allDirectSucceeded =
      toolCalls.length > 0 &&
      toolCalls.every((tc, idx) => {
        if (!DIRECT_ACTION_TOOLS.has(tc.toolName)) return false;
        const out = toolResults[idx]?.result ?? toolResults[idx]?.output;
        return out && out.success !== false && !out.error;
      });

    if (allDirectSucceeded) {
      finalText = formatDirectActionReply(toolCalls, toolResults);
    } else {
      const summaries = toolResults
        .map((tr) => {
          const out = tr.result || tr.output;
          return out?.message || out?.analysis || "";
        })
        .filter(Boolean);
      if (summaries.length > 0) {
        finalText = summaries.join("\n");
      }
    }
  }

  const rawUsage = result.usage || null;
  const step0PromptTokens =
    result.steps?.[0]?.usage?.inputTokens ??
    result.steps?.[0]?.usage?.promptTokens ??
    rawUsage?.promptTokens ??
    rawUsage?.inputTokens ??
    0;
  const normalizedUsage = rawUsage
    ? {
      ...rawUsage,
      step0PromptTokens,
      promptTokens: rawUsage.promptTokens ?? rawUsage.inputTokens ?? 0,
      completionTokens: rawUsage.completionTokens ?? rawUsage.outputTokens ?? 0,
    }
    : null;

  return {
    text: finalText,
    steps: result.steps || [],
    toolCalls,
    toolResults,
    usage: normalizedUsage,
    meta: {
      model: usedModel,
      attempts,
      fastPath: false,
      routingMethod: routingMeta.method,
      topToolNames: routingMeta.topToolNames,
    },
  };
}
