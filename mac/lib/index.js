import { spawn } from 'node:child_process'

export const name = 'ds-turn-notify-mac'

// macOS 通知/提示音命令(系统自带,零第三方依赖)
const OSASCRIPT_CMD = '/usr/bin/osascript'
const AFPLAY_CMD = '/usr/bin/afplay'
const SYSTEM_SOUND = '/System/Library/Sounds/Glass.aiff'

// AppleScript 字符串字面量转义:转义反斜杠与双引号,防消息内容注入
function osaQuote(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

const DEFAULTS = {
  enabled: true,
  sound: true,
  soundPath: '',
  toast: true,
  onlyMainSession: true,
  debounceMs: 800,
  turnDone: true,
  approval: true,
  title: 'DSH 提醒',
  notifyOnlyWhenHidden: true,
  showTitle: true,
}

// 可见性状态的有效期(毫秒):超过该时长未更新的条目在判定时被忽略。
const HIDDEN_TTL_MS = 120000

// 可见性 Map 允许的最大条目数;超出时整体清空重建,防无界增长。
const HIDDEN_MAX_ENTRIES = 64

/**
 * 创建"页面可见性"状态的唯一事实来源。
 * @param {() => number} now 可注入的取时函数(默认 Date.now),便于测试过期逻辑。
 * @returns {{ report: (pageId:string, hidden:boolean) => void,
 *             close:  (pageId:string) => void,
 *             isHidden: () => boolean }}
 * 语义:report 写入/更新条目;close 删除条目;isHidden 取 TTL 内有效条目,
 * 若无有效条目→false(视为可见,不打扰);否则=所有有效条目都 hidden===true。
 */
export function createVisibilityState(now = Date.now) {
  const entries = new Map() // pageId -> { hidden, at }
  return {
    report(pageId, hidden) {
      if (entries.size >= HIDDEN_MAX_ENTRIES) entries.clear()
      entries.set(pageId, { hidden: hidden === true, at: now() })
    },
    close(pageId) {
      entries.delete(pageId)
    },
    isHidden() {
      const t = now()
      let count = 0
      for (const entry of entries.values()) {
        if (t - entry.at <= HIDDEN_TTL_MS) count += 1
      }
      if (count === 0) return false
      for (const entry of entries.values()) {
        if (t - entry.at > HIDDEN_TTL_MS) continue
        if (entry.hidden !== true) return false
      }
      return true
    },
  }
}

// 单行化文案：去掉换行/控制字符，限制长度，避免参数注入问题
function oneLine(value, max = 120) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').slice(0, max)
}

// 按事件类型生成提醒文案。
// title: 当前会话标题(已单行化+截断),空串/非字符串时不带标题前缀(回退 v2 文案)。
function buildMessage(event, title) {
  const t = typeof title === 'string' && title.length > 0 ? title : ''
  const prefix = t ? `「${t}」` : ''
  if (event.type === 'approval/asked') {
    const tool = oneLine(event.data?.toolName, 60)
    const reason = oneLine(event.data?.reason, 100)
    return `${prefix}会话请求权限：${tool || '某工具'}${reason ? `（${reason}）` : ''}`
  }
  const turn = Number.isInteger(event.data?.turn) ? event.data.turn : '?'
  const kind = oneLine(event.data?.reason?.kind, 40)
  const message = oneLine(event.data?.reason?.message, 120)
  return `${prefix}第 ${turn} 回合完成${kind ? `（${kind}）` : ''}${message ? `：${message}` : ''}`
}

// 解析 session 的标题。
// 缓存优先;miss 时倒序扫描 session.events 找最后一个 session/title,取 event.data.title,
// 结果(含空串)写入缓存,避免每回合重复扫描;一切异常静默返回 ''。
export function titleOf(session, cache) {
  try {
    if (cache?.has(session.id)) return oneLine(cache.get(session.id), 80)
    let title = ''
    // 只读一次 events,避免 getter 被重复调用(测试用计数 getter 验证只扫一次)
    let evs = session?.events
    try { if (evs && !Array.isArray(evs)) evs = null } catch { evs = null }
    if (evs) {
      for (let i = evs.length - 1; i >= 0; i--) {
        const ev = evs[i]
        if (ev?.type === 'session/title') {
          title = typeof ev.data?.title === 'string' ? ev.data.title : ''
          break
        }
      }
    }
    cache?.set(session.id, title)
    return oneLine(title, 80)
  } catch {
    return ''
  }
}

// 可测试的通知构造器：spawnImpl 默认真实 spawn，测试注入 fake
export function buildNotifier(config, spawnImpl = spawn) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) }
  const lastAt = new Map() // key: `${session.id}:${event.type}` -> timestamp

  return function notify(session, event, title) {
    const key = `${session.id}:${event.type}`
    const now = Date.now()
    const prev = lastAt.get(key) ?? 0
    if (now - prev < (cfg.debounceMs ?? 0)) return
    lastAt.set(key, now)

    const message = buildMessage(event, title)

    // 视觉提醒：osascript display notification(进入 macOS 通知中心)
    if (cfg.toast) {
      const script = 'display notification "' + osaQuote(message) + '" with title "' + osaQuote(cfg.title) + '"'
      const child = spawnImpl(OSASCRIPT_CMD, ['-e', script], { stdio: 'ignore' })
      child.on?.('error', () => {})
      child.unref?.()
    }

    // 提示音：afplay(系统声音或自定义音频文件)
    if (cfg.sound) {
      const soundFile = cfg.soundPath && String(cfg.soundPath).length > 0 ? cfg.soundPath : SYSTEM_SOUND
      const child = spawnImpl(AFPLAY_CMD, [soundFile], { stdio: 'ignore' })
      child.on?.('error', () => {})
      child.unref?.()
    }
  }
}

export function apply(ctx, config, opts) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) }
  if (cfg.enabled === false) return
  // opts?.spawnImpl 仅供测试注入 fake spawn,避免启动真实 osascript/afplay;
  // 生产调用 apply(ctx, config) 时缺省使用真实 spawn。
  const notify = buildNotifier(config, opts?.spawnImpl)
  const state = createVisibilityState()
  const titleCache = new Map() // sessionId -> title(含空串),避免重复扫描 session.events

  // 注册可见性上报路由(同源 POST,供 client 半上报页面可见性)。
  // webServer 为函数式注入:未挂载时静默跳过,不影响提醒主流程。
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (webCtx) => {
        try {
          webCtx.webServer.register({
            kind: 'exact',
            path: '/api/ds-turn-notify-mac/visibility',
            handler: async (req, res) => {
              const send = (code, payload) => {
                try {
                  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
                  res.end(JSON.stringify(payload))
                } catch { /* 写响应失败静默 */ }
              }
              try {
                if ((req.method ?? '') !== 'POST') {
                  send(400, { ok: false })
                  return
                }
                let body = ''
                for await (const chunk of req) {
                  body += chunk
                  if (body.length > 4096) {
                    send(400, { ok: false })
                    return
                  }
                }
                let data
                try {
                  data = JSON.parse(body)
                } catch {
                  send(400, { ok: false })
                  return
                }
                if (typeof data !== 'object' || data === null || typeof data.pageId !== 'string' || data.pageId.length === 0) {
                  send(400, { ok: false })
                  return
                }
                if (data.closed === true) state.close(data.pageId)
                else state.report(data.pageId, data.hidden === true)
                send(200, { ok: true })
              } catch (error) {
                send(400, { ok: false })
                try { ctx.logger?.warn(`ds-turn-notify-mac: 可见性上报处理失败: ${error?.message ?? error}`) } catch { /* 静默 */ }
              }
            },
          })
        } catch (error) {
          try { ctx.logger?.warn(`ds-turn-notify-mac: web 路由注册失败(静默跳过): ${error?.message ?? error}`) } catch { /* 静默 */ }
        }
      })
    }
  } catch { /* ctx.inject 不可用,跳过路由注册 */ }

  ctx.on('session/event', (session, event) => {
    try {
      // v3: 标题事件先行更新缓存(自动生成与用户重命名都会 append 新事件)
      if (event.type === 'session/title') {
        titleCache.set(session.id, typeof event.data?.title === 'string' ? event.data.title : '')
        return
      }
      if (event.type === 'turn/end') {
        if (cfg.turnDone === false) return
      } else if (event.type === 'approval/asked') {
        if (cfg.approval === false) return
      } else {
        return
      }
      if (cfg.onlyMainSession && session.header?.origin === 'subagent') return
      // v2: 仅页面完全在后台时提醒;用户正盯着页面时安静。
      if (cfg.notifyOnlyWhenHidden && !state.isHidden()) return
      // v3: 携带会话标题(showTitle 关闭或标题为空时不带前缀)
      notify(session, event, cfg.showTitle === false ? '' : titleOf(session, titleCache))
    } catch (error) {
      try { ctx.logger?.warn(`ds-turn-notify-mac: ${error?.message ?? error}`) } catch { /* 静默 */ }
    }
  })
}
