import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { generateText, generateObject, stepCountIs } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createGroq } from '@ai-sdk/groq';
import { createOpenAI } from '@ai-sdk/openai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Ensure .env is loaded
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config();

// In-Memory Circuit Breaker Health Map per model
export const CIRCUIT_BREAKER_THRESHOLD = 2;
export const CIRCUIT_BREAKER_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 5500;
export const modelHealthMap = new Map();

export function isCircuitBreakerTriggerError(err) {
  if (!err) return false;
  const status =
    err.statusCode ||
    err.status ||
    err.lastError?.statusCode ||
    err.lastError?.status;
  const msg = (err.message || String(err)).toLowerCase();

  const isTimeout =
    err.name === 'TimeoutError' ||
    err.name === 'AbortError' ||
    msg.includes('timeout') ||
    msg.includes('aborted') ||
    msg.includes('deadline');

  const isRateLimit =
    status === 429 ||
    msg.includes('429') ||
    msg.includes('quota') ||
    msg.includes('rate limit') ||
    msg.includes('resource has been exhausted');

  const isUnavailable =
    status === 503 ||
    msg.includes('503') ||
    msg.includes('overloaded') ||
    msg.includes('high demand') ||
    msg.includes('unavailable');

  return isTimeout || isRateLimit || isUnavailable;
}

export function isModelCircuitOpen(modelName) {
  const entry = modelHealthMap.get(modelName);
  if (!entry || !entry.cooldownUntil) return false;
  if (Date.now() < entry.cooldownUntil) {
    return true;
  }
  // Cooldown expired: auto-reset to half-open/healthy so it can be re-tested
  entry.cooldownUntil = 0;
  entry.consecutiveFailures = 0;
  return false;
}

export function recordModelFailure(modelName, err) {
  const existing = modelHealthMap.get(modelName) || {
    consecutiveFailures: 0,
    cooldownUntil: 0,
    lastError: null,
  };
  const errMsg = err?.message || String(err || 'Unknown error');
  existing.lastError = errMsg;

  if (isCircuitBreakerTriggerError(err)) {
    existing.consecutiveFailures += 1;
    if (existing.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
      existing.cooldownUntil = Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS;
      console.warn(
        `[CircuitBreaker] 🔴 OPEN for ${modelName} for 5m (failures=${existing.consecutiveFailures}): ${errMsg}`
      );
    }
  }
  modelHealthMap.set(modelName, existing);
  return existing;
}

export function recordModelSuccess(modelName) {
  modelHealthMap.set(modelName, {
    consecutiveFailures: 0,
    cooldownUntil: 0,
    lastError: null,
  });
}

export function resetCircuitBreaker(modelName = null) {
  if (modelName) {
    modelHealthMap.delete(modelName);
  } else {
    modelHealthMap.clear();
  }
}

// Reference Quota Limits
export const QUOTA_LIMITS = {
  'openai/gpt-oss-120b': { rpm: 30, rpd: 1000, provider: 'groq' },
  'llama-3.1-8b-instant': { rpm: 30, rpd: 1000, provider: 'groq' },
  'gemini-flash-lite-latest': { rpm: 15, rpd: 1000, provider: 'google' },
  'gemini-3.1-flash-lite': { rpm: 15, rpd: 1000, provider: 'google' },
};

function getTodayString() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// In-Memory Quota Tracker
class QuotaTracker {
  constructor() {
    this.models = {};
    for (const [model, limits] of Object.entries(QUOTA_LIMITS)) {
      this.models[model] = {
        provider: limits.provider,
        rpmLimit: limits.rpm,
        rpdLimit: limits.rpd,
        timestamps: [],
        currentDate: getTodayString(),
        rpd: 0,
        totalRequests: 0,
        failedRequests: 0,
        lastUsed: null,
      };
    }
  }

  cleanOldTimestamps(modelState) {
    const cutoff = Date.now() - 60000;
    modelState.timestamps = modelState.timestamps.filter((t) => t > cutoff);
  }

  checkDayRollover(modelState) {
    const today = getTodayString();
    if (modelState.currentDate !== today) {
      modelState.currentDate = today;
      modelState.rpd = 0;
    }
  }

  ensureModel(modelName) {
    if (!this.models[modelName]) {
      const isGroq = modelName.includes('gpt') || modelName.includes('llama') || modelName.includes('oss');
      this.models[modelName] = {
        provider: isGroq ? 'groq' : 'google',
        rpmLimit: 30,
        rpdLimit: 1000,
        timestamps: [],
        currentDate: getTodayString(),
        rpd: 0,
        totalRequests: 0,
        failedRequests: 0,
        lastUsed: null,
      };
    }
    return this.models[modelName];
  }

  recordRequest(modelName) {
    const state = this.ensureModel(modelName);
    const now = Date.now();
    this.cleanOldTimestamps(state);
    this.checkDayRollover(state);

    state.timestamps.push(now);
    state.rpd += 1;
    state.totalRequests += 1;
    state.lastUsed = now;
  }

  recordFailure(modelName) {
    const state = this.ensureModel(modelName);
    state.failedRequests += 1;
  }

  getStats(specificModel = null) {
    const today = getTodayString();
    const stats = {};
    let totalDailyUsed = 0;

    for (const [name, state] of Object.entries(this.models)) {
      this.cleanOldTimestamps(state);
      this.checkDayRollover(state);
      const rpmUsed = state.timestamps.length;
      const dailyUsed = state.rpd;
      totalDailyUsed += dailyUsed;

      stats[name] = {
        provider: state.provider,
        rpm: rpmUsed,
        rpmUsed,
        rpmLimit: state.rpmLimit,
        rpd: dailyUsed,
        dailyUsed,
        dailyLimit: state.rpdLimit,
        rpdLimit: state.rpdLimit,
        totalRequests: state.totalRequests,
        failedRequests: state.failedRequests,
        lastUsed: state.lastUsed,
      };
    }

    if (specificModel) {
      return (
        stats[specificModel] || {
          model: specificModel,
          rpm: 0,
          rpmUsed: 0,
          rpmLimit: 30,
          rpd: 0,
          dailyUsed: 0,
          dailyLimit: 1000,
          rpdLimit: 1000,
          totalRequests: 0,
          failedRequests: 0,
          lastUsed: null,
        }
      );
    }

    return {
      timestamp: Date.now(),
      date: today,
      totalDailyUsed,
      models: stats,
    };
  }
}

const quotaTracker = new QuotaTracker();

// Socket.io instance registry for live broadcasting
let socketIoInstance = null;

export function registerSocketIo(io) {
  socketIoInstance = io;
  console.log('[llmClient] Socket.IO instance successfully registered for live AI quota broadcasting.');
}

export function getQuotaStats(modelName = null) {
  return quotaTracker.getStats(modelName);
}

function broadcastQuotaUpdate(eventData) {
  if (!socketIoInstance) return;
  try {
    socketIoInstance.emit('ai_quota_status', {
      ...eventData,
      quotaStats: quotaTracker.getStats(),
      timestamp: Date.now(),
    });
  } catch (err) {
    console.error('[llmClient] Error broadcasting ai_quota_status:', err.message);
  }
}

function getGoogleApiKey(override) {
  return (
    override ||
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    ''
  ).trim();
}

function getGroqApiKey(override) {
  return (
    override ||
    process.env.GROQ_API_KEY ||
    process.env.GROQ_AI_API ||
    ''
  ).trim();
}

/**
 * Translates low-level errors (429, 503, Timeout, Auth) into accurate Arabic messages
 */
export function translateFallbackReason(
  err,
  failedProvider = 'google',
  nextProvider = 'groq',
  nextModel = ''
) {
  const targetLabel = nextModel ? `${nextProvider} (${nextModel})` : nextProvider;
  if (!err) return `فشل غير محدد في ${failedProvider}، تم التحويل تلقائياً إلى ${targetLabel}.`;

  const status =
    err.statusCode ||
    err.status ||
    err.lastError?.statusCode ||
    err.lastError?.status;
  const msg = (err.message || String(err)).toLowerCase();

  // Timeout Error
  if (
    err.name === 'TimeoutError' ||
    err.name === 'AbortError' ||
    msg.includes('timeout') ||
    msg.includes('aborted') ||
    msg.includes('deadline')
  ) {
    return `انتهت مهلة استجابة ${failedProvider} (Timeout)، تم التحويل تلقائياً إلى ${targetLabel}.`;
  }

  // Rate Limit / Quota Exceeded (429)
  if (
    status === 429 ||
    msg.includes('429') ||
    msg.includes('quota') ||
    msg.includes('rate limit') ||
    msg.includes('resource has been exhausted')
  ) {
    const retryAfter =
      err.responseHeaders?.get?.('retry-after') || err.headers?.['retry-after'];
    const extra = retryAfter ? ` (إعادة المحاولة بعد ${retryAfter} ثانية)` : '';
    return `تم تجاوز حد الكوتة المسموح لـ ${failedProvider} (Rate Limit 429)${extra}، تم التحويل تلقائياً إلى ${targetLabel}.`;
  }

  // Overloaded / Service Unavailable (503)
  if (
    status === 503 ||
    msg.includes('503') ||
    msg.includes('overloaded') ||
    msg.includes('high demand') ||
    msg.includes('unavailable')
  ) {
    return `سيرفر ${failedProvider} مزدحم حالياً (503 Service Unavailable)، تم التحويل تلقائياً إلى ${targetLabel}.`;
  }

  // Auth / Key Invalid (400 / 401 / 403)
  if (
    status === 401 ||
    status === 403 ||
    status === 400 ||
    msg.includes('api_key') ||
    msg.includes('invalid') ||
    msg.includes('unauthorized') ||
    msg.includes('key not valid') ||
    msg.includes('permission')
  ) {
    return `مفتاح ${failedProvider} غير صالح أو غير مصرح به، تم التحويل تلقائياً إلى ${targetLabel}.`;
  }

  return `حدث خطأ في خادم ${failedProvider} (${err.message || status})، تم التحويل تلقائياً إلى ${targetLabel}.`;
}

function getModelInstance(modelName, provider, options = {}) {
  if (provider === 'google') {
    const apiKey = getGoogleApiKey(options.googleApiKeyOverride);
    const google = createGoogleGenerativeAI({ apiKey });
    return google(modelName);
  } else if (provider === 'groq') {
    const apiKey = getGroqApiKey(options.groqApiKeyOverride);
    const groq = createGroq({ apiKey });
    return groq(modelName);
  } else if (provider === 'openrouter') {
    const apiKey = (process.env.OPENROUTER_API_KEY || '').trim();
    const openrouter = createOpenAI({
      baseURL: 'https://openrouter.ai/api/v1',
      apiKey,
    });
    return openrouter(modelName === 'openrouter/free' ? 'meta-llama/llama-3.3-70b-instruct:free' : modelName);
  }
  throw new Error(`مزود غير مدعوم: ${provider}`);
}

export function getProviderForModel(modelName) {
  if (!modelName) return 'google';
  if (modelName.startsWith('openrouter/')) return 'openrouter';
  if (
    modelName.startsWith('openai/') ||
    modelName.includes('gpt') ||
    modelName.includes('llama') ||
    modelName.includes('oss')
  ) {
    return 'groq';
  }
  return 'google';
}

export function buildCloudLadder(options = {}) {
  const groqKey = getGroqApiKey(options.groqApiKeyOverride);
  const googleKey = getGoogleApiKey(options.googleApiKeyOverride);
  const timeoutMs = options.timeoutMs || DEFAULT_ATTEMPT_TIMEOUT_MS;

  const groqModels = groqKey
    ? [
        { modelName: 'openai/gpt-oss-120b', provider: 'groq', timeoutMs },
        { modelName: 'llama-3.1-8b-instant', provider: 'groq', timeoutMs },
      ]
    : [];

  const googleModels = googleKey
    ? [
        { modelName: 'gemini-flash-lite-latest', provider: 'google', timeoutMs },
        { modelName: 'gemini-3.1-flash-lite', provider: 'google', timeoutMs },
      ]
    : [];

  let ordered = [];
  if (options.multimodalOnly) {
    ordered = [...googleModels];
  } else if (options.primaryModel) {
    const pProvider = getProviderForModel(options.primaryModel);
    const primaryEntry = { modelName: options.primaryModel, provider: pProvider, timeoutMs };
    const rest = [...groqModels, ...googleModels].filter(
      (c) => c.modelName !== options.primaryModel
    );
    ordered = [primaryEntry, ...rest];
  } else if (options.preferGoogle) {
    ordered = [...googleModels, ...groqModels];
  } else {
    ordered = [...groqModels, ...googleModels];
  }

  const healthy = ordered.filter((c) => !isModelCircuitOpen(c.modelName));
  return healthy.length > 0 ? healthy : ordered;
}

/**
 * Universal Fault-Tolerant Execution Kernel with Instant Failover & Circuit Breaker
 */
export async function executeWithFallback(operationFn, options = {}) {
  const candidates = buildCloudLadder(options);

  let fallbackTriggered = false;
  let fallbackReason = null;
  let lastError = null;

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    const isFallback = i > 0;
    const timeoutMs = candidate.timeoutMs || options.timeoutMs || DEFAULT_ATTEMPT_TIMEOUT_MS;
    const t0 = Date.now();

    try {
      const modelInstance = getModelInstance(candidate.modelName, candidate.provider, options);
      const signal = AbortSignal.timeout(timeoutMs);

      const result = await operationFn({
        model: modelInstance,
        modelName: candidate.modelName,
        provider: candidate.provider,
        signal,
        timeoutMs,
        isFallback,
      });

      const latencyMs = Date.now() - t0;
      recordModelSuccess(candidate.modelName);
      quotaTracker.recordRequest(candidate.modelName);

      const meta = {
        modelUsed: candidate.modelName,
        provider: candidate.provider,
        fallbackTriggered,
        fallbackReason,
        latencyMs,
        quota: quotaTracker.getStats(candidate.modelName),
      };

      broadcastQuotaUpdate({
        type: 'ai_request_success',
        meta,
      });

      return { result, meta };
    } catch (err) {
      lastError = err;
      quotaTracker.recordFailure(candidate.modelName);
      recordModelFailure(candidate.modelName, err);

      if (i < candidates.length - 1) {
        const nextCandidate = candidates[i + 1];
        fallbackTriggered = true;
        fallbackReason = translateFallbackReason(
          err,
          candidate.provider,
          nextCandidate.provider,
          nextCandidate.modelName
        );
        console.warn(
          `[llmClient] ⚠️ فشل ${candidate.provider} (${candidate.modelName}): ${err.message}\n` +
          `   ↪ سبب التحويل: ${fallbackReason}\n` +
          `   ↪ الانتقال الفوري إلى: ${nextCandidate.provider} (${nextCandidate.modelName})`
        );

        broadcastQuotaUpdate({
          type: 'ai_fallback_triggered',
          failedModel: candidate.modelName,
          failedProvider: candidate.provider,
          nextModel: nextCandidate.modelName,
          nextProvider: nextCandidate.provider,
          reason: fallbackReason,
        });

        continue;
      }
    }
  }

  throw lastError;
}

/**
 * generateText with Fallback, Timeout and Quota tracking
 */
export async function generateTextWithFallback({
  prompt,
  messages,
  system,
  tools,
  maxSteps,
  temperature,
  primaryModel,
  timeoutMs = 6000,
  googleApiKeyOverride,
  groqApiKeyOverride,
  ...extra
}) {
  return executeWithFallback(
    async ({ model, signal }) => {
      const callParams = {
        model,
        abortSignal: signal,
        maxRetries: 0,
        ...extra,
      };

      if (prompt !== undefined) callParams.prompt = prompt;
      if (messages !== undefined) callParams.messages = messages;
      if (system !== undefined) callParams.system = system;
      if (tools !== undefined) callParams.tools = tools;
      if (maxSteps !== undefined) {
        callParams.maxSteps = maxSteps;
        callParams.stopWhen = extra.stopWhen || stepCountIs(maxSteps);
      }
      if (temperature !== undefined) callParams.temperature = temperature;

      return await generateText(callParams);
    },
    { primaryModel, timeoutMs, googleApiKeyOverride, groqApiKeyOverride }
  );
}

/**
 * generateObject with Fallback, Timeout and Quota tracking
 */
export async function generateObjectWithFallback({
  prompt,
  messages,
  system,
  schema,
  temperature,
  primaryModel,
  timeoutMs = 6000,
  googleApiKeyOverride,
  groqApiKeyOverride,
  ...extra
}) {
  return executeWithFallback(
    async ({ model, signal }) => {
      const callParams = {
        model,
        schema,
        abortSignal: signal,
        maxRetries: 0,
        ...extra,
      };

      if (prompt !== undefined) callParams.prompt = prompt;
      if (messages !== undefined) callParams.messages = messages;
      if (system !== undefined) callParams.system = system;
      if (temperature !== undefined) callParams.temperature = temperature;

      return await generateObject(callParams);
    },
    { primaryModel, timeoutMs, googleApiKeyOverride, groqApiKeyOverride }
  );
}
