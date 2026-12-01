import React, { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { Confirm, Field, Modal, toast, useSaving } from '../components'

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
 *  列表不含密码/备注；明文只在「显示」「编辑」时按需单条请求。 */
export function VaultPasswords() {
  const [items, setItems] = useState<Cred[]>([])
  const [loaded, setLoaded] = useState(false)
  const [q, setQ] = useState('')
  const [edit, setEdit] = useState<Form | null>(null)
  const [confirm, setConfirm] = useState<Cred | null>(null)
  const [reveal, setReveal] = useState<{ id: string; password: string; note: string } | null>(null)
  const [busyId, setBusyId] = useState('')
  const { saving, run } = useSaving()

  const load = useCallback(async () => {
    try {
      setItems(await api.vaultCreds())
      setLoaded(true)
    } catch (e: any) { toast(e.message || '密码本加载失败', 'error') }
  }, [])
  useEffect(() => { void load() }, [load])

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

  const keyword = q.trim().toLowerCase()
  const shown = keyword
    ? items.filter(c => `${c.site} ${c.username} ${c.url}`.toLowerCase().includes(keyword))
    : items

  return (
    <section className="vault-pass" aria-label="密码本">
      <div className="toolbar vault-pass-toolbar">
        <input className="input" placeholder="搜索名称 / 账号 / 地址" value={q}
          onChange={e => setQ(e.target.value)} style={{ flex: 1 }} aria-label="搜索密码本" />
        <button type="button" className="btn btn-primary" onClick={() => setEdit({ ...EMPTY })}>＋ 新增账号</button>
      </div>

      <div className="vault-pass-list">
        {!loaded ? null : shown.length === 0
          ? <div className="empty">{items.length ? '没有匹配的记录' : '还没有账号，点「新增账号」记一条'}</div>
          : shown.map(c => (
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
