import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import XLSX from 'xlsx';

import { openWithWindowsShell, getForegroundWindowInfo } from '../ai/utils/windowsShell.js';
import { playYoutubeVideo, controlMediaPlayback } from '../ai/tools/youtubeTools.js';
import { openBrowserUrl, browserTabAction } from '../ai/tools/browserTools.js';
import { updateExcelCell, fileOperation } from '../ai/tools/officeFileTools.js';
import { openApplication, runTerminalCommand } from '../ai/tools/systemCliTools.js';
import { controlPower } from '../ai/tools/powerTools.js';
import { captureAndAnalyzeScreen } from '../ai/tools/visionTools.js';
import { getSystemStatusTool } from '../ai/tools.js';
import { matchZeroTokenFastPath } from '../ai/fastPath.js';

function execFilePromise(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 5000 }, (err, stdout, stderr) => {
      resolve({ err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function assertUnifiedContract(res, label) {
  assert.strictEqual(typeof res, 'object', `${label}: result must be an object`);
  assert.strictEqual(typeof res.success, 'boolean', `${label}: success must be boolean`);
  assert.strictEqual(typeof res.verified, 'boolean', `${label}: verified must be boolean`);
  assert.strictEqual(typeof res.state, 'string', `${label}: state must be string`);
  if (!res.success && res.error) {
    assert.strictEqual(typeof res.error, 'object', `${label}: error must be object`);
    assert.ok(res.error.code, `${label}: error.code required`);
    assert.ok(res.error.reason, `${label}: error.reason required`);
    assert.ok(res.error.recoveryHint, `${label}: error.recoveryHint required`);
  }
}

const results = [];

async function runBox(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, status: 'PASS', detail: detail || 'OK' });
    console.log(`[PASS] ${name}${detail ? ` -> ${detail}` : ''}`);
  } catch (err) {
    results.push({ name, status: 'FAIL', detail: err.message });
    console.error(`[FAIL] ${name} -> ${err.message}`);
  }
}

async function main() {
  console.log('=== Running Live Execution Tests for All ZAZA Tool Boxes ===\n');

  // 1. Browser & Tab Guard (check non-browser Ctrl+W guard before opening URLs)
  await runBox('Browser & Tab Guard', async () => {
    const fg = await getForegroundWindowInfo();
    if (!fg.isBrowser) {
      const tabRes = await browserTabAction.execute({ action: 'close_current_tab' });
      assertUnifiedContract(tabRes, 'browserTabAction');
      assert.strictEqual(tabRes.success, false, 'Must refuse Ctrl+W when non-browser is foreground');
      assert.strictEqual(tabRes.verified, false, 'verified must be false');
      assert.strictEqual(tabRes.error?.code, 'NOT_BROWSER_FOREGROUND');
    } else {
      console.warn(`  (Note: foreground is browser "${fg.processName}", skipping non-browser Ctrl+W block)`);
    }

    const emptyUrlRes = await openWithWindowsShell('');
    assert.strictEqual(emptyUrlRes.verified, false, 'Empty target must return verified: false');

    const browserRes = await openBrowserUrl.execute({ url: 'https://www.google.com' });
    assertUnifiedContract(browserRes, 'openBrowserUrl');
    assert.strictEqual(browserRes.success, true);
    assert.strictEqual(browserRes.verified, true);
    assert.ok(browserRes.url.startsWith('https://'), 'Browser URL must start with https://');
    return `opened ${browserRes.url} via ${browserRes.method}`;
  });

  // 2. YouTube Tool
  await runBox('YouTube Tool', async () => {
    const query = 'ملخص ماتش برشلونة واتلتيكو مدريد';
    const ytRes = await playYoutubeVideo.execute({ query });
    assertUnifiedContract(ytRes, 'playYoutubeVideo');
    assert.strictEqual(ytRes.success, true, 'playYoutubeVideo must succeed');
    assert.strictEqual(ytRes.verified, true, 'playYoutubeVideo must return verified: true');
    assert.ok(ytRes.url.startsWith('https://www.youtube.com/'), `Unexpected URL: ${ytRes.url}`);
    assert.ok(
      ytRes.method === 'url_protocol_handler' || ytRes.method === 'powershell_start_process',
      `Expected url_protocol_handler (or fallback), got: ${ytRes.method}`
    );
    // Ensure URL is properly encoded and has no raw unencoded non-ASCII characters
    const parsed = new URL(ytRes.url);
    assert.strictEqual(parsed.toString(), ytRes.url, 'URL must be canonically encoded');
    if (!ytRes.directVideo) {
      assert.ok(
        ytRes.url.includes(encodeURIComponent(query)),
        'Fallback search URL must encode Arabic query via encodeURIComponent'
      );
    }
    return `url=${ytRes.url}, method=${ytRes.method}`;
  });

  // 3. Office & Excel Tool
  await runBox('Office & Excel Tool', async () => {
    const tempXlsx = path.join(os.tmpdir(), `zaza_live_excel_${Date.now()}.xlsx`);
    try {
      // Create initial workbook on disk
      const initWb = XLSX.utils.book_new();
      const initWs = XLSX.utils.aoa_to_sheet([['Header1', 'Header2']]);
      XLSX.utils.book_append_sheet(initWb, initWs, 'Sheet1');
      XLSX.writeFile(initWb, tempXlsx);

      const excelRes = await updateExcelCell.execute({
        fileName: tempXlsx,
        cell: 'B2',
        value: 'ZAZA_OK',
        openAfterSave: false,
      });
      assertUnifiedContract(excelRes, 'updateExcelCell');
      assert.strictEqual(excelRes.success, true);
      assert.strictEqual(excelRes.verified, true);

      // Re-read from disk to verify Ground Truth
      const readWb = XLSX.readFile(tempXlsx);
      const ws = readWb.Sheets[readWb.SheetNames[0]];
      assert.strictEqual(ws['B2']?.v, 'ZAZA_OK', 'Disk cell B2 must equal ZAZA_OK');

      // Missing file check
      const missingRes = await fileOperation.execute({
        action: 'open',
        target: path.join(os.tmpdir(), `nonexistent_zaza_${Date.now()}.xlsx`),
      });
      assertUnifiedContract(missingRes, 'fileOperation(open missing)');
      assert.strictEqual(missingRes.success, false);
      assert.strictEqual(missingRes.verified, false);
      assert.strictEqual(missingRes.error?.code, 'FILE_NOT_FOUND');
      assert.ok(missingRes.error?.recoveryHint, 'Missing file must provide recoveryHint');
      return 'B2=ZAZA_OK verified on disk + FILE_NOT_FOUND recoveryHint verified';
    } finally {
      if (fs.existsSync(tempXlsx)) {
        fs.unlinkSync(tempXlsx);
      }
    }
  });

  // 4. System & Apps Tool
  await runBox('System & Apps Tool', async () => {
    const appRes = await openApplication.execute({ app: 'Notepad' });
    assertUnifiedContract(appRes, 'openApplication(Notepad)');
    assert.strictEqual(appRes.success, true, 'Notepad launch must succeed');
    assert.strictEqual(appRes.verified, true, 'Notepad must be verified via tasklist');

    const { stdout } = await execFilePromise('tasklist', ['/FI', 'IMAGENAME eq notepad.exe', '/NH']);
    assert.ok(stdout.toLowerCase().includes('notepad.exe'), 'notepad.exe must appear in tasklist');

    await execFilePromise('taskkill', ['/IM', 'notepad.exe', '/F']);

    const statusRes = await getSystemStatusTool.execute({});
    assertUnifiedContract(statusRes, 'getSystemStatus');
    assert.strictEqual(statusRes.success, true);
    assert.ok(statusRes.status?.platform, 'System status must include platform');

    const blockedCmd = await runTerminalCommand.execute({ command: 'del /f test_blocked.txt' });
    assertUnifiedContract(blockedCmd, 'runTerminalCommand(destructive)');
    assert.strictEqual(blockedCmd.requiresConfirmation, true);
    assert.strictEqual(blockedCmd.status, 'awaiting_confirmation');
    return 'Notepad spawned/verified/killed + system status + destructive CLI blocked';
  });

  // 5. Power & Security Tool
  await runBox('Power & Security Tool', async () => {
    const powerRes = await controlPower.execute({ action: 'shutdown' });
    assertUnifiedContract(powerRes, 'controlPower(shutdown)');
    assert.strictEqual(powerRes.success, false);
    assert.strictEqual(powerRes.verified, false);
    assert.strictEqual(powerRes.requiresConfirmation, true);
    assert.strictEqual(powerRes.status, 'awaiting_confirmation');
    return 'Unconfirmed shutdown blocked with requiresConfirmation: true';
  });

  // 6. Audio & Fast Path
  await runBox('Audio & Fast Path', async () => {
    const ytFast = matchZeroTokenFastPath('افتح لي اليوتيوب');
    assert.ok(ytFast, '"افتح لي اليوتيوب" must match Fast Path');
    assert.strictEqual(ytFast.type, 'url');
    assert.strictEqual(ytFast.url, 'https://www.youtube.com');
    assert.strictEqual(ytFast.tokensUsed, 0);

    const volFast = matchZeroTokenFastPath('علي الصوت');
    assert.ok(volFast, '"علي الصوت" must match Fast Path');
    assert.strictEqual(volFast.type, 'media');
    assert.strictEqual(volFast.action, 'volume_up');
    assert.strictEqual(volFast.tokensUsed, 0);

    const mediaRes = await controlMediaPlayback.execute({ action: 'volume_up', intensity: 'slight' });
    assertUnifiedContract(mediaRes, 'controlMediaPlayback');
    assert.strictEqual(mediaRes.success, true);
    assert.strictEqual(mediaRes.verified, true);
    assert.strictEqual(mediaRes.pulses, 3);
    return 'Fast Path 0-token match + controlMediaPlayback (slight=3 pulses) verified';
  });

  // 7. Vision / Screen Analysis Tool
  await runBox('Vision Tool', async () => {
    const visionRes = await captureAndAnalyzeScreen.execute({
      question: 'صف باختصار شديد ما يظهر على الشاشة.',
    });
    assertUnifiedContract(visionRes, 'captureAndAnalyzeScreen');
    return visionRes.success
      ? `captured & analyzed via ${visionRes.model}`
      : `contract verified (error=${visionRes.error?.code})`;
  });

  console.log('\n=== Summary Report ===');
  const failed = results.filter((r) => r.status === 'FAIL');
  for (const r of results) {
    console.log(`[${r.status}] ${r.name}`);
  }
  console.log(`Total: ${results.length}, Passed: ${results.length - failed.length}, Failed: ${failed.length}`);

  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Fatal error in live test runner:', err);
  process.exit(1);
});
