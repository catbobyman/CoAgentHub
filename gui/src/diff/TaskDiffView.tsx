/** 占位实现：3A 由 impl-3a-view 落地。契约见 ./index.tsx。 */
import { useT } from '../i18n/index.js';
import type { TaskDiffViewProps } from './index.js';

export function TaskDiffView(_props: TaskDiffViewProps) {
  const t = useT();
  return <p>{t('diff.loading')}</p>;
}
