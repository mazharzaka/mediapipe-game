import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  system_admin,
  setExecForTests,
  resetExecForTests,
} from '../ai/tools/systemPowerTool.js';
import { matchZeroTokenFastPath } from '../ai/fastPath.js';
import { routeSemantic } from '../ai/semanticRouter.js';
import { aiTools } from '../ai/tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NETWORK_HOSTS_PATH = path.resolve(__dirname, '../config/networkHosts.json');

const results = [];
const mockedCommands = [];

function installPowerAndKillMock() {
  mockedCommands.length = 0;
  setExecForTests((cmd, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    mockedCommands.push(cmd);
    return callback(null, 'MOCKED_OK', '');
  });
}

async function runScenario(id, scenario, fn) {
  try {
    const { actualPath, note } = await fn();
    results.push({ id, scenario, actualPath, status: 'PASS', note: note || 'OK' });
  } catch (err) {
    results.push({
      id,
      scenario,
      actualPath: err.actualPath || 'error',
      status: 'FAIL',
      note: err.message || String(err),
    });
  }
}

async function main() {
  // 1. Colloquial RAM query
  await runScenario(1, 'Unseen FastPath: "الرامات عامله كام دلوقتي"', async () => {
    const m = matchZeroTokenFastPath('الرامات عامله كام دلوقتي');
    if (!m) throw Object.assign(new Error('Returned null'), { actualPath: 'missed FastPath' });
    assert.strictEqual(m.tool, 'system_admin');
    assert.deepStrictEqual(m.args, { action: 'system_stats', metric: 'ram' });
    return { actualPath: 'fastPath -> system_admin(ram)', note: 'tokens=0' };
  });

  // 2. Colloquial Battery query
  await runScenario(2, 'Unseen FastPath: "نسبه شحن البطاريه كام"', async () => {
    const m = matchZeroTokenFastPath('نسبه شحن البطاريه كام');
    if (!m) throw Object.assign(new Error('Returned null'), { actualPath: 'missed FastPath' });
    assert.strictEqual(m.tool, 'system_admin');
    assert.deepStrictEqual(m.args, { action: 'system_stats', metric: 'battery' });
    return { actualPath: 'fastPath -> system_admin(battery)', note: 'tokens=0' };
  });

  // 3. Colloquial Recycle Bin
  await runScenario(3, 'Unseen FastPath: "ممكن تنظف الريسايكل بن يا باشا"', async () => {
    const m = matchZeroTokenFastPath('ممكن تنظف الريسايكل بن يا باشا');
    if (!m) throw Object.assign(new Error('Returned null'), { actualPath: 'missed FastPath' });
    assert.strictEqual(m.tool, 'system_admin');
    assert.deepStrictEqual(m.args, { action: 'system_state', mode: 'empty_recycle_bin' });
    assert.strictEqual(Boolean(m.requiresConfirmation), false);
    return { actualPath: 'fastPath -> system_admin(empty_recycle_bin)', note: 'requiresConfirmation=false' };
  });

  // 4. Real Windows CPU stats (no mock)
  await runScenario(4, 'Unseen CPU: "المعالج كام" + Real Windows CPU stat', async () => {
    resetExecForTests();
    const m = matchZeroTokenFastPath('المعالج كام');
    if (!m) throw Object.assign(new Error('FastPath returned null'), { actualPath: 'missed FastPath' });
    assert.deepStrictEqual(m.args, { action: 'system_stats', metric: 'cpu' });
    const res = await system_admin.execute(m.args);
    assert.strictEqual(res.success, true, `CPU stats failed: ${res.message}`);
    assert.ok(/^\d+(\.\d+)?$/.test(String(res.stats?.CPU || '')), `Unexpected CPU value: ${res.stats?.CPU}`);
    return { actualPath: 'fastPath -> Real Windows CPU WMI', note: `CPU=${res.stats.CPU}%` };
  });

  // 5. Network shorthand with port: 10.5:3389
  await runScenario(5, 'Unseen Network Port: "اتشيك على 10.5:3389" (real)', async () => {
    resetExecForTests();
    const m = matchZeroTokenFastPath('اتشيك على 10.5:3389');
    if (!m) throw Object.assign(new Error('FastPath returned null'), { actualPath: 'missed FastPath' });
    assert.deepStrictEqual(m.args, { action: 'network_check', target: '10.5:3389' });
    const res = await system_admin.execute(m.args);
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.target, '150.200.10.5:3389');
    assert.strictEqual(typeof res.tcpOpen, 'boolean');
    return {
      actualPath: 'fastPath -> Real TCP+Ping check',
      note: `target=${res.target}, online=${res.online}, tcpOpen=${res.tcpOpen}`,
    };
  });

  // 6. Network shorthand 12.8
  await runScenario(6, 'Unseen Network Shorthand: "ping 12.8" (real)', async () => {
    resetExecForTests();
    const m = matchZeroTokenFastPath('ping 12.8');
    if (!m) throw Object.assign(new Error('FastPath returned null'), { actualPath: 'missed FastPath' });
    assert.deepStrictEqual(m.args, { action: 'network_check', target: '12.8' });
    const res = await system_admin.execute(m.args);
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.target, '150.200.12.8');
    return {
      actualPath: 'fastPath -> Real ping.exe',
      note: `target=${res.target}, online=${res.online} (${res.latencyMs}ms)`,
    };
  });

  // 7. Network category: restaurants
  await runScenario(7, 'Unseen Network Category: restaurants (real)', async () => {
    resetExecForTests();
    const netConfig = JSON.parse(fs.readFileSync(NETWORK_HOSTS_PATH, 'utf8'));
    const res = await system_admin.execute({ action: 'network_check', category: 'restaurants' });
    assert.strictEqual(res.success, true);
    assert.ok(Array.isArray(res.summary?.restaurants));
    assert.strictEqual(res.summary.restaurants.length, netConfig.restaurants.length);
    return {
      actualPath: 'Real Windows ping.exe + networkHosts.json',
      note: `restaurants checked=${res.summary.restaurants.length}`,
    };
  });

  // 8. force_close_app chrome (mocked taskkill so user browser stays open)
  await runScenario(8, 'Unseen force_close_app: chrome (mocked taskkill)', async () => {
    installPowerAndKillMock();
    const res = await system_admin.execute({ action: 'force_close_app', appName: 'chrome' });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.appName, 'chrome.exe');
    assert.ok(mockedCommands.some((c) => c.includes('taskkill /F /IM "chrome.exe"')));
    return { actualPath: 'system_admin(force_close_app)', note: 'taskkill /F /IM "chrome.exe" verified' };
  });

  // 9. Colloquial Shutdown HITL (mocked shutdown)
  await runScenario(9, 'Unseen HITL Shutdown: "طفي الكمبيوتر لو سمحت"', async () => {
    installPowerAndKillMock();
    const m = matchZeroTokenFastPath('طفي الكمبيوتر لو سمحت');
    if (!m) throw Object.assign(new Error('FastPath returned null'), { actualPath: 'missed FastPath' });
    assert.deepStrictEqual(m.args, { action: 'system_state', mode: 'shutdown' });
    assert.strictEqual(m.requiresConfirmation, true);
    const res = await system_admin.execute(m.args);
    assert.strictEqual(res.requiresConfirmation, true);
    assert.ok(!mockedCommands.some((c) => /shutdown\s+\/s/i.test(c)));
    return { actualPath: 'fastPath -> system_admin(shutdown) -> awaiting_confirmation', note: 'requiresConfirmation=true' };
  });

  // 10. Unseen Composite: "شوفلي النت شغال ولا لأ وقولي مساحة D كام"
  await runScenario(10, 'Unseen Composite: "شوفلي النت شغال ولا لأ وقولي مساحة D كام"', async () => {
    resetExecForTests();
    const q = 'شوفلي النت شغال ولا لأ وقولي مساحة D كام';
    const fp = matchZeroTokenFastPath(q);
    assert.strictEqual(fp, null, `Expected FastPath=null for composite query, got ${fp?.type}`);
    const routed = await routeSemantic(q, aiTools);
    assert.strictEqual(routed.isComposite, true);
    assert.ok(routed.topToolNames.includes('system_admin'), `Missing system_admin in [${routed.topToolNames.join(', ')}]`);
    return {
      actualPath: `fastPath=null -> semanticRouter (${routed.method}, composite=true) -> [${routed.topToolNames.join(', ')}]`,
      note: `maxSteps=${routed.maxSteps}`,
    };
  });

  // 11. Unseen Negative: "ابعت ايميل لمديري"
  await runScenario(11, 'Unseen Negative: "ابعت ايميل لمديري"', async () => {
    const q = 'ابعت ايميل لمديري';
    const fp = matchZeroTokenFastPath(q);
    assert.strictEqual(fp, null);
    const routed = await routeSemantic(q, aiTools);
    assert.strictEqual(
      routed.topToolNames.includes('system_admin'),
      false,
      `system_admin should not be selected for email: [${routed.topToolNames.join(', ')}]`
    );
    return {
      actualPath: `semanticRouter (${routed.method}) -> [${routed.topToolNames.join(', ')}]`,
      note: 'system_admin excluded',
    };
  });

  // 12. Unseen Negative (Media): "شغل اغنية لمنير"
  await runScenario(12, 'Unseen Negative (Media): "شغل اغنية لمنير"', async () => {
    const q = 'شغل اغنية لمنير';
    const fp = matchZeroTokenFastPath(q);
    assert.strictEqual(fp, null);
    const routed = await routeSemantic(q, aiTools);
    assert.strictEqual(
      routed.topToolNames.includes('system_admin'),
      false,
      `system_admin should not be selected for music: [${routed.topToolNames.join(', ')}]`
    );
    return {
      actualPath: `semanticRouter (${routed.method}) -> [${routed.topToolNames.join(', ')}]`,
      note: 'system_admin excluded',
    };
  });

  resetExecForTests();

  const passedCount = results.filter((r) => r.status === 'PASS').length;
  const totalCount = results.length;
  const passRate = ((passedCount / totalCount) * 100).toFixed(1);

  console.log('\n=== SYSTEM_ADMIN UNSEEN SCENARIOS REPORT ===\n');
  console.log('| # | السيناريو / المدخل | المسار الفعلي | النتيجة | الملاحظة / السبب الفعلي |');
  console.log('|---|---|---|---|---|');
  for (const r of results) {
    console.log(`| ${r.id} | ${r.scenario} | ${r.actualPath} | ${r.status} | ${r.note} |`);
  }
  console.log(`\nSUMMARY: ${passedCount}/${totalCount} PASSED (${passRate}%)\n`);

  if (passedCount !== totalCount) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  resetExecForTests();
  console.error('UNSEEN_TEST_CRASHED:', err);
  process.exit(1);
});
