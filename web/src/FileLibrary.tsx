import React, { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api'
import { Confirm, Field, Modal, Select, toast, useSaving, usePersistedState, persistedValue, safeStorage } from './components'

export type LibraryMode = 'library' | 'work_library' | 'vault'

// 与后端 PREVIEW_MIMES 保持一致：未知 image/* 不再内联预览，避免伪造 MIME 绕过 CSP
const IMAGE_MIMES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml',
  'image/bmp', 'image/avif', 'image/tiff', 'image/x-icon',
])
const PREVIEWABLE = new Set([
  'application/pdf', 'text/markdown', 'text/plain', 'text/html',
  'application/xhtml+xml', ...IMAGE_MIMES,
])

const isImage = (mime = '') => IMAGE_MIMES.has(mime)
const isPreviewable = (mime = '') => isImage(mime) || PREVIEWABLE.has(mime)
const kindLabel = (mime = '') => {
  if (isImage(mime)) return 'IMG'
  if (mime.includes('pdf')) return 'PDF'
  if (mime.includes('markdown')) return 'MD'
  if (mime.includes('html')) return 'HTML'
  return 'DOC'
}

function FilePreviewModal({ file, onClose }: { file: any; onClose: () => void }) {
  const [text, setText] = useState<string | null>(null)
  const url = `/api/files/${file.id}/preview`

  useEffect(() => {
    if (file.mime === 'text/markdown' || file.mime === 'text/plain') {
      fetch(url, { credentials: 'same-origin' })
        .then(r => { if (!r.ok) throw new Error(`预览失败 ${r.status}`); return r.text() })
        .then(setText).catch(() => setText('预览内容加载失败，请下载后查看'))
    }
  }, [file.id, file.mime, url])

  let body: React.ReactNode
  if (isImage(file.mime)) {
    body = <img className="file-preview-img" src={url} alt={file.original_name} />
  } else if (['application/pdf', 'text/html', 'application/xhtml+xml', 'image/svg+xml'].includes(file.mime)) {
    // HTML/SVG 是可执行文档：后端 CSP 之外再用 sandbox 禁止脚本与同源访问
    const active = ['text/html', 'application/xhtml+xml', 'image/svg+xml'].includes(file.mime)
    body = <iframe className="file-preview-frame" src={url} title={file.original_name}
      sandbox={active ? '' : undefined} />
  } else if (text !== null) {
    body = <pre className="file-preview-text">{text}</pre>
  } else {
    body = <div className="empty">该类型不支持在线预览，请下载后查看</div>
  }

  return (
    <Modal title={file.original_name} onClose={onClose} className="file-preview-modal">
      <div className="file-preview-body">{body}</div>
      <div className="modal-foot">
        <button className="btn" onClick={onClose}>关闭</button>
        <a className="btn btn-primary" href={`/api/files/${file.id}/download`}>下载</a>
      </div>
    </Modal>
  )
}

/** 卡片 / 列表视图切换：带图标的分段控件，偏好按资料库类型分别记忆。 */
function ViewSwitch({ value, onChange }: {
  value: 'grid' | 'table'
  onChange: (v: 'grid' | 'table') => void
}) {
  const opts: { key: 'grid' | 'table'; label: string; icon: React.ReactNode }[] = [
    {
      key: 'grid', label: '卡片',
      icon: <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="currentColor">
        <rect x="1" y="1" width="6" height="6" rx="1" /><rect x="9" y="1" width="6" height="6" rx="1" />
        <rect x="1" y="9" width="6" height="6" rx="1" /><rect x="9" y="9" width="6" height="6" rx="1" />
      </svg>,
    },
    {
      key: 'table', label: '列表',
      icon: <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="currentColor">
        <rect x="1" y="2.5" width="14" height="2" rx="1" /><rect x="1" y="7" width="14" height="2" rx="1" />
        <rect x="1" y="11.5" width="14" height="2" rx="1" />
      </svg>,
    },
  ]
  return (
    <div className="view-switch" role="group" aria-label="文件展示方式">
      {opts.map(o => (
        <button type="button" key={o.key} className={value === o.key ? 'is-active' : ''}
          aria-pressed={value === o.key} title={`${o.label}视图`} onClick={() => onChange(o.key)}>
          {o.icon}{o.label}
        </button>
      ))}
    </div>
  )
}

/** 资料库 / 工作资料库 / 私档共用：分组管理 + 文件上传 + 预览 + 移动。 */
export function FileLibraryPanel({
  mode, layout = 'grid', hint,
}: {
  mode: LibraryMode
  layout?: 'grid' | 'table'
  hint?: string
}) {
  const [view, setView] = useState<'grid' | 'table'>(layout)
  useEffect(() => {
    // 资料库 / 工作资料库 / 私档各自记住上次选择，切换子标签不会串味
    const saved = safeStorage.get(`wb.fileView.${mode}`)
    setView(saved === 'grid' || saved === 'table' ? saved : layout)
  }, [mode, layout])
  const switchView = (v: 'grid' | 'table') => {
    setView(v)
    safeStorage.set(`wb.fileView.${mode}`, v)
  }

  const [files, setFiles] = useState<any[]>([])
  const [groups, setGroups] = useState<any[]>([])
  // 按资料库类型隔离：调用方用 mode 作为 React key 重建实例，保证这里的 key 稳定
  const [group, setGroup] = usePersistedState(`wb.ui.v1.file.${mode}.group`, '', persistedValue.text(100))
  const [ungrouped, setUngrouped] = usePersistedState(`wb.ui.v1.file.${mode}.ungrouped`, false, persistedValue.bool)
  const [newGroup, setNewGroup] = useState('')
  const [rename, setRename] = useState<any>(null)
  const [renameValue, setRenameValue] = useState('')
  const [confirmGroup, setConfirmGroup] = useState<any>(null)
  const [confirmFile, setConfirmFile] = useState<any>(null)
  const [preview, setPreview] = useState<any>(null)
  const [dragGroup, setDragGroup] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState<string | null>(null)
  const [dragFile, setDragFile] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [moveIds, setMoveIds] = useState<string[] | null>(null)
  const [moveTarget, setMoveTarget] = useState('__none__')
  const [totalCount, setTotalCount] = useState(0)
  // 哪个资料库的首屏数据已返回：返回前不渲染空状态，避免切页瞬间闪一下「该分组暂无文件」。
  // 子标签切换复用同一实例，所以按资料库类型记，而不是记一个布尔值
  const [loadedFor, setLoadedFor] = useState('')
  const reqRef = useRef(0)

  const load = useCallback(async () => {
    // 第三个请求取全库文件总数（含未分组），「全部分组」计数才与列表一致
    const req = ++reqRef.current
    try {
      const [f, g, all] = await Promise.all([
        api.listFiles(mode, group, ungrouped),
        api.listGroups(mode),
        api.listFiles(mode),
      ])
      setFiles(f)
      setGroups(g)
      setTotalCount(all.length)
      setSelected([])
      // 恢复的分组可能已被删除；选中「未分组」时分组也应为空
      if (group && (ungrouped || !g.some((x: any) => x.id === group))) setGroup('')
    } finally {
      // 期间又切换了分组 / 资料库时，这次结果已过期，不作数
      if (req === reqRef.current) setLoadedFor(mode)
    }
  }, [mode, group, ungrouped, setGroup])
  useEffect(() => { void load() }, [load])

  const uploadFiles = useCallback(async (list: FileList | File[]) => {
    const target = ungrouped ? '' : group
    let ok = 0, fail = 0
    for (const file of Array.from(list)) {
      try { await api.upload(file, mode, target); ok++ }
      catch (e: any) { fail++; toast(`${file.name} 上传失败：${e.message}`, 'error') }
    }
    if (ok) { toast(`已上传 ${ok} 个文件${fail ? `，${fail} 个失败` : ''}`); await load() }
  }, [mode, group, ungrouped, load])

  useEffect(() => {
    if (mode === 'vault') return
    const onPaste = (e: ClipboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      const pasted = Array.from(e.clipboardData?.items || [])
        .filter(i => i.type.startsWith('image/'))
        .map(i => i.getAsFile())
        .filter(Boolean) as File[]
      if (!pasted.length) return
      e.preventDefault()
      void uploadFiles(pasted)
    }
    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  }, [mode, uploadFiles])

  const addGroup = async () => {
    const name = newGroup.trim()
    if (!name) return
    try { await api.createGroup(name, mode); setNewGroup(''); await load(); toast('分组已创建') }
    catch (e: any) { toast(e.message, 'error') }
  }

  const { saving, run } = useSaving()
  const saveRename = () => run(async () => {
    if (!rename || !renameValue.trim()) return
    try {
      await api.renameGroup(rename.id, renameValue.trim(), mode)
      setRename(null); await load(); toast('分组已改名')
    } catch (e: any) { toast(e.message, 'error') }
  })

  const dropGroup = async (targetId: string) => {
    if (!dragGroup || dragGroup === targetId) return
    const ids = groups.map(g => g.id)
    const from = ids.indexOf(dragGroup)
    const to = ids.indexOf(targetId)
    if (from < 0 || to < 0) return
    ids.splice(to, 0, ids.splice(from, 1)[0])
    try { await api.reorderGroups(mode, ids); await load(); toast('分组顺序已更新') }
    catch (e: any) { toast(e.message, 'error') }
    finally { setDragGroup(null); setDragOver(null) }
  }

  const toggleSelect = (id: string) => setSelected(s => s.includes(id) ? s.filter(x => x !== id) : [...s, id])

  const doMove = () => run(async () => {
    if (!moveIds?.length) return
    const target = moveTarget === '__none__' ? '' : moveTarget
    try {
      if (moveIds.length === 1) await api.moveFile(moveIds[0], target)
      else await api.moveFiles(moveIds, target)
      setMoveIds(null); await load(); toast('已更新分组')
    } catch (e: any) { toast(e.message, 'error') }
  })

  const openMove = (ids: string[]) => {
    setMoveIds(ids)
    // 默认目标取文件当前分组；「全部分组」视图里直接点确定不应把文件移到未分组
    const currentGroup = files.find(f => f.id === ids[0])?.group_id
    setMoveTarget(currentGroup || (group && !ungrouped ? group : '__none__'))
  }

  const groupOptions = [
    { value: '__none__', label: '未分组' },
    ...groups.map(g => ({ value: g.id, label: g.name })),
  ]

  const allCount = totalCount

  return (
    <div className="layout">
      <div className="main-col">
        <div className="toolbar">
          <input className="input" placeholder="新分组名" value={newGroup}
            onChange={e => setNewGroup(e.target.value)} onKeyDown={e => e.key === 'Enter' && void addGroup()} style={{ width: 160 }} />
          <button className="btn" onClick={() => void addGroup()}>建分组</button>
          <label className="btn btn-primary" style={{ marginLeft: 'auto' }}>
            上传文件
            <input type="file" multiple hidden onChange={e => e.target.files && void uploadFiles(e.target.files)} />
          </label>
          <ViewSwitch value={view} onChange={switchView} />
        </div>

        <div className="tree-layout">
          <div className="tree-panel">
            <div className="tree-title">分组目录</div>
            <button className={`tree-item ${!group && !ungrouped ? 'is-active' : ''}`}
              onClick={() => { setGroup(''); setUngrouped(false) }}>
              <span className="tw">▸</span>全部分组<span className="cnt">{allCount}</span>
            </button>
            <button className={`tree-item ${ungrouped ? 'is-active' : ''}`}
              onClick={() => { setGroup(''); setUngrouped(true) }}>
              <span className="tw">▸</span>未分组
            </button>
            {groups.map(g => (
              <div key={g.id} role="button" tabIndex={0}
                className={`tree-item file-group-row ${group === g.id && !ungrouped ? 'is-active' : ''} ${dragOver === g.id ? 'is-dragover' : ''}`}
                draggable
                onDragStart={() => setDragGroup(g.id)}
                onDragOver={e => { e.preventDefault(); setDragOver(g.id) }}
                onDragLeave={() => setDragOver(null)}
                onDrop={e => { e.preventDefault(); void dropGroup(g.id) }}
                onDragEnd={() => { setDragGroup(null); setDragOver(null) }}
                onClick={() => { setGroup(g.id); setUngrouped(false) }}
                onKeyDown={e => { if (e.key === 'Enter') { setGroup(g.id); setUngrouped(false) } }}>
                <span className="tw">⠿</span>
                <span style={{ flex: 1 }}>{g.name}</span>
                <span className="cnt">{g.file_count || 0}</span>
                <button type="button" className="icon-btn" title="重命名" aria-label="重命名分组"
                  onClick={e => { e.stopPropagation(); setRename(g); setRenameValue(g.name) }}>✎</button>
                <button type="button" className="icon-btn" title="删除分组" aria-label="删除分组"
                  onClick={e => { e.stopPropagation(); setConfirmGroup(g) }}>✕</button>
              </div>
            ))}
            {groups.length === 0 && <div className="paste-hint" style={{ padding: '4px 8px' }}>暂无分组，顶部可新建</div>}
          </div>

          <div>
            <div className={`card upload-drop ${dragFile ? 'is-dragging' : ''}`}
              onDragOver={e => { e.preventDefault(); setDragFile(true) }}
              onDragLeave={() => setDragFile(false)}
              onDrop={e => { e.preventDefault(); setDragFile(false); if (e.dataTransfer.files.length) void uploadFiles(e.dataTransfer.files) }}>
              <div className="paste-hint" style={{ textAlign: 'center' }}>
                拖拽文件、点击「上传文件」{mode === 'vault' ? '' : '，或直接粘贴截图'} · 当前目标：{ungrouped ? '未分组' : (groups.find(g => g.id === group)?.name || '全部分组（未分组）')}
              </div>
            </div>

            {selected.length > 0 && <div className="batch-bar">
              <span>已选 {selected.length} 项</span>
              <button className="btn btn-sm btn-primary" onClick={() => openMove(selected)}>批量改组</button>
              <button className="btn btn-sm" onClick={() => setSelected([])}>取消选择</button>
            </div>}

            {loadedFor !== mode ? null : files.length === 0 ? <div className="empty">该分组暂无文件</div> : view === 'grid' ? (
              <div className="scroll-list"><div className="thumb-grid">
                {files.map(f => (
                  <div key={f.id} className="thumb">
                    <input type="checkbox" className="file-check" aria-label={`选择 ${f.original_name}`}
                      checked={selected.includes(f.id)} onChange={() => toggleSelect(f.id)} />
                    <div className={`file-thumb-click ${isPreviewable(f.mime) ? 'is-zoomable' : ''}`}
                      onClick={() => isPreviewable(f.mime) && setPreview(f)}>
                      {isImage(f.mime)
                        ? <img src={`/api/files/${f.id}/preview`} alt={f.original_name} />
                        : <div className="thumb-file">{kindLabel(f.mime)}</div>}
                    </div>
                    <div className="thumb-meta">
                      <div title={f.original_name} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.original_name}</div>
                      <div className="thumb-actions">
                        {isPreviewable(f.mime) && <button className="btn btn-sm" onClick={() => setPreview(f)}>预览</button>}
                        <button className="btn btn-sm" onClick={() => openMove([f.id])}>改组</button>
                        <a className="btn btn-sm" href={`/api/files/${f.id}/download`}>下载</a>
                        <button className="btn btn-sm btn-danger" onClick={() => setConfirmFile(f)}>删除</button>
                      </div>
                    </div>
                  </div>
                ))}
              </div></div>
            ) : (
              <div className="table-scroll scroll-list"><table className="table files-table">
                <thead><tr><th>#</th><th>名称</th><th>类型</th><th>分组</th><th>大小</th><th>上传时间</th><th>操作</th></tr></thead>
                <tbody>{files.map((f, i) => (
                  <tr key={f.id}>
                    <td className="rownum">{String(i + 1).padStart(2, '0')}</td>
                    <td>
                      <input type="checkbox" className="file-check-inline" aria-label={`选择 ${f.original_name}`}
                        checked={selected.includes(f.id)} onChange={() => toggleSelect(f.id)} />
                      {f.original_name}
                    </td>
                    <td className="mono">{f.mime}</td>
                    <td>{f.group_id ? (groups.find(g => g.id === f.group_id)?.name || '—') : '未分组'}</td>
                    <td className="mono">{(f.size / 1024).toFixed(0)} KB</td>
                    <td className="mono">{f.uploaded_at?.slice(0, 10)}</td>
                    <td><div className="actions">
                      {isPreviewable(f.mime) && <button className="btn btn-sm" onClick={() => setPreview(f)}>预览</button>}
                      <button className="btn btn-sm" onClick={() => openMove([f.id])}>改组</button>
                      <a className="btn btn-sm" href={`/api/files/${f.id}/download`}>下载</a>
                      <button className="btn btn-sm btn-danger" onClick={() => setConfirmFile(f)}>删除</button>
                    </div></td>
                  </tr>
                ))}</tbody>
              </table></div>
            )}
          </div>
        </div>
      </div>
      <div className="side"><div className="paste-hint">{hint || '分组可拖动排序；文件支持预览、改组与批量移动。'}</div></div>

      {rename && <Modal title="重命名分组" onClose={() => setRename(null)}>
        <Field label="分组名"><input className="input" value={renameValue} onChange={e => setRenameValue(e.target.value)} /></Field>
        <div className="modal-foot">
          <button className="btn" onClick={() => setRename(null)}>取消</button>
          <button className="btn btn-primary" disabled={saving} onClick={() => void saveRename()}>{saving ? '保存中…' : '保存'}</button>
        </div>
      </Modal>}

      {confirmGroup && <Confirm text={`删除分组「${confirmGroup.name}」？组内文件会移到未分组，不会删除。`}
        onCancel={() => setConfirmGroup(null)}
        onConfirm={async () => {
          try { await api.deleteGroup(confirmGroup.id); setConfirmGroup(null); await load(); toast('分组已删除') }
          catch (e: any) { toast(e.message, 'error') }
        }} />}

      {confirmFile && <Confirm text={`删除文件「${confirmFile.original_name}」？`}
        onCancel={() => setConfirmFile(null)}
        onConfirm={async () => { await api.deleteFile(confirmFile.id); setConfirmFile(null); await load(); toast('已删除') }} />}

      {moveIds && <Modal title={moveIds.length === 1 ? '修改分组' : `批量移动 ${moveIds.length} 项`} onClose={() => setMoveIds(null)}>
        <Field label="目标分组"><Select value={moveTarget} options={groupOptions} onChange={setMoveTarget} /></Field>
        <div className="modal-foot">
          <button className="btn" onClick={() => setMoveIds(null)}>取消</button>
          <button className="btn btn-primary" disabled={saving} onClick={() => void doMove()}>{saving ? '处理中…' : '确定'}</button>
        </div>
      </Modal>}

      {preview && <FilePreviewModal file={preview} onClose={() => setPreview(null)} />}
    </div>
  )
}
