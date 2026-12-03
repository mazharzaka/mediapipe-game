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
    command: z.string().min(1).describe('أمر التيرمنال المراد تنفيذه (مثل: dir, node -v, git status, npm run dev, netstat -ano)'),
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
  inputSchema: z.discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('list').describe('عرض قائمة العمليات الجارية'),
      processName: z.string().min(1).optional().describe('اسم البرنامج لتصفية القائمة مثل node.exe (اختياري)'),
    }),
    z.strictObject({
      action: z.literal('find_port').describe('معرفة العملية التي تستخدم بورت معين'),
      port: z.number().int().min(1).max(65535).describe('رقم المنفذ (البورت) الصحيح من 1 إلى 65535 (مثل: 3000, 5173)'),
    }),
    z.strictObject({
      action: z.literal('kill').describe('إنهاء عملية أو برنامج قيد التشغيل (يتطلب تأكيد المستخدم)'),
      pid: z.number().int().positive().optional().describe('معرف العملية (PID) لإنهائها بدقة'),
      processName: z.string().min(1).optional().describe('اسم البرنامج مثل node.exe أو Code.exe لإنهائه'),
    }),
  ]),
  execute: async ({ action, port, processName, pid }, { serverConfirmed = false } = {}) => {
    if (action === 'find_port') {
      if (!port) {
        return buildToolResult({
          success: false,
          verified: false,
          state: 'invalid_input',
          error: {
            code: 'MISSING_PORT',
            reason: 'يجب تحديد رقم البورت (port) للبحث عنه.',
            recoveryHint: 'مرّر رقم بورت صحيحاً بين 1 و 65535.',
          },
          message: 'يجب تحديد رقم البورت للبحث عنه.',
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
