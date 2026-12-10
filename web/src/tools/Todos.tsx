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
function TodoForm({ value, onChange, allTags, syncAnchor, onSyncAnchor, leadDescription = false, descriptionRows, repeatNote, dueLabel = '截止日' }: {
  value: any
  onChange: (v: any) => void
  allTags: string[]
  syncAnchor: boolean
  onSyncAnchor: (v: boolean) => void
  leadDescription?: boolean
  descriptionRows?: number
  /** 完成向导第二步里覆盖重复规则的说明文字 */
  repeatNote?: string
  /** 日期字段在「下一期」语境下换名 */
  dueLabel?: string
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
      <Field label={dueLabel}><DateField value={value.due_date || ''} placeholder="选择日期"
        onChange={v => set({ due_date: v })} /></Field>
    </div>
    <RepeatEditor rule={value.recurrence} dueDate={value.due_date || ''} seq={Number(value.series_seq) || 1}
      isEdit={!!value.id} onChange={r => set({ recurrence: r })}
      syncAnchor={syncAnchor} onSyncAnchor={onSyncAnchor}
      previewRule={finalRule(value, syncAnchor)} noteOverride={repeatNote} />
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
  // 编辑弹窗里的「重设起算日」勾选
  const [syncAnchor, setSyncAnchor] = useState(false)
  // 完成向导：completing 是本期原始快照，两步数据各自独立，最后一步一次提交
  const [completeStep, setCompleteStep] = useState<1 | 2>(1)
  const [doneForm, setDoneForm] = useState<any>(null)
  const [nextForm, setNextForm] = useState<any>(null)
  const [nextMode, setNextMode] = useState<'continue' | 'end'>('end')
  const [nextDueTouched, setNextDueTouched] = useState(false)
  const [previewNextDue, setPreviewNextDue] = useState('')
  const [nextPreviewEnded, setNextPreviewEnded] = useState(false)
  const [nextPreviewLoading, setNextPreviewLoading] = useState(false)

  const originRule = completing ? parseRule(completing.recurrence) : null
  // 只有用户手改过、且与规则推算值不同才下推 override，保持系列 anchor 稳定
  const manualNextDue = nextDueTouched && nextForm?.due_date && nextForm.due_date !== previewNextDue
    ? nextForm.due_date : ''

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

  /** 打开完成向导：本期快照全程不变，第一步只写本期，第二步只写下一期。
   *  下一期表单从「完成前」的原始值预填，因此完成备注不会被带过去。 */
  const openComplete = (it: any) => {
    const origin = toEdit(it)
    const rule = parseRule(origin.recurrence)
    const subs = parseSubtasks(origin.subtasks)
    setCompleting(origin)
    setCompleteStep(1)
    setDoneForm({ title: origin.title || '', description: origin.description || '', subtasks: subs })
    setNextForm({
      ...origin,
      id: '',                       // 新记录：不显示「重设起算日」勾选
      status: 'todo',
      due_date: '',                 // 由本期规则预览回来后填入
      recurrence: rule,
      series_seq: (Number(origin.series_seq) || 1) + 1,
      subtasks: subs.map(s => ({ ...s, done: false })),
    })
    setNextMode(rule ? 'continue' : 'end')
    setNextDueTouched(false)
    setPreviewNextDue(''); setNextPreviewEnded(false); setNextPreviewLoading(!!rule)
  }
  const closeComplete = () => {
    setCompleting(null); setCompleteStep(1); setDoneForm(null); setNextForm(null)
    setNextDueTouched(false)
  }
  const onNextFormChange = (v: any) => {
    if (v.due_date !== nextForm?.due_date) setNextDueTouched(true)
    setNextForm(v)
  }

  // 下一期日期只由「本期的规则 + 期号」推算；第二步改的是下一期自己的规则，不参与本次推算
  useEffect(() => {
    const rule = completing ? parseRule(completing.recurrence) : null
    if (!rule) { setPreviewNextDue(''); setNextPreviewEnded(false); setNextPreviewLoading(false); return }
    let alive = true
    setNextPreviewLoading(true)
    api.previewRecurrence(rule, Number(completing.series_seq) || 1)
      .then(r => {
        if (!alive) return
        setPreviewNextDue(r.next || '')
        setNextPreviewEnded(r.ended)
        setNextPreviewLoading(false)
        if (r.ended) setNextMode('end')
        // 只填空表单，用户已经手改过日期时绝不覆盖
        setNextForm((f: any) => f && !f.due_date ? { ...f, due_date: r.next || '' } : f)
      })
      .catch(() => {
        if (alive) { setPreviewNextDue(''); setNextPreviewEnded(false); setNextPreviewLoading(false) }
      })
    return () => { alive = false }
  }, [completing?.id])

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


  /** 列表 / 详情里的「恢复为待办」：只走状态回退，不经过完成向导。 */
  const doComplete = async (it: any): Promise<boolean> => {
    try {
      const r: any = await api.patch(`todos/${it.id}/complete`, { status: 'todo' })
      reload()
      toast(r?.rolled_back ? '已恢复 · 自动生成的下一期已撤销' : '已恢复')
      return true
    } catch (e: any) {
      toast('操作失败：' + (e?.message || '未知错误'), 'error')
      return false
    }
  }

  /** 完成向导提交：两步数据一次请求，服务端在同一事务内分离写入本期与下一期。
   *  quick = 「直接完成」，不带 next，交由服务端按本期规则自动推算。 */
  const submitComplete = (quick: boolean) => run(async () => {
    const origin = completing
    if (!origin || !doneForm) return
    const body: any = { status: 'done' }

    // 第一步：只有真的改过才下推，避免无谓地把「自动生成、未编辑」标记冲掉
    const before = {
      title: origin.title || '',
      description: origin.description || '',
      subtasks: parseSubtasks(origin.subtasks),
    }
    const changed = (['title', 'description', 'subtasks'] as const).some(
      k => JSON.stringify(doneForm[k]) !== JSON.stringify(before[k]))
    if (changed) {
      body.completion = {
        title: doneForm.title,
        description: doneForm.description,
        subtasks: parseSubtasks(doneForm.subtasks),
      }
    }

    // 第二步：到此结束 / 继续生成下一期，属性与本期完全隔离
    if (!quick) {
      if (nextMode === 'end') body.next = { mode: 'skip' }
      else {
        const nf = nextForm
        if (!nf?.title?.trim()) { toast('下一期事项不能为空'); return }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(nf.due_date || '')) { toast('请设置下一期日期'); return }
        const rule = finalRule(nf, false)
        body.next = {
          mode: 'create',
          due_date: manualNextDue,
          recurrence: rule ? JSON.stringify(rule) : '',
          fields: {
            title: nf.title,
            description: nf.description || '',
            priority: nf.priority || '中',
            tags: nf.tags || '',
            subtasks: parseSubtasks(nf.subtasks),
          },
        }
      }
    }

    try {
      const r: any = await api.patch(`todos/${origin.id}/complete`, body)
      reload()
      if (r?.stopped) toast('已完成 · 不再生成下一期')
      else if (r?.next?.due_date) toast(`已完成 · 下一期 ${String(r.next.due_date).slice(0, 10)} 已生成`)
      else if (r?.skipped) toast('已完成 · 该周期已结束')
      else toast('已完成')
      closeComplete()
    } catch (e: any) {
      toast('操作失败：' + (e?.message || '未知错误'), 'error')
    }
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

  const nextDueHint = nextPreviewLoading ? '正在计算下一期…'
    : nextPreviewEnded ? '按当前规则已没有下一期；如需继续，请指定一个不晚于结束日期的日期。'
      : originRule ? `默认按原定周期推算为 ${previewNextDue || '—'}；修改日期后系列从新日期重新起算。`
        : '本期不重复；设置重复规则并填写日期即可生成下一期。'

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

      {completing && doneForm && nextForm && <Modal title="完成待办" className="wizard-modal" onClose={closeComplete}>
        <div className="wizard-steps" aria-label="完成步骤">
          <div className={`wizard-step ${completeStep === 1 ? 'is-active' : 'is-done'}`}>
            <span className="wizard-step-num">{completeStep > 1 ? '✓' : '1'}</span>完成本次
          </div>
          <span className="wizard-step-line" />
          <div className={`wizard-step ${completeStep === 2 ? 'is-active' : ''}`}>
            <span className="wizard-step-num">2</span>设置下一期
          </div>
        </div>

        {completeStep === 1 ? <>
          <div className="wizard-section-label">本次完成记录</div>
          <Field label="事项"><input className="input" value={doneForm.title || ''}
            onChange={e => setDoneForm({ ...doneForm, title: e.target.value })} /></Field>
          <Field label="完成备注"><PasteTextarea value={doneForm.description || ''} rows={4}
            onChange={v => setDoneForm({ ...doneForm, description: v })} /></Field>
          <SubtaskEditor value={doneForm.subtasks}
            onChange={v => setDoneForm({ ...doneForm, subtasks: v })} />
          <div className="wizard-meta">
            <span>优先级 {completing.priority || '—'}</span>
            <span>截止日 {completing.due_date || '—'}</span>
            <span>重复 {ruleLabel(originRule) || '不重复'}</span>
            <span>标签 {parseTags(completing.tags).map(t => `#${t}`).join(' ') || '—'}</span>
          </div>
        </> : <>
          <div className="wizard-compare">
            <div className="wizard-compare-col">
              <span className="wizard-compare-head">本次完成</span>
              <strong>{doneForm.title || '—'}</strong>
              <span className="wizard-compare-sub">{completing.due_date || '无截止日'}</span>
            </div>
            <div className="wizard-compare-col is-next">
              <span className="wizard-compare-head">下一期</span>
              <strong>{nextMode === 'end' ? '不再生成' : (nextForm.title || '—')}</strong>
              <span className="wizard-compare-sub">
                {nextMode === 'end' ? '系列到此结束' : (nextForm.due_date || '待设置日期')}
              </span>
            </div>
          </div>
          <div className="wizard-modes" role="radiogroup" aria-label="下一期处理方式">
            <label className={`wizard-mode ${nextMode === 'continue' ? 'is-active' : ''}`}>
              <input type="radio" name="wb-next-mode" checked={nextMode === 'continue'}
                onChange={() => setNextMode('continue')} />
              <span><strong>继续生成下一期</strong><small>可改标题、日期与重复规则</small></span>
            </label>
            <label className={`wizard-mode ${nextMode === 'end' ? 'is-active' : ''}`}>
              <input type="radio" name="wb-next-mode" checked={nextMode === 'end'}
                onChange={() => setNextMode('end')} />
              <span><strong>到此结束</strong><small>本次完成后不再生成待办</small></span>
            </label>
          </div>
          {nextMode === 'continue' ? <>
            <div className="wizard-section-label">下一期属性 · 只影响新待办</div>
            <TodoForm value={nextForm} onChange={onNextFormChange} allTags={allTags}
              syncAnchor={false} onSyncAnchor={() => {}}
              dueLabel="下一期日期" leadDescription descriptionRows={4}
              repeatNote={!nextForm.due_date
                ? '请先设置下一期日期。'
                : '新待办将按此规则继续重复；设为「不重复」则生成最后一条。'} />
            <div className={`wizard-note ${nextPreviewEnded ? 'is-warn' : ''}`}>{nextDueHint}</div>
          </> : <div className="wizard-note">本期完成记录会保留，重复规则与历史期次不会被删除。</div>}
        </>}

        <div className="modal-foot">
          {completeStep === 2 && <button className="btn" onClick={() => setCompleteStep(1)}>← 上一步</button>}
          <button className="btn wizard-cancel" onClick={closeComplete}>取消</button>
          {completeStep === 1 ? <>
            <button className="btn" disabled={saving} onClick={() => submitComplete(true)}>直接完成</button>
            <button className="btn btn-primary" onClick={() => setCompleteStep(2)}>下一步：设置下一期 →</button>
          </> : <button className="btn btn-primary" disabled={saving} onClick={() => submitComplete(false)}>
            {saving ? '处理中…' : nextMode === 'end' ? '完成，到此结束' : '完成并创建下一期'}
          </button>}
        </div>
      </Modal>}
      {confirm && <Confirm text={`删除待办「${confirm.title}」？`} onCancel={() => setConfirm(null)} onConfirm={async () => { await api.remove('todos', confirm.id); setConfirm(null); reload(); toast('已删除') }} />}
    </div>
  )
}
