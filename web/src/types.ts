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

export const SCOPES = { personal: '个人', work: '工作' } as const
