// Формула краски: компоненты, прочитанные с фото (Claude на сервере), → текст «Q012 - 412.5 g» по строке на компонент.

export interface FormulaLine {
  code: string
  grams: string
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

/** Строки формулы → текст для поля «Формула краски»; строки без кода или граммов пропускаются */
export function formatFormula(lines: FormulaLine[]): string {
  return lines
    .map((l) => ({ code: normalizeCode(l.code), grams: normalizeGrams(l.grams) }))
    .filter((l) => l.code && l.grams)
    .map((l) => `${l.code} - ${l.grams} g`)
    .join('\n')
}
