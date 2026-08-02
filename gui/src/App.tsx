/**
 * 刻意最小的外壳占位：顶部一行 + 左树 / 主视图 / 检查器三栏空容器。
 * 真正的组件（左树、A 时间流、TaskMetaBar、检查器）由后续实现替换本文件。
 * 地基纪律在此示范：文案全走 t()，样式全走语义令牌（App.module.css）。
 */
import { useT } from './i18n';
import styles from './App.module.css';

export function App() {
  const t = useT();
  return (
    <div className={styles.shell}>
      <header className={styles.topbar}>
        <h1 className={styles.title}>{t('app.title')}</h1>
        <span className={styles.subtitle}>{t('shell.topbar.subtitle')}</span>
      </header>
      <nav className={styles.tree} aria-label={t('shell.tree.label')}>
        <p className={styles.placeholder}>{t('shell.tree.placeholder')}</p>
      </nav>
      <main className={styles.main} aria-label={t('shell.main.label')}>
        <p className={styles.placeholder}>{t('shell.main.placeholder')}</p>
      </main>
      <aside className={styles.inspector} aria-label={t('shell.inspector.label')}>
        <p className={styles.placeholder}>{t('shell.inspector.placeholder')}</p>
      </aside>
    </div>
  );
}
