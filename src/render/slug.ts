/**
 * 标题 slug 生成（F02）。
 *
 * 规则沿用旧版 `app.js` 的 `slugify`：
 *   - 转小写、空白换成 `-`、去掉非字母数字/非中文/- 的字符；
 *   - 重复的加 `-1`、`-2` 后缀。
 * 这样旧文档里已有的 `#锚点` 链接在新版里仍然能对上。
 */

/** 生成 slug 主体（不处理去重） */
export function baseSlug(text: string): string {
  const s = String(text)
    .trim()
    .toLowerCase()
    // 先去掉所有不允许的字符（保留字母、数字、下划线、中文、连字符）
    // 注意顺序：先删字符，再把「残留空格」折叠，否则 "A/B (C)" 会变成 "ab-c"
    .replace(/[^\w\u4e00-\u9fa5\s-]/g, '')
    // 空白转连字符
    .replace(/\s+/g, '-')
    // 合并连续连字符
    .replace(/-+/g, '-')
    // 去掉首尾连字符
    .replace(/^-|-$/g, '');
  return s || 'section';
}

/** 单文档内的去重计数器工厂 */
export function createSlugger(prefix = ''): (text: string) => string {
  const used = new Map<string, number>();
  return (text: string) => {
    const base = prefix + baseSlug(text);
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    return n === 0 ? base : `${base}-${n}`;
  };
}

/** 一次性生成（不跨调用去重，供单独测试或简单场景用） */
export function slugify(text: string, prefix = ''): string {
  return prefix + baseSlug(text);
}
