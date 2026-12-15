import { tool } from 'ai';
import { z } from 'zod';
import { exec as nodeExec } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { buildToolResult } from '../utils/windowsShell.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NETWORK_HOSTS_PATH = path.resolve(__dirname, '../../config/networkHosts.json');

let execImpl = nodeExec;
export function setExecForTests(fn) {
  execImpl = typeof fn === 'function' ? fn : nodeExec;
}
export function resetExecForTests() {
  execImpl = nodeExec;
}

function runExec(cmd, opts = { shell: 'cmd.exe' }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (err, stdout = '', stderr = '') => {
      if (settled) return;
      settled = true;
      resolve({ err, stdout: stdout || '', stderr: stderr || '' });
    };
    try {
      const child = execImpl(cmd, opts, (err, stdout, stderr) => {
        finish(err, stdout, stderr);
      });
      if (child && typeof child.on === 'function') {
        child.on('error', (err) => finish(err));
      }
    } catch (err) {
      finish(err);
    }
  });
}

function loadNetworkConfig() {
  try {
    if (fs.existsSync(NETWORK_HOSTS_PATH)) {
      return JSON.parse(fs.readFileSync(NETWORK_HOSTS_PATH, 'utf8'));
    }
  } catch {}
  return { defaultPrefix: '150.200.', gates: [], restaurants: [], servers: [], other: [] };
}

export function expandHostTarget(raw, defaultPrefix = '150.200.') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return { host: '', port: null };
  const [hostPart, portPart] = trimmed.split(':');
  const port = portPart && /^\d+$/.test(portPart) ? Number(portPart) : null;
  const fullHost = /^\d{1,3}\.\d{1,3}$/.test(hostPart) ? `${defaultPrefix}${hostPart}` : hostPart;
  return { host: fullHost, port };
}

function checkTcpPort(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = new net.Socket();
    let settled = false;
    const finish = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ open, latencyMs: Date.now() - start });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

async function pingHost(host) {
  const start = Date.now();
  const { err, stdout } = await runExec(`ping -n 1 -w 800 ${host}`, { shell: 'cmd.exe', timeout: 2000 });
  const online = !err && /TTL=/i.test(stdout);
  const timeMatch = stdout.match(/time[=<](\d+)\s*ms/i);
  const latencyMs = timeMatch ? Number(timeMatch[1]) : Date.now() - start;
  return { online, latencyMs };
}

function getLocalIpv4() {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return '127.0.0.1';
}

export const system_admin = tool({
  description: 'أداة إدارة النظام: التحكم في الطاقة، فحص صحة الجهاز، وفحص الشبكة.',
  inputSchema: z.object({
    action: z.enum(['power_control', 'system_health', 'network_check']),
    mode: z.enum(['lock', 'sleep', 'restart', 'shutdown']).optional().describe('وضع power_control (إلزامي)'),
    metric: z.enum(['ram', 'disk', 'cpu', 'all']).optional().describe('مقياس system_health (إلزامي)'),
    target: z.string().optional().describe('IP أو اختصار مثل 11.25 أو host:port أو all'),
    category: z.enum(['gates', 'restaurants', 'servers', 'all']).optional().describe('قسم الشبكة للفحص'),
  }),
  execute: async ({ action, mode, metric, target, category }, { serverConfirmed = false } = {}) => {
    if (action === 'power_control') {
      if (!mode) {
        return {
          success: false,
          verified: false,
          state: 'failed',
          action: 'power_control',
          error: 'MISSING_PARAM',
          message: 'يجب تحديد mode عند استدعاء power_control.',
        };
      }

      if (mode === 'lock') {
        const { err } = await runExec('rundll32.exe user32.dll,LockWorkStation');
        if (err) {
          return buildToolResult({
            success: false,
            verified: false,
            state: 'failed',
            action: 'power_control',
            mode,
            message: 'فشل قفل الشاشة يا ريس.',
            error: { code: 'POWER_LOCK_FAILED', reason: err.message },
          });
        }
        return buildToolResult({
          success: true,
          verified: true,
          state: 'completed',
          action: 'power_control',
          mode,
          message: 'تمام، حالا هقفل لك الشاشة.',
        });
      }

      const meta = {
        sleep: {
          cmd: 'rundll32.exe powrprof.dll,SetSuspendState 0,1,0',
          title: 'تفعيل وضع السكون (Sleep)',
          prompt: 'متأكد إنك عايز تدخل الجهاز وضع السكون؟',
          done: 'تم إدخال الجهاز في وضع السكون.',
        },
        restart: {
          cmd: 'shutdown /r /t 0',
          title: 'إعادة تشغيل الكمبيوتر (Restart)',
          prompt: 'متأكد إنك عايز تعمل ريستارت للجهاز؟',
          done: 'جاري إعادة تشغيل الجهاز.',
        },
        shutdown: {
          cmd: 'shutdown /s /t 0',
          title: 'إيقاف تشغيل الكمبيوتر (Shutdown)',
          prompt: 'متأكد إنك عايز تطفي الجهاز؟',
          done: 'جاري إيقاف تشغيل الجهاز.',
        },
      }[mode];

      if (serverConfirmed !== true) {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'awaiting_confirmation',
          status: 'awaiting_confirmation',
          requiresConfirmation: true,
          action: 'power_control',
          mode,
          pendingAction: {
            id: `power_${mode}_${Date.now()}`,
            toolName: 'system_admin',
            realAction: mode,
            action: 'power_control',
            args: { action: 'power_control', mode },
            title: meta.title,
            reason: `طلب ${meta.title}`,
            confirmationPrompt: meta.prompt,
          },
          error: {
            code: 'CONFIRMATION_REQUIRED',
            reason: 'هذا الإجراء يتطلب موافقة صريحة.',
            recoveryHint: 'اضغط موافق أو قل: موافق / أيوة.',
          },
          message: meta.prompt,
        });
      }

      const { err } = await runExec(meta.cmd);
      if (err) {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'failed',
          action: 'power_control',
          mode,
          message: `فشل تنفيذ ${mode}.`,
          error: { code: 'POWER_EXEC_FAILED', reason: err.message },
        });
      }
      return buildToolResult({
        success: true,
        verified: true,
        state: 'completed',
        action: 'power_control',
        mode,
        message: meta.done,
      });
    }

    if (action === 'system_health') {
      if (!metric) {
        return {
          success: false,
          verified: false,
          state: 'failed',
          action: 'system_health',
          error: 'MISSING_PARAM',
          message: 'يجب تحديد metric عند استدعاء system_health.',
        };
      }
      return getSystemHealth(metric);
    }

    if (action === 'network_check') {
      return handleNetworkCheck({ target, category });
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

export const systemPower = system_admin;

function getInstantRamStat() {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedPct = totalBytes > 0 ? Math.round((1 - freeBytes / totalBytes) * 1000) / 10 : 0;
  return String(usedPct);
}

function getInstantDiskStat() {
  const drives = ['C', 'D'];
  const parts = [];
  for (const drive of drives) {
    try {
      const stat = fs.statfsSync(`${drive}:\\`);
      const freeGB = Math.round(((stat.bavail * stat.bsize) / (1024 ** 3)) * 10) / 10;
      const totalGB = Math.round(((stat.blocks * stat.bsize) / (1024 ** 3)) * 10) / 10;
      parts.push(`${drive}:${freeGB}GB_free/${totalGB}GB`);
    } catch {
      // Drive not present or inaccessible
    }
  }
  return parts.join(',');
}

async function getSystemHealth(metric) {
  const data = {};
  if (metric === 'ram' || metric === 'all') {
    data.RAM = getInstantRamStat();
  }
  if (metric === 'disk' || metric === 'all') {
    const diskStr = getInstantDiskStat();
    if (diskStr) data.DISK = diskStr;
  }

  if (metric === 'cpu' || metric === 'all') {
    const cmd =
      'powershell -NoProfile -Command "$cpu=(Get-CimInstance Win32_Processor|Select -First 1).LoadPercentage; Write-Output \\"CPU:$cpu\\""';
    const { err, stdout } = await runExec(cmd, { shell: 'cmd.exe', timeout: 8000 });
    if (err && !stdout && metric === 'cpu') {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'system_health',
        metric,
        message: 'تعذر قراءة إحصائيات المعالج.',
        error: { code: 'STATS_FAILED', reason: err.message },
      });
    }
    if (stdout) {
      const match = stdout.match(/CPU:(\d+(?:\.\d+)?)/i);
      if (match) data.CPU = match[1];
    }
  }

  const summary = [];
  if (data.RAM !== undefined) summary.push(`الرام: ${data.RAM}%`);
  if (data.CPU !== undefined) summary.push(`المعالج: ${data.CPU}%`);
  if (data.DISK !== undefined) summary.push(`الأقراص: ${data.DISK}`);

  return buildToolResult({
    success: true,
    verified: true,
    state: 'completed',
    action: 'system_health',
    metric,
    stats: data,
    message: summary.length ? summary.join(' | ') : 'لا توجد إحصائيات متاحة.',
  });
}

async function handleNetworkCheck({ target, category }) {
  const config = loadNetworkConfig();
  const prefix = config.defaultPrefix || '150.200.';

  if (category || target === 'all') {
    const cats = category && category !== 'all' ? [category] : ['gates', 'restaurants', 'servers'];
    const summary = {};
    await Promise.all(
      cats.map(async (cat) => {
        const list = Array.isArray(config[cat]) ? config[cat] : [];
        summary[cat] = await Promise.all(
          list.map(async (item) => {
            const { host, port } = expandHostTarget(item.host, prefix);
            const [pingRes, tcpRes] = await Promise.all([
              pingHost(host),
              port ? checkTcpPort(host, port, 800) : Promise.resolve(null),
            ]);
            const online = port ? (pingRes.online || tcpRes?.open) : pingRes.online;
            return {
              name: item.name,
              host: port ? `${host}:${port}` : host,
              online,
              latencyMs: pingRes.latencyMs,
              ...(tcpRes ? { tcpOpen: tcpRes.open } : {}),
            };
          })
        );
      })
    );

    const total = Object.values(summary).flat().length;
    const online = Object.values(summary).flat().filter((r) => r.online).length;
    return buildToolResult({
      success: true,
      verified: true,
      state: 'completed',
      action: 'network_check',
      category: category || 'all',
      summary,
      message: `فحص الشبكة (${category || 'الكل'}): ${online}/${total} جهاز شغال (Online).`,
    });
  }

  if (target) {
    const { host, port } = expandHostTarget(target, prefix);
    const [pingRes, tcpRes] = await Promise.all([
      pingHost(host),
      port ? checkTcpPort(host, port, 800) : Promise.resolve(null),
    ]);
    const isUp = port ? (pingRes.online || tcpRes?.open) : pingRes.online;
    return buildToolResult({
      success: true,
      verified: true,
      state: 'completed',
      action: 'network_check',
      target: port ? `${host}:${port}` : host,
      online: isUp,
      latencyMs: pingRes.latencyMs,
      tcpOpen: tcpRes ? tcpRes.open : undefined,
      message: `${port ? `${host}:${port}` : host}: ${isUp ? 'Online' : 'Offline'} (${pingRes.latencyMs}ms)${tcpRes ? ` | TCP:${tcpRes.open ? 'Open' : 'Closed'}` : ''}`,
    });
  }

  const [inet, flush] = await Promise.all([
    pingHost('8.8.8.8'),
    runExec('ipconfig /flushdns'),
  ]);
  const localIp = getLocalIpv4();
  return buildToolResult({
    success: true,
    verified: true,
    state: 'completed',
    action: 'network_check',
    localIp,
    internetOnline: inet.online,
    latencyMs: inet.latencyMs,
    dnsFlushed: !flush.err,
    message: `الإنترنت: ${inet.online ? 'متصل' : 'غير متصل'} (${inet.latencyMs}ms) | الـ IP المحلي: ${localIp} | تم عمل Flush DNS.`,
  });
}
