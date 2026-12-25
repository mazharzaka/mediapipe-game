import { tool } from 'ai';
import { z } from 'zod';
import { buildToolResult } from './utils/windowsShell.js';
import { system_admin, systemPower } from './tools/systemPowerTool.js';
import { mediaControl } from './tools/mediaControlTool.js';
import { appLauncher } from './tools/appLauncherTool.js';
import { screen_workspace, screenWorkspace } from './tools/screenWorkspaceTool.js';
import { filesystem_mcp, filesystemMcp } from './tools/filesystemTool.js';

export const reportUnsupportedTask = tool({
  description: 'استدعِها للطلبات الخارجة عن الأدوات المتاحة (سؤال عام أو برمجة).',
  inputSchema: z.object({
    requestedAction: z.string().describe('الطلب'),
    reason: z.string().describe('السبب'),
  }),
  execute: async ({ requestedAction, reason }) => {
    return buildToolResult({
      success: false,
      verified: false,
      state: 'unsupported',
      requestedAction,
      error: { code: 'UNSUPPORTED_TASK', reason: reason || `الطلب "${requestedAction}" خارج الصناديق المتاحة حالياً.` },
      message: `مقدرش أنفذ "${requestedAction}" لأن مفيش أداة متاحة ليه.`,
    });
  },
});

export const aiTools = {
  system_admin,
  mediaControl,
  appLauncher,
  screen_workspace,
  filesystem_mcp,
  reportUnsupportedTask,
};

export { system_admin, systemPower, mediaControl, appLauncher, screen_workspace, screenWorkspace, filesystem_mcp, filesystemMcp };
