/**
 * 选择笔记库文件夹（v3.2 Android，规格书 §4.2）。
 *
 * 手机上**不可能**用桌面那套「弹系统文件对话框选目录」：
 *  - `tauri-plugin-dialog` 的 `pick_folder` 在 Android 上走 SAF，返回的是
 *    `content://` URI，而整个应用（ScopeGuard / std::fs / watcher / SQLite）
 *    全都按真实路径工作，转不过去；
 *  - 即便能拿到路径，用户也得先知道自己的笔记放在哪 —— 桌面上有资源管理器，
 *    手机上没有任何东西能帮助他建立这个空间感。
 *
 * 所以这条路自己走 `fs_browse_*`（Phase 1 已经加好 Android 分支）：
 * 从「内部存储 / 文档 / 下载」三个快捷入口进去，一级一级点，
 * 每行显示「几个子文件夹、几篇 .md」，最后用底部主按钮确认。
 *
 * 三条硬约束：
 *  1. 只列名字与计数，**绝不**在这里给任何目录授权（`fs_browse_*` 是纯读，
 *     真正的授权发生在用户按主按钮之后的 `rootAdd`）；
 *  2. 行高 ≥ 52px（规格书 §4.2），手指点得中；
 *  3. 进不去的目录（权限/不存在）要就地提示，不能让用户以为点空了。
 */

import { useCallback, useEffect, useState } from 'react';

import { backend, toBackendError, type BrowseDirResult, type BrowseRoot } from '@/backend';
import { Icon } from '@/components/Icon';

export interface MobileFolderPickerProps {
  /** 选定目录后回调（父组件负责 `addRootByPath`） */
  onPick: (path: string) => void;
  /** 顶部标题左侧可选返回（在子目录里回到上一级由内部处理） */
  onCancel?: () => void;
}

export function MobileFolderPicker({ onPick, onCancel }: MobileFolderPickerProps): React.JSX.Element {
  const [roots, setRoots] = useState<BrowseRoot[]>([]);
  const [dir, setDir] = useState<BrowseDirResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const go = useCallback((path: string) => {
    setLoading(true);
    setError(null);
    void backend
      .fsBrowseDir({ path, showAll: false })
      .then((r) => setDir(r))
      .catch((e) => setError(toBackendError(e).message))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    void backend
      .fsBrowseRoots()
      .then((list) => {
        setRoots(list);
        /*
         * 落点选「主目录 / 内部存储」，不是列表里的第一个。
         *
         * 快捷位置列表的顺序是后端给的（桌面上是 `桌面 / 文档 / 下载 / 主目录
         * / D 盘`），第一个人觉得是最近用过的，其实是 alphabet/枚举顺序。落
         * 在「桌面」上会直接卡住：桌面通常既没有子目录、`parent` 又不为空，
         * 于是快捷芯片不显示、返回键也不是给「上一级」用的 —— 用户看不到任何
         * 可点的东西，只能以为应用坏了。Android 上同理，`/storage/emulated/0`
         * 才是那个「什么都在里面」的起点。
         */
        const start = list.find((r) => r.kind === 'home') ?? list.find((r) => r.kind === 'drive') ?? list[0];
        // 浏览器自审时没有 Android 的 /storage 入口，roots 可能是空的；
        // 这时候什么都不做（页面会显示空态），交给用户点「返回」。
        if (start) go(start.path);
      })
      .catch((e) => setError(toBackendError(e).message));
  }, [go]);

  const dirs = dir?.entries.filter((e) => e.isDir) ?? [];
  const mdCount = dir?.entries.filter((e) => e.isMd).length ?? 0;

  return (
    <div className="m-picker" role="main" aria-label="选择笔记库文件夹">
      <header className="m-picker-head">
        {/*
         * 返回键到底显不显示，判据是「回到上一级」**或**「有取消出口」。
         *
         * NO-GO 复核抓到的死胡同：原来只判 `onCancel`。可 `onCancel` 只有
         * 「第一次选笔记库」那一路会传（那时没有上一级可回，取消也没地方去），
         * 而「切换 / 管理笔记库」那一路必须传它（那是从抽屉里点进来的）。
         * 于是真正需要返回键的场景 —— 进了子目录想退回去 —— 拿到的是一个
         * 没有上一级、也没有取消的界面：**按钮不渲染，用户卡死**。
         */}
        {(dir?.parent || onCancel) && (
          <button
            type="button"
            className="m-icon-btn"
            aria-label="返回"
            onClick={() => {
              if (dir?.parent) go(dir.parent);
              else onCancel?.();
            }}
          >
            <Icon name={dir?.parent ? 'chevronLeft' : 'x'} size={18} />
          </button>
        )}
        <div className="m-picker-titles">
          <span className="m-picker-title">选择笔记库</span>
          <span className="m-picker-path" title={dir?.path}>
            {dir?.path ?? '正在读取…'}
          </span>
        </div>
      </header>

      {roots.length > 0 && !dir?.parent && (
        <div className="m-chips" role="group" aria-label="快捷位置">
          {roots.slice(0, 4).map((r) => (
            <button
              key={r.path}
              type="button"
              className={`m-chip${dir?.path === r.path ? ' on' : ''}`}
              onClick={() => go(r.path)}
            >
              {r.name}
            </button>
          ))}
        </div>
      )}

      {error && (
        <p className="m-picker-err" role="status">
          {error}
        </p>
      )}

      <div className="m-picker-list" role="list">
        {loading && <div className="m-picker-empty">正在读取…</div>}
        {!loading && dirs.length === 0 && (
          <div className="m-picker-empty">
            这个文件夹里没有子文件夹
            {mdCount > 0 && `，但有 ${mdCount} 篇笔记可以直接当笔记库`}
          </div>
        )}
        {!loading &&
          dirs.map((e) => (
            <button
              key={e.path}
              type="button"
              role="listitem"
              className="m-picker-row"
              onClick={() => go(e.path)}
            >
              <span className="m-picker-row-ico" aria-hidden="true">
                <Icon name="folder" size={17} />
              </span>
              <span className="m-picker-row-name">{e.name}</span>
              <span className="m-picker-row-go" aria-hidden="true">
                <Icon name="chevronRight" size={15} />
              </span>
            </button>
          ))}
      </div>

      <footer className="m-picker-foot">
        <button
          type="button"
          className="m-btn-primary"
          aria-label="选择当前文件夹作为笔记库"
          disabled={!dir}
          onClick={() => {
            if (dir) onPick(dir.path);
          }}
        >
          选择当前文件夹作为笔记库
        </button>
        {dir && (
          <p className="m-picker-count">
            {dirs.length} 个子文件夹 · {mdCount} 篇笔记
          </p>
        )}
      </footer>
    </div>
  );
}
