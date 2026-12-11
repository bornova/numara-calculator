import katex from 'katex'

import { syncOutputHeights } from '../calc/outputRenderer.js'
import { app } from '../state/appState.js'
import { getLinePrettySpans, lineToLatex } from './prettyMathCore.js'

export {
  exprToLatex,
  findMathSpans,
  formatAnswerPrettyHtml,
  getLinePrettySpans,
  lineToLatex
} from './prettyMathCore.js'

const PRETTY_MARK_CLASS = 'numara-pretty-math'
const LIVE_PREVIEW_CLASS = 'numara-live-preview'

let activeMarks = []
let activePreviewWidget = null
let activePreviewLineHandle = null
let activePreviewNode = null
let activePreviewLatex = ''
let refreshTimer = null

function clearPrettyMarks() {
  if (activeMarks.length === 0) return
  for (const mark of activeMarks) {
    mark.clear()
  }
  activeMarks = []
}

function clearLivePreview() {
  if (activePreviewWidget) {
    activePreviewWidget.clear()
    activePreviewWidget = null
    activePreviewLineHandle = null
    activePreviewNode = null
    activePreviewLatex = ''
  }
}

function getCursorLineOverlapChecker(cm) {
  const selections = cm.listSelections()
  return (line, start, end) => {
    for (const sel of selections) {
      const from =
        sel.anchor.line < sel.head.line || (sel.anchor.line === sel.head.line && sel.anchor.ch <= sel.head.ch)
          ? sel.anchor
          : sel.head
      const to = from === sel.anchor ? sel.head : sel.anchor

      if (line < from.line || line > to.line) continue
      const selStart = line === from.line ? from.ch : 0
      const selEnd = line === to.line ? to.ch : Infinity
      if (selStart <= end && selEnd >= start) {
        return true
      }
    }
    return false
  }
}

function updateLivePreviewForActiveLine(cm) {
  const cursorLine = cm.getCursor().line
  const text = cm.getLine(cursorLine) || ''
  const latex = lineToLatex(text, { allowIncomplete: true })

  if (!latex) {
    clearLivePreview()
    return
  }

  const lineHandle = cm.getLineHandle(cursorLine)
  if (!lineHandle) {
    clearLivePreview()
    return
  }

  if (activePreviewWidget && activePreviewLineHandle === lineHandle) {
    if (activePreviewLatex !== latex && activePreviewNode) {
      activePreviewLatex = latex
      activePreviewNode.innerHTML = katex.renderToString(latex, {
        throwOnError: false,
        displayMode: false,
        strict: false
      })
      activePreviewWidget.changed()
    }
    return
  }

  clearLivePreview()

  const node = document.createElement('div')
  node.className = LIVE_PREVIEW_CLASS
  node.innerHTML = katex.renderToString(latex, {
    throwOnError: false,
    displayMode: false,
    strict: false
  })

  activePreviewLineHandle = lineHandle
  activePreviewNode = node
  activePreviewLatex = latex
  activePreviewWidget = cm.addLineWidget(lineHandle, node, {
    above: false,
    coverGutter: false,
    noHScroll: true
  })
}

/**
 * Re-renders Obsidian-style live KaTeX widgets on inactive lines and a real-time
 * KaTeX preview strip underneath the active line.
 * @param {CodeMirror} cm
 */
export function refreshPrettyMath(cm) {
  if (!cm) return

  if (!app.settings?.prettyMath) {
    const hadAnything = activeMarks.length > 0 || activePreviewWidget !== null
    cm.operation(() => {
      clearPrettyMarks()
      clearLivePreview()
    })
    if (hadAnything) syncOutputHeights(true)
    return
  }

  const overlapsCursor = getCursorLineOverlapChecker(cm)
  const lineCount = cm.lineCount()

  cm.operation(() => {
    clearPrettyMarks()

    for (let line = 0; line < lineCount; line++) {
      const text = cm.getLine(line)
      if (!text) continue

      const spans = getLinePrettySpans(text)
      for (const span of spans) {
        if (overlapsCursor(line, span.start, span.end)) continue

        const widget = document.createElement('span')
        widget.className = PRETTY_MARK_CLASS
        widget.title = span.text
        widget.innerHTML = katex.renderToString(span.latex, {
          throwOnError: false,
          displayMode: false,
          strict: false
        })

        widget.addEventListener('mousedown', (ev) => {
          ev.preventDefault()
          cm.setCursor({ line, ch: span.end })
          cm.focus()
        })

        const mark = cm.markText(
          { line, ch: span.start },
          { line, ch: span.end },
          {
            replacedWith: widget,
            atomic: true,
            clearOnEnter: false
          }
        )
        activeMarks.push(mark)
      }
    }

    updateLivePreviewForActiveLine(cm)
  })

  syncOutputHeights(true)
}

/**
 * Attaches live math typesetting listeners to the main CodeMirror instance.
 * @param {CodeMirror} cm
 */
export function initPrettyMath(cm) {
  if (!cm) return

  const scheduleRefresh = () => {
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => refreshPrettyMath(cm), 0)
  }

  cm.on('changes', scheduleRefresh)
  cm.on('cursorActivity', scheduleRefresh)

  setTimeout(() => refreshPrettyMath(cm), 80)
}
