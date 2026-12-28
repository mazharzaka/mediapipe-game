import { matchZeroTokenFastPath } from "../server/ai/fastPath.js";
import { openUrlWithProtocolHandler } from "../server/ai/utils/windowsShell.js";

console.log("=== Test 1: افتح انستجرام ===");
const res1 = matchZeroTokenFastPath("افتح انستجرام");
console.log(JSON.stringify(res1, null, 2));

console.log("\n=== Test 2: افتح الانستجرام ===");
const res1b = matchZeroTokenFastPath("افتح الانستجرام");
console.log(JSON.stringify(res1b, null, 2));

console.log("\n=== Test 3: البحث عن صورة في الديسكتوب ===");
const res2 = matchZeroTokenFastPath("افتح صورة على الديسكتوب");
console.log(JSON.stringify(res2, null, 2));

console.log("\n=== Test 4: فتح رابط تجريبي ===");
const res3 = await openUrlWithProtocolHandler("https://www.instagram.com");
console.log(JSON.stringify(res3, null, 2));
