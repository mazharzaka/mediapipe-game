import fs from 'fs';
import path from 'path';
import { matchZeroTokenFastPath, isSpatialOrVisualScreenIntent } from '../ai/fastPath.js';
import { applyDeterministicOverrides, normalizeEgyptianTranscript } from '../ai/router.js';
import {
  screen_workspace,
  getScreenshotsDir,
  setExecForTests,
  resetExecForTests,
  setScreenSocketEmitter,
} from '../ai/tools/screenWorkspaceTool.js';

const cases = [
  {
    phrase: 'افتح الشاشة الأساسية',
    check: (r) => r?.type === 'mediaControl' && r?.args?.action === 'display_mode' && r?.args?.mode === 'internal',
    expected: 'mediaControl (display_mode: internal)',
  },
  {
    phrase: 'افتح الشاشة التانية',
    check: (r) => r?.type === 'mediaControl' && r?.args?.action === 'display_mode' && r?.args?.mode === 'external',
    expected: 'mediaControl (display_mode: external)',
  },
  {
    phrase: 'افتح الشاشتين',
    check: (r) => r?.type === 'mediaControl' && r?.args?.action === 'display_mode' && r?.args?.mode === 'extend',
    expected: 'mediaControl (display_mode: extend)',
  },
  {
    phrase: 'الشاشتين نفس الحاجة',
    check: (r) => r?.type === 'mediaControl' && r?.args?.action === 'display_mode' && r?.args?.mode === 'clone',
    expected: 'mediaControl (display_mode: clone)',
  },
  {
    phrase: 'اخفي كل النوافذ',
    check: (r) => r?.type === 'screen_workspace' && r?.args?.action === 'window_action' && r?.args?.operation === 'show_desktop',
    expected: 'screen_workspace (show_desktop)',
  },
  {
    phrase: 'اظهر سطح المكتب',
    check: (r) => r?.type === 'screen_workspace' && r?.args?.action === 'window_action' && r?.args?.operation === 'show_desktop',
    expected: 'screen_workspace (show_desktop)',
  },
  {
    phrase: 'وريني الديسكتوب',
    check: (r) => r?.type === 'screen_workspace' && r?.args?.action === 'window_action' && r?.args?.operation === 'show_desktop',
    expected: 'screen_workspace (show_desktop)',
  },
  {
    phrase: 'وريني ملفات الديسكتوب',
    check: (r) => r?.type === 'filesystem_mcp' && r?.args?.action === 'list_directory' && r?.args?.path === 'desktop',
    expected: 'filesystem_mcp (list_directory: desktop)',
  },
  {
    phrase: 'ملفات سطح المكتب',
    check: (r) => r?.type === 'filesystem_mcp' && r?.args?.action === 'list_directory' && r?.args?.path === 'desktop',
    expected: 'filesystem_mcp (list_directory: desktop)',
  },
  {
    phrase: 'افتح الديسكتوب',
    check: (r) => r?.type === 'folder',
    expected: 'folder (Explorer Desktop)',
  },
  {
    phrase: 'اقفل الجهاز',
    check: (r) => r?.type === 'system_admin' && r?.action === 'shutdown' && r?.requiresConfirmation === true,
    expected: 'system_admin (shutdown / HITL)',
  },
  {
    phrase: 'اقفل الشاشة',
    check: (r) => r?.type === 'system_admin' && r?.action === 'lock' && r?.requiresConfirmation === false,
    expected: 'system_admin (lock)',
  },
  {
    phrase: 'لوك',
    check: (r) => r?.type === 'system_admin' && r?.action === 'lock' && r?.requiresConfirmation === false,
    expected: 'system_admin (lock)',
  },
  {
    phrase: 'كام شاشة عندي',
    check: (r) => r?.type === 'screen_workspace' && r?.args?.action === 'display_info',
    expected: 'screen_workspace (display_info)',
  },
  {
    phrase: 'دقة الشاشة',
    check: (r) => r?.type === 'screen_workspace' && r?.args?.action === 'display_info',
    expected: 'screen_workspace (display_info)',
  },
  {
    phrase: 'ايه اللي مفتوح قدامي',
    check: (r) => r === null && isSpatialOrVisualScreenIntent('ايه اللي مفتوح قدامي') === true,
    expected: 'null fastPath -> Vision (isSpatialOrVisualScreenIntent)',
  },
  {
    phrase: 'حط كروم على الشاشة التانية',
    check: (r) =>
      r?.type === 'screen_workspace' &&
      r?.args?.action === 'move_to_monitor' &&
      r?.args?.monitor === 'secondary' &&
      r?.args?.targetApp === 'كروم',
    expected: 'screen_workspace (move_to_monitor: كروم -> secondary)',
  },
  {
    phrase: 'انقل في اس كود لشاشة اللابتوب',
    check: (r) =>
      r?.type === 'screen_workspace' &&
      r?.args?.action === 'move_to_monitor' &&
      r?.args?.monitor === 'primary' &&
      r?.args?.targetApp === 'في اس كود',
    expected: 'screen_workspace (move_to_monitor: في اس كود -> primary)',
  },
  {
    phrase: 'افتح آخر سكرين شوت',
    check: (r) => r?.type === 'screen_workspace' && r?.args?.action === 'open_screenshot',
    expected: 'screen_workspace (open_screenshot)',
  },
  {
    phrase: 'افتح السكرين شوت',
    check: (r) => r?.type === 'screen_workspace' && r?.args?.action === 'open_screenshot',
    expected: 'screen_workspace (open_screenshot)',
  },
  {
    phrase: 'افتح لقطة الشاشة',
    check: (r) => r?.type === 'screen_workspace' && r?.args?.action === 'open_screenshot',
    expected: 'screen_workspace (open_screenshot)',
  },
];

let failures = 0;

for (const c of cases) {
  const res = matchZeroTokenFastPath(c.phrase);
  const ok = c.check(res);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} | "${c.phrase}" -> expected: ${c.expected} | got: ${JSON.stringify(res)}`);
}

// Vision routing overrides for image/screenshot analysis
for (const visionPhrase of ['حلل لي الصورة دي', 'حلل آخر سكرين شوت', 'اقرا السكرين شوت']) {
  const norm = normalizeEgyptianTranscript(visionPhrase);
  const routed = applyDeterministicOverrides(norm, {
    cleanText: norm,
    domain: 'chat',
    complexity: 'simple',
    requiresConfirmation: false,
    reasoning: 'test',
  });
  const ok = routed?.domain === 'vision';
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} | router "${visionPhrase}" -> expected: vision | got: ${routed?.domain}`);
}

// Verify screenWorkspaceTool: MinimizeAll(), TARGET_APP_NOT_FOUND, move_to_monitor, take_screenshot (mocked PowerShell)
let capturedShowDesktopScript = '';
let capturedScreenshotOpts = null;
let capturedScreenshotScript = '';
setExecForTests((_cmd, args, opts, cb) => {
  const b64 = args[args.length - 1];
  const decoded = Buffer.from(b64, 'base64').toString('utf16le');
  if (decoded.includes('MinimizeAll')) {
    capturedShowDesktopScript = decoded;
    cb(null, 'OK', '');
    return;
  }
  if (decoded.includes('CopyFromScreen')) {
    capturedScreenshotOpts = opts;
    capturedScreenshotScript = decoded;
    cb(null, JSON.stringify({ width: 1920, height: 1080, sizeBytes: 12345, base64: 'ZmFrZQ==' }), '');
    return;
  }
  if (decoded.includes('SECONDARY_MONITOR_NOT_FOUND') && decoded.includes("if ('secondary' -eq 'primary')")) {
    cb(new Error('exit 1'), 'SECONDARY_MONITOR_NOT_FOUND', '');
    return;
  }
  if (decoded.includes('TARGET_NOT_FOUND')) {
    cb(new Error('exit 1'), 'TARGET_NOT_FOUND', '');
    return;
  }
  cb(null, 'OK', '');
});

try {
  const sdRes = await screen_workspace.execute({ action: 'window_action', operation: 'show_desktop' });
  const sdOk = sdRes.success === true && capturedShowDesktopScript.includes('.MinimizeAll()') && !capturedShowDesktopScript.includes('ToggleDesktop');
  if (!sdOk) failures++;
  console.log(`${sdOk ? 'PASS' : 'FAIL'} | show_desktop uses MinimizeAll() instead of ToggleDesktop()`);

  const missingRes = await screen_workspace.execute({
    action: 'window_action',
    operation: 'maximize',
    targetApp: 'NonExistentApp123',
  });
  const missingOk = missingRes.success === false && missingRes.errorCode === 'TARGET_APP_NOT_FOUND';
  if (!missingOk) failures++;
  console.log(`${missingOk ? 'PASS' : 'FAIL'} | window_action(targetApp) returns TARGET_APP_NOT_FOUND instead of silent GetForegroundWindow() fallback`);

  const secRes = await screen_workspace.execute({
    action: 'move_to_monitor',
    targetApp: 'كروم',
    monitor: 'secondary',
  });
  const secOk = secRes.success === false && secRes.errorCode === 'SECONDARY_MONITOR_NOT_FOUND';
  if (!secOk) failures++;
  console.log(`${secOk ? 'PASS' : 'FAIL'} | move_to_monitor returns SECONDARY_MONITOR_NOT_FOUND when no secondary monitor exists`);

  setScreenSocketEmitter(null);
  const createdFiles = [];
  const expectedDir = getScreenshotsDir();
  const shotNoUi = await screen_workspace.execute({ action: 'take_screenshot' });
  if (shotNoUi?.filePath) createdFiles.push(shotNoUi.filePath);
  const shotNoUiOk =
    shotNoUi.success === true &&
    shotNoUi.verified === false &&
    shotNoUi.emittedToUi === false &&
    Boolean(shotNoUi.fileName) &&
    Boolean(shotNoUi.filePath) &&
    shotNoUi.filePath.startsWith(expectedDir) &&
    fs.existsSync(shotNoUi.filePath) &&
    path.basename(shotNoUi.filePath) === shotNoUi.fileName &&
    capturedScreenshotOpts?.timeout === 20000 &&
    capturedScreenshotScript.includes('ImageFormat]::Jpeg');
  if (!shotNoUiOk) failures++;
  console.log(`${shotNoUiOk ? 'PASS' : 'FAIL'} | take_screenshot saves to Zaza Screenshots, returns filePath/fileName, uses 20000ms timeout, and verified:false when emittedToUi is false`);

  setScreenSocketEmitter(() => {});
  const shotWithUi = await screen_workspace.execute({ action: 'take_screenshot' });
  if (shotWithUi?.filePath) createdFiles.push(shotWithUi.filePath);
  const shotWithUiOk =
    shotWithUi.success === true &&
    shotWithUi.verified === true &&
    shotWithUi.emittedToUi === true &&
    Boolean(shotWithUi.filePath) &&
    fs.existsSync(shotWithUi.filePath);
  if (!shotWithUiOk) failures++;
  console.log(`${shotWithUiOk ? 'PASS' : 'FAIL'} | take_screenshot sets verified:true when emittedToUi is true and saves file`);

  for (const fp of createdFiles) {
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {}
  }
} finally {
  setScreenSocketEmitter(null);
  resetExecForTests();
}

process.exit(failures > 0 ? 1 : 0);
