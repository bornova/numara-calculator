import { parse } from 'mathjs'

const DATE_OR_URL_REGEX = /https?:\/\/\S+|\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g

const NATURAL_LANG_KEYWORD_REGEX =
  /\b(?:to|in|of|per|from|today|now|days?|weeks?|months?|years?|hours?|mins?|minutes?|secs?|seconds?)\b/i

const HAS_MATH_NOTATION_REGEX = /\^|\/|\b(?:sqrt|cbrt|nthRoot|pi|Infinity|infinity)\b|<=|>=|!=/

const LEADING_COLON_LABEL_REGEX = /^(\s*[a-zA-Z_\p{L}](?:[\w\p{L}\p{M}\s]*[\w\p{L}\p{M}])?:\s+)(.+)$/u

const COMMON_UNIT_RATES = new Set([
  'km/h',
  'm/s',
  'cm/s',
  'mm/s',
  'mi/h',
  'mph',
  'ft/s',
  'ft/min',
  'm/min',
  'km/s',
  'kg/m',
  'g/cm',
  'l/min',
  'gal/min',
  'mb/s',
  'gb/s',
  'kb/s',
  'b/s',
  'bit/s',
  'byte/s'
])

function getExcludedRanges(line) {
  const ranges = []
  let i = 0
  let inSingle = false
  let inDouble = false
  let strStart = -1

  while (i < line.length) {
    const ch = line[i]
    const next = line[i + 1]

    if (!inSingle && !inDouble) {
      if (ch === '"') {
        inDouble = true
        strStart = i
        i++
        continue
      }
      if (ch === "'") {
        inSingle = true
        strStart = i
        i++
        continue
      }
      if ((ch === '/' && next === '/') || ch === '#') {
        ranges.push([i, line.length])
        break
      }
    } else if (ch === '\\') {
      i += 2
      continue
    } else if ((inDouble && ch === '"') || (inSingle && ch === "'")) {
      ranges.push([strStart, i + 1])
      inSingle = false
      inDouble = false
      strStart = -1
    }
    i++
  }

  if ((inSingle || inDouble) && strStart >= 0) {
    ranges.push([strStart, line.length])
  }

  for (const m of line.matchAll(DATE_OR_URL_REGEX)) {
    const start = m.index
    const end = start + m[0].length
    if (!ranges.some(([s, e]) => start >= s && end <= e)) {
      ranges.push([start, end])
    }
  }

  return ranges.sort((a, b) => a[0] - b[0])
}

function isInsideRanges(pos, ranges) {
  return ranges.some(([s, e]) => pos >= s && pos < e)
}

function findMatchingParen(str, openIdx) {
  let depth = 0
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === '(') depth++
    else if (str[i] === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function findMatchingParenLeft(str, closeIdx) {
  let depth = 0
  for (let i = closeIdx; i >= 0; i--) {
    if (str[i] === ')') depth++
    else if (str[i] === '(') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function scanLeftOperand(str, opIdx, minIdx) {
  let i = opIdx - 1
  while (i >= minIdx && str[i] === ' ') i--
  if (i < minIdx) return opIdx

  if (str[i] === ')') {
    const openIdx = findMatchingParenLeft(str, i)
    if (openIdx >= minIdx) {
      let j = openIdx - 1
      while (j >= minIdx && /[A-Za-z0-9_]/.test(str[j])) j--
      return j + 1
    }
  }

  let j = i
  while (j >= minIdx && /[A-Za-z0-9_.]/.test(str[j])) j--
  return j + 1
}

function scanRightOperand(str, opIdx, maxIdx) {
  let i = opIdx + 1
  while (i < maxIdx && str[i] === ' ') i++
  if (i >= maxIdx) return opIdx + 1

  if (str[i] === '+' || str[i] === '-') {
    i++
    while (i < maxIdx && str[i] === ' ') i++
  }

  if (i < maxIdx && str[i] === '(') {
    const closeIdx = findMatchingParen(str, i)
    if (closeIdx !== -1 && closeIdx < maxIdx) {
      return closeIdx + 1
    }
  }

  let j = i
  while (j < maxIdx && /[A-Za-z0-9_.]/.test(str[j])) j++
  if (j < maxIdx && str[j] === '(') {
    const closeIdx = findMatchingParen(str, j)
    if (closeIdx !== -1 && closeIdx < maxIdx) {
      j = closeIdx + 1
    }
  }

  if (j < maxIdx && str[j] === '^') {
    return scanRightOperand(str, j, maxIdx)
  }

  return j
}

function isUnitRateSlash(line, slashIdx, leftStart, rightEnd) {
  const left = line.slice(leftStart, slashIdx).trim()
  const right = line.slice(slashIdx + 1, rightEnd).trim()
  if (!left || !right) return false

  const pair = `${left}/${right}`.toLowerCase()
  if (COMMON_UNIT_RATES.has(pair)) return true

  if (/^[A-Za-z]+$/.test(left) && /^[A-Za-z]+(?:\^[+-]?\d+)?$/.test(right)) {
    const before = line.slice(0, leftStart)
    if (/(?:\d|\s)$/.test(before) && !/[+\-*/=(]$/.test(before.trimEnd())) {
      return true
    }
  }
  return false
}

function mergeOverlappingSpans(spans) {
  if (spans.length <= 1) return spans
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end)
  const merged = [sorted[0]]

  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1]
    const curr = sorted[i]
    if (curr.start <= prev.end) {
      prev.end = Math.max(prev.end, curr.end)
    } else {
      merged.push(curr)
    }
  }
  return merged
}

function hasAnyUnitRateSlash(expr) {
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] !== '/') continue
    if (expr[i + 1] === '/' || expr[i - 1] === '/') continue
    const leftStart = scanLeftOperand(expr, i, 0)
    const rightEnd = scanRightOperand(expr, i, expr.length)
    if (leftStart < i && rightEnd > i + 1 && isUnitRateSlash(expr, i, leftStart, rightEnd)) {
      return true
    }
  }
  return false
}

function extractMathSegment(line) {
  if (!line || !line.trim()) return null

  const excluded = getExcludedRanges(line)
  let exprEnd = line.length
  for (const [s, e] of excluded) {
    if (e === line.length && (line.slice(s, s + 2) === '//' || line[s] === '#')) {
      exprEnd = s
      break
    }
    // Skip lines containing quoted strings or dates/URLs for full-line AST
    return null
  }

  let exprStart = 0
  const rawHead = line.slice(0, exprEnd)
  const labelMatch = rawHead.match(LEADING_COLON_LABEL_REGEX)
  if (labelMatch) {
    exprStart = labelMatch[1].length
  }

  // Trim whitespace around the expression segment
  while (exprStart < exprEnd && /\s/.test(line[exprStart])) exprStart++
  while (exprEnd > exprStart && /\s/.test(line[exprEnd - 1])) exprEnd--

  if (exprStart >= exprEnd) return null

  return {
    start: exprStart,
    end: exprEnd,
    text: line.slice(exprStart, exprEnd)
  }
}

function unwrapParens(node) {
  let cur = node
  while (cur && cur.isParenthesisNode) {
    cur = cur.content
  }
  return cur
}

function texHandler(node, options) {
  if (node.isSymbolNode) {
    if (node.name === '__PH__') return '\\square'
    if (node.name === 'Infinity' || node.name === 'infinity') return '\\infty'
    return undefined
  }

  if (node.isOperatorNode) {
    if (node.op === '/' && node.args.length === 2) {
      const num = unwrapParens(node.args[0])
      const den = unwrapParens(node.args[1])
      return `\\frac{${num.toTex(options)}}{${den.toTex(options)}}`
    }

    if (node.op === '^' && node.args.length === 2) {
      const baseNode = node.args[0]
      const expNode = unwrapParens(node.args[1])
      let baseTex = baseNode.toTex(options)
      if (baseNode.isOperatorNode && baseNode.op === '/') {
        baseTex = `\\left(${baseTex}\\right)`
      }
      return `${baseTex}^{${expNode.toTex(options)}}`
    }

    if (node.op === '*' && node.implicit && node.args.length === 2) {
      const left = node.args[0].toTex(options)
      const right = node.args[1].toTex(options)
      return `${left}\\,${right}`
    }
  }

  return undefined
}

function nodeToLatex(node) {
  return node
    .toTex({
      parenthesis: 'keep',
      implicit: 'hide',
      handler: texHandler
    })
    .replace(/~/g, '\\,')
    .trim()
}

function completeIncompleteExpr(expr) {
  let s = expr.trim()
  // Strip trailing '=' if user just typed 'f(x) ='
  if (s.endsWith('=')) {
    s = s.slice(0, -1).trimEnd()
  }
  if (!s) return null

  // Replace trailing binary operator or open paren/comma with placeholder
  if (/[+\-*/^,(]$/.test(s)) {
    s += '__PH__'
  }

  // Auto-close unclosed parentheses
  let depth = 0
  for (const ch of s) {
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
  }
  if (depth > 0) {
    s += ')'.repeat(depth)
  }

  return s
}

/**
 * Converts a full Numara line (or its expression part) to KaTeX LaTeX using mathjs AST.
 * Returns `null` when the line has no math notation or uses natural-language/unit-rate syntax.
 * @param {string} line
 * @param {{ allowIncomplete?: boolean }} [options]
 * @returns {string | null}
 */
export function lineToLatex(line, { allowIncomplete = false } = {}) {
  const seg = extractMathSegment(line)
  if (!seg) return null

  const expr = seg.text
  if (!HAS_MATH_NOTATION_REGEX.test(expr)) return null
  if (NATURAL_LANG_KEYWORD_REGEX.test(expr)) return null
  if (hasAnyUnitRateSlash(expr)) return null

  try {
    const node = parse(expr)
    return nodeToLatex(node)
  } catch {
    if (!allowIncomplete) return null
    const completed = completeIncompleteExpr(expr)
    if (!completed) return null
    try {
      const node = parse(completed)
      return nodeToLatex(node)
    } catch {
      return null
    }
  }
}

/**
 * Returns the full-line math span `{ start, end, text, latex }` when `lineToLatex` succeeds,
 * or falls back to granular `findMathSpans(line)` for mixed natural-language/unit lines.
 * @param {string} line
 * @returns {Array<{ start: number, end: number, text: string, latex: string }>}
 */
export function getLinePrettySpans(line) {
  const fullLatex = lineToLatex(line, { allowIncomplete: false })
  if (fullLatex) {
    const seg = extractMathSegment(line)
    if (seg) {
      return [{ start: seg.start, end: seg.end, text: seg.text, latex: fullLatex }]
    }
  }
  return findMathSpans(line)
}

/**
 * Fallback granular span finder for mixed natural-language/unit lines (e.g. `100 km/h`, `55 ft^2 to m^2`).
 * @param {string} line
 * @returns {Array<{ start: number, end: number, text: string, latex: string }>}
 */
export function findMathSpans(line) {
  if (!line || line.trim().length === 0) return []

  const excluded = getExcludedRanges(line)
  const rawSpans = []

  const rootRegex = /\b(sqrt|cbrt|nthRoot)\s*\(/g
  for (const m of line.matchAll(rootRegex)) {
    const start = m.index
    if (isInsideRanges(start, excluded)) continue
    const openIdx = start + m[0].length - 1
    const closeIdx = findMatchingParen(line, openIdx)
    if (closeIdx !== -1) {
      rawSpans.push({ start, end: closeIdx + 1 })
    }
  }

  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '^' || isInsideRanges(i, excluded)) continue
    const leftStart = scanLeftOperand(line, i, 0)
    const rightEnd = scanRightOperand(line, i, line.length)
    if (leftStart < i && rightEnd > i + 1) {
      rawSpans.push({ start: leftStart, end: rightEnd })
    }
  }

  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '/' || isInsideRanges(i, excluded)) continue
    if (line[i + 1] === '/' || line[i - 1] === '/') continue
    const leftStart = scanLeftOperand(line, i, 0)
    const rightEnd = scanRightOperand(line, i, line.length)
    if (leftStart >= i || rightEnd <= i + 1) continue
    if (isUnitRateSlash(line, i, leftStart, rightEnd)) continue
    rawSpans.push({ start: leftStart, end: rightEnd })
  }

  for (const m of line.matchAll(/\b(pi|Infinity|infinity)\b/g)) {
    const start = m.index
    const end = start + m[0].length
    if (!isInsideRanges(start, excluded)) {
      rawSpans.push({ start, end })
    }
  }

  const merged = mergeOverlappingSpans(rawSpans)

  return merged
    .map(({ start, end }) => {
      const text = line.slice(start, end)
      try {
        const latex = nodeToLatex(parse(text))
        return { start, end, text, latex }
      } catch {
        return null
      }
    })
    .filter((s) => s && s.latex && s.latex !== s.text)
}

export function exprToLatex(expr) {
  if (!expr) return ''
  try {
    return nodeToLatex(parse(expr.trim()))
  } catch {
    return expr.trim()
  }
}

export function formatAnswerPrettyHtml(rawHtml) {
  if (!rawHtml || !rawHtml.includes('class="answer"')) return rawHtml

  return rawHtml.replace(/(<span\b[^>]*class="answer"[^>]*>)([\s\S]*?)(<\/span>)/g, (full, open, inner, close) => {
    const prettyInner = inner.replace(/\^(\([^)]+\)|[+-]?\d+|[A-Za-z]+)/g, (_, exp) => {
      const cleanExp = exp.startsWith('(') && exp.endsWith(')') ? exp.slice(1, -1) : exp
      return `<sup>${cleanExp}</sup>`
    })
    return `${open}${prettyInner}${close}`
  })
}
