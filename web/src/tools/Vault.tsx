import React, { useEffect, useState } from 'react'
import { api } from '../api'
import { Confirm, toast } from '../components'

/** 私人档案：独立存储目录，不与其他资料混显 */
export function Vault() {
  const [files, setFiles] = useState<any[]>([])
  const [groups, setGroups] = useState<any[]>([])
  const [group, setGroup] = useState('')
  const [confirm, setConfirm] = useState<any>(null)
  const [newGroup, setNewGroup] = useState('')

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
          <div className="paste-hint">私人档案使用独立存储目录，不与随记资料库共享。适合存放简历、证件等相对私密的数据。</div>
        </div>
        <div className="toolbar">
          <select className="select" value={group} onChange={e => setGroup(e.target.value)}>
            <option value="">全部分组</option>{groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
          <input className="input" placeholder="新分组" value={newGroup} onChange={e => setNewGroup(e.target.value)} onKeyDown={e => e.key === 'Enter' && addGroup()} style={{ width: 130 }} />
          <button className="btn" onClick={addGroup}>建分组</button>
          <label className="btn btn-primary" style={{ marginLeft: 'auto' }}>
            上传
            <input type="file" multiple hidden onChange={e => e.target.files && upload(e.target.files)} />
          </label>
        </div>
        {files.length === 0 ? <div className="empty">私人档案为空</div> : <table className="table">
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
        </table>}
      </div>
      <div className="side"><div className="paste-hint">支持 PDF / 图 / MD / HTML 预览；docx / xlsx 等仅下载。</div></div>
      {confirm && <Confirm text={`删除「${confirm.original_name}」？`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.deleteFile(confirm.id); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}
