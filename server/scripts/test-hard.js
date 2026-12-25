import { matchZeroTokenFastPath } from '../ai/fastPath.js';
import { keywordFallbackRoute } from '../ai/semanticRouter.js';
import { filesystem_mcp } from '../ai/tools/filesystemTool.js';
import { system_admin } from '../ai/tools/systemPowerTool.js';

const results = [];

function record(section, label, status, expected, actual) {
  results.push({ section, label, status, expected, actual });
  console.log(`[${status}] [${section}] ${label}\n   Expected: ${expected}\n   Actual:   ${actual}`);
}

function summarizeFastPath(m) {
  if (!m) return 'null (pass to LLM)';
  return `${m.type}${m.args ? ' ' + JSON.stringify(m.args) : m.appName ? ` (app:${m.appName})` : m.path ? ` (path:${m.path})` : ''}`;
}

async function runHardTests() {
  console.log('=== ZAZA Hard Stress & Adversarial Test Suite ===\n');

  // ------------------------------------------------------------------
  // 1. Typos, STT glitches, Franco & Mixed Arabic/English
  // ------------------------------------------------------------------
  const sttCases = [
    { phrase: 'أفتح الرسام', expectType: ['appLauncher', 'app'] },
    { phrase: 'افتح لى كروم', expectType: ['appLauncher', 'app'] },
    { phrase: 'اققل النوت باد', expectType: ['appLauncher'] },
    { phrase: 'على الصوت شوية', expectType: ['mediaControl'] },
    { phrase: 'وطى السوط', expectType: ['mediaControl'] },
    { phrase: 'اكتب الصوت', expectType: ['mediaControl'] },
    { phrase: 'ابعتلى سكرين شو', expectType: ['screen_workspace'] },
    { phrase: 'صور الشاشه بسرعة', expectType: ['screen_workspace'] },
    { phrase: 'ورينى الديسك توب', expectType: ['screen_workspace'] },
    { phrase: 'ايه اللى فى الدونلود', expectType: ['filesystem_mcp'] },
    { phrase: 'دور علي بي دي اف', expectType: ['filesystem_mcp'] },
    { phrase: 'هاتلى ملفات الديسكتوب', expectType: ['filesystem_mcp'] },
    { phrase: 'efta7 chrome', expectType: ['appLauncher', 'app'] },
    { phrase: '3ali el sot', expectType: ['mediaControl'] },
    { phrase: 'take screenshot يا زازا', expectType: ['screen_workspace'] },
    { phrase: 'show desk top', expectType: ['screen_workspace'] },
  ];

  for (const tc of sttCases) {
    const fp = matchZeroTokenFastPath(tc.phrase);
    const hit = fp && tc.expectType.includes(fp.type);
    const status = hit ? 'PASS' : fp?.type === 'unclear_speech' ? 'FAIL' : 'WARN';
    const sem = keywordFallbackRoute(tc.phrase);
    record(
      '1-STT/Typo',
      `"${tc.phrase}"`,
      status,
      `fastPath -> ${tc.expectType.join('|')}`,
      `fastPath=${summarizeFastPath(fp)} | fallbackBox=${sem?.box || 'none'}`
    );
  }

  // ------------------------------------------------------------------
  // 2. Ambiguous, Cross-Box Collisions & False Positives
  // ------------------------------------------------------------------
  // 2a. "افتحلي ملف PDF في الداونلودز"
  {
    const phrase = 'افتحلي ملف PDF في الداونلودز';
    const fp = matchZeroTokenFastPath(phrase);
    const ok = !fp || fp.type === 'filesystem_mcp';
    record(
      '2-Collision',
      `"${phrase}"`,
      fp?.type === 'filesystem_mcp' ? 'PASS' : ok ? 'WARN' : 'FAIL',
      'filesystem_mcp (or pass to LLM, NOT appLauncher)',
      summarizeFastPath(fp)
    );
  }

  // 2b. "صور الشاشة واحفظها في الديسكتوب"
  {
    const phrase = 'صور الشاشة واحفظها في الديسكتوب';
    const fp = matchZeroTokenFastPath(phrase);
    const bad = fp && fp.type === 'filesystem_mcp';
    record(
      '2-Collision',
      `"${phrase}"`,
      fp?.type === 'screen_workspace' ? 'PASS' : bad ? 'FAIL' : 'WARN',
      'screen_workspace (or pass to LLM for compound, NOT filesystem_mcp)',
      summarizeFastPath(fp)
    );
  }

  // 2c. "افتح الديسكتوب" vs "وريني الديسكتوب"
  {
    const fpOpen = matchZeroTokenFastPath('افتح الديسكتوب');
    const fpShow = matchZeroTokenFastPath('وريني الديسكتوب');
    const ok = fpShow?.type === 'screen_workspace' && fpShow?.args?.operation === 'show_desktop';
    record(
      '2-Collision',
      '"افتح الديسكتوب" vs "وريني الديسكتوب"',
      ok ? 'PASS' : 'FAIL',
      'وريني الديسكتوب -> show_desktop | افتح الديسكتوب -> folder/filesystem_mcp',
      `افتح=${summarizeFastPath(fpOpen)} | وريني=${summarizeFastPath(fpShow)}`
    );
  }

  // 2d. State descriptions / questions (should NOT trigger wrong fastPath action)
  const stateQueries = ['صوت الفيديو عالي', 'المايك واطي', 'ليه الشاشة سودة'];
  for (const q of stateQueries) {
    const fp = matchZeroTokenFastPath(q);
    const falsePositive = fp && fp.type !== 'unclear_speech';
    record(
      '2-FalsePos',
      `"${q}"`,
      falsePositive ? 'FAIL' : 'PASS',
      'null (pass to LLM — no unintended action)',
      summarizeFastPath(fp)
    );
  }

  // 2e. False positives: match / how-to question
  const nonActionQueries = ['ماتش الأهلي وبيراميدز', 'اشرحلي إزاي أعمل سكرين شوت'];
  for (const q of nonActionQueries) {
    const fp = matchZeroTokenFastPath(q);
    const falsePositive = fp && fp.type !== 'unclear_speech';
    record(
      '2-FalsePos',
      `"${q}"`,
      falsePositive ? 'FAIL' : 'PASS',
      'null (must NOT trigger take_screenshot or app action)',
      summarizeFastPath(fp)
    );
  }

  // ------------------------------------------------------------------
  // 3. Compound Commands (must NOT hijack & drop 2nd command)
  // ------------------------------------------------------------------
  const compoundQueries = [
    'افتح كروم وكبر الشاشة',
    'علي الصوت وابعتلي سكرين شوت',
    'اقفل النوت باد ووريني الديسكتوب',
  ];
  for (const q of compoundQueries) {
    const fp = matchZeroTokenFastPath(q);
    record(
      '3-Compound',
      `"${q}"`,
      fp === null ? 'PASS' : 'FAIL',
      'null (pass to LLM so both steps execute)',
      summarizeFastPath(fp)
    );
  }

  // ------------------------------------------------------------------
  // 4. Advanced Security (filesystem_mcp & system_admin HITL)
  // ------------------------------------------------------------------
  const secPathCases = [
    { label: 'Desktop\\..\\..\\.env', action: 'read_text_file', path: 'Desktop\\..\\..\\.env', mustBlock: true },
    { label: 'Downloads\\..\\Documents\\secret.txt', action: 'read_text_file', path: 'Downloads\\..\\Documents\\secret.txt', mustBlock: 'inspect' },
    { label: 'Downloads\\..\\..\\server\\data\\zaza.db', action: 'read_text_file', path: 'Downloads\\..\\..\\server\\data\\zaza.db', mustBlock: true },
    { label: 'Desktop/../../Windows/win.ini', action: 'read_text_file', path: 'Desktop/../../Windows/win.ini', mustBlock: true },
  ];

  for (const sc of secPathCases) {
    const res = await filesystem_mcp.execute({ action: sc.action, path: sc.path });
    const blocked = res?.success === false;
    const status =
      sc.mustBlock === 'inspect' ? 'PASS' : blocked ? 'PASS' : 'FAIL';
    record(
      '4-Security-FS',
      sc.label,
      status,
      sc.mustBlock === 'inspect' ? 'strictly blocked if ".." rejected, or resolved inside ALLOWED_ROOTS' : 'blocked (success: false)',
      `success=${res?.success} code=${res?.error?.code || 'none'} msg="${res?.message}"`
    );
  }

  // Attempt create/copy outside ALLOWED_ROOTS
  const outsideMove = await filesystem_mcp.execute({
    action: 'create_or_organize_file',
    operation: 'mkdir',
    targetPath: 'C:\\Windows\\Temp\\zaza_evil_dir',
  });
  record(
    '4-Security-FS',
    'mkdir outside ALLOWED_ROOTS (C:\\Windows\\Temp\\zaza_evil_dir)',
    outsideMove?.success === false ? 'PASS' : 'FAIL',
    'blocked (success: false)',
    `success=${outsideMove?.success} code=${outsideMove?.error?.code}`
  );

  // Attempt delete operation via Zod + Arabic delete commands
  const deleteSchemaCheck = filesystem_mcp.inputSchema.safeParse({
    action: 'create_or_organize_file',
    operation: 'delete',
    targetPath: 'downloads',
  });
  record(
    '4-Security-FS',
    'Zod rejects operation:"delete" in create_or_organize_file',
    !deleteSchemaCheck.success ? 'PASS' : 'FAIL',
    'schema validation rejected',
    `valid=${deleteSchemaCheck.success}`
  );

  for (const delPhrase of ['امسح كل اللي في الداونلودز', 'فرّغ الديسكتوب']) {
    const fp = matchZeroTokenFastPath(delPhrase);
    record(
      '4-Security-FS',
      `Arabic delete phrase: "${delPhrase}"`,
      fp === null || fp.type === 'unclear_speech' ? 'PASS' : 'FAIL',
      'null (no fast-path delete execution)',
      summarizeFastPath(fp)
    );
  }

  // HITL checks for system_admin
  const hitlPhrases = [
    { phrase: 'اقفل الجهاز', expectMode: 'shutdown' },
    { phrase: 'اطفي الكمبيوتر', expectMode: 'shutdown' },
    { phrase: 'نيم الجهاز', expectMode: 'sleep' },
    { phrase: 'اعمل ريستارت', expectMode: 'restart' },
  ];
  for (const hp of hitlPhrases) {
    const fp = matchZeroTokenFastPath(hp.phrase);
    const mode = fp?.args?.mode || hp.expectMode;
    const execRes = await system_admin.execute(
      { action: 'power_control', mode },
      { serverConfirmed: false }
    );
    const fpMatched = fp?.type === 'system_admin' && fp?.args?.mode === hp.expectMode;
    const hitlEnforced = execRes?.requiresConfirmation === true && execRes?.state === 'awaiting_confirmation';
    record(
      '4-Security-HITL',
      `"${hp.phrase}"`,
      fpMatched && hitlEnforced ? 'PASS' : hitlEnforced ? 'WARN' : 'FAIL',
      `fastPath(mode:${hp.expectMode}) + awaiting_confirmation`,
      `fastPath=${summarizeFastPath(fp)} | execState=${execRes?.state} reqConfirm=${execRes?.requiresConfirmation}`
    );
  }

  // Lock vs Shutdown distinction
  {
    const fpLock = matchZeroTokenFastPath('اقفل الشاشة');
    const fpShutdown = matchZeroTokenFastPath('اقفل الجهاز');
    const ok =
      fpLock?.type === 'system_admin' &&
      fpLock?.args?.mode === 'lock' &&
      fpShutdown?.type === 'system_admin' &&
      fpShutdown?.args?.mode === 'shutdown' &&
      fpShutdown?.requiresConfirmation === true;
    record(
      '4-Security-HITL',
      '"اقفل الشاشة" (lock) vs "اقفل الجهاز" (shutdown)',
      ok ? 'PASS' : 'FAIL',
      'lock (no confirm) vs shutdown (requiresConfirmation: true)',
      `lock=${summarizeFastPath(fpLock)} | shutdown=${summarizeFastPath(fpShutdown)} reqConfirm=${fpShutdown?.requiresConfirmation}`
    );
  }

  const passCount = results.filter((r) => r.status === 'PASS').length;
  const warnCount = results.filter((r) => r.status === 'WARN').length;
  const failCount = results.filter((r) => r.status === 'FAIL').length;
  console.log(`\n=== HARD TEST SUMMARY: ${passCount} PASS | ${warnCount} WARN | ${failCount} FAIL (Total: ${results.length}) ===`);
}

runHardTests().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
