// An opt-in, bounded network check; never emits a post, account or body.
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { collect, makeWindow, renderPage, STREAM, validateRows } from './core.mjs'

const {values} = parseArgs({options:{live:{type:'boolean'}, cursor:{type:'string'}}})
if (!values.live || (values.cursor !== undefined && !/^[1-9][0-9]{1,15}$/.test(values.cursor))) {
  throw new Error('Use --live with an optional inclusive, recent Jetstream v2 --cursor')
}
const words = new Set(JSON.parse(await readFile(new URL('words.generated.json',import.meta.url))).words.split('\n'))
const window = makeWindow([], words, Date.now())
let firstSeq = null
const connect = async (url, {signal}) => {
  if (url !== STREAM) throw new Error('Unexpected hostname')
  const u = new URL(url)
  u.protocol = 'wss:'
  if (values.cursor) u.searchParams.set('cursor', values.cursor)
  const socket = new WebSocket(u, 'xrpc.v1.json')
  await new Promise((resolve,reject) => {
    const abort = () => { socket.close(); reject(new Error('Jetstream connection timed out')) }
    signal.addEventListener('abort',abort,{once:true})
    socket.addEventListener('open',()=>{signal.removeEventListener('abort',abort);resolve()},{once:true})
    socket.addEventListener('error',()=>reject(new Error('Jetstream connection failed')),{once:true})
  })
  socket.addEventListener('message',({data})=>{
    try { firstSeq = JSON.parse(data).payload.seq } catch { /* collect rejects the frame */ }
  },{once:true})
  // Worker's fetch upgrade returns a pending socket; Node's is already open.
  return {webSocket:{addEventListener:socket.addEventListener.bind(socket),close:socket.close.bind(socket),accept(){}}}
}
const metrics = await collect(window,connect)
const rows = await validateRows(window.results(),words,Date.now())
const page = renderPage(rows,{before:Infinity,limit:50},Date.now())
const resumed = values.cursor === undefined ? undefined : Number(values.cursor) === firstSeq
console.log(JSON.stringify({frames:metrics.frames,posts:metrics.posts,candidates:window.results().length,verified:page.feed.length,resumed}))
if (resumed === false || !metrics.posts) process.exitCode = 1
