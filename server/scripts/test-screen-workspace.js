import { matchZeroTokenFastPath } from '../ai/fastPath.js';
import {
  screen_workspace,
  setScreenSocketEmitter,
  setExecForTests,
  resetExecForTests,
} from '../ai/tools/screenWorkspaceTool.js';

let passed = 0;
let failed = 0;

function record(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`[PASS] ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed += 1;
    console.error(`[FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function runTests() {
  console.log('=== screen_workspace Automated Verification ===\n');

  // 1. Fast-Path tests (13 screen_workspace phrases)
  const fastPathCases = [
    { phrase: 'ابعتلي سكرين شوت', expectedAction: 'take_screenshot' },
    { phrase: 'صور الشاشة', expectedAction: 'take_screenshot' },
    { phrase: 'وريني الشاشة', expectedAction: 'take_screenshot' },
    { phrase: 'وريني الديسكتوب', expectedAction: 'window_action', expectedOp: 'show_desktop' },
    { phrase: 'show desktop', expectedAction: 'window_action', expectedOp: 'show_desktop' },
    { phrase: 'اخفي كل النوافذ', expectedAction: 'window_action', expectedOp: 'show_desktop' },
    { phrase: 'كبر النافذة', expectedAction: 'window_action', expectedOp: 'maximize' },
    { phrase: 'صغر النافذة', expectedAction: 'window_action', expectedOp: 'minimize' },
    { phrase: 'هاتها يمين', expectedAction: 'window_action', expectedOp: 'snap_right' },
    { phrase: 'هاتها شمال', expectedAction: 'window_action', expectedOp: 'snap_left' },
    { phrase: 'إيه اللي مفتوح قدامي', expectedAction: 'display_info' },
    { phrase: 'دقة الشاشة', expectedAction: 'display_info' },
    { phrase: 'كام شاشة متوصلة', expectedAction: 'display_info' },
  ];

  for (const tc of fastPathCases) {
    const match = matchZeroTokenFastPath(tc.phrase);
    const ok =
      match &&
      match.type === 'screen_workspace' &&
      match.tool === 'screen_workspace' &&
      match.args?.action === tc.expectedAction &&
      (!tc.expectedOp || match.args?.operation === tc.expectedOp);
    record(
      `Fast-Path: "${tc.phrase}"`,
      Boolean(ok),
      ok
        ? `-> ${match.args.action}${match.args.operation ? `:${match.args.operation}` : ''}`
        : `got ${JSON.stringify(match)}`
    );
  }

  // 1b. Non-interference checks with other boxes
  const nonInterferenceCases = [
    { phrase: 'ارفع الصوت', forbiddenBox: 'screen_workspace' },
    { phrase: 'الرامات عاملة كام', forbiddenBox: 'screen_workspace' },
    { phrase: 'افتح الحاسبة', forbiddenBox: 'screen_workspace' },
  ];
  for (const nc of nonInterferenceCases) {
    const match = matchZeroTokenFastPath(nc.phrase);
    const ok = match && match.type !== nc.forbiddenBox;
    record(
      `Non-Interference: "${nc.phrase}"`,
      Boolean(ok),
      ok ? `-> ${match.type}` : `unexpectedly matched ${JSON.stringify(match)}`
    );
  }

  // 2. Direct Tool Test: display_info
  try {
    const infoRes = await screen_workspace.execute({ action: 'display_info' });
    const ok =
      infoRes?.success === true &&
      typeof infoRes.screenCount === 'number' &&
      infoRes.screenCount > 0 &&
      typeof infoRes.primaryResolution === 'string' &&
      infoRes.primaryResolution.includes('×') &&
      typeof infoRes.activeWindowTitle === 'string';
    record(
      'Tool: display_info (live)',
      Boolean(ok),
      ok
        ? `screens=${infoRes.screenCount}, res=${infoRes.primaryResolution}, title="${infoRes.activeWindowTitle}"`
        : JSON.stringify(infoRes)
    );
  } catch (err) {
    record('Tool: display_info (live)', false, err.message);
  }

  // 3. Direct Tool Test: take_screenshot (live + socket spy + no base64 leak to LLM)
  try {
    const emittedEvents = [];
    const mockIo = {
      emit: (eventName, payload) => emittedEvents.push({ eventName, payload }),
    };
    setScreenSocketEmitter((payload) => mockIo.emit('zaza:screenshot', payload));

    const shotRes = await screen_workspace.execute({ action: 'take_screenshot' });
    setScreenSocketEmitter(null);

    const shotEvent = emittedEvents.find((e) => e.eventName === 'zaza:screenshot');
    const validJpeg =
      typeof shotEvent?.payload?.dataUrl === 'string' &&
      shotEvent.payload.dataUrl.startsWith('data:image/jpeg;base64,') &&
      shotEvent.payload.dataUrl.length > 500;

    const serializedLlmReturn = JSON.stringify(shotRes || {});
    const noBase64Leak =
      !serializedLlmReturn.includes('data:image') &&
      !serializedLlmReturn.includes('/9j/') &&
      serializedLlmReturn.length < 500;

    record(
      'Tool: take_screenshot emits valid Base64 JPEG via zaza:screenshot',
      Boolean(shotRes?.success && validJpeg),
      validJpeg
        ? `${shotEvent.payload.width}x${shotEvent.payload.height}, ~${Math.round(
            shotEvent.payload.sizeBytes / 1024
          )}KB`
        : JSON.stringify(shotRes)
    );
    record(
      'Tool: take_screenshot keeps LLM return clean (no Base64/data:image leak)',
      Boolean(noBase64Leak),
      `llmReturnBytes=${serializedLlmReturn.length}`
    );
  } catch (err) {
    setScreenSocketEmitter(null);
    record('Tool: take_screenshot (live)', false, err.message);
  }

  // 4. Direct Tool Test: window_action (Zod validation + safe mocked execution)
  const validOps = ['minimize', 'maximize', 'restore', 'snap_left', 'snap_right', 'show_desktop'];
  const allValidAccepted = validOps.every(
    (op) => screen_workspace.inputSchema.safeParse({ action: 'window_action', operation: op }).success
  );
  record(
    'Zod Schema: window_action accepts all 6 valid operations',
    allValidAccepted,
    validOps.join(', ')
  );

  const invalidRejected = !screen_workspace.inputSchema.safeParse({
    action: 'window_action',
    operation: 'destroy_everything',
  }).success;
  record('Zod Schema: window_action rejects invalid operation', invalidRejected);

  try {
    let calledCmd = null;
    setExecForTests((file, args, _opts, cb) => {
      calledCmd = { file, args };
      cb(null, 'OK\n', '');
      return { on: () => {} };
    });

    const winRes = await screen_workspace.execute({
      action: 'window_action',
      operation: 'restore',
    });
    resetExecForTests();

    const ok = winRes?.success === true && winRes?.operation === 'restore' && calledCmd?.file === 'powershell.exe';
    record(
      'Tool: window_action safe dry-run execution (restore)',
      Boolean(ok),
      ok ? winRes.message : JSON.stringify(winRes)
    );
  } catch (err) {
    resetExecForTests();
    record('Tool: window_action safe dry-run execution (restore)', false, err.message);
  }

  console.log(`\n=== SUMMARY: ${passed} PASSED, ${failed} FAILED (Total: ${passed + failed}) ===`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
