import { tool } from 'ai';
import { z } from 'zod';
import { getSystemStatus } from '../services/systemService.js';
import { buildToolResult } from './utils/windowsShell.js';
import { controlMagnifier } from '../tools/relaxTools.js';
import { openApplication, runTerminalCommand, listOrKillProcess, closeTarget } from './tools/systemCliTools.js';
import { controlPower } from './tools/powerTools.js';
import { playYoutubeVideo, controlMediaPlayback } from './tools/youtubeTools.js';
import { openBrowserUrl, browserTabAction } from './tools/browserTools.js';
import { updateExcelCell, fileOperation } from './tools/officeFileTools.js';
import { captureAndAnalyzeScreen } from './tools/visionTools.js';
import { searchLocalRag } from './localRag.js';

/**
 * AI Tool: Read system hardware & network status
 */
export const getSystemStatusTool = tool({
  description: 'قراءة تقرير حي عن حالة الجهاز (استهلاك الرام RAM، المعالج CPU، وقت التشغيل، ونظام التشغيل)',
  inputSchema: z.object({}),
  execute: async () => {
    const status = getSystemStatus();
    return buildToolResult({
      success: true,
      verified: true,
      state: 'completed',
      status,
    });
  },
});

export const searchDocumentContent = tool({
  description:
    'البحث واستخراج المعلومات أو الأرقام من داخل ملفات PDF و Excel (xlsx/xls/csv) محلياً عبر الفهرسة الذكية (Local RAG). استخدمها عند السؤال عن محتوى أو أرقام داخل مستند بدلاً من مجرد فتح الملف.',
  inputSchema: z.object({
    query: z.string().describe('السؤال أو المعلومة المطلوب البحث عنها داخل المستند'),
    fileNameOrPath: z
      .string()
      .optional()
      .describe('اسم الملف أو مساره (اختياري، مثل 2025 مطاعم.pdf)'),
  }),
  execute: async ({ query, fileNameOrPath }) => {
    const res = await searchLocalRag({ query, fileNameOrPath, topK: 3 });
    if (!res.success || res.chunks.length === 0) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'not_found',
        message: res.message || 'لم يتم العثور على نتائج مطابقة داخل المستندات.',
      });
    }
    return buildToolResult({
      success: true,
      verified: true,
      state: 'completed',
      results: res.chunks,
    });
  },
});

export const aiTools = {
  // 1. YouTube & Media
  playYoutubeVideo,
  controlMediaPlayback,
  // 2. Browser
  openBrowserUrl,
  browserTabAction,
  // 3. Office & Files
  updateExcelCell,
  fileOperation,
  searchDocumentContent,
  // 4. Vision & Accessibility
  captureAndAnalyzeScreen,
  controlMagnifier,
  // 5. System & CLI
  openApplication,
  closeTarget,
  runTerminalCommand,
  listOrKillProcess,
  // 6. Power & Status
  controlPower,
  getSystemStatus: getSystemStatusTool,
};

export {
  playYoutubeVideo,
  controlMediaPlayback,
  openBrowserUrl,
  browserTabAction,
  updateExcelCell,
  fileOperation,
  captureAndAnalyzeScreen,
  controlMagnifier,
  openApplication,
  closeTarget,
  runTerminalCommand,
  listOrKillProcess,
  controlPower,
};
