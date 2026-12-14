import inquirer from 'inquirer'
import { parseArgs } from 'node:util'
import { shortname } from '../src/algos/whats-acrostic'
import { isAcrostic } from '../src/subscription'
import { buildPut, checkPosts, checkHydration, verifyMode, collection, type Body, type ExistingRecord } from '../src/retarget'

function origin(raw: string) {
  const url = new URL(raw)
  if (raw !== url.origin || url.protocol !== 'https:' || url.port ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(url.hostname)) {
    throw new Error('Use an exact HTTPS origin with a DNS hostname, no port or path')
  }
  return url
}

function objects(value: unknown): Body[] {
  return Array.isArray(value) ? value.filter((row): row is Body => isObject(row)) : []
}

function isObject(value: unknown): value is Body {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function json(url: URL, init: RequestInit = {}): Promise<Body> {
  const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10000) })
  if (!response.ok) throw new Error(`${url.hostname}${url.pathname} returned HTTP ${response.status}`)
  const body: unknown = await response.json()
  if (!isObject(body)) throw new Error(`Expected JSON object at ${url.pathname}`)
  return body
}

function xrpc(endpoint: URL, method: string, params: Record<string, string> = {}) {
  const url = new URL('/xrpc/' + method, endpoint)
  url.search = new URLSearchParams(params).toString()
  return url
}

function post(body: Body, token?: string): RequestInit {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: JSON.stringify(body),
  }
}


async function run() {
  const { values } = parseArgs({ options: {
    'publisher-did': {type:'string'}, 'pds-origin': {type:'string'}, 'new-origin': {type:'string'},
    'expect-cid': {type:'string'}, 'apply': {type:'boolean', default:false},
    'accept-sample': {type:'boolean', default:false},
  }})
  const publisherDid = values['publisher-did'] ?? ''
  if (!/^did:plc:[a-z2-7]{24}$/.test(publisherDid)) throw new Error('Provide the owner’s confirmed did:plc: identity')
  const pds = origin(values['pds-origin'] ?? '')
  const target = origin(values['new-origin'] ?? '')
  const newDid = 'did:web:' + target.hostname
  const uri = `at://${publisherDid}/${collection}/${shortname}`

  const owner = await json(new URL('https://plc.directory/' + publisherDid))
  if (owner.id !== publisherDid || !objects(owner.service).some((entry) =>
      entry.id === '#atproto_pds' && entry.type === 'AtprotoPersonalDataServer' && entry.serviceEndpoint === pds.origin)) {
    throw new Error('The specified PDS does not match the publisher’s current PLC identity')
  }
  const recordUrl = xrpc(pds, 'com.atproto.repo.getRecord', {repo: publisherDid, collection, rkey: shortname})
  const [didDoc, desc, skeleton, current, health] = await Promise.all([
    json(new URL('/.well-known/did.json', target)),
    json(xrpc(target, 'app.bsky.feed.describeFeedGenerator')),
    json(xrpc(target, 'app.bsky.feed.getFeedSkeleton', {feed: uri, limit: '5'})),
    json(recordUrl),
    json(new URL('/health', target)),
  ])
  if (didDoc.id !== newDid || !objects(didDoc.service).some((entry) =>
      entry.id === '#bsky_fg' && entry.type === 'BskyFeedGenerator' && entry.serviceEndpoint === target.origin)) {
    throw new Error('Target did.json does not advertise the target hostname and Bluesky Feed Generator service')
  }
  if (desc.did !== newDid || !objects(desc.feeds).some((entry) => entry.uri === uri)) {
    throw new Error('Target does not describe the existing record as a served feed')
  }
  const mode = verifyMode(health, values['accept-sample'])
  const posts = checkPosts(skeleton)
  const hydration = xrpc(new URL('https://public.api.bsky.app'), 'app.bsky.feed.getPosts')
  for (const postUri of posts) hydration.searchParams.append('uris', postUri)
  const hydrated = checkHydration(posts, objects((await json(hydration)).posts), isAcrostic)
  if (typeof current.uri !== 'string' || typeof current.cid !== 'string' || !isObject(current.value)) {
    throw new Error('The existing PDS feed record is missing or invalid')
  }
  const existing: ExistingRecord = { uri: current.uri, cid: current.cid, value: current.value }
  const expectedCid = values['expect-cid'] ?? ''
  const put = buildPut(existing, publisherDid, newDid, values.apply ? expectedCid : existing.cid, mode)
  console.log(JSON.stringify({ mode: values.apply ? 'apply' : 'dry-run', uri, prevDid: existing.value.did,
    newDid, expectedCid: existing.cid, coverage: mode, description: put.record.description,
    skeletonPosts: posts.length, hydratedPosts: hydrated }, null, 2))
  if (!values.apply || (existing.value.did === newDid && existing.value.description === put.record.description)) return

  if (!process.stdin.isTTY) throw new Error('Run from an interactive terminal with the owner’s existing app password')
  const { password } = await inquirer.prompt<{ password: string }>([
    {type:'password', name:'password', message:'Existing Bluesky app password:', mask:'*', required:true},
  ])
  const session = await json(xrpc(pds, 'com.atproto.server.createSession'), post({identifier: publisherDid, password}))
  if (session.did !== publisherDid || typeof session.accessJwt !== 'string') {
    throw new Error('Authenticated session did not match the required publisher')
  }

  const receipt = await json(xrpc(pds, 'com.atproto.repo.putRecord'), post(put, session.accessJwt))
  const updated = await json(recordUrl)
  if (receipt.uri !== uri || receipt.cid !== updated.cid || !isObject(updated.value) ||
      updated.value.did !== newDid || updated.value.description !== put.record.description) {
    throw new Error('Write may have succeeded, but PDS readback did not verify it. Do not retry blindly.')
  }
  console.log(`PDS readback verified ${uri} @ ${receipt.cid}; now verify AppView getFeed before announcing recovery.`)
}

run().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'Retarget failed')
  process.exitCode = 1
})
