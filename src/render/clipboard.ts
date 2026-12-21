/**
 * 剪贴板工具（R11）。
 *
 * 单独成一个模块是为了打破循环依赖：`pipeline.ts` 要用 `math.ts` 的
 * `renderMath`，而 `math.ts` 的「复制 LaTeX」按钮又要写剪贴板 ——
 * 如果这个函数留在 `pipeline.ts`，两个模块就互相 import 了。
 *
 * `pipeline.ts` 仍然 re-export 它，既有调用方（`Reader.tsx`、`App.tsx`）
 * 不用改 import 路径。
 */

/** 复制到剪贴板（带降级：Clipboard API → 临时 textarea + execCommand） */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 走降级 */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
