/** 占位实现：3A 由 impl-3a-view 落地。契约见 ./index.tsx。 */
import { useT } from '../i18n/index.js';
import type { TaskFileViewProps } from './index.js';

export function TaskFileView(_props: TaskFileViewProps) {
  const t = useT();
  return <p>{t('diff.file.loading')}</p>;
}
