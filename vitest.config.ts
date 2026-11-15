import { defineConfig } from "vitest/config";

// `npm test` runs `scripts/test-db.sh` and then `vitest run` as two separate
// processes, so env vars exported inside the script do not reach this one.
// These defaults are the single source of truth for the local test
// database/object-store connection and MUST stay in sync with
// `scripts/test-db.sh`. A real DATABASE_URL etc. already in the environment
// (e.g. in CI) always wins.
const testEnvDefaults: Record<string, string> = {
  // `TEST_SUFFIX` must match the one `scripts/test-db.sh` provisioned with:
  // it gives a parallel run its own database and bucket. Unset, these are
  // exactly the values they always were.
  DATABASE_URL: `postgres://wardrobe:wardrobe@localhost:5432/wardrobe_test${process.env.TEST_SUFFIX ?? ""}`,
  S3_ENDPOINT: "http://localhost:3900",
  // Not "wardrobe": the suite must not share a bucket with the dev app.
  // The test database is separate, so every dev object looks like a row-less
  // orphan to `reclaimOrphanedPhotoObjects`, which deleted the local
  // wardrobe's photographs on every run until Task 16 measured it.
  S3_BUCKET: `wardrobe-test${(process.env.TEST_SUFFIX ?? "").replaceAll("_", "-")}`,
  S3_ACCESS_KEY_ID: "GKdeadbeefdeadbeefdeadbeef",
  S3_SECRET_ACCESS_KEY: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
  RESEND_API_KEY: "test_resend_key",
  APP_URL: "http://localhost:3000",
  SESSION_COOKIE_NAME: "wardrobe_session",
  MAX_ITEMS_PER_ACCOUNT: "1000",
  MAX_STORAGE_BYTES_PER_ACCOUNT: "5368709120",
  MAX_TAG_TYPES_PER_ACCOUNT: "50",
  MAX_TAGS_PER_ACCOUNT: "1000",
  // NFR-6.1's upper end, matching `.env.example`. The cap test fills it with
  // real rows, so this is also the size of one bulk insert.
  MAX_OUTFITS_PER_ACCOUNT: "500",
  CAP_EXEMPT_EMAILS: "",
};

const testEnv = Object.fromEntries(
  Object.entries(testEnvDefaults).map(([key, fallback]) => [
    key,
    process.env[key] ?? fallback,
  ]),
);

export default defineConfig({
  // `tsconfig.json` sets `"jsx": "preserve"` because Next's own compiler
  // (SWC) does the actual JSX transform for the app build. Vite's default
  // transformer (oxc, as of Vite 7) honors that same tsconfig setting, but
  // can't itself emit "preserved" JSX — it needs to be told to transform
  // it, hence overriding just this one option for the test run. This only
  // affects how Vitest transforms files in-memory; it has no effect on
  // `next build`, which never goes through oxc/esbuild/Vite.
  oxc: {
    jsx: { runtime: "automatic" },
  },
  test: {
    // Everything here talks to a real Postgres and a real Garage, so `node`
    // stays the default. The handful of React component tests opt into a DOM
    // per file with a `// @vitest-environment jsdom` docblock at the top —
    // per-file rather than global, so no database test pays for a jsdom it
    // does not need (and none of them runs inside one).
    environment: "node",
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    env: testEnv,
    // `resetTestDb` truncates every table and is called from `beforeEach`
    // in each DB-touching test file. That only isolates tests correctly if
    // test files run one at a time against the shared real Postgres —
    // otherwise one file's truncate can delete rows another file inserted
    // moments before, an intermittent FK-violation/missing-row failure.
    // Tests within a file still run sequentially either way.
    fileParallelism: false,
  },
});
