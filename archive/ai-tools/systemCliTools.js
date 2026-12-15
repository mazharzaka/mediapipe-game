import { tool } from 'ai';
import { z } from 'zod';
import { spawn, exec, execFile } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import { buildToolResult } from '../utils/windowsShell.js';

const APP_PROCESS_IMAGES = {
  'VS Code': ['code.exe'],
  Antigravity: ['antigravity.exe', 'antigravity ide.exe'],
  Chrome: ['chrome.exe'],
  Terminal: ['windowsterminal.exe', 'cmd.exe'],
  Calculator: ['calculatorapp.exe', 'calc.exe'],
  Explorer: ['explorer.exe'],
  Notepad: ['notepad.exe'],
};

/**
 * Verify via Windows `tasklist` whether any of the expected process image names is currently running.
 */
function verifyProcessInTasklist(expectedImages = []) {
  return new Promise((resolve) => {
    execFile('tasklist', ['/FO', 'CSV', '/NH'], { timeout: 4000 }, (err, stdout) => {
      if (err || !stdout) {
        resolve({ verified: false, matchedProcess: null });
        return;
      }
      const lowerOut = stdout.toLowerCase();
      for (const img of expectedImages) {
        if (lowerOut.includes(`"${img.toLowerCase()}"`)) {
          resolve({ verified: true, matchedProcess: img });
          return;
        }
      }
      resolve({ verified: false, matchedProcess: null });
    });
  });
}

/**
 * Intelligent Windows application resolver.
 * Searches PATH, %LOCALAPPDATA%\Programs, and Program Files.
 */
export function resolveAppExecutable(appName) {
  const norm = (appName || '').trim().toLowerCase();
  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

  if (norm.includes('code') || norm.includes('vscode')) {
    const candidates = [
      path.join(localApp, 'Programs', 'Microsoft VS Code', 'Code.exe'),
      path.join(localApp, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
      path.join(progFiles, 'Microsoft VS Code', 'Code.exe'),
      'code.cmd',
      'code',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return 'code';
  }

  if (norm.includes('antigravity') || norm.includes('agy')) {
    const candidates = [
      path.join(localApp, 'Programs', 'Antigravity', 'Antigravity.exe'),
      path.join(localApp, 'Programs', 'Antigravity IDE', 'Antigravity IDE.exe'),
      path.join(localApp, 'Programs', 'antigravity', 'bin', 'agy.cmd'),
      path.join(progFiles, 'Antigravity', 'Antigravity.exe'),
      'agy',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return 'agy';
  }

  if (norm.includes('chrome')) {
    const candidates = [
      path.join(progFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(progFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      'chrome',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return 'chrome';
  }

  if (norm.includes('terminal') || norm.includes('wt') || norm.includes('cmd')) {
    const wtPath = path.join(localApp, 'Microsoft', 'WindowsApps', 'wt.exe');
    if (fs.existsSync(wtPath)) return wtPath;
    return 'cmd.exe';
  }

  if (norm.includes('calc')) return 'calc.exe';
  if (norm.includes('notepad')) return 'notepad.exe';
  if (norm.includes('explorer')) return 'explorer.exe';

  return appName;
}

/**
 * AI Tool: Open Windows applications with tasklist Ground-Truth verification
 */
export const openApplication = tool({
  description:
    'فتح برامج وتطبيقات ويندوز الحقيقية (VS Code, Antigravity, Chrome, Terminal, Calculator, Explorer, Notepad) مع دعم تمرير مسار مجلد أو ملف اختياري، والتحقق من تشغيل العملية عبر tasklist. أمثلة: "افتح في اس كود" (app: "VS Code"), "افتح الحاسبة" (app: "Calculator"), "open terminal" (app: "Terminal").',
  inputSchema: z.object({
    app: z
      .enum(['VS Code', 'Antigravity', 'Chrome', 'Terminal', 'Calculator', 'Explorer', 'Notepad'])
      .describe('اسم البرنامج المراد فتحه (VS Code | Antigravity | Chrome | Terminal | Calculator | Explorer | Notepad)'),
    path: z
      .string()
      .optional()
      .describe('مسار مجلد المشروع أو الملف المراد فتحه في التطبيق (اختياري)'),
  }),
  execute: async ({ app, path: targetPath }) => {
    const exe = resolveAppExecutable(app);
    let effectivePath = targetPath ? targetPath.trim() : null;

    if (effectivePath && !path.isAbsolute(effectivePath)) {
      effectivePath = path.resolve(process.cwd(), effectivePath);
    }

    try {
      const args = [];
      if (effectivePath && fs.existsSync(effectivePath)) {
        args.push(effectivePath);
      }

      console.log(`[Tool:openApplication] Spawning ${app} (${exe}) with args:`, args);

      const child = spawn(exe, args, {
        detached: true,
        shell: true,
        stdio: 'ignore',
      });
      child.unref();

      // Wait briefly for Windows process registration, then verify via tasklist
      await new Promise((r) => setTimeout(r, 600));
      const expectedImages = APP_PROCESS_IMAGES[app] || [path.basename(exe)];
      const taskCheck = await verifyProcessInTasklist(expectedImages);

      if (!taskCheck.verified) {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'unverified',
          action: 'open_application',
          details: { app, executable: exe, path: effectivePath },
          app,
          executable: exe,
          path: effectivePath,
          error: {
            code: 'PROCESS_NOT_VERIFIED',
            reason: `تم محاولة تشغيل ${app} لكن لم يتم رصد العملية في tasklist.`,
            recoveryHint: `تأكد من تثبيت ${app} على الجهاز أو مرّر المسار الصحيح.`,
          },
          message: `حاولت أفتح ${app} بس ملقتش العملية شغالة في النظام.`,
        });
      }

      const detailsText = effectivePath ? ` مع المسار: ${effectivePath}` : '';
      return buildToolResult({
        success: true,
        verified: true,
        state: 'running',
        action: 'open_application',
        details: { app, executable: exe, path: effectivePath, matchedProcess: taskCheck.matchedProcess },
        app,
        executable: exe,
        path: effectivePath,
        message: `تم تشغيل تطبيق ${app} بنجاح${detailsText}.`,
      });
    } catch (err) {
      console.error(`[Tool:openApplication Error]:`, err.message);
      return buildToolResult({
        success: false,
        verified: false,
        state: 'failed',
        action: 'open_application',
        details: { app, path: effectivePath },
        app,
        error: {
          code: 'APP_LAUNCH_FAILED',
          reason: `فشل فتح تطبيق ${app}: ${err.message}`,
          recoveryHint: `تأكد من وجود برنامج ${app} على النظام.`,
        },
        message: `فشل فتح تطبيق ${app}: ${err.message}`,
      });
    }
  },
});

/**
 * AI Tool: Run CLI and Terminal commands with intelligent clipping and background protection
 */
export const runTerminalCommand = tool({
  description:
    'تنفيذ أوامر التيرمنال والـ CLI في مجلد محدد مع مهلة 15 ثانية، واسترجاع مخرجات stdout و stderr بدقة لتحليلها واكتشاف الأخطاء. للأوامر المستمرة مثل npm run dev يفتحها في نافذة مستقلة.',
  inputSchema: z.object({
    command: z.string().describe('أمر التيرمنال المراد تنفيذه (مثل: dir, node -v, git status, npm run dev, netstat -ano)'),
    cwd: z.string().optional().describe('مجلد العمل المطلوب لتنفيذه فيه (افتراضياً مجلد المشروع الحالي)'),
    isLongRunning: z
      .boolean()
      .optional()
      .describe('ضع true إذا كان الأمر يستمر في العمل مثل dev server أو مراقب ملفات'),
  }),
  execute: async ({ command, cwd, isLongRunning }, { serverConfirmed = false } = {}) => {
    const trimmedCommand = (command || '').trim();
    if (!trimmedCommand) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'invalid_input',
        exitCode: 1,
        stdout: '',
        stderr: 'لم يتم تمرير أي أمر للتنفيذ.',
        error: {
          code: 'EMPTY_COMMAND',
          reason: 'لم يتم تمرير أي أمر للتنفيذ.',
          recoveryHint: 'أدخل أمر تيرمنال صالحاً.',
        },
        message: 'لم يتم تمرير أي أمر للتنفيذ.',
      });
    }

    const lowerCmd = trimmedCommand.toLowerCase();
    const destructivePatterns = [
      /\bshutdown\b/,
      /\bdel\b/,
      /\brd\s+\/s\b/,
      /\brmdir\b/,
      /\bformat\b/,
      /\btaskkill\b/,
      /\breg\s+delete\b/,
      /\bremove-item\b/,
      /\bdiskpart\b/,
    ];
    const isDestructive = destructivePatterns.some((rx) => rx.test(lowerCmd));
    if (isDestructive && serverConfirmed !== true) {
      console.warn(`[systemCliTools:runTerminalCommand] Blocked unconfirmed destructive command: ${trimmedCommand}`);
      const actionId = crypto.randomUUID();
      return buildToolResult({
        success: false,
        verified: false,
        state: 'awaiting_confirmation',
        status: 'awaiting_confirmation',
        requiresConfirmation: true,
        action: 'terminal_command',
        pendingAction: {
          id: actionId,
          toolName: 'runTerminalCommand',
          realAction: 'terminal_command',
          action: 'terminal_command',
          args: { command: trimmedCommand, cwd, isLongRunning },
          title: `تأكيد تنفيذ أمر خطير في التيرمنال`,
          reason: `الأمر "${trimmedCommand}" قد يحذف ملفات أو يوقف النظام/العمليات ويتطلب تأكيدك الصريح.`,
        },
        error: {
          code: 'CONFIRMATION_REQUIRED',
          reason: `الأمر "${trimmedCommand}" حساس ويتطلب موافقة المستخدم.`,
          recoveryHint: 'اضغط على زر الموافقة في الواجهة للمتابعة.',
        },
        message: `تم حجب تنفيذ الأمر "${trimmedCommand}" لأنه يحتوي على عملية حساسة ويتطلب تأكيدك الصريح أولاً.`,
      });
    }

    const effectiveCwd = cwd
      ? path.resolve(cwd)
      : (fs.existsSync('d:\\projects\\mediapipe-game') ? 'd:\\projects\\mediapipe-game' : process.cwd());

    const isPersistent =
      isLongRunning ||
      /(?:npm\s+(?:run\s+)?(?:dev|start|watch)|vite|nodemon|next\s+dev)/i.test(trimmedCommand);

    if (isPersistent) {
      try {
        console.log(`[systemCliTools:runTerminalCommand] Launching persistent command: "${trimmedCommand}" in "${effectiveCwd}"`);
        const child = spawn('cmd.exe', ['/c', 'start', 'cmd.exe', '/k', `cd /d "${effectiveCwd}" && ${trimmedCommand}`], {
          detached: true,
          shell: true,
          stdio: 'ignore',
        });
        child.unref();

        return buildToolResult({
          success: true,
          verified: true,
          state: 'running_background',
          exitCode: 0,
          isBackground: true,
          stdout: `تم تشغيل الأمر "${trimmedCommand}" في نافذة Terminal مستقلة في الخلفية داخل المجلد "${effectiveCwd}".`,
          stderr: '',
          message: `تم تشغيل "${trimmedCommand}" في نافذة مستقلة.`,
        });
      } catch (err) {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'failed',
          exitCode: 1,
          stdout: '',
          stderr: `تعذر تشغيل نافذة التيرمنال المستقلة: ${err.message}`,
          error: {
            code: 'PERSISTENT_CMD_FAILED',
            reason: err.message,
            recoveryHint: 'تأكد من صحة مسار المجلد وأعد المحاولة.',
          },
          message: `تعذر تشغيل نافذة التيرمنال المستقلة: ${err.message}`,
        });
      }
    }

    return new Promise((resolve) => {
      exec(
        trimmedCommand,
        {
          cwd: effectiveCwd,
          timeout: 15000,
          maxBuffer: 2 * 1024 * 1024,
          shell: 'cmd.exe',
        },
        (error, stdout, stderr) => {
          const clipText = (txt) => {
            if (!txt) return '';
            const t = txt.trim();
            return t.length > 2000 ? '...(تم اقتصاص الجزء الأقدم)...\n' + t.slice(-2000) : t;
          };

          const outClean = clipText(stdout);
          const errClean = clipText(stderr);
          const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
          const ok = !error || exitCode === 0;

          resolve(
            buildToolResult({
              success: ok,
              verified: true,
              state: ok ? 'completed' : 'failed',
              exitCode,
              stdout: outClean,
              stderr: errClean,
              cwd: effectiveCwd,
              ...(ok
                ? {}
                : {
                    error: {
                      code: `EXIT_CODE_${exitCode}`,
                      reason: errClean || error?.message || 'فشل تنفيذ الأمر.',
                      recoveryHint: 'راجع مخرجات stderr وصحح الأمر.',
                    },
                  }),
            })
          );
        }
      );
    });
  },
});

/**
 * AI Tool: Inspect or terminate processes with discriminatedUnion Poka-Yoke schema
 */
export const listOrKillProcess = tool({
  description:
    'فحص العمليات الجارية على النظام أو معرفة ما يعمل على بورت معين أو إغلاق تطبيق/عملية: list لعرض العمليات (مع processName اختياري)، find_port لمعرفة ما يعمل على بورت محدد (يتطلب port من 1 إلى 65535)، kill لإنهاء عملية عبر pid أو processName (يتطلب تأكيد المستخدم).',
  inputSchema: z.object({
    action: z
      .enum(['list', 'find_port', 'kill'])
      .describe('نوع الإجراء: list لعرض العمليات، find_port لمعرفة ما يعمل على بورت معين، kill لإغلاق عملية'),
    port: z
      .number()
      .optional()
      .describe('رقم المنفذ (البورت) الصحيح من 1 إلى 65535 (مطلوب عند find_port، مثل: 3000, 5173)'),
    processName: z
      .string()
      .optional()
      .describe('اسم البرنامج مثل node.exe أو Code.exe للبحث أو الإغلاق'),
    pid: z
      .number()
      .optional()
      .describe('معرف العملية (PID) لإنهائها بدقة عند اختيار kill'),
  }),
  execute: async ({ action, port, processName, pid }, { serverConfirmed = false } = {}) => {
    if (action === 'find_port') {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'invalid_input',
          error: {
            code: 'INVALID_PORT',
            reason: 'يجب تحديد رقم بورت صحيح بين 1 و 65535.',
            recoveryHint: 'مرّر رقم بورت صحيحاً بين 1 و 65535.',
          },
          message: 'يجب تحديد رقم البورت الصحيح للبحث عنه.',
        });
      }
      return new Promise((resolve) => {
        exec(`netstat -ano | findstr :${port}`, { shell: 'cmd.exe', timeout: 5000 }, (err, stdout) => {
          if (err || !stdout.trim()) {
            resolve(
              buildToolResult({
                success: true,
                verified: true,
                state: 'completed',
                port,
                found: false,
                message: `لا توجد أي عملية تستمع حالياً على المنفذ (Port ${port}).`,
              })
            );
            return;
          }
          const lines = stdout.trim().split('\n').map((l) => l.trim()).slice(0, 10);
          resolve(
            buildToolResult({
              success: true,
              verified: true,
              state: 'completed',
              port,
              found: true,
              rawOutput: lines.join('\n'),
              message: `تم العثور على العمليات التالية على المنفذ ${port}:\n${lines.join('\n')}`,
            })
          );
        });
      });
    }

    if (action === 'kill') {
      const targetDesc = pid ? `PID ${pid}` : processName || 'عملية غير محددة';
      if (serverConfirmed !== true) {
        console.warn(`[systemCliTools:listOrKillProcess] Blocked unconfirmed process kill: ${targetDesc}`);
        const actionId = crypto.randomUUID();
        return buildToolResult({
          success: false,
          verified: false,
          state: 'awaiting_confirmation',
          status: 'awaiting_confirmation',
          requiresConfirmation: true,
          action: 'kill',
          target: targetDesc,
          pendingAction: {
            id: actionId,
            toolName: 'listOrKillProcess',
            realAction: 'kill',
            action: 'kill',
            args: { action, ...(pid !== undefined ? { pid } : {}), ...(processName ? { processName } : {}) },
            title: `تأكيد إنهاء العملية: ${targetDesc}`,
            reason: `إنهاء العملية (${targetDesc}) بالإجبار قد يؤدي لفقدان بيانات غير محفوظة`,
          },
          error: {
            code: 'CONFIRMATION_REQUIRED',
            reason: `إنهاء العملية (${targetDesc}) يتطلب تأكيدك الصريح أولاً.`,
            recoveryHint: 'اضغط على زر الموافقة في الواجهة للمتابعة.',
          },
          message: `إنهاء العملية (${targetDesc}) يتطلب تأكيدك الصريح أولاً.`,
        });
      }

      let killCmd = '';
      if (pid) {
        killCmd = `taskkill /PID ${pid} /F`;
      } else if (processName) {
        killCmd = `taskkill /IM "${processName}" /F`;
      } else {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'invalid_input',
          error: {
            code: 'MISSING_PROCESS_TARGET',
            reason: 'يجب تمرير معرف العملية (pid) أو اسم البرنامج (processName) لإنهائه.',
            recoveryHint: 'مرّر pid أو processName.',
          },
          message: 'يجب تمرير معرف العملية أو اسم البرنامج لإنهائه.',
        });
      }

      return new Promise((resolve) => {
        exec(killCmd, { shell: 'cmd.exe', timeout: 5000 }, (err, stdout, stderr) => {
          if (err) {
            resolve(
              buildToolResult({
                success: false,
                verified: false,
                state: 'failed',
                error: {
                  code: 'TASKKILL_FAILED',
                  reason: stderr.trim() || err.message,
                  recoveryHint: 'تأكد من أن العملية ما زالت تعمل وأن لديك الصلاحية لإنهائها.',
                },
                message: `فشل إنهاء العملية: ${stderr.trim() || err.message}`,
              })
            );
          } else {
            resolve(
              buildToolResult({
                success: true,
                verified: true,
                state: 'killed',
                message: `تم إنهاء العملية بنجاح (${pid ? `PID: ${pid}` : processName}).`,
                details: stdout.trim(),
              })
            );
          }
        });
      });
    }

    // Default: list processes
    return new Promise((resolve) => {
      const filter = processName ? ` | findstr /i "${processName}"` : '';
      exec(`tasklist /FO TABLE /NH${filter}`, { shell: 'cmd.exe', timeout: 7000 }, (err, stdout) => {
        if (err || !stdout.trim()) {
          resolve(
            buildToolResult({
              success: false,
              verified: false,
              state: 'failed',
              error: {
                code: 'TASKLIST_FAILED',
                reason: 'تعذر جلب قائمة العمليات الجارية.',
                recoveryHint: 'حاول مرة أخرى أو أزل الفلتر.',
              },
              message: 'تعذر جلب قائمة العمليات الجارية.',
            })
          );
          return;
        }
        const lines = stdout.trim().split('\n').map((l) => l.trim()).slice(0, 15);
        resolve(
          buildToolResult({
            success: true,
            verified: true,
            state: 'completed',
            count: lines.length,
            processes: lines.join('\n'),
          })
        );
      });
    });
  },
});

const APP_CLOSE_PROCESS_MAP = {
  calculator: ['CalculatorApp', 'Calculator', 'calc', 'win32calc'],
  calculatorapp: ['CalculatorApp', 'Calculator', 'calc', 'win32calc'],
  calc: ['CalculatorApp', 'Calculator', 'calc', 'win32calc'],
  حاسبه: ['CalculatorApp', 'Calculator', 'calc', 'win32calc'],
  الحاسبه: ['CalculatorApp', 'Calculator', 'calc', 'win32calc'],
  'اله حاسبه': ['CalculatorApp', 'Calculator', 'calc', 'win32calc'],
  'الاله الحاسبه': ['CalculatorApp', 'Calculator', 'calc', 'win32calc'],
  notepad: ['Notepad'],
  نوتباد: ['Notepad'],
  النوتباد: ['Notepad'],
  'نوت باد': ['Notepad'],
  'النوت باد': ['Notepad'],
  مفكره: ['Notepad'],
  المفكره: ['Notepad'],
  'vs code': ['Code'],
  vscode: ['Code'],
  code: ['Code'],
  'في اس كود': ['Code'],
  الكود: ['Code'],
  chrome: ['chrome'],
  'google chrome': ['chrome'],
  كروم: ['chrome'],
  'جوجل كروم': ['chrome'],
  edge: ['msedge'],
  msedge: ['msedge'],
  'microsoft edge': ['msedge'],
  ايدج: ['msedge'],
  firefox: ['firefox'],
  فايرفوكس: ['firefox'],
  brave: ['brave'],
  بريف: ['brave'],
  terminal: ['WindowsTerminal', 'cmd'],
  windowsterminal: ['WindowsTerminal', 'cmd'],
  wt: ['WindowsTerminal', 'cmd'],
  تيرمينال: ['WindowsTerminal', 'cmd'],
  التيرمينال: ['WindowsTerminal', 'cmd'],
  تيرمنال: ['WindowsTerminal', 'cmd'],
  'task manager': ['Taskmgr'],
  taskmgr: ['Taskmgr'],
  'تاسك مانجر': ['Taskmgr'],
  'التاسك مانجر': ['Taskmgr'],
  'مدير المهام': ['Taskmgr'],
  telegram: ['Telegram'],
  تيليجرام: ['Telegram'],
  التيليجرام: ['Telegram'],
  تلجرام: ['Telegram'],
  التلجرام: ['Telegram'],
  excel: ['EXCEL'],
  اكسيل: ['EXCEL'],
  الاكسيل: ['EXCEL'],
  word: ['WINWORD'],
  winword: ['WINWORD'],
  وورد: ['WINWORD'],
  الوورد: ['WINWORD'],
  powerpoint: ['POWERPNT'],
  powerpnt: ['POWERPNT'],
  باوربوينت: ['POWERPNT'],
  acrobat: ['Acrobat', 'AcroRd32'],
  'adobe reader': ['Acrobat', 'AcroRd32'],
  acrord32: ['Acrobat', 'AcroRd32'],
  اكروبات: ['Acrobat', 'AcroRd32'],
  magnifier: ['Magnify'],
  magnify: ['Magnify'],
  مكبر: ['Magnify'],
  المكبر: ['Magnify'],
};

const PROTECTED_HOST_PROCESSES = new Set([
  'explorer',
  'node',
  'antigravity',
  'antigravity ide',
  'svchost',
  'csrss',
  'wininit',
  'winlogon',
  'services',
  'lsass',
  'smss',
  'dwm',
  'system',
  'idle',
  'powershell',
  'pwsh',
  'conhost',
]);

function normalizeCloseAppKey(name) {
  return String(name || '')
    .replace(/[\u064B-\u065F\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/[ة]/g, 'ه')
    .replace(/\.exe$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function runEncodedPowerShell(psScript, timeoutMs = 6000) {
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { timeout: timeoutMs },
      (err, stdout, stderr) => {
        resolve({
          err,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || '').trim(),
        });
      }
    );
  });
}

/**
 * AI Tool: Close an active open file window or running Windows application (Win10 & Win11 compatible)
 */
export const closeTarget = tool({
  description:
    'إغلاق ملف مفتوح أو تطبيق نشط بالاسم (لأوامر اقفله أو خلاص خلصت أو يلا اقفل). يغلق نافذة الملف فقط دون إغلاق باقي المتصفح أو يغلق التطبيق عبر Stop-Process.',
  inputSchema: z.object({
    targetName: z
      .string()
      .describe('اسم الملف المفتوح (مثل carvan.pdf أو Book1.xlsx) أو اسم التطبيق (مثل Calculator أو Notepad)'),
    targetType: z
      .enum(['file', 'app'])
      .describe('نوع الهدف المراد إغلاقه: file لملف مفتوح، أو app لتطبيق'),
  }),
  execute: async ({ targetName, targetType }) => {
    const rawTarget = String(targetName || '').trim();
    if (!rawTarget) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'invalid_input',
        targetName: rawTarget,
        targetType,
        error: {
          code: 'EMPTY_CLOSE_TARGET',
          reason: 'لم يتم تحديد اسم الملف أو التطبيق المراد إغلاقه.',
          recoveryHint: 'مرّر اسم الملف أو التطبيق في targetName.',
        },
        message: 'مش واضح إيه اللي عايزني أقفله يا ريس',
      });
    }

    if (targetType === 'app') {
      const normKey = normalizeCloseAppKey(rawTarget);

      // Safe File Explorer folder-window close without killing the Windows desktop shell
      if (['explorer', 'file explorer', 'ملفات', 'الملفات'].includes(normKey)) {
        const explorerPs = [
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
          '$wins = @((New-Object -ComObject Shell.Application).Windows())',
          'if ($wins.Count -eq 0) { Write-Output "NOT_FOUND|0|"; exit 0 }',
          '$c = 0',
          'foreach ($w in $wins) { try { $w.Quit(); $c++ } catch {} }',
          'if ($c -gt 0) { Write-Output ("CLOSED|" + $c + "|Explorer") } else { Write-Output "NOT_FOUND|0|" }',
        ].join('\n');
        const { stdout } = await runEncodedPowerShell(explorerPs);
        const [status = '', countStr = '0'] = stdout.split('|');
        const closedCount = Number(countStr) || 0;
        if (status === 'CLOSED' && closedCount > 0) {
          return buildToolResult({
            success: true,
            verified: true,
            state: 'closed',
            targetName: rawTarget,
            targetType: 'app',
            closedCount,
            message: `تم إغلاق نوافذ مستكشف الملفات بنجاح.`,
          });
        }
        return buildToolResult({
          success: false,
          verified: false,
          state: 'not_running',
          targetName: rawTarget,
          targetType: 'app',
          closedCount: 0,
          error: {
            code: 'APP_NOT_RUNNING',
            reason: `لا توجد نافذة مفتوحة لمستكشف الملفات.`,
            recoveryHint: 'تأكد من وجود مجلد مفتوح حالياً.',
          },
          message: `التطبيق "${rawTarget}" مش مفتوح قدامي حالياً يا ريس`,
        });
      }

      const mappedNames = APP_CLOSE_PROCESS_MAP[normKey] || null;
      if (!mappedNames && PROTECTED_HOST_PROCESSES.has(normKey)) {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'protected',
          targetName: rawTarget,
          targetType: 'app',
          error: {
            code: 'PROTECTED_PROCESS',
            reason: `العملية "${rawTarget}" محمية ولا يمكن إغلاقها تلقائياً.`,
            recoveryHint: 'حدد اسم تطبيق مستخدم عادي لإغلاقه.',
          },
          message: `مقدرش أقفل "${rawTarget}" لأنه عملية أساسية شغالة حالياً يا ريس`,
        });
      }

      let appPs;
      if (mappedNames) {
        const psArray = mappedNames.map((n) => `'${n.replace(/'/g, "''")}'`).join(',');
        appPs = [
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
          `$procs = @(Get-Process -Name @(${psArray}) -ErrorAction SilentlyContinue)`,
          'if ($procs.Count -eq 0) { Write-Output "NOT_FOUND|0|"; exit 0 }',
          '$closed = 0',
          '$names = New-Object System.Collections.Generic.List[string]',
          'foreach ($p in $procs) {',
          '  try {',
          '    Stop-Process -Id $p.Id -Force -ErrorAction Stop',
          '    $closed++',
          '    if (-not $names.Contains($p.ProcessName)) { $names.Add($p.ProcessName) }',
          '  } catch {}',
          '}',
          'if ($closed -gt 0) { Write-Output ("CLOSED|" + $closed + "|" + ($names -join ",")) } else { Write-Output "FAILED|0|" }',
        ].join('\n');
      } else {
        const safeStem = path.basename(rawTarget).replace(/\.exe$/i, '').replace(/'/g, "''").trim();
        const protectedList = Array.from(PROTECTED_HOST_PROCESSES)
          .map((n) => `'${n}'`)
          .join(',');
        appPs = [
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
          `$stem = '${safeStem}'`,
          `$protected = @(${protectedList})`,
          '$procs = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {',
          '  ($protected -notcontains $_.ProcessName.ToLower()) -and',
          '  ($_.ProcessName -ieq $stem -or ($stem.Length -ge 3 -and $_.ProcessName -ilike "*$stem*"))',
          '})',
          'if ($procs.Count -eq 0) { Write-Output "NOT_FOUND|0|"; exit 0 }',
          '$closed = 0',
          '$names = New-Object System.Collections.Generic.List[string]',
          'foreach ($p in $procs) {',
          '  try {',
          '    Stop-Process -Id $p.Id -Force -ErrorAction Stop',
          '    $closed++',
          '    if (-not $names.Contains($p.ProcessName)) { $names.Add($p.ProcessName) }',
          '  } catch {}',
          '}',
          'if ($closed -gt 0) { Write-Output ("CLOSED|" + $closed + "|" + ($names -join ",")) } else { Write-Output "FAILED|0|" }',
        ].join('\n');
      }

      const { stdout, stderr } = await runEncodedPowerShell(appPs);
      const [status = '', countStr = '0', matchedProcs = ''] = stdout.split('|');
      const closedCount = Number(countStr) || 0;

      if (status === 'CLOSED' && closedCount > 0) {
        return buildToolResult({
          success: true,
          verified: true,
          state: 'closed',
          targetName: rawTarget,
          targetType: 'app',
          closedCount,
          closedProcesses: matchedProcs ? matchedProcs.split(',') : [],
          message: `تم إغلاق تطبيق "${rawTarget}" بنجاح.`,
        });
      }

      return buildToolResult({
        success: false,
        verified: false,
        state: 'not_running',
        targetName: rawTarget,
        targetType: 'app',
        closedCount: 0,
        error: {
          code: status === 'FAILED' ? 'APP_CLOSE_FAILED' : 'APP_NOT_RUNNING',
          reason: stderr || `لا توجد عملية مفتوحة مطابقة للتطبيق "${rawTarget}".`,
          recoveryHint: 'تأكد من أن التطبيق مفتوح حالياً على النظام.',
        },
        message: `البرنامج "${rawTarget}" مش مفتوح قدامي حالياً يا ريس`,
      });
    }

    // targetType === 'file': extract base name without extension and close ONLY windows matching MainWindowTitle
    const baseName = path.basename(rawTarget);
    const parsedName = path.parse(baseName);
    const baseStem = (parsedName.name || baseName).trim();

    if (!baseStem) {
      return buildToolResult({
        success: false,
        verified: false,
        state: 'invalid_input',
        targetName: rawTarget,
        targetType: 'file',
        error: {
          code: 'INVALID_FILE_NAME',
          reason: 'اسم الملف غير صالح.',
          recoveryHint: 'مرّر اسم ملف صالح لإغلاق نافذته.',
        },
        message: 'الملف مش مفتوح قدامي حالياً يا ريس',
      });
    }

    const escapedStem = baseStem.replace(/'/g, "''");
    const encodedUriStem = encodeURIComponent(baseStem).replace(/'/g, "''");

    const filePs = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Add-Type -TypeDefinition @"',
      'using System;',
      'using System.Text;',
      'using System.Runtime.InteropServices;',
      'public class ZazaFileWinCloser {',
      '  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
      '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
      '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
      '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);',
      '  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);',
      '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
      '  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);',
      '  public const uint WM_CLOSE = 0x0010;',
      '}',
      '"@',
      `$needle = '${escapedStem}'`,
      `$needleUri = '${encodedUriStem}'`,
      '$matched = New-Object System.Collections.Generic.List[string]',
      '$closedHandles = New-Object System.Collections.Generic.HashSet[long]',
      'Get-Process -ErrorAction SilentlyContinue | Where-Object {',
      '  $_.MainWindowHandle -ne 0 -and',
      '  $_.ProcessName -notin @("Antigravity", "Antigravity IDE") -and',
      '  $_.MainWindowTitle -and (',
      '    $_.MainWindowTitle.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or',
      '    $_.MainWindowTitle.IndexOf($needleUri, [System.StringComparison]::OrdinalIgnoreCase) -ge 0',
      '  )',
      '} | ForEach-Object {',
      '  $hVal = $_.MainWindowHandle.ToInt64()',
      '  if ($closedHandles.Add($hVal)) {',
      '    $ok = $_.CloseMainWindow()',
      '    if (-not $ok) {',
      '      [ZazaFileWinCloser]::PostMessage($_.MainWindowHandle, [ZazaFileWinCloser]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null',
      '    }',
      '    $matched.Add("$($_.ProcessName):$($_.MainWindowTitle)")',
      '  }',
      '}',
      '$cb = [ZazaFileWinCloser+EnumWindowsProc]{',
      '  param([IntPtr]$hWnd, [IntPtr]$lParam)',
      '  if (-not [ZazaFileWinCloser]::IsWindowVisible($hWnd)) { return $true }',
      '  $len = [ZazaFileWinCloser]::GetWindowTextLength($hWnd)',
      '  if ($len -le 0) { return $true }',
      '  $sb = New-Object System.Text.StringBuilder ($len + 1)',
      '  [ZazaFileWinCloser]::GetWindowText($hWnd, $sb, $sb.Capacity) | Out-Null',
      '  $title = $sb.ToString()',
      '  if (',
      '    $title.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or',
      '    $title.IndexOf($needleUri, [System.StringComparison]::OrdinalIgnoreCase) -ge 0',
      '  ) {',
      '    $hVal = $hWnd.ToInt64()',
      '    if (-not $closedHandles.Contains($hVal)) {',
      '      $procId = [uint32]0',
      '      [ZazaFileWinCloser]::GetWindowThreadProcessId($hWnd, [ref]$procId) | Out-Null',
      '      $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue',
      '      $pName = if ($proc) { $proc.ProcessName } else { "Window" }',
      '      if ($pName -notin @("Antigravity", "Antigravity IDE")) {',
      '        $closedHandles.Add($hVal) | Out-Null',
      '        [ZazaFileWinCloser]::PostMessage($hWnd, [ZazaFileWinCloser]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null',
      '        $matched.Add("${pName}:${title}")',
      '      }',
      '    }',
      '  }',
      '  return $true',
      '}',
      '[ZazaFileWinCloser]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null',
      'if ($matched.Count -gt 0) {',
      '  Write-Output ("CLOSED|" + $matched.Count + "|" + ($matched -join ";;"))',
      '} else {',
      '  Write-Output "NOT_FOUND|0|"',
      '}',
    ].join('\n');

    const { stdout } = await runEncodedPowerShell(filePs);
    const [status = '', countStr = '0', windowsRaw = ''] = stdout.split('|');
    const closedCount = Number(countStr) || 0;

    if (status === 'CLOSED' && closedCount > 0) {
      return buildToolResult({
        success: true,
        verified: true,
        state: 'closed',
        targetName: rawTarget,
        targetType: 'file',
        baseStem,
        closedCount,
        closedWindows: windowsRaw ? windowsRaw.split(';;') : [],
        message: `تم إغلاق نافذة الملف "${baseName}" بنجاح.`,
      });
    }

    return buildToolResult({
      success: false,
      verified: false,
      state: 'not_open',
      targetName: rawTarget,
      targetType: 'file',
      baseStem,
      closedCount: 0,
      error: {
        code: 'FILE_WINDOW_NOT_OPEN',
        reason: `لم يتم العثور على أي نافذة مفتوحة تحتوي على "${baseStem}" في عنوانها.`,
        recoveryHint: 'تأكد من أن الملف مفتوح حالياً في نافذة على الشاشة.',
      },
      message: 'الملف مش مفتوح قدامي حالياً يا ريس',
    });
  },
});
