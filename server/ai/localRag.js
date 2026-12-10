import fs from "fs";
import os from "os";
import path from "path";
import XLSX from "xlsx";
import { embed, embedMany } from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { env } from "../config/env.js";
import {
  upsertIndexedDocument,
  getIndexedDocumentByPath,
  getAllDocumentChunks,
} from "./memoryStore.js";

const CHUNK_SIZE = 700;
const CHUNK_OVERLAP = 100;

function getEmbeddingModel() {
  const apiKey = env.googleApiKey || process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  if (!apiKey) return null;
  const google = createGoogleGenerativeAI({ apiKey });
  return google.textEmbeddingModel("text-embedding-004");
}

/**
 * Extract structured text from Excel/CSV or PDF files.
 */
export async function extractDocumentText(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".xlsx" || ext === ".xls" || ext === ".csv") {
    const wb = XLSX.readFile(filePath);
    const lines = [];
    for (const sheetName of wb.SheetNames) {
      const ws = wb.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
      for (let i = 0; i < rows.length; i++) {
        const rowVals = rows[i]
          .map((v) => String(v ?? "").trim())
          .filter(Boolean);
        if (rowVals.length > 0) {
          lines.push(`Sheet: ${sheetName} | Row ${i + 1}: ${rowVals.join(" | ")}`);
        }
      }
    }
    return lines.join("\n");
  }

  if (ext === ".pdf") {
    const buffer = fs.readFileSync(filePath);
    try {
      const pdfParseMod = await import("pdf-parse");
      const pdfParse = pdfParseMod.default || pdfParseMod;
      const parsed = await pdfParse(buffer);
      return String(parsed?.text || "").trim();
    } catch (err) {
      throw new Error(
        `PDF parsing requires 'pdf-parse' package (${err?.message || err})`
      );
    }
  }

  if (ext === ".txt" || ext === ".md" || ext === ".json") {
    return fs.readFileSync(filePath, "utf8");
  }

  throw new Error(`Unsupported file type for Local RAG: ${ext}`);
}

/**
 * Split text into overlapping chunks (~700 chars, 100 overlap) with 0-token context headers.
 */
export function chunkTextWithContext(text, fileName) {
  const clean = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!clean) return [];

  const rawChunks = [];
  let start = 0;
  while (start < clean.length) {
    const end = Math.min(clean.length, start + CHUNK_SIZE);
    const slice = clean.slice(start, end).trim();
    if (slice) {
      rawChunks.push(slice);
    }
    if (end >= clean.length) break;
    start = Math.max(start + 1, end - CHUNK_OVERLAP);
  }

  const total = rawChunks.length;
  return rawChunks.map((chunkText, idx) => ({
    chunkIndex: idx,
    contextHeader: `المستند: ${fileName} | الجزء ${idx + 1} من ${total}`,
    chunkText,
  }));
}

/**
 * Compute cosine similarity between two numeric vectors.
 */
export function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    const a = Number(vecA[i]) || 0;
    const b = Number(vecB[i]) || 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function tokenizeForFallback(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0640]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/[ة]/g, "ه")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1);
}

function computeKeywordOverlapScore(query, chunkText) {
  const qTokens = new Set(tokenizeForFallback(query));
  if (qTokens.size === 0) return 0;
  const cTokens = tokenizeForFallback(chunkText);
  let hits = 0;
  for (const tok of cTokens) {
    if (qTokens.has(tok)) hits += 1;
  }
  return hits / Math.sqrt(qTokens.size * Math.max(1, cTokens.length));
}

/**
 * Smart Auto-Index: only re-indexes if file is new or mtimeMs changed.
 */
export async function ensureDocumentIndexed(filePath) {
  const absPath = path.resolve(String(filePath));
  if (!fs.existsSync(absPath)) {
    throw new Error(`File not found: ${absPath}`);
  }
  const stat = fs.statSync(absPath);
  const mtimeMs = Math.round(stat.mtimeMs);
  const existing = getIndexedDocumentByPath(absPath);
  if (existing && Number(existing.mtime_ms) === mtimeMs && existing.chunk_count > 0) {
    return { indexed: false, skipped: true, docId: existing.id, chunkCount: existing.chunk_count };
  }

  const fileName = path.basename(absPath);
  const fileType = path.extname(absPath).toLowerCase().replace(/^\./, "");
  const text = await extractDocumentText(absPath);
  const chunks = chunkTextWithContext(text, fileName);

  if (chunks.length === 0) {
    const docId = upsertIndexedDocument({
      filePath: absPath,
      fileName,
      fileType,
      mtimeMs,
      chunks: [],
    });
    return { indexed: true, skipped: false, docId, chunkCount: 0 };
  }

  const model = getEmbeddingModel();
  let embeddings = chunks.map(() => []);
  if (model) {
    try {
      const { embeddings: vecs } = await embedMany({
        model,
        values: chunks.map((c) => `${c.contextHeader}\n${c.chunkText}`),
      });
      if (Array.isArray(vecs) && vecs.length === chunks.length) {
        embeddings = vecs;
      }
    } catch (err) {
      console.warn("[LocalRAG] embedMany failed, using keyword fallback:", err?.message || err);
    }
  }

  const enrichedChunks = chunks.map((c, i) => ({
    ...c,
    embedding: embeddings[i] || [],
  }));

  const docId = upsertIndexedDocument({
    filePath: absPath,
    fileName,
    fileType,
    mtimeMs,
    chunks: enrichedChunks,
  });

  return { indexed: true, skipped: false, docId, chunkCount: enrichedChunks.length };
}

import { getDesktopAndDownloadDirs } from "./tools/officeFileTools.js";

/**
 * Resolve a fileNameOrPath by checking exact path, Desktop, and Downloads.
 */
export function resolveDocumentPath(fileNameOrPath) {
  if (!fileNameOrPath) return null;
  const raw = String(fileNameOrPath).trim();
  if (fs.existsSync(raw) && fs.statSync(raw).isFile()) {
    return path.resolve(raw);
  }
  const dirs = getDesktopAndDownloadDirs("all");
  const lower = raw.toLowerCase();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isFile()) continue;
        if (ent.name.toLowerCase() === lower || ent.name.toLowerCase().includes(lower)) {
          return path.join(dir, ent.name);
        }
      }
    } catch (_) {}
  }
  return null;
}

/**
 * Search indexed documents (or a specific file) and return Top-K chunks.
 */
export async function searchLocalRag({ query, fileNameOrPath = null, topK = 3 }) {
  let targetPath = null;
  if (fileNameOrPath) {
    targetPath = resolveDocumentPath(fileNameOrPath);
    if (!targetPath) {
      return {
        success: false,
        chunks: [],
        message: `لم يتم العثور على الملف "${fileNameOrPath}" في المسار المحدد أو Desktop/Downloads.`,
      };
    }
    await ensureDocumentIndexed(targetPath);
  }

  const chunks = getAllDocumentChunks(targetPath);
  if (chunks.length === 0) {
    return {
      success: false,
      chunks: [],
      message: "لا توجد مستندات مفهرسة تحتوي على نصوص.",
    };
  }

  let queryEmbedding = null;
  const hasEmbeddings = chunks.some((c) => Array.isArray(c.embedding) && c.embedding.length > 0);
  const model = hasEmbeddings ? getEmbeddingModel() : null;
  if (model) {
    try {
      const { embedding } = await embed({ model, value: String(query) });
      queryEmbedding = embedding;
    } catch (err) {
      console.warn("[LocalRAG] query embed failed, using keyword fallback:", err?.message || err);
    }
  }

  const scored = chunks.map((c) => {
    const score =
      queryEmbedding && Array.isArray(c.embedding) && c.embedding.length === queryEmbedding.length
        ? cosineSimilarity(queryEmbedding, c.embedding)
        : computeKeywordOverlapScore(query, `${c.context_header || ""}\n${c.chunk_text}`);
    return {
      fileName: c.file_name,
      filePath: c.file_path,
      contextHeader: c.context_header,
      chunkText: c.chunk_text,
      score: Number(score.toFixed(4)),
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return {
    success: true,
    chunks: scored.slice(0, topK),
  };
}
