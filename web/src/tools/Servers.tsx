import React, { useEffect, useState } from 'react'
import { api } from '../api'
import type { Item } from '../types'
import { Modal, Field, Confirm, toast, SideCard, Select, DateField, CopyBtn, EyeIcon, PasteTextarea, useSaving, usePersistedState, persistedValue } from '../components'

const EMPTY = { ip: '', port: '', username: '', password: '', purpose: '', note: '', env: '', expiry_date: '', tags: '' }
const ENV_OPTS = [
  { value: '', label: '未分类' },
  { value: '生产', label: '生产' },
  { value: '测试', label: '测试' },
  { value: '开发', label: '开发' },
]

const parseTags = (s?: string) => (s || '').split(/[,，\s]+/).filter(Boolean)

export function Servers() {
  const [items, setItems] = useState<Item[]>([])
  const [q, setQ] = usePersistedState('wb.ui.v1.servers.q', '', persistedValue.text())
  const [activeTag, setActiveTag] = usePersistedState('wb.ui.v1.servers.activeTag', '', persistedValue.text(100))
  const [edit, setEdit] = useState<Item | null>(null)
  const [confirm, setConfirm] = useState<Item | null>(null)
  const [reveal, setReveal] = useState<Record<string, boolean>>({})
  const [clearPassword, setClearPassword] = useState(false)
  // 弹窗打开时原记录是否存过密码，避免勾选清除、密码框清空后选项跟着消失
  const [editHadPassword, setEditHadPassword] = useState(false)
  // 首次数据返回前不渲染空状态，避免切页瞬间闪一下「尚无服务器记录」
  const [loaded, setLoaded] = useState(false)

  const load = () => api.list('servers', { size: 500 }).then(r => {
    setItems(r.items)
    setActiveTag(t => {
      if (!t) return t
      const all = new Set<string>()
      r.items.forEach((it: Item) => parseTags(it.tags).forEach(x => all.add(x)))
      return all.has(t) ? t : ''
    })
  }).finally(() => setLoaded(true))
  useEffect(() => { load() }, [])

  const openNew = () => {
    setClearPassword(false); setEditHadPassword(false); setEdit({ ...EMPTY })
  }
  const openEdit = (it: Item) => {
    setClearPassword(false); setEditHadPassword(!!it.password); setEdit({ ...it })
  }

  const { saving, run } = useSaving()
  const save = () => run(async () => {
    if (!edit) return
    if (!edit.ip?.trim()) { toast('IP 不能为空'); return }
    const data: any = { ...edit }
    // 勾选清除时密码框已禁用并清空；再兜一层避免误清新输入的新密码
    if (edit.id && clearPassword && !String(edit.password || '').trim()) {
      data.password = ''
      data.clear_fields = ['password']
    }
    try {
      if (edit.id) await api.update('servers', edit.id, data)
      else await api.create('servers', data)
      setEdit(null); setClearPassword(false); setEditHadPassword(false); await load(); toast('已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })


  const tagCounts = items.reduce((m: any, it) => {
    parseTags(it.tags).forEach(t => { m[t] = (m[t] || 0) + 1 })
    return m
  }, {})
  const tags = Object.keys(tagCounts).sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const shown = items.filter(it => {
    const hitTag = !activeTag || parseTags(it.tags).includes(activeTag)
    const hitQ = !q || [it.ip, it.port, it.username, it.purpose, it.note, it.tags]
      .some(v => (v || '').toLowerCase().includes(q.toLowerCase()))
    return hitTag && hitQ
  })
  const envs = items.reduce((m: any, i) => { const k = i.env || '未分类'; m[k] = (m[k] || 0) + 1; return m }, {})

  return (
    <div className="layout">
      <div className="main-col">
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <input className="input" placeholder="搜索 IP / 端口 / 账号 / 用途 / 备注 / 标签" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className="btn btn-primary" aria-label="新建服务器记录" title="新建服务器记录" onClick={openNew}>＋ 新建</button>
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
        {!loaded ? null : shown.length === 0 ? <div className="empty">尚无服务器记录 · 点右上角「新建」开始登记</div> : (
          <div className="table-scroll scroll-list">
            <table className="table servers-table">
              <thead><tr><th className="rownum-head">#</th><th>IP</th><th>端口</th><th>用户</th><th>密码</th><th>标签</th><th>用途</th><th>环境</th><th>操作</th></tr></thead>
              <tbody>{shown.map((it, idx) => {
                const isReveal = !!reveal[it.id!]
                return (
                  <tr key={it.id}>
                    <td className="rownum">{String(idx + 1).padStart(2, '0')}</td>
                    <td><span className="copy-cell"><span className="mono">{it.ip}</span><CopyBtn text={it.ip} label="IP" /></span></td>
                    <td><span className="copy-cell"><span className="mono">{it.port || '—'}</span>{it.port && <CopyBtn text={it.port} label="端口" />}</span></td>
                    <td><span className="copy-cell"><span className="mono">{it.username || '—'}</span>{it.username && <CopyBtn text={it.username} label="用户名" />}</span></td>
                    <td>
                      <span className="copy-cell">
                        <span className="mono">{it.password ? (isReveal ? it.password : '••••••••') : '—'}</span>
                        {it.password && (
                          <span className="row-icons">
                            <button type="button" className="icon-btn reveal-btn"
                              title={isReveal ? '隐藏密码' : '显示密码'}
                              aria-label={isReveal ? '隐藏密码' : '显示密码'}
                              onClick={() => setReveal(r => ({ ...r, [it.id!]: !r[it.id!] }))}>
                              <EyeIcon revealed={isReveal} />
                            </button>
                            <CopyBtn text={it.password} label="密码" />
                          </span>
                        )}
                      </span>
                    </td>
                    <td>
                      <span className="tag-cell">
                        {parseTags(it.tags).map(t => <button type="button" key={t} className="tag-chip"
                          onClick={() => setActiveTag(t)}>{t}</button>)}
                        {!parseTags(it.tags).length && '—'}
                      </span>
                    </td>
                    <td>{it.purpose || '—'}</td>
                    <td>{it.env || '—'}</td>
                    <td><div className="actions">
                      <button className="btn btn-sm" onClick={() => openEdit(it)}>编辑</button>
                      <button className="btn btn-sm btn-danger" onClick={() => setConfirm(it)}>删除</button>
                    </div></td>
                  </tr>
                )
              })}</tbody>
            </table>
          </div>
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
          <Field label="IP（必填）"><input className="input" value={edit.ip || ''} onChange={e => setEdit({ ...edit, ip: e.target.value })} /></Field>
          <Field label="端口"><input className="input" value={edit.port || ''} onChange={e => setEdit({ ...edit, port: e.target.value })} /></Field>
          <Field label="用户名"><input className="input" value={edit.username || ''} onChange={e => setEdit({ ...edit, username: e.target.value })} /></Field>
          <Field label="环境"><Select value={edit.env || ''} options={ENV_OPTS} onChange={v => setEdit({ ...edit, env: v })} placeholder="未分类" /></Field>
          <Field label="密码"><input className="input" type="password" value={edit.password || ''}
            disabled={clearPassword}
            placeholder={clearPassword ? '已勾选清除，保存后不再保留密码' : (edit.id ? '留空表示不改' : '可留空')}
            onChange={e => setEdit({ ...edit, password: e.target.value })} /></Field>
          <Field label="到期日"><DateField value={edit.expiry_date || ''} onChange={v => setEdit({ ...edit, expiry_date: v })} placeholder="选择日期" /></Field>
        </div>
        {edit.id && editHadPassword && <label className="clear-secret">
          <input type="checkbox" checked={clearPassword}
            onChange={e => {
              const checked = e.target.checked
              setClearPassword(checked)
              setEdit((cur: any) => ({ ...cur, password: checked ? '' : cur.password }))
            }} />
          清除已存密码（勾选后不再接受新密码）
        </label>}
        <Field label="标签"><input className="input" value={edit.tags || ''} onChange={e => setEdit({ ...edit, tags: e.target.value })} placeholder="多个标签用逗号分隔，例如：生产, 核心" /></Field>
        <Field label="用途"><input className="input" value={edit.purpose || ''} onChange={e => setEdit({ ...edit, purpose: e.target.value })} /></Field>
        <Field label="备注"><PasteTextarea value={edit.note || ''} onChange={v => setEdit({ ...edit, note: v })} rows={5} /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button></div>
      </Modal>}
      {confirm && <Confirm text={`确定删除 ${confirm.ip}？此操作不可撤销。`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('servers', confirm.id!); setConfirm(null); await load(); toast('已删除') }} />}
    </div>
  )
}
