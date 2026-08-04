/**
 * 房间底部 composer，三形态（room-logic 的 composerSpec 判决）：
 * - task：默认排队，勾选立即打断（同一条 REST 路径 = `coagent say task:`）；
 * - conversation：**没有 interrupt**（设计刻意如此，别加回来）;
 * - team：26 号票三档互斥——发布（默认，不唤醒）/ @成员（唤醒单人）/
 *   请协调者（Leader→Manager 兜底）。频道目标没有 interrupt。
 *
 * 断线时禁用 + 保留草稿（草稿只活在组件 state；不做本地发送队列——
 * 事件只存一份，队列会造出第二个真相源）。202 回执的 deliveredTo /
 * undelivered 必须画出来："没投出去"与"投出去了还没回"只有内核分得清。
 */
import { Fragment, useEffect, useState } from 'react';
import { useT, type MessageKey } from '../i18n/index.js';
import type { ApiClient, RoomTarget } from '../api/contract.js';
import type { KernelEvent } from '../../../src/kernel/events/types.js';
import { errorText } from '../api/error-text.js';
import {
  appendReference,
  changeReferenceOptions,
  composerRequest,
  composerSpec,
  eventReferenceOptions,
  fileReferenceOptions,
  mentionOptionsOf,
  referenceKindsFor,
  referenceToken,
  taskFilesPath,
  taskWorktreeDiffPath,
  taskWorktreesPath,
  type ChannelMode,
  type ComposerSend,
  type MentionOption,
  type ReferenceKind,
  type TaskFileEntryLike,
  type TeamView,
} from './room-logic.js';
import styles from './room.module.css';

/** 引用菜单四档的文案键（档位可用性由 referenceKindsFor 判，这里只管标签）。 */
const REFERENCE_LABEL: Record<ReferenceKind, MessageKey> = {
  file: 'room.reference.file',
  change: 'room.reference.change',
  event: 'room.reference.event',
  member: 'room.reference.member',
};

const REFERENCE_HINT: Record<ReferenceKind, MessageKey> = {
  file: 'room.reference.fileHint',
  change: 'room.reference.changeHint',
  event: 'room.reference.eventHint',
  member: 'room.reference.memberHint',
};

/** 只读投影：`GET /api/tasks/:id/files` 与 worktrees/diff 两条 3A 端点的响应子集。 */
interface FilesResponse {
  entries: TaskFileEntryLike[];
}

interface WorktreesResponse {
  worktrees: Array<{ repoName: string; state: string }>;
}

interface DiffSummaryResponse {
  files: Array<{ path: string }>;
}

interface Receipt {
  interrupt?: boolean;
  mode?: string;
  recipient?: string | null;
  resolution?: string;
  deliveredTo?: string[];
  undelivered?: Array<{ agentId: string; reason: string }>;
}

export function Composer(props: {
  target: RoomTarget;
  api: ApiClient;
  disabled: boolean;
  /** 当前时间流（引用菜单「引用事件」档的候选源；不传即该档为空） */
  events?: readonly KernelEvent[];
}) {
  const t = useT();
  const { target, api, disabled } = props;
  const spec = composerSpec(target);
  const referenceKinds = referenceKindsFor(target);

  const [text, setText] = useState('');
  const [interrupt, setInterrupt] = useState(false);
  const [mode, setMode] = useState<ChannelMode>('publish');
  const [mention, setMention] = useState('');
  const [members, setMembers] = useState<MentionOption[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);

  // ---- 引用菜单（28 号票三档 3C）------------------------------------------
  // 插入的是正文 token，不是请求字段；档位可用性见 room-logic.referenceKindsFor
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [referenceKind, setReferenceKind] = useState<ReferenceKind | null>(null);
  const [fileNames, setFileNames] = useState<string[] | null>(null);
  const [changeNames, setChangeNames] = useState<string[] | null>(null);
  const [referenceError, setReferenceError] = useState<string | null>(null);

  // 频道目标才需要成员列表（@成员 档的候选）
  useEffect(() => {
    if (target.kind !== 'team') return;
    let cancelled = false;
    void api
      .get<TeamView>(`/api/teams/${encodeURIComponent(target.name)}`)
      .then((team) => {
        if (!cancelled) setMembers(mentionOptionsOf(team));
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setError(errorText(loadError));
      });
    return () => {
      cancelled = true;
    };
  }, [api, target]);

  /**
   * 引用候选按需拉取：只有点开对应档位才发请求，且只发一次（拿到即缓存）。
   * 非 task 房间根本没有这两个端点，referenceKindsFor 已经把档位裁掉，
   * 这里再判一次 target.kind——**不发无效请求**是硬要求。
   */
  useEffect(() => {
    if (target.kind !== 'task') return;
    let cancelled = false;
    if (referenceKind === 'file' && fileNames === null) {
      void api
        .get<FilesResponse>(taskFilesPath(target.id))
        .then((response) => {
          if (!cancelled) setFileNames(fileReferenceOptions(response.entries));
        })
        .catch((loadError: unknown) => {
          if (!cancelled) setReferenceError(errorText(loadError));
        });
    }
    if (referenceKind === 'change' && changeNames === null) {
      void api
        .get<WorktreesResponse>(taskWorktreesPath(target.id))
        .then(async (response) => {
          // 只有 active 现场查得到 diff（与检查器 Changes 区同款判据）
          const active = response.worktrees.filter((worktree) => worktree.state === 'active');
          const lists = await Promise.all(
            active.map(async (worktree) => {
              const diff = await api.get<DiffSummaryResponse>(
                taskWorktreeDiffPath(target.id, worktree.repoName),
              );
              return { repoName: worktree.repoName, paths: diff.files.map((file) => file.path) };
            }),
          );
          if (!cancelled) setChangeNames(changeReferenceOptions(lists));
        })
        .catch((loadError: unknown) => {
          if (!cancelled) setReferenceError(errorText(loadError));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [api, target, referenceKind, fileNames, changeNames]);

  /** 插入一个引用 token（只改草稿正文，请求体形状不受影响）。 */
  function insertReference(kind: ReferenceKind, name: string) {
    const token = referenceToken(kind, name);
    if (token === '') return;
    setText((current) => appendReference(current, token));
    setReferenceOpen(false);
    setReferenceKind(null);
  }

  function buildSend(): ComposerSend {
    switch (target.kind) {
      case 'task':
        return { kind: 'task', taskId: target.id, text, interrupt };
      case 'conversation':
        return { kind: 'conversation', conversationId: target.id, text };
      case 'team':
        switch (mode) {
          case 'publish':
            return { kind: 'team', team: target.name, text, mode };
          case 'mention':
            return { kind: 'team', team: target.name, text, mode, mention };
          case 'coordinator':
            return { kind: 'team', team: target.name, text, mode };
        }
    }
  }

  async function send() {
    setError(null);
    let plan;
    try {
      plan = composerRequest(buildSend());
    } catch (validationError) {
      setError(errorText(validationError));
      return;
    }
    setBusy(true);
    try {
      const response = await api.post<Receipt>(plan.path, plan.body);
      setReceipt(response);
      setText('');
      setInterrupt(false);
    } catch (requestError) {
      // 发送失败直显内核中文错误；草稿原样保留
      setError(errorText(requestError));
    } finally {
      setBusy(false);
    }
  }

  const placeholder =
    spec.form === 'task'
      ? t('room.composer.placeholderTask')
      : spec.form === 'conversation'
        ? t('room.composer.placeholderConversation')
        : t('room.composer.placeholderTeam');

  const modeHint =
    mode === 'publish'
      ? t('room.composer.publishHint')
      : mode === 'mention'
        ? t('room.composer.mentionHint')
        : t('room.composer.coordinatorHint');

  const modeLabel = (option: ChannelMode): string =>
    option === 'publish'
      ? t('room.channel.mode.publish')
      : option === 'mention'
        ? t('room.channel.mode.mention')
        : t('room.channel.mode.coordinator');

  /** 某一档展开后的候选列表：null = 还在拉，[] = 这一档现在没有可引用的对象。 */
  function referenceOptions(kind: ReferenceKind): Array<{ key: string; label: string; name: string }> | null {
    switch (kind) {
      case 'file':
        return fileNames === null
          ? null
          : fileNames.map((name) => ({ key: name, label: name, name }));
      case 'change':
        return changeNames === null
          ? null
          : changeNames.map((name) => ({ key: name, label: name, name }));
      case 'event':
        return eventReferenceOptions(props.events ?? []).map((option) => ({
          key: String(option.seq),
          label: option.label,
          name: option.label,
        }));
      case 'member':
        return members === null
          ? null
          : members.map((option) => ({
              key: option.value,
              label: option.agent,
              name: option.agent,
            }));
    }
  }

  function referenceList(kind: ReferenceKind) {
    const options = referenceOptions(kind);
    if (options === null) {
      // 读失败如实展示内核错误体（不退化成"加载中"，那会让人一直等一个不会来的列表）
      return referenceError !== null ? (
        <span className={styles.errorLine}>{referenceError}</span>
      ) : (
        <span className={styles.composerHint}>{t('room.reference.loading')}</span>
      );
    }
    if (options.length === 0) return <span className={styles.composerHint}>{t('room.reference.empty')}</span>;
    return (
      <div className={styles.menuOptions}>
        {options.map((option) => (
          <button
            key={option.key}
            type="button"
            className={styles.menuOption}
            role="menuitem"
            onClick={() => insertReference(kind, option.name)}
          >
            {option.label}
          </button>
        ))}
      </div>
    );
  }

  return (
    <div className={styles.composerShell}>
      <div className={styles.composer}>
        <textarea
          className={styles.composerTextarea}
          value={text}
          onChange={(input) => setText(input.target.value)}
          placeholder={placeholder}
          aria-label={t('room.composer.label')}
          disabled={disabled || busy}
        />
        <div className={styles.composerRow}>
          {spec.hasInterrupt ? (
            <label className={styles.checkboxRow} title={t('room.composer.interruptHint')}>
              <input
                type="checkbox"
                checked={interrupt}
                disabled={disabled || busy}
                onChange={(input) => setInterrupt(input.target.checked)}
              />
              {t('room.composer.interruptToggle')}
            </label>
          ) : null}
          {spec.hasInterrupt && !interrupt ? (
            <span className={styles.composerHint}>{t('room.composer.queueHint')}</span>
          ) : null}

          {spec.channelModes !== null ? (
            <>
              <div className={styles.modeGroup} role="radiogroup" aria-label={t('room.composer.modeGroupLabel')}>
                {spec.channelModes.map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={mode === option}
                    className={styles.modeButton}
                    disabled={disabled || busy}
                    onClick={() => setMode(option)}
                  >
                    {modeLabel(option)}
                  </button>
                ))}
              </div>
              <span className={styles.composerHint}>{modeHint}</span>
              {mode === 'mention' ? (
                members === null ? (
                  <span className={styles.composerHint}>{t('room.composer.membersLoading')}</span>
                ) : members.length === 0 ? (
                  // 一个活实例都没有 = 这一档现在谁也 @ 不到。给空下拉的话，人会以为
                  // 是自己没选中，而真相是这个团队还没起过成员。
                  <span className={styles.composerHint}>{t('room.composer.mentionEmpty')}</span>
                ) : (
                  <label className={styles.checkboxRow}>
                    {t('room.composer.mentionLabel')}
                    <select
                      className={styles.select}
                      value={mention}
                      disabled={disabled || busy}
                      onChange={(input) => setMention(input.target.value)}
                    >
                      <option value="" />
                      {members.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.slot === null
                            ? option.agent
                            : t('room.composer.mentionOption', { agent: option.agent, slot: option.slot })}
                        </option>
                      ))}
                    </select>
                  </label>
                )
              ) : null}
            </>
          ) : null}

          {/* 引用菜单：与打断勾选/频道三档同排，spacer 之前 */}
          <div className={styles.menuWrap}>
            <button
              type="button"
              className={styles.button}
              aria-expanded={referenceOpen}
              disabled={disabled || busy}
              onClick={() => {
                setReferenceOpen(!referenceOpen);
                setReferenceKind(null);
              }}
            >
              {t('room.reference.open')}
            </button>
            {referenceOpen ? (
              <div className={`${styles.menu} ${styles.menuUp}`} role="menu" aria-label={t('room.reference.menuLabel')}>
                {referenceKinds.map((kind) => (
                  <Fragment key={kind}>
                    <button
                      type="button"
                      className={`${styles.menuItem} ${styles.menuItemPlain}`}
                      role="menuitem"
                      aria-expanded={referenceKind === kind}
                      onClick={() => setReferenceKind(referenceKind === kind ? null : kind)}
                    >
                      <span>{t(REFERENCE_LABEL[kind])}</span>
                      <small>{t(REFERENCE_HINT[kind])}</small>
                    </button>
                    {referenceKind === kind ? referenceList(kind) : null}
                  </Fragment>
                ))}
              </div>
            ) : null}
          </div>

          <span className={styles.composerSpacer} />
          {disabled ? <span className={styles.composerHint}>{t('room.composer.disabledHint')}</span> : null}
          <button
            type="button"
            className={`${styles.button} ${styles.buttonPrimary}`}
            disabled={disabled || busy || text.trim() === ''}
            onClick={() => void send()}
          >
            {t('room.composer.send')}
          </button>
        </div>
      </div>

      {error !== null ? <p className={styles.errorLine}>{error}</p> : null}

      {receipt !== null ? (
        <div className={styles.receipt} aria-label={t('room.composer.receiptTitle')}>
          {receipt.interrupt === true ? <span>{t('room.composer.receiptInterrupt')}</span> : null}
          {typeof receipt.mode === 'string' ? (
            <span>
              {t('room.composer.receiptMode', {
                mode:
                  receipt.mode === 'publish' || receipt.mode === 'mention' || receipt.mode === 'coordinator'
                    ? modeLabel(receipt.mode)
                    : receipt.mode,
              })}
            </span>
          ) : null}
          {typeof receipt.recipient === 'string' ? (
            <span>{t('room.channel.recipient', { name: receipt.recipient })}</span>
          ) : null}
          {receipt.resolution === 'team_has_no_leader_fallback_manager' ? (
            <span>{t('room.channel.resolution.fallbackManager')}</span>
          ) : receipt.resolution === 'team_leader' ? (
            <span>{t('room.channel.resolution.team_leader')}</span>
          ) : null}
          {Array.isArray(receipt.deliveredTo) && receipt.deliveredTo.length > 0 ? (
            <span>{t('room.composer.receiptDelivered', { names: receipt.deliveredTo.join(', ') })}</span>
          ) : (
            <span>{t('room.composer.receiptNone')}</span>
          )}
          {Array.isArray(receipt.undelivered)
            ? receipt.undelivered.map((entry) => (
                <span key={entry.agentId} className={styles.receiptBad}>
                  {t('room.composer.receiptUndelivered', { name: entry.agentId, reason: entry.reason })}
                </span>
              ))
            : null}
        </div>
      ) : null}
    </div>
  );
}
