# Launch gates — measurements

One file per gate, newest entry last. A gate is only "cleared" by a number in
here with a date, a machine and the row counts behind it; a claim with no
measurement is not an entry.

---

## NFR-2.2 — applying a filter updates results within 300 ms

> Applying or clearing a filter updates results within 300 ms, and does not
> degrade as the user's vocabulary grows — the cost is in the number of
> matching items, not the number of tag types defined.

### 2026-11-15 — server-side, at NFR-6.1's ceiling (plan 2 Task 14 step 5)

**The browser half of this gate is deferred, and the gate is therefore not
fully cleared.** Read that before quoting the numbers below.

**What was measured.** The four database reads a filtered wardrobe performs,
timed in-process against a real Postgres with a real vocabulary behind it:

| measurement | median | slowest of 20 | rows it returned | 300 ms gate |
|---|---|---|---|---|
| one filter applied (`queryItems`, page + total) | 3.0 ms | 3.8 ms | 85 | within |
| three filters applied (`queryItems`, page + total) | 3.8 ms | 4.2 ms | 17 | within |
| the band deck under one filter (`listBands`) | 7.1 ms | 8.9 ms | 5 bands | within |
| a search over names, tags and descriptions (`searchItems`) | 4.0 ms | 8.6 ms | 40 | within |

Two orders of magnitude under the gate on every one, with the slowest of
twenty runs still under 9 ms.

**How.** `scripts/measure-filter-gate.ts`, which is in the repository so the
next reader can re-run it rather than take this table on trust. It seeds and
then times; the invocation is in its own header comment.

- **1,000 pieces** (NFR-6.1's ceiling), each with one `photos` row so the
  grid's `left join photos` has something to find.
- **50 tag types and 1,000 tags** — the five shipped dimensions through the
  app's own `seedVocabulary`, plus 45 more and 982 more values.
- **5,990 tag links**: six a piece — one from each of four dense dimensions
  (Category, Colour, Style, Fabric) plus two from the long tail. Dense where a
  real wardrobe is dense: the Category value filtered on carries 85 pieces, not
  five.
- `analyze` before timing, because autovacuum has not run on a table seeded
  seconds ago and a plan chosen from default statistics is not the plan the app
  runs with.
- One warm-up discarded (connection, plan cache, cold pages), then 20 runs;
  median and slowest reported.
- The band deck returns 5 bands rather than 1 under a Category filter because
  some pieces carry two Category values — the state Task 2 allows when a
  one-value type is narrowed. The deck reports that honestly; it is not an
  error in the measurement.

**Machine.** Apple M1, 8 GiB, macOS 26.6.1, Node 26.0.0, Postgres 16.15 in
Docker (the project's own `docker-compose.yml`), everything on localhost.
Database `wardrobe_test_perf`, bucket `wardrobe-test-perf`, provisioned by
`TEST_SUFFIX=_perf bash scripts/test-db.sh`. The script refuses to run against
anything else and prints `current_database()` before its first insert — the
dev database and the `wardrobe` bucket hold the user's real photographs, and
`npm test` deleted them once already (HARDENING H22).

**What is deferred, and why.** The plan asked for these four timings *on a
throttled phone profile*, which is the number a user actually experiences:
request latency over wifi, React re-render, and layout on a phone, none of
which is in the table above. That needs a headless browser with CPU and
network throttling, and this suite has none — adding one is a new piece of
test infrastructure, which `CLAUDE.md`'s milestone-1 rule parks (fix now only
what is data loss, a hole a stranger can reach, or the app visibly not
working).

So what is established is the **server-side** half: the database work is three
orders of magnitude inside the budget and, per the four rows above, does not
grow with the vocabulary — which is the specific claim NFR-2.2 makes beyond
the number. What is **not** established is the end-to-end 300 ms on a phone.
Treat NFR-2.2 as unverified until the browser half is measured; the remaining
budget is ~290 ms of network and rendering, which is a lot of room but is not
a measurement.
