import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import type { RepoRegistryService } from '../repos/service.js';
import type { WorkspaceRepoView } from '../repos/types.js';
import { parseOrThrow } from './schemas.js';

/**
 * Workspace 仓库注册表的 REST 查询面（07 号票，设计 07 §十三.10：命令面克制）。
 *
 * **只有查询，没有写入**。注册/注销仓库的完整命令面属于 19 号票的 CLI 地盘；
 * 注册表是文件资产（`~/.coagenthub/repos.yaml`），文件是真相、手改即生效——
 * 这里每来一次请求就现读一次文件，不缓存。
 *
 * schema 定义在本文件而不是 schemas.ts，与 team-routes.ts 同款理由：把
 * api/server.ts 的改动压到一行挂载。纪律不变：strictObject，未知查询参数报错。
 */

export interface RepoRoutesOptions {
  repoService: RepoRegistryService;
  wrap: (handler: (req: Request, res: Response) => Promise<void> | void) => any;
}

const repoView = (repo: WorkspaceRepoView): Record<string, unknown> => ({
  name: repo.name,
  path: repo.path,
  description: repo.description,
  // 路径此刻存不存在——如实标注，不硬失败（模板拷到新机器时仓库多半还没克隆；
  // 建 worktree 时才是硬失败的地方，设计 07 §五结论 4）
  exists: repo.exists,
  // 空数组 = "已注册、暂无团队管辖"——合法中间态，不是数据缺失
  governedBy: repo.governedBy,
});

export function registerRepoRoutes(app: Express, options: RepoRoutesOptions): void {
  const { repoService, wrap } = options;

  app.get(
    '/api/repos',
    wrap(async (req: Request, res: Response) => {
      parseOrThrow(z.strictObject({}), req.query, '仓库查询');
      const { repos, brokenTeams } = repoService.list();
      // brokenTeams 与 repos 并列返回，不合并、不省略：repos.yaml 读坏的团队必须
      // 能被看见，否则症状是"我明明登记了管辖，repo list 里却没有"。
      res.json({ repos: repos.map(repoView), brokenTeams, count: repos.length });
    }),
  );

  app.get(
    '/api/repos/:name',
    wrap(async (req: Request, res: Response) => {
      parseOrThrow(z.strictObject({}), req.query, '仓库详情查询');
      res.json(repoView(repoService.show(String(req.params.name))));
    }),
  );
}
