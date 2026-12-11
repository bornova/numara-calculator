import assert from 'node:assert/strict'
import test from 'node:test'

import {
  exprToLatex,
  findMathSpans,
  formatAnswerPrettyHtml,
  getLinePrettySpans,
  lineToLatex
} from '../src/js/editor/prettyMathCore.js'

test('prettyMath: Dennis screenshot cases (fractions, precedence, roots)', () => {
  // (1/2)^2 should wrap (1/2) in parens with superscript 2
  const p1 = lineToLatex('(1/2)^2')
  assert.ok(p1.includes('\\left(\\frac{1}{2}\\right)^{2}'), `Got: ${p1}`)

  // (1+2)/3 -> \frac{1+2}{3}
  assert.equal(lineToLatex('(1+2)/3'), '\\frac{1+2}{3}')

  // x^2 + 1/2x -> x^2 + (1/2)*x (NOT 1/(2x))
  const p3 = lineToLatex('x^2 + 1/2x')
  assert.ok(p3.includes('\\frac{1}{2}') && !p3.includes('\\frac{1}{2\\,'), `Got: ${p3}`)

  // x^2 + 1/(2x) -> x^2 + \frac{1}{2\,x}
  const p3b = lineToLatex('x^2 + 1/(2x)')
  assert.ok(p3b.includes('\\frac{1}{2\\,'), `Got: ${p3b}`)

  // 1/2mv^2 -> \frac{1}{2}\,mv^2 (NOT 1/(2mv^2))
  const p4 = lineToLatex('1/2mv^2')
  assert.ok(p4.startsWith('\\frac{1}{2}\\,'), `Got: ${p4}`)
  assert.ok(!p4.includes('\\frac{1}{2mv'), `Got: ${p4}`)

  // 1/2(m)(v^2) -> \frac{1}{2}\,(m)\,(v^2) (NOT 1/(2m))
  const p4b = lineToLatex('1/2(m)(v^2)')
  assert.ok(p4b.startsWith('\\frac{1}{2}\\,'), `Got: ${p4b}`)
  assert.ok(p4b.includes('v^{2}'), `Got: ${p4b}`)

  // 1/2 * m * v^2
  const p4c = lineToLatex('1/2 * m * v^2')
  assert.ok(p4c.startsWith('\\frac{1}{2}\\cdot\\mathrm{m}\\cdot') && p4c.includes('^{2}'), `Got: ${p4c}`)

  // sqrt(1)
  assert.equal(lineToLatex('sqrt(1)'), '\\sqrt{1}')
})

test('prettyMath: real-time incomplete expression preview', () => {
  const inc1 = lineToLatex('(1+2)/', { allowIncomplete: true })
  assert.equal(inc1, '\\frac{1+2}{\\square}')

  const inc2 = lineToLatex('(1/2)^', { allowIncomplete: true })
  assert.equal(inc2, '\\left(\\frac{1}{2}\\right)^{\\square}')

  const inc3 = lineToLatex('sqrt(', { allowIncomplete: true })
  assert.equal(inc3, '\\sqrt{\\square}')

  // Without allowIncomplete, incomplete expressions return null
  assert.equal(lineToLatex('(1+2)/', { allowIncomplete: false }), null)
})

test('prettyMath: exponents, roots, and fractions', () => {
  assert.equal(exprToLatex('2^10'), '2^{10}')
  assert.ok(exprToLatex('(x + 1)^2').includes('^{2}'))
  assert.equal(exprToLatex('10^-3'), '10^{-3}')
  assert.equal(exprToLatex('e^(2x)').replace(/\s+/g, ''), 'e^{2\\,x}')
  assert.ok(exprToLatex('sqrt(x^2 + 1)').includes('\\sqrt{'))
  assert.equal(exprToLatex('cbrt(27)'), '\\sqrt[3]{27}')
  assert.equal(exprToLatex('nthRoot(16, 4)'), '\\sqrt[4]{16}')
})

test('prettyMath: skips dates, comments, strings, currency, and unit rates', () => {
  assert.deepEqual(getLinePrettySpans('1 USD to TRY'), [])
  assert.deepEqual(getLinePrettySpans('today + 9 days'), [])
  assert.deepEqual(getLinePrettySpans('10% of ans'), [])
  assert.deepEqual(getLinePrettySpans('12/13/2025'), [])
  assert.deepEqual(getLinePrettySpans('2025-12-13'), [])
  assert.deepEqual(getLinePrettySpans('100 km/h'), [])
  assert.deepEqual(getLinePrettySpans('// 2^2 + 1/2'), [])
  assert.deepEqual(getLinePrettySpans('"2^2 + 1/2"'), [])
  assert.equal(lineToLatex('1 USD to TRY'), null)
  assert.equal(lineToLatex('100 km/h'), null)
})

test('prettyMath: symbolic tokens and labels', () => {
  const spans = findMathSpans('2 * pi')
  assert.equal(spans.length, 1)
  assert.equal(spans[0].text, 'pi')
  assert.equal(spans[0].latex, '\\pi')

  const labeled = getLinePrettySpans('ke: 1/2 * m * v^2')
  assert.equal(labeled.length, 1)
  assert.equal(labeled[0].text, '1/2 * m * v^2')
})

test('prettyMath: formats answer superscripts while preserving attributes', () => {
  const raw = '<span class="answer" data-answer="551.1122 ft^2" data-raw="551.1122 ft^2">551.1122 ft^2</span>'
  const pretty = formatAnswerPrettyHtml(raw)
  assert.equal(
    pretty,
    '<span class="answer" data-answer="551.1122 ft^2" data-raw="551.1122 ft^2">551.1122 ft<sup>2</sup></span>'
  )
})
