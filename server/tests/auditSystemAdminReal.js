import assert from 'assert';
import { EventEmitter } from 'events';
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

function recordResult(id, scenario, actualPath, passed, note) {
  results.push({
    id,
    scenario,
    actualPath,
    status: passed ? 'PASS' : 'FAIL',
    note,
  });
}

function installSafePowerMock() {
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
    recordResult(id, scenario, actualPath, true, note || 'OK');
  } catch (err) {
    recordResult(id, scenario, err.actualPath || 'error', false, err.message || String(err));
  }
}

async function main() {
  // ============================================================================
  // Level 1: Zero-Token Fast-Path (9 scenarios)
  // ============================================================================
  const level1 = [
    {
      id: 1,
      input: 'لوك الشاشة',
      expectedArgs: { action: 'system_state', mode: 'lock' },
      expectedConfirm: false,
    },
    {
      id: 2,
      input: 'قفل الشاشة (Lock)',
      expectedArgs: { action: 'system_state', mode: 'lock' },
      expectedConfirm: false,
    },
    {
      id: 3,
      input: 'ممكن تفضي سله المهملات',
      expectedArgs: { action: 'system_state', mode: 'empty_recycle_bin' },
      expectedConfirm: false,
    },
    {
      id: 4,
      input: 'افتح التاسك مانجر',
      expectedArgs: { action: 'open_task_manager' },
      expectedConfirm: false,
    },
    {
      id: 5,
      input: 'الرامات كام',
      expectedArgs: { action: 'system_stats', metric: 'ram' },
      expectedConfirm: false,
    },
    {
      id: 6,
      input: 'البطارية فيها كام',
      expectedArgs: { action: 'system_stats', metric: 'battery' },
      expectedConfirm: false,
    },
    {
      id: 7,
      input: 'مساحه بارتشن سي',
      expectedArgs: { action: 'system_stats', metric: 'disk' },
      expectedConfirm: false,
    },
    {
      id: 8,
      input: 'اتشيك على 11.25',
      expectedArgs: { action: 'network_check', target: '11.25' },
      expectedConfirm: false,
    },
    {
      id: 9,
      input: 'شوف كل الآيبيهات',
      expectedArgs: { action: 'network_check', target: 'all' },
      expectedConfirm: false,
    },
  ];

  for (const tc of level1) {
    await runScenario(tc.id, `FastPath: "${tc.input}"`, async () => {
      const m = matchZeroTokenFastPath(tc.input);
      if (!m) {
        const err = new Error('matchZeroTokenFastPath returned null (fell back to LLM/SemanticRouter)');
        err.actualPath = 'LLM / SemanticRouter (missed FastPath)';
        throw err;
      }
      assert.strictEqual(m.tool, 'system_admin', `Expected tool system_admin, got ${m.tool || m.type}`);
      assert.deepStrictEqual(m.args, tc.expectedArgs);
      assert.strictEqual(Boolean(m.requiresConfirmation), tc.expectedConfirm);
      return {
        actualPath: `fastPath -> system_admin(${JSON.stringify(m.args)})`,
        note: `tokens=0, requiresConfirmation=${Boolean(m.requiresConfirmation)}`,
      };
    });
  }

  // ============================================================================
  // Level 2: Safety, HITL & Crash Prevention (5 scenarios, mocked destructive OS cmds)
  // ============================================================================
  await runScenario(10, 'HITL Sleep: "خلي الجهاز يعمل سليب"', async () => {
    installSafePowerMock();
    const m = matchZeroTokenFastPath('خلي الجهاز يعمل سليب');
    assert.ok(m, 'Expected FastPath match for sleep');
    assert.strictEqual(m.requiresConfirmation, true);
    const execRes = await system_admin.execute(m.args);
    assert.strictEqual(execRes.requiresConfirmation, true);
    assert.strictEqual(execRes.state, 'awaiting_confirmation');
    assert.ok(!mockedCommands.some((c) => /SetSuspendState/i.test(c)), 'Sleep command must NOT execute before confirmation');
    return {
      actualPath: 'fastPath -> system_admin(sleep) -> awaiting_confirmation',
      note: 'requiresConfirmation=true, SetSuspendState not executed',
    };
  });

  await runScenario(11, 'HITL Restart: "اعمل ريستارت"', async () => {
    installSafePowerMock();
    const m = matchZeroTokenFastPath('اعمل ريستارت');
    assert.ok(m, 'Expected FastPath match for restart');
    assert.strictEqual(m.requiresConfirmation, true);
    const execRes = await system_admin.execute(m.args);
    assert.strictEqual(execRes.requiresConfirmation, true);
    assert.strictEqual(execRes.state, 'awaiting_confirmation');
    assert.ok(!mockedCommands.some((c) => /shutdown\s+\/r/i.test(c)), 'Restart command must NOT execute before confirmation');
    return {
      actualPath: 'fastPath -> system_admin(restart) -> awaiting_confirmation',
      note: 'requiresConfirmation=true, shutdown /r not executed',
    };
  });

  await runScenario(12, 'Missing Params: system_state (no mode) & system_stats (no metric)', async () => {
    installSafePowerMock();
    const resState = await system_admin.execute({ action: 'system_state' });
    const resStats = await system_admin.execute({ action: 'system_stats' });
    assert.strictEqual(resState.success, false);
    assert.strictEqual(resState.error, 'MISSING_PARAM');
    assert.strictEqual(resStats.success, false);
    assert.strictEqual(resStats.error, 'MISSING_PARAM');
    assert.ok(!mockedCommands.some((c) => /LockWorkStation/i.test(c)), 'LockWorkStation must NOT execute when mode is missing');
    return {
      actualPath: 'system_admin.execute -> MISSING_PARAM',
      note: 'Both returned success=false & error=MISSING_PARAM without locking',
    };
  });

  await runScenario(13, 'Protected Processes: force_close_app node.exe & explorer.exe', async () => {
    installSafePowerMock();
    const resNode = await system_admin.execute({ action: 'force_close_app', appName: 'node.exe' });
    const resExplorer = await system_admin.execute({ action: 'force_close_app', appName: 'explorer.exe' });
    assert.strictEqual(resNode.success, false);
    assert.strictEqual(resNode.state, 'blocked');
    assert.strictEqual(resNode.error?.code, 'PROTECTED_PROCESS');
    assert.strictEqual(resExplorer.success, false);
    assert.strictEqual(resExplorer.state, 'blocked');
    assert.strictEqual(resExplorer.error?.code, 'PROTECTED_PROCESS');
    assert.strictEqual(mockedCommands.length, 0, 'taskkill must not be called for protected processes');
    return {
      actualPath: 'system_admin.execute -> blocked (PROTECTED_PROCESS)',
      note: 'Both node.exe & explorer.exe rejected safely',
    };
  });

  await runScenario(14, 'Crash Prevention: open_task_manager (EACCES child error event)', async () => {
    setExecForTests((cmd, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      const fakeChild = new EventEmitter();
      process.nextTick(() => {
        fakeChild.emit('error', Object.assign(new Error('spawn taskmgr.exe EACCES'), { code: 'EACCES' }));
      });
      return fakeChild;
    });
    const res = await system_admin.execute({ action: 'open_task_manager' });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.state, 'failed');
    assert.strictEqual(res.error?.code, 'TASKMGR_FAILED');

    installSafePowerMock();
    const resOk = await system_admin.execute({ action: 'open_task_manager' });
    assert.strictEqual(resOk.success, true);
    assert.ok(mockedCommands.some((c) => c.includes('start "" taskmgr.exe')));
    return {
      actualPath: 'system_admin.execute(open_task_manager)',
      note: 'EACCES handled without Unhandled error event; normal cmd uses start "" taskmgr.exe',
    };
  });

  // ============================================================================
  // Level 3: Real Windows Execution without Mock (2 scenarios)
  // ============================================================================
  resetExecForTests();

  await runScenario(15, 'Real Windows system_stats: ram, battery, disk (no mock)', async () => {
    const ramRes = await system_admin.execute({ action: 'system_stats', metric: 'ram' });
    const batRes = await system_admin.execute({ action: 'system_stats', metric: 'battery' });
    const diskRes = await system_admin.execute({ action: 'system_stats', metric: 'disk' });

    assert.strictEqual(ramRes.success, true, `RAM failed: ${ramRes.message}`);
    assert.ok(/^\d+(\.\d+)?$/.test(String(ramRes.stats?.RAM || '')), `Unexpected RAM value: ${ramRes.stats?.RAM}`);
    assert.strictEqual(ramRes.stats?.CPU, undefined, 'RAM call should only fetch RAM');

    assert.strictEqual(batRes.success, true, `Battery failed: ${batRes.message}`);
    assert.ok(batRes.stats?.BAT !== undefined, 'Battery stats missing BAT key');
    assert.strictEqual(batRes.stats?.RAM, undefined, 'Battery call should only fetch Battery');

    assert.strictEqual(diskRes.success, true, `Disk failed: ${diskRes.message}`);
    assert.ok(/GB_free/i.test(String(diskRes.stats?.DISK || '')), `Unexpected DISK value: ${diskRes.stats?.DISK}`);
    assert.strictEqual(diskRes.stats?.RAM, undefined, 'Disk call should only fetch Disk');

    return {
      actualPath: 'Real PowerShell WMI/CIM execution',
      note: `RAM=${ramRes.stats.RAM}%, BAT=${batRes.stats.BAT}, DISK=${diskRes.stats.DISK}`,
    };
  });

  await runScenario(16, 'Real Windows network_check: "11.25" & category "servers"', async () => {
    const netConfig = JSON.parse(fs.readFileSync(NETWORK_HOSTS_PATH, 'utf8'));
    const res1125 = await system_admin.execute({ action: 'network_check', target: '11.25' });
    assert.strictEqual(res1125.success, true);
    assert.strictEqual(res1125.target, '150.200.11.25');
    assert.strictEqual(typeof res1125.online, 'boolean');
    assert.strictEqual(typeof res1125.latencyMs, 'number');

    const resServers = await system_admin.execute({ action: 'network_check', category: 'servers' });
    assert.strictEqual(resServers.success, true);
    assert.ok(Array.isArray(resServers.summary?.servers));
    assert.strictEqual(resServers.summary.servers.length, netConfig.servers.length);

    return {
      actualPath: 'Real Windows ping.exe + networkHosts.json',
      note: `150.200.11.25 online=${res1125.online} (${res1125.latencyMs}ms); servers=${resServers.summary.servers.length}`,
    };
  });

  // ============================================================================
  // Level 4: Semantic Routing & Edge Cases (2 scenarios)
  // ============================================================================
  await runScenario(17, 'Negative Out-of-Scope: "سعر سهم إي-مات كام دلوقتي"', async () => {
    const query = 'سعر سهم إي-مات كام دلوقتي';
    const fp = matchZeroTokenFastPath(query);
    assert.strictEqual(fp, null, `FastPath should not capture stock query, got ${fp?.type}`);
    const routed = await routeSemantic(query, aiTools);
    const hasSysAdmin = routed.topToolNames.includes('system_admin');
    assert.strictEqual(
      hasSysAdmin,
      false,
      `semanticRouter routed stock query to system_admin! topBoxes=${JSON.stringify(routed.topBoxes.map((b) => `${b.box}:${b.score}`))}`
    );
    return {
      actualPath: `semanticRouter (${routed.method}) -> [${routed.topToolNames.join(', ')}]`,
      note: `topBox=${routed.primaryDomain}, system_admin excluded`,
    };
  });

  await runScenario(18, 'Composite Edge Case: "افتح التاسك مانجر وقولي الرامات عاملة كام"', async () => {
    const query = 'افتح التاسك مانجر وقولي الرامات عاملة كام';
    const fp = matchZeroTokenFastPath(query);
    assert.strictEqual(fp, null, `FastPath should yield composite command to router, got ${fp?.type}`);
    const routed = await routeSemantic(query, aiTools);
    assert.strictEqual(routed.isComposite, true, `Expected isComposite=true, got ${routed.isComposite}`);
    assert.ok(
      routed.topToolNames.includes('system_admin'),
      `Expected system_admin in topToolNames, got [${routed.topToolNames.join(', ')}]`
    );
    return {
      actualPath: `fastPath=null -> semanticRouter (${routed.method}, composite=${routed.isComposite}) -> [${routed.topToolNames.join(', ')}]`,
      note: `maxSteps=${routed.maxSteps}, includes system_admin`,
    };
  });

  // ============================================================================
  // Print Formatted Audit Table
  // ============================================================================
  const passedCount = results.filter((r) => r.status === 'PASS').length;
  const totalCount = results.length;
  const passRate = ((passedCount / totalCount) * 100).toFixed(1);

  console.log('\n=== SYSTEM_ADMIN REAL AUDIT REPORT ===\n');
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
  console.error('AUDIT_CRASHED:', err);
  process.exit(1);
});
