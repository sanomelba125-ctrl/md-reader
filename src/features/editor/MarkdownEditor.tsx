/**
 * Markdown 编辑器（M5，F27）。
 *
 * 基于 CodeMirror 6：
 *   - Markdown 语法高亮
 *   - 行号
 *   - 查找替换（Ctrl+F）
 *   - 撤销栈
 *   - 大文件性能
 *
 * CodeMirror 全部动态 import，不打进首屏。
 */

import { useEffect, useRef } from 'react';
import type { Compartment, Extension } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

export type EditorTheme = 'dark' | 'light' | 'sepia';

export interface EditorProps {
  /** 初始内容 */
  value: string;
  /** 内容变化 */
  onChange: (value: string) => void;
  /** Ctrl+S */
  onSave?: () => void;
  /** Esc */
  onEscape?: () => void;
  /** 主题 */
  theme: EditorTheme;
  /** 只读 */
  readOnly?: boolean;
  /**
   * P1-1：编辑器滚动时回报「视口顶部是第几行」（1 基）。
   *
   * 由 MarkdownEditor 自己算而不是让外层去 querySelector：CodeMirror 的
   * 滚动容器 `.cm-scroller` 是它内部创建的，外层拿不到引用；而且
   * 行号必须走 CM 的坐标换算（折行时视觉行 ≠ 文档行）。
   */
  onScrollLine?: (line: number) => void;
  /**
   * R15-F4：粘贴板里带了图片。
   *
   * 由上层负责落盘（`docSavePastedImage`）再回插路径 —— 编辑器本身
   * 不碰后端，也不该知道 assets 目录长什么样。
   */
  onPasteImage?: (file: File) => void;
  /**
   * P1-1：编辑器就绪时把句柄交给外层，用于「预览滚动 → 编辑器跟随」。
   * 卸载时传 null。
   *
   * P2-3：句柄扩成完整的 `EditorHandle` —— 换文档时外层必须能调
   * `resetDoc()` 把 CodeMirror 的 `EditorState`（含撤销栈）整个换掉。
   */
  onReady?: (handle: EditorHandle | null) => void;
}

/**
 * P2-3：对外暴露的编辑器句柄。
 *
 * 以前 `onReady` 只交出一个 `{ scrollToLine }`，外层没有别的能力 —— 于是
 * 「换文档」只能靠 `value` 变化 → `setValue` → `dispatch({changes})` 把新内容
 * **替换**进去。这样撤销栈是同一份：用户在 A 文档打了字，切到 B，按 Ctrl+Z
 * 就把 A 的旧文本撤销进 B 里，再 Ctrl+S 就把 A 的内容写进了 B 文件 ——
 * 数据损坏级缺陷（审计 P2-3）。
 */
export interface EditorHandle {
  destroy: () => void;
  /**
   * 外部替换内容，**保留**撤销历史。
   *
   * 只用于"内容和当前一样 / 用户自己打字后回流"这类不需要隔离历史的场景。
   * 换文档、载入历史版本、点还原一律用 `resetDoc`。
   */
  setValue: (v: string) => void;
  /**
   * P2-3：整篇换掉文档并**丢弃撤销历史**。
   *
   * 实现是 `view.setState(EditorState.create(...))` —— 新 state 里是全新的
   * `history()` 扩展，实例和旧 state 没有关系，`Ctrl+Z` 不可能退到别的文档
   * 的内容。扩展集走同一个 `buildExtensions`，所以语法高亮、快捷键、
   * 滚动上报这些行为和创建时完全一致；主题/只读用的 `Compartment` 实例复用，
   * 之后 `setReadOnly` / `applyTheme` 照常生效。
   */
  resetDoc: (text: string) => void;
  focus: () => void;
  getValue: () => string;
  /** P1-1：把编辑器滚到指定源码行（1 基） */
  scrollToLine: (line: number, opts?: { focusCursor?: boolean }) => void;
  /**
   * R15-U2：编辑器视口首行对应的源码行号（1 基）。
   *
   * 退出编辑模式时读它写进 `readJumpLine`，让阅读区滚到同一位置 ——
   * 「编辑到第三屏，按 Esc 回阅读」应该还在第三屏，而不是回到文首或上次读到的位置。
   */
  getTopLine: () => number;
  /**
   * R15-F4：在光标处插入一段文字（替换选中内容），光标落到片段末尾。
   *
   * 专供粘贴截图后插入 `![alt](assets/xxx.png)`。走 `dispatch` 而不是
   * `setValue`：插入是一次**可撤销的编辑**，用户按 Ctrl+Z 能撤掉图片引用
   * 而不会连带撤掉前面写的一段正文。
   */
  insertAtCursor: (text: string) => void;
  /**
   * P2-2：运行时切换只读。
   *
   * 必须走 `Compartment` 重新配置：`EditorView.editable` 是 extension，
   * 只在 `EditorState.create` 那一刻生效。之前这里是一个空 effect
   * （`void readOnly;`），所以「锁定时编辑器变只读」根本没实现 ——
   * 审计 P2-2 点名的「EditPane 只读联动」就是这一处。
   */
  setReadOnly: (v: boolean) => void;
  /** 运行时切换主题（同样是 Compartment 重配置） */
  applyTheme: (t: EditorTheme) => void;
  /**
   * R16-3：把当前选区包进一对行内标记（`**`、`*`、`` ` ``、`~~`）。
   *
   * 与 Ctrl+B / Ctrl+I 走的是同一个 `wrapInlineMarker`，所以同样是**幂等**的：
   * 已经是粗体再点一次就拆掉。格式条按钮要用它 —— 如果格式条自己拼
   * `'**' + 选中 + '**'` 再 `insertAtCursor`，连点两次会变成 `****字****`。
   *
   * 只读时是空操作（返回 false），按钮虽然也 disabled，但键盘和程序调用
   * 都可能绕过 UI，所以里面再挡一道。
   */
  wrapInline: (marker: string) => boolean;
  /**
   * R16-3：给选中的每一行加/去一个行首前缀（`> `、`- [ ] `）。
   *
   * 语义是「幂等切换」：
   *   - 选中范围内**所有**非空行都已有该前缀 → 全部去掉；
   *   - 否则只给**还没有**的行加上（已经有的保持原样，不会变成 `> > `）。
   *
   * 一次 `dispatch` 提交，所以 Ctrl+Z 一步就能整体撤销（格式条上那 8 颗
   * 按钮都靠这条：用户点错了不该要按八次撤销）。
   */
  toggleLinePrefix: (prefix: string) => boolean;
}

/**
 * R11-P10：把选区包进一对标记，已经包着就拆掉。
 *
 * 与「选中就替换成 `**选中**`」的区别是**幂等**：连按两次 Ctrl+B 应该
 * 回到原样，而不是变成 `****字****`。所以先看选区两侧紧邻的标记，
 * 已经是标记就直接删掉；否则插入标记并把**中间的文字重新选中** ——
 * 让用户可以接着按 Ctrl+I 叠斜体。
 *
 * 为什么不用 `@codemirror/commands` 的 `toggleComment` 之类：那些是按语法树
 * 找注释边界，Markdown 的行内强调不是注释，行为对不上。
 */
/**
 * R12-P2-4：改用 `state.changeByRange` 而不是手工拼 changes + 映射选区。
 *
 * 旧实现自己收集 `changes[]` 与 `next[]`，再 `es.create(...)` 一次性提交。
 * 单光标下没问题，**多光标就错位**：CodeMirror 的 change 是「原点文档坐标」，
 * 而选区是「应用完本事务之后的坐标」。第一个光标插入了 4 个字符，
 * 第二个光标（在它右边）的 `anchor` 却还按原点算，于是落点整体左移 4。
 * `changeByRange` 的契约正好把这两件事分开：`changes` 用原点坐标、
 * `range` 用它自己那处 change 应用后的坐标，内部负责把后续范围逐个 map 过去。
 */
function wrapInlineMarker(
  view: EditorView,
  marker: string,
  es: CmModules['state']['EditorSelection'],
): boolean {
  const { state } = view;
  const mlen = marker.length;

  const spec = state.changeByRange((range) => {
    const text = state.sliceDoc(range.from, range.to);
    const before = state.sliceDoc(Math.max(0, range.from - mlen), range.from);
    const after = state.sliceDoc(range.to, Math.min(state.doc.length, range.to + mlen));

    // 情况一：选区自己就包含成对标记（选中了 `**粗**`）
    if (text.length >= mlen * 2 && text.startsWith(marker) && text.endsWith(marker)) {
      const inner = text.slice(mlen, text.length - mlen);
      return {
        changes: { from: range.from, to: range.to, insert: inner },
        range: es.range(range.from, range.from + inner.length),
      };
    }
    // 情况二：选区两侧紧挨着标记（光标停在 `**粗**` 中间，选中了「粗」）
    if (before === marker && after === marker) {
      const start = Math.max(0, range.from - mlen);
      return {
        changes: { from: start, to: Math.min(state.doc.length, range.to + mlen), insert: text },
        range: es.range(start, start + text.length),
      };
    }
    // 情况三：普通选区 → 包起来，并保持选中中间那段
    return {
      changes: { from: range.from, to: range.to, insert: marker + text + marker },
      range: es.range(range.from + mlen, range.from + mlen + text.length),
    };
  });

  // 选区里全是空光标时三支都落在「情况三」，`marker+''+marker` 仍会插入，
  // 所以不会有「什么都没发生却返回 true」的分支；`empty` 只用来兜住
  // 「文档没变」这种理论情况，避免写一个空事务进 undo 栈。
  if (spec.changes.empty) return false;
  view.dispatch({ changes: spec.changes, selection: spec.selection, scrollIntoView: true });
  return true;
}

/** 动态 import 回来的 CodeMirror 模块集合 */
interface CmModules {
  view: typeof import('@codemirror/view');
  state: typeof import('@codemirror/state');
  commands: typeof import('@codemirror/commands');
  markdown: typeof import('@codemirror/lang-markdown');
  search: typeof import('@codemirror/search');
  oneDark: typeof import('@codemirror/theme-one-dark');
}

/**
 * P2-3：回调与开关都通过这个「运行时访问器」拿，而不是把函数值烤进扩展里。
 *
 * 这样 `buildExtensions` 可以在创建和 `resetDoc` 两个时刻各跑一次，
 * 用的永远是当下的回调，不需要为了"回调换了"去重建编辑器。
 */
interface EditorRuntime {
  /** 每次渲染都被组件写成最新的 props */
  getCb: () => EditorProps;
  /** 静默期（我们自己写内容时）不要回传 onChange */
  isSilent: () => boolean;
}

interface BuildContext {
  modules: CmModules;
  runtime: EditorRuntime;
  /** 复用同一个实例：`resetDoc` 之后 `setReadOnly` / `applyTheme` 还能找到它 */
  themeCompartment: Compartment;
  editableCompartment: Compartment;
  /** 建这份 state 时该用的主题 / 只读状态 */
  theme: EditorTheme;
  readOnly: boolean;
}

/** 深色用 one-dark，浅色与护眼（sepia）交给下面的 `EditorView.theme` 变量配色 */
function pickTheme(modules: CmModules, t: EditorTheme): Extension {
  return t === 'dark' ? modules.oneDark.oneDark : [];
}

/** 跟着 CSS 变量走的编辑器外观（亮色 / 护眼都靠它，深色之上再叠 oneDark） */
const BASE_THEME_SPEC = {
  '&': { height: '100%', fontSize: '12.8px' },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.62',
    overflow: 'auto',
  },
  '.cm-content': { padding: '12px 0' },
  '.cm-gutters': {
    background: 'var(--bg2)',
    borderRight: '1px solid var(--line2)',
    color: 'var(--dim2)',
  },
  '.cm-activeLine': { background: 'rgba(var(--sel), 0.06)' },
  '.cm-activeLineGutter': { background: 'rgba(var(--sel), 0.1)' },
};

/**
 * P2-3：把整套扩展集抽成纯函数。
 *
 * 为什么必须抽出来：`resetDoc` 要用 `EditorState.create` 建一份**全新的**
 * state（只有这样撤销栈才是新的），而新 state 必须带同一套扩展 —— 否则
 * 换完文档就丢语法高亮 / 快捷键 / 滚动上报。以前这些扩展就地写在创建
 * 编辑器的大 effect 里，`resetDoc` 拿不到，只能退化成 `dispatch`（于是有了
 * 本次要修的跨文档撤销缺陷）。
 */
function buildExtensions(ctx: BuildContext): Extension[] {
  const { view, commands, markdown: mdMod, search: searchMod } = ctx.modules;
  const { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } = view;
  const { defaultKeymap, history, historyKeymap, indentWithTab } = commands;
  const { markdown, markdownLanguage } = mdMod;
  const { searchKeymap, highlightSelectionMatches } = searchMod;

  return [
    lineNumbers(),
    highlightActiveLine(),
    highlightActiveLineGutter(),
    // P2-3：撤销栈来自这里。`resetDoc` 重建 state 时这一行会给出一个全新的
    // history 实例 —— 旧 state 的历史随旧 state 一起被丢弃，这正是我们要的。
    history(),
    markdown({ base: markdownLanguage, codeLanguages: [] }),
    highlightSelectionMatches(),
    keymap.of([
      ...defaultKeymap,
      ...historyKeymap,
      ...searchKeymap,
      indentWithTab,
      {
        key: 'Mod-s',
        preventDefault: true,
        run: () => {
          ctx.runtime.getCb().onSave?.();
          return true;
        },
      },
      /*
       * R11-P10：Ctrl+B / Ctrl+I 包粗体与斜体。
       *
       * 只挂在 CodeMirror 的 keymap 里，**不注册到全局快捷键** —— 理由与
       * 阅读区裸键相同：这个键在别的场景（比如批注输入框）有原生含义，
       * 全局抢走会让用户在想加粗的地方加了个粗不对的地方。
       */
      {
        key: 'Mod-b',
        preventDefault: true,
        run: (v) => wrapInlineMarker(v, '**', ctx.modules.state.EditorSelection),
      },
      {
        key: 'Mod-i',
        preventDefault: true,
        run: (v) => wrapInlineMarker(v, '*', ctx.modules.state.EditorSelection),
      },
      {
        key: 'Escape',
        run: () => {
          ctx.runtime.getCb().onEscape?.();
          return true;
        },
      },
    ]),
    EditorView.updateListener.of((u) => {
      if (!u.docChanged) return;
      if (ctx.runtime.isSilent()) return;
      ctx.runtime.getCb().onChange(u.state.doc.toString());
    }),
    // P1-1：滚动时把「视口顶部行号」报给外层，用来同步右侧预览。
    // 用 domEventHandlers 而不是 EditorView.domEventObservers：前者能拿到
    // 当前 view 实例，而且不需要额外维护一个 extension。
    EditorView.domEventHandlers({
      scroll: (_e, v) => {
        // blockAtHeight 给的是像素高度，换成「文档行号」
        const block = v.lineBlockAtHeight(v.scrollDOM.scrollTop);
        const line = v.state.doc.lineAt(block.from).number;
        ctx.runtime.getCb().onScrollLine?.(line);
        return false;
      },
      /**
       * R15-F4：粘贴板里带了图片文件。
       *
       * `event.clipboardData.items` 里的 `getAsFile()` 只有在 `kind === 'file'`
       * 时才给东西（截图、从浏览器/资源管理器复制的图片都走这条）。SVG 明确
       * 排掉 —— 它是可执行内容的载体，而且后端白名单本来就不收。
       *
       * 返回 true = 我们已经处理了这次粘贴，CodeMirror 不要再把
       * `clipboardData` 里的文本塞进来（否则会多出一行莫名其妙的字符）。
       */
      paste: (event, v) => {
        if (ctx.runtime.getCb().readOnly) return false;
        const data = (event as ClipboardEvent).clipboardData;
        if (!data) return false;
        for (const item of Array.from(data.items)) {
          if (item.kind !== 'file') continue;
          const file = item.getAsFile();
          if (!file) continue;
          if (!file.type.startsWith('image/')) continue;
          if (file.type === 'image/svg+xml') continue;
          event.preventDefault();
          ctx.runtime.getCb().onPasteImage?.(file);
          void v;
          return true;
        }
        return false;
      },
    }),
    ctx.editableCompartment.of(EditorView.editable.of(!ctx.readOnly)),
    ctx.themeCompartment.of(pickTheme(ctx.modules, ctx.theme)),
    EditorView.theme(BASE_THEME_SPEC),
  ];
}

export function MarkdownEditor(props: EditorProps) {
  const { value, theme, readOnly } = props;
  const hostRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<EditorHandle | null>(null);
  const cbRef = useRef(props);
  cbRef.current = props;
  /** 外部 setValue 期间不要回传 onChange */
  const silentRef = useRef(false);

  // 创建编辑器（只在挂载时执行一次）
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let cancelled = false;
    let handle: EditorHandle | null = null;

    (async () => {
      const [viewMod, stateMod, cmdMod, mdMod, searchMod, oneDarkMod] = await Promise.all([
        import('@codemirror/view'),
        import('@codemirror/state'),
        import('@codemirror/commands'),
        import('@codemirror/lang-markdown'),
        import('@codemirror/search'),
        import('@codemirror/theme-one-dark'),
      ]);
      if (cancelled) return;

      const { EditorView } = viewMod;
      const { EditorState, Compartment } = stateMod;

      const modules: CmModules = {
        view: viewMod,
        state: stateMod,
        commands: cmdMod,
        markdown: mdMod,
        search: searchMod,
        oneDark: oneDarkMod,
      };
      const runtime: EditorRuntime = {
        getCb: () => cbRef.current,
        isSilent: () => silentRef.current,
      };

      // 两个 Compartment 只建一次：`resetDoc` 建的新 state 里放的还是这两个
      // 实例，所以之后 `setReadOnly` / `applyTheme` 依旧能 reconfigure 到。
      const themeCompartment = new Compartment();
      const editableCompartment = new Compartment();

      let currentTheme: EditorTheme = cbRef.current.theme;
      let currentReadOnly = !!cbRef.current.readOnly;
      const extensions = () =>
        buildExtensions({
          modules,
          runtime,
          themeCompartment,
          editableCompartment,
          theme: currentTheme,
          readOnly: currentReadOnly,
        });

      const view = new EditorView({
        parent: host,
        state: EditorState.create({
          doc: cbRef.current.value,
          extensions: extensions(),
        }),
      });

      const applyTheme = (t: EditorTheme) => {
        if (t === currentTheme) return;
        currentTheme = t;
        view.dispatch({ effects: themeCompartment.reconfigure(pickTheme(modules, t)) });
      };
      const applyReadOnly = (ro: boolean) => {
        if (ro === currentReadOnly) return;
        currentReadOnly = ro;
        view.dispatch({ effects: editableCompartment.reconfigure(EditorView.editable.of(!ro)) });
      };

      handle = {
        destroy: () => view.destroy(),
        setValue: (v: string) => {
          if (view.state.doc.toString() === v) return;
          silentRef.current = true;
          view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: v } });
          silentRef.current = false;
        },
        // P2-3 核心：整篇换 doc = 换 state = 换撤销栈。
        //
        // 这里刻意**不判断**新文本和旧文本是否相同：内容恰好一样时，撤销栈里
        // 仍然留着上一篇（或上一轮草稿）的历史，Ctrl+Z 照样能把它们撤进来，
        // 隔离的意义就没了。
        resetDoc: (text: string) => {
          silentRef.current = true;
          try {
            // setState 是"换 state"，不会产生事务，因此不会回传 onChange；
            // silentRef 只是防御，避免以后的实现变化把整篇内容当成用户输入回传。
            view.setState(
              EditorState.create({
                doc: text,
                extensions: extensions(),
              }),
            );
          } finally {
            silentRef.current = false;
          }
          // 换完文档把光标放回开头：否则 selection 会停在旧文档的位置上，
          // 用户敲第一个字时文本可能从中间插入。
          const start = view.state.doc.line(1).from;
          view.dispatch({ selection: { anchor: start }, scrollIntoView: false });
        },
        focus: () => view.focus(),
        getValue: () => view.state.doc.toString(),
        setReadOnly: applyReadOnly,
        applyTheme,
        scrollToLine: (line: number, opts?: { focusCursor?: boolean }) => {
          // 行号是 1 基，doc.line 会自己夹到 [1, lines] 区间
          const l = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, line)));
          if (opts?.focusCursor) {
            // R15-U2：从阅读区进来时不仅滚过去，光标也要落在那一行开头 ——
            // 用户点的是「从此处编辑」，落下光标才能立刻打字。
            view.dispatch({
              selection: { anchor: l.from },
              effects: EditorView.scrollIntoView(l.from, { y: 'start' }),
            });
            view.focus();
            return;
          }
          // 双向同步滚动那条路径只滚动、**不抢焦点**：抢了会把用户正在
          // 预览区划词的手打断，两边还会互相触发 scroll 事件打架。
          const block = view.lineBlockAt(l.from);
          view.scrollDOM.scrollTop = Math.max(0, block.top - 8);
        },
        getTopLine: () => {
          // R15-U2：视口首行。`lineBlockAtHeight` 拿的是滚动高度对应的块，
          // 块首行号就是「用户此刻看到的第一行」。
          const top = Math.max(0, view.scrollDOM.scrollTop);
          const block = view.lineBlockAtHeight(top);
          return view.state.doc.lineAt(block.from).number;
        },
        insertAtCursor: (text: string) => {
          // R15-F4：多光标时每一处都插一份（`changeByRange` 自己处理坐标映射，
          // 上一轮 P2-4 换掉手写 map 就是为了这个）。插入完光标落到片段末尾。
          const es = modules.state.EditorSelection;
          const spec = view.state.changeByRange((range) => ({
            changes: { from: range.from, to: range.to, insert: text },
            range: es.range(range.from + text.length, range.from + text.length),
          }));
          view.dispatch({ changes: spec.changes, selection: spec.selection });
          view.focus();
        },
        // R16-3：格式条的 4 颗行内按钮。与 Ctrl+B / Ctrl+I 共用一个实现，
        // 所以「再点一次取消」的行为和键盘完全一致。
        wrapInline: (marker: string) => {
          if (currentReadOnly) return false;
          return wrapInlineMarker(view, marker, modules.state.EditorSelection);
        },
        // R16-3：格式条的 2 颗行首按钮（引用、待办）。
        toggleLinePrefix: (prefix: string) => {
          if (currentReadOnly) return false;
          const { state } = view;
          const plen = prefix.length;

          // 多光标：把每处选区覆盖的行收集去重（同一行被两个光标选中只算一次，
          // 否则加前缀会被加两遍）。
          const lines: number[] = [];
          const seen = new Set<number>();
          for (const range of state.selection.ranges) {
            const first = state.doc.lineAt(range.from).number;
            const last = state.doc.lineAt(range.to).number;
            for (let n = first; n <= last; n += 1) {
              if (seen.has(n)) continue;
              seen.add(n);
              lines.push(n);
            }
          }

          // 空行跳过：给空行加 `> ` 会变成一条空引用（渲染成一道灰线），
          // 给空行加 `- [ ] ` 会多出一个空待办，都不是用户想要的。
          const usable = lines.filter((n) => state.doc.line(n).text.trim().length > 0);
          if (usable.length === 0) return false;

          // 幂等的判据：范围内「每一行都已有」才整体去掉；只要有一行没有，
          // 就只补那些没有的 —— 已有序列表里混一行普通句子时，用户点「引用」
          // 期望的是把那一行也变成引用，而不是把前面几行取消掉。
          const hasAll = usable.every((n) => state.doc.line(n).text.startsWith(prefix));
          const changes = hasAll
            ? usable.map((n) => {
                const l = state.doc.line(n);
                return { from: l.from, to: Math.min(l.to, l.from + plen), insert: '' };
              })
            : usable
                .filter((n) => !state.doc.line(n).text.startsWith(prefix))
                .map((n) => ({ from: state.doc.line(n).from, insert: prefix }));

          if (changes.length === 0) return false;
          // 单次 dispatch：Ctrl+Z 一下就能整体撤销（点错按钮不该按 N 次撤销）。
          view.dispatch({ changes, scrollIntoView: true });
          view.focus();
          return true;
        },
      };
      handleRef.current = handle;
      cbRef.current.onReady?.(handle);
      if (!cancelled) view.focus();
    })();

    return () => {
      cancelled = true;
      handle?.destroy();
      handleRef.current = null;
      cbRef.current.onReady?.(null);
    };
  }, []);

  // 外部 value 变化（还原到上次保存 / 丢弃修改）时同步。
  //
  // P2-3：这里保持 `setValue`（保留撤销栈）而不是 `resetDoc`。
  // 理由：注释明确「用户自己打字」的路径绝不能重置历史，而这条 effect 只在
  // React state 与编辑器内容不一致时才真的动到编辑器 —— 换文档 / 载入历史
  // 版本 / 点还原这三条**需要**隔离历史的路径由 EditPane 显式调 `resetDoc`，
  // 两边不会互相打架（resetDoc 之后 value 已经等于编辑器内容，这里直接 return）。
  useEffect(() => {
    handleRef.current?.setValue(value);
  }, [value]);

  // 主题变化
  useEffect(() => {
    handleRef.current?.applyTheme(theme);
  }, [theme]);

  // P2-2：只读切换。
  //
  // 这里以前是 `useEffect(() => { void readOnly; }, [readOnly])` —— 一个
  // 纯空转的 effect，什么都没做。`EditorView.editable` 是 extension，
  // 只在 `EditorState.create` 那一刻读一次，所以编辑器一旦建好就永远
  // 保持创建时的可编辑性，锁上「锁定」之后还能改。
  // 现在走 Compartment 重新配置。
  useEffect(() => {
    // 注意属性名：handle 上挂的是 `setReadOnly`（EditorHandle 的正式成员）。
    // 第一版这里写成了 `h?.applyReadOnly?.(...)` —— 那是创建 effect 里的
    // 局部闭包名，从没挂到 handle 上，于是这个 effect 依旧是个空转，
    // 锁上之后照样能打字（被 03-edit-ann 的用例抓出来）。
    handleRef.current?.setReadOnly(!!readOnly);
  }, [readOnly]);

  return <div className="md-editor" ref={hostRef} data-theme={theme} />;
}
