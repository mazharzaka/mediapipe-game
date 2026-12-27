import { useState, useEffect, useRef, useCallback } from "react";
import { socket } from "../socket";

// Wake Word Variations & Regexes matching all Egyptian Arabic & English phonetic forms of "ZAZA — ظاظا"
const WAKE_WORD_VARIANTS = [
  "ظاظا", "ظاظه", "ظاظة", "زازا", "زازه", "زازة",
  "زوزو", "زوزه", "زوزة", "ذاذا", "سازه", "زاقا",
  "زاكا", "زكا", "زكى", "زكي", "زادكا",
  "ZAZA", "zaza", "Zozo", "zozo", "Zaka", "zaka", "Zaqa",
];

const WAKE_WORD_DETECT_REGEX =
  /(?:^|\s)(?:(?:إيه|ايه|ألو|الو|يا|ازيك|إزيك|هاي|هالو|hey|hi|ok|okay|yo)\s+)*(?:ظاظا|ظاظه|ظاظة|زازا|زازه|زازة|زوزو|زوزه|زوزة|ذاذا|سازه|زاقا|زاكا|زكا|زكى|زكي|زادكا|zaza|zozo|zaka|zaqa)(?=$|\s|[،,!\.\?])/i;
const WAKE_WORD_STRIP_REGEX =
  /^(?:(?:إيه|ايه|ألو|الو|يا|ازيك|إزيك|هاي|هالو|hey|hi|ok|okay|yo)\s+)*(?:ظاظا|ظاظه|ظاظة|زازا|زازه|زازة|زوزو|زوزه|زوزة|ذاذا|سازه|زاقا|زاكا|زكا|زكى|زكي|زادكا|zaza|zozo|zaka|zaqa)[،,!\.\?\s]*/i;

const ZAZA_GREETINGS = [
  "إيه يا برنس، إيه الأخبار؟",
  "إيه يا كبير، عامل إيه، إيه أخبارك؟",
  "أؤمر يا صاحبي، ظاظا معاك!",
  "عيوني ليك يا هندسة، قول عايز إيه؟",
];

function extractAfterWakeWord(rawPiece) {
  const trimmed = String(rawPiece || "").trim();
  if (!trimmed) return "";
  if (WAKE_WORD_STRIP_REGEX.test(trimmed)) {
    return trimmed.replace(WAKE_WORD_STRIP_REGEX, "").trim();
  }
  const match = trimmed.match(WAKE_WORD_DETECT_REGEX);
  if (match && typeof match.index === "number") {
    const fromWake = trimmed.slice(match.index).trim();
    return fromWake.replace(WAKE_WORD_STRIP_REGEX, "").trim();
  }
  return trimmed;
}

/**
 * ASR Normalizer for Egyptian Arabic Web Speech API transcripts:
 * Fixes hamzas, split words ("افتح ال يوتيوب" -> "افتح اليوتيوب"), misheard platforms ("اليوتوب" -> "اليوتيوب"),
 * tech terms ("فلاش لايت" -> "flash-lite"), and fused colloquial verbs ("هاتلي" -> "هات لي").
 */
function normalizeArabicSpeech(text) {
  if (!text || typeof text !== "string") return "";
  return text
    .trim()
    .replace(/[\u064B-\u065F\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/(?:^|\s)ال\s+(يوتيوب|يوتوب|شاش[ةه]|صوت|فيديو|تاب|يمين|شمال|يسار)/gi, " ال$1")
    .replace(/\b(?:ال)?يوتوب\b/gi, "اليوتيوب")
    .replace(/\bيوتيوب\b/gi, "اليوتيوب")
    .replace(/\bفلاش\s*لايت\b/gi, "flash-lite")
    .replace(/\bفي\s+اس\s+كود\b/gi, "VS Code")
    .replace(/\bهاتلي\b/gi, "هات لي")
    .replace(/\bافتحلي\b/gi, "افتح لي")
    .replace(/\bشغلي\b/gi, "شغل لي")
    .replace(/\bعلي\s+شويه\b/gi, "علي شوية")
    .replace(/\bوطي\s+شويه\b/gi, "وطي شوية")
    .replace(/\s+/g, " ")
    .trim();
}

// 10-minute Anti-Prank Auto-Disarm timeout (600,000 ms)
const ZAKA_AUTO_DISARM_MS = 10 * 60 * 1000;
// 6-second awake window after saying "ظاظا" alone before returning to standby
const ZAKA_AWAKE_WINDOW_MS = 6000;
// 2500ms (2.5s) Balanced Silence Commit Delay so user is not cut off mid-sentence
const SILENCE_DEBOUNCE_MS = 2500;
// 250ms safe cooldown after abort()/TTS end before starting a fresh SpeechRecognition session
const RECOGNITION_RESTART_DELAY_MS = 250;

export default function AiAgentTab() {
  const [inputText, setInputText] = useState("");
  const [messages, setMessages] = useState([
    {
      role: "assistant",
      content:
        'أهلاً بيك يا باشا! أنا مساعدك الذكي "ZAZA — ظاظا". اضغط المايك في وضع العمل الصامت، أو فعّل "🌙 وضع السهرة (ZAZA - ظاظا)" وقول: "يا ظاظا علي شوية" أو "يا ظاظا افتح لي اليوتيوب".',
      tools: [],
    },
  ]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [currentStreamText, setCurrentStreamText] = useState("");
  const [currentTools, setCurrentTools] = useState([]);
  const [pendingAction, setPendingAction] = useState(null);
  const [isMuted, setIsMuted] = useState(false);

  // Voice Recognition & ZAKA Lounge Mode States
  const [isListening, setIsListening] = useState(false);
  const [isZakaMode, setIsZakaMode] = useState(false);
  // zakaPhase: 'off' | 'standby' | 'capturing' | 'disarmed' | 'mic_error'
  const [zakaPhase, setZakaPhase] = useState("off");
  const [liveHeardText, setLiveHeardText] = useState("");
  const [speechError, setSpeechError] = useState("");
  const [speechSupported, setSpeechSupported] = useState(true);

  const recognitionRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const audioUnlockedRef = useRef(false);
  const sharedAudioCtxRef = useRef(null);
  const [micLevel, setMicLevel] = useState(0);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [whisperSuggestion, setWhisperSuggestion] = useState("");
  const [lightboxShot, setLightboxShot] = useState(null);
  const userEditedRef = useRef(false);

  const unlockAudio = useCallback(() => {
    if (audioUnlockedRef.current || typeof window === "undefined") return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        if (!sharedAudioCtxRef.current) {
          sharedAudioCtxRef.current = new AudioCtx();
        }
        if (sharedAudioCtxRef.current.state === "suspended") {
          sharedAudioCtxRef.current.resume().catch(() => { });
        }
        const buffer = sharedAudioCtxRef.current.createBuffer(1, 1, 22050);
        const source = sharedAudioCtxRef.current.createBufferSource();
        source.buffer = buffer;
        source.connect(sharedAudioCtxRef.current.destination);
        source.start(0);
      }
      audioUnlockedRef.current = true;
    } catch (_) { }
  }, []);

  useEffect(() => {
    const onFirstGesture = () => unlockAudio();
    window.addEventListener("pointerdown", onFirstGesture, { once: true, passive: true });
    window.addEventListener("keydown", onFirstGesture, { once: true, passive: true });
    return () => {
      window.removeEventListener("pointerdown", onFirstGesture);
      window.removeEventListener("keydown", onFirstGesture);
    };
  }, [unlockAudio]);

  const transcribeAudioBlob = useCallback(async (blob) => {
    if (!blob || blob.size === 0) return "";
    setIsTranscribing(true);
    try {
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
          const result = String(reader.result || "");
          resolve(result.includes(",") ? result.split(",")[1] : result);
        };
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
      const res = await fetch("/api/zaza/transcribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ audioBase64: base64, mimeType: blob.type || "audio/webm" }),
      });
      if (!res.ok) return "";
      const data = await res.json();
      return (data?.text || "").trim();
    } catch (_) {
      return "";
    } finally {
      setIsTranscribing(false);
    }
  }, []);
  const [isManualRecording, setIsManualRecording] = useState(false);
  const [manualRecordSeconds, setManualRecordSeconds] = useState(0);
  const manualStopModeRef = useRef("review");
  const manualStreamRef = useRef(null);
  const manualRecordTimerRef = useRef(null);
  const manualRecognitionRef = useRef(null);
  const manualAudioCtxRef = useRef(null);
  const manualSourceRef = useRef(null);
  const manualLevelRafRef = useRef(null);

  const MAX_MANUAL_RECORD_SECONDS = 120;

  const formatRecordTime = (secs) => {
    const m = String(Math.floor(secs / 60)).padStart(2, "0");
    const s = String(secs % 60).padStart(2, "0");
    return `${m}:${s}`;
  };

  const clearManualRecordTimer = () => {
    if (manualRecordTimerRef.current) {
      clearInterval(manualRecordTimerRef.current);
      manualRecordTimerRef.current = null;
    }
  };

  const stopManualSpeechPreview = () => {
    const rec = manualRecognitionRef.current;
    manualRecognitionRef.current = null;
    if (rec) {
      try {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        rec.stop();
      } catch (_) {
        try {
          rec.abort();
        } catch (__) { }
      }
    }
  };

  const stopManualLevelMeter = () => {
    if (manualLevelRafRef.current) {
      cancelAnimationFrame(manualLevelRafRef.current);
      manualLevelRafRef.current = null;
    }
    try {
      manualSourceRef.current?.disconnect();
    } catch (_) { }
    manualSourceRef.current = null;
    if (manualAudioCtxRef.current) {
      try {
        if (manualAudioCtxRef.current.state !== "closed") {
          manualAudioCtxRef.current.close().catch(() => { });
        }
      } catch (_) { }
      manualAudioCtxRef.current = null;
    }
    setMicLevel(0);
  };

  const startManualLevelMeter = (stream) => {
    stopManualLevelMeter();
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx || !stream) return;
      const ctx = new AudioCtx();
      if (ctx.state === "suspended") {
        ctx.resume().catch(() => { });
      }
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const dataArray = new Uint8Array(analyser.frequencyBinCount);

      manualAudioCtxRef.current = ctx;
      manualSourceRef.current = source;

      const tick = () => {
        if (!manualAudioCtxRef.current) return;
        analyser.getByteTimeDomainData(dataArray);
        let sumSq = 0;
        for (let i = 0; i < dataArray.length; i += 1) {
          const norm = (dataArray[i] - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / dataArray.length);
        const level = Math.min(100, Math.round(rms * 320));
        setMicLevel(level);
        manualLevelRafRef.current = requestAnimationFrame(tick);
      };
      manualLevelRafRef.current = requestAnimationFrame(tick);
    } catch (_) { }
  };

  const startManualSpeechPreview = () => {
    stopManualSpeechPreview();
    try {
      const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SpeechRecognition) return;
      const rec = new SpeechRecognition();
      rec.lang = "ar-EG";
      rec.interimResults = true;
      rec.continuous = true;

      let committed = "";
      rec.onresult = (event) => {
        if (userEditedRef.current) return;
        let interim = "";
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const transcript = event.results[i]?.[0]?.transcript || "";
          if (event.results[i].isFinal) {
            committed = `${committed} ${transcript}`.trim();
          } else {
            interim += transcript;
          }
        }
        const combined = `${committed} ${interim}`.trim();
        if (combined && !userEditedRef.current) {
          setInputText(combined);
          if (inputRef.current) {
            syncTextareaHeight(inputRef.current);
          }
        }
      };
      rec.onerror = () => { };
      rec.onend = () => {
        if (manualRecognitionRef.current === rec) {
          manualRecognitionRef.current = null;
        }
      };
      manualRecognitionRef.current = rec;
      rec.start();
    } catch (_) {
      manualRecognitionRef.current = null;
    }
  };

  const releaseManualStream = () => {
    clearManualRecordTimer();
    stopManualSpeechPreview();
    stopManualLevelMeter();
    try {
      manualStreamRef.current?.getTracks().forEach((t) => t.stop());
    } catch (_) { }
    manualStreamRef.current = null;
  };

  // Manual mic: MediaRecorder -> /api/zaza/transcribe (Groq Whisper). No auto-send on silence.
  useEffect(() => {
    return () => {
      stopManualSpeechPreview();
      releaseManualStream();
    };
  }, []);

  // Manual mic: MediaRecorder -> /api/zaza/transcribe (Groq Whisper) + parallel SpeechRecognition live preview.
  const startManualRecording = async () => {
    if (isManualRecording || isTranscribing) return;
    userEditedRef.current = false;
    setWhisperSuggestion("");
    setSpeechError("");
    const insecureMsg = getInsecureOriginWarning();
    if (insecureMsg) {
      setSpeechError(insecureMsg);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setSpeechError("المتصفح لا يدعم تسجيل الصوت (MediaRecorder).");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      manualStreamRef.current = stream;
      const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"].find(
        (m) => MediaRecorder.isTypeSupported?.(m),
      );
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      audioChunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) audioChunksRef.current.push(e.data);
      };
      recorder.onstop = async () => {
        const mode = manualStopModeRef.current;
        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || mime || "audio/webm" });
        audioChunksRef.current = [];
        mediaRecorderRef.current = null;
        releaseManualStream();
        setManualRecordSeconds(0);
        if (mode === "cancel") {
          setIsManualRecording(false);
          return;
        }
        try {
          const text = await transcribeAudioBlob(blob);
          const fallbackLive = (inputRef.current?.value || "").trim();
          if (!text) {
            setSpeechError("⚠️ لم يتم التقاط كلام واضح. حاول مرة أخرى.");
            if (mode === "send" && fallbackLive) {
              handleSendMessageRef.current?.(fallbackLive);
            } else if (!fallbackLive) {
              setSpeechError("⚠️ لم يتم التقاط كلام واضح. حاول مرة أخرى.");
            }
          } else if (mode === "send") {
            handleSendMessageRef.current?.(text);
          } else if (!userEditedRef.current) {
            const current = (inputRef.current?.value || "").trim();
            if (!current) {
              if (!fallbackLive) {
                setInputText(text);
              } else if (current !== text.trim()) {
              } else if (fallbackLive !== text.trim()) {
                setWhisperSuggestion(text);
              }
            }
          } catch (_) {
            setSpeechError("⚠️ فشل تحويل الصوت لنص.");
          } finally {
            setIsManualRecording(false);
          }
        };
        mediaRecorderRef.current = recorder;
        recorder.start();
        startManualLevelMeter(stream);
        startManualSpeechPreview();
        setManualRecordSeconds(0);
        setIsManualRecording(true);
        clearManualRecordTimer();
        manualRecordTimerRef.current = setInterval(() => {
          setManualRecordSeconds((prev) => {
            const next = prev + 1;
            if (next >= MAX_MANUAL_RECORD_SECONDS) {
              clearManualRecordTimer();
              setSpeechError("⏱️ تم إيقاف التسجيل تلقائياً عند الحد الأقصى (دقيقتان) وتفريغ النص للمراجعة.");
              stopManualRecording("review");
            }
            return next;
          });
        }, 1000);
      } catch (err) {
        releaseManualStream();
        mediaRecorderRef.current = null;
        setManualRecordSeconds(0);
        setIsManualRecording(false);
        setSpeechError(`⚠️ تعذر بدء المايكروفون (${err?.name || "خطأ"}).`);
      }
    };

    const stopManualRecording = (mode = "review") => {
      manualStopModeRef.current = mode;
      clearManualRecordTimer();
      const rec = mediaRecorderRef.current;
      try {
        if (rec && rec.state !== "inactive") {
          rec.stop();
          return;
        }
      } catch (_) { }
      releaseManualStream();
      setManualRecordSeconds(0);
      setIsManualRecording(false);
    };
    const handleSendMessageRef = useRef(null);

    const unlockedAudioRef = useRef(null);
    const isListeningRef = useRef(false);
    const isZakaModeRef = useRef(false);
    const zakaPhaseRef = useRef("off");
    const committedTextRef = useRef("");
    const finalTranscriptRef = committedTextRef;
    const latestInterimRef = useRef("");
    const silenceTimerRef = useRef(null);
    const zakaAwakeTimerRef = useRef(null);
    const autoDisarmTimerRef = useRef(null);
    const modeSwitchTimerRef = useRef(null);
    const isUserStoppedRef = useRef(true);
    const isSilenceCompletedRef = useRef(false);
    const sendMessageRef = useRef(null);
    const lastSentCommandRef = useRef({ text: "", at: 0 });
    const wakeLockRef = useRef(null);
    const audioCtxRef = useRef(null);
    const isSpeakingRef = useRef(false);
    const ttsResumeTimerRef = useRef(null);
    const wakeGreetingTimerRef = useRef(null);
    const micConstraintStreamRef = useRef(null);
    const speakReplyRef = useRef(null);
    const speakEgyptianRef = useRef(null);
    const currentAudioRef = useRef(null);

    const [socketStatus, setSocketStatus] = useState(socket.connected);
    const [showMagnifier, setShowMagnifier] = useState(false);
    const [showQuickChips, setShowQuickChips] = useState(false);

    // AI Quota Tracking State (RPM vs Daily)
    const [quotaStatus, setQuotaStatus] = useState(null);
    const [quotaAlert, setQuotaAlert] = useState(null);
    const [currentRouteInfo, setCurrentRouteInfo] = useState(null);

    const chatBottomRef = useRef(null);
    const inputRef = useRef(null);
    const touchStartRef = useRef(null);

    // Gentle 2-tone confirmation chime using Web Audio API when "زاقا" wake word is detected
    const playZakaChime = useCallback(() => {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        if (!audioCtxRef.current) {
          audioCtxRef.current = new AudioCtx();
        }
        const ctx = audioCtxRef.current;
        if (ctx.state === "suspended") {
          ctx.resume().catch(() => { });
        }

        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();

        osc.type = "sine";
        osc.frequency.setValueAtTime(523.25, now); // C5
        osc.frequency.setValueAtTime(783.99, now + 0.08); // G5

        gain.gain.setValueAtTime(0.001, now);
        gain.gain.exponentialRampToValueAtTime(0.08, now + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.19);

        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.2);
      } catch (_) { }
    }, []);

    // Acquire or release Screen Wake Lock for ZAKA Lounge Mode
    const requestScreenWakeLock = useCallback(async () => {
      if (!("wakeLock" in navigator)) return;
      try {
        if (wakeLockRef.current) {
          await wakeLockRef.current.release().catch(() => { });
        }
        wakeLockRef.current = await navigator.wakeLock.request("screen");
      } catch (_) { }
    }, []);

    const releaseScreenWakeLock = useCallback(async () => {
      if (wakeLockRef.current) {
        try {
          await wakeLockRef.current.release();
        } catch (_) { }
        wakeLockRef.current = null;
      }
    }, []);

    // Clear timers helpers
    const clearSilenceTimer = useCallback(() => {
      if (silenceTimerRef.current) {
        clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = null;
      }
    }, []);

    const clearZakaAwakeTimer = useCallback(() => {
      if (zakaAwakeTimerRef.current) {
        clearTimeout(zakaAwakeTimerRef.current);
        zakaAwakeTimerRef.current = null;
      }
    }, []);

    const clearAutoDisarmTimer = useCallback(() => {
      if (autoDisarmTimerRef.current) {
        clearTimeout(autoDisarmTimerRef.current);
        autoDisarmTimerRef.current = null;
      }
    }, []);

    // Disarm ZAKA mode automatically after 10 minutes of zero commands & zero touches
    const disarmZakaForSafety = useCallback(() => {
      clearSilenceTimer();
      clearZakaAwakeTimer();
      clearAutoDisarmTimer();
      isUserStoppedRef.current = true;
      isListeningRef.current = false;
      setIsListening(false);
      zakaPhaseRef.current = "disarmed";
      setZakaPhase("disarmed");
      finalTranscriptRef.current = "";
      latestInterimRef.current = "";
      releaseScreenWakeLock();

      try {
        recognitionRef.current?.stop();
      } catch (_) { }

      setSpeechError(
        "🛡️ تم إيقاف الاستماع التلقائي لـ (ZAZA — ظاظا) بعد 10 دقائق من عدم النشاط لحماية خصوصيتك.",
      );
    }, [
      clearSilenceTimer,
      clearZakaAwakeTimer,
      clearAutoDisarmTimer,
      releaseScreenWakeLock,
    ]);

    // Reset the 10-minute Anti-Prank Auto-Disarm timer on valid wake word or user touch
    const resetZakaAutoDisarmTimer = useCallback(() => {
      if (!isZakaModeRef.current || zakaPhaseRef.current === "disarmed") return;
      clearAutoDisarmTimer();
      autoDisarmTimerRef.current = setTimeout(() => {
        disarmZakaForSafety();
      }, ZAKA_AUTO_DISARM_MS);
    }, [clearAutoDisarmTimer, disarmZakaForSafety]);

    // Auto-resize textarea from 1 row up to max 3 rows (~84px)
    const syncTextareaHeight = useCallback((el) => {
      const target = el || inputRef.current;
      if (!target) return;
      target.style.height = "auto";
      const clamped = Math.min(Math.max(target.scrollHeight, 42), 88);
      target.style.height = `${clamped}px`;
    }, []);

    useEffect(() => {
      syncTextareaHeight();
    }, [inputText, syncTextareaHeight]);

    // Re-acquire screen wake lock if phone tab returns to foreground while ZAKA mode is armed
    useEffect(() => {
      const handleVisibility = () => {
        if (
          document.visibilityState === "visible" &&
          isZakaModeRef.current &&
          zakaPhaseRef.current !== "disarmed"
        ) {
          requestScreenWakeLock();
        }
      };
      document.addEventListener("visibilitychange", handleVisibility);
      return () =>
        document.removeEventListener("visibilitychange", handleVisibility);
    }, [requestScreenWakeLock]);

    // Monitor socket connection
    useEffect(() => {
      const handleConnect = () => setSocketStatus(true);
      const handleDisconnect = () => setSocketStatus(false);

      socket.on("connect", handleConnect);
      socket.on("disconnect", handleDisconnect);

      return () => {
        socket.off("connect", handleConnect);
        socket.off("disconnect", handleDisconnect);
      };
    }, []);

    // Auto-scroll chat to latest message
    useEffect(() => {
      chatBottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }, [messages, currentStreamText, isStreaming, pendingAction]);

    // Socket listeners for streaming AI responses & errors
    const speakEgyptian = useCallback(
      async (text, audioBase64 = null) => {
        if (isMuted) return;
        if (!text || typeof text !== "string" || !text.trim()) return;

        const cleanText = String(text)
          .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, " ")
          .replace(/[✓✕⚠️⚡🛡️🎙️🔊🔉🔇⏯️⬇️⬆️🍿🌙🤖🎯]/g, " ")
          .replace(/\*\*/g, " ")
          .replace(/^#{1,6}\s/gm, " ")
          .replace(/`([^`]*)`/g, "$1")
          .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
          .replace(/\s+/g, " ")
          .trim();
        if (!cleanText) return;

        try {
          if (currentAudioRef.current) {
            currentAudioRef.current.pause();
            currentAudioRef.current.src = "";
            currentAudioRef.current = null;
          }
          window.speechSynthesis.cancel();
        } catch (_) { }

        const fallbackSpeak = () => {
          if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
          const utterance = new SpeechSynthesisUtterance(cleanText);
          utterance.lang = "ar-EG";
          utterance.pitch = 1.0;
          utterance.rate = 1.0;
          const voices = window.speechSynthesis.getVoices() || [];
          const selectedVoice =
            voices.find((v) => /salma/i.test(v.name)) ||
            voices.find((v) => /shakir/i.test(v.name)) ||
            voices.find((v) => /ar-EG/i.test(v.lang || "")) ||
            voices.find((v) => /^ar\b/i.test(v.lang || "")) ||
            null;
          if (selectedVoice) {
            utterance.voice = selectedVoice;
            utterance.lang = selectedVoice.lang || "ar-EG";
          }
          utterance.onend = () => {
            try {
              window.speechSynthesis.cancel();
            } catch (_) { }
          };
          window.speechSynthesis.speak(utterance);
        };

        const playAudioSrc = async (src, revokeUrl = null) => {
          const audio = unlockedAudioRef.current || new Audio();
          unlockedAudioRef.current = audio;
          currentAudioRef.current = audio;
          audio.src = src;
          audio.onended = () => {
            if (revokeUrl) URL.revokeObjectURL(revokeUrl);
            currentAudioRef.current = null;
          };
          audio.onerror = () => {
            if (revokeUrl) URL.revokeObjectURL(revokeUrl);
            currentAudioRef.current = null;
            fallbackSpeak();
          };
          await audio.play();
        };

        try {
          if (audioBase64) {
            await playAudioSrc(`data:audio/mpeg;base64,${audioBase64}`);
            return;
          }

          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 4000);

          const res = await fetch("/api/tts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: cleanText, voice: "ar-EG-SalmaNeural" }),
            signal: controller.signal,
          });

          clearTimeout(timeoutId);

          if (!res.ok) throw new Error(`TTS HTTP ${res.status}`);
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          await playAudioSrc(url, url);
        } catch (err) {
          console.warn("[TTS playback failed, using Web Speech fallback]:", err?.message || err);
          fallbackSpeak();
        }
      },
      [isMuted],
    );
    speakEgyptianRef.current = speakEgyptian;

    const pendingTtsTextRef = useRef("");
    const ttsFallbackTimerRef = useRef(null);

    // Watchdog: prevent isStreaming from staying true forever if server/socket hangs
    useEffect(() => {
      if (!isStreaming) return;
      const watchdogId = setTimeout(() => {
        console.warn("[Watchdog] isStreaming exceeded 15000ms without ai_stream_done/ai_error. Resetting.");
        setIsStreaming(false);
      }, 15000);
      return () => clearTimeout(watchdogId);
    }, [isStreaming]);

    useEffect(() => {
      const handleChunk = (data) => {
        setIsStreaming(true);
        if (data?.chunk) {
          setCurrentStreamText((prev) => prev + data.chunk);
        }
        if (data?.toolCompleted) {
          setCurrentTools((prev) => [...prev, data.toolCompleted]);
        }
        if (data?.pendingAction) {
          setPendingAction(data.pendingAction);
        }
      };

      const handleDone = (data) => {
        setIsStreaming(false);
        const finalText = data?.text || currentStreamText;
        const finalTools = data?.executedTools || currentTools;

        if (finalText || finalTools.length > 0) {
          const resolvedTokens =
            typeof data?.debugTrace?.tokens === "number"
              ? data.debugTrace.tokens
              : typeof data?.tokens === "number"
                ? data.tokens
                : typeof data?.usage?.totalTokens === "number"
                  ? data.usage.totalTokens
                  : typeof data?.usage?.total_tokens === "number"
                    ? data.usage.total_tokens
                    : 0;

          const resolvedLatencyMs =
            typeof data?.latencyMs === "number"
              ? data.latencyMs
              : typeof data?.debugTrace?.latencyMs === "number"
                ? data.debugTrace.latencyMs
                : null;

          const rawDomain = data?.debugTrace?.domain || currentRouteInfo?.domain || "chat";
          const normalizedDomain = rawDomain === "youtube" ? "media_control" : rawDomain;

          const trace = data?.debugTrace
            ? {
              ...data.debugTrace,
              domain: normalizedDomain,
              tokens: resolvedTokens,
              latencyMs: resolvedLatencyMs,
            }
            : {
              heardText: currentRouteInfo?.rawText || "",
              cleanText: currentRouteInfo?.cleanText || "",
              domain: normalizedDomain,
              model: data?.model || currentRouteInfo?.targetModel || "gemini-3.1-flash-lite",
              tokens: resolvedTokens,
              latencyMs: resolvedLatencyMs,
            };
          setMessages((prev) => [
            ...prev,
            {
              role: "assistant",
              content: finalText,
              tools: finalTools,
              routeInfo: currentRouteInfo,
              debugTrace: trace,
            },
          ]);
          if (finalText && !data?.error && !data?.requiresConfirmation) {
            if (data?.audioBase64) {
              speakEgyptian(finalText, data.audioBase64);
            } else {
              pendingTtsTextRef.current = finalText;
              if (ttsFallbackTimerRef.current) clearTimeout(ttsFallbackTimerRef.current);
              ttsFallbackTimerRef.current = setTimeout(() => {
                ttsFallbackTimerRef.current = null;
                if (pendingTtsTextRef.current) {
                  const textToSpeak = pendingTtsTextRef.current;
                  pendingTtsTextRef.current = "";
                  if (isZakaModeRef.current) {
                    speakReplyRef.current?.(textToSpeak, { resumePhase: "standby", audioBase64: null });
                  } else {
                    speakEgyptian(textToSpeak, null);
                  }
                }
              }, 4000);
            }
          }
        }

        if (finalText && isZakaModeRef.current && !data?.error && !data?.requiresConfirmation && data?.audioBase64) {
          speakReplyRef.current?.(finalText, {
            resumePhase: "standby",
            audioBase64: data.audioBase64,
          });
        }

        if (data?.pendingAction) {
          setPendingAction(data.pendingAction);
        }

        setCurrentStreamText("");
        setCurrentTools([]);
      };

      const handleRouteInfo = (data) => {
        if (data) {
          setCurrentRouteInfo(data);
        }
      };

      const handleAiError = (data) => {
        setIsStreaming(false);
        const errText = data?.error || "خطأ غير معروف في خادم الذكاء الاصطناعي";
        const code = data?.code || "";
        const isKeyError =
          code === "KEY_MISSING" ||
          code === "API_KEY_INVALID" ||
          /key.*missing|invalid.*key|api_key/i.test(errText);
        const isDemandError =
          code === "HIGH_DEMAND" ||
          code === "OVERLOADED" ||
          /503|high demand|overloaded|quota/i.test(errText);

        let userFacingContent = `⚠️ ${errText}`;
        if (isKeyError) {
          userFacingContent = `⚠️ خطأ في مفتاح الذكاء الاصطناعي:\n${errText}\n\nيرجى التأكد من إضافة GOOGLE_GENERATIVE_AI_API_KEY صحيح في ملف server/.env.`;
        } else if (isDemandError) {
          userFacingContent = `⚠️ سيرفرات الذكاء الاصطناعي عليها ضغط مؤقت، تم تجربة البديل أو أعد المحاولة بعد ثوانٍ.`;
        }

        setSpeechError(
          `[تنبيه]: ${isDemandError ? "سيرفرات الذكاء الاصطناعي عليها ضغط مؤقت" : errText}`,
        );

        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: userFacingContent,
            tools: [],
            isError: true,
          },
        ]);
      };

      const handleActionConfirmed = (data) => {
        setPendingAction(null);
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: data?.success
              ? `✓ ${data.message || "تم تأكيد وتنفيذ الأمر بنجاح."}`
              : `✕ فشل تنفيذ الأمر: ${data?.error || "خطأ غير معروف"}`,
            tools: [],
          },
        ]);
      };

      const handleActionCancelled = (data) => {
        setPendingAction(null);
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: `ℹ️ ${data?.message || "تم إلغاء الأمر بأمان بناءً على رغبتك."}`,
            tools: [],
          },
        ]);
      };

      const handleConfirmationRequired = (data) => {
        if (data) {
          setPendingAction(data);
        }
      };

      const handleTtsAudio = (data) => {
        if (ttsFallbackTimerRef.current) {
          clearTimeout(ttsFallbackTimerRef.current);
          ttsFallbackTimerRef.current = null;
        }
        const textToSpeak = pendingTtsTextRef.current || "";
        pendingTtsTextRef.current = "";
        if (!data?.audioBase64) return;
        try {
          unlockAudio?.();
        } catch (_) { }
        if (isZakaModeRef.current) {
          speakReplyRef.current?.(textToSpeak, {
            resumePhase: "standby",
            audioBase64: data.audioBase64,
          });
        } else {
          speakEgyptian(textToSpeak, data.audioBase64);
        }
      };

      const handleTtsFallback = (data) => {
        if (ttsFallbackTimerRef.current) {
          clearTimeout(ttsFallbackTimerRef.current);
          ttsFallbackTimerRef.current = null;
        }
        const textToSpeak = data?.text || pendingTtsTextRef.current || "";
        pendingTtsTextRef.current = "";
        if (!textToSpeak) return;
        if (isZakaModeRef.current) {
          speakReplyRef.current?.(textToSpeak, { resumePhase: "standby", audioBase64: null });
        } else {
          speakEgyptian(textToSpeak, null);
        }
      };

      const handleDisconnect = () => {
        setIsStreaming(false);
      };

      socket.on("ai_stream_chunk", handleChunk);
      socket.on("ai_stream_done", handleDone);
      socket.on("ai_error", handleAiError);
      socket.on("ai_tts_audio", handleTtsAudio);
      socket.on("ai_tts_fallback", handleTtsFallback);
      socket.on("disconnect", handleDisconnect);
      socket.on("ai_action_confirmed", handleActionConfirmed);
      socket.on("ai_action_cancelled", handleActionCancelled);
      socket.on("ai_confirmation_required", handleConfirmationRequired);
      socket.on("ai_route_info", handleRouteInfo);

      return () => {
        if (ttsFallbackTimerRef.current) {
          clearTimeout(ttsFallbackTimerRef.current);
          ttsFallbackTimerRef.current = null;
        }
        socket.off("ai_stream_chunk", handleChunk);
        socket.off("ai_stream_done", handleDone);
        socket.off("ai_error", handleAiError);
        socket.off("ai_tts_audio", handleTtsAudio);
        socket.off("ai_tts_fallback", handleTtsFallback);
        socket.off("disconnect", handleDisconnect);
        socket.off("ai_action_confirmed", handleActionConfirmed);
        socket.off("ai_action_cancelled", handleActionCancelled);
        socket.off("ai_confirmation_required", handleConfirmationRequired);
        socket.off("ai_route_info", handleRouteInfo);
      };
    }, [currentStreamText, currentTools, currentRouteInfo]);

    // Listen for live screenshots emitted by screen_workspace (zaza:screenshot)
    useEffect(() => {
      const handleScreenshot = (payload) => {
        if (!payload?.dataUrl) return;
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: "📸 لقطة الشاشة الحالية:",
            screenshot: payload,
            tools: [{ name: "screen_workspace" }],
          },
        ]);
      };
      socket.on("zaza:screenshot", handleScreenshot);
      return () => {
        socket.off("zaza:screenshot", handleScreenshot);
      };
    }, []);

    // Listen to live AI quota updates and fallback alerts from server
    useEffect(() => {
      const handleQuotaStatus = (data) => {
        if (data?.quotaStats) {
          setQuotaStatus(data.quotaStats);
        }
        if (data?.type === "ai_fallback_triggered" && data.reason) {
          setQuotaAlert(`⚠️ تم التحويل إلى ${data.nextModel}: ${data.reason}`);
          setTimeout(() => setQuotaAlert(null), 6000);
        }
      };

      socket.on("ai_quota_status", handleQuotaStatus);
      return () => {
        socket.off("ai_quota_status", handleQuotaStatus);
      };
    }, []);

    const clearModeSwitchTimer = useCallback(() => {
      if (modeSwitchTimerRef.current) {
        clearTimeout(modeSwitchTimerRef.current);
        modeSwitchTimerRef.current = null;
      }
    }, []);

    const clearTtsResumeTimer = useCallback(() => {
      if (ttsResumeTimerRef.current) {
        clearTimeout(ttsResumeTimerRef.current);
        ttsResumeTimerRef.current = null;
      }
    }, []);

    const clearWakeGreetingTimer = useCallback(() => {
      if (wakeGreetingTimerRef.current) {
        clearTimeout(wakeGreetingTimerRef.current);
        wakeGreetingTimerRef.current = null;
      }
    }, []);

    // Enable WebRTC echoCancellation + noiseSuppression for hands-free wireless headset / distant mic
    const enableHandsFreeAudioConstraints = useCallback(async () => {
      if (!navigator?.mediaDevices?.getUserMedia) return;
      try {
        if (micConstraintStreamRef.current) {
          return;
        }
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        micConstraintStreamRef.current = stream;
      } catch (_) {
        // Non-fatal: SpeechRecognition can still operate with browser defaults
      }
    }, []);

    const releaseHandsFreeAudioConstraints = useCallback(() => {
      if (micConstraintStreamRef.current) {
        try {
          micConstraintStreamRef.current.getTracks().forEach((t) => t.stop());
        } catch (_) { }
        micConstraintStreamRef.current = null;
      }
    }, []);

    // Egyptian Male TTS (POST /api/zaza/tts -> ar-EG-ShakirNeural, fallback to Web Speech) + Headset Anti-Echo + 6s Watchdog
    const speakReply = useCallback(
      async (rawText, options = {}) => {
        if (typeof window === "undefined") return;
        const cleanSpeech = String(rawText || "")
          .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, " ")
          .replace(/[✓✕⚠️⚡🛡️🎙️🔊🔉🔇⏯️⬇️⬆️🍿🌙🤖🎯]/g, " ")
          .replace(/\(\+?-?\d+%?[^)]*\)/g, " ")
          .replace(/\s+/g, " ")
          .trim();

        if (!cleanSpeech) return;

        clearTtsResumeTimer();

        // Pre-emptively pause recognition before speaking to guarantee zero echo capture (Anti-Echo)
        isSpeakingRef.current = true;
        isUserStoppedRef.current = true;
        isListeningRef.current = false;
        setIsListening(false);
        clearModeSwitchTimer();
        try {
          recognitionRef.current?.abort();
        } catch (_) { }

        let resumed = false;
        let watchdogTimer = null;

        const resumeAfterSpeech = () => {
          if (resumed) return;
          resumed = true;
          if (watchdogTimer) {
            clearTimeout(watchdogTimer);
            watchdogTimer = null;
          }
          isSpeakingRef.current = false;
          clearTtsResumeTimer();
          ttsResumeTimerRef.current = setTimeout(() => {
            ttsResumeTimerRef.current = null;
            if (
              isZakaModeRef.current &&
              zakaPhaseRef.current !== "disarmed" &&
              zakaPhaseRef.current !== "mic_error"
            ) {
              const targetPhase = options.resumePhase || zakaPhaseRef.current || "standby";
              zakaPhaseRef.current = targetPhase;
              setZakaPhase(targetPhase);
              isUserStoppedRef.current = false;
              isSilenceCompletedRef.current = false;
              try {
                recognitionRef.current?.start();
              } catch (_) { }

              if (targetPhase === "capturing") {
                clearZakaAwakeTimer();
                zakaAwakeTimerRef.current = setTimeout(() => {
                  if (
                    isZakaModeRef.current &&
                    zakaPhaseRef.current === "capturing" &&
                    !finalTranscriptRef.current &&
                    !latestInterimRef.current
                  ) {
                    zakaPhaseRef.current = "standby";
                    setZakaPhase("standby");
                  }
                }, ZAKA_AWAKE_WINDOW_MS);
              }
            }
          }, 250);
        };

        // 6s safety Watchdog timer
        watchdogTimer = setTimeout(() => {
          resumeAfterSpeech();
        }, 6000);

        try {
          const audio = unlockedAudioRef.current || new Audio();
          unlockedAudioRef.current = audio;
          if (options.audioBase64) {
            audio.src = `data:audio/mpeg;base64,${options.audioBase64}`;
            audio.onended = () => resumeAfterSpeech();
            audio.onerror = () => resumeAfterSpeech();
            await audio.play();
            return;
          }

          const res = await fetch("/api/zaza/tts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: cleanSpeech }),
            signal: AbortSignal.timeout(5000),
          });

          if (!res.ok) throw new Error(`TTS HTTP ${res.status}`);
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          audio.src = url;
          audio.onended = () => {
            URL.revokeObjectURL(url);
            resumeAfterSpeech();
          };
          audio.onerror = () => {
            URL.revokeObjectURL(url);
            resumeAfterSpeech();
          };
          await audio.play();
          return;
        } catch (err) {
          console.warn("[ZAZA TTS Fetch Fallback]:", err?.message || err);
        }

        // Fallback to browser Web Speech API
        if (!("speechSynthesis" in window)) {
          resumeAfterSpeech();
          return;
        }

        try {
          window.speechSynthesis.cancel();
          const utterance = new SpeechSynthesisUtterance(cleanSpeech);
          utterance.lang = "ar-EG";
          utterance.pitch = 0.92;
          utterance.rate = 1.05;

          const voices = window.speechSynthesis.getVoices() || [];
          const arVoices = voices.filter((v) => /^ar\b/i.test(v.lang || ""));
          const selectedVoice =
            voices.find((v) => /shakir/i.test(v.name)) ||
            voices.find((v) => /hamed/i.test(v.name)) ||
            arVoices.find(
              (v) =>
                /ar-EG/i.test(v.lang) &&
                !/salma|hoda|zariyah|fatima|amira|laila|female/i.test(v.name),
            ) ||
            arVoices[0] ||
            null;

          if (selectedVoice) {
            utterance.voice = selectedVoice;
            utterance.lang = selectedVoice.lang || "ar-EG";
          }

          utterance.onend = resumeAfterSpeech;
          utterance.onerror = resumeAfterSpeech;
          window.speechSynthesis.speak(utterance);
        } catch (err) {
          console.warn("[ZAZA WebSpeech Fallback Error]:", err);
          resumeAfterSpeech();
        }
      },
      [clearModeSwitchTimer, clearTtsResumeTimer, clearZakaAwakeTimer],
    );

    speakReplyRef.current = speakReply;

    // Free Egyptian Arabic TTS using browser Web Speech API (Windows 10 / Microsoft Edge).
    // Cleans emojis & markdown before speaking, picks Salma/Shakir/ar-EG voice or any Arabic voice,
    // and respects the Mute toggle.

    // Detect insecure HTTP origin on mobile LAN (where Chrome blocks Web Speech / Microphone)
    const getInsecureOriginWarning = useCallback(() => {
      if (typeof window === "undefined") return "";
      const host = window.location.hostname;
      const isLocal = host === "localhost" || host === "127.0.0.1" || host === "::1";
      if (!window.isSecureContext && !isLocal) {
        return `❌ المتصفح يمنع المايكروفون لأن الصفحة مفتوحة عبر رابط غير آمن (http://${host}). افتح الرابط عبر HTTPS (مثل Dev Tunnels) لتشغيل المايك على الموبايل.`;
      }
      return "";
    }, []);

    // Abort any active SpeechRecognition session cleanly via single recognitionRef
    const abortVoiceSession = useCallback(() => {
      clearModeSwitchTimer();
      clearSilenceTimer();
      clearZakaAwakeTimer();
      isUserStoppedRef.current = true;
      isListeningRef.current = false;
      setIsListening(false);
      try {
        recognitionRef.current?.abort();
      } catch (_) { }
    }, [clearModeSwitchTimer, clearSilenceTimer, clearZakaAwakeTimer]);

    // Stop voice recognition intentionally (manual mode stop)
    const stopVoiceSession = useCallback(() => {
      abortVoiceSession();
    }, [abortVoiceSession]);

    // Safely abort any previous session, wait 250ms, then start recognitionRef
    const restartRecognitionSafely = useCallback(
      (onStartedPhase = null) => {
        const insecureMsg = getInsecureOriginWarning();
        if (insecureMsg) {
          abortVoiceSession();
          if (isZakaModeRef.current) {
            zakaPhaseRef.current = "mic_error";
            setZakaPhase("mic_error");
          }
          setSpeechError(insecureMsg);
          return;
        }

        clearModeSwitchTimer();
        isUserStoppedRef.current = true;
        isListeningRef.current = false;
        setIsListening(false);
        try {
          recognitionRef.current?.abort();
        } catch (_) { }

        modeSwitchTimerRef.current = setTimeout(() => {
          modeSwitchTimerRef.current = null;
          isUserStoppedRef.current = false;
          isSilenceCompletedRef.current = false;
          if (onStartedPhase && isZakaModeRef.current) {
            zakaPhaseRef.current = onStartedPhase;
            setZakaPhase(onStartedPhase);
          }
          try {
            recognitionRef.current?.start();
          } catch (err) {
            console.error("[SpeechRecognition start error]:", err);
            isUserStoppedRef.current = true;
            isListeningRef.current = false;
            setIsListening(false);
            if (isZakaModeRef.current) {
              zakaPhaseRef.current = "mic_error";
              setZakaPhase("mic_error");
            }
            setSpeechError(`⚠️ تعذر بدء المايكروفون (${err?.name || "خطأ"}): اضغط إعادة تنشيط المايك.`);
          }
        }, RECOGNITION_RESTART_DELAY_MS);
      },
      [abortVoiceSession, clearModeSwitchTimer, getInsecureOriginWarning],
    );

    // Web Speech API Voice Recognition (ar-EG, Continuous + 2000ms Smart Silence + ZAKA Wake Word)
    useEffect(() => {
      const SpeechRecognition =
        window.SpeechRecognition || window.webkitSpeechRecognition;

      if (!SpeechRecognition) {
        setSpeechSupported(false);
        return;
      }

      let resumeTimeoutId = null;

      try {
        const recognition = new SpeechRecognition();
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.lang = "ar-EG";

        recognition.onstart = () => {
          setIsListening(true);
          isListeningRef.current = true;
          setSpeechError("");
        };

        recognition.onresult = (event) => {
          // --- MODE A: ZAKA LOUNGE MODE (Wake-Word Guarded: 1-stage or 2-stage) ---
          if (isZakaModeRef.current) {
            if (
              zakaPhaseRef.current === "disarmed" ||
              zakaPhaseRef.current === "mic_error"
            ) {
              return;
            }

            let newlyFinalized = "";
            let interimTranscript = "";
            let rawMonitorSnippet = "";
            let wakeTriggeredNow = false;

            for (let i = event.resultIndex; i < event.results.length; i++) {
              const rawPiece = event.results[i][0].transcript || "";
              const isFinal = event.results[i].isFinal;
              rawMonitorSnippet += rawPiece + " ";

              if (zakaPhaseRef.current === "standby") {
                if (WAKE_WORD_DETECT_REGEX.test(rawPiece)) {
                  // Wake word detected! Supports One-Breath Command OR Wake-Only Egyptian Male Greeting
                  wakeTriggeredNow = true;
                  zakaPhaseRef.current = "capturing";
                  setZakaPhase("capturing");
                  finalTranscriptRef.current = "";
                  latestInterimRef.current = "";
                  playZakaChime();
                  resetZakaAutoDisarmTimer();

                  const afterWake = extractAfterWakeWord(rawPiece);
                  if (afterWake) {
                    clearWakeGreetingTimer();
                    if (isFinal) {
                      newlyFinalized += afterWake + " ";
                    } else {
                      interimTranscript += afterWake;
                    }
                  }
                }
              } else if (zakaPhaseRef.current === "capturing") {
                // Strip leading wake-word if browser re-emitted the same interim segment containing wake word
                const cleanedPiece = WAKE_WORD_DETECT_REGEX.test(rawPiece)
                  ? extractAfterWakeWord(rawPiece)
                  : rawPiece;

                if (cleanedPiece) {
                  clearWakeGreetingTimer();
                }

                if (isFinal) {
                  newlyFinalized += cleanedPiece + " ";
                } else {
                  interimTranscript += cleanedPiece;
                }
              }
            }

            // Always update liveHeardText in ZAKA OLED screen so user sees real-time proof the mic hears them
            const trimmedMonitor = rawMonitorSnippet.replace(/\s+/g, " ").trim();
            if (trimmedMonitor) {
              setLiveHeardText(trimmedMonitor);
            }

            if (zakaPhaseRef.current !== "capturing") {
              return;
            }

            const cleanNewFinal = newlyFinalized.replace(/\s+/g, " ").trim();
            if (cleanNewFinal) {
              if (
                finalTranscriptRef.current &&
                cleanNewFinal.startsWith(finalTranscriptRef.current)
              ) {
                finalTranscriptRef.current = cleanNewFinal;
              } else {
                finalTranscriptRef.current = [
                  finalTranscriptRef.current,
                  cleanNewFinal,
                ]
                  .filter(Boolean)
                  .join(" ")
                  .replace(/\s+/g, " ")
                  .trim();
              }
            }

            latestInterimRef.current = interimTranscript
              .replace(/\s+/g, " ")
              .trim();

            const liveCommand = [
              finalTranscriptRef.current,
              latestInterimRef.current,
            ]
              .filter(Boolean)
              .join(" ")
              .replace(/\s+/g, " ")
              .trim();

            if (liveCommand) {
              clearZakaAwakeTimer();
              clearWakeGreetingTimer();
              setInputText(liveCommand);

              // Reset 2000ms Smart Silence Debounce for ZAZA One-Breath / Captured command
              clearSilenceTimer();
              silenceTimerRef.current = setTimeout(() => {
                silenceTimerRef.current = null;
                const finalCmd = [
                  finalTranscriptRef.current,
                  latestInterimRef.current,
                ]
                  .filter(Boolean)
                  .join(" ")
                  .replace(/\s+/g, " ")
                  .trim();

                finalTranscriptRef.current = "";
                latestInterimRef.current = "";
                zakaPhaseRef.current = "standby";
                setZakaPhase("standby");
                setInputText("");

                if (finalCmd) {
                  // Clean stop() instead of abort(); zakaPhaseRef is already "standby" so trailing isFinal is ignored,
                  // and recognition.onend smoothly restarts continuous listening if TTS is not speaking.
                  try {
                    recognition.stop();
                  } catch (_) { }
                  resetZakaAutoDisarmTimer();
                  sendMessageRef.current?.(finalCmd, { keepZakaAlive: true });
                }
              }, SILENCE_DEBOUNCE_MS);
            } else if (wakeTriggeredNow) {
              // User called ZAZA alone without an immediate trailing command -> respond with friendly Egyptian male greeting
              clearWakeGreetingTimer();
              wakeGreetingTimerRef.current = setTimeout(() => {
                wakeGreetingTimerRef.current = null;
                if (
                  isZakaModeRef.current &&
                  zakaPhaseRef.current === "capturing" &&
                  !finalTranscriptRef.current &&
                  !latestInterimRef.current
                ) {
                  const greeting =
                    ZAZA_GREETINGS[Math.floor(Math.random() * ZAZA_GREETINGS.length)];
                  setMessages((prev) => [
                    ...prev,
                    { role: "assistant", content: greeting, tools: [] },
                  ]);
                  speakReplyRef.current?.(greeting, { resumePhase: "capturing" });
                }
              }, 650);

              clearZakaAwakeTimer();
              zakaAwakeTimerRef.current = setTimeout(() => {
                if (
                  isZakaModeRef.current &&
                  zakaPhaseRef.current === "capturing" &&
                  !finalTranscriptRef.current &&
                  !latestInterimRef.current &&
                  !isSpeakingRef.current
                ) {
                  zakaPhaseRef.current = "standby";
                  setZakaPhase("standby");
                }
              }, ZAKA_AWAKE_WINDOW_MS);
            }
            return;
          }

          // --- MODE B: MANUAL DISCREET MIC MODE (Work / Normal Mode) ---
          let interimTranscript = "";
          let newlyFinalized = "";

          for (let i = event.resultIndex; i < event.results.length; i++) {
            const transcriptPiece = event.results[i][0].transcript;
            if (event.results[i].isFinal) {
              newlyFinalized += transcriptPiece + " ";
            } else {
              interimTranscript += transcriptPiece;
            }
          }

          const cleanNewFinal = newlyFinalized.replace(/\s+/g, " ").trim();
          if (cleanNewFinal) {
            if (
              finalTranscriptRef.current &&
              cleanNewFinal.startsWith(finalTranscriptRef.current)
            ) {
              finalTranscriptRef.current = cleanNewFinal;
            } else {
              finalTranscriptRef.current = [
                finalTranscriptRef.current,
                cleanNewFinal,
              ]
                .filter(Boolean)
                .join(" ")
                .replace(/\s+/g, " ")
                .trim();
            }
          }

          latestInterimRef.current = interimTranscript.replace(/\s+/g, " ").trim();

          const liveCombinedText = [
            finalTranscriptRef.current,
            latestInterimRef.current,
          ]
            .filter(Boolean)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim();

          if (liveCombinedText) {
            setInputText(liveCombinedText);
          }

          // Reset Smart Silence Debounce (2500ms) — auto-send only in Zaka / hands-free mode
          clearSilenceTimer();
          silenceTimerRef.current = setTimeout(() => {
            silenceTimerRef.current = null;
            const completeSentence = [
              finalTranscriptRef.current,
              latestInterimRef.current,
            ]
              .filter(Boolean)
              .join(" ")
              .replace(/\s+/g, " ")
              .trim();

            if (completeSentence) {
              setInputText(completeSentence);
              if (isZakaModeRef.current) {
                isSilenceCompletedRef.current = true;
                isUserStoppedRef.current = true;
                isListeningRef.current = false;
                setIsListening(false);

                try {
                  recognition.stop();
                } catch (_) { }

                finalTranscriptRef.current = "";
                latestInterimRef.current = "";
                sendMessageRef.current?.(completeSentence);
              }
            }
          }, SILENCE_DEBOUNCE_MS);
        };

        recognition.onerror = (event) => {
          if (event.error === "aborted" && isUserStoppedRef.current) {
            return;
          }
          if (event.error === "no-speech" && !isUserStoppedRef.current) {
            return;
          }

          console.error("[Web Speech API Error]:", event.error);

          clearSilenceTimer();
          clearZakaAwakeTimer();
          isUserStoppedRef.current = true;
          setIsListening(false);
          isListeningRef.current = false;

          const insecureMsg = getInsecureOriginWarning();
          if (insecureMsg) {
            if (isZakaModeRef.current) {
              zakaPhaseRef.current = "mic_error";
              setZakaPhase("mic_error");
            }
            setSpeechError(insecureMsg);
            return;
          }

          if (
            event.error === "not-allowed" ||
            event.error === "service-not-allowed"
          ) {
            clearAutoDisarmTimer();
            if (isZakaModeRef.current) {
              zakaPhaseRef.current = "mic_error";
              setZakaPhase("mic_error");
            }
            setSpeechError(
              "❌ تم رفض صلاحية الميكروفون في المتصفح (أو الرابط غير آمن HTTP). اسمح بالمايك من إعدادات المتصفح أو استخدم HTTPS.",
            );
            return;
          }

          if (event.error === "audio-capture") {
            if (isZakaModeRef.current) {
              zakaPhaseRef.current = "mic_error";
              setZakaPhase("mic_error");
            }
            setSpeechError("❌ تعذر الوصول إلى المايكروفون (قد يكون مستخدماً في تطبيق آخر).");
            return;
          }

          if (event.error !== "no-speech") {
            if (isZakaModeRef.current) {
              zakaPhaseRef.current = "mic_error";
              setZakaPhase("mic_error");
            }
            setSpeechError(`⚠️ توقف المايكروفون بسبب خطأ (${event.error}). اضغط إعادة تشغيل المايك.`);
          }
        };

        recognition.onend = () => {
          setIsListening(false);
          isListeningRef.current = false;

          // Auto-Resume during breath pause (in manual mode) or continuous standby (in ZAZA mode), but NEVER while TTS is speaking
          if (!isUserStoppedRef.current && !isSilenceCompletedRef.current && !isSpeakingRef.current) {
            if (latestInterimRef.current) {
              finalTranscriptRef.current = [
                finalTranscriptRef.current,
                latestInterimRef.current,
              ]
                .filter(Boolean)
                .join(" ")
                .replace(/\s+/g, " ")
                .trim();
              latestInterimRef.current = "";
            }

            resumeTimeoutId = setTimeout(() => {
              if (!isUserStoppedRef.current && !isSilenceCompletedRef.current) {
                try {
                  recognition.start();
                } catch (_) {
                  setIsListening(false);
                  isListeningRef.current = false;
                }
              }
            }, RECOGNITION_RESTART_DELAY_MS);
          }
        };

        recognitionRef.current = recognition;
      } catch (err) {
        console.error("SpeechRecognition initialization failed:", err);
        setSpeechSupported(false);
      }

      return () => {
        clearModeSwitchTimer();
        clearTtsResumeTimer();
        clearWakeGreetingTimer();
        clearSilenceTimer();
        clearZakaAwakeTimer();
        clearAutoDisarmTimer();
        releaseScreenWakeLock();
        releaseHandsFreeAudioConstraints();
        if (typeof window !== "undefined" && "speechSynthesis" in window) {
          try {
            window.speechSynthesis.cancel();
          } catch (_) { }
        }
        if (resumeTimeoutId) {
          clearTimeout(resumeTimeoutId);
        }
        isUserStoppedRef.current = true;
        if (recognitionRef.current) {
          try {
            recognitionRef.current.abort();
          } catch (_) { }
        }
      };
    }, [
      clearModeSwitchTimer,
      clearTtsResumeTimer,
      clearWakeGreetingTimer,
      clearSilenceTimer,
      clearZakaAwakeTimer,
      clearAutoDisarmTimer,
      getInsecureOriginWarning,
      playZakaChime,
      releaseScreenWakeLock,
      releaseHandsFreeAudioConstraints,
      resetZakaAutoDisarmTimer,
    ]);

    // Toggle "🌙 وضع السهرة (ZAZA - ظاظا)" (Unified recognitionRef + Anti-Echo Audio Constraints)
    const toggleZakaMode = async () => {
      if (!speechSupported) {
        setSpeechError(
          "المتصفح لا يدعم Web Speech API. يُرجى استخدام متصفح Google Chrome.",
        );
        return;
      }

      if (isZakaModeRef.current) {
        // Turn OFF ZAZA Lounge Mode -> abort() cleanly & return to discreet manual mode
        clearAutoDisarmTimer();
        clearTtsResumeTimer();
        clearWakeGreetingTimer();
        if (typeof window !== "undefined" && "speechSynthesis" in window) {
          try {
            window.speechSynthesis.cancel();
          } catch (_) { }
        }
        isSpeakingRef.current = false;
        isZakaModeRef.current = false;
        setIsZakaMode(false);
        zakaPhaseRef.current = "off";
        setZakaPhase("off");
        setLiveHeardText("");
        finalTranscriptRef.current = "";
        latestInterimRef.current = "";
        abortVoiceSession();
        releaseHandsFreeAudioConstraints();
        await releaseScreenWakeLock();
        return;
      }

      // Turn ON ZAZA Lounge Mode: enable echoCancellation + noiseSuppression, abort previous, start night session
      finalTranscriptRef.current = "";
      latestInterimRef.current = "";
      setLiveHeardText("");
      setSpeechError("");

      isZakaModeRef.current = true;
      setIsZakaMode(true);
      zakaPhaseRef.current = "standby";
      setZakaPhase("standby");

      playZakaChime();
      await enableHandsFreeAudioConstraints();
      await requestScreenWakeLock();
      resetZakaAutoDisarmTimer();
      restartRecognitionSafely("standby");
    };

    // Re-arm ZAKA mode after 10-minute auto-disarm or mic error
    const handleRearmZaka = async () => {
      if (!isZakaModeRef.current) return;
      setSpeechError("");
      setLiveHeardText("");
      finalTranscriptRef.current = "";
      latestInterimRef.current = "";
      playZakaChime();
      await requestScreenWakeLock();
      resetZakaAutoDisarmTimer();
      restartRecognitionSafely("standby");
    };

    // Unlock Chrome audio autoplay & Web Speech API inside user gesture (mic/send click)
    const unlockAudioPlayback = () => {
      try {
        if (typeof window !== "undefined" && "speechSynthesis" in window) {
          window.speechSynthesis.speak(new SpeechSynthesisUtterance(""));
        }
        if (!unlockedAudioRef.current) {
          unlockedAudioRef.current = new Audio();
        }
        const audio = unlockedAudioRef.current;
        audio.src =
          "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";
        const playPromise = audio.play();
        if (playPromise && typeof playPromise.then === "function") {
          playPromise
            .then(() => {
              audio.pause();
              audio.currentTime = 0;
            })
            .catch(() => { });
        }
        currentAudioRef.current = audio;
      } catch (_) { }
    };

    // Manual Mic button toggle (works discreetly outside ZAKA mode, or triggers immediate capture inside ZAKA mode)
    const toggleListening = () => {
      unlockAudioPlayback();
      if (!isZakaModeRef.current) {
        if (isManualRecording) stopManualRecording("review");
        else startManualRecording();
        return;
      }
      if (!speechSupported) {
        setSpeechError(
          "المتصفح لا يدعم Web Speech API. يُرجى استخدام متصفح Google Chrome.",
        );
        return;
      }

      if (isZakaModeRef.current) {
        if (
          zakaPhaseRef.current === "disarmed" ||
          zakaPhaseRef.current === "mic_error" ||
          !isListeningRef.current
        ) {
          handleRearmZaka();
          return;
        }
        if (zakaPhaseRef.current === "capturing") {
          clearSilenceTimer();
          clearZakaAwakeTimer();
          finalTranscriptRef.current = "";
          latestInterimRef.current = "";
          zakaPhaseRef.current = "standby";
          setZakaPhase("standby");
          setInputText("");
        } else {
          zakaPhaseRef.current = "capturing";
          setZakaPhase("capturing");
          playZakaChime();
          resetZakaAutoDisarmTimer();
          clearZakaAwakeTimer();
          zakaAwakeTimerRef.current = setTimeout(() => {
            if (
              isZakaModeRef.current &&
              zakaPhaseRef.current === "capturing" &&
              !finalTranscriptRef.current &&
              !latestInterimRef.current
            ) {
              zakaPhaseRef.current = "standby";
              setZakaPhase("standby");
            }
          }, ZAKA_AWAKE_WINDOW_MS);
        }
        return;
      }

      // Normal Manual Mode (Discreet Work Mode)
      if (isListeningRef.current) {
        abortVoiceSession();
        finalTranscriptRef.current = "";
        latestInterimRef.current = "";
      } else {
        userEditedRef.current = false;
        setWhisperSuggestion("");
        finalTranscriptRef.current = "";
        latestInterimRef.current = "";
        setInputText("");
        setSpeechError("");
        restartRecognitionSafely(null);
      }
    };

    const handleInstantVoiceSend = () => {
      const assembledText = (
        [finalTranscriptRef.current, latestInterimRef.current]
          .filter(Boolean)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim() || inputText.trim()
      );

      clearSilenceTimer();
      clearZakaAwakeTimer();
      finalTranscriptRef.current = "";
      latestInterimRef.current = "";

      if (isZakaModeRef.current) {
        zakaPhaseRef.current = "standby";
        setZakaPhase("standby");
        resetZakaAutoDisarmTimer();
        if (assembledText) {
          handleSendMessage(assembledText, { keepZakaAlive: true });
        }
        return;
      }

      stopVoiceSession();
      if (assembledText) {
        handleSendMessage(assembledText);
      }
    };

    const handleSendMessage = (textToSend, options = {}) => {
      unlockAudioPlayback();
      if (!options.keepZakaAlive && isListeningRef.current && !isZakaModeRef.current) {
        stopVoiceSession();
        finalTranscriptRef.current = "";
        latestInterimRef.current = "";
      }

      const rawPrompt = (textToSend ?? inputText).trim();
      // Strip optional wake word prefix if user typed or spoke it manually
      const strippedPrompt = rawPrompt.replace(WAKE_WORD_STRIP_REGEX, "").trim();
      const isWakeWordOnly = WAKE_WORD_DETECT_REGEX.test(rawPrompt) && !strippedPrompt;
      if (isWakeWordOnly) {
        const greeting =
          ZAZA_GREETINGS[Math.floor(Math.random() * ZAZA_GREETINGS.length)];
        setMessages((prev) => [
          ...prev,
          { role: "user", content: rawPrompt, tools: [] },
          { role: "assistant", content: greeting, tools: [] },
        ]);
        setInputText("");
        speakReplyRef.current?.(greeting, { resumePhase: "capturing" });
        return;
      }

      const prompt = normalizeArabicSpeech(strippedPrompt || rawPrompt);
      if (!prompt || isStreaming) return;
      setWhisperSuggestion("");
      userEditedRef.current = false;

      const now = Date.now();
      if (
        lastSentCommandRef.current.text === prompt &&
        now - lastSentCommandRef.current.at < 3000
      ) {
        return;
      }
      lastSentCommandRef.current = { text: prompt, at: now };

      if (!socket.connected) {
        setSpeechError(
          "⚠️ السيرفر غير متصل حالياً! جاري محاولة إعادة الاتصال...",
        );
        socket.connect();
        return;
      }

      setMessages((prev) => [
        ...prev,
        { role: "user", content: prompt, tools: [] },
      ]);
      setInputText("");
      setSpeechError("");
      if (inputRef.current) {
        inputRef.current.style.height = "42px";
      }

      const historyPayload = messages.slice(-6).map((m) => ({
        role: m.role,
        content: m.content,
      }));

      socket.emit("ai_command", {
        text: prompt,
        prompt,
        rawHeardText: rawPrompt,
        history: historyPayload,
      });
    };

    sendMessageRef.current = handleSendMessage;

    const handleConfirmAction = (confirmed) => {
      if (!pendingAction) return;
      socket.emit("ai_confirm_action", {
        actionId: pendingAction.id,
        confirmed,
      });
      if (!confirmed) {
        setPendingAction(null);
      }
    };

    // Magnifier Lens Mode Handlers (0ms latency direct socket controls)
    const handleTouchpadStart = (e) => {
      const touch = e.touches[0];
      touchStartRef.current = { x: touch.clientX, y: touch.clientY };
    };

    const handleTouchpadMove = (e) => {
      if (e.cancelable) e.preventDefault();
      if (!touchStartRef.current) {
        const touch = e.touches[0];
        touchStartRef.current = { x: touch.clientX, y: touch.clientY };
        return;
      }
      const touch = e.touches[0];
      const dx = Math.round((touch.clientX - touchStartRef.current.x) * 1.5);
      const dy = Math.round((touch.clientY - touchStartRef.current.y) * 1.5);

      touchStartRef.current = { x: touch.clientX, y: touch.clientY };

      if (dx !== 0 || dy !== 0) {
        socket.emit("magnifier_pan", { dx, dy });
      }
    };

    const handleTouchpadEnd = () => {
      touchStartRef.current = null;
    };

    const handleMagnifierAction = (action) => {
      socket.emit("magnifier_action", { action });
    };

    const handleStepPan = (dx, dy) => {
      socket.emit("magnifier_pan", { dx, dy });
    };

    // Compute Quota Metrics clearly distinguishing RPM (per-minute speed limit) vs Daily total
    const flashModelStats = quotaStatus?.models?.["gemini-3.1-flash-lite"];
    const groqModelStats = quotaStatus?.models?.["openai/gpt-oss-120b"];
    const gemmaModelStats = quotaStatus?.models?.["gemma-4-31b-it"];

    const flashRpmUsed = flashModelStats?.rpmUsed ?? flashModelStats?.rpm ?? 0;
    const flashRpmLimit = flashModelStats?.rpmLimit ?? 15;
    const groqRpmUsed = groqModelStats?.rpmUsed ?? groqModelStats?.rpm ?? 0;
    const groqRpmLimit = groqModelStats?.rpmLimit ?? 30;

    const dailyUsedTotal =
      quotaStatus?.totalDailyUsed ??
      (flashModelStats?.dailyUsed ?? flashModelStats?.rpd ?? 0) +
      (gemmaModelStats?.dailyUsed ?? gemmaModelStats?.rpd ?? 0) +
      (groqModelStats?.dailyUsed ?? groqModelStats?.rpd ?? 0);

    const quickChips = [
      { label: "🔊 علّي الصوت", text: "علي الصوت" },
      { label: "🔉 وطّي الصوت", text: "وطي الصوت" },
      { label: "⏯️ وقف/شغل", text: "وقف الفيديو" },
      { label: "🔇 ميوت", text: "اعمل ميوت" },
      { label: "🍿 ملخص ماتش", text: "شغلي ملخص ماتش وعلي الصوت" },
      { label: "🔍 عدسة مكبرة", text: "افتح العدسة المكبرة لويندوز" },
      { label: "❌ اقفل التاب", text: "اقفل التاب الحالي" },
      { label: "🔒 قفل الشاشة", text: "اقفل شاشة الجهاز" },
    ];

    const isActivelyCapturingVoice =
      isManualRecording ||
      (!isZakaMode && isListening) ||
      (isZakaMode && zakaPhase === "capturing");
    handleSendMessageRef.current = handleSendMessage;

    return (
      <div
        onPointerDown={resetZakaAutoDisarmTimer}
        onKeyDown={resetZakaAutoDisarmTimer}
        className={
          isZakaMode
            ? "fixed inset-0 z-50 h-[100dvh] max-h-[100dvh] w-full flex flex-col overflow-hidden bg-[#000000] text-zinc-50"
            : "h-[100dvh] max-h-[100dvh] sm:h-[calc(100dvh-165px)] sm:max-h-[calc(100dvh-165px)] flex-1 min-h-0 w-full flex flex-col overflow-hidden bg-zinc-950 sm:rounded-2xl border-0 sm:border-2 border-zinc-700"
        }
        aria-label="AI OS Assistant Section"
      >
        {/* 1. SINGLE-LINE COMPACT HEADER (Status + RPM & Daily Quota + ZAKA Lounge Toggle) */}
        <header
          className={`px-2.5 py-2 sm:px-4 sm:py-2.5 border-b flex items-center justify-between gap-1.5 sm:gap-3 shrink-0 select-none ${isZakaMode
              ? "bg-[#000000] border-zinc-800"
              : "bg-zinc-900 border-zinc-800"
            }`}
        >
          {/* Left: Live Connection Status + Clear Quota Badge (RPM + Daily) */}
          <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0 overflow-hidden">
            <div
              className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-zinc-950 border border-zinc-800 shrink-0"
              title={
                isStreaming
                  ? "جاري تنفيذ الأمر..."
                  : socketStatus
                    ? "متصل بالسيرفر وجاهز"
                    : "غير متصل بالسيرفر"
              }
            >
              <span
                className={`w-2.5 h-2.5 rounded-sm shrink-0 ${isStreaming
                    ? "bg-amber-400"
                    : socketStatus
                      ? "bg-green-500"
                      : "bg-red-600"
                  }`}
                aria-hidden="true"
              />
              <span className="text-[11px] sm:text-xs font-bold text-zinc-200">
                {isStreaming ? "ينفّذ" : socketStatus ? "متصل" : "مفصول"}
              </span>
            </div>

            {/* Clear Quota Pill: Per-Minute Speed Limit (RPM) + Cumulative Daily Used */}
            <div
              className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-zinc-950 border border-zinc-800 text-[11px] sm:text-xs font-mono text-zinc-200 truncate"
              title={`حد السرعة في الدقيقة (Flash-Lite: ${flashRpmUsed}/${flashRpmLimit} RPM | Groq: ${groqRpmUsed}/${groqRpmLimit} RPM) — إجمالي طلبات اليوم: ${dailyUsedTotal}`}
            >
              <span className="text-teal-300 font-bold shrink-0">
                ⚡{flashRpmUsed}/{flashRpmLimit} RPM
              </span>
              <span className="hidden md:inline text-zinc-400">|</span>
              <span className="hidden md:inline text-indigo-300 font-bold shrink-0">
                🛡️{groqRpmUsed}/{groqRpmLimit} RPM
              </span>
              <span className="text-zinc-500">|</span>
              <span className="text-amber-300 font-sans font-bold shrink-0">
                اليوم: {dailyUsedTotal}
              </span>
            </div>
          </div>

          {/* Right: Magnifier Quick Icon + "🌙 وضع السهرة (زاقا)" Toggle + Mute/Unmute TTS */}

          <button
            type="button"
            onClick={() => setShowMagnifier((prev) => !prev)}
            className={`min-h-11 min-w-11 px-2.5 py-1 rounded-xl flex items-center justify-center gap-1 font-bold text-xs border-2 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 ${showMagnifier
                ? "bg-teal-600 text-white border-teal-300"
                : "bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border-zinc-700"
              }`}
            aria-expanded={showMagnifier}
            aria-label="لوحة تحكم العدسة المكبرة لويندوز"
            title="العدسة المكبرة"
          >
            <span aria-hidden="true">🔍</span>
            <span className="hidden sm:inline">عدسة</span>
          </button>

          <button
            type="button"
            onClick={() => setIsMuted((prev) => !prev)}
            className={`min-h-11 min-w-11 px-2.5 py-1 rounded-xl flex items-center justify-center gap-1 font-bold text-xs border-2 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 ${isMuted
                ? "bg-red-600 text-white border-red-400"
                : "bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border-zinc-600"
              }`}
            aria-pressed={isMuted}
            aria-label={isMuted ? "تفعيل الصوت (Unmute)" : "كتم صوت المساعد (Mute)"}
            title={isMuted ? "تفعيل النطق الصوتي" : "كتم النطق الصوتي"}
          >
            <span aria-hidden="true">{isMuted ? "🔇" : "🔊"}</span>
          </button>

          <button
            type="button"
            onClick={toggleZakaMode}
            className={`min-h-11 px-2.5 sm:px-3.5 py-1 rounded-xl flex items-center gap-1.5 font-bold text-xs sm:text-sm border-2 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 shrink-0 ${isZakaMode
                ? "bg-amber-600 hover:bg-amber-500 text-white border-amber-300"
                : "bg-zinc-800 hover:bg-zinc-700 text-zinc-100 border-zinc-600"
              }`}
            aria-pressed={isZakaMode}
            aria-label="تفعيل أو إيقاف وضع السهرة الصوتي بكلمة النداء ZAZA ظاظا"
          >
            <span aria-hidden="true">🌙</span>
            <span>
              {isZakaMode ? "إغلاق السهرة (ZAZA - ظاظا)" : "وضع السهرة (ZAZA - ظاظا)"}
            </span>
          </button>
        </header>

        {/* ZAKA OLED Lounge Mode Status Strip + Live Heard Monitor */}
        {isZakaMode && (
          <div
            className="px-3 py-2 bg-[#000000] border-b border-zinc-800 flex flex-col gap-1.5 text-xs shrink-0"
            role="status"
            aria-live="polite"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              {zakaPhase === "mic_error" ? (
                <>
                  <span className="text-red-400 font-bold">
                    ❌ [■] المايكروفون متوقف حالياً (تحقق من الصلاحية أو رابط HTTPS)
                  </span>
                  <button
                    type="button"
                    onClick={handleRearmZaka}
                    className="min-h-10 px-3 py-1 rounded-lg bg-teal-600 hover:bg-teal-500 text-white font-bold border border-teal-300 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
                  >
                    🔄 إعادة تشغيل المايك
                  </button>
                </>
              ) : zakaPhase === "disarmed" ? (
                <>
                  <span className="text-amber-300 font-bold">
                    🛡️ [■] توقف الاستماع التلقائي بعد 10 دقائق خمول لحماية الخصوصية
                  </span>
                  <button
                    type="button"
                    onClick={handleRearmZaka}
                    className="min-h-10 px-3 py-1 rounded-lg bg-teal-600 hover:bg-teal-500 text-white font-bold border border-teal-300 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
                  >
                    🔄 تنشيط ZAZA — ظاظا
                  </button>
                </>
              ) : zakaPhase === "capturing" ? (
                <span className="text-teal-300 font-bold">
                  🎙️ [●] سمعتك يا باشا! قول أمرك خلال 6 ثوانٍ... (إرسال تلقائي بعد 2.2 ث صمت)
                </span>
              ) : (
                <span className="text-zinc-300">
                  🌙 [{isListening ? "● المايك نشط" : "… جاري تهيئة المايك"}] | نادي بـ{" "}
                  <strong className="text-amber-300">«يا ظاظا / زازا / ZAZA»</strong> متبوعاً بأمرك أو انتظر الرد
                </span>
              )}
            </div>

            {/* Faint Live Speech Monitor Line inside OLED Screen confirming real-time mic capture */}
            <div className="px-2.5 py-1 rounded-lg bg-zinc-950 border border-zinc-900 text-[11px] text-zinc-300 font-mono truncate">
              <span className="text-zinc-400">🎧 السماع اللحظي: </span>
              <span>
                {!isListening && zakaPhase !== "capturing"
                  ? "(المايك غير نشط حالياً)"
                  : liveHeardText
                    ? `"${liveHeardText}"`
                    : "بانتظار صوتك..."}
              </span>
            </div>
          </div>
        )}

        {/* Fallback Alert Toast if triggered */}
        {quotaAlert && (
          <div
            className="px-3 py-1.5 bg-amber-950 border-b border-amber-600 text-amber-200 text-xs font-semibold truncate shrink-0"
            role="status"
          >
            {quotaAlert}
          </div>
        )}

        {/* WINDOWS MAGNIFIER LENS CONTROL PANEL */}
        {showMagnifier && (
          <section
            className="p-3 bg-zinc-900 border-b-2 border-zinc-700 flex flex-col gap-2.5 shrink-0 select-none max-h-[52dvh] overflow-y-auto"
            aria-label="لوحة تحكم عدسة ويندوز المكبرة"
          >
            <div className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-1.5">
              <div className="flex items-center gap-2">
                <span className="text-lg" aria-hidden="true">
                  🔍
                </span>
                <h3 className="text-sm font-bold text-zinc-50">
                  العدسة المكبرة لويندوز (Lens Mode)
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowMagnifier(false)}
                className="min-h-10 min-w-10 px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-bold border border-zinc-600 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
                aria-label="إغلاق لوحة العدسة"
              >
                ✕
              </button>
            </div>

            <div className="grid grid-cols-4 gap-2">
              <button
                type="button"
                onClick={() => handleMagnifierAction("open")}
                className="min-h-14 px-2 py-2 rounded-xl bg-teal-600 hover:bg-teal-500 text-white font-bold text-xs border-2 border-teal-300 flex flex-col items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
              >
                <span aria-hidden="true">🔍</span>
                <span>فتح</span>
              </button>
              <button
                type="button"
                onClick={() => handleMagnifierAction("zoom_in")}
                className="min-h-14 px-2 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-50 font-bold text-xs border-2 border-zinc-600 flex flex-col items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
              >
                <span aria-hidden="true">➕</span>
                <span>تكبير</span>
              </button>
              <button
                type="button"
                onClick={() => handleMagnifierAction("zoom_out")}
                className="min-h-14 px-2 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-50 font-bold text-xs border-2 border-zinc-600 flex flex-col items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
              >
                <span aria-hidden="true">➖</span>
                <span>تصغير</span>
              </button>
              <button
                type="button"
                onClick={() => handleMagnifierAction("close")}
                className="min-h-14 px-2 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold text-xs border-2 border-red-300 flex flex-col items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
              >
                <span aria-hidden="true">✖️</span>
                <span>قفل</span>
              </button>
            </div>

            <div
              onTouchStart={handleTouchpadStart}
              onTouchMove={handleTouchpadMove}
              onTouchEnd={handleTouchpadEnd}
              onTouchCancel={handleTouchpadEnd}
              className="min-h-[96px] w-full rounded-xl bg-zinc-950 border-2 border-zinc-700 active:border-teal-400 flex flex-col items-center justify-center gap-1 p-2 text-center touch-none"
              aria-label="منطقة لمس مصغرة لتحريك العدسة"
            >
              <span className="text-xs font-bold text-zinc-200">
                🖐️ اسحب إصبعك هنا لتحريك العدسة بسلاسة
              </span>
            </div>

            <div className="grid grid-cols-4 gap-2">
              <button
                type="button"
                onClick={() => handleStepPan(-70, 0)}
                className="min-h-14 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-50 font-bold text-xs border-2 border-zinc-600 flex items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
              >
                ⬅️ يسار
              </button>
              <button
                type="button"
                onClick={() => handleStepPan(0, -70)}
                className="min-h-14 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-50 font-bold text-xs border-2 border-zinc-600 flex items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
              >
                ⬆️ أعلى
              </button>
              <button
                type="button"
                onClick={() => handleStepPan(0, 70)}
                className="min-h-14 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-50 font-bold text-xs border-2 border-zinc-600 flex items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
              >
                ⬇️ أسفل
              </button>
              <button
                type="button"
                onClick={() => handleStepPan(70, 0)}
                className="min-h-14 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-50 font-bold text-xs border-2 border-zinc-600 flex items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
              >
                ➡️ يمين
              </button>
            </div>
          </section>
        )}

        {/* 2. CHAT MESSAGES SCROLL AREA (Takes largest vertical space: flex-1 overflow-y-auto) */}
        <main
          className={`flex-1 min-h-0 overflow-y-auto p-3 sm:p-5 flex flex-col gap-3 scroll-smooth ${isZakaMode ? "bg-[#000000]" : "bg-zinc-950"
            }`}
          role="log"
          aria-live="polite"
        >
          {messages.map((msg, idx) => (
            <div
              key={idx}
              className={`flex flex-col gap-1.5 max-w-[88%] sm:max-w-[80%] rounded-2xl p-3 sm:p-3.5 border-2 ${msg.role === "user"
                  ? isZakaMode
                    ? "self-end bg-zinc-950 border-teal-700 text-zinc-50"
                    : "self-end bg-teal-950 border-teal-600 text-zinc-50"
                  : msg.isError
                    ? "self-start bg-red-950 border-red-600 text-zinc-50"
                    : isZakaMode
                      ? "self-start bg-zinc-950 border-zinc-800 text-zinc-100"
                      : "self-start bg-zinc-900 border-zinc-700 text-zinc-100"
                }`}
            >
              <div className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-1 text-xs font-bold text-zinc-300">
                <span>{msg.role === "user" ? "👤 أنت" : "🤖 ZAZA — ظاظا"}</span>
                {msg.routeInfo?.targetModel === "local-fast-path" && (
                  <span className="px-1.5 py-0.5 rounded bg-zinc-950 border border-teal-600 text-teal-300 font-mono text-[10px]">
                    ⚡ مجاني 0 توكن
                  </span>
                )}
              </div>

              <p className="text-base sm:text-lg leading-relaxed whitespace-pre-wrap select-text">
                {msg.content}
              </p>

              {msg.screenshot?.dataUrl && (
                <div className="mt-1.5 rounded-xl overflow-hidden bg-[#020617] border border-slate-700/80 shadow-lg">
                  <button
                    type="button"
                    onClick={() => setLightboxShot(msg.screenshot)}
                    className="block w-full bg-[#020617] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-400 group relative"
                    aria-label="تكبير لقطة الشاشة"
                  >
                    <img
                      src={msg.screenshot.dataUrl}
                      alt="لقطة شاشة الكمبيوتر"
                      className="w-full max-h-64 object-contain bg-[#020617] transition-transform duration-150 group-hover:scale-[1.01]"
                    />
                    <span className="absolute bottom-2 left-2 px-2 py-0.5 rounded-md bg-[#020617]/85 border border-slate-700 text-[11px] font-bold text-slate-200">
                      🔍 اضغط للتكبير
                    </span>
                  </button>
                  <div className="px-3 py-2 bg-[#020617] border-t border-slate-800 flex items-center justify-between gap-2 text-xs text-slate-300">
                    <span className="font-mono text-[11px] text-slate-400 truncate">
                      {msg.screenshot.width && msg.screenshot.height
                        ? `${msg.screenshot.width}×${msg.screenshot.height}`
                        : "JPEG"}
                      {msg.screenshot.sizeBytes
                        ? ` • ${Math.max(1, Math.round(msg.screenshot.sizeBytes / 1024))} KB`
                        : ""}
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => setLightboxShot(msg.screenshot)}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 font-bold border border-slate-700 transition-colors"
                      >
                        🔍 تكبير
                      </button>
                      <a
                        href={msg.screenshot.dataUrl}
                        download={`zaza-screenshot-${msg.screenshot.id || Date.now()}.jpg`}
                        className="px-2.5 py-1 rounded-lg bg-teal-600 hover:bg-teal-500 text-white font-bold border border-teal-400/50 transition-colors"
                      >
                        ⬇️ تنزيل
                      </a>
                    </div>
                  </div>
                </div>
              )}

              {msg.tools && msg.tools.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1.5 border-t border-zinc-800">
                  {msg.tools.map((t, tIdx) => (
                    <span
                      key={tIdx}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-zinc-950 border border-teal-600 text-teal-300 text-xs font-mono font-bold"
                    >
                      ⚙️ نفذت {t.name}
                    </span>
                  ))}
                </div>
              )}

              {/* Compact Debug Trace Badge: [Heard Text ◄ Domain ◄ Model ◄ Tokens] */}
              {msg.role === "assistant" && msg.debugTrace && (
                <div
                  className="mt-1 pt-1.5 border-t border-zinc-800 text-[11px] font-mono text-zinc-300 flex flex-wrap items-center gap-1"
                  aria-label="تشخيص المسار والأداة"
                >
                  <span className="px-1.5 py-0.5 rounded bg-zinc-950 border border-zinc-700 text-zinc-200 max-w-full truncate">
                    [🎙️ {msg.debugTrace.heardText || "—"} ◄ 📦 {msg.debugTrace.domain || "chat"} ◄ 🤖{" "}
                    {msg.debugTrace.model || "—"} ◄ 🪙 {msg.debugTrace.tokens ?? 0} توكن
                    {typeof msg.debugTrace.latencyMs === "number"
                      ? ` ◄ ⏱ ${msg.debugTrace.latencyMs} مللي ثانية (${(msg.debugTrace.latencyMs / 1000).toFixed(1)} ث)`
                      : ""}
                    ]
                  </span>
                </div>
              )}
            </div>
          ))}

          {/* HUMAN-IN-THE-LOOP CONFIRMATION CARD */}
          {pendingAction && (
            <div
              className="p-4 rounded-xl bg-zinc-900 border-2 border-amber-500 flex flex-col gap-3 self-start max-w-[92%]"
              role="alert"
            >
              <div className="flex items-center gap-2">
                <span className="text-2xl" aria-hidden="true">
                  ⚠️
                </span>
                <span className="text-sm sm:text-base font-bold text-amber-200">
                  مطلوب تأكيدك: {pendingAction.title || pendingAction.action}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => handleConfirmAction(true)}
                  className="min-h-14 px-3 py-2 rounded-xl bg-teal-600 hover:bg-teal-500 text-white font-bold text-sm border-2 border-teal-300 flex items-center justify-center gap-1.5 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
                >
                  <span>✅</span>
                  <span>تأكيد التنفيذ</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleConfirmAction(false)}
                  className="min-h-14 px-3 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold text-sm border-2 border-red-300 flex items-center justify-center gap-1.5 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
                >
                  <span>❌</span>
                  <span>إلغاء</span>
                </button>
              </div>
            </div>
          )}

          {/* STREAMING RESPONSE BUBBLE */}
          {isStreaming && (
            <div className="self-start max-w-[88%] sm:max-w-[80%] rounded-2xl p-3.5 border-2 bg-zinc-900 border-teal-600 text-zinc-100 flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-teal-300 text-xs font-bold border-b border-zinc-800 pb-1.5">
                <span>[●] جاري التنفيذ والرد...</span>
                {currentRouteInfo && (
                  <div className="flex items-center gap-1.5 text-[11px] font-mono">
                    <span className="px-1.5 py-0.5 rounded bg-zinc-950 border border-teal-600 text-teal-300 font-bold">
                      🎯 {currentRouteInfo.domain}
                    </span>
                    <span className="px-1.5 py-0.5 rounded bg-zinc-950 border border-zinc-700 text-zinc-300">
                      {currentRouteInfo.targetModel}
                    </span>
                  </div>
                )}
              </div>

              {currentStreamText ? (
                <p className="text-base sm:text-lg leading-relaxed whitespace-pre-wrap">
                  {currentStreamText}
                </p>
              ) : (
                <span className="text-xs sm:text-sm text-zinc-300">
                  جاري معالجة وتنفيذ طلبك...
                </span>
              )}

              {currentTools.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1.5 border-t border-zinc-800">
                  {currentTools.map((t, idx) => (
                    <span
                      key={idx}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-zinc-950 border border-teal-600 text-teal-300 text-xs font-mono font-bold"
                    >
                      ✓ نفذت {t.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          <div ref={chatBottomRef} />
        </main>

        {/* 3. SLEEK COMPACT BOTTOM INPUT BAR (Auto-expanding 1-to-3 lines + Safe Area Inset) */}
        <footer
          className={`shrink-0 px-2.5 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-4 sm:pt-2.5 border-t flex flex-col gap-1.5 ${isZakaMode
              ? "bg-[#000000] border-zinc-800"
              : "bg-zinc-900 border-zinc-800"
            }`}
        >
          {/* Active Recording Banner with 2s Breath Pause Notice & Instant Send */}
          {isActivelyCapturingVoice && (
            <div
              className="px-3 py-2 rounded-xl bg-zinc-950 border-2 border-amber-500 text-zinc-50 flex items-center justify-between gap-2"
              role="status"
              aria-live="polite"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs sm:text-sm font-bold text-zinc-50 truncate">
                  <span
                    className="inline-block w-2.5 h-2.5 rounded-sm bg-green-500 shrink-0"
                    aria-hidden="true"
                  />
                  <span>🎙️ استماع مستمر — خُد نفسك (يُرسل بعد 2.2 ثانية صمت)</span>
                </div>
              </div>

              <button
                type="button"
                onClick={handleInstantVoiceSend}
                disabled={!inputText.trim() || isStreaming}
                className="min-h-11 px-3.5 py-1.5 rounded-xl bg-teal-600 hover:bg-teal-500 disabled:bg-zinc-800 disabled:text-zinc-400 text-white font-bold text-xs sm:text-sm border border-teal-300 disabled:border-zinc-700 shrink-0 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
                aria-label="إرسال فوري للجملة المنطوقة دون انتظار مهلة الصمت"
              >
                إرسال فوري ⚡
              </button>
            </div>
          )}

          {/* Error notification banner */}
          {speechError && (
            <div
              className="px-3 py-1.5 rounded-xl bg-red-950 border border-red-600 text-zinc-100 text-xs font-semibold flex items-center justify-between gap-2"
              role="alert"
            >
              <span className="truncate">{speechError}</span>
              <button
                type="button"
                onClick={() => setSpeechError("")}
                className="min-h-8 min-w-8 px-2 py-0.5 rounded bg-red-900 hover:bg-red-800 text-white font-bold shrink-0"
                aria-label="إغلاق التنبيه"
              >
                ✕
              </button>
            </div>
          )}

          {/* Optional Quick Chips Drawer (Toggled to keep bottom bar ultra-compact) */}
          {showQuickChips && (
            <div
              className="flex items-center gap-1.5 overflow-x-auto py-0.5 no-scrollbar select-none"
              aria-label="Quick Action Suggestions"
            >
              {quickChips.map((chip, idx) => (
                <button
                  key={idx}
                  type="button"
                  disabled={isStreaming}
                  onClick={() => handleSendMessage(chip.text)}
                  className="whitespace-nowrap px-3 py-1.5 rounded-xl bg-zinc-950 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 text-xs font-semibold shrink-0 disabled:opacity-40"
                >
                  {chip.label}
                </button>
              ))}
            </div>
          )}

          {/* Compact Single-Row Input Capsule (1 line -> expands up to 3 lines max + Integrated Mic & Send) */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (isManualRecording) {
                stopManualRecording("send");
                return;
              }
              handleSendMessage();
            }}
            className={`flex items-end gap-1.5 p-1 rounded-2xl border-2 ${isZakaMode
                ? "bg-zinc-950 border-zinc-800"
                : "bg-zinc-950 border-zinc-700"
              }`}
          >
            {/* Quick Shortcuts Drawer Toggle */}
            <button
              type="button"
              onClick={() => setShowQuickChips((prev) => !prev)}
              className={`min-h-11 min-w-11 rounded-xl flex items-center justify-center shrink-0 border transition-colors duration-150 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 ${showQuickChips
                  ? "bg-zinc-800 text-teal-300 border-teal-500"
                  : "bg-zinc-900 text-zinc-300 border-zinc-800 hover:bg-zinc-800"
                }`}
              aria-expanded={showQuickChips}
              aria-label="إظهار أو إخفاء الأوامر السريعة"
              title="أوامر سريعة"
            >
              <span className="text-base font-bold" aria-hidden="true">
                ⚡
              </span>
            </button>

            {/* Integrated Mic Button */}
            <button
              type="button"
              onClick={toggleListening}
              disabled={isStreaming || isTranscribing || (isZakaMode && !speechSupported)}
              className={`min-h-11 min-w-11 px-2.5 rounded-xl flex items-center justify-center shrink-0 border-2 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 disabled:opacity-40 ${isActivelyCapturingVoice
                  ? "bg-red-600 hover:bg-red-500 text-white border-red-300 animate-pulse"
                  : isZakaMode && zakaPhase === "standby"
                    ? "bg-amber-600 hover:bg-amber-500 text-white border-amber-300"
                    : "bg-zinc-800 hover:bg-zinc-700 text-zinc-50 border-zinc-600"
                }`}
              aria-pressed={isActivelyCapturingVoice}
              aria-label={
                isActivelyCapturingVoice
                  ? "إيقاف التسجيل الصوتي"
                  : "تحدث بالمايك (ar-EG)"
              }
              title={
                isZakaMode
                  ? "اضغط للتحدث فوراً مع ZAZA — ظاظا"
                  : isActivelyCapturingVoice
                    ? "إيقاف الاستماع"
                    : "تحدث بالمايك (وضع صامت عند الطلب)"
              }
            >
              <span className="text-lg" aria-hidden="true">
                {isActivelyCapturingVoice ? "⏹" : "🎙️"}
              </span>
            </button>

            {isManualRecording && (
              <div className="flex items-center gap-1 shrink-0 self-center">
                <div className="flex items-center gap-1.5 shrink-0 self-center">
                  <div
                    className="flex items-end gap-0.5 h-4 px-1"
                    aria-label="مستوى صوت المايكروفون"
                    title={`مستوى الصوت: ${micLevel}%`}
                  >
                    {[0.25, 0.55, 0.85, 0.45].map((scale, barIdx) => {
                      const hPx = Math.max(3, Math.round((Math.max(8, micLevel) / 100) * 16 * scale));
                      return (
                        <span
                          key={barIdx}
                          style={{ height: `${hPx}px` }}
                          className={`w-1 rounded-full transition-all duration-75 ${micLevel > 12 ? "bg-teal-400" : "bg-zinc-600"
                            }`}
                        />
                      );
                    })}
                  </div>
                  <span
                    className="text-xs font-mono text-red-400 px-1.5 tabular-nums"
                    className="text-xs font-mono text-red-400 px-1 tabular-nums"
                    aria-label="مدة التسجيل"
                  >
                    {formatRecordTime(manualRecordSeconds)}
                  </span>
                  <button
                    type="button"
                    onClick={() => stopManualRecording("cancel")}
                    className="min-h-8 min-w-8 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 border border-zinc-600 flex items-center justify-center text-sm font-bold"
                    aria-label="إلغاء التسجيل"
                    title="إلغاء التسجيل"
                  >
                    ×
                  </button>
                </div>
          )}
                {isTranscribing && (
                  <span className="text-xs text-zinc-300 self-center shrink-0">جاري التفريغ…</span>
                )}

                {/* Auto-Expanding 1-to-3 Line Textarea */}
                <textarea
                  ref={inputRef}
                  rows={1}
                  value={inputText}
                  onChange={(e) => {
                    userEditedRef.current = true;
                    setInputText(e.target.value);
                    syncTextareaHeight(e.target);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      handleSendMessage();
                    }
                  }}
                  placeholder={
                    isZakaMode
                      ? 'نادي "يا ظاظا..." أو اكتب طلبك'
                      : "اكتب طلبك أو اضغط 🎙️..."
                  }
                  disabled={isStreaming}
                  className="flex-1 min-h-[42px] max-h-[88px] py-2 px-2.5 bg-transparent text-zinc-50 text-base leading-snug placeholder-zinc-400 resize-none overflow-y-auto focus:outline-none disabled:opacity-50"
                  aria-label="رسالة نصية للمساعد الذكي ZAZA — ظاظا"
                />

                {/* Integrated Send Button */}
                <button
                  type="submit"
                  disabled={(!inputText.trim() && !isManualRecording) || isStreaming}
                  className="min-h-11 min-w-11 px-3.5 rounded-xl bg-teal-600 hover:bg-teal-500 active:bg-teal-700 disabled:bg-zinc-800 disabled:opacity-40 text-white font-bold text-base border-2 border-teal-300 disabled:border-zinc-700 flex items-center justify-center shrink-0 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400"
                  aria-label="إرسال الأمر"
                >
                  <span className="text-lg" aria-hidden="true">
                    ➤
                  </span>
                </button>
              </form>

        {/* Optional Groq Whisper Suggestion Chip */}
            {whisperSuggestion && (
              <div className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-zinc-950 border border-teal-700/70 text-xs text-zinc-200">
                <span className="truncate">
                  اقتراح أدق: &ldquo;{whisperSuggestion}&rdquo;
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setInputText(whisperSuggestion);
                      setWhisperSuggestion("");
                      if (inputRef.current) {
                        inputRef.current.focus();
                        syncTextareaHeight(inputRef.current);
                      }
                    }}
                    className="px-2.5 py-1 rounded-lg bg-teal-600 hover:bg-teal-500 text-white font-bold transition-colors"
                  >
                    تطبيق
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setWhisperSuggestion("");
                      userEditedRef.current = false;
                    }}
                    className="px-2 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-bold transition-colors"
                    aria-label="إخفاء الاقتراح"
                  >
                    ×
                  </button>
                </div>
              </div>
            )}
        </footer>

        {/* Screenshot Lightbox Modal */}
        {lightboxShot?.dataUrl && (
          <div
            className="fixed inset-0 z-50 bg-[#020617]/95 backdrop-blur-sm flex flex-col items-center justify-center p-4 gap-3"
            role="dialog"
            aria-modal="true"
            aria-label="معاينة لقطة الشاشة بالحجم الكامل"
            onClick={() => setLightboxShot(null)}
          >
            <div
              className="w-full max-w-5xl flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#020617] border border-slate-700 text-xs text-slate-200"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="font-mono text-slate-300">
                📸{" "}
                {lightboxShot.width && lightboxShot.height
                  ? `${lightboxShot.width}×${lightboxShot.height}`
                  : "لقطة الشاشة"}
                {lightboxShot.sizeBytes
                  ? ` • ${Math.max(1, Math.round(lightboxShot.sizeBytes / 1024))} KB`
                  : ""}
              </span>
              <div className="flex items-center gap-2">
                <a
                  href={lightboxShot.dataUrl}
                  download={`zaza-screenshot-${lightboxShot.id || Date.now()}.jpg`}
                  className="px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white font-bold border border-teal-400/50 transition-colors"
                >
                  ⬇️ تنزيل الصورة
                </a>
                <button
                  type="button"
                  onClick={() => setLightboxShot(null)}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 font-bold border border-slate-600 transition-colors"
                  aria-label="إغلاق المعاينة"
                >
                  ✕ إغلاق
                </button>
              </div>
            </div>
            <img
              src={lightboxShot.dataUrl}
              alt="لقطة الشاشة بالحجم الكامل"
              onClick={(e) => e.stopPropagation()}
              className="max-w-[95vw] max-h-[82vh] object-contain rounded-xl border border-slate-700 shadow-2xl bg-[#020617]"
            />
          </div>
        )}
      </div>
    );
  }
