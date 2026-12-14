import {
  OutputSchema as RepoEvent,
  isCommit,
  isTombstone,
  isInfo,
} from './lexicon/types/com/atproto/sync/subscribeRepos'
import { FirehoseSubscriptionBase, getOpsByType } from './util/subscription'
import en from 'dictionary-en'
import nspell from 'nspell'
import { Post } from './db/schema'
import { initials } from './initials.mjs'

const spell = nspell(Buffer.from(en.aff), Buffer.from(en.dic))

export class FirehoseSubscription extends FirehoseSubscriptionBase {
  async handleEvent(evt: RepoEvent) {
    if (isInfo(evt) && evt.name === 'OutdatedCursor') {
      // The firehose has already skipped mutations; a stale index is worse
      // than rebuilding from available history.
      await this.db.deleteFrom('post').execute()
      return
    }
    if (isTombstone(evt) ||
        (evt.$type === 'com.atproto.sync.subscribeRepos#account' && evt.active === false) ||
        evt.$type === 'com.atproto.sync.subscribeRepos#sync') {
      if (typeof evt.did === 'string') await this.clearRepo(evt.did)
      return
    }
    if (!isCommit(evt)) return
    if (evt.tooBig) {
      // A commit without its record blocks cannot be classified. Clear this
      // repo's indexed candidates rather than serving known-stale entries.
      await this.clearRepo(evt.repo)
      return
    }

    const { posts } = await getOpsByType(evt)
    const indexedAt = new Date(evt.time).toISOString()
    const candidates = posts.creates.flatMap(({ record, uri, cid }): Post[] =>
      isAcrostic(record.text) ? [{ uri, cid, indexedAt }] : [],
    )
    if (posts.deletes.length === 0 && candidates.length === 0) return

    await this.db.transaction().execute(async (tx) => {
      if (posts.deletes.length) {
        await tx.deleteFrom('post')
          .where('uri', 'in', posts.deletes.map(({ uri }) => uri)).execute()
      }
      if (candidates.length) {
        await tx.insertInto('post').values(candidates)
          .onConflict((oc) => oc.column('uri').doNothing()).execute()
      }
    })
  }

  private async clearRepo(repo: string) {
    const prefix = `at://${repo}/`
    await this.db.deleteFrom('post').where('uri', '>=', prefix)
      .where('uri', '<', `at://${repo}0`).execute()
  }
}

export function isAcrostic(text: unknown): boolean {
  const word = initials(text)
  return !!word && spell.correct(word)
}
