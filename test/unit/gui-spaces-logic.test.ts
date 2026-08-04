/**
 * 27 号票纯逻辑层（gui/src/spaces/spaces-logic.ts）：路径装配、订阅装配、
 * 窗口截断判据、分页归并、展示映射的键完整性、候选去重、写请求映射。
 *
 * 覆盖重点按票面六条验收挑：
 * - 清单页的 count 是本页条数 → `isSpacePageFull` 是唯一的"可能还有"判据；
 * - 成员窗口截断 → `isMemberWindowTruncated` 两条判据取或（nextCursor / SQL 总数）；
 * - keyset 游标成对（afterType + afterId），少给一个内核就 400；
 * - 锚定对象 → A 时间流选中态穷举；
 * - 枚举展示键对内核枚举全集齐备（内核加一档而目录漏键时这里红）。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SPACE_KINDS,
  SPACE_MEMBER_TYPES,
  SPACE_ORIGINS,
  SPACE_STATUSES,
  SPACE_SUBJECT_TYPES,
  parseMemberRef,
} from '../../src/kernel/spaces/state-machine.js';
import { SPACE_EVENT_TYPES } from '../../src/kernel/spaces/events.js';
import {
  HUMAN_MEMBER,
  MEMBERS_PAGE_LIMIT,
  SPACES_LIST_SUBSCRIPTION_ID,
  SPACES_PAGE_LIMIT,
  SPACE_EVENT_TYPE_LIST,
  SPACE_MEMBERS_MAX,
  SPACE_TITLE_MAX,
  addMemberRequest,
  buildCreateSpacePayload,
  createSpaceRequest,
  spaceTitleValid,
  appendMemberPage,
  appendSpacePage,
  isMemberWindowTruncated,
  isSpacePageFull,
  isSpaceRefreshEvent,
  memberCandidates,
  memberKey,
  memberRefText,
  nextSpaceCursor,
  reachabilityPath,
  removeMemberRequest,
  spaceDetailOpenInput,
  spaceDetailPath,
  spaceKindMessageKey,
  spaceMemberTypeMessageKey,
  spaceMembersPath,
  spaceOriginMessageKey,
  spaceOriginTone,
  spaceRefreshVersion,
  spaceStatusMessageKey,
  spaceStatusTone,
  spaceSubjectMessageKey,
  spacesListOpenInput,
  spacesListPath,
  subjectSelection,
  transitionRequest,
  type SpaceMemberView,
  type SpaceView,
} from '../../gui/src/spaces/spaces-logic.js';
import { t } from '../../gui/src/i18n/index.js';

function space(overrides: Partial<SpaceView> = {}): SpaceView {
  return {
    id: 'spc_1',
    title: '后端小队',
    kind: 'conversation',
    origin: 'human',
    status: 'active',
    createdBy: 'human',
    subjectType: 'conversation',
    subjectId: 'cnv_1',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    ...overrides,
  };
}

function member(overrides: Partial<SpaceMemberView> = {}): SpaceMemberView {
  return {
    type: 'agent',
    id: 'agt_1',
    addedBy: 'human',
    addedAt: '2026-08-01T00:00:00.000Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 订阅装配
// ---------------------------------------------------------------------------

describe('订阅装配（id 自命名空间，事件只当刷新铃）', () => {
  it('清单页：id 是 spaces:list，按空间事件类型全集过滤，since=null 只要新事件', () => {
    const input = spacesListOpenInput();
    assert.equal(input.id, SPACES_LIST_SUBSCRIPTION_ID);
    assert.equal(input.id, 'spaces:list');
    assert.deepEqual(input.filter, { types: [...SPACE_EVENT_TYPE_LIST] });
    assert.equal(input.since, null);
  });

  it('事件类型全集来自内核常量表，不是手抄的字符串', () => {
    assert.deepEqual([...SPACE_EVENT_TYPE_LIST].sort(), Object.values(SPACE_EVENT_TYPES).sort());
    assert.ok(SPACE_EVENT_TYPE_LIST.length >= 6, '空间域至少六类事件');
  });

  it('详情页：按 subject 关联字段过滤（事件表没有 space_id 一列）', () => {
    assert.deepEqual(
      spaceDetailOpenInput({ id: 'spc_9', subjectType: 'conversation', subjectId: 'cnv_9' }),
      {
        id: 'spaces:detail:spc_9',
        filter: { conversationId: 'cnv_9', types: [...SPACE_EVENT_TYPE_LIST] },
        since: null,
      },
    );
    assert.deepEqual(
      spaceDetailOpenInput({ id: 'spc_9', subjectType: 'project', subjectId: 'prj_9' }).filter
        .projectId,
      'prj_9',
    );
    assert.deepEqual(
      spaceDetailOpenInput({ id: 'spc_9', subjectType: 'task', subjectId: 'tsk_9' }).filter.taskId,
      'tsk_9',
    );
  });

  it('subject 三档全部有对应的关联字段（内核加一档 subject 时这里红）', () => {
    const fields = SPACE_SUBJECT_TYPES.map((subjectType) => {
      const filter = spaceDetailOpenInput({ id: 'spc_1', subjectType, subjectId: 'x' }).filter;
      return Object.keys(filter).filter((key) => key !== 'types');
    });
    assert.deepEqual(fields, [['conversationId'], ['projectId'], ['taskId']]);
  });

  it('刷新判据只认空间域事件；别域事件不触发重拉', () => {
    for (const type of SPACE_EVENT_TYPE_LIST) {
      assert.equal(isSpaceRefreshEvent(type), true, `${type} 应当触发重拉`);
    }
    for (const type of ['task.status.changed', 'notification.item.resolved', 'space.unknown.x']) {
      assert.equal(isSpaceRefreshEvent(type), false, `${type} 不该触发重拉`);
    }
  });

  it('刷新版本号 = 命中判据的事件条数（复用 store/event-refresh 那一份计数）', () => {
    const events = [
      { type: SPACE_EVENT_TYPES.memberAdded },
      { type: 'task.status.changed' },
      { type: SPACE_EVENT_TYPES.statusChanged },
    ];
    assert.equal(spaceRefreshVersion(events), 2);
    assert.equal(spaceRefreshVersion([]), 0);
  });
});

// ---------------------------------------------------------------------------
// 路径装配（strictObject：多一个查询参数就是 400）
// ---------------------------------------------------------------------------

describe('路径装配', () => {
  it('清单页：不给筛选时只带 order 与 limit（不塞空参数）', () => {
    assert.equal(spacesListPath(), `/api/spaces?order=desc&limit=${SPACES_PAGE_LIMIT}`);
  });

  it('清单页：kind / status / afterId 按需附上，键名是内核认的小驼峰', () => {
    const path = spacesListPath({ kind: 'task_thread', status: 'frozen', afterId: 'spc_5' });
    const query = new URL(path, 'http://x').searchParams;
    assert.equal(query.get('kind'), 'task_thread');
    assert.equal(query.get('status'), 'frozen');
    assert.equal(query.get('afterId'), 'spc_5');
    assert.equal(query.get('order'), 'desc');
    assert.deepEqual([...query.keys()].sort(), ['afterId', 'kind', 'limit', 'order', 'status']);
  });

  it('清单页：null 档（"全部"）不落成查询参数', () => {
    const query = new URL(spacesListPath({ kind: null, status: null, afterId: null }), 'http://x')
      .searchParams;
    assert.deepEqual([...query.keys()].sort(), ['limit', 'order']);
  });

  it('详情页：ref 转义，memberLimit 显式给出', () => {
    assert.equal(spaceDetailPath('spc_1'), `/api/spaces/spc_1?memberLimit=${MEMBERS_PAGE_LIMIT}`);
    assert.equal(
      spaceDetailPath('conversation:cnv_1', 10),
      '/api/spaces/conversation%3Acnv_1?memberLimit=10',
    );
  });

  it('成员页：首页不带游标；续页 afterType 与 afterId 成对出现（少一个内核 400）', () => {
    const first = new URL(spaceMembersPath('spc_1'), 'http://x').searchParams;
    assert.deepEqual([...first.keys()], ['limit']);

    const next = new URL(
      spaceMembersPath('spc_1', { after: { type: 'agent', id: 'agt_2' } }),
      'http://x',
    ).searchParams;
    assert.equal(next.get('afterType'), 'agent');
    assert.equal(next.get('afterId'), 'agt_2');
    assert.deepEqual([...next.keys()].sort(), ['afterId', 'afterType', 'limit']);
  });

  it('可达性：from/to 是成员引用文本，判据在内核（GUI 只负责问）', () => {
    const query = new URL(
      reachabilityPath(HUMAN_MEMBER, { type: 'agent', id: 'agt_7' }),
      'http://x',
    ).searchParams;
    assert.equal(query.get('from'), 'human');
    assert.equal(query.get('to'), 'agent:agt_7');
    assert.deepEqual([...query.keys()].sort(), ['from', 'to']);
  });
});

// ---------------------------------------------------------------------------
// 写请求映射
// ---------------------------------------------------------------------------

describe('写请求映射（方法 + 路径 + 请求体一处定义）', () => {
  it('加成员：POST /members，member 是引用文本，note 留空则不传', () => {
    assert.deepEqual(addMemberRequest('spc_1', { type: 'agent', id: 'agt_1' }, '  '), {
      method: 'POST',
      path: '/api/spaces/spc_1/members',
      body: { member: 'agent:agt_1' },
    });
    assert.deepEqual(addMemberRequest('spc_1', { type: 'team', id: '编码小队' }, ' 组队 ').body, {
      member: 'team:编码小队',
      note: '组队',
    });
  });

  it('移除成员：DELETE 到成员引用这一段（没有整体覆盖名单的端点）', () => {
    assert.deepEqual(removeMemberRequest('spc_1', { type: 'agent', id: 'agt_1' }), {
      method: 'DELETE',
      path: '/api/spaces/spc_1/members/agent%3Aagt_1',
      body: {},
    });
    assert.equal(
      removeMemberRequest('spc_1', { type: 'human', id: 'human' }).path,
      '/api/spaces/spc_1/members/human',
    );
  });

  it('冻结 / 解冻：只有这两条状态迁移入口，没有直写状态', () => {
    assert.deepEqual(transitionRequest('spc_1', 'freeze'), {
      method: 'POST',
      path: '/api/spaces/spc_1/freeze',
      body: {},
    });
    assert.deepEqual(transitionRequest('spc_1', 'unfreeze', '继续聊').body, { note: '继续聊' });
  });
});

// ---------------------------------------------------------------------------
// 窗口截断：不许把窗口内条数当总数
// ---------------------------------------------------------------------------

describe('窗口截断判据', () => {
  it('成员：nextCursor 非空即没列全', () => {
    assert.equal(isMemberWindowTruncated(3, 3, { type: 'agent', id: 'agt_3' }), true);
  });

  it('成员：SQL 聚合的真数比屏上多即没列全（17 号票踩过的坑）', () => {
    assert.equal(isMemberWindowTruncated(3, 9, null), true);
  });

  it('成员：两条都不满足才算列全', () => {
    assert.equal(isMemberWindowTruncated(3, 3, null), false);
    assert.equal(isMemberWindowTruncated(0, 0, null), false);
  });

  it('清单：这一页装满即"可能还有"（响应的 count 是本页条数，不是总数）', () => {
    assert.equal(isSpacePageFull(SPACES_PAGE_LIMIT, SPACES_PAGE_LIMIT), true);
    assert.equal(isSpacePageFull(SPACES_PAGE_LIMIT - 1, SPACES_PAGE_LIMIT), false);
    assert.equal(isSpacePageFull(0, SPACES_PAGE_LIMIT), false);
  });
});

// ---------------------------------------------------------------------------
// keyset 分页归并
// ---------------------------------------------------------------------------

describe('keyset 分页归并', () => {
  it('下一页游标是本页最后一行的 id；空页没有下一页', () => {
    assert.equal(nextSpaceCursor([space({ id: 'spc_9' }), space({ id: 'spc_3' })]), 'spc_3');
    assert.equal(nextSpaceCursor([]), null);
  });

  it('追加空间页按 id 去重（并发新建造成的重叠不会让 React key 撞车）', () => {
    const loaded = [space({ id: 'spc_9' }), space({ id: 'spc_5' })];
    const page = [space({ id: 'spc_5' }), space({ id: 'spc_2' })];
    assert.deepEqual(
      appendSpacePage(loaded, page).map((item) => item.id),
      ['spc_9', 'spc_5', 'spc_2'],
    );
  });

  it('追加成员页按 (type,id) 去重——同名不同档的成员不会被误并', () => {
    const loaded = [member({ type: 'agent', id: 'x' })];
    const page = [member({ type: 'agent', id: 'x' }), member({ type: 'team', id: 'x' })];
    assert.deepEqual(
      appendMemberPage(loaded, page).map(memberKey),
      ['agent:x', 'team:x'],
    );
  });
});

// ---------------------------------------------------------------------------
// 成员引用
// ---------------------------------------------------------------------------

describe('成员引用文本', () => {
  it('三档形态与内核 actor 一致，可直接粘进 CLI', () => {
    assert.equal(memberRefText({ type: 'human', id: 'human' }), 'human');
    assert.equal(memberRefText({ type: 'agent', id: 'agt_1' }), 'agent:agt_1');
    assert.equal(memberRefText({ type: 'team', id: '编码小队' }), 'team:编码小队');
  });

  it('展示文本与 React key 是同一个函数（屏上所见即可粘贴）', () => {
    assert.equal(memberRefText, memberKey);
  });

  it('GUI 的操作者恒是人', () => {
    assert.deepEqual(HUMAN_MEMBER, { type: 'human', id: 'human' });
  });
});

// ---------------------------------------------------------------------------
// 候选池
// ---------------------------------------------------------------------------

describe('候选池（人无边界：Agent 与团队都能拉）', () => {
  it('已在空间里的标注 alreadyIn 而不是抹掉（成员窗口没列全时抹掉会说谎）', () => {
    const candidates = memberCandidates({
      agents: [
        { id: 'agt_1', name: '小前' },
        { id: 'agt_2', name: '小后' },
      ],
      teams: [{ name: '编码小队' }],
      knownMembers: [{ type: 'agent', id: 'agt_1' }],
    });
    assert.deepEqual(
      candidates.map((candidate) => [memberKey(candidate.member), candidate.alreadyIn]),
      [
        ['agent:agt_1', true],
        ['agent:agt_2', false],
        ['team:编码小队', false],
      ],
    );
    assert.equal(candidates[0]?.label, '小前');
  });

  it('团队也能整个拉进来（用户定案原文：添加、移除 Agent 或 Team）', () => {
    const candidates = memberCandidates({
      agents: [],
      teams: [{ name: '编码小队' }],
      knownMembers: [{ type: 'team', id: '编码小队' }],
    });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.member.type, 'team');
    assert.equal(candidates[0]?.alreadyIn, true);
  });

  it('空候选池不炸', () => {
    assert.deepEqual(memberCandidates({ agents: [], teams: [], knownMembers: [] }), []);
  });
});

// ---------------------------------------------------------------------------
// 锚定对象 → A 时间流
// ---------------------------------------------------------------------------

describe('锚定对象 → 选中态（空间自己没有消息流，SPEC §12.2）', () => {
  it('三档 subject 各自落在对的时间流上', () => {
    assert.deepEqual(subjectSelection('conversation', 'cnv_1'), {
      kind: 'conversation',
      id: 'cnv_1',
    });
    assert.deepEqual(subjectSelection('project', 'prj_1'), { kind: 'project', id: 'prj_1' });
    assert.deepEqual(subjectSelection('task', 'tsk_1'), { kind: 'task', id: 'tsk_1' });
  });

  it('subject 全集穷举（内核加一档而这里漏映射时红）', () => {
    const kinds = SPACE_SUBJECT_TYPES.map((subjectType) => subjectSelection(subjectType, 'x').kind);
    assert.deepEqual(kinds, ['conversation', 'project', 'task']);
  });
});

// ---------------------------------------------------------------------------
// 展示映射的键完整性
// ---------------------------------------------------------------------------

describe('展示映射对内核枚举全集齐备', () => {
  it('kind / origin / status / memberType / subject 每一档都有非空文案', () => {
    for (const kind of SPACE_KINDS) assert.ok(t(spaceKindMessageKey(kind)).length > 0, kind);
    for (const origin of SPACE_ORIGINS) {
      assert.ok(t(spaceOriginMessageKey(origin)).length > 0, origin);
    }
    for (const status of SPACE_STATUSES) {
      assert.ok(t(spaceStatusMessageKey(status)).length > 0, status);
    }
    for (const type of SPACE_MEMBER_TYPES) {
      assert.ok(t(spaceMemberTypeMessageKey(type)).length > 0, type);
    }
    for (const subjectType of SPACE_SUBJECT_TYPES) {
      assert.ok(t(spaceSubjectMessageKey(subjectType)).length > 0, subjectType);
    }
  });

  it('同一族的文案互不相同（复制粘贴漏改会让两档看起来一样）', () => {
    const kindLabels = SPACE_KINDS.map((kind) => t(spaceKindMessageKey(kind)));
    assert.equal(new Set(kindLabels).size, SPACE_KINDS.length);
    const originLabels = SPACE_ORIGINS.map((origin) => t(spaceOriginMessageKey(origin)));
    assert.equal(new Set(originLabels).size, SPACE_ORIGINS.length);
  });

  it('frozen 必须一眼看得出来（走 warn 档，不是中性灰）', () => {
    assert.equal(spaceStatusTone('frozen'), 'warn');
    assert.equal(spaceStatusTone('active'), 'ok');
  });

  it('人建的空间在来源上有重量（人加的与 Agent 加的在排查时意义不同）', () => {
    assert.equal(spaceOriginTone('human'), 'accent');
    assert.equal(spaceOriginTone('kernel'), 'neutral');
    assert.equal(spaceOriginTone('agent'), 'neutral');
  });
});

// ---------------------------------------------------------------------------
// 建空间（28 号票三档 3B）
// ---------------------------------------------------------------------------

describe('buildCreateSpacePayload / createSpaceRequest：建空间的键全集', () => {
  it('members 为空时**不带这个键**（strictObject 下空数组只是噪音）', () => {
    assert.deepEqual(buildCreateSpacePayload({ title: '  周会  ', members: [] }), {
      title: '周会',
    });
  });

  it('成员三形态：human 是裸串（写成 human: 会被 parseMemberRef 判 400）', () => {
    const payload = buildCreateSpacePayload({
      title: 't',
      members: [
        { type: 'human', id: 'human' },
        { type: 'agent', id: 'agt_1' },
        { type: 'team', id: '编码小队' },
      ],
    });
    assert.deepEqual(payload.members, ['human', 'agent:agt_1', 'team:编码小队']);
    for (const ref of payload.members ?? []) {
      // 解析回去必须还原成同一个成员——GUI 与内核对同一串的理解不许分叉
      assert.equal(memberKey(parseMemberRef(ref)), ref);
    }
  });

  it('键的全集只有 title / members —— kind / status / origin 一个都不许出现', () => {
    const keys = Object.keys(
      buildCreateSpacePayload({ title: 't', members: [{ type: 'agent', id: 'agt_1' }] }),
    ).sort();
    assert.deepEqual(keys, ['members', 'title']);
  });

  it('title 先 trim 再截到 200（超一个字就被 max(200) 拒）', () => {
    const long = '长'.repeat(300);
    assert.equal(buildCreateSpacePayload({ title: long, members: [] }).title.length, SPACE_TITLE_MAX);
  });

  it('成员条数封顶 200（schema 的 array().max(200)）', () => {
    const many = Array.from({ length: SPACE_MEMBERS_MAX + 5 }, (_unused, index) => ({
      type: 'agent' as const,
      id: `agt_${String(index)}`,
    }));
    assert.equal(buildCreateSpacePayload({ title: 't', members: many }).members?.length, SPACE_MEMBERS_MAX);
  });

  it('请求走 POST /api/spaces，与增删成员同一条 runSpaceWrite 通道', () => {
    assert.deepEqual(createSpaceRequest({ title: '周会', members: [] }), {
      method: 'POST',
      path: '/api/spaces',
      body: { title: '周会' },
    });
  });
});

describe('spaceTitleValid：title 必填且 ≤200（trim 后判定）', () => {
  it('空 / 纯空白不可提交', () => {
    assert.equal(spaceTitleValid(''), false);
    assert.equal(spaceTitleValid('   \n '), false);
  });

  it('200 字合法，201 字不合法；两侧空白不计入长度', () => {
    assert.equal(spaceTitleValid('t'.repeat(SPACE_TITLE_MAX)), true);
    assert.equal(spaceTitleValid('t'.repeat(SPACE_TITLE_MAX + 1)), false);
    assert.equal(spaceTitleValid(`  ${'t'.repeat(SPACE_TITLE_MAX)}  `), true);
  });
});
