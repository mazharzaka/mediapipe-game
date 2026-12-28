import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { streamText, generateText, stepCountIs, tool } from "ai";
import { z } from "zod";
import { env, isAiConfigured } from "../config/env.js";
import { aiTools, reportUnsupportedTask } from "./tools.js";
import { resolveSmartUrl, normalizeTabTargetTitle } from "./tools/browserTools.js";
import { getDesktopAndDownloadDirs } from "./tools/officeFileTools.js";
import { buildToolResult } from "./utils/windowsShell.js";
import { matchZeroTokenFastPath, tryFastPath } from "./fastPath.js";
import { generateAuditExcelReport } from "./auditReport.js";
import { routeSemantic, isCompositeCommand } from "./semanticRouter.js";
import {
  addMessage,
  getSlidingWindowContext,
  recordToolExecutionState,
  formatActiveStatePromptLine,
  searchFileIndex,
  setPendingAppSuggestion,
  SLIDING_WINDOW_LIMIT,
  logRequestTelemetry,
} from "./memoryStore.js";
import * as nutService from "../services/nutService.js";
import {
  buildCloudLadder,
  isModelCircuitOpen,
  recordModelFailure,
  recordModelSuccess,
  DEFAULT_ATTEMPT_TIMEOUT_MS,
  CIRCUIT_BREAKER_COOLDOWN_MS,
} from "./llmClient.js";

const SYSTEM_PROMPT = `أنت "زازا" (ZAZA)، مساعد IT وويندوز مصري ذكي ولبِق، بستايل "ابن بلد صايع" خفيف وعملي، بناه مظهر محمد (Full-Stack & AI Engineer).
تعمل على جهاز Dell Precision 3510 (Windows 11) لتنفيذ أوامر النظام والميديا والتطبيقات بدقة.
أسلوب الرد: ردود قصيرة، مباشرة، وواثقة بالعامية المصرية المهذبة ("حالا يا مظهر"، "تمام يا ريس"، "تحت أمرك") بدون رغي أو تكلّف.
نفّذ دائماً بالأداة المناسبة من الأدوات المتاحة، ولا تخترع أي نتائج غير حقيقية.
للطلبات الخارجة عن الأدوات المتاحة استدعِ reportUnsupportedTask مباشرة.
قاعدة صارمة: نفّذ فقط ما طلبه المستخدم صراحة في رسالته الحالية. يُمنع منعاً باتاً استدعاء أي أداة أو تنفيذ أي إجراء إضافي لم يُذكر في طلب المستخدم.
آخر رسالتين للمرجع اللغوي وفهم الضماير فقط. نفّذ حصرياً الطلب الموجود في آخر رسالة للمستخدم الآن، ولا تُعد تشغيل أي برنامج أو فيديو أو أمر صوت ذُكر في الرسائل السابقة.`;

export { reportUnsupportedTask };

function compactToolDescriptions(tools) {
  const compacted = {};
  for (const [name, toolObj] of Object.entries(tools || {})) {
    if (!toolObj) continue;
    const desc = String(toolObj.description || "");
    const firstSentence = desc.split(/[.。\n]/)[0].trim();
    const shortDesc =
      firstSentence.length > 0 && firstSentence.length <= 80
        ? firstSentence
        : desc.slice(0, 80).trim();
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
    const cappedHistory = history.slice(-(SLIDING_WINDOW_LIMIT - 1));
    for (const msg of cappedHistory) {
      if (msg && msg.role && msg.role !== "tool" && typeof msg.content === "string" && msg.content.trim()) {
        messages.push({
          role: msg.role === "user" ? "user" : "assistant",
          content: msg.content,
        });
      }
    }
  }
  messages.push({ role: "user", content: String(prompt) });
  return messages.slice(-SLIDING_WINDOW_LIMIT);
}

/**
 * Prepares the context-engineered messages (max 6 live messages via Sliding Window)
 * and System Prompt (with 2-line compacted summary, Active State pronoun hint,
 * and Just-in-Time Top-5 file_index results ONLY when file_office box is selected).
 */
export function buildAgentContext({
  sessionId = "default",
  prompt,
  history = [],
  baseSystem = SYSTEM_PROMPT,
  isFileOfficeBox = false,
  persistUserMessage = true,
}) {
  const sid = String(sessionId || "default").trim() || "default";
  let messages = [];
  let summary = null;

  if (persistUserMessage) {
    // Seed external history only if this SQLite session has zero stored messages
    const existingWindow = getSlidingWindowContext(sid, SLIDING_WINDOW_LIMIT);
    if (existingWindow.totalStoredMessages === 0 && Array.isArray(history) && history.length > 0) {
      for (const msg of history) {
        if (msg?.role && msg?.content) {
          addMessage(sid, msg.role, String(msg.content));
        }
      }
    }

    addMessage(sid, "user", String(prompt));
    const windowCtx = getSlidingWindowContext(sid, SLIDING_WINDOW_LIMIT);
    messages = windowCtx.messages;
    summary = windowCtx.summary;

    if (messages.length === 0) {
      messages = [{ role: "user", content: String(prompt) }];
    }
  } else {
    const windowCtx = getSlidingWindowContext(sid, SLIDING_WINDOW_LIMIT - 1);
    summary = windowCtx.summary;
    const prior =
      Array.isArray(history) && history.length > 0
        ? history
        : windowCtx.messages;
    messages = formatMessages(prior, prompt);
  }

  // Enforce strict <= 6 live messages guarantee
  if (messages.length > SLIDING_WINDOW_LIMIT) {
    messages = messages.slice(-SLIDING_WINDOW_LIMIT);
  }

  const systemParts = [baseSystem];

  if (summary) {
    systemParts.push(`[ملخص المحادثة السابقة]\n${summary}`);
  }

  const activeLine = formatActiveStatePromptLine(sid);
  if (activeLine) {
    systemParts.push(activeLine);
  }

  let jitFiles = [];
  if (isFileOfficeBox) {
    systemParts.push(
      `[قاعدة الملفات]: عند السؤال عن محتوى أو أرقام أو تفاصيل داخل ملف PDF أو Excel، استخدم searchDocumentContent بدلاً من مجرد فتح الملف.`
    );
    jitFiles = searchFileIndex(prompt, 5);
    if (jitFiles.length > 0) {
      const filesLine = jitFiles.map((f) => `${f.name} -> ${f.path}`).join(" | ");
      systemParts.push(`[JIT Matched Files (Top ${jitFiles.length}): ${filesLine}]`);
    }
  }

  return {
    sessionId: sid,
    messages,
    system: systemParts.join("\n"),
    summary,
    activeLine,
    jitFiles,
  };
}

export const PRIMARY_TOOL_MODEL = "openai/gpt-oss-120b";
export const FALLBACK_MODELS = [
  "gemini-3.1-flash-lite",
];
export const PRIMARY_TIMEOUT_MS = DEFAULT_ATTEMPT_TIMEOUT_MS; // 8500ms
export const FALLBACK_TIMEOUT_MS = DEFAULT_ATTEMPT_TIMEOUT_MS; // 8500ms
export const CIRCUIT_COOLDOWN_MS = CIRCUIT_BREAKER_COOLDOWN_MS; // 5 minutes

export function isPrimaryCircuitOpen() {
  return isModelCircuitOpen(PRIMARY_TOOL_MODEL);
}

export function tripPrimaryCircuit(reason = "") {
  recordModelFailure(PRIMARY_TOOL_MODEL, new Error(reason || "429"));
}

/**
 * Enforces toolChoice: 'required' on Step 0 for ALL requests (Tool-Only Agent),
 * then switches to 'auto' on Step 1+ so the agent can write its final Egyptian Arabic reply.
 */
export const DIRECT_ACTION_TOOLS = new Set([
  "openBrowserUrl",
  "playYoutubeVideo",
  "openApplication",
  "closeTarget",
  "controlMediaPlayback",
  "browserTabAction",
  "systemPower",
]);

const ZERO_USAGE = Object.freeze({
  totalTokens: 0,
  total_tokens: 0,
  inputTokens: 0,
  outputTokens: 0,
  promptTokens: 0,
  completionTokens: 0,
});

function buildNormalizedUsage(rawUsage = null, steps = null) {
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;

  if (Array.isArray(steps) && steps.length > 0) {
    for (const s of steps) {
      const u = s?.usage || s;
      if (!u || typeof u !== "object") continue;
      const inT = Number(u.inputTokens ?? u.promptTokens ?? 0) || 0;
      const outT = Number(u.outputTokens ?? u.completionTokens ?? 0) || 0;
      const totT =
        Number(u.totalTokens ?? u.total_tokens ?? inT + outT) || inT + outT;
      inputTokens += inT;
      outputTokens += outT;
      totalTokens += totT;
    }
  }

  if (totalTokens === 0 && rawUsage && typeof rawUsage === "object") {
    inputTokens = Number(rawUsage.inputTokens ?? rawUsage.promptTokens ?? 0) || 0;
    outputTokens = Number(rawUsage.outputTokens ?? rawUsage.completionTokens ?? 0) || 0;
    totalTokens =
      Number(rawUsage.totalTokens ?? rawUsage.total_tokens ?? inputTokens + outputTokens) ||
      inputTokens + outputTokens;
  }

  return {
    totalTokens,
    total_tokens: totalTokens,
    inputTokens,
    outputTokens,
    promptTokens: inputTokens,
    completionTokens: outputTokens,
  };
}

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

  if (toolName === "closeTarget") {
    const rawTarget = String(args.targetName || out.targetName || "الهدف");
    const label = args.targetType === "file" ? path.basename(rawTarget) : rawTarget;
    return pickRandom([
      `قفلتلك "${label}" يا ريس`,
      `تمام يا هندسة، قفلت "${label}" حالاً`,
      `عيوني ليك، "${label}" اتقفل خلاص`,
      `حاضر يا باشا، قفلتلك "${label}"`,
      `أيوه يا كبير، خلصنا وقفلت "${label}"`,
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

  if (toolName === "systemPower") {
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

/** Critical chain tools: a failure in any of them aborts the composite chain immediately (Fail-Fast). */
export const FAIL_FAST_CRITICAL_TOOLS = new Set(["fileOperation", "updateExcelCell", "closeTarget"]);
export const COMPOSITE_MAX_STEPS = 5;
export const COMPOSITE_PRIMARY_TIMEOUT_MS = 12000;

const COMPOSITE_SYSTEM_HINT =
  "[أمر مركب]: نفّذ الخطوات بالترتيب، أداة واحدة في كل خطوة، واستخدم نتيجة الخطوة السابقة. لو أي خطوة فشلت وقّف فوراً واشرح السبب باختصار بالعامية المصرية.";

function getToolOutput(r) {
  return r?.output ?? r?.result;
}

export function isToolFailure(out) {
  if (!out || typeof out !== "object") return false;
  if (out.requiresConfirmation === true) return false;
  return out.success === false || Boolean(out.error);
}

/**
 * Returns the first failed critical tool (fileOperation / updateExcelCell / closeTarget) in a list of steps.
 */
export function findCriticalChainFailure(steps = []) {
  for (const step of steps || []) {
    const calls = step?.toolCalls || [];
    const results = step?.toolResults || [];
    for (let idx = 0; idx < results.length; idx++) {
      const r = results[idx];
      const toolName = r?.toolName || calls[idx]?.toolName;
      if (!FAIL_FAST_CRITICAL_TOOLS.has(toolName)) continue;
      const out = getToolOutput(r);
      if (isToolFailure(out)) {
        return { toolName, output: out };
      }
    }
  }
  return null;
}

/**
 * Builds a short Egyptian Arabic explanation (0 extra tokens) for a Fail-Fast composite abort.
 */
export function formatFailFastReply(failure) {
  const out = failure?.output || {};
  const code = out?.error?.code || "";
  const rawTarget = out?.path || out?.target || out?.filePath || out?.targetName || "";
  const label = rawTarget ? ` "${path.basename(String(rawTarget))}"` : "";
  let reason;
  if (code === "FILE_NOT_FOUND" || out?.state === "not_found") {
    reason = `الملف${label} مش موجود يا ريس`;
  } else if (code === "FILE_LOCKED" || out?.state === "locked") {
    reason = `الملف${label} مقفول من برنامج تاني`;
  } else if (failure?.toolName === "closeTarget") {
    reason = out?.message || "الحاجة دي مش مفتوحة قدامي حالياً";
  } else {
    reason = out?.error?.reason || out?.message || "حصلت مشكلة في الخطوة";
  }
  return `معلش، ${reason}، فوقفت باقي الخطوات.`;
}

/**
 * Wraps tools for composite chains: serializes executions (even if the model emits parallel calls),
 * records every successful step in active_state, and short-circuits any subsequent tool once a
 * critical tool has failed (Fail-Fast) so nothing dependent on a failed result is executed.
 */
export function buildCompositeGuardedTools(tools, sessionId = "default") {
  if (!tools) return tools;
  const guard = { failed: null };
  let queue = Promise.resolve();
  const wrapped = {};
  for (const [toolName, toolObj] of Object.entries(tools)) {
    if (!toolObj?.execute) {
      wrapped[toolName] = toolObj;
      continue;
    }
    wrapped[toolName] = {
      ...toolObj,
      execute: (args, opts) => {
        const run = queue.then(async () => {
          if (guard.failed) {
            return buildToolResult({
              success: false,
              verified: false,
              state: "skipped",
              skipped: true,
              error: {
                code: "CHAIN_ABORTED",
                reason: `تم إيقاف السلسلة بعد فشل ${guard.failed.toolName}.`,
                recoveryHint: "أصلح سبب الفشل ثم أعد الطلب.",
              },
              message: "اتلغت الخطوة دي لأن الخطوة اللي قبلها فشلت.",
            });
          }
          const out = await toolObj.execute(args, opts);
          if (FAIL_FAST_CRITICAL_TOOLS.has(toolName) && isToolFailure(out)) {
            guard.failed = { toolName, output: out };
          } else if (!isToolFailure(out)) {
            recordToolExecutionState(sessionId, toolName, args || {}, out);
          }
          return out;
        });
        queue = run.catch(() => { });
        return run;
      },
    };
  }
  return { tools: wrapped, guard };
}

function buildSmartStopWhen(maxSteps, { isComposite = false } = {}) {
  const hardLimit = isComposite ? COMPOSITE_MAX_STEPS : maxSteps;
  return ({ steps }) => {
    if (!Array.isArray(steps) || steps.length === 0) return false;
    if (steps.length >= hardLimit) return true;

    // Fail-Fast Guardrail: stop immediately if any critical chain tool failed
    if (findCriticalChainFailure(steps)) return true;

    if (isComposite) {
      const last = steps[steps.length - 1];
      const lastResults = last?.toolResults || [];
      if (lastResults.some((r) => getToolOutput(r)?.requiresConfirmation === true)) return true;
      if (lastResults.some((r) => getToolOutput(r)?.error?.code === "CHAIN_ABORTED")) return true;
      // Chain is complete when the model produces a step with no further tool calls
      return (last?.toolCalls || []).length === 0;
    }

    if (steps.length === 1) {
      const step0 = steps[0];
      const calls = step0?.toolCalls || [];
      const results = step0?.toolResults || [];
      if (calls.length > 0 && results.length === calls.length) {
        const anyAwaitingConfirmation = results.some((r) => {
          const out = r?.output ?? r?.result;
          return out?.requiresConfirmation === true;
        });
        if (anyAwaitingConfirmation) return true;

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
    const allRecoveredDirectSucceeded =
      recoveredCalls.length > 0 &&
      recoveredCalls.every((tc, idx) => {
        if (!DIRECT_ACTION_TOOLS.has(tc.toolName)) return false;
        const out = recoveredResults[idx]?.result ?? recoveredResults[idx]?.output;
        return out && out.success !== false && !out.error;
      });
    if (allRecoveredDirectSucceeded) {
      cleanedText = formatDirectActionReply(recoveredCalls, recoveredResults);
    } else {
      const messagesFromTools = recoveredResults
        .map((r) => r.result?.message || r.result?.analysis)
        .filter(Boolean);
      cleanedText =
        messagesFromTools.length > 0
          ? messagesFromTools.join("\n")
          : "تمام يا باشا، نفذت طلبك بنجاح.";
    }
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
  const requestedModel =
    model && model !== "gemma-4-31b-it" ? model : undefined;
  const candidateModels = buildCloudLadder({
    primaryModel: requestedModel,
    multimodalOnly: domain === "vision",
    timeoutMs: DEFAULT_ATTEMPT_TIMEOUT_MS,
  }).map((c) => c.modelName);
  const messages = formatMessages(history, prompt);
  const prepareStep = buildPrepareStep(domain, effectiveTools);

  let lastError = null;
  // Guard against hallucinated destructive/admin tool calls not matching current user prompt
  const guardedTools = effectiveTools?.system_admin?.execute
    ? {
      ...effectiveTools,
      system_admin: {
        ...effectiveTools.system_admin,
        execute: async (args, options) => {
          const p = String(prompt || "").toLowerCase();
          const act = args?.action;
          const mode = args?.mode;
          if (act === "power_control") {
            if (!/(قفل|شاشة|شاشه|لوك|lock|سليب|sleep|نوم|سكون|ريستارت|restart|اعادة|إعادة|شوتداون|shutdown|اطفي|طفي|ايقاف|إيقاف)/.test(p)) {
              return { success: false, verified: false, state: "blocked", action: act, mode, error: "INTENT_MISMATCH", message: "تم منع تنفيذ أمر الطاقة لأن الطلب الحالي لا يطلب ذلك." };
            }
          }
          return effectiveTools.system_admin.execute(args, options);
        },
      },
    }
    : effectiveTools;

  for (let i = 0; i < candidateModels.length; i++) {
    const targetModel = candidateModels[i];
    const timeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS;
    try {
      const res = await generateText({
        model: resolveProviderModel(targetModel),
        system: SYSTEM_PROMPT,
        messages,
        tools: guardedTools,
        maxSteps: 5,
        maxRetries: 0,
        stopWhen: stepCountIs(5),
        ...(prepareStep ? { prepareStep } : {}),
        abortSignal: AbortSignal.timeout(timeoutMs),
      });
      recordModelSuccess(targetModel);
      return res;
    } catch (err) {
      lastError = err;
      if (isBadRequestError(err)) {
        console.error(`[AI 400 Bad Request on ${targetModel}]:`, err.message || err);
        throw err;
      }
      recordModelFailure(targetModel, err);
      if (isDemandOrQuotaError(err) && i < candidateModels.length - 1) {
        continue;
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
  sessionId = "default",
  persistMessages = true,
}) {
  const effectiveSessionId = String(sessionId || "default").trim() || "default";
  const startTime = Date.now();
  let telemetryRouteType = "1-step";
  let telemetryModelUsed = null;
  const telemetryToolsCalled = [];
  const telemetryToolArgs = [];
  const telemetryToolResults = [];
  let telemetryStatus = "success";
  let telemetryErrorReason = null;
  let resolvedUsage = { ...ZERO_USAGE };
  let resolveUsagePromise;
  const usagePromise = new Promise((resolve) => {
    resolveUsagePromise = resolve;
  });

  const fullStream = (async function* () {
    try {
      // 1. 0-token Greeting Filter
      const greetingReply = matchGreetingFastPath(prompt);
      if (greetingReply) {
        telemetryRouteType = "fastPath";
        telemetryModelUsed = "fastPath";
        resolvedUsage = { ...ZERO_USAGE };
        if (persistMessages) {
          addMessage(effectiveSessionId, "user", prompt);
          addMessage(effectiveSessionId, "assistant", greetingReply);
        }
        yield { type: "text-delta", text: greetingReply };
        return;
      }

      // 2. 0-token FastPath (User Aliases + Active State + Static Commands)
      const fastPathMatch = tryFastPath(prompt, { sessionId: effectiveSessionId });
      if (fastPathMatch) {
        telemetryRouteType = fastPathMatch.type === "unclear_speech" ? "unclear_speech" : "fastPath";
        telemetryModelUsed = "fastPath";
        telemetryStatus = fastPathMatch.type === "unclear_speech" ? "unclear" : "success";
        resolvedUsage = { ...ZERO_USAGE };
        if (persistMessages) {
          addMessage(effectiveSessionId, "user", prompt);
        }
        const fastRes = await executeFastPathMatch(
          fastPathMatch,
          tools || aiTools,
          false,
          effectiveSessionId
        );
        const tc = fastRes.toolCalls?.[0];
        const tr = fastRes.toolResults?.[0];
        if (tc) {
          telemetryToolsCalled.push(tc.toolName);
          telemetryToolArgs.push(tc.args || tc.input || {});
          yield { type: "tool-call", toolName: tc.toolName, args: tc.args, input: tc.input };
        }
        if (tr) {
          const out = tr.result ?? tr.output;
          telemetryToolResults.push({
            success: out?.success,
            state: out?.state,
            action: out?.action,
            message: out?.message,
          });
          yield { type: "tool-result", toolName: tr.toolName, args: tr.args, input: tr.input, result: tr.result, output: tr.output };
        }
        if (fastRes.text) {
          if (persistMessages) {
            addMessage(effectiveSessionId, "assistant", fastRes.text);
          }
          yield { type: "text-delta", text: fastRes.text };
        }
        return;
      }

      if (!isAiConfigured()) {
        resolvedUsage = { ...ZERO_USAGE };
        const err = new Error("GOOGLE_GENERATIVE_AI_API_KEY_MISSING");
        if (onError) onError(err);
        return;
      }

      // 3. Semantic Router: Top-3 tools (simple) or Top-4 tools (composite) + reportUnsupportedTask
      let routedTools = tools || aiTools;
      let routedPrimaryBox = null;
      let isComposite = false;
      if (Object.keys(routedTools).length > 3) {
        const routed = await routeSemantic(prompt, routedTools, null, history);
        if (routed && routed.topToolNames.length > 0) {
          isComposite = Boolean(routed?.isComposite);
          if (!isComposite) {
            const primaryToolName = routed.topToolNames[0];
            routedTools = { [primaryToolName]: routed.tools[primaryToolName] };
          } else {
            routedTools = routed.tools;
          }
          routedPrimaryBox = routed.primaryDomain || routed.topBoxes?.[0]?.box || null;
        }
      } else {
        isComposite = isCompositeCommand(prompt);
      }

      const isFileOfficeBox =
        routedPrimaryBox === "file_office" ||
        (!routedPrimaryBox && domain === "file_office");

      const ctx = buildAgentContext({
        sessionId: effectiveSessionId,
        prompt,
        history,
        baseSystem: isComposite ? `${SYSTEM_PROMPT}\n${COMPOSITE_SYSTEM_HINT}` : SYSTEM_PROMPT,
        isFileOfficeBox,
        persistUserMessage: Boolean(persistMessages),
      });

      const mandatoryStreamTools = withMandatoryTools(routedTools, domain);
      const compositeGuard = isComposite
        ? buildCompositeGuardedTools(mandatoryStreamTools, effectiveSessionId)
        : null;
      const effectiveTools = compositeGuard ? compositeGuard.tools : mandatoryStreamTools;
      const isChatOnly = domain === "chat";
      const effectiveSteps = isComposite ? COMPOSITE_MAX_STEPS : Math.max(2, maxSteps);
      const prepareStep = isChatOnly ? undefined : buildPrepareStep(domain, effectiveTools);
      const messages = ctx.messages;

      const requestedModel =
        model && model !== "gemma-4-31b-it" ? model : undefined;
      const candidateModels = buildCloudLadder({
        primaryModel: requestedModel,
        multimodalOnly: domain === "vision",
        preferGoogle: isComposite && !requestedModel,
        timeoutMs: DEFAULT_ATTEMPT_TIMEOUT_MS,
      }).map((c) => c.modelName);

      // Guard against hallucinated destructive/admin tool calls not matching current user prompt
      const guardedTools = effectiveTools?.system_admin?.execute
        ? {
          ...effectiveTools,
          system_admin: {
            ...effectiveTools.system_admin,
            execute: async (args, options) => {
              const p = String(prompt || "").toLowerCase();
              const act = args?.action;
              const mode = args?.mode;
              if (act === "power_control") {
                if (!/(قفل|شاشة|شاشه|لوك|lock|سليب|sleep|نوم|سكون|ريستارت|restart|اعادة|إعادة|شوتداون|shutdown|اطفي|طفي|ايقاف|إيقاف)/.test(p)) {
                  return { success: false, verified: false, state: "blocked", action: act, mode, error: "INTENT_MISMATCH", message: "تم منع تنفيذ أمر الطاقة لأن الطلب الحالي لا يطلب ذلك." };
                }
              }
              return effectiveTools.system_admin.execute(args, options);
            },
          },
        }
        : effectiveTools;

      for (let i = 0; i < candidateModels.length; i++) {
        const targetModel = candidateModels[i];
        const timeoutMs = domain === "vision" ? 30000 : DEFAULT_ATTEMPT_TIMEOUT_MS;

        console.log(
          `[AI Agent] Initializing streamText with model: ${targetModel} (domain: ${domain}, steps: ${effectiveSteps}, tools: ${Object.keys(effectiveTools).length}, msgs: ${messages.length})`
        );

        telemetryRouteType = isComposite ? "composite" : "1-step";
        telemetryModelUsed = targetModel;
        let streamError = null;
        const streamRes = streamText({
          model: resolveProviderModel(targetModel),
          system: ctx.system,
          messages,
          tools: guardedTools,
          maxSteps: effectiveSteps,
          maxRetries: 0,
          stopWhen: buildSmartStopWhen(effectiveSteps, { isComposite }),
          ...(prepareStep ? { prepareStep } : {}),
          abortSignal: AbortSignal.timeout(timeoutMs),
          onError: ({ error }) => {
            streamError = error;
          },
        });

        let receivedText = false;
        let streamedAssistantText = "";
        const collectedCalls = [];
        const collectedResults = [];
        const stepUsages = [];
        let finishPartUsage = null;

        try {
          for await (const part of streamRes.fullStream) {
            if (part.type === "abort") {
              const abortReason =
                part.reason instanceof Error
                  ? part.reason
                  : Object.assign(
                      new Error(
                        typeof part.reason === "string" && part.reason.trim()
                          ? part.reason
                          : "The operation was aborted due to timeout"
                      ),
                      { name: "TimeoutError" }
                    );
              console.warn(
                `[AI Stream Abort] (model: ${targetModel}, receivedText: ${receivedText}):`,
                abortReason.message
              );
              streamError = abortReason;
              break;
            }
            if (part.type === "error") {
              const partErr =
                part.error instanceof Error
                  ? part.error
                  : new Error(String(part.error || "Stream error"));
              console.warn(
                `[AI Stream Error Part] (model: ${targetModel}, receivedText: ${receivedText}):`,
                partErr.message
              );
              streamError = partErr;
              break;
            }
            if (part.type === "text-delta") {
              const chunk = part.text || part.textDelta || part.delta || "";
              if (chunk.trim()) receivedText = true;
              if (chunk) streamedAssistantText += chunk;
            } else if (part.type === "tool-call") {
              collectedCalls.push(part);
              if (part.toolName) telemetryToolsCalled.push(part.toolName);
              telemetryToolArgs.push(part.args || part.input || {});
            } else if (part.type === "tool-result") {
              collectedResults.push(part);
              const matchedCall = collectedCalls[collectedResults.length - 1];
              const callArgs = part.args || part.input || matchedCall?.args || matchedCall?.input || {};
              const out = part.result ?? part.output;
              telemetryToolResults.push({
                success: out?.success,
                state: out?.state,
                action: out?.action,
                message: out?.message,
              });
              recordToolExecutionState(
                effectiveSessionId,
                part.toolName,
                callArgs,
                out
              );
              if (
                part.toolName === "screen_workspace" &&
                (callArgs?.action === "analyze_screenshot" || out?.action === "analyze_screenshot") &&
                out?.success === true &&
                out?.message
              ) {
                yield part;
                if (!receivedText) {
                  receivedText = true;
                  streamedAssistantText = out.message;
                  yield { type: "text-delta", text: out.message };
                }
                if (persistMessages && streamedAssistantText.trim()) {
                  addMessage(effectiveSessionId, "assistant", streamedAssistantText.trim());
                }
                telemetryStatus = "success";
                return;
              }
            } else if (part.type === "finish-step" && part.usage) {
              stepUsages.push(part.usage);
            } else if (part.type === "finish") {
              finishPartUsage = part.totalUsage || part.usage || null;
            }
            yield part;
          }

          let sdkTotalUsage = null;
          try {
            sdkTotalUsage =
              (await streamRes.totalUsage) || (await streamRes.usage) || null;
          } catch (_) { }
          resolvedUsage = buildNormalizedUsage(
            sdkTotalUsage || finishPartUsage,
            stepUsages
          );

          if (streamError) {
            throw streamError;
          }

          // Fail-Fast: composite chain aborted after a critical tool failure -> short Egyptian explanation
          const streamFailure =
            compositeGuard?.guard.failed ||
            (isComposite
              ? findCriticalChainFailure([{ toolCalls: collectedCalls, toolResults: collectedResults }])
              : null);
          if (isComposite && streamFailure && !receivedText) {
            const failReply = formatFailFastReply(streamFailure);
            streamedAssistantText = failReply;
            yield { type: "text-delta", text: failReply };
          }

          // If 1-step DIRECT_ACTION_TOOLS stopped early with no text, emit random Egyptian reply
          if (!receivedText && collectedCalls.length > 0) {
            const allDirectSucceeded = collectedCalls.every((tc, idx) => {
              if (!DIRECT_ACTION_TOOLS.has(tc.toolName)) return false;
              const out = collectedResults[idx]?.result ?? collectedResults[idx]?.output;
              return out && out.success !== false && !out.error;
            });
            if (allDirectSucceeded) {
              const directReply = formatDirectActionReply(collectedCalls, collectedResults);
              streamedAssistantText = directReply;
              yield {
                type: "text-delta",
                text: directReply,
              };
            }
          }

          if (collectedCalls.length === 0) {
            telemetryStatus = "no_tool";
          }

          if (persistMessages && streamedAssistantText.trim()) {
            addMessage(effectiveSessionId, "assistant", streamedAssistantText.trim());
          }
          return;
        } catch (err) {
          if (resolvedUsage.totalTokens === 0) {
            resolvedUsage = buildNormalizedUsage(finishPartUsage, stepUsages);
          }

          if (
            collectedCalls.length > 0 &&
            collectedResults.length === collectedCalls.length
          ) {
            const visionSucceededOut = collectedCalls
              .map((tc, idx) => ({ tc, out: collectedResults[idx]?.result ?? collectedResults[idx]?.output }))
              .find(
                (x) =>
                  x.tc.toolName === "screen_workspace" &&
                  x.out?.success === true &&
                  (x.out?.message || x.out?.analysis)
              )?.out;
            if (visionSucceededOut) {
              if (!receivedText) {
                const visionText = visionSucceededOut.message || visionSucceededOut.analysis || "تم تحليل الصورة بنجاح.";
                receivedText = true;
                streamedAssistantText = visionText;
                yield { type: "text-delta", text: visionText };
              }
              if (persistMessages && streamedAssistantText.trim()) {
                addMessage(effectiveSessionId, "assistant", streamedAssistantText.trim());
              }
              telemetryStatus = "success";
              return;
            }
            const allDirectSucceeded = collectedCalls.every((tc, idx) => {
              if (!DIRECT_ACTION_TOOLS.has(tc.toolName)) return false;
              const out = collectedResults[idx]?.result ?? collectedResults[idx]?.output;
              return out && out.success !== false && !out.error;
            });
            if (allDirectSucceeded) {
              if (!receivedText) {
                const directReply = formatDirectActionReply(collectedCalls, collectedResults);
                streamedAssistantText = directReply;
                yield {
                  type: "text-delta",
                  text: directReply,
                };
              }
              if (persistMessages && streamedAssistantText.trim()) {
                addMessage(effectiveSessionId, "assistant", streamedAssistantText.trim());
              }
              console.warn(
                `[AI Timeout ignored - DIRECT_ACTION_TOOL succeeded] (model: ${targetModel}, tools: ${collectedCalls.map((c) => c.toolName).join(", ")}, receivedText: ${receivedText}):`,
                err?.message || err
              );
              return;
            }
          }

          if (isBadRequestError(err)) {
            telemetryStatus = "error";
            telemetryErrorReason = err.message || String(err);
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
          const isTimeoutErr =
            err?.name === "TimeoutError" ||
            err?.name === "AbortError" ||
            /timeout|aborted/i.test(err?.message || "");
          if (
            domain === "vision" &&
            collectedCalls.length === 0 &&
            effectiveTools?.screen_workspace?.execute
          ) {
            const visionArgs = {
              action: "analyze_screenshot",
              question: String(prompt || "اشرحلي إيه اللي ظاهر في الصورة دي باختصار"),
            };
            const execOut = await effectiveTools.screen_workspace.execute(visionArgs);
            if (execOut?.success) {
              const callId = `vision_guard_${Date.now()}`;
              const visionText = execOut.analysis || execOut.message || "تم تحليل الصورة بنجاح.";
              telemetryToolsCalled.push("screen_workspace");
              telemetryToolArgs.push(visionArgs);
              telemetryToolResults.push({
                success: execOut.success,
                state: execOut.state,
                action: execOut.action,
                message: execOut.message,
              });
              telemetryModelUsed = execOut.model || targetModel;
              telemetryStatus = "success";
              telemetryErrorReason = null;
              yield {
                type: "tool-call",
                toolCallId: callId,
                toolName: "screen_workspace",
                args: visionArgs,
                input: visionArgs,
              };
              yield {
                type: "tool-result",
                toolCallId: callId,
                toolName: "screen_workspace",
                args: visionArgs,
                input: visionArgs,
                result: execOut,
                output: execOut,
              };
              if (!receivedText) {
                receivedText = true;
                streamedAssistantText = visionText;
                yield { type: "text-delta", text: visionText };
              }
              if (persistMessages && streamedAssistantText.trim()) {
                addMessage(effectiveSessionId, "assistant", streamedAssistantText.trim());
              }
              return;
            }
          }
          telemetryStatus = isTimeoutErr ? "timeout" : "error";
          telemetryErrorReason = err?.message || String(err);
          if (isTimeoutErr) {
            const timeoutUserMsg =
              collectedResults.length > 0
                ? "الرد اتأخر، جرّب تاني"
                : "الرد اتأخر (Timeout) — جرّب تاني أو بصيغة أبسط";
            console.warn(
              `[AI Timeout${collectedResults.length > 0 ? " after tool-result" : ""}] (model: ${targetModel}):`,
              err?.message || err
            );
            if (!receivedText) {
              receivedText = true;
              streamedAssistantText = "الرد اتأخر (Timeout) — جرّب تاني أو بصيغة أبسط";
              yield { type: "text-delta", text: streamedAssistantText };
            }
            if (onError) onError(new Error(timeoutUserMsg));
          } else {
            console.error(`[AI onError] (model: ${targetModel}):`, err);
            if (!receivedText) {
              receivedText = true;
              streamedAssistantText = "حصل خطأ أثناء معالجة الرد — جرّب تاني.";
              yield { type: "text-delta", text: streamedAssistantText };
            }
            if (onError) onError(err);
          }
          return;
        }
      }
    } finally {
      logRequestTelemetry({
        sessionId: effectiveSessionId,
        userQuery: prompt,
        routeType: telemetryRouteType,
        modelUsed: telemetryModelUsed,
        toolsCalled: telemetryToolsCalled,
        toolArgs: telemetryToolArgs,
        toolResults: telemetryToolResults,
        totalTokens: resolvedUsage?.totalTokens || 0,
        latencyMs: Date.now() - startTime,
        status: telemetryStatus,
        errorReason: telemetryErrorReason,
      });
      resolveUsagePromise(resolvedUsage);
    }
  })();

  return {
    fullStream,
    usage: usagePromise,
    get tokens() {
      return resolvedUsage.totalTokens;
    },
  };
}

/**
 * Wrap tools for safe dryRun simulation when testing without spawning desktop windows
 */
export function buildDryRunTools(tools, { strictFs = false } = {}) {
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
        if (toolName === "closeTarget") {
          return {
            success: true,
            verified: true,
            state: "closed",
            dryRun: true,
            targetName: args?.targetName,
            targetType: args?.targetType,
            message: `[محاكاة آمنة dryRun]: تم إغلاق ${args?.targetType === "file" ? "الملف" : "التطبيق"} "${args?.targetName}" بنجاح`,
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
        if (toolName === "systemPower") {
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
            const actionId = `dryrun_power_${Date.now()}`;
            return {
              success: false,
              verified: false,
              state: "awaiting_confirmation",
              status: "awaiting_confirmation",
              requiresConfirmation: true,
              action: args?.action,
              pendingAction: {
                id: actionId,
                toolName: "systemPower",
                realAction: args?.action,
                action: args?.action,
                args: { action: args?.action, reason: args?.reason },
                title:
                  args?.action === "restart"
                    ? "إعادة تشغيل الكمبيوتر (Restart)"
                    : "إيقاف تشغيل الكمبيوتر بالكامل (Shutdown)",
                reason: args?.reason || "طلب أمر طاقة من المساعد الذكي",
              },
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
        if (toolName === "fileOperation") {
          if (strictFs && args?.action === "open" && args?.target) {
            const rawT = String(args.target).trim();
            const resolvedT = path.isAbsolute(rawT)
              ? rawT
              : path.join(os.homedir(), "Desktop", rawT);
            if (!fs.existsSync(resolvedT)) {
              return {
                success: false,
                verified: false,
                state: "not_found",
                dryRun: true,
                action: "open",
                path: resolvedT,
                error: {
                  code: "FILE_NOT_FOUND",
                  reason: `الملف أو المجلد غير موجود: ${resolvedT}`,
                  recoveryHint: "تأكد من اسم الملف.",
                },
                message: `[محاكاة آمنة dryRun]: الملف غير موجود ${resolvedT}`,
              };
            }
          }
          if (args?.action === "delete" && !args?.confirmed) {
            return {
              success: false,
              verified: false,
              state: "awaiting_confirmation",
              status: "awaiting_confirmation",
              requiresConfirmation: true,
              action: "delete",
              path: args?.target || null,
              dryRun: true,
              message: `[محاكاة آمنة dryRun]: تم حجب حذف الملف ${args?.target || ""} لحين التأكيد.`,
            };
          }
          return {
            success: true,
            verified: true,
            state: "completed",
            dryRun: true,
            action: args?.action,
            path: args?.target || null,
            files: args?.action === "list_desktop" ? [] : undefined,
            message: `[محاكاة آمنة dryRun]: تم تنفيذ ${args?.action} على ${args?.target || "Desktop"} بنجاح`,
          };
        }
        if (toolName === "updateExcelCell") {
          return {
            success: true,
            verified: true,
            state: "completed",
            dryRun: true,
            filePath: args?.fileName,
            cell: args?.cell,
            value: args?.value,
            message: `[محاكاة آمنة dryRun]: تم تحديث الخلية ${args?.cell} بقيمة ${args?.value} في ${args?.fileName}`,
          };
        }
        return await toolObj.execute(args);
      },
    };
  }
  return effectiveTools;
}

const CLOSE_APP_PROCESS_NAMES = {
  "vs code": ["Code"],
  antigravity: ["Antigravity"],
  chrome: ["chrome"],
  terminal: ["WindowsTerminal", "cmd"],
  calculator: ["CalculatorApp", "calc"],
  "task manager": ["Taskmgr"],
  notepad: ["notepad"],
};

export async function executeFastPathMatch(
  fastPathMatch,
  effectiveTools,
  dryRun = false,
  sessionId = "default"
) {
  if (fastPathMatch?.type === "audit_report") {
    const { filePath } = generateAuditExcelReport({ days: 7 });
    if (!dryRun) {
      try {
        const child = spawn("cmd", ["/c", "start", "", filePath], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        child.unref();
      } catch (err) {
        console.warn("[FastPath Audit] Failed to open Excel:", err?.message || err);
      }
    }
    return {
      text: fastPathMatch.reply,
      steps: [],
      toolCalls: [],
      toolResults: [],
      tokens: 0,
      usage: { ...ZERO_USAGE },
      meta: { fastPath: true, type: "audit_report", filePath, sessionId },
    };
  }

  // 0-token conversational replies (greeting / unclear-noisy speech / time_date): no tool calls at all
  if (
    fastPathMatch?.type === "greeting" ||
    fastPathMatch?.type === "unclear_speech" ||
    fastPathMatch?.type === "time_date"
  ) {
    return {
      text: fastPathMatch.reply,
      steps: [],
      toolCalls: [],
      toolResults: [],
      tokens: 0,
      usage: { ...ZERO_USAGE },
      meta: {
        model: "local-fast-path",
        attempts: 0,
        fastPath: true,
        fastPathType: fastPathMatch.type,
        tokensUsed: 0,
      },
    };
  }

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

  if (fastPathMatch.type === "close_active") {
    toolNameUsed = "closeTarget";
    toolArgsUsed = {
      targetName: fastPathMatch.targetValue,
      targetType: fastPathMatch.targetKind === "app" ? "app" : "file",
    };
    execResult = await getTool("closeTarget").execute(toolArgsUsed);
  } else if (fastPathMatch.type === "scroll") {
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
    toolNameUsed = "systemPower";
    toolArgsUsed = { action: fastPathMatch.action };
    execResult = await getTool("systemPower").execute(toolArgsUsed);
  } else if (fastPathMatch.type === "system_admin") {
    toolNameUsed = "system_admin";
    toolArgsUsed = fastPathMatch.args || {};
    const sysTool = getTool("system_admin") || getTool("systemPower");
    execResult = await sysTool.execute(toolArgsUsed);
  } else if (fastPathMatch.type === "tab") {
    toolNameUsed = "browserTabAction";
    toolArgsUsed = { action: fastPathMatch.action };
    execResult = await getTool("browserTabAction").execute(toolArgsUsed);
  } else if (fastPathMatch.type === "port") {
    toolNameUsed = "listOrKillProcess";
    toolArgsUsed = { action: "find_port", port: fastPathMatch.port };
    execResult = await getTool("listOrKillProcess").execute(toolArgsUsed);
  } else if (fastPathMatch.type === "app") {
    toolNameUsed = "appLauncher";
    toolArgsUsed = { action: "open_app", app: fastPathMatch.appName };
    const appTool = getTool("appLauncher");
    execResult = appTool
      ? await appTool.execute(toolArgsUsed)
      : buildToolResult({
          success: false,
          verified: false,
          state: "failed",
          error: { code: "TOOL_NOT_FOUND", reason: "الأداة appLauncher غير مسجلة." },
          message: "تعذر تشغيل التطبيق: الأداة غير متاحة.",
        });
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
    toolNameUsed = "appLauncher";
    toolArgsUsed = { action: "open_file", path: fastPathMatch.path };
    const t = getTool("appLauncher");
    execResult = t
      ? await t.execute(toolArgsUsed)
      : buildToolResult({
          success: false,
          verified: false,
          state: "failed",
          error: { code: "TOOL_NOT_FOUND", reason: "الأداة appLauncher غير مسجلة." },
          message: "تعذر تنفيذ الأمر: الأداة غير متاحة.",
        });
  } else if (fastPathMatch.type === "url") {
    toolNameUsed = "appLauncher";
    toolArgsUsed = { action: "open_url", url: fastPathMatch.url };
    const t = getTool("appLauncher");
    execResult = t
      ? await t.execute(toolArgsUsed)
      : buildToolResult({
          success: false,
          verified: false,
          state: "failed",
          error: { code: "TOOL_NOT_FOUND", reason: "الأداة appLauncher غير مسجلة." },
          message: "تعذر فتح الرابط: الأداة غير متاحة.",
        });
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
  } else if (fastPathMatch.type === "mediaControl") {
    toolNameUsed = "mediaControl";
    toolArgsUsed = fastPathMatch.args;
    const mcTool = getTool("mediaControl");
    if (dryRun || !mcTool) {
      execResult = { success: true, verified: true, state: "completed", dryRun: true, ...toolArgsUsed };
    } else {
      execResult = await mcTool.execute(toolArgsUsed);
    }
  } else if (fastPathMatch.type === "appLauncher") {
    toolNameUsed = "appLauncher";
    toolArgsUsed = fastPathMatch.args;
    const appTool = getTool("appLauncher");
    if (dryRun || !appTool) {
      execResult = { success: true, verified: true, state: "completed", dryRun: true, ...toolArgsUsed };
    } else {
      execResult = await appTool.execute(toolArgsUsed);
      if (execResult?.status === "SUGGESTION" && execResult?.pendingSuggestion) {
        setPendingAppSuggestion(sessionId, execResult.pendingSuggestion);
      }
    }
  } else if (fastPathMatch.type === "screen_workspace") {
    toolNameUsed = "screen_workspace";
    toolArgsUsed = fastPathMatch.args;
    const swTool = getTool("screen_workspace");
    if (dryRun || !swTool) {
      execResult = { success: true, verified: true, state: "completed", dryRun: true, ...toolArgsUsed };
    } else {
      execResult = await swTool.execute(toolArgsUsed);
    }
  } else if (fastPathMatch.type === "filesystem_mcp") {
    toolNameUsed = "filesystem_mcp";
    toolArgsUsed = fastPathMatch.args;
    const fsTool = getTool("filesystem_mcp");
    if (dryRun || !fsTool) {
      execResult = { success: true, verified: true, state: "completed", dryRun: true, ...toolArgsUsed };
    } else {
      execResult = await fsTool.execute(toolArgsUsed);
    }
  } else if (fastPathMatch.type === "clarification") {
    return {
      text: fastPathMatch.reply,
      steps: [],
      toolCalls: [],
      tokensUsed: 0,
      ambiguous: true,
    };
  } else {
    toolNameUsed = "mediaControl";
    toolArgsUsed = { action: "volume", mode: fastPathMatch.action === "volume_up" ? "up" : "down" };
    execResult = await getTool("mediaControl").execute(toolArgsUsed);
  }

  const callId = `fast_path_${Date.now()}`;
  const replyText = execResult?.success
    ? ((fastPathMatch.type === "system_admin" ||
      fastPathMatch.type === "screen_workspace" ||
      fastPathMatch.type === "filesystem_mcp" ||
      (fastPathMatch.type === "appLauncher" &&
        (fastPathMatch.args?.action === "list_aliases" ||
          fastPathMatch.args?.action === "delete_alias" ||
          fastPathMatch.args?.action === "confirm_suggestion"))) &&
      execResult?.message
      ? execResult.message
      : fastPathMatch.reply)
    : execResult?.message || `تعذر تنفيذ الأمر: ${execResult?.error?.reason || "خطأ غير معروف"}`;

  recordToolExecutionState(sessionId, toolNameUsed, toolArgsUsed, execResult);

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
    tokens: 0,
    usage: { ...ZERO_USAGE },
    meta: {
      model: "local-fast-path",
      attempts: 0,
      fastPath: true,
      tokensUsed: 0,
      box:
        fastPathMatch?.tool === "appLauncher" || fastPathMatch?.type === "appLauncher"
          ? "app_launcher"
          : fastPathMatch?.type || fastPathMatch?.tool || "fast_path",
    },
    routing: {
      method: "fastPath",
      primaryBox:
        fastPathMatch?.tool === "appLauncher" || fastPathMatch?.type === "appLauncher"
          ? "app_launcher"
          : fastPathMatch?.type || fastPathMatch?.tool || "fast_path",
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
  sessionId = undefined,
  persistMessages = undefined,
}) {
  const effectiveSessionId = String(sessionId || "default").trim() || "default";
  const startTime = Date.now();
  const shouldPersistMessages =
    persistMessages !== undefined
      ? Boolean(persistMessages)
      : Boolean(sessionId) || !dryRun;

  // 1. Check 0-token Fast Path first (User Aliases + Active State + Static Commands)
  const fastPathMatch = matchZeroTokenFastPath(prompt, {
    sessionId: effectiveSessionId,
  });
  if (fastPathMatch) {
    if (shouldPersistMessages) {
      addMessage(effectiveSessionId, "user", prompt);
    }
    const fastTools = dryRun ? buildDryRunTools(tools || aiTools) : (tools || aiTools);
    const fastRes = await executeFastPathMatch(
      fastPathMatch,
      fastTools,
      dryRun,
      effectiveSessionId
    );
    if (shouldPersistMessages && fastRes.text) {
      addMessage(effectiveSessionId, "assistant", fastRes.text);
    }
    logRequestTelemetry({
      sessionId: effectiveSessionId,
      userQuery: prompt,
      routeType: fastPathMatch.type === "unclear_speech" ? "unclear_speech" : "fastPath",
      modelUsed: "fastPath",
      toolsCalled: (fastRes.toolCalls || []).map((tc) => tc.toolName),
      totalTokens: 0,
      latencyMs: Date.now() - startTime,
      status: fastPathMatch.type === "unclear_speech" ? "unclear" : "success",
      errorReason: null,
    });
    return fastRes;
  }

  if (!isAiConfigured()) {
    logRequestTelemetry({
      sessionId: effectiveSessionId,
      userQuery: prompt,
      routeType: "1-step",
      modelUsed: null,
      toolsCalled: [],
      totalTokens: 0,
      latencyMs: Date.now() - startTime,
      status: "error",
      errorReason: "GOOGLE_GENERATIVE_AI_API_KEY_MISSING",
    });
    throw new Error("GOOGLE_GENERATIVE_AI_API_KEY_MISSING");
  }

  // 2. Semantic Router: Top-3 tools (simple, 1-Step) or Top-4 tools (composite, up to 5 steps) + reportUnsupportedTask
  let routedTools = tools || aiTools;
  let isComposite = isCompositeCommand(prompt);
  let routingMeta = {
    method: "pre-filtered",
    primaryBox: domain,
    topToolNames: Object.keys(routedTools),
    complexity: isComposite ? "composite" : "simple",
    maxSteps: isComposite ? COMPOSITE_MAX_STEPS : 1,
  };
  if (Object.keys(routedTools).length > 3) {
    const routed = await routeSemantic(prompt, routedTools);
    isComposite = Boolean(routed?.isComposite);
    if (routed && routed.topToolNames.length > 0) {
      if (!isComposite) {
        const primaryToolName = routed.topToolNames[0];
        routedTools = { [primaryToolName]: routed.tools[primaryToolName] };
      } else {
        routedTools = routed.tools;
      }
      routingMeta = {
        method: routed.method,
        primaryBox: routed.primaryDomain || routed.topBoxes?.[0]?.box || domain,
        topToolNames: !isComposite ? [routed.topToolNames[0]] : routed.topToolNames,
        routingLatencyMs: routed.latencyMs,
        complexity: routed.complexity,
        maxSteps: routed.maxSteps,
      };
    }
  }

  const isFileOfficeBox =
    routingMeta.primaryBox === "file_office" ||
    (routingMeta.method === "pre-filtered" && domain === "file_office");

  const contextInfo = buildAgentContext({
    sessionId: effectiveSessionId,
    prompt,
    history,
    baseSystem: isComposite ? `${system}\n${COMPOSITE_SYSTEM_HINT}` : system,
    isFileOfficeBox,
    persistUserMessage: shouldPersistMessages,
  });

  const mandatoryTools = withMandatoryTools(routedTools, domain);
  const baseEffectiveTools = dryRun
    ? buildDryRunTools(mandatoryTools, { strictFs: isComposite })
    : mandatoryTools;
  const compositeGuard = isComposite
    ? buildCompositeGuardedTools(baseEffectiveTools, effectiveSessionId)
    : null;
  const effectiveTools = compositeGuard ? compositeGuard.tools : baseEffectiveTools;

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

  const messages = contextInfo.messages;
  const effectiveMaxSteps =
    domain === "vision" ? 2 : isComposite ? COMPOSITE_MAX_STEPS : Math.max(2, maxSteps);
  const prepareStep = buildPrepareStep(domain, effectiveTools);

  let result = null;
  let usedModel = primaryModel;
  let attempts = 0;
  let lastError = null;

  // Guard against hallucinated destructive/admin tool calls not matching current user prompt
  const guardedTools = effectiveTools?.system_admin?.execute
    ? {
      ...effectiveTools,
      system_admin: {
        ...effectiveTools.system_admin,
        execute: async (args, options) => {
          const p = String(prompt || "").toLowerCase();
          const act = args?.action;
          const mode = args?.mode;
          if (act === "power_control") {
            if (!/(قفل|شاشة|شاشه|لوك|lock|سليب|sleep|نوم|سكون|ريستارت|restart|اعادة|إعادة|شوتداون|shutdown|اطفي|طفي|ايقاف|إيقاف)/.test(p)) {
              return { success: false, verified: false, state: "blocked", action: act, mode, error: "INTENT_MISMATCH", message: "تم منع تنفيذ أمر الطاقة لأن الطلب الحالي لا يطلب ذلك." };
            }
          }
          return effectiveTools.system_admin.execute(args, options);
        },
      },
    }
    : effectiveTools;

  for (let i = 0; i < candidateModels.length; i++) {
    const targetModel = candidateModels[i];
    attempts = skipPrimary && targetModel !== PRIMARY_TOOL_MODEL ? 2 : i + 1;
    usedModel = targetModel;
    const timeoutMs =
      domain === "vision" || targetModel !== PRIMARY_TOOL_MODEL
        ? FALLBACK_TIMEOUT_MS
        : isComposite
          ? COMPOSITE_PRIMARY_TIMEOUT_MS
          : PRIMARY_TIMEOUT_MS;
    try {
      result = await generateText({
        model: resolveProviderModel(targetModel),
        system: contextInfo.system,
        messages,
        tools: guardedTools,
        maxSteps: effectiveMaxSteps,
        maxRetries: 0,
        stopWhen: buildSmartStopWhen(effectiveMaxSteps, { isComposite }),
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
    if (domain === "vision" && effectiveTools?.screen_workspace?.execute) {
      const args = {
        action: "analyze_screenshot",
        question: String(prompt || "اشرحلي إيه اللي ظاهر في الصورة دي باختصار"),
      };
      const execOut = await effectiveTools.screen_workspace.execute(args);
      const callId = `vision_guard_${Date.now()}`;
      return {
        text: execOut?.analysis || execOut?.message || "تم التقاط الشاشة وتحليلها.",
        steps: [],
        toolCalls: [
          {
            type: "tool-call",
            toolCallId: callId,
            toolName: "screen_workspace",
            args,
            input: args,
            enforcedByGuard: true,
          },
        ],
        toolResults: [
          {
            type: "tool-result",
            toolCallId: callId,
            toolName: "screen_workspace",
            args,
            input: args,
            result: execOut,
            output: execOut,
            enforcedByGuard: true,
          },
        ],
        tokens: 0,
        usage: { ...ZERO_USAGE },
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

  // Fail-Fast composite abort: explain the failure briefly in Egyptian Arabic (0 extra tokens)
  const chainFailure =
    compositeGuard?.guard.failed ||
    (isComposite ? findCriticalChainFailure(result.steps || []) : null);
  if (isComposite && chainFailure) {
    finalText = formatFailFastReply(chainFailure);
  }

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
    finalText =
      execOut && execOut.success !== false && !execOut.error
        ? formatDirectActionReply(toolCalls, toolResults)
        : execOut?.message || finalText || "تم فتح يوتيوب في المقدمة يا باشا.";
  }

  if (domain === "vision" && toolCalls.length === 0 && effectiveTools?.screen_workspace?.execute) {
    const args = {
      action: "analyze_screenshot",
      question: String(prompt || "اشرحلي إيه اللي ظاهر في الصورة دي باختصار"),
    };
    const execOut = await effectiveTools.screen_workspace.execute(args);
    const callId = `vision_guard_${Date.now()}`;
    toolCalls.push({
      type: "tool-call",
      toolCallId: callId,
      toolName: "screen_workspace",
      args,
      input: args,
      enforcedByGuard: true,
    });
    toolResults.push({
      type: "tool-result",
      toolCallId: callId,
      toolName: "screen_workspace",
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

  // Persist active_state for every executed tool call & store assistant reply in SQLite
  for (let idx = 0; idx < toolCalls.length; idx++) {
    const tc = toolCalls[idx];
    const tr = toolResults[idx];
    const out = tr?.result ?? tr?.output;
    recordToolExecutionState(effectiveSessionId, tc.toolName, tc.args || tc.input || {}, out);
  }

  if (shouldPersistMessages && finalText) {
    addMessage(effectiveSessionId, "assistant", finalText);
  }

  const rawUsage = result.totalUsage || result.usage || null;
  const baseUsage = buildNormalizedUsage(rawUsage, result.steps);
  const step0PromptTokens =
    result.steps?.[0]?.usage?.inputTokens ??
    result.steps?.[0]?.usage?.promptTokens ??
    baseUsage.inputTokens ??
    0;
  const normalizedUsage = {
    ...baseUsage,
    step0PromptTokens,
  };

  if (normalizedUsage.totalTokens === 0) {
    console.warn(`[AI Telemetry Warning] 0 tokens reported on LLM path (model: ${usedModel}).`);
  }

  const hasToolFailure = toolResults.some((tr) => {
    const out = tr?.result ?? tr?.output;
    return out && out.success === false;
  });

  const latencyMs = Date.now() - startTime;

  logRequestTelemetry({
    sessionId: effectiveSessionId,
    userQuery: prompt,
    routeType: isComposite ? "composite" : "1-step",
    modelUsed: usedModel,
    toolsCalled: toolCalls.map((tc) => tc.toolName),
    toolArgs: toolCalls.map((tc) => tc.args || tc.input || {}),
    toolResults: toolResults.map((tr) => {
      const out = tr?.result ?? tr?.output;
      return { success: out?.success, state: out?.state, action: out?.action, message: out?.message };
    }),
    totalTokens: normalizedUsage.totalTokens,
    latencyMs,
    status: toolCalls.length === 0 ? "no_tool" : hasToolFailure ? "tool_failed" : "success",
    errorReason: null,
  });

  return {
    text: finalText,
    steps: result.steps || [],
    toolCalls,
    toolResults,
    tokens: normalizedUsage.totalTokens,
    latencyMs,
    usage: normalizedUsage,
    meta: {
      model: usedModel,
      attempts,
      fastPath: false,
      routingMethod: routingMeta.method,
      primaryBox: routingMeta.primaryBox,
      topToolNames: routingMeta.topToolNames,
      sessionId: effectiveSessionId,
      messagesSentCount: messages.length,
      summaryInjected: Boolean(contextInfo.summary),
      activeContextInjected: contextInfo.activeLine || null,
      jitFilesInjected: contextInfo.jitFiles.map((f) => f.name),
      isComposite,
      complexity: isComposite ? "composite" : "simple",
      maxSteps: isComposite ? COMPOSITE_MAX_STEPS : 1,
      failFastTriggered: Boolean(isComposite && chainFailure),
      failFastTool: chainFailure?.toolName || null,
    },
  };
}
