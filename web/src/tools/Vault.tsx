import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Confirm, toast } from '../components'

/** 私人档案：独立存储目录，分组即目录，左侧树 + 右侧文件 */
export function Vault() {
  const [files, setFiles] = useState<any[]>([])
  const [groups, setGroups] = useState<any[]>([])
  const [group, setGroup] = useState('')
  const [confirm, setConfirm] = useState<any>(null)
  const [newGroup, setNewGroup] = useState('')
  const [drag, setDrag] = useState(false)

  const load = async () => {
    const [f, g] = await Promise.all([api.listFiles('vault', group), api.listGroups('vault')])
    setFiles(f); setGroups(g)
  }
  useEffect(() => { load() }, [group])

  const upload = async (list: FileList | File[]) => {
    for (const file of Array.from(list)) {
      try { await api.upload(file, 'vault', group) } catch (e: any) { toast(`${file.name} 失败：${e.message}`) }
    }
    toast('已上传到私人档案'); await load()
  }

  const addGroup = async () => {
    if (!newGroup.trim()) return
    await api.createGroup(newGroup.trim(), 'vault'); setNewGroup(''); await load()
  }

  const previewable = (mime: string) => ['application/pdf', 'text/markdown', 'text/html'].includes(mime) || mime.startsWith('image/')

  return (
    <div className="layout">
      <div className="main-col">
        <div className="card" style={{ borderLeft: '3px solid var(--cinnabar)', marginBottom: 14 }}>
          <div className="paste-hint">私人档案使用独立存储目录，不与随记资料库共享。分组即目录，适合存放简历、证件等相对私密的数据。</div>
        </div>
        <div className="toolbar">
          <input className="input" placeholder="新分组" value={newGroup} onChange={e => setNewGroup(e.target.value)} onKeyDown={e => e.key === 'Enter' && addGroup()} style={{ width: 160 }} />
          <button className="btn" onClick={addGroup}>建分组</button>
          <label className="btn btn-primary" style={{ marginLeft: 'auto' }}>
            上传
            <input type="file" multiple hidden onChange={e => e.target.files && upload(e.target.files)} />
          </label>
        </div>

        {/* 分组树 + 文件区 */}
        <div className="tree-layout">
          <div className="tree-panel">
            <div className="tree-title">分组目录</div>
            <button className={`tree-item ${group === '' ? 'is-active' : ''}`} onClick={() => setGroup('')}>
              <span className="tw">▸</span>全部档案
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
              onDrop={e => { e.preventDefault(); setDrag(false); if (e.dataTransfer.files.length) upload(e.dataTransfer.files) }}
              style={{ borderStyle: drag ? 'solid' : 'dashed', borderColor: drag ? 'var(--cinnabar)' : 'var(--line)', marginBottom: 12 }}>
              <div className="paste-hint" style={{ textAlign: 'center' }}>拖拽文件或点击「上传」入库 · 上传到当前选中的分组</div>
            </div>
            {files.length === 0 ? <div className="empty">该分组为空</div> : <div className="table-scroll scroll-list"><table className="table">
              <thead><tr><th>#</th><th>名称</th><th>类型</th><th>大小</th><th>上传时间</th><th>操作</th></tr></thead>
              <tbody>{files.map((f, i) => <tr key={f.id}>
                <td className="rownum">{String(i + 1).padStart(2, '0')}</td>
                <td>{f.original_name}</td>
                <td className="mono">{f.mime}</td>
                <td className="mono">{(f.size / 1024).toFixed(0)} KB</td>
                <td className="mono">{f.uploaded_at?.slice(0, 10)}</td>
                <td><div className="actions">
                  {previewable(f.mime) && <a className="btn btn-sm" href={`/api/files/${f.id}/preview`} target="_blank">预览</a>}
                  <a className="btn btn-sm" href={`/api/files/${f.id}/download`}>下载</a>
                  <button className="btn btn-sm btn-danger" onClick={() => setConfirm(f)}>删除</button>
                </div></td>
              </tr>)}</tbody>
            </table></div>}
          </div>
        </div>
      </div>
      <div className="side"><div className="paste-hint">支持 PDF / 图 / MD / HTML 预览；docx / xlsx 等仅下载。分组相当于目录，左侧点选即可切换。</div></div>
      {confirm && <Confirm text={`删除「${confirm.original_name}」？`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.deleteFile(confirm.id); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}
