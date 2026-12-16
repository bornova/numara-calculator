import UIkit from 'uikit'

import { dom } from '../dom.js'
import { isMac, isMobile } from '../state/env.js'

// Settings tooltips for settings in the application
const settingsTooltips = {
  alwaysOnTop: 'Keep Numara on top of all other windows on the screen. (Default: Disabled)',
  showTray: isMac
    ? 'Keep Numara in the menu bar. (Default: Disabled)'
    : 'Keep Numara in the system tray. (Default: Disabled)',
  openAtLogin: 'Start Numara automatically when logging into the computer. (Default: Disabled)',
  escToClose: 'Close or hide Numara window when pressing the Escape key. (Default: Disabled)',
  answerPosition: 'Position of the answer display area. (Default: Left)',
  autocomplete: 'Enable or disable autocomplete suggestions when typing expressions. (Default: Enabled)',
  closeBrackets: 'Automatically insert closing brackets when opening brackets are typed. (Default: Enabled)',
  contPrevLine: "Continue calculations from the previous line's answer. (Default: Enabled)",
  copyThouSep: 'Copy the answer with thousands separator. (Default: Disabled)',
  currency: 'Enable currency conversion using up-to-date exchange rates. (Default: Enabled)',
  currencyInterval: 'Set how often the currency exchange rates are updated. (Default: On start)',
  dateDay: 'Show the day of the week when displaying dates. (Default: Disabled)',
  dateFormat: 'Set the date format for date and time calculations. (Default: MM/DD/YYYY)',
  expLower: 'Set the lower threshold for scientific notation display. (Default: -12)',
  expUpper: 'Set the upper threshold for scientific notation display. (Default: 12)',
  fontSize: 'Set the font size for the calculator display. (Default: Normal)',
  fontWeight: 'Set the font weight for the calculator display. (Default: Normal)',
  keywordTips: 'Show hover tooltips for functions, units, constants, keywords, and variables. (Default: Enabled)',
  lineErrors: 'Show an Error link on the output line when an expression fails. (Default: Disabled)',
  lineHeight: 'Set the line height for the calculator display. (Default: Normal)',
  lineNumbers: 'Show line numbers in the calculator display. (Default: Enabled)',
  lineWrap: 'Enable or disable line wrapping in the calculator display. (Default: Enabled)',
  matchBrackets: 'Highlight matching brackets when the cursor is next to a bracket. (Default: Enabled)',
  matrixType: 'Set the default type for matrices. (Default: Matrix)',
  mixedInput:
    'Experimental: Accept all number formats on input while formatting answers with Number format. Requires semicolon (;) as argument separator. Ambiguous 3-digit values (e.g. 1,234 or 1.234) follow Number format and may be misinterpreted across locales. (Default: Disabled)',
  newPageOnStart: 'Open a new calculation page when the application starts. (Default: Disabled)',
  notation: 'Set the number notation format. (Default: Auto)',
  notifyDuration: 'Set how long notifications are displayed on the screen. (Default: 5 seconds)',
  notifyLocation: 'Set the position on the screen where notifications appear. (Default: Bottom Center)',
  numberFormat: 'Set the number and decimal separator format. (Default: 1,234.56)',
  numericOutput: 'Set the format for numeric output display. (Default: Number)',
  pageListPosition: isMobile
    ? 'Position of the page list. (Default: Floating)'
    : 'Position of the page list. (Default: Auto)',
  precision: 'Set the maximum number of decimal places for displayed answers. (Default: 4)',
  predictable: 'Enable predictable mode for consistent results across different platforms. (Default: Disabled)',
  rulers: 'Show rulers in the calculator display for better alignment. (Default: Disabled)',
  syntax: 'Enable syntax highlighting in the calculator editor. (Default: Enabled)',
  theme: 'Set the visual theme of the application. (Default: System)',
  zoomLevel: 'Set the overall UI zoom level. (Default: Normal)',
  thouSep: 'Show thousands separator in answers. (Default: Enabled)',
  truncateAnswers: 'Truncate long answers with ellipses instead of showing a horizontal scrollbar. (Default: Enabled)',
  syncDirEnabled: 'Enable folder synchronization. (Default: Disabled)',
  syncDir: 'Set the folder to use for folder synchronization.',
  calcTimeout: 'Set the timeout for calculations in seconds. (Default: 10)'
}

let tooltipsInitialized = false

function bindSettingsTooltips() {
  if (tooltipsInitialized) return

  tooltipsInitialized = true

  dom.els('[data-help]').forEach((el) => {
    const key = el.getAttribute('data-help')

    if (key && settingsTooltips[key]) {
      UIkit.tooltip(el, { title: settingsTooltips[key] })
    }
  })
}

/**
 * Initialize settings tooltips lazily when the settings dialog opens.
 */
export function initializeSettingsTooltips() {
  const dialog = dom.el('#dialogSettings')

  if (dialog) {
    UIkit.util.once('#dialogSettings', 'beforeshow', bindSettingsTooltips, { self: true })
  } else {
    bindSettingsTooltips()
  }
}
