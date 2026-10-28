# dsh-session-titles

DeepSeek Harness 的三段式会话标题插件：

```text
状态｜会话摘要｜当前进展
Building | Session summary | Current progress
```

## 行为

- 注册 DSH 唯一的 `sessionTitle` provider，不调用 LLM；
- Agent 通过 `set_session_title(status, progress, summary?)` 在会话主题或阶段变化时提交标题；
- 中间段用 4–12 字总结整个会话的主题/目标，不是只写首条需求；未手动锁定前 Agent 可以修正，
  手动改过则保留手改值；旧版本留下的截断或路径中间段会在下一次消息时自动修正；
- 段锁从 `session/title` 事件历史推导，不写旁路状态文件；
- 手动改名后，下一次用户消息或工具调用会自动 `refresh()`，保留手改段；
- 标题仍写入 DSH 原生 `session/title` 事件，UI、持久化、恢复、fork 都复用宿主机制。

## 安装

推荐使用 `agent-session-titles` 安装器：

```bash
npx --yes github:panda-z519/agent-session-titles --dsh --lang zh
```

安装器会把本目录复制到 `~/.dsh/plugins/dsh-session-titles/`，并在目标 profile 的
`cordis.patch.yml` 用户层写入受管块：禁用内置 `session-title-llm` 与
`optional-session-title-all-prompts`，用相对路径插入本插件。

也可以直接在 DSH 插件页把本目录作为 bundle 安装；此时安装器会检测到 bundle，只写禁用行，
不会重复插入插件行。卸载时先在插件页移除 bundle，再运行 `--remove-dsh`。

手工安装时，把下面这段追加到 `~/.dsh/profiles/<profile>/cordis.patch.yml`（把相对路径换成
实际位置）：

```yaml
- id: session-title-llm
  disabled: true
- id: optional-session-title-all-prompts
  disabled: true
- insert:
    - id: agent-session-titles
      name: "../../plugins/dsh-session-titles/lib/index.js"
      config:
        language: zh
```

然后重启 DeepSeek Harness。

## 配置

```yaml
- id: agent-session-titles
  config:
    language: zh          # zh | en
    maxTitleBytes: 80     # 与 session-title 服务的上限保持一致
```

## 限制

- DSH 默认标题上限为 80 字节；超长标题会先裁“当前进展”，再裁“会话摘要”。
- 用户把标题改成无法拆分的自由格式后，插件会整体保留；改回三段式后恢复自动更新。
- 子代理会话不维护标题。
- 如果另一个标题 provider 已注册，插件会降级为不启用并记录警告。

## 诊断

设置 `AGENT_SESSION_TITLES_DIAGNOSTIC` 后启动 DSH，插件会把注册状态写到该路径：

```bash
AGENT_SESSION_TITLES_DIAGNOSTIC=/tmp/dsh-title-diag.json dsh --profile web
cat /tmp/dsh-title-diag.json
```

正常应看到 `{"provider":true,"tool":true,"section":true,...}`。不设置该变量时插件不写任何诊断文件。
