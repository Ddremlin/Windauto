import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatFormula, normalizeCode, normalizeGrams } from '../src/formula.ts'

test('формула с фото → строки «Qxxx - yyy g»', () => {
  assert.equal(
    formatFormula([
      { code: 'Q012', grams: '412.5' },
      { code: 'q 160', grams: '38,20 g' },
      { code: 'Q901', grams: '7' },
    ]),
    'Q012 - 412.5 g\nQ160 - 38.2 g\nQ901 - 7 g',
  )
})

test('формула: строки без кода или граммов пропускаются', () => {
  assert.equal(formatFormula([{ code: '', grams: '10' }, { code: 'Q001', grams: '—' }, { code: 'Q002', grams: '1.25' }]), 'Q002 - 1.25 g')
  assert.equal(formatFormula([]), '')
})

test('формула: нормализация кода и граммов', () => {
  assert.equal(normalizeCode(' q 0 12 '), 'Q012')
  assert.equal(normalizeGrams('412,50'), '412.5')
  assert.equal(normalizeGrams('0.0004'), '0')
  assert.equal(normalizeGrams('abc'), '')
})
