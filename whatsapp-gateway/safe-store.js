import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { Mutex } from "async-mutex";

const activeAuthOps = new Map();
const authFileLocks = new Map();
const folderBatchLocks = new Map();
let txSequenceCounter = 0;

function nextBatchId() {
  txSequenceCounter += 1;
  return `${Date.now()}-${String(txSequenceCounter).padStart(8, "0")}-${crypto.randomBytes(4).toString("hex")}`;
}

function readContainerBootId() {
  try {
    if (fs.existsSync("/proc/sys/kernel/random/boot_id")) {
      return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
    }
  } catch {
    // Non-Linux host
  }
  return null;
}

function computeOperationsChecksum(operations, BufferJSON) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(operations, BufferJSON?.replacer || null))
    .digest("hex");
}

async function fsyncDirectoryBestEffort(dirPath) {
  let dirHandle = null;
  try {
    dirHandle = await fsp.open(dirPath, "r");
    await dirHandle.sync();
  } catch {
    // Directory fsync is unsupported on Windows and some container overlays
  } finally {
    if (dirHandle) {
      await dirHandle.close().catch(() => {});
    }
  }
}

function getAuthFileLock(filePath) {
  let mutex = authFileLocks.get(filePath);
  if (!mutex) {
    mutex = new Mutex();
    authFileLocks.set(filePath, mutex);
  }
  return mutex;
}

function getFolderBatchLock(folder) {
  const key = path.resolve(String(folder || ""));
  let mutex = folderBatchLocks.get(key);
  if (!mutex) {
    mutex = new Mutex();
    folderBatchLocks.set(key, mutex);
  }
  return mutex;
}

function trackAuthOp(promise, folder = null) {
  const normalizedFolder = folder ? path.resolve(String(folder)) : null;
  activeAuthOps.set(promise, normalizedFolder);
  return promise.finally(() => {
    activeAuthOps.delete(promise);
  });
}

export function clearAuthFolderLocks(folder) {
  if (!folder) return;
  const resolved = path.resolve(String(folder));
  const prefix = `${resolved}${path.sep}`;
  for (const [filePath, mutex] of authFileLocks.entries()) {
    if ((filePath === resolved || filePath.startsWith(prefix)) && !mutex.isLocked?.()) {
      authFileLocks.delete(filePath);
    }
  }
  const batchMutex = folderBatchLocks.get(resolved);
  if (batchMutex && !batchMutex.isLocked?.()) {
    folderBatchLocks.delete(resolved);
  }
}

function uniqueTempPath(filePath) {
  return `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
}

export class CorruptAuthFileError extends Error {
  constructor(fileName, backupPath, cause) {
    super(`Corrupted session file '${fileName}' preserved cleanly${backupPath ? ` at ${path.basename(backupPath)}` : ""}`);
    this.name = "CorruptAuthFileError";
    this.fileName = fileName;
    this.backupPath = backupPath || null;
    this.cause = cause;
  }
}

export function atomicWriteFileSync(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = uniqueTempPath(filePath);
  let fd = null;
  try {
    fd = fs.openSync(tempPath, "w", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    try {
      fs.fsyncSync(fd);
    } catch {
      // Some virtual filesystems do not implement fsync on regular files
    }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
    } catch {}
    throw error;
  }
}

export function atomicWriteJsonSync(filePath, data, spaces = 2) {
  atomicWriteFileSync(filePath, JSON.stringify(data, null, spaces));
}

export async function atomicWriteFileAsync(filePath, content, { folder = null, track = true } = {}) {
  const targetFolder = folder || path.dirname(filePath);
  const work = (async () => {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    const tempPath = uniqueTempPath(filePath);
    let handle = null;
    try {
      handle = await fsp.open(tempPath, "w", 0o600);
      await handle.writeFile(content, "utf8");
      try {
        await handle.sync();
      } catch {
        // Ignore EPERM/EINVAL on virtual or bind mounts during tests
      }
      await handle.close();
      handle = null;
      await fsp.rename(tempPath, filePath);
    } catch (error) {
      if (handle) {
        try {
          await handle.close();
        } catch {}
      }
      try {
        await fsp.unlink(tempPath);
      } catch {}
      throw error;
    }
  })();
  return track ? trackAuthOp(work, targetFolder) : work;
}

export async function atomicWriteJsonAsync(
  filePath,
  data,
  { replacer = null, spaces = 0, folder = null, track = true } = {},
) {
  const serialized = JSON.stringify(data, replacer, spaces);
  return atomicWriteFileAsync(filePath, serialized, { folder, track });
}

export function preserveCorruptFileSync(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const corruptPath = `${filePath}.corrupt.${Date.now()}`;
  try {
    fs.copyFileSync(filePath, corruptPath);
    return corruptPath;
  } catch {
    return null;
  }
}

export async function preserveCorruptFileAsync(filePath) {
  try {
    await fsp.access(filePath);
  } catch {
    return null;
  }
  const corruptPath = `${filePath}.corrupt.${Date.now()}`;
  try {
    await fsp.copyFile(filePath, corruptPath);
    return corruptPath;
  } catch {
    return null;
  }
}

export function fixAuthFileName(file) {
  return String(file || "").replace(/\//g, "__").replace(/:/g, "-");
}

export function hasRegisteredCredentials(sessionDir) {
  const credsPath = path.join(sessionDir, "creds.json");
  if (!fs.existsSync(credsPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(credsPath, "utf8"));
    return Boolean(parsed && (parsed.registered === true || parsed.me?.id));
  } catch {
    // Do not auto-connect or clobber when creds.json is unreadable
    return false;
  }
}

export async function flushPendingAuthWrites(targetFolder = null) {
  const resolvedTarget = targetFolder ? path.resolve(String(targetFolder)) : null;
  const prefix = resolvedTarget ? `${resolvedTarget}${path.sep}` : null;
  while (true) {
    const pending = [];
    for (const [promise, opFolder] of activeAuthOps.entries()) {
      if (
        !resolvedTarget ||
        !opFolder ||
        opFolder === resolvedTarget ||
        opFolder.startsWith(prefix) ||
        resolvedTarget.startsWith(`${opFolder}${path.sep}`)
      ) {
        pending.push(promise);
      }
    }
    if (pending.length === 0) break;
    await Promise.allSettled(pending);
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Acquires an exclusive instance lock on sessionsRoot so duplicate gateway containers
 * or processes never mount and mutate the same Signal auth directory concurrently.
 */
export async function acquireGatewayVolumeLock(
  sessionsRoot,
  {
    leaseTtlMs = 20000,
    waitMs = 25000,
    allowForceTakeoverAfterStale = true,
    onLeaseLost = null,
    isShuttingDown = null,
  } = {},
) {
  await fsp.mkdir(sessionsRoot, { recursive: true });
  const lockPath = path.join(sessionsRoot, ".gateway-owner.lock");
  const epochPath = path.join(sessionsRoot, ".gateway-owner.epoch");
  const ownerToken = crypto.randomUUID();
  const hostname = os.hostname();
  const bootId = readContainerBootId();
  const replicaId = process.env.RAILWAY_REPLICA_ID || null;
  const deploymentId = process.env.RAILWAY_DEPLOYMENT_ID || null;
  const heartbeatIntervalMs = Math.max(1000, Math.floor(leaseTtlMs / 3));
  const deadline = Date.now() + Math.max(0, waitMs);

  let highestObservedEpoch = 0;
  try {
    const epochParsed = JSON.parse(await fsp.readFile(epochPath, "utf8"));
    if (Number.isInteger(epochParsed?.fencingEpoch) && epochParsed.fencingEpoch > highestObservedEpoch) {
      highestObservedEpoch = epochParsed.fencingEpoch;
    }
  } catch {
    // No monotonic epoch file yet
  }

  while (true) {
    if (typeof isShuttingDown === "function" && isShuttingDown()) {
      const abortError = new Error("Volume lock acquisition aborted during shutdown.");
      abortError.code = "GATEWAY_SHUTTING_DOWN";
      throw abortError;
    }

    try {
      const existingRaw = await fsp.readFile(lockPath, "utf8");
      const existingParsed = JSON.parse(existingRaw);
      if (Number.isInteger(existingParsed?.fencingEpoch) && existingParsed.fencingEpoch > highestObservedEpoch) {
        highestObservedEpoch = existingParsed.fencingEpoch;
      }
    } catch {
      // No valid prior lock
    }

    const now = Date.now();
    const fencingEpoch = highestObservedEpoch + 1;
    const lockPayload = {
      ownerToken,
      fencingEpoch,
      pid: process.pid,
      hostname,
      ...(bootId ? { bootId } : {}),
      ...(replicaId ? { replicaId } : {}),
      ...(deploymentId ? { deploymentId } : {}),
      leaseTtlMs,
      heartbeatIntervalMs,
      acquiredAt: new Date(now).toISOString(),
      heartbeatAt: new Date(now).toISOString(),
      expiresAt: now + leaseTtlMs,
    };

    try {
      const fd = await fsp.open(lockPath, "wx", 0o600);
      await fd.writeFile(JSON.stringify(lockPayload, null, 2), "utf8");
      try {
        await fd.sync();
      } catch {
        // Ignore on filesystems without fsync
      }
      await fd.close();
      await atomicWriteJsonAsync(
        epochPath,
        { fencingEpoch, updatedAt: lockPayload.acquiredAt },
        { track: false },
      ).catch(() => {});
      await fsyncDirectoryBestEffort(sessionsRoot);
      return createLockHandle(lockPath, lockPayload, leaseTtlMs, { onLeaseLost });
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;

      let existing = null;
      let existingCorrupt = false;
      try {
        existing = JSON.parse(await fsp.readFile(lockPath, "utf8"));
        if (Number.isInteger(existing?.fencingEpoch) && existing.fencingEpoch > highestObservedEpoch) {
          highestObservedEpoch = existing.fencingEpoch;
        }
      } catch (readErr) {
        if (readErr?.code !== "ENOENT") {
          existingCorrupt = true;
        } else {
          continue;
        }
      }

      const staleByTime = !existingCorrupt && (!existing?.expiresAt || Number(existing.expiresAt) <= Date.now());
      const sameHostDeadPid =
        !existingCorrupt &&
        existing?.hostname === hostname &&
        Number.isInteger(existing?.pid) &&
        existing.pid !== process.pid &&
        !isProcessAlive(existing.pid);

      // If lock file itself was left truncated on disk, preserve/clear only if older than 2s
      let staleCorrupt = false;
      if (existingCorrupt) {
        const st = await fsp.stat(lockPath).catch(() => null);
        if (!st || Date.now() - st.mtimeMs > 2000) {
          staleCorrupt = true;
        }
      }

      if ((staleByTime && allowForceTakeoverAfterStale) || sameHostDeadPid || staleCorrupt) {
        try {
          await fsp.unlink(lockPath);
        } catch {}
        continue;
      }

      if (Date.now() >= deadline) {
        const holder = existing
          ? `pid=${existing.pid} host=${existing.hostname} epoch=${existing.fencingEpoch || 0} expiresAt=${new Date(existing.expiresAt).toISOString()}`
          : "unknown holder";
        const lockError = new Error(
          `Exclusive WhatsApp sessions lock held by another active gateway instance (${holder}). Ensure single replica deployment.`,
        );
        lockError.code = "GATEWAY_LOCK_HELD";
        throw lockError;
      }

      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

function createLockHandle(lockPath, initialPayload, leaseTtlMs, { onLeaseLost = null } = {}) {
  let released = false;
  let ownershipLost = false;
  let currentExpiresAt = initialPayload.expiresAt;
  let consecutiveRenewFailures = 0;
  const { ownerToken, fencingEpoch } = initialPayload;
  const heartbeatIntervalMs =
    initialPayload.heartbeatIntervalMs || Math.max(1000, Math.floor(leaseTtlMs / 3));

  const markOwnershipLost = (reason) => {
    if (ownershipLost || released) return;
    ownershipLost = true;
    globalThis.clearInterval(timer);
    if (typeof onLeaseLost === "function") {
      try {
        onLeaseLost(reason);
      } catch {
        // Never allow callback exceptions inside timer
      }
    }
  };

  const isOwned = () => {
    if (released || ownershipLost) return false;
    if (Date.now() >= currentExpiresAt) {
      markOwnershipLost("lease_expired");
      return false;
    }
    try {
      const disk = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (
        disk?.ownerToken !== ownerToken ||
        disk?.fencingEpoch !== fencingEpoch ||
        !Number.isFinite(Number(disk?.expiresAt)) ||
        Number(disk.expiresAt) <= Date.now()
      ) {
        markOwnershipLost("fencing_mismatch");
        return false;
      }
      return true;
    } catch {
      markOwnershipLost("lock_unreadable");
      return false;
    }
  };

  const renew = async () => {
    if (released || ownershipLost) return false;
    const renewStartedAt = Date.now();
    if (renewStartedAt >= currentExpiresAt) {
      markOwnershipLost("lease_expired_before_renew");
      return false;
    }

    try {
      const disk = JSON.parse(await fsp.readFile(lockPath, "utf8"));
      if (disk?.ownerToken !== ownerToken || disk?.fencingEpoch !== fencingEpoch) {
        markOwnershipLost("lock_preempted");
        return false;
      }

      const nextExpiresAt = renewStartedAt + leaseTtlMs;
      await atomicWriteJsonAsync(
        lockPath,
        {
          ...disk,
          heartbeatAt: new Date(renewStartedAt).toISOString(),
          expiresAt: nextExpiresAt,
        },
        { track: false },
      );

      // Verify our epoch still stands on disk immediately after rename
      const afterWrite = JSON.parse(await fsp.readFile(lockPath, "utf8"));
      if (afterWrite?.ownerToken !== ownerToken || afterWrite?.fencingEpoch !== fencingEpoch) {
        markOwnershipLost("lock_preempted_during_renew");
        return false;
      }

      currentExpiresAt = nextExpiresAt;
      consecutiveRenewFailures = 0;
      return true;
    } catch {
      consecutiveRenewFailures += 1;
      if (Date.now() >= currentExpiresAt - Math.min(1500, Math.floor(leaseTtlMs / 4))) {
        markOwnershipLost(`renewal_failed_before_expiry:${consecutiveRenewFailures}`);
      }
      return false;
    }
  };

  const timer = globalThis.setInterval(() => {
    if (!released && !ownershipLost && Date.now() >= currentExpiresAt - Math.min(1000, Math.floor(leaseTtlMs / 5))) {
      void renew().then((ok) => {
        if (!ok && Date.now() >= currentExpiresAt) {
          markOwnershipLost("heartbeat_missed_deadline");
        }
      });
      return;
    }
    void renew();
  }, heartbeatIntervalMs);
  timer.unref?.();

  const release = async () => {
    if (released) return;
    released = true;
    globalThis.clearInterval(timer);
    if (ownershipLost) return;
    try {
      const disk = JSON.parse(await fsp.readFile(lockPath, "utf8"));
      if (disk?.ownerToken === ownerToken && disk?.fencingEpoch === fencingEpoch) {
        await fsp.unlink(lockPath);
      }
    } catch {}
  };

  return {
    ownerToken,
    fencingEpoch,
    lockPath,
    get expiresAt() {
      return currentExpiresAt;
    },
    get ownershipLost() {
      return ownershipLost;
    },
    isOwned,
    renew,
    release,
  };
}

/**
 * Atomic, serialized, generation-fenced, journaled replacement for Baileys useMultiFileAuthState
 * preserving exact Baileys 6.7.x directory layout and BufferJSON encoding.
 */
export async function createSafeMultiFileAuthState(
  folder,
  { initAuthCreds, BufferJSON, proto, canWrite = null, onWriteFailure = null } = {},
) {
  const folderInfo = await fsp.stat(folder).catch(() => null);
  if (folderInfo) {
    if (!folderInfo.isDirectory()) {
      throw new Error(`Expected auth directory at ${folder}`);
    }
  } else {
    await fsp.mkdir(folder, { recursive: true });
  }

  const resolvedFolder = path.resolve(folder);
  const batchMutex = getFolderBatchLock(resolvedFolder);

  const assertWritable = () => {
    if (typeof canWrite === "function" && !canWrite()) {
      return false;
    }
    return true;
  };

  const reportFailure = (err, file) => {
    if (typeof onWriteFailure === "function") {
      try {
        onWriteFailure(err, file);
      } catch {}
    }
  };

  const writeDataUnlocked = async (data, file, { checkWritable = true } = {}) => {
    const fileName = fixAuthFileName(file);
    const filePath = path.join(resolvedFolder, fileName);
    const mutex = getAuthFileLock(filePath);
    return mutex.runExclusive(async () => {
      if (checkWritable && !assertWritable()) return;
      try {
        await atomicWriteJsonAsync(filePath, data, {
          replacer: BufferJSON.replacer,
          spaces: 0,
          folder: resolvedFolder,
          track: false,
        });
      } catch (err) {
        reportFailure(err, fileName);
        throw err;
      }
    });
  };

  const readDataUnlocked = async (file, { requiredClean = true } = {}) => {
    const fileName = fixAuthFileName(file);
    const filePath = path.join(resolvedFolder, fileName);
    const mutex = getAuthFileLock(filePath);
    return mutex.runExclusive(async () => {
      let raw;
      try {
        raw = await fsp.readFile(filePath, { encoding: "utf8" });
      } catch (err) {
        if (err?.code === "ENOENT") return null;
        throw err;
      }

      try {
        return JSON.parse(raw, BufferJSON.reviver);
      } catch (parseErr) {
        const backupPath = await preserveCorruptFileAsync(filePath);
        if (requiredClean) {
          throw new CorruptAuthFileError(fileName, backupPath, parseErr);
        }
        return null;
      }
    });
  };

  const removeDataUnlocked = async (file, { checkWritable = true } = {}) => {
    const fileName = fixAuthFileName(file);
    const filePath = path.join(resolvedFolder, fileName);
    const mutex = getAuthFileLock(filePath);
    return mutex.runExclusive(async () => {
      if (checkWritable && !assertWritable()) return;
      try {
        await fsp.unlink(filePath);
      } catch (err) {
        if (err?.code !== "ENOENT") {
          reportFailure(err, fileName);
          throw err;
        }
      }
    });
  };

  const applyJournalOperations = async (operations, { checkWritable = false } = {}) => {
    for (const op of operations) {
      if (op?.action === "write" && op.file) {
        await writeDataUnlocked(op.value, op.file, { checkWritable });
      } else if (op?.action === "delete" && op.file) {
        await removeDataUnlocked(op.file, { checkWritable });
      }
    }
    await fsyncDirectoryBestEffort(resolvedFolder);
  };

  // Recover interrupted multi-key transaction journals and sweep stale temp files cleanly under batchMutex
  await flushPendingAuthWrites(resolvedFolder);
  await trackAuthOp(
    batchMutex.runExclusive(async () => {
      const existingEntries = await fsp.readdir(resolvedFolder).catch(() => []);

      // Clean leftover orphaned temp files from an ungraceful container crash
      for (const entryName of existingEntries) {
        if (entryName.includes(".tmp.")) {
          await fsp.unlink(path.join(resolvedFolder, entryName)).catch(() => {});
        }
      }

      const journalCandidates = existingEntries
        .filter((name) => name.startsWith(".tx-journal.") && name.endsWith(".json"))
        .map((name) => {
          const journalPath = path.join(resolvedFolder, name);
          return { name, journalPath };
        });

      const parsedJournals = [];
      for (const candidate of journalCandidates) {
        try {
          const raw = await fsp.readFile(candidate.journalPath, "utf8");
          const journal = JSON.parse(raw, BufferJSON.reviver);
          if (!Array.isArray(journal?.operations)) {
            throw new Error("Malformed journal operations array");
          }
          if (journal.checksum) {
            const expectedChecksum = computeOperationsChecksum(journal.operations, BufferJSON);
            if (journal.checksum !== expectedChecksum) {
              throw new Error("Journal checksum mismatch");
            }
          }
          parsedJournals.push({
            ...candidate,
            journal,
            createdAtMs:
              Number.isFinite(Number(journal.createdAtMs))
                ? Number(journal.createdAtMs)
                : Date.parse(journal.createdAt || "") || 0,
            txSeq: Number(journal.txSequence || 0),
          });
        } catch (journalErr) {
          const backup = await preserveCorruptFileAsync(candidate.journalPath);
          await fsp.unlink(candidate.journalPath).catch(() => {});
          reportFailure(journalErr, candidate.name);
          console.warn(
            `[SafeAuth] Preserved incomplete journal ${candidate.name}${backup ? ` at ${path.basename(backup)}` : ""}:`,
            journalErr?.message || journalErr,
          );
        }
      }

      parsedJournals.sort(
        (a, b) =>
          a.createdAtMs - b.createdAtMs ||
          a.txSeq - b.txSeq ||
          a.name.localeCompare(b.name),
      );

      for (const item of parsedJournals) {
        if (!assertWritable()) {
          throw new Error("Cannot recover Signal auth journals while storage ownership is fenced");
        }
        await applyJournalOperations(item.journal.operations, { checkWritable: false });
        await fsp.unlink(item.journalPath).catch((err) => {
          if (err?.code !== "ENOENT") throw err;
        });
        await fsyncDirectoryBestEffort(resolvedFolder);
      }
    }),
    resolvedFolder,
  );

  const existingCreds = await batchMutex.runExclusive(() =>
    readDataUnlocked("creds.json", { requiredClean: true }),
  );
  const creds = existingCreds || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) =>
          batchMutex.runExclusive(async () => {
            const data = {};
            await Promise.all(
              ids.map(async (id) => {
                let value = await readDataUnlocked(`${type}-${id}.json`, { requiredClean: true });
                if (type === "app-state-sync-key" && value) {
                  value = proto.Message.AppStateSyncKeyData.fromObject(value);
                }
                data[id] = value;
              }),
            );
            return data;
          }),
        set: async (data) => {
          const operations = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const file = `${category}-${id}.json`;
              operations.push(
                value ? { action: "write", file, value } : { action: "delete", file },
              );
            }
          }
          if (operations.length === 0) return;

          return trackAuthOp(
            batchMutex.runExclusive(async () => {
              // Fence strictly BEFORE writing journal or mutating any key file (never abort half-way)
              if (!assertWritable()) return;
              const batchId = nextBatchId();
              const txSeq = txSequenceCounter;
              const createdAtMs = Date.now();
              const journalPath = path.join(resolvedFolder, `.tx-journal.${batchId}.json`);
              const journalPayload = {
                version: 2,
                batchId,
                txSequence: txSeq,
                createdAtMs,
                createdAt: new Date(createdAtMs).toISOString(),
                checksum: computeOperationsChecksum(operations, BufferJSON),
                operations,
              };
              await atomicWriteJsonAsync(
                journalPath,
                journalPayload,
                { replacer: BufferJSON.replacer, spaces: 0, folder: resolvedFolder, track: false },
              );
              try {
                // Once committed to the atomic journal, apply the full batch deterministically
                // so a multi-key update is never left half-written without its recovery journal.
                await applyJournalOperations(operations, { checkWritable: false });
                await fsp.unlink(journalPath).catch((unlinkErr) => {
                  if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
                });
                await fsyncDirectoryBestEffort(resolvedFolder);
              } catch (err) {
                reportFailure(err, `.tx-journal.${batchId}`);
                throw err;
              }
            }),
            resolvedFolder,
          );
        },
      },
    },
    saveCreds: async () =>
      trackAuthOp(
        batchMutex.runExclusive(async () => writeDataUnlocked(creds, "creds.json", { checkWritable: true })),
        resolvedFolder,
      ),
  };
}

/**
 * Persistent atomic send-idempotency store to prevent duplicate WhatsApp deliveries
 * across CRM timeouts, proxy 502 retries, or concurrent requests.
 */
export function createIdempotencyStore(
  storePath,
  { ttlMs = 24 * 60 * 60 * 1000, maxEntries = 2000, canWrite = null } = {},
) {
  const writeMutex = new Mutex();
  const inFlight = new Map();
  let cache = null;

  function load() {
    if (cache) return cache;
    cache = new Map();
    if (!fs.existsSync(storePath)) return cache;
    try {
      const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
      const now = Date.now();
      for (const [key, entry] of Object.entries(parsed?.entries || {})) {
        if (entry && (!entry.expiresAt || entry.expiresAt > now)) {
          cache.set(key, entry);
        }
      }
    } catch (err) {
      const backup = preserveCorruptFileSync(storePath);
      console.error(`[Idempotency] Corrupt idempotency store preserved${backup ? ` at ${path.basename(backup)}` : ""}:`, err.message);
    }
    return cache;
  }

  function prune() {
    const map = load();
    const now = Date.now();
    for (const [key, entry] of map.entries()) {
      if (entry.expiresAt && entry.expiresAt <= now) map.delete(key);
    }
    while (map.size > maxEntries) {
      const oldestKey = map.keys().next().value;
      map.delete(oldestKey);
    }
  }

  async function persist() {
    return writeMutex.runExclusive(async () => {
      if (typeof canWrite === "function" && !canWrite()) return false;
      prune();
      const map = load();
      const entries = Object.fromEntries(map.entries());
      await atomicWriteJsonAsync(storePath, { version: 1, entries }, { spaces: 0, track: false });
      return true;
    });
  }

  return {
    get(rawKey, scope = {}) {
      const key = String(rawKey || "").trim();
      if (!key) return null;
      prune();
      const entry = load().get(key) || null;
      if (!entry) return null;
      if (scope?.accountId && entry.accountId && entry.accountId !== scope.accountId) {
        return null;
      }
      return entry;
    },
    async run(rawKey, arg2, arg3 = null) {
      let meta = {};
      let executor;
      if (typeof arg2 === "function") {
        executor = arg2;
        meta = typeof arg3 === "object" && arg3 !== null ? arg3 : {};
      } else {
        meta = typeof arg2 === "object" && arg2 !== null ? arg2 : {};
        executor = arg3;
      }
      const key = String(rawKey || "").trim();
      if (!key) return executor();

      const assertNoConflict = (existingMeta = {}) => {
        if (meta.accountId && existingMeta.accountId && meta.accountId !== existingMeta.accountId) {
          throw Object.assign(
            new Error("Idempotency key conflict: different WhatsApp account."),
            { status: 409, code: "IDEMPOTENCY_CONFLICT", conflict: true },
          );
        }
        if (meta.payloadHash && existingMeta.payloadHash && meta.payloadHash !== existingMeta.payloadHash) {
          throw Object.assign(
            new Error("Idempotency key conflict: message payload differs from original request."),
            { status: 409, code: "IDEMPOTENCY_CONFLICT", conflict: true },
          );
        }
        if (meta.recipient && existingMeta.recipient && meta.recipient !== existingMeta.recipient) {
          throw Object.assign(
            new Error("Idempotency key conflict: recipient differs from original request."),
            { status: 409, code: "IDEMPOTENCY_CONFLICT", conflict: true },
          );
        }
      };

      const existing = this.get(key);
      if (existing) {
        assertNoConflict({
          accountId: existing.accountId || existing.result?.accountId,
          payloadHash: existing.payloadHash,
          recipient: existing.recipient,
        });
        return { ...existing.result, deduplicated: true };
      }

      if (inFlight.has(key)) {
        const entry = inFlight.get(key);
        assertNoConflict(entry.meta);
        const res = await entry.promise;
        return { ...res, deduplicated: true };
      }

      const promise = (async () => {
        const result = await executor();
        if (result?.success !== false) {
          const map = load();
          map.set(key, {
            key,
            status: "SENT",
            recordedAt: new Date().toISOString(),
            expiresAt: Date.now() + ttlMs,
            accountId: meta.accountId || result?.accountId || null,
            recipient: meta.recipient || null,
            messageType: meta.messageType || null,
            payloadHash: meta.payloadHash || null,
            result: {
              success: true,
              id: result?.id || null,
              timestamp: result?.timestamp || null,
              accountId: result?.accountId || meta.accountId || null,
            },
          });
          await persist();
        }
        return result;
      })();

      inFlight.set(key, { promise, meta });
      try {
        return await promise;
      } finally {
        if (inFlight.get(key)?.promise === promise) {
          inFlight.delete(key);
        }
      }
    },
    async flush({ waitInFlightMs = 4000 } = {}) {
      if (inFlight.size > 0 && waitInFlightMs > 0) {
        const pending = [...inFlight.values()].map((entry) => entry.promise);
        await Promise.race([
          Promise.allSettled(pending),
          new Promise((resolve) => setTimeout(resolve, waitInFlightMs)),
        ]);
      }
      await persist();
    },
  };
}

export function getDiskSpaceStats(dirPath) {
  try {
    const stats = fs.statfsSync(dirPath);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    const availableBytes = Number(stats.bavail) * Number(stats.bsize);
    return {
      totalBytes,
      availableBytes,
      freeRatio: totalBytes > 0 ? availableBytes / totalBytes : 0,
    };
  } catch {
    return null;
  }
}
