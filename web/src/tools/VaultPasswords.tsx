import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api } from '../api'
import { Confirm, Field, Modal, Pager, toast, usePagination, useSaving } from '../components'

type Cred = {
  id: string; site: string; username: string; url: string
  created_at: string; updated_at: string
}
type Form = {
  id?: string; site: string; username: string; url: string
  password: string; note: string
}
const EMPTY: Form = { site: '', username: '', url: '', password: '', note: '' }

/** 私档密码本：只在 Vault 解锁态挂载，锁定即卸载，内存不残留明文。
 *  列表不含密码/备注；明文只在「显示」「编辑」时按需单条请求。
 *  搜索与分页都下推到服务端，内容区定高并内部滚动，数据再多也不把页面撑长。 */
export function VaultPasswords() {
  const [items, setItems] = useState<Cred[]>([])
  const [total, setTotal] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const [q, setQ] = useState('')
  const [debouncedQ, setDebouncedQ] = useState('')
  const [edit, setEdit] = useState<Form | null>(null)
  const [confirm, setConfirm] = useState<Cred | null>(null)
  const [reveal, setReveal] = useState<{ id: string; password: string; note: string } | null>(null)
  const [busyId, setBusyId] = useState('')
  const reqRef = useRef(0)
  const listRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLElement>(null)
  const { saving, run } = useSaving()

  /** 面板高度按「元素顶部到视口底部」的剩余空间算，页面永远不被整体撑长。
   *  顶栏 / 页眉 / 副标签高度会随主题、窄屏换行变化，写死 vh 比例会溢出，
   *  所以以实际布局位置为准；入场动画结束后再补算一次。 */
  useLayoutEffect(() => {
    const place = () => {
      const el = panelRef.current
      if (!el) return
      // 「页面总高 - 面板自身高度」= 顶栏、页眉、副标签与页面底部留白等固定开销；
      // 用视口减去它才是面板可用的精确高度，写死 vh 比例会在窄屏 / 换行时溢出。
      const current = el.getBoundingClientRect().height
      const outside = document.documentElement.scrollHeight - current
      const h = Math.max(200, Math.round(window.innerHeight - outside - 1))
      el.style.setProperty('--vault-pass-h', `${h}px`)
    }
    place()
    const timer = window.setTimeout(place, 80)
    window.addEventListener('resize', place)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('resize', place)
    }
  }, [])

  // 搜索输入防抖：避免每敲一个字都打一次接口
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQ(q), 180)
    return () => window.clearTimeout(timer)
  }, [q])

  // 复用全站分页：页码持久化、搜索变化回第 1 页、数据删减后自动收敛越界页码
  const { page, pageSize, pagerProps } = usePagination(
    total, 'wb.ui.v1.vault.creds', [debouncedQ])

  const load = useCallback(async () => {
    const req = ++reqRef.current
    try {
      const r = await api.vaultCreds({ page, size: pageSize, q: debouncedQ })
      if (req !== reqRef.current) return   // 翻页 / 搜索期间旧请求已过期
      setItems(r.items)
      setTotal(r.total)
      setLoaded(true)
    } catch (e: any) {
      if (req === reqRef.current) toast(e.message || '密码本加载失败', 'error')
    }
  }, [page, pageSize, debouncedQ])
  useEffect(() => { void load() }, [load])

  // 换页 / 改搜索后收起已显示的明文，并把内容区滚回顶部
  useEffect(() => {
    setReveal(null)
    if (listRef.current) listRef.current.scrollTop = 0
  }, [page, debouncedQ])

  /** 编辑时才取明文：列表态整表不含任何密码，明文只在当前表单里短暂存在 */
  const openEdit = async (c: Cred) => {
    if (busyId) return
    setBusyId(c.id)
    try {
      const secret = await api.vaultCredSecret(c.id)
      setEdit({ id: c.id, site: c.site, username: c.username, url: c.url,
        password: secret.password, note: secret.note })
    } catch (e: any) { toast(e.message || '读取失败', 'error') }
    finally { setBusyId('') }
  }

  const save = () => run(async () => {
    if (!edit || !edit.site.trim()) { toast('名称不能为空'); return }
    const payload = {
      site: edit.site.trim(), username: edit.username.trim(), url: edit.url.trim(),
      password: edit.password, note: edit.note,
    }
    try {
      if (edit.id) await api.updateVaultCred(edit.id, payload)
      else await api.createVaultCred(payload)
      setEdit(null); setReveal(null)
      await load()
      toast('已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })

  const toggleReveal = async (c: Cred) => {
    if (reveal?.id === c.id) { setReveal(null); return }
    if (busyId) return
    setBusyId(c.id)
    try {
      const secret = await api.vaultCredSecret(c.id)
      setReveal({ id: c.id, ...secret })
    } catch (e: any) { toast(e.message || '读取失败', 'error') }
    finally { setBusyId('') }
  }

  const copy = async (text: string, label: string) => {
    if (!text) { toast(`${label}为空`, 'error'); return }
    try {
      await navigator.clipboard.writeText(text)
      toast(`已复制${label}`)
    } catch { toast('复制失败，请手动选择', 'error') }
  }

  const copyPassword = async (c: Cred) => {
    if (busyId) return
    setBusyId(c.id)
    try {
      const secret = await api.vaultCredSecret(c.id)
      await copy(secret.password, '密码')
    } catch (e: any) { toast(e.message || '读取失败', 'error') }
    finally { setBusyId('') }
  }

  return (
    <section className="vault-pass" ref={panelRef} aria-label="密码本">
      <div className="toolbar vault-pass-toolbar">
        <input className="input" placeholder="搜索名称 / 账号 / 地址" value={q}
          onChange={e => setQ(e.target.value)} style={{ flex: 1 }} aria-label="搜索密码本" />
        <button type="button" className="btn btn-primary" onClick={() => setEdit({ ...EMPTY })}>＋ 新增账号</button>
      </div>

      <div className="vault-pass-list" ref={listRef}>
        {!loaded ? null : items.length === 0
          ? <div className="empty">{debouncedQ ? '没有匹配的记录' : '还没有账号，点「新增账号」记一条'}</div>
          : items.map(c => (
            <div className={`vault-pass-row${reveal?.id === c.id ? ' is-revealed' : ''}`} key={c.id}>
              <div className="vault-pass-main">
                <div className="vault-pass-title">
                  <strong>{c.site}</strong>
                  {c.username && <span className="mono vault-pass-user">{c.username}</span>}
                </div>
                {c.url && <div className="vault-pass-url" title={c.url}>{c.url}</div>}
                {reveal?.id === c.id && <div className="vault-pass-secret">
                  <div><span className="vault-pass-secret-label">密码</span>
                    <code>{reveal.password || '（未设置）'}</code></div>
                  {reveal.note && <div><span className="vault-pass-secret-label">备注</span>
                    <span>{reveal.note}</span></div>}
                </div>}
              </div>
              <div className="vault-pass-actions">
                <button type="button" className="btn btn-sm" disabled={busyId === c.id}
                  onClick={() => void toggleReveal(c)}>{reveal?.id === c.id ? '隐藏' : '显示'}</button>
                <button type="button" className="btn btn-sm" onClick={() => void copy(c.username, '账号')}>复制账号</button>
                <button type="button" className="btn btn-sm" disabled={busyId === c.id}
                  onClick={() => void copyPassword(c)}>复制密码</button>
                <button type="button" className="btn btn-sm" disabled={!!busyId}
                  onClick={() => void openEdit(c)}>编辑</button>
                <button type="button" className="btn btn-sm btn-danger" onClick={() => setConfirm(c)}>删除</button>
              </div>
            </div>
          ))}
      </div>

      <Pager {...pagerProps} className="vault-pass-pager" />

      {edit && <Modal title={edit.id ? '编辑账号' : '新增账号'} onClose={() => setEdit(null)}>
        <Field label="名称 / 平台"><input className="input" value={edit.site} autoFocus
          placeholder="例如：GitHub / 邮箱 / 路由器"
          onChange={e => setEdit({ ...edit, site: e.target.value })} /></Field>
        <div className="form-grid">
          <Field label="账号"><input className="input" value={edit.username} autoComplete="off"
            onChange={e => setEdit({ ...edit, username: e.target.value })} /></Field>
          <Field label="地址（可选）"><input className="input" value={edit.url} autoComplete="off"
            placeholder="https://…"
            onChange={e => setEdit({ ...edit, url: e.target.value })} /></Field>
        </div>
        <Field label="密码"><input className="input" type="text" value={edit.password} autoComplete="off"
          onChange={e => setEdit({ ...edit, password: e.target.value })} /></Field>
        <Field label="备注（可选）"><textarea className="textarea" rows={3} value={edit.note}
          placeholder="恢复码、密保问题等；与密码同样加密存储"
          onChange={e => setEdit({ ...edit, note: e.target.value })} /></Field>
        <div className="paste-hint">密码与备注在服务端加密存储，仅在私档解锁时可见。</div>
        <div className="modal-foot">
          <button className="btn" onClick={() => setEdit(null)}>取消</button>
          <button className="btn btn-primary" disabled={saving} onClick={() => void save()}>
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </Modal>}

      {confirm && <Confirm text={`删除「${confirm.site}」这条账号？`}
        onCancel={() => setConfirm(null)}
        onConfirm={async () => {
          await api.deleteVaultCred(confirm.id)
          setConfirm(null)
          if (reveal?.id === confirm.id) setReveal(null)
          await load()
          toast('已删除')
        }} />}
    </section>
  )
}
