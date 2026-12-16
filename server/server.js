import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import cors from 'cors';
import { Server } from 'socket.io';
import qrcode from 'qrcode-terminal';
import { env } from './config/env.js';
import { setupSocketHandler } from './sockets/socketHandler.js';
import { getSystemStatus } from './services/systemService.js';
import { registerSocketIo } from './ai/llmClient.js';
import { synthesizeEgyptianSpeech } from './ai/ttsService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const clientDist = path.resolve(__dirname, '../client/dist');

const app = express();
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
}));
app.use(express.json());

// Serve built frontend assets in production mode (redirect: false so /loly SPA route isn't redirected to /loly/ folder)
app.use(express.static(clientDist, { redirect: false }));

// API route to provide local network IP address for QR code mobile pairing
app.get('/api/network-info', (req, res) => {
  try {
    const status = getSystemStatus();
    const primaryIp = status.localIps?.[0]?.ip || 'localhost';
    res.json({ ip: primaryIp, localIps: status.localIps });
  } catch (err) {
    res.status(500).json({ error: err.message, ip: 'localhost' });
  }
});

import { getAuditReport } from './ai/memoryStore.js';
import { generateAuditExcelReport } from './ai/auditReport.js';

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// Egyptian TTS endpoint (ar-EG-SalmaNeural by default, free via edge-tts-universal)
app.post('/api/tts', async (req, res) => {
  try {
    const { text, voice = "ar-EG-SalmaNeural" } = req.body || {};
    if (!text || typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ error: 'Missing text' });
    }
    const audioBuffer = await synthesizeEgyptianSpeech(text, voice);
    res.set({
      'Content-Type': 'audio/mpeg',
      'Content-Length': audioBuffer.length,
      'Cache-Control': 'no-store',
    });
    res.send(audioBuffer);
  } catch (err) {
    console.error('[/api/tts Error]:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Egyptian Male TTS endpoint (ar-EG-ShakirNeural)
app.post('/api/zaza/tts', async (req, res) => {
  try {
    const text = req.body?.text;
    if (!text || typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ error: 'Missing text' });
    }
    const audioBuffer = await synthesizeEgyptianSpeech(text);
    res.set({
      'Content-Type': 'audio/mpeg',
      'Content-Length': audioBuffer.length,
      'Cache-Control': 'no-store',
    });
    res.send(audioBuffer);
  } catch (err) {
    console.error('[ZAZA TTS Error]:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Groq Whisper STT endpoint for Egyptian Arabic + English tech terms
app.post('/api/zaza/transcribe', express.json({ limit: '15mb' }), async (req, res) => {
  try {
    const { audioBase64, mimeType = 'audio/webm' } = req.body || {};
    if (!audioBase64 || typeof audioBase64 !== 'string') {
      return res.status(400).json({ error: 'Missing audioBase64' });
    }
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
      return res.status(503).json({ error: 'GROQ_API_KEY_MISSING' });
    }

    const audioBuffer = Buffer.from(audioBase64, 'base64');
    const ext = mimeType.includes('ogg') ? 'ogg' : mimeType.includes('mp4') ? 'mp4' : 'webm';
    const formData = new FormData();
    formData.append('file', new Blob([audioBuffer], { type: mimeType }), `recording.${ext}`);
    formData.append('model', 'whisper-large-v3-turbo');
    formData.append('language', 'ar');
    formData.append(
      'prompt',
      'أوامر باللهجة المصرية مع مصطلحات ويندوز وبرمجة بالإنجليزية مثل Chrome, POS, Ping, Task Manager'
    );

    const groqRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: formData,
    });

    if (!groqRes.ok) {
      const errText = await groqRes.text();
      return res.status(groqRes.status).json({ error: errText || 'Groq Whisper failed' });
    }

    const data = await groqRes.json();
    res.json({ text: (data?.text || '').trim() });
  } catch (err) {
    console.error('[ZAZA Transcribe Error]:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Zaza Performance & Token Audit JSON endpoint
app.get('/api/zaza/audit', (req, res) => {
  try {
    const days = req.query?.days ? Number.parseInt(req.query.days, 10) : 7;
    const report = getAuditReport({ days: Number.isFinite(days) ? days : 7 });
    res.json(report);
  } catch (err) {
    console.error('[ZAZA Audit Error]:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Zaza Performance & Token Audit Excel export endpoint
app.get('/api/zaza/audit/export', (req, res) => {
  try {
    const days = req.query?.days ? Number.parseInt(req.query.days, 10) : 7;
    const { filePath } = generateAuditExcelReport({
      days: Number.isFinite(days) ? days : 7,
    });
    res.download(filePath, 'zaza-audit-report.xlsx');
  } catch (err) {
    console.error('[ZAZA Audit Export Error]:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// SPA fallback for client-side routing (Express 5 compatible)
app.use((req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) {
    return next();
  }
  res.sendFile(path.join(clientDist, 'index.html'));
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: env.CORS_ORIGIN },
  pingTimeout: 60000,
  pingInterval: 25000,
});

// Attach all socket handlers (Touchpad, Remote, Face tracking, AI Agent)
registerSocketIo(io);
setupSocketHandler(io);

server.listen(env.PORT, '0.0.0.0', () => {
  const status = getSystemStatus();
  const primaryIp = status.localIps?.[0]?.ip || 'localhost';
  const networkUrl = `http://${primaryIp}:${env.PORT}`;

  console.log(`\n==================================================`);
  console.log(`[Server] Assistive System Backend running:`);
  console.log(`Local:   http://localhost:${env.PORT}`);
  console.log(`Network: ${networkUrl}`);
  console.log(`📱 Open on Phone: ${networkUrl}`);
  console.log(`==================================================\n`);

  try {
    qrcode.generate(networkUrl, { small: true });
    console.log(`📱 امسح الـ QR Code من كاميرا الموبايل لفتح التطبيق على الشبكة:\n`);
  } catch (err) {
    console.error('[Server] QR code generation error:', err.message);
  }
});
