import { REGEX_STRING_LITERAL } from './constants.js'
import { calcState } from './mathInstance.js'
import { isCommaDecimal, isSpaceGrouping } from './utils.js'

const SPACE_COMMA_TOKEN_REGEX =
  /(?<![\w\p{L}.,])(?:\d+(?:[ \u00A0\u202F]\d{3})+(?:[.,][\d.,]*\d)?|\d+[.,][\d.,]*\d|\.\d+)(?![\d.,])/gu
const DOT_COMMA_TOKEN_REGEX = /(?<![\w\p{L}.,])(?:\d+[.,][\d.,]*\d|\.\d+)(?![\d.,])/gu
const MIXED_TOKEN_REGEX =
  /(?<![\w\p{L}.,])(\d+(?:[ \u00A0\u202F\u2009]\d{3})+(?:[.,][\d.,]*\d)?(?![ \u00A0\u202F\u2009]\d)|\d+[.,][\d.,]*\d|\.\d+)([eE][+-]?\d+)?(?![\d.,])/gu
const VALID_SPACE_GROUP_COMMA_REGEX = /^[1-9]\d{0,2}(?:[ \u00A0\u202F]\d{3})+(?:,\d+)?$/
const VALID_DOT_GROUP_COMMA_REGEX = /^[1-9]\d{0,2}(?:\.\d{3})+(?:,\d+)?$/
const SIMPLE_COMMA_DEC_REGEX = /^\d+,\d+$/
const SPACE_CHARS_REGEX = /[ \u00A0\u202F\u2009]/
const VALID_SPACE_GROUP_ANY_REGEX = /^[1-9]\d{0,2}(?:[ \u00A0\u202F\u2009]\d{3})+(?:[.,]\d+)?$/
const VALID_COMMA_GROUP_DOT_DEC_REGEX = /^[1-9]\d{0,2}(?:,\d{3})+\.\d+$/
const VALID_DOT_GROUP_COMMA_DEC_REGEX = /^[1-9]\d{0,2}(?:\.\d{3})+,\d+$/
const VALID_MULTI_DOT_GROUP_REGEX = /^[1-9]\d{0,2}(?:\.\d{3}){2,}$/
const VALID_MULTI_COMMA_GROUP_REGEX = /^[1-9]\d{0,2}(?:,\d{3}){2,}$/
const AMBIGUOUS_DOT_REGEX = /^[1-9]\d{0,2}\.\d{3}$/
const AMBIGUOUS_COMMA_REGEX = /^[1-9]\d{0,2},\d{3}$/
const SIMPLE_DOT_DEC_REGEX = /^(?:\d+\.\d*|\.\d+)$/
const DATE_DAY_PREFIX_REGEX = /[\p{L}\p{M}.]+,\s+(?=\d{1,4}[/-]\d{1,2}[/-]\d{1,4}\b)/gu
const SPACE_DOT_GROUP_REGEX =
  /(?<![\w\p{L}.])[1-9]\d{0,2}(?:[ \u00A0\u202F]\d{3})+(?:\.\d+)?(?![.\d]|[ \u00A0\u202F]\d)/gu
const COMMA_DOT_GROUP_REGEX = /(?<![\w\p{L}.])[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?(?![.\d])/gu
const LEADING_COLON_LABEL_REGEX = /^\s*([a-zA-Z_\p{L}](?:[\w\p{L}\p{M}\s]*[\w\p{L}\p{M}])?):\s+(.+)$/u

/**
 * Normalizes a numeric token in mixed input format to standard dot-decimal form.
 * Ambiguous 3-digit tokens (e.g. `1,234` or `1.234`) use `commaDec` as a tie-breaker unless an exponent is attached.
 * @param {string} numToken Raw numeric token.
 * @param {boolean} commaDec Whether the active output format uses comma as the decimal separator.
 * @param {boolean} [hasExponent=false] Whether the token is immediately followed by a scientific notation exponent.
 * @returns {string}
 */
export function normalizeMixedNumberToken(numToken, commaDec, hasExponent = false) {
  if (/^\d+$/.test(numToken)) {
    return numToken
  }

  if (SPACE_CHARS_REGEX.test(numToken)) {
    if (VALID_SPACE_GROUP_ANY_REGEX.test(numToken)) {
      return numToken.replaceAll(/[ \u00A0\u202F\u2009]/g, '').replace(',', '.')
    }

    throw new Error(`Invalid number "${numToken}"`)
  }

  const hasDot = numToken.includes('.')
  const hasComma = numToken.includes(',')

  if (hasDot && hasComma) {
    if (VALID_COMMA_GROUP_DOT_DEC_REGEX.test(numToken)) {
      return numToken.replaceAll(',', '')
    }

    if (VALID_DOT_GROUP_COMMA_DEC_REGEX.test(numToken)) {
      return numToken.replaceAll('.', '').replace(',', '.')
    }

    throw new Error(`Invalid number "${numToken}"`)
  }

  if (hasDot) {
    if (AMBIGUOUS_DOT_REGEX.test(numToken)) {
      return !hasExponent && commaDec ? numToken.replace('.', '') : numToken
    }

    if (SIMPLE_DOT_DEC_REGEX.test(numToken)) {
      return numToken
    }

    if (VALID_MULTI_DOT_GROUP_REGEX.test(numToken)) {
      return numToken.replaceAll('.', '')
    }

    throw new Error(`Invalid number "${numToken}"`)
  }

  if (hasComma) {
    if (AMBIGUOUS_COMMA_REGEX.test(numToken)) {
      return hasExponent || commaDec ? numToken.replace(',', '.') : numToken.replace(',', '')
    }

    if (SIMPLE_COMMA_DEC_REGEX.test(numToken)) {
      return numToken.replace(',', '.')
    }

    if (VALID_MULTI_COMMA_GROUP_REGEX.test(numToken)) {
      return numToken.replaceAll(',', '')
    }

    throw new Error(`Invalid number "${numToken}"`)
  }

  throw new Error(`Invalid number "${numToken}"`)
}

/**
 * Applies a transformation function only to parts of a line outside string literals.
 * @param {string} line The input line.
 * @param {function(string): string} fn Transformation function for non-string segments.
 * @returns {string} The transformed line.
 */
export function transformOutsideStrings(line, fn) {
  return line
    .split(REGEX_STRING_LITERAL)
    .map((segment, index) => (index % 2 === 1 ? segment : fn(segment)))
    .join('')
}

/**
 * Runs a token-normalization callback and converts semicolon argument separators outside strings.
 * @param {string} line The input expression line.
 * @param {function(string): string} replaceTokens Callback normalizing numeric tokens in a non-string segment.
 * @returns {string}
 */
function transformSemicolonSegments(line, replaceTokens) {
  let depth = 0

  return transformOutsideStrings(line, (segment) => {
    segment = replaceTokens(segment)

    const checkSegment = segment.replace(DATE_DAY_PREFIX_REGEX, '')

    if (checkSegment.includes(',')) {
      throw new Error('Use semicolon (;) as argument separator')
    }

    let out = ''

    for (const ch of segment) {
      if (ch === '(' || ch === '[' || ch === '{') {
        depth++
        out += ch
      } else if (ch === ')' || ch === ']' || ch === '}') {
        depth = Math.max(0, depth - 1)
        out += ch
      } else if (ch === ';' && depth > 0) {
        out += ','
      } else {
        out += ch
      }
    }

    return out
  })
}

/**
 * Normalizes mixed-format numbers and semicolon argument separators in an input line.
 * @param {string} line The input expression line.
 * @param {boolean} commaDec Whether the active output format uses comma as the decimal separator.
 * @returns {string}
 */
function normalizeMixedInput(line, commaDec) {
  return transformSemicolonSegments(line, (segment) =>
    segment.replace(
      MIXED_TOKEN_REGEX,
      (_, mantissa, exponent) => `${normalizeMixedNumberToken(mantissa, commaDec, Boolean(exponent))}${exponent || ''}`
    )
  )
}

/**
 * Normalizes thousands separators, decimal separators, and argument separators in an input line.
 * @param {string} line The input expression line.
 * @returns {string} The normalized expression line for Math.js evaluation.
 */
export function normalizeNumberInput(line) {
  if (calcState.settings?.mixedInput) {
    return normalizeMixedInput(line, isCommaDecimal(calcState.settings))
  }

  const spaceGrp = isSpaceGrouping(calcState.settings)

  if (isCommaDecimal(calcState.settings)) {
    // 1.234,56 or 1 234,56 format: period or space thousands separator, comma decimal separator, semicolon argument separator
    const tokenRegex = spaceGrp ? SPACE_COMMA_TOKEN_REGEX : DOT_COMMA_TOKEN_REGEX

    return transformSemicolonSegments(line, (segment) =>
      segment.replace(tokenRegex, (numToken) => {
        if (spaceGrp) {
          if (VALID_SPACE_GROUP_COMMA_REGEX.test(numToken)) {
            return numToken.replaceAll(/[ \u00A0\u202F]/g, '').replace(',', '.')
          }
        } else if (VALID_DOT_GROUP_COMMA_REGEX.test(numToken)) {
          return numToken.replaceAll('.', '').replace(',', '.')
        }

        if (SIMPLE_COMMA_DEC_REGEX.test(numToken)) {
          return numToken.replace(',', '.')
        }

        throw new Error(`Invalid number "${numToken}"`)
      })
    )
  }

  if (spaceGrp) {
    // 1 234.56 format: space thousands separator, period decimal separator, comma argument separator
    return transformOutsideStrings(line, (segment) =>
      segment.replace(SPACE_DOT_GROUP_REGEX, (numToken) => numToken.replaceAll(/[ \u00A0\u202F]/g, ''))
    )
  }

  // 1,234.56 format: comma thousands separator, period decimal separator, comma argument separator
  return transformOutsideStrings(line, (segment) =>
    segment.replace(COMMA_DOT_GROUP_REGEX, (numToken) => numToken.replaceAll(',', ''))
  )
}

const POWER_OPERATOR_REGEX = /(?<!\*)\*\*(?!\*)/g
const SYMBOLIC_STRING_ARGS_REGEX =
  /\b(?:simplify|simplifyCore|simplifyConstant|derivative|rationalize|symbolicEqual|parse|compile|evaluate)\(\s*"(?:\\.|[^"\\])*"(?:\s*,\s*"(?:\\.|[^"\\])*")?/g

/**
 * Converts the Python-style exponent operator to its Math.js equivalent (a ** b -> a ^ b).
 * String literals are left untouched, except expressions passed directly to Math.js functions
 * that parse them (e.g. derivative("x**3", "x")).
 * @param {string} line The input expression line.
 * @returns {string} The line with exponents in Math.js syntax.
 */
export function normalizePowerOperator(line) {
  if (!line.includes('**')) {
    return line
  }

  const toCaret = (segment) => segment.replace(POWER_OPERATOR_REGEX, '^')

  return transformOutsideStrings(line, toCaret).replace(SYMBOLIC_STRING_ARGS_REGEX, toCaret)
}

const COMMENT_OR_STRING_REGEX = new RegExp(`${REGEX_STRING_LITERAL.source}|(\\/\\/.*|#.*)`, 'g')

/**
 * Strip comments from a line while preserving comment tokens inside string literals.
 * @param {string} line The line to strip comments from.
 * @returns {string} The line without comments.
 */
export function stripComments(line) {
  return line.replace(COMMENT_OR_STRING_REGEX, (match, stringVal, commentVal) => {
    return commentVal ? '' : match
  })
}

/**
 * Strips a leading text label (`label: expr`) when the colon is immediately attached to the label
 * and followed by whitespace so variable names in scope do not collide with Math.js range syntax (`a:10`, `a : b`).
 * @param {string} line Input line.
 * @returns {string}
 */
export function stripLeadingColonLabel(line) {
  const trimmed = line.trim()
  if (trimmed.startsWith('{')) {
    return line
  }

  const match = line.match(LEADING_COLON_LABEL_REGEX)
  if (!match) {
    return line
  }

  return match[2]
}
