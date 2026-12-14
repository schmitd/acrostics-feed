import { DurableObject } from 'cloudflare:workers'
import dictionary from './words.generated.json'
import { collect, INTERVAL, KEY, makeWindow, MAX_AGE, parsePage, renderPage, validateRows } from './core.mjs'
import { SAMPLE_NOTICE, RULE, EXAMPLE } from '../src/coverage.mjs'

// Building a 77k-entry Set on every cold public reader is unnecessary.
// Only the sampler needs it, in the longer-lived Durable Object.
let words
const validConfig = env => /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(env.FEEDGEN_HOSTNAME ?? '') &&
  /^did:plc:[a-z2-7]{24}$/.test(env.FEEDGEN_PUBLISHER_DID ?? '')
const instance = env => env.INDEX.getByName(KEY)
const unavailable = () => Response.json({ error: 'FeedUnavailable' }, {status: 503, headers: {'Retry-After':'90'}})
const feed = env => 'at://' + env.FEEDGEN_PUBLISHER_DID + '/app.bsky.feed.generator/acrostic-feed'

export class Acrostics extends DurableObject {
  async poll() {
    // Reserve the slot before any network I/O. A retried Cron or concurrent
    // invocation must not start another connection in the same two minutes.
    const now = Date.now()
    const slot = Math.floor(now / INTERVAL)
    const previous = await this.ctx.storage.transaction(async tx => {
      if ((await tx.get('slot')) >= slot) return null
      await tx.put('slot', slot)
      return await tx.get(KEY) ?? { rows: [] }
    })
    if (!previous) return { skipped: true }
    words ??= new Set(dictionary.words.split('\n'))
    const sample = makeWindow(previous.rows, words, now)
    const metrics = await collect(sample)
    if (!metrics.posts) throw new Error('No post traffic from Jetstream')
    const sampledAt = Date.now()
    const rows = await validateRows(sample.results(), words, sampledAt)
    const state = { ...metrics, sampledAt, rows }
    // A slow or aborted window must never overwrite a later sample.
    await this.ctx.storage.transaction(async tx => {
      if ((await tx.get('slot')) === slot) await tx.put(KEY, state)
    })
    return { ...metrics, indexed: rows.filter(row => row.verified).length }
  }

  async fetch(request) {
    const state = await this.ctx.storage.get(KEY)
    const now = Date.now()
    const age = state ? now - state.sampledAt : null
    const fresh = age !== null && age >= 0 && age < 4 * INTERVAL
    const url = new URL(request.url)
    if (url.pathname === '/health') {
      const indexed = state?.rows.filter(row => row.verified && now - row.time < MAX_AGE).length ?? 0
      return Response.json({ mode:'sample', notice:SAMPLE_NOTICE, streamFresh:fresh, ageMs:age, frames:state?.frames ?? 0,
        posts:state?.posts ?? 0, indexed }, { status:fresh ? 200 : 503, headers:{'Cache-Control':'no-store'} })
    }
    if (!fresh) return unavailable()
    const page = parsePage(url.searchParams, feed(this.env))
    if (page.error) return Response.json({error: page.error}, {status:400})
    const result = renderPage(state.rows, page, now)
    return Response.json(result, {headers:{'Cache-Control':'no-store'}})
  }
}

export default {
  // No public HTTP trigger, admin endpoint, private key or app password.
  async scheduled(_event, env) {
    if (!validConfig(env)) throw new Error('Set the publisher DID and exact hostname first')
    await instance(env).poll()
  },
  async fetch(request, env) {
    const url = new URL(request.url)
    if (request.method !== 'GET') return new Response(null, { status:405, headers:{Allow:'GET'} })
    if (!validConfig(env) || url.host !== env.FEEDGEN_HOSTNAME) return new Response(null, {status:404})
    const did = 'did:web:' + env.FEEDGEN_HOSTNAME
    switch (url.pathname) {
      case '/':
        return new Response(['Acrostic Posts', EXAMPLE, 'Read down the left edge: WIND.', RULE,
          SAMPLE_NOTICE, 'Up to 720 stream events every two minutes. Recent matches only.',
          'Vocabulary credits: /dictionary-license'].join('\n\n') + '\n', {
            headers:{'Content-Type':'text/plain; charset=utf-8','X-Content-Type-Options':'nosniff'}
          })
      case '/.well-known/did.json':
        return Response.json({ '@context':['https://www.w3.org/ns/did/v1'], id:did,
          service:[{id:'#bsky_fg',type:'BskyFeedGenerator',serviceEndpoint:'https://' + env.FEEDGEN_HOSTNAME}] })
      case '/xrpc/app.bsky.feed.describeFeedGenerator':
        return Response.json({ did, feeds:[{uri:feed(env)}] })
      case '/dictionary-license':
        return new Response(dictionary.license, {headers:{'Content-Type':'text/plain; charset=utf-8'}})
      case '/xrpc/app.bsky.feed.getFeedSkeleton': {
        const page = parsePage(url.searchParams, feed(env))
        if (page.error) return Response.json({error: page.error}, {status:400})
        // Do not send caller cookies, access tokens, or arbitrary headers into the index.
        return instance(env).fetch(url.toString())
      }
      case '/health':
        return instance(env).fetch(url.origin + '/health')
      default:
        return new Response(null, {status:404})
    }
  },
}
