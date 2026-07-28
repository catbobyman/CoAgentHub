import { CoagentError } from '../../shared/errors.js';
import { createClaudeCodeAdapter } from './claude-code/adapter.js';
import type { CliAdapter, VendorId } from './types.js';

/**
 * per-CLI 适配器注册表。
 *
 * 这是三家 CLI 的唯一装配点：上层（监督者、调度器）只按 vendor 取适配器，
 * 永远不 import 任何一家的具体实现——**监督者、事件映射、REST、CLI 都不必改**。
 *
 * 12/14 号票接入 Codex/Kimi 时要碰的地方，一共这几处（就这些，没有别的）：
 *   1. `adapters/<厂商>/adapter.ts` + `normalize.ts`：本家实现；
 *   2. 本文件：登记进 adapters 表，并接上它自己的配置项；
 *   3. `shared/config.ts` 的 `AgentsConfig.vendors`：加一份该厂商的 VendorCliConfig；
 *   4. `kernel/daemon.ts`：把上面那份配置传进 createAdapterRegistry。
 * （`api/schemas.ts` 的 vendorSchema 已经把三家都列上了，不用再动。）
 *
 * 未登记的厂商一律显式报错——静默回退到 Claude Code 会让用户以为自己在跑
 * Codex Worker，实际上在烧 Claude 的额度。
 */
export interface AdapterRegistryOptions {
  /** 适配器的临时文件（提示词、MCP 配置）落地目录 */
  scratchDir: string;
  claudeCode?: {
    command?: string;
    commandArgs?: string[];
    settingSources?: string;
    env?: NodeJS.ProcessEnv;
  };
  onLog?: (message: string) => void;
}

export interface AdapterRegistry {
  /** 取适配器；未登记/未实现的厂商抛 invalid_request。 */
  get(vendor: VendorId): CliAdapter;
  /** 已实现的厂商列表（GUI/CLI 展示"能选哪家"用）。 */
  vendors(): VendorId[];
}

export function createAdapterRegistry(options: AdapterRegistryOptions): AdapterRegistry {
  const adapters = new Map<VendorId, CliAdapter>();

  adapters.set(
    'claude-code',
    createClaudeCodeAdapter({
      scratchDir: options.scratchDir,
      ...(options.claudeCode?.command !== undefined ? { command: options.claudeCode.command } : {}),
      ...(options.claudeCode?.commandArgs !== undefined
        ? { commandArgs: options.claudeCode.commandArgs }
        : {}),
      ...(options.claudeCode?.settingSources !== undefined
        ? { settingSources: options.claudeCode.settingSources }
        : {}),
      ...(options.claudeCode?.env !== undefined ? { env: options.claudeCode.env } : {}),
      ...(options.onLog !== undefined ? { onLog: options.onLog } : {}),
    }),
  );

  // 12 号票在此登记 codex，14 号票在此登记 kimi。

  return {
    get(vendor: VendorId): CliAdapter {
      const adapter = adapters.get(vendor);
      if (adapter === undefined) {
        throw new CoagentError(
          'invalid_request',
          `暂不支持 CLI 厂商 "${vendor}"。当前可用：${[...adapters.keys()].join(' / ')}。`,
          { details: { vendor, available: [...adapters.keys()] } },
        );
      }
      return adapter;
    },
    vendors: () => [...adapters.keys()],
  };
}
