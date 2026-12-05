import assert from 'node:assert/strict'
import { test } from 'node:test'
import { countComponents, formatFormula, formulaLayers, placeLayers, primerShade, undercoatOf, normalizeCode, normalizeGrams } from '../src/formula.ts'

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

test('formulaLayers: неполный ответ сервера не роняет разбор', () => {
  const label = (n: number) => `Слой ${n}`
  assert.deepEqual(formulaLayers({ layers: [{ name: 'Base' }, null, { lines: [{ code: 'q1', grams: 5 }, 'x'] }] }), [
    { name: 'Base', layer: 0, lines: [] },
    { name: '', layer: 0, lines: [{ code: 'q1', grams: '5' }] },
  ])
  assert.equal(formatFormula(formulaLayers({ layers: [{ name: 'Base' }, { lines: [{ code: 'q1', grams: 5 }] }] }), label), 'Q1 - 5 g')
  assert.deepEqual(formulaLayers({ lines: [{ code: 'Q2', grams: '1' }] }), [{ name: '', lines: [{ code: 'Q2', grams: '1' }] }])
  assert.deepEqual(formulaLayers(undefined), [])
  assert.deepEqual(formulaLayers({ layers: 'x' }), [])
})

test('placeLayers: слой с фото — в своё поле, непонятный — в первое свободное', () => {
  const label = (n: number) => `Слой ${n}`
  const base = { name: 'Base', layer: 1, lines: [{ code: 'Q012', grams: '400' }] }
  const pearl = { name: 'Pearl', layer: 2, lines: [{ code: 'Q900', grams: '50' }] }
  const unknown = { name: '', layer: 0, lines: [{ code: 'Q100', grams: '10' }] }
  // определённый слой — только в своё поле, второе не трогаем
  assert.deepEqual(placeLayers([pearl], ['Q1 - 1 g', ''], label), [undefined, 'Q900 - 50 g'])
  assert.deepEqual(placeLayers([base, pearl], ['', ''], label), ['Q012 - 400 g', 'Q900 - 50 g'])
  // непонятный: база пустая — туда; база заполнена — во второй слой
  assert.deepEqual(placeLayers([unknown], ['', ''], label), ['Q100 - 10 g', undefined])
  assert.deepEqual(placeLayers([unknown], ['Q1 - 1 g', ''], label), [undefined, 'Q100 - 10 g'])
  // оба заполнены — в базу (с подтверждением замены на экране)
  assert.deepEqual(placeLayers([unknown], ['Q1 - 1 g', 'Q2 - 2 g'], label), ['Q100 - 10 g', undefined])
  // база определена, второй непонятный — во второй слой
  assert.deepEqual(placeLayers([base, unknown], ['', ''], label), ['Q012 - 400 g', 'Q100 - 10 g'])
  // два непонятных — по порядку
  assert.deepEqual(placeLayers([unknown, { ...unknown, lines: [{ code: 'Q7', grams: '7' }] }], ['', ''], label), ['Q100 - 10 g', 'Q7 - 7 g'])
  // пустые слои не занимают поле
  assert.deepEqual(placeLayers([{ name: '', layer: 1, lines: [] }, unknown], ['', ''], label), ['Q100 - 10 g', undefined])
  // трёхслойная: всё сверх базы — во второе поле блоками
  assert.deepEqual(placeLayers([base, pearl, { ...pearl, name: '' }], ['', ''], label), ['Q012 - 400 g', 'Pearl:\nQ900 - 50 g\n\nСлой 3:\nQ900 - 50 g'])
})

test('formulaLayers: номер слоя', () => {
  assert.deepEqual(formulaLayers({ layers: [{ name: '', layer: 2, lines: [] }, { name: '', layer: 7, lines: [] }] }).map((l) => l.layer), [2, 0])
})

test('primerShade: смесь белого и чёрного → P1…P5', () => {
  assert.equal(primerShade('100', '0'), 'P1')
  assert.equal(primerShade('', '50'), 'P5')
  assert.equal(primerShade('0', '50'), 'P5')
  assert.equal(primerShade('100', '100'), 'P3')
  assert.equal(primerShade('200 g', '100 g'), 'P2')
  assert.equal(primerShade('100', '200'), 'P4')
  assert.equal(primerShade('105,5', '198'), 'P4')
  assert.equal(primerShade('90', '10'), 'P1')
  assert.equal(primerShade('', ''), '')
  assert.equal(primerShade('0', '0'), '')
  assert.equal(undercoatOf({ undercoat: 'SG03', white: '', black: '' }), 'SG03')
  assert.equal(undercoatOf({ undercoat: 'SG03', white: '1', black: '1' }), 'P3')
  assert.equal(undercoatOf({}), '')
})
