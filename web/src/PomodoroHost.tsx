import React, { useEffect, useState } from 'react'
import { api } from './api'
import type { Tool } from './types'
import { getPomodoroTabId, setPomodoroTabId, updateChrome } from './pomodoroAlert'
import {
  ackAlert, durationOf, ensureEngine, formatClock, PHASE_LABEL,
  remainingOf, usePomodoro, usePomodoroSettings,
} from './pomodoroEngine'

/* ------------------------------------------------------------------
   全局番茄钟宿主：挂在 Shell 顶层，切到任何工具页都不卸载。
   负责 ① 引擎保活 ② 标签标题 / favicon 状态 ③ 到点横幅（任意页面可见）。
   ------------------------------------------------------------------ */

export function PomodoroHost() {
  const state = usePomodoro()
  const settings = usePomodoroSettings()
  const [tick, setTick] = useState(0)

  useEffect(() => {
    ensureEngine()
    const t = window.setInterval(() => setTick(v => v + 1), 1000)
    const onVisible = () => setTick(v => v + 1)
    document.addEventListener('visibilitychange', onVisible)
    // 通知点击要跳回番茄钟：工具 id 可能被「工具管理」改过，运行时按 view_type 查
    api.list<Tool>('tools', { size: 50 })
      .then(r => {
        const id = r.items.find(t => t.view_type === 'pomodoro')?.id
        if (id) setPomodoroTabId(id)
      }).catch(() => {})
    return () => { window.clearInterval(t); document.removeEventListener('visibilitychange', onVisible) }
  }, [])

  useEffect(() => {
    // now 只负责触发重渲染；剩余时间按渲染瞬间的真实时钟算，避免多显示一秒
    const remaining = remainingOf(state)
    const total = state.totalMs || durationOf(state.phase, settings)
    updateChrome({
      label: formatClock(remaining), phaseName: PHASE_LABEL[state.phase],
      running: state.running, alerting: state.alerting, phase: state.phase,
      progress: total > 0 ? 1 - remaining / total : 0,
    })
  }, [state, settings, tick])

  if (!state.alerting) return null

  return (
    <div className="pomo-alert-banner" role="alert" aria-live="assertive">
      <span className="pomo-alert-mark" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
          strokeLinecap="round" focusable="false">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5.4l3.4 2" />
        </svg>
      </span>
      <div className="pomo-alert-text">
        <strong>{state.alertTitle || '时间到'}</strong>
        <span>{state.alertBody || '回到番茄钟看看接下来该做什么'}</span>
      </div>
      <div className="pomo-alert-actions">
        <button type="button" className="btn btn-sm" onClick={() =>
          window.dispatchEvent(new CustomEvent('wb-goto-tab', { detail: getPomodoroTabId() }))}>
          打开番茄钟
        </button>
        <button type="button" className="btn btn-sm btn-primary" onClick={ackAlert}>知道了</button>
      </div>
    </div>
  )
}
