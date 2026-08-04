/** 占位实现：3B 由 impl-3b-teams 落地。契约见 ./index.tsx。 */
import { useT } from '../i18n/index.js';
import type { TeamDetailProps } from './index.js';

export function TeamDetail(_props: TeamDetailProps) {
  const t = useT();
  return <p>{t('teams.detail.loading')}</p>;
}
