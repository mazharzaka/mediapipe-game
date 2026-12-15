import { DatabaseSync } from 'node:sqlite';
import { streamAiResponse } from '../ai/agent.js';
import { mediaControl } from '../ai/tools/mediaControlTool.js';

async function run() {
  const initialVol = await mediaControl.execute({ action: 'volume', mode: 'get' });
  const origPct = initialVol?.percent ?? 50;
  console.log(`[1] Initial Windows volume: ${origPct}% (muted=${initialVol?.muted})`);

  const sessionId = `e2e-media-${Date.now()}`;
  const prompt = 'خلي الصوت 35%';
  console.log(`[2] Calling streamAiResponse("${prompt}", sessionId="${sessionId}")...`);

  const res = streamAiResponse({ prompt, sessionId, persistMessages: true });
  let fullText = '';
  for await (const chunk of res.fullStream) {
    if (chunk?.type === 'text-delta' && chunk.textDelta) {
      fullText += chunk.textDelta;
    }
  }
  const usage = await res.usage;
  console.log(`[3] Response text: ${fullText.trim()}`);
  console.log(`[4] Usage:`, usage);

  const db = new DatabaseSync('server/data/zaza.db');
  const row = db.prepare('SELECT * FROM request_logs WHERE session_id = ? ORDER BY id DESC LIMIT 1').get(sessionId);
  console.log('[5] Actual zaza.db request_logs row:\n', JSON.stringify(row, null, 2));

  const afterVol = await mediaControl.execute({ action: 'volume', mode: 'get' });
  console.log(`[6] Actual Windows volume after execution: ${afterVol?.percent}% (muted=${afterVol?.muted})`);

  // Restore original volume
  await mediaControl.execute({ action: 'volume', mode: 'set', percent: origPct > 0 ? origPct : 50 });
  console.log(`[7] Restored Windows volume to ${origPct > 0 ? origPct : 50}%`);

  const pass =
    row &&
    row.route_type === 'fastPath' &&
    row.total_tokens === 0 &&
    row.status === 'success' &&
    afterVol?.percent === 35;

  console.log(`\n=== E2E RESULT: ${pass ? 'PASS ✅' : 'FAIL ❌'} ===`);
  process.exit(pass ? 0 : 1);
}

run().catch((err) => {
  console.error('Fatal E2E error:', err);
  process.exit(1);
});
