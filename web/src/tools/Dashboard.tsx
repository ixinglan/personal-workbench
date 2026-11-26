import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { SideCard } from '../components'

export function Dashboard() {
  const [data, setData] = useState<any>(null)
  useEffect(() => { api.overview().then(setData).catch(() => setData({})) }, [])

  const cards = [
    { label: '近 7 日完成待办', value: data?.week_done ?? '—', hint: '按完成时间统计' },
    { label: '今日到期', value: data?.today_due ?? '—', hint: '未完成且今日截止' },
    { label: '进行中任务', value: data?.running_tasks ?? '—', hint: '进行中 / 运行中' },
    { label: '最近部署', value: data?.last_deploy?.title ?? '—', hint: data?.last_deploy?.executed_at || '暂无记录' },
  ]

  return (
    <div className="layout">
      <div className="main-col">
        <div className="card">
          <div className="metric-label" style={{ marginBottom: 10 }}>工作台信号</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 12 }}>
            {cards.map(c => <div key={c.label} style={{ background: 'var(--paper)', borderRadius: 8, padding: 14 }}>
              <div className="metric-label">{c.label}</div>
              <div className="metric-value" style={{ fontSize: c.label === '最近部署' ? 16 : 26 }}>{c.value}</div>
              <div className="paste-hint">{c.hint}</div>
            </div>)}
          </div>
        </div>
        <div className="card" style={{ marginTop: 14 }}>
          <div className="metric-label" style={{ marginBottom: 8 }}>快速开始</div>
          <div className="paste-hint" style={{ lineHeight: 2 }}>
            ⌘K 随手捕获灵感或待办 · 右键 tab 改名与排序 · 在管理中控制 tab 显隐<br />
            所有数据保存在本地挂载卷，重打镜像不丢失。
          </div>
        </div>
      </div>
      <div className="side">
        <SideCard label="工作台" value="v1.0" hint="本地部署" />
        <SideCard label="工具数" value="9" hint="可持续扩展" />
      </div>
    </div>
  )
}
