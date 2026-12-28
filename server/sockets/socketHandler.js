import crypto from "crypto";
import * as nutService from "../services/nutService.js";
import * as systemService from "../services/systemService.js";
import {
  streamAiResponse,
  classifyAiError,
  isDemandOrQuotaError,
  FALLBACK_MODELS,
  recoverLeakedJsonTools,
  DIRECT_ACTION_TOOLS,
  formatDirectActionReply,
  executeFastPathMatch,
} from "../ai/agent.js";
import { addMessage, recordToolExecutionState } from "../ai/memoryStore.js";
import { isAiConfigured, env } from "../config/env.js";
import { getQuotaStats } from "../ai/llmClient.js";
import { routeCommand, filterToolsByDomain } from "../ai/router.js";
import { aiTools } from "../ai/tools.js";
import { setScreenSocketEmitter } from "../ai/tools/screenWorkspaceTool.js";
import { controlMediaPlayback } from "../ai/tools/youtubeTools.js";
import { matchZeroTokenFastPath } from "../ai/fastPath.js";
import { synthesizeEgyptianSpeech } from "../ai/ttsService.js";
import { getForegroundWindowInfo } from "../ai/utils/windowsShell.js";

export { matchZeroTokenFastPath };

// Keep track of pending confirmation actions per socket
const pendingActionsMap = new Map();

function buildUsagePayload(usageObj = null) {
  const inputTokens = Number(usageObj?.inputTokens ?? usageObj?.promptTokens ?? 0) || 0;
  const outputTokens = Number(usageObj?.outputTokens ?? usageObj?.completionTokens ?? 0) || 0;
  const totalTokens =
    Number(usageObj?.totalTokens ?? usageObj?.total_tokens ?? inputTokens + outputTokens) ||
    inputTokens + outputTokens;

  return {
    tokens: totalTokens,
    usage: {
      totalTokens,
      total_tokens: totalTokens,
      inputTokens,
      outputTokens,
    },
  };
}

function makeZeroUsagePayload() {
  return buildUsagePayload(null);
}

function resolveDirectActionReply(executedTools = []) {
  if (!Array.isArray(executedTools) || executedTools.length === 0) return null;
  const allDirectSucceeded = executedTools.every((t) => {
    if (!DIRECT_ACTION_TOOLS.has(t.name)) return false;
    const out = t.result;
    return out && out.success !== false && !out.error;
  });
  if (!allDirectSucceeded) return null;
  return formatDirectActionReply(
    executedTools.map((t) => ({ toolName: t.name, args: t.args || {} })),
    executedTools.map((t) => ({ result: t.result }))
  );
}

export function setupSocketHandler(io) {
  setScreenSocketEmitter((payload) => {
    io.emit("zaza:screenshot", payload);
  });

  io.on("connection", (socket) => {
    console.log(`[Socket] Client connected: ${socket.id}`);

    // Broadcast current AI quota status to newly connected client
    socket.emit("ai_quota_status", {
      type: "ai_quota_init",
      quotaStats: getQuotaStats(),
      timestamp: Date.now(),
    });

    // --- 1. Face Tracking Events ---
    socket.on("assistiveMove", async ({ x, y }) => {
      await nutService.moveToNormalized(x, y);
    });

    socket.on("mouse_click", async ({ button }) => {
      if (button === "right") {
        await nutService.rightClick();
      } else {
        await nutService.leftClick();
      }
    });

    socket.on("mouse_double_click", async () => {
      await nutService.doubleClick();
    });

    socket.on("mouse_scroll", async ({ direction, amount, dy }) => {
      if (typeof dy === "number") {
        await nutService.scrollDelta(dy);
      } else if (direction) {
        await nutService.scroll(direction, amount || 2);
      }
    });

    // --- 2. Touchpad Events (Multi-Monitor Unbounded & Coalesced) ---
    socket.on("touchpad_start", async () => {
      await nutService.syncTouchpadStart();
    });

    socket.on("touchpad_move", async ({ dx, dy }) => {
      await nutService.moveDelta(dx, dy);
    });

    socket.on("touchpad_scroll", async ({ dy, speedMultiplier }) => {
      await nutService.scrollDelta(dy, speedMultiplier);
    });

    socket.on("close_tab", async () => {
      try {
        const result = await nutService.closeTab();
        socket.emit("remote_feedback", { success: true, message: result.message });
      } catch (err) {
        socket.emit("remote_feedback", { success: false, error: err.message });
      }
    });

    socket.on("touchpad_click", async ({ button }) => {
      if (button === "right") {
        await nutService.rightClick();
      } else {
        await nutService.leftClick();
      }
    });

    socket.on("toggle_big_cursor", async ({ enable }) => {
      try {
        const result = await systemService.toggleBigCursor(enable);
        io.emit("big_cursor_status", { enabled: result.enabled, size: result.size, success: true });
        socket.emit("remote_feedback", { success: true, message: result.message });
      } catch (err) {
        socket.emit("remote_feedback", { success: false, error: err.message });
      }
    });

    // --- 3. Remote & YouTube & Boxing Game Events ---
    socket.on("handMove", ({ x, y, isPunching }) => {
      socket.broadcast.emit("updateGloves", { x, y, isPunching: !!isPunching });
    });

    socket.on("remote_media", async ({ action }) => {
      try {
        const result = await nutService.mediaControl(action);
        socket.emit("remote_feedback", { success: true, action, result });
      } catch (err) {
        socket.emit("remote_feedback", { success: false, error: err.message });
      }
    });

    socket.on("youtube_control", async ({ action }) => {
      try {
        const result = await nutService.youtubeControl(action);
        socket.emit("remote_feedback", { success: true, action, result });
      } catch (err) {
        socket.emit("remote_feedback", { success: false, error: err.message });
      }
    });

    socket.on("system_control", async ({ action }) => {
      try {
        let result;
        if (action === "zoom_in") {
          result = await nutService.zoomIn();
        } else if (action === "zoom_out") {
          result = await nutService.zoomOut();
        } else if (action === "zoom_reset") {
          result = await nutService.zoomReset();
        } else if (action === "switch_window" || action === "alt_tab") {
          result = await nutService.switchWindow();
        } else if (action === "backspace") {
          result = await nutService.backspace();
        } else if (action === "enter") {
          result = await nutService.pressEnterKey();
        } else if (action === "browser_back") {
          result = await nutService.browserBack();
        } else if (action === "browser_forward") {
          result = await nutService.browserForward();
        } else if (action === "lock" || action === "sleep") {
          result = await systemService.executePowerAction(action);
        } else {
          throw new Error(`أمر نظام غير معروف: ${action}`);
        }
        socket.emit("remote_feedback", { success: true, action, message: result.message });
      } catch (err) {
        socket.emit("remote_feedback", { success: false, error: err.message });
      }
    });

    socket.on("type_text", async ({ text, pressEnter }) => {
      try {
        const result = await nutService.typeText(text, pressEnter);
        socket.emit("remote_feedback", { success: true, message: result.message });
      } catch (err) {
        socket.emit("remote_feedback", { success: false, error: err.message });
      }
    });

    // Real-time Live Typing per-keystroke event
    socket.on("live_type", async (payload) => {
      try {
        await nutService.queueLiveType(payload);
      } catch (err) {
        console.error("[socketHandler] live_type error:", err.message);
      }
    });

    // --- Clipboard Synchronization (UTF-8 Arabic / English) ---
    socket.on("clipboard_get", async (ack) => {
      try {
        const result = await nutService.getClipboard();
        if (typeof ack === "function") ack(result);
        socket.emit("clipboard_content", result);
      } catch (err) {
        if (typeof ack === "function") ack({ success: false, error: err.message });
        socket.emit("clipboard_content", { success: false, error: err.message });
      }
    });

    socket.on("clipboard_set", async ({ text }, ack) => {
      try {
        const result = await nutService.setClipboard(text);
        if (typeof ack === "function") ack(result);
        socket.emit("remote_feedback", { success: true, message: '✓ تم نسخ النص إلى كليبورد الكمبيوتر' });
      } catch (err) {
        if (typeof ack === "function") ack({ success: false, error: err.message });
        socket.emit("remote_feedback", { success: false, error: err.message });
      }
    });

    // --- Power Actions (Lock & Sleep) ---
    socket.on("power_action", async ({ action }, ack) => {
      try {
        const result = await systemService.executePowerAction(action);
        if (typeof ack === "function") ack(result);
        socket.emit("remote_feedback", { success: true, message: result.message });
      } catch (err) {
        if (typeof ack === "function") ack({ success: false, error: err.message });
        socket.emit("remote_feedback", { success: false, error: err.message });
      }
    });

    // --- Windows Magnifier Lens Mode (0ms latency direct controls) ---
    socket.on("magnifier_action", async ({ action }) => {
      try {
        let result;
        if (action === "open") {
          result = await nutService.openLens();
        } else if (action === "close") {
          result = await nutService.closeLens();
        } else if (action === "zoom_in") {
          result = await nutService.zoomInLens();
        } else if (action === "zoom_out") {
          result = await nutService.zoomOutLens();
        } else {
          throw new Error(`إجراء عدسة غير معروف: ${action}`);
        }
        socket.emit("remote_feedback", { success: true, action, message: result.message });
      } catch (err) {
        socket.emit("remote_feedback", { success: false, action, error: err.message });
      }
    });

    socket.on("magnifier_pan", async ({ dx, dy }) => {
      try {
        if (typeof dx === "number" && typeof dy === "number") {
          await nutService.panLens(dx, dy);
        }
      } catch (err) {
        console.error("[Socket] magnifier_pan error:", err.message);
      }
    });

    // --- 4. AI Agent OS Assistant Events ---
    socket.on("ai_command", async (payload) => {
      const commandStartTime = Date.now();
      const prompt =
        typeof payload === "string"
          ? payload
          : payload?.text || payload?.prompt || "";
      const history = payload?.history || [];

      console.log(`[AI Command Received from ${socket.id}]:`, prompt);

      if (!prompt || !prompt.trim()) {
        socket.emit("ai_stream_done", {
          latencyMs: Date.now() - commandStartTime,
          text: "لم يتم إرسال أي نص.",
          executedTools: [],
          ...makeZeroUsagePayload(),
        });
        return;
      }

      // 0. Zero-Token Fast Path (User Aliases + Active State + Static Media/OS commands)
      let fastPathMatch = null;
      try {
        fastPathMatch = matchZeroTokenFastPath(prompt, { sessionId: socket.id });
      } catch (fastPathErr) {
        console.error("[Zero-Token Fast Path Error]:", fastPathErr?.message || fastPathErr);
      }
      if (fastPathMatch) {
        console.log(
          `[Zero-Token Fast Path] Matched "${prompt}" -> ${fastPathMatch.type}:${fastPathMatch.action || fastPathMatch.alias || ""}`,
        );

        const fastDomain =
          fastPathMatch.type === "greeting" || fastPathMatch.type === "unclear_speech"
            ? "chat"
            : fastPathMatch.type === "power" || fastPathMatch.type === "system_admin"
              ? "power"
              : fastPathMatch.type === "scroll" || fastPathMatch.type === "url" || fastPathMatch.type === "tab"
                ? "browser"
                : fastPathMatch.type === "folder" || fastPathMatch.targetKind === "file" || fastPathMatch.type === "filesystem_mcp"
                  ? "file_office"
                  : fastPathMatch.type === "screen_workspace"
                    ? "screen_workspace"
                    : fastPathMatch.type === "app" || fastPathMatch.type === "executable" || fastPathMatch.type === "close_active" || fastPathMatch.type === "appLauncher"
                      ? "system_cli"
                      : "media_control";

        socket.emit("ai_route_info", {
          rawText: prompt,
          cleanText: prompt.trim(),
          domain: fastDomain,
          complexity: "simple",
          targetModel: "local-fast-path",
          model: "local-fast-path",
          maxSteps: 0,
          requiresConfirmation: Boolean(fastPathMatch.requiresConfirmation),
          reasoning: "مسار سريع محلي بدون استهلاك كوتة الذكاء الاصطناعي",
        });

        if (fastPathMatch.requiresBrowserForeground) {
          const fgInfo = await getForegroundWindowInfo();
          if (!fgInfo.isBrowser) {
            const noBrowserReply = "مفيش متصفح مفتوح قدامك دلوقتي يا باشا.";
            addMessage(socket.id, "user", prompt);
            addMessage(socket.id, "assistant", noBrowserReply);
            socket.emit("ai_stream_chunk", { chunk: noBrowserReply, fullText: noBrowserReply });
            socket.emit("ai_stream_done", {
          latencyMs: Date.now() - commandStartTime,
              text: noBrowserReply,
              model: "local-fast-path",
              executedTools: [],
              ...makeZeroUsagePayload(),
              debugTrace: {
                heardText: payload?.rawHeardText || prompt,
                cleanText: prompt.trim(),
                domain: "browser",
                model: "local-fast-path",
                tokens: 0,
              },
            });
            return;
          }
        }

        addMessage(socket.id, "user", prompt);
        const fastRes = await executeFastPathMatch(fastPathMatch, aiTools, false, socket.id);
        const tc = fastRes.toolCalls?.[0];
        const tr = fastRes.toolResults?.[0];
        const execResult = tr?.result ?? tr?.output ?? { success: true };

        const executedToolEntry = tc
          ? {
            name: tc.toolName,
            args: tc.args || {},
            result: execResult,
          }
          : null;

        const replyText = fastRes.text || fastPathMatch.reply;
        addMessage(socket.id, "assistant", replyText);

        let fastPendingAction = null;
        if (execResult && execResult.requiresConfirmation && execResult.pendingAction) {
          fastPendingAction = execResult.pendingAction;
          const actionId = fastPendingAction.id || crypto.randomUUID();
          fastPendingAction.id = actionId;
          pendingActionsMap.set(actionId, {
            socketId: socket.id,
            toolName: fastPendingAction.toolName || tc?.toolName,
            realAction: fastPendingAction.realAction || fastPendingAction.action,
            action: fastPendingAction.realAction || fastPendingAction.action,
            args: fastPendingAction.args || tc?.args || {},
            actionId,
            expiresAt: Date.now() + 30000,
          });
          socket.emit("ai_confirmation_required", {
            id: actionId,
            actionId,
            action: fastPendingAction.realAction || fastPendingAction.action,
            title: fastPendingAction.title || `تأكيد أمر حساس: ${prompt.trim()}`,
            cleanText: prompt.trim(),
            domain: fastDomain,
            reasoning: fastPendingAction.reason || "أمر حساس يتطلب موافقة صريحة قبل التنفيذ",
          });
        }

        socket.emit("ai_stream_chunk", {
          chunk: replyText,
          fullText: replyText,
          ...(executedToolEntry ? { toolCompleted: executedToolEntry } : {}),
          ...(fastPendingAction ? { pendingAction: fastPendingAction } : {}),
        });

        socket.emit("ai_stream_done", {
          latencyMs: Date.now() - commandStartTime,
          text: replyText,
          model: "local-fast-path",
          executedTools: executedToolEntry ? [executedToolEntry] : [],
          ...(fastPendingAction ? { requiresConfirmation: true, pendingAction: fastPendingAction } : {}),
          ...makeZeroUsagePayload(),
          debugTrace: {
            heardText: payload?.rawHeardText || prompt,
            cleanText: prompt.trim(),
            domain: fastDomain,
            model: "local-fast-path",
            tokens: 0,
          },
        });
        return;
      }

      if (!isAiConfigured()) {
        const warning =
          "⚠️ تنبيه: مفتاح Google Generative AI (GOOGLE_GENERATIVE_AI_API_KEY) غير مسجل في ملف .env بالسيرفر.\nيرجى إضافة المفتاح في server/.env لتفعيل المساعد الذكي، مع العلم أن باقي وظائف التتبع والريموت والتاتش باد تعمل بشكل طبيعي.";
        console.warn(
          "[AI Agent Warning]: GOOGLE_GENERATIVE_AI_API_KEY is missing",
        );
        socket.emit("ai_error", {
          error: "مفتاح Google Generative AI غير مسجل بالسيرفر (.env).",
          code: "KEY_MISSING",
        });
        socket.emit("ai_stream_chunk", { chunk: warning, fullText: warning });
        socket.emit("ai_stream_done", {
          latencyMs: Date.now() - commandStartTime,
          text: warning,
          executedTools: [],
          isConfigMissing: true,
          ...makeZeroUsagePayload(),
        });
        return;
      }

      let fullText = "";
      const executedTools = [];
      let pendingAction = null;

      // 1. Semantic Router & Normalizer (Phase 4)
      let routeInfo = null;
      try {
        routeInfo = await routeCommand(prompt);
      } catch (rErr) {
        console.error("[Router Error in socketHandler]:", rErr.message);
      }

      const effectiveText = routeInfo?.cleanText || prompt;
      const effectiveDomain = routeInfo?.domain || "chat";
      const effectiveComplexity = routeInfo?.complexity || "simple";
      const targetModel = routeInfo?.targetModel || "gemini-3.1-flash-lite";
      const effectiveMaxSteps = routeInfo?.maxSteps || (effectiveComplexity === "complex" ? 5 : 1);
      const requiresConfirmation = !!routeInfo?.requiresConfirmation;
      const filteredTools = filterToolsByDomain(aiTools, effectiveDomain, effectiveComplexity);

      console.log(`[Router Output] Domain: ${effectiveDomain} | Complexity: ${effectiveComplexity} | Target: ${targetModel} (${effectiveMaxSteps} steps) | Confirm: ${requiresConfirmation}`);

      // Broadcast route info immediately to client for UI badge display
      socket.emit("ai_route_info", {
        rawText: prompt,
        cleanText: effectiveText,
        domain: effectiveDomain,
        complexity: effectiveComplexity,
        targetModel,
        maxSteps: effectiveMaxSteps,
        requiresConfirmation,
        reasoning: routeInfo?.reasoning || "",
      });

      // Direct Call Execution (skip second LLM call for clear single-tool tasks)
      if (
        !requiresConfirmation &&
        routeInfo?.directCall?.tool &&
        aiTools[routeInfo.directCall.tool]?.execute
      ) {
        const directToolName = routeInfo.directCall.tool;
        const directArgs = routeInfo.directCall.args || {};
        console.log(`[DirectCall] Executing ${directToolName} directly without second LLM`);
        try {
          const execResult = await aiTools[directToolName].execute(directArgs, {
            messages: [],
          });
          recordToolExecutionState(socket.id, directToolName, directArgs, execResult);
          const executedToolEntry = {
            name: directToolName,
            args: directArgs,
            result: execResult,
          };
          const dcErrReason = typeof execResult?.error === "object" ? execResult.error?.reason : execResult?.error;
          const directActionReply =
            execResult?.success !== false && !execResult?.error
              ? resolveDirectActionReply([executedToolEntry])
              : null;
          const replyText =
            execResult?.success === false
              ? `مقدرتش أنفذ الأمر: ${dcErrReason || "حصلت مشكلة"}`
              : directActionReply || "تمام يا باشا، نفذتلك الأمر فوراً.";
          addMessage(socket.id, "user", prompt);
          addMessage(socket.id, "assistant", replyText);
          socket.emit("ai_stream_chunk", {
            chunk: replyText,
            fullText: replyText,
            toolCompleted: executedToolEntry,
          });
          socket.emit("ai_stream_done", {
          latencyMs: Date.now() - commandStartTime,
            text: replyText,
            model: "router-direct-call",
            executedTools: [executedToolEntry],
            ...makeZeroUsagePayload(),
            debugTrace: {
              heardText: payload?.rawHeardText || prompt,
              cleanText: effectiveText,
              domain: effectiveDomain,
              model: "router-direct-call",
              tokens: 0,
            },
          });
          return;
        } catch (dcErr) {
          console.warn(`[DirectCall Error] Falling back to agent:`, dcErr.message);
        }
      }

      // Human-in-the-Loop Guard: If router determined this is a critical action (e.g. Shutdown, Restart)
      // halt immediate execution and prompt user for explicit confirmation
      if (requiresConfirmation) {
        const actionId = crypto.randomUUID();
        const inferRealAction = (txt, dom) => {
          const t = (txt || "").toLowerCase();
          if (/\brestart\b|إعادة تشغيل|اعاده تشغيل|رستر/.test(t)) return "restart";
          if (/\bshutdown\b|إيقاف تشغيل|ايقاف تشغيل|اقفل الجهاز|طفي الجهاز/.test(t)) return "shutdown";
          if (/\bkill\b|taskkill|اقفل برنامج|انهي عملية/.test(t)) return "kill";
          if (/\bdelete\b|حذف|امسح|احذف/.test(t)) return "delete";
          return dom === "power" ? "shutdown" : "sensitive_action";
        };
        const realAction = inferRealAction(effectiveText, effectiveDomain);
        const toolName =
          realAction === "restart" || realAction === "shutdown"
            ? "system_admin"
            : realAction === "kill"
              ? "listOrKillProcess"
              : realAction === "delete"
                ? "fileOperation"
                : null;

        pendingActionsMap.set(actionId, {
          socketId: socket.id,
          source: "router_guard",
          isRouterConfirmation: true,
          actionId,
          realAction,
          action: realAction,
          expiresAt: Date.now() + 30000,
          prompt: effectiveText,
          history,
          routeInfo,
          domain: effectiveDomain,
          complexity: effectiveComplexity,
          targetModel,
          maxSteps: effectiveMaxSteps,
          filteredTools,
        });

        console.log(`[Router Guard] Halted command awaiting confirmation: "${effectiveText}" (Action ID: ${actionId}, realAction: ${realAction})`);

        socket.emit("ai_confirmation_required", {
          id: actionId,
          actionId,
          action: realAction,
          title: `تأكيد أمر حساس: ${effectiveText}`,
          cleanText: effectiveText,
          domain: effectiveDomain,
          reasoning: routeInfo?.reasoning || "أمر حساس يتطلب موافقة صريحة قبل التنفيذ",
        });

        socket.emit("ai_stream_done", {
          latencyMs: Date.now() - commandStartTime,
          text: `⚠️ الأمر المطلوب ("${effectiveText}") حساس وقد يؤثر على تشغيل النظام. يرجى الضغط على زر التأكيد أدناه للمتابعة.`,
          executedTools: [],
          requiresConfirmation: true,
          ...makeZeroUsagePayload(),
          pendingAction: {
            id: actionId,
            action: realAction,
            title: `تأكيد أمر حساس: ${effectiveText}`,
            reason: routeInfo?.reasoning || "أمر حساس يتطلب موافقة صريحة قبل التنفيذ",
          },
        });
        return;
      }

      const rawCandidates = [
        targetModel,
        ...FALLBACK_MODELS.filter((m) => m !== targetModel),
      ];
      // Vision domain MUST ONLY use multimodal models (never text-only Groq/OSS models)
      const candidateModels =
        effectiveDomain === "vision"
          ? ["gemini-3.1-flash-lite", "gemma-4-31b-it", "gemini-3-flash-preview"]
          : rawCandidates;

      let streamSucceeded = false;
      let lastHandledError = null;

      for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
        const currentModel = candidateModels[mIdx];
        let streamHasError = false;
        let receivedAnyText = false;

        const handleStreamError = (error) => {
          if (streamHasError) return;
          streamHasError = true;
          lastHandledError = error;
          const classified = classifyAiError(error);
          console.error(`[AI Stream Runtime Error] (model: ${currentModel}):`, classified.errMsg);

          // If no tokens were streamed yet and it's a demand/quota error, try the next model
          if (!receivedAnyText && isDemandOrQuotaError(error) && mIdx < candidateModels.length - 1) {
            console.warn(`[AI Stream] Model ${currentModel} returned 503/429 with no output. Trying next model...`);
            return;
          }

          socket.emit("ai_error", {
            error: classified.userMessage,
            code: classified.code,
            details: classified.errMsg,
          });
          socket.emit("ai_stream_error", {
            error: classified.userMessage,
            code: classified.code,
            details: classified.errMsg,
          });
          socket.emit("ai_stream_chunk", {
            chunk: `\n[تنبيه]: ${classified.userMessage}`,
            fullText: fullText
              ? `${fullText}\n[تنبيه]: ${classified.userMessage}`
              : `[تنبيه]: ${classified.userMessage}`,
          });
          socket.emit("ai_stream_done", {
          latencyMs: Date.now() - commandStartTime,
            text: fullText ? `${fullText}\n[تنبيه]: ${classified.userMessage}` : `[تنبيه]: ${classified.userMessage}`,
            executedTools,
            error: classified.userMessage,
            ...makeZeroUsagePayload(),
          });
        };

        try {
          const result = streamAiResponse({
            prompt: effectiveText,
            history,
            onError: handleStreamError,
            model: currentModel,
            tools: filteredTools,
            maxSteps: effectiveMaxSteps,
            domain: effectiveDomain,
            sessionId: socket.id,
          });

          for await (const part of result.fullStream) {
            console.log("[AI Stream Part]:", part.type, part);

            if (part.type === "text-delta") {
              const chunk = part.text || part.textDelta || part.delta || "";
              if (chunk) {
                receivedAnyText = true;
                fullText += chunk;
                socket.emit("ai_stream_chunk", { chunk, fullText });
              }
            } else if (part.type === "tool-call") {
              const toolCallInfo = {
                name: part.toolName,
                args: part.args || part.input || {},
              };
              socket.emit("ai_stream_chunk", {
                chunk: "",
                fullText,
                activeTool: toolCallInfo,
              });
            } else if (part.type === "tool-result") {
              const res = part.result || part.output;
              const toolResultInfo = {
                name: part.toolName,
                args: part.args || part.input || {},
                result: res,
              };
              executedTools.push(toolResultInfo);

              if (res && res.requiresConfirmation && res.pendingAction) {
                pendingAction = res.pendingAction;
                const actionId = res.pendingAction.id || crypto.randomUUID();
                pendingAction.id = actionId;
                pendingActionsMap.set(actionId, {
                  socketId: socket.id,
                  toolName: res.pendingAction.toolName || part.toolName,
                  realAction: res.pendingAction.realAction || res.pendingAction.action,
                  action: res.pendingAction.realAction || res.pendingAction.action,
                  args: res.pendingAction.args || part.args || part.input || {},
                  actionId,
                  expiresAt: Date.now() + 30000,
                });
              }

              socket.emit("ai_stream_chunk", {
                chunk: "",
                fullText,
                toolCompleted: toolResultInfo,
                pendingAction,
              });
            } else if (part.type === "error") {
              console.error("[AI Stream Part Error]:", part.error);
              handleStreamError(part.error);
              break;
            }
          }

          if (streamHasError && executedTools.length > 0) {
            const lastToolMsg = executedTools[executedTools.length - 1]?.result?.message;
            const directReply = !fullText ? resolveDirectActionReply(executedTools) : null;
            let usagePayload = makeZeroUsagePayload();
            try {
              usagePayload = buildUsagePayload(await result.usage);
            } catch (_) { }
            console.warn(`[AI Stream] Error after executing ${executedTools.length} tool(s). Returning executed tool result without fallback re-execution.`);
            socket.emit("ai_stream_done", {
          latencyMs: Date.now() - commandStartTime,
              text: fullText || directReply || lastToolMsg || "تم تنفيذ الأداة بنجاح.",
              model: currentModel,
              executedTools,
              pendingAction,
              ...usagePayload,
              debugTrace: {
                heardText: payload?.rawHeardText || prompt,
                cleanText: effectiveText,
                domain: effectiveDomain,
                model: currentModel,
                tokens: usagePayload.tokens,
              },
            });
            break;
          }

          if (streamHasError && !receivedAnyText && executedTools.length === 0 && isDemandOrQuotaError(lastHandledError) && mIdx < candidateModels.length - 1) {
            console.warn(`[AI Stream] Switching from ${currentModel} to next candidate model...`);
            continue;
          }

          if (!streamHasError) {
            // Safety Net: If model printed raw JSON tool call without invoking native tool calling, execute & strip JSON!
            if (executedTools.length === 0 && effectiveDomain !== "chat" && fullText) {
              const recovery = await recoverLeakedJsonTools(fullText, filteredTools);
              if (recovery.wasRecovered) {
                fullText = recovery.cleanedText;
                for (let idx = 0; idx < recovery.recoveredResults.length; idx++) {
                  const rec = recovery.recoveredResults[idx];
                  const resObj = rec.result;
                  const tInfo = {
                    name: rec.toolName,
                    args: rec.args,
                    result: resObj,
                  };
                  executedTools.push(tInfo);
                  if (resObj && resObj.requiresConfirmation && resObj.pendingAction) {
                    pendingAction = resObj.pendingAction;
                    const actionId = resObj.pendingAction.id || crypto.randomUUID();
                    pendingAction.id = actionId;
                    pendingActionsMap.set(actionId, {
                      socketId: socket.id,
                      toolName: resObj.pendingAction.toolName || rec.toolName,
                      realAction: resObj.pendingAction.realAction || resObj.pendingAction.action,
                      action: resObj.pendingAction.realAction || resObj.pendingAction.action,
                      args: resObj.pendingAction.args || rec.args || {},
                      actionId,
                      expiresAt: Date.now() + 30000,
                    });
                  }
                }
                socket.emit("ai_stream_chunk", { chunk: "", fullText, pendingAction });
              }
            }

            // Anti-Hallucination Guard for YouTube domain: never allow fake text-only reply without executing playYoutubeVideo
            if (
              effectiveDomain === "youtube" &&
              executedTools.length === 0 &&
              filteredTools?.playYoutubeVideo?.execute
            ) {
              const sanitizedQuery = String(effectiveText || prompt || "")
                .replace(/^(?:افتح|شغل)(?:\s+(?:لي|لنا))?\s+(?:ال)?يوتيوب\s*(?:على|عن)?\s*/i, "")
                .trim();
              const ytArgs = { query: sanitizedQuery || "YouTube" };
              console.warn(
                `[Socket YouTube Guard] Enforcing playYoutubeVideo(${JSON.stringify(ytArgs)}) to prevent fake text reply.`
              );
              const ytOut = await filteredTools.playYoutubeVideo.execute(ytArgs);
              const ytInfo = { name: "playYoutubeVideo", args: ytArgs, result: ytOut };
              executedTools.push(ytInfo);
              fullText =
                ytOut && ytOut.success !== false && !ytOut.error
                  ? formatDirectActionReply(
                    [{ toolName: "playYoutubeVideo", args: ytArgs }],
                    [{ result: ytOut }]
                  )
                  : ytOut?.message || fullText || "✓ تم فتح يوتيوب في المقدمة يا باشا!";
              socket.emit("ai_stream_chunk", {
                chunk: "",
                fullText,
                toolCompleted: ytInfo,
              });
            }

            // Anti-Hallucination Guard for Vision domain: never allow text-only reply without live screenshot analysis
            if (
              effectiveDomain === "vision" &&
              executedTools.length === 0 &&
              filteredTools?.screen_workspace?.execute
            ) {
              const visionArgs = {
                action: "analyze_screenshot",
                question: String(effectiveText || prompt || "اشرحلي إيه اللي ظاهر في الصورة دي باختصار"),
              };
              console.warn(
                `[Socket Vision Guard] Enforcing screen_workspace(analyze_screenshot) to prevent text-only reply.`
              );
              const visionOut = await filteredTools.screen_workspace.execute(visionArgs);
              const visionInfo = { name: "screen_workspace", args: visionArgs, result: visionOut };
              executedTools.push(visionInfo);
              fullText = visionOut?.analysis || visionOut?.message || fullText || "تم التقاط الشاشة وتحليلها.";
              socket.emit("ai_stream_chunk", {
                chunk: "",
                fullText,
                toolCompleted: visionInfo,
              });
            }

            if (!fullText && executedTools.length > 0) {
              const directReply = resolveDirectActionReply(executedTools);
              if (directReply) {
                fullText = directReply;
                socket.emit("ai_stream_chunk", { chunk: directReply, fullText });
              }
            }

            let usagePayload = makeZeroUsagePayload();
            try {
              const usage = await result.usage;
              usagePayload = buildUsagePayload(usage);
            } catch (_) { }

            streamSucceeded = true;
            socket.emit("ai_stream_done", {
          latencyMs: Date.now() - commandStartTime,
              text: fullText || "",
              audioBase64: null,
              model: currentModel,
              executedTools,
              pendingAction,
              ...usagePayload,
              debugTrace: {
                heardText: payload?.rawHeardText || prompt,
                cleanText: effectiveText,
                domain: effectiveDomain,
                model: currentModel,
                tokens: usagePayload.tokens,
              },
            });

            if (fullText) {
              (async () => {
                try {
                  const audioBuffer = await synthesizeEgyptianSpeech(fullText, "ar-EG-ShakirNeural");
                  socket.emit("ai_tts_audio", {
                    audioBase64: audioBuffer.toString("base64"),
                  });
                } catch (ttsErr) {
                  console.error("[TTS Socket Error]:", ttsErr?.message || ttsErr);
                  socket.emit("ai_tts_fallback", {
                    text: fullText,
                    error: ttsErr?.message || "TTS failed",
                  });
                }
              })();
            }
            break;
          }
        } catch (err) {
          console.error(`[AI Execution Error on ${currentModel}]:`, err.message);
          if (executedTools.length > 0) {
            const lastToolMsg = executedTools[executedTools.length - 1]?.result?.message;
            const directReply = !fullText ? resolveDirectActionReply(executedTools) : null;
            const usagePayload = makeZeroUsagePayload();
            console.warn(`[AI Stream Catch] Error after executing ${executedTools.length} tool(s). Returning executed tool result without fallback re-execution.`);
            socket.emit("ai_stream_done", {
          latencyMs: Date.now() - commandStartTime,
              text: fullText || directReply || lastToolMsg || "تم تنفيذ الأداة بنجاح.",
              model: currentModel,
              executedTools,
              pendingAction,
              ...usagePayload,
              debugTrace: {
                heardText: payload?.rawHeardText || prompt,
                cleanText: effectiveText,
                domain: effectiveDomain,
                model: currentModel,
                tokens: usagePayload.tokens,
              },
            });
            break;
          }
          if (!receivedAnyText && executedTools.length === 0 && isDemandOrQuotaError(err) && mIdx < candidateModels.length - 1) {
            console.warn(`[AI Stream Catch] Model ${currentModel} failed with 503/429. Trying next fallback model...`);
            continue;
          }
          handleStreamError(err);
          break;
        }
      }
    });

    // Human-in-the-Loop Confirmation for sensitive actions (server-authoritative)
    socket.on("ai_confirm_action", async (payload = {}) => {
      let { actionId, confirmed } = payload || {};
      let pending = actionId ? pendingActionsMap.get(actionId) : null;

      // Safe fallback: find the latest pending action for this socket.id if actionId was omitted
      if (!pending && !actionId) {
        for (const [id, entry] of pendingActionsMap.entries()) {
          if (entry.socketId === socket.id) {
            actionId = id;
            pending = entry;
          }
        }
      }

      console.log(
        `[AI HITL] Confirmation received: ${actionId}, confirmed: ${confirmed}, found: ${Boolean(pending)}`,
      );

      if (!pending || pending.socketId !== socket.id) {
        socket.emit("ai_action_confirmed", {
          actionId,
          success: false,
          error: "طلب التأكيد غير صالح أو لا يخص هذا الاتصال.",
        });
        return;
      }

      if (pending.expiresAt && Date.now() > pending.expiresAt) {
        pendingActionsMap.delete(actionId);
        socket.emit("ai_action_confirmed", {
          actionId,
          action: pending.realAction,
          success: false,
          error: "انتهت صلاحية طلب التأكيد (30 ثانية). يرجى إعادة الطلب.",
        });
        return;
      }

      const realAction = pending.realAction || pending.action;

      if (!confirmed) {
        pendingActionsMap.delete(actionId);
        socket.emit("ai_action_cancelled", {
          actionId,
          action: realAction,
          message: `تم إلغاء الإجراء (${realAction}) بأمان بناءً على رغبتك.`,
        });
        return;
      }

      try {
        pendingActionsMap.delete(actionId);
        socket.emit("ai_stream_chunk", {
          chunk: `\n[جاري تنفيذ الإجراء المؤكد: ${realAction}...]`,
          fullText: `تم التأكيد. جاري تنفيذ الإجراء (${realAction}) الآن.`,
        });

        // Case 1: Confirmed from Router Guard (no pre-extracted toolName/args) -> re-run agent with original prompt & serverConfirmed: true
        if (pending.source === "router_guard" || !pending.toolName) {
          const baseTools = pending.filteredTools || aiTools;
          const confirmedTools = {};
          for (const [tName, tDef] of Object.entries(baseTools)) {
            confirmedTools[tName] = {
              ...tDef,
              execute: async (args) => tDef.execute(args, { serverConfirmed: true }),
            };
          }

          let fullText = "";
          const executedTools = [];
          const result = streamAiResponse({
            prompt: pending.prompt,
            history: pending.history || [],
            model: pending.targetModel,
            tools: confirmedTools,
            maxSteps: pending.maxSteps || 5,
            domain: pending.domain || "general",
            onError: (err) => {
              console.error("[AI HITL Router Guard Stream Error]:", err);
              const errMsg = err?.message || "حدث خطأ أثناء تنفيذ الطلب.";
              socket.emit("ai_stream_error", {
                error: errMsg,
                code: err?.name || "STREAM_ERROR",
              });
              socket.emit("ai_error", {
                error: errMsg,
                code: err?.name || "STREAM_ERROR",
              });
            },
          });

          for await (const part of result.fullStream) {
            if (part.type === "text-delta") {
              const delta = part.textDelta || part.text || "";
              if (delta) {
                fullText += delta;
                socket.emit("ai_stream_chunk", { chunk: delta, fullText });
              }
            } else if (part.type === "tool-call") {
              socket.emit("ai_stream_chunk", {
                chunk: "",
                fullText,
                activeTool: { name: part.toolName, args: part.args || part.input || {} },
              });
            } else if (part.type === "tool-result") {
              const res = part.result || part.output;
              const toolResultInfo = {
                name: part.toolName,
                args: part.args || part.input || {},
                result: res,
              };
              executedTools.push(toolResultInfo);
              socket.emit("ai_stream_chunk", {
                chunk: "",
                fullText,
                toolCompleted: toolResultInfo,
              });
            }
          }

          const lastToolResult = executedTools[executedTools.length - 1]?.result;
          const isSuccess = executedTools.length > 0
            ? lastToolResult?.success === true
            : Boolean(fullText);

          if (isSuccess) {
            socket.emit("ai_action_confirmed", {
              actionId,
              action: realAction,
              success: true,
              verified: lastToolResult?.verified === true,
              message: lastToolResult?.message || fullText || "تم التنفيذ بنجاح.",
            });
          } else {
            const lastErrReason = typeof lastToolResult?.error === "object" ? lastToolResult.error?.reason : lastToolResult?.error;
            socket.emit("ai_action_confirmed", {
              actionId,
              action: realAction,
              success: false,
              error: lastErrReason || lastToolResult?.message || "فشل تنفيذ الإجراء.",
            });
          }

          let hitlUsagePayload = makeZeroUsagePayload();
          try {
            hitlUsagePayload = buildUsagePayload(await result.usage);
          } catch (_) { }

          socket.emit("ai_stream_done", {
          latencyMs: Date.now() - commandStartTime,
            text: fullText || lastToolResult?.message || "تمت معالجة الطلب.",
            model: pending.targetModel || "gemini-3.1-flash-lite",
            executedTools,
            ...hitlUsagePayload,
            debugTrace: {
              heardText: pending.prompt || "",
              cleanText: pending.prompt || "",
              domain: pending.domain || "general",
              model: pending.targetModel || "gemini-3.1-flash-lite",
              tokens: hitlUsagePayload.tokens,
            },
          });
          return;
        }

        // Case 2: Confirmed from a specific tool call (toolName && args)
        let execResult;
        if (pending.toolName && aiTools[pending.toolName]) {
          execResult = await aiTools[pending.toolName].execute(pending.args || {}, {
            serverConfirmed: true,
          });
        } else {
          execResult = await systemService.executePowerAction(realAction);
        }

        const isVerifiedSuccess = execResult?.success === true && execResult?.verified === true;

        if (isVerifiedSuccess) {
          socket.emit("ai_action_confirmed", {
            actionId,
            action: realAction,
            success: true,
            verified: true,
            message: execResult?.message || "تم التنفيذ والتحقق بنجاح.",
          });
          socket.emit("ai_stream_done", {
          latencyMs: Date.now() - commandStartTime,
            text: `تم التأكيد وتنفيذ الإجراء (${realAction}) بنجاح: ${execResult?.message || ""}`,
            executedTools: [
              {
                name: pending.toolName || "system_admin",
                args: pending.args || { action: realAction },
                result: execResult,
              },
            ],
            ...makeZeroUsagePayload(),
          });
        } else {
          const errReason = typeof execResult?.error === "object" ? execResult.error?.reason : execResult?.error;
          const failureReason =
            errReason || execResult?.message || "فشل تنفيذ الإجراء أو التحقق من نتيجته على النظام.";
          socket.emit("ai_action_confirmed", {
            actionId,
            action: realAction,
            success: false,
            verified: false,
            error: failureReason,
          });
        }
      } catch (err) {
        console.error("[AI HITL Execution Error]:", err);
        socket.emit("ai_action_confirmed", {
          actionId,
          action: realAction,
          success: false,
          error: err.message,
        });
      }
    });

    // --- Isolated Loly Baby World Sync (Strictly separated under loly:* & 'loly-room') ---
    const emitLolyPhoneStatus = () => {
      const room = io.sockets.adapter.rooms.get("loly-room");
      let phoneConnected = false;
      const roomSize = room ? room.size : 0;
      if (room) {
        for (const sid of room) {
          const clientSock = io.sockets.sockets.get(sid);
          if (clientSock?.data?.lolyRole === "mobile") {
            phoneConnected = true;
            break;
          }
        }
      }
      io.to("loly-room").emit("loly:phone_status", {
        phoneConnected,
        roomSize,
        ts: Date.now(),
      });
    };

    socket.on("loly:join", (payload = {}) => {
      socket.join("loly-room");
      if (payload?.role) {
        socket.data.lolyRole = payload.role;
      }
      emitLolyPhoneStatus();
    });

    socket.on("loly:motion", (data) => {
      if (!socket.rooms.has("loly-room")) {
        socket.join("loly-room");
        socket.data.lolyRole = "mobile";
        emitLolyPhoneStatus();
      }
      socket.to("loly-room").emit("loly:motion", data);
    });

    socket.on("loly:phone_status", (data = {}) => {
      if (!socket.rooms.has("loly-room")) {
        socket.join("loly-room");
      }
      if (data?.role) {
        socket.data.lolyRole = data.role;
      }
      socket.to("loly-room").emit("loly:phone_status", {
        ...data,
        ts: Date.now(),
      });
    });

    socket.on("loly:control", (data) => {
      socket.to("loly-room").emit("loly:control", data);
    });

    socket.on("disconnecting", () => {
      if (socket.rooms.has("loly-room")) {
        socket.data.lolyRole = null;
        setTimeout(emitLolyPhoneStatus, 50);
      }
    });

    socket.on("disconnect", () => {
      console.log(`[Socket] Client disconnected: ${socket.id}`);
      for (const [id, data] of pendingActionsMap.entries()) {
        if (data.socketId === socket.id) {
          pendingActionsMap.delete(id);
        }
      }
    });
  });
}
