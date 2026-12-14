import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { updateExcelCell, fileOperation } from '../ai/tools/officeFileTools.js';
import { listOrKillProcess } from '../ai/tools/systemCliTools.js';
import { controlMediaPlayback } from '../ai/tools/youtubeTools.js';
import { browserTabAction } from '../ai/tools/browserTools.js';
import { matchZeroTokenFastPath } from '../ai/fastPath.js';
import { getForegroundWindowInfo } from '../ai/utils/windowsShell.js';

async function runTests() {
  // (a) Zod Schema Poka-Yoke validation
  const badExcelCell = updateExcelCell.inputSchema.safeParse({
    fileName: 'Book1.xlsx',
    cell: '99Z',
    value: 100,
  });
  assert.strictEqual(badExcelCell.success, false, 'Excel cell "99Z" must be rejected by Zod schema');

  const zeroRowCell = updateExcelCell.inputSchema.safeParse({
    fileName: 'Book1.xlsx',
    cell: 'A0',
    value: 100,
  });
  assert.strictEqual(zeroRowCell.success, false, 'Excel cell "A0" must be rejected by Zod schema');

  const validExcelCell = updateExcelCell.inputSchema.safeParse({
    fileName: 'Book1.xlsx',
    cell: 'AB12',
    value: 500,
  });
  assert.strictEqual(validExcelCell.success, true, 'Excel cell "AB12" should be accepted');

  // Conflicting parameters in discriminatedUnion
  const conflictProcess = listOrKillProcess.inputSchema.safeParse({
    action: 'list',
    port: 3000,
  });
  assert.strictEqual(conflictProcess.success, false, 'listOrKillProcess({ action: "list", port: 3000 }) must be rejected');

  const badPort = listOrKillProcess.inputSchema.safeParse({
    action: 'find_port',
    port: 70000,
  });
  assert.strictEqual(badPort.success, false, 'Port 70000 must be rejected');

  const conflictFile = fileOperation.inputSchema.safeParse({
    action: 'list_desktop',
    target: 'Book1.xlsx',
  });
  assert.strictEqual(conflictFile.success, false, 'fileOperation({ action: "list_desktop", target: ... }) must be rejected');

  const badIntensity = controlMediaPlayback.inputSchema.safeParse({
    action: 'volume_up',
    intensity: 'extreme',
  });
  assert.strictEqual(badIntensity.success, false, 'Invalid intensity "extreme" must be rejected');

  const goodIntensity = controlMediaPlayback.inputSchema.safeParse({
    action: 'volume_up',
    intensity: 'high',
  });
  assert.strictEqual(goodIntensity.success, true, 'Valid intensity "high" should be accepted');

  // (b) Ground Truth: non-existent file returns verified: false + recoveryHint with similar files
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0_aci_test_'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'report_2026.xlsx'), 'dummy');
    fs.writeFileSync(path.join(tmpDir, 'report_2025.xlsx'), 'dummy');
    fs.writeFileSync(path.join(tmpDir, 'notes.txt'), 'dummy');

    const missingRes = await fileOperation.execute({
      action: 'open',
      target: path.join(tmpDir, 'report_2027.xlsx'),
    });
    assert.strictEqual(missingRes.success, false, 'Missing file open must have success: false');
    assert.strictEqual(missingRes.verified, false, 'Missing file open must have verified: false');
    assert.strictEqual(missingRes.state, 'not_found', 'Missing file open must have state: not_found');
    assert.strictEqual(missingRes.error?.code, 'FILE_NOT_FOUND', 'Missing file open must return FILE_NOT_FOUND');
    assert.ok(missingRes.error?.recoveryHint, 'Missing file open must include recoveryHint');
    assert.ok(
      missingRes.error.recoveryHint.includes('report_2026.xlsx'),
      'recoveryHint should suggest closest matching file'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // (c) browserTabAction refuses Ctrl+W when foreground window is not a browser
  const fg = await getForegroundWindowInfo();
  if (!fg.isBrowser) {
    const tabRes = await browserTabAction.execute({ action: 'close_current_tab' });
    assert.strictEqual(tabRes.success, false, 'browserTabAction must fail when non-browser is foreground');
    assert.strictEqual(tabRes.verified, false, 'browserTabAction must return verified: false');
    assert.strictEqual(tabRes.state, 'blocked', 'browserTabAction must return state: blocked');
    assert.strictEqual(tabRes.error?.code, 'NOT_BROWSER_FOREGROUND', 'Expected NOT_BROWSER_FOREGROUND error code');
  } else {
    console.warn(`[Test Note] Foreground window is a browser (${fg.processName}); skipping live Ctrl+W block assertion.`);
  }

  // (d) Fast Path matches "افتح لي اليوتيوب" -> YouTube homepage with 0 tokens
  const ytMatch = matchZeroTokenFastPath('افتح لي اليوتيوب');
  assert.ok(ytMatch, '"افتح لي اليوتيوب" must match Fast Path');
  assert.strictEqual(ytMatch.type, 'url', 'Fast Path type must be url');
  assert.strictEqual(ytMatch.url, 'https://www.youtube.com', 'Fast Path url must be https://www.youtube.com');
  assert.strictEqual(ytMatch.tokensUsed, 0, 'Fast Path must use 0 tokens');

  const ytPoliteMatch = matchZeroTokenFastPath('ممكن افتح لي اليوتيوب لو سمحت يا باشا دلوقتي');
  assert.ok(ytPoliteMatch, 'Polite YouTube open phrase must match Fast Path');
  assert.strictEqual(ytPoliteMatch.url, 'https://www.youtube.com');
  assert.strictEqual(ytPoliteMatch.tokensUsed, 0);

  console.log('✓ All P0 ACI & Ground Truth tests passed!');
}

runTests().catch((err) => {
  console.error('✗ P0 ACI test failed:', err);
  process.exit(1);
});
