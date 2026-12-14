import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BASE, COLLECTION, FRAME_CAP, HYDRATE, STREAM } from './core.mjs'
import { SAMPLE_NOTICE, EXAMPLE } from '../src/coverage.mjs'

const { Miniflare, Response, WebSocketPair, convertV4MiniflareOptions } = await import(process.env.MINIFLARE_MODULE || 'miniflare')
const script = await readFile(new URL('../dist-tests/worker/worker.js', import.meta.url), 'utf8')
const author = 'did:plc:' + 'b'.repeat(24)
const owner = 'did:plc:' + 'a'.repeat(24)
const uri = 'at://' + owner + '/app.bsky.feed.generator/acrostic-feed'
const host = 'acrostic.example.org'
const did = 'did:web:' + host
const origin = 'https://' + host
const link = origin + '/xrpc/app.bsky.feed.getFeedSkeleton?feed=' + encodeURIComponent(uri)
const match = { $type:COLLECTION, text:'With\nIvy\nNear\nDoors' }
const cid = 'bafyreid' + 'a'.repeat(52)
const post = 'at://' + author + '/' + COLLECTION + '/'
const statuses = async res => ({ status:res.status, body:await res.json() })

test('workerd: only Cron can ingest, exact XRPC service, survives storage restart and filters edits', { timeout:45000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(),'acrostics-workerd-'))
  let connects = 0, lookups = 0
  const mfConfig = {
    cf:false, modules:true, script, compatibilityDate:'2026-10-01',
    bindings: {FEEDGEN_PUBLISHER_DID:owner,FEEDGEN_HOSTNAME:host},
    durableObjects: {INDEX:{className:'Acrostics',useSQLite:true}},
    ...(convertV4MiniflareOptions ? { resourcePersistencePath:directory } : { durableObjectsPersist:directory }),
    async outboundService(req) {
      assert.equal(req.headers.get('authorization'), null)
      assert.equal(req.headers.get('cookie'), null)
      if (req.url === STREAM) {
        assert.equal(req.headers.get('upgrade'), 'websocket')
        assert.equal(req.headers.get('sec-websocket-protocol'),'xrpc.v1.json')
        connects++
        const {0:client,1:server} = new WebSocketPair()
        server.accept()
        const time = new Date().toISOString()
        const send = payload => server.send(JSON.stringify({ $type:'message', payload }))
        for (let i = 1; i <= FRAME_CAP; i++) {
          send(i <= 5 ? { $type:BASE+'#commit', collection:COLLECTION, operation:'create', did:author, seq:i, rkey:'r'+i, time, cid, record:match }
            : { $type:BASE+'#identity', did:author, seq:i, time })
        }
        return new Response(null, {status:101,webSocket:client,headers:{'Sec-WebSocket-Protocol':'xrpc.v1.json'}})
      }
      assert.equal(req.url.split('?')[0], HYDRATE)
      lookups++
      const uris = new URL(req.url).searchParams.getAll('uris')
      const posts = uris.reverse().filter(u => u !== post+'r4').map(u=>({
        uri:u, cid:u === post+'r5' ? 'updated' : cid, record:match
      }))
      return Response.json({ posts })
    }
  }
  let mf = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(mfConfig) : mfConfig)
  t.after(async () => {
    await mf.dispose()
    await rm(directory,{recursive:true,force:true})
  })
  const get = (url, init) => mf.dispatchFetch(url, init)
  const about = await (await get(origin + '/')).text()
  assert.ok(about.includes(SAMPLE_NOTICE))
  assert.ok(about.includes(EXAMPLE))
  assert.equal((await get(origin+'/health')).status,503)
  assert.equal((await get(link)).status,503)
  assert.equal((await get('https://other.example.org/.well-known/did.json')).status,404)
  assert.equal((await get(origin+'/collect')).status,404)
  assert.equal((await get(link,{method:'POST'})).status,405)
  assert.equal((await get(link+'&limit=101')).status,400)
  assert.equal((await get(link+'&cursor=bad')).status,400)
  assert.equal((await get(link.replace('acrostic-feed','unknown'))).status,400)
  const doc = await (await get(origin+'/.well-known/did.json')).json()
  assert.equal(doc.id,did)
  assert.deepEqual(doc.service,[{id:'#bsky_fg',type:'BskyFeedGenerator',serviceEndpoint:origin}])
  assert.deepEqual(await (await get(origin+'/xrpc/app.bsky.feed.describeFeedGenerator')).json(), {did,feeds:[{uri}]})
  assert.equal(connects,0)
  const worker = await mf.getWorker()
  const responses = await Promise.all([worker.scheduled(),worker.scheduled()])
  assert.ok(responses.every(o => o.outcome === 'ok'),JSON.stringify(responses))
  assert.equal(connects,1)
  const health = await statuses(await get(origin+'/health'))
  assert.equal(health.status,200)
  assert.equal(health.body.indexed,3)
  assert.equal(health.body.frames,FRAME_CAP)
  assert.equal(health.body.posts,5)
  assert.equal(health.body.mode,'sample')
  assert.equal(health.body.notice,SAMPLE_NOTICE)
  assert.ok(!JSON.stringify(health).includes(author))
  const first = await statuses(await get(link+'&limit=2',{headers:{cookie:'test=redacted',authorization:'Bearer synthetic'}}))
  assert.deepEqual(first, {status:200,body:{feed:[{post:post+'r3'},{post:post+'r2'}],cursor:'js2.2'}})
  const next = await statuses(await get(link+'&cursor='+first.body.cursor))
  assert.deepEqual(next, {status:200,body:{feed:[{post:post+'r1'}]}})
  await mf.dispose()
  mf = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(mfConfig) : mfConfig)
  assert.deepEqual(await statuses(await get(link+'&limit=2')), first)
  assert.equal(connects,1)
  assert.equal(lookups,1)
})
