import { nip44, finalizeEvent, type Event } from "nostr-tools";
import { hexToBytes } from "nostr-tools/utils";
import { dataLayer, type PublishResult } from "@formstr/local-relay";
import { chunkHashes, isLegacyBlobFormat, isLegacyFile, withAppFields, type FileMetadata } from "../types/metadata";
import { BlossomClient } from "../blossom";
import {
  getActiveDriveKey,
  getDriveKeyStatus,
  getDriveKeyPubkeys,
  getCachedDrivePubkeys,
  onDriveKeysChanged,
  type DriveKeyStatus,
} from "./driveKey";
import { enqueueMetadataEvent, publishAndDequeue } from "./metadataOutbox";
import { publishDeletionRequest } from "./deletionRequest";

const METADATA_KIND = 34578;
const CLIENT_TAG = "formstr-drive";

/**
 * The single, monotonic source of truth for the decrypted file list, and the
 * one place legacy files are excluded — `emit()` drops them (see isLegacyFile),
 * so nothing downstream ever sees a file it can't act on. Note they are still
 * *written* to `entries`: their `created_at` has to keep participating in the
 * monotonicity guard below, or a stale decryptable event could resurrect one.
 *
 * Every
 * writer — the live relay subscription (`observeFileIndex`) and any
 * optimistic local edit (`saveFileMetadata`) — goes through `write()`, which
 * only accepts a strictly newer `created_at` per file id. That one invariant
 * is what actually prevents a move/rename/delete from flickering: once a
 * write lands at a given `created_at`, nothing older can ever displace it,
 * no matter which of several things that can trigger a re-render — an
 * incoming relay event, an EOSE replay, an optimistic edit, or a fresh
 * `observeFileIndex` instance after a relayRefresh-triggered resubscribe —
 * happens to run next.
 *
 * Living at module scope (not per-`observeFileIndex`-call) is the important
 * part: there is exactly one `entries` map for the app's lifetime, so a
 * subscription rebuild has nothing to "lose" — the previous state is still
 * sitting right here, and the new subscriber sees it immediately on
 * `subscribe()` rather than waiting for its own replay to catch back up.
 */
const fileIndexStore = (() => {
  const entries = new Map<string, { created_at: number; metadata: FileMetadata | null }>();
  // Raw events that failed to decrypt, kept ONLY so a later-arriving Drive Key
  // can be retried against them without a reload. Previously a failed decrypt
  // discarded the ciphertext/id/author entirely — the null written to `entries`
  // was a permanent tombstone, since write()'s monotonicity guard rejected the
  // SAME event replayed later even after it decrypted successfully (equal
  // created_at). See write()'s upgrade path below and retryFailed().
  const failedEvents = new Map<string, Event>();
  let onFiles: ((files: FileMetadata[]) => void) | null = null;
  let emitScheduled = false;

  function emit(): void {
    if (!onFiles) return;
    const files = Array.from(entries.values())
      .filter(
        (e): e is { created_at: number; metadata: FileMetadata } =>
          e.metadata !== null && !e.metadata.deleted && !isLegacyFile(e.metadata),
      )
      .sort((a, b) => b.created_at - a.created_at)
      .map((e) => e.metadata);
    onFiles(files);
  }

  function scheduleEmit(): void {
    if (emitScheduled) return;
    emitScheduled = true;
    queueMicrotask(() => {
      if (!emitScheduled) return;
      emitScheduled = false;
      emit();
    });
  }

  return {
    /** Registers the current handler and immediately replays whatever's
     *  already known. Returns an unregister function. */
    subscribe(handler: (files: FileMetadata[]) => void): () => void {
      onFiles = handler;
      if (entries.size > 0) emit();
      return () => {
        if (onFiles === handler) onFiles = null;
      };
    },
    /**
     * The one guarded write: strictly newer than what's already held for this
     * id always applies. An EQUAL timestamp is also allowed through, but ONLY
     * to upgrade a previously-failed (`metadata: null`) entry into a real one
     * — the same event, now decryptable under a key that arrived later. A
     * real entry is never displaced by anything at an equal-or-older
     * timestamp, and a null never overwrites a real entry.
     *
     * `rawEvent` is retained (keyed by id) whenever a decrypt fails, so
     * {@link retryFailed} has something to retry — and dropped the moment
     * this id ever succeeds, since it's no longer needed.
     */
    write(id: string, createdAt: number, metadata: FileMetadata | null, rawEvent?: Event): void {
      const existing = entries.get(id);
      if (existing) {
        if (existing.created_at > createdAt) return;
        if (existing.created_at === createdAt && existing.metadata !== null) return;
      }
      entries.set(id, { created_at: createdAt, metadata });
      if (metadata) {
        failedEvents.delete(id);
        scheduleEmit();
      } else if (rawEvent) {
        failedEvents.set(id, rawEvent);
      }
    },
    /** Snapshot of every currently-retained failed event, for a caller (a
     *  newly-arrived Drive Key) to retry decrypting. */
    getFailedEvents(): Event[] {
      return Array.from(failedEvents.values());
    },
    /** Re-emits the current state unconditionally — used after a replay
     *  (EOSE) completes even if every replayed event turned out to be one
     *  `write()` already rejected as not-newer. */
    refresh(): void {
      emitScheduled = false;
      emit();
    },
    /** Synchronous flush of any pending scheduled emit. */
    flush(): void {
      if (emitScheduled) {
        emitScheduled = false;
        emit();
      }
    },
    /** Drops everything and emits the resulting empty list — call on
     *  logout/account switch so a new identity never briefly shows the
     *  previous one's files. */
    clear(): void {
      emitScheduled = false;
      entries.clear();
      failedEvents.clear();
      emit();
    },
    /** Same filter/shape as what subscribers are handed, but synchronous —
     *  for a one-off lookup (see findDuplicateByHash) that doesn't want to
     *  hold a live subscription open just to read the current snapshot. */
    snapshot(): FileMetadata[] {
      return Array.from(entries.values())
        .filter(
          (e): e is { created_at: number; metadata: FileMetadata } =>
            e.metadata !== null && !e.metadata.deleted && !isLegacyFile(e.metadata),
        )
        .sort((a, b) => b.created_at - a.created_at)
        .map((e) => e.metadata);
    },
  };
})();

export { fileIndexStore };

/** Clears the shared file-index store — call when the signed-in identity
 *  changes so a new account never briefly shows the previous one's files. */
export function clearFileIndexStore(): void {
  fileIndexStore.clear();
}

/**
 * Reflects a metadata event that was published by something other than
 * {@link saveFileMetadata} — specifically the Android background upload
 * service, which publishes the event itself from a native context. Without
 * this the file wouldn't appear until its own event round-tripped back through
 * the relay subscription.
 *
 * `createdAt` must be the published event's own timestamp, so the store's
 * monotonicity guard treats the eventual echo as a no-op rather than a race.
 */
export function recordPublishedMetadata(metadata: FileMetadata, createdAt: number): void {
  fileIndexStore.write(metadata.id, createdAt, metadata);
}

/**
 * Cheap pre-check for {@link findDuplicateByHash}: byte-identical files have
 * identical sizes, so if no indexed file has this size there is nothing the
 * (expensive, full-file) plaintext hash could possibly match. Lets uploads of
 * anything unique skip the dedup read-and-hash pass entirely.
 */
export function hasSameSizeFile(size: number): boolean {
  return fileIndexStore.snapshot().some((f) => f.size === size && !!f.unencryptedFileHash);
}

/**
 * NIP-FS client-level dedup: "unencryptedFileHash is used to dedupe files at
 * the client level since the hash generated after encryption will always be
 * unique due to rotating nonce and encryption key." Two uploads of
 * byte-identical content get different blobHash/encryptionKey every time
 * (fresh ephemeral key, fresh nonces), so blob-level dedup can never catch
 * them — only comparing the PLAINTEXT hash can.
 *
 * Best-effort against whatever the client currently has loaded (not a
 * network round trip) — matches "client-level" in the spec's own phrasing.
 *
 * Scoped to ONE server AND ONE folder: a file only counts as already uploaded
 * if its copy is on `server` (the one this upload is about to use) in `folder`.
 * The same bytes on a different server are not a duplicate - uploading there is
 * the point - and neither are they in a different folder: putting a file in a
 * second folder uploads its own copy rather than referencing the first.
 * Neither is ever referenced from here. An exact duplicate (same bytes, same
 * server, same folder) is refused outright (see DuplicateUploadError) instead
 * of minting a second entry for it.
 */
export function findDuplicateByHash(
  unencryptedFileHash: string,
  server: string,
  folder: string,
): FileMetadata | undefined {
  const trimSlashes = (value: string) => value.replace(/\/+$/, "");
  const sameServer = (url: string | undefined) => !!url && trimSlashes(url) === trimSlashes(server);
  const folderKey = (value: string | undefined) => (value ?? "").replace(/^\/+|\/+$/g, "");
  return fileIndexStore
    .snapshot()
    .find(
      (f) =>
        f.unencryptedFileHash === unencryptedFileHash &&
        sameServer(f.server) &&
        folderKey(f.folder) === folderKey(folder),
    );
}

/**
 * Whether a dedup match found by {@link findDuplicateByHash} is safe to reuse
 * — i.e. its blob is still actually on the server, not merely present in this
 * device's (possibly stale) local index.
 *
 * findDuplicateByHash is a pure in-memory snapshot lookup with zero network
 * calls, so a match can point at a blob that's since been deleted (see
 * fileOperations.ts's deleteRemoteBlobs — dedup is exactly what makes deletion
 * a shared-ownership problem in the first place) or otherwise GC'd upstream.
 * Reusing it unchecked would mint a new metadata entry that's broken from the
 * moment it's created, failing only later at download with a 404.
 *
 * Legacy (`chunks`-based) matches always read as not-live: checking a single
 * chunk isn't a valid liveness proof for the whole set — a partially-deleted
 * legacy file (chunk 3 gone, chunks 0-2 present) would have a live chunk 0
 * and pass, reusing a blob set that's actually broken. Verifying every chunk
 * is a HEAD per chunk, too expensive for a dedup check, and legacy files are
 * a shrinking set — restricting reuse to new-format (single `blobHash`)
 * matches is the safe default and costs at most a redundant upload on a
 * legacy hit.
 *
 * `BlossomClient.exists()` deliberately throws (rather than returning false)
 * when it can't get a definitive answer — a thrown result is treated as
 * "uncertain", the same stance the metadataOutbox drain takes on the identical
 * check, and callers should fall through to a real upload rather than gamble.
 */
export async function duplicateBlobIsLive(duplicate: FileMetadata): Promise<boolean> {
  if (isLegacyBlobFormat(duplicate)) return false;
  const hash = duplicate.blobHash;
  if (!hash) return false;

  try {
    return await new BlossomClient(duplicate.server).exists(hash);
  } catch {
    return false;
  }
}

/**
 * Which Blossom hashes belonging to `files` are STILL referenced by some file
 * outside that set — i.e. must not be deleted from the server.
 *
 * Dedup (see findDuplicateByHash) makes a re-upload of identical bytes reuse
 * the original's blob verbatim: N metadata entries fan into ONE blobHash (and
 * one previewHash). Deletion, which is per-file, therefore cannot assume it
 * owns the bytes it's about to remove — deleting one copy would otherwise
 * destroy every other copy's data, which keeps listing normally and only
 * fails later, at download, as a 404 from the server the blob correctly
 * landed on.
 *
 * Takes the whole delete SET rather than one file so a bulk delete gets one
 * consistent answer: evaluated per-file mid-loop, the result would flip
 * depending on how far the tombstones had propagated.
 *
 * Best-effort in the safe direction only. The snapshot is just what this
 * device has synced, so "nothing else references this" can be wrong — and the
 * cost of being wrong is unrecoverable data loss, versus a leaked blob for the
 * opposite error. Callers must treat a hash's ABSENCE here as "no evidence",
 * not as permission (see deleteRemoteBlobs).
 */
export function findHashesStillReferenced(files: FileMetadata[]): Set<string> {
  const deletingIds = new Set(files.map((f) => f.id));
  const stillReferenced = new Set<string>();

  for (const other of fileIndexStore.snapshot()) {
    if (deletingIds.has(other.id)) continue;
    if (other.blobHash) stillReferenced.add(other.blobHash);
    if (other.previewHash) stillReferenced.add(other.previewHash);
    for (const hash of chunkHashes(other.chunks)) stillReferenced.add(hash);
  }

  return stillReferenced;
}

// Whether replay has actually reached EOSE for the current subscription —
// set true at the same point observeFileIndex's own `onReady` fires, reset
// false on unobserve so a fresh subscription (sign-out/sign-in) starts
// unready again. This, not "the store is non-empty", is what
// isFileIndexReady below is built on: a non-empty store only means SOME
// files have synced, not that sync finished, and the gap between those two
// readings is a real bug this flag exists to close (see isFileIndexReady's
// doc comment).
let fileIndexEoseReached = false;

/**
 * Whether the index has enough loaded to trust {@link findHashesStillReferenced}.
 *
 * Deliberately NOT "the store is non-empty" — that reading was the bug:
 * `FileList` renders files while still syncing (only the empty-AND-syncing
 * case blocks the loading spinner), so a user can see 5 of 50 files stream
 * in and delete one before a dedup copy of its plaintext has replayed. At
 * that moment `findHashesStillReferenced` sees an empty set for that hash —
 * indistinguishable from "genuinely nothing else references it" — and the
 * shared blob is destroyed. An empty store and a PARTIALLY-loaded one are
 * both "nothing synced yet" from deletion's point of view; only EOSE having
 * actually fired proves the index reflects reality.
 */
export function isFileIndexReady(): boolean {
  return fileIndexEoseReached;
}

/**
 * Decrypt metadata by trying every Drive Key in the keyring until one
 * validates the NIP-44 MAC. This recovers files encrypted under an older
 * (forked) key that isn't the active one.
 */
function decryptMetadataWithDriveKey(
  ciphertext: string,
  conversationKeys: Uint8Array[],
): FileMetadata {
  let lastError: unknown = null;

  for (const conversationKey of conversationKeys) {
    try {
      const json = nip44.v2.decrypt(ciphertext, conversationKey);
      return JSON.parse(json);
    } catch (e) {
      // invalid MAC — wrong key, try the next one in the keyring.
      lastError = e;
    }
  }

  throw lastError ?? new Error("No Drive Key available to decrypt metadata");
}

export interface FileIndexStreamHandlers {
  /** Full current file list — called every time a decrypted event changes it. */
  onFiles: (files: FileMetadata[]) => void;
  /**
   * Local-cache replay is done (EOSE). On a warm cache this fires almost
   * instantly with every previously-seen file already delivered; freshly
   * synced and live events keep arriving via `onFiles` afterwards.
   */
  onReady?: () => void;
  /**
   * Fires once the Drive Key resolution attempt settles — success or
   * failure, we're no longer blocked on it — with the FULL verdict, not just
   * a boolean. `kind !== "ready"` covers both a proven-empty drive (safe,
   * `"empty-confirmed"`) and a genuinely unresolved one (`"unresolved"`,
   * with a `reason` — unreachable network, or a found-but-unusable event);
   * either way there is no key to decrypt with, so a subsequently-empty
   * `onFiles` result must NOT be read as "confirmed empty" unless the
   * verdict itself is "empty-confirmed". (Previously this reported only a
   * boolean, collapsing driveKey.ts's five distinct, actionable messages
   * into one generic "keys unavailable" the UI couldn't act on.)
   */
  onKeyStatus?: (status: DriveKeyStatus) => void;
  /**
   * Fires (at most once per EOSE) when at least one event under the
   * currently-subscribed authors failed to decrypt. An empty file list
   * alongside this is a strong signal the WRONG drive key is subscribed —
   * files exist but are unreadable — as opposed to the drive being
   * genuinely empty.
   */
  onDecryptFailures?: (count: number) => void;
}

/**
 * Declare a standing interest in the user's kind-34578 file index. File-entry
 * events are authored by the Drive Key, not the identity key — `identityPubkey`
 * is used only to look up which drive pubkeys belong to this user (via a local
 * cache, then authoritatively via the keyring), never as an event author
 * itself. Events are decrypted as they stream (cache replay first, then
 * network sync + live tail) and the deduped, tombstone-filtered file list is
 * pushed through `onFiles`.
 *
 * Returns an unobserve function.
 */
export function observeFileIndex(
  identityPubkey: string,
  handlers: FileIndexStreamHandlers,
): () => void {
  const statusPromise: Promise<DriveKeyStatus> = getDriveKeyStatus().catch((e) => {
    console.warn("[FileIndex] Could not obtain Drive Key status", e);
    return { kind: "unresolved", reason: "Couldn't check your Drive Key.", issue: "checking" } as DriveKeyStatus;
  });
  // Replaced whenever the keyring changes (see onDriveKeysChanged below) — a
  // key created or merged in after this subscription started must decrypt
  // the events that arrive from then on, not only the earlier failures.
  let driveKeysPromise: Promise<Uint8Array[]> = statusPromise.then((status) =>
    status.kind === "ready" ? status.keyring.map((entry) => entry.conversationKey) : [],
  );
  // Report the moment resolution settles — success or failure, we're no
  // longer blocked on it — with the full verdict so the UI can distinguish
  // a proven-empty drive from a genuinely unresolved one. Not gated on
  // `stopped`: callers may want to know the status even if the component
  // unmounted a moment later, and firing this has no side effect beyond the
  // callback itself.
  void statusPromise.then((status) => handlers.onKeyStatus?.(status));

  let stopped = false;

  // Register with the shared store — it replays whatever's already known
  // immediately (see fileIndexStore.subscribe), so a relayRefresh-triggered
  // resubscribe shows the correct current state right away instead of
  // waiting for this instance's own cache/network replay to catch back up.
  const unsubscribeStore = fileIndexStore.subscribe(handlers.onFiles);

  // A drive that's empty because every event failed to decrypt looks
  // identical, from the UI, to a drive that's genuinely empty — the per-event
  // line below is debug-only and Chrome hides it by default. Track a count so
  // there's at least one visible signal something is wrong, without spamming
  // a warning per event on a large drive with a few legitimately stale ones.
  let skippedCount = 0;
  let lastWarnedSkippedCount = 0;

  const processEvent = async (event: Event) => {
    const dTag = event.tags.find((t: string[]) => t[0] === "d");
    const id = dTag?.[1];
    if (!id) return;

    // The Drive Key event and shared-file/container events (services/sharing.ts)
    // are also kind-34578, same author, but carry a `t` tag other than "files"
    // — encrypted under a different key entirely, so they'd never decrypt here
    // and would otherwise inflate skippedCount into a false "wrong Drive Key"
    // warning below. A MISSING `t` tag is left alone: some legacy events
    // predate the tag and must still reach the decrypt attempt below.
    const tTag = event.tags.find((t: string[]) => t[0] === "t")?.[1];
    if (tTag && tTag !== "files") return;

    const driveConversationKeys = await driveKeysPromise;

    let metadata: FileMetadata | null = null;
    try {
      metadata = withAppFields(decryptMetadataWithDriveKey(event.content, driveConversationKeys), id);
    } catch (e) {
      skippedCount++;
      console.debug("[FileIndex] Skipping undecryptable event:", event.id, e);
    }

    // Record even failed decrypts so an older, decryptable version of the
    // same id can't resurrect a file the newest event superseded — the store
    // itself enforces the created_at monotonicity, regardless of `stopped`.
    // The raw event is retained on failure so a key arriving later (see the
    // onDriveKeysChanged retry below) can revisit it without a reload.
    fileIndexStore.write(id, event.created_at, metadata, event);
  };

  // Serialize event processing: decryption awaits the keyring, so a simple
  // promise chain keeps ordering deterministic.
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => {
    queue = queue.then(work).catch((e) => {
      console.error("[FileIndex] Event processing failed", e);
    });
  };

  // Additive subscriptions, never re-subscribe: tearing down and re-declaring
  // a dataLayer.observe would re-EOSE (risking a dropped live event in the gap
  // and a duplicate onReady fire). Instead each new batch of drive pubkeys
  // gets its own observe; the shared store's created_at guard already dedups
  // replay across all of them.
  const handles: Array<{ unobserve: () => void }> = [];
  const subscribedAuthors = new Set<string>();
  let readyFired = false;

  const subscribeAuthors = (authors: string[]) => {
    if (stopped) return;
    const fresh = authors.filter((a) => a && !subscribedAuthors.has(a));
    if (fresh.length === 0) return;
    fresh.forEach((a) => subscribedAuthors.add(a));

    handles.push(
      dataLayer.observe(
        // Deliberately NOT filtered by `#t` here — some legacy events predate
        // the `t` tag entirely (see isLegacyFile in types/metadata.ts) and
        // must still reach processEvent below, which is
        // where non-file events (Drive Key, shared-file/container — see
        // services/sharing.ts) are actually excluded, by their own `t` tag.
        [{ kinds: [METADATA_KIND], authors: fresh }],
        {
          onEvent: (event: Event) => {
            if (stopped) return;
            enqueue(() => processEvent(event));
          },
          onEose: () => {
            if (stopped) return;
            enqueue(async () => {
              fileIndexStore.refresh();
              // The success path was previously silent — the only console
              // signal was a warning on decrypt failure, so "did the relay
              // sync actually run" was indistinguishable from "the drive is
              // just empty" without opening the network tab. This fires once
              // per author batch's first EOSE (readyFired below still guards
              // onReady from firing more than once for the whole subscription).
              console.log(
                `[FileIndex] Relay sync complete for [${Array.from(subscribedAuthors).join(", ")}].`,
              );
              if (!readyFired) {
                readyFired = true;
                fileIndexEoseReached = true;
                handlers.onReady?.();
              }
              if (skippedCount > lastWarnedSkippedCount) {
                lastWarnedSkippedCount = skippedCount;
                console.warn(
                  `[FileIndex] ${skippedCount} file-index event(s) could not be decrypted under ` +
                    `[${Array.from(subscribedAuthors).join(", ")}] — an empty or incomplete drive ` +
                    `may mean the wrong Drive Key is subscribed, not that the drive is actually empty.`,
                );
                handlers.onDecryptFailures?.(skippedCount);
              }
            });
          },
        },
      ),
    );
  };

  // 1. Cached drive pubkeys — localStorage only, no signer, resolves in ms.
  void getCachedDrivePubkeys(identityPubkey).then(subscribeAuthors).catch(() => {});

  // 2. Authoritative keyring — may block on a signer nip44Decrypt on a cold
  //    start with no cache. Adds anything the cache missed (first run, or a
  //    key rotated on another device since the cache was last written).
  void getDriveKeyPubkeys().then(subscribeAuthors).catch((e) => {
    console.warn("[FileIndex] Could not resolve Drive Key pubkeys", e);
  });

  // 3. A warm-cache getDriveKeyRing() returns immediately and reconciles with
  //    relays in the background — if that reconciliation finds a pubkey #2's
  //    lookup above missed (this device cached a stale/incomplete key set),
  //    nothing else re-declares the author filter. Without this, files under
  //    the real key are silently never requested — the subscription EOSEs
  //    clean and just never asked about the right author. subscribeAuthors is
  //    additive and self-dedupes, so calling it again here is always safe.
  const unsubscribeDriveKeysChanged = onDriveKeysChanged(() => {
    if (stopped) return;
    void getDriveKeyPubkeys().then(subscribeAuthors).catch((e) => {
      console.warn("[FileIndex] Could not resolve updated Drive Key pubkeys", e);
    });

    // New events decrypt under the new keyring, and the UI learns the drive
    // is now ready (e.g. a first key was just created, or a sync recovered
    // one while the drive was showing as unresolved).
    const freshStatus = getDriveKeyStatus();
    driveKeysPromise = freshStatus.then(
      (status) => (status.kind === "ready" ? status.keyring.map((entry) => entry.conversationKey) : []),
      () => [],
    );
    void freshStatus.then(
      (status) => {
        if (!stopped) handlers.onKeyStatus?.(status);
      },
      () => {},
    );

    // A key that arrives AFTER an event already failed to decrypt under it —
    // the exact case this whole listener exists for: getting subscribeAuthors
    // to re-declare interest above does nothing for events that already
    // streamed through and failed, since a standing observe never replays
    // what it's already delivered. Re-decrypt every retained failure against
    // the now-current keyring; fileIndexStore.write's equal-timestamp upgrade
    // path is what lets a success here actually replace the earlier null.
    void enqueue(async () => {
      const failed = fileIndexStore.getFailedEvents();
      if (failed.length === 0) return;

      const status = await getDriveKeyStatus().catch(() => null);
      if (!status || status.kind !== "ready") return;
      const freshKeys = status.keyring.map((entry) => entry.conversationKey);

      let recovered = 0;
      for (const event of failed) {
        if (stopped) return;
        const dTag = event.tags.find((t: string[]) => t[0] === "d");
        const id = dTag?.[1];
        if (!id) continue;
        try {
          const metadata = withAppFields(decryptMetadataWithDriveKey(event.content, freshKeys), id);
          fileIndexStore.write(id, event.created_at, metadata, event);
          recovered++;
        } catch {
          // Still can't read it under the new key set either — leave it
          // retained for the next onDriveKeysChanged.
        }
      }
      if (recovered > 0) {
        // Each successful write() above already called emit() itself —
        // nothing further to do here besides the log.
        console.log(`[FileIndex] Recovered ${recovered} previously-undecryptable file(s) under a newly-arrived Drive Key`);
      }
    });
  });

  return () => {
    stopped = true;
    fileIndexEoseReached = false;
    handles.forEach((h) => h.unobserve());
    unsubscribeStore();
    unsubscribeDriveKeysChanged();
  };
}

/**
 * Builds and signs the kind-34578 metadata event, but does NOT publish it.
 * Signed with the Drive Key (not the identity signer) — this costs zero user
 * approval prompts, since the Drive Key is a locally-held secp256k1 keypair.
 * Split out so callers (e.g. an Android foreground handoff) can build+sign
 * synchronously and publish later, possibly from a background context.
 */
export async function buildSignedMetadataEvent(metadata: FileMetadata): Promise<Event> {
  // Resolve the active key ONCE — encrypting and signing with independently
  // resolved "active key" lookups risks a background key-rotation landing
  // between them, encrypting under key A but authoring under key B.
  const key = await getActiveDriveKey();

  return finalizeEvent(
    {
      kind: METADATA_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ["d", metadata.id],
        ["t", "files"],
        ["client", CLIENT_TAG],
        ["encrypted", "nip44"],
      ],
      content: nip44.v2.encrypt(JSON.stringify(metadata), key.conversationKey),
    },
    hexToBytes(key.secretKeyHex),
  );
}

export async function saveFileMetadata(metadata: FileMetadata): Promise<PublishResult> {
  // Signed with the Drive Key above — no signer/extension prompt.
  const signedEvent = await buildSignedMetadataEvent(metadata);
  // Reflect it through the shared store immediately, using the exact
  // created_at just signed — before the network publish, not after — so the
  // UI shows the edit right away, and this event's own echo (once it round-
  // trips through the relay) is a no-op against the store's created_at guard
  // rather than a race.
  fileIndexStore.write(metadata.id, signedEvent.created_at, metadata);
  await enqueueMetadataEvent(signedEvent, metadata.name);
  return publishAndDequeue(signedEvent);
}

export async function deleteFileMetadata(_hash: string, currentMetadata: FileMetadata): Promise<void> {
  const deletedMetadata: FileMetadata = {
    ...currentMetadata,
    deleted: true,
  };
  // The tombstone republish is what deletion actually relies on — relays are
  // not obligated to honor NIP-09, so it must land regardless of the request
  // below. The deletion request itself is fire-and-forget on top of it.
  await saveFileMetadata(deletedMetadata);
  const key = await getActiveDriveKey();
  void publishDeletionRequest(
    [`${METADATA_KIND}:${key.publicKey}:${currentMetadata.id}`],
    `Deleted ${currentMetadata.name}`,
  );
}

export function extractFolders(files: FileMetadata[]): string[] {
  const folders = new Set<string>();
  folders.add("/");

  for (const file of files) {
    // `folder: string` is only a TS-level promise — a real decrypted event
    // from before this field existed (or any malformed metadata) can lack
    // it despite having a valid `id` and passing isLegacyFile. Uncaught, this
    // throws inside the render-time useMemo that calls this function
    // (FileIndexProvider's `folders`), which blanks the entire app rather
    // than just this one file's folder — so this file is treated as living
    // at the root instead of crashing the whole list over one bad event.
    if (!file.folder) continue;
    const parts = file.folder.split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current += "/" + part;
      folders.add(current);
    }
  }

  return Array.from(folders).sort();
}
