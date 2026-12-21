/**
 * N04：`[[wiki 链接]]` 的解析与落地。
 *
 * markdown-it 阶段只生成 `href="文件名.md"` 和 `data-wiki="文件名"`——
 * 它不知道 workspace 里有什么。真正的「按文件名找文件」在这里做：
 *
 * 1. 精确匹配文件名（不含路径）→ 命中即用
 * 2. 同名多个 → 优先取和当前文档同目录的，其次路径最短的
 * 3. 找不到 → 标记 `.missing`，点击时提示而不是跳到空白页
 *
 * 解析结果同时留给 N10 反向链接用（谁引用了谁）。
 */

import { isMarkdownPath, stripMdExt } from '@/app/paths';

export interface WikiTarget {
  /** 原始写的名字（可能不含 .md） */
  name: string;
  /** 解析到的相对路径；null 表示找不到 */
  path: string | null;
  anchor: string;
}

/** 从已知 md 路径里为 wiki 名找目标 */
export function findWikiTarget(
  name: string,
  knownMd: Set<string>,
  currentDoc: string,
): WikiTarget['path'] {
  // P2-1：扩展名识别统一走 `@/app/paths`，不再手写只认两个扩展名的正则。
  // wiki 名可能写成「笔记」也可能写成「笔记.md」/「笔记.mdown」，两种都要认。
  const wantWithMd = isMarkdownPath(name) ? name : `${name}.md`;
  const wantBare = stripMdExt(name);

  const base = (p: string) => {
    const seg = p.split('/');
    return seg[seg.length - 1] ?? p;
  };

  const candidates: string[] = [];
  for (const p of knownMd) {
    const b = base(p);
    if (b === wantWithMd || b === name || stripMdExt(b) === wantBare) {
      candidates.push(p);
    }
  }
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0] ?? null;

  // 多个同名：优先同目录
  const curDir = currentDoc.includes('/') ? currentDoc.slice(0, currentDoc.lastIndexOf('/')) : '';
  const sameDir = candidates.filter((p) => {
    const d = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
    return d === curDir;
  });
  if (sameDir.length > 0) {
    return sameDir.sort((a, b) => a.length - b.length)[0] ?? null;
  }
  // 其次路径最浅（层级少）
  return candidates.sort((a, b) => {
    const da = a.split('/').length;
    const db = b.split('/').length;
    return da !== db ? da - db : a.length - b.length;
  })[0] ?? null;
}

export interface WikiResolution {
  name: string;
  /** 解析到的路径，null = 缺失 */
  path: string | null;
  anchor: string;
}

/** 取 rel 路径所在目录（含结尾 `/`，根目录时返回空串） */
function dirOf(rel: string): string {
  const i = rel.lastIndexOf('/');
  return i < 0 ? '' : rel.slice(0, i + 1);
}

/**
 * 把根相对路径换算成「相对于当前文档目录」的路径。
 *
 * 必须这么做：链接分流（classifyLink）拿到 href 后会再按当前文档目录解析一次，
 * 直接塞根相对路径会被二次拼接成 `a/b/a/b/x.md`。
 */
export function relFromDoc(currentDoc: string, targetRel: string): string {
  const from = dirOf(currentDoc).split('/').filter(Boolean);
  const to = targetRel.split('/').filter(Boolean);

  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i += 1;

  const up = '../'.repeat(from.length - i);
  const down = to.slice(i).join('/');
  return `${up}${down}` || targetRel;
}

/**
 * 把 DOM 里所有 wikilink 解析成真实路径。
 *
 * 就地改写 `href`（换算成当前文档相对路径），让既有的链接分流
 * （decorateLinks）能正常处理点击。
 * 返回解析清单，供反向链接和「缺失链接」统计使用。
 */
export function resolveWikiLinks(
  container: ParentNode,
  knownMd: Set<string> | undefined,
  currentDoc: string,
): WikiResolution[] {
  const anchors = container.querySelectorAll<HTMLAnchorElement>('a.wikilink');
  const out: WikiResolution[] = [];
  if (anchors.length === 0) return out;

  anchors.forEach((a) => {
    const name = a.dataset.wiki ?? a.textContent ?? '';
    const anchor = a.dataset.anchor ?? '';
    const found = knownMd ? findWikiTarget(name, knownMd, currentDoc) : null;
    out.push({ name, path: found, anchor });

    if (found) {
      const href = relFromDoc(currentDoc, found);
      a.href = anchor ? `${href}#${anchor}` : href;
      a.removeAttribute('data-wiki');
      a.title = `打开 ${found}`;
    } else {
      // 找不到就保持原 href，但标上 missing 供样式和点击处理识别
      a.classList.add('missing');
      a.title = `找不到「${name}」。可能文件名不对，或不在当前工作区里。`;
      a.dataset.wikiMissing = name;
    }
  });

  return out;
}