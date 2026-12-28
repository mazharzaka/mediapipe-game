import { matchZeroTokenFastPath } from "../server/ai/fastPath.js";

const CASES = [
  // 1. internal
  { input: "افتح شاشة اللابتوب", expectedMode: "internal" },
  { input: "شاشة اللابتوب", expectedMode: "internal" },
  { input: "الشاشة الأساسية", expectedMode: "internal" },
  { input: "شغل الشاشة الأساسية", expectedMode: "internal" },
  // 2. external
  { input: "افتح الشاشة التانية", expectedMode: "external" },
  { input: "الشاشة التانية", expectedMode: "external" },
  { input: "الشاشة الخارجية", expectedMode: "external" },
  // 3. extend
  { input: "افتح الشاشتين", expectedMode: "extend" },
  { input: "الشاشتين", expectedMode: "extend" },
  { input: "شغل الشاشتين", expectedMode: "extend" },
  // 4. clone
  { input: "افتح الشاشتين نفس الحاجة", expectedMode: "clone" },
  { input: "الشاشتين نفس الحاجة", expectedMode: "clone" },
  { input: "نفس الحاجة", expectedMode: "clone" },
  { input: "زي بعض", expectedMode: "clone" },
  { input: "كلون", expectedMode: "clone" },
  // 5. lock_screen
  { input: "اقفل الشاشتين", expectedMode: "lock_screen" },
  { input: "اقفل الشاشة", expectedMode: "lock_screen" },
];

let failed = 0;

for (const testCase of CASES) {
  const result = matchZeroTokenFastPath(testCase.input);
  const actualTool = result?.tool || result?.type || "null";
  const actualMode =
    result?.tool === "mediaControl" && result?.args?.action === "display_mode"
      ? result.args.mode
      : result?.type || "null";

  const ok =
    actualTool === "mediaControl" &&
    actualTool !== "screen_workspace" &&
    result?.type !== "screen_workspace" &&
    actualMode === testCase.expectedMode;

  console.log(
    `${ok ? "PASS" : "FAIL"} | "${testCase.input}" | tool=${actualTool}, mode=${actualMode} (expected=mediaControl/${testCase.expectedMode})`
  );
  if (!ok) failed += 1;
}

if (failed > 0) {
  process.exit(1);
}
