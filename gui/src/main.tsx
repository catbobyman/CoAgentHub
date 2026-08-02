import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './theme/tokens.css';
import { initTheme } from './theme';
import { App } from './App';

// 先落主题（恢复 localStorage 持久化的 data-theme），再挂 React 树，避免首帧无令牌。
initTheme();

const rootElement = document.getElementById('root');
if (rootElement === null) {
  // index.html 缺 #root 属于装配错误：立即炸，不静默白屏（“设了没生效且不报错”是红线）。
  throw new Error('missing #root element in index.html');
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
