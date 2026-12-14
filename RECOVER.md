# Restore an existing Acrostic Posts feed

Stage a new host **before** changing the feed. The feed lives at
`at://<publisher-did>/app.bsky.feed.generator/acrostic-feed`, not at the
service host. A record can still exist even when its service cannot be
resolved. Preserve the publisher DID and record key. The original starter
publish and delete commands are not recovery commands.

## A. Cloudflare: small public sample

This is **not** continuous coverage. One two-minute slot captures at most
720 [Jetstream v2](https://bsky.network/docs/jetstream/) messages, not
necessarily 720 post creations. At observed rates of about 214–549 filtered
frames/second, that corresponds to about 1–3% of the stream. These are
short, nonrandom bursts, **not** a measurement of daily or demographic
coverage. Some windows have no matches. There is no promise an individual
post will appear. The service root, health response and proposed native
description all disclose sampling.

From the repository root, first prepare and check the deployable artifact.
Use a throwaway directory for build tools, not a global install:

```sh
cd cloudflare
npm ci --ignore-scripts
npm test
npm install --prefix ../dist-tests/tools --no-save --no-audit --no-fund \
  wrangler@4.168.0 miniflare@5.20261123.1-beta
W=../dist-tests/tools/node_modules/.bin/wrangler
"$W" deploy --dry-run --outdir ../dist-tests/worker \
  --var FEEDGEN_PUBLISHER_DID:did:plc:aaaaaaaaaaaaaaaaaaaaaaaa \
  --var FEEDGEN_HOSTNAME:acrostic.example.org
MINIFLARE_MODULE="$PWD/../dist-tests/tools/node_modules/miniflare/dist/src/index.js" \
  node --test workerd.test.mjs
"$W" check startup --outfile ../dist-tests/startup.cpuprofile
```

The workerd test runs the built Worker against a local SQLite Durable
Object and synthetic WebSocket and AppView responses. It exercises the
Cron trigger, a concurrent trigger, two pages and a persistence restart.
The separate optional `npm run probe` checks a live public WebSocket and
AppView when there is a match; no credentials, history purchases or text
logs are needed. Local timings are not Cloudflare metering.

### Stage on the intended account

Use a dedicated, unoccupied `acrostics-feed` Worker name with its exact
`acrostics-feed.<account-subdomain>.workers.dev` hostname. Check plan, existing
usage and account before any deployment. Only start the automatic sampler
after approving this scope. A first deployment creates one SQLite-backed
Durable Object namespace and a Cron trigger. It does not update Bluesky.

* **Existing authorized CLI:** In `cloudflare/`, confirm account using
  `"$W" whoami`. Set the account ID explicitly when several accounts are
  available. Set the two public values below to the confirmed owner DID and
  DNS hostname. Do not paste tokens into the command, code, or build logs.
* **[Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/):**
  Use only the approved repository and exact reviewed branch as production
  source for this new Worker. Set project name `acrostics-feed`, project root
  `cloudflare`, Node 24, build command `npm test`, and deploy command below.
  Disable preview builds. Use only a specifically authorized build token;
  by default Cloudflare can generate a new one. Do not expand GitHub app
  access beyond the repository. Future pushes to this branch can deploy
  automatically. The two public values are build variables passed through
  Wrangler to the runtime, not account credentials.

```sh
# CLI only; set the non-secret account ID in the trusted local shell.
CLOUDFLARE_ACCOUNT_ID="$ACCOUNT_ID" "$W" deploy \
  --var "FEEDGEN_PUBLISHER_DID:$PUBLISHER_DID" --var "FEEDGEN_HOSTNAME:$HOSTNAME_ONLY"

# Alternative single-line Workers Builds deploy command:
npx --yes wrangler@4.168.0 deploy --var "FEEDGEN_PUBLISHER_DID:$PUBLISHER_DID" --var "FEEDGEN_HOSTNAME:$HOSTNAME_ONLY"
```

### Operating envelope

* At most 720 polls/day and 518,400 processed frames/day. The approximate
  [20:1 incoming WebSocket billing ratio](https://developers.cloudflare.com/durable-objects/platform/pricing/)
  gives 25,920 request equivalents before handshakes, RPC, viewers and any
  in-flight frames received during close. Do not treat that ratio as a CPU or
  wire limit. The Free allowance is shared: 100,000 DO requests and 13,000
  GB-s/day. Even one continuously active 128 MiB Object uses 10,800 GB-s/day;
  the sampler normally closes its socket within 15 seconds of connection.
  Worker requests have a separate 100,000/day Free limit. Confirm live
  counters at staging. Exhaustion can stop service, not expand the Free plan.
* The [10 ms Free Worker](https://developers.cloudflare.com/workers/platform/limits/)
  just dispatches Cron and reads. Network reading, matching and hydration
  occur in the [Durable Object](https://developers.cloudflare.com/durable-objects/platform/limits/),
  which has a default 30 s CPU budget per invocation or incoming message.
  One logical slot write and one snapshot write per successful poll. SQLite
  key-value accounting, indexes and traffic can affect actual usage. Check
  the dashboard, especially before scaling; no D1 or paid replay API is used.
* Each poll revalidates all candidate URIs, CIDs and initials with public
  AppView. The small snapshot stores identifiers, timestamps, verification
  flags and counters only. No post bodies or viewer credentials. Edits and
  removals between samples may remain until revalidation. Expired rows
  cannot be served and are pruned on successful polls.
* HTTP `/health` returns 503 before the first successful poll or after
  eight minutes without a fresh snapshot. A 200 with `indexed: 0` means
  the stream is alive, **not** that the feed is ready. Check successive
  timestamps, some genuinely new hydrated references, metrics, and the public
  host over valid HTTPS before any change to the native record. If costs or
  errors grow unexpectedly, pause only this Worker's Cron trigger and
  investigate. Do not silently promote to Paid.

## B. Continuous Node relay (alternative)

Use an already provisioned and authorized always-on host with persistent
storage. From the project root set public `FEEDGEN_PUBLISHER_DID` and
`FEEDGEN_HOSTNAME`, then use `docker compose -f compose.recovery.yaml up -d --build`.
Terminate TLS at the verified hostname, proxying to `127.0.0.1:3812`. Keep
the volume; it contains the feed index and relay-specific cursor. Monitor
disk, CPU, memory and relay gaps. Unlike the sampler, the relay index is not
time-bounded. Its health endpoint reports process liveness only. Check for
new hydrated post URIs before retargeting. Do not disable TLS checks or reuse
an unverified old IP address.

## C. Retarget the existing record, not a new one

From the project root with its Bun dependencies installed, first run the
**read-only** preflight with the independently confirmed publisher DID and
PDS HTTPS origin. Use a bare hostname for `HOSTNAME_ONLY`, not a URL. For
the continuous relay omit `--accept-sample`; the sampler requires that flag
and appends its disclosure to the current description. Review that text first.

```sh
bun run recover:feed --publisher-did "$PUBLISHER_DID" --pds-origin "$PDS_ORIGIN" \
  --new-origin "https://$HOSTNAME_ONLY" --accept-sample
```

The preflight compares PLC resolution, DID document, descriptor, health,
skeleton, every returned reference’s current initials and the original PDS
record. Require a fresh nonempty candidate and check that the exact native
description is approved. A sampled feed cannot silently be switched to a
continuous service without separately reviewing its description.

Only with cutover approval, rerun the same command with `--apply --expect-cid`
and the exact current CID printed by the preflight, in a trusted interactive
terminal. The masked prompt accepts an existing app password. Never store it
on the Worker or in Git. The script verifies the signed-in DID and guards
the write with `swapRecord`. It preserves record key, creation date, display
name and avatar. A changed CID means reread and reassess; never force an
overwrite. For an ambiguous write, inspect the record before retrying.

Verify the PDS readback, AppView `app.bsky.feed.getFeedGenerator` validity
and online status, and nonempty `app.bsky.feed.getFeed` results for the same
original URI. Allow for caching before sharing. If the service fails, restore
the last working Worker version, retaining the SQLite namespace. Only point
the record back to a previous origin if it is actually verified healthy,
using a newly read CID and reviewing the description. Never delete the feed.
