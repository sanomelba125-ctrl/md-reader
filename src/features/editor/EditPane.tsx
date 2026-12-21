/**
 * 编辑模式（M5，F27 / F28 / F29）。
 *
 * 布局：左侧 CodeMirror 编辑器，右侧实时预览（防抖 500ms）。
 *
 * 保存流程（架构文档 §5.2 / §5.3）：
 *   1. 带 baseMtime + baseHash 调 doc_save
 *   2. 冲突 → 三选一（强制覆盖 / 取消 / 查看差异）
 *   3. 编码表示不了 → 询问是否改存 UTF-8
 *   4. 成功 → 更新 mtime/hash，清脏标记
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { backend, toBackendError, type SaveConflict } from '@/backend';
import { useResolvedTheme } from '@/app/useResolvedTheme';
import { MarkdownEditor, type EditorHandle } from '@/features/editor/MarkdownEditor';
import { DiffModal } from '@/features/editor/DiffModal';
import { registerDirty } from '@/features/editor/dirtyGuard';
// 第三轮审计 P0-3：有损文件保存前的二次确认用它（不用 window.confirm ——
// Tauri 的 WebView 会阻塞事件循环）。
import { confirm } from '@/components/confirm';
import { Icon } from '@/components/Icon';
import { useOverlay } from '@/components/useOverlay';
import { renderInto } from '@/render/pipeline';
import { readLineAnchor } from '@/render/lineIndex';
import { useDocStore } from '@/stores/doc';
import { useUiStore } from '@/stores/ui';
import { toast } from '@/components/toast';
import { noteSelfWrite } from '@/features/sync/useLiveSync';

/** 输入停止后多久重画预览（毫秒） */
const PREVIEW_DEBOUNCE = 500;

/**
 * R16-5：有未保存修改时，多少毫秒往 SQLite 里静默暂存一次。
 *
 * 5 秒是这个数字的平衡点：比它短，用户正常打字时会频繁写库（每次都是一个
 * 事务 + WAL 落盘）；比它长，应用被强杀时丢的字数就会明显变多。
 * 只在 `dirty === true && unlocked` 时才排期 —— 没改、锁着都不写。
 */
const DRAFT_DEBOUNCE_MS = 5000;

/**
 * R16-3：预览区点击反跳源码之后，多久之内忽略编辑器自己报上来的滚动。
 *
 * 点预览 → 我们主动把编辑器滚过去 → 编辑器触发 scroll → `onEditorScroll`
 * 又去反算预览位置，两边互相纠正会把预览弹回远处。200ms 比一帧长得多，
 * 足够盖住程序性滚动的余波，又短到用户接着手动滚不会被吞。
 */
const PREVIEW_JUMP_LOCK_MS = 200;

/**
 * R16-3：格式条的 8 颗按钮。
 *
 * 前 4 颗走 `wrapInline`（与 Ctrl+B / Ctrl+I 同一实现，幂等）；后 2 颗走
 * `toggleLinePrefix`（行首前缀，幂等）；最后 2 颗是「插入一块」—— 它们不是
 * 切换语义（连点两次插两块是合理的），所以走 `insertAtCursor`。
 */
const FMT_BUTTONS: Array<{
  key: string;
  label: string;
  title: string;
  kind: 'inline' | 'prefix' | 'insert';
  arg: string;
}> = [
  { key: 'bold', label: 'B', title: '加粗 (Ctrl+B)', kind: 'inline', arg: '**' },
  { key: 'italic', label: 'I', title: '斜体 (Ctrl+I)', kind: 'inline', arg: '*' },
  { key: 'code', label: '<>', title: '行内代码', kind: 'inline', arg: '`' },
  { key: 'strike', label: 'S', title: '删除线', kind: 'inline', arg: '~~' },
  { key: 'quote', label: '引用', title: '切换引用（行首 > ）', kind: 'prefix', arg: '> ' },
  { key: 'todo', label: '待办', title: '切换待办（行首 - [ ] ）', kind: 'prefix', arg: '- [ ] ' },
  { key: 'codeblock', label: '代码块', title: '插入代码块', kind: 'insert', arg: '\n```\n\n```\n' },
  {
    key: 'table',
    label: '表格',
    title: '插入表格',
    kind: 'insert',
    arg: '\n| 列1 | 列2 |\n| --- | --- |\n| 内容 | 内容 |\n',
  },
];

/** 把预览滚到指定源码行（1 基） */
function scrollPreviewToLine(scroller: HTMLElement, host: HTMLElement, line: number): void {
  const el = host.querySelector<HTMLElement>('[data-line-start]');
  if (!el) {
    scroller.scrollTop = 0;
    return;
  }
  // 找覆盖该行的块；找不到就退到「最后一块起点 ≤ line」
  let best: HTMLElement | null = null;
  for (const b of Array.from(host.querySelectorAll<HTMLElement>('[data-line-start]'))) {
    const s = Number(b.dataset.lineStart ?? '0');
    const e = Number(b.dataset.lineEnd ?? s);
    if (line < s) break;
    if (line <= e) {
      best = b;
      break;
    }
    best = b;
  }
  if (!best) return;
  const top = best.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  scroller.scrollTop = Math.max(0, top);
}

export interface EditPaneProps {
  /**
   * 第八轮 P0：退出请求。**可能异步** —— 真正实现是
   * `App.tsx::exitEditMode`，它要先 `await confirmLeave(...)` 问过用户。
   */
  onExit: () => void | Promise<void>;
  /**
   * 相对路径 → 可加载的 asset URL。
   *
   * 第二轮审计 MAJOR-2：预览区调用 `renderInto` 时只传了
   * `{ docPath, theme, tasksInteractive }`，漏了 `toAssetUrl` 和 `allowHtml`。
   * 后果有两条：
   *   1. 图片在预览里是破的（`decorateImages` 拿到 `undefined` 就跳过改写，
   *      `<img src="./图片/a.png">` 被 WebView 当成相对当前页面解析 → 404）；
   *   2. 用户在设置里关掉「允许文档内嵌原始 HTML」后，阅读区净化了、预览区
   *      却照渲染 —— 同一个开关两种行为。
   * 由 `App.tsx` 传入（它才知道当前根在哪、怎么拼绝对路径）。
   */
  toAssetUrl?: (rel: string) => string;
  /**
   * R15-U2：把「编辑器视口首行」的读取器注册给上层。
   *
   * 为什么不是 `onExit(line)` 直接带出行号：退出要经过 `confirmLeave` 的三选一，
   * 用户可能在弹框里点「取消」继续编辑 —— 那时还没有行号可言。上层需要在
   * **真正退出那一刻**去问编辑器，所以这里只能反向注册一个读取函数。
   */
  onTopLineReader?: (fn: () => number) => void;
}

export function EditPane({ onExit, toAssetUrl, onTopLineReader }: EditPaneProps) {
  const doc = useDocStore((s) => s.doc);
  const setDirty = useDocStore((s) => s.setDirty);
  const patchContent = useDocStore((s) => s.patchContent);
  /** P1-5：内容被整个替换的令牌（载入历史版本时递增） */
  const contentToken = useDocStore((s) => s.contentToken);
  /**
   * P2-2：锁上之后编辑器必须真的变只读。
   *
   * 进入编辑模式前已经要求解锁，但用户可以在编辑过程中按 Ctrl+L 再锁回去 ——
   * 那时编辑器如果不跟着变只读，界面上写着「只读」却还能打字，
   * 而且还能 Ctrl+S 写盘，防误触就形同虚设。
   */
  const unlocked = useDocStore((s) => s.unlocked);

  // R11-S3：`theme` 是偏好（可能是 'system'），渲染管线只认三套具体色板，
  // 所以这里取解析后的值。
  const theme = useResolvedTheme();
  /** MAJOR-2：预览也要遵守「允许文档内嵌原始 HTML」这个全局开关 */
  const allowHtml = useUiStore((s) => s.allowHtml);

  /** 编辑器里的内容（唯一真源） */
  const [text, setText] = useState(doc?.content ?? '');
  const [dirty, setLocalDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<SaveConflict | null>(null);
  /** 需要用户确认"改存 UTF-8" */
  const [askUtf8, setAskUtf8] = useState(false);
  /** P1-5：是否正在看差异对比（应用内 CodeMirror merge，不再是 popup 窗口） */
  const [diffOpen, setDiffOpen] = useState(false);
  /**
   * R11-P10：左右分栏比例（0.25–0.75）。
   *
   * 只在会话内有效，不落库 —— 它是「这一篇我现在想多看源码还是多看预览」
   * 的临时姿势，不同文档本来就该不同；存下来反而会让下次进编辑模式时
   * 莫名其妙是窄的。
   */
  const [splitRatio, setSplitRatio] = useState(0.5);
  /**
   * R16-3：编辑区的显示方式。
   *
   *   - `'split'`（默认）：左源码右预览，原来的行为；
   *   - `'source'`：只留源码，宽度占满。
   *
   * 和 `splitRatio` 一样是会话级、不落库：这是「这一篇我现在想怎么看」的
   * 临时姿势，存下来反而会让下次进编辑模式时莫名其妙是单栏。
   */
  const [viewMode, setViewMode] = useState<'split' | 'source'>('split');
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const previewRef = useRef<HTMLDivElement>(null);
  /** 预览的滚动容器（`.doc-scroll`），同步滚动要用它的 scrollTop */
  const previewScrollerRef = useRef<HTMLDivElement>(null);
  /**
   * P1-1：编辑器句柄，滚动同步时用它反向定位。
   * P2-3：这里只要这两个能力 —— 滚动定位，以及换文档时的 `resetDoc`。
   * R16-3：再加上「包行内标记 / 切行首前缀」两项，格式条要用。
   */
  const editorRef = useRef<Pick<
    EditorHandle,
    | 'scrollToLine'
    | 'resetDoc'
    | 'getTopLine'
    | 'insertAtCursor'
    | 'wrapInline'
    | 'toggleLinePrefix'
    | 'getValue'
    | 'focus'
  > | null>(null);
  /**
   * P2-3：编辑器还没就绪（CodeMirror 是动态 import 的）时，把待替换的内容先存这里。
   *
   * 没有它就会漏掉一个窗口：刚进编辑模式、CodeMirror 还在加载时切了文档或载入了
   * 历史版本，那次 `resetDoc` 找不到句柄被丢掉，编辑器起来后又用旧内容建了 state。
   */
  const pendingResetRef = useRef<string | null>(null);
  const previewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const baseRef = useRef({ content: doc?.content ?? '', mtime: doc?.mtime ?? 0, hash: doc?.hash ?? '' });
  /**
   * 脏标记的 ref 镜像。
   *
   * `dirtyGuard` 注册的回调是长期存活的函数引用，用 state 会读到注册那一刻的
   * 闭包快照（永远是 false），所以内部判断必须读 ref。
   */
  const dirtyRef = useRef(false);

  // 换文件时重置。
  // 依赖里只放 doc.path：doc 对象每次 patchContent 都会换新引用（内容随编辑变化），
  // 若把整个 doc 当依赖，用户每敲一个字编辑器内容就会被重置回文件内容。
  // 故这里显式用路径作依赖，其余字段从 getState() 取，语义上只关心「换了个文件」。
  //
  // P1-5：再加上 contentToken —— 「载入历史版本」是同一个路径换内容，
  // 以前这里只盯 path，于是编辑器里始终是旧文本，用户以为载入失败了。
  // 令牌只在真正"整篇替换"的地方递增（`doc.replaceContent`），
  // 保存、勾选待办这些都不碰它，所以不会平白无故重置编辑器。
  //
  // 两种触发要区别对待，不能都当"换文件"：
  //   - path 变了：新文件的内容就是基准，脏标记必须清零；
  //   - 只有 contentToken 变了：基准（上次保存的内容）没变，替换进来的内容
  //     和基准不同就是**有未保存修改** —— 如果这里也无脑清零，
  //     用户载入历史版本后直接退出编辑模式就不会被拦，历史版本白载入了。
  const lastPathRef = useRef<string | null>(doc?.path ?? null);
  /**
   * 第十六轮补修 P1：这一次挂载里，`pendingDraft` 被消费出来的内容。
   *
   * `pendingDraft` 是**一次性载荷**（读走立刻 `setPendingDraft(null)`），
   * 但换文件 effect 在 React StrictMode 下会被连跑两遍。
   *   第一遍：读到草稿 → 编辑器显示草稿、置脏；
   *   第二遍：`pendingDraft` 已经是 null → `next` 退回 `d.content`（磁盘旧版）
   *           → 草稿被静默盖掉，用户看到「恢复进编辑器」后屏幕上却是旧内容。
   *
   * 所以把已消费的草稿在 ref 里按路径存一份，同一路径的第二次（及之后）
   * 执行复用它；换文件或 `contentToken` 递增（载入历史版本）时清掉 ——
   * 那两种情况本来就该以新的内容为准。
   */
  const restoredDraftRef = useRef<{ path: string; content: string } | null>(null);
  /** 与 `restoredDraftRef` 配套：上一次 effect 看到的 `contentToken` */
  const lastTokenRef = useRef(contentToken);
  /**
   * R16-3：点预览反跳源码之后的时间戳锁。
   *
   * 为什么不是布尔开关：程序性滚动会连着触发好几次 scroll，用一个「什么时候
   * 解锁」的时间点比用一个「关掉再打开」的标志可靠 —— 后者一旦有某个 scroll
   * 事件晚到，标志就永远卡在「已锁」，用户手动滚预览再也不跟随。
   */
  const suppressPreviewSyncUntilRef = useRef(0);
  /**
   * R16-5：草稿定时器 + 最近一次真的写过草稿的路径。
   *
   * `lastDraftPathRef` 是给卸载 cleanup 用的：卸载那一刻 `doc` 可能已经变了
   * （换文档 → EditPane 卸载），此时 `useDocStore.getState().doc.path` 是新
   * 文档的，拿它去写草稿会把新文档的路径和旧文档的内容写进库里。
   */
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastDraftPathRef = useRef<string | null>(null);
  /**
   * P2-3：换文档 / 载入历史版本时把 CodeMirror 的整份 state 换掉。
   *
   * 为什么不能只 `setText`：`value` 变化只会让 MarkdownEditor 走 `setValue`
   * → `dispatch({ changes })`，那是在**同一个 EditorState 上改文档**，
   * 撤销栈里还留着上一篇的编辑步骤。用户在 A 里编辑过、切到 B、按 Ctrl+Z，
   * 就会把 A 的旧内容撤进 B —— 再按 Ctrl+S 就把 A 的内容写进了 B 文件。
   *
   * 所以只要「内容不是用户在这篇文档里敲出来的」，就必须 `resetDoc`：
   * 换文件、载入历史版本（contentToken 递增）、点「还原」。
   */
  const resetEditorDoc = useCallback((next: string) => {
    const h = editorRef.current;
    if (!h) {
      // 编辑器还没就绪 —— 先记下，等 onReady 里补上
      pendingResetRef.current = next;
      return;
    }
    pendingResetRef.current = null;
    h.resetDoc(next);
    return;
  }, []);

  const markDirty = useCallback(
    (v: boolean) => {
      dirtyRef.current = v;
      setLocalDirty(v);
      setDirty(v);
      // 标签栏上的小圆点也要跟着变，否则用户看不出哪个标签有未保存内容
      const p = useDocStore.getState().doc?.path;
      if (p) void import('@/stores/tabs').then(({ useTabsStore }) => {
        useTabsStore.getState().setDirty(p, v);
      });
    },
    [setDirty],
  );

  useEffect(() => {
    const d = useDocStore.getState().doc;
    if (!d) return;
    const pathChanged = lastPathRef.current !== d.path;
    lastPathRef.current = d.path;
    // 第十六轮补修 P1：`contentToken` 递增 = 整篇换内容（载入历史版本）。
    const tokenChanged = lastTokenRef.current !== contentToken;
    lastTokenRef.current = contentToken;
    // 这两种情况下上一次消费的草稿已经不该再用：换了文件，或者这一篇被
    // 整篇替换成了别的版本。清掉它，让下一次执行回到「以磁盘内容为准」。
    if (pathChanged || tokenChanged) restoredDraftRef.current = null;
    // R16-3/R16-5：换文件时先按磁盘内容设基准，再看有没有待恢复的草稿。
    // 顺序不能反 —— pendingDraft 的脏标记判据是「草稿和磁盘比」，
    // 基准还没对齐时比较出来的结果是错的。
    if (pathChanged) {
      baseRef.current = { content: d.content, mtime: d.mtime, hash: d.hash };
    }
    // R16-5：从阅读模式的「恢复到编辑器」进来时，草稿内容已经躺在 store 里。
    // 消费一次就清空，否则退出编辑再进来会反复用旧草稿覆盖用户刚改的内容。
    //
    // 但「清空」和「用过就别忘」必须同时成立：本 effect 在 StrictMode 下会
    // 连跑两遍，第二遍读到的是已经清空的 `pendingDraft` —— 若此时退回
    // `d.content`（磁盘旧版），屏幕上那份草稿就被静默盖掉了，用户点了
    // 「恢复到编辑器」却看到旧内容，甚至以为恢复失败。所以消费时原地记进
    // `restoredDraftRef`，同一路径的后续执行复用它。
    const pending = useDocStore.getState().pendingDraft;
    let next = d.content;
    if (pending !== null) {
      restoredDraftRef.current = { path: d.path, content: pending };
      useDocStore.getState().setPendingDraft(null);
      next = pending;
    } else if (restoredDraftRef.current !== null && restoredDraftRef.current.path === d.path) {
      next = restoredDraftRef.current.content;
    }
    setText(next);
    // P2-3：整篇换内容 → 换掉 CodeMirror 的 state（连带撤销栈）。
    resetEditorDoc(next);
    // 走 `markDirty` 而不是手写三连：标签栏的脏圆点也要跟着点亮，
    // 否则「恢复了草稿但标签上没圆点」，用户会以为没有未保存内容。
    markDirty(next !== baseRef.current.content);
  }, [doc?.path, contentToken, resetEditorDoc, markDirty]);

  /* ---------------- 实时预览（防抖 500ms） ---------------- */
  /**
   * 预览的渲染句柄。
   *
   * MAJOR-2 的另一半：`renderInto` 对 >300KB 的文档走**分块渐进插入**
   * （一帧插一批）。以前这里拿到返回值就丢了，于是「改一个字 → 500ms 后
   * 重渲染」会启动一轮新的分块调度，而上一轮还在跑 —— 两轮往同一个容器里
   * 插内容，预览区会出现重复段落；切文件/退出编辑时也没有 `cancel()`，
   * 旧文档的块会继续插进新文档的预览。
   */
  const previewHandle = useRef<{ cancel: () => void } | null>(null);

  const runPreview = useCallback(
    (src: string) => {
      const host = previewRef.current;
      if (!host || !doc) return;
      // 上一轮还没插完就掐掉，避免两轮抢同一个容器
      previewHandle.current?.cancel();
      const rel = useDocStore.getState().relPath ?? '';
      const r = renderInto(host, src, {
        docPath: rel,
        theme,
        allowHtml,
        toAssetUrl,
        tasksInteractive: false, // 预览里不改待办
      });
      previewHandle.current = r;
    },
    [doc, theme, allowHtml, toAssetUrl],
  );

  /**
   * P2-3：上一次真正渲染预览时用的「主题 + HTML 开关」。
   *
   * 只在这个键变化时才需要立刻重画；纯文字变化走防抖。
   */
  const lastPreviewKeyRef = useRef<string | null>(null);

  /**
   * R6-6：两个弹窗各自的外层 `.modal`，交给 `overlayStack` 做焦点陷阱。
   *
   * 之前只用 `useOverlay` 拿了 `Esc`，没给 `container` —— 于是 `Tab` 键
   * 会从弹窗里的「取消」一路跑到背后编辑器的 CodeMirror 里，焦点陷阱
   * 等于形同虚设。`useOverlay` 的 `container` 是 `() => HTMLElement | null`，
   * 这里传 ref 的读取函数，弹窗关闭时 ref 变 null，栈顶自然退化成
   * 「不圈定焦点」。
   */
  const conflictRef = useRef<HTMLDivElement>(null);
  const utf8Ref = useRef<HTMLDivElement>(null);

  /**
   * P2-3：把原来**两条**预览 effect 合并成一条。
   *
   * 原来挂载时会渲染两遍：一条是 `[text]` 的防抖（500ms 后才跑），
   * 另一条是 `[theme, allowHtml]` 的立即执行 —— 后者在挂载那一刻也会跑。
   * 于是打开编辑模式先渲染一次完整预览、500ms 后再推倒重渲一次，
   * 大文档（`renderInto` 对 >300KB 走分块渐进插入）要卡两轮，白烧一遍 CPU。
   *
   * 现在只有一条路径，用延迟区分：
   *   - 首次（本次挂载还没渲染过，`lastPreviewKeyRef` 为 null）→ 延迟 0，
   *     行为不变：打开编辑模式立刻看到预览；
   *   - 主题 / HTML 开关变化 → 延迟 0，用户刚动了设置就要有反馈；
   *   - 用户敲字（纯 text 变化）→ 仍按 PREVIEW_DEBOUNCE 防抖。
   */
  useEffect(() => {
    if (previewTimer.current) {
      clearTimeout(previewTimer.current);
      previewTimer.current = null;
    }
    // R16-3：纯源码模式下预览区整个不渲染，再排期就是白烧 CPU（大文档
    // `renderInto` 走分块渐进插入，一次要占好几帧）。
    //
    // 切回分屏时必须**立刻**补画，而不是走 500ms 防抖 —— 用户点「显示预览」
    // 之后盯着空白 0.5 秒，会以为切坏了。做法是把 `lastPreviewKeyRef` 清成
    // null：下一轮就命中「首次渲染」分支（延迟 0）。只在真正的 text 变化上
    // 保留防抖。
    if (viewMode !== 'split') {
      lastPreviewKeyRef.current = null;
      return;
    }
    const key = `${theme}|${allowHtml ? 1 : 0}`;
    // 键只在真正渲染后才写回：这样 StrictMode 下"挂载 → 卸载 → 再挂载"
    // 的第二轮里 lastPreviewKeyRef 仍是 null，依旧算首次，不会退化成防抖。
    const immediate = lastPreviewKeyRef.current !== key;
    previewTimer.current = setTimeout(
      () => {
        previewTimer.current = null;
        lastPreviewKeyRef.current = key;
        runPreview(text);
      },
      immediate ? 0 : PREVIEW_DEBOUNCE,
    );
    return () => {
      if (previewTimer.current) {
        clearTimeout(previewTimer.current);
        previewTimer.current = null;
      }
    };
    // 依赖必须是「内容 + 影响渲染结果的开关」这三项；`runPreview` 会随 doc
    // 每次变化换引用，但它的行为只取决于 theme/allowHtml/toAssetUrl，
    // 放进依赖会让用户每敲一个字（patchContent 换 doc 引用）重建定时器。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, theme, allowHtml, viewMode]);

  /**
   * R16-5：有未保存修改时每 5 秒静默暂存一次。
   *
   * 三条硬约束：
   *   1. 只写 SQLite `drafts` 表 —— **绝不碰磁盘上的 .md 原文件**（那会让
   *      用户的外部编辑器、同步盘、watcher 全部误判成"文件被改了"）；
   *   2. 只在 `dirty && unlocked` 时排期（没改就不写，锁着更不能写）；
   *   3. 失败静默（`.catch(() => undefined)`）—— 暂存是网，不是主流程，
   *      它报错时弹红条只会让用户以为保存失败了。
   */
  useEffect(() => {
    if (!doc || !unlocked || !dirty) return;
    const path = doc.path;
    lastDraftPathRef.current = path;
    if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null;
      const cur = useDocStore.getState().doc;
      if (!cur || cur.path !== path) return;
      void backend
        .draftSave({
          path,
          content: text,
          baseMtime: baseRef.current.mtime,
          baseHash: baseRef.current.hash,
        })
        .catch(() => undefined);
    }, DRAFT_DEBOUNCE_MS);
    return () => {
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
    };
  }, [doc, unlocked, dirty, text]);

  // 卸载/退出编辑时中止还没插完的分块 —— 否则剩下的帧会插进已经被
  // 阅读区接管的容器里（MAJOR-2）。
  useEffect(() => {
    return () => {
      previewHandle.current?.cancel();
      previewHandle.current = null;
    };
  }, []);

  /**
   * R16-5：卸载时补刷一次草稿。
   *
   * 为什么必须补：定时器是 5 秒，用户完全可能在第 4 秒按 Ctrl+E 退出、
   * 关标签或直接关窗口 —— 那 4 秒的输入一次都没落库，「防崩溃」就成了
   * 「正常运行时不丢、崩溃才不丢」的怪东西。
   *
   * 只在这三条同时成立时才写：`dirtyRef.current === true`（真有未保存内容）、
   * `unlocked`（锁着不写）、`lastDraftPathRef` 非空（确实排过期）。
   * 路径必须用 ref 里记的那个 —— 卸载时 `doc` 可能已经是下一篇了。
   */
  useEffect(() => {
    return () => {
      if (!dirtyRef.current) return;
      const path = lastDraftPathRef.current;
      if (!path) return;
      const cur = useDocStore.getState().doc;
      // 内容当场从编辑器拿：直接调用 `backend.draftSave` 而不是读 state，
      // 否则会漏掉「最后一次 keystroke 还没触发 React 重渲染」的那几个字。
      const content = editorRef.current?.getValue?.() ?? '';
      if (!content) return;
      const base = baseRef.current;
      void backend
        .draftSave({
          path,
          content,
          baseMtime: base.mtime,
          baseHash: base.hash,
        })
        .catch(() => undefined);
      void cur;
    };
  }, []);

  /* ---------------- R11-P10：左右分栏可拖拽 ---------------- */
  /**
   * 拖拽调宽。
   *
   * 用 `pointerdown` + `setPointerCapture` 而不是 `mousedown` + document 监听：
   * 指针飞速划出窗口时，capture 能保证 `pointerup` 一定回到这个元素，
   * 不会留下"鼠标松了但还在拖"的粘滞状态。
   *
   * 比例钳在 0.25–0.75：再窄就既读不了源码也看不清预览，那种状态下
   * 用户真正想做的其实是按 Ctrl+E 退出编辑。
   */
  const startResize = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const body = bodyRef.current;
    if (!body) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const box = body.getBoundingClientRect();
    if (box.width <= 0) return;
    const apply = (clientX: number) => {
      const r = (clientX - box.left) / box.width;
      setSplitRatio(Math.min(0.75, Math.max(0.25, r)));
    };
    const onMove = (ev: PointerEvent) => apply(ev.clientX);
    const onUp = () => {
      el.releasePointerCapture(e.pointerId);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      // 拖完把内联比例清掉，交回 CSS 变量（双击复位也走这条路）
      document.body.classList.remove('edit-resizing');
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    // 拖拽期间全局禁选中：否则会把预览里的文字一路刷蓝
    document.body.classList.add('edit-resizing');
  }, []);

  /** 双击分栏条恢复 1:1 */
  const resetSplit = useCallback(() => setSplitRatio(0.5), []);

  /* ---------------- P1-1：编辑器 ↔ 预览同步滚动 ---------------- */
  /**
   * 谁在滚？
   *
   * 两个滚动容器互相驱动会死循环（A 滚动 → 设 B → B 触发 scroll → 设 A …），
   * 所以用一个时间戳锁：某一侧刚被程序设置过，在 220ms 内忽略它自己的
   * scroll 事件。220ms 比一帧长得多，能盖住浏览器把 scroll 事件排到下一帧
   * 的行为，又短到用户几乎察觉不到。
   */
  const syncingRef = useRef(0);
  /** 预览侧当前的可见行，切换来源时用来回推编辑器 */
  const previewLineRef = useRef(1);

  const onEditorScroll = useCallback((line: number) => {
    previewLineRef.current = line;
    if (Date.now() - syncingRef.current < 220) return;
    // R16-3：刚才是「点预览反跳源码」驱动的滚动，别再把预览拽回原处
    if (Date.now() < suppressPreviewSyncUntilRef.current) return;
    const scroller = previewScrollerRef.current;
    const host = previewRef.current;
    if (!scroller || !host) return;
    syncingRef.current = Date.now();
    scrollPreviewToLine(scroller, host, line);
  }, []);

  /**
   * R16-3：在预览里点某一段 → 源码跳到对应行。
   *
   * 一堆前置判断都是「别抢用户的正常操作」：
   *   - 有选区时说明用户正在预览里划词（可能是想加批注/复制），不要滚走；
   *   - 点到链接 / 按钮 / 输入框 / 折叠摘要上时，用户的本意是点那个东西；
   *   - 点到没有 `data-line-start` 的地方（分块还没插入、空白区）什么都不做。
   */
  const onPreviewClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const sel = window.getSelection();
    if (sel && sel.toString().length > 0) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target.closest('a, button, input, summary, .h-fold-btn, .anchor-btn, .mermaid-bar')) return;
    const block = target.closest<HTMLElement>('[data-line-start]');
    if (!block) return;
    const line = Number(block.dataset.lineStart ?? '0');
    if (!line || line < 1) return;
    const h = editorRef.current;
    if (!h) return;
    // 先上锁再滚：反过来的话编辑器会在锁生效前就报一次 scroll。
    suppressPreviewSyncUntilRef.current = Date.now() + PREVIEW_JUMP_LOCK_MS;
    h.scrollToLine(line, { focusCursor: true });
  }, []);

  const onPreviewScroll = useCallback(() => {
    if (Date.now() - syncingRef.current < 220) return;
    const scroller = previewScrollerRef.current;
    const host = previewRef.current;
    if (!scroller || !host) return;
    const anchor = readLineAnchor(scroller, host);
    if (!anchor.line) return;
    previewLineRef.current = anchor.line;
    syncingRef.current = Date.now();
    editorRef.current?.scrollToLine(anchor.line);
  }, []);

  // 预览侧监听滚动（节流到一帧）
  useEffect(() => {
    const scroller = previewScrollerRef.current;
    if (!scroller) return;
    let raf: number | null = null;
    const onScroll = () => {
      if (raf !== null) return;
      raf = requestAnimationFrame(() => {
        raf = null;
        onPreviewScroll();
      });
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [onPreviewScroll]);

  /**
   * R16-5：清掉这篇文档的草稿（保存成功 / 还原 / 丢弃 三条路径都要调）。
   *
   * 为什么必须清：草稿条的判据是「库里有草稿且内容和磁盘不同」。保存成功后
   * 磁盘已经等于编辑器内容，草稿如果留着，下次打开这篇会弹「发现上次未保存
   * 的草稿」—— 而它其实什么都不丢，纯纯的噪音。
   *
   * 先清定时器再删库：否则删完的那一瞬间定时器刚好到期，又把草稿写回来了。
   */
  const clearDraft = useCallback((path: string) => {
    if (draftTimerRef.current) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    lastDraftPathRef.current = null;
    void backend.draftDelete(path).catch(() => undefined);
  }, []);

  /* ---------------- 保存 ---------------- */
  const doSave = useCallback(
    async (opts: { force?: boolean; allowUtf8Fallback?: boolean } = {}): Promise<boolean> => {
      if (!doc) return true;
      // P2-2：锁定时不许写盘。
      //
      // 锁定的语义是「防误触」，用户在编辑途中按 Ctrl+L 锁回去之后，
      // Ctrl+S 如果还能落盘，那把锁就只挡住了打字、没挡住改文件 ——
      // 而且这里写下去的可能是锁之前那半截草稿，比什么都不做更糟。
      // 主编辑区的 Ctrl+S 由 CodeMirror keymap 走 onSave，也经过这里。
      if (!useDocStore.getState().unlocked) {
        toast.warn('已锁定为只读，按 Ctrl+L 解锁后才能保存');
        return false;
      }
      // 第三轮审计 P0-3：解码时丢了字节的文件不许直接保存。
      //
      // 正文里的 `U+FFFD` 是**占位符**，不是原文。写盘就把它们烧进文件，
      // 原始字节永久消失 —— 这是本产品里唯一一条不可逆的数据损坏路径，
      // 必须由用户明确选择才能走下去。
      const cur = useDocStore.getState().doc;
      if (cur?.lossy && !opts.force) {
        const ok = await confirm({
          title: '这个文件解码时丢了字节',
          body: (
            <>
              正文里那些 <code>�</code> 是解码失败的占位符，不是原文。
              保存会把它们**永久写进文件**，原始字节将无法恢复。
              <br />
              建议先取消，用别的编辑器确认原文件；确实要覆盖就点「仍然保存」。
            </>
          ),
          okLabel: '仍然保存',
          danger: true,
        });
        if (!ok) return false;
      }
      setSaving(true);
      try {
        const r = await backend.docSave({
          path: doc.path,
          content: text,
          baseMtime: baseRef.current.mtime,
          baseHash: baseRef.current.hash,
          force: opts.force,
          allowUtf8Fallback: opts.allowUtf8Fallback,
        });
        baseRef.current = { content: text, mtime: r.mtime, hash: r.hash };
        // 回声抑制：告诉后端"这次写入是我们自己干的"，避免被当成外部修改
        noteSelfWrite(doc.path);
        // P1-5：把写盘后的真实编码/换行/BOM 一起带回 store。
        // 用户点「另存为 UTF-8」之后，`.edit-meta` 上还显示 gb18030 就是这条漏了。
        patchContent(text, r.mtime, r.hash, r.tasks, {
          encoding: r.encoding,
          eol: r.eol,
          bom: r.bom,
        });
        markDirty(false);
        setConflict(null);
        setAskUtf8(false);
        // R16-5：保存成功 = 磁盘已经是这份内容，草稿活着只会造成下一次的误报。
        clearDraft(doc.path);
        toast.ok(
          r.unchanged
            ? '内容没有变化'
            : `已保存${r.backup ? `（旧版已备份，${Math.round(r.bytes / 1024)}KB）` : ''}`,
        );
        return true;
      } catch (e) {
        const err = toBackendError(e);
        // P1-5：冲突是结构化载荷（err.conflict），不再从 message 里正则抠 JSON
        if (err.code === 'conflict' && err.conflict) {
          setConflict(err.conflict);
          return false;
        }
        // 编码表示不了：后端返回 needs_confirm + kind=encodingLossy
        if (err.code === 'needs_confirm' || /编码/.test(err.message)) {
          setAskUtf8(true);
          return false;
        }
        toast.err('保存失败：' + err.message);
        return false;
      } finally {
        setSaving(false);
      }
    },
    [doc, text, patchContent, markDirty, clearDraft],
  );

  /**
   * R15-F4：粘贴板里的图片。
   *
   * 三步：读成 data URL → 交给后端落盘到 `assets/`（带 MIME 白名单、10MB 上限、
   * 同名递增）→ 在光标处插 `![alt](assets/xxx.png)`。
   *
   * **后端失败绝不插语法**：插进去的是一行指向不存在文件的图片引用，
   * 用户看到框里一个裂图标还不知道为什么。
   */
  const handlePasteImage = useCallback(
    async (file: File) => {
      const cur = useDocStore.getState().doc;
      if (!cur) return;
      if (!useDocStore.getState().unlocked) {
        toast.warn('先解锁才能粘贴图片');
        return;
      }
      if (file.size > 10 * 1024 * 1024) {
        toast.err('图片超过 10 MB 上限，无法粘贴');
        return;
      }
      const dataUrl = await new Promise<string | null>((resolve) => {
        const fr = new FileReader();
        fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : null);
        fr.onerror = () => resolve(null);
        fr.readAsDataURL(file);
      });
      if (!dataUrl) {
        toast.err('读不出这张图片');
        return;
      }
      const comma = dataUrl.indexOf(',');
      const dataBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
      const mime = file.type || 'image/png';
      try {
        const res = await backend.docSavePastedImage({
          docPath: cur.path,
          mime,
          dataBase64,
        });
        const alt = (file.name || '图片').replace(/\.[^.]+$/, '') || '图片';
        editorRef.current?.insertAtCursor(`![${alt}](${res.relMarkdownPath})`);
        toast.ok('已保存图片并插入路径');
      } catch (e) {
        toast.err(toBackendError(e).message);
      }
    },
    [],
  );

  const handleExit = useCallback(async () => {
    // 第八轮 P0：保护逻辑上移到 `App.tsx::exitEditMode`（三处退出入口共用）。
    // 这里只转调，绝不能再自己 `setEditMode(false)` —— 否则又出现
    // 「按钮保存的时候弹框、快捷键不弹框」的双份逻辑。
    await onExit();
  }, [onExit]);

  /**
   * R15-U2 消费点 ①：把 `editJumpLine` 应用到编辑器。
   *
   * 消费前先清空（`setEditJumpLine(null)`），否则下一次进编辑模式会重复跳；
   * 用 `requestAnimationFrame` 是因为就绪那一刻编辑器的行高还没量出来，
   * 立刻 `scrollToLine` 会算到 0。
   */
  const consumeEditJumpLine = useCallback((h: Pick<EditorHandle, 'scrollToLine'>) => {
    const line = useDocStore.getState().editJumpLine;
    if (!line || line < 1) return;
    useDocStore.getState().setEditJumpLine(null);
    requestAnimationFrame(() => h.scrollToLine(line, { focusCursor: true }));
  }, []);

  /**
   * R15-U2 消费点 ②：`editJumpLine` 在编辑器已经就绪之后被写入。
   *
   * 典型场景：已经在编辑模式里，从大纲/搜索跳了一条新的行 —— 这时 `onReady`
   * 早就跑过了，只能靠这个 effect 补。
   */
  const editJumpLine = useDocStore((s) => s.editJumpLine);
  useEffect(() => {
    const h = editorRef.current;
    if (!h) return;
    consumeEditJumpLine(h);
  }, [editJumpLine, consumeEditJumpLine]);

  /**
   * R15-U2：把「编辑器视口首行」的读取器交给上层。
   *
   * 注册的函数每次调用都现读 `editorRef.current`，所以上层一直拿到最新值；
   * 编辑器还没就绪时返回 0（上层据此跳过 `readJumpLine` 写入）。
   */
  useEffect(() => {
    if (!onTopLineReader) return;
    onTopLineReader(() => editorRef.current?.getTopLine() ?? 0);
  }, [onTopLineReader]);

  /**
   * P1-5：还原到上次保存的版本（审计要求 F27 编辑模式含「还原」）。
   *
   * 只回退编辑器里的文本，不动磁盘：用户可能只是想丢掉刚才那几段草稿。
   * 回退后编辑器内容 === baseRef.content，所以脏标记要一起清掉，
   * 否则会显示「● 未保存」但保存下去其实什么都没变（后端会回 unchanged）。
   */
  const handleRevert = useCallback(() => {
    setText(baseRef.current.content);
    // P2-3：还原 = 整篇换内容，撤销栈也必须换掉。
    // 否则用户点完「还原」再按 Ctrl+Z，刚才被丢掉的草稿又回来了 ——
    // 界面上写着「已还原到上次保存的版本」，实际一按撤销就自相矛盾。
    resetEditorDoc(baseRef.current.content);
    markDirty(false);
    // R16-5：还原到磁盘版本之后，那份草稿已经没意义了 —— 留着它会让用户
    // 下次打开这篇时看到「发现上次未保存的草稿」并「恢复」回刚刚主动丢弃的内容。
    const p = useDocStore.getState().doc?.path;
    if (p) clearDraft(p);
    toast.ok('已还原到上次保存的版本');
  }, [markDirty, resetEditorDoc, clearDraft]);

  // P0-5：把「有未保存修改 / 保存 / 丢弃」注册给全局守卫。
  // 所有离开路径（侧栏点击、标签切换、快速打开、搜索结果、反链跳转、
  // 最近打开、wiki 链接、关标签、关窗口）都通过 confirmLeave() 走这里。
  useEffect(() => {
    registerDirty({
      isDirty: () => dirtyRef.current,
      save: () => doSave(),
      discard: () => {
        const d = useDocStore.getState().doc;
        setText(d?.content ?? '');
        // P2-3：丢弃修改同样是整篇换内容，撤销栈不能留着被丢掉的草稿
        resetEditorDoc(d?.content ?? '');
        setLocalDirty(false);
        useDocStore.getState().setDirty(false);
        // R16-5：**这是最关键的一个出口**。用户点「丢弃修改」的语义就是
        // 「那份草稿我不要了」，如果这里不清库，下次打开这篇文档又会弹
        // 「发现上次未保存的草稿」—— 而且它正是用户刚刚亲手扔掉的那份。
        // 先清定时器（放着不管会在 5 秒后把草稿写回来），再删库。
        if (draftTimerRef.current) {
          clearTimeout(draftTimerRef.current);
          draftTimerRef.current = null;
        }
        dirtyRef.current = false;
        lastDraftPathRef.current = null;
        const p = d?.path;
        if (p) {
          void backend.draftDelete(p).catch(() => undefined);
          void import('@/stores/tabs').then(({ useTabsStore }) => {
            useTabsStore.getState().setDirty(p, false);
          });
        }
      },
    });
    return () => registerDirty(null);
  }, [doSave, resetEditorDoc]);

  /**
   * 第三轮深化审计 P1-5：两个对话框（冲突 / 编码）各压一层覆盖层栈。
   *
   * 以前 `Esc` 全由下面那个 `window` 监听器统一处理，靠 `!conflict && !askUtf8`
   * 判断「有没有弹窗」。问题在两个方向都会错：
   *  - 冲突框开着时按 `Esc`：这里不退出（对），但 `App` 的全局 `Esc` 仍然
   *    会退出专注模式（错，用户只想关掉冲突框）；
   *  - `DiffModal` 开着时：`conflict` 非空挡住了退出，但 `DiffModal` 自己
   *    没有 `Esc` 处理 —— 按 `Esc` 什么都没发生。
   * 现在每一层自己入栈，`Esc` 只关栈顶，两个问题一起没了。
   */
  useOverlay({
    id: conflict ? 'edit-conflict' : 'edit-utf8',
    active: (conflict !== null && !diffOpen) || askUtf8,
    onEscape: () => {
      if (conflict) setConflict(null);
      else setAskUtf8(false);
    },
    // R6-6：把 `Tab` 圈在弹窗内部。`conflict` 与 `askUtf8` 互斥（保存流程里
    // 不可能同时弹两个框），所以按当前是哪个框取对应 ref 就够了。
    container: () => (conflict ? conflictRef.current : utf8Ref.current),
  });

  // Ctrl+S 由编辑器 keymap 处理，这里再兜一层
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void doSave();
      } else if (e.key === 'Escape' && !e.ctrlKey) {
        // 让编辑器先处理自己的 Esc；这里只在没有浮层时退出编辑。
        //
        // P1-5：浮层（冲突框 / 编码框 / 差异视图）现在都在覆盖层栈里，栈非空时
        // 事件在 window 捕获阶段就被拦掉，这个回调根本不会被执行 —— 所以
        // 「栈非空」这条判据不必再写一遍。真要写的话得 import `overlayDepth`，
        // 反而多一处需要同步的状态。
        if (!conflict && !askUtf8) void handleExit();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [doSave, handleExit, conflict, askUtf8]);

  /**
   * R16-3：格式条按钮的统一入口。
   *
   * 三种语义分开处理，共同点是**执行完必须把焦点还给编辑器** ——
   * 否则用户点完「加粗」再打字，字会掉进按钮里（按钮虽然在 toolbar 里
   * 不接收输入，但焦点离开 CodeMirror 后光标就不在文档里了）。
   * 另外每颗按钮都挂了 `onMouseDown={e => e.preventDefault()}`，
   * 双保险防止 mousedown 把焦点抢走。
   */
  const runFmt = useCallback(
    (kind: 'inline' | 'prefix' | 'insert', arg: string) => {
      const h = editorRef.current;
      if (!h || !useDocStore.getState().unlocked) return;
      if (kind === 'inline') h.wrapInline(arg);
      else if (kind === 'prefix') h.toggleLinePrefix(arg);
      else h.insertAtCursor(arg);
      h.focus();
    },
    [],
  );

  if (!doc) return null;

  return (
    <div className="edit-pane">
      <div className="edit-head">
        <span className="edit-title">{unlocked ? '编辑中' : '编辑中（已锁定）'}</span>
        {!unlocked && (
          <span className="edit-locked" title="按 Ctrl+L 解锁后才能继续修改">
            <Icon name="lock" size={11} /> 只读
          </span>
        )}
        {dirty ? (
          <span className="edit-dirty">● 未保存</span>
        ) : (
          <span className="edit-clean">已保存</span>
        )}
        <span className="edit-spacer" />
        <span className="edit-meta">
          {doc.encoding.toUpperCase()} · {doc.eol.toUpperCase()}
        </span>
        <button
          className="mini-btn"
          onClick={() => setViewMode((v) => (v === 'split' ? 'source' : 'split'))}
          aria-pressed={viewMode === 'source'}
          aria-label="切换纯源码模式"
          title={viewMode === 'split' ? '收起预览，只看源码' : '恢复左边源码右边预览'}
        >
          {viewMode === 'split' ? '纯源码' : '显示预览'}
        </button>
        <button
          className="mini-btn"
          onClick={handleRevert}
          disabled={!dirty || saving}
          title="丢弃这一轮改动，回到上次保存的内容"
        >
          还原
        </button>
        <button className="mini-btn primary" onClick={() => void doSave()} disabled={saving}>
          {saving ? '保存中…' : '保存'} <kbd>Ctrl S</kbd>
        </button>
        <button className="mini-btn" onClick={() => void handleExit()}>
          退出
        </button>
      </div>

      <div
        className={`edit-body${viewMode === 'source' ? ' source-only' : ''}`}
        ref={bodyRef}
        style={{ ['--edit-left-pct' as string]: `${(splitRatio * 100).toFixed(2)}%` } as React.CSSProperties}
      >
        <div className="edit-left">
          <div className="edit-fmt-bar" role="toolbar" aria-label="Markdown 格式工具栏">
            {FMT_BUTTONS.map((b) => (
              <button
                key={b.key}
                className="edit-fmt-btn"
                type="button"
                title={b.title}
                aria-label={b.title}
                disabled={!unlocked}
                // 焦点守卫：不 preventDefault 的话 mousedown 先把焦点给了按钮，
                // 编辑器的 selection 就没了 —— 加粗会作用在空选区上。
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => runFmt(b.kind, b.arg)}
              >
                {b.label}
              </button>
            ))}
          </div>
          <MarkdownEditor
            value={text}
            onChange={(v) => {
              setText(v);
              markDirty(v !== baseRef.current.content);
            }}
            onSave={() => void doSave()}
            onEscape={() => void handleExit()}
            theme={theme}
            readOnly={!unlocked}
            onScrollLine={onEditorScroll}
            onReady={(h) => {
              editorRef.current = h;
              if (!h) return;
              // P2-3：编辑器就绪前发生的换文档/载入历史版本，在这里补上。
              //
              // 内容一致时跳过重建：就绪这一刻编辑器是拿**当前** `value` 建的，
              // 撤销栈本来就是空的，再 reset 一遍纯属白建一份 state。
              // 只有"编辑器加载期间内容已经变了"才真的需要换。
              const pending = pendingResetRef.current;
              pendingResetRef.current = null;
              if (pending !== null && pending !== h.getValue()) h.resetDoc(pending);
              // R15-U2 消费点 ①：首次进编辑时 `onReady` 一定晚于首次 effect
              // （CodeMirror 是动态 import 的），所以这里必须自己消费一次。
              consumeEditJumpLine(h);
            }}
            onPasteImage={(file) => void handlePasteImage(file)}
          />
        </div>
        {viewMode === 'split' && (
          <>
            <div
              className="edit-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="调整源码与预览的宽度"
              title="拖动调整宽度，双击恢复 1:1"
              onPointerDown={startResize}
              onDoubleClick={resetSplit}
            />
            <div className="edit-right">
              <div className="edit-preview-label">预览</div>
              {/* R16-3：点这一段 → 源码跳到对应行（外加 200ms 抑制锁） */}
              <div
                className="doc-scroll edit-preview-scroll"
                ref={previewScrollerRef}
                onClick={onPreviewClick}
              >
                <div className="doc" ref={previewRef} dangerouslySetInnerHTML={{ __html: '' }} />
              </div>
            </div>
          </>
        )}
      </div>

      {/* 冲突对话框。看差异时先藏起来，免得两个弹层叠在一起 */}
      {conflict && !diffOpen && (
        <div className="modal-wrap">
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label="文件冲突"
            ref={conflictRef}
          >
            <h3>文件冲突</h3>
            <div className="m-body">
              <p>这个文件在磁盘上被改过了（可能是另一个编辑器，或者你在资源管理器里动过）。</p>
              <p style={{ marginTop: 10, color: 'var(--dim)' }}>
                磁盘版本：{conflict.currentHash.slice(0, 12)}… /{' '}
                {conflict.encoding.toUpperCase()} · {conflict.eol.toUpperCase()}
              </p>
              <p style={{ marginTop: 12 }}>
                <b>强制覆盖</b> 会用你现在的编辑内容覆盖磁盘（旧内容仍会备份）。
              </p>
            </div>
            <div className="m-foot">
              <button className="mini-btn" onClick={() => setConflict(null)}>
                取消
              </button>
              {conflict.currentContent !== null && (
                <button className="mini-btn" onClick={() => setDiffOpen(true)}>
                  查看差异
                </button>
              )}
              <button
                className="mini-btn primary"
                onClick={() => {
                  setConflict(null);
                  setDiffOpen(false);
                  void doSave({ force: true });
                }}
              >
                强制覆盖
              </button>
            </div>
          </div>
        </div>
      )}

      {/* P1-5：差异对比（应用内模态框 + CodeMirror merge） */}
      {conflict && diffOpen && (
        <DiffModal
          diskContent={conflict.currentContent}
          myContent={text}
          meta={`磁盘版本 ${conflict.currentHash.slice(0, 12)}… / ${conflict.encoding.toUpperCase()} · ${conflict.eol.toUpperCase()}`}
          theme={theme}
          onClose={() => setDiffOpen(false)}
        />
      )}

      {/* 编码确认对话框 */}
      {askUtf8 && (
        <div className="modal-wrap">
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label="编码无法表示某些字符"
            ref={utf8Ref}
          >
            <h3>编码无法表示某些字符</h3>
            <div className="m-body">
              <p>
                这个文件原本是 <b>{doc.encoding.toUpperCase()}</b> 编码，
                但你新加的内容里有些字符它表示不了。
              </p>
              <p style={{ marginTop: 10 }}>
                <b>不会静默替换成问号</b>。你可以选择把它另存为 UTF-8（推荐），
                或者取消后删掉那些字符。
              </p>
            </div>
            <div className="m-foot">
              <button className="mini-btn" onClick={() => setAskUtf8(false)}>
                取消
              </button>
              <button
                className="mini-btn primary"
                onClick={() => {
                  setAskUtf8(false);
                  void doSave({ allowUtf8Fallback: true });
                }}
              >
                另存为 UTF-8
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
