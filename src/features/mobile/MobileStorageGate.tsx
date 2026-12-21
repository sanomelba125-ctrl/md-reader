/**
 * 「所有文件访问权限」引导页（v3.2 Android，规格书 §4.2）。
 *
 * 为什么必须有一整页而不是一句 toast：Android 11+ 的
 * `MANAGE_EXTERNAL_STORAGE` 不是运行时权限，只能让用户手动去系统设置里开，
 * 系统只允许通过 `ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION` 深链跳转。
 * 在此之前应用**一个文件都读不到** —— 没有目录树、没有最近、没有笔记库，
 * 什么界面都是空的。所以它不能是可关闭的提示，只能是第一屏。
 *
 * 文案里特意写明「纯离线，绝不上传数据」：这个权限在普通用户眼里非常唬人
 * （「所有文件访问」），不解释清楚会被直接拒绝，之后用户只会觉得应用坏了。
 *
 * `md-android-resume` 由 `MainActivity.onResume()` 派发 —— 用户从系统设置
 * 页返回时 WebView 不会重新加载，只能靠这个事件重新探一次权限。
 */

import { useCallback, useEffect, useState } from 'react';

import { hasAllFilesAccess, requestAllFilesAccess } from '@/app/androidBridge';
import { Icon } from '@/components/Icon';

export interface MobileStorageGateProps {
  /** 权限到手后回调（父组件据此切到下一屏） */
  onGranted: () => void;
}

export function MobileStorageGate({ onGranted }: MobileStorageGateProps): React.JSX.Element {
  const [hint, setHint] = useState<string | null>(null);

  const probe = useCallback(() => {
    if (hasAllFilesAccess()) onGranted();
  }, [onGranted]);

  useEffect(() => {
    const onResume = () => probe();
    window.addEventListener('md-android-resume', onResume);
    // 首帧也探一次：某些 ROM 上 onResume 比 React 挂载还早，事件已经错过了。
    probe();
    return () => window.removeEventListener('md-android-resume', onResume);
  }, [probe]);

  return (
    <div className="m-gate" role="main" aria-label="开启文件访问权限">
      <div className="m-gate-card">
        <div className="m-gate-ico" aria-hidden="true">
          <Icon name="folderOpen" size={30} />
        </div>
        <h1 className="m-gate-title">需要「所有文件访问权限」</h1>
        <p className="m-gate-body">
          读取你手机里的 Markdown 笔记需要这个权限。应用<strong>纯离线</strong>
          ，绝不上传任何数据 —— 没有网络请求、没有账号、没有同步。
        </p>
        <ul className="m-gate-list">
          <li>只读取你自己选择的那个笔记文件夹</li>
          <li>笔记与批注全部保存在本机</li>
          <li>随时可以在系统设置里收回</li>
        </ul>
        <button
          type="button"
          className="m-btn-primary"
          aria-label="前往开启权限"
          onClick={() => {
            if (!requestAllFilesAccess()) {
              setHint('没有找到系统设置页，请手动到「设置 → 应用 → 特殊权限 → 所有文件访问」开启');
            } else {
              setHint('开启后返回本应用即可');
            }
          }}
        >
          前往开启权限
        </button>
        {hint && (
          <p className="m-gate-hint" role="status">
            {hint}
          </p>
        )}
      </div>
    </div>
  );
}
