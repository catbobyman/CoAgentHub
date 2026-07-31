#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const EXIT_LABELS = new Map([
  [1, '执行失败'],
  [2, '命令用法错误'],
  [3, '目标不存在'],
  [4, '当前状态冲突'],
  [5, '审批被拒'],
  [6, '等待超时'],
  [7, '运行前置条件未满足'],
  [8, '厂商额度已冻结'],
]);

function usage(message) {
  if (message) process.stderr.write(`${message}\n`);
  process.stderr.write(
    '用法：node examples/unattended-do.mjs <诉求> [coagent do 的其他参数]\n',
  );
  process.exitCode = 2;
}

const [request, ...forwarded] = process.argv.slice(2);
if (!request || request.trim() === '') {
  usage('缺少要交给团队的诉求。');
} else if (
  forwarded.includes('--json') ||
  forwarded.includes('--jsonl') ||
  forwarded.includes('--wait') ||
  forwarded.includes('--no-wait') ||
  forwarded.includes('--detach')
) {
  usage('演示脚本固定使用 --wait --json，请不要重复或覆盖等待/输出模式。');
} else {
  const configuredExecutable = process.env.COAGENT_DEMO_CLI;
  // 默认直接让当前 Node 执行发布包里的 JS 入口。Windows 的 `.cmd` 不能在
  // shell:false 下交给 CreateProcess；开 shell 又会把用户诉求重新拼成命令串。
  // JS 入口既跨平台，也保留 spawnSync 的参数数组边界。
  const executable = configuredExecutable ?? process.execPath;
  const defaultCliEntry =
    process.env.COAGENT_DEMO_CLI_ENTRY ??
    fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));

  let prefixArgs = [];
  try {
    const raw = process.env.COAGENT_DEMO_CLI_ARGS;
    const configuredArgs = raw === undefined ? [] : JSON.parse(raw);
    if (
      !Array.isArray(configuredArgs) ||
      configuredArgs.some((item) => typeof item !== 'string')
    ) {
      throw new TypeError('必须是字符串数组');
    }
    prefixArgs =
      configuredExecutable === undefined
        ? [defaultCliEntry, ...configuredArgs]
        : configuredArgs;
  } catch (error) {
    process.stderr.write(
      `COAGENT_DEMO_CLI_ARGS 必须是 JSON 字符串数组：${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
    process.exitCode = 2;
    prefixArgs = null;
  }

  if (prefixArgs !== null) {
    const invocation = [
      ...prefixArgs,
      'do',
      request,
      '--wait',
      '--json',
      ...forwarded,
    ];
    const child = spawnSync(executable, invocation, {
      encoding: 'utf8',
      env: process.env,
      shell: false,
    });

    if (child.error) {
      process.stderr.write(`无法启动 coagent CLI：${child.error.message}\n`);
      process.exitCode = 7;
    } else {
      if (child.stderr) process.stderr.write(child.stderr);
      const exitCode = child.status ?? 1;
      if (exitCode === 0) {
        try {
          const result = JSON.parse(child.stdout);
          process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
        } catch {
          process.stderr.write('coagent 成功退出，但 stdout 不是合法 JSON；脚本拒绝猜测结果。\n');
          process.exitCode = 1;
        }
      } else {
        const label = EXIT_LABELS.get(exitCode) ?? `未知失败（退出码 ${exitCode}）`;
        process.stderr.write(`${label}。\n`);
        process.exitCode = exitCode;
      }
    }
  }
}
