/**
 * 孤立批注提示条（审计 P1-4；架构文档 F23「找不到位置的批注显示为『孤立批注』提示条」）。
 *
 * 高亮定位靠「原文 + 前 32 字 + 后 32 字 + 字符偏移 + 行号」五重线索。
 * 用户手工改过原文（删了一段、改了措辞），批注就可能哪一重都对不上——
 * 这时正文里画不出 `<mark>`，但那批注**并没有丢**，还在库里、还在批注面板里。
 *
 * 问题在于：以前这种情况**完全没有反馈**。用户看到正文里少了几处高亮，
 * 只会以为「批注没了」，然后可能就去重打了。这条提示条要做的就是
 * 把这个沉默的失败变成看得见的一句话，并且给两个立刻能用的出口：
 *   查看 —— 打开批注面板（那里的条目仍然可以跳转/编辑/删除）
 *   清理 —— 确认后删掉这些定位不上的批注
 *
 * 为什么放在阅读区顶部而不是右侧面板：孤立批注是**当前这篇文档**的状况，
 * 用户不一定开着批注面板；顶部提示条在阅读时一定看得见。
 */

import { useState } from 'react';

import { Icon } from '@/components/Icon';
import { toast } from '@/components/toast';
import { confirm } from '@/components/confirm';
import { useAnnStore } from '@/stores/annotations';

export interface AnnBarProps {
  /** 点「查看」时切到批注面板 */
  onShowPanel: () => void;
}

export function AnnBar({ onShowPanel }: AnnBarProps) {
  const orphanIds = useAnnStore((s) => s.orphanIds);
  const list = useAnnStore((s) => s.list);
  const remove = useAnnStore((s) => s.remove);
  const [busy, setBusy] = useState(false);

  // count 0 时整条不渲染：绝大多数文档根本没有孤立批注，
  // 一条常驻的空提示条只是噪音。
  if (orphanIds.size === 0) return null;

  const n = orphanIds.size;
  const total = list.length;

  const onClean = async () => {
    const ok = await confirm({
      title: `清理 ${n} 条孤立批注？`,
      body: (
        <>
          这些批注在正文里已经找不到对应的原文了（多半是文件被改过）。
          <br />
          清理后**无法恢复**；如果只想先看看内容，点「查看」。
        </>
      ),
      okLabel: '清理',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    // 逐条删：`remove` 每次都会重算角标计数，批注量级很小（单文件上限 800），
    // 串行比并发更好——并发会让 `loadCounts` 打出多次无谓的请求。
    let done = 0;
    for (const id of Array.from(useAnnStore.getState().orphanIds)) {
      if (await remove(id)) done++;
    }
    setBusy(false);
    // `orphanIds` 不在这里手动清空：`remove` 只更新 `list`，而孤儿集合是
    // `Reader` 重画批注时按「哪些画不出来」重算的（`setOrphan`）。
    // `list` 变了会触发那次重画，剩下的孤儿数量自然就对了。
    // 手动清空反而会骗人——万一有几条删失败，提示条会凭空消失。
    toast.ok(done > 0 ? `已清理 ${done} 条孤立批注` : '没有可清理的孤立批注');
  };

  return (
    <div className="ann-bar" role="status">
      <span className="ann-bar__icon" aria-hidden="true">
        <Icon name="alertTriangle" size={13} />
      </span>
      <span className="ann-bar__text">
        有 <b>{n}</b> 条批注找不到原文位置
        {total > n && <span className="ann-bar__dim">（这篇文档共 {total} 条批注）</span>}
      </span>
      <span className="ann-bar__sp" />
      <button className="mini-btn" onClick={onShowPanel}>
        查看
      </button>
      <button className="mini-btn" onClick={() => void onClean()} disabled={busy}>
        {busy ? '清理中…' : '清理'}
      </button>
    </div>
  );
}