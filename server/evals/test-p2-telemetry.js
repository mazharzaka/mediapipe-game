import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import XLSX from "xlsx";
import { getDb, logRequestTelemetry, getAuditReport } from "../ai/memoryStore.js";
import { generateAuditExcelReport } from "../ai/auditReport.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPORT_PATH = path.resolve(__dirname, "../reports/zaza-audit-report.xlsx");

async function main() {
  const testSession = `test-p2-${Date.now()}`;

  // 1) Log diverse telemetry entries
  logRequestTelemetry({
    sessionId: testSession,
    userQuery: "افتح يوتيوب",
    routeType: "fastPath",
    modelUsed: "fastPath",
    toolsCalled: ["openUrl"],
    totalTokens: 0,
    latencyMs: 12,
    status: "success",
    errorReason: null,
  });

  logRequestTelemetry({
    sessionId: testSession,
    userQuery: "رتب ملفات الداونلودز حسب النوع",
    routeType: "1-step",
    modelUsed: "gemini-2.5-flash-lite",
    toolsCalled: ["runShellCommand"],
    totalTokens: 1250,
    latencyMs: 3500,
    status: "success",
    errorReason: null,
  });

  logRequestTelemetry({
    sessionId: testSession,
    userQuery: "مممم... مش واضح",
    routeType: "unclear_speech",
    modelUsed: "fastPath",
    toolsCalled: [],
    totalTokens: 0,
    latencyMs: 5,
    status: "unclear",
    errorReason: "unclear_speech",
  });

  // 2) Verify getAuditReport({ days: 7 })
  const report = getAuditReport({ days: 7 });
  assert.ok(report.summary.totalRequests >= 3, "Expected at least 3 logged requests");
  assert.ok(typeof report.summary.successRate === "number", "successRate should be a number");
  assert.ok(typeof report.summary.avgTokens === "number", "avgTokens should be a number");
  assert.ok(typeof report.summary.avgLatencyMs === "number", "avgLatencyMs should be a number");
  assert.ok(typeof report.summary.zeroTokenRate === "number", "zeroTokenRate should be a number");
  assert.ok(Array.isArray(report.logs) && report.logs.length >= 3, "logs array should have entries");

  // 3) Generate Excel report and verify 4 sheets
  const { filePath } = generateAuditExcelReport({ days: 7, outputPath: REPORT_PATH });
  assert.ok(fs.existsSync(filePath), "Excel report file should exist on disk");

  const wb = XLSX.readFile(filePath);
  const expectedSheets = ["Summary", "All_Requests", "High_Token_And_Slow", "Errors_And_Unclear"];
  assert.deepEqual(wb.SheetNames, expectedSheets, "Workbook must contain the 4 expected sheets");

  const allRows = XLSX.utils.sheet_to_json(wb.Sheets["All_Requests"]);
  const highTokenRow = allRows.find((r) => r.session_id === testSession && r.total_tokens === 1250);
  assert.ok(highTokenRow, "High token test row should be in All_Requests");
  assert.ok(
    String(highTokenRow.Optimization_Hint).includes("FastPath Alias") &&
      String(highTokenRow.Optimization_Hint).includes("Slow Response"),
    "Optimization_Hint should flag both >900 tokens and >3000ms"
  );

  const errorRows = XLSX.utils.sheet_to_json(wb.Sheets["Errors_And_Unclear"]);
  const unclearRow = errorRows.find((r) => r.session_id === testSession && r.status === "unclear");
  assert.ok(unclearRow, "Unclear speech row should appear in Errors_And_Unclear");

  // 4) Clean up dummy test rows
  const db = getDb();
  db.prepare("DELETE FROM request_logs WHERE session_id LIKE 'test-p2-%'").run();

  console.log("PASS: P2-0 telemetry, getAuditReport, and 4-sheet Excel export verified.");
  process.exit(0);
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
