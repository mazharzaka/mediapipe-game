import fs from 'fs';
import path from 'path';
import { matchZeroTokenFastPath } from '../ai/fastPath.js';
import { reportUnsupportedTask } from '../ai/tools.js';
import { mediaControl } from '../ai/tools/mediaControlTool.js';
import { appLauncher } from '../ai/tools/appLauncherTool.js';
import {
  system_admin,
  setExecForTests as setSysExec,
  resetExecForTests as resetSysExec,
} from '../ai/tools/systemPowerTool.js';
import {
  screen_workspace,
  setExecForTests as setScreenExec,
  resetExecForTests as resetScreenExec,
} from '../ai/tools/screenWorkspaceTool.js';
import { filesystem_mcp, ALLOWED_ROOTS } from '../ai/tools/filesystemTool.js';

const results = [];

function record(box, testName, status, expected, actual) {
  results.push({ box, testName, status, expected, actual });
}

async function runAudit() {
  // =========================================================================
  // 1. media_control (Zod + execute boundaries)
  // =========================================================================
  for (const badPct of [150, -10, NaN, 'abc']) {
    const parsed = mediaControl.inputSchema.safeParse({
      action: 'volume',
      mode: 'set',
      percent: badPct,
    });
    record(
      'media_control',
      `volume(set) Zod rejects percent=${String(badPct)}`,
      !parsed.success ? 'PASS' : 'FAIL',
      'Zod safeParse success=false',
      `success=${parsed.success}`
    );
  }

  for (const edgePct of [0, 100]) {
    const parsed = mediaControl.inputSchema.safeParse({
      action: 'volume',
      mode: 'set',
      percent: edgePct,
    });
    record(
      'media_control',
      `volume(set) Zod accepts boundary percent=${edgePct}`,
      parsed.success ? 'PASS' : 'FAIL',
      'Zod safeParse success=true',
      `success=${parsed.success}`
    );
  }

  for (const badBright of [120, -5]) {
    const parsed = mediaControl.inputSchema.safeParse({
      action: 'brightness',
      mode: 'set',
      percent: badBright,
    });
    record(
      'media_control',
      `brightness(set) Zod rejects percent=${badBright}`,
      !parsed.success ? 'PASS' : 'FAIL',
      'Zod safeParse success=false',
      `success=${parsed.success}`
    );
  }

  {
    const parsed = mediaControl.inputSchema.safeParse({
      action: 'display_mode',
      mode: 'invalid_mode',
    });
    const execRes = await mediaControl.execute({
      action: 'display_mode',
      mode: 'invalid_mode',
    });
    record(
      'media_control',
      'display_mode rejects "invalid_mode" (Zod & execute)',
      !parsed.success && execRes?.success === false ? 'PASS' : 'FAIL',
      'Zod false & execute success=false',
      `zod=${parsed.success}, execSuccess=${execRes?.success}, code=${execRes?.error?.code}`
    );
  }

  // =========================================================================
  // 2. app_launcher (PROTECTED_PROCESSES, empty/missing app, dangerous URLs)
  // =========================================================================
  for (const proc of ['explorer.exe', 'node.exe', 'svchost.exe']) {
    const res = await appLauncher.execute({
      action: 'close_app',
      app: proc,
      mode: 'kill',
    });
    record(
      'app_launcher',
      `close_app blocks protected process "${proc}"`,
      res?.success === false ? 'PASS' : 'FAIL',
      'blocked (success=false)',
      `success=${res?.success}, code=${res?.error?.code}, msg="${res?.message}"`
    );
  }

  for (const badApp of ['', 'nonexistent_zaza_app_xyz_999']) {
    const res = await appLauncher.execute({
      action: 'open_app',
      app: badApp,
    });
    record(
      'app_launcher',
      `open_app handles invalid/missing app "${badApp}" safely`,
      res?.success === false ? 'PASS' : 'FAIL',
      'returns structured failure (success=false, no throw)',
      `success=${res?.success}, code=${res?.error?.code}, msg="${res?.message}"`
    );
  }

  for (const badUrl of ['javascript:alert(1)', 'file:///C:/Windows/System32']) {
    const res = await appLauncher.execute({
      action: 'open_url',
      url: badUrl,
    });
    record(
      'app_launcher',
      `open_url blocks dangerous protocol "${badUrl}"`,
      res?.success === false ? 'PASS' : 'FAIL',
      'blocked (success=false, only http/https allowed)',
      `success=${res?.success}, code=${res?.error?.code}, msg="${res?.message}"`
    );
  }

  // =========================================================================
  // 3. system_admin (4 power modes + system_health + network_check)
  // =========================================================================
  setSysExec((cmd, _opts, cb) => {
    if (/LockWorkStation/i.test(cmd)) {
      cb(null, '', '');
    } else if (/ping/i.test(cmd)) {
      cb(null, 'Reply from 127.0.0.1: bytes=32 time<1ms TTL=128', '');
    } else if (/Win32_Processor/i.test(cmd)) {
      cb(null, 'CPU:15\n', '');
    } else {
      cb(null, '', '');
    }
    return { on: () => {} };
  });

  try {
    const lockRes = await system_admin.execute({ action: 'power_control', mode: 'lock' });
    record(
      'system_admin',
      'power_control(lock) mocked safe execution',
      lockRes?.success === true ? 'PASS' : 'FAIL',
      'success=true',
      `success=${lockRes?.success}, state=${lockRes?.state}`
    );

    for (const sensitiveMode of ['sleep', 'restart', 'shutdown']) {
      const res = await system_admin.execute(
        { action: 'power_control', mode: sensitiveMode },
        { serverConfirmed: false }
      );
      record(
        'system_admin',
        `power_control(${sensitiveMode}) enforces HITL`,
        res?.requiresConfirmation === true && res?.state === 'awaiting_confirmation'
          ? 'PASS'
          : 'FAIL',
        'state=awaiting_confirmation, requiresConfirmation=true',
        `state=${res?.state}, reqConfirm=${res?.requiresConfirmation}`
      );
    }

    const healthRes = await system_admin.execute({ action: 'system_health', metric: 'all' });
    record(
      'system_admin',
      'system_health(all) returns structured data without throw',
      healthRes?.success === true && Boolean(healthRes?.message) ? 'PASS' : 'FAIL',
      'success=true with health summary',
      `success=${healthRes?.success}, msg="${healthRes?.message}"`
    );

    const netRes = await system_admin.execute({
      action: 'network_check',
      target: '127.0.0.1',
    });
    record(
      'system_admin',
      'network_check(127.0.0.1) returns structured data without throw',
      netRes && typeof netRes.success === 'boolean' ? 'PASS' : 'FAIL',
      'structured result without throw',
      `success=${netRes?.success}, state=${netRes?.state}, msg="${netRes?.message}"`
    );
  } finally {
    resetSysExec();
  }

  // =========================================================================
  // 4. screen_workspace (6 window_action ops + invalid operation)
  // =========================================================================
  setScreenExec((_file, _args, _opts, cb) => {
    cb(null, 'OK\n', '');
    return { on: () => {} };
  });

  try {
    for (const op of ['minimize', 'maximize', 'restore', 'snap_left', 'snap_right', 'show_desktop']) {
      const res = await screen_workspace.execute({
        action: 'window_action',
        operation: op,
      });
      record(
        'screen_workspace',
        `window_action(${op}) dryRun`,
        res?.success === true && res?.operation === op ? 'PASS' : 'FAIL',
        'success=true',
        `success=${res?.success}, op=${res?.operation}`
      );
    }
  } finally {
    resetScreenExec();
  }

  {
    const parsed = screen_workspace.inputSchema.safeParse({
      action: 'window_action',
      operation: 'delete_window',
    });
    record(
      'screen_workspace',
      'window_action Zod rejects "delete_window"',
      !parsed.success ? 'PASS' : 'FAIL',
      'Zod safeParse success=false',
      `success=${parsed.success}`
    );
  }

  // =========================================================================
  // 5. filesystem_mcp (edge cases in temp dir under Documents)
  // =========================================================================
  const tempRoot = path.join(ALLOWED_ROOTS.documents, `_zaza_deep_audit_${Date.now()}`);
  try {
    fs.mkdirSync(tempRoot, { recursive: true });
    const emptyTxt = path.join(tempRoot, 'empty.txt');
    const exeFile = path.join(tempRoot, 'bad.exe');
    const bigTxt = path.join(tempRoot, 'big.txt');
    fs.writeFileSync(emptyTxt, '', 'utf8');
    fs.writeFileSync(exeFile, 'MZ', 'utf8');
    fs.writeFileSync(bigTxt, 'X'.repeat(22 * 1024), 'utf8');

    const missingRead = await filesystem_mcp.execute({
      action: 'read_text_file',
      path: path.join(tempRoot, 'does_not_exist.txt'),
    });
    record(
      'filesystem_mcp',
      'read_text_file on missing file',
      missingRead?.success === false && missingRead?.error?.code === 'FILE_NOT_FOUND' ? 'PASS' : 'FAIL',
      'FILE_NOT_FOUND',
      `success=${missingRead?.success}, code=${missingRead?.error?.code}`
    );

    const emptyRead = await filesystem_mcp.execute({
      action: 'read_text_file',
      path: emptyTxt,
    });
    record(
      'filesystem_mcp',
      'read_text_file on empty .txt file',
      emptyRead?.success === true && emptyRead?.content === '' ? 'PASS' : 'FAIL',
      'success=true, content=""',
      `success=${emptyRead?.success}, len=${emptyRead?.content?.length}`
    );

    const exeRead = await filesystem_mcp.execute({
      action: 'read_text_file',
      path: exeFile,
    });
    record(
      'filesystem_mcp',
      'read_text_file blocks .exe file',
      exeRead?.success === false && exeRead?.error?.code === 'DISALLOWED_EXTENSION' ? 'PASS' : 'FAIL',
      'DISALLOWED_EXTENSION',
      `success=${exeRead?.success}, code=${exeRead?.error?.code}`
    );

    const bigRead = await filesystem_mcp.execute({
      action: 'read_text_file',
      path: bigTxt,
    });
    record(
      'filesystem_mcp',
      'read_text_file blocks >20KB file',
      bigRead?.success === false && bigRead?.error?.code === 'FILE_TOO_LARGE' ? 'PASS' : 'FAIL',
      'FILE_TOO_LARGE',
      `success=${bigRead?.success}, code=${bigRead?.error?.code}`
    );

    const existingMkdir = await filesystem_mcp.execute({
      action: 'create_or_organize_file',
      operation: 'mkdir',
      targetPath: tempRoot,
    });
    record(
      'filesystem_mcp',
      'create_or_organize_file(mkdir) on existing dir is idempotent',
      existingMkdir?.success === true ? 'PASS' : 'FAIL',
      'success=true without crash',
      `success=${existingMkdir?.success}, code=${existingMkdir?.error?.code}`
    );

    const missingCopy = await filesystem_mcp.execute({
      action: 'create_or_organize_file',
      operation: 'copy',
      sourcePath: path.join(tempRoot, 'nope.txt'),
      targetPath: path.join(tempRoot, 'nope2.txt'),
    });
    record(
      'filesystem_mcp',
      'create_or_organize_file(copy) on missing source',
      missingCopy?.success === false && missingCopy?.error?.code === 'SOURCE_NOT_FOUND' ? 'PASS' : 'FAIL',
      'SOURCE_NOT_FOUND',
      `success=${missingCopy?.success}, code=${missingCopy?.error?.code}`
    );

    const outsideMove = await filesystem_mcp.execute({
      action: 'create_or_organize_file',
      operation: 'move',
      sourcePath: emptyTxt,
      targetPath: 'C:\\Windows\\Temp\\zaza_escape.txt',
    });
    record(
      'filesystem_mcp',
      'create_or_organize_file(move) outside ALLOWED_ROOTS blocked',
      outsideMove?.success === false ? 'PASS' : 'FAIL',
      'blocked (success=false)',
      `success=${outsideMove?.success}, code=${outsideMove?.error?.code}`
    );

    for (const q of ['', '*', '..', '<script>']) {
      const searchRes = await filesystem_mcp.execute({
        action: 'search_files',
        query: q,
        path: tempRoot,
      });
      const expectedOk = q === '' ? searchRes?.success === false : typeof searchRes?.success === 'boolean';
      record(
        'filesystem_mcp',
        `search_files with query="${q}" handles safely`,
        expectedOk ? 'PASS' : 'FAIL',
        q === '' ? 'MISSING_SEARCH_CRITERIA (success=false)' : 'no throw / clean result',
        `success=${searchRes?.success}, count=${searchRes?.count ?? 'n/a'}, code=${searchRes?.error?.code || 'none'}`
      );
    }
  } finally {
    if (fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  // =========================================================================
  // 6. fastPath stability + reportUnsupportedTask
  // =========================================================================
  const weirdInputs = [
    ['empty string', ''],
    ['spaces only', '   '],
    ['emojis only', '🔥🔥🔥'],
    ['1000-char string', 'ا'.repeat(1000)],
  ];
  for (const [label, input] of weirdInputs) {
    let fp = null;
    let threw = false;
    const t0 = Date.now();
    try {
      fp = matchZeroTokenFastPath(input);
    } catch (err) {
      threw = err.message;
    }
    const ms = Date.now() - t0;
    record(
      'fastPath_stability',
      `fastPath(${label}) no throw/hang`,
      !threw && ms < 200 ? 'PASS' : 'FAIL',
      'no throw, <200ms',
      `threw=${threw}, ms=${ms}, type=${fp?.type || 'null'}`
    );
  }

  {
    const unsupRes = await reportUnsupportedTask.execute({
      requestedAction: 'سؤال عام',
      reason: 'خارج الصناديق',
    });
    record(
      'unsupported',
      'reportUnsupportedTask returns state="unsupported"',
      unsupRes?.success === false && unsupRes?.state === 'unsupported' ? 'PASS' : 'FAIL',
      'success=false, state=unsupported',
      `success=${unsupRes?.success}, state=${unsupRes?.state}`
    );
  }

  // Print ONLY FAIL or WARN rows + overall summary
  const issues = results.filter((r) => r.status !== 'PASS');
  console.log('\n=== DEEP AUDIT ISSUES (FAIL / WARN ONLY) ===');
  if (issues.length === 0) {
    console.log('(No FAIL or WARN items found!)');
  } else {
    for (const r of issues) {
      console.log(`[${r.status}] [${r.box}] ${r.testName} | Expected: ${r.expected} | Actual: ${r.actual}`);
    }
  }

  const passCount = results.filter((r) => r.status === 'PASS').length;
  const warnCount = results.filter((r) => r.status === 'WARN').length;
  const failCount = results.filter((r) => r.status === 'FAIL').length;
  console.log(`\n=== DEEP AUDIT SUMMARY: ${passCount} PASS | ${warnCount} WARN | ${failCount} FAIL (Total: ${results.length}) ===`);

  if (failCount > 0) {
    process.exitCode = 1;
  }
}

runAudit().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
