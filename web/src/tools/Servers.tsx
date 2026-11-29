import React, { useEffect, useState } from 'react'
import { api } from '../api'
import type { Item } from '../types'
import { Modal, Field, Confirm, Pager, toast, SideCard, Select, DateField, CopyBtn, EyeIcon, PasteTextarea, TagField, TagTabs, parseTags, usePagedList, useSaving, usePersistedState, persistedValue } from '../components'

const EMPTY = { ip: '', port: '', username: '', password: '', purpose: '', note: '', env: '', expiry_date: '', tags: '' }
const ENV_OPTS = [
  { value: '', label: '未分类' },
  { value: '生产', label: '生产' },
  { value: '测试', label: '测试' },
  { value: '开发', label: '开发' },
]

export function Servers() {
  const [q, setQ] = usePersistedState('wb.ui.v1.servers.q', '', persistedValue.text())
  const [activeTag, setActiveTag] = usePersistedState('wb.ui.v1.servers.activeTag', '', persistedValue.text(100))
  const [edit, setEdit] = useState<Item | null>(null)
  const [confirm, setConfirm] = useState<Item | null>(null)
  const [reveal, setReveal] = useState<Record<string, boolean>>({})
  const [clearPassword, setClearPassword] = useState(false)
  // 弹窗打开时原记录是否存过密码，避免勾选清除、密码框清空后选项跟着消失
  const [editHadPassword, setEditHadPassword] = useState(false)

  const { items, page, offset, slice, pagerProps, loaded, meta, metaReady, reload } = usePagedList<Item>('servers',
    { q, tag: activeTag }, 'wb.ui.v1.servers', [q, activeTag])
  useEffect(() => {
    if (metaReady && activeTag && !meta.all_tags.includes(activeTag)) setActiveTag('')
  }, [metaReady, meta.all_tags, activeTag, setActiveTag])

  const openNew = () => {
    setClearPassword(false); setEditHadPassword(false); setEdit({ ...EMPTY, tags: activeTag })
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
      setEdit(null); setClearPassword(false); setEditHadPassword(false); reload(); toast('已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })


  const tagCounts = meta.tags
  const allTags = meta.all_tags
  const pageRows = slice(items)
  const envs = Object.entries(meta.envs).reduce((m: Record<string, number>, [k, v]) => {
    m[k || '未分类'] = Number(v)
    return m
  }, {})

  return (
    <div className="layout">
      <div className="main-col">
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <input className="input" placeholder="搜索 IP / 端口 / 账号 / 用途 / 备注 / 标签" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className="btn btn-primary" aria-label="新建服务器记录" title="新建服务器记录" onClick={openNew}>＋ 新建</button>
        </div>
        <TagTabs tags={allTags} counts={tagCounts} total={meta.total} active={activeTag}
          onSelect={setActiveTag} orderKey="wb.ui.v1.servers.tagOrder" />
        {!loaded ? null : items.length === 0 ? <div className="empty">尚无服务器记录 · 点右上角「新建」开始登记</div> : (
          <div className="table-scroll scroll-list" key={page}>
            <table className="table servers-table">
              <thead><tr><th className="rownum-head">#</th><th>IP</th><th>端口</th><th>用户</th><th>密码</th><th>标签</th><th>用途</th><th>环境</th><th>操作</th></tr></thead>
              <tbody>{pageRows.map((it, idx) => {
                const isReveal = !!reveal[it.id!]
                return (
                  <tr key={it.id}>
                    <td className="rownum">{String(offset + idx + 1).padStart(2, '0')}</td>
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
        {loaded && <Pager {...pagerProps} />}
      </div>
      <div className="side">
        <SideCard label="已登记" value={meta.total_all} hint="台服务器" />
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
        <TagField value={edit.tags || ''} existing={allTags}
          placeholder="多个标签用逗号分隔，例如：生产, 核心" onChange={v => setEdit({ ...edit, tags: v })} />
        <Field label="用途"><input className="input" value={edit.purpose || ''} onChange={e => setEdit({ ...edit, purpose: e.target.value })} /></Field>
        <Field label="备注"><PasteTextarea value={edit.note || ''} onChange={v => setEdit({ ...edit, note: v })} rows={5} /></Field>
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button></div>
      </Modal>}
      {confirm && <Confirm text={`确定删除 ${confirm.ip}？此操作不可撤销。`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('servers', confirm.id!); setConfirm(null); reload(); toast('已删除') }} />}
    </div>
  )
}
