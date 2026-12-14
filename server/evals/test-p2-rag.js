import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import XLSX from "xlsx";
import { ensureDocumentIndexed } from "../ai/localRag.js";
import { searchDocumentContent } from "../ai/tools.js";
import { deleteIndexedDocumentByPath } from "../ai/memoryStore.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TMP_XLSX = path.resolve(__dirname, "../reports/tmp-rag-sales-test.xlsx");

async function main() {
  // 1) Create temporary Excel file
  const dir = path.dirname(TMP_XLSX);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const rows = [
    { الفرع: "فرع مدينة نصر", المبيعات: "210,000 جنيه", التقييم: "جيد" },
    { الفرع: "فرع المعادي", المبيعات: "320,000 جنيه", التقييم: "ممتاز" },
    { الفرع: "فرع الشيخ زايد", المبيعات: "450,000 جنيه", التقييم: "أعلى فرع مبيعات" },
  ];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, "Sales_2025");
  XLSX.writeFile(wb, TMP_XLSX);

  try {
    // 2) Index via ensureDocumentIndexed
    const idxRes = await ensureDocumentIndexed(TMP_XLSX);
    assert.ok(idxRes.chunkCount > 0, "Expected at least 1 chunk indexed");

    // 3) Query via searchDocumentContent tool
    const toolRes = await searchDocumentContent.execute({
      query: "ما هو أعلى فرع مبيعات وكم الإجمالي؟",
      fileNameOrPath: TMP_XLSX,
    });

    assert.equal(toolRes.success, true, "searchDocumentContent should succeed");
    assert.ok(Array.isArray(toolRes.results) && toolRes.results.length > 0, "Expected non-empty results");

    const combinedText = toolRes.results.map((r) => r.chunkText).join("\n");
    assert.ok(combinedText.includes("فرع الشيخ زايد"), "Expected 'فرع الشيخ زايد' in retrieved chunk");
    assert.ok(combinedText.includes("450,000"), "Expected '450,000' in retrieved chunk");

    console.log("PASS: P2-A Local RAG indexed Excel and retrieved correct chunk.");
  } finally {
    // 4) Cleanup temp file and DB record
    if (fs.existsSync(TMP_XLSX)) {
      fs.unlinkSync(TMP_XLSX);
    }
    deleteIndexedDocumentByPath(TMP_XLSX);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
