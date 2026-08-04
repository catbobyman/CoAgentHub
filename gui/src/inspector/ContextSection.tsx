/**
 * Context 区（28 号票三档 3A）：任务规格 / 执行计划 / 验收方式 / 结果文档
 * 四行只读键值（原型 ExecutionInspector context 行的语义，零按钮——不虚构
 * 原型的"确认流"）。
 *
 * 数据零自拉：复用 TaskInspector 已有的任务详情请求（spec / 验收方式 / 结果文档）
 * 与 3A 新增的任务目录清单请求（plan.md 在场性；与 Files 区共用同一份）。
 * 哪个请求失败就如实展示哪个的错误——上下文的四行分属两个来源，装成一个
 * 来源反而说不清"哪半边坏了"。
 */
import type { ReactNode } from 'react';
import { useT } from '../i18n/index.js';
import {
  contextRows,
  isPlanPresent,
  type ContextBadgeTone,
  type TaskFileEntry,
} from './inspector-logic.js';
import styles from './inspector.module.css';

/** 语义色调 → 徽章类（badge 形态照状态区既有徽章）。 */
const TONE_CLASS: Record<ContextBadgeTone, string> = {
  ok: styles.badgeOk ?? '',
  accent: styles.badgeAccent ?? '',
  neutral: '',
};

export function ContextSection(props: {
  /** 任务详情里 Context 用到的三个字段；null = 详情尚未到达 */
  detail: {
    spec: string | null;
    requiresHumanAcceptance: boolean;
    result: { status: string } | null;
  } | null;
  detailError: string | null;
  /** 任务目录清单（与 Files 区共用同一份请求）；null = 尚未到达 */
  files: readonly TaskFileEntry[] | null;
  filesError: string | null;
}) {
  const t = useT();
  const { detail, detailError, files, filesError } = props;

  let body: ReactNode;
  if (detailError !== null) {
    // 缺专属键 inspector.context.loadError；这里如实复用状态区的详情错误文案
    // （同一个 GET /api/tasks/:id 失败），键补齐后换成专属文案。
    body = <p className={styles.error}>{t('inspector.status.loadError', { message: detailError })}</p>;
  } else if (filesError !== null) {
    body = <p className={styles.error}>{t('inspector.files.loadError', { message: filesError })}</p>;
  } else if (detail === null || files === null) {
    body = <p className={styles.loading}>{t('inspector.context.loading')}</p>;
  } else {
    const rows = contextRows({
      spec: detail.spec,
      planPresent: isPlanPresent(files),
      requiresHumanAcceptance: detail.requiresHumanAcceptance,
      result: detail.result,
    });
    body = (
      <dl className={styles.detailList}>
        {rows.map((row) => (
          <div key={row.id} className={styles.detailRow}>
            <dt>{t(row.labelKey)}</dt>
            <dd>
              <span className={`${styles.badge} ${TONE_CLASS[row.tone]}`}>
                {/* result.status 是内核文本，按原样透传（不猜标签） */}
                {row.value.kind === 'key' ? t(row.value.key) : row.value.text}
              </span>
            </dd>
          </div>
        ))}
      </dl>
    );
  }

  return (
    <section className={styles.section} aria-label={t('inspector.context.title')}>
      <h2 className={styles.sectionTitle}>{t('inspector.context.title')}</h2>
      {body}
    </section>
  );
}
