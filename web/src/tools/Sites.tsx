import React, { useEffect, useState } from 'react'
import { api } from '../api'
import type { Item } from '../types'
import { Modal, Field, Confirm, Subtabs, SideCard, PasteTextarea, Select, CopyBtn, EyeIcon, toast, useSaving, usePersistedState, persistedValue } from '../components'

const EMPTY = { name: '', url: '', username: '', password: '', scope: 'personal', tags: '', note: '' }
const SCOPE_TABS = [{ key: 'personal', label: '个人' }, { key: 'work', label: '工作' }]
const SCOPE_OPTS = [{ value: 'personal', label: '个人' }, { value: 'work', label: '工作' }]
const parseTags = (s?: string) => (s || '').split(/[,，\s]+/).filter(Boolean)

/** 渲染成 <a> 之前再校验一次协议，防历史脏数据或直接改库写入 javascript: */
function safeUrl(raw: any): string {
  const url = String(raw || '').trim()
  if (!/^https?:\/\/[^\s]+$/i.test(url)) return ''
  try {
    const p = new URL(url)
    return p.protocol === 'http:' || p.protocol === 'https:' ? url : ''
  } catch { return '' }
}

function hostOf(url: string): string {
  try { return new URL(url).host } catch { return url }
}

function initialOf(name: string): string {
  const s = String(name || '').trim()
  return s ? Array.from(s)[0].toUpperCase() : '·'
}

/** 用名称生成稳定的柔和配色，不请求站点 favicon，避免外链泄露访问记录。 */
function toneOf(name: string): number {
  return Array.from(String(name || '')).reduce((n, ch) => n + (ch.codePointAt(0) || 0), 0) % 5
}

/** 站点簿：常用入口 + 账号信息；卡片点击在新标签页打开，密码加密存储、按需查看。 */
export function Sites() {
  const [items, setItems] = useState<Item[]>([])
  const [scope, setScope] = usePersistedState('wb.ui.v1.sites.scope', 'personal', persistedValue.oneOf('personal', 'work'))
  const [activeTag, setActiveTag] = usePersistedState('wb.ui.v1.sites.activeTag', '', persistedValue.text(100))
  const [q, setQ] = usePersistedState('wb.ui.v1.sites.q', '', persistedValue.text())
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<Item | null>(null)
  const [reveal, setReveal] = useState<Record<string, boolean>>({})
  const [clearPassword, setClearPassword] = useState(false)
  // 首屏数据返回前不渲染空状态，避免切页瞬间闪一下「暂无站点」
  const [loaded, setLoaded] = useState(false)

  const load = () => api.list('sites', { size: 500 }).then(r => {
    setItems(r.items)
    // 最后一个带该标签的站点被删掉后，筛选条件自动回到「全部」
    setActiveTag(t => {
      if (!t) return t
      const all = new Set<string>()
      r.items.forEach((it: Item) => parseTags(it.tags).forEach(x => all.add(x)))
      return all.has(t) ? t : ''
    })
  }).finally(() => setLoaded(true))
  useEffect(() => { load() }, [])

  const { saving, run } = useSaving()
  const save = () => run(async () => {
    if (!edit) return
    const name = String(edit.name || '').trim()
    const url = safeUrl(edit.url)
    if (!name) { toast('站点名称不能为空', 'error'); return }
    if (!url) { toast('链接需以 http:// 或 https:// 开头', 'error'); return }
    const payload: any = { ...edit, name, url, scope: edit.scope || 'personal' }
    if (edit.id && clearPassword) {
      payload.password = ''
      payload.clear_fields = ['password']
    }
    try {
      if (edit.id) await api.update('sites', edit.id, payload)
      else await api.create('sites', payload)
      setEdit(null); setClearPassword(false); await load(); toast('已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })

  const openNew = () => { setClearPassword(false); setEdit({ ...EMPTY, scope }) }
  const openEdit = (it: Item) => { setClearPassword(false); setEdit({ ...it }) }

  const scoped = items.filter(it => (it.scope || 'personal') === scope)
  const tagCounts = scoped.reduce((m: Record<string, number>, it) => {
    parseTags(it.tags).forEach(t => { m[t] = (m[t] || 0) + 1 })
    return m
  }, {})
  const tags = Object.keys(tagCounts).sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const needle = q.toLowerCase()
  const shown = scoped.filter(it => {
    const hitTag = !activeTag || parseTags(it.tags).includes(activeTag)
    const hitQ = !needle || [it.name, it.url, it.username, it.tags, it.note]
      .some(v => String(v || '').toLowerCase().includes(needle))
    return hitTag && hitQ
  })

  return (
    <div className="layout">
      <div className="main-col">
        <Subtabs items={SCOPE_TABS} value={scope} onChange={setScope} />
        <div className="toolbar">
          <input className="input" placeholder="搜索名称 / 链接 / 账号 / 标签" value={q}
            onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className="btn btn-primary" aria-label="新建站点" title="新建站点" onClick={openNew}>＋ 新建</button>
        </div>
        {tags.length > 0 && (
          <div className="subtabs tag-tabs" role="tablist" aria-label="标签筛选">
            <button type="button" role="tab" aria-selected={activeTag === ''}
              className={`subtab ${activeTag === '' ? 'active' : ''}`} onClick={() => setActiveTag('')}>
              全部<span className="cnt">{scoped.length}</span>
            </button>
            {tags.map(t => (
              <button type="button" role="tab" key={t} aria-selected={activeTag === t}
                className={`subtab ${activeTag === t ? 'active' : ''}`} onClick={() => setActiveTag(t)}>
                {t}<span className="cnt">{tagCounts[t]}</span>
              </button>
            ))}
          </div>
        )}
        {!loaded ? null : shown.length === 0 ? (
          <div className="empty">该归属下暂无站点 · 点右上角「新建」登记一个常用入口</div>
        ) : (
          <div className="scroll-list site-grid">
            {shown.map(it => {
              const url = safeUrl(it.url)
              const tagsOf = parseTags(it.tags)
              const isReveal = !!reveal[it.id!]
              return (
                <div className="card site-card" key={it.id}>
                  {url ? (
                    <a className="site-card-main" href={url} target="_blank" rel="noopener noreferrer"
                      title={`在新标签页打开 ${it.name}`}>
                      <span className={`site-logo tone-${toneOf(it.name)}`} aria-hidden="true">{initialOf(it.name)}</span>
                      <span className="site-card-info">
                        <strong className="site-name">{it.name}</strong>
                        <span className="site-host mono">{hostOf(url)}</span>
                      </span>
                      <span className="site-external" aria-hidden="true">↗</span>
                    </a>
                  ) : (
                    <div className="site-card-main is-invalid">
                      <span className="site-logo" aria-hidden="true">!</span>
                      <span className="site-card-info">
                        <strong className="site-name">{it.name}</strong>
                        <span className="site-host">链接不可用，请编辑修正</span>
                      </span>
                    </div>
                  )}
                  {(tagsOf.length > 0 || it.username || it.password) && <div className="site-meta">
                    {tagsOf.length > 0 && <div className="site-tags">
                      {tagsOf.map(t => <button type="button" key={t} className="tag-chip"
                        onClick={() => setActiveTag(t)}>{t}</button>)}
                    </div>}
                    {it.username && <div className="site-account-row">
                      <span className="site-account-label">账号</span>
                      <span className="mono site-account-value" title={it.username}>{it.username}</span>
                      <CopyBtn text={it.username} label="用户名" />
                    </div>}
                    {it.password && <div className="site-account-row">
                      <span className="site-account-label">密码</span>
                      <span className="mono site-account-value">{isReveal ? it.password : '••••••••'}</span>
                      <button type="button" className="icon-btn reveal-btn"
                        title={isReveal ? '隐藏密码' : '显示密码'} aria-label={isReveal ? '隐藏密码' : '显示密码'}
                        onClick={() => setReveal(r => ({ ...r, [it.id!]: !r[it.id!] }))}>
                        <EyeIcon revealed={isReveal} />
                      </button>
                      <CopyBtn text={it.password} label="密码" />
                    </div>}
                  </div>}
                  <div className="site-card-actions">
                    <button type="button" className="btn btn-sm" onClick={() => openEdit(it)}>编辑</button>
                    <button type="button" className="btn btn-sm btn-danger" onClick={() => setConfirm(it)}>删除</button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
      <div className="side">
        <SideCard label="站点数" value={scoped.length} hint={scope === 'personal' ? '个人' : '工作'} />
        <div className="card">
          <div className="metric-label" style={{ marginBottom: 8 }}>归属分布</div>
          {SCOPE_TABS.map(o => <div className="paste-hint" key={o.key} style={{ fontSize: 12 }}>
            {o.label} · {items.filter(it => (it.scope || 'personal') === o.key).length}
          </div>)}
        </div>
        <div className="paste-hint">点击卡片空白处会在新标签页打开站点；账号密码加密存储，默认掩码显示，点眼睛可查看、可复制。标签点一下即可筛选。</div>
      </div>

      {edit && <Modal title={edit.id ? '编辑站点' : '新增站点'} onClose={() => setEdit(null)}>
        <div className="form-grid">
          <Field label="名称"><input className="input" value={edit.name || ''} placeholder="例如：我的博客"
            onChange={e => setEdit({ ...edit, name: e.target.value })} /></Field>
          <Field label="归属"><Select value={edit.scope || 'personal'} options={SCOPE_OPTS}
            onChange={v => setEdit({ ...edit, scope: v })} /></Field>
        </div>
        <Field label="链接"><input className="input mono" value={edit.url || ''} placeholder="https://ixinglan.com"
          onChange={e => setEdit({ ...edit, url: e.target.value })} /></Field>
        <div className="form-grid">
          <Field label="用户名"><input className="input" value={edit.username || ''} placeholder="可留空"
            onChange={e => setEdit({ ...edit, username: e.target.value })} /></Field>
          <Field label="密码"><input className="input" type="password" value={edit.password || ''}
            placeholder={edit.id ? '留空表示不改' : '可留空'}
            onChange={e => setEdit({ ...edit, password: e.target.value })} /></Field>
        </div>
        {edit.id && edit.password && <label className="site-clear-pwd">
          <input type="checkbox" checked={clearPassword} onChange={e => setClearPassword(e.target.checked)} />
          清除已存密码
        </label>}
        <Field label="标签"><input className="input" value={edit.tags || ''} placeholder="多个标签用逗号分隔，例如：博客, 常用"
          onChange={e => setEdit({ ...edit, tags: e.target.value })} /></Field>
        <Field label="备注 / 附图"><PasteTextarea value={edit.note || ''} rows={4}
          onChange={v => setEdit({ ...edit, note: v })} /></Field>
        <div className="modal-foot">
          <button className="btn" onClick={() => setEdit(null)}>取消</button>
          <button className="btn btn-primary" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button>
        </div>
      </Modal>}
      {confirm && <Confirm text={`确定删除站点「${confirm.name}」？`} onCancel={() => setConfirm(null)}
        onConfirm={async () => {
          await api.remove('sites', confirm.id!); setConfirm(null); await load(); toast('已删除')
        }} />}
    </div>
  )
}
