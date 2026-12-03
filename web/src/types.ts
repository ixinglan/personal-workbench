export interface Tool {
  id: string
  name: string
  display_name: string
  en_label: string
  ord: number
  visible: number
  view_type: string
  scope_enabled: number
}

export interface Item {
  id?: string
  [key: string]: any
}

export interface Page<T = Item> {
  total: number
  page: number
  size?: number
  items: T[]
}

/** 列表侧栏 / 标签栏的轻量聚合，主列表已按页取数后不再依赖全量 items */
export interface ListMeta {
  total: number
  total_all: number
  tags: Record<string, number>
  all_tags: string[]
  /** 按归属分组的标签库：随记用 tags 承载归属，个人 / 工作各维护一套 */
  tags_by_scope: Record<string, string[]>
  scopes: Record<string, number>
  done: Record<string, number>
  statuses: Record<string, number>
  envs: Record<string, number>
  max_sort_order: Record<string, number>
  sort_orders: Record<string, string>
}

/** 重复待办规则。期次由 anchor + (seq - anchor_seq) * interval 推出，
 *  月/年在目标月无该日时裁剪到月末；mode 预留「按完成日」扩展。 */
export interface RecurrenceRule {
  mode: 'due'
  freq: 'day' | 'week' | 'month' | 'year'
  interval: number
  anchor: string
  anchor_seq: number
  end: { type: 'never' } | { type: 'until'; until: string } | { type: 'count'; count: number }
}

export interface RecurrencePreview {
  next: string | null
  seq: number | null
  ended: boolean
}

export const SCOPES = { personal: '个人', work: '工作' } as const
