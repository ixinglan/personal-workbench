import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, Subtabs, PasteTextarea, RichText, parseContent, toast, Select } from '../components'

const EMPTY = { title: '', content: '', source: '', tags: 'personal', done_flag: '0', done_note: '', images: '' }
const TAG_OPTS = [
  { value: 'personal', label: '个人' },
  { value: 'work', label: '工作' },
]

/** 随记与资料：摘录草稿 / 资料库 / 工作资料库 三子标签 */
export function Notes() {
  const [tab, setTab] = useState('excerpt')
  return (
    <>
      <Subtabs items={[{ key: 'excerpt', label: '摘录草稿' }, { key: 'library', label: '资料库' }, { key: 'work', label: '工作资料库' }]} value={tab} onChange={setTab} />
      {tab === 'excerpt' ? <Excerpts /> : <FileLibrary mode={tab === 'work' ? 'work_library' : 'library'} />}
    </>
  )
}

function Excerpts() {
  const [items, setItems] = useState<any[]>([])
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  const [q, setQ] = useState('')
  const [scope, setScope] = useState('all')

  const load = () => api.list('notes', { size: 500 }).then(r => setItems(r.items))
  useEffect(() => { load() }, [])

  const save = async () => {
    if (!edit.content?.trim()) { toast('内容不能为空'); return }
    const urls = parseContent(edit.content || '')
      .filter((p): p is { url: string; alt: string; raw: string } => typeof p !== 'string')
      .map(p => p.url).join(',')
    const payload = { ...edit, images: urls }
    try {
      if (edit.id) await api.update('notes', edit.id, payload)
      else await api.create('notes', payload)
      setEdit(null); await load(); toast('已保存')
    } catch (e: any) { toast(e.message) }
  }

  const mark = async (it: any) => {
    await api.patch(`notes/${it.id}/done`, { done_flag: it.done_flag === '1' ? 0 : 1, done_note: it.done_note || '' })
    await load(); toast(it.done_flag === '1' ? '已取消' : '已标记整理完成')
  }

  const filtered = items.filter(i => (scope === 'all' || (i.tags || '').includes(scope)) && (i.content || '').toLowerCase().includes(q.toLowerCase()))

  return (
    <div className="layout">
      <div className="main-col">
        <div className="toolbar">
          <input className="input" placeholder="搜索摘录" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className={`chip ${scope === 'personal' ? 'active' : ''}`} onClick={() => setScope(s => s === 'personal' ? 'all' : 'personal')}>个人</button>
          <button className={`chip ${scope === 'work' ? 'active' : ''}`} onClick={() => setScope(s => s === 'work' ? 'all' : 'work')}>工作</button>
          <button className="btn btn-primary" onClick={() => setEdit({ ...EMPTY })}>＋ 摘录</button>
        </div>
        {filtered.length === 0 ? <div className="empty">尚无摘录 · 复制粘贴的内容可在这里暂存为草稿</div> : <div className="scroll-list" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {filtered.map(it => {
            const isArranged = it.done_flag === '1'
            return (
              <div key={it.id} className={`card note-card ${isArranged ? 'is-arranged' : ''}`} style={{ padding: 12 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <strong style={{ flex: 1 }}>{it.title || '未命名摘录'}</strong>
                  <span className="arranged-tag">{isArranged ? '✓ 已整理' : '○ 未整理'}</span>
                  {(it.tags || '').split(',').filter(Boolean).map((t: string) => <span key={t} className="chip">#{t.trim() === 'personal' ? '个人' : t.trim() === 'work' ? '工作' : t.trim()}</span>)}
                </div>
                <div style={{ marginTop: 6, color: 'var(--muted)', fontSize: 14 }} className={isArranged ? '' : ''}><RichText value={it.content} clamp /></div>
                {it.source && <div className="paste-hint" style={{ marginTop: 6 }}>来源：{it.source}</div>}
                <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                  <button className="btn btn-sm" onClick={() => mark(it)}>{isArranged ? '↺ 取消标记' : '✓ 已整理'}</button>
                  <button className="btn btn-sm" onClick={() => setEdit({ ...it })}>编辑</button>
                  <button className="btn btn-sm btn-danger" onClick={() => setConfirm(it)}>删除</button>
                </div>
              </div>
            )
          })}
        </div>}
      </div>
      <div className="side"><div className="paste-hint">摘录可直接粘贴截图保存；已整理与未整理有明显区分。通过标签区分个人/工作。</div></div>
      {edit && <Modal title={edit.id ? '编辑摘录' : '新增摘录'} onClose={() => setEdit(null)}>
        <Field label="标题"><input className="input" value={edit.title} onChange={e => setEdit({ ...edit, title: e.target.value })} /></Field>
        <Field label="内容 / 摘录"><PasteTextarea value={edit.content} onChange={v => setEdit({ ...edit, content: v })} rows={6} /></Field>
        <div className="form-grid">
          <Field label="来源"><input className="input" value={edit.source} onChange={e => setEdit({ ...edit, source: e.target.value })} /></Field>
          <Field label="标签"><Select value={edit.tags || 'personal'} options={TAG_OPTS} onChange={v => setEdit({ ...edit, tags: v })} /></Field>
        </div>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" onClick={save}>保存</button></div>
      </Modal>}
      {confirm && <Confirm text="确定删除这条摘录？" onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('notes', confirm.id); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}

function FileLibrary({ mode }: { mode: 'library' | 'work_library' }) {
  const [files, setFiles] = useState<any[]>([])
  const [groups, setGroups] = useState<any[]>([])
  const [group, setGroup] = useState('')
  const [confirm, setConfirm] = useState<any>(null)
  const [newGroup, setNewGroup] = useState('')
  const [drag, setDrag] = useState(false)

  const load = async () => {
    const [f, g] = await Promise.all([api.listFiles(mode, group), api.listGroups(mode)])
    setFiles(f); setGroups(g)
  }
  useEffect(() => { load() }, [mode, group])

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      const files = Array.from(e.clipboardData?.items || [])
        .filter(i => i.type.startsWith('image/'))
        .map(i => i.getAsFile())
        .filter(Boolean) as File[]
      if (!files.length) return
      e.preventDefault()
      void uploadFiles(files)
    }
    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, group])

  const uploadFiles = async (list: FileList | File[]) => {
    for (const file of Array.from(list)) {
      try { await api.upload(file, mode, group) } catch (e: any) { toast(`${file.name} 上传失败：${e.message}`) }
    }
    toast('上传完成'); await load()
  }

  const addGroup = async () => {
    if (!newGroup.trim()) return
    await api.createGroup(newGroup.trim(), mode); setNewGroup(''); await load()
  }

  const isImage = (mime: string) => mime.startsWith('image/')

  return (
    <div className="layout">
      <div className="main-col">
        <div className="toolbar">
          <input className="input" placeholder="新分组名" value={newGroup} onChange={e => setNewGroup(e.target.value)} onKeyDown={e => e.key === 'Enter' && addGroup()} style={{ width: 160 }} />
          <button className="btn" onClick={addGroup}>建分组</button>
          <label className="btn btn-primary" style={{ marginLeft: 'auto' }}>
            上传文件
            <input type="file" multiple hidden onChange={e => e.target.files && uploadFiles(e.target.files)} />
          </label>
        </div>
        {/* 分组树（左侧）+ 文件（右侧） */}
        <div className="tree-layout">
          <div className="tree-panel">
            <div className="tree-title">分组目录</div>
            <button className={`tree-item ${group === '' ? 'is-active' : ''}`} onClick={() => setGroup('')}>
              <span className="tw">▸</span>全部分组
            </button>
            {groups.map(g => (
              <button key={g.id} className={`tree-item ${group === g.id ? 'is-active' : ''}`} onClick={() => setGroup(g.id)}>
                <span className="tw">▸</span>{g.name}
              </button>
            ))}
            {groups.length === 0 && <div className="paste-hint" style={{ padding: '4px 8px' }}>暂无分组</div>}
          </div>
          <div>
            <div className={`card ${drag ? '' : ''}`} onDragOver={e => { e.preventDefault(); setDrag(true) }} onDragLeave={() => setDrag(false)}
              onDrop={e => { e.preventDefault(); setDrag(false); if (e.dataTransfer.files.length) uploadFiles(e.dataTransfer.files) }}
              style={{ borderStyle: drag ? 'solid' : 'dashed', borderColor: drag ? 'var(--cinnabar)' : 'var(--line)', marginBottom: 12 }}>
              <div className="paste-hint" style={{ textAlign: 'center' }}>拖拽文件、点击「上传文件」，或直接粘贴截图（⌘/Ctrl + V）· 支持 PDF / 图片 / MD / HTML 预览</div>
            </div>
            {files.length === 0 ? <div className="empty">该分组暂无文件</div> : <div className="scroll-list"><div className="thumb-grid">
              {files.map(f => <div key={f.id} className="thumb">
                {isImage(f.mime) ? <img src={`/api/files/${f.id}/preview`} /> : <div className="thumb-file">{f.mime?.includes('pdf') ? 'PDF' : f.mime?.includes('markdown') ? 'MD' : 'DOC'}</div>}
                <div className="thumb-meta">
                  <div title={f.original_name} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.original_name}</div>
                  <div style={{ display: 'flex', gap: 4, marginTop: 4 }}>
                    {['application/pdf', 'image/png', 'image/jpeg', 'text/markdown', 'text/html'].includes(f.mime) &&
                      <a className="btn btn-sm" href={`/api/files/${f.id}/preview`} target="_blank">预览</a>}
                    <a className="btn btn-sm" href={`/api/files/${f.id}/download`}>下载</a>
                    <button className="btn btn-sm btn-danger" onClick={() => setConfirm(f)}>删</button>
                  </div>
                </div>
              </div>)}
            </div></div>}
          </div>
        </div>
      </div>
      <div className="side"><div className="paste-hint">{mode === 'work_library' ? '工作资料库：工作文档独立分组管理。' : '资料库：随时上传的资料，分组管理。'}</div></div>
      {confirm && <Confirm text={`删除文件「${confirm.original_name}」？`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.deleteFile(confirm.id); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}
