# 嵌套围栏样本

四个反引号包住三个反引号，里面再放 Markdown 源码 —— 渲染器必须原样显示内层，
不能把它当成真的代码块渲染。

````markdown
# 这是一段 Markdown 源码

```js
const nested = true;
```

普通段落。
````

## 波浪号围栏

~~~text
~~~ 三个波浪号也能开围栏
~~~

## 语言标注缺失

```
没有语言标注的代码块
```

## 常见语言高亮

```ts
type Foo = { a: number };
const x: Foo = { a: 1 };
```

```rust
fn main() { println!("hi"); }
```

```c
int main(void) { return 0; }
```
