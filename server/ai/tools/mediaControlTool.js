import { tool } from 'ai';
import { z } from 'zod';
import { exec } from 'child_process';
import { buildToolResult } from '../utils/windowsShell.js';

export const mediaControl = tool({
  description:
    'التحكم في الصوت والتشغيل على ويندوز: رفع/خفض الصوت، ضبط نسبة مئوية دقيقة، كتم/إيقاف الكتم، تشغيل/إيقاف مؤقت، ملء الشاشة، مسار سابق/التالي.',
  inputSchema: z.object({
    action: z.enum([
      'volume_step', 'volume_set_exact', 'mute_toggle', 'play_pause', 'fullscreen_toggle', 'next_prev_track',
    ]),
    direction: z.enum(['up', 'down']).optional().describe('لـ volume_step: up أو down'),
    percent: z.number().min(0).max(100).optional().describe('لـ volume_set_exact: النسبة المئوية 0-100'),
    track: z.enum(['next', 'prev']).optional().describe('لـ next_prev_track: next أو prev'),
  }),
  execute: async ({ action, direction, percent, track }) => {
    if (action === 'volume_step') {
      const vk = direction === 'up' ? 0xAF : 0xAE; // VK_VOLUME_UP / VK_VOLUME_DOWN
      const reply = direction === 'up'
        ? 'حالا يا برنس، رفعتلك الصوت'
        : 'وطيتلك الصوت';
      return sendMediaKey(vk, reply);
    }

    if (action === 'volume_set_exact') {
      if (percent == null) {
        return buildToolResult({
          success: false, verified: false, state: 'failed',
          message: 'المعايرة نسبة مئوية مطلوبة.',
          error: { code: 'MISSING_PERCENT', reason: 'أضف النسبة المطلوبة مثل 50%.', recoveryHint: 'قل: خلي الصوت 50%' },
        });
      }
      return setMasterVolume(percent);
    }

    if (action === 'mute_toggle') {
      return sendMediaKey(0xAD, 'كتمت الصوت', 'toggle'); // VK_VOLUME_MUTE
    }

    if (action === 'play_pause') {
      return sendMediaKey(0xB3, 'تم التبديل بين التشغيل والإيقاف المؤقت'); // VK_MEDIA_PLAY_PAUSE
    }

    if (action === 'fullscreen_toggle') {
      return toggleFullscreen();
    }

    if (action === 'next_prev_track') {
      const vk = track === 'next' ? 0xB0 : 0xB1; // VK_MEDIA_NEXT_TRACK / VK_MEDIA_PREV_TRACK
      const reply = track === 'next'
        ? 'حالا يا ريس، جبتلك اللي بعده.'
        : 'حالا يا ريس، جبتلك اللي قبله.';
      return sendMediaKey(vk, reply);
    }

    return buildToolResult({
      success: false, verified: false, state: 'failed',
      message: 'إجراء غير معترف به.',
      error: { code: 'UNKNOWN_ACTION', reason: `الإجراء "${action}" غير مدعوم.` },
    });
  },
});

function sendMediaKey(vk, reply, mode = 'press') {
  const psScript = `
$sig = '[DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);';
Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public class K { $sig }" -ErrorAction SilentlyContinue;
[K]::keybd_event(${vk}, 0, 0, [UIntPtr]::Zero);
Start-Sleep -Milliseconds 50;
[K]::keybd_event(${vk}, 0, 2, [UIntPtr]::Zero);
`;

  return new Promise((resolve) => {
    exec(`powershell -NoProfile -Command "${psScript.replace(/"/g, '\\"')}"`, { shell: 'cmd.exe', timeout: 5000 }, (err) => {
      if (err) {
        resolve(buildToolResult({ success: false, verified: false, state: 'failed', message: 'فشل إرسال مفتاح الوسائط.', error: { code: 'MEDIA_KEY_FAILED', reason: err.message, recoveryHint: 'تأكد من تشغيل مشغل وسائط.' } }));
      } else {
        resolve(buildToolResult({ success: true, verified: true, state: 'completed', message: reply }));
      }
    });
  });
}

function setMasterVolume(percent) {
  const psScript = `
$volume = ${percent} / 100;
$audio = (New-Object -ComObject WScript.Shell).SendKeys;
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume { uint f(); uint f2(); uint GetMasterVolumeLevelScalar(out float f); uint SetMasterVolumeLevelScalar(float f, System.Guid g); }
"@
$devices = (New-Object -ComObject MMDeviceEnumerator).GetDefaultAudioEndpoint(0, 1);
$vol = $devices.AudioEndpointVolume;
$vol.SetMasterVolumeLevelScalar($volume, [System.Guid]::Empty);
`;

  return new Promise((resolve) => {
    exec(`powershell -NoProfile -Command "${psScript.replace(/"/g, '\\"')}"`, { shell: 'cmd.exe', timeout: 5000 }, (err) => {
      if (err) {
        resolve(buildToolResult({ success: false, verified: false, state: 'failed', message: 'فشل ضبط مستوى الصوت.', error: { code: 'VOLUME_SET_FAILED', reason: err.message, recoveryHint: 'تأكد من وجود جهاز إخراج صوت.' } }));
      } else {
        resolve(buildToolResult({ success: true, verified: true, state: 'completed', message: `تمام يا مظهر، ظبطتلك الصوت على ${percent}%.` }));
      }
    });
  });
}

function toggleFullscreen() {
  const psScript = `
$sig = '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);';
Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public class W { $sig }" -ErrorAction SilentlyContinue;
$hwnd = [W]::GetForegroundWindow();
[W]::keybd_event(0x46, 0, 0, [UIntPtr]::Zero); // F key
Start-Sleep -Milliseconds 50;
[W]::keybd_event(0x46, 0, 2, [UIntPtr]::Zero);
`;

  return new Promise((resolve) => {
    exec(`powershell -NoProfile -Command "${psScript.replace(/"/g, '\\"')}"`, { shell: 'cmd.exe', timeout: 5000 }, (err) => {
      if (err) {
        resolve(buildToolResult({ success: false, verified: false, state: 'failed', message: 'فشل تبديل ملء الشاشة.', error: { code: 'FULLSCREEN_FAILED', reason: err.message, recoveryHint: 'تأكد من وجود نافذة نشطة.' } }));
      } else {
        resolve(buildToolResult({ success: true, verified: true, state: 'completed', message: 'حالا يا برنس، كبرتلك الشاشة.' }));
      }
    });
  });
}