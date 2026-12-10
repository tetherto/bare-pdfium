const { unsupportedText } = require('./errors')

const STANDARD_FONTS = new Set([
  'Helvetica',
  'Helvetica-Bold',
  'Helvetica-Oblique',
  'Helvetica-BoldOblique',
  'Times-Roman',
  'Times-Bold',
  'Times-Italic',
  'Times-BoldItalic',
  'Courier',
  'Courier-Bold',
  'Courier-Oblique',
  'Courier-BoldOblique'
])

const WIN_ANSI = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ'.split('').map((ch) => ch.codePointAt(0)))

function standardFontChar(code) {
  return (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WIN_ANSI.has(code)
}

const SUBSTITUTES = new Map(
  Object.entries({
    '→': '->',
    '⟶': '->',
    '⇒': '=>',
    '←': '<-',
    '⟵': '<-',
    '⇐': '<=',
    '↔': '<->',
    '⇔': '<=>',
    '↑': '^',
    '↓': 'v',
    '≥': '>=',
    '≤': '<=',
    '≠': '!=',
    '≈': '~',
    '∼': '~',
    '−': '-',
    '∗': '*',
    '∕': '/',
    '⁄': '/',
    '‐': '-',
    '‑': '-',
    '‒': '–',
    '―': '—',
    '′': "'",
    '″': '"',
    '‛': "'",
    '‟': '"',
    '◦': '•',
    '▪': '•',
    '▫': '•',
    '▸': '•',
    '▹': '•',
    '►': '•',
    '‣': '•',
    '●': '•',
    '○': '•',
    '■': '•',
    '□': '•',
    '◆': '•',
    '◇': '•',
    '⁃': '-',
    '∙': '·',
    '⋅': '·',
    '✓': 'v',
    '✔': 'v',
    '☑': 'v',
    '✅': 'v',
    '✗': 'x',
    '✘': 'x',
    '✕': 'x',
    '✖': 'x',
    '❌': 'x',
    '★': '*',
    '☆': '*',
    '⭐': '*',
    Ł: 'L',
    ł: 'l',
    Đ: 'D',
    đ: 'd',
    Ħ: 'H',
    ħ: 'h',
    ı: 'i',
    Ŧ: 'T',
    ŧ: 't',
    Ŀ: 'L',
    ŀ: 'l',
    ĸ: 'k'
  })
)

function isInvisibleOrEmoji(ch, code) {
  return (
    (code >= 0x200b && code <= 0x200d) ||
    code === 0x2060 ||
    code === 0xfeff ||
    code === 0x20e3 ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0x1f1e6 && code <= 0x1f1ff) ||
    (code >= 0x1f3fb && code <= 0x1f3ff) ||
    (code >= 0xe0000 && code <= 0xe01ef) ||
    /\p{Emoji_Presentation}/u.test(ch) ||
    (code >= 0x1f000 && /\p{Extended_Pictographic}/u.test(ch))
  )
}

// a text font is never asked for these, whatever its character map holds
function leftOut(code) {
  return isInvisibleOrEmoji(String.fromCodePoint(code), code)
}

function isControl(code) {
  return (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code < 0xa0)
}

function codeName(ch) {
  return `'${ch}' (U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')})`
}

function reportMissing(missing, whose, fallbacks) {
  if (!missing.length) return
  const named = missing.slice(0, 5).map(codeName).join(', ')
  const by = fallbacks ? `${whose} or the fallback fonts` : whose
  throw unsupportedText(
    `${named}${missing.length > 5 ? ' and more' : ''} cannot be drawn by ${by}; pass a TrueType font that covers them`
  )
}

function isWordChar(ch) {
  return /[\p{L}\p{N}]/u.test(ch)
}

function drawableText(text, covers = null, fallbacks = false) {
  let out = ''
  const missing = []
  for (const ch of text.normalize('NFC')) {
    const code = ch.codePointAt(0)
    if (isControl(code) || isInvisibleOrEmoji(ch, code)) continue
    if (code >= 0xd800 && code <= 0xdfff) continue
    if (covers === null || ch === '\n' || ch === '\t' || covers(code)) {
      out += ch
      continue
    }
    if (/\s/u.test(ch)) {
      out += ' '
      continue
    }
    if (isWordChar(ch) && !missing.includes(ch)) missing.push(ch)
  }
  reportMissing(missing, 'this TrueType font', fallbacks)
  return out
}

function standardChars(text) {
  return [...text].every((c) => standardFontChar(c.codePointAt(0)))
}

function standardText(text, fallbacks = false) {
  let out = ''
  const missing = []
  for (const ch of text.normalize('NFC')) {
    const code = ch.codePointAt(0)
    if (ch === '\n' || ch === '\t' || standardFontChar(code)) {
      out += ch
      continue
    }
    if (isControl(code)) continue
    const substitute = SUBSTITUTES.get(ch)
    if (substitute !== undefined) {
      out += substitute
      continue
    }
    if (isInvisibleOrEmoji(ch, code)) continue
    if (/\s/u.test(ch)) {
      out += ' '
      continue
    }
    const base = [...ch.normalize('NFKD').replace(/\p{M}/gu, '')]
      .map((c) => SUBSTITUTES.get(c) ?? c)
      .join('')
    if (base && standardChars(base)) {
      out += base
      continue
    }
    if (isWordChar(ch) && !missing.includes(ch)) missing.push(ch)
  }
  reportMissing(missing, 'the built-in fonts', fallbacks)
  return out
}

function prepareText(text, standard, covers = null, fallbacks = false) {
  return standard ? standardText(text, fallbacks) : drawableText(text, covers, fallbacks)
}

function draws(info, code) {
  if (info.standard) return standardFontChar(code)
  return info.covers === null || info.covers(code)
}

function followsFont(ch, code) {
  return isControl(code) || isInvisibleOrEmoji(ch, code) || /[\s\p{M}]/u.test(ch)
}

const WORD = /[\p{L}\p{M}\p{N}]/u

// a script whose letters change shape or order by context, which glyphs placed one by one get wrong
const SHAPED =
  /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Mandaic}\p{Script=Samaritan}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Thai}\p{Script=Lao}\p{Script=Tibetan}\p{Script=Myanmar}\p{Script=Khmer}\p{Script=Mongolian}]/u

function needsShaping(ch) {
  return SHAPED.test(ch)
}

function pickFont(ch, fonts) {
  const code = ch.codePointAt(0)
  if (followsFont(ch, code)) return -1
  const pick = fonts.findIndex((font) => font(code))
  return pick === -1 ? 0 : pick
}

// a word goes whole to the first font that draws all of it, else each character to the first
// font that draws it; spaces and marks stay with the run they are in
// an emoji that drawsEmoji takes stays whole, in whichever run it falls
function fontRuns(text, fonts, drawsEmoji = null) {
  const whole = drawsEmoji && ((sequence) => isEmoji(sequence) && drawsEmoji(sequence))
  const chars = whole ? units(text.normalize('NFC'), whole) : [...text.normalize('NFC')]
  const emoji = (i) => whole !== null && chars[i].length > 1 && whole(chars[i])
  const picks = new Array(chars.length)
  for (let i = 0; i < chars.length;) {
    if (emoji(i) || !WORD.test(chars[i])) {
      picks[i] = emoji(i) ? -1 : pickFont(chars[i], fonts)
      i++
      continue
    }
    let end = i
    while (end < chars.length && WORD.test(chars[end]) && !emoji(end)) end++
    const word = chars.slice(i, end).filter((ch) => !followsFont(ch, ch.codePointAt(0)))
    const drawsAll = (font) => word.every((ch) => font(ch.codePointAt(0)))
    const whole = fonts.findIndex(drawsAll)
    for (let k = i; k < end; k++) picks[k] = whole === -1 ? pickFont(chars[k], fonts) : whole
    i = end
  }

  const runs = []
  let current = 0
  let out = ''
  chars.forEach((ch, i) => {
    const pick = picks[i] === -1 ? current : picks[i]
    if (pick !== current && out) {
      runs.push({ font: current, text: out })
      out = ''
    }
    current = pick
    out += ch
  })
  if (out) runs.push({ font: current, text: out })
  return runs
}

const CJK =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3000-\u303f\uff00-\uffef]/u
const NO_BREAK_BEFORE =
  /[\p{Pe}\p{Pf}!%),.:;?\]}°·’”‐–—…、。〉》」』】〕〗〙〛〜・ーぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ々〻゠！％），．：；？］｝｡｣､･ｰ]/u
const NO_BREAK_AFTER = /[\p{Ps}\p{Pi}$(\[{£¥‘“〈《「『【〔〖〘〚（［｛｢]/u

const PICTOGRAPH = String.raw`\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|[\u{E0020}-\u{E007E}]+\u{E007F})?`
const EMOJI = new RegExp(
  String.raw`\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|${PICTOGRAPH}(?:\u200D${PICTOGRAPH})*`,
  'gu'
)
const SHOWN_AS_EMOJI = /^\p{Emoji_Presentation}/u

function emojiSequences(text) {
  return text.matchAll(EMOJI)
}

// a sequence, or a character Unicode shows as an emoji unless told otherwise; not a lone © or ✔
function isEmoji(sequence) {
  return (
    sequence.length > (sequence.codePointAt(0) > 0xffff ? 2 : 1) || SHOWN_AS_EMOJI.test(sequence)
  )
}

// the characters of a text, with each emoji sequence kept whole
function units(text, whole = isEmoji) {
  const out = []
  let at = 0
  for (const match of emojiSequences(text)) {
    if (!whole(match[0])) continue
    out.push(...text.slice(at, match.index), match[0])
    at = match.index + match[0].length
  }
  out.push(...text.slice(at))
  return out
}

function breaksAround(unit) {
  return CJK.test(unit) || isEmoji(unit)
}

// a line may break beside a CJK character, as that text has no spaces, and beside an emoji
function lineBreaks(word) {
  const chars = units(word)
  const parts = []
  let start = 0
  for (let i = 1; i < chars.length; i++) {
    const before = chars[i - 1]
    const after = chars[i]
    if (!breaksAround(before) && !breaksAround(after)) continue
    if (NO_BREAK_BEFORE.test(after) || NO_BREAK_AFTER.test(before)) continue
    parts.push(chars.slice(start, i).join(''))
    start = i
  }
  parts.push(chars.slice(start).join(''))
  return parts
}

module.exports = {
  STANDARD_FONTS,
  prepareText,
  draws,
  emojiSequences,
  fontRuns,
  isEmoji,
  leftOut,
  lineBreaks,
  needsShaping,
  units
}
