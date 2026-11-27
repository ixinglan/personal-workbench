import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, PasteTextarea, RichText, SideCard, toast, useSaving } from '../components'

// 灵感不再区分个人 / 工作；「状态 / 完成备忘」不在弹窗里编辑，但「已成文」标记保留。
// scope 仅为兼容历史数据保留。
const EMPTY = { content: '', tags: '', scope: 'personal' }
const parseTags = (s?: string) => (s || '').split(/[,，\s]+/).filter(Boolean)

export function Ideas() {
  const [items, setItems] = useState<any[]>([])
  const [quick, setQuick] = useState('')
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  const [q, setQ] = useState('')
  const [showDone, setShowDone] = useState(false)
  const [activeTag, setActiveTag] = useState('')
  // 首次数据返回前不渲染空状态，避免切页瞬间闪一下「还没有灵感」
  const [loaded, setLoaded] = useState(false)

  const load = () => api.list('ideas', { size: 500 }).then(r => setItems(r.items)).finally(() => setLoaded(true))
  useEffect(() => { load() }, [])
  useEffect(() => { const h = () => load(); window.addEventListener('wb-refresh', h); return () => window.removeEventListener('wb-refresh', h) }, [])

  const { saving, run } = useSaving()
  const save = (data: any): Promise<boolean | undefined> => run(async () => {
    if (!data.content?.trim()) { toast('内容不能为空'); return false }
    const payload: any = { content: data.content, tags: data.tags || '', scope: data.scope || 'personal' }
    if (!data.id) payload.done_flag = '0'
    try {
      if (data.id) await api.update('ideas', data.id, payload)
      else await api.create('ideas', payload)
      setEdit(null); await load(); toast('已保存')
      return true
    } catch (e: any) { toast(e.message, 'error'); return false }
  })

  const quickSave = async () => {
    if (!quick.trim()) return
    // 只有落库成功才清空速记输入，失败时保留内容方便重试
    if (await save({ ...EMPTY, content: quick.trim() })) setQuick('')
  }

  const markDone = async (it: any) => {
    await api.patch(`ideas/${it.id}/done`, { done_flag: it.done_flag === '1' ? 0 : 1, done_note: it.done_note || '' })
    await load(); toast(it.done_flag === '1' ? '已取消标记' : '已标记成文')
  }

  const tagCounts = items.reduce((m: any, it) => {
    parseTags(it.tags).forEach(t => { m[t] = (m[t] || 0) + 1 })
    return m
  }, {})
  const tags = Object.keys(tagCounts).sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const filtered = items.filter(it => {
    const hitTag = !activeTag || parseTags(it.tags).includes(activeTag)
    const hitDone = showDone || it.done_flag !== '1'
    const hitQ = !q || [it.content, it.tags].some(v => (v || '').toLowerCase().includes(q.toLowerCase()))
    return hitTag && hitDone && hitQ
  })

  return (
    <div className="layout">
      <div className="main-col">
        <div className="card" style={{ marginBottom: 12 }}>
          <PasteTextarea compact rows={2} value={quick} onChange={setQuick}
            placeholder="灵感一闪，随手记下… 可直接粘贴截图（⌘/Ctrl + Enter 保存）"
            onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void quickSave() } }} />
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
            <button className="btn btn-primary" onClick={() => void quickSave()}>记下</button>
          </div>
        </div>
        <div className="toolbar">
          <input className="input" placeholder="搜索灵感 / 标签" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className={`chip ${showDone ? 'active' : ''}`} onClick={() => setShowDone(v => !v)}>显示已成文</button>
          <button className="btn btn-primary" aria-label="新建灵感" title="新建灵感" onClick={() => setEdit({ ...EMPTY })}>＋ 新建</button>
        </div>
        {tags.length > 0 && (
          <div className="subtabs tag-tabs" role="tablist" aria-label="标签筛选">
            <button type="button" role="tab" aria-selected={activeTag === ''}
              className={`subtab ${activeTag === '' ? 'active' : ''}`} onClick={() => setActiveTag('')}>
              全部<span className="cnt">{items.length}</span>
            </button>
            {tags.map(t => (
              <button type="button" role="tab" key={t} aria-selected={activeTag === t}
                className={`subtab ${activeTag === t ? 'active' : ''}`} onClick={() => setActiveTag(t)}>
                {t}<span className="cnt">{tagCounts[t]}</span>
              </button>
            ))}
          </div>
        )}
        {!loaded ? null : filtered.length === 0 ? <div className="empty">还没有灵感 · 顶部随手记一行，或直接粘贴一张截图</div> : (
          <div className="scroll-list" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {filtered.map(it => <div key={it.id} className="card" style={{ padding: 12 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                <div style={{ flex: 1, minWidth: 0 }} className={it.done_flag === '1' ? 'is-done' : ''}>
                  <RichText value={it.content} />
                </div>
                <span className="mono" style={{ fontSize: 12, color: 'var(--muted)' }}>{it.created_at?.slice(0, 10)}</span>
              </div>
              <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                <button className="btn btn-sm" onClick={() => markDone(it)}>{it.done_flag === '1' ? '↺ 取消标记' : '✓ 已成文'}</button>
                <button className="btn btn-sm" onClick={() => setEdit({ ...it })}>编辑</button>
                <button className="btn btn-sm btn-danger" onClick={() => setConfirm(it)}>删除</button>
                {parseTags(it.tags).map(t => (
                  <button type="button" key={t} className="tag-chip" onClick={() => setActiveTag(t)}>#{t}</button>
                ))}
              </div>
            </div>)}
          </div>
        )}
      </div>
      <div className="side">
        <SideCard label="灵感总数" value={items.length} hint="持续积累" />
        <SideCard label="已成文" value={items.filter(i => i.done_flag === '1').length} hint="已打标" />
        <SideCard label="标签数" value={tags.length} hint="按标签快速筛选" />
        <div className="paste-hint">截图可直接粘贴，图片会随灵感一起保存；点标签即可筛选。「状态 / 完成备忘」不在弹窗编辑，已成文可随时标记。</div>
      </div>

      {edit && <Modal title={edit.id ? '编辑灵感' : '新增灵感'} onClose={() => setEdit(null)}>
        <Field label="内容"><PasteTextarea value={edit.content || ''} onChange={v => setEdit({ ...edit, content: v })} rows={7} /></Field>
        <Field label="标签（逗号分隔）"><input className="input" value={edit.tags || ''} onChange={e => setEdit({ ...edit, tags: e.target.value })} placeholder="例如：产品, 工具, 灵感" /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" disabled={saving} onClick={() => save(edit)}>{saving ? '保存中…' : '保存'}</button></div>
      </Modal>}
      {confirm && <Confirm text="确定删除这条灵感？" onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('ideas', confirm.id); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}
