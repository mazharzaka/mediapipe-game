import "dotenv/config";
import dotenv from "dotenv";
import assert from "assert";
import path from "path";
import os from "os";
import fs from "fs";
import { fileURLToPath } from "url";
import { matchZeroTokenFastPath, isUnclearOrNoisySpeech } from "../ai/fastPath.js";
import { isCompositeCommand, routeSemantic, keywordFallbackRoute } from "../ai/semanticRouter.js";
import {
  runAgent,
  findCriticalChainFailure,
  buildCompositeGuardedTools,
  COMPOSITE_MAX_STEPS,
} from "../ai/agent.js";
import { aiTools } from "../ai/tools.js";
import {
  setAlias,
  deleteAlias,
  getActiveState,
  clearActiveState,
  clearSessionMessages,
  removeFileIndexEntry,
} from "../ai/memoryStore.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
  dotenv.config({ path: path.resolve(__dirname, "../.env") });
}

let passed = 0;
let failed = 0;

function recordPass(label, details = "") {
  passed++;
  console.log(`[PASS] ${label}${details ? " | " + details : ""}`);
}

function recordFail(label, err) {
  failed++;
  console.error(`[FAIL] ${label} -> ${err?.message || err}`);
}

const EGYPTIAN_MARKERS = /(?:يا\s*ريس|يا\s*هندسة|يا\s*باشا|معلش|مش|مكنش|مسمعتكش|تاني|وقفت|ممكن)/;

async function main() {
  console.log("=== Running P1-C Noise Gate, Composite Intent & Fail-Fast Evals ===\n");

  const sessionNoise = `eval_noise_${Date.now()}`;
  const sessionComposite = `eval_composite_${Date.now()}`;
  const sessionFail = `eval_failfast_${Date.now()}`;
  const tmpFolderName = `zaza_eval_tmp_${Date.now()}`;
  const tmpFolderPath = path.join(os.homedir(), "Desktop", tmpFolderName);
  const missingFile = "non_existent_xyz_999.xlsx";
  const testAlias = "صدام الحسابات";

  try {
    // -----------------------------------------------------------------------
    // 1. Noise / Unclear Speech Gate (0 tokens, no tools, no YouTube)
    // -----------------------------------------------------------------------
    console.log("--- Part 1: Noise / Unclear Speech Gate (0 tokens) ---");
    for (const noisy of ["صدام", "الف لام ميم ط", "خادم المط", "ط", "ممم", "ب ت ث"]) {
      try {
        const t0 = performance.now();
        const fp = matchZeroTokenFastPath(noisy, { sessionId: sessionNoise });
        const ms = Math.round((performance.now() - t0) * 100) / 100;
        assert.ok(fp, `FastPath returned null for noisy input "${noisy}"`);
        assert.strictEqual(fp.type, "unclear_speech", `Expected unclear_speech, got ${fp.type}`);
        assert.strictEqual(fp.tokensUsed, 0);

        const res = await runAgent({ prompt: noisy, tools: aiTools, dryRun: true, sessionId: sessionNoise });
        assert.strictEqual(res.meta?.fastPath, true, "Must be handled by FastPath");
        assert.strictEqual(res.usage?.totalTokens, 0, "Must use 0 tokens");
        assert.strictEqual((res.toolCalls || []).length, 0, "Must NOT call any tool");
        assert.ok(
          !(res.toolCalls || []).some((t) => t.toolName === "playYoutubeVideo" || t.toolName === "openBrowserUrl"),
          "Must NOT open YouTube/browser"
        );
        assert.ok(EGYPTIAN_MARKERS.test(res.text), `Expected Egyptian retry reply, got "${res.text}"`);
        recordPass(`Noise gate "${noisy}"`, `type=${fp.type} | ${ms}ms | tokens=0 | reply="${res.text}"`);
      } catch (err) {
        recordFail(`Noise gate "${noisy}"`, err);
      }
    }

    // Valid contextual / question / alias inputs must NOT be blocked
    try {
      for (const ok of ["خلاص اقفله", "اقفلها", "اقفل", "خلاص انا خلصت", "يلا يا ريس اقفل", "عدل الخلية B2 فيه وخليها 750"]) {
        const fp = matchZeroTokenFastPath(ok, { sessionId: sessionNoise });
        assert.strictEqual(fp, null, `Contextual phrase "${ok}" must pass to LLM, got ${JSON.stringify(fp)}`);
      }
      const clock = matchZeroTokenFastPath("الساعة كام");
      assert.strictEqual(clock?.type, "clock", "\"الساعة كام\" must still resolve to clock");
      for (const q of ["شوف التوكنز في انتي جرافتي خلصت ولا لا", "حالة الجهاز والرامات ايه", "سعر الدولار كام من على جوجل"]) {
        assert.strictEqual(isUnclearOrNoisySpeech(q), false, `"${q}" must not be flagged as noise`);
      }
      // A single-word alias that looks like noise must still resolve via user_aliases
      setAlias(testAlias, "url", "https://accounting.example.local", "فتحتلك الحسابات يا باشا.");
      const aliasFp = matchZeroTokenFastPath(testAlias);
      assert.strictEqual(aliasFp?.type, "url", `Alias "${testAlias}" must resolve, got ${JSON.stringify(aliasFp)}`);
      recordPass("Noise gate does NOT block contextual phrases, clock question, or user_aliases");
    } catch (err) {
      recordFail("Noise gate does NOT block valid inputs", err);
    }

    // -----------------------------------------------------------------------
    // 2. Composite Intent Detection: Top-4 + maxSteps 5 vs Simple Top-3 + 1-Step
    // -----------------------------------------------------------------------
    console.log("\n--- Part 2: Composite Intent Detection ---");
    const compositeCases = [
      "هات ملف المصروفات وعدّل الخلية A1 خليها 500",
      "اقرأ الشاشة ولخص اللي فيها",
      "افتح النوتباد واكتب فيه ملاحظة",
      "شوف البرامج اللي شغالة واقفل النوتباد",
      "اعرض الملفات اللي على الديسكتوب وبعدين اعمل فولدر جديد",
      "افتح ملف التقرير ثم اقفله",
      "شوف حالة الجهاز وقولي الرامات كام",
    ];
    const simpleCases = [
      "سعر الدولار كام من على جوجل",
      "شغل لي حلقات ابو عربي على اليوتيوب",
      "الجهاز مهنج شوفلي الرامات",
      "امسح ملف تيست",
      "شغل ملخص ماتش برشلونة واتلتيكو مدريد على اليوتيوب",
      "عدل الخلية B2 فيه وخليها 750",
    ];
    for (const q of compositeCases) {
      try {
        assert.strictEqual(isCompositeCommand(q), true, "isCompositeCommand must be true");
        const routed = await routeSemantic(q, aiTools);
        assert.strictEqual(routed.isComposite, true);
        assert.strictEqual(routed.complexity, "composite");
        assert.strictEqual(routed.maxSteps, 5, `Expected maxSteps 5, got ${routed.maxSteps}`);
        assert.strictEqual(routed.topToolNames.length, 4, `Expected Top-4 tools, got [${routed.topToolNames}]`);
        const fb = keywordFallbackRoute(q, aiTools);
        assert.strictEqual(fb.maxSteps, 5);
        assert.strictEqual(fb.topToolNames.length, 4);
        recordPass(`Composite "${q}"`, `method=${routed.method} | tools=[${routed.topToolNames.join(", ")}]`);
      } catch (err) {
        recordFail(`Composite "${q}"`, err);
      }
    }
    for (const q of simpleCases) {
      try {
        assert.strictEqual(isCompositeCommand(q), false, "isCompositeCommand must be false");
        const routed = await routeSemantic(q, aiTools);
        assert.strictEqual(routed.complexity, "simple");
        assert.strictEqual(routed.maxSteps, 1, `Expected 1-Step, got ${routed.maxSteps}`);
        assert.ok(routed.topToolNames.length <= 3, `Expected <= 3 tools, got [${routed.topToolNames}]`);
        recordPass(`Simple "${q}"`, `tools=[${routed.topToolNames.join(", ")}]`);
      } catch (err) {
        recordFail(`Simple "${q}"`, err);
      }
    }

    // -----------------------------------------------------------------------
    // 3a. Deterministic Fail-Fast unit checks (stopWhen helper + guarded tools)
    // -----------------------------------------------------------------------
    console.log("\n--- Part 3: Composite Chain Execution & Fail-Fast ---");
    try {
      const failSteps = [
        {
          toolCalls: [{ toolName: "fileOperation" }],
          toolResults: [{ toolName: "fileOperation", output: { success: false, error: { code: "FILE_NOT_FOUND" } } }],
        },
      ];
      assert.ok(findCriticalChainFailure(failSteps), "Must detect failed critical tool");
      const confirmSteps = [
        {
          toolCalls: [{ toolName: "fileOperation" }],
          toolResults: [{ toolName: "fileOperation", output: { success: false, requiresConfirmation: true, error: {} } }],
        },
      ];
      assert.strictEqual(findCriticalChainFailure(confirmSteps), null, "Awaiting confirmation is not a failure");

      let secondRan = false;
      const fakeTools = {
        fileOperation: { execute: async () => ({ success: false, error: { code: "FILE_NOT_FOUND" } }) },
        updateExcelCell: { execute: async () => { secondRan = true; return { success: true }; } },
      };
      const { tools: guarded, guard } = buildCompositeGuardedTools(fakeTools, sessionFail);
      // Simulate parallel tool calls emitted in the same step
      const [r1, r2] = await Promise.all([
        guarded.fileOperation.execute({ action: "open", target: missingFile }),
        guarded.updateExcelCell.execute({ fileName: missingFile, cell: "A1", value: "1" }),
      ]);
      assert.strictEqual(r1.success, false);
      assert.strictEqual(secondRan, false, "Dependent tool must NOT execute after critical failure");
      assert.strictEqual(r2.error?.code, "CHAIN_ABORTED");
      assert.ok(guard.failed?.toolName === "fileOperation");
      recordPass("Fail-Fast guard helpers (stop detection + serialized abort of dependent tools)");
    } catch (err) {
      recordFail("Fail-Fast guard helpers", err);
    }

    // 3b. Real LLM: successful composite chain (dryRun) + active_state recording
    try {
      clearActiveState(sessionComposite);
      const res = await runAgent({
        prompt: `اعرض الملفات اللي على الديسكتوب وبعدين اعمل فولدر جديد اسمه ${tmpFolderName}`,
        tools: aiTools,
        dryRun: true,
        sessionId: sessionComposite,
      });
      const names = (res.toolCalls || []).map((t) => t.toolName);
      const actions = (res.toolCalls || []).map((t) => t.args?.action).filter(Boolean);
      assert.strictEqual(res.meta?.fastPath, false);
      assert.strictEqual(res.meta?.isComposite, true, "Must be detected as composite");
      assert.strictEqual(res.meta?.maxSteps, COMPOSITE_MAX_STEPS);
      assert.ok((res.steps || []).length <= 5, `Steps must be <= 5, got ${(res.steps || []).length}`);
      assert.ok(actions.includes("list_desktop"), `Expected list_desktop step, got [${actions}]`);
      assert.ok(actions.includes("create_folder"), `Expected create_folder step, got [${actions}]`);
      assert.strictEqual(res.meta?.failFastTriggered, false);
      const st = getActiveState(sessionComposite);
      assert.strictEqual(st.last_tool, "fileOperation", `active_state.last_tool=${st.last_tool}`);
      assert.ok(String(st.last_opened_file || "").includes(tmpFolderName), `active_state.last_opened_file=${st.last_opened_file}`);
      assert.ok(!fs.existsSync(tmpFolderPath), "dryRun must not create a real folder");
      recordPass(
        "Composite chain success (list_desktop -> create_folder)",
        `model=${res.meta?.model} | steps=${res.steps.length} | tools=[${names.join(", ")}] | tokens=${res.usage?.totalTokens} | reply="${res.text}"`
      );
    } catch (err) {
      recordFail("Composite chain success", err);
    }

    // 3c. Real LLM: Fail-Fast on missing file -> stops after step 1, second step never executes
    try {
      clearActiveState(sessionFail);
      const res = await runAgent({
        prompt: `افتح ملف ${missingFile} من على الديسكتوب وبعدين عدل الخلية A1 فيه وخليها 100`,
        tools: aiTools,
        dryRun: true,
        sessionId: sessionFail,
      });
      const calls = res.toolCalls || [];
      const results = res.toolResults || [];
      const firstFail = results.find((r) => {
        const out = r.result ?? r.output;
        return ["fileOperation", "updateExcelCell", "closeTarget"].includes(r.toolName) && out?.success === false;
      });
      const excelExecuted = results.some((r) => {
        const out = r.result ?? r.output;
        return r.toolName === "updateExcelCell" && out?.success === true;
      });
      assert.strictEqual(res.meta?.isComposite, true, "Must be detected as composite");
      assert.ok(calls.some((c) => c.toolName === "fileOperation"), `Expected fileOperation first, got [${calls.map((c) => c.toolName)}]`);
      assert.ok(firstFail, "Expected the first critical step to fail (file not found)");
      assert.strictEqual(excelExecuted, false, "Second step (updateExcelCell) must NOT execute after failure");
      assert.strictEqual((res.steps || []).length, 1, `Expected loop to stop right after step 1, got ${(res.steps || []).length}`);
      assert.strictEqual(res.meta?.failFastTriggered, true);
      assert.ok(EGYPTIAN_MARKERS.test(res.text), `Expected Egyptian failure explanation, got "${res.text}"`);
      assert.ok(!fs.existsSync(path.join(os.homedir(), "Desktop", missingFile)), "Missing file must not be created");
      recordPass(
        "Fail-Fast composite abort on non_existent_xyz_999.xlsx",
        `steps=${res.steps.length} | tools=[${calls.map((c) => c.toolName).join(", ")}] | reply="${res.text}"`
      );
    } catch (err) {
      recordFail("Fail-Fast composite abort", err);
    }
  } finally {
    try {
      deleteAlias(testAlias);
      clearActiveState(sessionComposite);
      clearActiveState(sessionFail);
      for (const s of [sessionNoise, sessionComposite, sessionFail]) clearSessionMessages(s);
      removeFileIndexEntry(tmpFolderPath);
    } catch (_) {}
  }

  console.log(`\n=== P1-C Summary: Total=${passed + failed}, Passed=${passed}, Failed=${failed} ===`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Fatal error in test-p1-composite:", err);
  process.exit(1);
});
