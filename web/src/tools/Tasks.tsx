import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, Subtabs, PasteTextarea, RichText, contentSummary, DetailModal, SideCard, toast, Select, DateField, useSaving, usePersistedState, persistedValue } from '../components'

const STATUSES = ['进行中', '运行中', '已完成', '暂停', '搁置', '待确认']
const STATUS_OPTS = STATUSES.map(s => ({ value: s, label: s }))
const PRIORITY_OPTS = [{ value: '高', label: '高' }, { value: '中', label: '中' }, { value: '低', label: '低' }]
const EMPTY = { title: '', description: '', status: '进行中', scope: 'personal', directory: '', priority: '中', progress: '0', due_date: '', next_step: '', note: '', last_active: '' }

function ProgressInput({ value, onCommit }: { value: any; onCommit: (v: string) => void }) {
  const [draft, setDraft] = useState(String(value ?? 0))
  useEffect(() => { setDraft(String(value ?? 0)) }, [value])
  const commit = (raw: string) => { if (raw !== '' && Number(raw) !== Number(value)) onCommit(raw) }
  return <input className="input progress-edit" type="number" min="0" max="100" value={draft}
    title="直接修改进度" onChange={e => setDraft(e.target.value)}
    onBlur={e => commit(e.currentTarget.value)}
    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commit((e.target as HTMLInputElement).value) } }} />
}

export function Tasks() {
  const [scope, setScope] = usePersistedState('wb.ui.v1.tasks.scope', 'personal', persistedValue.oneOf('personal', 'work'))
  const [items, setItems] = useState<any[]>([])
  const [edit, setEdit] = useState<any>(null)
  const [detail, setDetail] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  const [filterStatus, setFilterStatus] = usePersistedState('wb.ui.v1.tasks.filterStatus', '', persistedValue.oneOf('', ...STATUSES))
  const [q, setQ] = usePersistedState('wb.ui.v1.tasks.q', '', persistedValue.text())
  // 首次数据返回前不渲染空状态，避免切页瞬间闪一下「该视图暂无任务」
  const [loaded, setLoaded] = useState(false)

  const load = () => api.list('tasks', { size: 500 }).then(r => setItems(r.items)).finally(() => setLoaded(true))
  useEffect(() => { load() }, [])

  /** 进度 100 ↔ 已完成 双向联动；changed 指明是改进度还是改状态，避免互相覆盖。 */
  const normProgress = (p: string, status: string, changed: 'progress' | 'status' = 'progress') => {
    const n = Math.max(0, Math.min(100, Number(p) || 0))
    if (changed === 'status') {
      if (status === '已完成') return { progress: '100', status }
      return { progress: String(n), status }
    }
    if (n >= 100 && status !== '已完成') return { progress: '100', status: '已完成' }
    if (n < 100 && status === '已完成') return { progress: String(n), status: '进行中' }
    return { progress: String(n), status }
  }

  const { saving, run } = useSaving()
  const save = () => run(async () => {
    if (!edit.title?.trim()) { toast('任务名不能为空'); return }
    try {
      const changed = edit.status === '已完成' && Number(edit.progress) < 100 ? 'status' : 'progress'
      const { progress, status } = normProgress(edit.progress, edit.status, changed)
      const data = { ...edit, progress, status }
      if (edit.id) await api.update('tasks', edit.id, data)
      else await api.create('tasks', data)
      setEdit(null); await load(); toast('已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })


  /** 列表内直接改状态 / 进度 */
  const quickUpdate = async (it: any, patch: Record<string, any>) => {
    const merged = { ...it, ...patch }
    const { progress, status } = normProgress(merged.progress, merged.status, patch.progress !== undefined ? 'progress' : 'status')
    const final = {
      status, progress, updated_at: undefined,
      last_active: status === '已完成' ? new Date().toISOString().slice(0, 19) : it.last_active,
    }
    try {
      await api.update('tasks', it.id, final)
      await load()
      if (it.status !== '已完成' && status === '已完成') toast('进度 100% · 已自动标记完成')
      else if (it.status === '已完成' && status !== '已完成') toast('进度低于 100% · 已退回进行中')
    } catch (e: any) { toast(e.message, 'error') }
  }

  // 统计口径固定为「当前归属下的全部任务」：筛选标签 / 侧栏计数不随选中的状态或搜索词变化
  const scoped = items.filter(i => i.scope === scope)
  const filtered = scoped.filter(i => (!filterStatus || i.status === filterStatus) && (i.title || '').toLowerCase().includes(q.toLowerCase()))
  const byStatus = (s: string) => scoped.filter(i => i.status === s)
  const progressOf = (it: any) => Math.min(100, Number(it.progress) || 0)

  return (
    <div className="layout">
      <div className="main-col">
        <Subtabs items={[{ key: 'personal', label: '个人' }, { key: 'work', label: '工作' }]} value={scope} onChange={setScope} />
        <div className="toolbar">
          <input className="input" placeholder="搜索任务" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <Select value={filterStatus} options={[{ value: '', label: '全部状态' }, ...STATUS_OPTS]} onChange={setFilterStatus} placeholder="全部状态" allowClear />
          <button className="btn btn-primary" aria-label="新建任务" title="新建任务" onClick={() => setEdit({ ...EMPTY, scope })}>＋ 新建</button>
        </div>
        <div className="chips" style={{ marginBottom: 12 }}>
          {STATUSES.map(s => <button type="button" key={s}
            className={`chip ${filterStatus === s ? 'active' : ''}`} aria-pressed={filterStatus === s}
            onClick={() => setFilterStatus(f => f === s ? '' : s)}>{s} {byStatus(s).length}</button>)}
        </div>
        {!loaded ? null : filtered.length === 0 ? <div className="empty">该视图暂无任务</div> : <div className="scroll-list" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(280px,1fr))', gap: 12 }}>
          {filtered.map(it => {
            const p = progressOf(it)
            const isDone = it.status === '已完成'
            return (
              <div key={it.id} className="card task-card" style={{ borderLeft: '3px solid var(--cinnabar)' }}>
                <div className="task-card-head">
                  <strong style={{ flex: 1, minWidth: 0 }}>{it.title}</strong>
                  <Select value={it.status} options={STATUS_OPTS} onChange={v => quickUpdate(it, { status: v })} className="task-status-sel" />
                </div>
                <div className="task-card-body">
                  <div className="task-desc" title={contentSummary(it.description) || '暂无描述'}>{contentSummary(it.description) || '暂无描述'}</div>
                  {it.directory && <div className="mono paste-hint" title={it.directory}>{it.directory}</div>}
                  {it.next_step && <div className="paste-hint">下一步：{it.next_step}</div>}
                </div>
                <div className="task-progress-row">
                  <div className="progressbar" title={`进度 ${p}%`}>
                    <div className={`progressbar-fill ${isDone ? 'is-full' : ''}`} style={{ width: `${p}%` }} />
                  </div>
                  <span className="mono" style={{ fontSize: 12 }}>{p}%</span>
                  <ProgressInput value={it.progress} onCommit={v => quickUpdate(it, { progress: v })} />
                </div>
                <div className="task-card-foot">
                  <button className="btn btn-sm" onClick={() => setDetail(it)}>查看详情</button>
                  <button className="btn btn-sm" onClick={() => setEdit({ ...it })}>编辑</button>
                  <button className="btn btn-sm btn-danger" onClick={() => setConfirm(it)}>删除</button>
                  <span className="paste-hint task-date">{it.last_active?.slice(0, 10)}</span>
                </div>
              </div>
            )
          })}
        </div>}
      </div>
      <div className="side">
        <SideCard label="任务总数" value={scoped.length} hint={scope === 'personal' ? '个人' : '工作'} />
        <SideCard label="进行中" value={byStatus('进行中').length + byStatus('运行中').length} hint="含运行中" />
        <SideCard label="已完成" value={byStatus('已完成').length} hint="进度 100 自动完成" />
      </div>

      {edit && <Modal title={edit.id ? '编辑任务' : '新增任务'} onClose={() => setEdit(null)}>
        <Field label="任务名"><input className="input" value={edit.title || ''} onChange={e => setEdit({ ...edit, title: e.target.value })} /></Field>
        <Field label="描述"><PasteTextarea value={edit.description || ''} onChange={v => setEdit({ ...edit, description: v })} rows={7} /></Field>
        <div className="form-grid">
          <Field label="状态"><Select value={edit.status || '进行中'} options={STATUS_OPTS} onChange={v => setEdit({ ...edit, status: v })} /></Field>
          <Field label="归属"><Select value={edit.scope || 'personal'} options={[{ value: 'personal', label: '个人' }, { value: 'work', label: '工作' }]} onChange={v => setEdit({ ...edit, scope: v })} /></Field>
          <Field label="优先级"><Select value={edit.priority || '中'} options={PRIORITY_OPTS} onChange={v => setEdit({ ...edit, priority: v })} /></Field>
          <Field label="进度 %"><input className="input" type="number" min="0" max="100" value={edit.progress ?? '0'} onChange={e => setEdit({ ...edit, progress: e.target.value })} /></Field>
        </div>
        <div className="form-grid">
          <Field label="下一步"><input className="input" value={edit.next_step || ''} onChange={e => setEdit({ ...edit, next_step: e.target.value })} /></Field>
          <Field label="截止日"><DateField value={edit.due_date || ''} onChange={v => setEdit({ ...edit, due_date: v })} placeholder="选择日期" /></Field>
        </div>
        <Field label="目录路径"><input className="input mono" value={edit.directory || ''} onChange={e => setEdit({ ...edit, directory: e.target.value })} placeholder="/Users/.../项目目录" /></Field>
        <Field label="备注"><PasteTextarea value={edit.note || ''} onChange={v => setEdit({ ...edit, note: v })} rows={4} /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button></div>
      </Modal>}
      {detail && <DetailModal title={`任务详情 · ${detail.title}`} onClose={() => setDetail(null)}
        meta={[
          { label: '状态', value: detail.status || '—' },
          { label: '进度', value: `${progressOf(detail)}%` },
          { label: '优先级', value: detail.priority || '—' },
          { label: '截止日', value: detail.due_date || '—' },
        ]}
        content={detail.description} empty="暂无描述"
        actions={<button className="btn btn-primary" onClick={() => { setEdit({ ...detail }); setDetail(null) }}>编辑任务</button>}>
        {detail.next_step && <Field label="下一步"><div className="paste-hint">{detail.next_step}</div></Field>}
        {detail.directory && <Field label="目录路径"><div className="mono paste-hint">{detail.directory}</div></Field>}
        {detail.note && <Field label="备注"><RichText value={detail.note} /></Field>}
      </DetailModal>}
      {confirm && <Confirm text={`删除任务「${confirm.title}」？`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('tasks', confirm.id); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}
