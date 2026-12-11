import { tool } from 'ai';
import { z } from 'zod';
import { exec } from 'child_process';
import os from 'os';
import { buildToolResult } from '../utils/windowsShell.js';

export const systemPower = tool({
  description:
    'أوامر طاقة ونظام ويندوز: قفل الشاشة، سكون، إعادة تشغيل، إيقاف تشغيل، فتح مدير المهام، وتقرير مباشر عن الرام والمعالج والبطارية.',
  inputSchema: z.object({
    action: z.enum(['lock', 'sleep', 'restart', 'shutdown', 'open_task_manager', 'system_stats']),
    confirmed: z.boolean().optional().describe('تأكيد المستخدم لإجراء حساس'),
  }),
  execute: async ({ action, confirmed }, { serverConfirmed = false } = {}) => {
    const isConfirmed = confirmed === true || serverConfirmed === true;

    if (action === 'lock') {
      return new Promise((resolve) => {
        exec('rundll32.exe user32.dll,LockWorkStation', { shell: 'cmd.exe' }, (err) => {
          if (err) {
            resolve(buildToolResult({ success: false, verified: false, state: 'failed', action: 'lock', message: 'فشل قفل الشاشة يا ريس.', error: { code: 'POWER_LOCK_FAILED', reason: err.message, recoveryHint: 'حاول مرة أخرى.' } }));
          } else {
            resolve(buildToolResult({ success: true, verified: true, state: 'completed', action: 'lock', message: 'تمام، حالا هقفل لك الشاشة.' }));
          }
        });
      });
    }

    if (action === 'sleep') {
      if (!isConfirmed) {
        return buildToolResult({
          success: false, verified: false, state: 'awaiting_confirmation', status: 'awaiting_confirmation',
          requiresConfirmation: true, action: 'sleep',
          pendingAction: { id: `power_sleep_${Date.now()}`, toolName: 'systemPower', realAction: 'sleep', action: 'sleep', args: { action: 'sleep' }, title: 'تفعيل وضع السكون (Sleep)', reason: 'طلب إدخال الجهاز في وضع السكون', confirmationPrompt: 'متأكد إنك عايز تدخل الجهاز وضع السكون؟' },
          error: { code: 'CONFIRMATION_REQUIRED', reason: 'أمر السكون يتطلب موافقة صريحة.', recoveryHint: 'اضغط موافق أو قل: موافق / أيوة / أكد.' },
          message: 'متأكد إنك عايز تدخل الجهاز وضع السكون؟',
        });
      }
      return new Promise((resolve) => {
        exec('rundll32.exe powrprof.dll,SetSuspendState 0,1,0', { shell: 'cmd.exe' }, (err) => {
          if (err) {
            resolve(buildToolResult({ success: false, verified: false, state: 'failed', action: 'sleep', message: 'فشل تفعيل وضع السكون.', error: { code: 'POWER_SLEEP_FAILED', reason: err.message, recoveryHint: 'تحقق من إعدادات الطاقة.' } }));
          } else {
            resolve(buildToolResult({ success: true, verified: true, state: 'completed', action: 'sleep', message: 'تم إدخال الجهاز في وضع السكون.' }));
          }
        });
      });
    }

    if (action === 'restart') {
      if (!isConfirmed) {
        return buildToolResult({
          success: false, verified: false, state: 'awaiting_confirmation', status: 'awaiting_confirmation',
          requiresConfirmation: true, action: 'restart',
          pendingAction: { id: `power_restart_${Date.now()}`, toolName: 'systemPower', realAction: 'restart', action: 'restart', args: { action: 'restart' }, title: 'إعادة تشغيل الكمبيوتر (Restart)', reason: 'طلب إعادة تشغيل الجهاز', confirmationPrompt: 'متأكد إنك عايز تعمل ريستارت للجهاز؟' },
          error: { code: 'CONFIRMATION_REQUIRED', reason: 'أمر إعادة التشغيل يتطلب موافقة صريحة.', recoveryHint: 'اضغط موافق أو قل: موافق / أيوة / أكد.' },
          message: 'متأكد إنك عايز تعمل ريستارت للجهاز؟',
        });
      }
      return new Promise((resolve) => {
        exec('shutdown /r /t 0', { shell: 'cmd.exe' }, (err) => {
          if (err) {
            resolve(buildToolResult({ success: false, verified: false, state: 'failed', action: 'restart', message: 'فشل إعادة التشغيل.', error: { code: 'POWER_RESTART_FAILED', reason: err.message, recoveryHint: 'تأكد من صلاحيات المسؤول.' } }));
          } else {
            resolve(buildToolResult({ success: true, verified: true, state: 'completed', action: 'restart', message: 'جاري إعادة تشغيل الجهاز.' }));
          }
        });
      });
    }

    if (action === 'shutdown') {
      if (!isConfirmed) {
        return buildToolResult({
          success: false, verified: false, state: 'awaiting_confirmation', status: 'awaiting_confirmation',
          requiresConfirmation: true, action: 'shutdown',
          pendingAction: { id: `power_shutdown_${Date.now()}`, toolName: 'systemPower', realAction: 'shutdown', action: 'shutdown', args: { action: 'shutdown' }, title: 'إيقاف تشغيل الكمبيوتر (Shutdown)', reason: 'طلب إيقاف تشغيل الجهاز', confirmationPrompt: 'متأكد إنك عايز تطفي الجهاز؟' },
          error: { code: 'CONFIRMATION_REQUIRED', reason: 'أمر الإيقاف يتطلب موافقة صريحة.', recoveryHint: 'اضغط موافق أو قل: موافق / أيوة / أكد.' },
          message: 'متأكد إنك عايز تطفي الجهاز؟',
        });
      }
      return new Promise((resolve) => {
        exec('shutdown /s /t 0', { shell: 'cmd.exe' }, (err) => {
          if (err) {
            resolve(buildToolResult({ success: false, verified: false, state: 'failed', action: 'shutdown', message: 'فشل إيقاف التشغيل.', error: { code: 'POWER_SHUTDOWN_FAILED', reason: err.message, recoveryHint: 'تأكد من صلاحيات المسؤول.' } }));
          } else {
            resolve(buildToolResult({ success: true, verified: true, state: 'completed', action: 'shutdown', message: 'جاري إيقاف تشغيل الجهاز.' }));
          }
        });
      });
    }

    if (action === 'open_task_manager') {
      return new Promise((resolve) => {
        exec('taskmgr.exe', { shell: 'cmd.exe' }, (err) => {
          if (err) {
            resolve(buildToolResult({ success: false, verified: false, state: 'failed', action: 'open_task_manager', message: 'فشل فتح مدير المهام.', error: { code: 'TASKMGR_FAILED', reason: err.message, recoveryHint: 'حاول مرة أخرى.' } }));
          } else {
            resolve(buildToolResult({ success: true, verified: true, state: 'completed', action: 'open_task_manager', message: 'حالا يا ريس، فتحتلك التاسك مانجر.' }));
          }
        });
      });
    }

    if (action === 'system_stats') {
      return getSystemStats();
    }

    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: 'إجراء غير معترف به.',
      error: { code: 'UNKNOWN_ACTION', reason: `الإجراء "${action}" غير مدعوم.` },
    });
  },
});

async function getSystemStats() {
  const psScript = `
$mem = Get-CimInstance Win32_OperatingSystem;
$totalMB = [math]::Round($mem.TotalVisibleMemorySize / 1MB, 2);
$freeMB = [math]::Round($mem.FreePhysicalMemory / 1MB, 2);
$usedPct = [math]::Round((1 - $freeMB / $totalMB) * 100, 1);
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1 -ExpandProperty LoadPercentage;
$bat = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1;
$batPct = if ($bat) { [math]::Round($bat.EstimatedChargeRemaining, 0) } else { null };
$ac = if ($bat) { $bat.BatteryStatus -eq 2 } else { null };
Write-Output ("RAM:" + $usedPct + "|CPU:" + $cpu + "|BAT:" + $batPct + "|AC:" + $ac);
`;

  return new Promise((resolve) => {
    exec(
      `powershell -NoProfile -Command "${psScript.replace(/"/g, '\\"')}"`,
      { shell: 'cmd.exe', timeout: 5000 },
      (err, stdout) => {
        if (err || !stdout) {
          const totalGB = (os.totalmem() / (1024 ** 3)).toFixed(1);
          const freeGB = (os.freemem() / (1024 ** 3)).toFixed(1);
          const usedPct = ((1 - os.freemem() / os.totalmem()) * 100).toFixed(1);
          const cpuCores = os.cpus().length;
          resolve(buildToolResult({
            success: true, verified: true, state: 'completed', action: 'system_stats',
            message: `يا مظهر، الرام الإجمالي ${totalGB} جيجا، المتوفر ${freeGB} جيجا (استخدام حوالي ${usedPct}%)، والمعالج ${cpuCores} نواة على ${os.platform()}.`,
            stats: { totalGB, freeGB, usedPct, cpuCores },
          }));
          return;
        }

        const out = stdout.trim();
        const parts = out.split('|');
        const getVal = (label) => {
          const p = parts.find((x) => x.startsWith(`${label}:`));
          return p ? p.split(':')[1] : null;
        };
        const ramPct = getVal('RAM');
        const cpuPct = getVal('CPU');
        const batPct = getVal('BAT');
        const onAc = getVal('AC') === 'True';
        const acText = batPct === null ? 'لا بطارية مكتشفة' : onAc ? 'على الشاحن' : 'مش على الشاحن';
        const batText = batPct === null ? 'غير متاح' : `${batPct}%`;

        resolve(buildToolResult({
          success: true, verified: true, state: 'completed', action: 'system_stats',
          message: `يا مظهر، الرامات دلوقتي مستخدم منها ${ramPct}%، والمعالج ${cpuPct}%، والبطارية ${batText} (${acText}).`,
          stats: { ramPct, cpuPct, batteryPct: batPct, onAcPower: onAc },
        }));
      }
    );
  });
}