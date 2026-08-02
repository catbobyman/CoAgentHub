/**
 * 全局连接横幅（P0-6）：
 * - connection = reconnecting → "连接已断开，正在重连"（首连 connecting 不算断线，
 *   这条语义在 store 的 connectionLost 里就定了，这里只消费）；
 * - 任一订阅 backfillRemaining > 0 → "正在补收 N 条"（N = 全部订阅之和；
 *   计数语义在 store：latestSeq - deliveredSeq，追平清零）。
 */
import { useSyncExternalStore } from 'react';
import type { TimelineHub } from '../api/contract.js';
import { useT } from '../i18n/index.js';
import styles from './shell.module.css';

export function ConnectionBanner(props: { hub: TimelineHub }) {
  const t = useT();
  const state = useSyncExternalStore(props.hub.subscribe, props.hub.getState, props.hub.getState);

  let backfillTotal = 0;
  for (const id of Object.keys(state.subscriptions)) {
    backfillTotal += props.hub.backfillRemaining(id);
  }

  if (state.connection === 'reconnecting') {
    return (
      <div className={styles.banner} role="status">
        {t('shell.banner.reconnecting')}
      </div>
    );
  }
  if (backfillTotal > 0) {
    return (
      <div className={`${styles.banner} ${styles.bannerBackfill}`} role="status">
        {t('ws.backfilling', { count: backfillTotal })}
      </div>
    );
  }
  return null;
}
