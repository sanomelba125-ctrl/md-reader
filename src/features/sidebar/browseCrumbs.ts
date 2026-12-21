/**
 * 本机浏览器的面包屑计算（第七轮 Phase 3）。
 *
 * 单独一个文件而不是塞在 `LocalBrowser.tsx` 里，有两个原因：
 *
 *  1. `LocalBrowser.tsx` 只导出一个组件，Vite 的 fast-refresh 才能整块热替换；
 *     一旦同一个文件里还有别的具名导出，`react-refresh/only-export-components`
 *     会告警，而本项目的 lint 门禁是 `--max-warnings 0`。
 *  2. 这段逻辑值得单测（见 `browseCrumbs.test.ts`）：盘符、UNC、尾斜杠、
 *     正斜杠混写这几种输入各有一个容易踩的坑，靠手点验不完。
 */

/** 面包屑的一段 */
export interface Crumb {
  name: string;
  path: string;
}

/**
 * 把绝对路径切成面包屑。
 *
 * `D:\a\b` → `[{此电脑, ''}, {D:, 'D:\'}, {a, 'D:\a'}, {b, 'D:\a\b'}]`
 *
 * 第一段固定是「此电脑」（`path: ''` 表示回根视图），盘符单独一段。
 *
 * **盘符段的 `path` 必须带反斜杠**（`D:\` 而不是 `D:`）：Windows 上
 * `fs_browse_dir("D:")` 指的是「D 盘的当前工作目录」，会随进程 cwd 漂移，
 * 用户点一下就落到某个莫名其妙的目录里。
 */
export function crumbsOf(absPath: string): Crumb[] {
  const out: Crumb[] = [{ name: '此电脑', path: '' }];
  const norm = absPath.replace(/\//g, '\\').replace(/\\+$/, '');
  if (!norm) return out;

  // UNC 路径（`\\server\share\dir`）：第一个非空段不是盘符，不能补反斜杠。
  const isUnc = norm.startsWith('\\\\');
  const parts = norm.split('\\').filter(Boolean);

  let acc = '';
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i] ?? '';
    if (i === 0 && !isUnc) {
      // 盘符段
      acc = `${seg}\\`;
      out.push({ name: seg, path: acc });
    } else if (i === 0 && isUnc) {
      // `\\server` —— 前缀必须保留两个反斜杠
      acc = `\\\\${seg}`;
      out.push({ name: seg, path: acc });
    } else {
      acc = acc.endsWith('\\') ? `${acc}${seg}` : `${acc}\\${seg}`;
      out.push({ name: seg, path: acc });
    }
  }
  return out;
}
