import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import * as XLSX from "xlsx";
import { getAuditReport } from "./memoryStore.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPORT_PATH = path.resolve(__dirname, "../reports/zaza-audit-report.xlsx");

function computeOptimizationHint(row) {
  const hints = [];
  const tokens = Number(row.total_tokens) || 0;
  const latency = Number(row.latency_ms) || 0;
  if (tokens > 900) {
    hints.push("Suggest FastPath Alias (>900 tokens)");
  }
  if (latency > 3000) {
    hints.push("Slow Response (>3000ms)");
  }
  return hints.length > 0 ? hints.join(" | ") : "OK";
}

/**
 * Build and write the 4-sheet Excel audit report to disk and return { filePath, report }.
 */
export function generateAuditExcelReport({ days = 7, outputPath = DEFAULT_REPORT_PATH } = {}) {
  const report = getAuditReport({ days });
  const { summary, logs } = report;

  const wb = XLSX.utils.book_new();

  // 1) Summary sheet
  const summaryRows = [
    { Metric: "Period (Days)", Value: summary.days },
    { Metric: "Total Requests", Value: summary.totalRequests },
    { Metric: "Success Rate (%)", Value: summary.successRate },
    { Metric: "Average Tokens", Value: summary.avgTokens },
    { Metric: "Average Latency (ms)", Value: summary.avgLatencyMs },
    { Metric: "Zero-Token Rate (%)", Value: summary.zeroTokenRate },
    { Metric: "Generated At", Value: new Date().toISOString() },
  ];
  const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
  XLSX.utils.book_append_sheet(wb, wsSummary, "Summary");

  // 2) All_Requests sheet
  const allRows = logs.map((r) => ({
    id: r.id,
    session_id: r.session_id,
    user_query: r.user_query,
    route_type: r.route_type,
    model_used: r.model_used,
    tools_called: r.tools_called,
    total_tokens: r.total_tokens,
    latency_ms: r.latency_ms,
    status: r.status,
    error_reason: r.error_reason,
    created_at: r.created_at,
    Optimization_Hint: computeOptimizationHint(r),
  }));
  const wsAll = XLSX.utils.json_to_sheet(allRows);
  XLSX.utils.book_append_sheet(wb, wsAll, "All_Requests");

  // 3) High_Token_And_Slow sheet
  const highTokenAndSlow = [...allRows].sort((a, b) => {
    const tokenDiff = (Number(b.total_tokens) || 0) - (Number(a.total_tokens) || 0);
    if (tokenDiff !== 0) return tokenDiff;
    return (Number(b.latency_ms) || 0) - (Number(a.latency_ms) || 0);
  });
  const wsHigh = XLSX.utils.json_to_sheet(highTokenAndSlow);
  XLSX.utils.book_append_sheet(wb, wsHigh, "High_Token_And_Slow");

  // 4) Errors_And_Unclear sheet
  const errorsAndUnclear = allRows.filter(
    (r) => r.status === "error" || r.status === "unclear"
  );
  const wsErrors = XLSX.utils.json_to_sheet(errorsAndUnclear);
  XLSX.utils.book_append_sheet(wb, wsErrors, "Errors_And_Unclear");

  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  XLSX.writeFile(wb, outputPath);

  return { filePath: outputPath, report };
}
