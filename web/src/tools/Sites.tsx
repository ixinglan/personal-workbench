import React, { useEffect, useState } from 'react'
import { api } from '../api'
import type { Item } from '../types'
import { Modal, Field, Confirm, Pager, Subtabs, SideCard, PasteTextarea, Select, CopyBtn, EyeIcon, TagField, TagTabs, collectTags, parseTags, toast, usePagination, useSaving, usePersistedState, persistedValue } from '../components'

const EMPTY = { name: '', url: '', local_path: '', username: '', password: '', scope: 'personal', tags: '', note: '', sort_order: '' }
const SCOPE_TABS = [{ key: 'personal', label: '个人' }, { key: 'work', label: '工作' }]
const SCOPE_OPTS = [{ value: 'personal', label: '个人' }, { value: 'work', label: '工作' }]
const SITE_URL_MAX = 2000
const SITE_PATH_MAX = 1000

/** 与后端 _valid_site_url 同规则：渲染成 <a> 之前再校验一次，防脏数据写入 javascript: */
function safeUrl(raw: any): string {
  const url = String(raw || '').trim()
  if (!url || url.length > SITE_URL_MAX || url.includes('\\') || !/^https?:\/\/[^\s]+$/i.test(url)) return ''
  try {
    const p = new URL(url)
    // 浏览器 URL 解析会拒掉非法端口/IPv6，后端同步拒绝；userinfo 两边都不允许
    return (p.protocol === 'http:' || p.protocol === 'https:') && !p.username && !p.password ? url : ''
  } catch { return '' }
}

function hostOf(url: string): string {
  try { return new URL(url).host } catch { return url }
}

/** 本地静态地址不提供跳转（卡片给复制按钮，由用户自行打开）；远程仍走协议白名单 */
function siteHref(it: any): string {
  if (String(it.local_path || '').trim()) return ''
  return safeUrl(it.url)
}

function siteSubtitle(it: any): string {
  const local = String(it.local_path || '').trim()
  if (local) {
    const parts = local.replace(/^file:\/\//i, '').split('/').filter(Boolean)
    return `本地 · ${parts[parts.length - 1] || local}`
  }
  return hostOf(safeUrl(it.url))
}

/** 复制登记的原始静态地址，由用户自行在本机打开 */
async function copyAddress(path: string) {
  try {
    await navigator.clipboard.writeText(path)
    toast('静态地址已复制')
  } catch { toast('复制失败，请检查浏览器剪贴板权限', 'error') }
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
  const [view, setView] = usePersistedState('wb.ui.v1.sites.view', 'card', persistedValue.oneOf('card', 'list'))
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<Item | null>(null)
  const [reveal, setReveal] = useState<Record<string, boolean>>({})
  const [dragId, setDragId] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState<string | null>(null)
  const [clearPassword, setClearPassword] = useState(false)
  // 弹窗打开时原记录是否存过密码：勾选「清除」会清空密码框，不能再用它判断是否显示该选项
  const [editHadPassword, setEditHadPassword] = useState(false)
  // 首屏数据返回前不渲染空状态，避免切页瞬间闪一下「暂无站点」
  const [loaded, setLoaded] = useState(false)

  const load = () => api.list('sites', { size: 500 }).then(r => setItems(r.items))
    .finally(() => setLoaded(true))
  useEffect(() => { load() }, [])
  // 标签只在当前归属下有效：切归属、删掉或改掉最后一个同名标签后自动回到「全部」，
  // 避免筛选条件残留导致整页假空、标签栏还没有任何高亮项
  useEffect(() => {
    if (!loaded || !activeTag) return
    const exists = items.some(it => (it.scope || 'personal') === scope && parseTags(it.tags).includes(activeTag))
    if (!exists) setActiveTag('')
  }, [loaded, items, scope, activeTag, setActiveTag])

  const { saving, run } = useSaving()
  const save = () => run(async () => {
    if (!edit) return
    const name = String(edit.name || '').trim()
    const rawUrl = String(edit.url || '').trim()
    const url = rawUrl ? safeUrl(edit.url) : ''
    // 从聊天/Finder 复制的路径常带中英文引号，保存前统一剥离
    const localPath = String(edit.local_path || '').trim().replace(/^[“”‘’"']+|[“”‘’"']+$/g, '')
    if (!name) { toast('站点名称不能为空', 'error'); return }
    if (rawUrl && !url) {
      toast(rawUrl.length > SITE_URL_MAX
        ? `链接不能超过 ${SITE_URL_MAX} 个字符`
        : '链接需是完整的 http:// 或 https:// 地址', 'error')
      return
    }
    if (!url && !localPath) { toast('请填写站点链接或本地 HTML 路径', 'error'); return }
    if (localPath.length > SITE_PATH_MAX) { toast(`本地路径不能超过 ${SITE_PATH_MAX} 个字符`, 'error'); return }
    if (localPath && !/^(\/|~|file:\/\/)/i.test(localPath)) {
      toast('本地路径需以 /、~ 或 file:// 开头', 'error'); return
    }
    if (orderError) { toast(orderError, 'error'); return }
    const payload: any = { ...edit, name, url, local_path: localPath, scope: edit.scope || 'personal', sort_order: Number(edit.sort_order) }
    // 勾选清除时密码框已禁用并清空；再兜一层，避免状态不同步把刚输入的新密码清掉
    if (edit.id && clearPassword && !String(edit.password || '').trim()) {
      payload.password = ''
      payload.clear_fields = ['password']
    }
    try {
      if (edit.id) await api.update('sites', edit.id, payload)
      else await api.create('sites', payload)
      setEdit(null); setClearPassword(false); setEditHadPassword(false); await load(); toast('已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })

  const openNew = () => {
    setClearPassword(false); setEditHadPassword(false); setEdit({ ...EMPTY, scope, tags: activeTag })
  }
  const openEdit = (it: Item) => {
    setClearPassword(false); setEditHadPassword(!!it.password); setEdit({ ...it })
  }

  const scoped = items.filter(it => (it.scope || 'personal') === scope)
  const tagCounts = scoped.reduce((m: Record<string, number>, it) => {
    parseTags(it.tags).forEach(t => { m[t] = (m[t] || 0) + 1 })
    return m
  }, {})
  // 标签栏按当前归属显示，表单快填则列出全模块已有标签，方便跨归属复用
  const scopedTags = Object.keys(tagCounts)
  const allTags = collectTags(items)
  const needle = q.toLowerCase()
  const shown = scoped.filter(it => {
    const hitTag = !activeTag || parseTags(it.tags).includes(activeTag)
    const hitQ = !needle || [it.name, it.url, it.local_path, it.username, it.tags, it.note]
      .some(v => String(v || '').toLowerCase().includes(needle))
    return hitTag && hitQ
  })
  const { page, offset, slice, pagerProps } = usePagination(shown.length, `wb.ui.v1.sites.${scope}`, [q, activeTag])
  const pageRows = slice(shown)

  // 序号在归属内唯一：只提示建议值，输入冲突即时提示
  const maxOrder = scoped.reduce((n, it) => Math.max(n, Number(it.sort_order) || 0), 0)
  const suggested = maxOrder + 1
  const orderRaw = String(edit?.sort_order ?? '').trim()
  const orderNum = Number(orderRaw)
  const orderConflict = edit && /^\d+$/.test(orderRaw) && orderNum > 0
    ? items.find(it => it.id !== edit.id && (it.scope || 'personal') === (edit.scope || 'personal') && Number(it.sort_order) === orderNum)
    : null
  const orderError = !edit ? '' : !/^\d+$/.test(orderRaw) || orderNum <= 0
    ? '请输入正整数排序序号'
    : orderConflict ? `序号 ${orderNum} 已被「${orderConflict.name || '其它站点'}」占用` : ''

  /** 按住手柄拖动卡片：提交当前归属的全部 id（不是筛选后的可见子集） */
  const dropCard = async (targetId: string) => {
    if (!dragId || dragId === targetId) return
    const ids = scoped.map(it => it.id!)
    const from = ids.indexOf(dragId), to = ids.indexOf(targetId)
    if (from < 0 || to < 0) return
    ids.splice(to, 0, ids.splice(from, 1)[0])
    try {
      await api.reorderItems('sites', ids, scope)
      await load(); toast('排序已更新')
    } catch (e: any) { toast(e.message, 'error') }
    finally { setDragId(null); setDragOver(null) }
  }

  return (
    <div className="layout">
      <div className="main-col">
        <Subtabs items={SCOPE_TABS} value={scope} onChange={v => { setScope(v); setActiveTag('') }} />
        <div className="toolbar">
          <input className="input" placeholder="搜索名称 / 链接 / 本地路径 / 账号 / 标签" value={q}
            onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className="btn btn-primary" aria-label="新建站点" title="新建站点" onClick={openNew}>＋ 新建</button>
          <div className="seg-tabs" role="group" aria-label="展示方式">
            <button type="button" className={`seg-tab ${view === 'card' ? 'active' : ''}`}
              aria-pressed={view === 'card'} onClick={() => setView('card')}>卡片</button>
            <button type="button" className={`seg-tab ${view === 'list' ? 'active' : ''}`}
              aria-pressed={view === 'list'} onClick={() => setView('list')}>列表</button>
          </div>
        </div>
        {/* key 随归属变化：每个归属的标签顺序各自持久化，切换时重新读取对应偏好 */}
        <TagTabs key={scope} tags={scopedTags} counts={tagCounts} total={scoped.length} active={activeTag}
          onSelect={setActiveTag} orderKey={`wb.ui.v1.sites.${scope}.tagOrder`} />
        {!loaded ? null : shown.length === 0 ? (
          <div className="empty">该归属下暂无站点 · 点右上角「新建」登记一个常用入口</div>
        ) : view === 'card' ? (
          <div className="scroll-list site-grid" key={page}>
            {pageRows.map(it => {
              const href = siteHref(it)
              const localPath = String(it.local_path || '').trim()
              const isLocal = !!localPath
              const tagsOf = parseTags(it.tags)
              const isReveal = !!reveal[it.id!]
              return (
                <div className={`card site-card sortable-card ${dragId === it.id! ? 'is-dragging' : ''} ${dragOver === it.id! ? 'is-dragover' : ''}`}
                  key={it.id}
                  onDragOver={e => { if (dragId && dragId !== it.id) { e.preventDefault(); setDragOver(it.id!) } }}
                  onDragLeave={() => setDragOver(v => v === it.id! ? null : v)}
                  onDrop={e => { e.preventDefault(); void dropCard(it.id!) }}>
                  <div className="sortable-bar">
                    <span className="sort-handle" draggable title="按住拖动排序" aria-label="拖动排序"
                      onDragStart={e => { e.stopPropagation(); setDragId(it.id!) }}
                      onDragEnd={() => { setDragId(null); setDragOver(null) }}>⠿</span>
                    <span className="sort-order">#{it.sort_order ?? '—'}</span>
                  </div>
                  {href ? (
                    <a className="site-card-main" href={href} target="_blank" rel="noopener noreferrer"
                      title={`在新标签页打开 ${it.name}`}>
                      <span className={`site-logo tone-${toneOf(it.name)}`} aria-hidden="true">{initialOf(it.name)}</span>
                      <span className="site-card-info">
                        <strong className="site-name">{it.name}</strong>
                        <span className="site-host mono" title={href}>{siteSubtitle(it)}</span>
                      </span>
                      <span className="site-external" aria-hidden="true">↗</span>
                    </a>
                  ) : isLocal ? (
                    <div className="site-card-main is-local-file">
                      <span className={`site-logo tone-${toneOf(it.name)}`} aria-hidden="true">{initialOf(it.name)}</span>
                      <span className="site-card-info">
                        <strong className="site-name">{it.name}</strong>
                        <span className="site-host mono is-local" title={localPath}>{siteSubtitle(it)}</span>
                      </span>
                      <button type="button" className="btn btn-sm site-copy-address"
                        title="复制配置的静态地址" onClick={() => void copyAddress(localPath)}>复制地址</button>
                    </div>
                  ) : (
                    <div className="site-card-main is-invalid">
                      <span className="site-logo" aria-hidden="true">!</span>
                      <span className="site-card-info">
                        <strong className="site-name">{it.name}</strong>
                        <span className="site-host">未配置入口，请编辑补充链接或本地路径</span>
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
        ) : (
          <div className="table-scroll scroll-list" key={page}><table className="table sites-table">
            <thead><tr><th className="rownum-head">#</th><th>名称</th><th>入口</th><th>标签</th><th>账号</th><th>操作</th></tr></thead>
            <tbody>{pageRows.map((it, idx) => {
              const href = siteHref(it)
              const localPath = String(it.local_path || '').trim()
              return (
                <tr key={it.id}
                  className={`sortable-row ${dragId === it.id! ? 'is-dragging' : ''} ${dragOver === it.id! ? 'is-dragover' : ''}`}
                  onDragOver={e => { if (dragId && dragId !== it.id) { e.preventDefault(); setDragOver(it.id!) } }}
                  onDragLeave={() => setDragOver(v => v === it.id! ? null : v)}
                  onDrop={e => { e.preventDefault(); void dropCard(it.id!) }}>
                  <td className="rownum">
                    <span className="sort-handle" draggable title="按住拖动排序" aria-label="拖动排序"
                      onDragStart={e => { e.stopPropagation(); setDragId(it.id!) }}
                      onDragEnd={() => { setDragId(null); setDragOver(null) }}>⠿</span>
                    {String(offset + idx + 1).padStart(2, '0')}
                  </td>
                  <td><strong>{it.name}</strong></td>
                  <td className="site-list-entry mono">
                    {href ? <a href={href} target="_blank" rel="noopener noreferrer" title={href}>{hostOf(href)}</a>
                      : localPath ? <span className="is-local" title={localPath}>{siteSubtitle(it)}</span>
                        : <span>未配置入口</span>}
                  </td>
                  <td>{parseTags(it.tags).map(t => <button type="button" key={t} className="tag-chip"
                    onClick={() => setActiveTag(t)}>#{t}</button>)}</td>
                  <td className="mono">{it.username || '—'}</td>
                  <td><div className="actions">
                    {href && <a className="btn btn-sm" href={href} target="_blank" rel="noopener noreferrer">打开</a>}
                    {!href && localPath && <button type="button" className="btn btn-sm"
                      onClick={() => void copyAddress(localPath)}>复制地址</button>}
                    <button type="button" className="btn btn-sm" onClick={() => openEdit(it)}>编辑</button>
                    <button type="button" className="btn btn-sm btn-danger" onClick={() => setConfirm(it)}>删除</button>
                  </div></td>
                </tr>
              )
            })}</tbody>
          </table></div>
        )}
        {loaded && <Pager {...pagerProps} />}
      </div>
      <div className="side">
        <SideCard label="站点数" value={scoped.length} hint={scope === 'personal' ? '个人' : '工作'} />
        <div className="card">
          <div className="metric-label" style={{ marginBottom: 8 }}>归属分布</div>
          {SCOPE_TABS.map(o => <div className="paste-hint" key={o.key} style={{ fontSize: 12 }}>
            {o.label} · {items.filter(it => (it.scope || 'personal') === o.key).length}
          </div>)}
        </div>
      </div>

      {edit && <Modal title={edit.id ? '编辑站点' : '新增站点'} onClose={() => setEdit(null)}>
        <div className="form-grid">
          <Field label="名称"><input className="input" value={edit.name || ''} placeholder="例如：我的博客"
            onChange={e => setEdit({ ...edit, name: e.target.value })} /></Field>
          <Field label="归属"><Select value={edit.scope || 'personal'} options={SCOPE_OPTS}
            onChange={v => setEdit({ ...edit, scope: v })} /></Field>
        </div>
        <Field label="排序序号">
          <input className="input" type="number" min="1" step="1" value={edit.sort_order ?? ''}
            placeholder={`建议填 ${suggested}`} aria-invalid={orderError ? true : undefined}
            onChange={e => setEdit({ ...edit, sort_order: e.target.value })} />
          <div className="paste-hint">
            建议填 <strong className="order-suggest">{suggested}</strong>（排在最后）。序号越小越靠前，也可按住卡片上的 ⠿ 拖动调整。
          </div>
          {orderError && <div className="field-error">{orderError}</div>}
        </Field>
        <Field label="站点链接（http/https）">
          <input className="input mono" value={edit.url || ''} placeholder="https://ixinglan.com"
            aria-invalid={!!edit.url && !safeUrl(edit.url) ? true : undefined}
            onChange={e => setEdit({ ...edit, url: e.target.value })} />
          {!!edit.url && !safeUrl(edit.url) &&
            <div className="field-error">当前链接不可用，请重新输入完整的 http/https 地址</div>}
          <div className="paste-hint">与「本地静态地址」至少填一个；同时填写时以本地地址为准。</div>
        </Field>
        <Field label="本地静态地址">
          <input className="input mono" value={edit.local_path || ''}
            placeholder="~/Sites/demo/index.html（或目录）"
            onChange={e => setEdit({ ...edit, local_path: e.target.value })} />
          <div className="paste-hint">填写本地 HTML 文件或目录地址，支持绝对路径、~ 开头或 file:// 形式；保存后卡片提供「复制地址」，由你手动打开。</div>
        </Field>
        <div className="form-grid">
          <Field label="用户名"><input className="input" value={edit.username || ''} placeholder="可留空"
            onChange={e => setEdit({ ...edit, username: e.target.value })} /></Field>
          <Field label="密码"><input className="input" type="password" value={edit.password || ''}
            disabled={clearPassword}
            placeholder={clearPassword ? '已勾选清除，保存后不再保留密码' : (edit.id ? '留空表示不改' : '可留空')}
            onChange={e => setEdit({ ...edit, password: e.target.value })} /></Field>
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
          placeholder="多个标签用逗号分隔，例如：博客, 常用" onChange={v => setEdit({ ...edit, tags: v })} />
        <Field label="备注 / 附图"><PasteTextarea value={edit.note || ''} rows={4}
          onChange={v => setEdit({ ...edit, note: v })} /></Field>
        <div className="modal-foot">
          <button className="btn" onClick={() => setEdit(null)}>取消</button>
          <button className="btn btn-primary" disabled={saving || !!orderError} onClick={save}>{saving ? '保存中…' : '保存'}</button>
        </div>
      </Modal>}
      {confirm && <Confirm text={`确定删除站点「${confirm.name}」？`} onCancel={() => setConfirm(null)}
        onConfirm={async () => {
          await api.remove('sites', confirm.id!); setConfirm(null); await load(); toast('已删除')
        }} />}
    </div>
  )
}
