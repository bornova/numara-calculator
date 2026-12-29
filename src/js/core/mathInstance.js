import { all, create } from 'mathjs'

import { USD_UNIT } from './constants.js'
import { createOrReuseBaseUnit } from './udfu.js'
import { escapeRegExp } from './utils.js'

export const calcState = {
  settings: {},
  currencies: {},
  mathScope: new Map(),
  udfList: [],
  uduList: []
}

export const math = create(all)

const isAlphaOriginal = math.parse.isAlpha
const universalRegex = /[\p{L}\p{M}]/u

math.parse.isAlpha = (c, cPrev, cNext) => isAlphaOriginal(c, cPrev, cNext) || universalRegex.test(c)

math.import(
  {
    page: () => ({})
  },
  { override: true }
)

// Each operator works on both Number and BigInt. `>>>` is left out because its result depends on a fixed width.
const BITWISE_OPERATORS = {
  bitAnd: (x, y) => x & y,
  bitOr: (x, y) => x | y,
  bitXor: (x, y) => x ^ y,
  bitNot: (x) => ~x,
  leftShift: (x, y) => x << y,
  rightArithShift: (x, y) => x >> y
}

// First operands for which Math.js returns early without evaluating the second one.
const BITWISE_SHORT_CIRCUITS = {
  bitAnd: [0, false],
  bitOr: [-1, true]
}

const isInt32 = (x) => (x | 0) === x

/**
 * Replaces the 32-bit `number` implementation of a Math.js bitwise function with one that is exact for safe integers.
 * @param {string} name Math.js function name.
 * @param {Function} operator Operator to apply to BigInt operands.
 */
function extendBitwiseFunction(name, operator) {
  const { signatures } = math[name]
  const signature = operator.length === 1 ? 'number' : 'number,number'
  const isShift = name.endsWith('Shift')

  const calculate = (...args) => {
    // Native shifts use only the lowest 5 bits of the count, and `<<` also wraps the result
    const isNativeSafe = args.every(isInt32) && (!isShift || (name === 'rightArithShift' && args[1] < 32))

    if (isNativeSafe || !args.every(Number.isInteger) || (isShift && args[1] < 0)) {
      return signatures[signature](...args)
    }

    let result = NaN

    if (args.every(Number.isSafeInteger)) {
      // Shifting a safe integer by more than 53 bits gives the same outcome as shifting it by 53
      const operands = isShift ? [args[0], Math.min(args[1], 53)] : args

      result = Number(operator(...operands.map(BigInt)))
    }

    if (!Number.isSafeInteger(result)) {
      throw new Error(`Safe integers expected in function ${name}. Use BigNumber for values beyond 2^53 - 1`)
    }

    return result
  }

  math.import({ [name]: math.typed(name, { ...signatures, [signature]: calculate }) }, { override: true })

  const shortCircuits = BITWISE_SHORT_CIRCUITS[name]

  if (shortCircuits) {
    const bitwiseFn = math[name]

    // The import above removes the built-in transform, which also contains the 32-bit implementation
    const transform = (args, _math, scope) => {
      const x = args[0].compile().evaluate(scope)

      if (!math.isCollection(x) && (isNaN(x) || shortCircuits.includes(x))) {
        return Number(x) + 0 // Adding 0 turns -0 into 0
      }

      return bitwiseFn(x, args[1].compile().evaluate(scope))
    }

    transform.rawArgs = true
    math.expression.mathWithTransform[name] = transform
  }
}

Object.entries(BITWISE_OPERATORS).forEach(([name, operator]) => extendBitwiseFunction(name, operator))

const BUILTIN_UNIT_KEYS = new Set(Object.keys(math.Unit.UNITS))
const BUILTIN_MATH_KEYS = new Set(Object.keys(math.expression.mathWithTransform))

/**
 * Checks whether a token or unit/currency code collides with a built-in Math.js unit, function, or constant.
 * @param {string} token Identifier or symbol to check.
 * @returns {boolean}
 */
export function hasBuiltinConflict(token) {
  if (typeof token !== 'string' || !token) {
    return false
  }

  return (
    BUILTIN_UNIT_KEYS.has(token) ||
    BUILTIN_UNIT_KEYS.has(token.toLowerCase()) ||
    BUILTIN_MATH_KEYS.has(token) ||
    BUILTIN_MATH_KEYS.has(token.toLowerCase())
  )
}

export let currencySymbolsRegex = null
export let currencyFormatRegex = null

let currencySymbolToCode = {}
let lastProcessedCurrencies = null
let lastProcessedUseRates = null

/**
 * Checks whether two currency maps have identical rates and symbols.
 * @param {object} a First currency map.
 * @param {object} b Second currency map.
 * @returns {boolean}
 */
function isSameCurrencies(a, b) {
  if (!a || !b) {
    return false
  }

  const keysA = Object.keys(a)
  const keysB = Object.keys(b)

  if (keysA.length !== keysB.length) {
    return false
  }

  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]

    if (!b[key] || a[key].rate !== b[key].rate || a[key].symbol !== b[key].symbol) {
      return false
    }
  }

  return true
}

/**
 * Returns date and time format patterns derived from user settings.
 * @returns {{ todayFormat: string, todayDayFormat: string, nowFormat: string, nowDayFormat: string }}
 */
export function getDateFormatSettings() {
  const fmt = calcState.settings.dateFormat || 'MM/dd/yyyy'

  return {
    todayFormat: fmt,
    todayDayFormat: 'ccc, ' + fmt,
    nowFormat: fmt + ' t',
    nowDayFormat: 'ccc, ' + fmt + ' t'
  }
}

/**
 * Converts padded date format tokens (`dd`, `MM`) into flexible single-digit tokens (`d`, `M`).
 * @param {string} fmt Date format string.
 * @returns {string}
 */
export function getFlexibleFormat(fmt) {
  return !fmt ? fmt : fmt.replace(/dd/g, 'd').replace(/MM/g, 'M')
}

/**
 * Registers currency units in Math.js and rebuilds symbol/code matching regexes.
 * @param {object} [currencies] Optional currency configuration map to apply before refreshing.
 * @param {boolean} [useRates=Boolean(calcState.settings?.currency ?? true)] Whether exchange rate definitions should be applied.
 * @returns {boolean} True if currency state changed.
 */
export function refreshCurrencyState(currencies, useRates = Boolean(calcState.settings?.currency ?? true)) {
  if (currencies !== undefined) {
    calcState.currencies = currencies
  }

  const effectiveUseRates = Boolean(useRates)

  if (
    effectiveUseRates === lastProcessedUseRates &&
    (calcState.currencies === lastProcessedCurrencies ||
      (lastProcessedCurrencies && isSameCurrencies(calcState.currencies, lastProcessedCurrencies)))
  ) {
    lastProcessedCurrencies = calcState.currencies
    return false
  }

  lastProcessedCurrencies = calcState.currencies
  lastProcessedUseRates = effectiveUseRates

  const entries = Object.entries(calcState.currencies || {})
  const codes = []
  const symbols = []

  currencySymbolToCode = {}

  try {
    if (!math.Unit.UNITS[USD_UNIT] && !math.Unit.UNITS[USD_UNIT.toLowerCase()]) {
      math.createUnit(USD_UNIT, { aliases: [USD_UNIT.toLowerCase()] })
    }
  } catch {
    // Ignore
  }

  for (const [code, info] of entries) {
    codes.push(code)

    if (info?.symbol && !(info.symbol in currencySymbolToCode)) {
      currencySymbolToCode[info.symbol] = code
      symbols.push(info.symbol)
    }

    if (code !== USD_UNIT) {
      const aliases = hasBuiltinConflict(code.toLowerCase()) ? [] : [code.toLowerCase()]

      try {
        if (effectiveUseRates && info?.rate) {
          math.createUnit(code, { aliases, definition: math.unit(`${info.rate} ${USD_UNIT}`) }, { override: true })
        } else {
          createOrReuseBaseUnit(math, code, { aliases })
        }
      } catch {
        // Ignore
      }
    }
  }

  const numPattern =
    '\\b0[xX][0-9a-fA-F]+\\b|\\b0[bB][01]+\\b|\\b0[oO][0-7]+\\b|(?:\\b\\d+(?:\\.\\d*)?|(?<!\\d)\\.\\d+)(?:[eE][+-]?\\d+)?\\b'

  const symbolPatterns = symbols
    .sort((a, b) => b.length - a.length)
    .map((symbol) => {
      const startsWithLetter = /^[\p{L}\p{M}]/u.test(symbol)
      const endsWithLetter = /[\p{L}\p{M}]$/u.test(symbol)
      const isAsciiLettersOnly = /^[a-zA-Z]+$/.test(symbol)
      const hasDollar = symbol.includes('$')
      const prefix = startsWithLetter
        ? '(?<![\\p{L}\\p{M}_$][\\p{L}\\p{M}\\d_$]*)'
        : hasDollar
          ? '(?<![\\p{L}\\p{M}_$])'
          : ''
      const suffix = endsWithLetter
        ? isAsciiLettersOnly
          ? '(?![\\p{L}\\p{M}\\d_$])'
          : '(?![\\p{L}\\p{M}_$])'
        : hasDollar || symbol.endsWith('/')
          ? '(?![\\p{L}\\p{M}_$])'
          : ''

      return `${prefix}${escapeRegExp(symbol)}${suffix}`
    })

  const escapedCodes = codes.map(escapeRegExp).join('|')
  const formattedNumPattern = "-?(?:\\d{1,3}(?:[.,'\\u00A0\\u202F\\u2009 ]\\d{3})+|\\d+)(?:[.,]\\d+)?(?:e[+-]?\\d+)?"
  const symbolUnion = symbolPatterns.join('|')

  currencySymbolsRegex = symbolPatterns.length
    ? new RegExp(`(${numPattern})|(${symbolUnion})(?:[ \\t]*(${numPattern})|(-(?:${numPattern})))?`, 'gu')
    : null
  currencyFormatRegex = codes.length
    ? new RegExp(`(?<![\\/\\d])(?:(-?\\d+)\\/1|(${formattedNumPattern}))\\s*\\b(${escapedCodes})\\b`, 'gi')
    : null

  return true
}

/**
 * Replaces a currency symbol glyph (and optional attached numeric literal) with its 3-letter ISO currency code.
 * @param {string} symbol Currency symbol.
 * @param {string} [attachedNum] Optional numeric literal immediately following the symbol.
 * @returns {string}
 */
export function replaceCurrencySymbol(symbol, attachedNum) {
  const code = currencySymbolToCode[symbol]

  if (!code) {
    return attachedNum ? `${symbol}${attachedNum}` : symbol
  }

  return attachedNum ? `(${attachedNum} ${code})` : `${code} `
}
