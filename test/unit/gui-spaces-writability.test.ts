/**
 * 27 号票的核心判据：**三档可写性**（gui/src/spaces/spaces-logic.spaceWritePolicy）。
 *
 * 判据来源是 SPEC §12.2 / §4 与 24 号票票面第 78 行：
 * - 会话空间（conversation）：人可增删成员 + 冻结/解冻；
 * - 任务线程（task_thread）：成员**只读**——内核开线程时推导写入一次，
 *   任何手工修改都报错，所以 GUI 连按钮都不给；
 * - 项目空间（project）：成员人可增删，但状态跟着项目走（没有冻结按钮）。
 *
 * ## 这份期望表是手写的，不是拿内核函数算出来的
 *
 * 若用 `memberEditPolicy` / `spaceStatusPolicy` 反推期望值，这个测试就退化成
 * "GUI 调了内核函数"的同义反复——内核那两条规则改了它也照样绿。所以下面按
 * 规格原文把 3 kind × 3 origin × 2 status 共 18 种组合**逐格写死**，
 * 内核与 GUI 任何一侧漂移都会在这里红。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SPACE_KINDS,
  SPACE_ORIGINS,
  SPACE_STATUSES,
  type SpaceKind,
  type SpaceOrigin,
  type SpaceStatus,
} from '../../src/kernel/spaces/state-machine.js';
import {
  canTransition,
  spaceWritePolicy,
  type SpaceWritePolicy,
} from '../../gui/src/spaces/spaces-logic.js';
import { t } from '../../gui/src/i18n/index.js';

interface Cell {
  kind: SpaceKind;
  origin: SpaceOrigin;
  status: SpaceStatus;
  expected: SpaceWritePolicy;
}

const FROZEN_NOTE = 'spaces.write.frozenNote' as const;
const DERIVED_NOTE = 'spaces.write.derivedNote' as const;
const KERNEL_STATUS_NOTE = 'spaces.write.kernelStatusNote' as const;

/** 会话空间：人可增删 + 手工冻结/解冻（状态没有自动驱动源）。 */
function conversationExpectation(status: SpaceStatus): SpaceWritePolicy {
  return status === 'active'
    ? {
        canAddMember: true,
        canRemoveMember: true,
        canFreeze: true,
        canUnfreeze: false,
        memberReadonlyKey: null,
        statusNoteKey: null,
      }
    : {
        // 冻结后不可投递、历史可读；成员也不能增删，先解冻
        canAddMember: false,
        canRemoveMember: false,
        canFreeze: false,
        canUnfreeze: true,
        memberReadonlyKey: FROZEN_NOTE,
        statusNoteKey: null,
      };
}

/** 项目空间：成员人可增删；状态跟着项目走，GUI 不给冻结按钮。 */
function projectExpectation(status: SpaceStatus): SpaceWritePolicy {
  return status === 'active'
    ? {
        canAddMember: true,
        canRemoveMember: true,
        canFreeze: false,
        canUnfreeze: false,
        memberReadonlyKey: null,
        statusNoteKey: KERNEL_STATUS_NOTE,
      }
    : {
        canAddMember: false,
        canRemoveMember: false,
        canFreeze: false,
        canUnfreeze: false,
        memberReadonlyKey: FROZEN_NOTE,
        statusNoteKey: KERNEL_STATUS_NOTE,
      };
}

/** 任务线程：任何 origin、任何 status 下都是只读，且没有状态按钮。 */
const TASK_THREAD_EXPECTATION: SpaceWritePolicy = {
  canAddMember: false,
  canRemoveMember: false,
  canFreeze: false,
  canUnfreeze: false,
  memberReadonlyKey: DERIVED_NOTE,
  statusNoteKey: KERNEL_STATUS_NOTE,
};

function expectationOf(kind: SpaceKind, status: SpaceStatus): SpaceWritePolicy {
  switch (kind) {
    case 'conversation':
      return conversationExpectation(status);
    case 'project':
      return projectExpectation(status);
    case 'task_thread':
      return TASK_THREAD_EXPECTATION;
  }
}

const MATRIX: Cell[] = SPACE_KINDS.flatMap((kind) =>
  SPACE_ORIGINS.flatMap((origin) =>
    SPACE_STATUSES.map((status) => ({
      kind,
      origin,
      status,
      expected: expectationOf(kind, status),
    })),
  ),
);

describe('三档可写性：kind × origin × status 穷举', () => {
  it('穷举面本身完整（空集会说谎）', () => {
    assert.equal(SPACE_KINDS.length, 3);
    assert.equal(SPACE_ORIGINS.length, 3);
    assert.equal(SPACE_STATUSES.length, 2);
    assert.equal(MATRIX.length, 18, '3 kind × 3 origin × 2 status 必须一格不落');
  });

  for (const cell of MATRIX) {
    it(`${cell.kind} / ${cell.origin} / ${cell.status}`, () => {
      assert.deepEqual(
        spaceWritePolicy({ kind: cell.kind, origin: cell.origin, status: cell.status }),
        cell.expected,
      );
    });
  }

  it('任务线程：任何 origin、任何 status 都不给任何写按钮（内核推导，手改必报错）', () => {
    for (const origin of SPACE_ORIGINS) {
      for (const status of SPACE_STATUSES) {
        const policy = spaceWritePolicy({ kind: 'task_thread', origin, status });
        assert.equal(policy.canAddMember, false, `${origin}/${status} 不该有加成员按钮`);
        assert.equal(policy.canRemoveMember, false, `${origin}/${status} 不该有移出按钮`);
        assert.equal(policy.canFreeze, false);
        assert.equal(policy.canUnfreeze, false);
        assert.equal(policy.memberReadonlyKey, DERIVED_NOTE, '只读理由必须说清是"内核推导"');
      }
    }
  });

  it('会话空间：三种 origin 对人一视同仁（人是最高协调者，human_only 与 human_and_agent 都放行人）', () => {
    for (const origin of SPACE_ORIGINS) {
      const policy = spaceWritePolicy({ kind: 'conversation', origin, status: 'active' });
      assert.equal(policy.canAddMember, true);
      assert.equal(policy.canRemoveMember, true);
      assert.equal(policy.canFreeze, true);
    }
  });

  it('项目空间：成员可增删，但没有手工冻结/解冻（状态跟着项目走）', () => {
    for (const origin of SPACE_ORIGINS) {
      const active = spaceWritePolicy({ kind: 'project', origin, status: 'active' });
      assert.equal(active.canAddMember, true);
      assert.equal(active.canRemoveMember, true);
      assert.equal(active.canFreeze, false);
      assert.equal(active.canUnfreeze, false);
      assert.equal(active.statusNoteKey, KERNEL_STATUS_NOTE, '没有按钮就必须说明为什么');
    }
  });

  it('冻结的会话空间只剩「解冻」一个动作（成员增删会被内核拒，所以不给按钮）', () => {
    const policy = spaceWritePolicy({ kind: 'conversation', origin: 'human', status: 'frozen' });
    assert.deepEqual(
      {
        add: policy.canAddMember,
        remove: policy.canRemoveMember,
        freeze: policy.canFreeze,
        unfreeze: policy.canUnfreeze,
      },
      { add: false, remove: false, freeze: false, unfreeze: true },
    );
  });

  it('只读理由与状态说明都有对应文案（键存在且非空）', () => {
    for (const key of [FROZEN_NOTE, DERIVED_NOTE, KERNEL_STATUS_NOTE] as const) {
      assert.ok(t(key).length > 0, `${key} 必须有文案`);
    }
  });
});

describe('状态机迁移判据（借内核那张表，不在 GUI 重列）', () => {
  it('active 能冻结不能解冻；frozen 能解冻不能冻结', () => {
    assert.equal(canTransition('active', 'freeze'), true);
    assert.equal(canTransition('active', 'unfreeze'), false);
    assert.equal(canTransition('frozen', 'freeze'), false);
    assert.equal(canTransition('frozen', 'unfreeze'), true);
  });

  it('两种状态 × 两个触发器全覆盖（没有第三种状态或第三个触发器溜过去）', () => {
    const seen = SPACE_STATUSES.flatMap((status) =>
      (['freeze', 'unfreeze'] as const).map((trigger) => `${status}:${trigger}`),
    );
    assert.deepEqual(seen, [
      'active:freeze',
      'active:unfreeze',
      'frozen:freeze',
      'frozen:unfreeze',
    ]);
  });
});
