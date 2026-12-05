import assert from 'node:assert/strict'
import { test } from 'node:test'
import { countComponents, formatFormula, normalizeCode, normalizeGrams } from '../src/formula.ts'

const label = (n: number) => `Слой ${n}`

test('формула с фото → строки «Qxxx - yyy g»', () => {
  const text = formatFormula(
    [{ name: '', lines: [{ code: 'Q012', grams: '412.5' }, { code: 'q 160', grams: '38,20 g' }, { code: 'Q901', grams: '7' }] }],
    label,
  )
  assert.equal(text, 'Q012 - 412.5 g\nQ160 - 38.2 g\nQ901 - 7 g')
  assert.equal(countComponents(text), 3)
})

test('двухслойная краска: блок на каждый слой, подпись с распечатки или «Слой N»', () => {
  const text = formatFormula(
    [
      { name: 'Base:', lines: [{ code: 'Q012', grams: '412.5' }] },
      { name: '', lines: [{ code: 'Q901', grams: '120' }, { code: 'Q905', grams: '3.4' }] },
      { name: 'пустой', lines: [{ code: '', grams: '' }] },
    ],
    label,
  )
  assert.equal(text, 'Base:\nQ012 - 412.5 g\n\nСлой 2:\nQ901 - 120 g\nQ905 - 3.4 g')
  assert.equal(countComponents(text), 3)
})

test('формула: строки без кода или граммов пропускаются', () => {
  assert.equal(formatFormula([{ name: 'Base', lines: [{ code: '', grams: '10' }, { code: 'Q001', grams: '—' }, { code: 'Q002', grams: '1.25' }] }], label), 'Q002 - 1.25 g')
  assert.equal(formatFormula([], label), '')
})

test('формула: нормализация кода и граммов', () => {
  assert.equal(normalizeCode(' q 0 12 '), 'Q012')
  assert.equal(normalizeGrams('412,50'), '412.5')
  assert.equal(normalizeGrams('0.0004'), '0')
  assert.equal(normalizeGrams('abc'), '')
})

test('подложка: заказ из файла понимает «Подложка» / «Podkład»', async () => {
  const { parseOrderText } = await import('../src/textImport.ts')
  assert.equal(parseOrderText('Подложка: SG03').paintUndercoat, 'SG03')
  assert.equal(parseOrderText('Kolor podkładu: G5').paintUndercoat, 'G5')
  assert.equal(parseOrderText('Kod lakieru: LA7W').paintCode, 'LA7W')
})
