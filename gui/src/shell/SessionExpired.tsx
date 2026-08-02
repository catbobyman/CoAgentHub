/**
 * 会话失效全屏态：任何 REST 401 都收敛到这里。
 *
 * 内核 401 的中文 message 按原样展示——它已经指路 `coagent gui`
 * （重新换票据的唯一入口在 CLI，GUI 侧不做任何凭据处理）。
 */
import { useT } from '../i18n/index.js';
import styles from './shell.module.css';

export function SessionExpired(props: { message: string }) {
  const t = useT();
  return (
    <div className={styles.sessionScreen}>
      <div className={styles.sessionCard} role="alert">
        <h1 className={styles.sessionTitle}>{t('shell.session.title')}</h1>
        <p className={styles.sessionMessage}>{props.message}</p>
        <button
          type="button"
          className={styles.sessionButton}
          onClick={() => location.reload()}
        >
          {t('shell.session.reload')}
        </button>
      </div>
    </div>
  );
}
