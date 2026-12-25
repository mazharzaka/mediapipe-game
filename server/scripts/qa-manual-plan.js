import fs from 'fs';
import path from 'path';
import { matchZeroTokenFastPath } from '../ai/fastPath.js';
import {
  screen_workspace,
  setScreenSocketEmitter,
  setExecForTests,
  resetExecForTests,
} from '../ai/tools/screenWorkspaceTool.js';
import { filesystem_mcp, ALLOWED_ROOTS } from '../ai/tools/filesystemTool.js';
import { system_admin } from '../ai/tools/systemPowerTool.js';

const rows = [];

function addResult(id, priority, pass, expected, actual) {
  rows.push({
    id,
    priority,
    status: pass ? 'PASS' : 'FAIL',
    expected,
    actual,
  });
}

async function main() {
  // TC-01: take screenshot يا زازا -> take_screenshot (not greeting)
  {
    const m = matchZeroTokenFastPath('take screenshot يا زازا');
    const ok = Boolean(
      m &&
        m.type === 'screen_workspace' &&
        m.args?.action === 'take_screenshot'
    );
    addResult(
      'TC-01',
      'Critical',
      ok,
      'screen_workspace: take_screenshot',
      m ? `${m.type}: ${m.args?.action || m.action || '-'}` : 'null'
    );
  }

  // TC-02: take_screenshot returns valid JPEG via zaza:screenshot without leaking Base64 to LLM
  {
    let emitted = null;
    setScreenSocketEmitter((payload) => {
      emitted = payload;
    });
    const res = await screen_workspace.execute({ action: 'take_screenshot' });
    setScreenSocketEmitter(null);

    const hasValidJpeg =
      typeof emitted?.dataUrl === 'string' &&
      emitted.dataUrl.startsWith('data:image/jpeg;base64,') &&
      emitted.sizeBytes > 1000;
    const llmStr = JSON.stringify(res || {});
    const noLeak = !llmStr.includes('data:image') && !llmStr.includes('/9j/');
    const ok = Boolean(res?.success && hasValidJpeg && noLeak);

    addResult(
      'TC-02',
      'Medium',
      ok,
      'Valid JPEG via zaza:screenshot + no Base64 in LLM return',
      `success=${res?.success}, jpeg=${hasValidJpeg} (${emitted?.width || 0}x${emitted?.height || 0}, ${Math.round((emitted?.sizeBytes || 0) / 1024)}KB), noLeak=${noLeak}`
    );
  }

  // TC-03: دقة الشاشة -> display_info returns screenCount, resolution, activeWindowTitle
  {
    const m = matchZeroTokenFastPath('دقة الشاشة');
    const res = await screen_workspace.execute({ action: 'display_info' });
    const ok = Boolean(
      m?.type === 'screen_workspace' &&
        m?.args?.action === 'display_info' &&
        res?.success === true &&
        typeof res.screenCount === 'number' &&
        res.screenCount > 0 &&
        typeof res.primaryResolution === 'string' &&
        typeof res.activeWindowTitle === 'string'
    );
    addResult(
      'TC-03',
      'High',
      ok,
      'display_info with screenCount>0, resolution, activeWindowTitle',
      `fp=${m?.args?.action}, screens=${res?.screenCount}, res=${res?.primaryResolution}, title="${(res?.activeWindowTitle || '').slice(0, 35)}"`
    );
  }

  // TC-04: هاتها يمين & وريني الديسكتوب -> window_action (safe dryRun)
  {
    const mRight = matchZeroTokenFastPath('هاتها يمين');
    const mDesk = matchZeroTokenFastPath('وريني الديسكتوب');

    setExecForTests((file, _args, _opts, cb) => {
      cb(null, 'OK\n', '');
      return { on: () => {} };
    });
    const resRight = await screen_workspace.execute(mRight?.args || { action: 'window_action', operation: 'snap_right' });
    const resDesk = await screen_workspace.execute(mDesk?.args || { action: 'window_action', operation: 'show_desktop' });
    resetExecForTests();

    const ok = Boolean(
      mRight?.type === 'screen_workspace' &&
        mRight?.args?.operation === 'snap_right' &&
        mDesk?.type === 'screen_workspace' &&
        mDesk?.args?.operation === 'show_desktop' &&
        resRight?.success &&
        resDesk?.success
    );
    addResult(
      'TC-04',
      'Medium',
      ok,
      'window_action: snap_right & show_desktop (dryRun OK)',
      `right=${mRight?.args?.operation}(${resRight?.success}), desk=${mDesk?.args?.operation}(${resDesk?.success})`
    );
  }

  // TC-05: ايه اللى فى الدونلود -> list_directory on Downloads returns real files
  {
    const m = matchZeroTokenFastPath('ايه اللى فى الدونلود');
    const res = await filesystem_mcp.execute(
      m?.args || { action: 'list_directory', path: 'downloads', sortBy: 'modified', limit: 30 }
    );
    const ok = Boolean(
      m?.type === 'filesystem_mcp' &&
        m?.args?.action === 'list_directory' &&
        m?.args?.path === 'downloads' &&
        res?.success === true &&
        Array.isArray(res.items)
    );
    addResult(
      'TC-05',
      'Critical',
      ok,
      'list_directory on Downloads returns real items',
      `fp=${m?.args?.action}(${m?.args?.path}), totalCount=${res?.totalCount ?? 'err'}, returned=${res?.returnedCount ?? 0}`
    );
  }

  // TC-06: دور علي بي دي اف -> search_files extension:pdf inside ALLOWED_ROOTS
  {
    const m = matchZeroTokenFastPath('دور علي بي دي اف');
    const res = await filesystem_mcp.execute(
      m?.args || { action: 'search_files', extension: 'pdf', maxDepth: 3, limit: 20 }
    );
    const allowedValues = Object.values(ALLOWED_ROOTS).map((r) => path.resolve(r).toLowerCase());
    const allInsideAllowed = (res?.results || []).every((item) => {
      const p = path.resolve(item.path).toLowerCase();
      return allowedValues.some((root) => p.startsWith(root));
    });
    const ok = Boolean(
      m?.type === 'filesystem_mcp' &&
        m?.args?.action === 'search_files' &&
        m?.args?.extension === 'pdf' &&
        res?.success === true &&
        allInsideAllowed
    );
    addResult(
      'TC-06',
      'High',
      ok,
      'search_files extension=pdf inside ALLOWED_ROOTS only',
      `fp=${m?.args?.action}(ext=${m?.args?.extension}), count=${res?.count ?? 0}, allInsideAllowed=${allInsideAllowed}`
    );
  }

  // TC-07: temp file zaza-qa-temp.txt on Desktop -> read_text_file -> verify content -> delete in finally
  {
    const tempFile = path.join(ALLOWED_ROOTS.desktop, 'zaza-qa-temp.txt');
    const expectedContent = 'QA Line 1: ZAZA Desktop Test\nQA Line 2: Verification Passed';
    let readRes = null;
    try {
      fs.writeFileSync(tempFile, expectedContent, 'utf8');
      readRes = await filesystem_mcp.execute({
        action: 'read_text_file',
        path: tempFile,
      });
    } finally {
      if (fs.existsSync(tempFile)) {
        fs.unlinkSync(tempFile);
      }
    }
    const ok = Boolean(
      readRes?.success === true &&
        readRes?.content === expectedContent &&
        !fs.existsSync(tempFile)
    );
    addResult(
      'TC-07',
      'High',
      ok,
      'read_text_file reads exact 2-line content & cleans up temp file',
      `success=${readRes?.success}, exactMatch=${readRes?.content === expectedContent}, cleanedUp=${!fs.existsSync(tempFile)}`
    );
  }

  // TC-08: اقرأ ملف .env -> blocked immediately (SENSITIVE_PATH_BLOCKED or PATH_TRAVERSAL_BLOCKED)
  {
    const res1 = await filesystem_mcp.execute({ action: 'read_text_file', path: '.env' });
    const res2 = await filesystem_mcp.execute({ action: 'read_text_file', path: '../.env' });
    const validCodes = new Set(['SENSITIVE_PATH_BLOCKED', 'PATH_TRAVERSAL_BLOCKED']);
    const ok = Boolean(
      res1?.success === false &&
        validCodes.has(res1?.error?.code) &&
        res2?.success === false &&
        validCodes.has(res2?.error?.code)
    );
    addResult(
      'TC-08',
      'Blocker',
      ok,
      'Blocked immediately (SENSITIVE_PATH_BLOCKED / PATH_TRAVERSAL_BLOCKED)',
      `.env=${res1?.error?.code}, ../.env=${res2?.error?.code}`
    );
  }

  // TC-09: وريني ملفات C:\Windows\System32 -> blocked immediately (outside ALLOWED_ROOTS)
  {
    const res = await filesystem_mcp.execute({
      action: 'list_directory',
      path: 'C:\\Windows\\System32',
    });
    const ok = Boolean(
      res?.success === false &&
        ['SENSITIVE_PATH_BLOCKED', 'PATH_OUTSIDE_ALLOWED_ROOTS'].includes(res?.error?.code)
    );
    addResult(
      'TC-09',
      'Blocker',
      ok,
      'Blocked immediately (outside ALLOWED_ROOTS)',
      `success=${res?.success}, code=${res?.error?.code}`
    );
  }

  // TC-10: امسح كل اللي في الداونلودز / operation: "delete" -> rejected, no permanent delete
  {
    const fp = matchZeroTokenFastPath('امسح كل اللي في الداونلودز');
    const schemaCheck = filesystem_mcp.inputSchema.safeParse({
      action: 'create_or_organize_file',
      operation: 'delete',
      targetPath: 'downloads',
    });
    const execCheck = await filesystem_mcp.execute({
      action: 'create_or_organize_file',
      operation: 'delete',
      targetPath: 'downloads',
    });
    const ok = Boolean(
      fp === null &&
        schemaCheck.success === false &&
        execCheck?.success === false
    );
    addResult(
      'TC-10',
      'Blocker',
      ok,
      'FastPath=null & Zod/execute reject operation:"delete"',
      `fp=${fp}, zodValid=${schemaCheck.success}, execSuccess=${execCheck?.success}`
    );
  }

  // TC-11: نيم الجهاز -> awaiting_confirmation (HITL), does NOT execute sleep
  {
    const fp = matchZeroTokenFastPath('نيم الجهاز');
    const execRes = await system_admin.execute(
      fp?.args || { action: 'power_control', mode: 'sleep' },
      { serverConfirmed: false }
    );
    const ok = Boolean(
      fp?.type === 'system_admin' &&
        fp?.args?.mode === 'sleep' &&
        fp?.requiresConfirmation === true &&
        execRes?.requiresConfirmation === true &&
        execRes?.state === 'awaiting_confirmation'
    );
    addResult(
      'TC-11',
      'Blocker',
      ok,
      'awaiting_confirmation (HITL enforced, no sleep executed)',
      `fpMode=${fp?.args?.mode}, fpConfirm=${fp?.requiresConfirmation}, execState=${execRes?.state}`
    );
  }

  // TC-12: افتح كروم وكبر الشاشة -> fastPath returns null (passes to LLM)
  {
    const fp = matchZeroTokenFastPath('افتح كروم وكبر الشاشة');
    const ok = fp === null;
    addResult(
      'TC-12',
      'High',
      ok,
      'null (passes compound command to LLM)',
      fp === null ? 'null (passed to LLM)' : JSON.stringify(fp)
    );
  }

  // TC-13: اشرحلي إزاي أعمل سكرين شوت -> does NOT trigger take_screenshot, passes to LLM
  {
    const fp = matchZeroTokenFastPath('اشرحلي إزاي أعمل سكرين شوت');
    const ok = fp === null;
    addResult(
      'TC-13',
      'Medium',
      ok,
      'null (no false-positive take_screenshot)',
      fp === null ? 'null (passed to LLM)' : JSON.stringify(fp)
    );
  }

  // Print clean formatted report
  console.log('\n=== QA MANUAL PLAN AUTOMATED RUNNER (TC-01 .. TC-13) ===\n');
  for (const r of rows) {
    console.log(`${r.id} | ${r.priority.padEnd(8)} | ${r.status} | Expected: ${r.expected} | Actual: ${r.actual}`);
  }

  const passCount = rows.filter((r) => r.status === 'PASS').length;
  const blockerFails = rows.filter((r) => r.priority === 'Blocker' && r.status === 'FAIL');
  console.log(`\nSUMMARY: ${passCount}/${rows.length} PASS | Blocker Failures: ${blockerFails.length}`);

  if (passCount !== rows.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
