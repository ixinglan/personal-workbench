import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'
import { Modal, Field, Confirm, Pager, Subtabs, SideCard, PasteTextarea, contentSummary, DetailModal, MoreMenu, toast, Select, DateField, TagField, TagTabs, parseTags, usePagination, useSaving, usePersistedState, persistedValue } from '../components'
import type { RecurrenceRule, RecurrencePreview } from '../types'

const EMPTY: any = { title: '', description: '', priority: '中', due_date: '', scope: 'personal', status: 'todo', tags: '', subtasks: [], recurrence: null }
const PRIORITY_OPTS = [{ value: '高', label: '高' }, { value: '中', label: '中' }, { value: '低', label: '低' }]
const SUBTASK_MAX = 50
const SUBTASK_TITLE_MAX = 200
const REPEAT_PRESETS = [
  { value: '', label: '不重复' },
  { value: 'day:1', label: '每天' },
  { value: 'week:1', label: '每周' },
  { value: 'month:1', label: '每月' },
  { value: 'month:3', label: '每 3 个月' },
  { value: 'year:1', label: '每年' },
]
const END_OPTS = [{ value: 'never', label: '永不结束' }, { value: 'until', label: '结束于' }]

type Subtask = { id: string; title: string; done: boolean }

const newSubtaskId = () => `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
const isDone = (v: any) => v === true || v === 1 || v === '1' || v === 'true'

/** 库里的规则是 JSON 字符串；脏数据一律当作「不重复」，不能让列表渲染失败。 */
function parseRule(raw: any): RecurrenceRule | null {
  let v: any = raw
  if (typeof v === 'string') {
    try { v = JSON.parse(v || '') } catch { return null }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const freq = ['day', 'week', 'month', 'year'].includes(v.freq) ? v.freq as RecurrenceRule['freq'] : null
  if (!freq || !/^\d{4}-\d{2}-\d{2}$/.test(String(v.anchor || ''))) return null
  const interval = Math.min(120, Math.max(1, Math.round(Number(v.interval) || 1)))
  const anchor_seq = Math.max(1, Math.round(Number(v.anchor_seq) || 1))
  const end = v.end?.type === 'until' || v.end?.type === 'count' ? v.end : { type: 'never' as const }
  return { mode: 'due', freq, interval, anchor: String(v.anchor), anchor_seq, end }
}

function ruleLabel(rule: RecurrenceRule | null): string {
  if (!rule) return ''
  if (rule.interval === 1) return `每${{ day: '天', week: '周', month: '月', year: '年' }[rule.freq]}`
  const unit = rule.freq === 'month' ? '个月' : { day: '天', week: '周', year: '年' }[rule.freq]
  return `每 ${rule.interval} ${unit}`
}

/** 表单里的 recurrence 统一是对象；落库前才序列化成 JSON 字符串。 */
const toEdit = (it: any) => ({
  ...it, recurrence: parseRule(it.recurrence), subtasks: parseSubtasks(it.subtasks),
})

/** 兼容库内 JSON 字符串、表单数组与历史脏数据：空标题行一律丢弃。 */
function parseSubtasks(raw: any): Subtask[] {
  let list: any = raw
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw || '[]') } catch { return [] }
  }
  if (!Array.isArray(list)) return []
  const out: Subtask[] = []
  for (const x of list) {
    if (!x || typeof x !== 'object') continue
    const title = String(x.title || '').trim().slice(0, SUBTASK_TITLE_MAX)
    if (!title) continue
    out.push({ id: String(x.id || newSubtaskId()), title, done: isDone(x.done) })
    if (out.length >= SUBTASK_MAX) break
  }
  return out
}

/** 完成度以服务端派生值为准；老数据缺列时按清单兜底计算。 */
function progressOf(subs: Subtask[], stored?: any) {
  const total = subs.length
  const done = subs.filter(s => s.done).length
  const computed = total ? Math.round(done * 100 / total) : 0
  const n = Number(stored)
  const pct = stored === null || stored === undefined || stored === '' || !Number.isFinite(n)
    ? computed : Math.min(100, Math.max(0, n))
  return { total, done, pct }
}

/** 新增 / 编辑弹窗里的子任务清单：可勾选、可增删，回车续行、空行退格删除。 */
function SubtaskEditor({ value, onChange }: { value: Subtask[]; onChange: (v: Subtask[]) => void }) {
  // 编辑态必须保留刚新增、还没输入标题的空行；只有统计与保存时才过滤它们
  const list: Subtask[] = Array.isArray(value) ? value : parseSubtasks(value)
  const counted = parseSubtasks(list)
  const wrapRef = useRef<HTMLDivElement>(null)
  const focusAt = (i: number) => window.requestAnimationFrame(() => {
    const inputs = wrapRef.current?.querySelectorAll<HTMLInputElement>('.subtask-row input.input')
    const idx = Math.max(0, Math.min(i, (inputs?.length || 1) - 1))
    inputs?.[idx]?.focus()
  })
  const add = () => {
    if (list.length >= SUBTASK_MAX) return
    onChange([...list, { id: newSubtaskId(), title: '', done: false }])
    focusAt(list.length)
  }
  const patch = (id: string, next: Partial<Subtask>) =>
    onChange(list.map(s => s.id === id ? { ...s, ...next } : s))
  const remove = (id: string, i: number) => { onChange(list.filter(s => s.id !== id)); focusAt(i - 1) }
  const { done, total, pct } = progressOf(counted)

  return <Field label={total ? `子任务 · ${done}/${total} 已完成（${pct}%）` : '子任务'}>
    <div className="subtask-editor" ref={wrapRef}>
      {list.map((s, i) => (
        <div key={s.id} className={`subtask-row ${s.done ? 'is-done' : ''}`}>
          <input type="checkbox" className="subtask-check" checked={s.done}
            aria-label={`标记「${s.title || `子任务 ${i + 1}`}」完成`}
            onChange={e => patch(s.id, { done: e.target.checked })} />
          <input className="input" value={s.title} maxLength={SUBTASK_TITLE_MAX}
            placeholder={`子任务 ${i + 1}`} aria-label={`子任务 ${i + 1} 内容`}
            onChange={e => patch(s.id, { title: e.target.value })}
            onKeyDown={e => {
              // 中文输入法选词时的回车 / 退格不能当成操作键
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
              if (e.key === 'Enter') {
                // 阻止冒泡到 Modal 的「回车即保存」，回车只用于续行 / 跳下一行
                e.preventDefault()
                if (i === list.length - 1) add()
                else focusAt(i + 1)
              } else if (e.key === 'Backspace' && !s.title) {
                e.preventDefault()
                remove(s.id, i)
              }
            }} />
          <button type="button" className="icon-btn" title="删除子任务"
            aria-label={`删除子任务 ${i + 1}`} onClick={() => remove(s.id, i)}>×</button>
        </div>
      ))}
      {list.length === 0 && <div className="subtask-hint">拆成几步执行，勾选后自动统计完成度</div>}
      <button type="button" className="btn btn-sm subtask-add" disabled={list.length >= SUBTASK_MAX}
        onClick={add}>＋ 添加子任务</button>
    </div>
  </Field>
}

/** 截止日与服务端「今天」相差的天数：<0 超期、0 今天、>0 未来；空/非法日期返回 null。 */
function dayDiff(due: string, today: string): number | null {
  const day = String(due || '').slice(0, 10)
  const base = String(today || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{4}-\d{2}-\d{2}$/.test(base)) return null
  const [y1, m1, d1] = day.split('-').map(Number)
  const [y2, m2, d2] = base.split('-').map(Number)
  // 用 UTC 纯日期相减：排序与提醒共用服务端基准，浏览器时区不同也不会差一天
  return Math.round((Date.UTC(y1, m1 - 1, d1) - Date.UTC(y2, m2 - 1, d2)) / 86400000)
}

/** 重复规则编辑：常用预设 + 自定义间隔 + 结束条件 + 服务端计算的下一期预览。
 *  日期算法只在后端有一份，这里只展示结果，避免两端在月末 / 闰日上口径不一致。 */
function RepeatEditor({ rule, dueDate, seq, isEdit, onChange, syncAnchor, onSyncAnchor, previewRule, noteOverride }: {
  rule: RecurrenceRule | null
  dueDate: string
  seq: number
  isEdit: boolean
  onChange: (r: RecurrenceRule | null) => void
  syncAnchor: boolean
  onSyncAnchor: (v: boolean) => void
  /** 预览用规则：勾选「重设起算日」后按真正会落库的锚点算，避免预览与生成结果不符 */
  previewRule?: RecurrenceRule | null
  /** 外部决策（例如「本次不再生成下一期」）覆盖说明文字，避免与规则预览自相矛盾 */
  noteOverride?: string
}) {
  const [preview, setPreview] = useState<RecurrencePreview | null>(null)
  const [loading, setLoading] = useState(false)
  const effectiveRule = previewRule === undefined ? rule : previewRule
  const sig = effectiveRule ? JSON.stringify(effectiveRule) : ''

  useEffect(() => {
    if (!effectiveRule || !dueDate) { setPreview(null); setLoading(false); return }
    let alive = true
    setLoading(true)
    // 规则或截止日逐字变化时防抖；sig 是规则的稳定序列化，避免对象引用变化重复请求
    const timer = window.setTimeout(() => {
      api.previewRecurrence(effectiveRule, seq).then(r => {
        if (alive) { setPreview(r); setLoading(false) }
      }).catch(() => { if (alive) { setPreview(null); setLoading(false) } })
    }, 200)
    return () => { alive = false; window.clearTimeout(timer) }
  }, [sig, dueDate, seq])

  const presetKey = rule ? `${rule.freq}:${rule.interval}` : ''
  // 外部写入的非预设规则也要能显示当前值，但不再提供自定义编辑入口
  const presetOptions = rule && !REPEAT_PRESETS.some(p => p.value === presetKey)
    ? [...REPEAT_PRESETS, { value: presetKey, label: ruleLabel(rule) }]
    : REPEAT_PRESETS
  const makeRule = (freq: RecurrenceRule['freq'], interval: number): RecurrenceRule => ({
    mode: 'due', freq, interval,
    anchor: dueDate || rule?.anchor || '',
    anchor_seq: seq || 1,
    end: rule?.end || { type: 'never' },
  })
  const onPreset = (v: string) => {
    if (!v) { onChange(null); return }
    const [freq, n] = v.split(':')
    onChange(makeRule(freq as RecurrenceRule['freq'], Number(n)))
  }
  const patch = (p: Partial<RecurrenceRule>) => { if (rule) onChange({ ...rule, ...p }) }

  const note = noteOverride || (!dueDate ? '请先设置截止日，完成后会自动生成下一期。'
    : loading ? '正在计算下一期…'
      : preview?.ended ? '按当前规则已没有下一期，完成后不再生成。'
        : preview?.next ? `下一次：${preview.next} · 完成后自动生成，每一期的完成记录都会保留。`
          : '完成后自动生成下一期，每一期的完成记录都会保留。')

  return <Field label="重复">
    <div className="repeat-editor">
      <Select value={presetKey} options={presetOptions} onChange={onPreset} />
      {rule && <div className="repeat-end">
        <div className="repeat-end-sel"><Select value={rule.end.type === 'until' ? 'until' : 'never'} options={END_OPTS}
          onChange={v => patch({ end: v === 'until' ? { type: 'until', until: dueDate || rule.anchor } : { type: 'never' } })} /></div>
        {rule.end.type === 'until' && <DateField value={rule.end.until}
          onChange={v => patch({ end: { type: 'until', until: v } })} placeholder="结束日期" />}
      </div>}
      {rule && <div className="repeat-note">{note}</div>}
      {isEdit && rule && dueDate && dueDate !== rule.anchor && <label className="repeat-anchor">
        <input type="checkbox" checked={syncAnchor} onChange={e => onSyncAnchor(e.target.checked)} />
        把周期起算日改为 {dueDate}（后续从这天继续推算）
      </label>}
    </div>
  </Field>
}

/** 表单规则 → 真正落库的规则：勾选「重设起算日」时以本期截止日与期号作为新锚点。
 *  保存、完成提交、下一期预览共用这一份，避免三处各自算出不同结果。 */
function finalRule(form: any, syncAnchor: boolean): RecurrenceRule | null {
  const rule = form?.recurrence as RecurrenceRule | null
  if (!rule) return null
  return syncAnchor && form.due_date
    ? { ...rule, anchor: form.due_date, anchor_seq: Number(form.series_seq) || 1 }
    : rule
}

/** 新增 / 编辑 / 完成共用同一套字段，避免三处表单各自漂移。
 *  leadDescription：完成弹窗把备注提到标题下面，点完成即可顺手补充完成情况。 */
function TodoForm({ value, onChange, allTags, syncAnchor, onSyncAnchor, leadDescription = false, afterRepeat, descriptionRows, repeatNote }: {
  value: any
  onChange: (v: any) => void
  allTags: string[]
  syncAnchor: boolean
  onSyncAnchor: (v: boolean) => void
  leadDescription?: boolean
  /** 紧随「重复」设置的补充区，例如完成弹窗里的下一期日期 */
  afterRepeat?: React.ReactNode
  descriptionRows?: number
  /** 完成弹窗里由「下一期」决策决定的重复说明 */
  repeatNote?: string
}) {
  const set = (patch: any) => onChange({ ...value, ...patch })
  const description = <Field label="描述 / 附图">
    <PasteTextarea value={value.description || ''} onChange={v => set({ description: v })} rows={descriptionRows || 6} />
  </Field>
  return <>
    <Field label="事项"><input className="input" value={value.title || ''}
      onChange={e => set({ title: e.target.value })} /></Field>
    {leadDescription && description}
    <div className="form-grid">
      <Field label="优先级"><Select value={value.priority || '中'} options={PRIORITY_OPTS}
        onChange={v => set({ priority: v })} /></Field>
      <Field label="截止日"><DateField value={value.due_date || ''} placeholder="选择日期"
        onChange={v => set({ due_date: v })} /></Field>
    </div>
    <RepeatEditor rule={value.recurrence} dueDate={value.due_date || ''} seq={Number(value.series_seq) || 1}
      isEdit={!!value.id} onChange={r => set({ recurrence: r })}
      syncAnchor={syncAnchor} onSyncAnchor={onSyncAnchor}
      previewRule={finalRule(value, syncAnchor)} noteOverride={repeatNote} />
    {afterRepeat}
    <TagField label="标签（逗号分隔）" value={value.tags || ''} existing={allTags}
      placeholder="例如：产品, 工具, 生活" onChange={v => set({ tags: v })} />
    <SubtaskEditor value={value.subtasks} onChange={v => set({ subtasks: v })} />
    {!leadDescription && description}
  </>
}

export function Todos() {
  const [scope, setScope] = usePersistedState('wb.ui.v1.todos.scope', 'personal', persistedValue.oneOf('personal', 'work'))
  const [view, setView] = useState<any>({
    items: [], total: 0, today: '', counts: { open: 0, recent: 0, history: 0 },
    tags: {}, all_tags: [], tag_total: 0,
  })
  const [revision, setRevision] = useState(0)
  const [edit, setEdit] = useState<any>(null)
  const [confirm, setConfirm] = useState<any>(null)
  // 完成弹窗的表单态：复用编辑表单，提交时先 update 再 complete
  const [completing, setCompleting] = useState<any>(null)
  const [tab, setTab] = usePersistedState<'open' | 'recent' | 'history'>('wb.ui.v1.todos.tab', 'open', persistedValue.oneOf('open', 'recent', 'history'))
  const [q, setQ] = usePersistedState('wb.ui.v1.todos.q', '', persistedValue.text())
  // 标签筛选按归属各自记忆：个人 / 工作互不影响，切回来恢复该归属上次选中的标签
  const [activeTags, setActiveTags] = usePersistedState<Record<string, string>>(
    'wb.ui.v1.todos.activeTags', {},
    v => v !== null && typeof v === 'object' && !Array.isArray(v)
      && Object.values(v).every(x => typeof x === 'string' && x.length <= 100)
  )
  const activeTag = activeTags[scope] || ''
  const setActiveTag = useCallback((tag: string) => {
    setActiveTags(m => ({ ...m, [scope]: tag }))
  }, [scope, setActiveTags])
  const [detail, setDetail] = useState<any>(null)
  // 勾选子任务：只禁用当前项，并用请求序号丢弃过期响应，避免快速连点回写旧状态
  const [busySubtask, setBusySubtask] = useState('')
  const subtaskReq = useRef(0)
  // 首次数据返回前不渲染空状态，避免切页瞬间闪一下「没有待处理事项」
  const [loaded, setLoaded] = useState(false)
  // 重复待办：表单里的「重设起算日」勾选、完成弹窗里可手动改的下一期日期
  const [syncAnchor, setSyncAnchor] = useState(false)
  const [nextDue, setNextDue] = useState('')
  // 用户是否手动改过 / 清空过下一期日期：未动过就只做预览，不下推 override
  const [nextDueTouched, setNextDueTouched] = useState(false)
  const [nextEnded, setNextEnded] = useState(false)
  const [nextLoading, setNextLoading] = useState(false)
  const [overrideEnded, setOverrideEnded] = useState(false)

  const completeRule = completing ? finalRule(completing, syncAnchor) : null
  const completeRuleSig = completeRule ? JSON.stringify(completeRule) : ''
  const completeSeq = Number(completing?.series_seq) || 1
  // 规则本身还有下一期，但用户主动清空了日期 → 本次完成后不再生成
  const skipNext = !!completeRule && !nextEnded && !nextLoading && nextDueTouched && !nextDue

  const { page, pageSize, slice, pagerProps } = usePagination(
    view.total, `wb.ui.v1.todos.${scope}.${tab}`, [q, activeTag])
  // 待办按 7 日窗口分桶，桶的划分、排序与分页都在服务端完成，前端只渲染当前页
  const filterSig = useRef<string | null>(null)
  useEffect(() => {
    let alive = true
    // 只对逐字输入的搜索词防抖；切标签 / 翻页 / 切分类立即响应
    const debounce = filterSig.current !== null && filterSig.current !== q && !!q
    filterSig.current = q
    const timer = window.setTimeout(() => {
      api.todosView(scope, { tab, q, tag: activeTag, page, size: pageSize }).then(r => {
        if (!alive) return
        setView(r); setLoaded(true)
        // 标签可能已改名 / 被删光：用本次响应的标签库校验，避免切归属时拿旧数据误清
        if (activeTag && !(r.all_tags || []).includes(activeTag)) setActiveTag('')
      }).catch((e: any) => {
        if (alive) { setLoaded(true); toast(e.message || '待办加载失败', 'error') }
      })
    }, debounce ? 180 : 0)
    return () => { alive = false; window.clearTimeout(timer) }
  }, [scope, tab, q, activeTag, page, pageSize, revision])
  useEffect(() => {
    const h = () => setRevision(v => v + 1)
    window.addEventListener('wb-refresh', h)
    return () => window.removeEventListener('wb-refresh', h)
  }, [])
  const reload = useCallback(() => setRevision(v => v + 1), [])
  const openEdit = (it: any) => { setSyncAnchor(false); setEdit(toEdit(it)) }
  const openComplete = (it: any) => {
    setSyncAnchor(false); setNextDueTouched(false); setCompleting(toEdit(it))
  }
  /** 规则本身被改动后，之前手填 / 清空的下一期日期不再适用，退回按新规则推算 */
  const onCompleteFormChange = (v: any) => {
    if (v.recurrence !== completing?.recurrence) setNextDueTouched(false)
    setCompleting(v)
  }

  // 完成弹窗按「最终会落库的规则」预览下一期；中途改成重复时会自动带出日期。
  // 用户手动改过 / 清空过之后不再覆盖输入，避免打字打到一半被预览结果冲掉。
  useEffect(() => {
    if (!completeRule) { setNextDue(''); setNextEnded(false); setNextLoading(false); return }
    if (nextDueTouched) return
    let alive = true
    setNextLoading(true)
    api.previewRecurrence(completeRule, completeSeq)
      .then(r => { if (alive) { setNextDue(r.next || ''); setNextEnded(r.ended); setNextLoading(false) } })
      .catch(() => { if (alive) { setNextDue(''); setNextEnded(false); setNextLoading(false) } })
    return () => { alive = false }
  }, [completeRuleSig, completeSeq, nextDueTouched])

  // 手动改过的下一期若越过「结束于」，确认前就告知用户本次不会再生成
  useEffect(() => {
    if (!completeRule || !nextDue || !nextDueTouched) { setOverrideEnded(false); return }
    let alive = true
    const timer = window.setTimeout(() => {
      api.previewRecurrence(completeRule, completeSeq, undefined, nextDue)
        .then(r => { if (alive) setOverrideEnded(r.ended) })
        .catch(() => { if (alive) setOverrideEnded(false) })
    }, 200)
    return () => { alive = false; window.clearTimeout(timer) }
  }, [nextDue, completeRuleSig, completeSeq, nextDueTouched])

  // 总览焦点清单跳转带归属：兼容「目标页刚挂载」与「目标页已挂载」两种情况
  useEffect(() => {
    const apply = (s: string) => {
      if (s !== 'personal' && s !== 'work') return
      setScope(s)
      try { sessionStorage.removeItem('wb.goto.scope') } catch { /* noop */ }
    }
    let pending = ''
    try { pending = sessionStorage.getItem('wb.goto.scope') || '' } catch { /* noop */ }
    if (pending) apply(pending)
    const h = (e: Event) => apply((e as CustomEvent<string>).detail)
    window.addEventListener('wb-set-scope', h)
    return () => window.removeEventListener('wb-set-scope', h)
  }, [setScope])

  const { saving, run } = useSaving()
  const save = () => run(async () => {
    if (!edit.title?.trim()) { toast('事项不能为空'); return }
    const rule = finalRule(edit, syncAnchor)
    if (rule && !/^\d{4}-\d{2}-\d{2}$/.test(edit.due_date || '')) { toast('重复待办需要先设置截止日'); return }
    // 表单里的空标题行不落库；规则序列化后交给服务端再校验一次
    const payload = { ...edit, subtasks: parseSubtasks(edit.subtasks), recurrence: rule ? JSON.stringify(rule) : '' }
    try {
      if (edit.id) await api.update('todos', edit.id, payload)
      else await api.create('todos', payload)
      setEdit(null); setSyncAnchor(false); reload(); toast('已保存')
    } catch (e: any) { toast(e.message, 'error') }
  })

  /** 详情里勾选子任务：服务端返回整条新记录，就地更新列表行与详情，无需整页刷新 */
  const toggleSubtask = async (todo: any, sub: Subtask) => {
    const req = ++subtaskReq.current
    setBusySubtask(sub.id)
    try {
      const updated = await api.patch(`todos/${todo.id}/subtasks/${encodeURIComponent(sub.id)}`, { done: !sub.done })
      if (req !== subtaskReq.current) return
      setView((v: any) => ({ ...v, items: (v.items || []).map((x: any) => x.id === updated.id ? { ...x, ...updated } : x) }))
      setDetail((d: any) => d && d.id === updated.id ? { ...d, ...updated } : d)
    } catch (e: any) {
      if (req === subtaskReq.current) toast(e.message || '子任务更新失败', 'error')
    } finally {
      if (req === subtaskReq.current) setBusySubtask('')
    }
  }


  /** 完成 / 恢复；返回是否成功，失败时保留弹窗让用户重试。 */
  const doComplete = async (it: any, manualNext = '', stopped = false): Promise<boolean> => {
    const restoring = it.status === 'done'
    const body: any = { status: restoring ? 'todo' : 'done' }
    if (!restoring && manualNext) body.next_due = manualNext
    if (!restoring && stopped) body.skip_next = true
    try {
      const r: any = await api.patch(`todos/${it.id}/complete`, body)
      reload()
      if (restoring) toast(r?.rolled_back ? '已恢复 · 自动生成的下一期已撤销' : '已恢复')
      else if (r?.stopped) toast('已完成 · 本次不再生成下一期')
      else if (r?.next?.due_date) toast(`已完成 · 下一期 ${String(r.next.due_date).slice(0, 10)} 已生成`)
      else if (r?.skipped) toast('已完成 · 该周期已结束')
      else toast('已完成')
      return true
    } catch (e: any) {
      toast('操作失败：' + (e?.message || '未知错误'), 'error')
      return false
    }
  }

  /** 完成弹窗提交：先落库编辑，再完成。/complete 是从当前行复制字段生成下一期的，
   *  顺序不能反，否则备注与新设置只留在本期，下一期仍是旧内容。 */
  const completeSave = () => run(async () => {
    const form = completing
    if (!form?.title?.trim()) { toast('事项不能为空'); return }
    const rule = finalRule(form, syncAnchor)
    if (rule && !/^\d{4}-\d{2}-\d{2}$/.test(form.due_date || '')) { toast('重复待办需要先设置截止日'); return }
    const payload = { ...form, subtasks: parseSubtasks(form.subtasks), recurrence: rule ? JSON.stringify(rule) : '' }
    try { await api.update('todos', form.id, payload) }
    catch (e: any) { toast('内容保存失败：' + (e.message || '未知错误'), 'error'); return }
    // 只有用户真的手动改过日期才下推 next_due：否则让后端按原规则推算，
    // 避免每次完成都把规则 anchor 重置成下一期日期（月末 / 闰日会逐期漂移）。
    const ok = await doComplete(form, rule && nextDueTouched && nextDue ? nextDue : '', !!rule && skipNext)
    if (!ok) return
    setCompleting(null); setSyncAnchor(false); setNextDueTouched(false)
  })

  const tabs = useMemo(() => [
    { key: 'open', label: '进行中', n: view.counts.open },
    { key: 'recent', label: '近7天完成', n: view.counts.recent },
    { key: 'history', label: '历史', n: view.counts.history },
  ] as const, [view.counts.open, view.counts.recent, view.counts.history])

  const allTags: string[] = view.all_tags || []
  const tagCounts: Record<string, number> = view.tags || {}
  const detailSubs = detail ? parseSubtasks(detail.subtasks) : []
  const detailRule = parseRule(detail?.recurrence)
  const { total: detailTotal, done: detailDone, pct: detailPct } = progressOf(detailSubs, detail?.subtask_progress)
  const pageRows: any[] = slice<any>(view.items)
  const emptyText = activeTag
    ? `没有带「${activeTag}」标签的${tab === 'open' ? '待处理事项' : '完成项'}`
    : tab === 'open' ? '没有待处理事项' : tab === 'recent' ? '本周尚无完成项' : '暂无历史完成项'

  // 完成弹窗里紧跟「重复」的下一期设置；日期清空 = 本次完成后不再生成
  const dueMissing = !!completeRule && !/^\d{4}-\d{2}-\d{2}$/.test(completing?.due_date || '')
  const completeNextBlock = !completeRule
    ? <div className="complete-next-tip">当前不重复 · 想把这件事按期继续，在上方设置「重复」后完成即可自动创建下一期。</div>
    : dueMissing
      ? <div className="complete-next-tip is-warn">重复待办需要先设置截止日，才能计算并生成下一期。</div>
      : <div className="confirm-repeat">
      {nextEnded && !nextLoading ? <div className="repeat-note">该周期已结束，完成后不再生成下一期。</div> : <>
        <Field label="下一期日期">
          <DateField value={nextDue} onChange={v => { setNextDue(v); setNextDueTouched(true) }}
            placeholder={nextLoading ? '正在计算…' : '选择日期'} />
        </Field>
        {!nextDue && !nextLoading
          ? <div className={`repeat-note ${skipNext ? 'is-warn' : ''}`}>
            {skipNext
              ? '已清空日期：本次完成后不再生成下一期，重复规则与历史记录仍会保留。'
              : '暂未取到下一期日期，可按规则重新计算。'}
            <button type="button" className="btn btn-sm repeat-restore"
              onClick={() => { setNextDue(''); setNextDueTouched(false) }}>恢复按规则日期</button>
          </div>
          : <div className="repeat-note">默认按原定周期推算；修改后系列将从新日期重新起算，清空则本次不再生成下一期，历史每一期都会保留。</div>}
        {overrideEnded && <div className="repeat-note is-warn">该日期已超过重复结束日期，完成后将不再生成下一期。</div>}
      </>}
    </div>

  const renderList = () => {
    if (!loaded) return null
    if (pageRows.length === 0) return <div className="empty">
      {emptyText}
      {(activeTag || q) && <button type="button" className="btn btn-sm" style={{ marginLeft: 10 }}
        onClick={() => { setActiveTag(''); setQ('') }}>清除筛选</button>}
    </div>
    return <div className="scroll-list data-rows" key={page}>{pageRows.map(it => {
      const diff = tab === 'open' ? dayDiff(it.due_date || '', view.today || '') : null
      const overdue = diff !== null && diff < 0
      const dueToday = diff === 0
      const desc = contentSummary(it.description)
      const rowTags = parseTags(it.tags)
      const subs = parseSubtasks(it.subtasks)
      const rule = parseRule(it.recurrence)
      const { total: subTotal, done: subDone, pct: subPct } = progressOf(subs, it.subtask_progress)
      return (
        <div key={it.id} className={`data-row ${overdue ? 'is-overdue' : dueToday ? 'due-soon' : ''} ${tab !== 'open' ? 'is-done' : ''}`}>
          {tab === 'open' && <button className="btn btn-sm" onClick={() => openComplete(it)}>完成</button>}
          <div className="data-row-text" title={`${it.title}${desc ? ` · ${desc}` : ''}${rowTags.length ? ` · #${rowTags.join(' #')}` : ''}`}>
            <strong>{it.title}</strong>
            {desc && <><span className="data-row-sep">·</span><span className="data-row-sub">{desc}</span></>}
          </div>
          <div className="data-row-meta">
            {/* 放在右侧 meta：不受标题省略号与窄屏隐藏日期影响，窄屏也能看到超期 */}
            {overdue && <span className="overdue-badge">超期 {Math.abs(diff!)} 天</span>}
            {/* 列表只露进度条 + 完成数，点击进详情看清单；子任务全完成也不改变待办状态 */}
            {subTotal > 0 && <button type="button" className="todo-progress"
              title={`子任务 ${subDone}/${subTotal} · ${subPct}%，点击查看清单`}
              aria-label={`子任务进度 ${subDone}/${subTotal}，${subPct}%`}
              onClick={() => setDetail(it)}>
              <span className="progressbar">
                <span className={`progressbar-fill ${subDone === subTotal ? 'is-full' : ''}`} style={{ width: `${subPct}%` }} />
              </span>
              <span className="todo-progress-count">{subDone}/{subTotal}</span>
            </button>}
            {tab === 'open' && <span className="chip">{it.priority}</span>}
            {rule && <span className="chip repeat-chip" title={`${ruleLabel(rule)} · 完成后自动生成下一期`}>↻ {ruleLabel(rule)}</span>}
            {rowTags.length > 0 && <span className="data-row-tags">
              {rowTags.slice(0, 2).map(t => (
                <button type="button" key={t} className="tag-chip" aria-pressed={activeTag === t}
                  title={activeTag === t ? `取消「${t}」筛选` : `按「${t}」筛选`}
                  style={activeTag === t ? { borderColor: 'var(--color-accent)', color: 'var(--color-accent)', background: 'var(--color-accent-soft)' } : undefined}
                  onClick={() => setActiveTag(activeTag === t ? '' : t)}>#{t}</button>
              ))}
            </span>}
            {tab === 'open' && it.due_date && <span className={`mono data-row-date ${overdue ? 'overdue-date' : dueToday ? 'due-badge' : ''}`}>{String(it.due_date).slice(0, 10)}</span>}
            {tab !== 'open' && <span className="mono data-row-date">{it.completed_at?.slice(0, 10) || '—'}</span>}
          </div>
          <div className="data-row-actions">
            <button className="btn btn-sm" onClick={() => setDetail(it)}>查看详情</button>
            <MoreMenu label={`「${it.title}」更多操作`} items={[
              { label: '编辑', onClick: () => openEdit(it) },
              ...(tab !== 'open' ? [{ label: '恢复为待办', onClick: () => { void doComplete(it) } }] : []),
              { label: '删除', danger: true, onClick: () => setConfirm(it) },
            ]} />
          </div>
        </div>
      )
    })}</div>
  }

  return (
    <div className="layout">
      <div className="main-col">
        <Subtabs items={[{ key: 'personal', label: '个人' }, { key: 'work', label: '工作' }]} value={scope} onChange={setScope} />
        <div className="toolbar">
          <input className="input" placeholder="搜索待办 / 标签" value={q} onChange={e => setQ(e.target.value)} style={{ flex: 1 }} />
          <button className="btn btn-primary" aria-label="新建待办" title="新建待办"
            onClick={() => openEdit({ ...EMPTY, scope, tags: activeTag })}>＋ 新建</button>
        </div>

        <div className="seg-tabs" style={{ marginBottom: 8 }}>
          {tabs.map(t => (
            <button key={t.key} className={`seg-tab ${tab === t.key ? 'active' : ''}`} onClick={() => setTab(t.key)}>
              {t.label}<span className="cnt">{t.n}</span>
            </button>
          ))}
        </div>

        {/* key 随归属变化：各归属的标签顺序分别持久化；计数随当前 tab 动态刷新 */}
        <TagTabs key={scope} tags={allTags} counts={tagCounts} total={view.tag_total || 0}
          active={activeTag} onSelect={setActiveTag} orderKey={`wb.ui.v1.todos.${scope}.tagOrder`} />

        {renderList()}
        {loaded && <Pager {...pagerProps} />}
      </div>
      <div className="side">
        <SideCard label="进行中" value={view.counts.open} />
        <SideCard label="近 7 日完成" value={view.counts.recent} />
        <SideCard label="标签数" value={allTags.length} />
      </div>

      {edit && <Modal title={edit.id ? '编辑待办' : '新增待办'} onClose={() => setEdit(null)}>
        <TodoForm value={edit} onChange={setEdit} allTags={allTags}
          syncAnchor={syncAnchor} onSyncAnchor={setSyncAnchor} />
        <div className="modal-foot"><button className="btn" onClick={() => setEdit(null)}>取消</button><button className="btn btn-primary" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button></div>
      </Modal>}

      {detail && <DetailModal title={detail.title || '待办详情'} onClose={() => setDetail(null)}
        meta={[
          { label: '优先级', value: detail.priority || '—' },
          { label: '截止日', value: detail.due_date || '—' },
          { label: '重复', value: detailRule ? `${ruleLabel(detailRule)}${detail.series_seq ? ` · 第 ${detail.series_seq} 期` : ''}` : '—' },
          { label: '标签', value: parseTags(detail.tags).join('、') || '—' },
          { label: '子任务', value: detailTotal ? `${detailDone}/${detailTotal} · ${detailPct}%` : '—' },
          { label: '完成时间', value: detail.completed_at || '—' },
        ]}
        content={detail.description} empty="无描述"
        actions={<>
          <button className="btn" onClick={() => { openEdit(detail); setDetail(null) }}>编辑</button>
          {detail.status === 'done' && <button className="btn btn-primary" onClick={() => { void doComplete(detail); setDetail(null) }}>恢复为待办</button>}
        </>}>
        <div className="subtask-detail">
          <div className="subtask-detail-head">
            <strong>子任务清单</strong>
            {detailTotal > 0 && <>
              <span className="progressbar">
                <span className={`progressbar-fill ${detailDone === detailTotal ? 'is-full' : ''}`} style={{ width: `${detailPct}%` }} />
              </span>
              <span className="subtask-detail-count">{detailDone}/{detailTotal} · {detailPct}%</span>
              {detailDone === detailTotal && <span className="chip">已全部勾选</span>}
            </>}
            {detailTotal > 0 && detailDone === detailTotal && detail.status !== 'done' &&
              <span className="subtask-detail-note">子任务已全部完成；本待办仍需点击「完成」才会标记完成。</span>}
          </div>
          {detailTotal > 0 ? <div className="subtask-detail-list">
            {detailSubs.map(s => (
              <label key={s.id} className={`subtask-detail-item ${s.done ? 'is-done' : ''}`}>
                <input type="checkbox" className="subtask-check" checked={s.done}
                  disabled={busySubtask === s.id}
                  onChange={() => { void toggleSubtask(detail, s) }} />
                <span className="subtask-detail-title">{s.title}</span>
              </label>
            ))}
          </div> : <div className="subtask-hint">暂无子任务，可在「编辑」中拆分步骤。</div>}
        </div>
      </DetailModal>}

      {completing && <Modal title="完成待办" onClose={() => setCompleting(null)}>
        <TodoForm value={completing} onChange={onCompleteFormChange} allTags={allTags}
          syncAnchor={syncAnchor} onSyncAnchor={setSyncAnchor}
          leadDescription descriptionRows={3}
          repeatNote={skipNext ? '本次完成后不再生成下一期，重复规则与历史记录仍会保留。'
            : overrideEnded ? '该日期已超过重复结束日期，完成后将不再生成下一期。' : undefined}
          afterRepeat={completeNextBlock} />
        <div className="modal-foot">
          <button className="btn" onClick={() => setCompleting(null)}>取消</button>
          <button className="btn btn-primary" disabled={saving} onClick={completeSave}>
            {saving ? '处理中…' : '确认完成'}
          </button>
        </div>
      </Modal>}
      {confirm && <Confirm text={`删除待办「${confirm.title}」？`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('todos', confirm.id); setConfirm(null); reload(); toast('已删除') }} />}
    </div>
  )
}
