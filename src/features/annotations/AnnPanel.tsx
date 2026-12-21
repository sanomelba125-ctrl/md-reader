/**
 * 批注面板（F22，Ctrl+M）。
 *
 * R11-P10 补了两件「批注攒起来之后才需要」的事：一键把批注摘要复制走
 * （导出到文件要选路径，贴到聊天窗口不需要）、按颜色筛（复习时常常只想
 * 看标红的那些）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { Annotation } from '@/backend';
import { Icon } from '@/components/Icon';
import { ANN_COLORS, ANN_COLOR_NAME, type AnnColor } from '@/features/annotations/annotations';
import {
  type GlobalAnnGroup,
  type GlobalExportMeta,
} from '@/features/annotations/exportGlobal';

/** 从绝对路径取文件名（全库分组头用；不引入 node:path，浏览器里也没有） */
function fileNameOf(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? p;
}

/** 从绝对路径取「父目录名/文件名」，给分组头做二级定位 */
function shortPathOf(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  if (parts.length === 0) return p;
  const name = parts[parts.length - 1]!;
  const parent = parts[parts.length - 2];
  return parent ? `${parent}/${name}` : name;
}

export interface AnnPanelProps {
  list: Annotation[];
  orphanIds: Set<string>;
  onJump: (ann: Annotation) => void;
  onEdit: (ann: Annotation) => void;
  onDelete: (ann: Annotation) => void;
  onExport: () => void;
  /** R11-P10：把批注摘要写进剪贴板（与「导出」共用后端生成的内容） */
  onCopy: () => void;
  onClearAll: () => void;
  onClose: () => void;
  /**
   * R15-F3：拉取全库批注。
   *
   * 做成回调而不是在面板里直接调 `backend`：面板是个纯展示组件（现有
   * 所有数据都是 props 传进来的），让它自己发 IPC 会把「批注数据从哪来」
   * 拆成两处，测试也得跟着 mock 一层。由 `App` 统一调 `annListAll`。
   */
  onLoadAll: () => Promise<Annotation[]>;
  /** R15-F3：点全库列表里的一条 —— 可能要先切文档再定位 */
  onJumpGlobal: (ann: Annotation) => void;
  /**
   * R16-1：把**筛选后的全库分组**复制到剪贴板。
   *
   * 参数是 `groups` 而不是 `globalList`：面板上的颜色 + 关键词筛选结果必须
   * 原样带出去，否则用户看着 3 条、复制到 12 条。过滤器在面板里，所以裁剪
   * 也在面板里完成，App 只负责「把这段文本放进剪贴板」。
   */
  onCopyGlobal?: (groups: GlobalAnnGroup[], meta: GlobalExportMeta) => void;
  /** R16-1：把筛选后的全库分组导出成 markdown 文件（语义同 `onCopyGlobal`） */
  onExportGlobal?: (groups: GlobalAnnGroup[], meta: GlobalExportMeta) => void;
}

export function AnnPanel(props: AnnPanelProps) {
  const {
    list,
    orphanIds,
    onJump,
    onEdit,
    onDelete,
    onExport,
    onCopy,
    onClearAll,
    onClose,
    onLoadAll,
    onJumpGlobal,
    onCopyGlobal,
    onExportGlobal,
  } = props;

  /**
   * R15-F3：本次/全库。
   *
   * 不占新的右栏面板键（右栏只有 outline/annotations/backlinks 三档，
   * 加第四个会让 Ctrl+M 的语义变模糊）；「全库」是「批注面板的另一个视角」，
   * 两段式切换最贴合。
   */
  const [scope, setScope] = useState<'doc' | 'all'>('doc');

  const sorted = useMemo(() => [...list].sort((a, b) => a.start - b.start), [list]);
  const withNote = sorted.filter((a) => a.note.trim()).length;

  /**
   * R11-P10：颜色筛选。
   *
   * 只影响列表展示，**不动任何一条批注** —— 筛选是「我现在想看什么」，
   * 不是「哪些批注该留着」。所以计数、清空、导出仍然基于全量 `sorted`，
   * 否则用户筛着筛着点清空会只清掉看得见的那几条。
   *
   * 第八轮 P1：**全库模式同样支持颜色筛选**。以前这条筛选条只在
   * `scope === 'doc'` 时渲染，而「全库」恰恰是批注多到需要按色分类的场合
   * —— 用户切到全库就是想「把所有红标的过一遍」，结果只能靠肉眼翻。
   * 现在两个范围共用同一个 `colorFilter`，全库那边与关键词是 AND 关系。
   */
  const [colorFilter, setColorFilter] = useState<AnnColor | null>(null);
  const shown = colorFilter === null ? sorted : sorted.filter((a) => a.color === colorFilter);
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of sorted) m.set(a.color, (m.get(a.color) ?? 0) + 1);
    return m;
  }, [sorted]);

  /*
   * R15-F3 / 第八轮 P1：切到「全库」时拉数据 —— **每次都要拉**。
   *
   * 原实现用一个 `globalList !== null` 的永久短路缓存，注释里的理由是
   * 「全库视图是翻一翻的用途，实时性要求低」。实际用起来不是这样：
   *   1. 用户切到全库 → 看到 12 条 → 切回本文 → 又标了两条 → 再切回全库
   *      → 还是 12 条。他会以为批注没存上。
   *   2. 更常见的是在**别的笔记**里改了批注，全库那份永远停在第一次的快照上。
   * 全库查询本身是一条 SQL（带 limit），几百条也在几毫秒量级，没必要省。
   *
   * 仍然保留 `globalList !== null` 的语义来做「首次未加载」的骨架屏判断，
   * 但**不再用它短路请求**。竞态用自增令牌挡：连点两次只认最后一次的结果。
   */
  const [globalList, setGlobalList] = useState<Annotation[] | null>(null);
  const [globalLoading, setGlobalLoading] = useState(false);
  const [globalQuery, setGlobalQuery] = useState('');
  const allTokenRef = useRef(0);

  /*
   * 第八轮补修（P1）：把 `onLoadAll` 收进 ref，让 `loadAll` 的依赖数组是 `[]`。
   *
   * `onLoadAll` 是从 `App` 传下来的内联箭头函数，App 每重渲染一次它就是新引用。
   * 直接把它放依赖里，`loadAll` 跟着换引用 → 下面那个 effect 的依赖全变 →
   * **App 随便重渲染一下（切主题、动一下窗口、别的 store 变）就重发一次全库 IPC**，
   * 而且每次都会 `setGlobalLoading(true)` 把列表整段卸载重挂，表现为白屏闪烁 +
   * 滚动位置丢失。IPC 本身不贵，但这个行为是错的。
   *
   * 用 ref 存最新回调：读到的永远是当次 render 的 `onLoadAll`（不会拿到旧闭包），
   * 但它的身份不再参与依赖比较。
   */
  const onLoadAllRef = useRef(onLoadAll);
  onLoadAllRef.current = onLoadAll;

  const loadAll = useCallback(async () => {
    const token = ++allTokenRef.current;
    setGlobalLoading(true);
    try {
      const rows = await onLoadAllRef.current();
      if (token !== allTokenRef.current) return;
      setGlobalList(rows);
    } catch {
      if (token !== allTokenRef.current) return;
      setGlobalList([]);
    } finally {
      if (token === allTokenRef.current) setGlobalLoading(false);
    }
  }, []);

  /*
   * 本文批注集合的指纹。用它当依赖而不是 `list` 数组本身：store 每次
   * `load()` 都换新数组，直接依赖会让全库每次重渲染都重发一次 IPC。
   *
   * 第八轮补修：指纹必须带上 `color` 与 `note`。只比 id 的话，「给已有批注
   * 换颜色」和「补写一条备注」都算「没变」→ 全库视图上的色点与备注文字停在
   * 旧值，用户改完以为没保存。
   */
  const listSig = useMemo(
    () => list.map((a) => `${a.id}:${a.color}:${a.note}`).join('\u0000'),
    [list],
  );

  useEffect(() => {
    // 只在看全库时跟随本文批注变化刷新 —— 本文模式发这条 IPC 毫无用处。
    // 切到全库那一刻 scope 变化，这个 effect 也会跑，正好完成首拉。
    if (scope !== 'all') return;
    void loadAll();
  }, [scope, listSig, loadAll]);

  /* 全库模式下的颜色统计（与本文模式同源规则：只看用到的颜色） */
  const globalCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of globalList ?? []) m.set(a.color, (m.get(a.color) ?? 0) + 1);
    return m;
  }, [globalList]);

  /* 全库模式下按 `path` 分组。组顺序用文件名排序（稳定、可预期）。 */
  const groups = useMemo(() => {
    if (scope !== 'all' || globalList === null) return [];
    const q = globalQuery.trim().toLowerCase();
    const hit = (a: Annotation): boolean => {
      // 关键词 + 颜色的 AND 过滤：用户切到全库往往是「把所有红标的过一遍」
      if (colorFilter !== null && a.color !== colorFilter) return false;
      if (!q) return true;
      return a.exact.toLowerCase().includes(q) || a.note.toLowerCase().includes(q);
    };
    const byPath = new Map<string, Annotation[]>();
    for (const a of globalList) {
      if (!hit(a)) continue;
      const arr = byPath.get(a.path);
      if (arr) arr.push(a);
      else byPath.set(a.path, [a]);
    }
    return Array.from(byPath.entries())
      .map(([path, anns]) => ({ path, anns: anns.sort((a, b) => a.start - b.start) }))
      .sort((a, b) => fileNameOf(a.path).localeCompare(fileNameOf(b.path), 'zh-Hans-CN'));
  }, [scope, globalList, globalQuery, colorFilter]);

  /*
   * R16-1：把「当前筛选条件」翻译成导出元信息。
   *
   * 必须与 `groups` 用的是同一份 `colorFilter` / `globalQuery` —— 用户点了
   * 「粉色」，导出的文件头就要写「颜色：粉」，否则过两天再打开这份摘要，
   * 没人知道它为什么只有 3 条。
   */
  const exportMeta = useMemo<GlobalExportMeta>(() => {
    const meta: GlobalExportMeta = {};
    if (colorFilter !== null) meta.colorLabel = ANN_COLOR_NAME[colorFilter];
    if (globalQuery.trim()) meta.query = globalQuery;
    return meta;
  }, [colorFilter, globalQuery]);

  /**
   * R16-1：复制 / 导出共用同一份文本。
   *
   * 注意这里传的是 `groups`（已筛选），不是 `globalList`。
   * 两处各算一次 `formatGlobalAnnotationsMd` 是刻意的：函数纯、成本可忽略，
   * 而缓存一份文本会引入「筛选变了但缓存没失效」的新 bug。
   */
  const handleCopyGlobal = useCallback(() => {
    onCopyGlobal?.(groups, exportMeta);
  }, [onCopyGlobal, groups, exportMeta]);

  const handleExportGlobal = useCallback(() => {
    onExportGlobal?.(groups, exportMeta);
  }, [onExportGlobal, groups, exportMeta]);

  return (
    <div className="ann-panel-inner">
      <div className="ann-panel-head">
        <span className="ann-panel-title">
          {scope === 'doc' ? (
            <>
              批注 <b>{sorted.length}</b>
              {withNote > 0 && <span className="ann-panel-sub">（{withNote} 条写了内容）</span>}
            </>
          ) : (
            <>
              全库批注 <b>{globalList?.length ?? 0}</b>
            </>
          )}
        </span>
        <span className="ann-panel-actions">
          {/* R15-F3：两段式范围切换。放在标题右侧、动作按钮左侧 ——
              「看哪个范围」比「导出/清空」更靠前，用户先定范围再用动作。 */}
          <span className="ann-scope" role="group" aria-label="批注范围">
            <button
              className={`ann-scope-btn${scope === 'doc' ? ' on' : ''}`}
              aria-pressed={scope === 'doc'}
              title="只看当前这篇的批注"
              onClick={() => setScope('doc')}
            >
              本文
            </button>
            <button
              className={`ann-scope-btn${scope === 'all' ? ' on' : ''}`}
              aria-pressed={scope === 'all'}
              title="跨所有笔记看批注"
              onClick={() => {
                /*
                 * 第八轮补修（P1）：切范围与拉数据只能有一个发起方。
                 *
                 * 原来这里 `setScope('all')` 与 `void loadAll()` 连着写，
                 * 而 scope 一变下面那个 effect 必然也跑一次 —— 一次点击发两次
                 * 全库 IPC，两次令牌递增还会让第一次的结果被丢弃（等于白发）。
                 * 现在：首次进入只切 scope，由 effect 拉；已经在全库就当手动刷新。
                 */
                if (scope === 'all') void loadAll();
                else setScope('all');
              }}
            >
              全库
            </button>
          </span>
          {scope === 'doc' && (
            <button
              className="mini-btn"
              onClick={onCopy}
              title="把批注摘要复制到剪贴板"
              aria-label="复制批注摘要"
            >
              复制
            </button>
          )}
          {scope === 'doc' && (
            <button className="mini-btn" onClick={onExport} title="导出为 markdown" aria-label="导出批注为 markdown">
              导出
            </button>
          )}
          {/* R16-1：全库模式下的「复制 / 导出」。
              与本文模式的按钮互斥（各渲染各的），因为两者的产出范围完全不同：
              本文模式导的是当前文档，全库模式导的是**筛选之后的全库分组**。
              清空按钮**只属于本文模式** —— 全库清空等于一键抹掉所有笔记的批注，
              那是灾难级的误操作，不能给一个离「复制」这么近的按钮。 */}
          {scope === 'all' && groups.length > 0 && (
            <button
              className="mini-btn"
              onClick={handleCopyGlobal}
              title="把筛选后的全库批注复制到剪贴板"
              aria-label="复制全库批注摘要"
            >
              复制
            </button>
          )}
          {scope === 'all' && groups.length > 0 && (
            <button
              className="mini-btn"
              onClick={handleExportGlobal}
              title="把筛选后的全库批注导出为 markdown"
              aria-label="导出全库批注为 markdown"
            >
              导出
            </button>
          )}
          {scope === 'doc' && sorted.length > 0 && (
            <button
              className="mini-btn danger"
              onClick={onClearAll}
              title="清空本文全部批注"
              aria-label="清空本文全部批注"
            >
              清空
            </button>
          )}
          <button className="icon-btn" onClick={onClose} title="关闭面板" aria-label="关闭">
            ×
          </button>
        </span>
      </div>

      {/* R15-F3：全库模式下的关键词搜索（本文模式不需要 —— 一篇里几十条
          直接滚比较快，多一个输入框反而多一次点击） */}
      {scope === 'all' && (
        <div className="ann-global-search">
          <input
            className="ann-global-input"
            placeholder="搜批注内容…"
            value={globalQuery}
            onChange={(e) => setGlobalQuery(e.target.value)}
            aria-label="搜索全库批注"
          />
        </div>
      )}
      {/* 第八轮 P1：颜色筛选条两个范围都显示 —— 全库恰恰是批注多到需要按色
          分类的场合。本文模式只看本文的颜色，全库模式看全库的。 */}
      {scope === 'doc' && sorted.length > 0 && (
        <div className="ann-filter" role="group" aria-label="按颜色筛选批注">
          <button
            className={`ann-filter-dot${colorFilter === null ? ' on' : ''}`}
            onClick={() => setColorFilter(null)}
            title="全部"
            aria-label="显示全部颜色"
            aria-pressed={colorFilter === null}
          >
            全部
          </button>
          {ANN_COLORS.map((c) => {
            const n = counts.get(c) ?? 0;
            // 一个颜色都没用上就不占位置 —— 5 颗灰点只会让人以为坏了
            if (n === 0) return null;
            return (
              <button
                key={c}
                className={`ann-filter-dot c-${c}${colorFilter === c ? ' on' : ''}`}
                onClick={() => setColorFilter((v) => (v === c ? null : c))}
                title={`只看${ANN_COLOR_NAME[c]}色（${n} 条）`}
                aria-label={`只看${ANN_COLOR_NAME[c]}色批注`}
                aria-pressed={colorFilter === c}
              >
                {n}
              </button>
            );
          })}
        </div>
      )}
      {scope === 'all' && (globalList?.length ?? 0) > 0 && (
        <div className="ann-filter" role="group" aria-label="按颜色筛选全库批注">
          <button
            className={`ann-filter-dot${colorFilter === null ? ' on' : ''}`}
            onClick={() => setColorFilter(null)}
            title="全部"
            aria-label="显示全部颜色"
            aria-pressed={colorFilter === null}
          >
            全部
          </button>
          {ANN_COLORS.map((c) => {
            const n = globalCounts.get(c) ?? 0;
            if (n === 0) return null;
            return (
              <button
                key={c}
                className={`ann-filter-dot c-${c}${colorFilter === c ? ' on' : ''}`}
                onClick={() => setColorFilter((v) => (v === c ? null : c))}
                title={`只看${ANN_COLOR_NAME[c]}色（${n} 条）`}
                aria-label={`只看${ANN_COLOR_NAME[c]}色批注`}
                aria-pressed={colorFilter === c}
              >
                {n}
              </button>
            );
          })}
        </div>
      )}

      <div className="ann-panel-list">
        {/* 第八轮补修（P1）：骨架只在「首次还没有任何数据」时出现。
            后台静默刷新（re-fetch）期间绝不能把已渲染的列表卸载掉 ——
            卸载会丢滚动位置，视觉上就是一次白屏闪烁。 */}
        {scope === 'all' && globalLoading && globalList === null && (
          <div className="ann-empty">正在读取全库批注…</div>
        )}
        {scope === 'all' && globalList !== null && groups.length === 0 && (
          <div className="ann-empty">
            {globalQuery.trim() || colorFilter !== null
              ? '没有匹配的批注。'
              : '全库还没有任何批注。'}
          </div>
        )}
        {scope === 'all' &&
          globalList !== null &&
          groups.map((g) => (
            <div className="ann-group" key={g.path}>
              <div className="ann-group-head" title={g.path}>
                <Icon name="fileText" size={12} />
                <span className="ann-group-name">{fileNameOf(g.path)}</span>
                <span className="ann-group-path">{shortPathOf(g.path)}</span>
                <span className="ann-group-count">{g.anns.length}</span>
              </div>
              {g.anns.map((a) => (
                <div
                  key={a.id}
                  className="ann-item"
                  role="button"
                  tabIndex={0}
                  title="跳到这条批注"
                  onClick={() => onJumpGlobal(a)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') onJumpGlobal(a);
                  }}
                >
                  <div className="ann-item-head">
                    <span className={`ann-swatch-static c-${a.color}`} title={ANN_COLOR_NAME[(a.color as AnnColor) ?? 'yellow']} />
                    <span className="ann-item-spacer" />
                  </div>
                  <div className="ann-item-quote">「{a.exact.replace(/\n/g, ' ').slice(0, 120)}」</div>
                  {a.note.trim() ? (
                    <div className="ann-item-note">{a.note}</div>
                  ) : (
                    <div className="ann-item-nonote">（只做了高亮）</div>
                  )}
                </div>
              ))}
            </div>
          ))}

        {scope === 'doc' && sorted.length === 0 && (
          <div className="ann-empty">
            这篇还没有批注。
            <br />
            <br />
            用鼠标选中正文里的任意一段文字，会浮出一个颜色条，点一下就加高亮；
            再点高亮处可以写批注。
          </div>
        )}
        {scope === 'doc' && sorted.length > 0 && shown.length === 0 && (
          <div className="ann-empty">这个颜色下没有批注。</div>
        )}
        {scope === 'doc' &&
          shown.map((a, i) => {
          const orphan = orphanIds.has(a.id);
          return (
            <div
              key={a.id}
              className={`ann-item${orphan ? ' orphan' : ''}`}
              onClick={() => (orphan ? onEdit(a) : onJump(a))}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  if (orphan) onEdit(a);
                  else onJump(a);
                }
              }}
            >
              <div className="ann-item-head">
                <span className={`ann-swatch-static c-${a.color}`} title={ANN_COLOR_NAME[(a.color as AnnColor) ?? 'yellow']} />
                <span className="ann-item-idx">{i + 1}</span>
                {orphan && <span className="ann-item-orphan">定位失败</span>}
                <span className="ann-item-spacer" />
                <button
                  className="icon-btn ann-item-act"
                  title="编辑"
                  aria-label={`编辑第 ${i + 1} 条批注`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onEdit(a);
                  }}
                >
                  <Icon name="pencil" size={13} />
                </button>
                <button
                  className="icon-btn ann-item-act danger"
                  title="删除"
                  aria-label={`删除第 ${i + 1} 条批注`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDelete(a);
                  }}
                >
                  ×
                </button>
              </div>
              <div className="ann-item-quote">「{a.exact.replace(/\n/g, ' ').slice(0, 120)}」</div>
              {a.note.trim() ? (
                <div className="ann-item-note">{a.note}</div>
              ) : (
                <div className="ann-item-nonote">（只做了高亮）</div>
              )}
            </div>
          );
          })}
      </div>
    </div>
  );
}
