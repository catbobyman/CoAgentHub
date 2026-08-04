/** 占位实现：3C 由 impl-3c-search 落地。契约见 ./index.tsx。 */
import { useT } from '../i18n/index.js';
import type { SearchLayerProps } from './index.js';

export function SearchLayer(props: SearchLayerProps) {
  const t = useT();
  if (!props.open) return null;
  return <p>{t('search.loading')}</p>;
}
