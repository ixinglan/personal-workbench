import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { SideCard } from '../components'

interface Upcoming { id: string; title: string; due_date: string; priority: string | null; item_scope?: string }

interface Overview {
  week_done: number; today: string; overdue: number; today_done: number
  today_due: number; running_tasks: number
  last_deploy: { title: string; executed_at: string } | null
  upcoming: Upcoming[]
  todos: { open: number; week_done: number; today_due: number }
  tasks: { total: number; running: number; done: number }
  ideas: { total: number; done: number }
  notes: { total: number; done: number }
  deployments: { total: number; week: number }
  mindmaps: { total: number }
  servers: { total: number }
  sites: { total: number }
  reports: { total: number; today: number }
  files: { total: number; vault: number }
  trend: Record<string, number>
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六']

/** 页面不接收导航 props，沿用项目的自定义事件范式把工具 id（及目标归属）交给 Shell */
const goto = (id?: string, scope?: string) => {
  if (!id) return
  window.dispatchEvent(new CustomEvent('wb-goto-tab', {
    detail: scope ? { id, scope } : id,
  }))
}

function localISO() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 与后端同基准的纯日期差，避免浏览器 / 服务器时区不同差一天 */
function dayDiff(day: string, base: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{4}-\d{2}-\d{2}$/.test(base)) return null
  const [y1, m1, d1] = day.split('-').map(Number)
  const [y2, m2, d2] = base.split('-').map(Number)
  return Math.round((Date.UTC(y1, m1 - 1, d1) - Date.UTC(y2, m2 - 1, d2)) / 86400000)
}

/** 近 7 日节奏：以服务端 today 为基准生成日期，柱顶标数值，今天高亮 */
function PulseTrend({ trend, today }: { trend: Record<string, number>; today: string }) {
  const [y, m, d] = today.split('-').map(Number)
  const days = Array.from({ length: 7 }, (_, i) => {
    const dt = new Date(Date.UTC(y, m - 1, d - (6 - i)))
    const key = dt.toISOString().slice(0, 10)
    return { key, label: `${dt.getUTCMonth() + 1}/${dt.getUTCDate()}`, isToday: i === 6, value: trend[key] || 0 }
  })
  const max = Math.max(1, ...days.map(x => x.value))
  return (
    <div className="pulse-trend" role="img" aria-label="近 7 日完成待办趋势">
      {days.map(day => (
        <div className={`pulse-col ${day.isToday ? 'is-today' : ''}`} key={day.key}
          title={`${day.key} · 完成 ${day.value} 件`}>
          <span className="pulse-value">{day.value || ''}</span>
          <span className="pulse-track"><i style={{ height: `${Math.max(3, (day.value / max) * 100)}%` }} /></span>
          <span className="pulse-label">{day.label}</span>
        </div>
      ))}
    </div>
  )
}

/** 工作台总览：驾驶舱 → 焦点清单 → 节奏 → 工具全景，数据全部来自本地 SQLite */
export function Dashboard() {
  const [data, setData] = useState<Overview | null>(null)
  const [tools, setTools] = useState<any[]>([])
  const [failed, setFailed] = useState(false)
  const [motto, setMotto] = useState('')
  const [mottoIndex, setMottoIndex] = useState(0)

  useEffect(() => {
    const load = () => {
      api.overview().then(r => { setData(r); setFailed(false) })
        .catch(() => { setData(null); setFailed(true) })
      api.list('tools', { size: 50 }).then(r => setTools(r.items || [])).catch(() => {})
      // 「管理」里保存座右铭后会派发 wb-refresh，这里跟着刷新
      api.motto().then(r => setMotto(r.value || '')).catch(() => {})
    }
    load()
    // ⌘K 捕获、tab 显隐变更后同步刷新总览数字
    window.addEventListener('wb-refresh', load)
    return () => window.removeEventListener('wb-refresh', load)
  }, [])

  // 每行一句：多句时缓慢轮播；减少动态效果偏好下固定展示第一句
  const mottoLines = motto.split('\n').map(s => s.trim()).filter(Boolean)
  useEffect(() => {
    const count = motto.split('\n').filter(s => s.trim()).length
    const reduceMotion = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (count < 2 || reduceMotion) {
      setMottoIndex(0)
      return
    }
    const timer = window.setInterval(() => setMottoIndex(i => (i + 1) % count), 8000)
    return () => window.clearInterval(timer)
  }, [motto])
  const mottoAt = mottoLines.length ? mottoIndex % mottoLines.length : 0

  const d = data
  // 显示与计算统一用服务端日期，避免两端时区不一致
  const today = d?.today || localISO()
  const [year, month, day] = today.split('-').map(Number)
  const weekday = WEEKDAYS[new Date(year, month - 1, day).getDay()]
  const tabId = (view: string) => tools.find(t => t.view_type === view)?.id

  const headline = !d ? (failed ? '暂时读不到本地数据' : '正在整理今天的工作台…')
    : d.overdue > 0 ? `${d.overdue} 项待办已超期，先清掉它们`
      : d.today_due > 0 ? `今天有 ${d.today_due} 项待办到期`
        : d.running_tasks > 0 ? `${d.running_tasks} 项任务正在推进`
          : '今天很干净，保持节奏'

  const statOf = (view: string): { value?: number; sub: string } => {
    switch (view) {
      case 'table': return { value: d?.servers.total, sub: '台已登记' }
      case 'capsule': return { value: d?.todos.open, sub: `近 7 日完成 ${d?.week_done ?? 0}` }
      case 'list': return { value: d?.ideas.total, sub: `已成文 ${d?.ideas.done ?? 0}` }
      case 'composite': return { value: d?.notes.total, sub: `已整理 ${d?.notes.done ?? 0}` }
      case 'board': return { value: d?.tasks.total, sub: `已完成 ${d?.tasks.done ?? 0}` }
      case 'timeline': return { value: d?.deployments.total, sub: `近 7 日 ${d?.deployments.week ?? 0}` }
      case 'canvas': return { value: d?.mindmaps.total, sub: '张思维导图' }
      case 'vault': return { value: d?.files.vault, sub: `资料库 ${(d?.files.total ?? 0) - (d?.files.vault ?? 0)}` }
      case 'report': return { value: d?.reports?.total, sub: `今日已写 ${d?.reports?.today ?? 0} 篇` }
      case 'sites': return { value: d?.sites?.total, sub: '常用入口' }
      default: return { sub: '' }
    }
  }
  const tiles = tools.filter(t => t.visible && t.view_type !== 'dashboard')
  const maxTile = Math.max(1, ...tiles.map(t => Number(statOf(t.view_type).value) || 0))

  return (
    <div className="layout">
      <div className="main-col">
        {/* 今日驾驶舱 */}
        <section className="dash-cockpit" aria-label="今日概览">
          <div className="cockpit-top">
            <div className="cockpit-date">
              <div className="cockpit-day">{String(day).padStart(2, '0')}</div>
              <div className="cockpit-meta">{year} / {MONTHS[month - 1]} · {weekday}</div>
            </div>
            <div className="cockpit-brief">
              <h2 className="cockpit-headline">{headline}</h2>
              <p className="cockpit-sub">
                {d
                  ? `进行中 ${d.running_tasks} 项 · 今日完成 ${d.today_done} 件 · 近 7 日完成 ${d.week_done} 件`
                  : '数据来自本地 SQLite，操作后立即同步'}
              </p>
              <div className="cockpit-actions">
                <button type="button" className="cockpit-chip is-primary" onClick={() => goto(tabId('capsule'))}>
                  打开待办 <span aria-hidden="true">↗</span>
                </button>
                <button type="button" className="cockpit-chip" onClick={() => goto(tabId('list'))}>
                  记一条灵感 <span aria-hidden="true">↗</span>
                </button>
                <button type="button" className="cockpit-chip" onClick={() => goto(tabId('timeline'))}>
                  看部署记录 <span aria-hidden="true">↗</span>
                </button>
                {failed && <button type="button" className="cockpit-chip"
                  onClick={() => window.dispatchEvent(new Event('wb-refresh'))}>重试</button>}
              </div>
            </div>
          </div>
          <div className="cockpit-motto" aria-label="座右铭">
            <span className="cockpit-motto-quote" aria-hidden="true">“</span>
            <div className="cockpit-motto-main">
              <span className="cockpit-motto-label">MOTTO · 座右铭</span>
              {mottoLines.length ? (
                <p className="cockpit-motto-text" key={`${motto}-${mottoAt}`}>
                  {Array.from(mottoLines[mottoAt]).map((ch, i) => (
                    <span className="cockpit-motto-char" key={i}
                      style={{ '--i': i } as React.CSSProperties}>{ch === ' ' ? '\u00A0' : ch}</span>
                  ))}
                </p>
              ) : (
                <p className="cockpit-motto-text is-empty">在「管理」里写一句今天想记住的话</p>
              )}
            </div>
            {mottoLines.length > 1 && <div className="cockpit-motto-dots" aria-hidden="true">
              {mottoLines.map((_, i) => <i key={i} className={i === mottoAt ? 'is-active' : ''} />)}
            </div>}
          </div>
          <div className="cockpit-metrics">
            <div className="cockpit-metric is-danger"><span>超期待办</span><strong>{d?.overdue ?? '—'}</strong><small>优先处理</small></div>
            <div className="cockpit-metric is-warn"><span>今日到期</span><strong>{d?.today_due ?? '—'}</strong><small>今天完成</small></div>
            <div className="cockpit-metric"><span>进行中任务</span><strong>{d?.running_tasks ?? '—'}</strong><small>推进中</small></div>
            <div className="cockpit-metric is-ok"><span>近 7 日完成</span><strong>{d?.week_done ?? '—'}</strong><small>件待办</small></div>
          </div>
        </section>

        {/* 焦点清单 */}
        <section className="card dash-focus-card">
          <div className="dash-section-head">
            <div><span className="dash-kicker">FOCUS</span><h2>接下来要处理的</h2></div>
            <button type="button" className="btn btn-sm" onClick={() => goto(tabId('capsule'))}>全部待办 →</button>
          </div>
          {d?.upcoming?.length ? (
            <ul className="focus-list">
              {d.upcoming.map(t => {
                const diff = dayDiff(String(t.due_date || '').slice(0, 10), today)
                const state = diff === null ? 'future' : diff < 0 ? 'overdue' : diff === 0 ? 'today' : 'future'
                const badge = diff !== null && diff < 0 ? `超期 ${-diff} 天`
                  : diff === 0 ? '今天到期'
                    : `${Number(String(t.due_date).slice(5, 7))}/${Number(String(t.due_date).slice(8, 10))}`
                return (
                  <li key={t.id} className={`focus-item is-${state}`}>
                    <button type="button" onClick={() => goto(tabId('capsule'), t.item_scope)} title={`打开待办 · ${t.title}`}>
                      <span className="focus-dot" aria-hidden="true" />
                      <span className="focus-title">{t.title}</span>
                      <span className="focus-priority">{t.priority || '中'}</span>
                      <span className="focus-badge">{badge}</span>
                      <span className="focus-arrow" aria-hidden="true">↗</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : <div className="empty">{d ? '没有带截止日的未完成待办' : '正在读取待办…'}</div>}
        </section>

        {/* 近 7 日节奏 */}
        <section className="card dash-pulse-card">
          <div className="dash-section-head">
            <div><span className="dash-kicker">RHYTHM</span><h2>近 7 日节奏</h2></div>
            <span className="dash-section-note">完成待办 · 按服务端日期归档</span>
          </div>
          <div className="pulse-body">
            <div className="pulse-figure">
              <strong>{d?.week_done ?? '—'}</strong>
              <span>件完成</span>
              <small>日均 {d ? (d.week_done / 7).toFixed(1) : '—'}</small>
            </div>
            <PulseTrend trend={d?.trend || {}} today={today} />
          </div>
        </section>

        {/* 工具全景 */}
        <section className="card dash-atlas-card">
          <div className="dash-section-head">
            <div><span className="dash-kicker">ATLAS</span><h2>各工具数据总览</h2></div>
            <span className="dash-section-note">点击磁贴直接进入工具</span>
          </div>
          <div className="atlas-grid">
            {tiles.map((t, i) => {
              const stat = statOf(t.view_type)
              const ratio = Math.round(((Number(stat.value) || 0) / maxTile) * 100)
              return (
                <button type="button" key={t.id} className="atlas-tile"
                  onClick={() => goto(t.id)} title={`打开 ${t.display_name || t.name}`}>
                  <span className="atlas-index">{String(i + 1).padStart(2, '0')}</span>
                  <span className="atlas-name">{t.display_name || t.name}</span>
                  <strong className="atlas-value">{stat.value ?? '—'}</strong>
                  <span className="atlas-sub">{stat.sub}</span>
                  <span className="atlas-bar"><i style={{ width: `${ratio}%` }} /></span>
                  <span className="atlas-arrow" aria-hidden="true">↗</span>
                </button>
              )
            })}
          </div>
        </section>
      </div>

      <div className="side">
        <div className="card dash-side-card">
          <div className="metric-label" style={{ marginBottom: 10 }}>工作台状态</div>
          <div className="dash-status"><span>数据</span><strong>本地 SQLite</strong></div>
          <div className="dash-status"><span>访问</span><strong>口令保护</strong></div>
          <div className="dash-status"><span>版本</span><strong>v1.0</strong></div>
        </div>
        <SideCard label="工具数" value={tools.length ? tools.filter(t => t.visible).length : '—'} hint="可在管理中显隐" />
        <div className="card dash-side-card">
          <div className="metric-label" style={{ marginBottom: 10 }}>最近部署</div>
          <strong className="dash-deploy-title">{d?.last_deploy?.title || '暂无记录'}</strong>
          <div className="paste-hint">{d?.last_deploy?.executed_at || '—'}</div>
          <button type="button" className="btn btn-sm" style={{ marginTop: 10 }}
            onClick={() => goto(tabId('timeline'))}>查看部署记录 →</button>
        </div>
        <div className="card dash-side-card">
          <div className="metric-label" style={{ marginBottom: 8 }}>效率提示</div>
          <div className="paste-hint" style={{ lineHeight: 2 }}>
            ⌘/Ctrl K 随手捕获灵感或待办 · ⌘1–9 快速切页<br />
            多行内容框按 Tab 缩进，Shift+Tab 移出焦点。
          </div>
        </div>
      </div>
    </div>
  )
}
