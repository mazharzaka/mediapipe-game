import { Communicate } from "edge-tts-universal";

const DEFAULT_VOICE = "ar-EG-ShakirNeural";
const MAX_CACHE_SIZE = 50;
const ttsCache = new Map();

/**
 * Cleans text from URLs, emojis, and Markdown formatting before TTS synthesis.
 */
export function cleanTextForTts(rawText) {
  if (!rawText || typeof rawText !== "string") return "";
  return rawText
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~#>|[\]()]/g, " ")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizeForSpeech(rawText) {
  return cleanTextForTts(rawText);
}

/**
 * Synthesizes Egyptian Arabic speech as an MP3 Buffer (audio/mpeg).
 * Default voice: ar-EG-ShakirNeural (Egyptian male, natural, free, zero API keys).
 * Uses an in-memory LRU-like cache for the last 50 sentences.
 * Fails fast after 4s if Microsoft's TTS endpoint is slow or offline.
 */
export async function synthesizeEgyptianSpeech(rawText, voice = DEFAULT_VOICE) {
  const cleaned = cleanTextForTts(rawText);
  if (!cleaned) {
    throw new Error("Empty text after cleaning");
  }

  const cacheKey = `${cleaned}::${voice}`;
  if (ttsCache.has(cacheKey)) {
    const cached = ttsCache.get(cacheKey);
    // Refresh insertion order
    ttsCache.delete(cacheKey);
    ttsCache.set(cacheKey, cached);
    return cached;
  }

  const TTS_HARD_TIMEOUT_MS = 3500;
  const controller = new AbortController();
  let timeoutId;

  const synthesisPromise = (async () => {
    const communicate = new Communicate(cleaned, {
      voice,
      connectionTimeout: TTS_HARD_TIMEOUT_MS,
      signal: controller.signal,
    });

    const chunks = [];
    for await (const chunk of communicate.stream()) {
      if (controller.signal.aborted) {
        throw new Error("TTS synthesis aborted due to hard timeout");
      }
      if (chunk.type === "audio" && chunk.data) {
        chunks.push(Buffer.isBuffer(chunk.data) ? chunk.data : Buffer.from(chunk.data));
      }
    }
    return chunks;
  })();

  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      reject(new Error(`Edge TTS hard timeout after ${TTS_HARD_TIMEOUT_MS}ms`));
    }, TTS_HARD_TIMEOUT_MS);
  });

  let chunks;
  try {
    chunks = await Promise.race([synthesisPromise, timeoutPromise]);
  } finally {
    clearTimeout(timeoutId);
  }

  const buffer = Buffer.concat(chunks);
  if (buffer.length === 0) {
    throw new Error("edge-tts-universal returned empty audio buffer");
  }

  if (ttsCache.size >= MAX_CACHE_SIZE) {
    const oldestKey = ttsCache.keys().next().value;
    ttsCache.delete(oldestKey);
  }
  ttsCache.set(cacheKey, buffer);

  return buffer;
}
