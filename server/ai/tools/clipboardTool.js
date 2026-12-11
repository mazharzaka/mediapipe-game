import { tool } from 'ai';
import { z } from 'zod';
import { buildToolResult } from '../utils/windowsShell.js';

/**
 * AI Tool: Read clipboard text
 * يقرأ النص المنسوخ حالياً في حافظة ويندوز باستخدام clipboardy.
 */
export const readClipboard = tool({
  description:
    'قراءة النص المنسوخ حالياً في حافظة الجهاز (clipboard). استخدمها عندما يطلب المستخدم قراءة أو شرح أو ترجمة أو تلخيص ما نسخه.',
  inputSchema: z.object({}),
  execute: async () => {
    let clipboard;
    try {
      clipboard = await import('clipboardy');
    } catch (err) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'error',
        message: 'تعذر تحميل مكتبة قراءة الحافظة (clipboardy).',
      });
    }

    let text;
    try {
      text = clipboard.default.read();
    } catch (err) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'error',
        message: `حدث خطأ أثناء قراءة الحافظة: ${err.message || err}`,
      });
    }

    if (!text || text.trim().length === 0) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'empty',
        message: 'الحافظة فارغة حالياً، لا يوجد نص منسوخ للقراءة.',
      });
    }

    const truncated = text.length > 2500 ? text.slice(0, 2500) + '... (تم الاقتصاص)' : text;

    return buildToolResult({
      success: true,
      verified: true,
      state: 'completed',
      text: truncated,
      fullLength: text.length,
    });
  },
});
