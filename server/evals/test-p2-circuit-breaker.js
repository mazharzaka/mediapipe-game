import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  executeWithFallback,
  isModelCircuitOpen,
  modelHealthMap,
  resetCircuitBreaker,
} from '../ai/llmClient.js';
import { routeSemantic } from '../ai/semanticRouter.js';
import { findBestTokenMatch } from '../ai/tools/officeFileTools.js';

async function runTests() {
  console.log('=== P2 Circuit Breaker & Routing Evaluation ===');
  resetCircuitBreaker();

  // 1) Circuit Breaker opens after 2 consecutive failures and skips in 0ms
  let callCountA = 0;
  const timeoutErr = Object.assign(new Error('Request timeout'), { name: 'TimeoutError' });

  // Failure 1 on openai/gpt-oss-120b
  await executeWithFallback(
    async ({ modelName }) => {
      if (modelName === 'openai/gpt-oss-120b') {
        callCountA++;
        throw timeoutErr;
      }
      return { ok: true, modelName };
    },
    { timeoutMs: 5500 }
  );
  assert.strictEqual(isModelCircuitOpen('openai/gpt-oss-120b'), false, 'Should not open after 1 failure');

  // Failure 2 on openai/gpt-oss-120b -> trips circuit
  await executeWithFallback(
    async ({ modelName }) => {
      if (modelName === 'openai/gpt-oss-120b') {
        callCountA++;
        throw timeoutErr;
      }
      return { ok: true, modelName };
    },
    { timeoutMs: 5500 }
  );
  assert.strictEqual(isModelCircuitOpen('openai/gpt-oss-120b'), true, 'Should open after 2 consecutive failures');

  // 3rd call: openai/gpt-oss-120b must be skipped in 0ms
  const t0 = Date.now();
  const res3 = await executeWithFallback(
    async ({ modelName }) => {
      if (modelName === 'openai/gpt-oss-120b') {
        callCountA++;
        throw new Error('Should have been skipped!');
      }
      return { ok: true, modelName };
    },
    { timeoutMs: 5500 }
  );
  const skipElapsed = Date.now() - t0;
  assert.strictEqual(callCountA, 2, 'Tripped model must be skipped without calling');
  assert.strictEqual(res3.meta.modelUsed, 'llama-3.1-8b-instant', 'Should fall back to llama-3.1-8b-instant');
  console.log(`[PASS] Test 1: Circuit Breaker opened after 2 failures & skipped in ${skipElapsed}ms`);

  // 2) Real Groq call via executeWithFallback
  resetCircuitBreaker();
  const groqKey = (process.env.GROQ_API_KEY || '').trim();
  if (!groqKey) {
    throw new Error('GROQ_API_KEY is missing in .env');
  }
  const { generateText } = await import('ai');
  const groqRes = await executeWithFallback(
    async ({ model, signal }) => {
      return await generateText({
        model,
        prompt: 'Reply with exactly: OK',
        maxRetries: 0,
        abortSignal: signal,
      });
    },
    { timeoutMs: 5500 }
  );
  assert.ok(groqRes.meta.provider === 'groq', `Expected groq provider, got ${groqRes.meta.provider}`);
  assert.ok(groqRes.result.text.length > 0, 'Expected non-empty Groq response');
  console.log(`[PASS] Test 2: Real Groq call succeeded (${groqRes.meta.modelUsed}) in ${groqRes.meta.latencyMs}ms`);

  // 3) Context-sensitive routing: "شغله" after "اكتم الصوت" -> system_cli (not youtube)
  const routed = await routeSemantic('شغله', null, 3, [
    { role: 'user', content: 'اكتم الصوت' },
  ]);
  assert.strictEqual(routed.primaryDomain, 'system_cli', `Expected system_cli, got ${routed.primaryDomain}`);
  console.log(`[PASS] Test 3: Context-aware routing ("شغله" after "اكتم الصوت") -> ${routed.primaryDomain}`);

  // 4) Fuzzy token matching for "2025 مطاعم.pdf"
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaza-fuzzy-'));
  const targetFile = path.join(tmpDir, '2025 مطاعم.pdf');
  fs.writeFileSync(targetFile, 'dummy');
  try {
    const m1 = findBestTokenMatch('مطعم 2025', [tmpDir]);
    const m2 = findBestTokenMatch('مطاعم 2025', [tmpDir]);
    assert.ok(m1 && m1.name === '2025 مطاعم.pdf', `Expected 2025 مطاعم.pdf for "مطعم 2025", got ${m1?.name}`);
    assert.ok(m2 && m2.name === '2025 مطاعم.pdf', `Expected 2025 مطاعم.pdf for "مطاعم 2025", got ${m2?.name}`);
    console.log('[PASS] Test 4: Fuzzy token matching matched "2025 مطاعم.pdf"');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('ALL TESTS PASSED: PASS');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
