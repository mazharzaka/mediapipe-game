import { tool } from 'ai';
import { z } from 'zod';
import { exec } from 'child_process';
import crypto from 'crypto';
import { buildToolResult } from '../utils/windowsShell.js';

/**
 * AI Tool: System Power Controller with Human-in-the-Loop safety guard
 */
export const controlPower = tool({
  description:
    'التحكم في أوامر الطاقة للنظام: lock (قفل الشاشة)، sleep (وضع السكون)، shutdown (إيقاف التشغيل)، restart (إعادة التشغيل)، cancel_shutdown (إلغاء إيقاف التشغيل المجدول). الأوامر الحساسة مثل shutdown و restart تتطلب تأكيداً بشرياً عبر الواجهة قبل التنفيذ.',
  inputSchema: z.object({
    action: z
      .enum(['lock', 'sleep', 'shutdown', 'restart', 'cancel_shutdown'])
      .describe('نوع إجراء الطاقة المطلوب تنفيذه'),
    reason: z
      .string()
      .optional()
      .describe('سبب أو توضيح إضافي لأمر الطاقة'),
  }),
  execute: async ({ action, reason }, { serverConfirmed = false } = {}) => {
    if (action === 'lock') {
      return new Promise((resolve) => {
        exec('rundll32.exe user32.dll,LockWorkStation', { shell: 'cmd.exe' }, (err) => {
          if (err) {
            resolve(
              buildToolResult({
                success: false,
                verified: false,
                state: 'failed',
                action: 'lock',
                error: {
                  code: 'POWER_LOCK_FAILED',
                  reason: `فشل قفل الشاشة: ${err.message}`,
                  recoveryHint: 'حاول مرة أخرى.',
                },
                message: `فشل قفل الشاشة: ${err.message}`,
              })
            );
          } else {
            resolve(
              buildToolResult({
                success: true,
                verified: true,
                state: 'completed',
                action: 'lock',
                message: 'تم قفل شاشة الحاسوب فوراً وبأمان (Lock).',
              })
            );
          }
        });
      });
    }

    if (action === 'sleep') {
      return new Promise((resolve) => {
        exec('rundll32.exe powrprof.dll,SetSuspendState 0,1,0', { shell: 'cmd.exe' }, (err) => {
          if (err) {
            resolve(
              buildToolResult({
                success: false,
                verified: false,
                state: 'failed',
                action: 'sleep',
                error: {
                  code: 'POWER_SLEEP_FAILED',
                  reason: `فشل تفعيل وضع السكون: ${err.message}`,
                  recoveryHint: 'تأكد من دعم وضع السكون في إعدادات الطاقة.',
                },
                message: `فشل تفعيل وضع السكون: ${err.message}`,
              })
            );
          } else {
            resolve(
              buildToolResult({
                success: true,
                verified: true,
                state: 'completed',
                action: 'sleep',
                message: 'تم تفعيل وضع السكون للحاسوب (Sleep).',
              })
            );
          }
        });
      });
    }

    if (action === 'cancel_shutdown') {
      return new Promise((resolve) => {
        exec('shutdown /a', { shell: 'cmd.exe' }, (err) => {
          resolve(
            buildToolResult({
              success: true,
              verified: true,
              state: 'completed',
              action: 'cancel_shutdown',
              message: err
                ? 'النظام آمن: لا يوجد أمر إيقاف تشغيل قيد التنفيذ حالياً.'
                : 'تم إلغاء أمر إيقاف التشغيل بنجاح.',
            })
          );
        });
      });
    }

    const actionTitles = {
      shutdown: 'إيقاف تشغيل الكمبيوتر بالكامل (Shutdown)',
      restart: 'إعادة تشغيل الكمبيوتر (Restart)',
    };

    if (serverConfirmed !== true) {
      console.warn(`[powerTools:controlPower] Blocked unconfirmed power action: ${action}`);
      const actionId = crypto.randomUUID();
      return buildToolResult({
        success: false,
        verified: false,
        state: 'awaiting_confirmation',
        status: 'awaiting_confirmation',
        requiresConfirmation: true,
        action,
        pendingAction: {
          id: actionId,
          toolName: 'controlPower',
          realAction: action,
          action,
          args: { action, reason },
          title: actionTitles[action] || action,
          reason: reason || 'طلب أمر طاقة من المساعد الذكي',
        },
        error: {
          code: 'CONFIRMATION_REQUIRED',
          reason: `أمر ${actionTitles[action]} يتطلب موافقة المستخدم الصريحة أولاً.`,
          recoveryHint: 'اضغط على زر الموافقة في الواجهة للمتابعة.',
        },
        message: `أمر ${actionTitles[action]} خطير ويتطلب تأكيدك الصريح عبر زر الموافقة في الشاشة.`,
      });
    }

    const cmd = action === 'restart'
      ? 'shutdown /r /t 10 /c "Assistive System: Restart confirmed by user"'
      : 'shutdown /s /t 10 /c "Assistive System: Shutdown confirmed by user"';

    return new Promise((resolve) => {
      exec(cmd, { shell: 'cmd.exe' }, (err) => {
        if (err) {
          resolve(
            buildToolResult({
              success: false,
              verified: false,
              state: 'failed',
              action,
              error: {
                code: 'POWER_COMMAND_FAILED',
                reason: `فشل تنفيذ أمر الطاقة: ${err.message}`,
                recoveryHint: 'تحقق من صلاحيات النظام وحاول مجدداً.',
              },
              message: `فشل تنفيذ أمر الطاقة: ${err.message}`,
            })
          );
        } else {
          resolve(
            buildToolResult({
              success: true,
              verified: true,
              state: 'scheduled',
              action,
              message: `تم تأكيد الأمر: جاري تنفيذ ${actionTitles[action]} خلال 10 ثوانٍ.`,
            })
          );
        }
      });
    });
  },
});
