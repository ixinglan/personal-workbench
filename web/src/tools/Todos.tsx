import React, { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, Subtabs, SideCard, PasteTextarea, RichText, toast, Select, DateField, useSaving } from '../components'

const EMPTY = { title: '', description: '', priority: '中', due_date: '', scope: 'personal', status: 'todo' }
const PRIORITY_OPTS = [{ value: '高', label: '高' }, { value: '中', label: '中' }, { value: '低', label: '低' }]

function isDueSoon(due: string): boolean {
  if (!due) return false
  const now = new Date()
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const dueDate = new Date(due + 'T00:00:00')
  const diff = (dueDate.getTime() - start.getTime()) / 86400000
  // 逾期（diff < 0）同样需要提醒，比临期更不该被忽略
  return diff <= 1
}

export function Todos() {
  const [scope, setScope] = useState('personal')
  const [view, setView] = useState<any>({ open: [], recent: [], history: [] })
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  const [confirmComplete, setConfirmComplete] = useState<any>(null)
  const [tab, setTab] = useState<'open' | 'recent' | 'history'>('open')
  const [q, setQ] = useState('')
  const [detail, setDetail] = useState<any>(null)
  // 首次数据返回前不渲染空状态，避免切页瞬间闪一下「没有待处理事项」
  const [loaded, setLoaded] = useState(false)

  const load = () => api.todosView(scope).then(setView).finally(() => setLoaded(true))
  useEffect(() => { load() }, [scope])
  useEffect(() => { const h = () => load(); window.addEventListener('wb-refresh', h); return () => window.removeEventListener('wb-refresh', h) }, [scope])

  const { saving, run } = useSaving()
  const save = () => run(async () => {
    if (!edit.title?.trim()) { toast('事项不能为空'); return }
    try {
      if (edit.id) await api.update('todos', edit.id, edit)
      else await api.create('todos', edit)
      setEdit(null); await load(); toast('已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })


  const doComplete = async (it: any) => {
    await api.patch(`todos/${it.id}/complete`, { status: it.status === 'done' ? 'todo' : 'done' })
    await load(); toast(it.status === 'done' ? '已恢复' : '已完成')
  }

  const filter = (arr: any[]) => arr.filter(i => (i.title || '').toLowerCase().includes(q.toLowerCase()))
  const open = filter(view.open)
  const recent = filter(view.recent)
  const history = filter(view.history)

  const tabs = useMemo(() => [
    { key: 'open', label: '进行中', n: open.length },
    { key: 'recent', label: '近7天完成', n: recent.length },
    { key: 'history', label: '历史', n: history.length },
  ] as const, [open.length, recent.length, history.length])

  const renderList = () => {
    if (!loaded) return null
    if (tab === 'open') {
      if (open.length === 0) return <div className="paste-hint">没有待处理事项</div>
      return <div className="scroll-list">{open.map(it => {
        const soon = isDueSoon(it.due_date)
        return (
          <div key={it.id} className={`todo-row ${soon ? 'due-soon' : ''}`}>
            <div className="todo-row-main">
              <button className="btn btn-sm" onClick={() => setConfirmComplete(it)}>完成</button>
              <span className="todo-title">{it.title}</span>
              {it.due_date && <span className={`mono todo-due ${soon ? 'due-badge' : ''}`}>{it.due_date}</span>}
              <span className="chip">{it.priority}</span>
              <button className="btn btn-sm" onClick={() => setEdit({ ...it })}>编辑</button>
            </div>
            {it.description && <div className="todo-desc"><RichText value={it.description} clamp /></div>}
          </div>
        )
      })}</div>
    }
    if (tab === 'recent') {
      if (recent.length === 0) return <div className="paste-hint">本周尚无完成项</div>
      return <div className="scroll-list"><div className="chips">{recent.map(it => (
        <span key={it.id} className="chip done" title={it.completed_at}>{it.title}
          <button className="btn btn-sm" style={{ marginLeft: 6, border: 'none' }} onClick={() => setDetail(it)}>查看</button>
          <button className="btn btn-sm" style={{ marginLeft: 6, border: 'none' }} onClick={() => doComplete(it)}>↺</button>
        </span>
      ))}</div></div>
    }
    // history
    if (history.length === 0) return <div className="paste-hint">暂无历史完成项</div>
    return <div className="scroll-list">{history.map(it => (
      <div key={it.id} className="todo-history-row">
        <span style={{ flex: 1 }}>{it.title}</span>
        <span className="mono">{it.completed_at?.slice(0, 10)}</span>
        <button className="btn btn-sm" onClick={() => setDetail(it)}>查看</button>
        <button className="btn btn-sm" onClick={() => doComplete(it)}>↺ 恢复</button>
        <button className="btn btn-sm btn-danger" onClick={() => setConfirm(it)}>删除</button>
      </div>
    ))}</div>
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

        <div className="card">{renderList()}</div>
      </div>
      <div className="side">
        <SideCard label="进行中" value={view.open.length} hint={scope === 'personal' ? '个人' : '工作'} />
        <SideCard label="近 7 日完成" value={view.recent.length} hint="胶囊带展示" />
        <div className="paste-hint">完成时间超过 7 天自动沉入历史；历史不自动清理。临期（1 天内）事项会高亮提醒。</div>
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

      {detail && <Modal title="待办详情" onClose={() => setDetail(null)}>
        <Field label="事项"><input className="input" value={detail.title || ''} readOnly /></Field>
        <div className="form-grid">
          <Field label="优先级"><input className="input" value={detail.priority || '—'} readOnly /></Field>
          <Field label="截止日"><input className="input" value={detail.due_date || '—'} readOnly /></Field>
        </div>
        <Field label="完成时间"><input className="input" value={detail.completed_at || '—'} readOnly /></Field>
        <Field label="描述 / 附图">
          {detail.description ? <RichText value={detail.description} /> : <div className="paste-hint">无描述</div>}
        </Field>
        <div className="modal-foot">
          <button className="btn" onClick={() => setDetail(null)}>关闭</button>
          <button className="btn btn-primary" onClick={() => { void doComplete(detail); setDetail(null) }}>恢复为待办</button>
        </div>
      </Modal>}

      {confirmComplete && <Confirm text={`确认完成待办「${confirmComplete.title}」？`} confirmText="确认完成" onCancel={() => setConfirmComplete(null)} onConfirm={async () => { await doComplete(confirmComplete); setConfirmComplete(null) }} />}
      {confirm && <Confirm text={`删除历史事项「${confirm.title}」？删除后不可恢复。`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('todos', confirm.id); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}
