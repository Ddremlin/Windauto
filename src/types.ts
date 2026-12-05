export type WorkId =
  | 'replace'
  | 'repair'
  | 'paint_partial'
  | 'paint_full'
  | 'paint_new'
  | 'polish'
  | 'rr'
  | 'plastic'
  | 'pdr'
  | 'weld'

// повреждения, которые уже были при приёмке (ремонт не заказан)
export type DamageId = 'scratch' | 'dent' | 'chip' | 'crack' | 'rust' | 'broken'

// done — «готов к выдаче» (id сохранён ради старых заказов)
export type OrderStatus = 'new' | 'in_work' | 'waiting_parts' | 'done' | 'issued'

export type BodyType = 'sedan' | 'hatchback' | 'wagon' | 'suv' | 'coupe' | 'pickup'

export interface ElementWork {
  works: WorkId[]
  // предварительная стоимость по каждому виду работ, zł
  prices?: Partial<Record<WorkId, number>>
  // запчасти по элементу, zł
  parts?: number
  // уже имеющиеся повреждения
  damage?: DamageId[]
  note?: string
  // id фото в IndexedDB: до ремонта и после
  photos?: string[]
  photosAfter?: string[]
}

export interface Signature {
  // PNG data URL
  img: string
  at: number
  name?: string
  // отпечаток подписанного содержимого — чтобы заметить правки после подписи
  hash?: string
}

export type SignatureKind = 'acceptClient' | 'acceptMaster' | 'issueClient'

export type IntakeItem =
  | 'docs'
  | 'service_book'
  | 'spare_wheel'
  | 'repair_kit'
  | 'jack'
  | 'first_aid'
  | 'extinguisher'
  | 'triangle'
  | 'vest'
  | 'child_seat'
  | 'parcel_shelf'
  | 'mats'
  | 'radio_panel'
  | 'charging_cable'

// круговое видео автомобиля при приёмке; сам файл — в IndexedDB и на сервере
export interface VideoRef {
  // имя файла: <uuid>.mp4 / .webm / .mov
  id: string
  at: number
  // длительность, с (0 — неизвестна)
  duration: number
}

export interface Intake {
  // уровень топлива / заряда в восьмых: 0 — пусто, 8 — полный бак
  fuel?: number
  keys?: number
  items: IntakeItem[]
  // что осталось в салоне
  belongings?: string
}

export interface Consent {
  // клиент ознакомился с информацией об обработке данных (RODO)
  rodo: boolean
  // согласие на связь по SMS / WhatsApp / e-mail по заказу
  contact: boolean
  at?: number
}

// внутренняя оценка клиента мастером (клиенту не показывается и в документы не попадает)
export interface ClientRating {
  // 1–5
  stars: number
  note: string
  at: number
  by?: string
}

// напоминание позвонить клиенту: за before минут до at
export interface Reminder {
  id: string
  // когда звонить, мс
  at: number
  // за сколько минут напомнить (0 — в само время)
  before: number
  note: string
  // логин сотрудника, которому напоминать; пусто — тому телефону, где создано без общей базы
  user: string
  done?: boolean
}

// запись на приёмку: клиент договорился привезти машину
export interface Booking {
  // ориентировочные дата и время приёмки, мс
  at: number
  // когда машина фактически приехала, мс; пусто — ещё ожидается
  arrived?: number
  // клиент подтвердил, что приедет
  confirmed?: boolean
}

// работа вне карты кузова (мойка, диагностика, сход-развал…): название и цена, zł
export interface ExtraWork {
  id: string
  name: string
  price?: number
}

export interface Order {
  id: string
  // номер заказа «2026/0142»; пусто — ещё не выдан (выдаёт сервер)
  number: string
  createdAt: number
  updatedAt: number
  status: OrderStatus
  plate: string
  plateCountry: string
  vin: string
  make: string
  model: string
  year: string
  mileage: string
  color: string
  paintCode: string
  // формула краски: слой 1 (база); у однослойной — вся формула
  paintFormula: string
  // формула второго слоя двухслойной краски (перламутр/эффект)
  paintFormula2?: string
  // фото формулы (распечатка весов, этикетка) — по ним заполняются формулы слоёв
  paintFormulaPhotos?: string[]
  // подложка — цвет грунта под краску (SG03, G5, «светло-серый»…)
  paintUndercoat?: string
  // фото подложки (этикетка, карта цвета, запись) — по ним заполняется paintUndercoat
  paintUndercoatPhotos?: string[]
  paintNotes: string
  bodyType: BodyType
  client: string
  phone: string
  email: string
  notes: string
  // ответственный сотрудник (имя) и срок готовности YYYY-MM-DD
  assignee: string
  dueDate: string
  // запись на приёмку (заказ создан заранее, до приезда машины)
  booking?: Booking
  // скидка на всё, %
  discount: number
  intake: Intake
  consent: Consent
  signatures: Partial<Record<SignatureKind, Signature>>
  walkaround?: VideoRef
  // круговое видео после работ, перед выдачей
  walkaroundAfter?: VideoRef
  clientRating?: ClientRating
  reminders?: Reminder[]
  elements: Record<string, ElementWork>
  extras?: ExtraWork[]
  // время последнего изменения каждого поля (для слияния правок с разных телефонов):
  // ключ — имя поля или «el:<id элемента>»
  _ft?: Record<string, number>
}
