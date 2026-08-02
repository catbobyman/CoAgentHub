/**
 * 侧栏底部：Kernel 状态行（GET /api/status 的 daemon 摘要）+ 全局急停入口。
 *
 * 急停（P1 裁决归 16 号票）：两步确认（明示"将停止全部活动任务与 Agent"）→
 * POST /api/emergency-stop {all:true}。失败响应必须从 error.details.summary
 * 挖出部分成功摘要展示——内核在有 failures 时抛 500 但摘要完整
 * （见 16-api-surface.md §1.6），部分成功 ≠ 完全失败。
 */
import { useState } from 'react';
import type { ApiClient } from '../api/contract.js';
import { ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { KernelDaemonSummary } from './useShellData.js';
import styles from './shell.module.css';

/** EmergencyStopSummary 里本组件消费的部分（src/kernel/emergency/service.ts）。 */
interface StopSummaryShape {
  counts: { pausedTasks: number; stoppedAgents: number };
  failures: unknown[];
}

function asStopSummary(value: unknown): StopSummaryShape | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as { counts?: { pausedTasks?: unknown; stoppedAgents?: unknown }; failures?: unknown };
  if (
    typeof candidate.counts?.pausedTasks === 'number' &&
    typeof candidate.counts?.stoppedAgents === 'number' &&
    Array.isArray(candidate.failures)
  ) {
    return { counts: candidate.counts as StopSummaryShape['counts'], failures: candidate.failures };
  }
  return null;
}

type StopState =
  | { phase: 'idle' }
  | { phase: 'confirming' }
  | { phase: 'running' }
  | { phase: 'done'; text: string }
  | { phase: 'failed'; lines: string[] };

export interface KernelFooterProps {
  kernel: KernelDaemonSummary | null;
  api: ApiClient;
  refreshKernel: () => void;
}

export function KernelFooter(props: KernelFooterProps) {
  const t = useT();
  const [stop, setStop] = useState<StopState>({ phase: 'idle' });

  async function runStop(): Promise<void> {
    setStop({ phase: 'running' });
    try {
      const summary = await props.api.post<StopSummaryShape>('/api/emergency-stop', { all: true });
      setStop({
        phase: 'done',
        text: t('shell.emergency.done', {
          tasks: summary.counts.pausedTasks,
          agents: summary.counts.stoppedAgents,
        }),
      });
    } catch (error) {
      const lines: string[] = [];
      // 部分成功摘要埋在 details.summary：先展示它，再展示错误文案
      const partial =
        error instanceof ApiError ? asStopSummary(error.details?.['summary']) : null;
      if (partial !== null) {
        lines.push(
          t('shell.emergency.partial', {
            tasks: partial.counts.pausedTasks,
            agents: partial.counts.stoppedAgents,
            failures: partial.failures.length,
          }),
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      lines.push(t('shell.emergency.failed', { message }));
      setStop({ phase: 'failed', lines });
    } finally {
      props.refreshKernel();
    }
  }

  return (
    <>
      <div className={styles.kernelRow}>
        <span
          className={
            props.kernel === null
              ? `${styles.statusDot} ${styles.statusDotMuted}`
              : props.kernel.status === 'running'
                ? styles.statusDot
                : `${styles.statusDot} ${styles.statusDotWarn}`
          }
        />
        <span>
          {props.kernel === null
            ? t('shell.kernel.unknown')
            : t('shell.kernel.status', { status: props.kernel.status })}
        </span>
        {props.kernel !== null ? (
          <span className={styles.kernelVersion}>{props.kernel.version}</span>
        ) : null}
        {stop.phase === 'idle' ? (
          <button
            type="button"
            className={styles.emergencyButton}
            onClick={() => setStop({ phase: 'confirming' })}
          >
            {t('shell.emergency.button')}
          </button>
        ) : null}
      </div>

      {stop.phase === 'confirming' ? (
        <div className={styles.emergencyPanel} role="alertdialog" aria-label={t('shell.emergency.confirmTitle')}>
          <span className={styles.emergencyTitle}>{t('shell.emergency.confirmTitle')}</span>
          <span>{t('shell.emergency.confirmText')}</span>
          <div className={styles.emergencyActions}>
            <button type="button" className={styles.emergencyConfirm} onClick={() => void runStop()}>
              {t('shell.emergency.confirm')}
            </button>
            <button
              type="button"
              className={styles.emergencyCancel}
              onClick={() => setStop({ phase: 'idle' })}
            >
              {t('shell.emergency.cancel')}
            </button>
          </div>
        </div>
      ) : null}

      {stop.phase === 'running' ? (
        <div className={styles.emergencyResult}>{t('shell.emergency.running')}</div>
      ) : null}

      {stop.phase === 'done' ? (
        <div className={styles.emergencyResult}>
          <span>{stop.text}</span>
          <button
            type="button"
            className={styles.emergencyCancel}
            onClick={() => setStop({ phase: 'idle' })}
          >
            {t('shell.emergency.dismiss')}
          </button>
        </div>
      ) : null}

      {stop.phase === 'failed' ? (
        <div className={styles.emergencyResult}>
          {stop.lines.map((line, index) => (
            // 首行可能是部分成功摘要（非错误色），末行是错误文案
            <span key={index} className={index === stop.lines.length - 1 ? styles.emergencyResultError : undefined}>
              {line}
            </span>
          ))}
          <button
            type="button"
            className={styles.emergencyCancel}
            onClick={() => setStop({ phase: 'idle' })}
          >
            {t('shell.emergency.dismiss')}
          </button>
        </div>
      ) : null}
    </>
  );
}
