import { Subscription } from '@atproto/xrpc-server'
import { cborToLexRecord, readCar } from '@atproto/repo'
import { ids, lexicons } from '../lexicon/lexicons'
import { Commit, OutputSchema as RepoEvent } from '../lexicon/types/com/atproto/sync/subscribeRepos'
import { Database } from '../db'

export abstract class FirehoseSubscriptionBase {
  public sub: Subscription<RepoEvent>

  constructor(public db: Database, public service: string) {
    this.sub = new Subscription({
      service,
      method: ids.ComAtprotoSyncSubscribeRepos,
      getParams: () => this.getCursor(),
      validate: (value: unknown) => {
        if (!value || typeof value !== 'object' || !('$type' in value)) return
        // The pinned SDK predates Sync 1.1's account and sync events. Only the
        // DID, active flag and sequence are used to invalidate indexed rows.
        if (value.$type === ids.ComAtprotoSyncSubscribeRepos + '#account' ||
            value.$type === ids.ComAtprotoSyncSubscribeRepos + '#sync') {
          if ('did' in value && typeof value.did === 'string' && /^did:[^/]+$/.test(value.did) &&
              'seq' in value && typeof value.seq === 'number' && Number.isSafeInteger(value.seq)) {
            return value as RepoEvent
          }
          return
        }
        try {
          return lexicons.assertValidXrpcMessage<RepoEvent>(ids.ComAtprotoSyncSubscribeRepos, value)
        } catch {
          // Don't log a frame or a decoder exception: it can contain post text.
        }
      },
    })
  }

  abstract handleEvent(evt: RepoEvent): Promise<void>

  async run(subscriptionReconnectDelay: number) {
    try {
      await this.consume(this.sub)
    } catch (err) {
      console.error('repo subscription stopped; reconnecting', err instanceof Error ? err.name : 'UnknownError')
    }
    setTimeout(() => { void this.run(subscriptionReconnectDelay) }, subscriptionReconnectDelay)
  }

  async consume(events: AsyncIterable<RepoEvent>) {
    let cursor = (await this.getCursor()).cursor
    let handled = 0
    for await (const evt of events) {
      if (typeof evt.seq === 'number' && cursor !== undefined && evt.seq <= cursor) continue
      await this.handleEvent(evt)
      if (typeof evt.seq === 'number') {
        cursor = evt.seq
        // On a crash we may replay at most 19 processed sequenced events.
        // Replays are idempotent and never advance past a failing event.
        if (handled++ % 20 === 0) await this.updateCursor(cursor)
      }
    }
    if (cursor !== undefined) await this.updateCursor(cursor)
  }

  async updateCursor(cursor: number) {
    await this.db
      .insertInto('sub_state')
      .values({ service: this.service, cursor })
      .onConflict((oc) => oc.column('service').doUpdateSet({ cursor })
        .where('sub_state.cursor', '<', cursor))
      .execute()
  }

  async getCursor(): Promise<{ cursor?: number }> {
    const res = await this.db
      .selectFrom('sub_state')
      .selectAll()
      .where('service', '=', this.service)
      .executeTakeFirst()
    return res ? { cursor: res.cursor } : {}
  }
}

export const getOpsByType = async (evt: Commit) => {
  const postOps = evt.ops.filter((op) => /^app\.bsky\.feed\.post\/[A-Za-z0-9._~:-]+$/.test(op.path))
  // The relay carries all repositories; avoid decoding unrelated CARs.
  const car = postOps.some((op) => op.action === 'create' || op.action === 'update')
    ? await readCar(evt.blocks)
    : undefined
  const posts = {
    creates: [] as Array<{ uri: string; cid: string; record: { text: unknown } }>,
    deletes: [] as Array<{ uri: string }>,
  }

  for (const op of postOps) {
    const uri = `at://${evt.repo}/${op.path}`
    if (op.action === 'delete' || op.action === 'update') posts.deletes.push({ uri })
    if ((op.action !== 'create' && op.action !== 'update') || !op.cid) continue
    const bytes = car?.blocks.get(op.cid)
    if (!bytes) continue
    const record = cborToLexRecord(bytes)
    if (record.$type === ids.AppBskyFeedPost) {
      posts.creates.push({ uri, cid: op.cid.toString(), record: { text: record.text } })
    }
  }
  return { posts }
}
