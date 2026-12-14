import "dotenv/config";
import dotenv from "dotenv";
import assert from "assert";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  DEFAULT_DB_PATH,
  getDb,
  setAlias,
  getAlias,
  deleteAlias,
  listAliases,
  getActiveState,
  updateActiveState,
  clearActiveState,
  formatActiveStatePromptLine,
  addMessage,
  getSlidingWindowContext,
  getLatestSummary,
  clearSessionMessages,
  upsertFileIndexEntry,
  removeFileIndexEntry,
  searchFileIndex,
} from "../ai/memoryStore.js";
import { matchZeroTokenFastPath } from "../ai/fastPath.js";
import { runAgent, buildAgentContext } from "../ai/agent.js";
import { aiTools, closeTarget } from "../ai/tools.js";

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

async function main() {
  console.log("=== Running P1-B SQLite Memory & Context Engineering Evals ===\n");

  const sessionPronoun = `eval_pronoun_${Date.now()}`;
  const sessionSliding = `eval_sliding_${Date.now()}`;
  const testAliasKey = "سيستم الحسابات";
  const dummyIndexedFile = path.resolve(__dirname, "../data/carvan_revenues_2026.xlsx");

  try {
    // -----------------------------------------------------------------------
    // 0. SQLite DB Initialization, WAL mode & 4 Required Tables
    // -----------------------------------------------------------------------
    console.log("--- Part 0: SQLite WAL & Schema Verification ---");
    try {
      const db = getDb();
      assert.ok(fs.existsSync(DEFAULT_DB_PATH), `Expected zaza.db at ${DEFAULT_DB_PATH}`);

      const walRow = db.prepare("PRAGMA journal_mode;").get();
      const mode = String(walRow?.journal_mode || "").toLowerCase();
      assert.strictEqual(mode, "wal", `Expected WAL mode, got ${mode}`);

      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((r) => r.name);
      for (const reqTable of ["messages", "active_state", "user_aliases", "file_index"]) {
        assert.ok(tableRows.includes(reqTable), `Missing table: ${reqTable}`);
      }

      recordPass("SQLite zaza.db + WAL + 4 tables", `mode=${mode} | tables=[messages, active_state, user_aliases, file_index]`);
    } catch (err) {
      recordFail("SQLite zaza.db + WAL + 4 tables", err);
    }

    // -----------------------------------------------------------------------
    // 1. User Aliases (Save, Retrieve, List & 0-Token FastPath Execution)
    // -----------------------------------------------------------------------
    console.log("\n--- Part 1: User Aliases + 0-Token FastPath ---");
    try {
      const defaultErp = getAlias("erp");
      assert.ok(defaultErp, "Expected default 'erp' alias in user_aliases");
      const erpFast = await runAgent({
        prompt: "شغل erp",
        tools: aiTools,
        dryRun: true,
        sessionId: sessionPronoun,
      });
      assert.strictEqual(erpFast.meta?.fastPath, true, "Expected 'شغل erp' to route via FastPath");
      assert.strictEqual(erpFast.usage?.totalTokens, 0, "Expected 0 tokens for 'شغل erp'");

      const saved = setAlias(
        testAliasKey,
        "url",
        "https://accounting.caravan.local/dashboard",
        "فتحتلك سيستم الحسابات يا هندسة."
      );
      assert.ok(saved && saved.target_value === "https://accounting.caravan.local/dashboard");

      const fetched = getAlias(testAliasKey);
      assert.strictEqual(fetched?.target_type, "url");
      assert.strictEqual(fetched?.target_value, "https://accounting.caravan.local/dashboard");
      assert.ok(listAliases().some((a) => a.alias === fetched.alias));

      const fpMatch = matchZeroTokenFastPath(`افتح ${testAliasKey}`, { sessionId: sessionPronoun });
      assert.ok(fpMatch, "FastPath should match custom alias");
      assert.strictEqual(fpMatch.tokensUsed, 0);

      const aliasExec = await runAgent({
        prompt: `افتح ${testAliasKey}`,
        tools: aiTools,
        dryRun: true,
        sessionId: sessionPronoun,
      });
      assert.strictEqual(aliasExec.meta?.fastPath, true, "Alias must execute via FastPath");
      assert.strictEqual(aliasExec.tokens, 0, "Alias tokens must be 0");
      assert.strictEqual(aliasExec.usage?.totalTokens, 0, "Alias usage.totalTokens must be 0");
      assert.strictEqual(aliasExec.toolCalls?.[0]?.toolName, "openBrowserUrl");
      assert.strictEqual(
        aliasExec.toolCalls?.[0]?.args?.url,
        "https://accounting.caravan.local/dashboard"
      );

      recordPass(
        "user_aliases save/get & 0-token FastPath",
        `alias="${testAliasKey}" -> ${aliasExec.toolCalls?.[0]?.args?.url} | tokens=0`
      );
    } catch (err) {
      recordFail("user_aliases save/get & 0-token FastPath", err);
    }

    // -----------------------------------------------------------------------
    // 2. Active State Tracking (last_opened_file) & Pronoun Resolution
    // -----------------------------------------------------------------------
    console.log("\n--- Part 2: Active State (last_opened_file) & Pronoun Resolution ---");
    try {
      clearActiveState(sessionPronoun);

      // Register a temporary file alias and open it so FastPath records last_opened_file in active_state
      setAlias("ملف الكرفان", "file", "C:\\Users\\Public\\Desktop\\carvan.pdf");
      const openFileRes = await runAgent({
        prompt: "افتح ملف الكرفان",
        tools: aiTools,
        dryRun: true,
        sessionId: sessionPronoun,
      });
      assert.strictEqual(openFileRes.toolCalls?.[0]?.toolName, "fileOperation");

      const stateAfterOpen = getActiveState(sessionPronoun);
      assert.ok(
        stateAfterOpen.last_opened_file && stateAfterOpen.last_opened_file.endsWith("carvan.pdf"),
        `Expected last_opened_file to end with carvan.pdf, got ${stateAfterOpen.last_opened_file}`
      );

      // Verify open/contextual colloquial sentences do NOT get hijacked by FastPath or misinterpreted as Shutdown
      for (const openPhrase of ["خلاص انا خلصت", "يلا يا ريس اقفل", "اقفل", "اقفله", "اقفلها"]) {
        const fpCheck = matchZeroTokenFastPath(openPhrase, { sessionId: sessionPronoun });
        assert.strictEqual(
          fpCheck,
          null,
          `FastPath must return null for contextual/open phrase "${openPhrase}", got ${JSON.stringify(fpCheck)}`
        );
      }

      // 1) "خلاص انا خلصت" after opening PDF in active_state -> passes to LLM & calls closeTarget in 1-Step (never Shutdown)
      const finishCloseRes = await runAgent({
        prompt: "خلاص انا خلصت",
        tools: aiTools,
        dryRun: true,
        sessionId: sessionPronoun,
      });
      assert.strictEqual(finishCloseRes.meta?.fastPath, false, "Expected 'خلاص انا خلصت' to pass to LLM (not FastPath)");
      assert.strictEqual(
        (finishCloseRes.steps || []).length,
        1,
        `Expected 1-Step Direct Action for closeTarget, got ${(finishCloseRes.steps || []).length} steps`
      );
      const calledToolNames = (finishCloseRes.toolCalls || []).map((tc) => tc.toolName);
      assert.ok(
        !calledToolNames.includes("controlPower"),
        `"خلاص انا خلصت" must NEVER trigger controlPower/Shutdown! Got tools: ${JSON.stringify(calledToolNames)}`
      );
      assert.strictEqual(
        finishCloseRes.toolCalls?.[0]?.toolName,
        "closeTarget",
        `Expected closeTarget tool call, got ${JSON.stringify(finishCloseRes.toolCalls)}`
      );
      assert.strictEqual(
        finishCloseRes.toolCalls?.[0]?.args?.targetType,
        "file",
        `Expected targetType='file', got ${finishCloseRes.toolCalls?.[0]?.args?.targetType}`
      );
      assert.ok(
        String(finishCloseRes.toolCalls?.[0]?.args?.targetName || "").toLowerCase().includes("carvan"),
        `Expected closeTarget targetName to include 'carvan', got "${finishCloseRes.toolCalls?.[0]?.args?.targetName}"`
      );
      assert.ok(
        finishCloseRes.text && finishCloseRes.text.trim().length > 0,
        "Expected random Egyptian Arabic 1-Step reply from closeTarget"
      );

      // Verify Ground-Truth behavior of closeTarget when file window is not actually open on Windows
      const unopenFileCheck = await closeTarget.execute({
        targetName: "nonexistent_zaza_eval_window_999.pdf",
        targetType: "file",
      });
      assert.strictEqual(unopenFileCheck.success, false, "closeTarget must return success: false when file window is not open");
      assert.strictEqual(
        unopenFileCheck.message,
        "الملف مش مفتوح قدامي حالياً يا ريس",
        `Unexpected unopen file message: "${unopenFileCheck.message}"`
      );

      recordPass(
        "Contextual 1-Step LLM closeTarget ('خلاص انا خلصت' -> carvan.pdf, never Shutdown)",
        `steps=${finishCloseRes.steps.length} | target="${finishCloseRes.toolCalls?.[0]?.args?.targetName}" | reply="${finishCloseRes.text}"`
      );
    } catch (err) {
      recordFail("Contextual 1-Step LLM closeTarget ('خلاص انا خلصت')", err);
    }

    // Part 2a-Power: Explicit "اقفل الجهاز" -> goes ONLY to Shutdown confirmation gate
    try {
      const shutdownGateRes = await runAgent({
        prompt: "اقفل الجهاز",
        tools: aiTools,
        dryRun: true,
        sessionId: sessionPronoun,
      });
      assert.strictEqual(
        shutdownGateRes.toolCalls?.[0]?.toolName,
        "controlPower",
        `Expected controlPower for 'اقفل الجهاز', got ${JSON.stringify(shutdownGateRes.toolCalls)}`
      );
      assert.strictEqual(
        shutdownGateRes.toolCalls?.[0]?.args?.action,
        "shutdown",
        `Expected action='shutdown', got ${shutdownGateRes.toolCalls?.[0]?.args?.action}`
      );
      const powerOut = shutdownGateRes.toolResults?.[0]?.result ?? shutdownGateRes.toolResults?.[0]?.output;
      assert.strictEqual(
        powerOut?.requiresConfirmation,
        true,
        "Shutdown must require explicit Human-in-the-Loop confirmation"
      );
      assert.strictEqual(
        powerOut?.state,
        "awaiting_confirmation",
        `Expected state='awaiting_confirmation', got ${powerOut?.state}`
      );

      recordPass(
        "Explicit Power Gate ('اقفل الجهاز' -> Shutdown Confirmation Only)",
        `tool=controlPower | action=${shutdownGateRes.toolCalls?.[0]?.args?.action} | state=${powerOut?.state}`
      );
    } catch (err) {
      recordFail("Explicit Power Gate ('اقفل الجهاز' -> Shutdown Confirmation Only)", err);
    }

    // Part 2b: LLM Pronoun Resolution via [Active Context: lastFile="..."] + JIT File Index check
    try {
      updateActiveState(sessionPronoun, {
        last_opened_file: "carvan_budget.xlsx",
        last_opened_app: "Calculator",
        last_tool: "updateExcelCell",
      });

      const activeLine = formatActiveStatePromptLine(sessionPronoun);
      assert.ok(
        activeLine.includes('lastFile="carvan_budget.xlsx"') &&
          activeLine.includes('lastApp="Calculator"'),
        `Unexpected activeLine: ${activeLine}`
      );

      // Verify JIT File Search injection rule: NOT injected outside file_office, injected (<=5) inside file_office
      upsertFileIndexEntry(dummyIndexedFile);
      const nonFileCtx = buildAgentContext({
        sessionId: sessionPronoun,
        prompt: "شغل اغنية على اليوتيوب",
        isFileOfficeBox: false,
        persistUserMessage: false,
      });
      assert.strictEqual(nonFileCtx.jitFiles.length, 0, "Must NOT inject desktop files outside file_office");
      assert.ok(!nonFileCtx.system.includes("JIT Matched Files"));

      const fileCtx = buildAgentContext({
        sessionId: sessionPronoun,
        prompt: "افتح شيت كرفان الاكسيل",
        isFileOfficeBox: true,
        persistUserMessage: false,
      });
      const jitMatches = searchFileIndex("كرفان اكسيل", 5);
      assert.ok(jitMatches.length > 0 && jitMatches.length <= 5, "JIT file search must return 1..5 files");
      assert.ok(
        jitMatches.some((f) => f.name === "carvan_revenues_2026.xlsx"),
        "Expected carvan_revenues_2026.xlsx in Top-5 JIT matches"
      );
      assert.ok(fileCtx.jitFiles.length <= 5, "JIT injected files must not exceed 5");

      // Real LLM pronoun resolution test ("عدل الخلية B2 فيه وخليها 750" -> resolves "فيه" to carvan_budget.xlsx)
      const llmPronounRes = await runAgent({
        prompt: "عدل الخلية B2 فيه وخليها 750",
        tools: aiTools,
        dryRun: true,
        sessionId: sessionPronoun,
      });
      const excelCall = (llmPronounRes.toolCalls || []).find((tc) => tc.toolName === "updateExcelCell");
      assert.ok(excelCall, `Expected updateExcelCell tool call, got ${JSON.stringify(llmPronounRes.toolCalls)}`);
      assert.ok(
        String(excelCall.args?.fileName || "").toLowerCase().includes("carvan_budget"),
        `Expected LLM to resolve pronoun "فيه" to carvan_budget.xlsx, got "${excelCall.args?.fileName}"`
      );

      recordPass(
        "LLM Pronoun Resolution + JIT Top-5 File Search",
        `activeLine=${activeLine} | resolved fileName="${excelCall.args?.fileName}" | cell=${excelCall.args?.cell} | jitCount=${jitMatches.length}`
      );
    } catch (err) {
      recordFail("LLM Pronoun Resolution + JIT Top-5 File Search", err);
    }

    // -----------------------------------------------------------------------
    // 3. Sliding Window (<= 6 live messages) & Compaction (> 10 -> 2-line summary)
    // -----------------------------------------------------------------------
    console.log("\n--- Part 3: Sliding Window (max 6) & Compaction (> 10 messages) ---");
    try {
      clearSessionMessages(sessionSliding);

      // Insert 14 messages (> 12 messages) into SQLite
      for (let i = 1; i <= 7; i++) {
        addMessage(sessionSliding, "user", `طلب المستخدم رقم ${i}: افتح ملف التقرير ${i}`);
        addMessage(sessionSliding, "assistant", `رد ظاظا رقم ${i}: فتحتلك التقرير ${i} يا هندسة`);
      }

      const winAfter14 = getSlidingWindowContext(sessionSliding, 6);
      assert.strictEqual(winAfter14.totalStoredMessages, 14, `Expected 14 total stored messages, got ${winAfter14.totalStoredMessages}`);
      assert.ok(winAfter14.messages.length <= 6, `Expected <= 6 live messages, got ${winAfter14.messages.length}`);

      const savedSummary = getLatestSummary(sessionSliding);
      assert.ok(savedSummary && savedSummary.trim().length > 0, "Expected compacted summary saved in SQLite");
      const summaryLines = savedSummary.trim().split(/\r?\n/);
      assert.strictEqual(summaryLines.length, 2, `Expected 2-line compacted summary, got ${summaryLines.length} lines`);

      // Build model payload for message #15 and verify <= 6 live messages + compacted summary in system prompt
      const agentCtx = buildAgentContext({
        sessionId: sessionSliding,
        prompt: "الرسالة رقم 15: حالة الجهاز والرامات ايه دلوقتي",
        isFileOfficeBox: false,
        persistUserMessage: true,
      });

      assert.ok(
        agentCtx.messages.length <= 6,
        `Messages sent to LLM must not exceed 6, got ${agentCtx.messages.length}`
      );
      assert.strictEqual(
        agentCtx.messages[agentCtx.messages.length - 1].content,
        "الرسالة رقم 15: حالة الجهاز والرامات ايه دلوقتي"
      );
      assert.ok(
        agentCtx.system.includes("[ملخص المحادثة السابقة]") &&
          agentCtx.system.includes(summaryLines[0]),
        "Expected compacted 2-line summary injected into System Prompt"
      );

      recordPass(
        "Sliding Window (<= 6) & SQLite Compaction (> 12 msgs)",
        `stored=${winAfter14.totalStoredMessages + 1} | sentToModel=${agentCtx.messages.length} (<=6) | summaryLines=${summaryLines.length}`
      );
    } catch (err) {
      recordFail("Sliding Window (<= 6) & SQLite Compaction (> 12 msgs)", err);
    }
  } finally {
    // Clean up temporary eval rows from zaza.db
    try {
      deleteAlias(testAliasKey);
      deleteAlias("ملف الكرفان");
      clearActiveState(sessionPronoun);
      clearSessionMessages(sessionPronoun);
      clearSessionMessages(sessionSliding);
      removeFileIndexEntry(dummyIndexedFile);
    } catch (_) {}
  }

  console.log(`\n=== P1-B Summary: Total=${passed + failed}, Passed=${passed}, Failed=${failed} ===`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("Fatal error in test-p1-memory:", err);
  process.exit(1);
});
