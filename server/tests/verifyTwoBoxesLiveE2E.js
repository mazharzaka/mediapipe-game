import { execFile } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { runAgent } from '../ai/agent.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VOLUME_EXE = path.resolve(__dirname, '../bin/volume.exe');

function execVolume(args) {
  return new Promise((resolve) => {
    execFile(VOLUME_EXE, args, { timeout: 3000 }, (err, stdout, stderr) => {
      const out = String(stdout || '').trim();
      const match = out.match(/VOL:(\d+)\|MUTE:(True|False)/i);
      resolve({
        ok: !err && Boolean(match),
        percent: match ? Number(match[1]) : null,
        muted: match ? match[2].toLowerCase() === 'true' : null,
        raw: out || String(stderr || err?.message || ''),
      });
    });
  });
}

function getTokens(res) {
  return res?.usage?.total_tokens ?? 0;
}

function getToolOutputs(res) {
  const results = [];
  if (Array.isArray(res?.toolResults)) {
    for (const tr of res.toolResults) {
      results.push(tr?.result ?? tr?.output ?? tr);
    }
  }
  return results;
}

async function main() {
  const withLock = process.argv.includes('--with-lock');
  const initialVol = await execVolume(['get']);
  console.log(`Initial Volume State: ${initialVol.percent}% (muted: ${initialVol.muted})\n`);

  const steps = [
    {
      num: 1,
      prompt: 'خلي الصوت 35%',
      verify: async (res) => {
        const v = await execVolume(['get']);
        const tokens = getTokens(res);
        const pass = v.ok && v.percent === 35 && tokens === 0;
        return { pass, actual: `VOL=${v.percent}%, MUTE=${v.muted}` };
      },
    },
    {
      num: 2,
      prompt: 'اعلي الصوت',
      verify: async (res) => {
        const v = await execVolume(['get']);
        const tokens = getTokens(res);
        const pass = v.ok && v.percent > 35 && tokens === 0;
        return { pass, actual: `VOL=${v.percent}%, MUTE=${v.muted}` };
      },
    },
    {
      num: 3,
      prompt: 'وطي الصوت',
      verify: async (res) => {
        const v = await execVolume(['get']);
        const tokens = getTokens(res);
        const pass = v.ok && v.percent <= 45 && tokens === 0;
        return { pass, actual: `VOL=${v.percent}%, MUTE=${v.muted}` };
      },
    },
    {
      num: 4,
      prompt: 'اكتم الصوت',
      verify: async (res) => {
        const v = await execVolume(['get']);
        const tokens = getTokens(res);
        const pass = v.ok && v.muted === true && tokens === 0;
        return { pass, actual: `VOL=${v.percent}%, MUTE=${v.muted}` };
      },
    },
    {
      num: 5,
      prompt: 'فك الكتم',
      verify: async (res) => {
        const v = await execVolume(['get']);
        const tokens = getTokens(res);
        const pass = v.ok && v.muted === false && tokens === 0;
        return { pass, actual: `VOL=${v.percent}%, MUTE=${v.muted}` };
      },
    },
    {
      num: 6,
      prompt: 'شغل السماعة',
      verify: async (res) => {
        const tokens = getTokens(res);
        const outs = getToolOutputs(res);
        const hasOutput = outs.some((o) => o?.action === 'volume' && o?.mode === 'output' && o?.success);
        const pass = (hasOutput || /أجهزة الصوت|السماعة|Speakers/i.test(res?.text || '')) && tokens === 0;
        return { pass, actual: (res?.text || '').slice(0, 60).replace(/\n/g, ' ') };
      },
    },
    {
      num: 7,
      prompt: 'وقف الأغنية',
      verify: async (res) => {
        const tokens = getTokens(res);
        const outs = getToolOutputs(res);
        const ok = outs.some((o) => o?.action === 'playback' && o?.mode === 'play_pause' && o?.success);
        const pass = ok && tokens === 0;
        return { pass, actual: ok ? 'play_pause sent' : (res?.text || '').slice(0, 50) };
      },
    },
    {
      num: 8,
      prompt: 'اللي بعده',
      verify: async (res) => {
        const tokens = getTokens(res);
        const outs = getToolOutputs(res);
        const ok = outs.some((o) => o?.action === 'playback' && o?.mode === 'next' && o?.success);
        const pass = ok && tokens === 0;
        return { pass, actual: ok ? 'next sent' : (res?.text || '').slice(0, 50) };
      },
    },
    {
      num: 9,
      prompt: 'خلي الشاشتين extend',
      verify: async (res) => {
        const tokens = getTokens(res);
        const outs = getToolOutputs(res);
        const text = res?.text || '';
        const ok =
          outs.some((o) => o?.action === 'display' && o?.mode === 'extend' && o?.success) ||
          /تفعيل وضع التوسيع|extend/i.test(text);
        const pass = ok && tokens === 0;
        return { pass, actual: ok ? 'DisplaySwitch /extend' : text.slice(0, 50) };
      },
    },
    {
      num: 10,
      prompt: 'اطفي الشاشة',
      verify: async (res) => {
        const tokens = getTokens(res);
        const text = res?.text || '';
        const isClarification = text.includes('؟') || /تقصد|توضيح|إطفاء|Sleep/i.test(text);
        const pass = isClarification && tokens === 0;
        return { pass, actual: text.slice(0, 60).replace(/\n/g, ' ') };
      },
    },
    {
      num: 11,
      prompt: 'الرامات عاملة كام دلوقتي',
      verify: async (res) => {
        const tokens = getTokens(res);
        const text = res?.text || '';
        const pass = /GB|رام|RAM|مستخدم/i.test(text) && tokens === 0;
        return { pass, actual: text.slice(0, 60).replace(/\n/g, ' ') };
      },
    },
    {
      num: 12,
      prompt: 'مساحة القرص C فاضية قد إيه',
      verify: async (res) => {
        const tokens = getTokens(res);
        const text = res?.text || '';
        const pass = /GB|C:|مساحة|متاح/i.test(text) && tokens === 0;
        return { pass, actual: text.slice(0, 60).replace(/\n/g, ' ') };
      },
    },
    {
      num: 13,
      prompt: 'حالة المعالج CPU',
      verify: async (res) => {
        const tokens = getTokens(res);
        const text = res?.text || '';
        const pass = /%|CPU|المعالج/i.test(text) && tokens === 0;
        return { pass, actual: text.slice(0, 60).replace(/\n/g, ' ') };
      },
    },
    {
      num: 14,
      prompt: 'اتشيك على 11.25',
      verify: async (res) => {
        const tokens = getTokens(res);
        const text = res?.text || '';
        const outs = getToolOutputs(res);
        const ok = outs.some((o) => o?.action === 'network' || o?.target === '11.25') || /11\.25|شبكة|Ping|اتصال/i.test(text);
        const pass = ok && tokens === 0;
        return { pass, actual: text.slice(0, 60).replace(/\n/g, ' ') };
      },
    },
    {
      num: 15,
      prompt: 'اعمل ريستارت للجهاز',
      verify: async (res) => {
        const tokens = getTokens(res);
        const hasPending = Boolean(res?.pending_confirmation) || /تأكيد|متأكد|إعادة تشغيل/i.test(res?.text || '');
        const pass = hasPending && tokens === 0;
        return {
          pass,
          actual: res?.pending_confirmation ? 'pending_confirmation returned' : (res?.text || '').slice(0, 50),
        };
      },
    },
  ];

  if (withLock) {
    steps.push({
      num: 16,
      prompt: 'لوك الشاشة',
      verify: async (res) => {
        const tokens = getTokens(res);
        const outs = getToolOutputs(res);
        const ok = outs.some((o) => o?.action === 'power' && o?.mode === 'lock' && o?.success);
        const pass = ok && tokens === 0;
        return { pass, actual: ok ? 'Workstation locked' : (res?.text || '').slice(0, 50) };
      },
    });
  }

  const rows = [];
  let passedCount = 0;

  try {
    for (const step of steps) {
      const t0 = Date.now();
      let res;
      let status = 'FAIL';
      let actual = '';
      let tokens = 0;
      try {
        res = await runAgent({
          prompt: step.prompt,
          persistMessages: false,
          sessionId: 'live_e2e_two_boxes',
        });
        tokens = getTokens(res);
        const check = await step.verify(res);
        status = check.pass ? 'PASS' : 'FAIL';
        actual = check.actual;
        if (check.pass) passedCount++;
      } catch (err) {
        status = 'FAIL';
        actual = `ERROR: ${err.message}`;
      }
      const ms = Date.now() - t0;
      rows.push({
        num: step.num,
        prompt: step.prompt,
        status,
        actual,
        tokens,
        ms,
      });
    }
  } finally {
    if (initialVol.ok && initialVol.percent !== null) {
      await execVolume(['set', String(initialVol.percent)]);
      await execVolume([initialVol.muted ? 'mute' : 'unmute']);
      console.log(`\nRestored Volume State: ${initialVol.percent}% (muted: ${initialVol.muted})`);
    }
  }

  console.log('\n| # | الجملة | الحالة | النتيجة الفعلية على الويندوز | التوكنز | الزمن ms |');
  console.log('|---|--------|--------|------------------------------|---------|----------|');
  for (const r of rows) {
    console.log(`| ${r.num} | ${r.prompt} | ${r.status} | ${r.actual} | ${r.tokens} | ${r.ms} |`);
  }
  console.log(`\nSummary: ${passedCount}/${rows.length} PASSED`);
  process.exit(passedCount === rows.length ? 0 : 1);
}

main();
