/**
 * 创建面共用的小型展示件：内核错误体的原样还原块。
 *
 * 票面第 6 条：失败时用 toErrorShape 还原错误体**原样展示**——code / message /
 * details 三样都要看得见（急停部分成功的摘要就埋在 details.summary 里，
 * 只显示 message 会把部分成功显示成完全失败）。
 */
import type { ApiErrorShape } from '../api/contract.js';
import { useT, type MessageKey } from '../i18n/index.js';
import styles from './create.module.css';

export function ErrorShapeBox(props: { titleKey: MessageKey; shape: ApiErrorShape }) {
  const t = useT();
  return (
    <div className={styles.errorBox} role="alert">
      <span className={styles.errorTitle}>{t(props.titleKey)}</span>
      <span className={styles.errorCode}>{props.shape.code}</span>
      <span>{props.shape.message}</span>
      {props.shape.details !== undefined ? (
        <pre className={styles.errorDetails} aria-label={t('create.error.detailsLabel')}>
          {JSON.stringify(props.shape.details, null, 2)}
        </pre>
      ) : null}
    </div>
  );
}
