# Mermaid 样本

```mermaid
flowchart TD
    A[开始] --> B{判断}
    B -->|是| C[做这件事]
    B -->|否| D[做那件事]
    C --> E[结束]
    D --> E
```

时序图：

```mermaid
sequenceDiagram
    participant 用户
    participant 阅读器
    用户->>阅读器: 打开文件夹
    阅读器-->>用户: 显示文件树
```

故意写坏的图（渲染失败时要显示错误提示而不是白屏）：

```mermaid
this is not a valid mermaid graph @@@
```
