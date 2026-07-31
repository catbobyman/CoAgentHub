import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { it } from 'node:test';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../../..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');

function help(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', CLI, ...args, '--help'],
      { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 30_000 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`${args.join(' ')} --help failed: ${stderr}`));
        else resolve(String(stdout));
      },
    );
  });
}

it('CLI 帮助完整列出 Kimi、project complete 与 space unfreeze', async () => {
  const [agentCreate, managerInit, project, space] = await Promise.all([
    help(['agent', 'create']),
    help(['manager', 'init']),
    help(['project']),
    help(['space']),
  ]);

  assert.match(agentCreate, /CLI 厂商：claude-code \/ codex \/ kimi/);
  assert.match(managerInit, /CLI 厂商：claude-code \/ codex \/ kimi/);
  assert.match(project, /项目的确定性控制平面（list \/ show \/ create \/ pause \/ resume \/ complete \/ archive）/);
  assert.match(space, /list \/ show \/ create \/ add \/ remove \/ freeze \/ unfreeze \/\s*reach/);
});
