// Формула краски: компоненты, прочитанные с фото (Claude на сервере), → текст «Q012 - 412.5 g» по строке на компонент.
// Двух- и трёхслойная краска (база + перламутр и т.п.) — у каждого слоя свой блок с заголовком.

export interface FormulaLine {
  code: string
  grams: string
}

export interface FormulaLayer {
  // подпись слоя с распечатки («Base», «Warstwa 2»); пусто — нет подписи
  name: string
  // 1 — база (первый слой), 2 — второй слой (перламутр/эффект), 0 или нет — по фото не понять
  layer?: number
  lines: FormulaLine[]
}

/** Граммы числом с точкой: «412,50 g» → «412.5», «38» → «38»; не число — пусто */
export function normalizeGrams(v: string): string {
  const m = String(v ?? '').replace(',', '.').match(/\d+(?:\.\d+)?/)
  if (!m) return ''
  const n = Number(m[0])
  return Number.isFinite(n) ? String(Math.round(n * 1000) / 1000) : ''
}

/** Код компонента без пробелов, заглавными: «q 012» → «Q012» */
export const normalizeCode = (v: string) => String(v ?? '').replace(/\s+/g, '').toUpperCase()

/** Строки одного слоя; строки без кода или граммов пропускаются */
export function formatLines(lines: FormulaLine[]): string[] {
  return lines
    .map((l) => ({ code: normalizeCode(l.code), grams: normalizeGrams(l.grams) }))
    .filter((l) => l.code && l.grams)
    .map((l) => `${l.code} - ${l.grams} g`)
}

/**
 * Слои формулы → текст для поля «Формула краски». Один слой — просто строки компонентов;
 * несколько — блоки «<подпись слоя или «Слой N»>:» через пустую строку. layerLabel(n) — «Слой N» на языке интерфейса.
 */
export function formatFormula(layers: FormulaLayer[], layerLabel: (n: number) => string): string {
  const blocks = layers.map((l) => ({ name: String(l.name ?? '').trim().replace(/:$/, ''), lines: formatLines(l.lines ?? []) })).filter((l) => l.lines.length)
  if (blocks.length === 1) return blocks[0].lines.join('\n')
  return blocks.map((b, i) => [`${b.name || layerLabel(i + 1)}:`, ...b.lines].join('\n')).join('\n\n')
}

const asLines = (v: unknown): FormulaLine[] =>
  Array.isArray(v)
    ? v
        .filter((l): l is Record<string, unknown> => !!l && typeof l === 'object')
        .map((l) => ({ code: String(l.code ?? ''), grams: String(l.grams ?? '') }))
    : []

/**
 * Ответ сервера → слои. Терпит старый формат ({lines} без слоёв) и неполные данные:
 * слой без lines, строки вместо объектов, не массив — такое просто пропускается, а не роняет экран.
 */
export function formulaLayers(r: unknown): FormulaLayer[] {
  const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>
  if (Array.isArray(o.layers))
    return o.layers
      .filter((l): l is Record<string, unknown> => !!l && typeof l === 'object')
      .map((l) => ({
        name: typeof l.name === 'string' ? l.name : '',
        layer: l.layer === 1 || l.layer === 2 ? l.layer : 0,
        lines: asLines(l.lines),
      }))
  return o.lines ? [{ name: '', lines: asLines(o.lines) }] : []
}

/**
 * В какое поле какой слой: [формула слоя 1, формула слоя 2]; undefined — поле не трогаем.
 * Слой, определённый по фото, идёт в своё поле. Непонятный — в первое свободное: сначала поле, ещё не занятое
 * этим чтением и пустое в заказе (база, потом слой 2), затем просто не занятое; всё лишнее — во второй слой.
 * current — что сейчас в полях заказа.
 */
export function placeLayers(
  layers: FormulaLayer[],
  current: [string, string],
  layerLabel: (n: number) => string,
): [string | undefined, string | undefined] {
  const slots: [FormulaLayer[], FormulaLayer[]] = [[], []]
  const useful = layers.filter((l) => formatLines(l.lines ?? []).length)
  for (const l of useful) if (l.layer === 1 || l.layer === 2) slots[l.layer - 1].push(l)
  for (const l of useful) {
    if (l.layer === 1 || l.layer === 2) continue
    const free = [0, 1].filter((i) => !slots[i].length)
    const i = free.find((i) => !current[i].trim()) ?? free[0] ?? 1
    slots[i].push(l)
  }
  return slots.map((ls, i) => (ls.length ? formatFormula(ls, (n) => layerLabel(n + i)) : undefined)) as [string | undefined, string | undefined]
}

/** Сколько компонентов в тексте формулы (строки «код - граммы») */
export const countComponents = (text: string) => text.split('\n').filter((l) => / - .* g$/.test(l)).length

/**
 * Оттенок подложки по смеси белого и чёрного грунта: доля чёрного 0 → P1, ⅓ → P2 (белого ~2x, чёрного ~x),
 * ½ → P3 (поровну), ⅔ → P4 (чёрного ~2x), 1 → P5; берётся ближайший. Нет чисел или оба ноль — пусто.
 */
export function primerShade(white: unknown, black: unknown): string {
  const w = Number(normalizeGrams(String(white ?? '')) || NaN)
  const b = Number(normalizeGrams(String(black ?? '')) || NaN)
  const wv = Number.isFinite(w) ? w : 0
  const bv = Number.isFinite(b) ? b : 0
  if (!(Number.isFinite(w) || Number.isFinite(b)) || wv + bv <= 0) return ''
  const f = bv / (wv + bv)
  const steps = [0, 1 / 3, 1 / 2, 2 / 3, 1]
  let best = 0
  steps.forEach((s, i) => {
    if (Math.abs(f - s) < Math.abs(f - steps[best])) best = i
  })
  return `P${best + 1}`
}

/** Подложка из ответа распознавания: смесь белого/чёрного → P1…P5, иначе код как напечатан */
export function undercoatOf(r: { undercoat?: unknown; white?: unknown; black?: unknown }): string {
  return primerShade(r.white, r.black) || (typeof r.undercoat === 'string' ? r.undercoat.trim() : '')
}
