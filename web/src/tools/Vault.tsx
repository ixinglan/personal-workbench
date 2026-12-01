import React, { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { EyeIcon, Field, LockIcon, Modal, Subtabs, toast, usePersistedState, persistedValue } from '../components'
import { FileLibraryPanel } from '../FileLibrary'
import { VaultPasswords } from './VaultPasswords'

/** 私人档案：与资料库共用分组管理、弹窗预览与文件移动逻辑，使用独立存储目录。
 *  独立口令只在服务端判定，锁定态直接卸载文件面板，内存里不残留文件名与预览内容。 */
type State = 'checking' | 'locked' | 'unlocked'
type GateMode = 'setup' | 'unlock' | 'reset'

const IDLE_MS = 5 * 60 * 1000
const CHANNEL = 'wb-vault-state'
const STATE_KEY = 'wb.vault.state'

/** 解锁凭证是浏览器级 cookie；广播只负责让其它已打开的标签立刻刷新视图。 */
function broadcast(unlocked: boolean) {
  try { localStorage.setItem(STATE_KEY, JSON.stringify({ unlocked, at: Date.now() })) } catch { /* noop */ }
  try {
    const ch = new BroadcastChannel(CHANNEL)
    ch.postMessage({ unlocked })
    ch.close()
  } catch { /* 不支持 BroadcastChannel 时靠 storage 事件兜底 */ }
}

export function Vault() {
  const [state, setState] = useState<State>('checking')
  const [configured, setConfigured] = useState(true)
  const [changeOpen, setChangeOpen] = useState(false)
  // 文件 / 密码本共用解锁门禁；锁定态整块卸载，明文不留在内存里。
  // 子标签与其它工具页一样持久化：刷新或切走再回来仍停在用户上次选择的那一项
  const [tab, setTab] = usePersistedState<'files' | 'passwords'>(
    'wb.ui.v1.vault.tab', 'files', persistedValue.oneOf('files', 'passwords'))

  const apply = useCallback((unlocked: boolean) => {
    setState(unlocked ? 'unlocked' : 'locked')
    if (unlocked) setConfigured(true)
  }, [])

  useEffect(() => {
    let alive = true
    api.vaultStatus().then(s => {
      if (!alive) return
      setConfigured(s.configured)
      setState(s.unlocked ? 'unlocked' : 'locked')
    }).catch(() => { if (alive) setState('locked') })
    return () => { alive = false }
  }, [])

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STATE_KEY || !e.newValue) return
      try { apply(!!JSON.parse(e.newValue).unlocked) } catch { /* noop */ }
    }
    const onLocked = () => apply(false)
    window.addEventListener('storage', onStorage)
    window.addEventListener('wb-vault-locked', onLocked)
    let ch: BroadcastChannel | null = null
    try {
      ch = new BroadcastChannel(CHANNEL)
      ch.onmessage = e => apply(!!e.data?.unlocked)
    } catch { /* noop */ }
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('wb-vault-locked', onLocked)
      ch?.close()
    }
  }, [apply])

  const doLock = useCallback(async (auto = false) => {
    try {
      await api.vaultLock()
      apply(false)
      broadcast(false)
      if (auto) toast('已自动锁定')
    } catch (e: any) { toast(e.message || '锁定失败', 'error') }
  }, [apply])

  // 前端空闲计时 + 服务端滑动过期双保险：切走工具后由服务端按最后活跃时间判定
  useEffect(() => {
    if (state !== 'unlocked') return
    let timer = 0
    const reset = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => { void doLock(true) }, IDLE_MS)
    }
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const
    events.forEach(e => window.addEventListener(e, reset, { passive: true }))
    const onVisibility = () => { if (!document.hidden) reset() }
    document.addEventListener('visibilitychange', onVisibility)
    reset()
    return () => {
      window.clearTimeout(timer)
      events.forEach(e => window.removeEventListener(e, reset))
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [state, doLock])

  const onUnlocked = useCallback(() => {
    apply(true)
    broadcast(true)
  }, [apply])

  if (state === 'checking') return <div className="vault-checking" role="status">正在检查私档状态…</div>
  if (state === 'locked') return <VaultGate configured={configured} onUnlocked={onUnlocked} />

  return (
    <div className="vault-view">
      <div className="vault-bar">
        <span className="vault-bar-state"><LockIcon open /> 已解锁</span>
        <div className="vault-bar-actions">
          <button type="button" className="btn btn-sm" onClick={() => setChangeOpen(true)}>修改口令</button>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => void doLock(false)}>
            <LockIcon /> 立即锁定
          </button>
        </div>
      </div>
      <Subtabs items={[{ key: 'files', label: '文件' }, { key: 'passwords', label: '密码本' }]}
        value={tab} onChange={k => setTab(k as 'files' | 'passwords')} />
      <div id={`panel-${tab}`} className="vault-tab-panel">
        {tab === 'files' ? <FileLibraryPanel mode="vault" layout="table" /> : <VaultPasswords />}
      </div>
      {changeOpen && <ChangePasswordModal onClose={() => setChangeOpen(false)} />}
    </div>
  )
}

function VaultGate({ configured, onUnlocked }: { configured: boolean; onUnlocked: () => void }) {
  const [configuredNow, setConfiguredNow] = useState(configured)
  const [mode, setMode] = useState<GateMode>(configured ? 'unlock' : 'setup')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [reveal, setReveal] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => { setConfiguredNow(configured) }, [configured])
  useEffect(() => { inputRef.current?.focus() }, [mode])

  const switchMode = (next: GateMode) => {
    setMode(next); setPassword(''); setConfirm(''); setError(''); setReveal(false)
  }
  const title = mode === 'setup' ? '设置私档口令'
    : mode === 'reset' ? '重置私档口令' : '私档已锁定'
  // 解锁态只留「私档已锁定」标题与输入框占位符，不再重复解释口令与锁定规则
  const lead = mode === 'setup' ? '设置一个独立于工作台的口令（至少 6 位，不能与工作台口令相同）'
    : mode === 'reset' ? '输入工作台访问口令重置，文件不会删除'
      : ''

  const submit = async () => {
    if (busy) return
    setError('')
    if (!password) { setError('请输入口令'); return }
    if (mode === 'setup') {
      if (password.length < 6) { setError('口令至少 6 位'); return }
      if (password !== confirm) { setError('两次输入的口令不一致'); return }
    }
    setBusy(true)
    try {
      if (mode === 'setup') await api.vaultSetup(password)
      else if (mode === 'reset') await api.vaultReset(password)
      else await api.vaultUnlock(password)
      setPassword(''); setConfirm(''); setReveal(false)
      if (mode === 'reset') {
        setConfiguredNow(false)
        switchMode('setup')
        setError('已重置，请设置新的私档口令')
      } else onUnlocked()
    } catch (e: any) {
      setError(e.message || '操作失败，请重试')
    } finally { setBusy(false) }
  }

  return (
    <div className="vault-gate">
      <div className={`vault-gate-card card${lead ? '' : ' no-lead'}`}>
        <div className="vault-gate-icon"><LockIcon /></div>
        <h2>{title}</h2>
        {lead && <p className="login-lead">{lead}</p>}
        <Field label={mode === 'reset' ? '工作台访问口令' : '私档口令'}>
          <div className="vault-input-row">
            <input ref={inputRef} className="input" type={reveal ? 'text' : 'password'}
              value={password} autoComplete="off" aria-invalid={!!error}
              placeholder={mode === 'reset' ? '输入工作台主口令' : '输入私档口令'}
              onChange={e => { setPassword(e.target.value); setError('') }}
              onKeyDown={e => e.key === 'Enter' && void submit()} />
            <button type="button" className="icon-btn reveal-btn"
              aria-label={reveal ? '隐藏口令' : '显示口令'} title={reveal ? '隐藏口令' : '显示口令'}
              onClick={() => setReveal(v => !v)}><EyeIcon revealed={reveal} /></button>
          </div>
        </Field>
        {mode === 'setup' && <Field label="确认口令">
          <input className="input" type={reveal ? 'text' : 'password'} value={confirm}
            autoComplete="off" placeholder="再次输入私档口令"
            onChange={e => { setConfirm(e.target.value); setError('') }}
            onKeyDown={e => e.key === 'Enter' && void submit()} />
        </Field>}
        {error && <div className="field-error" role="alert">{error}</div>}
        <button type="button" className="btn btn-primary login-submit"
          disabled={busy || !password} aria-busy={busy} onClick={() => void submit()}>
          {busy ? '处理中…' : mode === 'setup' ? '设置并解锁' : mode === 'reset' ? '重置口令' : '解锁私档'}
        </button>
        <div className="vault-gate-links">
          {mode === 'unlock' &&
            <button type="button" className="link-btn" onClick={() => switchMode('reset')}>忘记私档口令？用工作台口令重置</button>}
          {mode !== 'unlock' && configuredNow &&
            <button type="button" className="link-btn" onClick={() => switchMode('unlock')}>返回解锁</button>}
        </div>
      </div>
    </div>
  )
}

function ChangePasswordModal({ onClose }: { onClose: () => void }) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setError('')
    if (!current) { setError('请输入当前口令'); return }
    if (next.length < 6) { setError('新口令至少 6 位'); return }
    if (next !== confirm) { setError('两次输入的新口令不一致'); return }
    setBusy(true)
    try {
      await api.vaultChange(current, next)
      toast('私档口令已更新')
      onClose()
    } catch (e: any) { setError(e.message || '修改失败') }
    finally { setBusy(false) }
  }
  return <Modal title="修改私档口令" onClose={onClose}>
    <Field label="当前口令"><input className="input" type="password" value={current} autoComplete="off"
      onChange={e => { setCurrent(e.target.value); setError('') }} /></Field>
    <Field label="新口令"><input className="input" type="password" value={next} autoComplete="off"
      placeholder="至少 6 位，且不能与工作台口令相同"
      onChange={e => { setNext(e.target.value); setError('') }} /></Field>
    <Field label="确认新口令"><input className="input" type="password" value={confirm} autoComplete="off"
      onChange={e => { setConfirm(e.target.value); setError('') }}
      onKeyDown={e => e.key === 'Enter' && void submit()} /></Field>
    {error && <div className="field-error" role="alert">{error}</div>}
    <div className="modal-foot">
      <button className="btn" onClick={onClose}>取消</button>
      <button className="btn btn-primary" disabled={busy} onClick={() => void submit()}>{busy ? '保存中…' : '保存'}</button>
    </div>
  </Modal>
}
