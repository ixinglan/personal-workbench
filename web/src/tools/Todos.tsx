import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, Pager, Subtabs, SideCard, PasteTextarea, contentSummary, DetailModal, MoreMenu, toast, Select, DateField, usePagination, useSaving, usePersistedState, persistedValue } from '../components'

const EMPTY = { title: '', description: '', priority: '中', due_date: '', scope: 'personal', status: 'todo' }
const PRIORITY_OPTS = [{ value: '高', label: '高' }, { value: '中', label: '中' }, { value: '低', label: '低' }]

/** 截止日与服务端「今天」相差的天数：<0 超期、0 今天、>0 未来；空/非法日期返回 null。 */
function dayDiff(due: string, today: string): number | null {
  const day = String(due || '').slice(0, 10)
  const base = String(today || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{4}-\d{2}-\d{2}$/.test(base)) return null
  const [y1, m1, d1] = day.split('-').map(Number)
  const [y2, m2, d2] = base.split('-').map(Number)
  // 用 UTC 纯日期相减：排序与提醒共用服务端基准，浏览器时区不同也不会差一天
  return Math.round((Date.UTC(y1, m1 - 1, d1) - Date.UTC(y2, m2 - 1, d2)) / 86400000)
}

export function Todos() {
  const [scope, setScope] = usePersistedState('wb.ui.v1.todos.scope', 'personal', persistedValue.oneOf('personal', 'work'))
  const [view, setView] = useState<any>({
    items: [], total: 0, today: '', counts: { open: 0, recent: 0, history: 0 },
  })
  const [revision, setRevision] = useState(0)
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  const [confirmComplete, setConfirmComplete] = useState<any>(null)
  const [tab, setTab] = usePersistedState<'open' | 'recent' | 'history'>('wb.ui.v1.todos.tab', 'open', persistedValue.oneOf('open', 'recent', 'history'))
  const [q, setQ] = usePersistedState('wb.ui.v1.todos.q', '', persistedValue.text())
  const [detail, setDetail] = useState<any>(null)
  // 首次数据返回前不渲染空状态，避免切页瞬间闪一下「没有待处理事项」
  const [loaded, setLoaded] = useState(false)

  const { page, pageSize, slice, pagerProps } = usePagination(
    view.total, `wb.ui.v1.todos.${scope}.${tab}`, [q])
  // 待办按 7 日窗口分桶，桶的划分、排序与分页都在服务端完成，前端只渲染当前页
  useEffect(() => {
    let alive = true
    const timer = window.setTimeout(() => {
      api.todosView(scope, { tab, q, page, size: pageSize }).then(r => {
        if (!alive) return
        setView(r); setLoaded(true)
      }).catch((e: any) => {
        if (alive) { setLoaded(true); toast(e.message || '待办加载失败', 'error') }
      })
    }, q ? 180 : 0)
    return () => { alive = false; window.clearTimeout(timer) }
  }, [scope, tab, q, page, pageSize, revision])
  useEffect(() => {
    const h = () => setRevision(v => v + 1)
    window.addEventListener('wb-refresh', h)
    return () => window.removeEventListener('wb-refresh', h)
  }, [])
  const reload = useCallback(() => setRevision(v => v + 1), [])
  // 总览焦点清单跳转带归属：兼容「目标页刚挂载」与「目标页已挂载」两种情况
  useEffect(() => {
    const apply = (s: string) => {
      if (s !== 'personal' && s !== 'work') return
      setScope(s)
      try { sessionStorage.removeItem('wb.goto.scope') } catch { /* noop */ }
    }
    let pending = ''
    try { pending = sessionStorage.getItem('wb.goto.scope') || '' } catch { /* noop */ }
    if (pending) apply(pending)
    const h = (e: Event) => apply((e as CustomEvent<string>).detail)
    window.addEventListener('wb-set-scope', h)
    return () => window.removeEventListener('wb-set-scope', h)
  }, [setScope])

  const { saving, run } = useSaving()
  const save = () => run(async () => {
    if (!edit.title?.trim()) { toast('事项不能为空'); return }
    try {
      if (edit.id) await api.update('todos', edit.id, edit)
      else await api.create('todos', edit)
      setEdit(null); reload(); toast('已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })


  const doComplete = async (it: any) => {
    await api.patch(`todos/${it.id}/complete`, { status: it.status === 'done' ? 'todo' : 'done' })
    reload(); toast(it.status === 'done' ? '已恢复' : '已完成')
  }

  const tabs = useMemo(() => [
    { key: 'open', label: '进行中', n: view.counts.open },
    { key: 'recent', label: '近7天完成', n: view.counts.recent },
    { key: 'history', label: '历史', n: view.counts.history },
  ] as const, [view.counts.open, view.counts.recent, view.counts.history])

  const pageRows: any[] = slice<any>(view.items)

  const renderList = () => {
    if (!loaded) return null
    if (pageRows.length === 0) return <div className="empty">{tab === 'open' ? '没有待处理事项' : tab === 'recent' ? '本周尚无完成项' : '暂无历史完成项'}</div>
    return <div className="scroll-list data-rows" key={page}>{pageRows.map(it => {
      const diff = tab === 'open' ? dayDiff(it.due_date || '', view.today || '') : null
      const overdue = diff !== null && diff < 0
      const dueToday = diff === 0
      const desc = contentSummary(it.description)
      return (
        <div key={it.id} className={`data-row ${overdue ? 'is-overdue' : dueToday ? 'due-soon' : ''} ${tab !== 'open' ? 'is-done' : ''}`}>
          {tab === 'open' && <button className="btn btn-sm" onClick={() => setConfirmComplete(it)}>完成</button>}
          <div className="data-row-text" title={desc ? `${it.title} · ${desc}` : it.title}>
            <strong>{it.title}</strong>
            {desc && <><span className="data-row-sep">·</span><span className="data-row-sub">{desc}</span></>}
          </div>
          <div className="data-row-meta">
            {/* 放在右侧 meta：不受标题省略号与窄屏隐藏日期影响，窄屏也能看到超期 */}
            {overdue && <span className="overdue-badge">超期 {Math.abs(diff!)} 天</span>}
            {tab === 'open' && <span className="chip">{it.priority}</span>}
            {tab === 'open' && it.due_date && <span className={`mono data-row-date ${overdue ? 'overdue-date' : dueToday ? 'due-badge' : ''}`}>{String(it.due_date).slice(0, 10)}</span>}
            {tab !== 'open' && <span className="mono data-row-date">{it.completed_at?.slice(0, 10) || '—'}</span>}
          </div>
          <div className="data-row-actions">
            <button className="btn btn-sm" onClick={() => setDetail(it)}>查看详情</button>
            <MoreMenu label={`「${it.title}」更多操作`} items={[
              { label: '编辑', onClick: () => setEdit({ ...it }) },
              ...(tab !== 'open' ? [{ label: '恢复为待办', onClick: () => { void doComplete(it) } }] : []),
              { label: '删除', danger: true, onClick: () => setConfirm(it) },
            ]} />
          </div>
        </div>
      )
    })}</div>
  }

  return (
    <div className="layout">
      <div className="main-col">
        <Subtabs items={[{ key: 'personal', label: '个人' }, { key: 'work', label: '工作' }]} value={scope} onChange={setScope} />
        <div className="toolbar">
          <input className="input" placeholder="搜索待办" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className="btn btn-primary" aria-label="新建待办" title="新建待办" onClick={() => setEdit({ ...EMPTY, scope })}>＋ 新建</button>
        </div>

        <div className="seg-tabs" style={{ marginBottom: 12 }}>
          {tabs.map(t => (
            <button key={t.key} className={`seg-tab ${tab === t.key ? 'active' : ''}`} onClick={() => setTab(t.key)}>
              {t.label}<span className="cnt">{t.n}</span>
            </button>
          ))}
        </div>

        {renderList()}
        {loaded && <Pager {...pagerProps} />}
      </div>
      <div className="side">
        <SideCard label="进行中" value={view.counts.open} hint={scope === 'personal' ? '个人' : '工作'} />
        <SideCard label="近 7 日完成" value={view.counts.recent} hint="紧凑行展示" />
      </div>

      {edit && <Modal title={edit.id ? '编辑待办' : '新增待办'} onClose={() => setEdit(null)}>
        <Field label="事项"><input className="input" value={edit.title || ''} onChange={e => setEdit({ ...edit, title: e.target.value })} /></Field>
        <div className="form-grid">
          <Field label="优先级"><Select value={edit.priority || '中'} options={PRIORITY_OPTS} onChange={v => setEdit({ ...edit, priority: v })} /></Field>
          <Field label="截止日"><DateField value={edit.due_date || ''} onChange={v => setEdit({ ...edit, due_date: v })} placeholder="选择日期" /></Field>
        </div>
        <Field label="描述 / 附图"><PasteTextarea value={edit.description || ''} onChange={v => setEdit({ ...edit, description: v })} rows={6} /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button></div>
      </Modal>}

      {detail && <DetailModal title={detail.title || '待办详情'} onClose={() => setDetail(null)}
        meta={[
          { label: '优先级', value: detail.priority || '—' },
          { label: '截止日', value: detail.due_date || '—' },
          { label: '完成时间', value: detail.completed_at || '—' },
        ]}
        content={detail.description} empty="无描述"
        actions={<>
          <button className="btn" onClick={() => { setEdit({ ...detail }); setDetail(null) }}>编辑</button>
          {detail.status === 'done' && <button className="btn btn-primary" onClick={() => { void doComplete(detail); setDetail(null) }}>恢复为待办</button>}
        </>} />}

      {confirmComplete && <Confirm text={`确认完成待办「${confirmComplete.title}」？`} confirmText="确认完成" onCancel={() => setConfirmComplete(null)} onConfirm={async () => { await doComplete(confirmComplete); setConfirmComplete(null) }} />}
      {confirm && <Confirm text={`删除待办「${confirm.title}」？删除后不可恢复。`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('todos', confirm.id); setConfirm(null); reload(); toast('已删除') }} />}
    </div>
  )
}
