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
import { useEffect, useState } from 'react';
import { useT } from '../i18n/index.js';
import type { ApiClient, RoomTarget } from '../api/contract.js';
import { errorText } from '../api/error-text.js';
import {
  composerRequest,
  composerSpec,
  mentionOptionsOf,
  type ChannelMode,
  type ComposerSend,
  type MentionOption,
  type TeamView,
} from './room-logic.js';
import styles from './room.module.css';

interface Receipt {
  interrupt?: boolean;
  mode?: string;
  recipient?: string | null;
  resolution?: string;
  deliveredTo?: string[];
  undelivered?: Array<{ agentId: string; reason: string }>;
}

export function Composer(props: { target: RoomTarget; api: ApiClient; disabled: boolean }) {
  const t = useT();
  const { target, api, disabled } = props;
  const spec = composerSpec(target);

  const [text, setText] = useState('');
  const [interrupt, setInterrupt] = useState(false);
  const [mode, setMode] = useState<ChannelMode>('publish');
  const [mention, setMention] = useState('');
  const [members, setMembers] = useState<MentionOption[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);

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
