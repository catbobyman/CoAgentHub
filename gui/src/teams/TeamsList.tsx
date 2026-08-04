/** 占位实现：3B 由 impl-3b-teams 落地。契约见 ./index.tsx。 */
import { useT } from '../i18n/index.js';
import type { TeamsMountProps } from './index.js';

export function TeamsLibrary(_props: TeamsMountProps) {
  const t = useT();
  return <p>{t('teams.list.loading')}</p>;
}
