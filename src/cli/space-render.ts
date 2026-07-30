import { formatFields, type Field } from './format.js';

/**
 * 协作空间的人类可读渲染（24 号票）。
 *
 * 与 project-render.ts 同款纪律：**这里没有任何业务判断**——谁能改成员、
 * 什么时候冻结、可达不可达，全在内核的领域服务里；渲染层只把结果说清楚。
 */

export interface SpaceMemberView {
  type: string;
  id: string;
  /** 谁把它加进来的：human / agent:<id> / kernel（票上第 11 条：审计要分得开） */
  addedBy: string;
  addedAt: string;
}

export interface SpaceView {
  id: string;
  title: string;
  kind: string;
  origin: string;
  status: string;
  createdBy: string;
  subjectType: string;
  subjectId: string;
  createdAt: string;
  updatedAt: string;
}

export interface SpaceDetailView {
  space: SpaceView;
  members: SpaceMemberView[];
  nextCursor: { type: string; id: string } | null;
  memberCount: number;
}

const KIND_LABEL: Record<string, string> = {
  conversation: '会话空间',
  project: '项目空间',
  task_thread: '任务线程',
};

const ORIGIN_LABEL: Record<string, string> = {
  kernel: '内核自动',
  human: '人建的',
  agent: 'Agent 建的',
};

const STATUS_LABEL: Record<string, string> = {
  active: '在用',
  frozen: '已冻结',
};

export const spaceKindLabel = (kind: string): string => KIND_LABEL[kind] ?? kind;
export const spaceOriginLabel = (origin: string): string => ORIGIN_LABEL[origin] ?? origin;
export const spaceStatusLabel = (status: string): string => STATUS_LABEL[status] ?? status;

/** 成员引用的显示形态与 CLI 入参完全一致，复制粘贴就能用。 */
export const memberRefOf = (member: { type: string; id: string }): string =>
  member.type === 'human' ? 'human' : `${member.type}:${member.id}`;

export function renderSpaceTable(spaces: SpaceView[]): string {
  if (spaces.length === 0) {
    return (
      '当前没有协作空间。\n' +
      '  建一个：coagent space create "后端小队" --agent <名称> --agent <名称>\n' +
      '  （派单会自动开出任务线程空间，`coagent do` 会自动开出人机频道空间。）'
    );
  }
  const lines = spaces.map(
    (space) =>
      `${space.id}  ${space.title}\n` +
      `    ${spaceKindLabel(space.kind)} / ${spaceOriginLabel(space.origin)} / ` +
      `${spaceStatusLabel(space.status)}　锚定 ${space.subjectType}:${space.subjectId}`,
  );
  return [`共 ${spaces.length} 个协作空间：`, '', ...lines].join('\n');
}

export function renderSpaceDetail(detail: SpaceDetailView): string {
  const { space } = detail;
  const fields: Field[] = [
    ['空间', `${space.title}（${space.id}）`],
    ['类型', spaceKindLabel(space.kind)],
    ['来源', `${spaceOriginLabel(space.origin)}（创建者 ${space.createdBy}）`],
    ['状态', spaceStatusLabel(space.status)],
    ['锚定对象', `${space.subjectType}:${space.subjectId}`],
    ['成员数', String(detail.memberCount)],
  ];
  const memberLines = detail.members.map(
    (member) => `  ${memberRefOf(member)}　由 ${member.addedBy} 加入于 ${member.addedAt}`,
  );
  return [
    formatFields(fields),
    '',
    '成员：',
    ...(memberLines.length > 0 ? memberLines : ['  （空）']),
    // 分页没走完必须说出来：把一页当全部正是本项目栽过四次的那个坑
    ...(detail.nextCursor !== null
      ? [
          '',
          `还有更多成员未显示（已显示 ${detail.members.length} / ${detail.memberCount}）。` +
            `用 --limit 调大，或按游标继续：--after ${memberRefOf(detail.nextCursor)}`,
        ]
      : []),
    '',
    spaceNextStep(space),
  ].join('\n');
}

/** 下一步该干什么。空间的意义就是"谁能跟谁说话"，所以这里直说。 */
export function spaceNextStep(space: SpaceView): string {
  if (space.status === 'frozen') {
    if (space.kind === 'task_thread') {
      return '这条任务线程已收尾：历史可读，不再投递。要继续这件事请新派一个任务。';
    }
    if (space.kind === 'project') {
      return `项目已暂停或收工，空间随之冻结。让它跑起来：coagent project resume ${space.subjectId}`;
    }
    return `已冻结，不再投递。要继续沟通：coagent space unfreeze ${space.id}`;
  }
  if (space.kind === 'task_thread') {
    return '成员由内核维护（派单方 + 承接方），改不了——要换人请改派或新派一个任务。';
  }
  return (
    `加人：coagent space add ${space.id} agent:<名称>\n` +
    `看谁能跟谁说话：coagent space reach agent:<甲> agent:<乙>`
  );
}
