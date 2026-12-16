import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runAgent } from '../ai/agent.js';
import { getDb } from '../ai/memoryStore.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessRunning(imageName) {
  try {
    const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.toLowerCase().includes(imageName.toLowerCase());
  } catch {
    return false;
  }
}

function discoverDemoApp() {
  const dirs = [
    path.join(os.homedir(), 'Desktop'),
    'C:\\Users\\Public\\Desktop',
    'D:\\projects',
  ];

  // 1. Search for pos / point
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const lower = entry.name.toLowerCase();
        if ((lower.includes('pos') || lower.includes('point')) && (lower.endsWith('.exe') || lower.endsWith('.lnk'))) {
          const base = path.basename(entry.name, path.extname(entry.name));
          return { name: base, processGuess: `${base}.exe` };
        }
      }
    } catch { }
  }

  // 2. Fallback: notepad (clean, reliable GUI app)
  return { name: 'النوت باد', processGuess: 'notepad.exe' };
}

function getTokens(res) {
  return res?.usage?.total_tokens ?? 0;
}

function getToolResult(res) {
  if (Array.isArray(res?.toolResults) && res.toolResults.length > 0) {
    const tr = res.toolResults[0];
    return tr?.result ?? tr?.output ?? tr;
  }
  return null;
}

async function main() {
  const demoApp = discoverDemoApp();
  console.log(`Discovered Demo App: "${demoApp.name}" (process: ${demoApp.processGuess})\n`);

  const rows = [];

  async function execStep(num, prompt, expectedRoute, verifyFn) {
    const t0 = Date.now();
    const res = await runAgent({ prompt, sessionId: 'live-demo-applauncher' });
    const ms = Date.now() - t0;
    const tokens = getTokens(res);
    const toolRes = getToolResult(res);
    const route = tokens === 0 ? 'FastPath' : 'LLM';
    const { pass, actual } = await verifyFn(res, tokens, toolRes);
    rows.push({ num, prompt, route, status: pass ? 'PASS' : 'FAIL', actual, tokens, ms });
    console.log(`[${pass ? 'PASS' : 'FAIL'}] #${num} "${prompt}" -> ${actual} (${tokens} tokens, ${ms}ms)`);
    await sleep(1200);
  }

  // 1. Open discovered app
  await execStep(1, `افتح ${demoApp.name}`, 'FastPath', async (_res, tokens, toolRes) => {
    const running = isProcessRunning(demoApp.processGuess);
    const pass = tokens === 0 && (running || toolRes?.success === true);
    return { pass, actual: `${demoApp.processGuess}=${running}, verified=${toolRes?.verified}` };
  });

  // 2. Graceful close
  await execStep(2, `اقفل ${demoApp.name}`, 'FastPath', async (_res, tokens, toolRes) => {
    const running = isProcessRunning(demoApp.processGuess);
    const pass = tokens === 0 && !running && toolRes?.success === true;
    return { pass, actual: `${demoApp.processGuess}=${running}, verified=${toolRes?.verified}` };
  });

  // 3a. Open mspaint
  await execStep('3a', 'افتح الرسام', 'FastPath', async (_res, tokens, toolRes) => {
    const running = isProcessRunning('mspaint.exe');
    const pass = tokens === 0 && running && toolRes?.success === true;
    return { pass, actual: `mspaint.exe=${running}, verified=${toolRes?.verified}` };
  });

  // 3b. Force kill mspaint
  await execStep('3b', 'اقتل الرسام', 'FastPath', async (_res, tokens, toolRes) => {
    const running = isProcessRunning('mspaint.exe');
    const pass = tokens === 0 && !running && toolRes?.success === true;
    return { pass, actual: `mspaint.exe=${running}, mode=kill` };
  });

  // 4. Open YouTube (FastPath)
  await execStep(4, 'افتح يوتيوب', 'FastPath', async (_res, tokens, toolRes) => {
    const pass = tokens === 0 && toolRes?.success === true;
    return { pass, actual: `open_url success=${toolRes?.success}` };
  });

  // 5. Play specific YouTube video (Semantic Router + LLM)
  await execStep(5, 'شغل لي آخر فيديو ليوسف عثمان على يوتيوب', 'LLM', async (_res, tokens, toolRes) => {
    const db = getDb();
    const logRow = db.prepare('SELECT user_query, tools_called, status FROM request_logs ORDER BY id DESC LIMIT 1').get();
    const pass = toolRes?.success === true && Boolean(logRow);
    return { pass, actual: `play_youtube=${toolRes?.success}, db_logged=${Boolean(logRow)}` };
  });

  // 6. Close browser tab
  await execStep(6, 'اقفل التاب', 'FastPath', async (_res, tokens, toolRes) => {
    const pass = tokens === 0 && toolRes?.success === true;
    return { pass, actual: `close_browser_tab=${toolRes?.success}` };
  });

  console.log('\n| رقم الخطوة | الجملة | المسار | الحالة | التحقق الفعلي من الويندوز | التوكنز | الزمن ms |');
  console.log('|---|---|---|---|---|---|---|');
  for (const r of rows) {
    console.log(`| ${r.num} | ${r.prompt} | ${r.route} | ${r.status} | ${r.actual} | ${r.tokens} | ${r.ms} |`);
  }

  const passedCount = rows.filter((r) => r.status === 'PASS').length;
  console.log(`\nSummary: ${passedCount}/${rows.length} PASSED`);
  if (passedCount !== rows.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
