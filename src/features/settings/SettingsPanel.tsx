/**
 * 设置页（N06）。
 *
 * 覆盖架构文档要求的项：主题、字号、行宽、行高、字体、
 * 自动刷新、默认锁定、忽略规则（只读展示）、文件关联（N09）。
 */

import { useEffect, useRef, useState } from 'react';

import { backend, type MigrateProbe } from '@/backend';
import type { FileAssocStatus, ShellMenuStatus } from '@/backend/types';
import { confirm } from '@/components/confirm';
import { toast } from '@/components/toast';
import { useOverlay } from '@/components/useOverlay';
import { fetchOrphans } from '@/features/annotations/bind';
import { disableFileAssoc, enableFileAssoc, setDefaultFileAssoc } from '@/features/files/assoc';
import { runMigrationFrom } from '@/features/migrate/migrateOffer';
import { useUiStore, THEME_LABEL, THEME_ORDER } from '@/stores/ui';

export interface SettingsPanelProps {
  onClose: () => void;
}

/**
 * R11-P8：正文字体的三档预设。
 *
 * 字体栈这种东西没人记得住，纯输入框等于要求用户背 CSS。三档覆盖绝大多数
 * 场景：不想选（内置栈）、读书想要衬线、看技术文档想整篇等宽。值直接就是
 * CSS `font-family`，所以选中后与手输的内容完全等价 —— 输入框会同步显示。
 */
const FONT_PRESETS: ReadonlyArray<{ label: string; value: string }> = [
  { label: '默认', value: '' },
  {
    label: '衬线',
    value: '"Noto Serif SC", "Source Han Serif SC", "Songti SC", "SimSun", Georgia, serif',
  },
  { label: '等宽', value: 'var(--font-mono)' },
];

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="set-row">
      <div className="set-label">
        {label}
        {hint && <span className="set-hint">{hint}</span>}
      </div>
      <div className="set-control">{children}</div>
    </div>
  );
}

/**
 * 文件关联区块（N09）。
 *
 * 单独拆出来是因为它要异步读注册表状态，而且**失败很常见**
 * （非 Windows、权限受限），不能让它把整个设置页拖垮。
 */
function FileAssocSection() {
  const [st, setSt] = useState<FileAssocStatus | null>(null);
  const [busy, setBusy] = useState(false);
  // 第二轮审计决策 2：便携版默认不写注册表，设置页要说明这件事，
  // 否则用户会觉得「为什么装上就能双击、便携版不能」。
  const [portable, setPortable] = useState(false);

  useEffect(() => {
    let alive = true;
    backend
      .appInfo()
      .then((i) => {
        if (alive) setPortable(i.portable);
      })
      .catch(() => {
        if (alive) setPortable(false);
      });
    backend
      .fileAssocStatus()
      .then((s) => {
        if (alive) setSt(s);
      })
      .catch(() => {
        if (alive) setSt(null);
      });
    return () => {
      alive = false;
    };
  }, []);

  const run = async (fn: () => Promise<FileAssocStatus>, okMsg: string) => {
    setBusy(true);
    try {
      setSt(await fn());
      toast.ok(okMsg);
    } catch (e) {
      toast.err(`操作失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  // 非 Windows 或查不到：直接不显示这一块，别给用户看没用的开关
  if (!st || !st.supported) return null;

  const mdExt = st.extensions.find((e) => e.ext === '.md');
  const isDefault = mdExt?.isDefault === true;

  return (
    <>
      <div className="set-sep">文件关联</div>

      <Row
        label="双击 .md 打开"
        hint={isDefault ? '当前默认程序是本应用' : '当前由其它程序打开'}
      >
        <label className="switch">
          <input
            type="checkbox"
            checked={isDefault}
            disabled={busy}
            onChange={(e) => {
              if (e.target.checked) {
                // R6-5：走 assoc 模块的 `setDefaultFileAssoc`，它会把
                // `fileassoc.userDisabled` 清掉并补上 `autoDone` 标记 ——
                // 直接调 `backend.fileAssocSetDefault` 会让「用户关过」
                // 这条记忆留着，下次启动的自动钩子仍然躲着走。
                void run(() => setDefaultFileAssoc('.md'), '已设为默认打开方式');
              } else {
                // 关掉默认时连注册一起撤销，并记住用户的选择
                void run(
                  () => disableFileAssoc().then(() => backend.fileAssocStatus()),
                  '已取消文件关联',
                );
              }
            }}
          />
          <span />
        </label>
      </Row>

      <Row label="出现在「打开方式」列表" hint={st.registered ? '已注册' : '未注册'}>
        <button
          className="mini-btn"
          disabled={busy}
          onClick={() => {
            // 走 assoc 模块而不是直接调 backend：撤销要同时记下
            // 「用户不要这个功能」，否则下次启动又会自动注册回来。
            setBusy(true);
            const fn = st.registered ? disableFileAssoc : enableFileAssoc;
            Promise.resolve(fn())
              .then(() => backend.fileAssocStatus())
              .then((s) => {
                setSt(s);
                toast.ok(st.registered ? '已撤销关联' : '已注册，可在右键「打开方式」里选择');
              })
              .catch((e: unknown) => {
                toast.err(`操作失败：${e instanceof Error ? e.message : String(e)}`);
              })
              .finally(() => setBusy(false));
          }}
        >
          {st.registered ? '撤销' : '注册'}
        </button>
      </Row>

      <div className="set-note">
        只写入当前用户（HKCU），不需要管理员权限，也不会改动其它 Markdown 编辑器的设置。
        支持 {st.supportedExts.join(' / ')}。
      </div>

      <div className="set-note">
        Windows 10/11 若此前通过系统界面给 .md 绑定过其它默认程序（<code>UserChoice</code>），
        系统会优先保留那个选择，本开关会显示「当前由其它程序打开」。此时请右键 .md →
        「打开方式」→「选择其它应用」→ 勾选「始终使用」。
      </div>

      {portable && (
        <div className="set-note">
          便携版默认不写注册表（保持「解压即用、不动宿主机器」）。需要的话可以在这里手动注册；
          注意移动程序目录后要来这里关一次再开一次，否则注册表里记的还是旧路径。
        </div>
      )}
    </>
  );
}

/**
 * 右键菜单区块（N12）。
 *
 * 三类目标（文件 / 文件夹 / 空白处）一起开关。和文件关联一样，
 * 读注册表可能失败，所以单独拆出来，失败就整块不显示。
 */
function ShellMenuSection() {
  const [st, setSt] = useState<ShellMenuStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    backend
      .shellContextMenuGet()
      .then((s) => {
        if (alive) setSt(s);
      })
      .catch(() => {
        if (alive) setSt(null);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (!st || !st.supported) return null;

  const toggle = () => {
    const next = !st.enabled;
    setBusy(true);
    backend
      .shellContextMenuSet(next)
      .then((s) => {
        setSt(s);
        toast.ok(next ? '已添加右键菜单' : '已移除右键菜单');
      })
      .catch((e: unknown) => {
        toast.err(`操作失败：${e instanceof Error ? e.message : String(e)}`);
      })
      .finally(() => setBusy(false));
  };

  return (
    <>
      <div className="set-sep">资源管理器右键菜单</div>

      <Row
        label="用 MD 阅读器打开"
        hint={
          st.enabled ? '已添加到文件 / 文件夹 / 空白处' : '未添加'
        }
      >
        <label className="switch">
          <input type="checkbox" checked={st.enabled} disabled={busy} onChange={toggle} />
          <span />
        </label>
      </Row>

      <div className="set-note">
        只写入当前用户（HKCU），不需要管理员权限，也不影响其它软件的右键菜单。
        关闭时会把自己添加的项全部清理干净。
      </div>
    </>
  );
}

/**
 * 孤儿批注清理区块（P1-4）。
 *
 * 「孤儿」= 文件已经不在工作区里，但数据库里还留着它的批注和阅读进度。
 * 以前这类记录只增不减：删掉一篇笔记，它的高亮和「读到 60%」永远留在库里，
 * 既占空间又让「最近阅读」「继续阅读」这类统计虚高。
 *
 * 这里只做**显式**清理，绝不自动删——用户重命名文件后有可能还想
 * 通过「迁移」把记录救回来，自动清理会把救的机会也一起删掉。
 */
/**
 * 旧版数据导入区块（N08 + 审计 P2-1）。
 *
 * 自动探测只看「常见位置」——程序目录、当前目录、主目录/文档/桌面往下两层。
 * 用户把笔记放在 `D:\课程\` 这种地方时探测不到，启动时也就不会弹提示，
 * 于是「换到新版后进度全没了」的印象就这么留下了。这个区块给一条显式通道。
 *
 * 两条路径都**只读**旧文件：不修改、不删除，导入后可继续用旧 `.bat`。
 */
function MigrateSection() {
  const [probe, setProbe] = useState<MigrateProbe | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void backend
      .migrateProbe()
      .then((p) => {
        if (alive) setProbe(p);
      })
      .catch(() => {
        // 探测失败就不显示「已找到」那一行，但按钮仍要能用
        if (alive) setProbe(null);
      });
    return () => {
      alive = false;
    };
  }, []);

  const pick = async () => {
    const dir = await backend.dialogOpenFolder();
    if (!dir) return;
    setBusy(true);
    try {
      await runMigrationFrom(dir);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="set-sep">旧版数据</div>
      <Row
        label="从旧版导入阅读记录"
        hint={
          probe?.found
            ? `已找到：${probe.root ?? probe.source ?? ''}`
            : '没自动找到。选一下以前用旧版读笔记的那个文件夹'
        }
      >
        <button className="mini-btn" disabled={busy} onClick={() => void pick()}>
          {busy ? '导入中…' : '选择文件夹导入…'}
        </button>
      </Row>
    </>
  );
}

function OrphanSection() {
  const [st, setSt] = useState<{ count: number; items: { path: string }[] } | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = () => {
    void fetchOrphans().then((r) => {
      // 读失败时 count 也是 0，但 error 有值：不显示区块（见下面 return）
      setSt(r.error ? null : { count: r.count, items: r.items });
    });
  };

  useEffect(() => {
    let alive = true;
    void fetchOrphans().then((r) => {
      if (alive) setSt(r.error ? null : { count: r.count, items: r.items });
    });
    return () => {
      alive = false;
    };
  }, []);

  // 没有孤儿就整块不显示：设置页已经够长了，
  // 给 0 条记录留一块「暂无」只是噪音。
  if (!st || st.count === 0) return null;

  const onClean = async () => {
    const n = st.count;
    const ok = await confirm({
      title: `清理 ${n} 条失效记录？`,
      body: (
        <>
          这些笔记已经不在当前工作区，但库里还留着它们的批注和阅读进度。
          清理后<b>无法恢复</b>。如果只是把文件挪到了别处，建议先把它放回工作区，
          再打开一次让「迁移」提示把它们救回来。
        </>
      ),
      okLabel: '清理',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await backend.relinkOrphanClean([]);
      const parts: string[] = [];
      if (r.annotations > 0) parts.push(`${r.annotations} 条批注`);
      if (r.progress > 0) parts.push(`${r.progress} 条进度`);
      toast.ok(
        parts.length > 0
          ? `已清理 ${parts.join(' 和 ')}（${r.paths} 个路径）`
          : '没有可清理的记录（可能刚被别的窗口清掉了）',
      );
    } catch (e) {
      toast.err(`清理失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
      reload();
    }
  };

  return (
    <>
      <div className="set-sep">失效记录</div>
      <Row
        label="清理孤儿批注"
        hint={`${st.count} 个文件的批注或进度已找不到对应笔记`}
      >
        <button className="mini-btn danger" disabled={busy} onClick={() => void onClean()}>
          {busy ? '清理中…' : '清理'}
        </button>
      </Row>
    </>
  );
}

export function SettingsPanel({ onClose }: SettingsPanelProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  // 第四轮审计 P1-1：这四个弹窗（设置 / 导出 / 快捷键 / 差异）当初只加了
  // `role="dialog" aria-modal="true"`，**没有**真正接入覆盖层栈 ——
  // 于是 `App.tsx` 删掉 `anyModalOpen` 之后，按 Esc 时栈是空的，
  // 事件一路冒泡到 `view.zenExit`，把底层的专注模式（或编辑模式）退掉了，
  // 弹窗自己反而关不掉。这里补齐：入栈 → 只有栈顶消费 Esc → 关窗后回焦。
  useOverlay({
    id: 'settings',
    onEscape: onClose,
    container: () => boxRef.current,
  });

  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const fontSize = useUiStore((s) => s.fontSize);
  const setFontSize = useUiStore((s) => s.setFontSize);
  const contentWidth = useUiStore((s) => s.contentWidth);
  const setContentWidth = useUiStore((s) => s.setContentWidth);
  const lineHeight = useUiStore((s) => s.lineHeight);
  const setLineHeight = useUiStore((s) => s.setLineHeight);
  const codeWrap = useUiStore((s) => s.codeWrap);
  const toggleCodeWrap = useUiStore((s) => s.toggleCodeWrap);
  const autoRefresh = useUiStore((s) => s.autoRefresh);
  const toggleAutoRefresh = useUiStore((s) => s.toggleAutoRefresh);
  const sidebarHidden = useUiStore((s) => s.sidebarHidden);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const allowHtml = useUiStore((s) => s.allowHtml);
  const toggleAllowHtml = useUiStore((s) => s.toggleAllowHtml);
  const fontFamily = useUiStore((s) => s.fontFamily);
  const setFontFamily = useUiStore((s) => s.setFontFamily);
  const codeFontFamily = useUiStore((s) => s.codeFontFamily);
  const setCodeFontFamily = useUiStore((s) => s.setCodeFontFamily);
  const externalEditor = useUiStore((s) => s.externalEditor);
  const setExternalEditor = useUiStore((s) => s.setExternalEditor);
  const defaultLocked = useUiStore((s) => s.defaultLocked);
  const fmDefaultOpen = useUiStore((s) => s.fmDefaultOpen);
  const setFmDefaultOpen = useUiStore((s) => s.setFmDefaultOpen);
  const setDefaultLocked = useUiStore((s) => s.setDefaultLocked);
  const ignoreRules = useUiStore((s) => s.ignoreRules);
  const setIgnoreRules = useUiStore((s) => s.setIgnoreRules);
  /**
   * R11-P8：排版参数一键复位。
   *
   * 五项要一起改，所以用一个函数逐个设；不能直接 `useUiStore.setState`，
   * 那样会绕过各字段自己的钳位（比如 contentWidth 有 480–1400 的上下限）。
   * 重复点也没有副作用 —— 值本来就等于目标值。
   */
  const resetTypography = () => {
    setFontSize(15);
    setContentWidth(860);
    setLineHeight(1.75);
    setFontFamily('');
    setCodeFontFamily('');
  };

  return (
    <div className="modal-wrap" onMouseDown={onClose}>
      <div
        className="modal settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        ref={boxRef}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h3>设置</h3>
        <div className="m-body">
          <Row label="主题">
            <div className="seg">
              {/* R11-S3：「跟随系统」是偏好而不是一套配色，排在最后 ——
                  前三套是「我要这个颜色」，最后一个是「我不要选」。
                  顺序读 THEME_ORDER，避免加一项时漏改这里。 */}
              {THEME_ORDER.map((t) => (
                <button
                  key={t}
                  className={theme === t ? 'on' : ''}
                  onClick={() => setTheme(t)}
                >
                  {THEME_LABEL[t]}
                </button>
              ))}
            </div>
          </Row>

          <Row label="字号" hint={`${fontSize}px（12–28）`}>
            <input
              type="range"
              min={12}
              max={28}
              value={fontSize}
              onChange={(e) => setFontSize(Number(e.target.value))}
            />
          </Row>

          <Row label="行宽" hint={`${contentWidth}px`}>
            <input
              type="range"
              min={560}
              max={1400}
              step={20}
              value={contentWidth}
              onChange={(e) => setContentWidth(Number(e.target.value))}
            />
          </Row>

          <Row label="行高" hint={lineHeight.toFixed(2)}>
            <input
              type="range"
              min={1.3}
              max={2.2}
              step={0.05}
              value={lineHeight}
              onChange={(e) => setLineHeight(Number(e.target.value))}
            />
          </Row>

          <Row label="代码自动换行">
            <label className="switch">
              <input type="checkbox" checked={codeWrap} onChange={() => toggleCodeWrap()} />
              <span />
            </label>
          </Row>

          <Row label="外部修改自动刷新" hint="关掉后只提示不刷新">
            <label className="switch">
              <input type="checkbox" checked={autoRefresh} onChange={() => toggleAutoRefresh()} />
              <span />
            </label>
          </Row>

          <Row label="显示侧栏">
            <label className="switch">
              <input type="checkbox" checked={!sidebarHidden} onChange={() => toggleSidebar()} />
              <span />
            </label>
          </Row>

          <div className="set-sep">
            <span>正文与代码</span>
            {/* R11-P8：五项排版参数一键复位。放在分组标题旁而不是每行各一个
                按钮 —— 用户想「回到默认」时是一次性的，不是逐项调。 */}
            <button
              className="mini-btn"
              onClick={resetTypography}
              title="字号 15px、行宽 860px、行高 1.75、字体回到内置字体栈"
            >
              恢复默认排版
            </button>
          </div>

          <Row label="正文字体" hint="留空用内置字体栈">
            <div className="set-stack">
              {/* R11-P8：字体栈没人背得下来。给三档预设，点一下填进去；
                  想微调再改下面的输入框。 */}
              <div className="seg">
                {FONT_PRESETS.map((p) => (
                  <button
                    key={p.label}
                    className={fontFamily === p.value ? 'on' : ''}
                    onClick={() => setFontFamily(p.value)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <input
                className="set-text"
                type="text"
                value={fontFamily}
                placeholder="例如：LXGW WenKai, 微软雅黑"
                onChange={(e) => setFontFamily(e.target.value)}
              />
            </div>
          </Row>

          <Row label="代码字体" hint="留空用等宽默认栈">
            <input
              className="set-text"
              type="text"
              value={codeFontFamily}
              placeholder="例如：JetBrains Mono, Consolas"
              onChange={(e) => setCodeFontFamily(e.target.value)}
            />
          </Row>

          {/* R11-S6-FE：右键菜单里的「用外部程序打开」需要知道用哪个程序。
              留空就走系统「打开方式」对话框 —— 那才是多数人第一次用时的
              期望（不想为了试一下先去设置里填一串路径）。 */}
          <Row
            label="外部编辑器"
            hint="右键「用外部程序打开」时用。留空则弹出系统「打开方式」对话框"
          >
            <input
              className="set-text"
              type="text"
              value={externalEditor}
              placeholder="留空弹出系统「打开方式」，或填 code / notepad.exe"
              onChange={(e) => setExternalEditor(e.target.value)}
            />
          </Row>

          <Row label="允许文档内嵌原始 HTML" hint="关闭后 <div>/<script> 会按纯文本显示（更安全）">
            <label className="switch">
              <input type="checkbox" checked={allowHtml} onChange={() => toggleAllowHtml()} />
              <span />
            </label>
          </Row>

          {/* R11-P2：front-matter 卡片默认折叠。
              开关放这里而不是做成每篇记住状态 —— 它是「我读笔记的习惯」，
              不是「这篇文档的属性」。 */}
          <Row
            label="默认展开文档元信息"
            hint="Frontmatter（标题/日期/标签那张卡片）默认收起，需要时点一下展开"
          >
            <label className="switch">
              <input
                type="checkbox"
                checked={fmDefaultOpen}
                onChange={() => setFmDefaultOpen(!fmDefaultOpen)}
              />
              <span />
            </label>
          </Row>

          <Row label="新文档默认锁定" hint="防误触：锁定后需 Ctrl+L 才能编辑">
            <label className="switch">
              <input
                type="checkbox"
                checked={defaultLocked}
                onChange={() => setDefaultLocked(!defaultLocked)}
              />
              <span />
            </label>
          </Row>

          <Row
            label="自定义忽略规则"
            hint="支持 .gitignore 语法（每行一条，例如 **/drafts/**、*.tmp.md；# 开头为注释）。改完会自动重新扫描工作区。"
          >
            <textarea
              className="set-area"
              rows={3}
              value={ignoreRules}
              placeholder={'**/node_modules/**\n**/drafts/**\n*.tmp.md'}
              onChange={(e) => setIgnoreRules(e.target.value)}
            />
          </Row>

          <MigrateSection />
          <FileAssocSection />
          <ShellMenuSection />
          <OrphanSection />

          <div className="set-note">
            偏好保存在本地数据库，重启后自动恢复。设置即时生效，不需要重启。
          </div>
        </div>
        <div className="m-foot">
          <button className="mini-btn primary" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
