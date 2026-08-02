import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * 内核默认监听端口。
 *
 * 数值来源：`src/shared/config.ts` 的 `DEFAULT_PORT = 7317`（该文件注释明言
 * "改动会破坏已有 CLI/GUI 书签，只在 major 版本改"）。这里不直接 import 它，
 * 因为 config.ts 顶层依赖 node:fs / 数据目录解析（见 16-api-surface.md §5，
 * 属"浏览器必炸"一档）——把内核模块图拖进 Vite 配置得不偿失，故镜像数值并
 * 以本注释锚定唯一真相源；若 DEFAULT_PORT 变更，此处需同步。
 */
const KERNEL_DEV_TARGET = 'http://127.0.0.1:7317';

export default defineConfig({
  plugins: [react()],
  build: {
    // 产物进仓库根 dist/gui：内核 express 从这里做静态托管 + SPA fallback
    //（test/integration/gui-static.test.ts 锁的形态），npm 包 files 已含 dist。
    outDir: '../dist/gui',
    emptyOutDir: true,
  },
  server: {
    // 开发期：Vite dev server 只管前端资源，/api 与 /ws 代理到本机内核守护。
    // 注意鉴权仍由内核执法（cookie / Bearer），代理不做任何豁免。
    proxy: {
      '/api': { target: KERNEL_DEV_TARGET },
      '/ws': { target: KERNEL_DEV_TARGET, ws: true },
      // /auth 也要走代理：开发期 Set-Cookie 必须落在 Vite origin 上，
      // 否则后续经代理的 /api、/ws 请求不会带凭据（16 号票记过账的缺口）。
      '/auth': { target: KERNEL_DEV_TARGET },
    },
  },
});
