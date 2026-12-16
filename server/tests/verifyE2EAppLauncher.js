import { execFileSync } from 'child_process';
import { runAgent } from '../ai/agent.js';
import { getDb } from '../ai/memoryStore.js';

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

async function runStep(label, prompt, checkFn) {
  const res = await runAgent({ prompt, history: [] });
  const tokens = getTokens(res);
  const tr = getToolResult(res);
  const ok = await checkFn(res, tr, tokens);
  console.log(
    `${ok ? 'PASS' : 'FAIL'} | ${label} | tokens=${tokens} | verified=${tr?.verified} | msg=${tr?.message || res?.reply}`
  );
  return ok;
}

async function main() {
  let allPassed = true;
  const db = getDb();

  // 1) Calculator open & close
  allPassed &= await runStep('1a. Open Calculator', 'افتح الآلة الحاسبة', (_res, tr, tokens) => {
    return tokens === 0 && tr?.verified === true && isProcessRunning('CalculatorApp.exe');
  });

  allPassed &= await runStep('1b. Close Calculator', 'اقفل الآلة الحاسبة', (_res, tr, tokens) => {
    const stillRunning = isProcessRunning('CalculatorApp.exe');
    console.log(`   [tasklist] CalculatorApp.exe running: ${stillRunning}`);
    return tokens === 0 && tr?.verified === true && !stillRunning;
  });

  // 2) Task Manager open & close (or Admin permission message)
  allPassed &= await runStep('2a. Open Task Manager', 'افتح تاسك مانجر', (_res, tr, tokens) => {
    return tokens === 0 && tr?.verified === true && isProcessRunning('Taskmgr.exe');
  });

  allPassed &= await runStep('2b. Close Task Manager', 'اقفل تاسك مانجر', (_res, tr, tokens) => {
    const stillRunning = isProcessRunning('Taskmgr.exe');
    console.log(`   [tasklist] Taskmgr.exe running: ${stillRunning}`);
    if (!stillRunning && tr?.verified === true) return tokens === 0;
    const isAdminMsg = (tr?.message || '').includes('صلاحيات المسؤول (Admin)');
    return tokens === 0 && isAdminMsg;
  });

  // 3) Save alias POS with quotes, open POS, close POS, then cleanup
  try {
    allPassed &= await runStep(
      '3a. Save alias POS with quotes',
      'احفظ اختصار POS على "notepad.exe"',
      (_res, tr, tokens) => {
        const row = db.prepare('SELECT alias, target_path FROM app_aliases WHERE lower(alias) = lower(?)').get('POS');
        console.log(`   [zaza.db] app_aliases row:`, row);
        return tokens === 0 && tr?.verified === true && row?.target_path === 'notepad.exe';
      }
    );

    allPassed &= await runStep('3b. Open POS', 'افتح POS', (_res, tr, tokens) => {
      return tokens === 0 && tr?.verified === true && isProcessRunning('notepad.exe');
    });

    allPassed &= await runStep('3c. Close POS', 'اقفل POS', (_res, tr, tokens) => {
      const stillRunning = isProcessRunning('notepad.exe');
      console.log(`   [tasklist] notepad.exe running: ${stillRunning}`);
      return tokens === 0 && tr?.verified === true && !stillRunning;
    });
  } finally {
    db.prepare('DELETE FROM app_aliases WHERE lower(alias) = lower(?)').run('POS');
    console.log('   [zaza.db] Cleaned up test POS alias.');
  }

  // 4) Non-Greedy Fast-Path & Paint (mspaint.exe)
  allPassed &= await runStep('4a. Open Paint (FastPath)', 'افتح الرسام', (res, tr, tokens) => {
    const box = res?.meta?.box || res?.routing?.primaryBox;
    console.log(`   [trace] box=${box}, mspaint.exe running=${isProcessRunning('mspaint.exe')}`);
    return tokens === 0 && box === 'app_launcher' && tr?.verified === true && isProcessRunning('mspaint.exe');
  });

  allPassed &= await runStep('4b. Close Paint before LLM test', 'اقفل الرسام', (_res, tr, tokens) => {
    return tokens === 0 && tr?.verified === true && !isProcessRunning('mspaint.exe');
  });

  allPassed &= await runStep('4c. Open Paint via LLM ("افتح برنامج الرسام")', 'افتح برنامج الرسام', (res, tr, tokens) => {
    console.log(`   [LLM] tokens=${tokens}, mspaint.exe running=${isProcessRunning('mspaint.exe')}`);
    return tokens > 0 && tr?.verified === true && isProcessRunning('mspaint.exe');
  });

  allPassed &= await runStep('4d. Close Paint (FastPath)', 'اقفل الرسام', (_res, tr, tokens) => {
    const stillRunning = isProcessRunning('mspaint.exe');
    console.log(`   [tasklist] mspaint.exe running: ${stillRunning}`);
    return tokens === 0 && tr?.verified === true && !stillRunning;
  });

  console.log(`\nOVERALL: ${allPassed ? 'ALL PASSED' : 'SOME FAILED'}`);
  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error('E2E Fatal Error:', err);
  process.exit(1);
});
