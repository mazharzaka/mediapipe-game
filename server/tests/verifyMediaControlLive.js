import { execFile } from 'child_process';
import { mediaControl } from '../ai/tools/mediaControlTool.js';
import { matchZeroTokenFastPath } from '../ai/fastPath.js';
import { routeSemantic } from '../ai/semanticRouter.js';

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail });
}

function getScreenCount() {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens.Length'],
      { windowsHide: true, timeout: 6000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const n = parseInt(String(stdout || '').trim(), 10);
        resolve(Number.isNaN(n) ? null : n);
      }
    );
  });
}

async function run() {
  console.log('=== 1. Volume LIVE (Read -> Set 45% -> Up -> Down -> Mute -> Unmute -> Restore) ===');
  const initialVol = await mediaControl.execute({ action: 'volume', mode: 'get' });
  const origPct = initialVol?.percent ?? 50;
  const origMuted = initialVol?.muted ?? false;
  console.log(`  [initial] percent=${origPct}%, muted=${origMuted}`);
  record('volume: get initial (LIVE)', initialVol?.success === true && typeof initialVol?.percent === 'number', `percent=${origPct}%, muted=${origMuted}`);

  const set45 = await mediaControl.execute({ action: 'volume', mode: 'set', percent: 45 });
  console.log(`  [set 45] percent=${set45?.percent}%, verified=${set45?.verified}`);
  record('volume: set 45% (±1%)', set45?.success === true && Math.abs((set45?.percent ?? -1) - 45) <= 1 && set45?.verified === true, `percent=${set45?.percent}%`);

  const upRes = await mediaControl.execute({ action: 'volume', mode: 'up' });
  console.log(`  [up] percent=${upRes?.percent}%, verified=${upRes?.verified}`);
  record('volume: up (>45%)', upRes?.success === true && (upRes?.percent ?? 0) > 45 && upRes?.verified === true, `percent=${upRes?.percent}%`);

  const downRes = await mediaControl.execute({ action: 'volume', mode: 'down' });
  console.log(`  [down] percent=${downRes?.percent}%, verified=${downRes?.verified}`);
  record('volume: down (<up)', downRes?.success === true && (downRes?.percent ?? 100) < (upRes?.percent ?? 0) && downRes?.verified === true, `percent=${downRes?.percent}%`);

  const muteRes = await mediaControl.execute({ action: 'volume', mode: 'mute' });
  console.log(`  [mute] muted=${muteRes?.muted}, verified=${muteRes?.verified}`);
  record('volume: mute (muted===true)', muteRes?.success === true && muteRes?.muted === true, `muted=${muteRes?.muted}`);

  const unmuteRes = await mediaControl.execute({ action: 'volume', mode: 'unmute' });
  console.log(`  [unmute] muted=${unmuteRes?.muted}, verified=${unmuteRes?.verified}`);
  record('volume: unmute (muted===false)', unmuteRes?.success === true && unmuteRes?.muted === false, `muted=${unmuteRes?.muted}`);

  const restorePct = origPct > 0 ? origPct : 50;
  await mediaControl.execute({ action: 'volume', mode: 'set', percent: restorePct });
  if (origMuted) await mediaControl.execute({ action: 'volume', mode: 'mute' });
  console.log(`  [restored] percent=${restorePct}%, muted=${origMuted}`);

  console.log('\n=== 2. Audio Output LIVE (headphones / speakers) ===');
  const hpRes = await mediaControl.execute({ action: 'volume', mode: 'output', device: 'headphones' });
  console.log('  [headphones]:', hpRes?.message, '| devices:', hpRes?.devices);
  record(
    'volume: output headphones (LIVE)',
    hpRes?.success === true && Array.isArray(hpRes?.devices) && hpRes?.verified === true,
    `success=${hpRes?.success}, devices=${(hpRes?.devices || []).length}`
  );

  const spkRes = await mediaControl.execute({ action: 'volume', mode: 'output', device: 'speakers' });
  console.log('  [speakers]:', spkRes?.message, '| devices:', spkRes?.devices);
  record(
    'volume: output speakers (LIVE)',
    spkRes?.success === true && Array.isArray(spkRes?.devices) && spkRes?.verified === true,
    `success=${spkRes?.success}, devices=${(spkRes?.devices || []).length}`
  );

  console.log('\n=== 3. Playback LIVE (play_pause, next, previous, stop, fullscreen) ===');
  for (const mode of ['play_pause', 'next', 'previous', 'stop', 'fullscreen']) {
    const res = await mediaControl.execute({ action: 'playback', mode });
    console.log(`  [playback:${mode}] success=${res?.success}, verified=${res?.verified}, msg=${res?.message}`, res?.error ? `err=${JSON.stringify(res.error)}` : '');
    record(`playback: ${mode} (LIVE)`, res?.success === true && res?.verified === true, `verified=${res?.verified}`);
  }

  console.log('\n=== 4. Display Mode & Night Light & Brightness LIVE ===');
  const cloneRes = await mediaControl.execute({ action: 'display_mode', mode: 'clone' });
  const cloneScreens = await getScreenCount();
  console.log(`  [display_mode:clone] success=${cloneRes?.success}, verified=${cloneRes?.verified}, screens=${cloneScreens}`);
  record('display_mode: clone (LIVE)', cloneRes?.success === true && cloneRes?.verified === true, `screens=${cloneScreens}`);

  const extendRes = await mediaControl.execute({ action: 'display_mode', mode: 'extend' });
  const extendScreens = await getScreenCount();
  console.log(`  [display_mode:extend] success=${extendRes?.success}, verified=${extendRes?.verified}, screens=${extendScreens}`);
  record('display_mode: extend (LIVE)', extendRes?.success === true && extendRes?.verified === true, `screens=${extendScreens}`);

  const nlOn = await mediaControl.execute({ action: 'display_mode', mode: 'night_light', enabled: true });
  console.log(`  [night_light:on] success=${nlOn?.success}, verified=${nlOn?.verified}, msg=${nlOn?.message}`);
  record('display_mode: night_light on (LIVE)', nlOn?.success === true && nlOn?.verified === true, `verified=${nlOn?.verified}`);

  const nlOff = await mediaControl.execute({ action: 'display_mode', mode: 'night_light', enabled: false });
  console.log(`  [night_light:off] success=${nlOff?.success}, verified=${nlOff?.verified}, msg=${nlOff?.message}`);
  record('display_mode: night_light off (LIVE)', nlOff?.success === true && nlOff?.verified === true, `verified=${nlOff?.verified}`);

  const brGet = await mediaControl.execute({ action: 'brightness', mode: 'get' });
  console.log('  [brightness get]:', brGet?.message, '| error:', brGet?.error?.code || 'none');
  if (brGet?.success) {
    const origBr = brGet.percent;
    const brSet = await mediaControl.execute({ action: 'brightness', mode: 'set', percent: 70 });
    console.log(`  [brightness set 70%]:`, brSet?.message);
    await mediaControl.execute({ action: 'brightness', mode: 'set', percent: origBr });
    record('brightness: get + set 70% + restore (LIVE)', brSet?.success === true && brSet?.percent === 70, `orig=${origBr}%, set=${brSet?.percent}%`);
  } else {
    const brSet = await mediaControl.execute({ action: 'brightness', mode: 'set', percent: 70 });
    console.log('  [brightness set 70%]:', brSet?.message, '| error:', brSet?.error?.code || 'none');
    record(
      'brightness: safe WMI unsupported handling (LIVE)',
      brGet?.error?.code === 'BRIGHTNESS_UNSUPPORTED' && brSet?.error?.code === 'BRIGHTNESS_UNSUPPORTED',
      `get=${brGet?.error?.code}, set=${brSet?.error?.code}`
    );
  }

  console.log('\n=== 5. Routing: fastPath + semanticRouter (12 sentences) ===');
  const routingCases = [
    { text: 'ارفع الصوت', expectFastTool: 'mediaControl', expectBox: 'media_control' },
    { text: 'خلي الصوت 45%', expectFastTool: 'mediaControl', expectBox: 'media_control' },
    { text: 'شغل السماعة', expectFastTool: 'mediaControl', expectBox: 'media_control' },
    { text: 'افصل السماعة', expectFastTool: 'mediaControl', expectBox: 'media_control' },
    { text: 'اللي بعده', expectFastTool: 'mediaControl', expectBox: 'media_control' },
    { text: 'خلي الإضاءة 60%', expectFastTool: 'mediaControl', expectBox: 'media_control' },
    { text: 'شغل الشاشة التانية', expectFastTool: 'mediaControl', expectBox: 'media_control' },
    { text: 'خلي الشاشتين extend', expectFastTool: 'mediaControl', expectBox: 'media_control' },
    { text: 'شغل الشاشتين زي بعض', expectFastTool: 'mediaControl', expectBox: 'media_control' },
    { text: 'لوك الشاشة', expectFastAction: 'power_control', expectBox: 'system_power' },
    { text: 'اطفي الشاشة', expectAmbiguous: true },
    { text: 'كتم الصوت', expectFastTool: 'mediaControl', expectBox: 'media_control' },
  ];

  for (const c of routingCases) {
    const fp = matchZeroTokenFastPath(c.text);
    const sr = await routeSemantic(c.text);
    const fpDesc = fp?.type === 'clarification' ? 'clarification' : (fp?.tool || fp?.type || 'null');
    const srBox = sr?.primaryDomain || 'null';

    let pass = true;
    if (c.expectAmbiguous) {
      pass = fp?.type === 'clarification' && fp?.ambiguous === true;
    } else {
      if (c.expectFastTool) pass = pass && fp?.tool === c.expectFastTool;
      if (c.expectFastAction) pass = pass && fp?.args?.action === c.expectFastAction;
      if (c.expectBox) pass = pass && srBox === c.expectBox;
    }

    console.log(`  [${pass ? 'PASS' : 'FAIL'}] "${c.text}" -> fastPath=${fpDesc}, semantic=${srBox}`);
    record(`route: "${c.text}"`, pass, `fast=${fpDesc}, semantic=${srBox}`);
  }

  const passed = results.filter((r) => r.pass).length;
  console.log(`\n=== SUMMARY: ${passed}/${results.length} PASSED ===`);
  for (const r of results) {
    console.log(`  ${r.pass ? '✅' : '❌'} ${r.name} (${r.detail})`);
  }
  process.exit(passed === results.length ? 0 : 1);
}

run().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
