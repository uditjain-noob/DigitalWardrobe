/**
 * The bulk capture queue (FR-2.3): up to 100 photographs in one session,
 * each becoming its own item, with visible per-photo progress, automatic
 * retry, and the ability to leave and come back.
 *
 * A plain observable store with no framework in it — `subscribe` plus an
 * `items()` snapshot is exactly what React's `useSyncExternalStore` wants,
 * and keeping the queue out of React is what lets it be tested as a queue
 * (concurrency, retry, resume) rather than through a component.
 *
 * ## The honest part
 *
 * The queue's *state* persists to `localStorage` so a reload can resume, but
 * **a `File` cannot be persisted**. There is no API that lets a page keep a
 * handle to a chosen file across a reload, and a base64 copy of 100
 * photographs would exceed the origin's storage quota several times over on
 * its own. So a resumed entry that had not finished becomes `failed` with
 * `needsReselecting`, and the screen says so in those words. The two
 * alternatives were both considered and both are worse: dropping unfinished
 * entries loses the record of which photographs did not make it, and leaving
 * them `waiting` tells the user something is uploading when nothing is —
 * which is how a photograph gets quietly lost.
 */

/** FR-2.3's ceiling: "up to 100 photos in one go". */
export const MAX_FILES_PER_SESSION = 100;

/** Where the resumable state lives. Versioned, so a shape change cannot be misread. */
export const UPLOAD_QUEUE_STORAGE_KEY = "wardrobe.upload-queue.v1";

/** What a resumed entry says, since the file itself could not be kept. */
export const NEEDS_RESELECTING =
  "This app cannot keep the file itself across a reload — choose this photograph again.";

export type UploadState = "waiting" | "uploading" | "done" | "failed";

export type QueuedUpload = {
  id: string;
  fileName: string;
  state: UploadState;
  attempts: number;
  error?: string;
  /**
   * `true` for an entry restored from a previous session: its state is kept
   * but its file is gone, so retrying it is impossible until the user picks
   * the photograph again.
   */
  needsReselecting: boolean;
};

/** A minimal `localStorage`; `null` disables persistence entirely. */
export type QueueStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type UploadQueueOptions = {
  concurrency: number;
  maxAttempts: number;
  /**
   * Uploads one photograph, resolving on success and rejecting otherwise.
   * A rejection carrying `retryable: false` is not retried — see `attempt`.
   */
  upload: (file: File) => Promise<void>;
  /** Defaults to `window.localStorage`, or nothing where there is none. */
  storage?: QueueStorage | null;
  storageKey?: string;
  /** Injected so a test pays no wall-clock time for a backoff. */
  delay?: (ms: number) => Promise<void>;
  /** Backoff before attempt `n + 1`. Defaults to 1 s, 2 s, 4 s… */
  backoffMs?: (attempt: number) => number;
};

export type UploadQueue = {
  /** Enqueues files, refusing any beyond `MAX_FILES_PER_SESSION`. */
  add(files: File[]): void;
  /** A stable snapshot — the same reference until something changes. */
  items(): QueuedUpload[];
  subscribe(listener: () => void): () => void;
  /** Re-queues every failed entry that still has its file. */
  retryFailed(): void;
  /** The one refusal this queue produces, in plain language (NFR-5.8). */
  notice(): string | null;
  /** Forgets every entry, here and in storage. Starts a session over. */
  clear(): void;
};

type Entry = QueuedUpload & { file: File | null };

/** What is written to storage. `file` is deliberately absent. */
type PersistedEntry = {
  id: string;
  fileName: string;
  state: UploadState;
  attempts: number;
  error?: string;
};

const UPLOAD_STATES: UploadState[] = ["waiting", "uploading", "done", "failed"];

function defaultStorage(): QueueStorage | null {
  try {
    // Safari in private mode throws on access, and this module is imported
    // by a component that renders on the server too, where there is none.
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function newId(): string {
  // `randomUUID` needs a secure context; a queue entry id only has to be
  // unique within one list, so a counter-free fallback is fine.
  try {
    return crypto.randomUUID();
  } catch {
    return `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  }
}

/**
 * A refusal the server explained in words meant for a person — the `message`
 * from `src/app/api/items/upload/failure.ts`.
 *
 * The class exists so the boundary is explicit rather than guessed. Only a
 * message that arrived inside one of these reaches the screen; everything
 * else — `TypeError: Failed to fetch`, `NetworkError when attempting to
 * fetch resource.`, a thrown string — gets the one sentence below. An
 * earlier version tested the *shape* of the message instead (starts with a
 * capital, ends with a full stop) and Firefox's network error passes that
 * test, which is exactly how a raw technical error reaches a user (NFR-5.8).
 */
export class UploadRefused extends Error {
  /** `false` when repeating the request would get the same answer. */
  readonly retryable: boolean;

  constructor(message: string, options: { retryable?: boolean } = {}) {
    super(message);
    this.name = "UploadRefused";
    this.retryable = options.retryable ?? true;
  }
}

/** What a failed entry says. */
function reasonFor(error: unknown): string {
  if (error instanceof UploadRefused && error.message) {
    return error.message;
  }
  return "This did not reach the server. Check your connection and try again.";
}

function retryable(error: unknown): boolean {
  return error instanceof UploadRefused ? error.retryable : true;
}

function isPersistedEntry(value: unknown): value is PersistedEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === "string" &&
    typeof entry.fileName === "string" &&
    typeof entry.attempts === "number" &&
    typeof entry.state === "string" &&
    UPLOAD_STATES.includes(entry.state as UploadState)
  );
}

export function createUploadQueue(options: UploadQueueOptions): UploadQueue {
  const {
    concurrency,
    maxAttempts,
    upload,
    storageKey = UPLOAD_QUEUE_STORAGE_KEY,
    delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    backoffMs = (attempt: number) => 1_000 * 2 ** (attempt - 1),
  } = options;
  const storage = options.storage === undefined ? defaultStorage() : options.storage;

  const entries: Entry[] = [];
  const listeners = new Set<() => void>();
  let snapshot: QueuedUpload[] = [];
  let notice: string | null = null;
  let inFlight = 0;

  function persist(): void {
    if (!storage) return;
    const payload: { entries: PersistedEntry[] } = {
      entries: entries.map(({ id, fileName, state, attempts, error }) => ({
        id,
        fileName,
        state,
        attempts,
        ...(error === undefined ? {} : { error }),
      })),
    };
    try {
      storage.setItem(storageKey, JSON.stringify(payload));
    } catch {
      // A full or unavailable store costs the resume, not the session: the
      // uploads in flight are unaffected, and the alternative — failing the
      // add — would stop a user adding photographs because of a quota.
    }
  }

  /** Rebuilds the snapshot, tells every listener, and writes storage. */
  function changed(): void {
    snapshot = entries.map(
      ({ id, fileName, state, attempts, error, needsReselecting }) => ({
        id,
        fileName,
        state,
        attempts,
        ...(error === undefined ? {} : { error }),
        needsReselecting,
      }),
    );
    persist();
    for (const listener of listeners) listener();
  }

  function restore(): void {
    if (!storage) return;
    let parsed: unknown;
    try {
      const raw = storage.getItem(storageKey);
      if (!raw) return;
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const stored = (parsed as { entries?: unknown })?.entries;
    if (!Array.isArray(stored)) return;

    for (const value of stored.slice(0, MAX_FILES_PER_SESSION)) {
      if (!isPersistedEntry(value)) continue;
      // A finished entry stays finished — it is the record of what did make
      // it in. Everything else is `failed`, because its file is gone: it did
      // not finish, it is not going to on its own, and saying "waiting"
      // would be a lie about a photograph.
      const finished = value.state === "done";
      entries.push({
        id: value.id,
        fileName: value.fileName,
        state: finished ? "done" : "failed",
        attempts: value.attempts,
        error: finished ? undefined : NEEDS_RESELECTING,
        needsReselecting: !finished,
        file: null,
      });
    }
    // Rewritten immediately: whatever was `uploading` when the page went away
    // is now recorded as failed, so a second reload reads the same thing.
    changed();
  }

  async function attempt(entry: Entry): Promise<void> {
    const file = entry.file;
    if (!file) return;
    entry.state = "uploading";
    entry.error = undefined;
    changed();

    while (entry.attempts < maxAttempts) {
      entry.attempts++;
      try {
        await upload(file);
        entry.state = "done";
        entry.error = undefined;
        changed();
        return;
      } catch (error) {
        const canRetry = retryable(error) && entry.attempts < maxAttempts;
        if (!canRetry) {
          entry.state = "failed";
          entry.error = reasonFor(error);
          changed();
          return;
        }
        changed();
        await delay(backoffMs(entry.attempts));
      }
    }
  }

  /**
   * Starts work until `concurrency` uploads are live. The slot is held for
   * the whole of `attempt`, backoff included — a file sleeping between
   * retries is occupying one of the three lanes, which is what keeps a flaky
   * connection from turning into 100 simultaneous requests.
   */
  function pump(): void {
    while (inFlight < concurrency) {
      const next = entries.find(
        (entry) => entry.state === "waiting" && entry.file !== null,
      );
      if (!next) return;
      inFlight++;
      void attempt(next).finally(() => {
        inFlight--;
        pump();
      });
    }
  }

  restore();

  return {
    add(files: File[]): void {
      const room = MAX_FILES_PER_SESSION - entries.length;
      const accepted = files.slice(0, Math.max(room, 0));
      const refused = files.length - accepted.length;

      for (const file of accepted) {
        entries.push({
          id: newId(),
          fileName: file.name,
          state: "waiting",
          attempts: 0,
          needsReselecting: false,
          file,
        });
      }

      // Counted, per the design system: the message says how many did not
      // make it, not "too many files".
      notice =
        refused > 0
          ? `A session takes ${MAX_FILES_PER_SESSION} photographs at a time, so ${refused} of these ${
              refused === 1 ? "was" : "were"
            } not added. Add ${
              refused === 1 ? "it" : "them"
            } once this list has finished.`
          : null;

      changed();
      pump();
    },

    items: () => snapshot,

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    retryFailed(): void {
      let any = false;
      for (const entry of entries) {
        // `needsReselecting` entries are skipped deliberately: there is no
        // file to send, so re-queueing one would park it as `waiting`
        // forever and the screen would show an upload that cannot happen.
        if (entry.state !== "failed" || entry.file === null) continue;
        entry.state = "waiting";
        entry.attempts = 0;
        entry.error = undefined;
        any = true;
      }
      if (!any) return;
      changed();
      pump();
    },

    notice: () => notice,

    clear(): void {
      // In-flight uploads are left to finish against a list that no longer
      // holds them; their items are already being created server-side, and
      // the alternative (abandoning them) would mean an item with no
      // thumbnail for no reason.
      entries.length = 0;
      notice = null;
      try {
        storage?.removeItem(storageKey);
      } catch {
        // Nothing to do about it, and the in-memory list is already empty.
      }
      snapshot = [];
      for (const listener of listeners) listener();
    },
  };
}
