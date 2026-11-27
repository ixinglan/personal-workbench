import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, PasteTextarea, RichText, SideCard, toast, Select } from '../components'

// v4：灵感不再区分个人 / 工作。scope 字段保留仅为兼容历史数据，UI 不再暴露。
const EMPTY = { content: '', tags: '', scope: 'personal', status: '待孵化', done_flag: '0', done_note: '' }
const STATUS_OPTS = [{ value: '待孵化', label: '待孵化' }, { value: '已实践', label: '已实践' }, { value: '已放弃', label: '已放弃' }]

export function Ideas() {
  const [items, setItems] = useState<any[]>([])
  const [quick, setQuick] = useState('')
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  const [q, setQ] = useState('')
  const [showDone, setShowDone] = useState(false)

  const load = () => api.list('ideas', { size: 500 }).then(r => setItems(r.items))
  useEffect(() => { load() }, [])
  useEffect(() => { const h = () => load(); window.addEventListener('wb-refresh', h); return () => window.removeEventListener('wb-refresh', h) }, [])

  const save = async (data: any) => {
    if (!data.content?.trim()) { toast('内容不能为空'); return }
    try {
      if (data.id) await api.update('ideas', data.id, data)
      else await api.create('ideas', data)
      setEdit(null); await load(); toast('已保存')
    } catch (e: any) { toast(e.message) }
  }

  const quickSave = async () => {
    if (!quick.trim()) return
    await save({ ...EMPTY, content: quick.trim() })
    setQuick('')
  }

  const markDone = async (it: any) => {
    await api.patch(`ideas/${it.id}/done`, { done_flag: it.done_flag === '1' ? 0 : 1, done_note: it.done_note || '' })
    await load(); toast(it.done_flag === '1' ? '已取消标记' : '已标记完成')
  }

  const filtered = items.filter(i => (showDone || i.done_flag !== '1') && (i.content || '').toLowerCase().includes(q.toLowerCase()))

  return (
    <div className="layout">
      <div className="main-col">
        <div className="card" style={{ marginBottom: 12 }}>
          <PasteTextarea compact rows={2} value={quick} onChange={setQuick}
            placeholder="灵感一闪，随手记下… 可直接粘贴截图（⌘/Ctrl + Enter 保存）"
            onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void quickSave() } }} />
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
            <button className="btn btn-primary" onClick={quickSave}>记下</button>
          </div>
        </div>
        <div className="toolbar">
          <input className="input" placeholder="搜索灵感" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className={`chip ${showDone ? 'active' : ''}`} onClick={() => setShowDone(v => !v)}>显示已完成</button>
        </div>
        {filtered.length === 0 ? <div className="empty">还没有灵感 · 顶部随手记一行，或直接粘贴一张截图</div> : <div className="scroll-list" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {filtered.map(it => <div key={it.id} className="card" style={{ padding: 12 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
              <div style={{ flex: 1, minWidth: 0 }} className={it.done_flag === '1' ? 'is-done' : ''}>
                <RichText value={it.content} />
              </div>
              <span className="mono" style={{ fontSize: 12, color: 'var(--muted)' }}>{it.created_at?.slice(0, 10)}</span>
            </div>
            {it.done_note && <div className="paste-hint" style={{ marginTop: 6 }}>备忘：{it.done_note}</div>}
            <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
              <button className="btn btn-sm" onClick={() => markDone(it)}>{it.done_flag === '1' ? '↺ 取消标记' : '✓ 已成文'}</button>
              <button className="btn btn-sm" onClick={() => setEdit({ ...it })}>编辑</button>
              <button className="btn btn-sm btn-danger" onClick={() => setConfirm(it)}>删除</button>
              {(it.tags || '').split(',').filter(Boolean).map((t: string) => <span key={t} className="chip">#{t.trim()}</span>)}
            </div>
          </div>)}
        </div>}
      </div>
      <div className="side">
        <SideCard label="灵感总数" value={items.length} hint="持续积累" />
        <SideCard label="已成文" value={items.filter(i => i.done_flag === '1').length} hint="已打标" />
        <div className="paste-hint">打标只做备忘，不关联文档。截图可直接粘贴，图片会一并保存。</div>
      </div>

      {edit && <Modal title="编辑灵感" onClose={() => setEdit(null)}>
        <Field label="内容"><PasteTextarea value={edit.content} onChange={v => setEdit({ ...edit, content: v })} /></Field>
        <div className="form-grid">
          <Field label="标签（逗号分隔）"><input className="input" value={edit.tags} onChange={e => setEdit({ ...edit, tags: e.target.value })} /></Field>
          <Field label="状态"><Select value={edit.status} options={STATUS_OPTS} onChange={v => setEdit({ ...edit, status: v })} /></Field>
        </div>
        <Field label="完成备忘"><input className="input" value={edit.done_note} onChange={e => setEdit({ ...edit, done_note: e.target.value })} /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" onClick={() => save(edit)}>保存</button></div>
      </Modal>}
      {confirm && <Confirm text="确定删除这条灵感？" onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('ideas', confirm.id); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}
