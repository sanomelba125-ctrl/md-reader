/**
 * 正文顶部的轻面包屑（第十五轮 U3）。
 *
 * 解决的问题很具体：文件树是**可折叠**的，用户切到一篇藏在三层目录里的
 * 笔记之后，侧栏可能整片都是折起来的 —— 光看正文根本不知道自己在哪个
 * 文件、旁边还有哪些同级笔记。侧栏的「定位当前文档」解决「树在哪里」，
 * 这条面包屑解决「我是谁、我旁边还有谁」。
 *
 * 三条设计约束：
 *
 *  1. **只在工作区内的文档上出现**。单文件模式（拖进来 / 双击 .md）没有
 *     父根，画一条只有文件名的横条纯属浪费一行高度 —— 那时候直接不渲染。
 *  2. **目录段可点，文件名段不可点**。点目录段弹一个紧凑下拉，列出该目录
 *     下的直接子 md（同级文章才是用户想横向切换的对象）；文件名段点了
 *     没有任何合理动作，就做成纯文本。
 *  3. **下拉必须进覆盖层栈**。它是浮层，`Esc` 要关它、不能穿透到专注模式；
 *     焦点也要圈在下拉里。用 `useOverlay` 而不是自己监听 `keydown` ——
 *     全项目只有一张栈，自己监听会跟别的浮层抢键。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { FileEntry } from '@/backend';
import { stripMdExt } from '@/app/paths';
import { Icon } from '@/components/Icon';
import { useOverlay } from '@/components/useOverlay';

export interface BreadcrumbBarProps {
  /** 文档相对当前根的路径，例如 `a/b/c.md`；为空表示不在工作区内 */
  docRelPath: string;
  /** 当前根的显示名（面包屑第一段） */
  rootName: string;
  /** 当前根下的全部文件（用 `rel` 过滤同级 md） */
  files: FileEntry[];
  /** 当前文档的绝对路径，用于在下拉里标出「就是这篇」 */
  docPath: string;
  /** 点下拉里的某一篇 */
  onPickFile: (f: FileEntry) => void;
  /** R15-F3：这篇是否已收藏 */
  starred: boolean;
  /** R15-F3：切换收藏状态 */
  onToggleStar: () => void;
}

/** 下拉菜单的最大高度：再高就把正文挤没了，超出部分内部滚动 */
const MENU_MAX_HEIGHT = 320;

/** 一段面包屑：`rel` 是它自己的相对路径（根段为空串） */
interface Crumb {
  /** 显示名 */
  label: string;
  /** 该目录的相对路径；空串代表根 */
  rel: string;
}

export function BreadcrumbBar(props: BreadcrumbBarProps): React.JSX.Element | null {
  const { docRelPath, rootName, files, docPath, onPickFile, starred, onToggleStar } = props;

  /** 当前展开下拉的那一段（null = 没开） */
  const [openRel, setOpenRel] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  /*
   * 拼接面包屑。
   *
   * `a/b/c.md` → `[根, a, a/b]` + 末段文件名。
   * 注意末段的 `label` 用 `stripMdExt`，但**不参与菜单过滤**（它不是目录）。
   */
  const crumbs = useMemo<Crumb[]>(() => {
    const parts = docRelPath.split('/').filter(Boolean);
    if (parts.length === 0) return [];
    const dirs = parts.slice(0, -1);
    const out: Crumb[] = [{ label: rootName, rel: '' }];
    for (let i = 0; i < dirs.length; i += 1) {
      out.push({ label: dirs[i]!, rel: dirs.slice(0, i + 1).join('/') });
    }
    return out;
  }, [docRelPath, rootName]);

  const fileName = useMemo(() => {
    const parts = docRelPath.split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1]! : '';
  }, [docRelPath]);

  /*
   * 下拉里的候选：该目录的**直接**子 md。
   *
   * `f.dir` 是完整相对目录名（`a/b`），根层文件是空串 —— 所以判「直接子」
   * 比的是 `f.dir === rel`，不能用 `startsWith`（那样会把整棵子树都列出来）。
   */
  const entries = useMemo<FileEntry[]>(() => {
    if (openRel === null) return [];
    return files
      .filter((f) => f.isMd && f.dir === openRel)
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  }, [files, openRel]);

  const close = useCallback(() => setOpenRel(null), []);

  // 下拉打开时登记一层覆盖层：Esc 只关它、不穿透到专注模式/编辑模式
  useOverlay({
    id: 'doc-crumb-menu',
    active: openRel !== null,
    onEscape: close,
    container: () => menuRef.current,
  });

  /*
   * 点外面关闭。
   *
   * 用 `mousedown` 而不是 `click`：`click` 要等鼠标抬起，用户按住拖动时
   * 下拉会跟着位移，看起来像卡住了。捕获阶段挂，顺序才不受冒泡干扰。
   */
  useEffect(() => {
    if (openRel === null) return;
    const onDown = (e: MouseEvent): void => {
      const t = e.target;
      if (!(t instanceof Node)) return;
      if (menuRef.current?.contains(t)) return;
      if (boxRef.current?.contains(t)) return;
      close();
    };
    document.addEventListener('mousedown', onDown, true);
    return () => document.removeEventListener('mousedown', onDown, true);
  }, [openRel, close]);

  // 切文档时把下拉收起来：路径变了还开着，列的是上一篇的同级文件
  useEffect(() => {
    setOpenRel(null);
  }, [docRelPath]);

  /*
   * 单文件模式 / 没有任何目录信息时**整条不渲染**。
   *
   * 这里多守一层 `crumbs.length === 0`：`docRelPath` 为空说明这篇不在任何根
   * 之下（`ReaderPane` 传的就是空串），画出来只会是一条空的横线。
   */
  if (crumbs.length === 0) return null;

  return (
    <div className="doc-crumb-wrap" ref={boxRef}>
      <nav className="doc-crumb" aria-label="文档路径">
        {crumbs.map((c, i) => (
          <span className="doc-crumb-seg" key={`${c.rel}#${i}`}>
            {i > 0 && <span className="doc-crumb-sep" aria-hidden="true">/</span>}
            <button
              className={`doc-crumb-btn${openRel === c.rel ? ' on' : ''}`}
              title={`查看「${c.label}」里的笔记`}
              aria-haspopup="menu"
              aria-expanded={openRel === c.rel}
              onClick={() => setOpenRel((v) => (v === c.rel ? null : c.rel))}
            >
              {c.label}
            </button>
          </span>
        ))}
        <span className="doc-crumb-sep" aria-hidden="true">/</span>
        <span className="doc-crumb-file" title={fileName}>
          {stripMdExt(fileName)}
          {/*
            第八轮 P2：扩展名不能写死 `.md`。

            工作区里允许四种扩展名（`MD_EXTS`：md / markdown / mdown / mkd），
            而且用户在资源管理器里改过名的文件完全可能是 `.markdown`。
            以前这里硬编码 `.md`，用户看到的面包屑是 `读书笔记.markdown.md`
            —— 多出一个凭空出现的后缀，还会以为应用改了他的文件。
            真实扩展名的算法：从原文件名里剥掉 `stripMdExt` 去掉的那一段。
            对没有扩展名的文件（`stripMdExt` 原样返回）这段是空串，不会画出多余的段。
          */}
          <span className="doc-crumb-ext">{fileName.slice(stripMdExt(fileName).length)}</span>
        </span>
        {/*
         * R15-F3：收藏开关。
         *
         * 放在面包屑末端而不是顶栏：顶栏那一排按钮是「全局动作」（侧栏、搜索、
         * 主题……），而收藏是**针对当前这一篇**的，和「我在哪、我旁边有谁」
         * 是同一类信息，贴着文件名放语义更顺。
         *
         * `aria-pressed` 而不是换文案：读屏软件听到的是「收藏文档，切换按钮，
         * 已按下」，比「取消收藏」这种反向文案更不容易理解成「现在没收藏」。
         */}
        <span className="doc-crumb-spacer" />
        <button
          className={`doc-crumb-star${starred ? ' on' : ''}`}
          aria-label={starred ? '取消收藏' : '收藏文档'}
          aria-pressed={starred}
          title={starred ? '已收藏（点击取消）' : '收藏这篇（侧栏可按收藏筛选）'}
          onClick={onToggleStar}
        >
          <Icon name={starred ? 'starFilled' : 'star'} size={13} />
        </button>
      </nav>

      {openRel !== null && (
        <div
          className="doc-crumb-menu"
          role="menu"
          aria-label="同目录笔记"
          ref={menuRef}
          style={{ maxHeight: MENU_MAX_HEIGHT }}
        >
          {entries.length === 0 && <div className="doc-crumb-empty">这个目录里没有笔记</div>}
          {entries.map((f) => {
            const cur = f.path === docPath;
            return (
              <button
                key={f.path}
                className={`doc-crumb-item${cur ? ' on' : ''}`}
                role="menuitem"
                title={f.rel}
                aria-current={cur ? 'page' : undefined}
                onClick={() => {
                  close();
                  if (!cur) onPickFile(f);
                }}
              >
                <span className="doc-crumb-item-name">{stripMdExt(f.name)}</span>
                {cur && <Icon name="check" size={12} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
