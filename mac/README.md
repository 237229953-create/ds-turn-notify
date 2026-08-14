# ds-turn-notify-mac

DSH（DeepSeek Harness）Web 会话的背景提醒插件（**macOS 版**）。

在两个关键时点通过 macOS 通知中心与系统提示音把用户拉回注意力：

1. **回合完成**（主会话 `turn/end`）——提醒一次；
2. **索要权限**（`approval/asked`）——立即提醒（文案含工具名）。

默认只提醒主会话；子会话（subagent / fork / workflow，`header.origin === 'subagent'`）不提醒。

## 与 Windows 版的关系

Windows 版通过 `powershell.exe` + `notify.ps1`（BurntToast / 气泡）实现提醒；本 macOS 版把通知层整体替换为 macOS 原生命令，其余逻辑（事件过滤、防抖、可见性门、标题携带、web 路由）与 Windows 版一一对应：

| 通道 | Windows 版 | macOS 版 |
| --- | --- | --- |
| 视觉提醒 | `powershell.exe` → BurntToast / NotifyIcon 气泡 | `/usr/bin/osascript` → `display notification`（通知中心） |
| 提示音 | `notify.ps1` → SoundPlayer / Beep | `/usr/bin/afplay` → 系统声音或自定义音频文件 |

## 功能

- 零第三方依赖：只用 Node 内置模块 + macOS 自带 `osascript` / `afplay`；fire-and-forget 方式 `spawn`（`stdio: 'ignore'`、`unref()`），不会阻塞 agent turn。
- 防抖：同一会话同一类事件在 `debounceMs` 内合并为一次；`approval/asked` 与 `turn/end` 分开计时，审批提醒不会被回合完成吞掉。
- 消息内容做 AppleScript 转义（反斜杠、双引号），防文案注入破坏脚本结构。
- 任何提醒失败均不影响会话本身（仅 `logger.warn`）。

## 配置项（`cordis.patch.yml` → `config`）

| 键 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `enabled` | bool | `true` | 插件总开关 |
| `sound` | bool | `true` | 是否播放提示音 |
| `soundPath` | string | `''` | 自定义音频路径（afplay 支持 aiff/m4a/mp3 等）；留空则用系统 `/System/Library/Sounds/Glass.aiff` |
| `toast` | bool | `true` | 是否发送视觉提醒（通知中心） |
| `onlyMainSession` | bool | `true` | 只提醒主会话 |
| `debounceMs` | number | `800` | 同类事件防抖间隔（毫秒） |
| `turnDone` | bool | `true` | 是否在回合完成时提醒 |
| `approval` | bool | `true` | 是否在请求权限时提醒 |
| `title` | string | `DSH 提醒` | 提醒标题 |
| `notifyOnlyWhenHidden` | bool | `true` | 仅所有 DSH 页面都不可见时提醒 |
| `showTitle` | bool | `true` | 提醒文案是否携带会话标题前缀 |

## 安装

```bash
git clone https://github.com/237229953-create/ds-turn-notify-mac.git
cd ds-turn-notify-mac
dsh plugin --profile web add .
```

安装后重启 dsh（`dsh web`）。

## 通知权限

首次触发提醒时，macOS 可能弹出「终端/iTerm 想发送通知」的授权提示——请允许，否则 `osascript display notification` 不会显示。若在浏览器内运行的 dsh 页面被浏览器拦截通知，同样需要在浏览器设置中允许该站点通知。

## 目录结构

```
ds-turn-notify-mac/
├── package.json        # bundle 元数据
├── cordis.patch.yml    # 挂载层（insert 插件行）
├── lib/
│   ├── index.js        # 插件主体（host:过滤/防抖/可见性/通知）
│   └── client.js       # 浏览器半（页面可见性上报）
├── test/
│   └── harness.mjs     # 逻辑测试（注入 fake spawn，不真发声）
└── .gitignore
```

## 测试

```bash
node test/harness.mjs
```

## 版本

0.1.0（与 Windows 版功能对齐）
