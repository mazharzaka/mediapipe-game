import {
  system_admin,
  setExecForTests,
  resetExecForTests,
} from '../ai/tools/systemPowerTool.js';
import { matchZeroTokenFastPath } from '../ai/fastPath.js';
import { routeSemantic } from '../ai/semanticRouter.js';

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail });
}

async function run() {
  console.log('=== 1. power_control (Mocked exec only) ===');
  const execCalls = [];
  setExecForTests((cmd, opts, cb) => {
    execCalls.push(cmd);
    if (typeof opts === 'function') opts(null, '', '');
    else if (typeof cb === 'function') cb(null, '', '');
    return { on: () => {} };
  });

  const missingMode = await system_admin.execute({ action: 'power_control' });
  record(
    'power_control: missing mode -> MISSING_PARAM',
    missingMode?.error === 'MISSING_PARAM' && missingMode?.success === false,
    `error=${missingMode?.error}`
  );

  const lockRes = await system_admin.execute({ action: 'power_control', mode: 'lock' });
  record(
    'power_control: lock (immediate)',
    lockRes?.success === true && lockRes?.state === 'completed' && execCalls.some((c) => c.includes('LockWorkStation')),
    `state=${lockRes?.state}`
  );

  for (const mode of ['sleep', 'restart', 'shutdown']) {
    const unconfirmed = await system_admin.execute({ action: 'power_control', mode });
    record(
      `power_control: ${mode} (unconfirmed -> HITL)`,
      unconfirmed?.requiresConfirmation === true && Boolean(unconfirmed?.pendingAction),
      `requiresConfirmation=${unconfirmed?.requiresConfirmation}, state=${unconfirmed?.state}`
    );

    const confirmed = await system_admin.execute(
      { action: 'power_control', mode },
      { serverConfirmed: true }
    );
    record(
      `power_control: ${mode} (serverConfirmed: true)`,
      confirmed?.success === true && confirmed?.state === 'completed',
      `state=${confirmed?.state}`
    );
  }

  resetExecForTests();

  console.log('\n=== 2. system_health (LIVE Windows, NO Mock) ===');
  for (const metric of ['ram', 'disk', 'cpu', 'all']) {
    const t0 = Date.now();
    const res = await system_admin.execute({ action: 'system_health', metric });
    const ms = Date.now() - t0;
    const hasStats = res?.success === true && res?.stats && Object.keys(res.stats).length > 0;
    console.log(`  [${metric}] (${ms}ms):`, JSON.stringify(res?.stats), '|', res?.message);
    record(`system_health: ${metric} (LIVE)`, hasStats, `${ms}ms | ${JSON.stringify(res?.stats)}`);
  }

  console.log('\n=== 3. network_check (LIVE Windows, NO Mock) ===');
  {
    const t0 = Date.now();
    const res = await system_admin.execute({ action: 'network_check', target: '11.25' });
    const ms = Date.now() - t0;
    console.log(`  [11.25] (${ms}ms):`, res?.target, 'online=', res?.online, 'latencyMs=', res?.latencyMs);
    record(
      'network_check: 11.25 (LIVE)',
      res?.success === true && res?.target === '150.200.11.25',
      `${ms}ms | target=${res?.target}, online=${res?.online}`
    );
  }

  {
    const t0 = Date.now();
    const res = await system_admin.execute({ action: 'network_check', target: '11.164:5000' });
    const ms = Date.now() - t0;
    console.log(
      `  [11.164:5000] (${ms}ms):`,
      res?.target,
      'online=',
      res?.online,
      'tcpOpen=',
      res?.tcpOpen,
      'latencyMs=',
      res?.latencyMs
    );
    record(
      'network_check: 11.164:5000 (LIVE)',
      res?.success === true && res?.target === '150.200.11.164:5000' && typeof res?.tcpOpen === 'boolean',
      `${ms}ms | target=${res?.target}, tcpOpen=${res?.tcpOpen}, online=${res?.online}`
    );
  }

  {
    const t0 = Date.now();
    const res = await system_admin.execute({ action: 'network_check', category: 'restaurants' });
    const ms = Date.now() - t0;
    const count = res?.summary?.restaurants?.length || 0;
    const onlineCount = (res?.summary?.restaurants || []).filter((r) => r.online).length;
    console.log(`  [restaurants] (${ms}ms): ${onlineCount}/${count} online`);
    record(
      'network_check: category=restaurants (LIVE)',
      res?.success === true && count > 0,
      `${ms}ms | ${onlineCount}/${count} online`
    );
  }

  console.log('\n=== 4. Routing: fastPath + semanticRouter (10 sentences) ===');
  const routingCases = [
    { text: 'لوك الشاشة', expectFast: 'power_control', expectBox: 'system_power' },
    { text: 'الرامات عاملة كام', expectFast: 'system_health', expectBox: 'system_power' },
    { text: 'مساحة الهارد', expectFast: 'system_health', expectBox: 'system_power' },
    { text: 'استهلاك المعالج', expectFast: 'system_health', expectBox: 'system_power' },
    { text: 'اتشيك على 11.25', expectFast: 'network_check', expectBox: 'system_power' },
    { text: 'شوف كل الاجهزه', expectFast: 'network_check', expectBox: 'system_power' },
    { text: 'اعمل سليب', expectFast: 'power_control', expectBox: 'system_power' },
    {
      text: 'قولي الرامات عاملة كام دلوقتي واتشيك على 11.25',
      expectFast: null,
      expectBox: 'system_power',
    },
    { text: 'سعر الدولار كام النهاردة', expectFast: null, expectNotBox: 'system_power' },
    { text: 'افتح نوت باد', expectFastNotSystemAdmin: true, expectNotBox: 'system_power' },
  ];

  for (const c of routingCases) {
    const fp = matchZeroTokenFastPath(c.text);
    const sr = await routeSemantic(c.text);
    const fpAction = fp?.args?.action || fp?.type || null;
    const srBox = sr?.primaryDomain || null;

    let pass = true;
    if (c.expectFast !== undefined) {
      if (c.expectFast === null) pass = pass && fp === null;
      else pass = pass && fp?.type === 'system_admin' && fp?.args?.action === c.expectFast;
    }
    if (c.expectFastNotSystemAdmin) {
      pass = pass && fp?.type !== 'system_admin';
    }
    if (c.expectBox) {
      pass = pass && srBox === c.expectBox;
    }
    if (c.expectNotBox) {
      pass = pass && srBox !== c.expectNotBox;
    }

    record(
      `route: "${c.text}"`,
      pass,
      `fastPath=${fpAction || 'null'} | semantic=${srBox}`
    );
  }

  console.log('\n=== SUMMARY TABLE ===');
  const passed = results.filter((r) => r.pass).length;
  const total = results.length;
  for (const r of results) {
    console.log(`${r.pass ? 'PASS' : 'FAIL'} | ${r.name} | ${r.detail}`);
  }
  const pct = ((passed / total) * 100).toFixed(1);
  console.log(`\nTotal: ${passed}/${total} (${pct}%)`);
  if (passed !== total) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
