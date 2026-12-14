import { InvalidRequestError } from '@atproto/xrpc-server'
import { QueryParams } from '../lexicon/types/app/bsky/feed/getFeedSkeleton'
import { AppContext } from '../config'

export const shortname = 'acrostic-feed'

type Position = { indexedAt: string; uri?: string }

function decodeCursor(cursor: string): Position {
  try {
    // An existing client may still have a pre-recovery timestamp-only cursor.
    if (/^-?\d{1,15}$/.test(cursor)) {
      return { indexedAt: new Date(Number(cursor)).toISOString() }
    }
    if (cursor.length > 720 || !/^v1\.[A-Za-z0-9_-]+$/.test(cursor)) throw 0
    const payload = cursor.slice(3)
    const bytes = Buffer.from(payload, 'base64url')
    if (bytes.toString('base64url') !== payload) throw 0
    const pair = JSON.parse(bytes.toString('utf8'))
    if (!Array.isArray(pair) || pair.length !== 2) throw 0
    const [indexedAt, uri] = pair
    if (typeof indexedAt !== 'string' || new Date(indexedAt).toISOString() !== indexedAt ||
        typeof uri !== 'string' || !/^at:\/\/did:[^/]+\/app\.bsky\.feed\.post\/[A-Za-z0-9._~:-]+$/.test(uri)) throw 0
    return { indexedAt, uri }
  } catch {
    throw new InvalidRequestError('Invalid cursor', 'InvalidCursor')
  }
}

export const handler = async (ctx: AppContext, params: QueryParams) => {
  const limit = params.limit ?? 50
  let builder = ctx.db
    .selectFrom('post')
    .select(['post.uri', 'post.indexedAt'])
    .orderBy('indexedAt', 'desc')
    .orderBy('uri', 'desc')
    .limit(limit + 1)

  if (params.cursor !== undefined) {
    const { indexedAt, uri } = decodeCursor(params.cursor)
    builder = builder.where(({ and, or, eb }) => or([
      eb('post.indexedAt', '<', indexedAt),
      ...(uri ? [and([eb('post.indexedAt', '=', indexedAt), eb('post.uri', '<', uri)])] : []),
    ]))
  }

  const rows = await builder.execute()
  const page = rows.slice(0, limit)
  const last = page.at(-1)

  return {
    cursor: rows.length > limit && last
      ? 'v1.' + Buffer.from(JSON.stringify([last.indexedAt, last.uri])).toString('base64url')
      : undefined,
    feed: page.map((row) => ({ post: row.uri })),
  }
}
