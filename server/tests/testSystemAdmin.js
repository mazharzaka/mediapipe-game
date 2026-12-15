import assert from 'assert';
import { system_admin, systemPower, setExecForTests, resetExecForTests, expandHostTarget } from '../ai/tools/systemPowerTool.js';
import { matchZeroTokenFastPath } from '../ai/fastPath.js';

const executedCommands = [];

setExecForTests((cmd, opts, cb) => {
  const callback = typeof opts === 'function' ? opts : cb;
  executedCommands.push(cmd);

  if (/ping -n 1 -w 800/i.test(cmd)) {
    if (cmd.includes('150.200.11.25') || cmd.includes('8.8.8.8')) {
      return callback(null, 'Reply from 150.200.11.25: bytes=32 time=4ms TTL=128', '');
    }
    return callback(new Error('Request timed out'), 'Request timed out.', '');
  }
  if (/powershell/i.test(cmd)) {
    return callback(null, 'RAM:42.5\nCPU:18\nBAT:88|AC:True\nDISK:C:45.2GB_free/238GB', '');
  }
  return callback(null, 'OK', '');
});

async function runTests() {
  let passed = 0;
  const check = (name, fn) => fn().then(() => {
    passed++;
    console.log(`PASS: ${name}`);
  });

  // Alias check
  assert.strictEqual(systemPower, system_admin, 'systemPower alias must point to system_admin');

  // 1. system_state: lock & empty_recycle_bin (immediate)
  await check('system_state lock', async () => {
    const res = await system_admin.execute({ action: 'system_state', mode: 'lock' });
    assert.strictEqual(res.success, true);
    assert.ok(executedCommands.some((c) => c.includes('LockWorkStation')));
  });

  await check('system_state empty_recycle_bin', async () => {
    const res = await system_admin.execute({ action: 'system_state', mode: 'empty_recycle_bin' });
    assert.strictEqual(res.success, true);
    assert.ok(executedCommands.some((c) => c.includes('Shell.Application') && c.includes('0x0a')));
  });

  await check('system_state without mode returns MISSING_PARAM', async () => {
    const res = await system_admin.execute({ action: 'system_state' });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.error, 'MISSING_PARAM');
  });

  await check('system_stats without metric returns MISSING_PARAM', async () => {
    const res = await system_admin.execute({ action: 'system_stats' });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.error, 'MISSING_PARAM');
  });

  // 1b. system_state: sleep/restart/shutdown HITL confirmation
  for (const mode of ['sleep', 'restart', 'shutdown']) {
    await check(`system_state ${mode} requires HITL confirmation`, async () => {
      const res = await system_admin.execute({ action: 'system_state', mode });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.requiresConfirmation, true);
      assert.strictEqual(res.state, 'awaiting_confirmation');
      assert.strictEqual(res.pendingAction?.toolName, 'system_admin');
      assert.strictEqual(res.pendingAction?.realAction, mode);
    });
  }

  await check('system_state restart executes when serverConfirmed=true', async () => {
    const res = await system_admin.execute({ action: 'system_state', mode: 'restart' }, { serverConfirmed: true });
    assert.strictEqual(res.success, true);
    assert.ok(executedCommands.some((c) => c.includes('shutdown /r /t 0')));
  });

  // 2. system_stats (instant Node.js os/fs)
  await check('system_stats ram', async () => {
    const res = await system_admin.execute({ action: 'system_stats', metric: 'ram' });
    assert.strictEqual(res.success, true);
    assert.ok(Number(res.stats.RAM) >= 0 && Number(res.stats.RAM) <= 100);
  });

  await check('system_stats disk', async () => {
    const res = await system_admin.execute({ action: 'system_stats', metric: 'disk' });
    assert.strictEqual(res.success, true);
    assert.ok(res.stats.DISK.includes('C:'));
  });

  await check('system_stats all (instant RAM + DISK)', async () => {
    const res = await system_admin.execute({ action: 'system_stats', metric: 'all' });
    assert.strictEqual(res.success, true);
    assert.ok(res.stats.RAM !== undefined);
    assert.ok(res.stats.DISK && res.stats.DISK.includes('C:'));
  });

  // 3. network_check: shorthand 11.25 -> 150.200.11.25
  await check('expandHostTarget 11.25 -> 150.200.11.25', async () => {
    const expanded = expandHostTarget('11.25', '150.200.');
    assert.strictEqual(expanded.host, '150.200.11.25');
  });

  await check('network_check target 11.25', async () => {
    const res = await system_admin.execute({ action: 'network_check', target: '11.25' });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.target, '150.200.11.25');
    assert.strictEqual(res.online, true);
  });

  await check('network_check category servers', async () => {
    const res = await system_admin.execute({ action: 'network_check', category: 'servers' });
    assert.strictEqual(res.success, true);
    assert.ok(res.summary && Array.isArray(res.summary.servers));
  });

  await check('network_check default (internet + local IP + flushdns)', async () => {
    const res = await system_admin.execute({ action: 'network_check' });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.internetOnline, true);
    assert.ok(executedCommands.some((c) => c.includes('ipconfig /flushdns')));
  });

  // 4. open_task_manager
  await check('open_task_manager', async () => {
    const res = await system_admin.execute({ action: 'open_task_manager' });
    assert.strictEqual(res.success, true);
    assert.ok(executedCommands.some((c) => c.includes('taskmgr.exe')));
  });

  // 5. Verify-After-Act: empty_recycle_bin fails when items remain (> 0)
  await check('empty_recycle_bin fails when REMAINING > 0', async () => {
    setExecForTests((cmd, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      callback(null, 'REMAINING:3\n', '');
    });
    const res = await system_admin.execute({ action: 'system_state', mode: 'empty_recycle_bin' });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.verified, false);
    assert.strictEqual(res.remainingCount, 3);
  });

  // 6. force_close_app: protected processes (explorer / الاكسبلورر)
  await check('force_close_app blocks explorer and الاكسبلورر', async () => {
    const r1 = await system_admin.execute({ action: 'force_close_app', appName: 'explorer' });
    assert.strictEqual(r1.success, false);
    assert.ok(r1.error === 'PROTECTED_PROCESS' || r1.error?.code === 'PROTECTED_PROCESS' || r1.error?.reason === 'PROTECTED_PROCESS');

    const r2 = await system_admin.execute({ action: 'force_close_app', appName: 'الاكسبلورر' });
    assert.strictEqual(r2.success, false);
    assert.ok(r2.error === 'PROTECTED_PROCESS' || r2.error?.code === 'PROTECTED_PROCESS' || r2.error?.reason === 'PROTECTED_PROCESS');
  });

  // 7. force_close_app: resolves vnc -> tvnserver.exe via tasklist and verifies removal
  await check('force_close_app resolves vnc to tvnserver.exe and verifies', async () => {
    let killed = false;
    setExecForTests((cmd, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      if (cmd.includes('tasklist')) {
        const out = killed ? '"svchost.exe","100","Services","0","10,000 K"\n' : '"tvnserver.exe","1234","Console","1","20,000 K"\n';
        callback(null, out, '');
        return;
      }
      if (cmd.includes('taskkill') && cmd.includes('tvnserver.exe')) {
        killed = true;
        callback(null, 'SUCCESS: The process "tvnserver.exe" has been terminated.\n', '');
        return;
      }
      callback(new Error('Unexpected command: ' + cmd), '', '');
    });
    const res = await system_admin.execute({ action: 'force_close_app', appName: 'vnc' });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.verified, true);
    assert.strictEqual(res.appName, 'tvnserver.exe');
  });

  // 5. force_close_app + protection against node.exe
  await check('force_close_app blocks node.exe', async () => {
    const res = await system_admin.execute({ action: 'force_close_app', appName: 'node.exe' });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.state, 'blocked');
    assert.strictEqual(res.error?.code, 'PROTECTED_PROCESS');
  });

  await check('force_close_app closes notepad', async () => {
    let killed = false;
    setExecForTests((cmd, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      executedCommands.push(cmd);
      if (cmd.includes('tasklist')) {
        callback(null, killed ? '"svchost.exe","100","Services","0","10,000 K"\n' : '"notepad.exe","2222","Console","1","10,000 K"\n', '');
        return;
      }
      if (cmd.includes('taskkill') && cmd.includes('notepad.exe')) {
        killed = true;
        callback(null, 'SUCCESS', '');
        return;
      }
      callback(null, '', '');
    });
    const res = await system_admin.execute({ action: 'force_close_app', appName: 'notepad' });
    assert.strictEqual(res.success, true);
    assert.ok(executedCommands.some((c) => c.includes('taskkill /F /IM "notepad.exe"')));
  });

  // 6. Zero-Token Fast-Path system_admin tests
  const fastPathCases = [
    {
      input: 'ممكن تفضي سله المهملات',
      expected: { tool: 'system_admin', args: { action: 'system_state', mode: 'empty_recycle_bin' }, requiresConfirmation: false },
    },
    {
      input: 'قفل الشاشة (Lock)',
      expected: { tool: 'system_admin', args: { action: 'system_state', mode: 'lock' }, requiresConfirmation: false },
    },
    {
      input: 'مساحه بارتشن سي',
      expected: { tool: 'system_admin', args: { action: 'system_stats', metric: 'disk' }, requiresConfirmation: false },
    },
    {
      input: 'مساحة بارتيشن C',
      expected: { tool: 'system_admin', args: { action: 'system_stats', metric: 'disk' }, requiresConfirmation: false },
    },
    {
      input: 'الرامات كام',
      expected: { tool: 'system_admin', args: { action: 'system_stats', metric: 'ram' }, requiresConfirmation: false },
    },
    {
      input: 'البطارية كام',
      expected: { tool: 'system_admin', args: { action: 'system_stats', metric: 'battery' }, requiresConfirmation: false },
    },
    {
      input: 'افتح التاسك مانجر',
      expected: { tool: 'system_admin', args: { action: 'open_task_manager' }, requiresConfirmation: false },
    },
    {
      input: 'خلي الجهاز يعمل سليب',
      expected: { tool: 'system_admin', args: { action: 'system_state', mode: 'sleep' }, requiresConfirmation: true, pendingMode: 'sleep' },
    },
    {
      input: 'اعمل ريستارت',
      expected: { tool: 'system_admin', args: { action: 'system_state', mode: 'restart' }, requiresConfirmation: true, pendingMode: 'restart' },
    },
    {
      input: 'اتشيك على 11.25',
      expected: { tool: 'system_admin', args: { action: 'network_check', target: '11.25' }, requiresConfirmation: false },
    },
    {
      input: 'شوف كل الآيبيهات',
      expected: { tool: 'system_admin', args: { action: 'network_check', target: 'all' }, requiresConfirmation: false },
    },
    {
      input: 'اختبر النت',
      expected: { tool: 'system_admin', args: { action: 'network_check' }, requiresConfirmation: false },
    },
  ];

  for (const tc of fastPathCases) {
    await check(`fastPath: "${tc.input}"`, async () => {
      const m = matchZeroTokenFastPath(tc.input);
      assert.ok(m, `Expected fastPath match for "${tc.input}"`);
      assert.strictEqual(m.tool, tc.expected.tool);
      assert.deepStrictEqual(m.args, tc.expected.args);
      assert.strictEqual(Boolean(m.requiresConfirmation), tc.expected.requiresConfirmation);
      if (tc.expected.pendingMode) {
        assert.strictEqual(m.pendingAction?.toolName, 'system_admin');
        assert.strictEqual(m.pendingAction?.realAction, tc.expected.pendingMode);
      }
    });
  }

  resetExecForTests();
  console.log(`\nALL_TESTS_PASSED: ${passed} tests`);
}

runTests().catch((err) => {
  resetExecForTests();
  console.error('TEST_FAILED:', err);
  process.exit(1);
});
