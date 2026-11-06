/**
 * The program the HEIC decode runs as, in a child process of its own.
 *
 * It is a *string* rather than a file on disk on purpose. `decode.ts` is
 * reached from `src/app/**` route handlers, which Next bundles: at runtime
 * the module lives in a `.next/server` chunk, so neither `__dirname` nor
 * `import.meta.url` points anywhere near `src/lib/images/`, and a
 * `fork('./heic-child.mjs')` would resolve to a path the deployed image does
 * not have. Passing the source on the command line (`node -e`) has no
 * runtime path resolution in it at all, so it behaves identically under
 * Vitest (TypeScript on disk), `next dev`, and a built image.
 *
 * `node -e` evaluates CommonJS, so `require` is available. The one thing the
 * child cannot be trusted to resolve for itself is `heic-convert`: with `-e`
 * there is no containing module, so a bare specifier resolves from the cwd.
 * The parent therefore resolves it and passes an absolute path as `argv[1]`.
 *
 * Protocol, deliberately not stdout: libheif-js is an Emscripten module and
 * is free to write to stdout/stderr, so the JPEG travels on **fd 3**, which
 * nothing else touches. The exit code is the whole story:
 *
 * | 0 | fd 3 holds a complete JPEG |
 * | 1 | `heic-convert` rejected — a genuinely undecodable container |
 * | 2 | could not read the input |
 * | 3 | could not load `heic-convert` (an operator problem, not a bad photo) |
 * | killed / non-zero / 133 / 134 | timeout, V8 fatal allocation, OOM |
 *
 * The parent treats every non-zero outcome the same way, so this table is
 * for a human reading a crash, not for control flow.
 */
export const HEIC_CHILD_SOURCE = String.raw`
"use strict";
const fs = require("node:fs");
const convertPath = process.argv[1];

// fd 3 is a plain inherited pipe, not a libuv stream, so it is blocking and
// writeSync drains it as the parent reads. EAGAIN is retried anyway rather
// than assumed impossible: a short JPEG write that silently lost its tail
// would surface downstream as "your photo is damaged".
function writeAll(fd, buf) {
  let off = 0;
  while (off < buf.length) {
    try {
      off += fs.writeSync(fd, buf, off, buf.length - off);
    } catch (error) {
      if (error && error.code === "EAGAIN") continue;
      throw error;
    }
  }
}

const chunks = [];
process.stdin.on("data", function (chunk) { chunks.push(chunk); });
process.stdin.on("error", function () { process.exit(2); });
process.stdin.on("end", function () {
  let convert;
  try {
    convert = require(convertPath);
  } catch {
    process.exit(3);
  }
  Promise.resolve()
    .then(function () {
      return convert({ buffer: Buffer.concat(chunks), format: "JPEG" });
    })
    .then(
      function (out) {
        writeAll(3, Buffer.from(out));
        process.exit(0);
      },
      function () { process.exit(1); },
    );
});
`;
