# CLAUDE.md

Instructions for Claude working in this repository. Read this before touching anything.

## What this is

A mobile-first web app: a photographic record of everything you own to wear, so you can
answer questions about your own wardrobe when you are not standing in front of it. Personal
project, one primary user, open signup.

**Status: plan 2 is complete — tags and filtering are a thing you can tap.** The user
photographs real clothes on a phone, sees them in the wardrobe under names derived from their
own tags, and can filter, search, sort, band by category, open a piece, edit its tags, manage
the whole vocabulary, and archive and restore. Plan 1 Tasks 1–16 and plan 2 Tasks 1–14 are
done. **757 tests, 66 files**; `tsc`, lint and a production build clean. What has *not* been
done is the Swatch Deck's defining device — the chip that is a field of the garment's own
colour with the garment cut out of it — which needs plan 3 (see the Plan order row). For how
far along it is, read the ledger named below — not this file, which has already gone stale
once.

**Milestone 1 is reached** — "runs on the laptop, usable from a phone on the same wifi".
Plan 1 Tasks 1–16 are done (17 account deletion and 18 deploy are milestone 2), plus a bottom
navigation bar and an account screen that were not in any plan: the user found the gap by
using the app, because `/add` was reachable only from the empty wardrobe and sign-out existed
as a route nothing called. Milestone 2 is
the Oracle box. Plan order has changed: **1 → 2 (tags and filtering) → 4 (outfits) → 3 (AI
autofill last)**, at the user's direction — autofill is the most impressive part and the least
useful one until there is a wardrobe to autofill.

**During milestone 1 a review finding is fixed immediately only if it is (1) data loss,
(2) a hole a stranger can reach, or (3) the app visibly not working.** Everything else goes to
[HARDENING.md](HARDENING.md) with its measurement. This is deliberate: tasks 9–11 consumed as
much effort as tasks 1–8 combined while the app still had no screen. The findings were real;
fixing all of them before anything was usable was not the right order.

## Document precedence

When these disagree, the one higher up wins.

1. **The user's own words in the current conversation.**
2. **`docs/superpowers/specs/2026-11-03-digital-wardrobe-design.md`** — the spec. 99 in-scope
   functional requirements (FR-*) and 9 NFR groups. The binding authority.
3. **`docs/superpowers/specs/2026-11-04-wardrobe-ui-design.md`** — every designed screen,
   the token system, the copy rules, and a per-requirement coverage map.
4. **`docs/superpowers/specs/2026-11-04-wardrobe-infrastructure.md`** — database, host,
   object store, email, deploy, backups, real costs with sources.
5. **The four plans in `docs/superpowers/plans/`** — 57 tasks, each with exact signatures,
   test names and assertions. The plans *argue from* the spec; a conflict resolves toward
   the spec.
6. **`docs/runbooks/01-provision-the-host.md`** — provisioning the server, by hand.

FR-10 (seven requirements, outfits from a photograph of yourself) is Phase 2 and is **not**
built by any plan.

## Current execution state

| | |
|---|---|
| Executing | **plan 2 is complete** (Tasks 1–14), `docs/superpowers/plans/2026-11-04-wardrobe-02-vocabulary-and-filtering.md`. **Next is plan 4** (outfits), `docs/superpowers/plans/2026-11-04-wardrobe-04-outfits.md`, then plan 3 (AI autofill) last |
| Method | **subagent-driven** (`superpowers:subagent-driven-development`) — the user chose this |
| Branch | `feat/plan-1-foundation`, branched from `design/wardrobe-phase-1` |
| Ledger | `.superpowers/sdd/2026-11-03-wardrobe-01-foundation-and-capture/progress.md` — one continuous ledger, carried into plan 2 rather than restarted |
| Plan order | **1 → 2 → 4 → 3**, at the user's direction. AI autofill (plan 3) is last: it is the most impressive part and the least useful until there is a wardrobe to autofill. **Consequence the user accepted knowingly:** Swatch Deck's defining device — a chip that is a field of the garment's own colour with the garment cut out of it — needs plan 3's background removal, so the look that chose the direction arrives last |
| Next | see the ledger's last `Task <N>: complete` line — that is the truth, not this table |
| Milestone | 1 reached (local). Milestone 2 is the Oracle box: deploy, caps, account deletion |
| Parked | [HARDENING.md](HARDENING.md) — 44 open, 6 closed, each with the measurement that found it. None blocks local use |
| Suite | **757 tests, 66 files.** `npm test`; `TEST_SUFFIX=_b npm test` for a parallel run |
| Phone | `npm run use-lan-ip` rewrites `.env`'s two browser-facing URLs after a DHCP change, then restart. Both `APP_URL` and `S3_ENDPOINT` end up in URLs **the browser** fetches, so neither may say `localhost` or a stale address |
| Running it | `npm run dev:all` — the app **and** the photo worker; with only the web process up, every upload sits on "Processing" forever |

**After a compaction, trust the ledger and `git log` over your own recollection.** A task with
a `Task <N>: complete` line is done — do not re-dispatch it. Re-dispatching completed task
sequences is the most expensive failure this process has.

`design/wardrobe-phase-1` has open PR
[#3](https://github.com/uditjain-noob/DigitalWardrobe/pull/3) carrying the documents. It is
not a draft and has an auto-generated title; the user knows.

## Rules that are easy to break and expensive to break

Each is a spec requirement with a test behind it. None is a style preference.

- **Matting, never generative editing** (FR-4.2). A model asked to remove a background can
  redraw the garment, which would make the wardrobe a record of clothes the user does not
  own. A test asserts the generative path is unreachable.
- **Cutouts are stored with an alpha channel; the ground is a theme token** (FR-4.1,
  NFR-3.7). Baking a ground colour in makes it wrong in one theme and would mean
  reprocessing every photo to re-theme.
- **Fallback fires only on provider-side failures, never on an unusable photo** (FR-3.6).
  Otherwise the user pays a second provider for a call already known to be futile. Test
  NFR-9.7 exists because this is invisible when it breaks.
- **Autofill never silently overwrites a user-set value** (FR-6.6). In the review, existing
  tags default to ticked; new or replacing ones default to unticked. That is the whole safety
  model.
- **Every AI call runs on the user's own credential** (FR-3.1, NFR-7.1). The operator carries
  no per-use AI cost. Never introduce an operator-funded provider call.
- **The app must be fully usable with no credential configured** (FR-3.14). Adding, tagging,
  filtering, searching and outfits all work without one.
- **Per-account caps are the only thing between open signup and an unbounded bill**
  (NFR-7.3). They get real values before the app is reachable.
- **Secrets never reach a log, an error message, or the job history** (NFR-4.4). Losing
  `SECRET_ENCRYPTION_KEY` makes every stored credential permanently undecryptable.
- **Photos of people — outfit covers — are never sent to any provider** (FR-9.7, NFR-4.5).
  Separate storage prefix, so a normalisation sweep cannot pick them up.

## Architecture, in one screen

Three processes, one runtime, one database. No Redis, no second language, no separate image
service.

- **Node 26 LTS**, Node runtime never Edge (sharp and heic-convert are native).
- **Next.js 15** App Router. `src/app/` holds thin HTTP adapters; behaviour lives in
  `src/features/*` (domain use cases, tested directly) and `src/lib/*` (infrastructure
  behind interfaces: `ObjectStore`, `Mailer`, images, jobs, providers).
- **Postgres 16** via Drizzle, holding data *and* the job queue (**pg-boss** — it polls and
  holds a connection, which is why serverless Postgres is the wrong fit).
- **Objects** in an S3-compatible bucket (Cloudflare R2 in production, Garage locally).
- **The worker** is the same image with a different entrypoint (NFR-1.5).
- **Photos are served from a stable per-version app URL** that checks ownership and 302s to a
  short-lived signed storage URL. Bytes never proxy through the app (NFR-3.6). This is also
  what keeps a later offline cache possible (NFR-1.4), so do not replace it with a proxy or
  put a signed URL in a JSON payload.

## Conventions the plans assume

- `Result<T, E> = { ok: true; value: T } | { ok: false; error: E }` for expected failures.
  Throw only for programmer error and for a failed secret decrypt.
- Every query is scoped by `userId` at one boundary. A non-owner and a non-existent row take
  the same code path, so "not found" never confirms existence.
- Vitest against a **real** Postgres and Garage from `docker-compose.yml`. No mocking the
  database.
- **One commit per task**, message in the plan's final step. **Stage by path and commit with
  `--only`; never `git add -A`** — the plans say `git add -A` in 57 places and that
  instruction is overridden here. Work is now often done by several agents at once, and
  `git add -A` from any one of them sweeps every other's half-finished files into its commit.
  That happened **three times in one session** before this rule existed; the last occurrence
  put 13 files and 3,844 insertions into a commit that should have held two files. The form
  that works in this tree, including for new files:

  ```bash
  git add <paths> && git commit --only -- <paths>
  ```

  `git commit -- <paths>` alone fails for a file git has not seen before, which is why the
  `git add` comes first. If you are swept anyway, `git reset --soft HEAD~1 && git reset`
  returns the other agent's work to the working tree untouched.

- **Only one agent at a time may modify `src/db/schema.ts`.** It is the one file nearly every
  task touches, and a column added mid-run breaks the other agent's fixtures in a way that
  looks like its own bug: Drizzle names every column in a multi-row insert, so an unexpected
  column raises SQLSTATE 42703 and turns a whole suite red at once. That cost one task its
  entire mutation sweep, which silently measured nothing. Before dispatching tasks in
  parallel, read their `Files: Modify` lists; if two name the schema, run them in sequence.

- **`npx next build` breaks a running `npm run dev`.** The build wipes
  `.next/static/development/*` from under `next dev --turbopack`, and the dev server then
  serves **500s on every route** — including routes the task never touched — until it is
  restarted. Every task in these plans runs `next build` during verification, so this has
  happened repeatedly and was misdiagnosed more than once as two dev servers fighting over
  one `.next`. **Use `npm run build:verify`** — it builds into `.next-verify`, leaves `.next`
  alone, and also reverts the `tsconfig.json` rewrite the build performs (the half everyone
  forgets, which then points at a directory that no longer exists). Verified: a full
  production build with the dev server up, and the dev server still answering afterwards.
  It exists because three separate agents each independently invented their own workaround.

- **Parallel test runs need `TEST_SUFFIX`.** `TEST_SUFFIX=_b npm test` gives a run its own
  database *and* its own bucket. Both halves matter: two runs sharing a bucket but holding
  separate databases delete each other's objects, because each one's orphan sweep correctly
  identifies the other's as rubbish. Unset, everything is exactly as it was.
- The dev `docker-compose.yml` is the file production runs. Do not add a dev-only service
  that production would need a different topology to replace.

## Commands

```bash
npm test              # test-db.sh (compose up, migrate) then vitest
npm run dev           # next dev
npm run worker        # the pg-boss worker
docker compose up -d  # postgres + garage locally
npx drizzle-kit generate && npx drizzle-kit migrate
```

These exist as of Task 8. `npm test` brings up Postgres and Garage, migrates, then runs Vitest.

## Do not

- **Do not install Postgres, Node or Caddy on the production host directly.** They arrive as
  containers from the compose file. A hand-installed Postgres is a second divergent copy.
- **Do not change `queryItems`' signature** once plan 2 defines it — plan 4 reuses it for
  "outfits containing a piece that is X".
- **Do not add a second way to read the tag vocabulary.** Plan 3's autofill builds a bounded
  slice on top of plan 2's `listTags` / `listTagTypes`.
- **Do not build Phase 2** (FR-10, outfit from a photograph of yourself) or anything in the
  spec's non-goals: calendars, outfit recommendation, weather, wear tracking, social
  features, retail integration, native apps, offline.
- **Do not sanitise tag names and descriptions.** They are user text that later enters a
  provider request; the *adapter* is responsible for placing them where they cannot act as
  instructions (NFR-4.10). Sanitising here corrupts legitimate descriptions.

## Verify, don't assert

Two habits this project has already been bitten by, both caught by checking rather than
reasoning:

- **Measure contrast, don't eyeball it.** Three WCAG AA failures shipped into the theme
  palettes and were found by computing the ratios. NFR-8.1 now requires a standing automated
  assertion over the token set.
- **Check version and pricing claims against a source, with a date.** The Node pin said 22
  from habit; Node 26 has been Active LTS since 2026-10-28. The infrastructure doc's prices
  carry a verification date for the same reason.
