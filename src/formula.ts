// Формула краски: компоненты, прочитанные с фото (Claude на сервере), → текст «Q012 - 412.5 g» по строке на компонент.
// Двух- и трёхслойная краска (база + перламутр и т.п.) — у каждого слоя свой блок с заголовком.

export interface FormulaLine {
  code: string
  grams: string
}

export interface FormulaLayer {
  // подпись слоя с распечатки («Base», «Warstwa 2»); пусто — нет подписи
  name: string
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
      .map((l) => ({ name: typeof l.name === 'string' ? l.name : '', lines: asLines(l.lines) }))
  return o.lines ? [{ name: '', lines: asLines(o.lines) }] : []
}

/** Сколько компонентов в тексте формулы (строки «код - граммы») */
export const countComponents = (text: string) => text.split('\n').filter((l) => / - .* g$/.test(l)).length
