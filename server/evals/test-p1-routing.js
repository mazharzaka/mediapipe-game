import 'dotenv/config';
import dotenv from 'dotenv';
import assert from 'assert';
import path from 'path';
import { fileURLToPath } from 'url';
import { matchZeroTokenFastPath } from '../ai/fastPath.js';
import { routeSemantic, ensureToolVectors } from '../ai/semanticRouter.js';
import { runAgent } from '../ai/agent.js';
import { aiTools } from '../ai/tools.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
  dotenv.config({ path: path.resolve(__dirname, '../.env') });
}

let passed = 0;
let failed = 0;

function recordPass(label, details = '') {
  passed++;
  console.log(`[PASS] ${label}${details ? ' | ' + details : ''}`);
}

function recordFail(label, err) {
  failed++;
  console.error(`[FAIL] ${label} -> ${err.message || err}`);
}

async function main() {
  console.log('=== Running P1-A Routing, FastPath & Token Reduction Evals ===\n');

  // -------------------------------------------------------------------------
  // 1. FastPath (5 static ar-EG commands -> <50ms, 0 tokens)
  // -------------------------------------------------------------------------
  console.log('--- Part 1: Zero-Token FastPath (5 Static Commands) ---');
  const fastPathCases = [
    { prompt: 'الاله الحاسبه افتحها', expectedType: 'app', expectedTool: 'openApplication' },
    { prompt: 'افتح جوجل', expectedType: 'url', expectedTool: 'openBrowserUrl' },
    { prompt: 'افتح التاسك مانجر', expectedType: 'executable', expectedTool: 'openApplication' },
    { prompt: 'افتح تيليجرام', expectedType: ['executable', 'url'], expectedTool: ['openApplication', 'openBrowserUrl'] },
    { prompt: 'افتح الديسكتوب', expectedType: 'folder', expectedTool: 'fileOperation' },
    { prompt: 'الساعة كام', expectedType: 'clock', expectedTool: 'localClock' },
    { prompt: 'افتح المستندات', expectedType: 'shell_open', expectedTool: 'openApplication' },
    { prompt: 'نزل كل النوافذ', expectedType: 'powershell', expectedTool: 'runTerminalCommand' },
  ];

  for (const tc of fastPathCases) {
    try {
      const t0 = performance.now();
      const match = matchZeroTokenFastPath(tc.prompt);
      const matchMs = Math.round((performance.now() - t0) * 100) / 100;

      assert.ok(match, `FastPath returned null for "${tc.prompt}"`);
      if (Array.isArray(tc.expectedType)) {
        assert.ok(tc.expectedType.includes(match.type), `Unexpected type ${match.type}`);
      } else {
        assert.strictEqual(match.type, tc.expectedType, `Expected type ${tc.expectedType}, got ${match.type}`);
      }
      assert.strictEqual(match.tokensUsed, 0, 'match.tokensUsed must be 0');
      assert.ok(matchMs < 50, `FastPath took ${matchMs}ms (expected < 50ms)`);

      const agentRes = await runAgent({ prompt: tc.prompt, tools: aiTools, dryRun: true });
      assert.strictEqual(agentRes.meta?.fastPath, true, 'runAgent must route via FastPath');
      assert.strictEqual(agentRes.usage?.totalTokens, 0, 'runAgent FastPath totalTokens must be 0');
      const usedTool = agentRes.toolCalls?.[0]?.toolName;
      if (Array.isArray(tc.expectedTool)) {
        assert.ok(tc.expectedTool.includes(usedTool), `Unexpected tool ${usedTool}`);
      } else {
        assert.strictEqual(usedTool, tc.expectedTool, `Expected tool ${tc.expectedTool}, got ${usedTool}`);
      }

      recordPass(`FastPath "${tc.prompt}"`, `type=${match.type} | tool=${usedTool} | matchMs=${matchMs}ms | tokens=0`);
    } catch (err) {
      recordFail(`FastPath "${tc.prompt}"`, err);
    }
  }

  // -------------------------------------------------------------------------
  // 2. Semantic Router Top-3 Accuracy (4 Egyptian Arabic sentences)
  // -------------------------------------------------------------------------
  console.log('\n--- Part 2: Semantic Router Top-3 Accuracy (4 ar-EG Queries) ---');
  try {
    const tVec = performance.now();
    await ensureToolVectors();
    console.log(`[Info] Tool vectors ready in ${Math.round(performance.now() - tVec)}ms`);
  } catch (err) {
    console.warn(`[Warn] ensureToolVectors pre-warm note: ${err.message}`);
  }

  const semanticCases = [
    { prompt: 'سعر الدولار كام من على جوجل', expectedBox: 'browser', expectedTool: 'openBrowserUrl' },
    { prompt: 'شغل لي حلقات ابو عربي على اليوتيوب', expectedBox: 'youtube', expectedTool: 'playYoutubeVideo' },
    { prompt: 'الجهاز مهنج شوفلي الرامات', expectedBox: 'system_cli', expectedTool: 'getSystemStatus' },
    { prompt: 'امسح ملف تيست', expectedBox: 'file_office', expectedTool: 'fileOperation' },
  ];

  for (const sc of semanticCases) {
    try {
      const routed = await routeSemantic(sc.prompt, aiTools, 3);
      const topBoxIds = routed.topBoxes.map((b) => b.box);
      assert.strictEqual(topBoxIds.length, 3, 'Must return Top-3 boxes');
      assert.ok(
        topBoxIds.includes(sc.expectedBox),
        `Expected box "${sc.expectedBox}" in Top-3 [${topBoxIds.join(', ')}]`
      );
      assert.ok(
        routed.topToolNames.length <= 3,
        `Expected <= 3 tools, got ${routed.topToolNames.length}`
      );
      assert.ok(
        routed.topToolNames.includes(sc.expectedTool),
        `Expected tool "${sc.expectedTool}" in Top-3 tools [${routed.topToolNames.join(', ')}]`
      );

      recordPass(
        `Semantic "${sc.prompt}"`,
        `method=${routed.method} | boxes=[${topBoxIds.join(', ')}] | tools=[${routed.topToolNames.join(', ')}] | ${routed.latencyMs}ms`
      );
    } catch (err) {
      recordFail(`Semantic "${sc.prompt}"`, err);
    }
  }

  // -------------------------------------------------------------------------
  // 3. Real LLM Call: 1-Step Action Tools & Token Measurement (< 1100 totalTokens)
  // -------------------------------------------------------------------------
  console.log('\n--- Part 3: Real LLM 1-Step Action & Token Measurement (< 1100 totalTokens) ---');
  const oneStepCases = [
    { prompt: 'سعر الدولار كام من على جوجل', expectedTool: 'openBrowserUrl' },
    { prompt: 'شغل لي حلقات ابو عربي على اليوتيوب', expectedTool: 'playYoutubeVideo' },
  ];

  for (const oc of oneStepCases) {
    try {
      const res = await runAgent({ prompt: oc.prompt, tools: aiTools, dryRun: true });
      const step0PromptTokens = res.usage?.step0PromptTokens ?? res.usage?.promptTokens ?? res.usage?.inputTokens ?? 0;
      const totalTokens = res.usage?.totalTokens ?? 0;
      const stepsCount = (res.steps || []).length;
      const toolNames = (res.toolCalls || []).map((t) => t.toolName);

      assert.strictEqual(res.meta?.fastPath, false, 'Query must go to LLM, not FastPath');
      assert.strictEqual(stepsCount, 1, `Expected 1-step execution (steps === 1), got ${stepsCount}`);
      assert.ok(toolNames.includes(oc.expectedTool), `Expected ${oc.expectedTool}, got [${toolNames.join(', ')}]`);
      assert.ok(res.text && res.text.trim().length > 0, 'Expected non-empty Egyptian Arabic reply');
      assert.ok(step0PromptTokens > 0 && step0PromptTokens < 800, `Expected step0PromptTokens < 800, got ${step0PromptTokens}`);
      assert.ok(totalTokens > 0 && totalTokens < 1100, `Expected totalTokens < 1100, got ${totalTokens}`);

      recordPass(
        `1-Step Action "${oc.prompt}"`,
        `model=${res.meta?.model} | steps=${stepsCount} | step0PromptTokens=${step0PromptTokens} | totalTokens=${totalTokens} (<1100) | reply="${res.text}"`
      );
    } catch (err) {
      recordFail(`1-Step Action "${oc.prompt}"`, err);
    }
  }

  console.log(`\n=== P1-A Summary: Total=${passed + failed}, Passed=${passed}, Failed=${failed} ===`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Fatal error in test-p1-routing:', err);
  process.exit(1);
});
