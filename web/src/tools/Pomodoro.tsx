import React, { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { Field, Modal, SideCard, toast } from '../components'
import { notificationLevel, primeAudio, requestNotification, testAlert, type NotifyLevel } from '../pomodoroAlert'
import {
  PHASE_HINT, PHASE_LABEL, ackAlert, durationOf, formatClock, localDay,
  remainingOf, resetTimer, setCurrentTask, setSettings, skipPhase, switchPhase,
  toggleTimer, usePomodoro, usePomodoroSettings, usePomodoroTask,
  type Phase, type Settings,
} from '../pomodoroEngine'
import { closePomodoroPip, openPomodoroPip, pipOpen, pipSupported } from '../pomodoroPip'

interface Session { id: string; day: string; minutes: number; task_title: string; completed: string }
interface PomoTask { id: string; title: string; estimate: number; done_pomos: number; done_flag: string }

const PHASES: Phase[] = ['focus', 'short', 'long']
const RING_R = 106
const RING_C = 2 * Math.PI * RING_R

/** 设置弹窗里的开关：不用原生 checkbox，和自绘下拉 / 分段控件同一套手感 */
function PomoSwitch({ checked, onChange, label, hint }: {
  checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string
}) {
  return <button type="button" role="switch" aria-checked={checked}
    className={`pomo-switch ${checked ? 'is-on' : ''}`} onClick={() => onChange(!checked)}>
    <span className="pomo-switch-track" aria-hidden="true"><i /></span>
    <span className="pomo-switch-text"><strong>{label}</strong>{hint && <small>{hint}</small>}</span>
  </button>
}

function SettingsModal({ settings, onClose, notify, onNotify }: {
  settings: Settings; onClose: () => void; notify: NotifyLevel; onNotify: (v: NotifyLevel) => void
}) {
  const [draft, setDraft] = useState<Settings>(settings)
  const num = (key: keyof Settings, v: string) => setDraft(d => ({ ...d, [key]: Number(v) }))
  const flag = (key: keyof Settings, v: boolean) => setDraft(d => ({ ...d, [key]: v }))

  const allowNotify = async () => {
    const level = await requestNotification()
    onNotify(level)
    if (level === 'granted') toast('桌面通知已开启')
    else if (level === 'denied') toast('通知被浏览器拒绝，请在站点设置里允许', 'error')
    else toast('暂未获得通知权限', 'error')
  }

  return <Modal title="番茄钟设置" onClose={onClose} className="pomo-settings-modal">
    <div className="pomo-settings-grid">
      <Field label="专注（分钟）"><input className="input" type="number" min={1} max={180}
        value={draft.focusMin} onChange={e => num('focusMin', e.target.value)} /></Field>
      <Field label="短休息（分钟）"><input className="input" type="number" min={1} max={60}
        value={draft.shortMin} onChange={e => num('shortMin', e.target.value)} /></Field>
      <Field label="长休息（分钟）"><input className="input" type="number" min={1} max={90}
        value={draft.longMin} onChange={e => num('longMin', e.target.value)} /></Field>
      <Field label="每几轮长休息"><input className="input" type="number" min={2} max={8}
        value={draft.longBreakEvery} onChange={e => num('longBreakEvery', e.target.value)} /></Field>
      <Field label="每日目标（个）"><input className="input" type="number" min={1} max={24}
        value={draft.dailyGoal} onChange={e => num('dailyGoal', e.target.value)} /></Field>
      <Field label="铃声重复次数"><input className="input" type="number" min={1} max={8}
        value={draft.soundRepeat} onChange={e => num('soundRepeat', e.target.value)} /></Field>
    </div>

    <div className="pomo-settings-switches">
      <PomoSwitch checked={draft.autoStartBreaks} onChange={v => flag('autoStartBreaks', v)}
        label="自动开始休息" hint="专注结束后不必回来点开始" />
      <PomoSwitch checked={draft.autoStartFocus} onChange={v => flag('autoStartFocus', v)}
        label="自动开始下一轮专注" hint="休息结束时自动进入下一段" />
      <PomoSwitch checked={draft.sound} onChange={v => flag('sound', v)}
        label="到点响铃" hint="后台标签页里会重复响，直到你确认" />
      <PomoSwitch checked={draft.notify} onChange={v => flag('notify', v)}
        label="桌面通知" hint="切到别的桌面 / 应用时进入通知中心" />
      <PomoSwitch checked={draft.earlyRemind} onChange={v => flag('earlyRemind', v)}
        label="最后 1 分钟提醒" hint="给手头的事留一点收尾时间" />
    </div>

    <div className="pomo-settings-alert">
      <div className="pomo-settings-alert-head">
        <strong>提醒自检</strong>
        <span>{notify === 'granted' ? '通知已授权' : notify === 'denied' ? '通知被拒绝' : '通知未授权'}</span>
      </div>
      <div className="pomo-settings-alert-actions">
        {notify !== 'granted' && <button type="button" className="btn btn-sm" onClick={() => void allowNotify()}
          disabled={notify === 'unsupported'}>允许桌面通知</button>}
        <button type="button" className="btn btn-sm" onClick={() => { primeAudio(); testAlert(draft.sound, draft.notify) }}>试听一次</button>
      </div>
      <p>切到别的页面或其它应用时，铃声、系统通知、标签标题与 favicon 角标会一起提醒；
        计时期间还会用听不见的音频流保持后台标签活跃，避免浏览器冻结漏响。关闭浏览器标签页后计时无法继续，
        macOS「专注模式」可能屏蔽通知横幅，这时请把浏览器加入允许或保留响铃。</p>
    </div>

    <div className="modal-foot">
      <button className="btn" onClick={onClose}>取消</button>
      <button className="btn btn-primary" onClick={() => {
        setSettings(draft); onClose(); toast('设置已保存')
      }}>保存</button>
    </div>
  </Modal>
}

/** 工作台总览：驾驶舱式大表盘 + 阶段分段 + 轮次印章 + 任务清单 + 近 7 日节奏 */
export function Pomodoro() {
  const state = usePomodoro()
  const settings = usePomodoroSettings()
  const currentTask = usePomodoroTask()
  const [, setTick] = useState(0)
  const [sessions, setSessions] = useState<Session[]>([])
  const [tasks, setTasks] = useState<PomoTask[]>([])
  const [title, setTitle] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [pip, setPip] = useState(pipOpen())
  const [notify, setNotify] = useState<NotifyLevel>(notificationLevel())
  const stageRef = useRef<HTMLElement>(null)

  const load = useCallback(() => {
    api.list<Session>('pomodoro_sessions', { size: 200 }).then(r => setSessions(r.items || [])).catch(() => {})
    api.list<PomoTask>('pomodoro_tasks', { hide_done: '1', size: 100 })
      .then(r => setTasks(r.items || [])).catch(() => {})
  }, [])
  useEffect(() => {
    load()
    window.addEventListener('wb-pomo-refresh', load)
    window.addEventListener('wb-refresh', load)
    return () => {
      window.removeEventListener('wb-pomo-refresh', load)
      window.removeEventListener('wb-refresh', load)
    }
  }, [load])
  useEffect(() => {
    const t = window.setInterval(() => setTick(v => v + 1), 1000)
    return () => window.clearInterval(t)
  }, [])
  useEffect(() => {
    const onFs = () => setFullscreen(document.fullscreenElement === stageRef.current)
    const onPip = () => setPip(pipOpen())
    const onVisible = () => {
      setNotify(notificationLevel())
      // 兜底：小窗被系统 / 浏览器直接关掉时，pagehide 事件偶尔会丢
      setPip(pipOpen())
    }
    document.addEventListener('fullscreenchange', onFs)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('wb-pomo-pip', onPip)
    return () => {
      document.removeEventListener('fullscreenchange', onFs)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('wb-pomo-pip', onPip)
    }
  }, [])

  const toggleFullscreen = useCallback(async () => {
    const el = stageRef.current
    if (!el) return
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await el.requestFullscreen()
    } catch { toast('当前浏览器不支持全屏专注', 'error') }
  }, [])

  // 快捷键只在番茄钟页、且焦点不在输入 / 弹窗里时生效
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.keyCode === 229) return
      const t = e.target as HTMLElement
      if (t?.closest?.('input, textarea, select, [contenteditable="true"], .modal, .popover-menu')) return
      const key = e.key.toLowerCase()
      if (e.code === 'Space' || key === ' ') {
        // 焦点在按钮 / 链接上时，空格要交给它自己激活（键盘可达性），不抢来切计时
        if (t?.closest?.('button, a, [role="button"]')) return
        e.preventDefault(); toggleTimer()
      }
      else if (key === 'r') resetTimer()
      else if (key === 's') skipPhase()
      else if (key === 'f') void toggleFullscreen()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggleFullscreen])

  // now 只负责每秒触发重渲染；倒计时按渲染瞬间的真实时钟取，后台节流回来也不会多显示一秒
  const remaining = remainingOf(state)
  const total = state.totalMs || durationOf(state.phase, settings)
  const progress = total > 0 ? Math.max(0, Math.min(1, 1 - remaining / total)) : 0
  const clock = formatClock(remaining)
  const today = localDay()
  const todayRows = sessions.filter(s => s.day === today && s.completed !== '0')
  const todayCount = todayRows.length
  const todayMinutes = todayRows.reduce((sum, s) => sum + Number(s.minutes || 0), 0)
  const doneDots = state.phase === 'focus' ? state.round - 1 : state.round
  const finishAt = state.running && state.endsAt
    ? new Date(state.endsAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    : '—'

  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date()
    d.setDate(d.getDate() - (6 - i))
    const key = localDay(d.getTime())
    return { key, label: `${d.getMonth() + 1}/${d.getDate()}`, isToday: i === 6, count: sessions.filter(s => s.day === key && s.completed !== '0').length }
  })
  const trendMax = Math.max(1, ...days.map(d => d.count))
  const counted = new Set(sessions.filter(s => s.completed !== '0').map(s => s.day))
  let streak = 0
  for (let i = counted.has(today) ? 0 : 1; i < 400; i++) {
    const d = new Date()
    d.setDate(d.getDate() - i)
    if (!counted.has(localDay(d.getTime()))) break
    streak += 1
  }

  const addTask = async () => {
    const name = title.trim()
    if (!name) return
    try {
      await api.create('pomodoro_tasks', { title: name, estimate: 1, done_pomos: 0, done_flag: '0' })
      setTitle(''); load(); toast('已添加')
    } catch (e: any) { toast(e.message, 'error') }
  }
  const patchTask = async (t: PomoTask, patch: Partial<PomoTask>) => {
    try { await api.update('pomodoro_tasks', t.id, patch); load() }
    catch (e: any) { toast(e.message, 'error') }
  }
  const removeTask = async (t: PomoTask) => {
    try {
      await api.remove('pomodoro_tasks', t.id)
      if (currentTask.id === t.id) setCurrentTask({ id: '', title: '', donePomos: 0 })
      load(); toast('已删除')
    } catch (e: any) { toast(e.message, 'error') }
  }
  const chooseTask = (t: PomoTask) => {
    if (currentTask.id === t.id) setCurrentTask({ id: '', title: '', donePomos: 0 })
    else setCurrentTask({ id: t.id, title: t.title, donePomos: Number(t.done_pomos || 0) })
  }

  return <div className="layout pomo-layout">
    <div className="main-col">
      <section ref={stageRef} className={`pomo-stage is-${state.phase}${state.alerting ? ' is-alerting' : ''}${state.running ? ' is-running' : ''}`}
        data-phase={state.phase} aria-label="番茄钟计时器">
        <div className="pomo-stage-top">
          <div className="pomo-phase-tabs" role="tablist" aria-label="计时阶段">
            {PHASES.map(p => <button key={p} type="button" role="tab" aria-selected={state.phase === p}
              className={`pomo-phase-tab ${state.phase === p ? 'active' : ''}`}
              onClick={() => switchPhase(p)}>{PHASE_LABEL[p]}</button>)}
          </div>
          <div className="pomo-stage-tools">
            <button type="button" className="icon-btn" title="提醒设置" aria-label="提醒设置"
              onClick={() => { primeAudio(); setSettingsOpen(true) }}>
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true" focusable="false">
                <circle cx="10" cy="10" r="2.6" /><path d="M10 2v2M10 16v2M2 10h2M16 10h2M4.3 4.3l1.5 1.5M14.2 14.2l1.5 1.5M15.7 4.3l-1.5 1.5M5.8 14.2l-1.5 1.5" />
              </svg>
            </button>
            {pipSupported() && <button type="button" className={`icon-btn ${pip ? 'is-active' : ''}`}
              title={pip ? '关闭悬浮小窗' : '悬浮小窗（始终置顶）'} aria-label={pip ? '关闭悬浮小窗' : '打开悬浮小窗'}
              onClick={() => { if (pip) closePomodoroPip(); else void openPomodoroPip().then(ok => { if (!ok) toast('悬浮小窗打开失败', 'error') }) }}>
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true" focusable="false">
                <rect x="2" y="3" width="16" height="12" rx="1.5" /><rect x="10.5" y="9" width="6" height="5" rx="1" />
              </svg>
            </button>}
            <button type="button" className={`icon-btn ${fullscreen ? 'is-active' : ''}`} title="全屏专注（F）" aria-label="全屏专注"
              onClick={() => void toggleFullscreen()}>
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true" focusable="false">
                <path d="M3 7V3h4M17 7V3h-4M3 13v4h4M17 13v4h-4" />
              </svg>
            </button>
          </div>
        </div>

        <div className="pomo-dial">
          <svg className="pomo-ring" viewBox="0 0 240 240" aria-hidden="true">
            <circle className="pomo-ring-track" cx="120" cy="120" r={RING_R} />
            <circle className="pomo-ring-value" cx="120" cy="120" r={RING_R}
              strokeDasharray={RING_C} strokeDashoffset={RING_C * (1 - progress)} />
          </svg>
          <div className="pomo-dial-center">
            <span className="pomo-dial-label">{PHASE_LABEL[state.phase]} · 第 {state.round} / {settings.longBreakEvery} 轮</span>
            <div className="pomo-clock" role="timer" aria-label={`剩余 ${clock}`}>{clock}</div>
            <span className="pomo-dial-hint">{state.alerting ? '时间到，先确认再继续' : PHASE_HINT[state.phase]}</span>
          </div>
        </div>

        <div className="pomo-rounds" aria-label="本组番茄进度">
          {Array.from({ length: settings.longBreakEvery }, (_, i) => (
            <span key={i} className={`pomo-round-dot ${i < doneDots ? 'is-done' : ''}${i === doneDots && state.phase === 'focus' ? ' is-current' : ''}`} />
          ))}
          <span className="pomo-rounds-note">{state.longBreak ? '下一轮开启新的一组' : `再来 ${Math.max(0, settings.longBreakEvery - state.round)} 轮进入长休息`}</span>
        </div>

        <div className="pomo-controls">
          <button type="button" className="btn btn-primary pomo-main-btn" onClick={state.alerting ? ackAlert : toggleTimer}>
            {state.alerting ? '知道了，继续' : state.running ? '暂停' : state.phase === 'focus' ? '开始专注' : '开始休息'}
          </button>
          <button type="button" className="btn" onClick={resetTimer}>重置</button>
          <button type="button" className="btn" onClick={skipPhase} title="跳过不计入番茄">跳过</button>
        </div>

        <div className="pomo-stage-foot">
          <span className="pomo-foot-item"><i>预计结束</i><b>{finishAt}</b></span>
          <span className="pomo-foot-item"><i>今日目标</i><b>{todayCount} / {settings.dailyGoal}</b></span>
          <span className="pomo-foot-item is-task"><i>当前任务</i><b>{currentTask.title || '未选择'}</b></span>
          <span className="pomo-keys">空格 开始/暂停 · R 重置 · S 跳过 · F 全屏</span>
        </div>
      </section>

      <section className="card pomo-task-card" aria-label="本轮任务">
        <div className="pomo-card-head">
          <h2>这一轮要做什么</h2>
          <span>选一件事，铃响之前只做它</span>
        </div>
        <div className="pomo-task-add">
          <input className="input" value={title} placeholder="添加一件想专注完成的事…"
            onChange={e => setTitle(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void addTask() }} />
          <button type="button" className="btn btn-primary" onClick={() => void addTask()}>＋ 添加</button>
        </div>
        <div className="pomo-task-list">
          {tasks.length === 0 && <div className="empty">还没有任务，先写下一件小事</div>}
          {tasks.map(t => {
            const active = currentTask.id === t.id
            return <div className={`pomo-task-row ${active ? 'is-active' : ''}`} key={t.id}>
              <button type="button" className="pomo-task-pick" aria-pressed={active}
                onClick={() => chooseTask(t)} title={active ? '取消当前任务' : '设为当前任务'}>
                <span className="pomo-task-dot" aria-hidden="true" />
                <span className="pomo-task-title">{t.title}</span>
                {active && <span className="pomo-task-current">当前</span>}
              </button>
              <div className="pomo-task-count" title="已完成 / 预估番茄数">
                <button type="button" className="pomo-step" aria-label="减少预估"
                  onClick={() => void patchTask(t, { estimate: Math.max(0, Number(t.estimate || 0) - 1) })}>−</button>
                <span className="mono">{Number(t.done_pomos || 0)} / {Number(t.estimate || 0)}</span>
                <button type="button" className="pomo-step" aria-label="增加预估"
                  onClick={() => void patchTask(t, { estimate: Number(t.estimate || 0) + 1 })}>＋</button>
              </div>
              <div className="pomo-task-actions">
                <button type="button" className="btn btn-sm" onClick={() => void patchTask(t, { done_flag: '1' })}>完成</button>
                <button type="button" className="btn btn-sm btn-danger" onClick={() => void removeTask(t)}>删除</button>
              </div>
            </div>
          })}
        </div>
      </section>
    </div>

    <div className="side">
      <SideCard label="今日番茄" value={`${todayCount} / ${settings.dailyGoal}`} />
      <SideCard label="今日专注" value={`${todayMinutes} 分钟`} />
      <SideCard label="连续天数" value={`${streak} 天`} />
      <div className="card pomo-trend-card">
        <div className="pomo-card-head"><h2>近 7 日节奏</h2><span>完成的番茄数</span></div>
        <div className="pomo-trend" role="img" aria-label="近 7 日完成番茄数趋势">
          {days.map(d => <div className={`pomo-trend-col ${d.isToday ? 'is-today' : ''}`} key={d.key}
            title={`${d.key} · ${d.count} 个`}>
            <span className="pomo-trend-value">{d.count || ''}</span>
            <span className="pomo-trend-track"><i style={{ height: `${Math.max(3, (d.count / trendMax) * 100)}%` }} /></span>
            <span className="pomo-trend-label">{d.label}</span>
          </div>)}
        </div>
      </div>
      <div className="card pomo-remind-card">
        <div className="pomo-card-head"><h2>到点怎么提醒</h2></div>
        <div className="pomo-remind-row"><span>桌面通知</span><b className={notify === 'granted' ? 'is-ok' : 'is-warn'}>
          {notify === 'granted' ? '已授权' : notify === 'denied' ? '被拒绝' : notify === 'unsupported' ? '浏览器不支持' : '未授权'}</b></div>
        <div className="pomo-remind-row"><span>响铃</span><b className={settings.sound ? 'is-ok' : 'is-warn'}>
          {settings.sound ? `重复 ${settings.soundRepeat} 次` : '已关闭'}</b></div>
        <div className="pomo-remind-row"><span>标签标题 / 角标</span><b className="is-ok">倒计时 + 到点红标</b></div>
        <div className="pomo-remind-row"><span>悬浮小窗</span><b className={pipSupported() ? (pip ? 'is-ok' : '') : 'is-warn'}>
          {pipSupported() ? (pip ? '已打开' : '可打开') : '当前浏览器不支持'}</b></div>
        <p>切到别的标签页、别的桌面或应用时，铃声会重复响、通知进入通知中心，
          标签标题闪烁并显示红色角标；切回浏览器时还会补一次提醒。</p>
        <div className="pomo-remind-actions">
          <button type="button" className="btn btn-sm" onClick={() => { primeAudio(); setSettingsOpen(true) }}>提醒设置</button>
          {notify !== 'granted' && notify !== 'unsupported' &&
            <button type="button" className="btn btn-sm" onClick={() => void requestNotification().then(setNotify)}>授权通知</button>}
        </div>
      </div>
    </div>

    {settingsOpen && <SettingsModal settings={settings} notify={notify} onNotify={setNotify} onClose={() => setSettingsOpen(false)} />}
  </div>
}
