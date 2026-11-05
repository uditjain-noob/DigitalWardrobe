import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { decodeUpload } from "../../../src/lib/images/decode";

const FIXTURES_DIR = path.join(__dirname, "../../fixtures");

function fixture(name: string): Buffer {
  return readFileSync(path.join(FIXTURES_DIR, name));
}

describe("decodeUpload", () => {
  it.each(["upright.jpg", "photo.png", "photo.webp"])(
    "accepts %s",
    async (name) => {
      const result = await decodeUpload(fixture(name));
      expect(result.ok).toBe(true);
    },
  );

  // Review Focus 1: a real HEIC from an iPhone must come out as a jpeg,
  // since nothing downstream renders HEIC. See the report for how this
  // fixture — a genuine HEVC-coded HEIC container, not a re-wrapped
  // JPEG — was obtained and verified.
  it("converts HEIC to jpeg", async () => {
    const result = await decodeUpload(fixture("iphone.heic"));
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.format).toBe("jpeg");
    expect(result.ok && result.value.width).toBeGreaterThan(0);
    expect(result.ok && result.value.height).toBeGreaterThan(0);
  });

  // NFR-3.4's 15MB cap is enforced by Task 10 before this is ever called;
  // decodeUpload's own job is just to not choke on a file at that size.
  it("accepts a 15MB jpeg", async () => {
    const result = await decodeUpload(fixture("large-15mb.jpg"));
    expect(result.ok).toBe(true);
  });

  // Review Focus 2 / NFR-4.9: the format comes from content inspection,
  // never from the filename or a declared content type — decodeUpload
  // only ever receives bytes, so there is nothing else it could trust.
  it("refuses a pdf renamed as .jpg", async () => {
    const result = await decodeUpload(fixture("not-an-image.pdf"));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe("unsupported_format");
  });

  // Review Focus 2: content inspection must catch a file that is genuinely
  // the right format but cut off partway through — not just a different
  // format entirely. See the report for how this fixture was produced and
  // verified to genuinely fail to decode.
  it("refuses a truncated jpeg", async () => {
    const result = await decodeUpload(fixture("truncated.jpg"));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe("corrupt_image");
  });

  it("refuses an empty buffer", async () => {
    const result = await decodeUpload(Buffer.alloc(0));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe("unsupported_format");
  });
});
