import React, { useEffect, useState } from 'react'
import { api } from '../api'
import type { Item } from '../types'
import { Modal, Field, Confirm, toast, SideCard } from '../components'

const EMPTY = { ip: '', port: '', username: '', password: '', purpose: '', note: '', env: '', expiry_date: '' }

export function Servers() {
  const [items, setItems] = useState<Item[]>([])
  const [q, setQ] = useState('')
  const [edit, setEdit] = useState<Item | null>(null)
  const [confirm, setConfirm] = useState<Item | null>(null)
  const [reveal, setReveal] = useState<Record<string, boolean>>({})

  const load = () => api.list('servers', { size: 500 }).then(r => setItems(r.items))
  useEffect(() => { load() }, [])

  const save = async () => {
    if (!edit) return
    if (!edit.ip?.trim()) { toast('IP 不能为空'); return }
    try {
      if (edit.id) await api.update('servers', edit.id, edit)
      else await api.create('servers', edit)
      setEdit(null); await load(); toast('已保存')
    } catch (e: any) { toast(e.message) }
  }

  const shown = items.filter(it => [it.ip, it.port, it.username, it.purpose, it.note].some(v => (v || '').toLowerCase().includes(q.toLowerCase())))
  const envs = items.reduce((m: any, i) => { const k = i.env || '未分类'; m[k] = (m[k] || 0) + 1; return m }, {})

  return (
    <div className="layout">
      <div className="main-col">
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <input className="input" placeholder="搜索 IP / 端口 / 账号 / 用途 / 备注" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className="btn btn-primary" onClick={() => setEdit({ ...EMPTY })}>＋ 新增</button>
        </div>
        {shown.length === 0 ? <div className="empty">尚无服务器记录 · 点右上角「新增」开始登记</div> : (
          <table className="table">
            <thead><tr><th>#</th><th>IP</th><th>端口</th><th>用户</th><th>密码</th><th>用途</th><th>环境</th><th>操作</th></tr></thead>
            <tbody>{shown.map((it, idx) => <tr key={it.id}>
              <td className="rownum">{String(idx + 1).padStart(2, '0')}</td>
              <td className="mono">{it.ip}</td><td className="mono">{it.port}</td><td className="mono">{it.username}</td>
              <td className="mono">{it.password ? (reveal[it.id!] ? it.password : '••••••') : '—'} {it.password && <button className="btn btn-sm" onClick={() => setReveal(r => ({ ...r, [it.id!]: !r[it.id!] }))}>{reveal[it.id!] ? '隐藏' : '显示'}</button>}</td>
              <td>{it.purpose}</td><td>{it.env || '—'}</td>
              <td><div className="actions">
                <button className="btn btn-sm" onClick={() => setEdit({ ...it })}>编辑</button>
                <button className="btn btn-sm" onClick={() => { navigator.clipboard.writeText(it.ip); toast('已复制 IP') }}>复制</button>
                <button className="btn btn-sm btn-danger" onClick={() => setConfirm(it)}>删除</button>
              </div></td>
            </tr>)}</tbody>
          </table>
        )}
      </div>
      <div className="side">
        <SideCard label="已登记" value={items.length} hint="台服务器" />
        <div className="card"><div className="metric-label" style={{ marginBottom: 8 }}>环境分布</div>
          {Object.entries(envs).map(([k, v]) => <div key={k} className="paste-hint" style={{ fontSize: 12 }}>{k} · {String(v)}</div>)}
        </div>
        <div className="paste-hint">密码加密存储；复制请谨慎。</div>
      </div>

      {edit && <Modal title={edit.id ? '编辑服务器' : '新增服务器'} onClose={() => setEdit(null)}>
        <div className="form-grid">
          <Field label="IP（必填）"><input className="input" value={edit.ip} onChange={e => setEdit({ ...edit, ip: e.target.value })} /></Field>
          <Field label="端口"><input className="input" value={edit.port} onChange={e => setEdit({ ...edit, port: e.target.value })} /></Field>
          <Field label="用户名"><input className="input" value={edit.username} onChange={e => setEdit({ ...edit, username: e.target.value })} /></Field>
          <Field label="环境"><select className="select" value={edit.env} onChange={e => setEdit({ ...edit, env: e.target.value })}><option value="">未分类</option><option>生产</option><option>测试</option><option>开发</option></select></Field>
          <Field label="密码"><input className="input" type="password" value={edit.password} onChange={e => setEdit({ ...edit, password: e.target.value })} placeholder="留空表示不改" /></Field>
          <Field label="到期日"><input className="input" type="date" value={edit.expiry_date} onChange={e => setEdit({ ...edit, expiry_date: e.target.value })} /></Field>
        </div>
        <Field label="用途"><input className="input" value={edit.purpose} onChange={e => setEdit({ ...edit, purpose: e.target.value })} /></Field>
        <Field label="备注"><textarea className="textarea" value={edit.note} onChange={e => setEdit({ ...edit, note: e.target.value })} /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" onClick={save}>保存</button></div>
      </Modal>}
      {confirm && <Confirm text={`确定删除 ${confirm.ip}？此操作不可撤销。`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('servers', confirm.id!); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}
