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
  items: T[]
}

export const SCOPES = { personal: '个人', work: '工作' } as const
