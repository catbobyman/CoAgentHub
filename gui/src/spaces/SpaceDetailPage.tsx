/**
 * 协作空间资源详情页（27 号票验收 2、5、6；SPEC §12.2 独立一行）。
 *
 * 数据面：`GET /api/spaces/:ref`（SpaceRecord + 第一页成员 + SQL 聚合 memberCount）
 * 与 `GET /api/spaces/:ref/members`（keyset 续页）。
 *
 * 页面上有什么、为什么：
 * - **锚定对象可点进 A 时间流**：空间自己没有消息流（SPEC §12.2 明写），
 *   这是本页唯一的"看消息"出口；
 * - **成员逐行显示 addedBy 与 addedAt**：「每个成员是谁加进来的」是 SPEC 点名
 *   的要求，也是 24 号票审计双落点的后一半（成员行上的 added_by）；
 * - **memberCount 用响应字段**（SQL 聚合），窗口没列全时如实提示——把窗口内
 *   条数当总数是 17 号票踩过的坑；
 * - 写动作按三档可写性分档执法，判据在 spaces-logic.spaceWritePolicy。
 *
 * 实时：`spaces:detail:<空间 id>` 订阅按 subject 关联字段 + space.* 类型过滤，
 * 事件只当刷新铃（不做乐观更新）。
 */
import { useEffect, useMemo, useState } from 'react';
import { useT, formatDateTime, formatNumber } from '../i18n/index.js';
import { errorText } from '../api/error-text.js';
import { useApiGet, useLiveEvents } from '../dashboard/hooks.js';
import { SectionStatus, ToneBadge, TruncationNotice } from './bits.js';
import { MemberRemoveButton, SpaceWriteControls } from './MemberAdmin.js';
import {
  MEMBERS_PAGE_LIMIT,
  appendMemberPage,
  isMemberWindowTruncated,
  memberKey,
  memberRefText,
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
  spaceWritePolicy,
  subjectSelection,
  type MemberCursorView,
  type SpaceDetailResponse,
  type SpaceMemberView,
  type SpaceMembersResponse,
  type SpaceView,
} from './spaces-logic.js';
import type { SpacesMountProps } from './types.js';
import styles from './spaces.module.css';

/** 续页状态：第一页来自详情响应，这里只装"翻出来的后续页"。 */
interface MemberTail {
  members: SpaceMemberView[];
  nextCursor: MemberCursorView | null;
  memberCount: number;
}

function MemberRow(props: {
  member: SpaceMemberView;
  spaceId: string;
  api: SpacesMountProps['api'];
  canRemove: boolean;
}) {
  const t = useT();
  const { member } = props;
  return (
    <div className={styles.row}>
      {/* 引用形态与 CLI 一致，可直接粘进 coagent space remove */}
      <span className={styles.rowMain}>{memberRefText(member)}</span>
      <ToneBadge tone="neutral" label={t(spaceMemberTypeMessageKey(member.type))} />
      {props.canRemove ? (
        <MemberRemoveButton
          api={props.api}
          spaceId={props.spaceId}
          member={{ type: member.type, id: member.id }}
        />
      ) : null}
      {/* 审计两件事逐行摆出来：谁加的、什么时候加的 */}
      <span className={styles.rowAudit}>
        <span>{t('spaces.members.addedBy', { actor: member.addedBy })}</span>
        <span>{t('spaces.members.addedAt', { time: formatDateTime(new Date(member.addedAt)) })}</span>
      </span>
    </div>
  );
}

/** 详情主体：空间已解析出来（subjectType/subjectId 已知），订阅与分页在这一层。 */
function SpaceBody(props: SpacesMountProps & { space: SpaceView }) {
  const t = useT();
  const { api } = props;

  const events = useLiveEvents(props.hub, spaceDetailOpenInput(props.space));
  const version = useMemo(() => spaceRefreshVersion(events), [events]);

  const detail = useApiGet<SpaceDetailResponse>(
    api,
    spaceDetailPath(props.space.id, MEMBERS_PAGE_LIMIT),
    version,
  );

  const [tail, setTail] = useState<MemberTail | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [tailError, setTailError] = useState<string | null>(null);

  // 事件刷新即作废续页：新的第一页可能已经把它们包含进来了，
  // 留着会让同一个成员在屏上出现两次（去重也救不了顺序）。
  useEffect(() => {
    setTail(null);
    setTailError(null);
  }, [version]);

  const space = detail.data?.space ?? props.space;
  const basePage = detail.data?.members ?? [];
  const members = tail === null ? basePage : appendMemberPage(basePage, tail.members);
  const nextCursor = tail === null ? (detail.data?.nextCursor ?? null) : tail.nextCursor;
  // memberCount 一律取响应字段（SQL 聚合），永远不是 members.length
  const memberCount = tail?.memberCount ?? detail.data?.memberCount ?? 0;
  const truncated = isMemberWindowTruncated(members.length, memberCount, nextCursor);

  const policy = spaceWritePolicy(space);

  async function loadMoreMembers(): Promise<void> {
    if (nextCursor === null) return;
    setLoadingMore(true);
    setTailError(null);
    try {
      const page = await api.get<SpaceMembersResponse>(
        spaceMembersPath(space.id, { after: nextCursor, limit: MEMBERS_PAGE_LIMIT }),
      );
      setTail((previous) => ({
        members: appendMemberPage(previous?.members ?? [], page.members),
        nextCursor: page.nextCursor,
        memberCount: page.memberCount,
      }));
    } catch (error: unknown) {
      setTailError(errorText(error));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <>
      {/*
        标题栏画在这一层而不是外层：外层那次解析只跑一次（不带 version），
        把状态徽章留在它上面的话，冻结之后头部还写着「进行中」、下面的明细却
        已经是「已冻结」——同一屏上两个权威，正是本项目要根除的那类分叉。
      */}
      <header className={styles.pageHeader}>
        <h2 className={styles.pageTitle}>{space.title}</h2>
        <ToneBadge tone="neutral" label={t(spaceKindMessageKey(space.kind))} />
        <ToneBadge
          tone={spaceStatusTone(space.status)}
          label={t(spaceStatusMessageKey(space.status))}
        />
      </header>
      <section className={styles.section} aria-label={space.title}>
        <SectionStatus
          loading={detail.loading}
          errorMessage={detail.error?.message ?? null}
          loadingKey="spaces.detail.loading"
          errorKey="spaces.detail.loadError"
          empty={false}
          emptyKey="spaces.list.empty"
        />
        <dl className={styles.detailList}>
          <div className={styles.detailRow}>
            <dt>{t('spaces.detail.field.id')}</dt>
            <dd className={styles.mono}>{space.id}</dd>
          </div>
          <div className={styles.detailRow}>
            <dt>{t('spaces.detail.field.kind')}</dt>
            <dd>{t(spaceKindMessageKey(space.kind))}</dd>
          </div>
          <div className={styles.detailRow}>
            <dt>{t('spaces.detail.field.origin')}</dt>
            <dd>
              <ToneBadge
                tone={spaceOriginTone(space.origin)}
                label={t(spaceOriginMessageKey(space.origin))}
              />
            </dd>
          </div>
          <div className={styles.detailRow}>
            <dt>{t('spaces.detail.field.status')}</dt>
            <dd>
              <ToneBadge
                tone={spaceStatusTone(space.status)}
                label={t(spaceStatusMessageKey(space.status))}
              />
            </dd>
          </div>
          <div className={styles.detailRow}>
            <dt>{t('spaces.detail.field.createdBy')}</dt>
            {/* 内核的 actor 串（human / agent:<id>）原样展示 */}
            <dd className={styles.mono}>{space.createdBy}</dd>
          </div>
          <div className={styles.detailRow}>
            <dt>{t('spaces.detail.field.subject')}</dt>
            <dd>
              <button
                type="button"
                className={styles.inlineButton}
                onClick={() => props.onSelect(subjectSelection(space.subjectType, space.subjectId))}
              >
                {t('spaces.detail.openSubject', {
                  subject: t(spaceSubjectMessageKey(space.subjectType)),
                })}
              </button>{' '}
              <span className={styles.mono}>{space.subjectId}</span>
            </dd>
          </div>
          <div className={styles.detailRow}>
            <dt>{t('spaces.detail.field.createdAt')}</dt>
            <dd>{formatDateTime(new Date(space.createdAt))}</dd>
          </div>
          <div className={styles.detailRow}>
            <dt>{t('spaces.detail.field.updatedAt')}</dt>
            <dd>{formatDateTime(new Date(space.updatedAt))}</dd>
          </div>
        </dl>
        {/* SPEC §12.2：空间的消息流不在此页，只给进锚定对象时间流的入口 */}
        <p className={styles.note}>{t('spaces.detail.noStream')}</p>
      </section>

      <section className={styles.section} aria-label={t('spaces.members.title')}>
        <h3 className={styles.sectionTitle}>
          {t('spaces.members.title')}
          <span className={styles.count}>
            {t('spaces.members.count', { count: formatNumber(memberCount) })}
          </span>
        </h3>

        <SectionStatus
          loading={detail.loading && detail.data === null}
          errorMessage={tailError ?? (detail.data === null ? (detail.error?.message ?? null) : null)}
          loadingKey="spaces.members.loading"
          errorKey="spaces.members.loadError"
          empty={detail.data !== null && members.length === 0}
          emptyKey="spaces.members.empty"
        />

        {members.length > 0 ? (
          <div className={styles.list}>
            {members.map((member) => (
              <MemberRow
                key={memberKey(member)}
                member={member}
                spaceId={space.id}
                api={api}
                canRemove={policy.canRemoveMember}
              />
            ))}
          </div>
        ) : null}

        {/* 窗口没列全就明说，并给出继续翻的入口 */}
        {truncated ? (
          <TruncationNotice>
            {t('spaces.members.truncated', {
              shown: formatNumber(members.length),
              count: formatNumber(memberCount),
            })}
          </TruncationNotice>
        ) : null}
        {nextCursor !== null ? (
          <div className={styles.actionRow}>
            <button
              type="button"
              className={styles.button}
              disabled={loadingMore}
              onClick={() => void loadMoreMembers()}
            >
              {loadingMore ? t('spaces.members.loadingMore') : t('spaces.members.loadMore')}
            </button>
          </div>
        ) : null}

        <SpaceWriteControls
          api={api}
          space={space}
          policy={policy}
          knownMembers={members.map((member) => ({ type: member.type, id: member.id }))}
          membersTruncated={truncated}
        />
      </section>
    </>
  );
}

/**
 * 协作空间资源详情页。`spaceRef` 是空间 id；内核的 `:ref` 也认
 * `conversation:<…>` / `task:<…>` / `project:<…>`，左树与清单页传的是 id。
 *
 * 先解析出空间本体再挂订阅（WS 过滤只认 subject 的关联字段，而它藏在详情里），
 * 与 AgentDetail 的两段式同款。
 */
export function SpaceDetail(props: SpacesMountProps & { spaceRef: string }) {
  const resolve = useApiGet<SpaceDetailResponse>(props.api, spaceDetailPath(props.spaceRef));
  const space = resolve.data?.space ?? null;

  return (
    <div className={styles.page}>
      {space === null ? (
        <>
          <header className={styles.pageHeader}>
            <h2 className={styles.pageTitle}>{props.spaceRef}</h2>
          </header>
          <section className={styles.section} aria-label={props.spaceRef}>
            <SectionStatus
              loading={resolve.loading}
              errorMessage={resolve.error?.message ?? null}
              loadingKey="spaces.detail.loading"
              errorKey="spaces.detail.loadError"
              empty={false}
              emptyKey="spaces.list.empty"
            />
          </section>
        </>
      ) : (
        <SpaceBody
          key={space.id}
          space={space}
          api={props.api}
          hub={props.hub}
          onSelect={props.onSelect}
        />
      )}
    </div>
  );
}
