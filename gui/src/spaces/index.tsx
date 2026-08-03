/**
 * 协作空间面（27 号票，SPEC §12.2 独立一行 + §4）：Spaces 清单页与空间详情页。
 *
 * 本文件是主脑放的**挂载契约**：MainView 只 import 这里的导出，props 形状
 * 由主脑钉死。27 号票实现 agent 拥有 gui/src/spaces/ 整个目录，可以把实现
 * 拆成任意子文件，但对外导出必须保持本文件的组件名与 props 不变；
 * 改契约先报主脑（同 api/contract.ts 的规矩）。
 *
 * 当前是编译存根，复用 shell 的资源页占位文案；实现落地时替换。
 */
import type { ApiClient, TimelineHub } from '../api/contract.js';
import { useT } from '../i18n/index.js';
import type { SelectedObject } from '../shell/routing.js';
import styles from '../shell/shell.module.css';

export interface SpacesMountProps {
  api: ApiClient;
  hub: TimelineHub;
  /** 详情页「进锚定对象的时间流」等导航用（空间的消息流不在本页，SPEC §12.2）。 */
  onSelect: (selected: SelectedObject) => void;
}

/** 资源库 Spaces 清单（空间详情页的入口）。 */
export function SpacesLibrary(_props: SpacesMountProps) {
  const t = useT();
  return (
    <div className={styles.placeholderPage}>
      <h2 className={styles.placeholderTitle}>{t('shell.library.spaces')}</h2>
      <p className={styles.placeholderBody}>
        {t('shell.main.libraryPlaceholder', { section: t('shell.library.spaces') })}
      </p>
    </div>
  );
}

/** 协作空间资源详情页。spaceRef 是空间 id（REST :ref）。 */
export function SpaceDetail(props: SpacesMountProps & { spaceRef: string }) {
  return (
    <div className={styles.placeholderPage}>
      <h2 className={styles.placeholderTitle}>{props.spaceRef}</h2>
    </div>
  );
}
