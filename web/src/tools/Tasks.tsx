import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, Subtabs, PasteTextarea, RichText, SideCard, toast, Select, DateField } from '../components'

const STATUSES = ['进行中', '运行中', '已完成', '暂停', '搁置', '待确认']
const STATUS_OPTS = STATUSES.map(s => ({ value: s, label: s }))
const PRIORITY_OPTS = [{ value: '高', label: '高' }, { value: '中', label: '中' }, { value: '低', label: '低' }]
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

  /** 进度 100 → 自动已完成 */
  const normProgress = (p: string, status: string) => {
    const n = Math.max(0, Math.min(100, Number(p) || 0))
    if (n >= 100 && status !== '已完成') return { progress: '100', status: '已完成' }
    return { progress: String(n), status }
  }

  const save = async () => {
    if (!edit.title?.trim()) { toast('任务名不能为空'); return }
    try {
      const { progress, status } = normProgress(edit.progress, edit.status)
      const data = { ...edit, progress, status }
      if (edit.id) await api.update('tasks', edit.id, data)
      else await api.create('tasks', data)
      setEdit(null); await load(); toast('已保存')
    } catch (e: any) { toast(e.message) }
  }

  /** 列表内直接改状态 / 进度 */
  const quickUpdate = async (it: any, patch: Record<string, any>) => {
    const merged = { ...it, ...patch }
    const { progress, status } = normProgress(merged.progress, merged.status)
    const final = { status, progress, updated_at: undefined, last_active: status === '已完成' ? new Date().toISOString().slice(0, 19) : it.last_active }
    try {
      await api.update('tasks', it.id, final)
      await load()
      if (patch.progress && Number(patch.progress) >= 100) toast('进度 100% · 已自动标记完成')
    } catch (e: any) { toast(e.message, 'error') }
  }

  const filtered = items.filter(i => i.scope === scope && (!filterStatus || i.status === filterStatus) && (i.title || '').toLowerCase().includes(q.toLowerCase()))
  const byStatus = (s: string) => filtered.filter(i => i.status === s)
  const progressOf = (it: any) => Math.min(100, Number(it.progress) || 0)

  return (
    <div className="layout">
      <div className="main-col">
        <Subtabs items={[{ key: 'personal', label: '个人' }, { key: 'work', label: '工作' }]} value={scope} onChange={setScope} />
        <div className="toolbar">
          <input className="input" placeholder="搜索任务" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <Select value={filterStatus} options={[{ value: '', label: '全部状态' }, ...STATUS_OPTS]} onChange={setFilterStatus} placeholder="全部状态" allowClear />
          <button className="btn btn-primary" onClick={() => setEdit({ ...EMPTY, scope })}>＋ 新增</button>
        </div>
        <div className="chips" style={{ marginBottom: 12 }}>
          {STATUSES.map(s => <span key={s} className={`chip ${filterStatus === s ? 'active' : ''}`} onClick={() => setFilterStatus(f => f === s ? '' : s)}>{s} {byStatus(s).length}</span>)}
        </div>
        {filtered.length === 0 ? <div className="empty">该视图暂无任务</div> : <div className="scroll-list" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(280px,1fr))', gap: 12 }}>
          {filtered.map(it => {
            const p = progressOf(it)
            const isDone = it.status === '已完成'
            return (
              <div key={it.id} className="card" style={{ borderLeft: '3px solid var(--cinnabar)' }}>
                <div style={{ display: 'flex', gap: 8 }}><strong style={{ flex: 1 }}>{it.title}</strong>
                  <Select value={it.status} options={STATUS_OPTS} onChange={v => quickUpdate(it, { status: v })} className="task-status-sel" />
                </div>
                <div style={{ color: 'var(--muted)', fontSize: 14, marginTop: 6 }}><RichText value={it.description || '无描述'} clamp /></div>
                {it.directory && <div className="mono paste-hint" style={{ marginTop: 6 }} title={it.directory}>{it.directory}</div>}
                {it.next_step && <div className="paste-hint" style={{ marginTop: 4 }}>下一步：{it.next_step}</div>}
                {/* 明显进度条 + 直接改进度 */}
                <div className="task-progress-row" style={{ marginTop: 10 }}>
                  <div className="progressbar" title={`进度 ${p}%`}>
                    <div className={`progressbar-fill ${isDone ? 'is-full' : ''}`} style={{ width: `${p}%` }} />
                  </div>
                  <span className="mono" style={{ fontSize: 12 }}>{p}%</span>
                  <input className="input progress-edit" type="number" min="0" max="100" defaultValue={it.progress}
                    title="直接修改进度"
                    onBlur={e => { const v = e.target.value; if (v !== '' && Number(v) !== p) quickUpdate(it, { progress: v }) }}
                    onKeyDown={e => { if (e.key === 'Enter') { const v = (e.target as HTMLInputElement).value; if (v !== '' && Number(v) !== p) quickUpdate(it, { progress: v }) } }} />
                </div>
                <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
                  <button className="btn btn-sm" onClick={() => setEdit({ ...it })}>编辑</button>
                  <button className="btn btn-sm btn-danger" onClick={() => setConfirm(it)}>删除</button>
                  <span className="paste-hint" style={{ marginLeft: 'auto' }}>{it.last_active?.slice(0, 10)}</span>
                </div>
              </div>
            )
          })}
        </div>}
      </div>
      <div className="side">
        <SideCard label="任务总数" value={filtered.length} hint={scope === 'personal' ? '个人' : '工作'} />
        <SideCard label="进行中" value={byStatus('进行中').length + byStatus('运行中').length} hint="含运行中" />
        <SideCard label="已完成" value={byStatus('已完成').length} hint="进度 100 自动完成" />
      </div>

      {edit && <Modal title={edit.id ? '编辑任务' : '新增任务'} onClose={() => setEdit(null)}>
        <Field label="任务名"><input className="input" value={edit.title} onChange={e => setEdit({ ...edit, title: e.target.value })} /></Field>
        <Field label="描述"><PasteTextarea value={edit.description} onChange={v => setEdit({ ...edit, description: v })} rows={4} /></Field>
        <div className="form-grid">
          <Field label="状态"><Select value={edit.status} options={STATUS_OPTS} onChange={v => setEdit({ ...edit, status: v })} /></Field>
          <Field label="归属"><Select value={edit.scope} options={[{ value: 'personal', label: '个人' }, { value: 'work', label: '工作' }]} onChange={v => setEdit({ ...edit, scope: v })} /></Field>
          <Field label="优先级"><Select value={edit.priority} options={PRIORITY_OPTS} onChange={v => setEdit({ ...edit, priority: v })} /></Field>
          <Field label="进度 %"><input className="input" type="number" min="0" max="100" value={edit.progress} onChange={e => setEdit({ ...edit, progress: e.target.value })} /></Field>
        </div>
        <Field label="目录路径"><input className="input mono" value={edit.directory} onChange={e => setEdit({ ...edit, directory: e.target.value })} placeholder="/Users/.../项目目录" /></Field>
        <Field label="下一步"><input className="input" value={edit.next_step} onChange={e => setEdit({ ...edit, next_step: e.target.value })} /></Field>
        <Field label="截止日"><DateField value={edit.due_date || ''} onChange={v => setEdit({ ...edit, due_date: v })} placeholder="选择日期" /></Field>
        <Field label="备注"><PasteTextarea value={edit.note || ''} onChange={v => setEdit({ ...edit, note: v })} rows={3} /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" onClick={save}>保存</button></div>
      </Modal>}
      {confirm && <Confirm text={`删除任务「${confirm.title}」？`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('tasks', confirm.id); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}
