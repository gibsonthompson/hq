// Session note images. They live in a private storage bucket and only pass through here,
// for a signed-in HQ session.
//   POST { data: <base64>, type: "image/jpeg" }  -> { path }
//   GET  ?p=notes/<file>                          -> the image
const crypto = require('crypto')
const { SERVICE_KEY, isAuthed, send, readJson } = require('./_session')

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://szdrpdjyordvqtkuuazh.supabase.co'
const BUCKET = 'hq-note-images'
const MAX_BYTES = 4 * 1024 * 1024
const TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }
const PATH_RE = /^notes\/[a-z0-9-]+\.(jpg|png|webp|gif)$/

function objectUrl(path) {
  return `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`
}

module.exports = async (req, res) => {
  if (!isAuthed(req)) return send(res, 401, { error: 'Sign in to HQ' })

  if (req.method === 'GET') {
    const url = new URL(req.url, 'http://x')
    const path = String(url.searchParams.get('p') || '')
    if (!PATH_RE.test(path)) return send(res, 400, { error: 'Bad image path' })
    const r = await fetch(objectUrl(path), { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } })
    if (!r.ok) return send(res, r.status === 400 || r.status === 404 ? 404 : 502, { error: 'Image not found' })
    const buf = Buffer.from(await r.arrayBuffer())
    res.statusCode = 200
    res.setHeader('Content-Type', r.headers.get('content-type') || 'application/octet-stream')
    // each file name is unique and never changes, so the browser can keep it
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable')
    return res.end(buf)
  }

  if (req.method === 'POST') {
    const body = await readJson(req)
    const type = String(body.type || '').toLowerCase()
    const ext = TYPES[type]
    if (!ext) return send(res, 400, { error: 'Use a JPG, PNG, WebP or GIF image' })
    let buf
    try { buf = Buffer.from(String(body.data || ''), 'base64') } catch { buf = null }
    if (!buf || !buf.length) return send(res, 400, { error: 'No image received' })
    if (buf.length > MAX_BYTES) return send(res, 413, { error: 'That image is too big' })
    const path = `notes/${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}.${ext}`
    const r = await fetch(objectUrl(path), {
      method: 'POST',
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': type, 'x-upsert': 'false' },
      body: buf,
    })
    if (!r.ok) {
      const t = await r.text().catch(() => '')
      return send(res, 502, { error: 'Upload failed', detail: t.slice(0, 200) })
    }
    return send(res, 200, { path })
  }

  return send(res, 405, { error: 'Method not allowed' })
}
