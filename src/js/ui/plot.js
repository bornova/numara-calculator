import UIkit from 'uikit'
import * as functionPlotModule from 'function-plot'

import { productName } from '../../../package.json'
import { INTERNAL_SCOPE_KEYS, REGEX_PLOT } from '../core/constants.js'
import { parseStrictLocaleNumber } from '../core/formatter.js'
import { math } from '../core/mathInstance.js'
import { defaultProxy } from '../core/udfu.js'
import { debounce, escapeRegExp, getSafeFilename, isCommaDecimal } from '../core/utils.js'
import { dom } from '../dom.js'
import { app } from '../state/appState.js'
import { initStoreObject, store } from '../state/store.js'
import { modal, showError } from './dialogs.js'

const renderFunctionPlot = functionPlotModule.default?.default ?? functionPlotModule.default ?? functionPlotModule
const PlotChart = functionPlotModule.Chart ?? functionPlotModule.default?.Chart
const PLOT_HEADER_REGEX = /^\s*[\p{L}\p{M}_][\p{L}\p{M}\w]*\s*\(\s*([\p{L}\p{M}_][\p{L}\p{M}\w]*)\s*\)\s*=/u

let activePlotFunctions = new Set()
let lastOpenedPlotFunction = null

function disposeActivePlot() {
  if (app.activePlot && typeof app.activePlot === 'object' && app.activePlot.id && PlotChart?.cache) {
    delete PlotChart.cache[app.activePlot.id]
  }

  app.activePlot = null
}

const plotSettings = {
  defaults: {
    domain: {
      auto: true,
      axisPrecision: 4,
      x: [-10, 10],
      y: [-10, 10]
    },
    showCross: false,
    showDerivative: false,
    showGrid: false
  },
  initialize: () => {
    app.plotSettings = initStoreObject('plotSettings', plotSettings.defaults)
  }
}

/**
 * Evaluates a compiled expression at x, returning raw numeric values (including `Infinity`/`-Infinity`) for curve sampling.
 * @param {object} compiled Compiled Math.js expression.
 * @param {number} x X coordinate.
 * @param {Map<string, *>} [baseScope] Optional scope of page variables/functions.
 * @returns {number} Evaluated numeric value or NaN.
 */
function evalRawAt(compiled, x, baseScope) {
  try {
    let val

    if (baseScope && baseScope.size > 0) {
      baseScope.set('x', x)
      val = compiled.evaluate(baseScope)
    } else {
      val = compiled.evaluate({ x })
    }

    if (val === defaultProxy) {
      return NaN
    }

    if (typeof val === 'number') {
      return val
    }

    if (typeof val?.toNumber === 'function') {
      return val.toNumber()
    }

    if (val?.isFraction) {
      return Number(val.valueOf())
    }

    if (typeof val === 'bigint') {
      return Number(val)
    }

    return NaN
  } catch {
    return NaN
  }
}

/**
 * Evaluates a compiled expression at x and returns a finite number or NaN.
 * @param {object} compiled Compiled Math.js expression.
 * @param {number} x X coordinate.
 * @param {Map<string, *>} [baseScope] Optional scope of page variables/functions.
 * @returns {number} Evaluated numeric value or NaN.
 */
function evalAt(compiled, x, baseScope) {
  const num = evalRawAt(compiled, x, baseScope)

  return Number.isFinite(num) ? num : NaN
}

/**
 * Gets the current active domain values for X and Y axes across all active expressions.
 * @param {string[]} expressions The simplified function expressions in terms of x.
 * @param {Map<string, *>} [evalScope] Evaluation scope for page variables/functions.
 * @returns {{x: number[], y: number[]}} The X and Y axis domains.
 */
function getDomains(expressions, evalScope) {
  if (app.plotSettings.domain.auto) {
    if (app.activePlot) {
      return { x: app.activePlot.meta.xScale.domain(), y: app.activePlot.meta.yScale.domain() }
    }

    const compiledList = expressions
      .map((expr) => {
        try {
          return math.compile(expr)
        } catch {
          return null
        }
      })
      .filter(Boolean)

    let xSpan = 10
    const linearModels = []

    for (const compiled of compiledList) {
      const y0 = evalAt(compiled, 0, evalScope)
      const h = 1e-4
      const yp = evalAt(compiled, h, evalScope)
      const ym = evalAt(compiled, -h, evalScope)
      const d1 = Number.isFinite(yp) && Number.isFinite(ym) ? (yp - ym) / (2 * h) : NaN
      const d2 = Number.isFinite(yp) && Number.isFinite(ym) && Number.isFinite(y0) ? (yp - 2 * y0 + ym) / (h * h) : NaN

      if (Number.isFinite(y0) && Number.isFinite(d1) && Math.abs(d1) > 1e-6) {
        linearModels.push({ y0, d1 })

        if (!Number.isFinite(d2) || Math.abs(d2) < 1e-3) {
          const rootEst = Math.abs(y0 / d1)

          if (rootEst * 1.5 > xSpan && rootEst < 1e5) {
            xSpan = rootEst * 1.5
          }
        }
      }

      if (Number.isFinite(d1) && Number.isFinite(d2) && Math.abs(d2) > 1e-6) {
        const y2 = evalAt(compiled, 1, evalScope)
        const ym2 = evalAt(compiled, -1, evalScope)
        const d2Unit = Number.isFinite(y2) && Number.isFinite(ym2) && Number.isFinite(y0) ? y2 - 2 * y0 + ym2 : d2

        // Only treat as polynomial vertex/roots if curvature is consistent (not a high-frequency trig wave)
        if (Math.abs(d2Unit - d2) <= Math.abs(d2) * 0.25 + 1e-3) {
          const vertexX = -d1 / d2

          if (Math.abs(vertexX) * 2 > xSpan && Math.abs(vertexX) < 1e5) {
            xSpan = Math.abs(vertexX) * 2
          }

          const disc = d1 * d1 - 2 * d2 * y0

          if (disc >= 0) {
            const sqrtDisc = Math.sqrt(disc)
            const r1 = Math.abs((-d1 + sqrtDisc) / d2)
            const r2 = Math.abs((-d1 - sqrtDisc) / d2)
            const maxRoot = Math.max(r1, r2)

            if (maxRoot * 1.5 > xSpan && maxRoot < 1e5) {
              xSpan = maxRoot * 1.5
            }
          }
        }
      }
    }

    for (let i = 0; i < linearModels.length; i++) {
      for (let j = i + 1; j < linearModels.length; j++) {
        const dm = linearModels[i].d1 - linearModels[j].d1

        if (Math.abs(dm) > 1e-6) {
          const xInt = Math.abs((linearModels[j].y0 - linearModels[i].y0) / dm)

          if (xInt * 1.5 > xSpan && xInt < 1e5) {
            xSpan = xInt * 1.5
          }
        }
      }
    }

    const yValues = []
    const steps = 120

    for (const compiled of compiledList) {
      for (let i = 0; i <= steps; i++) {
        const x = -xSpan + (2 * xSpan * i) / steps
        const y = evalAt(compiled, x, evalScope)

        if (Number.isFinite(y)) {
          yValues.push(y)
        }
      }
    }

    if (yValues.length === 0) {
      return { x: [-xSpan, xSpan], y: [-xSpan, xSpan] }
    }

    const absY = yValues.map(Math.abs).sort((a, b) => a - b)
    const p85 = absY[Math.floor(absY.length * 0.85)] || 1
    const maxAllowedAbs = Math.max(p85 * 3, 10)
    const filteredY = yValues.filter((y) => Math.abs(y) <= maxAllowedAbs)
    const activeY = filteredY.length > 0 ? filteredY : yValues

    let minY = Math.min(0, ...activeY)
    let maxY = Math.max(0, ...activeY)
    let spanY = maxY - minY

    if (spanY < 2) {
      minY -= 1
      maxY += 1
      spanY = maxY - minY
    }

    const padY = spanY * 0.15

    return {
      x: [-xSpan, xSpan],
      y: [minY - padY, maxY + padY]
    }
  }

  return {
    x: app.plotSettings.domain.x,
    y: app.plotSettings.domain.y
  }
}

/**
 * Collects all single-variable function definitions on the current page.
 * @returns {string[]} Array of function definition strings.
 */
function getPagePlotFunctions() {
  const funcs = []
  const seen = new Set()

  const lineEntries = [...app.mathScope.entries()]
    .filter(([k, v]) => /^line\d+$/.test(k) && typeof v === 'string' && REGEX_PLOT.test(v))
    .sort((a, b) => Number(a[0].slice(4)) - Number(b[0].slice(4)))

  for (const [, val] of lineEntries) {
    const trimmed = val.trim()

    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      funcs.push(trimmed)
    }
  }

  if (app.plotFunction && !seen.has(app.plotFunction.trim())) {
    funcs.unshift(app.plotFunction.trim())
  }

  return funcs
}

/**
 * Parses an axis domain boundary input value, supporting localized number formats.
 * @param {string|number} val Raw axis limit value.
 * @returns {number}
 */
function resolveAxisLimit(val) {
  const trimmed = String(val ?? '').trim()

  if (!trimmed) {
    return NaN
  }

  const localeNum = parseStrictLocaleNumber(trimmed, app.settings)

  if (Number.isFinite(localeNum)) {
    return localeNum
  }

  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed) ? Number(trimmed) : NaN
}

/**
 * Formats a numeric axis limit using the active decimal separator.
 * @param {number} limit Axis boundary value.
 * @returns {string}
 */
function formatAxisLimit(limit) {
  const str = String(limit)

  return isCommaDecimal(app.settings) ? str.replace('.', ',') : str
}

/**
 * Populates the plot axis settings dialog inputs from a domain configuration object.
 * @param {{ auto: boolean, axisPrecision: number, x: number[], y: number[] }} domain
 */
function populatePlotDomainInputs({ auto, x, y, axisPrecision }) {
  const minMaxInputs = [dom.plotXMin, dom.plotXMax, dom.plotYMin, dom.plotYMax]
  const limits = [...x, ...y]

  dom.plotAutoDomain.checked = auto
  dom.plotAxisPrecision.value = axisPrecision
  dom.plotAxisPrecisionLabel.textContent = axisPrecision

  minMaxInputs.forEach((input, i) => {
    input.value = formatAxisLimit(limits[i])
    input.disabled = auto
  })
}

/**
 * Validates the plot boundary domains ensuring they are numbers and valid ranges.
 * @param {number} xMin Minimum X axis boundary.
 * @param {number} xMax Maximum X axis boundary.
 * @param {number} yMin Minimum Y axis boundary.
 * @param {number} yMax Maximum Y axis boundary.
 * @returns {boolean} True if the domains are valid.
 */
function validateDomain(xMin, xMax, yMin, yMax) {
  return (
    Number.isFinite(xMin) &&
    Number.isFinite(xMax) &&
    Number.isFinite(yMin) &&
    Number.isFinite(yMax) &&
    xMin < xMax &&
    yMin < yMax
  )
}

function parseScopeNumericValue(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : NaN
  }

  if (typeof val !== 'string') {
    return NaN
  }

  const axisNum = resolveAxisLimit(val)
  if (Number.isFinite(axisNum)) {
    return axisNum
  }

  if (/^-?(?:\d+\/[1-9]\d*|0[xbo][\da-f]+)$/i.test(val.trim())) {
    try {
      const evaluated = math.evaluate(val.trim())
      const asNum =
        typeof evaluated === 'number'
          ? evaluated
          : typeof evaluated?.toNumber === 'function'
            ? evaluated.toNumber()
            : evaluated?.isFraction
              ? Number(evaluated.valueOf())
              : NaN

      return Number.isFinite(asNum) ? asNum : NaN
    } catch {
      return NaN
    }
  }

  return NaN
}

/**
 * Builds an evaluation scope Map of numeric variables, object/page properties, and helper functions from `app.mathScope`.
 * @param {string} [excludeParam] Parameter name to exclude so it is not shadowed.
 * @returns {{ simplifyScope: Map<string, number>, evalScope: Map<string, *> }}
 */
function buildPlotScopes(excludeParam = 'x') {
  const simplifyScope = new Map()
  const evalScope = new Map()

  for (const [key, val] of app.mathScope.entries()) {
    if (key === excludeParam || INTERNAL_SCOPE_KEYS.has(key) || /^line\d+$/.test(key)) continue

    if (key.includes('.')) {
      const [parent, prop] = key.split('.', 2)
      if (!parent || !prop || parent === excludeParam) continue

      const parsedProp = parseScopeNumericValue(val)
      if (Number.isFinite(parsedProp)) {
        let obj = evalScope.get(parent)
        if (!obj || typeof obj !== 'object') {
          obj = {}
          evalScope.set(parent, obj)
        }
        obj[prop] = parsedProp
      }
      continue
    }

    const scopeType = app.scopeTypes?.[key]
    if (['function', 'page', 'object', 'datetime'].includes(scopeType)) continue

    const parsedNum = parseScopeNumericValue(val)
    if (Number.isFinite(parsedNum)) {
      simplifyScope.set(key, parsedNum)
      evalScope.set(key, parsedNum)
    }
  }

  // Register single-variable page functions (e.g. `g(t) = t^2`) so `f(x) = g(x) + 1` can be plotted
  for (const [k, v] of app.mathScope.entries()) {
    if (!/^line\d+$/.test(k) || typeof v !== 'string' || !REGEX_PLOT.test(v)) continue

    const headerMatch = v.match(/^\s*([\p{L}\p{M}_][\p{L}\p{M}\w]*)\s*\(/u)
    const fnName = headerMatch?.[1]

    if (fnName && fnName !== excludeParam && !evalScope.has(fnName)) {
      try {
        math.evaluate(v, evalScope)
      } catch {
        // Ignore unplottable helper function
      }
    }
  }

  return { simplifyScope, evalScope }
}

/**
 * Normalizes a function definition (e.g. "f(t) = a * t^2") into an expression in "x".
 * @param {string} funcDef The raw function definition string.
 * @returns {string} The simplified expression in terms of x.
 */
function preparePlotExpression(funcDef) {
  const match = funcDef.match(PLOT_HEADER_REGEX)
  const paramName = match ? match[1] : 'x'
  const { simplifyScope } = buildPlotScopes(paramName)

  const eqIdx = funcDef.indexOf('=')
  const rhs = eqIdx !== -1 ? funcDef.slice(eqIdx + 1).trim() : funcDef.trim()
  let f = rhs

  try {
    f = math.simplify(rhs, simplifyScope).toString()
  } catch {
    // Keep rhs if simplification fails (e.g. piecewise ConditionalNode or custom functions)
  }

  if (paramName !== 'x') {
    try {
      const parsed = math.parse(f)
      const transformed = parsed.transform((node) => {
        if (node.isSymbolNode && node.name === paramName) {
          node.name = 'x'
        }

        return node
      })
      f = transformed.toString()
    } catch {
      f = f.replace(new RegExp(`(?<![\\p{L}\\p{M}\\w])${escapeRegExp(paramName)}(?![\\p{L}\\p{M}\\w])`, 'gu'), 'x')
    }
  }

  return f
}

/**
 * Renders the interactive function plot in the plot dialog.
 */
function plot() {
  const primaryFunc = (app.plotFunction || '').trim()

  if (primaryFunc !== lastOpenedPlotFunction) {
    lastOpenedPlotFunction = primaryFunc
    activePlotFunctions = new Set([primaryFunc])
  }

  const pageFunctions = getPagePlotFunctions()

  if (dom.plotSeriesList) {
    dom.plotSeriesList.innerHTML = ''

    for (const funcDef of pageFunctions) {
      const chip = document.createElement('button')
      const isActive = activePlotFunctions.has(funcDef)

      chip.type = 'button'
      chip.className = `plotSeriesChip${isActive ? ' active' : ''}`
      chip.textContent = funcDef
      chip.addEventListener('click', () => {
        if (activePlotFunctions.has(funcDef)) {
          if (activePlotFunctions.size > 1) {
            activePlotFunctions.delete(funcDef)
            disposeActivePlot()
            plot()
          }
        } else {
          activePlotFunctions.add(funcDef)
          disposeActivePlot()
          plot()
        }
      })

      dom.plotSeriesList.appendChild(chip)
    }
  }

  if (!app.activePlot) {
    dom.plot.innerHTML = ''
  }

  try {
    const selectedList = pageFunctions.filter((fn) => activePlotFunctions.has(fn))
    const activeDefs = selectedList.length > 0 ? selectedList : [primaryFunc]
    const activeExpressions = activeDefs.map(preparePlotExpression)
    const { evalScope } = buildPlotScopes('x')

    const { x: xDomain, y: yDomain } = getDomains(activeExpressions, evalScope)

    const compiledSeries = activeExpressions.map((expr) => {
      const compiledF = math.compile(expr)
      let compiledDerivative = null
      let derivativeFn = null

      if (app.plotSettings.showDerivative) {
        try {
          const seriesDerivative = math.derivative(expr, 'x').toString()
          compiledDerivative = math.compile(seriesDerivative)
          derivativeFn = ({ x }) => evalRawAt(compiledDerivative, x, evalScope)
        } catch {
          // Ignore derivative error
        }
      }

      return {
        compiledF,
        compiledDerivative,
        fn: ({ x }) => evalRawAt(compiledF, x, evalScope),
        derivativeFn,
        expr
      }
    })

    const seriesData = compiledSeries.map(({ fn, derivativeFn }) => ({
      derivative:
        app.plotSettings.showDerivative && derivativeFn ? { fn: derivativeFn, updateOnMouseMove: true } : false,
      fn,
      graphType: 'polyline',
      sampler: 'builtIn'
    }))

    const previousId = typeof app.activePlot === 'object' ? app.activePlot?.id : undefined
    if (previousId && PlotChart?.cache) {
      delete PlotChart.cache[previousId]
    }
    dom.plot.innerHTML = ''

    app.activePlot = renderFunctionPlot({
      data: seriesData,
      grid: app.plotSettings.showGrid,
      height: dom.plot.clientHeight,
      target: '#plot',
      tip: {
        xLine: app.plotSettings.showCross,
        yLine: app.plotSettings.showCross,
        renderer: (x, y, index) => {
          const activeSeries = compiledSeries[index] || compiledSeries[0]
          const compiledF = activeSeries?.compiledF
          const compiledDerivative = activeSeries?.compiledDerivative
          const precision = app.plotSettings.domain.axisPrecision
          const xFixed = x.toFixed(precision)

          let yFixed = y.toFixed(precision)

          if (compiledF) {
            const numVal = evalAt(compiledF, x, evalScope)

            if (Number.isFinite(numVal)) {
              yFixed = numVal.toFixed(precision)
            }
          }

          let dStr = ''

          if (app.plotSettings.showDerivative && compiledDerivative) {
            const derivNum = evalAt(compiledDerivative, x, evalScope)

            if (Number.isFinite(derivNum)) {
              dStr = ', d: ' + derivNum.toFixed(precision)
            }
          }

          return ` x: ${xFixed}, y: ${yFixed}${dStr}`
        }
      },
      width: dom.plot.clientWidth,
      xAxis: { domain: xDomain },
      yAxis: { domain: yDomain }
    })
  } catch (error) {
    disposeActivePlot()
    modal.hide('#dialogPlot')
    showError('Plot Error', error?.message || String(error))
  }
}

/**
 * Updates a specific plot configuration setting and triggers a redrawing.
 * @param {string} setting The setting key.
 * @param {*} value The new setting value.
 */
function updatePlotSetting(setting, value) {
  app.plotSettings[setting] = value
  store.set('plotSettings', app.plotSettings)
  plot()
}

/**
 * Resets the plot zoom and domain state, redrawing from scratch.
 */
function resetPlot() {
  disposeActivePlot()
  plot()
}

/**
 * Sets up user event listeners for chart interactions, zoom adjustments, export buttons, etc.
 */
function setupEventListeners() {
  const minMaxInputs = [dom.plotXMin, dom.plotXMax, dom.plotYMin, dom.plotYMax]

  dom.plotCrossModal.addEventListener('click', () => updatePlotSetting('showCross', dom.plotCrossModal.checked))
  dom.plotGridModal.addEventListener('click', () => updatePlotSetting('showGrid', dom.plotGridModal.checked))
  dom.plotDerivativeModal.addEventListener('click', () =>
    updatePlotSetting('showDerivative', dom.plotDerivativeModal.checked)
  )

  dom.exportPlot.addEventListener('click', () => {
    const svg = dom.el('.function-plot')
    if (!svg) return

    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    const fileName = `${getSafeFilename(`${productName} Plot ${app.plotFunction}`)}.svg`
    const preface = '<?xml version="1.0" standalone="no"?>\r\n'
    const svgBlob = new Blob([preface, svg.outerHTML], { type: 'image/svg+xml;charset=utf-8' })
    const downloadLink = document.createElement('a')
    const objectUrl = URL.createObjectURL(svgBlob)

    downloadLink.href = objectUrl
    downloadLink.download = fileName
    downloadLink.click()

    setTimeout(() => URL.revokeObjectURL(objectUrl), 100)
  })

  dom.axisSettingsButton.addEventListener('click', () => modal.show(dom.dialogPlotAxisSettings))

  dom.resetPlot.addEventListener('click', resetPlot)

  dom.dialogPlotAxisSettingsSave.addEventListener('click', () => {
    const isAutoDomain = dom.plotAutoDomain.checked
    const [xMin, xMax, yMin, yMax] = minMaxInputs.map((input) => resolveAxisLimit(input.value))
    const hasValidManualBounds = validateDomain(xMin, xMax, yMin, yMax)

    // Require valid domain bounds when Auto Domain is unchecked
    if (!isAutoDomain && !hasValidManualBounds) {
      showError(
        'Invalid Domain',
        'Please ensure all fields contain valid numbers and that the minimum values are less than the maximum values.'
      )
      return
    }

    app.plotSettings.domain.axisPrecision = parseFloat(dom.plotAxisPrecision.value)
    app.plotSettings.domain.auto = isAutoDomain

    if (hasValidManualBounds) {
      app.plotSettings.domain.x = [xMin, xMax]
      app.plotSettings.domain.y = [yMin, yMax]
    }

    store.set('plotSettings', app.plotSettings)
    modal.hide(dom.dialogPlotAxisSettings)
    resetPlot()
  })

  dom.plotAxisPrecision.addEventListener('input', () => {
    dom.plotAxisPrecisionLabel.textContent = dom.plotAxisPrecision.value
  })

  dom.plotAutoDomain.addEventListener('change', () => {
    const isAutoDomain = dom.plotAutoDomain.checked

    minMaxInputs.forEach((input) => (input.disabled = isAutoDomain))
  })

  dom.defaultDomainsButton.addEventListener('click', () => {
    populatePlotDomainInputs(plotSettings.defaults.domain)
  })

  const handlePlotResize = debounce(() => {
    if (app.activePlot && dom.dialogPlot.classList.contains('uk-open')) {
      plot()
    }
  }, 100)

  window.addEventListener('resize', handlePlotResize)

  UIkit.util.on(
    '#dialogPlot',
    'show',
    () => {
      disposeActivePlot()

      if (dom.plot.clientWidth > 0 && dom.plot.clientHeight > 0) {
        plot()
      }
    },
    { self: true }
  )

  UIkit.util.on(
    '#dialogPlot',
    'shown',
    () => {
      if (!app.activePlot) {
        plot()
        modal.center('#dialogPlot')
      }
    },
    { self: true }
  )

  UIkit.util.on(
    '#dialogPlot',
    'hide',
    () => {
      disposeActivePlot()
      dom.plot.innerHTML = ''
    },
    { self: true }
  )

  UIkit.util.on('#dialogPlotAxisSettings', 'shown', () => populatePlotDomainInputs(app.plotSettings.domain), {
    self: true
  })
}

/**
 * Resets the active function selection for the plot modal to the primary plot function.
 */
function resetPlotSelection() {
  const primaryFunc = (app.plotFunction || '').trim()

  lastOpenedPlotFunction = primaryFunc
  activePlotFunctions = new Set(primaryFunc ? [primaryFunc] : [])
  disposeActivePlot()
}

/**
 * Initializes plot settings and binds plot dialog event listeners.
 */
function setupPlot() {
  plotSettings.initialize()
  setupEventListeners()
}

export { plot, resetPlotSelection, setupPlot }
