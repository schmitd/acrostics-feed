import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import nspell from 'nspell'
import en from 'dictionary-en'
import { initials } from '../src/initials.mjs'
import { BASE, COLLECTION, FRAME_CAP, HYDRATE, INTERVAL, MAX_AGE, MAX_RESULTS,
  collect, isCandidate, makeWindow, parsePage, renderPage, validateRows } from './core.mjs'

const words = new Set(JSON.parse(await readFile(new URL('words.generated.json',import.meta.url))).words.split('\n'))
const now = Date.parse('2026-11-04T17:31:00Z')
const time = new Date(now).toISOString()
const did = 'did:plc:' + 'b'.repeat(24)
const uri = 'at://' + did + '/app.bsky.feed.generator/acrostic-feed'
const post = 'at://' + did + '/' + COLLECTION + '/'
const text = 'Winter\r\nIce\n\nNever\rDisappears'
const cid = 'bafyrei' + 'c'.repeat(52)
const envelope = payload => JSON.stringify({$type:'message',payload})
const commit = (seq,fields={}) => envelope({$type:BASE+'#commit',did,seq,time,operation:'create',
  cid,collection:COLLECTION,rkey:'item'+seq,record:{$type:COLLECTION,text},...fields})

test('classification agrees with dictionary and needs no search term or hashtag', () => {
  const dict = nspell(Buffer.from(en.aff), Buffer.from(en.dic))
  const sorted = Object.keys(dict.data).filter(w => /^[a-z]{4,}$/.test(w) && dict.correct(w)).sort()
  assert.deepEqual([...words], sorted)
  assert.equal(initials(text),'wind')
  assert.ok(isCandidate(text,words))
  assert.ok(isCandidate('bread'.split('').join('\n'),words))
  for (const s of ['only one line','Tin\nIcy\nNeat','🌀\nIce\nNice\nDay','x\nx\nz\ny',null]) {
    assert.equal(isCandidate(s,words),false)
  }
})

test('in-window replay, edit, deletion, account and sync markers cannot leave stale matches', () => {
  const w = makeWindow([],words,now)
  w.accept(commit(10))
  w.accept(commit(10))
  w.accept(commit(9))
  assert.deepEqual(w.results(), [{uri:post+'item10',cid,time:now,seq:10}])
  w.accept(commit(11,{operation:'update',rkey:'item10',record:{$type:COLLECTION,text:'ordinary'}}))
  assert.deepEqual(w.results(),[])
  w.accept(commit(12))
  w.accept(commit(13,{operation:'delete',rkey:'item12'}))
  assert.deepEqual(w.results(),[])
  w.accept(commit(14))
  w.accept(envelope({$type:BASE+'#account',did,seq:15,account:{active:true}}))
  assert.equal(w.results().length,1)
  w.accept(envelope({$type:BASE+'#account',did,seq:16,account:{active:false}}))
  assert.deepEqual(w.results(),[])
  w.accept(commit(17))
  w.accept(envelope({$type:BASE+'#sync',did,seq:18}))
  assert.deepEqual(w.results(),[])
  w.accept(commit(19,{time:new Date(now-MAX_AGE).toISOString()}))
  assert.deepEqual(w.results(),[])
  w.accept(commit(20,{time:new Date(now+70000).toISOString()}))
  assert.deepEqual(w.results(),[])
  assert.throws(()=>w.accept(envelope({did,seq:22,$type:BASE+'#unknown'})))
  assert.throws(()=>w.accept('not a frame'))
})

test('memory, retention and pagination are bounded, stable and independent of timestamps', async () => {
  const w = makeWindow([],words,now)
  for (let i=1;i<=FRAME_CAP;i++) w.accept(commit(i))
  assert.throws(()=>w.accept(commit(FRAME_CAP+1)))
  const rows = w.results()
  assert.equal(rows.length,MAX_RESULTS)
  assert.equal(rows[0].seq,FRAME_CAP)
  assert.equal(rows.at(-1).seq,FRAME_CAP-MAX_RESULTS+1)
  const requested = []
  const valid = await validateRows(rows,words,now, async (url,init)=>{
    assert.equal(init.redirect,'manual')
    assert.equal(url.origin+url.pathname,HYDRATE)
    const uris = url.searchParams.getAll('uris')
    assert.ok(uris.length<=25)
    requested.push(...uris)
    return Response.json({posts:uris.reverse().map(uri=>({uri,cid,record:{$type:COLLECTION,text}}))})
  })
  assert.equal(requested.length,MAX_RESULTS)
  const pages = []
  const params = new URLSearchParams({feed:uri,limit:'17'})
  for (;;) {
    const page = renderPage(valid,parsePage(params,uri),now)
    pages.push(...page.feed.map(item=>item.post))
    if (!page.cursor) break
    params.set('cursor',page.cursor)
  }
  assert.deepEqual(pages,rows.map(r=>r.uri))
  assert.deepEqual(renderPage(valid,{limit:50,before:Infinity},now+MAX_AGE),{feed:[]})
  assert.equal(parsePage(new URLSearchParams({feed:uri,cursor:'js2.9182736455463728'}),uri).error,'InvalidCursor')
  assert.equal(parsePage(new URLSearchParams({feed:uri,limit:'1e2'}),uri).error,'InvalidRequest')
  assert.equal(parsePage(new URLSearchParams({feed:uri.replace('acrostic-feed','constructor')}),uri).error,'UnsupportedAlgorithm')
})

test('AppView lag, edits, missing posts and outages never falsely qualify a post', async () => {
  const w = makeWindow([],words,now)
  w.accept(commit(1))
  const read = (data, rows=w.results(),at=now)=>validateRows(rows,words,at,async()=>Response.json({posts:data}))
  const pending = await read([])
  assert.deepEqual(renderPage(pending,{limit:1,before:Infinity},now),{feed:[]})
  assert.deepEqual(await read([],pending,now+INTERVAL),[])
  const candidate = {uri:post+'item1',cid,record:{$type:COLLECTION,text}}
  const good = await read([candidate],pending,now+INTERVAL)
  assert.equal(good[0].verified,true)
  assert.deepEqual(await read([{...candidate,cid:'different'}],good),[])
  assert.deepEqual(await read([{...candidate,record:{$type:COLLECTION,text:'ordinary'}}],good),[])
  assert.deepEqual(await read([],good),[])
  await assert.rejects(validateRows(good,words,now,async()=>new Response(null,{status:302})))
  await assert.rejects(validateRows(good,words,now,async()=>Response.json({oops:true})))
  await assert.rejects(collect(w,async()=>({status:400})))
})

test('a malformed handshake or frame fails closed and the socket is closed',async () => {
  const w = makeWindow([],words,now)
  let closed = false
  const mock = new EventTarget()
  mock.close = () => { closed=true }
  mock.accept = () => mock.dispatchEvent(new MessageEvent('message',{data:'malformed'}))
  await assert.rejects(collect(w,async()=>({webSocket:mock})))
  assert.equal(closed,true)
})
