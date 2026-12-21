/**
 * 「这个文件解码时丢了字节」提示条（第三轮审计 P0-3）。
 *
 * 起因是一个沉默的数据损坏路径：文件带 UTF-8 BOM（明确声明自己是 UTF-8），
 * 但里面混了非法字节 —— 老实现走 `String::from_utf8_lossy`，把解不出来的
 * 字节统统换成 `U+FFFD`（界面上就是「」）。
 *
 * 后果分两步：
 *   1. 用户打开笔记看到一串「」，以为笔记本来就这么写的；
 *   2. 只要动一下（勾个待办、编辑保存），整篇按当前文本重写 ——
 *      那些「」被**永久烧进文件**，原始字节再也回不来了。
 *
 * 第 2 步是不可逆的，所以必须在第 1 步就明说。这条提示条负责这件事：
 * 讲清「哪里坏了」「为什么危险」，并禁止直接保存（编辑区会拦）。
 *
 * 为什么不自动修复：我们不知道那些字节原本是什么。猜一个编码重解，
 * 有可能把一份只有两个字节坏掉的文件整篇搞成乱码 —— 比现在更糟。
 * 唯一负责任的做法是告诉用户，让他们自己决定。
 */

import { Icon } from '@/components/Icon';
import { useDocStore } from '@/stores/doc';

export function LossyBar(): React.JSX.Element | null {
  const doc = useDocStore((s) => s.doc);
  // 只有解码器明确报告「丢了字节」才显示。正常文件一条都不占。
  if (!doc?.lossy) return null;

  return (
    <div className="lossy-bar" role="alert">
      <span className="lossy-bar__icon" aria-hidden="true">
        <Icon name="alertTriangle" size={13} />
      </span>
      <span className="lossy-bar__text">
        这个文件有无法识别的字节，正文里显示为 <code>�</code>
        <span className="lossy-bar__dim">
          （{doc.encoding.toUpperCase()} 编码）。
          直接在编辑器里保存会把「�」永久写进文件、原始字节将丢失。
        </span>
      </span>
      <span className="lossy-bar__sp" />
      <span className="lossy-bar__hint">建议先用别的编辑器确认原文件</span>
    </div>
  );
}
