# Doctor Chat

从 0.2.0 开始，`doctor chat` 只在本地运行。Doctor 选择诊断目标、模型和 Plugin，Pi Coding Agent SDK 负责终端界面、工具执行、对话循环、会话文件与上下文压缩。

## 启动流程

1. CLI 使用通用命令入口解析 profile 和 Plugin。每个参数按显式命令行参数、profile 配置、默认值的顺序取值。
2. 在当前工作目录和 profile、Plugin 版本的范围内创建或恢复 Pi 会话。会话选择不会切换 profile。
3. 如果配置了 `profile.llm`，用指定的 `provider`、`api_key` 和 `model` 直连模型，可选 `endpoint`。缺少必填项时退出。如果未配置该段，使用当前 Plugin 的租户与模型目录，选择 LLM 并通过 Plugin inference 调用。
4. Doctor 将模型注册为 Pi Provider。Plugin 保留推理路由和凭据，流式请求、取消和上下文压缩共用同一模型访问路径。
5. Pi 的 `InteractiveMode` 驱动 `AgentSessionRuntime`。创建和切换会话时，复用本次启动的模型访问、Plugin 和诊断目标。退出时由 `session_shutdown` 回收访问资源与临时命令入口，启动失败由 CLI 清理。

## 工具和 Skills

会话启动时只启用 `read` 和 `bash`。Doctor 向 Pi 提供当前 Plugin 明确声明的 Skill 名称、描述与文件位置，按需读取正文。Plugin 可以通过 `prepareSkillContext` 补充诊断信息和脚本环境，凭据只能进入执行环境。profile 决定 `TARGET_ENV`、`TARGET_NAMESPACE`、`TARGET_KUBECONFIG`、`TARGET_KUBE_CONTEXT` 和只读意图。

模型调用 bash 时，Doctor 将会话临时目录放在 PATH 首位。该目录中的 `doctor` 入口运行当前可执行文件，或当前 Node/Bun 运行时与入口脚本。只继承启动 Chat 时显式指定的 `--config`、`--profile`、`--kubeconfig`、`--context` 和 `--namespace`。子命令显式指定的同名参数优先。`--yes` 和会话参数不会传给子命令。

例如，在 `doctor chat --profile staging` 中执行 `doctor log --profile production`，这次查询使用 production 的目标和 Plugin。当前聊天的模型与 Skills 保持不变。

## 运行环境

Pi 随 Doctor 打包。Doctor 使用自己的 Pi 配置目录和内存设置，关闭项目上下文、扩展、模板、主题和 Skill 的自动发现。启动时启用 `PI_OFFLINE`，跳过 Pi 的自动更新、模型目录联网刷新和缺失工具下载。模型、诊断命令以及用户主动发起的操作仍可能访问网络。

`bash` 以当前用户权限执行。只读意图无法替代实际的系统权限、Kubernetes RBAC 和数据库授权。模型可以看到发送给它的对话与工具结果。使用前请确认诊断目标、模型端点和凭据权限。

## 本地会话文件

默认根目录为 `~/.doctor/sessions`，支持 `DOCTOR_HOME` 和 `--session-dir`。按 profile 名称、Plugin ID 和版本、工作目录划分子目录。会话使用 Pi JSONL 格式，包含用户输入、模型回复、工具结果与压缩记录，可能含有敏感诊断信息。使用 `--no-session` 可以关闭本次会话的持久化。

0.2.0 不读取旧版远端会话索引，不迁移 0.1.x 的聊天记录。升级前需要留存的旧会话请先用旧版导出。删除配置文件中的 `profile.server`，使用本地模型配置或提供模型访问的 Plugin。

[命令用法](../cli/docs/commands/chat.md)
