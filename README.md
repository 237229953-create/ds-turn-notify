# ds-turn-notify

DSH（DeepSeek Harness）Web 会话的背景提醒插件（Windows）。

在两个关键时点通过系统级气泡/Toast 与提示音把用户拉回注意力：

1. **回合完成**（主会话 `turn/end`）——提醒一次；
2. **索要权限**（`approval/asked`）——立即提醒（文案含工具名）。

默认只提醒主会话；子会话（subagent / fork / workflow，`header.origin === 'subagent'`）不提醒。

## 功能

- 零第三方依赖：只用 Node 内置模块；通过 `child_process.spawn` 启动独立 `powershell.exe`（5.1）执行 `notify.ps1`，不会阻塞 agent turn。
- 防抖：同一会话同一类事件在 `debounceMs` 内合并为一次；`approval/asked` 与 `turn/end` 分开计时，审批提醒不会被回合完成吞掉。
- 视觉通道自动降级：优先 BurntToast；否则用 `System.Windows.Forms.NotifyIcon` 气泡。
- 任何提醒失败均不影响会话本身（仅 `logger.warn`）。
- 提醒以 fire-and-forget 方式运行（`stdio: 'ignore'`、`windowsHide: true`、`unref()`），绝不 `await`。

## 配置项（`cordis.patch.yml` → `config`）

| 键 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `enabled` | bool | `true` | 插件总开关 |
| `sound` | bool | `true` | 是否播放提示音 |
| `soundPath` | string | `''` | 自定义 wav 路径；留空则用系统内置 |
| `toast` | bool | `true` | 是否发送视觉提醒（Toast/气泡） |
| `onlyMainSession` | bool | `true` | 只提醒主会话 |
| `debounceMs` | number | `800` | 同类事件防抖间隔（毫秒） |
| `turnDone` | bool | `true` | 是否在回合完成时提醒 |
| `approval` | bool | `true` | 是否在请求权限时提醒 |
| `title` | string | `DSH 提醒` | 提醒标题 |

## 安装

由发布流程执行（`dsh plugin --profile web add <路径或 tarball>`）。

## 目录结构

```
ds-turn-notify-src/
├── package.json        # bundle 元数据
├── cordis.patch.yml    # 挂载层（insert 插件行）
├── lib/
│   ├── index.js        # 插件主体（host）
│   └── notify.ps1      # 提醒 PowerShell 脚本
├── test/
│   └── harness.mjs     # 逻辑测试（注入 fake spawn，不真发声）
└── .gitignore
```

## 测试

```bash
node test/harness.mjs
```

## 版本

0.1.0
