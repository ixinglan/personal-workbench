import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from '../api'
import { Confirm, Field, Modal, toast, useSaving } from '../components'

type Draft = {
  id: string; title: string; content: string; source: string; tags: string
  created_at: string; updated_at: string
}

const EMPTY = { title: '', content: '', source: '', tags: 'personal' }

/** 速记草稿：工具栏入口打开一个屏幕居中的固定尺寸弹窗。
 *
 *  - 复用 Modal 的遮罩 / Esc / 焦点陷阱，主弹窗与编辑、删除弹窗都 portal 到 body，
 *    避免被工具栏或面板自身的毛玻璃层做成 fixed 包含块而错位；
 *  - 弹窗宽高固定（不随草稿条数变化），只有列表区内部滚动，
 *    所以数据再多底边也停在同一个位置，不会往下顶出列表页。 */
export function DraftPanel({ onPromote }: { onPromote: () => void }) {
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<Draft[]>([])
  const [loaded, setLoaded] = useState(false)
  const [q, setQ] = useState('')
  const [text, setText] = useState('')
  const [edit, setEdit] = useState<Draft | null>(null)
  const [confirm, setConfirm] = useState<Draft | null>(null)
  const [busyId, setBusyId] = useState('')
  const quickRef = useRef<HTMLTextAreaElement>(null)
  const { saving, run } = useSaving()

  const load = useCallback(async () => {
    try {
      const r = await api.list<Draft>('note_drafts', { size: 100 })
      setItems(r.items)
      setLoaded(true)
    } catch (e: any) { toast(e.message || '草稿加载失败', 'error') }
  }, [])
  useEffect(() => { void load() }, [load])

  // 打开即落在输入框：一次点击就能开始记，⌘ / Ctrl + Enter 直接存
  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => quickRef.current?.focus(), 60)
    return () => window.clearTimeout(timer)
  }, [open])

  const quickAdd = () => run(async () => {
    const content = text.trim()
    if (!content) return
    try {
      await api.create('note_drafts', { ...EMPTY, content })
      setText('')
      await load()
      toast('已存入草稿')
    } catch (e: any) { toast(e.message, 'error') }
  })

  const saveEdit = () => run(async () => {
    if (!edit || !edit.content.trim()) { toast('内容不能为空'); return }
    try {
      await api.update('note_drafts', edit.id, {
        title: edit.title, content: edit.content, source: edit.source, tags: edit.tags,
      })
      setEdit(null)
      await load()
      toast('草稿已更新')
    } catch (e: any) { toast(e.message, 'error') }
  })

  const promote = async (d: Draft) => {
    if (busyId) return
    setBusyId(d.id)
    try {
      await api.promoteDraft(d.id)
      await load()
      onPromote()
      toast('已转为未整理摘录')
    } catch (e: any) { toast(e.message || '转正失败', 'error') }
    finally { setBusyId('') }
  }

  const keyword = q.trim().toLowerCase()
  const shown = keyword
    ? items.filter(d => `${d.title || ''} ${d.content || ''} ${d.source || ''}`.toLowerCase().includes(keyword))
    : items

  const dialog = open && createPortal(
    <Modal title="速记草稿" className="drafts-modal" onClose={() => setOpen(false)}>
      <div className="drafts-head">
        <p>来不及细看的内容，先丢进来</p>
        <span className="drafts-count">{items.length}</span>
      </div>

      <div className="drafts-quick">
        <textarea ref={quickRef} className="textarea" rows={3} value={text}
          placeholder="随手记一句…（⌘ / Ctrl + Enter 存入）"
          onChange={e => setText(e.target.value)}
          onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void quickAdd() } }} />
        <div className="drafts-quick-foot">
          <span className="paste-hint">纯文本，不参与摘录统计</span>
          <button type="button" className="btn btn-sm btn-primary" disabled={saving || !text.trim()}
            onClick={() => void quickAdd()}>{saving ? '保存中…' : '存草稿'}</button>
        </div>
      </div>

      <input className="input drafts-search" placeholder="搜索草稿" value={q}
        onChange={e => setQ(e.target.value)} aria-label="搜索草稿" />

      <div className="drafts-list">
        {!loaded ? null : shown.length === 0
          ? <div className="drafts-empty">{items.length ? '没有匹配的草稿' : '还没有草稿，先记一句吧'}</div>
          : shown.map(d => (
            <div className="draft-item" key={d.id}>
              <button type="button" className="draft-text" title="点击编辑"
                onClick={() => setEdit({ ...d })}>
                {d.title && <strong>{d.title}</strong>}
                <span>{d.content}</span>
              </button>
              <div className="draft-meta">
                <span>{d.updated_at?.slice(5, 16).replace('T', ' ') || ''}</span>
                {d.source && <span className="draft-source">{d.source}</span>}
              </div>
              <div className="draft-actions">
                <button type="button" className="btn btn-sm" disabled={!!busyId}
                  onClick={() => void promote(d)}>{busyId === d.id ? '处理中…' : '转为摘录'}</button>
                <button type="button" className="btn btn-sm" onClick={() => setEdit({ ...d })}>编辑</button>
                <button type="button" className="btn btn-sm btn-danger" onClick={() => setConfirm(d)}>删除</button>
              </div>
            </div>
          ))}
      </div>
    </Modal>,
    document.body,
  )

  return <>
    <button type="button"
      className={`btn btn-sm drafts-launcher${open ? ' is-open' : ''}`}
      aria-haspopup="dialog" aria-expanded={open}
      title="速记草稿：随手记下还没来得及整理的内容"
      onClick={() => setOpen(true)}>
      <svg className="drafts-launcher-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M3 2.5h10v8L9.5 14H3z" fill="none" stroke="currentColor"
          strokeWidth="1.3" strokeLinejoin="round" />
        <path d="M9.5 10.5V14" fill="none" stroke="currentColor" strokeWidth="1.3" />
      </svg>
      速记草稿
      <span className="drafts-launcher-count">{items.length}</span>
    </button>
    {dialog}
    {edit && createPortal(<Modal title="编辑草稿" onClose={() => setEdit(null)}>
      <Field label="标题（可选）"><input className="input" value={edit.title || ''}
        onChange={e => setEdit({ ...edit, title: e.target.value })} /></Field>
      <Field label="内容"><textarea className="textarea" rows={5} value={edit.content || ''}
        onChange={e => setEdit({ ...edit, content: e.target.value })} /></Field>
      <Field label="来源（可选）"><input className="input" value={edit.source || ''}
        onChange={e => setEdit({ ...edit, source: e.target.value })} /></Field>
      <div className="modal-foot">
        <button className="btn" onClick={() => setEdit(null)}>取消</button>
        <button className="btn btn-primary" disabled={saving} onClick={() => void saveEdit()}>
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
    </Modal>, document.body)}
    {confirm && createPortal(<Confirm text={`删除草稿「${(confirm.title || confirm.content).slice(0, 20)}」？`}
      onCancel={() => setConfirm(null)}
      onConfirm={async () => {
        await api.remove('note_drafts', confirm.id)
        setConfirm(null)
        await load()
        toast('草稿已删除')
      }} />, document.body)}
  </>
}
