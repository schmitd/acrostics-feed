import { initials } from '../src/initials.mjs'

export const COLLECTION = 'app.bsky.feed.post'
export const BASE = 'network.bsky.jetstream.subscribeEvents'
export const STREAM = 'https://jetstream.us-east.bsky.network/xrpc/' + BASE + '?collections=' + COLLECTION
export const HYDRATE = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts'
export const FRAME_CAP = 720
export const INTERVAL = 120_000
export const MAX_AGE = 2 * 24 * 60 * 60 * 1000
export const MAX_RESULTS = 200
export const KEY = 'acrostic-window-v1'
const PREFIX = 'at://'
const didPattern = /^did:[a-z0-9]+:[A-Za-z0-9._:%-]+$/
const recordKey = /^[A-Za-z0-9._~:-]{1,512}$/

export function isCandidate(text, words) {
  const key = initials(text)
  return !!key && words.has(key)
}

// Only keep matches. Deletions and edits inside a window remove previous hits;
// changes between samples are handled by the next poll's exact CID revalidation.
export function makeWindow(previous, words, now) {
  const rows = new Map(previous.filter(row => now - row.time < MAX_AGE).map(row => [row.uri, row]))
  let high = -1
  let posts = 0
  let frames = 0
  const results = () => [...rows.values()].sort((a,b) => b.seq - a.seq).slice(0, MAX_RESULTS)
  return {
    results,
    metrics: () => ({ frames, posts, lastSeq: high }),
    accept(raw) {
      if (++frames > FRAME_CAP) throw new Error('Window exhausted')
      if (typeof raw !== 'string') throw new Error('Expected JSON text')
      const envelope = JSON.parse(raw)
      const e = envelope?.payload
      if (envelope?.$type !== 'message' || !Number.isSafeInteger(e?.seq) || e.seq < 0 ||
          typeof e.did !== 'string' || e.did.length > 256 || !didPattern.test(e.did)) {
        throw new Error('Unexpected Jetstream envelope')
      }
      if (e.seq <= high) return
      high = e.seq
      const prefix = PREFIX + e.did + '/'
      if (e.$type === BASE + '#sync' || e.$type === BASE + '#account') {
        if (e.$type === BASE + '#account' && e.account?.active === true) return
        for (const uri of rows.keys()) if (uri.startsWith(prefix)) rows.delete(uri)
        return
      }
      if (e.$type === BASE + '#identity') return
      if (e.$type !== BASE + '#commit' || e.collection !== COLLECTION) throw new Error('Unexpected record type')
      if (typeof e.rkey !== 'string' || !recordKey.test(e.rkey) || ['.', '..'].includes(e.rkey)) return
      const uri = prefix + COLLECTION + '/' + e.rkey
      // Keep 25 encoded URIs within AppView's request-line budget.
      if (encodeURIComponent(uri).length > 300) return
      const current = rows.get(uri)
      if (current && current.seq >= e.seq) return
      rows.delete(uri)
      if (e.operation === 'delete') return
      if (e.operation !== 'create' && e.operation !== 'update') throw new Error('Unknown mutation')
      posts++
      if (e.record?.$type !== COLLECTION || !isCandidate(e.record.text, words)) return
      const time = Date.parse(e.time)
      if (!Number.isFinite(time) || time > now + 60_000 || now - time >= MAX_AGE ||
          typeof e.cid !== 'string' || !/^b[a-z2-7]{20,100}$/.test(e.cid)) return
      rows.set(uri, { uri, cid: e.cid, time, seq: e.seq })
    },
  }
}

export function parsePage(params, uri) {
  if (params.get('feed') !== uri && params.get('feed') !== uri.replace(/\/acrostic-feed$/, '/whats-acrostic')) {
    return { error: 'UnsupportedAlgorithm' }
  }
  const rawLimit = params.get('limit') ?? '50'
  if (!/^(?:[1-9][0-9]?|100)$/.test(rawLimit)) return { error: 'InvalidRequest' }
  let before = Infinity
  const raw = params.get('cursor')
  if (raw) {
    if (!/^js2\.[1-9][0-9]{0,15}$/.test(raw) || !Number.isSafeInteger(before = Number(raw.slice(4)))) {
      return { error: 'InvalidCursor' }
    }
  }
  return { before, limit: Number(rawLimit) }
}

// Revalidate the bounded index on Cron, not on the viewer's request path.
// Persist no author profile, body or viewer information. AppView handles
// moderation when it renders the returned post URIs.
export async function validateRows(rows, words, now, request = fetch) {
  const verified = new Set()
  const queries = []
  for (let i = 0; i < rows.length; i += 25) queries.push(rows.slice(i, i + 25))
  async function check(batch) {
    const url = new URL(HYDRATE)
    for (const row of batch) url.searchParams.append('uris', row.uri)
    const res = await request(url, { redirect: 'manual', signal: AbortSignal.timeout(25000) })
    if (!res.ok) throw new Error('AppView unavailable')
    const result = await res.json()
    if (!Array.isArray(result.posts)) throw new Error('Unexpected AppView response')
    const index = new Map(result.posts.map(post => [post.uri, post]))
    for (const row of batch) {
      const post = index.get(row.uri)
      if (post?.cid === row.cid && post.record?.$type === COLLECTION &&
          isCandidate(post.record.text, words)) verified.add(row.uri)
    }
  }
  // Four concurrent requests max, eight batches for 200 candidates.
  for (let i = 0; i < queries.length; i += 4) await Promise.all(queries.slice(i, i + 4).map(check))
  // Give newly witnessed records one extra window to reach AppView. Do not
  // advertise those URIs until independently confirmed.
  return rows.flatMap(row => {
    if (verified.has(row.uri)) return [{ ...row, verified: true }]
    return !row.verified && now - row.time < INTERVAL ? [{ ...row, verified:false }] : []
  })
}

export function renderPage(rows, page, now) {
  const eligible = rows.filter(row => row.verified && row.seq < page.before && now - row.time < MAX_AGE)
  const items = eligible.slice(0, page.limit)
  const body = {feed: items.map(row => ({post:row.uri}))}
  if (eligible.length > page.limit) body.cursor = 'js2.' + items.at(-1).seq
  return body
}

export async function collect(window, connect = fetch) {
  const upgrade = await connect(STREAM, {headers:{Upgrade:'websocket','Sec-WebSocket-Protocol':'xrpc.v1.json'},
    redirect:'manual',signal:AbortSignal.timeout(25000)})
  const socket = upgrade.webSocket
  if (!socket) throw new Error('Jetstream refused connection')
  return new Promise((resolve, reject) => {
    let done = false
    const timer = setTimeout(() => finish(window.metrics().frames === 0), 15000)
    function finish(failed) {
      if (done) return
      done = true
      clearTimeout(timer)
      try { socket.close(1000, 'sample complete') } catch {}
      if (failed) reject(new Error('Jetstream sample failed'))
      else resolve(window.metrics())
    }
    socket.addEventListener('message', ({data}) => {
      if (done) return
      try {
        window.accept(data)
        if (window.metrics().frames >= FRAME_CAP) finish(false)
      } catch { finish(true) }
    })
    socket.addEventListener('close', () => finish(true))
    socket.addEventListener('error', () => finish(true))
    socket.accept()
  })
}
