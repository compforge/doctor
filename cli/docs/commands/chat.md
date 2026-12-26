# doctor chat

在交互式终端中使用当前 profile 和 Plugin 进行诊断。首次使用前，在 [配置文件](../../config.yaml.example) 中填写 `llm`，或选择一个能提供租户、模型和推理访问的 Plugin。

```sh
doctor chat --profile staging
doctor chat --profile staging -c
doctor chat --profile staging -r
doctor chat --profile staging --session <id>
doctor chat --profile staging --no-session
```

| 参数 | 行为 |
|---|---|
| 无会话参数 | 创建新的本地会话 |
| `-c`、`--continue` | 继续当前范围内最近的会话 |
| `-r`、`--resume` | 从本地历史中选择会话 |
| `--session <path-or-id>` | 通过 JSONL 路径或完整 ID 打开会话 |
| `--session-dir <dir>` | 设置本地会话根目录 |
| `--no-session` | 仅在内存中运行，不能与恢复参数同时使用 |

恢复会话时请使用原来的工作目录、profile 和 Plugin 版本。三个恢复选项互斥。指定配置文件请使用 `--config`，这里的 `-c` 表示继续会话。

进入后可以用 `/session` 查看当前会话，`/new` 新建，`/resume` 切换，`/compact` 压缩上下文，`/quit` 退出。工具结果会进入模型上下文，持久化会话还会在本地保留诊断记录。

[运行机制与数据边界](../../../docs/chat.md)
