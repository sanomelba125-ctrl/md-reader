/**
 * 阅读区（M4：渲染管线 + 待办写回 + 批注）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { backend, toBackendError, type DocRead } from '@/backend';
import { useResolvedTheme } from '@/app/useResolvedTheme';
import { isAndroid } from '@/app/platform';
import { applyFoldedHeadingIds, renderInto, revealSectionFor, type RenderedDoc } from '@/render/pipeline';
import { nearestBlockAtLine, scrollToLine } from '@/render/lineIndex';
import { clearActiveContent, setActiveContent } from '@/render/contentBus';
import {
  paintAnnotations,
  selectionAnchor,
  showAnnTip,
  hideAnnTip,
  showAnnEditor,
  hideAnnEditor,
  type AnnColor,
  type SelectionAnchor as SelectionAnchorT,
} from '@/features/annotations/annotations';
import { useAnnStore } from '@/stores/annotations';
import { useDocStore } from '@/stores/doc';
import { useUiStore } from '@/stores/ui';
import { useFindStore } from '@/stores/find';
import { toast } from '@/components/toast';
import { noteSelfWrite } from '@/features/sync/useLiveSync';
import { useScrollMemory } from '@/features/reader/useScrollMemory';
import { openContextMenu, type ContextMenuItem } from '@/components/ContextMenu';
import { copyImageToClipboard } from '@/features/lightbox/copyImage';
import { installFootnotePopover } from '@/render/enhancers/footnotePopover';
import { copyDocHtml, copySelectionRichText } from '@/features/export/exportDoc';
import { copyToClipboard } from '@/render/pipeline';
import { buildShareUrl } from '@/app/deeplink';

/** R15-F2 铁律 ④：副栏用的恒定空批注列表（模块级常量，引用永不变化） */
const EMPTY_ANNS: import('@/backend').Annotation[] = [];

export interface ReaderProps {
  doc: DocRead;
  docRelPath: string;
  knownMd?: Set<string>;
  toAssetUrl?: (rel: string) => string;
  onOpenDoc?: (path: string, anchor: string, opts?: { altKey?: boolean }) => void;
  onAnchor?: (id: string) => void;
  /**
   * 点击标题左侧的 `#` 锚点（R11-P4）。
   *
   * 与 `onAnchor` 分开的原因写在 `RenderOptions.onHeadingAnchor` 的注释里：
   * 一个是「滚过去」，一个是「把这一节的深链接复制给我」。混用会让用户点
   * 正文里的 `[跳转](#sec)` 时剪贴板被莫名覆盖。
   */
  onHeadingAnchor?: (id: string) => void;
  onOpenDir?: (path: string) => void;
  onOpenHtml?: (path: string) => void;
  onExternal?: (href: string) => void;
  onOpenFile?: (path: string, dangerous: boolean) => void;
  onImage?: (src: string, alt: string) => void;
  onRendered?: (r: RenderedDoc) => void;
  /** 渲染完成后回传大纲（F09） */
  onOutline?: (o: import('@/render').OutlineItem[]) => void;
  /** 任务写回成功后回调 */
  onTaskChanged?: (line: number, checked: boolean) => void;
  /**
   * R15-U2：正文右键「从此处编辑」。
   *
   * 传的是源码行号（1 基），由 `[data-line-start]` 上读出来的；App 收到后
   * 调 `enterEditMode(line)` 并把行号塞进 `editJumpLine`。
   * 副栏的只读渲染不传这个属性，所以那里不会出现这一项。
   */
  onEditAtLine?: (line: number) => void;
  /**
   * R15-F2：这是右侧对照栏的只读渲染（不是主阅读区）。
   *
   * 为 true 时强制执行 5 条隔离铁律，一条都不能漏 —— 每一条对应一种
   * 「两栏互相串台」的具体故障，注释写在各处：
   *
   * 1. 外层滚动容器**不设** `id="doc-scroll"`。主栏的 `getElementById`、
   *    回顶按钮、FindBar、`scrollAnchor` 全都按这个 id 找容器，副栏再挂一个
   *    就会命中错误的那一个（`getElementById` 只返回第一个，但谁先挂上不确定）。
   * 2. **不调** `setActiveContent` / `clearActiveContent`。内容总线是单例，
   *    副栏一挂上去，`Ctrl+F` 与滚动锚点就会去搜右栏的正文。
   * 3. **不挂** `useReaderKeys`（它由 App 挂，这里不管）—— 反过来，
   *    副栏自己的滚动也不该被裸键控制。
   * 4. **不读写** `useAnnStore`、不挂 `showAnnTip`。`annotations.ts` 的
   *    `tipEl` 是模块级单实例，副栏一划词就把主栏的浮条顶掉；批注列表
   *    同理是全局的，副栏读到的是主栏那篇的批注，画上去全是错位的 mark。
   * 5. **不挂** `useScrollMemory`。副栏切文件不该覆盖那篇文档的阅读进度。
   */
  isSecondary?: boolean;
  /**
   * R16-4：渲染完成后要恢复成「折起」状态的标题 id（会话折叠记忆）。
   *
   * 由 `App` 从 `foldedByPathRef` 里按当前文档取出来传进来。传进来的 id
   * 可能已经不在了（用户删了某节、改了标题）—— 渲染层直接跳过，不是错误。
   *
   * **副栏不传**：折叠记忆按文档路径存，是「这篇文档的阅读状态」，
   * 而副栏常用来对照另一篇，跟着主栏的折叠状态走没有意义。
   */
  initialFoldedIds?: string[];
  /** R16-4：折叠状态变了（点箭头 / 大纲折展）—— 上层据此更新会话记忆 */
  onFoldChange?: (path: string, foldedIds: string[]) => void;
}

export function Reader(props: ReaderProps) {
  const { doc, docRelPath, knownMd, toAssetUrl } = props;
  /** R15-F2：右栏隔离阀，见 `ReaderProps.isSecondary` 的 5 条铁律 */
  const secondary = props.isSecondary === true;

  // R11-S3：`theme` 是偏好（可能是 'system'），渲染管线只认三套具体色板。
  const theme = useResolvedTheme();
  const codeWrap = useUiStore((s) => s.codeWrap);
  const allowHtml = useUiStore((s) => s.allowHtml);
  const fmDefaultOpen = useUiStore((s) => s.fmDefaultOpen);
  const adjustFontSize = useUiStore((s) => s.adjustFontSize);
  /** R13-P2-3：追底模式下不还原记忆位置（详见 `useScrollMemory` 的入参注释） */
  const followTail = useUiStore((s) => s.followTail);

  const renderToken = useDocStore((s) => s.renderToken);
  const patchContent = useDocStore((s) => s.patchContent);
  /**
   * BUG-11：待办统计条上的提示要跟着锁状态走。
   *
   * 以前只在渲染那一刻按 `tasksInteractive` 写死一句，之后不管解锁没解锁都
   * 不再变：锁着的时候条上写着「点方框即可勾选（会写回 md 原文）」，用户照着
   * 点下去却只会抖动报错 —— 一句话骗了两遍（文案骗人 + 提示方式也难懂）。
   * 这里订阅 `unlocked`，原地改 `.task-hint` 的 `textContent`，**不重建正文
   * DOM**（重建会丢滚动位置和批注高亮，代价太大）。
   */
  const unlocked = useDocStore((s) => s.unlocked);

  const annList = useAnnStore((s) => s.list);
  const setOrphan = useAnnStore((s) => s.setOrphan);
  /**
   * R15-F2 铁律 ④：副栏不读写批注 store。
   *
   * 这里必须订阅 store 却又不用它的值 —— React 的 hooks 不能条件调用，
   * 所以只能「照常订阅、按需忽略」。订阅本身无害（副栏本来就要重渲染），
   * 真正会出事的是 `repaintAnns` 拿 `useAnnStore.getState().list` 去画：
   * 那份列表是**主栏那篇**的批注，画到副栏正文上会全错位。
   */
  const effAnnList = secondary ? EMPTY_ANNS : annList;

  const hostRef = useRef<HTMLDivElement>(null);
  const renderedRef = useRef<RenderedDoc | null>(null);
  const cbRef = useRef(props);
  /** 滚动容器。由 Reader 自己持有，滚动位置记忆（F18）完全内聚在这里，
   *  避免在 App 里跨组件查 DOM 带来的时序问题。 */
  const scrollRef = useRef<HTMLDivElement | null>(null);
  cbRef.current = props;
  /** 重画批注的函数（放在 ref 里，供各回调使用） */
  const repaintRef = useRef<() => void>(() => undefined);

  /* ---------------- 待办写回（F20） ---------------- */
  const onToggleTask = useCallback(
    async (line: number, checked: boolean, el: HTMLElement) => {
      /*
       * v3.2 NO-GO P1-7：移动端待办**严格只读，绝不写盘**。
       *
       * 为什么必须硬拦在函数最前面、而不是靠 `tasksInteractive: false`：
       * 那条开关只决定「要不要绑点击」，而渲染管线里 `decorateTasks` 在
       * 手机上也照常给了 `role="checkbox"` 与 `tabIndex` —— 视觉上就是可勾的
       * 方框，用户一定会点。点下去如果走到下面解锁分支，就会先弹一条
       * 「点这里解锁并勾选」的 toast：手机上没有编辑模式，解锁了也改不了
       * 原文的呈现（移动壳不挂 EditPane），等于把用户引到一条死路。
       *
       * 只读是**产品决策**而不是临时限制：手机上没有一个能显示 diff、能
       * 撤销的编辑器，一次误触就是无提示地改写用户笔记。所以这里连
       * `taskToggle` 都不调。
       *
       * 文案与 `buildTaskStat` 的 Android 分支保持一致。
       */
      if (isAndroid()) {
        el.classList.add('deny');
        setTimeout(() => el.classList.remove('deny'), 600);
        toast.info('手机端是只读阅读器，勾选请用桌面版');
        return;
      }
      // 关键：实时读 store，不能用闭包里的 unlocked。
      // renderInto 只在渲染时执行一次，闭包里的值会过期
      // （表现就是：解锁后点待办仍提示"请先解锁"）。
      const isUnlocked = useDocStore.getState().unlocked;
      if (!isUnlocked) {
        el.classList.add('deny');
        setTimeout(() => el.classList.remove('deny'), 600);
        // R15-U1 ③：待办是**唯一**真正改磁盘原文的误触点，所以仍然拦截，
        // 但出口必须是一步到位的 —— 点「解锁并勾选」直接把这一次勾选做掉，
        // 不能只解锁让用户自己跑回去再点第二下（那正是「两道门」的抱怨）。
        //
        // 手机端在这之前就被上面那个 `isAndroid()` 硬拦了，走不到这里。
        toast.warn('要改 md 原文，请先解锁（Ctrl+L）', {
          label: '解锁并勾选',
          run: () => {
            useDocStore.getState().setUnlocked(true);
            void onToggleTask(line, checked, el);
          },
        });
        return;
      }
      const curDoc = useDocStore.getState().doc;
      if (!curDoc) return;

      // 第四轮审计 P2-1：有损解码的文件，阅读态勾待办也要拦。
      //
      // `EditPane` 早在 P0-3 就给保存加了有损二次确认，但**阅读态勾待办**
      // 是另一条写盘路径（`task_toggle` → `doc_io::encode`），它没有确认框：
      // 后端 `encode` 在 `allow_utf8_fallback=false` 时会返回 `EncodingLossy`，
      // 可这里的 catch 只弹一条红 toast，用户点第二次还是失败 —— 更糟的是
      // 有些编码（如 windows-1252 遇到极少数组合）能编过去但把 U+FFFD 写进
      // 文件，等于把损毁固化。所以在**发请求之前**就拦住，并给一条明确的出口。
      if (curDoc.lossy) {
        el.classList.add('deny');
        setTimeout(() => el.classList.remove('deny'), 600);
        toast.warn('这个文件解码时丢了字节，勾选会改写原文', {
          label: '先看说明',
          run: () => {
            void import('@/components/confirm').then(({ confirm }) =>
              confirm({
                title: '这个文件解码时丢了字节',
                body: (
                  <>
                    正文里那些 <code>�</code> 是解码失败的占位符，不是原文。
                    在这里勾待办会重写整个文件，那些占位符会被**永久写进文件**。
                    <br />
                    建议先取消，用别的编辑器确认原文件，或者进编辑模式另存为 UTF-8。
                  </>
                ),
                okLabel: '知道了',
                cancelLabel: '关闭',
              }),
            );
          },
        } as never);
        return;
      }

      // 取该行原文作为校验
      const lines = curDoc.content.split('\n');
      const expected = lines[line];

      el.classList.add('busy');
      try {
        const r = await backend.taskToggle({
          path: curDoc.path,
          line,
          expectedLineText: expected,
          checked,
        });
        // 关键：这里**不**重建 DOM（不递增 renderToken），
        // 否则滚动位置和批注高亮都会丢。只就地更新 DOM + store 的 content。
        el.classList.toggle('done', checked);
        el.dataset.checked = String(checked);
        el.setAttribute('aria-checked', String(checked));
        updateTaskStat(hostRef.current);
        noteSelfWrite(curDoc.path);
        // 用返回的最新 content 同步 store（供保存/再勾选用），不动渲染
        const fresh = await backend.docRead(curDoc.path).catch(() => null);
        if (fresh) patchContent(fresh.content, r.mtime, r.hash, r.tasks);
        else patchContent(curDoc.content, r.mtime, r.hash, r.tasks);
        cbRef.current.onTaskChanged?.(line, checked);
        toast.ok(checked ? '已勾选（已写回 md）' : '已取消勾选', {
          label: '撤销',
          run: () => {
            void (async () => {
              try {
                const r2 = await backend.taskToggle({
                  path: curDoc.path,
                  line,
                  expectedLineText: r.lineText,
                  checked: !checked,
                });
                el.classList.toggle('done', !checked);
                el.dataset.checked = String(!checked);
                el.setAttribute('aria-checked', String(!checked));
                updateTaskStat(hostRef.current);
                const d = useDocStore.getState().doc;
                if (d) {
                  const f2 = await backend.docRead(d.path).catch(() => null);
                  patchContent(f2?.content ?? d.content, r2.mtime, r2.hash, r2.tasks);
                }
              } catch (e2) {
                toast.err(toBackendError(e2).message);
              }
            })();
          },
        } as never);
      } catch (e) {
        const err = toBackendError(e);
        toast.err(err.message);
        // 内容已变化：提示刷新
        if (err.code === 'stale') {
          toast.info('按 F5 重新载入后再试');
        }
      } finally {
        el.classList.remove('busy');
      }
    },
    [patchContent],
  );

  /**
   * BUG-11：锁状态变化时原地更新待办提示条。
   *
   * 只改一个 `textContent`，不 `renderInto` —— 重建正文会丢滚动位置、丢批注
   * 高亮，还会让正在划词的选区断掉。渲染函数 `buildTaskStat` 用的初始文案与
   * 这里**逐字一致**，所以「刚渲染」和「切锁后」看到的是同一句话。
   */
  useEffect(() => {
    const hint = hostRef.current?.querySelector<HTMLElement>('.task-stat .task-hint');
    if (!hint) return;
    // v3.2 NO-GO P1-7：手机上一律只读，这句文案与 `buildTaskStat` 里
    // Android 分支逐字一致（改一处必须改另一处）。
    hint.textContent = isAndroid()
      ? '手机端只读 · 勾选请用桌面版'
      : unlocked
        ? '点击方框即可勾选（同步写回原文件）'
        : '当前只读 · 按 Ctrl+L 解锁后可勾选';
  }, [unlocked, renderToken]);

  /* ---------------- 批注：编辑框 ---------------- */
  // 注：openEditor 必须定义在 repaintAnns 之前——后者在闭包里引用它，
  // 声明顺序反了虽然运行时也能跑（useCallback 的 fn 延迟执行），
  // 但 react-hooks/exhaustive-deps 会判定为未声明依赖。
  const openEditor = useCallback((ann: (typeof annList)[number], rect: DOMRect | null) => {
    showAnnEditor(ann, rect, {
      onSave: (note: string, color: AnnColor) => {
        void useAnnStore
          .getState()
          .update(ann.id, { note, color })
          .then(() => {
            repaintRef.current();
            toast.ok(note.trim() ? '批注已保存' : '已保存（仅高亮）');
          });
      },
      onDelete: () => {
        void useAnnStore
          .getState()
          .remove(ann.id)
          .then((ok) => {
            if (ok) {
              repaintRef.current();
              toast.ok('已删除这条批注');
            }
          });
      },
      onCancel: () => hideAnnEditor(),
    });
  }, []);

  /**
   * 弹划词浮条（R11-P1）。
   *
   * 抽成函数而不是写死在 mouseup 里，是因为「点解锁高亮」之后要用同一套
   * 处理逻辑原地再弹一次 —— 只把 `locked` 翻成 false。两处各写一遍的话，
   * 复制/页内搜这两个回调迟早在其中一处走形。
   *
   * R15-U1：`locked` 不再传了 —— 高亮与批注只写 SQLite，永久免锁。
   */
  const presentTip = useCallback(
    (anchor: SelectionAnchorT) => {
      const host = hostRef.current;
      const count = anchor.exact.trim().length;
      showAnnTip(anchor.rect, {
        count,
        onCopy: () => {
          void copyToClipboard(anchor.exact).then((ok) => {
            if (ok) toast.ok('已复制');
            else toast.err('复制失败');
          });
          window.getSelection()?.removeAllRanges();
          hideAnnTip();
        },
        onFind: () => {
          const word = anchor.exact.trim().slice(0, 80);
          if (word) {
            useFindStore.getState().setQuery(word);
            useFindStore.getState().openFind();
          }
          window.getSelection()?.removeAllRanges();
          hideAnnTip();
        },
        onUnlock: () => {
          useDocStore.getState().setUnlocked(true);
          // 原地换出 5 颗色点：用同一份 anchor 再弹一次，用户的手还停在原处
          presentTip(anchor);
        },
        onPick: (color) => {
          const curDoc = useDocStore.getState().doc;
          if (!curDoc || !host) return;
          window.getSelection()?.removeAllRanges();
          void useAnnStore
            .getState()
            .add(curDoc.path, {
              exact: anchor.exact,
              prefix: anchor.prefix,
              suffix: anchor.suffix,
              start: anchor.start,
              lineHint: anchor.lineHint,
              note: '',
              color,
            })
            .then((ann) => {
              if (!ann) {
                toast.err(useAnnStore.getState().error ?? '加不上批注');
                return;
              }
              repaintRef.current();
              // 立刻打开编辑框方便写
              const mk = host.querySelector<HTMLElement>(`mark.ann[data-ann-id="${ann.id}"]`);
              openEditor(ann, mk?.getBoundingClientRect() ?? null);
              toast.ok('已高亮，可以顺手写批注');
            });
        },
      });
    },
    [openEditor],
  );

  /* ---------------- 批注：重画 ---------------- */
  const repaintAnns = useCallback(() => {
    // R15-F2 铁律 ④：副栏不画批注。
    //
    // 批注列表是全局单例（`useAnnStore.list` 只装主栏那篇的批注），
    // 副栏拿它去 paint 会按字符偏移往**另一篇的正文**里插 mark，
    // 结果是一片错位的高亮 + 主栏的批注 id 被挂到副栏 DOM 上。
    if (secondary) return;
    const host = hostRef.current;
    if (!host) return;
    const anns = effAnnList;
    const results = paintAnnotations(host, anns);
    const orphans = results.filter((r) => !r.ok).map((r) => r.ann.id);
    setOrphan(orphans);

    // 绑定点击高亮 -> 打开编辑框
    host.querySelectorAll<HTMLElement>('mark.ann').forEach((m) => {
      m.onclick = (e) => {
        e.stopPropagation();
        const id = m.dataset.annId;
        const ann = useAnnStore.getState().list.find((a) => a.id === id);
        if (!ann) return;
        const rect = m.getBoundingClientRect();
        openEditor(ann, rect);
      };
    });
  }, [setOrphan, openEditor, secondary, effAnnList]);

  repaintRef.current = repaintAnns;

  /* ---------------- 渲染 ---------------- */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let cancelled = false;
    const r = renderInto(host, doc.content, {
      docPath: docRelPath,
      knownMd,
      theme,
      codeWrap,
      allowHtml,
      fmDefaultOpen,
      toAssetUrl,
      onAnchor: (id) => {
        // R11-A5：目标可能在被折叠的章节里。先展开再滚，否则滚过去是空白。
        //
        // R15-F2：**必须在自己的宿主里找**，不能用 `document.getElementById`。
        // 两栏同时渲染同一篇文档时（用户并排对照两篇同名笔记的同一节，
        // 或者干脆把同一篇开两栏），主栏与副栏的标题 id 完全一样，
        // 全局查找永远只返回主栏那个 —— 在副栏点目录链接，滚的是主栏。
        const esc = id.replace(/["\\]/g, '\\$&');
        const local = host.querySelector<HTMLElement>(`[id="${esc}"]`);
        revealSectionFor(local);
        if (local) local.scrollIntoView({ block: 'start', behavior: 'smooth' });
        // R13b-P1：滚动只是「视觉结果」，还得通知上层「这次跳转要进历史栈」。
        //
        // 漏掉这一行的后果是整条链路静默断掉：`App::handleAnchorNav` 从未被
        // 调用 → 页内锚点跳转不进 `NavHistory` → 点完标题旁的链接后按
        // Alt+← 是空操作（栈指针没动，`replayHistoryEntry` 从未执行）。
        // 更要紧的是上一轮的 E2E 因此假绿：它断言了「按 Alt+← 之后还在甲篇」，
        // 而栈里本来就没有新条目，那个断言无论如何都成立。
        //
        // R15-F2：副栏不上报 —— 历史栈是主栏的，副栏里点个锚点不该改写它。
        if (!secondary) cbRef.current.onAnchor?.(id);
      },
      onHeadingAnchor: (id) => {
        cbRef.current.onHeadingAnchor?.(id);
      },
      onOpenDoc: (p, a, o) => cbRef.current.onOpenDoc?.(p, a, o),
      onOpenDir: (p) => cbRef.current.onOpenDir?.(p),
      onOpenHtml: (p) => cbRef.current.onOpenHtml?.(p),
      onExternal: (h) => cbRef.current.onExternal?.(h),
      onOpenFile: (p, d) => cbRef.current.onOpenFile?.(p, d),
      onImage: (s, alt) => cbRef.current.onImage?.(s, alt),
      /*
       * R16-4：折叠状态变化上报。
       *
       * 渲染管线在用户点标题旁箭头时会回调（手动折的也要记，否则切走切回
       * 手动折起来的会自己展开）。`App` 收到后写进 `foldedByPathRef`。
       *
       * 副栏不上报：折叠记忆按文档路径存，副栏常用来对照另一篇，
       * 把它的折叠状态写进记忆会污染那篇文档下次打开时的样子。
       */
      onFoldChange: (foldedIds) => {
        if (secondary) return;
        cbRef.current.onFoldChange?.(doc.path, foldedIds);
      },
      /*
       * R15-F2 铁律 ④ 在渲染层的延伸：副栏的待办方框不可点。
       *
       * 勾待办会写磁盘原文，而 `onToggleTask` 内部读的是
       * `useDocStore.getState().doc`（主栏那篇）来算行号与校验文本 ——
       * 副栏里点一个方框，改的会是主栏那一篇的第 N 行。字面意义上的
       * 「两栏串台」，而且直接改错文件。所以干脆不给它可点的方框。
       */
      tasksInteractive: !secondary,
      onToggleTask: (task, el) => {
        if (secondary) return;
        const cur = el.dataset.checked === 'true';
        void onToggleTask(task.line, !cur, el);
      },
    });
    renderedRef.current = r;

    /*
     * R16-4：恢复这篇文章上次的折叠状态。
     *
     * 位置必须在**正文插完之后、滚动还原之前**：
     * - `useScrollMemory` 的恢复按 `renderToken` 触发，它量的是块的位置；
     *   要是等它跑完再折叠，被折起来的那些节高度塌成 0，还原会落到错误的地方。
     * - 也不能放进 `revealSectionFor` 之后再折 —— 那条路是「滚到某节」，
     *   顺序反了会把刚展开的目标又折回去。
     *
     * 从 `cbRef.current` 读而不是从 `props` 解构：这个 effect 的依赖里不含
     * `initialFoldedIds`（它每次渲染都可能是新数组），读 ref 才不会因为
     * 父组件随便重渲染一次就把用户后来手动展开的又折回去。
     */
    const foldedIds = cbRef.current.initialFoldedIds;
    if (foldedIds && foldedIds.length > 0) applyFoldedHeadingIds(host, foldedIds);
    // 第三轮审计 P1-1：把这份渲染挂到内容总线上。
    // `FindBar`（还有将来的滚动记忆、大纲、批注重画）从这里拿到
    // 「正文已经换好了」的准确信号 —— 它们拿不到 `r` 本身。
    //
    // R15-F2 铁律 ②：**副栏不挂总线**。总线是单例，副栏挂上去之后
    // `Ctrl+F`、滚动锚点、`exportDoc` 的 `settleContent()` 全都会拿到
    // 右栏那份渲染 —— 查找条会去搜右栏正文，导出会把右栏当成本文。
    if (!secondary) setActiveContent(doc.path, r);

    // 渲染完立刻画批注
    requestAnimationFrame(() => {
      if (cancelled) return;
      repaintRef.current();
    });

    // 立刻把大纲交给父组件（F09）
    cbRef.current.onOutline?.(r.result.outline);

    // 等 mermaid 和公式都画完再上报：
    // 它们都会改变内容高度，早报会让滚动锚点算错位置。
    // P1-8：分块渲染时 mermaidDone/mathDone 已经串在「内容插完」之后，
    // 所以这里等它们就等于等分块也插完了。
    void Promise.all([r.mermaidDone, r.mathDone]).then(() => {
      if (cancelled) return;
      // 异步渲染改变布局后再画一次批注更稳
      repaintRef.current();
      cbRef.current.onRendered?.(r);

      /*
       * R16-4 补修：分块渲染的文档，后半段的标题在首次挂载时还不存在
       * （`applyFoldedHeadingIds` 找不到 id 就跳过），于是「切走再切回」
       * 只能恢复被折章节的前一半，后面那些又展开着 —— 看起来像折叠记忆只记了一半。
       * 这里等分块全部插完再幂等补一遍：已经是折起状态的标题
       * `setHeadingFolded` 直接返回 false，不会重复改 DOM，也不会抖动。
       * 必须放在消费 `readJumpLine` 之前：目标行可能在补折之前的可见位置，
       * 先折再滚才能落到正确的地方。
       */
      if (!secondary) {
        const foldedNow = cbRef.current.initialFoldedIds;
        const foldHost = hostRef.current;
        if (foldedNow && foldedNow.length > 0 && foldHost) {
          applyFoldedHeadingIds(foldHost, foldedNow);
        }
      }

      /*
       * R15-U2：消费 `readJumpLine`（从编辑模式退回阅读时带出来的视口首行）。
       *
       * 位置必须**在正文全部插好之后**才消费：分块渲染时前面几块插完就滚，
       * 后面的块插进来会把目标行顶下去，白跳一次。
       * 顺序是先展开折叠章节再滚 —— 目标行可能在折起来的节里，不展开的话
       * `scrollToLine` 找不到那个块。
       *
       * R15-F2：副栏不消费它。`readJumpLine` 是「主栏从编辑器退回来」的
       * 一次性意图，副栏抢着消费会把它置 null，主栏就再也拿不到了。
       */
      const target = secondary ? 0 : (useDocStore.getState().readJumpLine ?? 0);
      if (target && target > 0) {
        useDocStore.getState().setReadJumpLine(null);
        const host = hostRef.current;
        const scroller = scrollRef.current;
        if (host && scroller) {
          const block = nearestBlockAtLine(host, target);
          if (block) revealSectionFor(block);
          scrollToLine(host, target);
        }
      }
    });

    return () => {
      cancelled = true;
      // P1-8：超长文档的分块是一帧一帧插的。切文件/卸载时如果不停，
      // 后面的帧会继续往已经换掉的容器里塞旧文档的内容。
      r.cancel();
      // P1-1：从总线上摘掉这份渲染（只摘自己那份，见函数内注释）
      // R15-F2 铁律 ②：副栏没挂上去，就不能摘 —— `clearActiveContent`
      // 内部是「只摘自己那份」，副栏传进去的 r 本来就不在总线上，
      // 但显式跳过更清楚，也省一次 Map 查找。
      if (!secondary) clearActiveContent(r);
    };
    // P1-6：`theme` / `codeWrap` **不在**依赖里。
    // 换主题不该重建整篇 DOM —— 那会丢滚动位置和已画好的批注高亮。
    // 皮肤变了走下面那个轻量 effect，只重跑高亮 + 重画 mermaid。
    //
    // P1-3（第三轮审计）：`knownMd` 也**不在**依赖里。它由 `files` 派生，
    // 而 `files` 每次刷新都换引用 —— 于是工作区里增删任意一个文件都会
    // 重建整篇正文：滚动位置跳、选区丢、卡顿、FindBar 的高亮静默消失。
    // 它实际只影响「哪些 md 链接该灰掉」，所以改走下面那个轻量 effect
    // （`refreshLinks`）原地翻 class。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.path, renderToken, docRelPath, allowHtml, fmDefaultOpen, secondary]);

  /* ---------------- 工作区文件增删：只重判链接存在性，不重建 DOM ---------------- */
  /**
   * P1-3（第三轮审计）：`knownMd` 变了只重跑链接判定。
   *
   * 主渲染 effect 已经把当时的 `knownMd` 用过了，这里要跳过它那一次 ——
   * 用 `linksKnownRef` 记「当前 DOM 是用哪一份 knownMd 画的」，
   * 与最新值相同就直接返回，避免刚渲染完又白扫一遍全篇 `<a>`。
   *
   * 注意比较的是**引用**：`knownMd` 为 `undefined`（单文件模式 /
   * 工作区还没加载）时也算一个有效的「值」，要能跟「有集合」区分开。
   */
  const linksKnownRef = useRef<Set<string> | undefined | null>(null);
  useEffect(() => {
    linksKnownRef.current = knownMd;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.path, renderToken]);

  useEffect(() => {
    if (linksKnownRef.current === knownMd) return;
    linksKnownRef.current = knownMd;
    renderedRef.current?.refreshLinks(knownMd);
  }, [knownMd]);

  /* ---------------- 换主题 / 换行：轻量刷新，不重建 DOM ---------------- */
  /**
   * P1-6：以前 `theme` 在渲染 effect 的依赖里，切一次主题就整篇重渲染，
   * 滚动位置和批注高亮全丢。现在只让 `refreshHighlight` 重跑高亮任务
   * （以及重画 mermaid，它的配色是算进 SVG 里的，CSS 变量管不到）。
   */
  const skinRef = useRef<{ theme: typeof theme; codeWrap: boolean } | null>(null);
  useEffect(() => {
    // 整篇渲染时 renderInto 已经用当时的 theme/codeWrap 画过了，
    // 记下来，避免紧接着再白刷一遍。
    skinRef.current = { theme, codeWrap };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.path, renderToken]);

  useEffect(() => {
    const prev = skinRef.current;
    if (prev && prev.theme === theme && prev.codeWrap === codeWrap) return;
    skinRef.current = { theme, codeWrap };
    const r = renderedRef.current;
    if (!r) return;
    void r.refreshHighlight(theme, codeWrap);
  }, [theme, codeWrap]);

  // 批注列表变化时重画
  useEffect(() => {
    repaintRef.current();
  }, [annList, repaintAnns]);

  /* ---------------- 划词 -> 浮动条 ---------------- */
  useEffect(() => {
    // R15-F2 铁律 ④：副栏不挂划词浮条。
    //
    // `annotations.ts` 的浮条是**模块级单实例** `tipEl`：副栏一挂，
    // 用户在副栏划词就把主栏那根浮条抢了过来，而浮条上的「高亮」按钮
    // 会拿 `useDocStore.getState().doc`（主栏那篇）去加批注 —— 高亮落在
    // 用户根本没在看的文档上。
    if (secondary) return;
    const host = hostRef.current;
    if (!host) return;

    const onMouseUp = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest('.ann-tip') || t?.closest('.ann-editor') || t?.closest('mark.ann')) return;

      // 等选区稳定
      setTimeout(() => {
        const anchor = selectionAnchor(host);
        if (!anchor) {
          hideAnnTip();
          return;
        }
        // R11-P1：锁定态**不再弹黄色 toast**。
        //
        // 以前这里只要划选 ≥2 字就 `toast.warn('划词高亮需要先解锁')`，用户想
        // 顺手复制一段代码都会被拦一次；连划几次就摞一屏黄条（第十轮那个
        // 「同款提示去重」只是把 6 条压成 1 条，根子上还是在打断人）。
        // 现在锁不锁都弹同一根轻浮条：只读那半区永远可用（字数 / 复制 /
        // 页内搜），批注那半区在锁定态只给一颗低调的「解锁高亮」。
        presentTip(anchor);
      }, 10);
    };

    const onMouseDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest('.ann-tip') || t?.closest('.ann-editor')) return;
      hideAnnTip();
    };

    // 第三轮深化审计 P1-5：`Esc` 不再在这里监听。浮动条与编辑框各自会
    // 压一层覆盖层栈（见 `annotations.ts` 的 `popTip`/`popEditor`），
    // `Esc` 由栈顶独家消费 —— 这样「批注编辑框开着时按 Esc」不会再连带
    // 把专注模式一起退掉，也不会出现「两个浮层一起关」。

    host.addEventListener('mouseup', onMouseUp);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      host.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [presentTip, secondary]);

  // 换文件时关掉浮动层（副栏没挂浮条，但它仍可能被主栏的浮条残留影响）
  useEffect(() => {
    return () => {
      if (secondary) return;
      hideAnnTip();
      hideAnnEditor();
    };
  }, [doc.path, secondary]);

  /**
   * 正文右键菜单（R11-S6-FE · C 类）。
   *
   * 分流顺序是有讲究的：**选区优先**。用户在链接上拖选了一段字再按右键，
   * 他想要的是复制那段字，不是打开链接；反过来没选区时才按元素类型分。
   * 以前这里什么都不拦，WebView2 弹的是「检查 / 查看源代码」，普通用户
   * 完全没法用。
   */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const onCtx = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      e.preventDefault();
      const items: ContextMenuItem[] = [];
      const sel = window.getSelection();
      const selected = sel && !sel.isCollapsed ? sel.toString().trim() : '';

      if (selected) {
        items.push({
          label: '复制纯文本',
          hint: `${selected.length} 字`,
          onClick: () => {
            void copyToClipboard(selected).then((ok) => {
              if (ok) toast.ok('已复制');
              else toast.err('复制失败');
            });
          },
        });
        items.push({
          label: '复制为富文本',
          onClick: () => void copySelectionRichText(),
        });
        // R15-F2：副栏不给「在本文查找此词」。
        // `FindBar` 只服务主栏（它按 `#doc-scroll .doc` 建索引），从副栏
        // 触发会把主栏的查找条打开、搜的是主栏正文 —— 用户会以为查找坏了。
        if (!secondary) {
          items.push({
            label: '在本文查找此词',
            onClick: () => {
              useFindStore.getState().setQuery(selected.slice(0, 80));
              useFindStore.getState().openFind();
            },
          });
        }
      } else {
        const link = t.closest('a');
        const img = t.closest('img');
        const math = t.closest<HTMLElement>('.math-ready[data-tex]');

        if (math?.dataset.tex) {
          const tex = math.dataset.tex;
          items.push({
            label: '复制 LaTeX 源码',
            onClick: () => {
              void copyToClipboard(tex).then((ok) => {
                if (ok) toast.ok('已复制 LaTeX');
                else toast.err('复制失败');
              });
            },
          });
        }

        if (img) {
          const src = img.getAttribute('src') ?? '';
          const raw = img.getAttribute('data-raw-src') ?? '';
          items.push({
            label: '查看大图',
            onClick: () => img.click(),
          });
          items.push({
            label: '复制图片',
            onClick: () => void copyImageToClipboard(src),
          });
          if (raw || src) {
            const addr = raw || src;
            items.push({
              label: '复制图片地址',
              onClick: () => {
                void copyToClipboard(addr).then((ok) => {
                  if (ok) toast.ok('已复制地址');
                  else toast.err('复制失败');
                });
              },
            });
          }
        } else if (link) {
          const href = link.getAttribute('href') ?? '';
          items.push({
            label: '打开链接',
            onClick: () => link.click(),
          });
          if (href) {
            items.push({
              label: '复制链接地址',
              onClick: () => {
                void copyToClipboard(href).then((ok) => {
                  if (ok) toast.ok('已复制链接');
                  else toast.err('复制失败');
                });
              },
            });
          }
        } else {
          /*
           * 空白处：文档级动作。
           *
           * R15-F2：副栏这里**必须用自己那篇**，不能用 `useDocStore.getState()`。
           * 全局 store 里装的是主栏的文档 —— 在副栏空白处点「复制本文链接」，
           * 复制出来的会是主栏那篇的链接；「在资源管理器中显示」打开的也是
           * 主栏的目录。这类错「看起来像功能坏了」，其实是拿错了文档对象。
           */
          const cur = useDocStore.getState();
          const docPath = secondary ? doc.path : (cur.doc?.path ?? '');
          const relPath = secondary ? docRelPath : (cur.relPath ?? '');
          items.push({
            label: '复制本文链接',
            onClick: () => {
              const url = buildShareUrl({
                file: relPath,
                anchor: '',
                absPath: docPath,
              });
              void copyToClipboard(url).then((ok) => {
                if (ok) toast.ok('已复制本文链接');
                else toast.err('复制失败');
              });
            },
          });
          // 复制全文走的是 `.doc` 宿主选择器（`copyDocHtml` 内部按
          // `document.querySelector('.doc')` 找第一篇）—— 副栏里给这一项
          // 会复制到主栏正文，所以干脆不给。打印、导出同理，只在主栏提供。
          if (!secondary) {
            items.push({
              label: '复制全文（含格式）',
              onClick: () => void copyDocHtml(),
            });
          }
          items.push({ sep: true });
          items.push({
            label: '在资源管理器中显示',
            onClick: () => {
              if (!docPath) return;
              void backend
                .browseReveal(docPath)
                .then((msg) => toast.ok(msg))
                .catch((err) => toast.err(toBackendError(err).message));
            },
          });
        }

        /*
         * R15-U2：正文右键「从此处编辑」。
         *
         * 落点靠 `[data-line-start]` —— P1-1 给每个块级元素都标了源码起始行，
         * 所以从鼠标点中的节点往上找最近的块就能拿到「你点的是第几行」。
         * 只在宿主传了 `onEditAtLine` 时出现（副栏的只读渲染不传）。
         */
        const editLineOf = (el: HTMLElement | null): number => {
          const attr = el?.closest<HTMLElement>('[data-line-start]')?.dataset.lineStart;
          const n = attr ? Number(attr) : 0;
          return Number.isFinite(n) && n > 0 ? n : 1;
        };
        if (cbRef.current.onEditAtLine) {
          const line = editLineOf(t);
          items.push({ sep: true });
          items.push({
            label: '从此处编辑',
            hint: `第 ${line} 行`,
            onClick: () => cbRef.current.onEditAtLine?.(Math.max(1, line)),
          });
        }
      }

      if (items.length === 0) return;
      openContextMenu({ x: e.clientX, y: e.clientY, items });
    };

    host.addEventListener('contextmenu', onCtx);
    return () => host.removeEventListener('contextmenu', onCtx);
  }, [doc.path, docRelPath, renderToken, secondary]);

  /* ---------------- R11-A2：脚注悬浮预览 ---------------- */
  /**
   * 依赖 `[doc.path, renderToken]`，跟正文右键菜单一样：DOM 重建了才需要重绑。
   * 纯样式/字号变化不重建 DOM，脚注引用节点还在原地，监听器继续有效。
   */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    return installFootnotePopover(host);
  }, [doc.path, renderToken]);

  /* ---------------- R11-A3：悬停链接的左下角地址预览条 ---------------- */
  /**
   * 位置感知的三档文案：
   * - 外链（`http(s)://`、`mailto:` 等）→ 完整 href，用户能看出要跳去哪；
   * - 工作区内的 md → 相对路径（这就是他平时找文件时看到的样子）；
   *   链接目标不存在时前缀「缺失：」—— 点下去会弹「文件不存在」，先说清楚；
   * - 页内锚点 → `#id`，比裸 `#` 有信息量。
   *
   * 排除 `.anchor-btn`：那是标题旁的「#」，它自己已经有很高的悬停反馈，
   * 而且它的 href 是 `#heading-id`，跟着显示一条 `#id` 纯属噪音。
   */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let hideTimer: ReturnType<typeof setTimeout> | null = null;

    const labelOf = (a: HTMLAnchorElement): string => {
      const raw = a.getAttribute('href') ?? '';
      if (!raw) return '';
      if (raw.startsWith('#')) return raw;
      const cls = a.classList;
      if (cls.contains('md') || cls.contains('md-missing') || cls.contains('internal')) {
        let rel = raw;
        try {
          rel = decodeURI(raw);
        } catch {
          // 编码不合法就按原样显示，别因为一个链接让整块预览失效
        }
        return cls.contains('md-missing') ? `缺失：${rel}` : rel;
      }
      if (/^(https?|mailto|tel):/i.test(raw)) return raw;
      // 其它（目录、html、相对图片等）按原样给出，总比什么都不显示好
      return raw;
    };

    const onOver = (e: MouseEvent) => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      const a = t.closest('a[href]');
      if (!(a instanceof HTMLAnchorElement)) return;
      if (a.classList.contains('anchor-btn')) return;
      const text = labelOf(a);
      if (!text) return;
      if (hideTimer !== null) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
      setHoverLink(text);
    };

    const onOut = (e: MouseEvent) => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (!t.closest('a[href]')) return;
      // 移出后给一点点余量：鼠标从一个链接直接划到相邻链接时，
      // 中间会派发一次 out 再一次 over，立刻清空会闪一下。
      if (hideTimer !== null) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        hideTimer = null;
        setHoverLink(null);
      }, 60);
    };

    host.addEventListener('mouseover', onOver);
    host.addEventListener('mouseout', onOut);
    return () => {
      if (hideTimer !== null) clearTimeout(hideTimer);
      host.removeEventListener('mouseover', onOver);
      host.removeEventListener('mouseout', onOut);
      setHoverLink(null);
    };
  }, [doc.path, renderToken]);

  // 批注面板里点「编辑」时，由 App 派发事件到这里打开编辑框
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ ann: import('@/backend').Annotation; rect: DOMRect | null }>)
        .detail;
      if (!detail?.ann) return;
      openEditor(detail.ann, detail.rect);
    };
    window.addEventListener('mdreader:open-ann-editor', handler);
    return () => window.removeEventListener('mdreader:open-ann-editor', handler);
  }, [openEditor]);

  /*
   * R15-U2：本次挂载是否要跳过进度恢复。
   *
   * **只在首次渲染那一刻取一次快照**：`readJumpLine` 会在下面的渲染 effect 里
   * 被消费（置 null），如果每帧都读，`useScrollMemory` 就再也看不到它了。
   * 取快照的时机正好是 Reader 重新挂载的那一刻 —— 从编辑模式退回阅读时
   * `readJumpLine` 已经在 store 里等着了。
   *
   * 第八轮 P1：这个 ref 保持「本次挂载的常量」，**一次性语义由 hook 内部实现**
   * （`useScrollMemory` 里那张通行证用完即作废）。放在这里 write-once 会让
   * 语义分散到两处，也挡不住 StrictMode 的二次重挂。
   */
  const skipRestoreRef = useRef(useDocStore.getState().readJumpLine !== null);

  // F18：滚动位置记忆（保存 + 恢复）。放在 Reader 内部，容器 ref 一定就绪。
  // R13-P2-3：把追底模式传下去 —— 开启时同文档重载不还原记忆位置，
  // 否则它和「推到底」互相抢 scrollTop，滚动条会来回跳。
  // R15-U2：`skipRestore` 让「从编辑模式回来」的那一次不被旧进度拽走。
  // R15-F2 铁律 ⑤：副栏传 `disabled`，这个 hook 在副栏里等于不存在 ——
  // 它不读库、不写库、不挂滚动监听，副栏看任何文件都不会污染那篇的阅读进度。
  useScrollMemory(
    doc.path,
    scrollRef,
    renderToken,
    followTail,
    skipRestoreRef.current,
    secondary,
  );

  /**
   * R11-S5：Ctrl+滚轮缩放字号。
   *
   * 听原生 `wheel` 而不是 React 的 `onWheel`，因为必须 `preventDefault()`
   * 才能压住 WebView 自己的页面缩放 —— 而 React 的合成事件挂在容器上，
   * 现代浏览器对它调 `preventDefault` 已经无效（被动监听），只能靠
   * `{ passive: false }` 的原生监听。
   *
   * 只有按住 Ctrl（macOS 上 Cmd）才接管：普通滚轮是翻页，抢过来会让人
   * 滚不动文档。Alt 组合也要放行，那是别的软件的快捷键。
   */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let last = 0;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      e.preventDefault();
      // 触控板一次手势会连发几十个 wheel 事件，80ms 节流让字号按「顿」跳
      // 而不是一路狂飙；deltaY 的正负决定方向，大小不参与计算。
      const now = Date.now();
      if (now - last < 80) return;
      last = now;
      adjustFontSize(e.deltaY < 0 ? 1 : -1);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [adjustFontSize, scrollRef]);

  /**
   * R11-A3：悬停链接时左下角显示的地址。
   *
   * 浮条由 Reader 自己渲染，但**挂在 `.doc-scroll` 之外**（见下面的 JSX）：
   * `position: absolute` 放在滚动容器内部会跟着内容一起滚走，
   * 而 `.shell__main` 已经是定位上下文，做它的绝对定位子元素正好贴住
   * 阅读区左下角，且不会盖到左侧栏。
   */
  const [hoverLink, setHoverLink] = useState<string | null>(null);

  /** R11-S5：缩放后右上角淡显「15px」，让用户知道当前多大。 */
  const [zoomHint, setZoomHint] = useState<number | null>(null);
  const fontSize = useUiStore((s) => s.fontSize);
  const zoomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevFontRef = useRef(fontSize);
  useEffect(() => {
    if (prevFontRef.current === fontSize) return;
    prevFontRef.current = fontSize;
    setZoomHint(fontSize);
    if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
    zoomTimerRef.current = setTimeout(() => setZoomHint(null), 900);
  }, [fontSize]);
  useEffect(() => {
    return () => {
      if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
    };
  }, []);

  /*
   * R15-F2 铁律 ①：副栏的滚动容器**不设** `id="doc-scroll"`。
   *
   * 主栏之外还有一堆东西按这个 id 找容器：回顶按钮、`FindBar`、
   * `scrollAnchor`、大纲跳转、`useReaderKeys` 的翻页、App 的滚动百分比监听。
   * 副栏再挂一个 `id` 就会出现两个同 id 元素 —— `getElementById` 只返回
   * 文档里**第一个**，而「第一个」取决于挂载顺序与条件渲染，不可预测。
   * 后果是「按 PageDown 滚的是右边那栏」「回顶按钮把对照栏滚回顶部」。
   *
   * 给一个独立的 `split-scroll` 类：滚动样式照旧，但谁也不会误认它。
   */
  return (
    <>
      <div
        className={secondary ? 'doc-scroll split-scroll' : 'doc-scroll'}
        id={secondary ? undefined : 'doc-scroll'}
        ref={scrollRef}
      >
        {zoomHint !== null && (
          <div className="zoom-pill" aria-hidden="true">
            {zoomHint}px
          </div>
        )}
        {/*
          dangerouslySetInnerHTML 为空串，是为了告诉 React：
          "这个 div 的子节点不归你管"。
          渲染管线（renderInto）会独占并重写它的 children；
          批注绘制还会往里面插 <mark>。
          如果没有这一行，React 卸载/更新时会尝试 removeChild 它认为存在的
          子节点，从而抛 "The node to be removed is not a child of this node"。
        */}
        <div
          className="doc"
          ref={hostRef}
          data-doc-path={doc.path}
          dangerouslySetInnerHTML={{ __html: '' }}
        />
      </div>
      {/*
        R11-A3：Chrome 风格的地址预览条。

        它在 `.doc-scroll` **外面** —— 滚动容器的绝对定位子元素会跟着内容
        一起滚走，而这条浮条必须钉在阅读区左下角不动。放在这里，它的定位
        上下文就是 `.shell__main`（`position: relative`），正好贴住阅读区
        左边界，不会盖到左侧栏也不会跑到大纲栏那边。

        `aria-hidden` 是因为它只是鼠标悬停的辅助信息 —— 屏幕阅读器用户
        拿不到「悬停」这个动作，念出来只会打断朗读节奏。链接本身有 title。
      */}
      {hoverLink !== null && (
        <div className="link-preview" aria-hidden="true">
          {hoverLink}
        </div>
      )}
    </>
  );
}

/** 更新任务统计条（勾选后立即反映） */
function updateTaskStat(host: HTMLElement | null): void {
  if (!host) return;
  const stat = host.querySelector<HTMLElement>('.task-stat');
  if (!stat) return;
  const items = host.querySelectorAll<HTMLElement>('li.task');
  const total = items.length;
  let done = 0;
  items.forEach((li) => {
    if (li.classList.contains('done')) done++;
  });
  const pct = total ? Math.round((done / total) * 100) : 0;
  const d = stat.querySelector('.task-done');
  const p = stat.querySelector('.task-pct');
  const bar = stat.querySelector<HTMLElement>('.bar > i');
  if (d) d.textContent = String(done);
  if (p) p.textContent = `${pct}%`;
  if (bar) bar.style.width = `${pct}%`;
}
