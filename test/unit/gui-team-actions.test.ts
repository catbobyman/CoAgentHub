/**
 * 28 号票三档 3B 纯判定层（gui/src/teams/team-actions.ts）：团队/成员名字校验、
 * 建团队与加成员的前置拦截、三个 payload 的构造、cwd 绝对路径判定、移出闸门与
 * 实例数聚合。
 *
 * ## 本文件最重要的一组断言是「跨侧对拍」
 *
 * GUI 侧的名字判据是内核 `src/kernel/teams/schema.ts` 的**镜像**（不能直接 import：
 * 那个模块顶层拖 zod，GUI 包里一个 zod 依赖都还没有——理由与做法见 team-actions.ts
 * 头注释）。镜像的风险是分叉，而分叉在生产里的症状极难看懂：GUI 放行了一个名字，
 * 内核 400，可那次 400 已经把团队目录建出来了，用户改完重试撞到的是 409。
 *
 * 所以这里直接 import 内核的 `assertTeamName`（测试跑在 Node 里，zod 随手可得），
 * 拿同一份语料逐条比对两侧结论。**内核改了规则而 GUI 没跟上时，红的是这个测试，
 * 不是用户的磁盘。**
 *
 * ## payload 一律 deepEqual 断言「键的全集」
 *
 * createTeamSchema / addMemberSchema / instantiateSchema 都是 strictObject，
 * 多一个键就是 400。所以"空 title 不带键""autoStart 勾选不带键""repos 一个都不带"
 * 都是判决表的行，不是实现细节。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertTeamName } from '../../src/kernel/teams/schema.js';
import {
  CWD_MAX,
  DEFAULT_MEMBER_ROLE,
  DEFAULT_MEMBER_VENDOR,
  INSTANCE_NAME_MAX,
  MEMBER_NAME_MAX,
  TEAM_MEMBER_ROLES,
  TEAM_NAME_MAX,
  TEAM_TITLE_MAX,
  VENDOR_IDS,
  addMemberRequest,
  buildAddMemberPayload,
  buildCreateTeamPayload,
  buildInstantiatePayload,
  buildMemberPayload,
  canRemoveMember,
  createTeamRequest,
  emptyMemberDraft,
  instantiateProblem,
  instantiateRequest,
  isAbsoluteCwd,
  isTeamRosterEvent,
  memberAddProblem,
  memberNameValid,
  memberRoleMessageKey,
  removeMemberRequest,
  teamCreateProblem,
  teamDetailOpenInput,
  teamDetailPath,
  teamInstanceCount,
  teamNameValid,
  teamsListOpenInput,
  teamsListPath,
  type MemberDraft,
  type TeamCreateDraft,
} from '../../gui/src/teams/team-actions.js';

/** 名字判据的语料：每一条都写明它考的是哪一款拒绝理由。 */
const NAME_CORPUS: Array<{ name: string; valid: boolean; why: string }> = [
  { name: 'alpha', valid: true, why: '最普通的合法名' },
  { name: 'A1', valid: true, why: '字母开头 + 数字' },
  { name: '9team', valid: true, why: '数字开头也合法（首字符只要求字母或数字）' },
  { name: 'team_a.b-c', valid: true, why: '下划线、点、连字符都在字符集里' },
  { name: '  spaced  ', valid: true, why: 'trim 之后合法——内核也是先 trim 再校验' },
  { name: 'a'.repeat(64), valid: true, why: '64 字符是上限，正好卡住' },

  { name: '', valid: false, why: '空名' },
  { name: '   ', valid: false, why: '全空白 trim 后是空名' },
  { name: '研发组', valid: false, why: '中文不在字符集里——GUI 不拦就会 400 且目录已建' },
  { name: 'team 研发', valid: false, why: '混入中文同样被拒' },
  { name: '_alpha', valid: false, why: '首字符必须是字母或数字，下划线不行' },
  { name: '-alpha', valid: false, why: '首字符是连字符' },
  { name: '.alpha', valid: false, why: '首字符是点' },
  { name: 'alpha.', valid: false, why: '以点结尾（Windows 上会被静默去掉）' },
  { name: 'a'.repeat(65), valid: false, why: '65 字符超上限' },
  { name: 'team/sub', valid: false, why: '路径分隔符——团队名同时是目录名' },
  { name: 'team\\sub', valid: false, why: '反斜杠同理' },
  { name: 'a:b', valid: false, why: '冒号在 Windows 上非法' },
  { name: 'a b', valid: false, why: '空格不在字符集里' },
  { name: 'con', valid: false, why: 'Windows 设备名' },
  { name: 'PRN', valid: false, why: 'Windows 设备名，大小写不敏感' },
  { name: 'CoM1', valid: false, why: 'com1..com9 混合大小写' },
  { name: 'lpt9', valid: false, why: 'lpt1..lpt9 的上界' },
  { name: 'clock$', valid: false, why: 'clock$ 也是设备名（顺带考 $ 不在字符集里）' },
  { name: 'console', valid: true, why: '只有正好等于设备名才拒，前缀相同不拒' },
];

describe('团队名 / 成员位名校验（镜像 teams/schema.ts:30-64）', () => {
  for (const sample of NAME_CORPUS) {
    it(`teamNameValid(${JSON.stringify(sample.name)}) === ${sample.valid} —— ${sample.why}`, () => {
      assert.equal(teamNameValid(sample.name), sample.valid);
    });
  }

  it('成员位名与团队名同规则（内核也是同一个 assertName）', () => {
    for (const sample of NAME_CORPUS) {
      assert.equal(memberNameValid(sample.name), sample.valid, sample.name);
    }
  });

  // 这一条是本文件存在的主要理由：镜像判据不许与内核分叉
  it('跨侧对拍：逐条与内核 assertTeamName 的结论一致（镜像不许分叉）', () => {
    const divergent: string[] = [];
    for (const sample of NAME_CORPUS) {
      let kernelAccepts = true;
      try {
        assertTeamName(sample.name);
      } catch {
        kernelAccepts = false;
      }
      if (kernelAccepts !== teamNameValid(sample.name)) {
        divergent.push(`${JSON.stringify(sample.name)}：内核=${kernelAccepts} GUI=${!kernelAccepts}`);
      }
    }
    assert.deepEqual(divergent, [], `GUI 的镜像判据与内核分叉：\n${divergent.join('\n')}`);
  });

  it('对拍语料本身有区分度（全 true 或全 false 的语料证明不了任何事）', () => {
    assert.ok(NAME_CORPUS.some((s) => s.valid), '语料里要有合法名');
    assert.ok(NAME_CORPUS.some((s) => !s.valid), '语料里要有非法名');
  });
});

describe('isAbsoluteCwd：完整绝对路径判定（内核 instantiate 漏了这一条 refine）', () => {
  const accepted = [
    ['C:\\work\\repo', 'Windows 盘符 + 反斜杠'],
    ['c:/work/repo', 'Windows 盘符 + 正斜杠，小写盘符'],
    ['D:\\', '盘符根'],
    ['\\\\server\\share', 'UNC 最短形态'],
    ['\\\\server\\share\\deep\\path', 'UNC 深路径'],
    ['//server/share', 'UNC 的正斜杠写法'],
    ['\\\\?\\C:\\work', '扩展长度前缀 + 盘符'],
    ['/home/me/work', 'POSIX 绝对路径'],
    ['/', 'POSIX 根'],
    ['  /home/me  ', '两侧空白 trim 后仍是绝对路径'],
  ] as const;

  for (const [value, why] of accepted) {
    it(`收：${JSON.stringify(value)} —— ${why}`, () => {
      assert.equal(isAbsoluteCwd(value), true);
    });
  }

  const rejected = [
    ['', '空串'],
    ['   ', '全空白'],
    ['work/repo', '相对路径——会按守护进程 cwd 解析后永久落库'],
    ['./work', '显式相对'],
    ['../work', '上一级'],
    ['~/work', '波浪号：内核不做 shell 展开'],
    ['C:work', '驱动器相对路径，不是完整绝对路径'],
    ['C:', '光一个盘符'],
    ['\\work', 'Windows 上的"当前盘符根相对"，不完整'],
    ['\\\\server', 'UNC 只有主机没有共享名'],
    ['\\\\.\\PhysicalDrive0', '设备命名空间——内核 paths.ts:14 显式拒'],
  ] as const;

  for (const [value, why] of rejected) {
    it(`拒：${JSON.stringify(value)} —— ${why}`, () => {
      assert.equal(isAbsoluteCwd(value), false);
    });
  }
});

describe('teamCreateProblem：建团队的前置拦截（每条都对应内核会 400 且目录已建）', () => {
  const member = (name: string, role: 'leader' | 'worker' = 'worker'): MemberDraft => ({
    name,
    role,
    vendor: DEFAULT_MEMBER_VENDOR,
  });
  const draft = (patch: Partial<TeamCreateDraft> = {}): TeamCreateDraft => ({
    name: 'alpha',
    title: '',
    description: '',
    members: [member('worker1')],
    ...patch,
  });

  it('全合法时放行', () => {
    assert.equal(teamCreateProblem(draft()), null);
  });

  it('团队名非法 → teams.create.nameInvalid', () => {
    assert.deepEqual(teamCreateProblem(draft({ name: '研发组' })), {
      key: 'teams.create.nameInvalid',
    });
  });

  // 空数组会被 service.ts:592-594 静默回落成 [{name:'worker1'}]——
  // 用户会得到一个自己没建过的成员，而这个团队又删不掉
  it('成员为空 → teams.create.needMember（内核会静默替你造一个 worker1）', () => {
    assert.deepEqual(teamCreateProblem(draft({ members: [] })), {
      key: 'teams.create.needMember',
    });
  });

  it('成员位名非法 → teams.create.memberNameInvalid', () => {
    assert.deepEqual(teamCreateProblem(draft({ members: [member('后端')] })), {
      key: 'teams.create.memberNameInvalid',
    });
  });

  it('成员名重复 → teams.create.duplicateMember，且把重复的名字带进文案', () => {
    assert.deepEqual(teamCreateProblem(draft({ members: [member('w1'), member('w1')] })), {
      key: 'teams.create.duplicateMember',
      params: { name: 'w1' },
    });
  });

  it('两个 leader → teams.create.duplicateLeader', () => {
    assert.deepEqual(
      teamCreateProblem(draft({ members: [member('a', 'leader'), member('b', 'leader')] })),
      { key: 'teams.create.duplicateLeader' },
    );
  });

  it('一个 leader + 多个 worker 放行', () => {
    assert.equal(
      teamCreateProblem(draft({ members: [member('a', 'leader'), member('b'), member('c')] })),
      null,
    );
  });

  it('团队名的拦截优先于成员的（先让用户改最外层的那个）', () => {
    assert.deepEqual(teamCreateProblem(draft({ name: '!bad', members: [] })), {
      key: 'teams.create.nameInvalid',
    });
  });
});

describe('memberAddProblem：往已有团队加成员（坏掉的会是已有团队的 team.yaml）', () => {
  const existing = [
    { name: 'lead', role: 'leader' },
    { name: 'w1', role: 'worker' },
  ];

  it('新的合法 worker 放行', () => {
    assert.equal(memberAddProblem({ ...emptyMemberDraft(), name: 'w2' }, existing), null);
  });

  it('名字非法 → memberNameInvalid', () => {
    assert.deepEqual(memberAddProblem({ ...emptyMemberDraft(), name: 'w 2' }, existing), {
      key: 'teams.create.memberNameInvalid',
    });
  });

  it('撞上已有成员名 → duplicateMember', () => {
    assert.deepEqual(memberAddProblem({ ...emptyMemberDraft(), name: 'w1' }, existing), {
      key: 'teams.create.duplicateMember',
      params: { name: 'w1' },
    });
  });

  it('已经有 leader 时再加 leader → duplicateLeader', () => {
    assert.deepEqual(
      memberAddProblem({ name: 'lead2', role: 'leader', vendor: DEFAULT_MEMBER_VENDOR }, existing),
      { key: 'teams.create.duplicateLeader' },
    );
  });

  it('还没有 leader 时可以加 leader', () => {
    assert.equal(
      memberAddProblem({ name: 'lead', role: 'leader', vendor: DEFAULT_MEMBER_VENDOR }, [
        { name: 'w1', role: 'worker' },
      ]),
      null,
    );
  });
});

describe('instantiateProblem：实例化的前置拦截', () => {
  const draft = (cwd: string) => ({ member: 'w1', name: '', cwd, autoStart: true });

  it('cwd 为空 → cwdRequired', () => {
    assert.deepEqual(instantiateProblem(draft('   ')), { key: 'teams.instantiate.cwdRequired' });
  });

  it('cwd 是相对路径 → cwdAbsolute', () => {
    assert.deepEqual(instantiateProblem(draft('work/repo')), {
      key: 'teams.instantiate.cwdAbsolute',
    });
  });

  it('cwd 是绝对路径时放行（Agent 名留空是合法的——内核落默认名）', () => {
    assert.equal(instantiateProblem(draft('D:\\work')), null);
    assert.equal(instantiateProblem(draft('/home/me')), null);
  });
});

describe('payload 构造（strictObject：deepEqual 断言键的全集）', () => {
  it('buildMemberPayload：name/role/vendor 三键，name 经 trim', () => {
    assert.deepEqual(buildMemberPayload({ name: '  w1  ', role: 'leader', vendor: 'codex' }), {
      name: 'w1',
      role: 'leader',
      vendor: 'codex',
    });
  });

  it('buildAddMemberPayload：字段叫 name 不叫 member（写错就是 400）', () => {
    const payload = buildAddMemberPayload({ name: 'w1', role: 'worker', vendor: 'kimi' });
    assert.deepEqual(Object.keys(payload).sort(), ['name', 'role', 'vendor']);
    assert.equal(payload.name, 'w1');
  });

  it('成员名超长在构造处截断（而不是让内核 400）', () => {
    const payload = buildMemberPayload({
      name: 'a'.repeat(MEMBER_NAME_MAX + 30),
      role: 'worker',
      vendor: DEFAULT_MEMBER_VENDOR,
    });
    assert.equal(payload.name.length, MEMBER_NAME_MAX);
  });

  it('buildCreateTeamPayload：title/description 空白不带键，repos 一个都不带', () => {
    assert.deepEqual(
      buildCreateTeamPayload({
        name: '  alpha  ',
        title: '   ',
        description: '',
        members: [{ name: 'w1', role: 'worker', vendor: 'claude-code' }],
      }),
      {
        name: 'alpha',
        members: [{ name: 'w1', role: 'worker', vendor: 'claude-code' }],
      },
    );
  });

  it('buildCreateTeamPayload：title/description 有值时带键并 trim', () => {
    const payload = buildCreateTeamPayload({
      name: 'alpha',
      title: '  甲组  ',
      description: '  说明  ',
      members: [{ name: 'w1', role: 'worker', vendor: 'claude-code' }],
    });
    assert.deepEqual(Object.keys(payload).sort(), ['description', 'members', 'name', 'title']);
    assert.equal(payload.title, '甲组');
    assert.equal(payload.description, '说明');
  });

  it('buildCreateTeamPayload：name/title 超长在构造处截断', () => {
    const payload = buildCreateTeamPayload({
      name: 'a'.repeat(TEAM_NAME_MAX + 10),
      title: 'b'.repeat(TEAM_TITLE_MAX + 10),
      description: '',
      members: [{ name: 'w1', role: 'worker', vendor: 'claude-code' }],
    });
    assert.equal(payload.name.length, TEAM_NAME_MAX);
    assert.equal(payload.title?.length, TEAM_TITLE_MAX);
  });

  it('buildInstantiatePayload：名字留空不带键、autoStart 勾选不带键（内核默认就是 true）', () => {
    assert.deepEqual(
      buildInstantiatePayload({ member: 'w1', name: '   ', cwd: '  D:\\work  ', autoStart: true }),
      { member: 'w1', cwd: 'D:\\work' },
    );
  });

  it('buildInstantiatePayload：不勾 autoStart 就显式发 false', () => {
    assert.deepEqual(
      buildInstantiatePayload({ member: 'w1', name: 'alpha-w1-2', cwd: '/home/me', autoStart: false }),
      { member: 'w1', cwd: '/home/me', name: 'alpha-w1-2', autoStart: false },
    );
  });

  it('buildInstantiatePayload：name/cwd 超长在构造处截断', () => {
    const payload = buildInstantiatePayload({
      member: 'w1',
      name: 'n'.repeat(INSTANCE_NAME_MAX + 10),
      cwd: `/${'c'.repeat(CWD_MAX + 10)}`,
      autoStart: true,
    });
    assert.equal(payload.name?.length, INSTANCE_NAME_MAX);
    assert.equal(payload.cwd.length, CWD_MAX);
  });
});

describe('写请求计划（方法 + 路径 + body）', () => {
  const draft: TeamCreateDraft = {
    name: 'alpha',
    title: '',
    description: '',
    members: [{ name: 'w1', role: 'worker', vendor: 'claude-code' }],
  };

  it('建团队：POST /api/teams', () => {
    const request = createTeamRequest(draft);
    assert.equal(request.method, 'POST');
    assert.equal(request.path, '/api/teams');
  });

  it('加成员：POST /api/teams/:name/members，团队名经 encodeURIComponent', () => {
    const request = addMemberRequest('a.b-c', { name: 'w2', role: 'worker', vendor: 'codex' });
    assert.equal(request.method, 'POST');
    assert.equal(request.path, '/api/teams/a.b-c/members');
    assert.deepEqual(request.body, { name: 'w2', role: 'worker', vendor: 'codex' });
  });

  // removeMemberSchema 只收 {actor?}：body 必须是空对象而不是"没有 body"
  it('移出成员：DELETE /api/teams/:name/members/:member，body 是空对象', () => {
    const request = removeMemberRequest('alpha', 'w1');
    assert.equal(request.method, 'DELETE');
    assert.equal(request.path, '/api/teams/alpha/members/w1');
    assert.deepEqual(request.body, {});
  });

  it('实例化：POST /api/teams/:name/instantiate', () => {
    const request = instantiateRequest('alpha', {
      member: 'w1',
      name: '',
      cwd: '/home/me',
      autoStart: true,
    });
    assert.equal(request.method, 'POST');
    assert.equal(request.path, '/api/teams/alpha/instantiate');
    assert.deepEqual(request.body, { member: 'w1', cwd: '/home/me' });
  });

  it('清单路径不带任何查询参数（query 是空 strictObject，多一个就是 400）', () => {
    assert.equal(teamsListPath(), '/api/teams');
    assert.equal(teamDetailPath('alpha'), '/api/teams/alpha');
  });
});

describe('canRemoveMember：最后一名成员移不掉（service.ts:716-724）', () => {
  it('只有一名时不可移出——不给按钮，而不是给了再让内核拒', () => {
    assert.equal(canRemoveMember(1), false);
  });

  it('两名及以上可移出', () => {
    assert.equal(canRemoveMember(2), true);
    assert.equal(canRemoveMember(50), true);
  });

  it('零名也不给按钮（读到的编制是空的时候不该冒出一个删除入口）', () => {
    assert.equal(canRemoveMember(0), false);
  });
});

describe('teamInstanceCount：在册实例数聚合', () => {
  it('各成员位实例求和', () => {
    assert.equal(
      teamInstanceCount({
        members: [{ instances: [1, 2] }, { instances: [] }, { instances: [3] }],
      }),
      3,
    );
  });

  it('没有成员时是 0', () => {
    assert.equal(teamInstanceCount({ members: [] }), 0);
  });

  // unmatchedInstances 不计入：它是"对不上编制"的那一档，单独一块展示
  it('只数成员位上的实例（unmatchedInstances 由详情页单独一块展示）', () => {
    assert.equal(teamInstanceCount({ members: [{ instances: [] }] }), 0);
  });
});

describe('文案键映射与默认值', () => {
  it('角色 → 文案键；认不出的返回 null（原样直显，不猜标签）', () => {
    assert.equal(memberRoleMessageKey('leader'), 'teams.members.role.leader');
    assert.equal(memberRoleMessageKey('worker'), 'teams.members.role.worker');
    assert.equal(memberRoleMessageKey('manager'), null);
  });

  it('角色全集来自内核 TEAM_MEMBER_ROLES，每个都有文案键', () => {
    for (const role of TEAM_MEMBER_ROLES) {
      assert.notEqual(memberRoleMessageKey(role), null, role);
    }
  });

  it('新行的默认值：worker + VENDOR_IDS 首位', () => {
    assert.deepEqual(emptyMemberDraft(), {
      name: '',
      role: DEFAULT_MEMBER_ROLE,
      vendor: DEFAULT_MEMBER_VENDOR,
    });
    assert.equal(DEFAULT_MEMBER_ROLE, 'worker');
    assert.equal(DEFAULT_MEMBER_VENDOR, VENDOR_IDS[0]);
  });
});

describe('订阅装配与刷新判据', () => {
  it('编制判据认四种 team 事件', () => {
    for (const type of [
      'team.asset.created',
      'team.member.added',
      'team.member.removed',
      'team.member.instantiated',
    ]) {
      assert.equal(isTeamRosterEvent(type), true, type);
    }
  });

  // 频道消息不动编制：算进去的话一支聊得热闹的团队会让资源页反复白拉
  it('频道发言不是编制事件', () => {
    assert.equal(isTeamRosterEvent('team.channel.message'), false);
  });

  it('清单页订阅按类型过滤，详情页订阅按 teamId 过滤且 id 自命名空间', () => {
    const list = teamsListOpenInput();
    assert.equal(list.id, 'teams:list');
    assert.deepEqual(list.filter.types?.slice().sort(), [
      'team.asset.created',
      'team.member.added',
      'team.member.instantiated',
      'team.member.removed',
    ]);

    const detail = teamDetailOpenInput('alpha');
    assert.equal(detail.id, 'teams:detail:alpha');
    assert.deepEqual(detail.filter, { teamId: 'alpha' });
    assert.equal(detail.since, null);
  });
});
