import { withBaseUrl } from './base'

/* ------------------------------------------------------------------
   番茄钟提醒层：系统通知 / 合成铃声 / 标签标题 / favicon 角标。
   与计时引擎分开，是因为这些能力都依赖浏览器环境且需要静默降级；
   引擎只决定「什么时候该响」，这里决定「怎么让人一定看见听见」。
   ------------------------------------------------------------------ */

const BASE_TITLE = document.title || '工作台'
export type AlertKind = 'focus-end' | 'break-end' | 'early' | 'test'

export interface AlertInfo {
  id: string
  title: string
  body: string
  kind: AlertKind
}

let pomodoroTabId = '13'

/** 通知点击要跳回番茄钟页：id 由 Shell 的工具注册表查出后回填，避免硬编码失效 */
export function setPomodoroTabId(id: string) {
  if (id) pomodoroTabId = id
}
export function getPomodoroTabId() { return pomodoroTabId }

/* ---------- 铃声：Web Audio 合成，无需音频文件，也不受自动播放策略拦死 ---------- */

let audioCtx: AudioContext | null = null

/** 必须在用户手势里调用一次（开始计时 / 开设置 / 试听），否则后台标签页播不出声 */
export function primeAudio() {
  try {
    const Ctor = window.AudioContext || (window as any).webkitAudioContext
    if (!Ctor) return
    if (!audioCtx) audioCtx = new Ctor()
    if (audioCtx.state === 'suspended') void audioCtx.resume()
    // 极短静音：让 Chromium 把页面识别为「播放过音频」的页面，后台不被当普通页面冻结
    const osc = audioCtx.createOscillator()
    const gain = audioCtx.createGain()
    gain.gain.value = 0.00001
    osc.connect(gain).connect(audioCtx.destination)
    osc.start()
    osc.stop(audioCtx.currentTime + 0.02)
  } catch { /* 无音频设备 / 隐私限制：静默降级为通知与标题提醒 */ }
}

function tone(ctx: AudioContext, freq: number, at: number, dur: number, volume: number) {
  const osc = ctx.createOscillator()
  const gain = ctx.createGain()
  osc.type = 'sine'
  osc.frequency.setValueAtTime(freq, at)
  gain.gain.setValueAtTime(0.0001, at)
  gain.gain.exponentialRampToValueAtTime(volume, at + 0.012)
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur)
  osc.connect(gain).connect(ctx.destination)
  osc.start(at)
  osc.stop(at + dur + 0.03)
}

/* Chrome 会冻结隐藏数分钟的后台标签页；持续输出音频的页面被视为前台、不会被冻结。
   20Hz / -62dB 的恒定音人耳与扬声器都无感，只用来让计时与响铃在后台真的能触发。 */
let keepAliveOsc: OscillatorNode | null = null
let keepAliveGain: GainNode | null = null

export function startKeepAlive() {
  if (keepAliveOsc) return
  try {
    const Ctor = window.AudioContext || (window as any).webkitAudioContext
    if (!Ctor) return
    if (!audioCtx) audioCtx = new Ctor()
    const ctx = audioCtx
    if (ctx.state === 'suspended') void ctx.resume()
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.frequency.value = 20
    gain.gain.value = 0.0008
    osc.connect(gain).connect(ctx.destination)
    osc.start()
    keepAliveOsc = osc; keepAliveGain = gain
  } catch { /* 无音频设备时退回 1Hz tick + 切回补提醒 */ }
}

export function stopKeepAlive() {
  try { keepAliveOsc?.stop() } catch { /* 已停止 */ }
  try { keepAliveOsc?.disconnect(); keepAliveGain?.disconnect() } catch { /* 已断开 */ }
  keepAliveOsc = null; keepAliveGain = null
}

/** 三连风铃：间隔与音高按「结束 / 回到专注 / 提前提醒」区分，柔和但不容易被忽略 */
export function playChime(kind: AlertKind) {
  try {
    const Ctor = window.AudioContext || (window as any).webkitAudioContext
    if (!Ctor) return
    if (!audioCtx) audioCtx = new Ctor()
    const ctx = audioCtx
    if (ctx.state === 'suspended') void ctx.resume()
    const t = ctx.currentTime + 0.02
    const notes = kind === 'focus-end' ? [784, 987.77, 1318.51]
      : kind === 'break-end' ? [587.33, 783.99, 987.77]
        : [698.46, 1046.5]
    const step = kind === 'early' ? 0.16 : 0.2
    const dur = kind === 'early' ? 0.35 : 0.75
    notes.forEach((f, i) => {
      tone(ctx, f, t + i * step, dur, kind === 'early' ? 0.1 : 0.16)
      tone(ctx, f * 2, t + i * step, dur * 0.55, 0.035)
    })
  } catch { /* 音频被系统占用时其余提醒照常工作 */ }
}

/* ---------- 系统通知 ---------- */

export type NotifyLevel = 'granted' | 'denied' | 'default' | 'unsupported'

/** 非安全上下文 / 旧浏览器没有 Notification；页面仍是普通 http 局域网访问时也不该报错 */
export function notificationLevel(): NotifyLevel {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported'
  return Notification.permission
}

/** 只能在用户点击里调用；被拒绝后不再弹系统权限框，改为引导去浏览器设置 */
export async function requestNotification(): Promise<NotifyLevel> {
  if (!('Notification' in window)) return 'unsupported'
  try { await Notification.requestPermission() } catch { /* 旧签名 / 被策略拦截 */ }
  return notificationLevel()
}

let liveNotification: Notification | null = null

function showNotification(title: string, body: string, tag: string) {
  if (notificationLevel() !== 'granted') return
  try {
    // requireInteraction：macOS 通知中心里不会几秒后自动收起，切到别的桌面/应用也能看到
    const n = new Notification(title, {
      body,
      icon: withBaseUrl('/favicon.svg'),
      tag,
      requireInteraction: true,
      silent: true,
    } as NotificationOptions)
    n.onclick = () => {
      window.focus()
      window.dispatchEvent(new CustomEvent('wb-goto-tab', { detail: pomodoroTabId }))
      n.close()
    }
    liveNotification = n
  } catch { /* Safari 只支持 Service Worker 通知时，退回声音 + 标题 */ }
}

/** 提前提醒：只发一次轻通知，不进入「到点待确认」的响铃状态 */
export function showEarlyReminder(title: string, body: string) {
  showNotification(title, body, 'wb-pomodoro-early')
}

/* ---------- 标签标题与 favicon ---------- */

interface ChromeOpts {
  label: string
  phaseName: string
  running: boolean
  alerting: boolean
  progress: number
  phase: string
}

let iconLinks: Array<{ el: HTMLLinkElement; href: string }> = []
let lastChromeKey = ''
let lastWrittenTitle = BASE_TITLE
let lastAlertStart = 0

/** 仅当标题仍由番茄钟管理时才写：api.printHtmlDocument 会临时改标题决定导出的默认文件名，
    Host 每秒一次的无脑写回会把那个标题冲掉 */
function setTitle(next: string) {
  if (document.title === next) return
  if (document.title !== lastWrittenTitle && document.title !== BASE_TITLE) return
  document.title = next
  lastWrittenTitle = next
}
let titleFlash = 0
let flashOn = false
let flashBase = BASE_TITLE

function iconElements(): Array<{ el: HTMLLinkElement; href: string }> {
  if (!iconLinks.length) {
    iconLinks = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]'))
      .map(el => ({ el, href: el.href }))
  }
  return iconLinks
}

/** 画一枚 32px 进度环角标：切到别的标签页时，眼睛扫到 tab 就能看出进度 / 到点 */
function drawBadge(opts: ChromeOpts): string {
  try {
    const canvas = document.createElement('canvas')
    canvas.width = 64; canvas.height = 64
    const c = canvas.getContext('2d')
    if (!c) return ''
    const warn = opts.alerting
    const accent = warn ? '#C0482F' : opts.phase === 'focus' ? '#4E5C00' : '#2F6A5E'
    c.fillStyle = '#F2F3EC'
    c.beginPath(); c.arc(32, 32, 31, 0, Math.PI * 2); c.fill()
    c.strokeStyle = 'rgba(26,31,26,.14)'; c.lineWidth = 6
    c.beginPath(); c.arc(32, 32, 25, 0, Math.PI * 2); c.stroke()
    c.strokeStyle = accent; c.lineCap = 'round'; c.lineWidth = 6
    c.beginPath(); c.arc(32, 32, 25, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (warn ? 1 : Math.max(0, Math.min(1, opts.progress))))
    c.stroke()
    c.fillStyle = accent
    c.beginPath(); c.arc(32, 32, warn ? 15 : 10, 0, Math.PI * 2); c.fill()
    if (warn) {
      c.fillStyle = '#F2F3EC'; c.font = 'bold 22px sans-serif'
      c.textAlign = 'center'; c.textBaseline = 'middle'
      c.fillText('!', 32, 33)
    }
    return canvas.toDataURL('image/png')
  } catch { return '' }
}

function restoreIcons() {
  iconElements().forEach(({ el, href }) => { el.href = href })
}

/** 每秒由全局 Host 调一次：标题精确到秒，favicon 按「分钟 + 状态」去重重画 */
export function updateChrome(opts: ChromeOpts) {
  const key = `${opts.alerting}|${opts.running}|${opts.phase}|${opts.label.slice(0, -3)}`
  if (key !== lastChromeKey) {
    lastChromeKey = key
    const badge = opts.running || opts.alerting ? drawBadge(opts) : ''
    if (badge) iconElements().forEach(({ el }) => { el.href = badge })
    else restoreIcons()
  }
  if (!opts.alerting && !titleFlash) {
    flashBase = opts.running ? `${opts.label} · ${opts.phaseName}` : BASE_TITLE
    setTitle(flashBase)
  }
}

/* ---------- 响铃会话：重复响 + 标题闪烁 + 通知，直到用户确认 ---------- */

let alerting: AlertInfo | null = null
let repeatTimer = 0
let repeats = 0
let autoStop = 0

function stopTitleFlash() {
  if (titleFlash) window.clearInterval(titleFlash)
  titleFlash = 0
  flashOn = false
}

export function isAlerting() { return !!alerting }

/** 后台标签页的定时器会被节流，但到点事件仍会执行；重复响铃覆盖「人不在浏览器前」的窗口 */
export function startAlerting(info: AlertInfo, opts: { sound: boolean; notify: boolean; repeat: number }) {
  stopAlerting()
  alerting = info
  lastAlertStart = Date.now()
  if (opts.notify) showNotification(info.title, info.body, `wb-pomodoro-${info.id}`)
  if (opts.sound) {
    playChime(info.kind)
    repeats = 1
    const max = Math.max(1, Math.min(8, opts.repeat))
    repeatTimer = window.setInterval(() => {
      if (!alerting) return
      if (repeats >= max) { window.clearInterval(repeatTimer); repeatTimer = 0; return }
      repeats += 1
      // 后台标签页里音频播放会让页面免于节流冻结，所以这里照常再响一次
      playChime(info.kind)
    }, 6000)
  }
  flashBase = `${info.title} · 工作台`
  setTitle(`⏰ ${info.title}`)
  stopTitleFlash()
  titleFlash = window.setInterval(() => {
    flashOn = !flashOn
    setTitle(flashOn ? `⏰ ${info.title}` : flashBase)
  }, 1100)
  // 即使完全没人确认，也不让标签页无限闪下去（通知仍留在通知中心）
  autoStop = window.setTimeout(() => stopAlerting(), 7 * 60000)
}

export function stopAlerting() {
  alerting = null
  if (repeatTimer) window.clearInterval(repeatTimer)
  repeatTimer = 0
  if (autoStop) window.clearTimeout(autoStop)
  autoStop = 0
  stopTitleFlash()
  try { liveNotification?.close() } catch { /* 已关闭 */ }
  liveNotification = null
  setTitle(BASE_TITLE)
  restoreIcons()
  lastChromeKey = ''
}

/** 切回浏览器 / 切回标签页时补一次声音与状态：后台节流导致的漏响在这里找回来 */
export function onVisibleAgain() {
  if (!alerting || document.hidden) return
  // 后台标签页被节流时，切回的 tick 可能刚补发过这次到点提醒，别再响一遍
  if (Date.now() - lastAlertStart < 1500) return
  playChime(alerting.kind)
  if (notificationLevel() === 'granted' && alerting) {
    showNotification(alerting.title, alerting.body, `wb-pomodoro-${alerting.id}`)
  }
}

/** 设置页「试听」：一次完整提醒但不写计时状态，几秒后自动收起 */
export function testAlert(sound: boolean, notify: boolean) {
  const info: AlertInfo = {
    id: `test-${Date.now()}`,
    title: '提醒测试 · 时间到',
    body: '切到别的页面或应用时，也会这样提醒你',
    kind: 'test',
  }
  startAlerting(info, { sound, notify, repeat: 1 })
  window.setTimeout(() => { if (alerting?.id === info.id) stopAlerting() }, 5000)
}
