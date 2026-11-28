import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { SideCard } from '../components'

interface Overview {
  week_done: number; today_due: number; running_tasks: number
  last_deploy: { title: string; executed_at: string } | null
  todos: { open: number; week_done: number; today_due: number }
  tasks: { total: number; running: number; done: number }
  ideas: { total: number; done: number }
  notes: { total: number; done: number }
  deployments: { total: number; week: number }
  mindmaps: { total: number }
  servers: { total: number }
  sites: { total: number }
  files: { total: number; vault: number }
  trend: Record<string, number>
}

/** 迷你趋势：近 7 日完成待办的小柱图 */
function MiniTrend({ trend }: { trend: Record<string, number> }) {
  const days: { label: string; key: string }[] = []
  for (let i = 6; i >= 0; i--) {
    const d = new Date()
    d.setDate(d.getDate() - i)
    // 后端按本地时间字符串的前 10 位分组，这里也必须用本地日期，避免 UTC 把 0–8 点算到前一天
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    days.push({ label: `${d.getMonth() + 1}/${d.getDate()}`, key })
  }
  const max = Math.max(1, ...days.map(d => trend[d.key] || 0))
  return (
    <div className="mini-trend">
      {days.map(d => (
        <div key={d.key} className="mini-trend-col" title={`${d.key}：${trend[d.key] || 0} 件`}>
          <div className="mini-trend-bar" style={{ height: `${((trend[d.key] || 0) / max) * 100}%` }} />
          <span className="mini-trend-label">{d.label}</span>
        </div>
      ))}
    </div>
  )
}

function StatBlock({ label, value, sub, accent }: { label: string; value: React.ReactNode; sub?: string; accent?: string }) {
  return (
    <div className="stat-block" style={accent ? { borderTopColor: accent } : undefined}>
      <div className="stat-block-label">{label}</div>
      <div className="stat-block-value">{value}</div>
      {sub && <div className="stat-block-sub">{sub}</div>}
    </div>
  )
}

export function Dashboard() {
  const [data, setData] = useState<Overview | null>(null)
  const [toolCount, setToolCount] = useState<number | null>(null)
  useEffect(() => {
    const load = () => {
      api.overview().then(setData).catch(() => setData(null))
      api.list('tools', { size: 50 })
        .then(r => setToolCount(r.items.filter((t: any) => t.visible).length))
        .catch(() => {})
    }
    load()
    // ⌘K 捕获、tab 显隐变更后同步刷新总览数字
    window.addEventListener('wb-refresh', load)
    return () => window.removeEventListener('wb-refresh', load)
  }, [])

  const d = data
  return (
    <div className="layout">
      <div className="main-col">
        {/* 关键信号 */}
        <div className="card dash-hero">
          <div className="metric-label">今日信号</div>
          <div className="dash-hero-grid">
            <StatBlock label="今日到期" value={d?.today_due ?? '—'} sub="未完成待办" accent="var(--color-warn)" />
            <StatBlock label="进行中任务" value={d?.running_tasks ?? '—'} sub="进行中 / 运行中" accent="var(--color-accent)" />
            <StatBlock label="近 7 日完成" value={d?.week_done ?? '—'} sub="待办" accent="var(--color-ok)" />
            <StatBlock label="最近部署" value={d?.last_deploy?.title ?? '—'} sub={d?.last_deploy?.executed_at || '暂无记录'} accent="var(--color-danger)" />
          </div>
        </div>

        {/* 完成趋势 */}
        <div className="card" style={{ marginTop: 14 }}>
          <div className="metric-label" style={{ marginBottom: 10 }}>近 7 日完成待办趋势</div>
          <MiniTrend trend={d?.trend || {}} />
        </div>

        {/* 各工具数据总览 */}
        <div className="card" style={{ marginTop: 14 }}>
          <div className="metric-label" style={{ marginBottom: 12 }}>各工具数据总览</div>
          <div className="dash-grid">
            <StatBlock label="待办" value={d?.todos.open ?? '—'} sub={`近7日完成 ${d?.todos.week_done ?? 0}`} />
            <StatBlock label="任务" value={d?.tasks.total ?? '—'} sub={`已完成 ${d?.tasks.done ?? 0}`} />
            <StatBlock label="灵感" value={d?.ideas.total ?? '—'} sub={`已成文 ${d?.ideas.done ?? 0}`} />
            <StatBlock label="随记" value={d?.notes.total ?? '—'} sub={`已整理 ${d?.notes.done ?? 0}`} />
            <StatBlock label="部署" value={d?.deployments.total ?? '—'} sub={`近7日 ${d?.deployments.week ?? 0}`} />
            <StatBlock label="脑图" value={d?.mindmaps.total ?? '—'} sub="思维导图" />
            <StatBlock label="服务器" value={d?.servers.total ?? '—'} sub="已登记" />
            <StatBlock label="站点簿" value={d?.sites?.total ?? '—'} sub="常用入口" />
            <StatBlock label="私档文件" value={d?.files.vault ?? '—'} sub={`资料库文件 ${(d?.files.total ?? 0) - (d?.files.vault ?? 0)}`} />
          </div>
        </div>

        {/* 快速开始 */}
        <div className="card" style={{ marginTop: 14 }}>
          <div className="metric-label" style={{ marginBottom: 8 }}>快速开始</div>
          <div className="paste-hint" style={{ lineHeight: 2 }}>
            Ctrl/⌘ K 随手捕获灵感或待办 · 右键 tab 改名与排序 · 在管理中控制 tab 显隐<br />
            所有数据保存在本地挂载卷，重打镜像不丢失。
          </div>
        </div>
      </div>

      <div className="side">
        <SideCard label="工作台" value="v1.0" hint="本地部署" />
        <SideCard label="工具数" value={toolCount ?? '—'} hint="可持续扩展" />
        <SideCard label="累计待办" value={(d?.todos.open ?? 0) + (d?.todos.week_done ?? 0)} hint="进行中 + 近7日完成" />
      </div>
    </div>
  )
}
