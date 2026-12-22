import {
  ackAlert, durationOf, formatClock, getPomodoroState, getPomodoroSettings,
  getPomodoroTask, PHASE_LABEL, remainingOf, subscribeEngine,
} from './pomodoroEngine'

/* ------------------------------------------------------------------
   悬浮小窗（Document Picture-in-Picture）：切到别的桌面 / 全屏应用时，
   一个始终置顶的小计时器比「通知响过之后就没了」更能持续看到状态。
   浏览器不支持时静默降级，主页面一切功能不受影响。
   ------------------------------------------------------------------ */

interface PipApi {
  requestWindow: (opts?: { width?: number; height?: number }) => Promise<Window>
  window?: Window | null
}

const pipApi = (): PipApi | null => (window as any).documentPictureInPicture ?? null

export function pipSupported(): boolean { return typeof pipApi()?.requestWindow === 'function' }
/** 以模块内持有的窗口为唯一真相源：浏览器 API 的 window 属性在 close() 之后是异步清空的，
    用它判断会让按钮一直停在「已打开」的高亮状态 */
export function pipOpen(): boolean { return !!win && !win.closed }

let win: Window | null = null
let timer = 0
let unsubscribe: (() => void) | null = null
let pipTheme: string | null = null

function css(): string {
  const root = getComputedStyle(document.documentElement)
  const val = (name: string, fallback: string) => root.getPropertyValue(name).trim() || fallback
  const bg = val('--color-surface-2', '#F2F3EC')
  const ink = val('--color-text', '#1A1F1A')
  const muted = val('--color-muted', '#485047')
  const border = val('--color-border', '#C9CEC2')
  const accent = val('--color-accent', '#4E5C00')
  const danger = val('--color-danger', '#A83A26')
  return `
    * { box-sizing: border-box; }
    html, body { margin: 0; height: 100%; background: ${bg}; color: ${ink};
      font-family: system-ui, -apple-system, "PingFang SC", sans-serif; }
    body { display: grid; place-items: center; padding: 14px; }
    .pip { width: 100%; text-align: center; }
    .phase { font-size: 11px; letter-spacing: .14em; color: ${muted}; }
    .clock { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 50px;
      line-height: 1.1; font-weight: 500; font-variant-numeric: tabular-nums; letter-spacing: -.04em; margin: 6px 0 10px; }
    .bar { height: 3px; border-radius: 2px; background: ${border}; overflow: hidden; }
    .bar i { display: block; height: 100%; width: 0; background: ${accent}; transition: width 1s linear; }
    .foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 12px; }
    .hint { font-size: 11px; color: ${muted}; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    button { border: 1px solid ${border}; border-radius: 3px; background: transparent; color: ${ink};
      font: inherit; font-size: 11px; padding: 5px 10px; cursor: pointer; display: none; }
    button:hover { border-color: ${accent}; }
    body[data-state="alerting"] .clock { color: ${danger}; }
    body[data-state="alerting"] button { display: inline-block; border-color: ${danger}; color: ${danger}; }
    body[data-state="alerting"] .bar i { background: ${danger}; }
  `
}

function sync() {
  if (!win || win.closed) { stop(); return }
  const doc = win.document
  // 小窗不共享主页面的样式表：主题切换后按新的 CSS 变量重算一次配色
  const theme = document.documentElement.getAttribute('data-theme') || ''
  if (theme !== pipTheme) {
    pipTheme = theme
    const style = doc.getElementById('pip-style')
    if (style) style.textContent = css()
  }
  const s = getPomodoroState()
  const settings = getPomodoroSettings()
  const clock = doc.getElementById('clock')
  const phase = doc.getElementById('phase')
  const bar = doc.getElementById('bar')
  const hint = doc.getElementById('hint')
  const remaining = remainingOf(s)
  const total = s.totalMs || durationOf(s.phase, settings)
  if (clock) clock.textContent = formatClock(remaining)
  if (phase) phase.textContent = `${PHASE_LABEL[s.phase]} · ${s.running ? '进行中' : '已暂停'}`
  if (bar) bar.style.width = `${total > 0 ? Math.max(0, Math.min(100, (1 - remaining / total) * 100)) : 0}%`
  if (hint) hint.textContent = s.alerting ? (s.alertTitle || '时间到') : (getPomodoroTask().title || '保持节奏')
  doc.body.dataset.state = s.alerting ? 'alerting' : s.running ? 'running' : 'idle'
}

function stop() {
  if (timer) window.clearInterval(timer)
  timer = 0
  unsubscribe?.()
  unsubscribe = null
  const closing = win
  // 先置空再派发事件：pipOpen() 此刻就要返回 false，按钮才能立刻恢复常态
  win = null
  pipTheme = null
  try { if (closing && !closing.closed) closing.close() } catch { /* 已被用户关闭 */ }
  window.dispatchEvent(new Event('wb-pomo-pip'))
}

/** 渲染 / 接管一个 PiP 窗口，并把它纳入引擎订阅 */
function attach(w: Window) {
  if (timer) window.clearInterval(timer)
  unsubscribe?.()
  win = w
  pipTheme = null
  const doc = w.document
  doc.title = '番茄钟 · 工作台'
  if (!doc.getElementById('pip-style')) {
    const style = doc.createElement('style')
    style.id = 'pip-style'
    doc.head.appendChild(style)
  }
  if (!doc.getElementById('clock')) {
    doc.body.innerHTML = `
      <div class="pip">
        <div class="phase" id="phase">专注 · 已暂停</div>
        <div class="clock" id="clock">25:00</div>
        <div class="bar"><i id="bar"></i></div>
        <div class="foot"><span class="hint" id="hint">保持节奏</span><button id="ack" type="button">知道了</button></div>
      </div>`
    doc.getElementById('ack')?.addEventListener('click', () => ackAlert())
  }
  w.removeEventListener('pagehide', stop)
  w.addEventListener('pagehide', stop, { once: true })
  sync()
  timer = window.setInterval(sync, 1000)
  unsubscribe = subscribeEngine(sync)
  window.dispatchEvent(new Event('wb-pomo-pip'))
}

/** 必须在用户手势里调用（Document PiP 要求瞬时用户激活） */
export async function openPomodoroPip(): Promise<boolean> {
  const apiPip = pipApi()
  if (!apiPip) return false
  if (pipOpen()) { try { win?.focus() } catch { /* 忽略 */ } return true }
  // 主页面刷新后可能残留一个 PiP 窗口：接管而不是只 focus，否则按钮状态与窗口脱节
  if (apiPip.window && !apiPip.window.closed) {
    try { attach(apiPip.window); return true } catch { stop(); return false }
  }
  try {
    const w = await apiPip.requestWindow({ width: 300, height: 168 })
    attach(w)
    return true
  } catch { stop(); return false }
}

export function closePomodoroPip() { stop() }
