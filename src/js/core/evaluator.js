import * as formulajs from '@formulajs/formulajs'
import { DateTime, Settings } from 'luxon'
import { factory } from 'mathjs'
import nerdamer from 'nerdamer-prime'

import {
  CLASS_LINE_ERROR_LINK,
  DATE_DIFF_CANDIDATE_REGEX,
  isInternalScopeKey,
  PAGE_OBJECT_SYMBOL,
  REGEX_ASSIGNMENT,
  REGEX_CONTINUATION,
  REGEX_CONVERSION_SUFFIX,
  REGEX_DATE_TERM,
  REGEX_DATE_TIME,
  REGEX_PCNT_OF,
  REGEX_PCNT_RATIO,
  REGEX_PLOT
} from './constants.js'
import {
  formatAnswer,
  formatAnswerHtml,
  formatErrorHtml,
  formatPageLinkHtml,
  formatPlotAnswerHtml,
  stripAnswer
} from './formatter.js'
import {
  calcState,
  currencySymbolsRegex,
  getDateFormatSettings,
  getFlexibleFormat,
  math,
  refreshCurrencyState,
  replaceCurrencySymbol
} from './mathInstance.js'
import {
  normalizeNumberInput,
  normalizePowerOperator,
  stripComments,
  stripLeadingColonLabel,
  transformOutsideStrings
} from './preprocessor.js'
import { applyUdfuToMath, isPlainNamespaceObject } from './udfu.js'
import { findPageByRef, getSystemLocale } from './utils.js'

Settings.defaultNumberingSystem = 'latn'
Settings.defaultOutputCalendar = 'iso8601'

/**
 * Recursively unboxes Math.js `BigNumber`, `Fraction`, and `Matrix` values into native JS primitives/arrays
 * so external libraries (`formulajs`, Luxon `DateTime`) work across all `numericOutput` modes.
 * @param {*} val Argument value.
 * @returns {*}
 */
function unboxExternalArg(val) {
  if (!val || typeof val !== 'object') {
    return val
  }

  if (val.isBigNumber || val.isFraction) {
    return typeof val.toNumber === 'function' ? val.toNumber() : Number(val.valueOf())
  }

  if (val.isMatrix) {
    return val.toArray().map(unboxExternalArg)
  }

  if (Array.isArray(val)) {
    return val.map(unboxExternalArg)
  }

  if (Object.getPrototypeOf(val) === Object.prototype) {
    const out = {}

    for (const [k, v] of Object.entries(val)) {
      out[k] = unboxExternalArg(v)
    }

    return out
  }

  return val
}

function wrapLuxonValue(result) {
  if (!DateTime.isDateTime(result)) {
    return result
  }

  return new Proxy(result, {
    get(target, prop) {
      if (prop === 'constructor') {
        return Object
      }

      if (prop === '__proto__' || prop === 'prototype') {
        return undefined
      }

      const val = Reflect.get(target, prop, target)

      if (typeof val !== 'function') {
        return val
      }

      return (...args) => wrapLuxonValue(val.apply(target, args.map(unboxExternalArg)))
    }
  })
}

const wrappedFormulajs = Object.fromEntries(
  Object.entries(formulajs).map(([key, fn]) => [
    key,
    typeof fn === 'function' ? (...args) => fn(...args.map(unboxExternalArg)) : fn
  ])
)

const wrappedDateTime = new Proxy(DateTime, {
  get(target, prop, receiver) {
    const val = Reflect.get(target, prop, receiver)

    if (typeof val !== 'function') {
      return val
    }

    return (...args) => wrapLuxonValue(val.apply(target, args.map(unboxExternalArg)))
  }
})

// Import Formula.js, Nerdamer, Luxon DateTime, and cross-page helper into Math.js
math.import(factory('formulajs', [], () => wrappedFormulajs))
math.import(factory('nerdamer', [], () => nerdamer))
math.import(factory('DateTime', [], () => wrappedDateTime))
math.import({ page: (name) => loadPageScope(name) }, { override: true })

export const formulajsKeys = Object.keys(wrappedFormulajs)

const keywords = [
  { key: 'avg', regex: /\bavg\b/, fn: (stats) => math.mean(stats.runningTotal) },
  { key: 'subavg', regex: /\bsubavg\b/, fn: (stats) => math.mean(stats.runningSubtotal) },
  { key: 'total', regex: /\btotal\b/, fn: (stats) => math.sum(stats.runningTotal) },
  { key: 'subtotal', regex: /\bsubtotal\b/, fn: (stats) => math.sum(stats.runningSubtotal) }
]
const KEYWORDS_REGEX = new RegExp(`\\b(?:${keywords.map((kw) => kw.key).join('|')})\\b`)

const MAX_CACHE_SIZE = 1000
const compiledExpressions = new Map()
const pageScopeCache = new Map()
const loadingStack = new Set()

const udfuState = {
  previouslyImportedUDFs: [],
  previouslyCreatedUnits: []
}

const lastApplied = {
  func: null,
  unit: null
}

let evaluationCache = []
let lastActivePage = null
let lastSettingsSignature = ''
let lastPagesSignature = ''
let lastDateTimeSignature = ''
let currentPages = []
let activePageId = null

/**
 * Checks whether a scope value can be mutated in place by expressions (e.g. `a[1] = 99`, `o.x = 99`).
 * @param {*} val Value to inspect.
 * @returns {boolean}
 */
function isMutableScopeValue(val) {
  if (!val || typeof val !== 'object') {
    return false
  }

  if (Array.isArray(val) || math.isMatrix(val)) {
    return true
  }

  return val.constructor === Object && !val[PAGE_OBJECT_SYMBOL]
}

/**
 * Deep-clones mutable scope values (`Matrix`, `Array`, plain `Object`) so in-place mutations
 * on subsequent lines do not corrupt cached `scopeDelta` snapshots, preserving alias sharing via `aliasMap`.
 * @param {*} val Value to clone.
 * @param {Map|null} [aliasMap=null] Optional map tracking original -> cloned references.
 * @returns {*}
 */
function cloneScopeValue(val, aliasMap = null) {
  if (!isMutableScopeValue(val)) {
    return val
  }

  if (aliasMap?.has(val)) {
    return aliasMap.get(val)
  }

  try {
    const cloned = math.clone(val)
    aliasMap?.set(val, cloned)

    return cloned
  } catch {
    return val
  }
}

/**
 * Map subclass that records per-line key modifications so the evaluation cache
 * can store compact per-line deltas instead of cloning the full scope on every line.
 */
class TrackedScope extends Map {
  constructor() {
    super()
    this.touched = new Set()
    this.deleted = new Set()
  }

  resetTracking() {
    this.touched.clear()
    this.deleted.clear()
  }

  get(key) {
    const val = super.get(key)

    if (isMutableScopeValue(val)) {
      this.touched.add(key)
    }

    return val
  }

  peek(key) {
    return super.get(key)
  }

  set(key, value) {
    this.touched.add(key)
    this.deleted.delete(key)
    return super.set(key, value)
  }

  setUntracked(key, value) {
    return super.set(key, value)
  }

  delete(key) {
    this.deleted.add(key)
    this.touched.delete(key)
    return super.delete(key)
  }

  deleteUntracked(key) {
    return super.delete(key)
  }
}

/**
 * Builds a deterministic signature of calculation-affecting settings only.
 * @param {object} settings Application settings.
 * @returns {string}
 */
function getCalcSettingsSignature(settings) {
  if (!settings) {
    return ''
  }

  return JSON.stringify({
    contPrevLine: settings.contPrevLine,
    copyThouSep: settings.copyThouSep,
    currency: settings.currency,
    dateDay: settings.dateDay,
    dateFormat: settings.dateFormat,
    expLower: settings.expLower,
    expUpper: settings.expUpper,
    lineErrors: settings.lineErrors,
    matrixType: settings.matrixType,
    mixedInput: settings.mixedInput,
    notation: settings.notation,
    numberFormat: settings.numberFormat,
    numericOutput: settings.numericOutput,
    precision: settings.precision,
    predictable: settings.predictable,
    systemLocale: settings.systemLocale,
    thouSep: settings.thouSep
  })
}

/**
 * Retrieve a compiled Math.js expression. If the expression has not been
 * compiled before, compile it and store it in the cache.
 * @param {string} expr Expression string to compile.
 * @returns {Object} Compiled expression with an evaluate method.
 */
function getCompiledExpression(expr) {
  let compiled = compiledExpressions.get(expr)

  if (!compiled) {
    if (compiledExpressions.size >= MAX_CACHE_SIZE) {
      compiledExpressions.delete(compiledExpressions.keys().next().value)
    }

    compiled = math.compile(expr)
    compiledExpressions.set(expr, compiled)
  }

  return compiled
}

/**
 * Checks whether a value can participate in running totals and averages.
 * @param {*} value Evaluated answer value.
 * @returns {boolean}
 */
function isSummableValue(value) {
  return (
    (typeof value === 'number' && Number.isFinite(value)) ||
    Boolean(math.isBigNumber(value)) ||
    Boolean(math.isFraction(value)) ||
    Boolean(math.isUnit(value))
  )
}

let cachedDateConfigKey = ''
let cachedDateConfig = null

function getResolvedDateConfig() {
  const sysLocale = getSystemLocale(calcState.settings)
  const rawFmt = calcState.settings?.dateFormat || 'MM/dd/yyyy'
  const key = `${sysLocale}|${rawFmt}`

  if (key !== cachedDateConfigKey || !cachedDateConfig) {
    const locales = sysLocale && sysLocale.toLowerCase() !== 'en-us' ? [sysLocale, 'en-US'] : ['en-US']
    const dateFormats = getDateFormatSettings()
    const flexToday = getFlexibleFormat(dateFormats.todayFormat)
    const flexTodayDay = getFlexibleFormat(dateFormats.todayDayFormat)

    cachedDateConfigKey = key
    cachedDateConfig = {
      sysLocale,
      locales,
      formats: [
        { parse: getFlexibleFormat(dateFormats.nowDayFormat), display: dateFormats.nowDayFormat, hasTime: true },
        { parse: getFlexibleFormat(dateFormats.nowFormat), display: dateFormats.nowFormat, hasTime: true },
        { parse: `${flexTodayDay} T`, display: `${dateFormats.todayDayFormat} T`, hasTime: true },
        { parse: `${flexToday} T`, display: `${dateFormats.todayFormat} T`, hasTime: true },
        { parse: flexTodayDay, display: dateFormats.todayDayFormat, hasTime: false },
        { parse: flexToday, display: dateFormats.todayFormat, hasTime: false }
      ]
    }
  }

  return cachedDateConfig
}

/**
 * Resolves a date/time string or scope variable into a Luxon `DateTime` according to active date format settings.
 * @param {string} rawCandidate Date expression or variable name.
 * @returns {{ fmt: string, dt: DateTime, hasTime: boolean } | null}
 */
function resolveDateOperand(rawCandidate) {
  const candidate = rawCandidate ? rawCandidate.trim() : ''

  if (!candidate) {
    return null
  }

  const { sysLocale, locales, formats } = getResolvedDateConfig()

  const matchDateFormats = (str) => {
    for (const loc of locales) {
      for (const fmt of formats) {
        const dt = DateTime.fromFormat(str, fmt.parse, { locale: loc })

        if (dt.isValid) {
          return { fmt: fmt.display, dt: dt.setLocale(sysLocale), hasTime: fmt.hasTime }
        }
      }
    }

    return null
  }

  let found = matchDateFormats(stripAnswer(candidate).trim())

  if (!found) {
    if (/^[a-zA-Z_\p{L}][\w\p{L}\p{M}]*$/u.test(candidate) && calcState.mathScope.has(candidate)) {
      const scopeVal = calcState.mathScope.peek(candidate)

      if (typeof scopeVal === 'string') {
        found = matchDateFormats(stripAnswer(scopeVal).trim())
      }
    } else {
      try {
        const evaluatedDate = math.evaluate(candidate, calcState.mathScope)

        if (typeof evaluatedDate === 'string') {
          found = matchDateFormats(stripAnswer(evaluatedDate).trim())
        }
      } catch {
        // Ignore evaluation errors for non-date expressions
      }
    }
  }

  return found
}

/**
 * Attempts to evaluate a date subtraction expression (`date1 - date2 [in/to unit]`) into a Math.js `Unit`.
 * @param {string} line Line expression (without leading label).
 * @returns {* | null} Evaluated Math.js `Unit`, or `null` if not a valid date difference.
 */
function tryEvaluateDateDiff(line) {
  let assignVar = null
  let expr = line.trim()

  const assignMatch = expr.match(REGEX_ASSIGNMENT)
  if (assignMatch) {
    assignVar = assignMatch[1]
    expr = assignMatch[2].trim()
  }

  let targetUnit = null
  const unitSuffixMatch = expr.match(/^(.+?)\s+\b(?:to|in)\s+([a-zA-Z]+)\s*$/i)
  if (unitSuffixMatch) {
    expr = unitSuffixMatch[1].trim()
    targetUnit = unitSuffixMatch[2]
  }

  if (REGEX_DATE_TIME.test(expr)) {
    return null
  }

  const splitMatch =
    expr.match(/^(.+?)\s+-\s+(.+)$/) || expr.match(/^(.+?)(?<!\b\d{4}|\b\d{4}-\d{1,2})-(?!\d{1,2}-\d{1,2}\b)(.+)$/)
  if (!splitMatch) {
    return null
  }

  const leftFound = resolveDateOperand(splitMatch[1])
  if (!leftFound) {
    return null
  }

  const rightFound = resolveDateOperand(splitMatch[2])
  if (!rightFound) {
    return null
  }

  const baseUnit = leftFound.hasTime || rightFound.hasTime ? 'hours' : 'days'
  const diffVal = leftFound.dt.diff(rightFound.dt, baseUnit)[baseUnit]
  let resultUnit = math.unit(diffVal, baseUnit)

  if (targetUnit) {
    resultUnit = resultUnit.to(targetUnit)
  }

  if (assignVar) {
    calcState.mathScope.set(assignVar, resultUnit)
  }

  return resultUnit
}

const VALID_COLON_LABEL_REGEX = /^[a-zA-Z_\p{L}](?:[\w\p{L}\p{M}\s]*[\w\p{L}\p{M}])?$/u
const DATE_LITERAL_LIKE_REGEX =
  /^(?:[\p{L}\p{M}.]+,\s+)?\d{1,4}[/-]\d{1,2}[/-]\d{1,4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?$/iu
const KEYWORD_ASSIGN_REGEX = /^\s*(avg|subavg|total|subtotal)\s*=[^=]/
const PAGE_CALL_REGEX = /\bpage\s*\(/

/**
 * Secondary evaluate method to try if compiled `math.evaluate` fails.
 * Supports labels, date/time arithmetic, totals, averages, and percentage operations.
 * @param {string} line The line to evaluate.
 * @param {Object} stats Object holding runningTotal and runningSubtotal.
 * @returns {*} The evaluated result.
 */
function altEvaluate(line, stats) {
  let parsedLine = line

  const colonIndex = parsedLine.search(/:(?!\d)/)

  if (colonIndex > 0 && !parsedLine.trim().startsWith('{') && !/\s/.test(parsedLine[colonIndex - 1])) {
    const left = parsedLine.slice(0, colonIndex).trim()

    if (VALID_COLON_LABEL_REGEX.test(left)) {
      let isLabel = !calcState.mathScope.has(left)

      if (!isLabel) {
        try {
          isLabel = typeof math.evaluate(left, calcState.mathScope) !== 'number'
        } catch {
          isLabel = true
        }
      }

      if (isLabel) {
        parsedLine = parsedLine.slice(colonIndex + 1)
      }
    }
  }

  // Temporarily bind keyword values (avg, subavg, total, subtotal) into scope
  // so expressions like `total^2` or `total * 2` preserve proper operator precedence and types.
  const injectedKeywords = []
  const assignedKw = parsedLine.match(KEYWORD_ASSIGN_REGEX)?.[1] ?? null

  if (KEYWORDS_REGEX.test(parsedLine)) {
    for (const { key, regex, fn } of keywords) {
      if (key !== assignedKw && !calcState.mathScope.has(key) && regex.test(parsedLine)) {
        let kwVal

        try {
          kwVal = fn(stats)
        } catch {
          kwVal = 'n/a'
        }

        calcState.mathScope.setUntracked(key, kwVal)
        injectedKeywords.push(key)
      }
    }
  }

  try {
    const dateDiffResult = tryEvaluateDateDiff(parsedLine)
    if (dateDiffResult !== null) {
      return dateDiffResult
    }

    // Handle date/time arithmetic.
    const dateMatch = REGEX_DATE_TIME.exec(parsedLine)

    if (dateMatch) {
      let assignPrefix = ''
      let datePart = parsedLine

      const assignMatch = parsedLine.match(REGEX_ASSIGNMENT)

      if (assignMatch) {
        assignPrefix = `${assignMatch[1]} = `
        datePart = assignMatch[2]
      }

      const partMatch = REGEX_DATE_TIME.exec(datePart)
      const rawLineDate = partMatch ? datePart.slice(0, partMatch.index).trim() : datePart.trim()
      const lineDateRight = partMatch ? datePart.slice(partMatch.index).trim() : ''

      const found = resolveDateOperand(rawLineDate)

      if (!found && DATE_LITERAL_LIKE_REGEX.test(rawLineDate)) {
        return 'Invalid Date'
      }

      if (found) {
        const remaining = lineDateRight.replace(REGEX_DATE_TERM, '').trim()
        let updatedDt = found.dt

        if (!remaining) {
          let match
          REGEX_DATE_TERM.lastIndex = 0

          while ((match = REGEX_DATE_TERM.exec(lineDateRight)) !== null) {
            const sign = match[1] === '-' ? -1 : 1
            const exprStr = match[2].trim() || '1'
            const rawUnit = match[3].toLowerCase()
            const unitAliases = { sec: 'second', min: 'minute', hr: 'hour' }
            const unitName = unitAliases[rawUnit] || rawUnit
            const amount = Number(math.evaluate(exprStr, calcState.mathScope)) * sign

            if (!Number.isFinite(amount)) {
              throw new Error('Invalid date duration')
            }

            if (unitName === 'decade') {
              updatedDt = updatedDt.plus({ years: amount * 10 })
            } else if (unitName === 'century' || unitName === 'centuries') {
              updatedDt = updatedDt.plus({ years: amount * 100 })
            } else if (unitName === 'millennium' || unitName === 'millennia') {
              updatedDt = updatedDt.plus({ years: amount * 1000 })
            } else {
              updatedDt = updatedDt.plus({ [unitName + 's']: amount })
            }
          }
        } else {
          const rightUnit = math.evaluate(lineDateRight + ' to hours', calcState.mathScope)
          const durHrs =
            typeof rightUnit?.toNumber === 'function'
              ? rightUnit.toNumber('hours')
              : Number(String(rightUnit).split(' ')[0])

          if (!Number.isFinite(durHrs)) {
            throw new Error('Invalid date duration')
          }

          updatedDt = updatedDt.plus({ hours: durHrs })
        }

        let outputFmt = found.fmt

        if (calcState.settings.dateDay && !outputFmt.includes('ccc')) {
          outputFmt = 'ccc, ' + outputFmt
        }

        const dtLine = updatedDt.toFormat(outputFmt)

        parsedLine = `${assignPrefix}"${dtLine}"`
      }
    }

    // Convert "% of" syntax to arithmetic outside string literals
    parsedLine = transformOutsideStrings(parsedLine, (segment) => segment.replaceAll(REGEX_PCNT_OF, '/100*'))

    return math.evaluate(parsedLine, calcState.mathScope)
  } finally {
    for (const key of injectedKeywords) {
      calcState.mathScope.deleteUntracked(key)
    }
  }
}

/**
 * Checks whether a line references a built-in aggregation keyword (`avg`, `subavg`, `total`, `subtotal`)
 * that is not currently bound as a user variable in scope and is not being assigned on this line.
 * @param {string} line Line expression.
 * @param {Map} scope Active math scope.
 * @returns {boolean}
 */
function hasUnboundKeyword(line, scope) {
  if (!KEYWORDS_REGEX.test(line)) {
    return false
  }

  if (/^\s*(?:avg|subavg|total|subtotal)\s*=[^=]/.test(line)) {
    return false
  }

  for (const { key, regex } of keywords) {
    if (regex.test(line) && !scope.has(key)) {
      return true
    }
  }

  return false
}

/**
 * Formats a previous line's evaluated answer for safe prefixing in `contPrevLine` continuation.
 * @param {*} val Previous line answer.
 * @returns {string}
 */
function formatContinuationOperand(val) {
  if (math.isFraction(val)) {
    return `(${val.toFraction()})`
  }

  if (math.isComplex(val)) {
    return `(${val})`
  }

  if (typeof val === 'bigint') {
    return `bigint("${val.toString()}")`
  }

  if (Array.isArray(val)) {
    return `[${val.map(formatContinuationOperand).join(', ')}]`
  }

  if (math.isMatrix(val)) {
    return formatContinuationOperand(val.toArray())
  }

  if (val !== undefined && val !== null) {
    return String(val)
  }

  return ''
}

/**
 * Evaluate a single line and return the HTML answer or error markup.
 * @param {string} line The line to evaluate.
 * @param {number} lineIndex The line index (0-based).
 * @param {Object} stats Object holding runningTotal and runningSubtotal.
 * @param {string} prevLineText The raw text of the previous line.
 * @returns {{ html: string, resetSubtotal: boolean, summableVal: * }}
 */
function evaluateLine(line, lineIndex, stats, prevLineText) {
  let answer, answerCopy, answerOut
  let resetSubtotal = false
  let summableVal = undefined

  try {
    // Strip leading text label (`label: expr`) before number normalization and evaluation
    line = stripLeadingColonLabel(line)

    // Pre-process number format and currency symbols
    line = normalizeNumberInput(line)

    // Accept Python-style exponents (`a ** b`)
    line = normalizePowerOperator(line)

    if (currencySymbolsRegex) {
      line = transformOutsideStrings(line, (segment) =>
        segment.replace(currencySymbolsRegex, (match, num, symbol, posNum, negNum, offset, fullStr) => {
          if (num) {
            return num
          }

          const symbolIdent = symbol.endsWith('/') ? symbol.slice(0, -1) : /^[a-zA-Z]+$/.test(symbol) ? symbol : null

          if (symbolIdent && calcState.mathScope.has(symbolIdent)) {
            return match
          }

          if (symbol.endsWith('/') && (posNum || negNum) && /[\d)]\s*$/.test(fullStr.slice(0, offset))) {
            return match
          }

          return replaceCurrencySymbol(symbol, posNum || negNum)
        })
      )
    }

    // Handle line continuation
    if (lineIndex > 0 && REGEX_CONTINUATION.test(line.charAt(0)) && calcState.settings.contPrevLine) {
      const prevClean = prevLineText ? stripComments(prevLineText.trim()) : ''
      const prevLineKey = `line${lineIndex}`

      if (prevClean.length > 0 && calcState.mathScope.has('ans') && calcState.mathScope.has(prevLineKey)) {
        const prevAns = calcState.mathScope.get('ans')
        const canContinue =
          isSummableValue(prevAns) ||
          Boolean(math.isComplex(prevAns)) ||
          typeof prevAns === 'bigint' ||
          Array.isArray(prevAns) ||
          Boolean(math.isMatrix(prevAns)) ||
          (typeof prevAns === 'string' && !REGEX_PLOT.test(prevAns) && resolveDateOperand(prevAns) !== null)

        if (canContinue) {
          const prevAnsStr = formatContinuationOperand(prevAns)

          if (prevAnsStr) {
            line = prevAnsStr + line
          }
        }
      }
    }

    // Handle base and percentage conversion suffixes (e.g. "255 in hex", "0.15 in %")
    // and natural percentage ratio syntax (e.g. "50 as % of 200", "30 is what % of 150")
    const convMatch = line.match(REGEX_CONVERSION_SUFFIX)
    let conversionTarget = convMatch ? convMatch[2].toLowerCase() : null

    if (convMatch) {
      line = convMatch[1]
    } else {
      const ratioMatch = line.match(REGEX_PCNT_RATIO)

      if (ratioMatch) {
        const assignPrefix = ratioMatch[1] ? `${ratioMatch[1]} = ` : ''
        line = `${assignPrefix}((${ratioMatch[2]}) / (${ratioMatch[3]}))`
        conversionTarget = '%'
      }
    }

    // Evaluate the expression. Route lines with unbound keywords or literal date differences directly to altEvaluate.
    if (hasUnboundKeyword(line, calcState.mathScope)) {
      answer = altEvaluate(line, stats)
    } else {
      if (DATE_DIFF_CANDIDATE_REGEX.test(line)) {
        const dateDiffResult = tryEvaluateDateDiff(line)

        if (dateDiffResult !== null) {
          answer = dateDiffResult
        }
      }

      if (answer === undefined) {
        try {
          const compiled = getCompiledExpression(line.trim())

          answer = compiled.evaluate(calcState.mathScope)
        } catch {
          answer = altEvaluate(line, stats)
        }
      }
    }

    // If the answer is undefined/null, reset subtotal and return early.
    if (answer === undefined || answer === null) {
      stats.runningSubtotal.length = 0
      resetSubtotal = true

      return { html: '', resetSubtotal, summableVal }
    }

    if (conversionTarget && conversionTarget !== '%') {
      const convInput =
        typeof answer === 'bigint'
          ? math.bignumber(answer.toString())
          : math.isFraction(answer)
            ? answer.d === 1n
              ? math.bignumber((answer.s * answer.n).toString())
              : Number(answer.valueOf())
            : answer

      answer = math[conversionTarget](convInput)
    }

    // Format the answer for display and copying.
    const numericForPercent = typeof answer === 'bigint' ? math.bignumber(answer.toString()) : answer
    const displayValue = conversionTarget === '%' ? math.multiply(numericForPercent, 100) : answer
    const suffix = conversionTarget === '%' ? '%' : ''
    const outGrouping = Boolean(calcState.settings.thouSep)
    const copyGrouping = Boolean(outGrouping && calcState.settings.copyThouSep)

    answerOut = `${formatAnswer(displayValue, outGrouping)}${suffix}`
    answerCopy = copyGrouping === outGrouping ? answerOut : `${formatAnswer(displayValue, copyGrouping)}${suffix}`

    // Update the scope with the new answer.
    calcState.mathScope.set('_', answer)
    calcState.mathScope.set('ans', answer)
    calcState.mathScope.set(`line${lineIndex + 1}`, answer)

    // Update stats after evaluation (only summable numeric/unit values)
    if (!KEYWORDS_REGEX.test(line) && isSummableValue(answer)) {
      stats.runningTotal.push(answer)
      stats.runningSubtotal.push(answer)
      summableVal = answer
    }

    // Handle plotting lines.
    const isPlotLine = REGEX_PLOT.test(line)

    if (isPlotLine || (typeof answer !== 'string' && REGEX_PLOT.test(answerOut))) {
      const rawPlotAns = isPlotLine ? line : answerOut
      const plotAns = transformOutsideStrings(rawPlotAns, (seg) => seg.replaceAll(REGEX_PCNT_OF, '/100*'))

      calcState.mathScope.set('ans', plotAns)
      calcState.mathScope.set(`line${lineIndex + 1}`, plotAns)

      return { html: formatPlotAnswerHtml(plotAns), resetSubtotal, summableVal }
    }

    // Handle page link lines
    if (answer && typeof answer === 'object' && answer[PAGE_OBJECT_SYMBOL]) {
      return { html: formatPageLinkHtml(answer, answerCopy, answerOut), resetSubtotal, summableVal }
    }

    if (answerOut === '') {
      return { html: '', resetSubtotal, summableVal }
    }

    return { html: formatAnswerHtml(answerCopy, answerOut), resetSubtotal, summableVal }
  } catch (error) {
    // Clear out stale 'ans', '_' and runningSubtotal on failure so downstream continuations don't use stale states
    calcState.mathScope.delete('ans')
    calcState.mathScope.delete('_')
    if (stats && stats.runningSubtotal) {
      stats.runningSubtotal.length = 0
      resetSubtotal = true
    }

    return { html: formatErrorHtml(error, calcState.settings.lineErrors), resetSubtotal, summableVal }
  }
}

/**
 * Loads and evaluates another page's scope to return its exported variables.
 * @param {string} pageName Name or ID of the page to load.
 * @returns {object} Object containing variables from the page.
 */
function loadPageScope(pageName) {
  if (pageName === undefined || pageName === null || typeof pageName !== 'string') {
    throw new TypeError('Page name must be a string')
  }

  const targetPage = findPageByRef(currentPages, pageName)

  if (!targetPage) {
    throw new Error(`Page "${pageName}" not found`)
  }

  if (targetPage.id === activePageId || loadingStack.has(targetPage.id)) {
    throw new Error(`Circular reference detected: "${targetPage.name || pageName}"`)
  }

  const cacheKey = targetPage.id

  if (pageScopeCache.has(cacheKey)) {
    return pageScopeCache.get(cacheKey)
  }

  const targetLines = (targetPage.data || '').split('\n')
  const savedScope = calcState.mathScope
  const localScope = new TrackedScope()

  calcState.mathScope = localScope

  if (savedScope.has('now')) localScope.set('now', savedScope.get('now'))
  if (savedScope.has('today')) localScope.set('today', savedScope.get('today'))

  const localStats = {
    runningTotal: [],
    runningSubtotal: []
  }

  try {
    loadingStack.add(targetPage.id)
    let prevText = ''

    for (let i = 0; i < targetLines.length; i++) {
      const rawText = targetLines[i]
      const line = stripComments(rawText.trim())

      if (!line) {
        localStats.runningSubtotal.length = 0
        prevText = ''
        continue
      }

      evaluateLine(line, i, localStats, prevText)
      prevText = rawText
    }
  } finally {
    loadingStack.delete(targetPage.id)
    calcState.mathScope = savedScope
  }

  const result = {}

  for (const [key, val] of localScope.entries()) {
    if (!isInternalScopeKey(key)) {
      result[key] = val
    }
  }

  const varKeys = Object.keys(result)
  const varCount = varKeys.length
  const pageTitle = targetPage.name || pageName

  Object.defineProperties(result, {
    [PAGE_OBJECT_SYMBOL]: { value: true },
    _pageId: { value: targetPage.id },
    _pageVarCount: { value: varCount },
    _pageVarDetails: { value: varKeys.join(', ') },
    format: { value: () => pageTitle, writable: true, configurable: true },
    toString: { value: () => pageTitle, writable: true, configurable: true }
  })

  pageScopeCache.set(cacheKey, result)

  return result
}

/**
 * Safely formats a scope variable value for serialization back to the UI thread.
 * @param {*} val Value to format.
 * @param {boolean} useGrouping Whether thousands grouping is enabled.
 * @returns {string}
 */
function formatScopeValue(val, useGrouping) {
  try {
    return formatAnswer(val, useGrouping)
  } catch {
    try {
      return String(val)
    } catch {
      return ''
    }
  }
}

/**
 * Serializes enumerable properties of a namespace/page object into scope metadata maps.
 */
function serializeObjectProps(obj, name, filterPrivate, useGrouping, serializedScope, scopeProperties, scopeTypes) {
  const props = filterPrivate ? Object.keys(obj).filter((k) => !k.startsWith('_')) : Object.keys(obj)

  scopeProperties[name] = props

  for (const prop of props) {
    const propKey = `${name}.${prop}`
    const propVal = obj[prop]

    if (typeof propVal === 'function') {
      serializedScope[propKey] = 'Function'
      scopeTypes[propKey] = 'function'
    } else {
      serializedScope[propKey] = formatScopeValue(propVal, useGrouping)
    }
  }
}

/**
 * Clears the line-by-line calculation cache memory.
 */
export function clearEvaluationCache() {
  evaluationCache = []
  compiledExpressions.clear()
  pageScopeCache.clear()
  loadingStack.clear()
}

/**
 * Imports and applies user-defined functions or units into the MathJS context.
 * @param {boolean} isFunc True if parsing functions, false if units.
 * @param {string} input The raw definition string content.
 * @param {boolean} [force=false] Re-apply even when input matches last applied string.
 */
export function applyUdfu(isFunc, input, force = false) {
  const kind = isFunc ? 'func' : 'unit'

  if (!force && lastApplied[kind] === input) return

  clearEvaluationCache()

  try {
    const keys = applyUdfuToMath(math, input, isFunc, udfuState, {
      luxon: DateTime,
      nerdamer,
      formulajs: wrappedFormulajs
    })

    calcState[isFunc ? 'udfList' : 'uduList'] = keys
    lastApplied[kind] = input
  } catch (error) {
    calcState[isFunc ? 'udfList' : 'uduList'] = []
    lastApplied[kind] = input
    console.error('applyUdfu Error:', error)
  }
}

/**
 * Validates and applies user-defined functions inside the evaluation engine, rolling back on error.
 * @param {string} input Raw compiled or legacy UDF object-body string.
 * @returns {string[]} List of validated UDF keys.
 */
export function validateUdf(input) {
  const prevInput = lastApplied.func ?? ''

  clearEvaluationCache()

  try {
    const keys = applyUdfuToMath(math, input, true, udfuState, {
      luxon: DateTime,
      nerdamer,
      formulajs: wrappedFormulajs
    })

    calcState.udfList = keys
    lastApplied.func = input

    return keys
  } catch (error) {
    try {
      calcState.udfList = applyUdfuToMath(math, prevInput, true, udfuState, {
        luxon: DateTime,
        nerdamer,
        formulajs: wrappedFormulajs
      })
    } catch {
      calcState.udfList = []
    }

    lastApplied.func = prevInput
    throw error
  }
}

/**
 * Validates and applies user-defined units inside the evaluation engine, rolling back on error.
 * @param {string} input Raw compiled or legacy UDU object-body string.
 * @param {object} [currencies] Optional currency configuration map to refresh before unit validation.
 * @param {boolean} [useRates] Optional flag controlling currency rate definitions.
 * @returns {{ keys: string[], items: Array }} Validated UDU keys and parsed structured items.
 */
export function validateUdu(input, currencies, useRates) {
  if (currencies !== undefined) {
    refreshCurrencyState(currencies, useRates)
  }

  const prevInput = lastApplied.unit ?? ''

  clearEvaluationCache()

  try {
    const keys = applyUdfuToMath(math, input, false, udfuState)

    calcState.uduList = keys
    lastApplied.unit = input

    return { keys, items: udfuState.lastUduItems || [] }
  } catch (error) {
    try {
      calcState.uduList = applyUdfuToMath(math, prevInput, false, udfuState)
    } catch {
      calcState.uduList = []
    }

    lastApplied.unit = prevInput
    throw error
  }
}

/**
 * Perform all calculation operations line-by-line.
 * @param {object} params Calculation parameters.
 * @param {string} params.activePage The active page ID.
 * @param {string[]} params.lines The array of lines to evaluate.
 * @param {object[]} [params.pages=[]] The full list of workbook pages.
 * @param {object} params.settings The application settings.
 * @param {object} params.currencies The application currencies config map.
 * @param {string} [params.udf] Optional compiled user-defined functions string.
 * @param {string} [params.udu] Optional compiled user-defined units string.
 * @param {SharedArrayBuffer} [params.sharedBuffer] Shared buffer to communicate progress back to main thread.
 * @param {function} [params.onLineStart] Progress callback fired when starting to process a line.
 * @returns {object} The answers, errorLines, serializedScope, scopeProperties, scopeTypes, and user defined lists.
 */
export function runCalculation({
  activePage,
  lines,
  pages = [],
  settings,
  currencies,
  udf,
  udu,
  sharedBuffer,
  onLineStart
}) {
  currentPages = pages
  activePageId = activePage
  loadingStack.clear()
  calcState.settings = settings
  calcState.currencies = currencies

  const sharedArray = sharedBuffer ? new Int32Array(sharedBuffer) : null

  // Configure background math instance according to settings
  try {
    math.config({
      matrix: settings.matrixType || 'Matrix',
      number: settings.numericOutput || 'number',
      predictable: settings.predictable || false
    })
  } catch {
    // Ignore config adjustment error
  }

  const currenciesChanged = refreshCurrencyState(undefined, Boolean(settings?.currency ?? true))

  if (currenciesChanged) {
    clearEvaluationCache()
  }

  if (typeof udf === 'string') {
    applyUdfu(true, udf)
  }

  if (typeof udu === 'string') {
    applyUdfu(false, udu, currenciesChanged)
  } else if (currenciesChanged && lastApplied.unit) {
    applyUdfu(false, lastApplied.unit, true)
  }

  const settingsSignature = getCalcSettingsSignature(settings)
  const hasPageRef = lines.some((l) => PAGE_CALL_REGEX.test(l)) || PAGE_CALL_REGEX.test(lastApplied.func || '')
  const pagesSignature = hasPageRef
    ? (pages || [])
        .filter((p) => p && p.id !== activePage)
        .map((p) => `${p.id}:${p.name || ''}:${p.data || ''}`)
        .join('|')
    : lastPagesSignature

  const dateTime = DateTime.now().setLocale(getSystemLocale(settings))
  const dateFormats = getDateFormatSettings()
  const nowStr = dateTime.toFormat(calcState.settings.dateDay ? dateFormats.nowDayFormat : dateFormats.nowFormat)
  const todayStr = dateTime.toFormat(calcState.settings.dateDay ? dateFormats.todayDayFormat : dateFormats.todayFormat)
  const dateTimeSignature = `${nowStr}|${todayStr}`

  if (
    currenciesChanged ||
    lastActivePage !== activePage ||
    lastSettingsSignature !== settingsSignature ||
    lastPagesSignature !== pagesSignature
  ) {
    evaluationCache = []
    pageScopeCache.clear()

    if (lastSettingsSignature !== settingsSignature) {
      compiledExpressions.clear()
    }

    lastActivePage = activePage
    lastSettingsSignature = settingsSignature
    lastPagesSignature = pagesSignature
  } else if (!hasPageRef || lastDateTimeSignature !== dateTimeSignature) {
    pageScopeCache.clear()
  }

  lastDateTimeSignature = dateTimeSignature

  const trackedScope = new TrackedScope()

  calcState.mathScope = trackedScope

  const stats = {
    runningTotal: [],
    runningSubtotal: []
  }

  calcState.mathScope.set('now', nowStr)
  calcState.mathScope.set('today', todayStr)

  const totalLines = lines.length
  const newCache = []
  const answers = []
  const errorLines = []
  let canUseCache = true
  let prevLineText = ''

  for (let lineIndex = 0; lineIndex < totalLines; lineIndex++) {
    if (sharedArray) {
      Atomics.store(sharedArray, 0, lineIndex)
    }

    if (typeof onLineStart === 'function') {
      onLineStart(lineIndex)
    }

    const rawText = lines[lineIndex]
    const line = stripComments(rawText.trim())

    let result = ''

    const cached = evaluationCache[lineIndex]

    if (
      canUseCache &&
      cached &&
      cached.rawText === rawText &&
      (lineIndex === 0 || evaluationCache[lineIndex - 1].rawText === prevLineText) &&
      (!cached.usesDateTimeVars || (cached.nowStr === nowStr && cached.todayStr === todayStr))
    ) {
      if (cached.hasError) {
        errorLines.push(lineIndex)
      }

      for (const delKey of cached.scopeDeleted) {
        trackedScope.delete(delKey)
      }

      const replayAliasMap = new Map()

      for (const [k, v] of cached.scopeDelta) {
        trackedScope.set(k, cloneScopeValue(v, replayAliasMap))
      }

      if (cached.resetSubtotal) {
        stats.runningSubtotal.length = 0
      }

      if (cached.summableVal !== undefined) {
        stats.runningTotal.push(cached.summableVal)
        stats.runningSubtotal.push(cached.summableVal)
      }

      newCache.push(cached)
      answers.push(cached.result)
      prevLineText = rawText
      continue
    }

    canUseCache = false
    trackedScope.resetTracking()

    let resetSubtotal
    let summableVal = undefined

    if (line) {
      const evalOut = evaluateLine(line, lineIndex, stats, prevLineText)

      result = evalOut.html
      resetSubtotal = evalOut.resetSubtotal
      summableVal = evalOut.summableVal
    } else {
      stats.runningSubtotal.length = 0
      resetSubtotal = true
    }

    const hasError = result.includes(CLASS_LINE_ERROR_LINK)

    if (hasError) {
      errorLines.push(lineIndex)
    }

    const touchedMutableRefs = new Set()

    for (const k of trackedScope.touched) {
      if (trackedScope.has(k)) {
        const val = trackedScope.peek(k)

        if (isMutableScopeValue(val)) {
          touchedMutableRefs.add(val)
        }
      }
    }

    if (touchedMutableRefs.size > 0) {
      for (const [k, val] of trackedScope.entries()) {
        if (touchedMutableRefs.has(val)) {
          trackedScope.touched.add(k)
        }
      }
    }

    const scopeDelta = []
    const saveAliasMap = new Map()

    for (const k of trackedScope.touched) {
      if (trackedScope.has(k)) {
        scopeDelta.push([k, cloneScopeValue(trackedScope.peek(k), saveAliasMap)])
      }
    }

    const scopeDeleted = [...trackedScope.deleted].filter((k) => !trackedScope.has(k))
    const usesDateTimeVars = /\b(?:now|today|page)\b/.test(line)

    newCache.push({
      rawText,
      result,
      scopeDelta,
      scopeDeleted,
      resetSubtotal,
      summableVal,
      usesDateTimeVars,
      nowStr: usesDateTimeVars ? nowStr : undefined,
      todayStr: usesDateTimeVars ? todayStr : undefined,
      hasError
    })

    answers.push(result)
    prevLineText = rawText
  }

  evaluationCache = newCache

  // Convert calcState.mathScope Map to a serializable object of pre-formatted answers
  const serializedScope = {}
  const scopeProperties = {}
  const scopeTypes = {}
  const useGrouping = Boolean(calcState.settings.thouSep)

  for (const udfKey of calcState.udfList) {
    if (isPlainNamespaceObject(math[udfKey])) {
      scopeTypes[udfKey] = 'object'
      serializeObjectProps(math[udfKey], udfKey, false, useGrouping, serializedScope, scopeProperties, scopeTypes)
    }
  }

  for (const [key, value] of calcState.mathScope.entries()) {
    if (typeof value === 'function') {
      serializedScope[key] = 'Function'
      scopeTypes[key] = 'function'
    } else if (DateTime.isDateTime(value)) {
      scopeTypes[key] = 'datetime'
      serializedScope[key] = formatScopeValue(value, useGrouping)
    } else if (isPlainNamespaceObject(value)) {
      scopeTypes[key] = value[PAGE_OBJECT_SYMBOL] ? 'page' : 'object'
      serializeObjectProps(value, key, true, useGrouping, serializedScope, scopeProperties, scopeTypes)
      serializedScope[key] = formatScopeValue(value, useGrouping)
    } else {
      serializedScope[key] = formatScopeValue(value, useGrouping)
    }
  }

  return {
    answers,
    errorLines,
    serializedScope,
    scopeProperties,
    scopeTypes,
    udfList: calcState.udfList,
    uduList: calcState.uduList
  }
}
