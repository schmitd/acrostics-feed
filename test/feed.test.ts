import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cborEncode, cidForCbor } from '@atproto/common'
import { writeCar } from '@atproto/repo'
import { MessageFrame } from '@atproto/xrpc-server'
import { WebSocketServer } from 'ws'
import { buildPut, checkPosts, checkHydration, verifyMode } from '../src/retarget'
import { SAMPLE_NOTICE } from '../src/coverage.mjs'
import { FeedGenerator } from '../src/server'
import { createDb, migrateToLatest } from '../src/db'
import { FirehoseSubscription, isAcrostic } from '../src/subscription'
import type { OutputSchema, Commit } from '../src/lexicon/types/com/atproto/sync/subscribeRepos'

const publisher = 'did:plc:qpamdl43rvlv4q6c45x57abt'
const author = 'did:plc:syobmtvzb6jhrtxzhdzexhmh'
const hostname = 'my-feed.example'
const serviceDid = `did:web:${hostname}`
const atUri = `at://${publisher}/app.bsky.feed.generator/acrostic-feed`
const time = '2026-07-20T10:00:00.123Z'
type Page = { feed: {post: string}[]; cursor?: string }
const body = async <T>(response: Response): Promise<T> => await response.json() as T
const poem = 'When dawn arrives\r\nI look out\r\n\r\nNo bird has left\r\nDown comes the rain'
const postUri = (key: string) => `at://${author}/app.bsky.feed.post/${key}`
const relay = 'wss://relay.example'

function create(sqliteLocation = ':memory:', did = serviceDid) {
  return FeedGenerator.create({
    port: 0, listenhost: '127.0.0.1', hostname, sqliteLocation,
    subscriptionEndpoint: relay, serviceDid: did, publisherDid: publisher, subscriptionReconnectDelay: 100,
  })
}

async function fixture(seq: number, action: 'create' | 'update' | 'delete', key: string, text = poem): Promise<Commit> {
  const record = { $type: 'app.bsky.feed.post', text, createdAt: time }
  const cid = await cidForCbor(record)
  const chunks: Buffer[] = []
  for await (const chunk of writeCar(cid, async (writer) => {
    await writer.put({ cid, bytes: cborEncode(record) })
  })) chunks.push(Buffer.from(chunk))
  const blocks = Buffer.concat(chunks)
  return {
    $type: 'com.atproto.sync.subscribeRepos#commit', seq, repo: author, commit: cid,
    time, rev: '3laxtjm22wq2d', since: null, rebase: false, tooBig: false, blobs: [],
    blocks,
    ops: [{ path: 'app.bsky.feed.post/' + key, action, cid: action === 'delete' ? null : cid }],
  }
}

async function* events(...all: OutputSchema[]) {
  yield* all
}

test('classifier uses at least four nonblank lines and English initials', () => {
  assert.equal(isAcrostic(poem), true)
  assert.equal(isAcrostic('  Blue\r\nRain\r\nEarth\r\nA\r\nDawn'), true)
  assert.equal(isAcrostic('whale\nink\nnorth'), false)
  assert.equal(isAcrostic('x\nx\nz\ny'), false)
  assert.equal(isAcrostic('😀\nI\nN\nD'), false)
  assert.equal(isAcrostic(undefined), false)
})

test('existing native route hydrates a canonical skeleton and paginates same-millisecond rows', async (t) => {
  const app = create()
  const listener = await app.start({ subscribe: false })
  t.after(async () => {
    await new Promise<void>((resolve, reject) => listener.close((err) => err ? reject(err) : resolve()))
    await app.db.destroy()
  })
  const port = listener.address()
  assert.ok(port && typeof port !== 'string')
  const base = `http://127.0.0.1:${port.port}`
  const skeleton = (feed = atUri, cursor?: string) =>
    fetch(`${base}/xrpc/app.bsky.feed.getFeedSkeleton?` +
      new URLSearchParams({ feed, limit: '1', ...(cursor === undefined ? {} : { cursor }) }))

  assert.equal((await fetch(base + '/health')).status, 200)
  const did = await body<{id:string; service: unknown}>(await fetch(base + '/.well-known/did.json'))
  assert.equal(did.id, serviceDid)
  assert.deepEqual(did.service, [{id: '#bsky_fg', type: 'BskyFeedGenerator', serviceEndpoint: 'https://' + hostname}])
  const description = await (await fetch(base + '/xrpc/app.bsky.feed.describeFeedGenerator')).json()
  assert.deepEqual(description, { did: serviceDid, feeds: [{uri: atUri}] })
  assert.deepEqual(await (await skeleton()).json(), {feed: []})

  await app.firehose.consume(events(
    await fixture(1, 'create', 'aa'), await fixture(2, 'create', 'bb'),
    await fixture(3, 'create', 'cc'), await fixture(4, 'create', 'dd', 'ordinary post'),
  ))
  const page1 = await body<Page>(await skeleton())
  const page2 = await body<Page>(await skeleton(atUri, page1.cursor))
  const page3 = await body<Page>(await skeleton(atUri, page2.cursor))
  assert.deepEqual(page1.feed, [{post: postUri('cc')}])
  assert.deepEqual(page2.feed, [{post: postUri('bb')}])
  assert.deepEqual(page3, {feed: [{post: postUri('aa')}]})
  assert.deepEqual(await (await skeleton(atUri.replace('acrostic-feed','whats-acrostic'))).json(), page1)
  for (const invalid of ['not-a-date', 'v1.e30', '999999999999999999']) {
    const res = await skeleton(atUri, invalid)
    assert.equal(res.status, 400, invalid)
    assert.equal((await body<{error:string}>(res)).error, 'InvalidCursor', invalid)
  }
  // The XRPC parser drops an empty parameter; it is equivalent to no cursor.
  assert.deepEqual(await (await skeleton(atUri, '')).json(), page1)
  assert.equal((await skeleton(atUri, '999999999999999')).status, 200)
  for (const invalid of ['constructor', 'something-else']) {
    assert.equal((await skeleton(atUri.replace('acrostic-feed', invalid))).status, 400)
  }
  assert.equal((await skeleton(atUri.replace(publisher, author))).status, 400)

  await app.firehose.consume(events(await fixture(5, 'update', 'cc', 'no longer an acrostic')))
  assert.deepEqual((await body<Page>(await skeleton())).feed, [{post: postUri('bb')}])
  await app.firehose.consume(events(await fixture(6, 'update', 'dd'), await fixture(7, 'delete', 'bb')))
  assert.deepEqual((await body<Page>(await skeleton())).feed, [{post: postUri('dd')}])
  await app.firehose.consume(events(await fixture(3, 'create', 'cc')))
  assert.deepEqual((await body<Page>(await skeleton())).feed, [{post: postUri('dd')}])
})

test('persistent cursor is inserted on a clean database, advances only after application, and survives reopening', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'acrostic-test-'))
  t.after(async () => rm(directory, {recursive:true, force:true}))
  const path = join(directory, 'feed.db')
  let db = createDb(path)
  await migrateToLatest(db)
  const sub = new FirehoseSubscription(db, relay)
  assert.deepEqual(await sub.getCursor(), {})
  const invalid = { ...await fixture(12, 'create', 'broken'), blocks: new Uint8Array([0]) }
  await assert.rejects(sub.consume(events(await fixture(11, 'create', 'valid'), invalid)))
  assert.deepEqual(await sub.getCursor(), {cursor: 11})
  await db.destroy()
  db = createDb(path)
  const restarted = new FirehoseSubscription(db, relay)
  assert.deepEqual(await restarted.getCursor(), {cursor: 11})
  await restarted.consume(events(
    await fixture(11, 'create', 'valid'),
    await fixture(12, 'create', 'edited'),
    {$type:'com.atproto.sync.subscribeRepos#account', did: author, seq: 13, active: false, time}
  ))
  assert.deepEqual(await restarted.getCursor(), {cursor: 13})
  assert.deepEqual(await db.selectFrom('post').selectAll().execute(), [])
  await db.destroy()
})

test('binary relay message reaches the database through the real WebSocket Subscription decoder', { timeout: 5000 }, async (t) => {
  const wss = new WebSocketServer({host: '127.0.0.1', port: 0})
  await once(wss, 'listening')
  const address = wss.address()
  assert.ok(typeof address !== 'string' && address)
  const db = createDb(':memory:')
  await migrateToLatest(db)
  const sub = new FirehoseSubscription(db, `ws://127.0.0.1:${address.port}`)
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate()
    await new Promise<void>((resolve, reject) => wss.close((err) => err ? reject(err) : resolve()))
    await db.destroy()
  })
  const wire = await fixture(77, 'create', 'wire')
  wss.on('connection', (socket) => socket.send(new MessageFrame(wire, {type:'#commit'}).toBytes()))
  async function* one() {
    for await (const event of sub.sub) {
      yield event
      break
    }
  }
  await sub.consume(one())
  assert.deepEqual(await sub.getCursor(), {cursor: 77})
  assert.equal((await db.selectFrom('post').selectAll().executeTakeFirst())?.uri, postUri('wire'))
})

test('cutover only retargets the expected existing record, preserving metadata and the rkey', () => {
  const row = {
    uri: atUri, cid: 'old-cid', value: {
      $type: 'app.bsky.feed.generator', displayName: 'Example', createdAt: time,
      description: 'keep me', did: 'did:web:old.example', avatar: { ref: 'preserve' },
    },
  }
  const next = buildPut(row, publisher, serviceDid, 'old-cid', 'relay')
  assert.equal(next.swapRecord, 'old-cid')
  assert.equal(next.repo, publisher)
  assert.equal(next.rkey, 'acrostic-feed')
  assert.deepEqual(next.record, { ...row.value, did: serviceDid })
  assert.throws(() => buildPut(row, publisher, serviceDid, 'not-the-cid', 'relay'), /changed\/missing/)
  assert.throws(() => buildPut({...row, uri: postUri('wrong')}, publisher, serviceDid, 'old-cid', 'relay'), /changed\/missing/)
  const sampled = buildPut(row, publisher, serviceDid, 'old-cid', 'sample')
  assert.deepEqual(sampled.record, { ...next.record, description:'keep me\n\n' + SAMPLE_NOTICE })
  assert.deepEqual(buildPut({ ...row, value:sampled.record }, publisher, serviceDid, 'old-cid', 'sample'), sampled)
  assert.throws(() => buildPut({ ...row, value:sampled.record }, publisher, serviceDid, 'old-cid', 'relay'),
    /sampling notice/)
  assert.throws(() => buildPut({ ...row, value:{...row.value,description:'x'.repeat(299)} },
    publisher, serviceDid, 'old-cid', 'sample'), /description limit/)
})

test('cutover to a sample requires honest metadata, explicit choice and complete hydration', () => {
  const health = {mode:'sample',streamFresh:true,snapshotFresh:true,lastFailureStage:null,indexed:2,notice:SAMPLE_NOTICE}
  assert.equal(verifyMode({mode:'relay',ok:true}, false),'relay')
  assert.equal(verifyMode(health, true),'sample')
  assert.throws(() => verifyMode(health, false))
  assert.throws(() => verifyMode({...health,streamFresh:false}, true))
  assert.throws(() => verifyMode({...health,snapshotFresh:false}, true))
  assert.throws(() => verifyMode({...health,lastFailureStage:'post_lookup'}, true))
  assert.throws(() => verifyMode({...health,notice:undefined}, true))
  assert.throws(() => verifyMode({...health,indexed:0}, true))
  const one = {post:postUri('one')}
  const two = {post:postUri('two')}
  const refs = checkPosts({feed:[one,two]})
  for (const feed of [[], [one,one], [one,{}], [{post:'https://example.com/'}]]) {
    assert.throws(() => checkPosts({feed}))
  }
  const rows = refs.map(uri=>({uri,record:{$type:'app.bsky.feed.post',text:poem}}))
  assert.equal(checkHydration(refs, rows.reverse(), isAcrostic),2)
  assert.throws(() => checkHydration(refs, rows.slice(1), isAcrostic))
  rows[0].record.text = 'edited'
  assert.throws(() => checkHydration(refs, rows, isAcrostic))
})
