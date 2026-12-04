import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { streamText, generateText, stepCountIs, tool } from "ai";
import { z } from "zod";
import { env, isAiConfigured } from "../config/env.js";
import { aiTools } from "./tools.js";
import { resolveSmartUrl, normalizeTabTargetTitle } from "./tools/browserTools.js";
import { buildToolResult } from "./utils/windowsShell.js";
import { matchZeroTokenFastPath } from "./fastPath.js";
import * as nutService from "../services/nutService.js";

const SYSTEM_PROMPT = `أنت "ظاظا (ZAZA)"، مساعد التحكم الذكي بالكمبيوتر (Tool-Only Agent).

الصناديق الـ 6 المتاحة فقط:
1. browser (openBrowserUrl, browserTabAction)
2. youtube (playYoutubeVideo, controlMediaPlayback)
3. system_cli (openApplication, runTerminalCommand, listOrKillProcess, getSystemStatus)
4. file_office (updateExcelCell, fileOperation)
5. power (controlPower)
6. vision (captureAndAnalyzeScreen, controlMagnifier)

القواعد الصارمة:
1. تحدث بالعامية المصرية الودودة والمختصرة جداً (من 5 إلى 10 كلمات فقط، بدون فصحى وبدون إيموجي نهائياً).
2. يجب دائماً استدعاء أداة تنفيذ حقيقية عبر Tool Calling الأصلي، وإذا كان الطلب خارج الصناديق الـ 6 المتاحة استدعِ أداة reportUnsupportedTask فوراً.
3. ممنوع الإجابة من الذاكرة بدون أداة، وممنوع طباعة كود JSON خام في الرد، وممنوع الادعاء بالتنفيذ بدون أداة.
4. عند فشل أداة (verified: false)، اذكر السبب باختصار من error.reason واقترح الحل من error.recoveryHint.`;

export const reportUnsupportedTask = tool({
  description:
    "استدعِ هذه الأداة فوراً إذا طلب المستخدم إجراءً خارج الصناديق الـ 6 المتاحة (مثل فحص توكنز Antigravity، برمجة لعبة، أو سؤال معلوماتي عام).",
  inputSchema: z.object({
    requestedAction: z.string().describe("الإجراء أو الطلب الذي طلبه المستخدم"),
    reason: z.string().describe("سبب عدم توفر أداة لتنفيذ هذا الطلب ضمن الصناديق الـ 6"),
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

function withMandatoryTools(tools, domain = null) {
  const base = tools && Object.keys(tools).length > 0 ? { ...tools } : { ...aiTools };
  if (domain === "system_cli" && !base.getSystemStatus && aiTools.getSystemStatus) {
    base.getSystemStatus = aiTools.getSystemStatus;
  }
  if (!base.reportUnsupportedTask) {
    base.reportUnsupportedTask = reportUnsupportedTask;
  }
  return base;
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

/**
 * Enforces toolChoice: 'required' on Step 0 for ALL requests (Tool-Only Agent),
 * then switches to 'auto' on Step 1+ so the agent can write its final Egyptian Arabic reply.
 */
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
  const candidateModels = [
    primaryModel,
    ...FALLBACK_MODELS.filter((m) => m !== primaryModel),
  ];
  const messages = formatMessages(history, prompt);
  const prepareStep = buildPrepareStep(domain, effectiveTools);

  let lastError = null;
  for (let i = 0; i < candidateModels.length; i++) {
    const targetModel = candidateModels[i];
    try {
      return await generateText({
        model: resolveProviderModel(targetModel),
        system: SYSTEM_PROMPT,
        messages,
        tools: effectiveTools,
        maxSteps: 5,
        stopWhen: stepCountIs(5),
        ...(prepareStep ? { prepareStep } : {}),
        abortSignal: AbortSignal.timeout(30000),
      });
    } catch (err) {
      lastError = err;
      if (isBadRequestError(err)) {
        console.error(`[AI 400 Bad Request on ${targetModel}]:`, err.message || err);
        throw err;
      }
      if (isDemandOrQuotaError(err) && i < candidateModels.length - 1) {
        continue;
      }
      throw err;
    }
  }

  throw lastError;
}

/**
 * Initializes and returns a streamText execution (Tool-Only, never empty tools)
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
  if (!isAiConfigured()) {
    throw new Error("GOOGLE_GENERATIVE_AI_API_KEY_MISSING");
  }

  const effectiveTools = withMandatoryTools(tools);
  const targetModel =
    model && model !== "gemma-4-31b-it" ? model : PRIMARY_TOOL_MODEL;
  const effectiveSteps = Math.max(2, maxSteps);
  const prepareStep = buildPrepareStep(domain, effectiveTools);

  console.log(
    `[AI Agent] Initializing streamText with model: ${targetModel} (domain: ${domain}, steps: ${effectiveSteps})`
  );

  const messages = formatMessages(history, prompt);

  return streamText({
    model: resolveProviderModel(targetModel),
    system: SYSTEM_PROMPT,
    messages,
    tools: effectiveTools,
    maxSteps: effectiveSteps,
    stopWhen: stepCountIs(effectiveSteps),
    ...(prepareStep ? { prepareStep } : {}),
    abortSignal: AbortSignal.timeout(30000),
    onError: ({ error }) => {
      if (isBadRequestError(error)) {
        console.error(`[AI 400 Bad Request on ${targetModel}]:`, error);
      } else {
        console.error(`[AI onError] (model: ${targetModel}):`, error);
      }
      if (onError && typeof onError === "function") {
        onError(error);
      }
    },
  });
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

async function executeFastPathMatch(fastPathMatch, effectiveTools) {
  let execResult;
  let toolNameUsed;
  let toolArgsUsed;

  if (fastPathMatch.type === "scroll") {
    await nutService.scroll(fastPathMatch.direction, fastPathMatch.amount || 5);
    execResult = {
      success: true,
      verified: true,
      state: "completed",
      direction: fastPathMatch.direction,
      amount: fastPathMatch.amount || 5,
    };
    toolNameUsed = "localScroll";
    toolArgsUsed = { direction: fastPathMatch.direction, amount: fastPathMatch.amount || 5 };
  } else if (fastPathMatch.type === "power") {
    toolNameUsed = "controlPower";
    toolArgsUsed = { action: fastPathMatch.action };
    execResult = await effectiveTools.controlPower.execute(toolArgsUsed);
  } else if (fastPathMatch.type === "tab") {
    toolNameUsed = "browserTabAction";
    toolArgsUsed = { action: fastPathMatch.action };
    execResult = await effectiveTools.browserTabAction.execute(toolArgsUsed);
  } else if (fastPathMatch.type === "port") {
    toolNameUsed = "listOrKillProcess";
    toolArgsUsed = { action: "find_port", port: fastPathMatch.port };
    execResult = await effectiveTools.listOrKillProcess.execute(toolArgsUsed);
  } else if (fastPathMatch.type === "app") {
    toolNameUsed = "openApplication";
    toolArgsUsed = { app: fastPathMatch.appName };
    execResult = await effectiveTools.openApplication.execute(toolArgsUsed);
  } else if (fastPathMatch.type === "folder") {
    toolNameUsed = "fileOperation";
    toolArgsUsed = { action: "open", target: fastPathMatch.path };
    execResult = await effectiveTools.fileOperation.execute(toolArgsUsed);
  } else if (fastPathMatch.type === "url") {
    toolNameUsed = "openBrowserUrl";
    toolArgsUsed = { url: fastPathMatch.url };
    execResult = await effectiveTools.openBrowserUrl.execute(toolArgsUsed);
  } else {
    toolNameUsed = "controlMediaPlayback";
    toolArgsUsed = { action: fastPathMatch.action, repeat: fastPathMatch.repeat };
    execResult = await effectiveTools.controlMediaPlayback.execute(toolArgsUsed);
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
  const mandatoryTools = withMandatoryTools(tools, domain);
  const effectiveTools = dryRun ? buildDryRunTools(mandatoryTools) : mandatoryTools;

  // 1. Check 0-token Fast Path first
  const fastPathMatch = matchZeroTokenFastPath(prompt);
  if (fastPathMatch) {
    return executeFastPathMatch(fastPathMatch, effectiveTools);
  }

  if (!isAiConfigured()) {
    throw new Error("GOOGLE_GENERATIVE_AI_API_KEY_MISSING");
  }

  const primaryModel =
    model && model !== "gemma-4-31b-it" ? model : PRIMARY_TOOL_MODEL;
  const candidateModels =
    domain === "vision"
      ? [primaryModel]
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
    attempts = i + 1;
    usedModel = targetModel;
    try {
      result = await generateText({
        model: resolveProviderModel(targetModel),
        system,
        messages,
        tools: effectiveTools,
        maxSteps: effectiveMaxSteps,
        maxRetries: 0,
        stopWhen: stepCountIs(effectiveMaxSteps),
        ...(prepareStep ? { prepareStep } : {}),
        abortSignal: AbortSignal.timeout(25000),
      });
      break;
    } catch (err) {
      lastError = err;
      if (isBadRequestError(err)) {
        console.error(`[AI 400 Bad Request on ${targetModel}]:`, err.message || err);
        throw err;
      }
      if (isDemandOrQuotaError(err) && i < candidateModels.length - 1) {
        console.warn(`[Agent] Model ${targetModel} failed (${err.message}). Falling back to ${candidateModels[i + 1]}...`);
        continue;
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

  return {
    text: finalText,
    steps: result.steps || [],
    toolCalls,
    toolResults,
    usage: result.usage || null,
    meta: {
      model: usedModel,
      attempts,
      fastPath: false,
    },
  };
}
