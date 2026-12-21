# 原始 HTML 与注入样本

## 无害的原始 HTML

<div class="note">一个普通的 div。</div>

<details>
<summary>可折叠</summary>
里面的内容。
</details>

## 必须被净化掉的

<script>window.__PWNED__ = true;</script>

<img src="x" onerror="window.__PWNED__ = true" alt="坏图">

<iframe src="https://example.com"></iframe>

<a href="javascript:window.__PWNED__=true">点我触发脚本</a>

## 结尾

如果打开这一页之后 `window.__PWNED__` 还是 undefined，说明净化器有效。
