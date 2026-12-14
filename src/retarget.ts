import { shortname } from './algos/whats-acrostic'
import { SAMPLE_NOTICE } from './coverage.mjs'

export const collection = 'app.bsky.feed.generator'
export type Body = Record<string, unknown>
export type ExistingRecord = { uri: string; cid: string; value: Body }

export type Mode = 'sample' | 'relay'

export function verifyMode(health: Body, acceptSample: boolean): Mode {
  if (health.mode === 'relay' && health.ok === true && !acceptSample) return 'relay'
  if (health.mode === 'sample' && health.streamFresh === true && health.snapshotFresh === true &&
      health.lastFailureStage === null && health.notice === SAMPLE_NOTICE &&
      typeof health.indexed === 'number' && health.indexed > 0 && acceptSample) return 'sample'
  throw new Error('Require healthy relay or explicitly accepted, fresh, non-empty sample with its public coverage notice')
}

export function checkPosts(skeleton: Body) {
  if (!Array.isArray(skeleton.feed) || !skeleton.feed.length || skeleton.feed.length > 5) {
    throw new Error('Expected 1 to 5 native post references')
  }
  const posts = skeleton.feed.map((row: unknown) => {
    if (!row || typeof row !== 'object' || !('post' in row) || typeof row.post !== 'string' ||
        !/^at:\/\/did:[a-z0-9]+:[A-Za-z0-9._:%-]+\/app\.bsky\.feed\.post\/[A-Za-z0-9._~:-]{1,512}$/.test(row.post)) {
      throw new Error('Unexpected skeleton entry')
    }
    return row.post
  })
  if (new Set(posts).size !== posts.length) throw new Error('Duplicate skeleton entry')
  return posts
}

export function checkHydration(posts: string[], hydrated: Body[], matches: (text: unknown) => boolean) {
  const found = new Map(hydrated.map(row => [row.uri, row.record]))
  for (const uri of posts) {
    const record = found.get(uri)
    if (!record || typeof record !== 'object' || !('$type' in record) ||
        record.$type !== 'app.bsky.feed.post' || !('text' in record) || !matches(record.text)) {
      throw new Error('A sampled post is missing, has changed, or is not an acrostic')
    }
  }
  return posts.length
}

export function buildPut(existing: ExistingRecord, publisherDid: string, newDid: string, expectedCid: string, mode: Mode) {
  const uri = `at://${publisherDid}/${collection}/${shortname}`
  if (existing.uri !== uri || !expectedCid || existing.cid !== expectedCid ||
      existing.value.$type !== collection || typeof existing.value.did !== 'string' ||
      typeof existing.value.displayName !== 'string' || typeof existing.value.createdAt !== 'string') {
    throw new Error('The expected existing feed record changed/missing; run preflight again')
  }
  const record: Body = { ...existing.value, did: newDid }
  if (mode === 'relay' && typeof record.description === 'string' && record.description.endsWith(SAMPLE_NOTICE)) {
    throw new Error('Review the sampling notice before switching to a continuous relay')
  }
  if (mode === 'sample') {
    const current = existing.value.description ?? ''
    if (typeof current !== 'string') throw new Error('Invalid description')
    // Append, do not replace: description facets are byte offsets into the original text.
    const description = current.endsWith(SAMPLE_NOTICE) ? current : [current, SAMPLE_NOTICE].filter(Boolean).join('\n\n')
    if ([...description].length > 300) throw new Error('Coverage notice would exceed description limit; revise explicitly')
    record.description = description
  }
  return { repo: publisherDid, collection, rkey: shortname, swapRecord: expectedCid, record }
}
