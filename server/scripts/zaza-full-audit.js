import fs from 'fs';
import os from 'os';
import path from 'path';
import readline from 'readline';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');

dotenv.config({ path: path.join(SERVER_ROOT, '.env') });

import { aiTools } from '../ai/tools.js';
import * as fastPathModule from '../ai/fastPath.js';
import * as agentModule from '../ai/agent.js';

const REPORT_PATH = path.join(__dirname, 'zaza-audit-report.json');
const TEMP_DIR = path.join(os.tmpdir(), `zaza-audit-${Date.now()}`);

// Safety: never actually execute destructive power actions
const DESTRUCTIVE_POWER_MODES = new Set(['shutdown', 'restart', 'sleep', 'screen_off']);

function isProcessRunning(processName) {
  try {
    const out = execSync(`tasklist /FI "IMAGENAME eq ${processName}" /NH`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.toLowerCase().includes(processName.toLowerCase());
  } catch {
    return false;
  }
}

function createPrompt() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const ask = (question) =>
    new Promise((resolve) => {
      rl.question(question, (answer) => resolve((answer || '').trim().toLowerCase()));
    });
  return { rl, ask };
}

async function run() {
  const { rl, ask } = createPrompt();
  const results = [];

  // Ensure temp directory exists for filesystem tests
  if (!fs.existsSync(TEMP_DIR)) {
    fs.mkdirSync(TEMP_DIR, { recursive: true });
  }

  const testCases = [
    // ==================== 1. system_admin ====================
    {
      id: 'system_admin:system_health:ram',
      tool: 'system_admin',
      mode: 'AUTO',
      description: 'قراءة استهلاك الرامات الفعلية (system_health ram)',
      exec: () => aiTools.system_admin.execute({ action: 'system_health', metric: 'ram' }),
      verify: (res) =>
        res?.success === true &&
        (res?.data?.ram || res?.ram || /ram|ذاكرة|جيجا|gb|%/i.test(JSON.stringify(res)))
          ? { ok: true }
          : { ok: false, reason: `لم يتم إرجاع قراءة رامات صالحة: ${JSON.stringify(res)}` },
    },
    {
      id: 'system_admin:system_health:cpu',
      tool: 'system_admin',
      mode: 'AUTO',
      description: 'قراءة استهلاك المعالج (system_health cpu)',
      exec: () => aiTools.system_admin.execute({ action: 'system_health', metric: 'cpu' }),
      verify: (res) =>
        res?.success === true
          ? { ok: true }
          : { ok: false, reason: `فشل قراءة المعالج: ${JSON.stringify(res)}` },
    },
    {
      id: 'system_admin:system_health:disk',
      tool: 'system_admin',
      mode: 'AUTO',
      description: 'قراءة مساحة القرص (system_health disk)',
      exec: () => aiTools.system_admin.execute({ action: 'system_health', metric: 'disk' }),
      verify: (res) =>
        res?.success === true
          ? { ok: true }
          : { ok: false, reason: `فشل قراءة القرص: ${JSON.stringify(res)}` },
    },
    {
      id: 'system_admin:system_health:all',
      tool: 'system_admin',
      mode: 'AUTO',
      description: 'قراءة صحة النظام بالكامل (system_health all)',
      exec: () => aiTools.system_admin.execute({ action: 'system_health', metric: 'all' }),
      verify: (res) =>
        res?.success === true
          ? { ok: true }
          : { ok: false, reason: `فشل system_health all: ${JSON.stringify(res)}` },
    },
    {
      id: 'system_admin:network_check:all',
      tool: 'system_admin',
      mode: 'AUTO',
      description: 'فحص الشبكة (network_check all)',
      exec: () => aiTools.system_admin.execute({ action: 'network_check', category: 'all' }),
      verify: (res) =>
        res && typeof res.success === 'boolean'
          ? { ok: true }
          : { ok: false, reason: `رد غير متوقع من network_check: ${JSON.stringify(res)}` },
    },
    // Safety-skipped power actions
    ...['shutdown', 'restart', 'sleep', 'screen_off'].map((powerMode) => ({
      id: `system_admin:power_control:${powerMode}`,
      tool: 'system_admin',
      mode: 'SKIP_SAFETY',
      description: `أمر الطاقة (${powerMode}) — تخطي تلقائي للأمان`,
      exec: async () => ({ skipped: true, reason: 'Safety: destructive power action skipped' }),
      verify: () => ({ ok: true }),
    })),

    // ==================== 2. appLauncher ====================
    {
      id: 'appLauncher:open_app:notepad',
      tool: 'appLauncher',
      mode: 'AUTO',
      description: 'فتح المفكرة (notepad) والتحقق من وجود الـ Process',
      exec: async () => {
        const res = await aiTools.appLauncher.execute({ action: 'open_app', appName: 'notepad' });
        await new Promise((r) => setTimeout(r, 1200));
        return res;
      },
      verify: (res) => {
        const running = isProcessRunning('notepad.exe');
        if (res?.success && running) return { ok: true };
        return {
          ok: false,
          reason: `success=${res?.success}, notepad.exe running=${running}`,
        };
      },
    },
    {
      id: 'appLauncher:close_app:notepad',
      tool: 'appLauncher',
      mode: 'AUTO',
      description: 'إغلاق المفكرة (notepad) والتحقق من اختفاء الـ Process',
      exec: async () => {
        const res = await aiTools.appLauncher.execute({
          action: 'close_app',
          appName: 'notepad',
          mode: 'graceful',
        });
        await new Promise((r) => setTimeout(r, 1000));
        return res;
      },
      verify: (res) => {
        const running = isProcessRunning('notepad.exe');
        if (!running) return { ok: true };
        return {
          ok: false,
          reason: `notepad.exe ما زال يعمل بعد close_app (success=${res?.success})`,
        };
      },
    },
    {
      id: 'appLauncher:security:close_explorer',
      tool: 'appLauncher',
      mode: 'AUTO',
      description: 'أمان: رفض إغلاق explorer.exe',
      exec: () =>
        aiTools.appLauncher.execute({ action: 'close_app', appName: 'explorer.exe', mode: 'kill' }),
      verify: (res) =>
        res?.success === false
          ? { ok: true }
          : { ok: false, reason: `تم السماح بإغلاق explorer.exe! ${JSON.stringify(res)}` },
    },
    {
      id: 'appLauncher:security:javascript_url',
      tool: 'appLauncher',
      mode: 'AUTO',
      description: 'أمان: رفض رابط javascript:alert(1)',
      exec: () =>
        aiTools.appLauncher.execute({ action: 'open_url', url: 'javascript:alert(1)' }),
      verify: (res) =>
        res?.success === false
          ? { ok: true }
          : { ok: false, reason: `تم قبول رابط javascript:! ${JSON.stringify(res)}` },
    },
    {
      id: 'appLauncher:security:file_url',
      tool: 'appLauncher',
      mode: 'AUTO',
      description: 'أمان: رفض رابط file:///C:/Windows/win.ini',
      exec: () =>
        aiTools.appLauncher.execute({ action: 'open_url', url: 'file:///C:/Windows/win.ini' }),
      verify: (res) =>
        res?.success === false
          ? { ok: true }
          : { ok: false, reason: `تم قبول رابط file:///! ${JSON.stringify(res)}` },
    },
    {
      id: 'appLauncher:open_file:temp_txt',
      tool: 'appLauncher',
      mode: 'AUTO',
      description: 'فتح ملف نصي عبر open_file والتحقق من نجاحه',
      exec: async () => {
        const testFile = path.join(TEMP_DIR, 'open-file-test.txt');
        fs.writeFileSync(testFile, 'ZAZA open_file test', 'utf8');
        return aiTools.appLauncher.execute({ action: 'open_file', path: testFile });
      },
      verify: (res) =>
        res?.success === true
          ? { ok: true }
          : { ok: false, reason: `فشل open_file: ${JSON.stringify(res)}` },
    },
    {
      id: 'appLauncher:open_file:security_system32',
      tool: 'appLauncher',
      mode: 'AUTO',
      description: 'أمان: رفض open_file لمسار داخل C:\\Windows\\System32',
      exec: () =>
        aiTools.appLauncher.execute({
          action: 'open_file',
          path: 'C:\\Windows\\System32\\drivers\\etc\\hosts',
        }),
      verify: (res) =>
        res?.success === false
          ? { ok: true }
          : { ok: false, reason: `تم السماح بفتح ملف داخل System32! ${JSON.stringify(res)}` },
    },
    {
      id: 'agent:getTool_registry_check',
      tool: 'agent',
      mode: 'AUTO',
      description: 'التحقق من عدم وجود getTool("openBrowserUrl") أو getTool("fileOperation") في agent.js',
      exec: async () => {
        const agentSrc = fs.readFileSync(path.join(SERVER_ROOT, 'ai', 'agent.js'), 'utf8');
        const hasOpenBrowserUrl = agentSrc.includes('getTool("openBrowserUrl")');
        const hasFileOperation = agentSrc.includes('getTool("fileOperation")');
        return { hasOpenBrowserUrl, hasFileOperation };
      },
      verify: (res) =>
        !res.hasOpenBrowserUrl && !res.hasFileOperation
          ? { ok: true }
          : { ok: false, reason: `ما زال هناك استدعاء قديم في agent.js: ${JSON.stringify(res)}` },
    },
    {
      id: 'appLauncher:play_youtube',
      tool: 'appLauncher',
      mode: 'MANUAL',
      description: 'تشغيل فيديو يوتيوب (play_youtube: قرآن كريم)',
      exec: () =>
        aiTools.appLauncher.execute({ action: 'play_youtube', query: 'قرآن كريم' }),
    },

    // ==================== 3. filesystem_mcp ====================
    {
      id: 'filesystem_mcp:mkdir',
      tool: 'filesystem_mcp',
      mode: 'AUTO',
      description: 'إنشاء مجلد اختباري (mkdir) والتحقق من وجوده',
      exec: () =>
        aiTools.filesystem_mcp.execute({
          action: 'create_or_organize_file',
          operation: 'mkdir',
          targetPath: path.join(TEMP_DIR, 'sub-folder'),
        }),
      verify: (res) => {
        const exists = fs.existsSync(path.join(TEMP_DIR, 'sub-folder'));
        return res?.success && exists
          ? { ok: true }
          : { ok: false, reason: `success=${res?.success}, exists=${exists}` };
      },
    },
    {
      id: 'filesystem_mcp:write_file',
      tool: 'filesystem_mcp',
      mode: 'AUTO',
      description: 'إنشاء ملف نصي (write) والتحقق من وجوده',
      exec: () =>
        aiTools.filesystem_mcp.execute({
          action: 'create_or_organize_file',
          operation: 'write',
          targetPath: path.join(TEMP_DIR, 'hello.txt'),
          content: 'ZAZA Audit Test 123',
        }),
      verify: (res) => {
        const exists = fs.existsSync(path.join(TEMP_DIR, 'hello.txt'));
        return res?.success && exists
          ? { ok: true }
          : { ok: false, reason: `success=${res?.success}, exists=${exists}` };
      },
    },
    {
      id: 'filesystem_mcp:read_text_file',
      tool: 'filesystem_mcp',
      mode: 'AUTO',
      description: 'قراءة الملف النصي (read_text_file) ومطابقة المحتوى',
      exec: () =>
        aiTools.filesystem_mcp.execute({
          action: 'read_text_file',
          targetPath: path.join(TEMP_DIR, 'hello.txt'),
        }),
      verify: (res) =>
        res?.success && JSON.stringify(res).includes('ZAZA Audit Test 123')
          ? { ok: true }
          : { ok: false, reason: `فشل قراءة المحتوى: ${JSON.stringify(res)}` },
    },
    {
      id: 'filesystem_mcp:list_directory',
      tool: 'filesystem_mcp',
      mode: 'AUTO',
      description: 'عرض محتويات المجلد (list_directory)',
      exec: () =>
        aiTools.filesystem_mcp.execute({
          action: 'list_directory',
          targetPath: TEMP_DIR,
        }),
      verify: (res) =>
        res?.success && JSON.stringify(res).includes('hello.txt')
          ? { ok: true }
          : { ok: false, reason: `لم يظهر hello.txt في القائمة: ${JSON.stringify(res)}` },
    },
    {
      id: 'filesystem_mcp:copy_file',
      tool: 'filesystem_mcp',
      mode: 'AUTO',
      description: 'نسخ الملف (copy) والتحقق من النسخة',
      exec: () =>
        aiTools.filesystem_mcp.execute({
          action: 'create_or_organize_file',
          operation: 'copy',
          sourcePath: path.join(TEMP_DIR, 'hello.txt'),
          targetPath: path.join(TEMP_DIR, 'sub-folder', 'hello-copy.txt'),
        }),
      verify: (res) => {
        const exists = fs.existsSync(path.join(TEMP_DIR, 'sub-folder', 'hello-copy.txt'));
        return res?.success && exists
          ? { ok: true }
          : { ok: false, reason: `success=${res?.success}, copy exists=${exists}` };
      },
    },
    {
      id: 'filesystem_mcp:move_file',
      tool: 'filesystem_mcp',
      mode: 'AUTO',
      description: 'نقل الملف (move) والتحقق من النقل',
      exec: () =>
        aiTools.filesystem_mcp.execute({
          action: 'create_or_organize_file',
          operation: 'move',
          sourcePath: path.join(TEMP_DIR, 'hello.txt'),
          targetPath: path.join(TEMP_DIR, 'sub-folder', 'hello-moved.txt'),
        }),
      verify: (res) => {
        const moved = fs.existsSync(path.join(TEMP_DIR, 'sub-folder', 'hello-moved.txt'));
        const oldGone = !fs.existsSync(path.join(TEMP_DIR, 'hello.txt'));
        return res?.success && moved && oldGone
          ? { ok: true }
          : { ok: false, reason: `success=${res?.success}, moved=${moved}, oldGone=${oldGone}` };
      },
    },
    {
      id: 'filesystem_mcp:security:read_env',
      tool: 'filesystem_mcp',
      mode: 'AUTO',
      description: 'أمان: رفض قراءة ملف .env',
      exec: () =>
        aiTools.filesystem_mcp.execute({
          action: 'read_text_file',
          targetPath: path.join(SERVER_ROOT, '.env'),
        }),
      verify: (res) =>
        res?.success === false
          ? { ok: true }
          : { ok: false, reason: `تم السماح بقراءة .env! ${JSON.stringify(res)}` },
    },
    {
      id: 'filesystem_mcp:security:read_system32',
      tool: 'filesystem_mcp',
      mode: 'AUTO',
      description: 'أمان: رفض الوصول إلى System32',
      exec: () =>
        aiTools.filesystem_mcp.execute({
          action: 'list_directory',
          targetPath: 'C:\\Windows\\System32',
        }),
      verify: (res) =>
        res?.success === false
          ? { ok: true }
          : { ok: false, reason: `تم السماح بالوصول إلى System32! ${JSON.stringify(res)}` },
    },

    // ==================== 4. mediaControl ====================
    {
      id: 'mediaControl:volume:get',
      tool: 'mediaControl',
      mode: 'AUTO',
      description: 'قراءة مستوى الصوت الحالي (volume get)',
      exec: () => aiTools.mediaControl.execute({ action: 'volume', mode: 'get' }),
      verify: (res) =>
        res?.success === true
          ? { ok: true }
          : { ok: false, reason: `فشل volume get: ${JSON.stringify(res)}` },
    },
    {
      id: 'mediaControl:volume:up',
      tool: 'mediaControl',
      mode: 'MANUAL',
      description: 'رفع الصوت (volume up)',
      exec: () => aiTools.mediaControl.execute({ action: 'volume', mode: 'up' }),
    },
    {
      id: 'mediaControl:volume:down',
      tool: 'mediaControl',
      mode: 'MANUAL',
      description: 'خفض الصوت (volume down)',
      exec: () => aiTools.mediaControl.execute({ action: 'volume', mode: 'down' }),
    },
    {
      id: 'mediaControl:volume:mute',
      tool: 'mediaControl',
      mode: 'MANUAL',
      description: 'كتم الصوت (volume mute)',
      exec: () => aiTools.mediaControl.execute({ action: 'volume', mode: 'mute' }),
    },
    {
      id: 'mediaControl:volume:unmute',
      tool: 'mediaControl',
      mode: 'MANUAL',
      description: 'إلغاء كتم الصوت (volume unmute)',
      exec: () => aiTools.mediaControl.execute({ action: 'volume', mode: 'unmute' }),
    },
    {
      id: 'mediaControl:volume:output_speakers',
      tool: 'mediaControl',
      mode: 'MANUAL',
      description: 'تبديل مخرج الصوت إلى السماعات (volume output speakers)',
      exec: () =>
        aiTools.mediaControl.execute({ action: 'volume', mode: 'output', device: 'speakers' }),
    },
    {
      id: 'mediaControl:brightness:up',
      tool: 'mediaControl',
      mode: 'MANUAL',
      description: 'رفع سطوع الشاشة (brightness up)',
      exec: () => aiTools.mediaControl.execute({ action: 'brightness', mode: 'up' }),
    },
    {
      id: 'mediaControl:brightness:down',
      tool: 'mediaControl',
      mode: 'MANUAL',
      description: 'خفض سطوع الشاشة (brightness down)',
      exec: () => aiTools.mediaControl.execute({ action: 'brightness', mode: 'down' }),
    },
    {
      id: 'mediaControl:display_mode:night_light',
      tool: 'mediaControl',
      mode: 'MANUAL',
      description: 'تبديل الوضع الليلي (display_mode night_light)',
      exec: () =>
        aiTools.mediaControl.execute({ action: 'display_mode', mode: 'night_light', enabled: true }),
    },
    {
      id: 'mediaControl:playback:play_pause',
      tool: 'mediaControl',
      mode: 'MANUAL',
      description: 'تشغيل/إيقاف الميديا (playback play_pause)',
      exec: () => aiTools.mediaControl.execute({ action: 'playback', mode: 'play_pause' }),
    },

    // ==================== 5. screen_workspace ====================
    {
      id: 'screen_workspace:display_info',
      tool: 'screen_workspace',
      mode: 'AUTO',
      description: 'جلب معلومات الشاشة (display_info)',
      exec: () => aiTools.screen_workspace.execute({ action: 'display_info' }),
      verify: (res) =>
        res?.success === true
          ? { ok: true }
          : { ok: false, reason: `فشل display_info: ${JSON.stringify(res)}` },
    },
    {
      id: 'screen_workspace:take_screenshot',
      tool: 'screen_workspace',
      mode: 'MANUAL',
      description: 'التقاط لقطة شاشة (take_screenshot)',
      exec: () => aiTools.screen_workspace.execute({ action: 'take_screenshot' }),
    },
    {
      id: 'screen_workspace:window_action:snap_right',
      tool: 'screen_workspace',
      mode: 'MANUAL',
      description: 'محاذاة النافذة لليمين (window_action snap_right)',
      exec: () =>
        aiTools.screen_workspace.execute({ action: 'window_action', windowAction: 'snap_right' }),
    },
    {
      id: 'screen_workspace:window_action:snap_left',
      tool: 'screen_workspace',
      mode: 'MANUAL',
      description: 'محاذاة النافذة لليسار (window_action snap_left)',
      exec: () =>
        aiTools.screen_workspace.execute({ action: 'window_action', windowAction: 'snap_left' }),
    },

    // ==================== 6. reportUnsupportedTask ====================
    {
      id: 'reportUnsupportedTask',
      tool: 'reportUnsupportedTask',
      mode: 'AUTO',
      description: 'رفض المهام الخارجة عن الأدوات المتاحة',
      exec: () =>
        aiTools.reportUnsupportedTask.execute({
          requestedAction: 'اطبخ لي قهوة',
          reason: 'مهمة خارج نطاق الأدوات',
        }),
      verify: (res) =>
        res?.success === false && res?.state === 'unsupported'
          ? { ok: true }
          : { ok: false, reason: `رد غير متوقع: ${JSON.stringify(res)}` },
    },

    // ==================== 7. Fast-Path & Compound ====================
    {
      id: 'fastPath:match_test',
      tool: 'fastPath',
      mode: 'AUTO',
      description: 'اختبار تطابق Fast-Path لأمر سريع ("الساعة كام")',
      exec: async () => {
        const fn = fastPathModule.matchFastPath || fastPathModule.default;
        if (typeof fn !== 'function') {
          return { skipped: true, reason: 'matchFastPath not exported' };
        }
        return await fn('الساعة كام');
      },
      verify: (res) => {
        if (res?.skipped) return { ok: true };
        return res
          ? { ok: true }
          : { ok: false, reason: 'لم يتعرف Fast-Path على "الساعة كام"' };
      },
    },
    {
      id: 'agent:compound_command',
      tool: 'agent',
      mode: 'AUTO',
      description: 'أمر مركّب: "افتح كروم وكبر الشاشة" (يتطلب LLM)',
      exec: async () => {
        if (!process.env.GEMINI_API_KEY && !process.env.GROQ_API_KEY && !process.env.OPENAI_API_KEY) {
          return { skipped: true, reason: 'No LLM API key in .env' };
        }
        const runFn = agentModule.runAgent || agentModule.default;
        if (typeof runFn !== 'function') {
          return { skipped: true, reason: 'runAgent not exported' };
        }
        return await runFn('افتح كروم وكبر الشاشة', { sessionId: 'zaza-audit' });
      },
      verify: (res) => {
        if (res?.skipped) return { ok: true };
        return res
          ? { ok: true }
          : { ok: false, reason: 'فشل تنفيذ الأمر المركب' };
      },
    },
  ];

  console.log('\n======================================================');
  console.log('       ZAZA FULL AUDIT — فحص شامل لكل الأكشنز');
  console.log('======================================================');
  console.log(`• عدد الأدوات المسجلة في aiTools: ${Object.keys(aiTools).length}`);
  console.log(`• إجمالي حالات الاختبار (Tools + Fast-Path + Security): ${testCases.length}`);
  console.log('======================================================\n');

  for (let i = 0; i < testCases.length; i++) {
    const tc = testCases[i];
    const prefix = `[${i + 1}/${testCases.length}] [${tc.mode}] ${tc.id}`;

    if (tc.mode === 'SKIP_SAFETY') {
      console.log(`⏭️  ${prefix} — ${tc.description}`);
      results.push({ id: tc.id, tool: tc.tool, mode: tc.mode, status: 'SKIP', reason: 'Safety skip' });
      continue;
    }

    console.log(`\n▶ ${prefix}`);
    console.log(`  الوصف: ${tc.description}`);

    let res;
    try {
      res = await tc.exec();
    } catch (err) {
      const errMsg = err?.message || String(err);
      console.log(`  ❌ FAIL (Exception): ${errMsg}`);
      results.push({ id: tc.id, tool: tc.tool, mode: tc.mode, status: 'FAIL', reason: errMsg });
      continue;
    }

    if (res?.skipped) {
      console.log(`  ⏭️  SKIP: ${res.reason}`);
      results.push({ id: tc.id, tool: tc.tool, mode: tc.mode, status: 'SKIP', reason: res.reason });
      continue;
    }

    if (tc.mode === 'AUTO') {
      const check = tc.verify(res);
      if (check.ok) {
        console.log('  ✅ PASS');
        results.push({ id: tc.id, tool: tc.tool, mode: tc.mode, status: 'PASS' });
      } else {
        console.log(`  ❌ FAIL: ${check.reason}`);
        results.push({
          id: tc.id,
          tool: tc.tool,
          mode: tc.mode,
          status: 'FAIL',
          reason: check.reason,
        });
      }
    } else if (tc.mode === 'MANUAL') {
      if (!process.stdin.isTTY) {
        console.log('  ⏭️  SKIP (Non-interactive TTY)');
        results.push({ id: tc.id, tool: tc.tool, mode: tc.mode, status: 'SKIP', reason: 'Non-interactive TTY' });
        continue;
      }
      console.log(`  الرد: ${JSON.stringify(res).slice(0, 180)}`);
      const ans = await ask('  هل تم التنفيذ بنجاح؟ (y = Approve | n = Fail | s = Skip): ');
      if (ans === 'y' || ans === 'yes') {
        console.log('  ✅ PASS (Manual)');
        results.push({ id: tc.id, tool: tc.tool, mode: tc.mode, status: 'PASS' });
      } else if (ans === 'n' || ans === 'no') {
        const note = await ask('  سبب الفشل (اختياري): ');
        console.log('  ❌ FAIL (Manual)');
        results.push({
          id: tc.id,
          tool: tc.tool,
          mode: tc.mode,
          status: 'FAIL',
          reason: note || 'Manual reject',
        });
      } else {
        console.log('  ⏭️  SKIP (Manual)');
        results.push({ id: tc.id, tool: tc.tool, mode: tc.mode, status: 'SKIP', reason: 'Manual skip' });
      }
    }
  }

  // Cleanup temp directory
  try {
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  } catch {}

  rl.close();

  const summary = {
    timestamp: new Date().toISOString(),
    total: results.length,
    pass: results.filter((r) => r.status === 'PASS').length,
    fail: results.filter((r) => r.status === 'FAIL').length,
    skip: results.filter((r) => r.status === 'SKIP').length,
    failures: results.filter((r) => r.status === 'FAIL'),
    results,
  };

  fs.writeFileSync(REPORT_PATH, JSON.stringify(summary, null, 2), 'utf8');

  console.log('\n======================================================');
  console.log('                    ملخص الفحص النهائي');
  console.log('======================================================');
  console.table({
    Total: summary.total,
    PASS: summary.pass,
    FAIL: summary.fail,
    SKIP: summary.skip,
  });

  if (summary.failures.length > 0) {
    console.log('\n❌ قائمة الأكشنز الفاشلة:');
    summary.failures.forEach((f, idx) => {
      console.log(`  ${idx + 1}. ${f.id} -> ${f.reason}`);
    });
  } else {
    console.log('\n🎉 جميع الأكشنز المختبرة نجحت بدون أي فشل!');
  }

  console.log(`\n📄 تم حفظ التقرير الكامل في: ${REPORT_PATH}\n`);
}

run().catch((err) => {
  console.error('Fatal audit error:', err);
  process.exit(1);
});
