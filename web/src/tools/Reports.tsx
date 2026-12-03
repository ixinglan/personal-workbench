import React, { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, PasteTextarea, RichText, contentSummary, DetailModal, MoreMenu, toast, Subtabs, usePersistedState, persistedValue, YearMonthPicker } from '../components'

const WEEK_CN = ['日', '一', '二', '三', '四', '五', '六']

function todayStr(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function fmtDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 计算某天所在周的周一（周报起点） */
function mondayOf(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00')
  const day = d.getDay() || 7
  d.setDate(d.getDate() - day + 1)
  return fmtDate(d)
}

export function Reports() {
  const [tab, setTab] = usePersistedState<'daily' | 'weekly'>('wb.ui.v1.reports.tab', 'daily', persistedValue.oneOf('daily', 'weekly'))
  return (
    <>
      <Subtabs items={[{ key: 'daily', label: '日报' }, { key: 'weekly', label: '周报' }]} value={tab} onChange={v => setTab(v as any)} />
      {tab === 'daily' ? <DailyReports /> : <WeeklyReports />}
    </>
  )
}

function DailyReports() {
  const [reports, setReports] = useState<any[]>([])
  const [selected, setSelected] = useState<string>(todayStr())
  const [content, setContent] = useState('')
  const [editOpen, setEditOpen] = useState(false)
  const [confirmDel, setConfirmDel] = useState<any>(null)
  const [busy, setBusy] = useState(false)
  // 首次数据返回前不渲染「还没有记录」，避免切页瞬间闪一下空状态
  const [loaded, setLoaded] = useState(false)

  // 当前选中月份；calPicker 是迷你日历的「年月直选」视图，days 为原本的月历
  const [ym, setYm] = useState(() => todayStr().slice(0, 7))
  const [calPicker, setCalPicker] = useState<'days' | 'months' | 'years'>('days')
  const [calYear, calMonth] = ym.split('-').map(Number)
  const setYmFrom = (y: number, m: number) => setYm(`${y}-${String(m).padStart(2, '0')}`)

  const load = () => api.dailyReports().then(setReports).finally(() => setLoaded(true))
  useEffect(() => { load() }, [])

  const reportByDate = useMemo(() => {
    const m: Record<string, any> = {}
    reports.forEach(r => { m[r.work_date] = r })
    return m
  }, [reports])

  // 选中某天时加载其内容
  const cur = reportByDate[selected]

  // 近 7 日（含今天，时间倒序）
  const recent = useMemo(() => {
    const list: string[] = []
    for (let i = 0; i < 7; i++) {
      const d = new Date()
      d.setDate(d.getDate() - i)
      list.push(fmtDate(d))
    }
    return list.map(d => ({ date: d, report: reportByDate[d] }))
  }, [reportByDate])

  // 日历格
  const cells = useMemo(() => {
    const [y, m] = ym.split('-').map(Number)
    const first = new Date(y, m - 1, 1)
    const startWeek = first.getDay()
    const daysInMonth = new Date(y, m, 0).getDate()
    const arr: { date: string; day: number; other: boolean }[] = []
    for (let i = 0; i < startWeek; i++) arr.push({ date: '', day: 0, other: true })
    for (let d = 1; d <= daysInMonth; d++) arr.push({ date: fmtDate(new Date(y, m - 1, d)), day: d, other: false })
    while (arr.length % 7 !== 0) arr.push({ date: '', day: 0, other: true })
    return arr
  }, [ym])

  const openEdit = (date?: string) => {
    const d = date || selected
    setSelected(d)
    setContent(reportByDate[d]?.content || '')
    setEditOpen(true)
  }

  const save = async () => {
    setBusy(true)
    try {
      await api.saveDailyReport(selected, content)
      await load(); setEditOpen(false); toast('已保存当日工作')
    } catch (e: any) { toast(e.message, 'error') }
    finally { setBusy(false) }
  }

  const del = async () => {
    if (!confirmDel) return
    await api.remove('work_reports', confirmDel.id); setConfirmDel(null); await load(); toast('已删除')
  }

  const moveMonth = (delta: number) => {
    const [y, m] = ym.split('-').map(Number)
    const d = new Date(y, m - 1 + delta, 1)
    setYm(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`)
  }

  const shiftDay = (delta: number) => {
    const d = new Date(selected + 'T00:00:00')
    d.setDate(d.getDate() + delta)
    const next = fmtDate(d)
    setSelected(next); setYm(next.slice(0, 7))
  }

  return (
    <>
      <div className="daily-layout">
        <div className="daily-main">
          <div className="card report-main-card">
            <div className="report-day-head">
              <div className="report-day-title">
                <div className="report-day-line">
                  <strong className="mono report-day-date">{selected}</strong>
                  {isToday(selected) && <span className="chip active">今天</span>}
                </div>
              </div>
              <div className="report-day-actions">
                <button className="icon-btn" title="前一天" aria-label="前一天" onClick={() => shiftDay(-1)}>‹</button>
                <button className="icon-btn" title="后一天" aria-label="后一天" onClick={() => shiftDay(1)}>›</button>
                <button className="btn btn-sm btn-primary" onClick={() => openEdit()}>{cur ? '编辑' : '填写'}</button>
                {cur && <button className="btn btn-sm btn-danger" onClick={() => setConfirmDel(cur)}>删除</button>}
              </div>
            </div>
            {!loaded ? null : cur ? <div className="report-day-body"><RichText value={cur.content || '（无内容）'} /></div>
              : <div className="paste-hint" style={{ marginTop: 14 }}>这一天还没有记录</div>}
          </div>

          <div className="card">
            <div className="metric-label" style={{ marginBottom: 8 }}>近一周记录</div>
            {!loaded ? null : recent.every(r => !r.report) ? <div className="paste-hint">近一周暂无记录</div> : (
              <div>
                {recent.map(r => (
                  <div key={r.date} className="report-row" onClick={() => { setSelected(r.date); setYm(r.date.slice(0, 7)) }} style={{ cursor: 'pointer' }}>
                    <span className="mono report-date">{r.date}</span>
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: r.report ? 'var(--color-text)' : 'var(--color-muted)' }}>
                      {r.report ? (contentSummary(r.report.content) || '（无内容）') : '—'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <aside className="side daily-side" aria-label="日期导航">
          <div className="card mini-cal">
            {calPicker === 'days' ? <>
              <div className="mini-cal-head">
                <button className="icon-btn" title="上个月" aria-label="上个月" onClick={() => moveMonth(-1)}>‹</button>
                <div className="mini-cal-pickers">
                  <button type="button" className="mini-cal-pick" title="选择年份" aria-label="选择年份"
                    onClick={() => setCalPicker('years')}>{calYear} 年<span aria-hidden="true">▾</span></button>
                  <button type="button" className="mini-cal-pick" title="选择月份" aria-label="选择月份"
                    onClick={() => setCalPicker('months')}>{calMonth} 月<span aria-hidden="true">▾</span></button>
                </div>
                <button className="icon-btn" title="下个月" aria-label="下个月" onClick={() => moveMonth(1)}>›</button>
              </div>
              <div className="cal-grid">
                {WEEK_CN.map(w => <div key={w} className="cal-head">{w}</div>)}
                {cells.map((c, i) => {
                  if (c.other) return <div key={`o${i}`} className="cal-cell is-other" />
                  const has = !!reportByDate[c.date]
                  return (
                    <div key={c.date}
                      className={`cal-cell ${c.date === todayStr() ? 'is-today' : ''} ${c.date === selected ? 'is-active' : ''} ${has ? 'is-has' : ''}`}
                      onClick={() => { setSelected(c.date); setYm(c.date.slice(0, 7)) }} title={c.date}>
                      <span>{c.day}</span>
                      {has && <span className="cal-dot" />}
                    </div>
                  )
                })}
              </div>
            </> : <YearMonthPicker compact year={calYear} month={calMonth} initialMode={calPicker}
              onPickYear={y => setYmFrom(y, calMonth)}
              onPickMonth={(y, m) => { setYmFrom(y, m); setCalPicker('days') }}
              onExit={() => setCalPicker('days')} />}
            <div className="mini-cal-foot">
              <button className="btn btn-sm" onClick={() => { setYm(todayStr().slice(0, 7)); setSelected(todayStr()); setCalPicker('days') }}>回到今天</button>
              <span className="mini-cal-legend"><i className="cal-dot" />有记录</span>
            </div>
          </div>
        </aside>
      </div>

      {editOpen && <Modal title={`${selected} 工作日报`} onClose={() => setEditOpen(false)}>
        <Field label="工作内容"><PasteTextarea value={content} onChange={setContent} rows={10} placeholder="今天做了什么…" /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEditOpen(false)}>取消</button><button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? '保存中…' : '保存'}</button></div>
      </Modal>}
      {confirmDel && <Confirm text={`删除 ${confirmDel.work_date} 的工作日报？`} onCancel={() => setConfirmDel(null)} onConfirm={del} />}
    </>
  )
}

function isToday(s: string) { return s === todayStr() }

function WeeklyReports() {
  const [reports, setReports] = useState<any[]>([])
  const [editOpen, setEditOpen] = useState(false)
  const [editId, setEditId] = useState<string | null>(null)
  const [content, setContent] = useState('')
  const [label, setLabel] = useState('')
  const [start, setStart] = useState('')
  const [confirmDel, setConfirmDel] = useState<any>(null)
  const [view, setView] = useState<any>(null)
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)

  const load = () => api.weeklyReports().then(setReports).finally(() => setLoaded(true))
  useEffect(() => { load() }, [])

  const newReport = () => {
    const mon = mondayOf(todayStr())
    const d = new Date(mon + 'T00:00:00')
    const sun = new Date(d); sun.setDate(d.getDate() + 6)
    setEditId(null)
    setStart(mon)
    setLabel(`${mon} ~ ${fmtDate(sun)}`)
    setContent('')
    setEditOpen(true)
  }
  const editReport = (r: any) => {
    setEditId(r.id)
    setStart(r.week_start || '')
    setLabel(r.week_label || r.week_start || '')
    setContent(r.content || '')
    setEditOpen(true)
  }

  const save = async () => {
    setBusy(true)
    try {
      // 编辑已有周报走更新，避免每次保存都新增一条重复记录
      if (editId) await api.update('week_reports', editId, { content, week_label: label, week_start: start })
      else await api.saveWeeklyReport(content, label, start)
      await load(); setEditOpen(false); toast('周报已保存')
    } catch (e: any) { toast(e.message, 'error') }
    finally { setBusy(false) }
  }

  const del = async () => {
    if (!confirmDel) return
    await api.remove('week_reports', confirmDel.id); setConfirmDel(null); await load(); toast('已删除')
  }

  return (
    <>
      <div className="layout layout-full">
        <div className="main-col">
          <div className="toolbar">
            <button className="btn btn-primary" aria-label="新建周报" title="新建周报" onClick={newReport}>＋ 新建</button>
          </div>
          {!loaded ? null : reports.length === 0 ? <div className="empty">还没有周报</div> : (
            <div className="scroll-list data-rows">
              {reports.map(r => {
                const summary = contentSummary(r.content) || '（无内容）'
                return (
                  <div key={r.id} className="data-row">
                    <div className="data-row-text" title={summary}>
                      <strong>{r.week_label || r.week_start || '未命名周'}</strong>
                      <span className="data-row-sep">·</span>
                      <span className="data-row-sub">{summary}</span>
                    </div>
                    <div className="data-row-meta"><span className="mono data-row-date">{r.created_at?.slice(0, 10)}</span></div>
                    <div className="data-row-actions">
                      <button className="btn btn-sm" onClick={() => editReport(r)}>编辑</button>
                      <button className="btn btn-sm" onClick={() => setView(r)}>查看详情</button>
                      <MoreMenu items={[{ label: '删除', danger: true, onClick: () => setConfirmDel(r) }]} />
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {editOpen && <Modal title={editId ? `编辑周报 · ${label || '未命名周'}` : label ? `周报 · ${label}` : '写周报'} onClose={() => setEditOpen(false)}>
        <Field label="周区间"><input className="input" value={label} onChange={e => setLabel(e.target.value)} placeholder="如 2026-11-23 ~ 2026-11-29" /></Field>
        <Field label="周报内容"><PasteTextarea value={content} onChange={setContent} rows={10} placeholder="本周工作总结…" /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEditOpen(false)}>取消</button><button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? '保存中…' : '保存'}</button></div>
      </Modal>}
      {view && <DetailModal title={`周报 · ${view.week_label || view.week_start || '未命名周'}`} onClose={() => setView(null)}
        meta={[
          { label: '周起始', value: view.week_start || '—' },
          { label: '创建', value: view.created_at?.slice(0, 10) || '—' },
        ]}
        content={view.content} empty="（无内容）"
        actions={<button className="btn btn-primary" onClick={() => { editReport(view); setView(null) }}>编辑周报</button>} />}
      {confirmDel && <Confirm text="删除这条周报？" onCancel={() => setConfirmDel(null)} onConfirm={del} />}
    </>
  )
}
