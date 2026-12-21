/**
 * 「上次有未保存的草稿」提示条（第十六轮 R16-5）。
 *
 * 场景：用户在编辑区敲了半页，机器断电 / 进程被强杀 / 蓝屏。下次打开同一篇
 * 笔记时，磁盘上还是旧内容，而 SQLite 的 `drafts` 表里躺着一份更新的文本。
 *
 * 三条设计红线：
 *
 *  1. **绝不自动应用**。自动把草稿灌进编辑器 = 用户看到的正文和磁盘不一致，
 *     他还以为文件本来就是这样；一旦顺手保存，磁盘就被悄悄改写了。
 *     必须让用户看见「有一份草稿」并自己选。
 *  2. **草稿只存 SQLite**，绝不写 `.md`（`store.rs` 的注释记了原因：写进磁盘
 *     目录会让 watcher 当成外部修改，触发一次自我冲突）。
 *  3. **判断「草稿是否还有意义」用内容比较**，不是时间戳。用户手动存过盘之后
 *     草稿内容正好等于磁盘内容，这时候提示条纯属噪音 —— 静默清掉即可。
 *
 * 组件的宿主是 `ReaderPane` 的主栏（与 `AnnBar` / `LossyBar` 同一层，都是
 * `.shell__main` 的 flex 子项），所以它自己渲染在 `LossyBar` 之后、`Reader`
 * 之前：数据安全的告警（丢字节）比「有草稿可恢复」更靠上。
 */
import { useEffect, useState } from 'react';

import { useResolvedTheme } from '@/app/useResolvedTheme';
import { formatDraftTime } from '@/app/format';
import { backend, type DraftRecord } from '@/backend';
import { Icon } from '@/components/Icon';
import { toast } from '@/components/toast';
import { DiffModal } from '@/features/editor/DiffModal';
import { useDocStore } from '@/stores/doc';

export function DraftBar(): React.JSX.Element | null {
  const doc = useDocStore((s) => s.doc);
  const editMode = useDocStore((s) => s.editMode);
  const theme = useResolvedTheme();
  /** 两个原始值：effect 里只用它们，依赖数组才不需要挂整个 `doc` 对象 */
  const docPath = doc?.path ?? null;
  const docHash = doc?.hash ?? '';
  const [draft, setDraft] = useState<DraftRecord | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);

  /*
   * 拉草稿。
   *
   * 依赖只有 `[docPath, docHash, editMode]` —— 不挂 `doc.content`：正文在编辑态里
   * 每敲一个字符都会换引用，那会让这个 effect 跟着狂发 IPC。而内容真正变化
   * 且与草稿无关的时机只有两种：换文档（path 变）和保存（hash 变），两者
   * 都已经在依赖里。比较用的正文从 `getState()` 现取，不进依赖。
   *
   * 令牌防竞态：快速切文档时后发的请求可能先回来，没有令牌就会把 A 篇的
   * 草稿挂到 B 篇的提示条上（然后「恢复」会把 A 的内容写进 B）。
   */
  useEffect(() => {
    if (!docPath || editMode) {
      setDraft(null);
      setDiffOpen(false);
      return;
    }
    let alive = true;
    void backend
      .draftGet(docPath)
      .then((found) => {
        if (!alive) return;
        // 读到之前用户可能已经换了文档
        if (useDocStore.getState().doc?.path !== docPath) return;
        if (!found) {
          setDraft(null);
          return;
        }
        const cur = useDocStore.getState().doc?.content ?? '';
        if (found.content === cur) {
          // 草稿与磁盘已经一致（用户存过盘，或草稿本来就是旧内容）：
          // 静默清理，不给用户看一条「有一份和正文一模一样的草稿」。
          void backend.draftDelete(docPath).catch(() => undefined);
          setDraft(null);
          return;
        }
        setDraft(found);
      })
      .catch(() => {
        // 读草稿失败不该打断阅读：这条提示条是「额外好处」，不是主流程。
        if (alive) setDraft(null);
      });
    return () => {
      alive = false;
    };
  }, [docPath, docHash, editMode]);

  if (!doc || editMode || !draft) return null;

  /** 「恢复到编辑器」：把草稿交给 `EditPane` 并进编辑态 */
  const handleRestore = (): void => {
    const st = useDocStore.getState();
    // 与 `App::enterEditMode` 同一条规则：进编辑是明确意图，锁着就顺手解锁。
    // 否则用户点了「恢复」却被只读编辑器挡住，会以为恢复失败了。
    if (!st.unlocked) {
      st.setUnlocked(true);
      toast.info('已自动解锁并进入编辑模式');
    }
    st.setPendingDraft(draft.content);
    st.setEditMode(true);
  };

  /**
   * 「丢弃草稿」：删除库里的记录。
   *
   * 磁盘上的 `.md` 一个字节都不动 —— 这是它和「还原」的区别：
   * 还原是把编辑器改回磁盘内容，丢草稿是把这份没保存的稿子彻底作废。
   */
  const handleDiscard = (): void => {
    const path = draft.path;
    setDraft(null);
    void backend
      .draftDelete(path)
      .then(() => toast.ok('已丢弃这份草稿'))
      .catch(() => toast.err('丢弃草稿失败'));
  };

  const when = formatDraftTime(draft.updatedAt);
  // 草稿基于的那一版和现在的磁盘不一致 = 文件在这之后被别的编辑器改过了，
  // 直接恢复会覆盖掉那次外部修改，必须先说清楚。
  const diskChanged = draft.baseHash !== '' && draft.baseHash !== doc.hash;

  return (
    <>
      <div className="draft-bar" role="status" aria-label="未保存草稿恢复提示">
        <span className="draft-bar__icon" aria-hidden="true">
          <Icon name="history" size={13} />
        </span>
        <span className="draft-bar__msg">
          发现上次未保存的草稿{when ? `（${when}）` : ''}
          {diskChanged && (
            <span className="draft-bar__dim">，磁盘文件此后已被外部改动</span>
          )}
        </span>
        <span className="draft-bar__sp" />
        <span className="draft-bar__acts">
          <button className="mini-btn primary" onClick={handleRestore}>
            恢复到编辑器
          </button>
          <button className="mini-btn" onClick={() => setDiffOpen(true)}>
            查看差异
          </button>
          <button className="mini-btn" onClick={handleDiscard}>
            丢弃草稿
          </button>
        </span>
      </div>
      {diffOpen && (
        <DiffModal
          diskContent={doc.content}
          myContent={draft.content}
          meta={`草稿 ${when || '时间未知'} · ${draft.content.length} 字`}
          theme={theme}
          onClose={() => setDiffOpen(false)}
        />
      )}
    </>
  );
}
