"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  createUploadQueue,
  MAX_FILES_PER_SESSION,
  type QueuedUpload,
  type UploadQueue as Queue,
  UploadRefused,
} from "../lib/client/upload-queue";

import { CaptureButton } from "./CaptureButton";
import styles from "./capture.module.css";

/** Three at a time, three attempts each — plan 1 Task 16. */
const CONCURRENCY = 3;
const MAX_ATTEMPTS = 3;

const UPLOAD_ENDPOINT = "/api/items/upload";

/** "1,000", not "1000". */
const COUNT = new Intl.NumberFormat("en-GB");

/**
 * One photograph to `POST /api/items/upload`.
 *
 * The server's own `message` is what the screen shows (NFR-5.8), carried in
 * an `UploadRefused` so the queue knows it is plain language rather than a
 * library's internal wording. A 4xx is not retried: the answer to "this file
 * is not a photograph" does not change on the second ask, and retrying would
 * spend two more of the account's 200 hourly uploads — and the user's data —
 * learning the same thing. A 5xx and a dropped connection are retried.
 */
async function uploadPhoto(file: File): Promise<void> {
  const body = new FormData();
  body.set("photo", file);
  const response = await fetch(UPLOAD_ENDPOINT, {
    method: "POST",
    body,
    // The route answers a request with no session with 401, so the cookie
    // has to go with it.
    credentials: "same-origin",
  });
  if (response.ok) return;

  const payload = (await response.json().catch(() => null)) as {
    message?: unknown;
  } | null;
  const message =
    typeof payload?.message === "string" && payload.message.length > 0
      ? payload.message
      : "The server would not take this photograph.";
  throw new UploadRefused(message, { retryable: response.status >= 500 });
}

/** What one row says about itself. */
function stateLabel(item: QueuedUpload): string {
  switch (item.state) {
    case "waiting":
      return "Waiting";
    case "uploading":
      return item.attempts > 1 ? `Trying again (${item.attempts})` : "Adding…";
    case "done":
      return "Added";
    case "failed":
      return item.needsReselecting ? "Needs choosing again" : "Did not upload";
  }
}

/**
 * The bulk capture session (FR-2.3): up to 100 photographs, each becoming
 * its own item, with per-photo state and retry.
 *
 * The queue lives in a ref and is built in an effect rather than during
 * render, for one reason worth stating: it reads `localStorage` to resume,
 * and the server has none. Building it during render would make the server's
 * HTML and the browser's first render disagree about what is in the list.
 * So the server renders the empty screen, and the resumed session appears
 * once the component is mounted.
 */
export function UploadQueue() {
  const queue = useRef<Queue | null>(null);
  const [items, setItems] = useState<QueuedUpload[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    // Guarded against React's development double-effect: a second queue over
    // the same storage would be harmless but pointless, and the first one's
    // in-flight uploads would carry on reporting into a list nothing renders.
    queue.current ??= createUploadQueue({
      concurrency: CONCURRENCY,
      maxAttempts: MAX_ATTEMPTS,
      upload: uploadPhoto,
    });
    const q = queue.current;
    const sync = () => {
      setItems(q.items());
      setNotice(q.notice());
    };
    const unsubscribe = q.subscribe(sync);
    // Once immediately: the constructor has already restored the previous
    // session, and nothing has notified about it yet.
    sync();
    return unsubscribe;
  }, []);

  const add = useCallback((files: File[]) => {
    queue.current?.add(files);
  }, []);

  const done = items.filter((item) => item.state === "done").length;
  const retryable = items.filter(
    (item) => item.state === "failed" && !item.needsReselecting,
  ).length;
  const reselect = items.filter((item) => item.needsReselecting).length;
  const working = items.some(
    (item) => item.state === "waiting" || item.state === "uploading",
  );

  return (
    <>
      <p className={styles.lead}>
        One photograph is one piece. You can name it and tag it later, or never.
      </p>

      <div className={styles.actions}>
        <CaptureButton label="Take photographs" camera onFiles={add} />
        <CaptureButton label="Choose from my library" onFiles={add} />
      </div>

      <p className={styles.summary}>
        Up to {MAX_FILES_PER_SESSION} at a time. Keep this screen open while
        they upload — the ones that have not gone yet stop if you leave.
      </p>

      {notice ? (
        // A refusal, not a failure: the photographs are still on the phone.
        <p className={styles.summary} role="status">
          {notice}
        </p>
      ) : null}

      {reselect > 0 ? (
        <div className={styles.panel}>
          <h2>
            {COUNT.format(reselect)}{" "}
            {reselect === 1 ? "photograph" : "photographs"} did not finish last
            time
          </h2>
          {/*
            The limitation, admitted rather than dressed up (UI design doc
            §2.5: "Admit a real limitation rather than imply a nicer one").
            A browser will not let a page keep a chosen file across a reload,
            so the names below are all that survived — and saying "still
            uploading" instead would be a lie about a photograph, which is
            the worst thing this screen could do.
          */}
          <p>
            A browser will not let this app keep the files themselves across a
            reload, so their names are all that survived. Choose{" "}
            {reselect === 1 ? "that photograph" : "those photographs"} again and{" "}
            {reselect === 1 ? "it" : "they"} will go up. Everything that already
            uploaded is in your wardrobe.
          </p>
          <div>
            <button
              className={styles.button}
              type="button"
              onClick={() => queue.current?.clear()}
            >
              {/* Counted, per the design system. */}
              Clear this list of {COUNT.format(items.length)}
            </button>
          </div>
        </div>
      ) : null}

      {items.length > 0 ? (
        <>
          <p className={styles.summary} role="status" aria-live="polite">
            {COUNT.format(done)} of {COUNT.format(items.length)} added
            {working ? ", still going" : ""}
          </p>
          <ul className={styles.list}>
            {items.map((item) => (
              <li key={item.id}>
                <div className={styles.row}>
                  <span className={styles.fileName}>{item.fileName}</span>
                  <span
                    className={`${styles.rowState} ${
                      item.state === "done" ? styles.rowDone : ""
                    }`}
                    data-state={item.state}
                  >
                    {stateLabel(item)}
                  </span>
                </div>
                {item.state === "failed" && item.error ? (
                  <p className={styles.reason}>{item.error}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {retryable > 0 ? (
        <div className={styles.actions}>
          <button
            className={styles.picker}
            type="button"
            onClick={() => queue.current?.retryFailed()}
          >
            Try {COUNT.format(retryable)} again
          </button>
        </div>
      ) : null}

      <p className={styles.footer}>
        <Link href="/wardrobe">See my wardrobe</Link>
      </p>
    </>
  );
}
