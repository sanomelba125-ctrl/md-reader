import React from 'react';
import ReactDOM from 'react-dom/client';

import App from './App';
import { applyPlatformAttr } from './app/platform';
// P1-8：这里**不要**静态 import katex 的 CSS。
//
// `katex/dist/katex.min.css` 是 28.8KB，而它一旦出现在静态依赖图里，
// rolldown 会把整个 `vendor-katex` chunk（258.9KB JS + 28.8KB CSS）写进
// `index.html` 的 modulepreload —— 也就是说**一篇公式都没有的文档**也要先
// 下载 288KB 才能看到正文。审计点名的那 252.8KB 就是这个。
//
// 现在 CSS 跟着 `import('katex')` 一起在 `src/render/math.ts` 里按需加载：
// 只有文档里真的出现了 `$…$` / `$$…$$` 才会请求。
import './styles/global.css';
import './styles/doc.css';
import './styles/m3.css';
import './styles/m4.css';
import './styles/m5.css';
import './styles/m7.css';
import './styles/m8.css';
// v3.2 移动端：整份 CSS 的每条规则都以 `html[data-platform='android']` 开头，
// 桌面端 `<html>` 上没有这个属性，所以一条都不会命中（见文件的头注释）。
import './styles/mobile.css';

// 必须在 React 挂载前写好 `data-platform`：移动壳子与 mobile.css 都靠它分流，
// 晚一帧就会先按桌面排版闪一下再跳成手机版（400px 宽下那一下很显眼）。
applyPlatformAttr();

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('找不到 #root 容器，index.html 可能被改坏了');
}

ReactDOM.createRoot(rootEl).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
