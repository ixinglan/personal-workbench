import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, Subtabs, SideCard, PasteTextarea, RichText, toast } from '../components'

const EMPTY = { title: '', description: '', priority: '中', due_date: '', scope: 'personal', status: 'todo' }

export function Todos() {
  const [scope, setScope] = useState('personal')
  const [view, setView] = useState<any>({ open: [], recent: [], history: [] })
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  const [drawer, setDrawer] = useState(false)
  const [q, setQ] = useState('')

  const load = () => api.todosView(scope).then(setView)
  useEffect(() => { load() }, [scope])
  useEffect(() => { const h = () => load(); window.addEventListener('wb-refresh', h); return () => window.removeEventListener('wb-refresh', h) }, [scope])

  const save = async () => {
    if (!edit.title?.trim()) { toast('事项不能为空'); return }
    try {
      if (edit.id) await api.update('todos', edit.id, edit)
      else await api.create('todos', edit)
      setEdit(null); await load(); toast('已保存')
    } catch (e: any) { toast(e.message) }
  }

  const complete = async (it: any) => {
    await api.patch(`todos/${it.id}/complete`, { status: it.status === 'done' ? 'todo' : 'done' })
    await load(); toast(it.status === 'done' ? '已恢复' : '已完成')
  }

  const filter = (arr: any[]) => arr.filter(i => (i.title || '').toLowerCase().includes(q.toLowerCase()))

  return (
    <div className="layout">
      <div className="main-col">
        <Subtabs items={[{ key: 'personal', label: '个人' }, { key: 'work', label: '工作' }]} value={scope} onChange={setScope} />
        <div className="toolbar">
          <input className="input" placeholder="搜索待办" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className="btn btn-primary" onClick={() => setEdit({ ...EMPTY, scope })}>＋ 新增</button>
        </div>

        <div className="card">
          <div className="metric-label" style={{ marginBottom: 8 }}>进行中 · {filter(view.open).length}</div>
          {filter(view.open).length === 0 ? <div className="paste-hint">没有待处理事项</div> : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {filter(view.open).map(it => <div key={it.id} style={{ padding: '8px 0', borderBottom: '1px solid var(--line)' }}>
                <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                  <button className="btn btn-sm" onClick={() => complete(it)}>完成</button>
                  <span style={{ flex: 1 }}>{it.title}</span>
                  {it.due_date && <span className="mono" style={{ fontSize: 12, color: 'var(--muted)' }}>{it.due_date}</span>}
                  <span className="chip">{it.priority}</span>
                  <button className="btn btn-sm" onClick={() => setEdit({ ...it })}>编辑</button>
                </div>
                {it.description && <div style={{ margin: '6px 0 0 62px', color: 'var(--muted)', fontSize: 14 }}>
                  <RichText value={it.description} clamp />
                </div>}
              </div>)}
            </div>
          )}
        </div>

        <div className="card" style={{ marginTop: 12 }}>
          <div className="metric-label" style={{ marginBottom: 8 }}>近 7 日已完成 · 胶囊带</div>
          <div className="chips">{filter(view.recent).map(it => <span key={it.id} className="chip done" title={it.completed_at}>
            {it.title}
            <button className="btn btn-sm" style={{ marginLeft: 6, border: 'none' }} onClick={() => complete(it)}>↺</button>
          </span>)}{filter(view.recent).length === 0 && <span className="paste-hint">本周尚无完成项</span>}</div>
        </div>

        <div className="drawer">
          <div className="drawer-head" onClick={() => setDrawer(d => !d)}>
            <span className="mono" style={{ color: 'var(--cinnabar)' }}>{drawer ? '▾' : '▸'}</span>
            <span>历史抽屉 · {view.history.length} 条（不自动清理）</span>
          </div>
          {drawer && <div className="drawer-body">
            {filter(view.history).map(it => <div key={it.id} style={{ display: 'flex', gap: 10, padding: '4px 0', fontSize: 12, color: 'var(--muted)' }}>
              <span style={{ flex: 1 }}>{it.title}</span><span className="mono">{it.completed_at?.slice(0, 10)}</span>
              <button className="btn btn-sm btn-danger" onClick={() => setConfirm(it)}>删除</button>
            </div>)}
            {filter(view.history).length === 0 && <div className="paste-hint">暂无历史完成项</div>}
          </div>}
        </div>
      </div>
      <div className="side">
        <SideCard label="进行中" value={view.open.length} hint={scope === 'personal' ? '个人' : '工作'} />
        <SideCard label="近 7 日完成" value={view.recent.length} hint="胶囊带展示" />
        <div className="paste-hint">完成时间超过 7 天自动沉入历史抽屉；历史不自动清理。</div>
      </div>

      {edit && <Modal title={edit.id ? '编辑待办' : '新增待办'} onClose={() => setEdit(null)}>
        <Field label="事项"><input className="input" value={edit.title} onChange={e => setEdit({ ...edit, title: e.target.value })} /></Field>
        <Field label="描述 / 附图"><PasteTextarea value={edit.description || ''} onChange={v => setEdit({ ...edit, description: v })} rows={3} /></Field>
        <div className="form-grid">
          <Field label="优先级"><select className="select" value={edit.priority} onChange={e => setEdit({ ...edit, priority: e.target.value })}><option>高</option><option>中</option><option>低</option></select></Field>
          <Field label="截止日"><input className="input" type="date" value={edit.due_date} onChange={e => setEdit({ ...edit, due_date: e.target.value })} /></Field>
        </div>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" onClick={save}>保存</button></div>
      </Modal>}
      {confirm && <Confirm text={`删除历史事项「${confirm.title}」？删除后不可恢复。`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('todos', confirm.id); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}
