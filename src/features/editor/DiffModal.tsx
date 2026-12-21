/**
 * 冲突差异视图（P1-5，架构 §5.3 / F28）。
 *
 * 以前这里用 `window.open('', '_blank')` 加一段裸 `<pre>`：
 *   - 弹出来的是**浏览器窗口**，不是应用内；在 Tauri 里 `window.open` 走的是
 *     新 WebView，样式、主题、字体全都跟主窗口对不上，深色主题下直接白底刺眼；
 *   - 只给出磁盘版原文，**看不到差异在哪**——用户要自己一行行比对；
 *   - 拿不到滚动同步、没有行号、不能折叠未改动的段落。
 *
 * 审计要求「差异视图用 CodeMirror merge」（架构文档第 337 行），所以这里用
 * `@codemirror/merge` 的 `MergeView`：左（a）磁盘版本，右（b）我正在编辑的内容，
 * 改动块按增/删/改分色标出，未改动段落自动折叠。
 *
 * 全部动态 import —— `@codemirror/merge` 和 `@codemirror/view` 加起来不小，
 * 而 99% 的会话根本不会碰到保存冲突，不该为它付首屏代价。
 */

import { useEffect, useRef } from 'react';

import { useOverlay } from '@/components/useOverlay';

export interface DiffModalProps {
  /** 磁盘上的版本（`conflict.currentContent`，可能为 null 表示文件太大没给预览） */
  diskContent: string | null;
  /** 我正在编辑器里的版本 */
  myContent: string;
  /** 磁盘版本的行数/编码等元信息，显示在标题栏里 */
  meta?: string;
  theme: 'dark' | 'light' | 'sepia';
  onClose: () => void;
}

export function DiffModal({ diskContent, myContent, meta, theme, onClose }: DiffModalProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  /** 弹窗容器（焦点陷阱范围） */
  const boxRef = useRef<HTMLDivElement>(null);
  /** MergeView 实例，卸载时一定要 destroy，否则里面的两个 EditorView 会留着事件监听 */
  const viewRef = useRef<{ destroy: () => void } | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;

    void (async () => {
      const [mergeMod, viewMod, stateMod, mdMod] = await Promise.all([
        import('@codemirror/merge'),
        import('@codemirror/view'),
        import('@codemirror/state'),
        import('@codemirror/lang-markdown'),
      ]);
      if (cancelled) return;

      const { MergeView } = mergeMod;
      const { EditorView, lineNumbers } = viewMod;
      const { EditorState } = stateMod;
      const { markdown, markdownLanguage } = mdMod;

      const dark = theme === 'dark';
      /** 两个编辑器共用的外观：透明底 + 跟随主题的字体色，边框交给外层 CSS */
      const base = [
        EditorView.theme(
          {
            '&': { height: '100%', fontSize: '12.4px', backgroundColor: 'transparent' },
            '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.6', overflow: 'auto' },
            '.cm-content': { padding: '8px 0' },
            '.cm-gutters': {
              background: 'transparent',
              borderRight: '1px solid var(--line2)',
              color: 'var(--dim2)',
            },
            '.cm-line': { color: 'var(--fg)' },
          },
          { dark },
        ),
        EditorView.editable.of(false),
        EditorState.readOnly.of(true),
        lineNumbers(),
        markdown({ base: markdownLanguage, codeLanguages: [] }),
      ];

      const view = new MergeView({
        a: { doc: diskContent ?? '', extensions: base },
        b: { doc: myContent, extensions: base },
        parent: host,
        // 未改动段落折叠掉：Markdown 笔记动辄几百行，真正改的往往只有几行，
        // 全量展开用户就得自己找。margin 留 2 行上下文，minSize 保证短距离不折。
        collapseUnchanged: { margin: 2, minSize: 4 },
        // b 是"我的版本"，允许把 b 的改动应用回 a —— 但本对话框只做只读对照，
        // 具体的采用/放弃由下面的「强制覆盖」「取消」两个按钮决定，
        // 所以这里不显示逐块的 revert 箭头，免得用户以为点了就会写盘。
        highlightChanges: true,
        gutter: true,
      });
      viewRef.current = view;
    })();

    return () => {
      cancelled = true;
      viewRef.current?.destroy();
      viewRef.current = null;
    };
  }, [diskContent, myContent, theme]);

  // Esc 关闭（第四轮审计 P1-1）。
  //
  // 以前这里挂的是**冒泡阶段**的 `window.addEventListener('keydown', onKey)`，
  // 自己 `preventDefault()` 了却没 `stopPropagation()` —— 于是 Esc 既能关掉
  // 这个弹窗，又会继续冒泡到 `App.tsx` 的 `view.zenExit`，把底层的编辑/专注
  // 模式一起退掉。现在改走覆盖层栈：它在 `window` 的**捕获阶段**监听，
  // `stopPropagation()` + `stopImmediatePropagation()` 之后谁都收不到，
  // 「Esc 只关最上面那一层」变成代码可读的事实，不再依赖注册顺序。
  // 焦点在 CodeMirror 内部也没问题 —— 捕获阶段从 window 往下走，比 CM 的
  // 监听器更早，而 CM 的 `stopPropagation` 拦不住已经执行过的捕获监听器。
  useOverlay({
    id: 'diff-modal',
    onEscape: onClose,
    container: () => boxRef.current,
  });

  return (
    <div className="modal-wrap diff-modal-wrap" onMouseDown={onClose}>
      <div
        className="modal diff-modal"
        role="dialog"
        aria-modal="true"
        aria-label="差异对比"
        ref={boxRef}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h3>差异对比</h3>
        <div className="m-body diff-body">
          <div className="diff-legend">
            <span className="diff-side">左：磁盘上的版本</span>
            <span className="diff-side">右：你正在编辑的内容</span>
            {meta && <span className="diff-meta">{meta}</span>}
          </div>
          {diskContent === null ? (
            <p className="diff-empty">
              这个文件比较大，后端没有回传磁盘版本的正文，无法在这里逐行对比。
              如果确认要覆盖，请用「强制覆盖」（旧内容仍会备份）。
            </p>
          ) : (
            <div className="diff-host" ref={hostRef} />
          )}
        </div>
        <div className="m-foot">
          <button className="mini-btn" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
