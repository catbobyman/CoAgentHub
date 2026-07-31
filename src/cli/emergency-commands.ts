import type { Command } from 'commander';
import { CoagentError, EXIT_OK } from '../shared/errors.js';
import {
  parseEmergencyTarget,
  type EmergencyStopSummary,
} from '../kernel/emergency/service.js';
import type { ApiClient } from './api-client.js';
import type { DaemonState } from '../kernel/daemon-state.js';
import { printResult, runCommand, type OutputOptions } from './output.js';
import { addScriptOptions, resolveAutoStart, scriptOptions } from './options.js';

export interface EmergencyCommandContext {
  connect: (
    out: OutputOptions,
    autoStart: boolean,
  ) => Promise<{ client: ApiClient; state: DaemonState }>;
}

function renderEmergencySummary(summary: EmergencyStopSummary): string {
  const target =
    summary.target.type === 'all'
      ? '全部活动任务与 Agent'
      : `${summary.target.type}:${summary.target.ref}`;
  const lines = [
    `应急停止已执行：${target}`,
    `  已暂停任务 ${summary.counts.pausedTasks} 个`,
    `  已停止 Agent ${summary.counts.stoppedAgents} 个`,
  ];
  if (summary.pausedTaskIds.length > 0) {
    lines.push(`  任务 ${summary.pausedTaskIds.join(', ')}`);
  }
  if (summary.stoppedAgentIds.length > 0) {
    lines.push(`  Agent ${summary.stoppedAgentIds.join(', ')}`);
  }
  return lines.join('\n');
}

/** 注册人类急停入口；权限与范围解析的最终判据仍在内核 EmergencyService。 */
export function registerEmergencyCommand(
  program: Command,
  context: EmergencyCommandContext,
): void {
  addScriptOptions(program.command('emergency-stop'))
    .description('立即暂停范围内的活动任务并停止对应 Agent 进程')
    .argument('[目标]', 'task:<id> / project:<id或名称> / team:<名称> / agent:<id或名称>')
    .option('--all', '覆盖全部活动任务与 Agent；必须同时给 --yes')
    .option('--yes', '确认 --all 的大范围操作')
    .option('--reason <理由>', '记录急停原因')
    .action(async (target: string | undefined, _options, command: Command) => {
      const out = scriptOptions(command);
      await runCommand(out, async () => {
        const opts = command.optsWithGlobals();
        const all = opts.all === true;
        const confirmed = opts.yes === true;

        if ((target === undefined) === !all) {
          throw new CoagentError(
            'invalid_request',
            '目标与 --all 必须且只能给一个；例如 emergency-stop task:<id>，或 emergency-stop --all --yes。',
          );
        }
        if (all && !confirmed) {
          throw new CoagentError(
            'invalid_request',
            'emergency-stop --all 会停止全部活动 Agent，必须显式同时给 --yes。',
          );
        }
        if (!all && confirmed) {
          throw new CoagentError(
            'invalid_request',
            '--yes 只用于确认 emergency-stop --all；单目标急停不需要它。',
          );
        }

        if (target !== undefined) parseEmergencyTarget(target);
        const reason = opts.reason === undefined ? undefined : String(opts.reason).trim();
        if (reason !== undefined && reason.length === 0) {
          throw new CoagentError('invalid_request', '--reason 不能是空字符串。');
        }

        const { client } = await context.connect(out, resolveAutoStart(command));
        const summary = await client.post<EmergencyStopSummary>('/api/emergency-stop', {
          ...(all ? { all: true } : { target }),
          ...(reason === undefined ? {} : { reason }),
        });
        printResult(summary, () => renderEmergencySummary(summary), out);
        return EXIT_OK;
      });
    });
}
