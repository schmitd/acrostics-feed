# Acrostic Posts

> **W**e left the door ajar
>
> **I**n came the leaves
>
> **N**ext, the rain
>
> **D**own fell the light

Read down the left edge: **WIND**. This [Bluesky feed generator](https://atproto.com/guides/custom-feed-tutorial)
finds public posts whose first letters spell a word. No special tag or account
registration. The best surprises are the ones the writer never meant to hide.

The detector trims each line, skips blank lines and requires an A–Z initial on
every remaining line. Four or more initials must form an English dictionary
word. Punctuation, digits and emoji are not treated as letters. This detects
a pattern, not whether the author intended to write a poem.

## Choose the indexer

* **[Cloudflare sampler](cloudflare/)** — up to 720 Jetstream events every two
  minutes, roughly **1–3%** of the filtered stream at trial traffic rates.
  This is a small, uneven sample. It will miss most matching posts, sometimes
  returning nothing. It rechecks each match against Bluesky, serves up to 200
  recent references and drops results after 48 hours.
* **[Continuous relay](src/subscription.ts)** — Node with a persistent SQLite
  volume follows the binary public relay. Use this on an always-on server if
  coverage matters more than minimizing compute. It is not a historical archive:
  disconnections outside the relay replay window can still lose posts.

Both serve the same public, non-personalized XRPC feed. Only the publisher's
public DID and the service hostname are needed at runtime. A successful local
test or a healthy server is **not** a Bluesky launch. See
[deployment, verification and recovery](RECOVER.md) before pointing an existing
feed at either host. Do not reuse a cursor between indexers.

## Try it locally

From a checkout, use Node 22.12+ or 24. No Bluesky credentials are needed.

```sh
cd cloudflare
npm ci --ignore-scripts
npm test
# Optional: one live public window. Prints counts only, not post text.
npm run probe
```

For the Node alternative and the record preflight tests, run from the repository
root with Bun 1.3.8 for tooling and Node for the runtime:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run build
bun run test
```

The [MIT-licensed](LICENSE) starting point is Bluesky’s feed generator.
The Worker builds its vocabulary from dictionary-en and nspell, and exposes
the dictionary’s attribution at `/dictionary-license`.
