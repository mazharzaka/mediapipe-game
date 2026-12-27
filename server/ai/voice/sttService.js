// Voice Core - STT: Groq Whisper (whisper-large-v3-turbo), Arabic. Standalone & reusable.
export const STT_MODEL = 'whisper-large-v3-turbo';
export const STT_LANGUAGE = 'ar';
export const GROQ_STT_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';

export const DEFAULT_DICTIONARY_PROMPT =
  'زازا، ظاظا، كروم، يوتيوب، النوت باد، الرسام، الآلة الحاسبة، افتح، اقفل، صوت، وطي، علي، اكتم، سكرين شوت، الديسكتوب، الداونلودز، المستندات، دقة الشاشة، النافذة، كبر، صغر، يمين، شمال، PDF، حالة الجهاز، الرامات، الوضع الليلي، السماعات، الهيدفون، فول سكرين';

function extFromMime(mimeType = '') {
  if (mimeType.includes('ogg')) return 'ogg';
  if (mimeType.includes('mp4') || mimeType.includes('m4a')) return 'mp4';
  if (mimeType.includes('wav')) return 'wav';
  return 'webm';
}

/**
 * Transcribes base64 audio via Groq Whisper.
 * @returns {Promise<string>} transcribed text
 * Throws an Error with `.status` on failure.
 */
export async function transcribeAudio({
  audioBase64,
  mimeType = 'audio/webm',
  dictionaryPrompt = DEFAULT_DICTIONARY_PROMPT,
  apiKey = process.env.GROQ_API_KEY,
  timeoutMs = 20000,
} = {}) {
  if (!audioBase64 || typeof audioBase64 !== 'string') {
    throw Object.assign(new Error('Missing audioBase64'), { status: 400 });
  }
  if (!apiKey) {
    throw Object.assign(new Error('GROQ_API_KEY_MISSING'), { status: 503 });
  }

  const buffer = Buffer.from(audioBase64, 'base64');
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType }), `recording.${extFromMime(mimeType)}`);
  form.append('model', STT_MODEL);
  form.append('language', STT_LANGUAGE);
  form.append('prompt', dictionaryPrompt || DEFAULT_DICTIONARY_PROMPT);
  form.append('response_format', 'json');
  form.append('temperature', '0');

  const res = await fetch(GROQ_STT_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw Object.assign(new Error(errText || 'Groq Whisper failed'), { status: res.status });
  }
  const data = await res.json();
  return (data?.text || '').trim();
}

/** Express handler for POST /api/zaza/transcribe */
export async function transcribeHandler(req, res) {
  try {
    const { audioBase64, mimeType, dictionaryPrompt } = req.body || {};
    const text = await transcribeAudio({ audioBase64, mimeType, dictionaryPrompt });
    res.json({ text });
  } catch (err) {
    console.error('[ZAZA Transcribe Error]:', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
}
