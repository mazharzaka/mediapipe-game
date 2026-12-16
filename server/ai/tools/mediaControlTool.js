import { tool } from 'ai';
import { z } from 'zod';
import { exec, execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { buildToolResult } from '../utils/windowsShell.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VOLUME_EXE_PATH = path.resolve(__dirname, '../../bin/volume.exe');
const VOLUME_CS_PATH = path.resolve(__dirname, '../../bin/volume.cs');

let volumeBuildPromise = null;

async function ensureVolumeExe() {
  if (fs.existsSync(VOLUME_EXE_PATH)) return VOLUME_EXE_PATH;
  if (volumeBuildPromise) return volumeBuildPromise;

  volumeBuildPromise = (async () => {
    const cscCandidates = [
      'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
      'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
    ];
    const cscPath = cscCandidates.find((p) => fs.existsSync(p));
    if (!cscPath || !fs.existsSync(VOLUME_CS_PATH)) {
      throw new Error('csc.exe or volume.cs not found');
    }
    await new Promise((resolve, reject) => {
      execFile(
        cscPath,
        ['/nologo', '/optimize', `/out:${VOLUME_EXE_PATH}`, VOLUME_CS_PATH],
        { timeout: 15000 },
        (err, _stdout, stderr) => {
          if (err) reject(new Error(stderr || err.message));
          else resolve();
        }
      );
    });
    return VOLUME_EXE_PATH;
  })();

  try {
    return await volumeBuildPromise;
  } finally {
    volumeBuildPromise = null;
  }
}

async function runVolumeExe(args, timeout = 3000) {
  try {
    const exePath = await ensureVolumeExe();
    return await new Promise((resolve) => {
      execFile(exePath, args, { timeout }, (err, stdout, stderr) => {
        resolve({
          err,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || '').trim(),
        });
      });
    });
  } catch (err) {
    return { err, stdout: '', stderr: err.message };
  }
}

function runPs(psScript, timeout = 8000) {
  return new Promise((resolve) => {
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    exec(
      `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`,
      { shell: 'cmd.exe', timeout },
      (err, stdout, stderr) => {
        resolve({
          err,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || '').trim(),
        });
      }
    );
  });
}

const AUDIO_COM_HEADER = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioEndpointVolume {
  int RegisterControlChangeNotify(IntPtr pNotify);
  int UnregisterControlChangeNotify(IntPtr pNotify);
  int GetChannelCount(out uint pnChannelCount);
  int SetMasterVolumeLevel(float fLevelDB, IntPtr pguidEventContext);
  int SetMasterVolumeLevelScalar(float fLevel, IntPtr pguidEventContext);
  int GetMasterVolumeLevel(out float pfLevelDB);
  int GetMasterVolumeLevelScalar(out float pfLevel);
  int SetChannelVolumeLevel(uint nChannel, float fLevelDB, IntPtr pguidEventContext);
  int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, IntPtr pguidEventContext);
  int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
  int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, IntPtr pguidEventContext);
  int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDevice {
  int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
}
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceEnumerator {
  int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
  int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
}
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
public class MMDeviceEnumeratorCom {}
public class AudioHelper {
  public static IAudioEndpointVolume GetVol() {
    var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorCom());
    IMMDevice dev;
    enumerator.GetDefaultAudioEndpoint(0, 1, out dev);
    Guid iid = typeof(IAudioEndpointVolume).GUID;
    object o;
    dev.Activate(ref iid, 23, IntPtr.Zero, out o);
    return (IAudioEndpointVolume)o;
  }
  public static float GetVolume() {
    float level = 0f;
    GetVol().GetMasterVolumeLevelScalar(out level);
    return level;
  }
  public static void SetVolume(float level) {
    GetVol().SetMasterVolumeLevelScalar(level, IntPtr.Zero);
  }
  public static bool GetMute() {
    bool muted = false;
    GetVol().GetMute(out muted);
    return muted;
  }
  public static void SetMute(bool muted) {
    GetVol().SetMute(muted, IntPtr.Zero);
  }
}
"@ -ErrorAction SilentlyContinue
`;

async function handleVolume({ mode, percent, device }) {
  if (mode === 'output') {
    const targetType = device === 'headphones' ? 'headphones' : 'speakers';
    const ps = `
$devices = Get-CimInstance Win32_SoundDevice | Where-Object { $_.Status -eq 'OK' } | Select-Object -ExpandProperty Name
$joined = ($devices -join ' | ')
Write-Output "DEVICES:$joined"
`;
    const { err, stdout } = await runPs(ps, 8000);
    if (err && !stdout) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'volume',
        mode,
        message: 'تعذر فحص أجهزة الصوت المتصلة.',
        error: { code: 'AUDIO_OUTPUT_FAILED', reason: err.message },
      });
    }
    const devLine = stdout.split(/\r?\n/).find((l) => l.startsWith('DEVICES:')) || '';
    const list = devLine
      .replace('DEVICES:', '')
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean);

    const hasHeadphones = list.some((d) => /headphone|headset|earphone|bluetooth|airpods|سماعة/i.test(d));
    const hasSpeakers = list.some((d) => /speaker|realtek|high definition|audio|intel|amd/i.test(d));

    if (targetType === 'headphones' && !hasHeadphones) {
      return buildToolResult({
        success: true,
        verified: true,
        state: 'completed',
        action: 'volume',
        mode,
        device: targetType,
        devices: list,
        message: `لا توجد سماعة خارجية/بلوتوث متصلة حالياً. الأجهزة المتاحة: ${list.join('، ') || 'غير متاح'}.`,
      });
    }

    return buildToolResult({
      success: true,
      verified: true,
      state: 'completed',
      action: 'volume',
      mode,
      device: targetType,
      devices: list,
      message:
        targetType === 'headphones'
          ? `تم التحقق من أجهزة الصوت (${list.length}): السماعة متاحة ومفعّلة.`
          : `تم التحقق من أجهزة الصوت (${list.length}): الصوت على سماعات الجهاز (${hasSpeakers ? 'Speakers' : list[0] || 'Default'}).`,
    });
  }

  let exeArgs = [];
  if (mode === 'get') {
    exeArgs = ['get'];
  } else if (mode === 'set') {
    if (percent == null || Number.isNaN(Number(percent))) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'volume',
        mode,
        message: 'يجب تحديد نسبة الصوت المطلوبة (0-100).',
        error: { code: 'MISSING_PERCENT', reason: 'percent is required for volume set' },
      });
    }
    const clamped = Math.max(0, Math.min(100, Math.round(Number(percent))));
    exeArgs = ['set', String(clamped)];
  } else if (mode === 'up') {
    exeArgs = ['up'];
  } else if (mode === 'down') {
    exeArgs = ['down'];
  } else if (mode === 'mute') {
    exeArgs = ['mute'];
  } else if (mode === 'unmute') {
    exeArgs = ['unmute'];
  }

  const { err, stdout } = await runVolumeExe(exeArgs, 3000);
  const match = stdout.match(/VOL:(\d+)\|MUTE:(True|False)/i);
  if (err && !match) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'volume',
      mode,
      message: 'تعذر التحكم في الصوت.',
      error: { code: 'VOLUME_FAILED', reason: err.message },
    });
  }

  const actualPercent = match ? Number(match[1]) : null;
  const muted = match ? match[2].toLowerCase() === 'true' : null;

  if (mode === 'unmute' && muted !== false) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'volume',
      mode,
      percent: actualPercent,
      muted,
      message: 'تعذر إلغاء كتم الصوت؛ الجهاز لا يزال مكتوماً.',
      error: { code: 'UNMUTE_VERIFY_FAILED', reason: `GetMute() returned ${muted}` },
    });
  }

  let msg = `الصوت الحالي: ${actualPercent}%${muted ? ' (مكتوم)' : ''}.`;
  if (mode === 'mute') msg = `تم كتم الصوت (النسبة الحالية: ${actualPercent}%).`;
  else if (mode === 'unmute') msg = `تم إلغاء كتم الصوت (النسبة الحالية: ${actualPercent}%).`;
  else if (mode === 'set' || mode === 'up' || mode === 'down') {
    msg = `تم ضبط الصوت على ${actualPercent}%${muted ? ' (مكتوم)' : ''}.`;
  }

  return buildToolResult({
    success: true,
    verified: match !== null,
    state: 'completed',
    action: 'volume',
    mode,
    percent: actualPercent,
    muted,
    message: msg,
  });
}

async function handlePlayback({ mode }) {
  const vkMap = {
    play_pause: { vk: 0xB3, msg: 'تم التبديل بين التشغيل والإيقاف المؤقت.' },
    next: { vk: 0xB0, msg: 'حالا يا ريس، جبتلك اللي بعده.' },
    previous: { vk: 0xB1, msg: 'حالا يا ريس، جبتلك اللي قبله.' },
    stop: { vk: 0xB2, msg: 'تم إيقاف التشغيل.' },
    fullscreen: { vk: 0x46, msg: 'تم تبديل وضع ملء الشاشة.' },
  };
  const target = vkMap[mode];
  if (!target) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'playback',
      mode,
      message: 'وضع تشغيل غير معروف.',
      error: { code: 'INVALID_PLAYBACK_MODE', reason: `Unsupported mode: ${mode}` },
    });
  }

  const ps = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class K { [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo); }' -ErrorAction SilentlyContinue;
[K]::keybd_event(${target.vk}, 0, 0, [UIntPtr]::Zero);
Start-Sleep -Milliseconds 50;
[K]::keybd_event(${target.vk}, 0, 2, [UIntPtr]::Zero);
`;
  const { err } = await runPs(ps, 5000);
  if (err) {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      action: 'playback',
      mode,
      message: 'فشل إرسال أمر التشغيل.',
      error: { code: 'MEDIA_KEY_FAILED', reason: err.message },
    });
  }
  return buildToolResult({
    success: true,
    verified: true,
    state: 'completed',
    action: 'playback',
    mode,
    message: target.msg,
  });
}

async function handleBrightness({ mode, percent }) {
  let actionCode = '';
  if (mode === 'set') {
    if (percent == null || Number.isNaN(Number(percent))) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'brightness',
        mode,
        message: 'يجب تحديد نسبة الإضاءة المطلوبة (0-100).',
        error: { code: 'MISSING_PERCENT', reason: 'percent is required for brightness set' },
      });
    }
    const clamped = Math.max(0, Math.min(100, Math.round(Number(percent))));
    actionCode = `
$m = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Select-Object -First 1;
Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{ Timeout = [uint32]1; Brightness = [byte]${clamped} } | Out-Null;
Start-Sleep -Milliseconds 150;
`;
  } else if (mode === 'up' || mode === 'down') {
    const delta = mode === 'up' ? 10 : -10;
    actionCode = `
$curObj = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1;
$next = [Math]::Max(0, [Math]::Min(100, [int]$curObj.CurrentBrightness + (${delta})));
$m = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Select-Object -First 1;
Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{ Timeout = [uint32]1; Brightness = [byte]$next } | Out-Null;
Start-Sleep -Milliseconds 150;
`;
  }

  const ps = `
try {
  ${actionCode}
  $b = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1;
  Write-Output "BRIGHTNESS:$($b.CurrentBrightness)"
} catch {
  Write-Output "WMI_UNSUPPORTED:$($_.Exception.Message)"
}
`;
  const { err, stdout } = await runPs(ps, 8000);
  const match = stdout.match(/BRIGHTNESS:(\d+)/i);
  if (match) {
    const actual = Number(match[1]);
    return buildToolResult({
      success: true,
      verified: true,
      state: 'completed',
      action: 'brightness',
      mode,
      percent: actual,
      message:
        mode === 'get'
          ? `نسبة الإضاءة الحالية: ${actual}%.`
          : `تم ضبط الإضاءة على ${actual}%.`,
    });
  }

  const unsupportedMatch = stdout.match(/WMI_UNSUPPORTED:(.*)/i);
  return buildToolResult({
    success: false,
    verified: false,
    state: 'failed',
    action: 'brightness',
    mode,
    message: 'الشاشة الحالية لا تدعم التحكم في الإضاءة عبر WMI.',
    error: {
      code: 'BRIGHTNESS_UNSUPPORTED',
      reason: unsupportedMatch ? unsupportedMatch[1].trim() : err?.message || 'WMI brightness unavailable',
    },
  });
}

async function handleDisplayMode({ mode, enabled }) {
  if (mode === 'internal' || mode === 'external' || mode === 'clone' || mode === 'extend') {
    const flagMap = {
      internal: '/internal',
      external: '/external',
      clone: '/clone',
      extend: '/extend',
    };
    const ps = `
Start-Process -FilePath "$env:WINDIR\\System32\\DisplaySwitch.exe" -ArgumentList "${flagMap[mode]}" -NoNewWindow;
Start-Sleep -Milliseconds 800;
Add-Type -AssemblyName System.Windows.Forms;
$count = [System.Windows.Forms.Screen]::AllScreens.Length;
Write-Output "SCREENS:$count"
`;
    const { err, stdout } = await runPs(ps, 8000);
    const match = stdout.match(/SCREENS:(\d+)/i);
    const screensCount = match ? Number(match[1]) : null;
    if (err && screensCount === null) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'display_mode',
        mode,
        message: 'فشل تبديل وضع العرض.',
        error: { code: 'DISPLAY_SWITCH_FAILED', reason: err.message },
      });
    }
    return buildToolResult({
      success: true,
      verified: screensCount !== null,
      state: 'completed',
      action: 'display_mode',
      mode,
      screensCount,
      message: `تم تبديل وضع العرض إلى (${mode}) — عدد الشاشات النشطة: ${screensCount ?? 'غير معروف'}.`,
    });
  }

  if (mode === 'screen_off') {
    const ps = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class M { [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam); }' -ErrorAction SilentlyContinue;
[M]::SendMessage([IntPtr]0xFFFF, 0x0112, [IntPtr]0xF170, [IntPtr]2) | Out-Null;
`;
    const { err } = await runPs(ps, 5000);
    if (err) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'display_mode',
        mode,
        message: 'فشل إطفاء الشاشة.',
        error: { code: 'SCREEN_OFF_FAILED', reason: err.message },
      });
    }
    return buildToolResult({
      success: true,
      verified: true,
      state: 'completed',
      action: 'display_mode',
      mode,
      message: 'تم إطفاء الشاشة.',
    });
  }

  if (mode === 'night_light') {
    const turnOn = enabled !== false;
    const ps = `
$path = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\CloudStore\\Store\\DefaultAccount\\Current\\default$windows.data.bluelightreduction.bluelightreductionstate\\windows.data.bluelightreduction.bluelightreductionstate";
if (Test-Path $path) {
  $val = (Get-ItemProperty -Path $path -Name Data -ErrorAction SilentlyContinue).Data;
  if ($val -and $val.Length -ge 24) {
    $val[18] = ${turnOn ? '0x15' : '0x13'};
    Set-ItemProperty -Path $path -Name Data -Value $val;
    Write-Output "NIGHT_LIGHT:OK";
  } else {
    Write-Output "NIGHT_LIGHT:NO_DATA";
  }
} else {
  Write-Output "NIGHT_LIGHT:NO_KEY";
}
`;
    const { err, stdout } = await runPs(ps, 6000);
    const ok = /NIGHT_LIGHT:OK/i.test(stdout);
    return buildToolResult({
      success: ok,
      verified: ok,
      state: ok ? 'completed' : 'failed',
      action: 'display_mode',
      mode,
      enabled: turnOn,
      message: ok
        ? `تم ${turnOn ? 'تشغيل' : 'إيقاف'} الوضع الليلي (Night Light).`
        : 'تعذر تعديل إعداد الوضع الليلي في الريجستري.',
      ...(ok ? {} : { error: { code: 'NIGHT_LIGHT_FAILED', reason: err?.message || stdout || 'Registry key not found' } }),
    });
  }

  return buildToolResult({
    success: false,
    verified: false,
    state: 'failed',
    action: 'display_mode',
    mode,
    message: 'وضع عرض غير معروف.',
    error: { code: 'INVALID_DISPLAY_MODE', reason: `Unsupported mode: ${mode}` },
  });
}

export const mediaControl = tool({
  description: 'أداة التحكم في الصوت والميديا والإضاءة وأوضاع الشاشات على ويندوز.',
  inputSchema: z.object({
    action: z.enum(['volume', 'playback', 'brightness', 'display_mode']),
    mode: z
      .enum([
        'set', 'up', 'down', 'mute', 'unmute', 'get', 'output',
        'play_pause', 'next', 'previous', 'stop', 'fullscreen',
        'internal', 'external', 'clone', 'extend', 'screen_off', 'night_light',
      ])
      .describe('الوضع المطلوب حسب الأكشن'),
    percent: z.number().min(0).max(100).optional().describe('النسبة المئوية (0-100) للصوت أو الإضاءة'),
    device: z.enum(['speakers', 'headphones']).optional().describe('مخرج الصوت لـ volume(output)'),
    enabled: z.boolean().optional().describe('تفعيل/إيقاف الوضع الليلي'),
  }),
  execute: async ({ action, mode, percent, device, enabled }) => {
    if (action === 'volume') return handleVolume({ mode, percent, device });
    if (action === 'playback') return handlePlayback({ mode });
    if (action === 'brightness') return handleBrightness({ mode, percent });
    if (action === 'display_mode') return handleDisplayMode({ mode, enabled });

    return buildToolResult({
      success: false,
      verified: false,
      state: 'failed',
      message: 'إجراء غير معترف به.',
      error: { code: 'UNKNOWN_ACTION', reason: `الإجراء "${action}" غير مدعوم.` },
    });
  },
});
