// Spelling and typo cleanup for SESH tasks and session notes.
//   POST { text, keep: ["CallBird", "Vapi", ...] } -> { text, changes: [{ from, to }] }
// Claude only fixes misspellings and obvious typos. It never rewords, and a
// guard below throws the answer away if it changed more than a typo pass should.
// With no ANTHROPIC_API_KEY set, this returns the text unchanged ({ off: true }).
const { isAuthed, send, readJson } = require('./_session')

const MODEL = process.env.HQ_SPELL_MODEL || 'claude-haiku-5-5'
const MAX_CHARS = 6000

const SYSTEM = `You fix spelling in short notes someone typed quickly while working. You are a spellchecker, not an editor.

Fix ONLY:
- misspelled words ("calcualtor" -> "calculator", "teh" -> "the", "recieve" -> "receive")
- obvious letter typos and doubled/missing letters
- missing apostrophes in contractions ("dont" -> "don't", "ive" -> "I've", "im" -> "I'm")
- a lowercase "i" used as the word I

NEVER:
- reword, rephrase, reorder, shorten, expand, or "improve" anything
- change grammar, tone, slang, or punctuation style, or add periods
- change capitalization except the word I and the fixes above
- touch names, brands, product or company names, people, places, acronyms, code, commands, file paths, URLs, emails, numbers, #tags, or anything in backticks
- touch words in the KEEP list, or words that look like intentional jargon
- touch line breaks, spacing, bullets, or emoji

If you are not sure a word is a typo, leave it. If nothing needs fixing, return the text exactly as given.
Reply with the full text between <fixed> and </fixed> and nothing else.`

function words(s) { return String(s).split(/\s+/).filter(Boolean) }

// word-level diff (LCS) so the client can show "teh -> the"
function diffWords(a, b) {
  const A = words(a), B = words(b)
  if (A.length * B.length > 250000) return null
  const dp = Array.from({ length: A.length + 1 }, () => new Uint16Array(B.length + 1))
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--)
    dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  const changes = []; let i = 0, j = 0, from = [], to = []
  const flush = () => { if (from.length || to.length) changes.push({ from: from.join(' '), to: to.join(' ') }); from = []; to = [] }
  while (i < A.length || j < B.length) {
    if (i < A.length && j < B.length && A[i] === B[j]) { flush(); i++; j++ }
    else if (j < B.length && (i >= A.length || dp[i][j + 1] >= dp[i + 1][j])) to.push(B[j++])
    else from.push(A[i++])
  }
  flush()
  return { changes, same: dp[0][0], total: A.length }
}

// a typo pass changes a few words in place; anything bigger means the model rewrote it
function looksLikeTypoFix(orig, fixed, d) {
  if (!d) return false
  if (fixed.split('\n').length !== orig.split('\n').length) return false
  if (Math.abs(fixed.length - orig.length) > Math.max(12, orig.length * 0.15)) return false
  if (Math.abs(words(fixed).length - words(orig).length) > Math.max(2, d.total * 0.1)) return false
  const changedWords = d.changes.reduce((n, c) => n + Math.max(words(c.from).length, 1), 0)
  if (changedWords > Math.max(3, d.total * 0.3)) return false
  return d.changes.every(c => words(c.from).length <= 3 && words(c.to).length <= 3)
}

module.exports = async (req, res) => {
  if (!isAuthed(req)) return send(res, 401, { error: 'Sign in to HQ' })
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' })
  const body = await readJson(req)
  const text = String(body.text || '')
  if (!text.trim() || text.length > MAX_CHARS) return send(res, 200, { text, changes: [] })
  const key = process.env.ANTHROPIC_API_KEY
  if (!key) return send(res, 200, { text, changes: [], off: true })

  const keep = (Array.isArray(body.keep) ? body.keep : []).map(k => String(k).trim()).filter(Boolean).slice(0, 300)
  const user = (keep.length ? `KEEP exactly as written: ${keep.join(', ')}\n\n` : '') + `<text>\n${text}\n</text>`

  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 9000)
  let out
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, max_tokens: Math.min(4096, Math.ceil(text.length / 2) + 200), temperature: 0, system: SYSTEM, messages: [{ role: 'user', content: user }] }),
    })
    if (!r.ok) { const t = await r.text().catch(() => ''); return send(res, 200, { text, changes: [], error: `model ${r.status}`, detail: t.slice(0, 160) }) }
    const j = await r.json()
    out = (j.content || []).map(c => c.text || '').join('')
  } catch (e) {
    return send(res, 200, { text, changes: [], error: e.name === 'AbortError' ? 'timeout' : 'unreachable' })
  } finally { clearTimeout(timer) }

  const m = String(out || '').match(/<fixed>\n?([\s\S]*?)\n?<\/fixed>/)
  if (!m) return send(res, 200, { text, changes: [] })
  const fixed = m[1]
  // keep the original's leading/trailing whitespace exactly
  const lead = text.match(/^\s*/)[0], trail = text.match(/\s*$/)[0]
  const result = lead + fixed.trim() + trail
  if (result === text) return send(res, 200, { text, changes: [] })
  const d = diffWords(text, result)
  if (!looksLikeTypoFix(text, result, d)) return send(res, 200, { text, changes: [], rejected: true })
  return send(res, 200, { text: result, changes: d.changes })
}
