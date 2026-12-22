import { useSyncExternalStore } from 'react'
import { api } from './api'
import { safeStorage } from './components'
import {
  onVisibleAgain, playChime, primeAudio, startAlerting, startKeepAlive,
  stopAlerting, stopKeepAlive, showEarlyReminder, type AlertKind,
} from './pomodoroAlert'

/* ------------------------------------------------------------------
   番茄钟计时引擎（模块级外部 store）
   切工具页会卸载页面组件，所以计时绝不能放在 useState 里：
   - 状态以「绝对结束时间戳」存 localStorage，刷新 / 切页 / 后台节流都不漂移；
   - BroadcastChannel + storage 事件让多个标签页看到同一份状态；
   - 心跳选出一个 leader 负责到点推进与响铃，leader 被冻结时其它标签页接管补提醒。
   ------------------------------------------------------------------ */

export type Phase = 'focus' | 'short' | 'long'

export interface Settings {
  focusMin: number
  shortMin: number
  longMin: number
  longBreakEvery: number
  dailyGoal: number
  autoStartBreaks: boolean
  autoStartFocus: boolean
  sound: boolean
  soundRepeat: number
  notify: boolean
  earlyRemind: boolean
}

export interface TimerState {
  phase: Phase
  running: boolean
  endsAt: number | null
  remainingMs: number
  /** 本段开始时的总时长：暂停 / 中途改设置 / 进度环都不该改变这一段的口径 */
  totalMs: number
  /** 本组长休息前的第几个专注，1..longBreakEvery */
  round: number
  /** 当前休息是不是长休息：决定休息结束后是否重置 round */
  longBreak: boolean
  alerting: boolean
  alertId: string
  alertKind: AlertKind | ''
  alertTitle: string
  alertBody: string
  startedAt: number | null
  earlyFired: boolean
  seq: number
}

export interface CurrentTask { id: string; title: string; donePomos: number }

const STATE_KEY = 'wb.pomodoro.state.v1'
const SETTINGS_KEY = 'wb.pomodoro.settings.v1'
const TASK_KEY = 'wb.pomodoro.task.v1'
const CHANNEL = 'wb-pomodoro-v1'
const HEARTBEAT_MS = 5000
const PEER_TTL = 15000
const EARLY_MS = 60000

export const PHASE_LABEL: Record<Phase, string> = { focus: '专注', short: '短休息', long: '长休息' }
export const PHASE_HINT: Record<Phase, string> = {
  focus: '一次只做一件事', short: '起身、喝水、远眺', long: '离开屏幕，真正放松',
}

export const DEFAULT_SETTINGS: Settings = {
  focusMin: 25, shortMin: 5, longMin: 15, longBreakEvery: 4, dailyGoal: 8,
  autoStartBreaks: false, autoStartFocus: false,
  sound: true, soundRepeat: 3, notify: true, earlyRemind: false,
}

const int = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : fallback
const bool = (v: unknown, fallback: boolean) => typeof v === 'boolean' ? v : fallback

function cleanSettings(raw: any): Settings {
  return {
    focusMin: int(raw?.focusMin, 1, 180, DEFAULT_SETTINGS.focusMin),
    shortMin: int(raw?.shortMin, 1, 60, DEFAULT_SETTINGS.shortMin),
    longMin: int(raw?.longMin, 1, 90, DEFAULT_SETTINGS.longMin),
    longBreakEvery: int(raw?.longBreakEvery, 2, 8, DEFAULT_SETTINGS.longBreakEvery),
    dailyGoal: int(raw?.dailyGoal, 1, 24, DEFAULT_SETTINGS.dailyGoal),
    autoStartBreaks: bool(raw?.autoStartBreaks, DEFAULT_SETTINGS.autoStartBreaks),
    autoStartFocus: bool(raw?.autoStartFocus, DEFAULT_SETTINGS.autoStartFocus),
    sound: bool(raw?.sound, DEFAULT_SETTINGS.sound),
    soundRepeat: int(raw?.soundRepeat, 1, 8, DEFAULT_SETTINGS.soundRepeat),
    notify: bool(raw?.notify, DEFAULT_SETTINGS.notify),
    earlyRemind: bool(raw?.earlyRemind, DEFAULT_SETTINGS.earlyRemind),
  }
}

function readSettings(): Settings {
  try { return cleanSettings(JSON.parse(safeStorage.get(SETTINGS_KEY) || 'null')) }
  catch { return { ...DEFAULT_SETTINGS } }
}

export function localDay(ts = Date.now()): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function durationOf(phase: Phase, s: Settings = settings): number {
  return (phase === 'focus' ? s.focusMin : phase === 'short' ? s.shortMin : s.longMin) * 60000
}

export function remainingOf(s: TimerState, now = Date.now()): number {
  return s.running && s.endsAt ? Math.max(0, s.endsAt - now) : Math.max(0, s.remainingMs)
}

/** 倒计时统一按秒向上取整：25:00 → 24:59 的跳变符合厨房计时器直觉 */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

function blankState(): TimerState {
  return {
    phase: 'focus', running: false, endsAt: null, remainingMs: durationOf('focus'),
    totalMs: durationOf('focus'),
    round: 1, longBreak: false, alerting: false, alertId: '', alertKind: '',
    alertTitle: '', alertBody: '', startedAt: null, earlyFired: false, seq: Date.now(),
  }
}

function cleanState(raw: any): TimerState | null {
  if (!raw || !['focus', 'short', 'long'].includes(raw.phase)) return null
  const base = blankState()
  return {
    phase: raw.phase,
    running: bool(raw.running, false),
    endsAt: typeof raw.endsAt === 'number' && Number.isFinite(raw.endsAt) ? raw.endsAt : null,
    remainingMs: typeof raw.remainingMs === 'number' && Number.isFinite(raw.remainingMs)
      ? Math.max(0, raw.remainingMs) : base.remainingMs,
    totalMs: typeof raw.totalMs === 'number' && Number.isFinite(raw.totalMs) && raw.totalMs > 0
      ? raw.totalMs : durationOf(raw.phase),
    round: int(raw.round, 1, 8, 1),
    longBreak: bool(raw.longBreak, false),
    alerting: bool(raw.alerting, false),
    alertId: typeof raw.alertId === 'string' ? raw.alertId : '',
    alertKind: raw.alertKind === 'focus-end' || raw.alertKind === 'break-end' ? raw.alertKind : '',
    alertTitle: typeof raw.alertTitle === 'string' ? raw.alertTitle : '',
    alertBody: typeof raw.alertBody === 'string' ? raw.alertBody : '',
    startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : null,
    earlyFired: bool(raw.earlyFired, false),
    seq: typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? raw.seq : base.seq,
  }
}

function readState(): TimerState {
  try { return cleanState(JSON.parse(safeStorage.get(STATE_KEY) || 'null')) || blankState() }
  catch { return blankState() }
}

function cleanTask(raw: any): CurrentTask {
  return {
    id: typeof raw?.id === 'string' ? raw.id : '',
    title: typeof raw?.title === 'string' ? raw.title.slice(0, 200) : '',
    donePomos: int(raw?.donePomos, 0, 9999, 0),
  }
}

function readTask(): CurrentTask {
  try { return cleanTask(JSON.parse(safeStorage.get(TASK_KEY) || 'null')) }
  catch { return { id: '', title: '', donePomos: 0 } }
}

// 顺序有依赖：blankState / durationOf 的默认参数都要读 settings
let settings: Settings = readSettings()
let state: TimerState = readState()
let task: CurrentTask = readTask()
const listeners = new Set<() => void>()
const emit = () => listeners.forEach(fn => fn())

/** 组件外（悬浮小窗等）也要能订阅状态变化 */
export const subscribeEngine = (fn: () => void) => {
  listeners.add(fn)
  ensureEngine()
  return () => { listeners.delete(fn) }
}
const subscribe = subscribeEngine
export const getPomodoroState = (): TimerState => state
export const getPomodoroSettings = (): Settings => settings
export const getPomodoroTask = (): CurrentTask => task

export function usePomodoro() { return useSyncExternalStore(subscribe, getPomodoroState, getPomodoroState) }
export function usePomodoroSettings() { return useSyncExternalStore(subscribe, getPomodoroSettings, getPomodoroSettings) }
export function usePomodoroTask() { return useSyncExternalStore(subscribe, getPomodoroTask, getPomodoroTask) }

/* ---------- 多标签同步与 leader 选举 ---------- */

interface ChannelMsg { type: 'hello' | 'beat' | 'state' | 'settings' | 'task'; id?: string; hidden?: boolean }
const CLIENT_ID = Math.random().toString(36).slice(2) + Date.now().toString(36)
const peers = new Map<string, { hidden: boolean; ts: number }>()
let channel: BroadcastChannel | null = null
let started = false
let firedId = ''

function post(msg: ChannelMsg) {
  try { channel?.postMessage(msg) } catch { /* 通道已关闭 */ }
}

function heartbeat() {
  const now = Date.now()
  Array.from(peers.entries()).forEach(([id, p]) => { if (now - p.ts > PEER_TTL) peers.delete(id) })
  post({ type: 'beat', id: CLIENT_ID, hidden: document.hidden })
  tick()
}

/** 可见标签页优先、同优先级按 id 取最小；leader 被浏览器冻结后 15s 内会被接管 */
function isLeader(): boolean {
  const alive = Array.from(peers.entries())
    .filter(([, p]) => Date.now() - p.ts <= PEER_TTL)
    .map(([id, p]) => ({ id, hidden: p.hidden }))
  alive.push({ id: CLIENT_ID, hidden: document.hidden })
  alive.sort((a, b) => Number(a.hidden) - Number(b.hidden) || a.id.localeCompare(b.id))
  return alive[0].id === CLIENT_ID
}

function onMessage(e: MessageEvent<ChannelMsg>) {
  const m = e.data
  if (!m || !m.type) return
  if (m.type === 'hello') {
    if (m.id) peers.set(m.id, { hidden: !!m.hidden, ts: Date.now() })
    post({ type: 'beat', id: CLIENT_ID, hidden: document.hidden })
    return
  }
  if (m.type === 'beat') {
    if (m.id && m.id !== CLIENT_ID) peers.set(m.id, { hidden: !!m.hidden, ts: Date.now() })
    return
  }
  if (m.type === 'state') readRemote()
  else if (m.type === 'settings') reloadSettings()
  else if (m.type === 'task') reloadTask()
}

function commit(next: TimerState) {
  // seq 单调递增：storage / 广播到达顺序颠倒时，旧状态不会覆盖新状态
  state = { ...next, seq: Math.max(next.seq, state.seq + 1, Date.now()) }
  safeStorage.set(STATE_KEY, JSON.stringify(state))
  emit()
  post({ type: 'state' })
}

function readRemote() {
  const remote = readState()
  if (remote.seq <= state.seq) return
  const wasAlerting = state.alerting
  state = remote
  emit()
  if (wasAlerting && !remote.alerting) stopAlerting()
}

function reloadSettings() {
  settings = readSettings()
  emit()
}

function reloadTask() {
  task = readTask()
  emit()
}

/* ---------- 到点推进与提醒 ---------- */

function advance(s: TimerState): { phase: Phase; round: number; longBreak: boolean } {
  if (s.phase === 'focus') {
    const longBreak = s.round >= settings.longBreakEvery
    return { phase: longBreak ? 'long' : 'short', round: s.round, longBreak }
  }
  return { phase: 'focus', round: s.longBreak ? 1 : s.round + 1, longBreak: false }
}

function fireAlertFor(s: TimerState) {
  if (!s.alertId) return
  firedId = s.alertId
  startAlerting({
    id: s.alertId,
    kind: s.alertKind || 'focus-end',
    title: s.alertTitle || '时间到',
    body: s.alertBody || '回到工作台看看接下来该做什么',
  }, { sound: settings.sound, notify: settings.notify, repeat: settings.soundRepeat })
}

/** 完成一个番茄：会话记录与任务进度都落到后端，和待办 / 日报同一套持久化口径 */
async function recordFocus(s: TimerState, now: number) {
  const started = s.startedAt ?? now - s.totalMs
  // 用本段开始时的总时长，而不是「开始时间戳到结束时间戳」：中间暂停过多久都不该算成专注
  const minutes = Math.max(1, Math.round(s.totalMs / 60000))
  try {
    await api.create('pomodoro_sessions', {
      day: localDay(now), phase: 'focus', minutes,
      task_id: task.id, task_title: task.title,
      started_at: new Date(started).toISOString(), ended_at: new Date(now).toISOString(),
      completed: '1',
    })
  } catch { /* 后端不可用时计时与提醒照常，本条记录丢失不阻塞流程 */ }
  window.dispatchEvent(new Event('wb-pomo-refresh'))
  window.dispatchEvent(new Event('wb-refresh'))
  if (task.id) {
    try {
      await api.update('pomodoro_tasks', task.id, { done_pomos: task.donePomos + 1 })
      setCurrentTask({ ...task, donePomos: task.donePomos + 1 })
    } catch { /* 任务可能已在别处删除，忽略即可 */ }
  }
}

function finishPhase(s: TimerState, now: number) {
  const from = s.phase
  const next = advance(s)
  const auto = from === 'focus' ? settings.autoStartBreaks : settings.autoStartFocus
  const total = durationOf(next.phase)
  const nextName = PHASE_LABEL[next.phase]
  const title = from === 'focus' ? '专注完成，该休息了' : '休息结束，回到专注'
  const body = from === 'focus'
    ? `第 ${s.round} 个番茄已完成${auto ? `，${nextName}已自动开始` : `，点开开始${nextName}`}`
    : auto ? '新一轮专注已自动开始' : '点开开始下一轮专注'
  commit({
    ...s, phase: next.phase, round: next.round, longBreak: next.longBreak,
    running: auto, endsAt: auto ? now + total : null, remainingMs: total, totalMs: total,
    startedAt: auto && next.phase === 'focus' ? now : null,
    alerting: true, alertId: `${s.endsAt}-${from}`,
    alertKind: from === 'focus' ? 'focus-end' : 'break-end',
    alertTitle: title, alertBody: body, earlyFired: false,
  })
  if (from === 'focus') void recordFocus(s, now)
  fireAlertFor(state)
}

function tick() {
  const now = Date.now()
  readRemote()
  const s = state
  // leader 才需要保活：其它标签页冻结也不影响状态，解冻后由 storage 事件追上
  if (isLeader()) {
    if (s.running || s.alerting) startKeepAlive()
    else stopKeepAlive()
  }
  if (s.running && s.endsAt && now >= s.endsAt) {
    if (isLeader()) finishPhase(s, now)
    return
  }
  if (isLeader() && s.running && s.phase === 'focus' && settings.earlyRemind
    && !s.earlyFired && s.endsAt && s.endsAt - now <= EARLY_MS && s.endsAt - now > 0) {
    commit({ ...s, earlyFired: true })
    playChime('early')
    if (settings.notify) showEarlyReminder('还有 1 分钟', '本轮专注即将结束，收个尾吧')
  }
  // leader 被浏览器冻结、其它标签接管 / 用户刚打开新标签页：未响过的到点提醒在这里补
  if (isLeader() && state.alerting && state.alertId && firedId !== state.alertId) fireAlertFor(state)
}

let tickTimer = 0
let beatTimer = 0

export function ensureEngine() {
  if (started) return
  started = true
  try {
    if ('BroadcastChannel' in window) {
      channel = new BroadcastChannel(CHANNEL)
      channel.onmessage = onMessage
      post({ type: 'hello', id: CLIENT_ID, hidden: document.hidden })
    }
  } catch { /* 隐私模式禁用通道时退回 storage 事件 */ }
  window.addEventListener('storage', e => {
    if (!e.key || e.key === STATE_KEY) readRemote()
    if (!e.key || e.key === SETTINGS_KEY) reloadSettings()
    if (!e.key || e.key === TASK_KEY) reloadTask()
  })
  document.addEventListener('visibilitychange', () => {
    tick()
    if (!document.hidden) onVisibleAgain()
  })
  window.addEventListener('focus', tick)
  window.addEventListener('pageshow', tick)
  tickTimer = window.setInterval(tick, 1000)
  beatTimer = window.setInterval(heartbeat, HEARTBEAT_MS)
  heartbeat()
}

/** 仅在调试 / 页面销毁时用；常驻标签页里的引擎不应被组件卸载带走 */
export function destroyEngine() {
  window.clearInterval(tickTimer); window.clearInterval(beatTimer)
  try { channel?.close() } catch { /* 已关闭 */ }
  channel = null; started = false
}

/* ---------- 操作 ---------- */

export function startTimer() {
  primeAudio()
  if (state.alerting) ackAlert()
  const s = state
  if (s.running) return
  const ms = s.remainingMs > 0 ? s.remainingMs : durationOf(s.phase)
  commit({
    ...s, running: true, endsAt: Date.now() + ms, remainingMs: ms,
    totalMs: s.totalMs || ms,
    startedAt: s.startedAt ?? (s.phase === 'focus' ? Date.now() : null),
    earlyFired: false,
  })
  startKeepAlive()
}

export function pauseTimer() {
  const s = state
  if (!s.running) return
  stopKeepAlive()
  commit({ ...s, running: false, endsAt: null, remainingMs: remainingOf(s) })
}

export function toggleTimer() { state.running ? pauseTimer() : startTimer() }

export function resetTimer() {
  stopAlerting(); stopKeepAlive(); firedId = ''
  commit({
    ...state, running: false, endsAt: null, remainingMs: durationOf(state.phase),
    totalMs: durationOf(state.phase),
    alerting: false, alertId: '', alertKind: '', alertTitle: '', alertBody: '',
    startedAt: null, earlyFired: false,
  })
}

/** 手动跳过：不记番茄、不响铃，轮次按阶段规则照常推进 */
export function skipPhase() {
  stopAlerting(); stopKeepAlive(); firedId = ''
  const next = advance(state)
  commit({
    ...state, ...next, running: false, endsAt: null, remainingMs: durationOf(next.phase),
    totalMs: durationOf(next.phase),
    alerting: false, alertId: '', alertKind: '', alertTitle: '', alertBody: '',
    startedAt: null, earlyFired: false,
  })
}

export function switchPhase(phase: Phase) {
  if (phase === state.phase) return
  stopAlerting(); stopKeepAlive(); firedId = ''
  commit({
    ...state, phase, longBreak: phase === 'long', running: false, endsAt: null,
    remainingMs: durationOf(phase), totalMs: durationOf(phase),
    alerting: false, alertId: '', alertKind: '',
    alertTitle: '', alertBody: '', startedAt: null, earlyFired: false,
  })
}

export function ackAlert() {
  if (!state.alerting) return
  stopAlerting()
  if (!state.running) stopKeepAlive()
  commit({ ...state, alerting: false, alertId: '', alertKind: '', alertTitle: '', alertBody: '' })
}

export function setSettings(next: Settings) {
  const before = settings
  settings = cleanSettings(next)
  safeStorage.set(SETTINGS_KEY, JSON.stringify(settings))
  emit()
  post({ type: 'settings' })
  // 段还没开始、剩余时间仍是旧默认值时，跟着新时长一起变；已经跑过的时间不偷改
  const s = state
  if (!s.running && !s.alerting && Math.abs(s.remainingMs - durationOf(s.phase, before)) < 1000) {
    commit({ ...s, remainingMs: durationOf(s.phase), totalMs: durationOf(s.phase) })
  }
}

export function setCurrentTask(next: CurrentTask) {
  task = cleanTask(next)
  safeStorage.set(TASK_KEY, JSON.stringify(task))
  emit()
  post({ type: 'task' })
}
