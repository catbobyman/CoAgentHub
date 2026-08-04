/**
 * 28 号票三档 3C 纯逻辑层（gui/src/search/search-logic.ts）：全局搜索的匹配、
 * 分组、排序、结果→SelectedObject 映射与键盘下标。
 *
 * 覆盖重点：
 * - 子串匹配的大小写不敏感、中文、空查询与**纯空格查询**（后者若不归一，
 *   会把所有标题带空格的对象全命中）；
 * - 四类结果的 SelectedObject 逐类断言——团队进 `team-detail` 不进 `team`
 *   （频道是"这个团队在说什么"，详情页才是"这个团队是什么"）；
 * - **空组不产出**：原型的缺陷是空组标题留在结果区，这里从数据面根除；
 * - 排序三级判据（匹配位置 → updatedAt 倒序 → 标题码点）；
 * - 团队拉取失败（teams=null）时其余三类仍可搜——搜索不因一个端点不通而瘫掉；
 * - SEARCH_WINDOW 与 useShellData.ts 的 LIST_LIMIT 跨文件对拍（镜像常量防分叉）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SEARCH_GROUP_TITLE_KEYS,
  SEARCH_KIND_ORDER,
  SEARCH_WINDOW,
  buildSearchGroups,
  countResults,
  flattenResults,
  matchIndex,
  moveActive,
  normalizeQuery,
  teamNamesFrom,
  type SearchGroup,
  type SearchInput,
  type SearchTeamSummary,
} from '../../gui/src/search/search-logic.js';
import type { TreeSources } from '../../gui/src/shell/tree.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function sources(partial: Partial<TreeSources> = {}): TreeSources {
  return {
    projects: partial.projects ?? [],
    tasks: partial.tasks ?? [],
    conversations: partial.conversations ?? [],
    inboxCount: partial.inboxCount ?? 0,
  };
}

function project(id: string, name: string, updatedAt = '2026-01-01T00:00:00.000Z') {
  return { id, name, status: 'active', updatedAt };
}

function task(id: string, title: string, updatedAt = '2026-01-01T00:00:00.000Z') {
  return { id, title, status: 'running', projectId: null, updatedAt };
}

function conversation(id: string, title: string, updatedAt = '2026-01-01T00:00:00.000Z') {
  return { id, title, status: 'open', updatedAt };
}

function run(input: Partial<SearchInput> & { query: string }): SearchGroup[] {
  return buildSearchGroups({
    sources: input.sources ?? sources(),
    teams: input.teams ?? null,
    query: input.query,
  });
}

function labelsOf(groups: readonly SearchGroup[], kind: string): string[] {
  return groups.find((g) => g.kind === kind)?.results.map((r) => r.label) ?? [];
}

describe('normalizeQuery / matchIndex：子串匹配的判据', () => {
  it('大小写不敏感（两侧都 toLocaleLowerCase）', () => {
    assert.equal(normalizeQuery('  KeRnEl '), 'kernel');
    assert.equal(matchIndex('Kernel Daemon', normalizeQuery('KERNEL')), 0);
    assert.equal(matchIndex('kernel daemon', normalizeQuery('Daemon')), 7);
  });

  it('中文按原样子串匹配', () => {
    assert.equal(matchIndex('修复登录超时', '登录'), 2);
    assert.equal(matchIndex('修复登录超时', '注销'), -1);
  });

  it('空查询与纯空白查询归一成空串，且恒不命中', () => {
    assert.equal(normalizeQuery(''), '');
    assert.equal(normalizeQuery('   \t \n '), '');
    assert.equal(matchIndex('任何标题', ''), -1);
  });

  it('空查询不产出任何组（UI 据此渲染 search.hint）', () => {
    const all = sources({ projects: [project('p1', 'alpha')] });
    assert.deepEqual(run({ sources: all, query: '' }), []);
    assert.deepEqual(run({ sources: all, query: '     ' }), []);
  });

  it('纯空格查询不会把"标题里带空格"的对象全命中', () => {
    const all = sources({ projects: [project('p1', 'CoAgenthub v1')] });
    assert.equal(countResults(run({ sources: all, query: ' ' })), 0);
  });
});

describe('buildSearchGroups：四类结果的 SelectedObject 映射', () => {
  const all = sources({
    projects: [project('prj_1', 'match-project')],
    tasks: [task('tsk_1', 'match-task')],
    conversations: [conv()],
  });
  function conv() {
    return conversation('cnv_1', 'match-conversation');
  }
  const teams: SearchTeamSummary[] = [{ name: 'match-team' }];

  const groups = run({ sources: all, teams, query: 'MATCH' });

  it('项目 → {kind:project, id}', () => {
    assert.deepEqual(groups.find((g) => g.kind === 'project')?.results[0]?.select, {
      kind: 'project',
      id: 'prj_1',
    });
  });

  it('任务 → {kind:task, id}', () => {
    assert.deepEqual(groups.find((g) => g.kind === 'task')?.results[0]?.select, {
      kind: 'task',
      id: 'tsk_1',
    });
  });

  it('会话 → {kind:conversation, id}', () => {
    assert.deepEqual(groups.find((g) => g.kind === 'conversation')?.results[0]?.select, {
      kind: 'conversation',
      id: 'cnv_1',
    });
  });

  it('团队 → {kind:team-detail, name}（详情页，不是频道 {kind:team}）', () => {
    const select = groups.find((g) => g.kind === 'team')?.results[0]?.select;
    assert.deepEqual(select, { kind: 'team-detail', name: 'match-team' });
  });

  it('四组齐全、顺序写死为 项目→任务→会话→团队，结果计数为 4', () => {
    assert.deepEqual(
      groups.map((g) => g.kind),
      [...SEARCH_KIND_ORDER],
    );
    assert.equal(countResults(groups), 4);
    assert.equal(flattenResults(groups).length, 4);
  });

  it('每组都带自己的标题键，结果行的类型标签复用同一个键', () => {
    for (const group of groups) {
      assert.equal(group.titleKey, SEARCH_GROUP_TITLE_KEYS[group.kind]);
      for (const result of group.results) {
        assert.equal(result.kindLabelKey, SEARCH_GROUP_TITLE_KEYS[group.kind]);
      }
    }
  });

  it('结果键全层唯一（不同类同 id 也不撞）', () => {
    const keys = flattenResults(groups).map((r) => r.key);
    assert.equal(new Set(keys).size, keys.length);
  });
});

describe('空组不产出（原型缺陷：空组标题会留在结果区）', () => {
  it('只有任务命中时，返回值里只有任务一组', () => {
    const all = sources({
      projects: [project('prj_1', '别的项目')],
      tasks: [task('tsk_1', '登录超时')],
      conversations: [conversation('cnv_1', '别的会话')],
    });
    const groups = run({ sources: all, teams: [{ name: 'core-platform' }], query: '登录' });
    assert.deepEqual(
      groups.map((g) => g.kind),
      ['task'],
    );
  });

  it('全无命中时返回空数组（UI 据此渲染 search.empty）', () => {
    const all = sources({ tasks: [task('tsk_1', '登录超时')] });
    assert.deepEqual(run({ sources: all, teams: [], query: 'zzz' }), []);
  });

  it('任何返回值里的组都非空', () => {
    const all = sources({
      projects: [project('prj_1', 'alpha')],
      tasks: [task('tsk_1', 'alpha task')],
    });
    for (const group of run({ sources: all, teams: [], query: 'alpha' })) {
      assert.ok(group.results.length > 0, `组 ${group.kind} 不该以空组出现`);
    }
  });
});

describe('组内排序：匹配位置 → updatedAt 倒序 → 标题码点', () => {
  it('前缀命中排在中段命中之前（哪怕后者更新更近）', () => {
    const all = sources({
      tasks: [
        // 命中位置 0（标题就以关键词开头），但更新时间很旧
        task('tsk_old', '登录超时排查', '2020-01-01T00:00:00.000Z'),
        // 命中位置 2，更新时间很近
        task('tsk_new', '修复登录超时', '2026-06-01T00:00:00.000Z'),
      ],
    });
    assert.deepEqual(labelsOf(run({ sources: all, query: '登录' }), 'task'), [
      '登录超时排查',
      '修复登录超时',
    ]);
  });

  it('同一匹配位置按 updatedAt 倒序', () => {
    const all = sources({
      tasks: [
        task('tsk_a', '登录 A', '2026-01-01T00:00:00.000Z'),
        task('tsk_b', '登录 B', '2026-05-01T00:00:00.000Z'),
        task('tsk_c', '登录 C', '2026-03-01T00:00:00.000Z'),
      ],
    });
    assert.deepEqual(labelsOf(run({ sources: all, query: '登录' }), 'task'), [
      '登录 B',
      '登录 C',
      '登录 A',
    ]);
  });

  it('updatedAt 不可解析时按 0 计（排最后），不抛也不产生 NaN 次序', () => {
    const all = sources({
      tasks: [
        task('tsk_bad', 'alpha bad', 'not-a-date'),
        task('tsk_ok', 'alpha ok', '2026-01-01T00:00:00.000Z'),
      ],
    });
    assert.deepEqual(labelsOf(run({ sources: all, query: 'alpha' }), 'task'), [
      'alpha ok',
      'alpha bad',
    ]);
  });

  it('位置与时间都相同时按标题码点升序（结果稳定，不随环境飘）', () => {
    const all = sources({
      projects: [project('p2', 'alpha-b'), project('p1', 'alpha-a')],
    });
    assert.deepEqual(labelsOf(run({ sources: all, query: 'alpha' }), 'project'), [
      'alpha-a',
      'alpha-b',
    ]);
  });

  it('团队没有 updatedAt，直接落到名字码点序', () => {
    const teams = [{ name: 'ops-b' }, { name: 'ops-a' }];
    assert.deepEqual(labelsOf(run({ teams, query: 'ops' }), 'team'), ['ops-a', 'ops-b']);
  });
});

describe('不按状态过滤：搜索正是找那些左树藏起来的对象', () => {
  it('已了结的任务与已归档的项目照样搜得到', () => {
    const all = sources({
      projects: [{ id: 'prj_1', name: 'alpha 项目', status: 'archived', updatedAt: '2026-01-01T00:00:00.000Z' }],
      tasks: [{ id: 'tsk_1', title: 'alpha 任务', status: 'completed', projectId: null, updatedAt: '2026-01-01T00:00:00.000Z' }],
      conversations: [{ id: 'cnv_1', title: 'alpha 会话', status: 'closed', updatedAt: '2026-01-01T00:00:00.000Z' }],
    });
    assert.equal(countResults(run({ sources: all, query: 'alpha' })), 3);
  });
});

describe('团队面：拉取失败不拖垮其余三类', () => {
  const all = sources({
    projects: [project('prj_1', 'alpha 项目')],
    tasks: [task('tsk_1', 'alpha 任务')],
    conversations: [conversation('cnv_1', 'alpha 会话')],
  });

  it('teams=null（未拉到/拉失败）时无团队组，其余三组照常', () => {
    const groups = run({ sources: all, teams: null, query: 'alpha' });
    assert.deepEqual(
      groups.map((g) => g.kind),
      ['project', 'task', 'conversation'],
    );
    assert.equal(countResults(groups), 3);
  });

  it('teams=[] 与 teams=null 在结果上同形（都没有团队组）', () => {
    const a = run({ sources: all, teams: null, query: 'alpha' });
    const b = run({ sources: all, teams: [], query: 'alpha' });
    assert.deepEqual(
      a.map((g) => g.kind),
      b.map((g) => g.kind),
    );
  });

  it('teamNamesFrom 收 broken：读不出 team.yaml 的团队名仍要搜得到', () => {
    const names = teamNamesFrom({
      teams: [{ name: 'core-platform' }],
      broken: [{ name: 'broken-team' }],
    });
    assert.deepEqual(names, [{ name: 'broken-team' }, { name: 'core-platform' }]);
  });

  it('teamNamesFrom 去重且顺序稳定（名字码点升序）', () => {
    const names = teamNamesFrom({
      teams: [{ name: 'b' }, { name: 'a' }],
      broken: [{ name: 'a' }],
    });
    assert.deepEqual(names, [{ name: 'a' }, { name: 'b' }]);
  });
});

describe('moveActive：上下键的高亮下标', () => {
  it('空结果恒 0', () => {
    assert.equal(moveActive(0, 1, 0), 0);
    assert.equal(moveActive(3, -1, 0), 0);
  });

  it('上下移动并环绕', () => {
    assert.equal(moveActive(0, 1, 3), 1);
    assert.equal(moveActive(2, 1, 3), 0);
    assert.equal(moveActive(0, -1, 3), 2);
  });

  it('越界的旧下标先归一再移动（结果集缩小后不会指到空处）', () => {
    assert.equal(moveActive(9, 1, 3), 1);
    assert.equal(moveActive(-5, 0, 3), 1);
  });
});

describe('SEARCH_WINDOW 与外壳窗口跨文件对拍（镜像常量防分叉）', () => {
  it('等于 useShellData.ts 的 LIST_LIMIT', () => {
    const source = fs.readFileSync(
      path.join(REPO_ROOT, 'gui', 'src', 'shell', 'useShellData.ts'),
      'utf8',
    );
    const found = /const LIST_LIMIT = (\d+)/.exec(source);
    assert.ok(found !== null, 'useShellData.ts 里应能找到 LIST_LIMIT 常量');
    assert.equal(SEARCH_WINDOW, Number(found[1]));
  });
});
