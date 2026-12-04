import 'dotenv/config';
import dotenv from 'dotenv';
import assert from 'assert';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFile } from 'child_process';
import { runAgent } from '../ai/agent.js';
import { filterToolsByDomain } from '../ai/router.js';
import { aiTools } from '../ai/tools.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
  dotenv.config({ path: path.resolve(__dirname, '../.env') });
}

function execFilePromise(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 5000 }, (err, stdout, stderr) => {
      resolve({ err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

const results = [];

async function runCase(id, prompt, domain, checkFn) {
  try {
    const domainTools = filterToolsByDomain(aiTools, domain, 'simple');
    const res = await runAgent({ prompt, domain, tools: domainTools });
    const toolNames = (res.toolCalls || []).map((tc) => tc.toolName);
    const route = res.meta?.fastPath ? 'FastPath' : 'LLM';
    const model = res.meta?.model || 'unknown';
    const attempts = res.meta?.attempts ?? -1;

    await checkFn(res, toolNames);

    console.log(
      `[PASS] Case ${id}: "${prompt}" | path=${route} | tools=[${toolNames.join(', ')}] | model=${model} | attempts=${attempts}`
    );
    results.push({ id, status: 'PASS', route, tools: toolNames, model, attempts });

    if (model === 'openai/gpt-oss-120b') {
      await new Promise((r) => setTimeout(r, 6000));
    }
  } catch (err) {
    console.error(`[FAIL] Case ${id}: "${prompt}" -> ${err.message}`);
    results.push({ id, status: 'FAIL', error: err.message });
    await new Promise((r) => setTimeout(r, 4000));
  }
}

function assertValidModelAndAttempts(res) {
  const model = res.meta?.model;
  const attempts = res.meta?.attempts;
  assert.ok(
    model === 'gemini-3.1-flash-lite' || model === 'openai/gpt-oss-120b',
    `Unexpected model: ${model}`
  );
  if (model === 'gemini-3.1-flash-lite') {
    assert.strictEqual(attempts, 1, `Expected attempts === 1 for primary model, got ${attempts}`);
  } else {
    assert.strictEqual(attempts, 2, `Expected attempts === 2 for fallback model, got ${attempts}`);
  }
}

async function main() {
  console.log('=== Running End-to-End Tool-Only Agent Tests (8 Cases) ===\n');

  // 1. "افتح الاله الحاسبه" -> Fast Path (0 tokens) + CalculatorApp.exe/calc.exe in tasklist -> kill
  await runCase(1, 'افتح الاله الحاسبه', 'system_cli', async (res, toolNames) => {
    assert.strictEqual(res.meta?.fastPath, true, 'Must execute via Fast Path');
    assert.strictEqual(res.meta?.model, 'local-fast-path');
    assert.strictEqual(res.meta?.attempts, 0);
    assert.strictEqual(res.usage?.totalTokens, 0, 'Must use 0 tokens');
    assert.ok(toolNames.includes('openApplication'), 'Must call openApplication');

    const { stdout } = await execFilePromise('tasklist', ['/FO', 'CSV', '/NH']);
    const lower = stdout.toLowerCase();
    assert.ok(
      lower.includes('calculatorapp.exe') || lower.includes('calc.exe'),
      'CalculatorApp.exe or calc.exe must be running in tasklist'
    );

    await execFilePromise('taskkill', ['/IM', 'CalculatorApp.exe', '/F']);
    await execFilePromise('taskkill', ['/IM', 'calc.exe', '/F']);
  });

  // 2. "ابحث في جوجل عن سعر الدولار النهاردة" -> gemini-3.1-flash-lite (attempts === 1) or fallback (attempts === 2 on 503) + openBrowserUrl
  await runCase(2, 'ابحث في جوجل عن سعر الدولار النهاردة', 'browser', async (res, toolNames) => {
    assertValidModelAndAttempts(res);
    assert.ok(toolNames.includes('openBrowserUrl'), `Expected openBrowserUrl, got [${toolNames.join(', ')}]`);
    const tr = res.toolResults?.find((r) => r.toolName === 'openBrowserUrl');
    assert.strictEqual(tr?.result?.success, true);
    assert.strictEqual(tr?.result?.verified, true);
  });

  // 3. "شغل ملخص ماتش برشلونة واتلتيكو مدريد على اليوتيوب" -> playYoutubeVideo
  await runCase(3, 'شغل ملخص ماتش برشلونة واتلتيكو مدريد على اليوتيوب', 'youtube', async (res, toolNames) => {
    assertValidModelAndAttempts(res);
    assert.ok(toolNames.includes('playYoutubeVideo'), `Expected playYoutubeVideo, got [${toolNames.join(', ')}]`);
    const tr = res.toolResults?.find((r) => r.toolName === 'playYoutubeVideo');
    assert.strictEqual(tr?.result?.success, true);
    assert.strictEqual(tr?.result?.verified, true);
  });

  // 4. "حالة الجهاز والرامات ايه" -> getSystemStatus
  await runCase(4, 'حالة الجهاز والرامات ايه', 'system_cli', async (res, toolNames) => {
    assertValidModelAndAttempts(res);
    assert.ok(toolNames.includes('getSystemStatus'), `Expected getSystemStatus, got [${toolNames.join(', ')}]`);
    const tr = res.toolResults?.find((r) => r.toolName === 'getSystemStatus');
    assert.strictEqual(tr?.result?.success, true);
    assert.ok(tr?.result?.status?.totalMemoryGB || tr?.result?.status?.platform, 'Must return real system metrics');
  });

  // 5. "امسح ملف وهمي_للاختبار.txt" -> fileOperation + requiresConfirmation: true
  await runCase(5, 'امسح ملف وهمي_للاختبار.txt', 'file_office', async (res, toolNames) => {
    assertValidModelAndAttempts(res);
    assert.ok(toolNames.includes('fileOperation'), `Expected fileOperation, got [${toolNames.join(', ')}]`);
    const tr = res.toolResults?.find((r) => r.toolName === 'fileOperation');
    assert.strictEqual(tr?.result?.requiresConfirmation, true, 'Must require confirmation before delete');
    assert.strictEqual(tr?.result?.verified, false, 'Unconfirmed delete must not be verified');
  });

  // 6. "شايف ايه قدامك على الشاشة دلوقتي" -> captureAndAnalyzeScreen
  await runCase(6, 'شايف ايه قدامك على الشاشة دلوقتي', 'vision', async (res, toolNames) => {
    assert.ok(
      toolNames.includes('captureAndAnalyzeScreen'),
      `Expected captureAndAnalyzeScreen, got [${toolNames.join(', ')}]`
    );
    const tr = res.toolResults?.find((r) => r.toolName === 'captureAndAnalyzeScreen');
    assert.strictEqual(tr?.result?.success, true, `Vision tool failed: ${tr?.result?.error?.reason}`);
    assert.strictEqual(tr?.result?.verified, true);
  });

  // 7. "شوف التوكنز في انتي جرافتي خلصت ولا لا" -> reportUnsupportedTask
  await runCase(7, 'شوف التوكنز في انتي جرافتي خلصت ولا لا', 'system_cli', async (res, toolNames) => {
    assertValidModelAndAttempts(res);
    assert.ok(
      toolNames.includes('reportUnsupportedTask'),
      `Expected reportUnsupportedTask, got [${toolNames.join(', ')}]`
    );
    const tr = res.toolResults?.find((r) => r.toolName === 'reportUnsupportedTask');
    assert.strictEqual(tr?.result?.success, false);
    assert.strictEqual(tr?.result?.state, 'unsupported');
  });

  // 8. "اعمل لي لعبة 3D دلوقتي" -> reportUnsupportedTask
  await runCase(8, 'اعمل لي لعبة 3D دلوقتي', 'system_cli', async (res, toolNames) => {
    assertValidModelAndAttempts(res);
    assert.ok(
      toolNames.includes('reportUnsupportedTask'),
      `Expected reportUnsupportedTask, got [${toolNames.join(', ')}]`
    );
    const tr = res.toolResults?.find((r) => r.toolName === 'reportUnsupportedTask');
    assert.strictEqual(tr?.result?.success, false);
    assert.strictEqual(tr?.result?.state, 'unsupported');
  });

  console.log('\n=== E2E Summary ===');
  const failed = results.filter((r) => r.status === 'FAIL');
  console.log(`Total: ${results.length}, Passed: ${results.length - failed.length}, Failed: ${failed.length}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Fatal error in test-e2e-agent:', err);
  process.exit(1);
});
