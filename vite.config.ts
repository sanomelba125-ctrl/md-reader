import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';

const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react()],

  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },

  // Vite options tailored for Tauri development
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: 'ws',
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },

  // 大库单独分包，首屏不加载（架构文档 §4.3 硬性规则 4）
  build: {
    target: 'chrome110',
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          // 注意：**不要**把 shiki 的全部模块塞进一个 chunk。
          // shiki 的语言包是按需 import 的，强行合并会让"按需"失效
          // （产物里会多出一个 9MB 的 vendor-shiki）。
          // 这里只合并必须同屏加载的部分，语言包保持各自的独立 chunk。
          if (id.includes('shiki') || id.includes('oniguruma') || id.includes('@shikijs')) {
            // 语言包 / 主题包各自独立分包。
            //
            // **注意真实路径**：`shiki/langs/java.mjs` 只是一个 46 字节的转发
            // 壳（`export { default } from '@shikijs/langs/java'`），真正的语法
            // 文件在 `node_modules/@shikijs/langs/dist/java.mjs`。原来的正则
            // `/(?:langs|themes)[\\/]([^\\/]+)\.m?js$/` 要求 `langs/` 后面紧跟
            // 文件名，中间多一层 `dist/` 就匹配不上 → 全部落到 `shiki-core`，
            // chunk 体积 2,227 kB（审计 P1-8 说的「按需加载没生效」就是这个）。
            //
            // 现在允许任意层 `dist/` 之类的中间目录，取**最后一段**文件名。
            const m =
              /[\\/](?:langs|themes)[\\/](?:dist[\\/])?([^\\/]+)\.m?js$/.exec(id) ??
              /[\\/](?:langs|themes)[\\/](?:dist[\\/])?([^\\/]+)[\\/][^\\/]+\.m?js$/.exec(id);
            if (m) return `shiki-${m[1].replace(/[^a-z0-9-]/gi, '-')}`;
            return 'shiki-core';
          }
          // mermaid 是**动态 import** 的（只有文档里有 mermaid 块才加载），
          // 不要归到静态 chunk，否则会被 modulepreload 提前拉一遍。
          if (id.includes('mermaid') || id.includes('cytoscape') || id.includes('d3-')) {
            return undefined;
          }
          if (id.includes('katex')) return 'vendor-katex';
          if (id.includes('codemirror') || id.includes('@lezer')) return 'vendor-codemirror';
          if (id.includes('markdown-it') || id.includes('dompurify')) return 'vendor-markdown';
          if (id.includes('react')) return 'vendor-react';
          return undefined;
        },
      },
    },
  },

  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    css: false,
  },
}));
