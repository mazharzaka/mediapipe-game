import { runAgent } from '../ai/agent.js';

function getToolNames(res) {
  if (!Array.isArray(res?.toolResults)) return [];
  return res.toolResults.map((tr) => tr?.toolName || tr?.name).filter(Boolean);
}

async function main() {
  let allPassed = true;

  // 1) Voice IP ping via FastPath (0 tokens, system_admin only)
  const pingRes = await runAgent({ prompt: 'بنج على 11 151', history: [] });
  const pingTokens = pingRes?.usage?.total_tokens ?? 0;
  const pingTools = getToolNames(pingRes);
  const pingTarget = pingRes?.toolResults?.[0]?.args?.target || pingRes?.toolResults?.[0]?.input?.target;
  const pingOk =
    pingTokens === 0 &&
    pingTools.length === 1 &&
    pingTools[0] === 'system_admin' &&
    !pingTools.includes('mediaControl') &&
    !pingTools.includes('appLauncher');
  console.log(
    `${pingOk ? 'PASS' : 'FAIL'} | 1. Voice Ping "بنج على 11 151" | tokens=${pingTokens} | tools=${JSON.stringify(pingTools)} | target=${pingTarget}`
  );
  allPassed &= pingOk;

  // 2) LLM-routed single-box request ("ممكن تشيكلي على حالة الرامات والمعالج لو سمحت يا ظاظا")
  const ramRes = await runAgent({ prompt: 'ممكن تشيكلي على حالة الرامات والمعالج لو سمحت يا ظاظا', history: [] });
  const ramTokens = ramRes?.usage?.total_tokens ?? 0;
  const ramTools = getToolNames(ramRes);
  const ramOk =
    ramTools.length === 1 &&
    ramTools[0] === 'system_admin' &&
    !ramTools.includes('mediaControl') &&
    !ramTools.includes('appLauncher');
  console.log(
    `${ramOk ? 'PASS' : 'FAIL'} | 2. LLM Single-Box RAM Check | tokens=${ramTokens} | tools=${JSON.stringify(ramTools)}`
  );
  allPassed &= ramOk;

  console.log(`\nOVERALL: ${allPassed ? 'ALL PASSED' : 'SOME FAILED'}`);
  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error('E2E Fatal Error:', err);
  process.exit(1);
});
