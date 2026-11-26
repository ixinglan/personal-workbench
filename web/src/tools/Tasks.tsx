import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, Subtabs, PasteTextarea, RichText, SideCard, toast } from '../components'

const STATUSES = ['进行中', '运行中', '已完成', '暂停', '搁置', '待确认']
const EMPTY = { title: '', description: '', status: '进行中', scope: 'personal', directory: '', priority: '中', progress: '0', due_date: '', next_step: '', note: '', last_active: '' }

export function Tasks() {
  const [scope, setScope] = useState('personal')
  const [items, setItems] = useState<any[]>([])
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  const [filterStatus, setFilterStatus] = useState('')
  const [q, setQ] = useState('')

  const load = () => api.list('tasks', { size: 500 }).then(r => setItems(r.items))
  useEffect(() => { load() }, [])

  const save = async () => {
    if (!edit.title?.trim()) { toast('任务名不能为空'); return }
    try {
      if (edit.id) await api.update('tasks', edit.id, edit)
      else await api.create('tasks', edit)
      setEdit(null); await load(); toast('已保存')
    } catch (e: any) { toast(e.message) }
  }

  const filtered = items.filter(i => i.scope === scope && (!filterStatus || i.status === filterStatus) && (i.title || '').toLowerCase().includes(q.toLowerCase()))
  const byStatus = (s: string) => filtered.filter(i => i.status === s)

  return (
    <div className="layout">
      <div className="main-col">
        <Subtabs items={[{ key: 'personal', label: '个人' }, { key: 'work', label: '工作' }]} value={scope} onChange={setScope} />
        <div className="toolbar">
          <input className="input" placeholder="搜索任务" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <select className="select" value={filterStatus} onChange={e => setFilterStatus(e.target.value)}>
            <option value="">全部状态</option>{STATUSES.map(s => <option key={s}>{s}</option>)}
          </select>
          <button className="btn btn-primary" onClick={() => setEdit({ ...EMPTY, scope })}>＋ 新增</button>
        </div>
        <div className="chips" style={{ marginBottom: 12 }}>
          {STATUSES.map(s => <span key={s} className={`chip ${filterStatus === s ? 'active' : ''}`} onClick={() => setFilterStatus(f => f === s ? '' : s)}>{s} {byStatus(s).length}</span>)}
        </div>
        {filtered.length === 0 ? <div className="empty">该视图暂无任务</div> : <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(260px,1fr))', gap: 10 }}>
          {filtered.map(it => <div key={it.id} className="card" style={{ borderLeft: '3px solid var(--cinnabar)' }}>
            <div style={{ display: 'flex', gap: 8 }}><strong style={{ flex: 1 }}>{it.title}</strong><span className="chip">{it.status}</span></div>
            <div style={{ color: 'var(--muted)', fontSize: 14, marginTop: 6 }}><RichText value={it.description || '无描述'} clamp /></div>
            {it.directory && <div className="mono paste-hint" style={{ marginTop: 6 }} title={it.directory}>{it.directory}</div>}
            {it.next_step && <div className="paste-hint" style={{ marginTop: 4 }}>下一步：{it.next_step}</div>}
            {it.progress && it.progress !== '0' && <div style={{ marginTop: 8, background: 'var(--paper)', borderRadius: 4, height: 6 }}><div style={{ width: `${Math.min(100, Number(it.progress) || 0)}%`, height: '100%', background: 'var(--cinnabar)', borderRadius: 4 }} /></div>}
            <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
              <button className="btn btn-sm" onClick={() => setEdit({ ...it })}>编辑</button>
              <button className="btn btn-sm btn-danger" onClick={() => setConfirm(it)}>删除</button>
              <span className="paste-hint" style={{ marginLeft: 'auto' }}>{it.last_active?.slice(0, 10)}</span>
            </div>
          </div>)}
        </div>}
      </div>
      <div className="side">
        <SideCard label="任务总数" value={filtered.length} hint={scope === 'personal' ? '个人' : '工作'} />
        <SideCard label="进行中" value={byStatus('进行中').length + byStatus('运行中').length} hint="含运行中" />
      </div>

      {edit && <Modal title={edit.id ? '编辑任务' : '新增任务'} onClose={() => setEdit(null)}>
        <Field label="任务名"><input className="input" value={edit.title} onChange={e => setEdit({ ...edit, title: e.target.value })} /></Field>
        <Field label="描述"><PasteTextarea value={edit.description} onChange={v => setEdit({ ...edit, description: v })} rows={3} /></Field>
        <div className="form-grid">
          <Field label="状态"><select className="select" value={edit.status} onChange={e => setEdit({ ...edit, status: e.target.value })}>{STATUSES.map(s => <option key={s}>{s}</option>)}</select></Field>
          <Field label="归属"><select className="select" value={edit.scope} onChange={e => setEdit({ ...edit, scope: e.target.value })}><option value="personal">个人</option><option value="work">工作</option></select></Field>
          <Field label="优先级"><select className="select" value={edit.priority} onChange={e => setEdit({ ...edit, priority: e.target.value })}><option>高</option><option>中</option><option>低</option></select></Field>
          <Field label="进度 %"><input className="input" type="number" min="0" max="100" value={edit.progress} onChange={e => setEdit({ ...edit, progress: e.target.value })} /></Field>
        </div>
        <Field label="目录路径"><input className="input mono" value={edit.directory} onChange={e => setEdit({ ...edit, directory: e.target.value })} placeholder="/Users/.../项目目录" /></Field>
        <Field label="下一步"><input className="input" value={edit.next_step} onChange={e => setEdit({ ...edit, next_step: e.target.value })} /></Field>
        <Field label="截止日"><input className="input" type="date" value={edit.due_date} onChange={e => setEdit({ ...edit, due_date: e.target.value })} /></Field>
        <Field label="备注"><PasteTextarea value={edit.note || ''} onChange={v => setEdit({ ...edit, note: v })} rows={3} /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" onClick={save}>保存</button></div>
      </Modal>}
      {confirm && <Confirm text={`删除任务「${confirm.title}」？`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('tasks', confirm.id); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}
