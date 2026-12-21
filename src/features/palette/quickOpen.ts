/**
 * 快速打开（N02，Ctrl+P）。
 *
 * 在所有根目录里模糊匹配文件名。
 * 评分规则（借鉴 VS Code / fzf 的思路）：
 *   - 子序列匹配（query 的字符按顺序出现在候选里）
 *   - 连续命中加分、词首命中加分、开头命中加分
 *   - 名字比路径权重高
 *   - 拼音首字母（中文）作为加分项
 */

import type { FileEntry } from '@/backend';
import { stripMdExt } from '@/app/paths';

export interface QuickOpenItem {
  entry: FileEntry;
  score: number;
  /** 命中位置（用于加粗显示） */
  matches: number[];
}

/** 把候选串按字符切成数组（正确处理 emoji / 中文） */
function chars(s: string): string[] {
  return Array.from(s);
}

/**
 * 模糊匹配，返回命中位置；不匹配返回 null。
 */
export function fuzzyMatch(query: string, target: string): number[] | null {
  if (!query) return [];
  const q = chars(query.toLowerCase());
  const t = chars(target.toLowerCase());
  const positions: number[] = [];
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      positions.push(ti);
      qi++;
    }
  }
  if (qi < q.length) return null;
  return positions;
}

/**
 * 打分：越高越好。
 */
export function scoreMatch(query: string, target: string, positions: number[]): number {
  if (!query) return 1;
  let score = 0;
  const qlen = chars(query).length;
  const tlen = chars(target).length;

  // 基础分：命中比例越高越好
  score += (qlen / Math.max(1, tlen)) * 40;

  // 连续性bonus
  for (let i = 1; i < positions.length; i++) {
    const prev = positions[i - 1] ?? 0;
    const cur = positions[i] ?? 0;
    if (cur === prev + 1) score += 12;
  }

  // 开头命中
  if (positions[0] === 0) score += 30;

  // 词首命中（前一个字符是分隔符）
  const tc = chars(target);
  for (const p of positions) {
    const prev = tc[p - 1];
    if (prev === undefined || /[\s\-_/\\.,;:()[\]{}]/.test(prev)) score += 8;
  }

  // 越短越好（避免长路径压过短文件名）
  score -= tlen * 0.15;

  return score;
}

/** 中文拼音首字母粗映射（覆盖复习材料与技术笔记里的常见字）。
 *  未映射的字在 toPinyinInitials 里会被跳过，不会造成误匹配。 */
const PINYIN_INITIAL: Record<string, string> = {
  第: 'd', 课: 'k', 复: 'f', 习: 'x', 笔: 'b', 记: 'j', 材: 'c', 料: 'l', 从: 'c', 这: 'z', 里: 'l', 开: 'k',
  始: 's', 学: 'x', 路: 'l', 线: 'x', 计: 'j', 划: 'h', 周: 'z', 四: 's', 面: 'm', 试: 's', 简: 'j', 历: 'l',
  审: 's', 查: 'c', 建: 'j', 议: 'y', 项: 'x', 目: 'm', 底: 'd', 稿: 'g', 自: 'z', 我: 'w', 介: 'j', 绍: 's',
  提: 't', 纲: 'g', 诊: 'z', 断: 'd', 与: 'y', 方: 'f', 案: 'a', 补: 'b', 强: 'q', 实: 's', 验: 'y', 每: 'm',
  天: 't', 怎: 'z', 么: 'm', 用: 'y', 读: 'd', 些: 'x', 文: 'w', 件: 'j', 基: 'j', 础: 'c', 集: 'j', 合: 'h',
  并: 'b', 发: 'f', 消: 'x', 息: 'x', 队: 'd', 列: 'l', 分: 'f', 布: 'b', 式: 's', 系: 'x', 统: 't', 设: 's',
  操: 'c', 作: 'z', 网: 'w', 络: 'l', 风: 'f', 险: 'x', 清: 'q', 单: 'd', 匹: 'p', 配: 'p', 表: 'b', 大: 'd',
  专: 'z', 题: 't', 总: 'z', 索: 's', 引: 'y', 道: 'd', 图: 't', 解: 'j', 版: 'b', 鉴: 'j', 权: 'q', 体: 't',
  反: 'f', 射: 's', 动: 'd', 态: 't', 代: 'd', 理: 'l', 高: 'g', 频: 'p', 追: 'z', 问: 'w', 手: 's', 册: 'c',
  仿: 'f', 真: 'z', 接: 'j', 口: 'k', 零: 'l', 到: 'd', 教: 'j', 练: 'l', 今: 'j', 录: 'l', 备: 'b', 点: 'd',
  答: 'd', 必: 'b', 二: 'e', 三: 's', 一: 'y', 五: 'w', 六: 'l', 七: 'q', 八: 'b', 九: 'j', 十: 's', 百: 'b',
  千: 'q', 内: 'n', 存: 'c', 程: 'c', 池: 'c', 锁: 's', 事: 's', 务: 'w', 缓: 'h', 微: 'w', 服: 'f', 关: 'g',
  群: 'q', 容: 'r', 器: 'q', 镜: 'j', 像: 'x', 仓: 'c', 库: 'k', 源: 'y', 码: 'm', 调: 'd', 优: 'y', 化: 'h',
  性: 'x', 能: 'n', 监: 'j', 控: 'k', 日: 'r', 志: 'z', 排: 'p', 错: 'c', 测: 'c', 部: 'b', 署: 's', 流: 'l',
  量: 'l', 熔: 'r', 降: 'j', 级: 'j', 隔: 'g', 离: 'l', 传: 'c', 播: 'b', 偏: 'p', 移: 'y', 致: 'z', 幂: 'm',
  等: 'd', 扩: 'k', 缩: 's', 擎: 'q', 架: 'j', 构: 'g', 模: 'm', 板: 'b', 法: 'f', 类: 'l', 继: 'j', 承: 'c',
  多: 'd', 封: 'f', 装: 'z', 抽: 'c', 象: 'x', 异: 'y', 常: 'c', 泛: 'f', 型: 'x', 擦: 'c', 除: 'c', 注: 'z',
  依: 'y', 赖: 'l', 循: 'x', 环: 'h', 进: 'j', 长: 'c', 负: 'f', 载: 'z', 均: 'j', 衡: 'h', 限: 'x', 桶: 't',
  令: 'l', 牌: 'p', 灰: 'h', 度: 'd', 超: 'c', 时: 's', 抖: 'd', 重: 'z', 退: 't', 避: 'b', 舱: 'c', 由: 'y',
};

/** 把中文串转成拼音首字母串（未覆盖的中文原样保留，避免误匹配） */
export function toPinyinInitials(s: string): string {
  let out = '';
  for (const ch of Array.from(s)) {
    if (/[\u4e00-\u9fa5]/.test(ch)) {
      const py = PINYIN_INITIAL[ch];
      // 映射表里没有的字：跳过而不是原样输出。
      // 原样输出会让"未映射的中文"在纯字母查询里造成误命中。
      if (py) out += py;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * 快速打开：对文件列表做模糊匹配并排序。
 */
export function quickOpen(query: string, files: FileEntry[], limit = 50): QuickOpenItem[] {
  const q = query.trim();
  if (!q) {
    return files.slice(0, limit).map((entry) => ({ entry, score: 1, matches: [] }));
  }

  const out: QuickOpenItem[] = [];
  for (const f of files) {
    const nameNoExt = stripMdExt(f.name);
    // 1) 文件名（含扩展名 / 不含）优先
    const mName = fuzzyMatch(q, nameNoExt);
    if (mName) {
      const s = scoreMatch(q, nameNoExt, mName) + 60; // 文件名额外加权
      out.push({ entry: f, score: s, matches: mName });
      continue;
    }
    // 2) 标题
    if (f.title) {
      const mTitle = fuzzyMatch(q, f.title);
      if (mTitle) {
        out.push({ entry: f, score: scoreMatch(q, f.title, mTitle) + 30, matches: [] });
        continue;
      }
    }
    // 3) 相对路径
    const mRel = fuzzyMatch(q, f.rel);
    if (mRel) {
      out.push({ entry: f, score: scoreMatch(q, f.rel, mRel), matches: [] });
      continue;
    }
    // 4) 拼音首字母（只在 query 全是小写字母时尝试）
    if (/^[a-z]+$/.test(q.toLowerCase())) {
      const initials = toPinyinInitials(nameNoExt);
      const mPy = fuzzyMatch(q.toLowerCase(), initials.toLowerCase());
      if (mPy) {
        out.push({
          entry: f,
          score: scoreMatch(q.toLowerCase(), initials.toLowerCase(), mPy) + 20,
          matches: [],
        });
      }
    }
  }

  out.sort((a, b) => b.score - a.score || a.entry.rel.localeCompare(b.entry.rel, 'zh'));
  return out.slice(0, limit);
}
