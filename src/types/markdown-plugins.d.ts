/**
 * 第三方 markdown-it 插件的类型声明。
 *
 * 这些包没有自带 @types，且体积很小、API 稳定，直接手写声明比装 @types 更可控。
 */

declare module 'markdown-it-task-lists' {
  import type MarkdownIt from 'markdown-it';

  export interface TaskListsOptions {
    /** 是否让 checkbox 可交互（我们不用，因为要自己接管点击） */
    enabled?: boolean;
    /** 是否包一层 <label> */
    label?: boolean;
    /** labelAfter */
    labelAfter?: boolean;
  }

  const plugin: MarkdownIt.PluginWithOptions<TaskListsOptions>;
  export default plugin;
}

declare module 'markdown-it-footnote' {
  import type MarkdownIt from 'markdown-it';
  const plugin: MarkdownIt.PluginSimple;
  export default plugin;
}

declare module 'markdown-it-anchor' {
  import type MarkdownIt from 'markdown-it';

  export interface AnchorOptions {
    level?: number | number[];
    slugify?: (title: string) => string;
    permalink?: unknown;
    uniqueSlugStartIndex?: number;
    getTokensText?: (tokens: unknown[]) => string;
    [key: string]: unknown;
  }

  const plugin: MarkdownIt.PluginWithOptions<AnchorOptions>;
  export default plugin;
}
