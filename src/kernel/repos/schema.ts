import { z } from 'zod';

/**
 * `~/.coagenthub/repos.yaml` 的**严格** schema（07 号票；设计文档 07 §五结论 2）。
 *
 * 纪律与团队 repos.yaml 同款（一律 strictObject、未知键报错、理由见 teams/schema.ts
 * 顶部），但**形态故意不同**：这里的 `path` 必填——Workspace 注册表存在的全部理由
 * 就是 name → 路径；团队那份的 `path` 才可选（07 §五结论 3）。两份 schema 不同形，
 * 所以不共享同一条 zod 定义；共享的是校验入口（teams/schema.ts 的 validateYamlDoc，
 * 判据一份）与 YAML 子集解析器（teams/yaml.ts）。
 */

const workspaceRepoSchema = z.strictObject({
  name: z.string().min(1).max(120),
  path: z.string().min(1).max(4096),
  description: z.string().max(2000).nullish(),
});

export const workspaceReposYamlSchema = z.strictObject({
  repos: z.array(workspaceRepoSchema).max(200).optional(),
});

export type WorkspaceReposYamlDoc = z.infer<typeof workspaceReposYamlSchema>;
