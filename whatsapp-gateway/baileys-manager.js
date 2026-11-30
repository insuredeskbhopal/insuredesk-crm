import makeWASocket, * as BaileysPkg from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import QRCode from "qrcode";
import pino from "pino";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { Mutex } from "async-mutex";
import {
  findStoredGroupsByParticipant,
  flushStoredGroups,
  getStoredGroups,
  markStoredGroupActivity,
  removeStoredGroupsForAccount,
  searchStoredGroups,
  setGroupStoreWriteGuard,
  storeDiscoveredGroups,
} from "./group-store.js";
import {
  initAccountRegistry,
  getActiveAccountId,
  setActiveAccountId,
  getAllAccounts,
  getAccount,
  registerAccount,
  updateAccount,
  updateAccountOwnership,
  removeAccount,
  generateAccountId,
  setRegistryWriteGuard,
} from "./account-registry.js";
import {
  CorruptAuthFileError,
  acquireGatewayVolumeLock,
  clearAuthFolderLocks,
  createIdempotencyStore,
  createSafeMultiFileAuthState,
  flushPendingAuthWrites,
  hasRegisteredCredentials,
} from "./safe-store.js";

const {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
} = BaileysPkg;

function optExport(getter, fallback = undefined) {
  try {
    const val = getter();
    return val === undefined ? fallback : val;
  } catch {
    return fallback;
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sessionsRoot = process.env.WHATSAPP_GATEWAY_SESSIONS_DIR || path.join(__dirname, "sessions");

const logger = pino({
  level: "warn",
  redact: {
    paths: [
      "*.privKey",
      "*.pubKey",
      "*.rootKey",
      "*.chainKey",
      "*.ephemeralKeyPair",
      "*.noiseKey",
      "*.signedIdentityKey",
      "*.signedPreKey",
      "*.advSecretKey",
      "*.creds",
      "creds",
      "qr",
      "*.qr",
      "qrCode",
      "*.qrCode",
      "mediaBase64",
      "*.mediaBase64",
      "pdfBase64",
      "*.pdfBase64",
      "headers.x-api-key",
      "headers.authorization",
    ],
    censor: "[REDACTED]",
  },
});

const MAX_RECONNECT_ATTEMPTS = 10;
const BASE_RECONNECT_DELAY_MS = 2000;
const MAX_RECONNECT_DELAY_MS = 60000;
const STABLE_CONNECTION_THRESHOLD_MS = 30000;
const CIRCUIT_BREAKER_THRESHOLD = 5;
const CIRCUIT_BREAKER_COOLDOWN_MS = 5 * 60 * 1000;
const VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const GROUP_JID_PATTERN = /^[a-z0-9._:-]+@g\.us$/i;
const LID_JID_PATTERN = /^[0-9]{5,25}@lid$/i;

const accountLocks = new Map();
let isShuttingDown = false;
let isVolumeFenced = false;
let volumeLockHandle = null;
let volumeLossHandler = null;
let cachedWaVersion = null;
let cachedWaVersionAt = 0;

export function isVolumeLockRequired() {
  return (
    (process.env.VITEST !== "true" || process.env.WHATSAPP_GATEWAY_FORCE_VOLUME_LOCK === "true") &&
    process.env.WHATSAPP_GATEWAY_VOLUME_LOCK !== "false"
  );
}

export function isVolumeWritePermitted() {
  if (isVolumeFenced) return false;
  if (!isVolumeLockRequired()) return true;
  return Boolean(volumeLockHandle && volumeLockHandle.isOwned());
}

export function registerVolumeLossHandler(handler) {
  volumeLossHandler = typeof handler === "function" ? handler : null;
}

// Wire fail-closed fencing guards BEFORE reading or creating stores cleanly
setRegistryWriteGuard(() => isVolumeWritePermitted());
setGroupStoreWriteGuard(() => isVolumeWritePermitted());

// Initialize Registry read-only if volume lock is required (backup/persist runs after lock acquisition)
initAccountRegistry(sessionsRoot, { createBackup: !isVolumeLockRequired() });

const idempotencyStore = createIdempotencyStore(path.join(sessionsRoot, "sent-idempotency.json"), {
  canWrite: () => isVolumeWritePermitted(),
});

/**
 * Bounded in-memory retry counter cache compatible with Baileys CacheStore interface.
 * Created per account so Signal retry counters never leak across accounts.
 */
function createBoundedRetryCache({ maxEntries = 2000, ttlMs = 15 * 60 * 1000 } = {}) {
  const store = new Map();
  return {
    get(key) {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        store.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value) {
      if (store.size >= maxEntries && !store.has(key)) {
        const oldestKey = store.keys().next().value;
        store.delete(oldestKey);
      }
      store.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
    del(key) {
      store.delete(key);
    },
    flushAll() {
      store.clear();
    },
  };
}

function withAccountLock(accountId, task) {
  let mutex = accountLocks.get(accountId);
  if (!mutex) {
    mutex = new Mutex();
    accountLocks.set(accountId, mutex);
  }
  return mutex.runExclusive(task);
}

function recordWebhookFailure(accountId, reason) {
  if (accountId && activeSessions.has(accountId)) {
    const s = activeSessions.get(accountId);
    s.webhookFailures = (s.webhookFailures || 0) + 1;
  }
  console.warn(`[Webhook][${accountId || "unknown"}] Delivery notice:`, reason);
}

function getWebhookConfig() {
  const url = String(process.env.WHATSAPP_WEBHOOK_URL || "").trim();
  const secret = String(process.env.OPENWA_WEBHOOK_SECRET || process.env.WHATSAPP_WEBHOOK_SECRET || "").trim();
  return url && secret ? { url, secret } : null;
}

async function emitGatewayWebhook(payload) {
  const cfg = getWebhookConfig();
  if (!cfg || isShuttingDown) return false;
  try {
    const timestamp = String(Date.now());
    const rawBody = JSON.stringify({
      ...payload,
      eventId: payload.eventId || crypto.randomUUID(),
      sentAt: new Date().toISOString(),
    });
    const signature = crypto
      .createHmac("sha256", cfg.secret)
      .update(`${timestamp}.${rawBody}`)
      .digest("hex");

    // Sign with HMAC-SHA256 + timestamp only; never transmit the raw shared secret header on the wire
    const response = await fetch(cfg.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-webhook-timestamp": timestamp,
        "x-webhook-signature": `sha256=${signature}`,
      },
      body: rawBody,
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      recordWebhookFailure(payload?.accountId, `HTTP ${response.status}`);
      return false;
    }
    return true;
  } catch (err) {
    recordWebhookFailure(payload?.accountId, err?.message || "failed");
    return false;
  }
}

/**
 * In-memory Session Manager Map: accountId -> SessionState
 */
const activeSessions = new Map();

function getOrCreateSessionState(accountId) {
  if (!activeSessions.has(accountId)) {
    const registryAccount = getAccount(accountId);
    const initialState = ["PAUSED", "LOGGED_OUT", "AUTH_ERROR", "FAILED", "DELETED"].includes(registryAccount?.status)
      ? registryAccount.status
      : "DISCONNECTED";
    activeSessions.set(accountId, {
      id: accountId,
      sock: null,
      cleanupListeners: null,
      connectionState: initialState,
      desiredState: initialState,
      connectionGen: 0,
      currentQrDataUrl: null,
      reconnectAttempts: 0,
      reconnectTimer: null,
      stableResetTimer: null,
      circuitOpenUntil: 0,
      consecutiveFailures: 0,
      authWriteFailures: 0,
      decryptionErrors: 0,
      reconnectCount: 0,
      webhookFailures: 0,
      phoneNumber: registryAccount?.phoneNumber || null,
      lastConnectedAt: null,
      lastDisconnectReason: null,
      wasPaired: false,
      lastError: null,
      msgRetryCounterCache: createBoundedRetryCache(),
    });
  }
  return activeSessions.get(accountId);
}

function clearSessionTimers(session) {
  if (session?.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  if (session?.stableResetTimer) {
    clearTimeout(session.stableResetTimer);
    session.stableResetTimer = null;
  }
}

export function maskPhoneNumber(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (!digits) return "Unknown";
  return digits.length > 4 ? `******${digits.slice(-4)}` : "****";
}

function isIgnoredRemoteJid(jid) {
  if (!jid) return false;
  const newsletterFn = optExport(() => BaileysPkg.isJidNewsletter);
  const broadcastFn = optExport(() => BaileysPkg.isJidBroadcast);
  const isNewsletter = typeof newsletterFn === "function"
    ? newsletterFn(jid)
    : String(jid).endsWith("@newsletter");
  const isBroadcast = typeof broadcastFn === "function"
    ? broadcastFn(jid)
    : String(jid).endsWith("@broadcast");
  return Boolean(isNewsletter || isBroadcast);
}

function isAccountPaired(sessionDir, creds, session) {
  return Boolean(
    creds?.registered === true ||
    creds?.me?.id ||
    session?.wasPaired ||
    hasRegisteredCredentials(sessionDir),
  );
}

async function loadSafeAuthState(sessionDir, { canWrite = null, onWriteFailure = null } = {}) {
  const initCreds = optExport(() => BaileysPkg.initAuthCreds);
  const bufferJson = optExport(() => BaileysPkg.BufferJSON);
  const waProto = optExport(() => BaileysPkg.proto);
  // Keep unit test mocks of useMultiFileAuthState working while using atomic safe-store at runtime
  if (
    typeof useMultiFileAuthState?.mock !== "undefined" ||
    typeof initCreds !== "function" ||
    !bufferJson ||
    !waProto
  ) {
    return useMultiFileAuthState(sessionDir);
  }
  return createSafeMultiFileAuthState(sessionDir, {
    initAuthCreds: initCreds,
    BufferJSON: bufferJson,
    proto: waProto,
    canWrite,
    onWriteFailure,
  });
}

async function resolveWhatsAppVersion() {
  const isMockedVersionFn = typeof fetchLatestBaileysVersion?.mock !== "undefined";
  if (!isMockedVersionFn && cachedWaVersion && Date.now() - cachedWaVersionAt < VERSION_CACHE_TTL_MS) {
    return cachedWaVersion;
  }
  const waWebVersionFn = optExport(() => BaileysPkg.fetchLatestWaWebVersion);
  if (!isMockedVersionFn && typeof waWebVersionFn === "function") {
    try {
      const live = await waWebVersionFn({ timeout: 5000 });
      if (live?.isLatest && Array.isArray(live.version)) {
        cachedWaVersion = live.version;
        cachedWaVersionAt = Date.now();
        return cachedWaVersion;
      }
    } catch {
      // Fall back cleanly
    }
  }
  try {
    const latest = await fetchLatestBaileysVersion({ timeout: 5000 });
    const resolved = latest?.version || [2, 3000, 1027934701];
    if (!isMockedVersionFn) {
      cachedWaVersion = resolved;
      cachedWaVersionAt = Date.now();
    }
    return resolved;
  } catch (err) {
    if (!isMockedVersionFn && cachedWaVersion) {
      return cachedWaVersion;
    }
    throw err;
  }
}

export function computeReconnectDelayMs(attempt, statusCode) {
  const restartCode = optExport(() => DisconnectReason?.restartRequired, 515);
  if (statusCode === restartCode && attempt <= 1) {
    return 500;
  }
  const exp = Math.min(BASE_RECONNECT_DELAY_MS * Math.pow(2, Math.max(0, attempt - 1)), MAX_RECONNECT_DELAY_MS);
  const jitterCap = Math.min(1000, Math.floor(exp * 0.25));
  const jitter = Math.floor(Math.random() * Math.max(1, jitterCap));
  return exp + jitter;
}

/**
 * Strictly READ-ONLY connection status check. Never triggers connect or QR generation.
 */
export function getStatus(accountId = null) {
  const targetId = accountId || getActiveAccountId();
  const session = activeSessions.get(targetId);
  const registryAccount = getAccount(targetId);
  const state = session?.connectionState || registryAccount?.status || "DISCONNECTED";

  return {
    accountId: targetId,
    state,
    connected: state === "CONNECTED",
    qrAvailable: Boolean(session?.currentQrDataUrl),
    phoneNumber: session?.phoneNumber || registryAccount?.phoneNumber || null,
    isDefault: targetId === getActiveAccountId(),
    ...(session?.lastError ? { lastError: session.lastError } : {}),
  };
}

/**
 * Returns list of all accounts with combined read-only runtime status.
 */
export function listAllAccountsWithStatus() {
  const registryAccounts = getAllAccounts();
  const activeId = getActiveAccountId();

  return registryAccounts.map((acc) => {
    const session = activeSessions.get(acc.id);
    const state = session ? session.connectionState : acc.status || "DISCONNECTED";
    return {
      id: acc.id,
      label: acc.label,
      ownerUserId: acc.ownerUserId || null,
      organizationId: acc.organizationId || null,
      ownerName: acc.ownerName || null,
      phoneNumber: session?.phoneNumber || acc.phoneNumber || null,
      state,
      connected: state === "CONNECTED",
      qrAvailable: Boolean(session?.currentQrDataUrl),
      isDefault: acc.id === activeId,
      createdAt: acc.createdAt,
      lastSeenAt: acc.lastSeenAt,
    };
  });
}

/**
 * Strictly READ-ONLY QR code accessor. Never initiates connections.
 */
export function getQrCode(accountId = null) {
  const targetId = accountId || getActiveAccountId();
  const session = activeSessions.get(targetId);
  return session?.currentQrDataUrl || null;
}

/**
 * Returns Baileys socket for a specific account or default active account.
 */
export function getSocket(accountId = null) {
  const targetId = accountId || getActiveAccountId();
  return activeSessions.get(targetId)?.sock || null;
}

function detachSocketListeners(session, sock) {
  if (typeof session?.cleanupListeners === "function") {
    try {
      session.cleanupListeners();
    } catch {}
    session.cleanupListeners = null;
  }
  if (sock?.ev?.removeAllListeners) {
    for (const evt of ["connection.update", "creds.update", "messages.upsert", "messages.update", "message-receipt.update"]) {
      try {
        sock.ev.removeAllListeners(evt);
      } catch {}
    }
  }
}

function closeSocketSafely(sock, targetId, session = null) {
  if (!sock) return;
  detachSocketListeners(session, sock);
  try {
    sock.end(undefined);
  } catch (err) {
    console.warn(`[Baileys][${targetId}] Error closing socket:`, err.message);
  }
}

function classifyDisconnectStatus(statusCode) {
  const loggedOutCode = optExport(() => DisconnectReason?.loggedOut, 401);
  const forbiddenCode = optExport(() => DisconnectReason?.forbidden, 403);
  const multideviceCode = optExport(() => DisconnectReason?.multideviceMismatch, 411);
  const replacedCode = optExport(() => DisconnectReason?.connectionReplaced, 440);
  const restartCode = optExport(() => DisconnectReason?.restartRequired, 515);
  const badSessionCode = optExport(() => DisconnectReason?.badSession, 500);

  if (statusCode === loggedOutCode) return { category: "logged_out", state: "LOGGED_OUT", recoverable: false };
  if (statusCode === forbiddenCode) return { category: "forbidden", state: "AUTH_ERROR", recoverable: false };
  if (statusCode === multideviceCode) return { category: "multidevice_mismatch", state: "AUTH_ERROR", recoverable: false };
  if (statusCode === replacedCode) return { category: "connection_replaced", state: "DISCONNECTED", recoverable: false };
  if (statusCode === restartCode) return { category: "restart_required", state: "RECONNECTING", recoverable: true };
  if (statusCode === 408) return { category: "timeout", state: "RECONNECTING", recoverable: true };
  if (statusCode === 428) return { category: "connection_closed", state: "RECONNECTING", recoverable: true };
  if (statusCode === badSessionCode && statusCode === 500) return { category: "server_or_session_error", state: "RECONNECTING", recoverable: true };
  return { category: "transient_error", state: "RECONNECTING", recoverable: true };
}

function scheduleSessionReconnect(targetId, session, gen, statusCode) {
  if (
    isShuttingDown ||
    isVolumeFenced ||
    gen !== session.connectionGen ||
    ["PAUSED", "LOGGED_OUT", "AUTH_ERROR", "DELETING", "DELETED"].includes(session.desiredState)
  ) {
    return false;
  }
  if (session.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
    clearSessionTimers(session);
    session.consecutiveFailures = (session.consecutiveFailures || 0) + 1;
    if (session.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
      session.circuitOpenUntil = Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS;
    }
    session.connectionState = "FAILED";
    updateAccount(targetId, { status: "FAILED" });
    console.error(`[Baileys][${targetId}] Max reconnection attempts (${MAX_RECONNECT_ATTEMPTS}) reached. Manual retry required.`);
    return false;
  }

  session.reconnectAttempts += 1;
  session.reconnectCount = (session.reconnectCount || 0) + 1;
  const delayMs = computeReconnectDelayMs(session.reconnectAttempts, statusCode);
  clearSessionTimers(session);
  session.connectionState = "RECONNECTING";
  session.lastDisconnectReason = `status:${statusCode}`;
  console.log(
    `[Baileys][${targetId}] Reconnecting in ${delayMs}ms (attempt ${session.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...`,
  );
  session.reconnectTimer = setTimeout(() => {
    session.reconnectTimer = null;
    startConnection(targetId, { trigger: "reconnect", expectedGen: gen }).catch((error) => {
      console.error(`[Baileys][${targetId}] Reconnect failed:`, error?.message || error);
    });
  }, delayMs);
  session.reconnectTimer.unref?.();
  return true;
}

/**
 * Starts or re-initializes Baileys WhatsApp connection for a specific account.
 * Serialized per-account with connection generation guards and write barriers to eliminate duplicate sockets.
 */
export async function startConnection(accountId = null, options = {}) {
  const targetId = accountId || getActiveAccountId();
  const { trigger = "manual", expectedGen = null } = options || {};
  const session = getOrCreateSessionState(targetId);
  const sessionDir = path.join(sessionsRoot, targetId);

  if (isShuttingDown || isVolumeFenced) {
    if (trigger === "manual") throw new Error("Gateway is shutting down or fenced");
    return null;
  }

  return withAccountLock(targetId, async () => {
    if (
      isShuttingDown ||
      isVolumeFenced ||
      session.desiredState === "DELETING" ||
      session.desiredState === "DELETED"
    ) {
      if (trigger === "manual") throw new Error("Account is unavailable or gateway is shutting down");
      return null;
    }

    if (isVolumeLockRequired() && !isVolumeWritePermitted()) {
      throw Object.assign(new Error("Gateway volume ownership lock is not active"), {
        code: "GATEWAY_LOCK_REQUIRED",
      });
    }

    const registryAccount = getAccount(targetId);

    // Reconnect timer must strictly match the generation that scheduled it
    if (trigger === "reconnect") {
      if (expectedGen !== null && expectedGen !== session.connectionGen) {
        return session.sock;
      }
      if (["PAUSED", "LOGGED_OUT", "AUTH_ERROR", "DELETING", "DELETED"].includes(session.desiredState) || ["PAUSED", "LOGGED_OUT", "AUTH_ERROR", "DELETING", "DELETED"].includes(session.connectionState)) {
        return null;
      }
    }

    // Startup skips LOGGED_OUT, PAUSED, AUTH_ERROR, DELETED, and unpaired accounts
    if (trigger === "startup") {
      if (["LOGGED_OUT", "PAUSED", "AUTH_ERROR"].includes(registryAccount?.status)) {
        session.connectionState = registryAccount.status;
        session.desiredState = registryAccount.status;
        return null;
      }
      if (!hasRegisteredCredentials(sessionDir)) {
        session.connectionState = "DISCONNECTED";
        session.desiredState = "DISCONNECTED";
        return null;
      }
    }

    // Prevent duplicate concurrent connects only while a socket actually owns that state
    if (
      session.sock &&
      ["CONNECTING", "CONNECTED", "QR_READY"].includes(session.connectionState)
    ) {
      return session.sock;
    }

    // Never auto-reconnect paused, logged-out, auth-error, or actively backing-off accounts unless manually triggered
    if (trigger !== "manual" && trigger !== "reconnect" && ["RECONNECTING", "PAUSED", "LOGGED_OUT", "AUTH_ERROR"].includes(session.connectionState)) {
      return session.sock;
    }

    if (trigger === "manual") {
      session.reconnectAttempts = 0;
      session.consecutiveFailures = 0;
      session.circuitOpenUntil = 0;
    } else if (session.circuitOpenUntil && Date.now() < session.circuitOpenUntil) {
      return null;
    }

    clearSessionTimers(session);
    if (session.sock) {
      closeSocketSafely(session.sock, targetId, session);
      session.sock = null;
    }

    // Drain all pending auth file/journal writes for this account BEFORE replacing/spawning socket
    await flushPendingAuthWrites(sessionDir);

    const gen = ++session.connectionGen;
    session.desiredState = "CONNECTED";
    session.connectionState = "CONNECTING";
    session.currentQrDataUrl = null;
    session.lastError = null;

    if (!fs.existsSync(sessionDir)) {
      fs.mkdirSync(sessionDir, { recursive: true });
    }

    let pairedForRecovery = hasRegisteredCredentials(sessionDir) || Boolean(session.wasPaired);
    const canWriteThisGen = () =>
      !isShuttingDown &&
      !isVolumeFenced &&
      gen === session.connectionGen &&
      !["PAUSED", "LOGGED_OUT", "AUTH_ERROR", "DELETING", "DELETED"].includes(session.desiredState) &&
      isVolumeWritePermitted();

    try {
      const { state, saveCreds } = await loadSafeAuthState(sessionDir, {
        canWrite: canWriteThisGen,
        onWriteFailure: () => {
          session.authWriteFailures = (session.authWriteFailures || 0) + 1;
        },
      });

      // Re-check generation/intent after async I/O (pause/logout/shutdown might have intervened)
      if (isShuttingDown || gen !== session.connectionGen || ["PAUSED", "LOGGED_OUT", "DELETING", "DELETED"].includes(session.desiredState)) {
        if (isShuttingDown) session.connectionState = "DISCONNECTED";
        return null;
      }

      const pairedAtStart = isAccountPaired(sessionDir, state?.creds, session);
      pairedForRecovery = pairedAtStart;
      if (trigger !== "manual" && !pairedAtStart) {
        session.connectionState = "DISCONNECTED";
        session.desiredState = "DISCONNECTED";
        return null;
      }

      const version = await resolveWhatsAppVersion();

      if (isShuttingDown || gen !== session.connectionGen || ["PAUSED", "LOGGED_OUT", "DELETING", "DELETED"].includes(session.desiredState)) {
        if (isShuttingDown) session.connectionState = "DISCONNECTED";
        return null;
      }

      session.msgRetryCounterCache = session.msgRetryCounterCache || createBoundedRetryCache();
      const sock = makeWASocket({
        version,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        logger,
        generateHighQualityLinkPreview: false,
        browser: ["InsureDesk CRM", "Chrome", "133.0.0.0"],
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,
        msgRetryCounterCache: session.msgRetryCounterCache,
        shouldIgnoreJid: isIgnoredRemoteJid,
      });

      if (
        isShuttingDown ||
        isVolumeFenced ||
        gen !== session.connectionGen ||
        ["PAUSED", "LOGGED_OUT", "DELETING", "DELETED"].includes(session.desiredState)
      ) {
        closeSocketSafely(sock, targetId, session);
        return null;
      }

      session.sock = sock;

      const isActiveSocket = () =>
        !isShuttingDown &&
        !isVolumeFenced &&
        gen === session.connectionGen &&
        session.sock === sock &&
        !["PAUSED", "LOGGED_OUT", "AUTH_ERROR", "DELETING", "DELETED"].includes(session.desiredState);

      // Guard WebSocket errors so detached/closing WS events never raise uncaught Error events
      sock.ws?.on?.("error", (wsErr) => {
        if (gen !== session.connectionGen) return;
        console.warn(`[Baileys][${targetId}] WebSocket notice:`, wsErr?.message || "socket error");
      });

      const onConnectionUpdate = async (update) => {
        try {
          if (!isActiveSocket()) return;
          const { connection, lastDisconnect, qr } = update;

          if (qr) {
            if (trigger !== "manual" && !isAccountPaired(sessionDir, state?.creds, session)) {
              console.warn(`[Baileys][${targetId}] Suppressing unsolicited QR generation on background connect.`);
              closeSocketSafely(sock, targetId, session);
              return;
            }
            try {
              const qrUrl = await QRCode.toDataURL(qr, { width: 300, margin: 2 });
              if (!isActiveSocket()) return;
              session.currentQrDataUrl = qrUrl;
              session.connectionState = "QR_READY";
              console.log(`[Baileys][${targetId}] QR code ready for user pairing scan.`);
            } catch (err) {
              console.error(`[Baileys][${targetId}] Failed to render QR image:`, err?.message || err);
            }
          }

          if (connection === "close") {
            if (!isActiveSocket()) return;
            clearSessionTimers(session);
            session.currentQrDataUrl = null;
            detachSocketListeners(session, sock);
            session.sock = null;

            if (isShuttingDown || isVolumeFenced) {
              session.connectionState = "DISCONNECTED";
              return;
            }

            const statusCode =
              (lastDisconnect?.error instanceof Boom
                ? lastDisconnect.error.output?.statusCode
                : lastDisconnect?.error?.output?.statusCode) ?? 500;

            const classification = classifyDisconnectStatus(statusCode);
            const restartRequiredCode = optExport(() => DisconnectReason?.restartRequired, 515);
            const currentlyPaired = isAccountPaired(sessionDir, state?.creds, session) || statusCode === restartRequiredCode;
            session.lastDisconnectReason = `${classification.category}:${statusCode}`;

            console.log(
              `[Baileys][${targetId}] Connection closed. Status: ${statusCode}. Category: ${classification.category}. Paired: ${currentlyPaired}`,
            );

            if (!classification.recoverable) {
              session.connectionState = classification.state;
              session.desiredState = classification.state;
              session.reconnectAttempts = 0;
              updateAccount(targetId, { status: classification.state });
              void emitGatewayWebhook({
                event: "stateChanged",
                accountId: targetId,
                organizationId: getAccount(targetId)?.organizationId || null,
                state: classification.state,
                reason: classification.category,
                statusCode,
              });
              console.log(`[Baileys][${targetId}] Automatic reconnect disabled (${classification.category}).`);
              return;
            }

            if (!currentlyPaired) {
              session.connectionState = "DISCONNECTED";
              session.desiredState = "DISCONNECTED";
              session.reconnectAttempts = 0;
              updateAccount(targetId, { status: "DISCONNECTED" });
              console.log(`[Baileys][${targetId}] Pairing timed out or closed on unpaired account; awaiting explicit Scan QR.`);
              return;
            }

            scheduleSessionReconnect(targetId, session, gen, statusCode);
          }

          if (connection === "open") {
            if (!isActiveSocket()) return;
            clearSessionTimers(session);
            session.connectionState = "CONNECTED";
            session.desiredState = "CONNECTED";
            session.wasPaired = true;
            session.currentQrDataUrl = null;
            session.lastConnectedAt = new Date().toISOString();
            session.lastError = null;
            session.lastDisconnectReason = null;
            session.consecutiveFailures = 0;
            session.circuitOpenUntil = 0;

            // Only reset reconnect backoff counter after connection stays healthy for threshold
            session.stableResetTimer = setTimeout(() => {
              session.stableResetTimer = null;
              if (isActiveSocket() && session.connectionState === "CONNECTED") {
                session.reconnectAttempts = 0;
              }
            }, STABLE_CONNECTION_THRESHOLD_MS);
            session.stableResetTimer.unref?.();

            const rawUser = sock.user?.id || "";
            const phoneDigits = rawUser.split(":")[0].replace(/\D/g, "");
            session.phoneNumber = phoneDigits || null;

            updateAccount(targetId, {
              status: "CONNECTED",
              phoneNumber: session.phoneNumber,
            });

            console.log(
              `[Baileys][${targetId}] Connected successfully! Phone: ${maskPhoneNumber(session.phoneNumber)}`,
            );

            refreshGroups(targetId).catch((error) => {
              console.error(`[Groups][${targetId}] Automatic discovery failed:`, error?.message || error);
            });

            void emitGatewayWebhook({
              event: "stateChanged",
              accountId: targetId,
              organizationId: getAccount(targetId)?.organizationId || null,
              state: "CONNECTED",
            });
          }
        } catch (updateErr) {
          console.error(`[Baileys][${targetId}] Unhandled connection.update error:`, updateErr?.message || updateErr);
        }
      };

      const onCredsUpdate = () => {
        if (!canWriteThisGen() || session.sock !== sock) return;
        Promise.resolve(saveCreds()).catch((err) => {
          session.authWriteFailures = (session.authWriteFailures || 0) + 1;
          console.error(`[SafeAuth][${targetId}] Failed to persist creds update:`, err?.message || err);
        });
      };

      const onMessagesUpsert = ({ messages, type }) => {
        if (!isActiveSocket()) return;
        const orgId = getAccount(targetId)?.organizationId || null;
        for (const message of messages || []) {
          const remoteJid = message?.key?.remoteJid;
          if (!remoteJid || isIgnoredRemoteJid(remoteJid)) continue;

          if (message?.messageStubType === 2 /* CIPHERTEXT */) {
            session.decryptionErrors = (session.decryptionErrors || 0) + 1;
          }

          if (remoteJid.endsWith("@g.us")) {
            const timestamp = Number(message.messageTimestamp || 0);
            markStoredGroupActivity(
              remoteJid,
              timestamp ? new Date(timestamp * 1000).toISOString() : new Date().toISOString(),
              targetId,
            );
          }

          // Ignore our own echoes for CRM inbound notifications
          if (message?.key?.fromMe) continue;
          if (type && type !== "notify") continue;

          const msgObj = message.message || {};
          const textBody =
            msgObj.conversation ||
            msgObj.extendedTextMessage?.text ||
            msgObj.imageMessage?.caption ||
            msgObj.documentMessage?.caption ||
            "";
          const isGroup = remoteJid.endsWith("@g.us");
          const storedGroup = isGroup
            ? getStoredGroups({ accountId: targetId }).find((g) => g.groupId === remoteJid)
            : null;

          void emitGatewayWebhook({
            event: "message",
            eventId: message?.key?.id ? `msg:${targetId}:${message.key.id}` : undefined,
            accountId: targetId,
            organizationId: orgId,
            message: {
              id: message?.key?.id || null,
              from: remoteJid,
              fromMe: Boolean(message?.key?.fromMe),
              isGroupMsg: isGroup,
              body: textBody,
              sender: { name: message?.pushName || "WhatsApp Contact" },
              chat: isGroup ? { name: storedGroup?.groupName || remoteJid, isGroup: true } : null,
              messageTimestamp: Number(message.messageTimestamp || Math.floor(Date.now() / 1000)),
            },
          });
        }
      };

      const onMessagesUpdate = (updates) => {
        if (!isActiveSocket()) return;
        const orgId = getAccount(targetId)?.organizationId || null;
        for (const upd of updates || []) {
          const msgId = upd?.key?.id;
          const status = upd?.update?.status;
          if (!msgId || status === undefined || status === null) continue;
          void emitGatewayWebhook({
            event: "ack",
            eventId: `ack:${targetId}:${msgId}:${status}`,
            accountId: targetId,
            organizationId: orgId,
            id: msgId,
            ack: status,
          });
        }
      };

      const onReceiptUpdate = (receipts) => {
        if (!isActiveSocket()) return;
        const orgId = getAccount(targetId)?.organizationId || null;
        for (const item of receipts || []) {
          const msgId = item?.key?.id;
          const r = item?.receipt;
          if (!msgId || !r) continue;
          const ack = r.readTimestamp ? "READ" : r.receiptTimestamp ? "DELIVERED" : null;
          if (!ack) continue;
          void emitGatewayWebhook({
            event: "ack",
            eventId: `rcpt:${targetId}:${msgId}:${ack}`,
            accountId: targetId,
            organizationId: orgId,
            id: msgId,
            ack,
          });
        }
      };

      sock.ev.on("connection.update", onConnectionUpdate);
      sock.ev.on("creds.update", onCredsUpdate);
      sock.ev.on("messages.upsert", onMessagesUpsert);
      sock.ev.on("messages.update", onMessagesUpdate);
      sock.ev.on("message-receipt.update", onReceiptUpdate);
      session.cleanupListeners = () => {
        if (typeof sock.ev.off === "function") {
          sock.ev.off("connection.update", onConnectionUpdate);
          sock.ev.off("creds.update", onCredsUpdate);
          sock.ev.off("messages.upsert", onMessagesUpsert);
          sock.ev.off("messages.update", onMessagesUpdate);
          sock.ev.off("message-receipt.update", onReceiptUpdate);
        }
      };

      return sock;
    } catch (error) {
      session.sock = null;
      if (error instanceof CorruptAuthFileError) {
        session.connectionState = "AUTH_ERROR";
        session.desiredState = "AUTH_ERROR";
        session.lastError = error.message;
        updateAccount(targetId, { status: "AUTH_ERROR" });
        throw error;
      }

      if (!["PAUSED", "LOGGED_OUT", "AUTH_ERROR", "DELETING", "DELETED"].includes(session.desiredState)) {
        session.lastError = error?.message || "Connection failed";
        if (!isVolumeFenced && (trigger === "reconnect" || trigger === "startup") && pairedForRecovery) {
          scheduleSessionReconnect(targetId, session, gen, error?.output?.statusCode || 500);
          return null;
        }
        session.connectionState = "DISCONNECTED";
        updateAccount(targetId, { status: "DISCONNECTED" });
      }
      throw error;
    }
  });
}

async function performLogoutLocked(targetId, session, { finalState = "LOGGED_OUT", updateRegistry = true } = {}) {
  clearSessionTimers(session);
  session.desiredState = finalState;
  const activeSock = session.sock;
  session.sock = null;
  session.connectionState = finalState;
  session.currentQrDataUrl = null;
  session.reconnectAttempts = 0;
  session.phoneNumber = null;
  session.wasPaired = false;

  if (activeSock) {
    if (typeof session.cleanupListeners === "function") {
      try {
        session.cleanupListeners();
      } catch {
        // ignore
      }
      session.cleanupListeners = null;
    }
    try {
      await Promise.race([
        Promise.resolve(activeSock.logout?.()),
        new Promise((resolve) => {
          const timer = setTimeout(resolve, 4000);
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      console.warn(`[Baileys][${targetId}] Error during WhatsApp logout:`, err?.message || err);
    } finally {
      closeSocketSafely(activeSock, targetId, session);
    }
  }

  const sessionDir = path.join(sessionsRoot, targetId);
  await flushPendingAuthWrites(sessionDir);
  session.msgRetryCounterCache?.flushAll();
  clearAuthFolderLocks(sessionDir);

  if (isVolumeWritePermitted()) {
    try {
      fs.rmSync(sessionDir, { recursive: true, force: true });
      console.log(`[Baileys][${targetId}] Auth credentials cleared from disk.`);
    } catch (err) {
      console.warn(`[Baileys][${targetId}] Could not clear directory:`, err?.message || err);
    }
    if (updateRegistry) {
      updateAccount(targetId, { status: finalState, phoneNumber: null });
    }
  }
}

/**
 * Lifecycle 1: Pause / Disconnect
 * Closes active socket without deleting session files.
 */
export async function pauseSession(accountId) {
  const targetId = accountId || getActiveAccountId();
  const session = getOrCreateSessionState(targetId);

  // Immediately invalidate in-flight connects/timers before awaiting lock
  session.desiredState = "PAUSED";
  session.connectionGen += 1;
  clearSessionTimers(session);

  return withAccountLock(targetId, async () => {
    clearSessionTimers(session);
    session.desiredState = "PAUSED";
    const activeSock = session.sock;
    session.sock = null;
    session.connectionState = "PAUSED";
    session.currentQrDataUrl = null;
    session.reconnectAttempts = 0;

    closeSocketSafely(activeSock, targetId, session);
    const sessionDir = path.join(sessionsRoot, targetId);
    await flushPendingAuthWrites(sessionDir);
    updateAccount(targetId, { status: "PAUSED" });
    console.log(`[Baileys][${targetId}] Session paused (auth credentials preserved on disk).`);
    return { success: true, message: `Account '${targetId}' disconnected.` };
  });
}

/**
 * Lifecycle 2: Logout from WhatsApp
 * Performs WhatsApp server logout handshake, flushes auth writes, and marks LOGGED_OUT.
 */
export async function logoutSession(accountId) {
  const targetId = accountId || getActiveAccountId();
  const session = getOrCreateSessionState(targetId);

  session.desiredState = "LOGGED_OUT";
  session.connectionGen += 1;
  clearSessionTimers(session);

  return withAccountLock(targetId, async () => {
    await performLogoutLocked(targetId, session, { finalState: "LOGGED_OUT", updateRegistry: true });
    return { success: true, message: `Account '${targetId}' logged out successfully.` };
  });
}

/**
 * Lifecycle 3: Permanently Delete Account
 * Executes under one unbroken per-account lock hold so connect races cannot intervene between logout and delete.
 */
export async function deleteAccountSession(accountId) {
  const targetId = accountId;
  if (!targetId) throw new Error("Account ID is required to delete an account.");

  const session = getOrCreateSessionState(targetId);
  session.desiredState = "DELETING";
  session.connectionGen += 1;
  clearSessionTimers(session);

  return withAccountLock(targetId, async () => {
    await performLogoutLocked(targetId, session, { finalState: "DELETING", updateRegistry: false });
    session.desiredState = "DELETED";
    activeSessions.delete(targetId);
    removeStoredGroupsForAccount(targetId);
    removeAccount(targetId);
    accountLocks.delete(targetId);
    console.log(`[Baileys][${targetId}] Account permanently deleted.`);
    return { success: true, message: `Account '${targetId}' deleted.` };
  });
}

export function setPrimaryAccount(accountId) {
  return setActiveAccountId(accountId);
}

export function updateAccountOwnerMetadata(accountId, ownership) {
  return updateAccountOwnership(accountId, ownership);
}

/**
 * Register a new account with collision-resistant UUID ID and explicitly initiate QR pairing.
 */
export async function createNewAccount(label, owner) {
  const id = generateAccountId();
  const account = registerAccount(id, label, owner);
  startConnection(id, { trigger: "manual" }).catch((err) => {
    console.error(`[Baileys][${id}] Initial pairing connection failed:`, err?.message || err);
  });
  return account;
}

function haltAllSessionsForFence(reason) {
  isVolumeFenced = true;
  console.error(`[Gateway] CRITICAL: Volume lock lost (${reason}). Fencing storage writes and halting sockets.`);
  for (const [accountId, session] of activeSessions.entries()) {
    session.connectionGen += 1;
    clearSessionTimers(session);
    const activeSock = session.sock;
    session.sock = null;
    session.connectionState = "DISCONNECTED";
    if (activeSock) {
      closeSocketSafely(activeSock, accountId, session);
    }
  }
  if (typeof volumeLossHandler === "function") {
    try {
      volumeLossHandler(reason);
    } catch {
      // ignore
    }
  }
}

export async function ensureGatewayVolumeLock() {
  if (!isVolumeLockRequired()) return null;
  if (volumeLockHandle && volumeLockHandle.isOwned()) return volumeLockHandle;
  if (volumeLockHandle) {
    try {
      await volumeLockHandle.release();
    } catch {}
    volumeLockHandle = null;
  }

  const parsedLease = Number.parseInt(process.env.WHATSAPP_GATEWAY_LOCK_LEASE_MS || "", 10);
  const parsedWait = Number.parseInt(process.env.WHATSAPP_GATEWAY_LOCK_WAIT_MS || "", 10);
  const leaseTtlMs = Number.isFinite(parsedLease) && parsedLease >= 500 ? parsedLease : 20000;
  const waitMs = Number.isFinite(parsedWait) && parsedWait >= 50 ? parsedWait : 25000;

  volumeLockHandle = await acquireGatewayVolumeLock(sessionsRoot, {
    leaseTtlMs,
    waitMs,
    isShuttingDown: () => isShuttingDown,
    onLeaseLost: (reason) => haltAllSessionsForFence(reason),
  });
  isVolumeFenced = false;
  // Persist default registry + backup snapshot only after holding exclusive volume ownership
  initAccountRegistry(sessionsRoot, { createBackup: true });
  return volumeLockHandle;
}

/**
 * Auto-start ONLY registered & previously paired (non-PAUSED, non-LOGGED_OUT, non-AUTH_ERROR) accounts.
 * Acquires exclusive sessions volume lease in production to prevent split-brain Signal corruption.
 */
export async function startAllAccounts() {
  await ensureGatewayVolumeLock();

  const accounts = getAllAccounts();
  console.log(`[Baileys] Inspecting ${accounts.length} registered WhatsApp account(s) on startup...`);
  for (const acc of accounts) {
    try {
      const sessionDir = path.join(sessionsRoot, acc.id);
      if (["LOGGED_OUT", "PAUSED", "AUTH_ERROR", "DELETED"].includes(acc.status)) {
        getOrCreateSessionState(acc.id);
        console.log(`[Baileys][${acc.id}] Skipping auto-start (status=${acc.status}).`);
        continue;
      }
      if (!hasRegisteredCredentials(sessionDir)) {
        const s = getOrCreateSessionState(acc.id);
        s.connectionState = "DISCONNECTED";
        s.desiredState = "DISCONNECTED";
        console.log(`[Baileys][${acc.id}] Skipping auto-start (unpaired/no registered creds).`);
        continue;
      }
      await startConnection(acc.id, { trigger: "startup" });
    } catch (err) {
      console.error(`[Baileys][${acc.id}] Failed to auto-start safely:`, err?.message || err);
    }
  }
}

/**
 * Gracefully close all active WebSockets without logging out accounts,
 * drain in-flight account operations, flush pending auth + group-store + idempotency writes,
 * and release the exclusive volume lock last.
 */
export async function shutdownAllSessions() {
  isShuttingDown = true;

  for (const [accountId, session] of activeSessions.entries()) {
    session.connectionGen += 1;
    clearSessionTimers(session);
    const activeSock = session.sock;
    session.sock = null;
    if (activeSock) {
      closeSocketSafely(activeSock, accountId, session);
    }
  }

  // Drain any in-flight startConnection / logout / delete lock holders before flushing disk state
  const mutexDrains = [...accountLocks.values()].map((mutex) =>
    Promise.race([
      mutex.runExclusive(() => {}),
      new Promise((resolve) => {
        const t = setTimeout(resolve, 4000);
        t.unref?.();
      }),
    ]),
  );
  await Promise.allSettled(mutexDrains);

  await idempotencyStore.flush({ waitInFlightMs: 4000 });
  await flushPendingAuthWrites();
  flushStoredGroups();

  if (volumeLockHandle) {
    try {
      await volumeLockHandle.release();
    } catch (err) {
      console.warn("[Gateway] Failed releasing volume lock on shutdown:", err?.message || err);
    }
    volumeLockHandle = null;
  }
}

export function setShuttingDownForTests(value) {
  isShuttingDown = Boolean(value);
  if (!isShuttingDown) {
    isVolumeFenced = false;
  }
}

// ── Sending Messages ────────────────────────────────────────────────

export function formatRecipientToJid(recipient) {
  if (!recipient) return "";
  const raw = recipient.toString().trim();
  if (GROUP_JID_PATTERN.test(raw)) return raw.toLowerCase();
  if (raw.toLowerCase().endsWith("@g.us")) throw new Error("Invalid WhatsApp group ID");
  if (LID_JID_PATTERN.test(raw)) return raw.toLowerCase();
  if (raw.toLowerCase().endsWith("@lid")) throw new Error("Invalid WhatsApp LID recipient");

  if (raw.includes("@") && !/@(c\.us|s\.whatsapp\.net)$/i.test(raw)) {
    throw new Error("Invalid WhatsApp recipient identifier");
  }

  const withoutDomain = raw.replace(/@(c\.us|s\.whatsapp\.net)$/i, "");
  if (/[a-z]/i.test(withoutDomain)) {
    throw new Error("Invalid WhatsApp recipient phone number");
  }

  let cleaned = withoutDomain.replace(/\D/g, "");
  if (cleaned.startsWith("00") && cleaned.length > 10) {
    cleaned = cleaned.slice(2);
  } else if (cleaned.length === 11 && cleaned.startsWith("0")) {
    cleaned = cleaned.slice(1);
  }
  if (cleaned.length === 10) cleaned = "91" + cleaned;
  if (cleaned.length < 8 || cleaned.length > 15 || /^0+$/.test(cleaned)) {
    throw new Error("Invalid WhatsApp recipient phone number");
  }
  return cleaned + "@s.whatsapp.net";
}

export const formatPhoneToJid = formatRecipientToJid;

export function normalizeIndianPhone(value) {
  if (!value) return "";
  const raw = String(value).trim();
  if (/@lid$/i.test(raw)) return "";
  let digits = raw.replace(/@(c\.us|s\.whatsapp\.net)$/i, "").replace(/\D/g, "");
  if (digits.startsWith("00") && digits.length > 10) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 10) digits = `91${digits}`;
  return digits.length >= 10 && digits.length <= 15 ? digits : "";
}

function publicGroup(group) {
  return {
    id: group.groupId,
    name: group.groupName,
    participants: group.participantCount,
    creationTime: group.creationTime,
    lastSyncedAt: group.lastSyncedAt,
    lastActivity: group.lastActivity || null,
  };
}

export function listGroups({ search = "", limit, accountId = null } = {}) {
  const groups = search ? searchStoredGroups(search, limit, accountId) : getStoredGroups({ accountId });
  return groups.map(publicGroup);
}

export function matchGroupsByPhone(phone, accountId = null) {
  const normalizedPhone = normalizeIndianPhone(phone);
  if (!normalizedPhone) return { phone: "", groups: [] };
  return {
    phone: normalizedPhone,
    groups: findStoredGroupsByParticipant(normalizedPhone, accountId).map(publicGroup),
  };
}

function normalizeGroupParticipants(participants) {
  const normalized = new Map();
  for (const participant of participants || []) {
    const jid = participant?.jid || participant?.id || "";
    const phone = normalizeIndianPhone(participant?.jid) || normalizeIndianPhone(participant?.id);
    const key = phone || jid;
    if (!key) continue;
    normalized.set(key, {
      phone,
      jid,
      name: participant?.name || participant?.notify || participant?.verifiedName || "",
    });
  }
  return [...normalized.values()];
}

const groupRefreshPromises = new Map();

export async function refreshGroups(accountId = null) {
  const targetId = String(accountId || "").trim();
  if (!targetId) {
    throw new Error("Explicit accountId is required to refresh WhatsApp groups");
  }
  const session = activeSessions.get(targetId);

  if (groupRefreshPromises.has(targetId)) return groupRefreshPromises.get(targetId);
  const sock = session?.sock;
  const expectedGen = session?.connectionGen;
  if (!sock || session.connectionState !== "CONNECTED") {
    throw new Error(`WhatsApp account '${targetId}' is not connected; groups cannot be refreshed`);
  }

  const promise = (async () => {
    const participating = await sock.groupFetchAllParticipating();
    if (
      isShuttingDown ||
      !isVolumeWritePermitted() ||
      session.sock !== sock ||
      session.connectionGen !== expectedGen
    ) {
      return listGroups({ accountId: targetId });
    }
    const groups = Object.values(participating || {}).map((group) => ({
      groupId: group.id,
      groupName: group.subject || "Unnamed WhatsApp Group",
      participantCount: Array.isArray(group.participants) ? group.participants.length : 0,
      groupParticipants: normalizeGroupParticipants(group.participants),
      creationTime: group.creation ? new Date(Number(group.creation) * 1000).toISOString() : null,
    }));
    storeDiscoveredGroups(groups, targetId);
    console.log(`[Groups][${targetId}] Synced ${groups.length} participating group(s).`);
    return listGroups({ accountId: targetId });
  })().finally(() => {
    groupRefreshPromises.delete(targetId);
  });

  groupRefreshPromises.set(targetId, promise);
  return promise;
}

function assertAvailableGroup(jid, accountId) {
  if (!jid.endsWith("@g.us")) return;
  if (!getStoredGroups({ accountId }).some((group) => group.groupId === jid)) {
    throw new Error("WhatsApp group is no longer available. Refresh the group list and try again.");
  }
}

function formatSendError(error, jid) {
  if (!jid.endsWith("@g.us")) return error;
  const message = String(error?.message || "");
  if (/not.?authorized|forbidden|not.?found|item-not-found|participant/i.test(message)) {
    return new Error(
      "Unable to send to this WhatsApp group. It may have been deleted or this account may have been removed.",
    );
  }
  return error;
}

export function getSentIdempotencyStatus(idempotencyKey, accountId = null) {
  return idempotencyStore.get(idempotencyKey, { accountId });
}

export function getGatewayVolumeLockStatus() {
  const owned = isVolumeLockRequired() ? Boolean(volumeLockHandle?.isOwned()) : Boolean(volumeLockHandle);
  return {
    required: isVolumeLockRequired(),
    active: Boolean(volumeLockHandle),
    owned,
    fenced: isVolumeFenced,
    fencingEpoch: volumeLockHandle?.fencingEpoch ?? null,
    lockFile: volumeLockHandle?.lockFile || null,
  };
}

/**
 * Sends a text message strictly via the explicitly specified account.
 * Uses account- & payload-scoped persistent idempotency key to prevent duplicates across retries/timeouts.
 */
export async function sendText(to, content, accountId = null, idempotencyKey = null) {
  const targetId = String(accountId || "").trim();
  if (!targetId) {
    throw new Error("Explicit accountId is required for outbound WhatsApp text messages");
  }
  if (!isVolumeWritePermitted()) {
    throw new Error("Gateway volume lock is not active or ownership was fenced");
  }
  const session = activeSessions.get(targetId);
  const sock = session?.sock;
  const expectedGen = session?.connectionGen;

  if (!sock || session.connectionState !== "CONNECTED") {
    throw new Error(`WhatsApp account '${targetId}' is not connected`);
  }

  const jid = formatRecipientToJid(to);
  if (!jid) throw new Error("A valid WhatsApp recipient is required");
  assertAvailableGroup(jid, targetId);

  const payloadHash = crypto
    .createHash("sha256")
    .update(String(content || ""))
    .digest("hex");

  return idempotencyStore.run(
    idempotencyKey,
    async () => {
      if (
        isShuttingDown ||
        !isVolumeWritePermitted() ||
        session.sock !== sock ||
        session.connectionGen !== expectedGen ||
        session.connectionState !== "CONNECTED"
      ) {
        throw new Error(`WhatsApp account '${targetId}' socket closed before send`);
      }
      let result;
      try {
        result = await sock.sendMessage(jid, { text: content });
      } catch (error) {
        throw formatSendError(error, jid);
      }

      return {
        success: true,
        id: result?.key?.id || null,
        timestamp: result?.messageTimestamp || null,
        accountId: targetId,
      };
    },
    { accountId: targetId, recipient: jid, messageType: "text", payloadHash },
  );
}

/**
 * Sends a media message strictly via the explicitly specified account.
 * Detects JPEG, PNG, and WebP magic headers cleanly and scopes idempotency by account + recipient + payload hash.
 */
export async function sendMedia(to, mediaBase64, filename, caption, type, accountId = null, idempotencyKey = null) {
  const targetId = String(accountId || "").trim();
  if (!targetId) {
    throw new Error("Explicit accountId is required for outbound WhatsApp media messages");
  }
  if (!isVolumeWritePermitted()) {
    throw new Error("Gateway volume lock is not active or ownership was fenced");
  }
  const session = activeSessions.get(targetId);
  const sock = session?.sock;
  const expectedGen = session?.connectionGen;

  if (!sock || session.connectionState !== "CONNECTED") {
    throw new Error(`WhatsApp account '${targetId}' is not connected`);
  }

  const jid = formatRecipientToJid(to);
  if (!jid) throw new Error("A valid WhatsApp recipient is required");
  assertAvailableGroup(jid, targetId);

  let buffer;
  if (Buffer.isBuffer(mediaBase64)) {
    buffer = mediaBase64;
  } else if (typeof mediaBase64 === "string") {
    let raw = mediaBase64.trim();
    if (raw.includes(",")) raw = raw.split(",")[1];
    buffer = Buffer.from(raw, "base64");
  } else {
    throw new Error("Invalid media payload: expected base64 string or buffer");
  }

  if (!buffer || buffer.length === 0) {
    throw new Error("Media payload is empty");
  }
  if (buffer.length > MAX_MEDIA_BYTES) {
    throw new Error(`Media payload exceeds maximum gateway size (${MAX_MEDIA_BYTES / (1024 * 1024)}MB)`);
  }

  const isDocument =
    type === "document" ||
    String(filename || "")
      .toLowerCase()
      .endsWith(".pdf");

  let messagePayload;
  if (!isDocument && (type === "image" || String(filename || "").match(/\.(jpe?g|png|webp|gif)$/i))) {
    const isJpeg = buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8;
    const isPng = buffer.length >= 2 && buffer[0] === 0x89 && buffer[1] === 0x50;
    const isWebp =
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP";
    const isGif =
      buffer.length >= 6 &&
      ["GIF87a", "GIF89a"].includes(buffer.subarray(0, 6).toString("ascii"));
    const lowerName = String(filename || "").toLowerCase();

    const mimetype = isWebp
      ? "image/webp"
      : isPng
        ? "image/png"
        : isJpeg
          ? "image/jpeg"
          : isGif
            ? "image/gif"
            : lowerName.endsWith(".webp")
              ? "image/webp"
              : lowerName.endsWith(".png")
                ? "image/png"
                : "image/jpeg";

    const defaultFilename =
      mimetype === "image/webp"
        ? "image.webp"
        : mimetype === "image/png"
          ? "birthday_card.png"
          : mimetype === "image/gif"
            ? "image.gif"
            : "birthday_card.jpg";

    messagePayload = {
      image: buffer,
      caption: caption || "",
      mimetype,
      fileName: filename || defaultFilename,
    };
  } else {
    messagePayload = {
      document: buffer,
      mimetype: getMimeType(filename),
      fileName: filename || "document.pdf",
      caption: caption || "",
    };
  }

  const payloadHash = crypto
    .createHash("sha256")
    .update(buffer)
    .update("|")
    .update(String(caption || ""))
    .digest("hex");

  return idempotencyStore.run(
    idempotencyKey,
    async () => {
      if (
        isShuttingDown ||
        !isVolumeWritePermitted() ||
        session.sock !== sock ||
        session.connectionGen !== expectedGen ||
        session.connectionState !== "CONNECTED"
      ) {
        throw new Error(`WhatsApp account '${targetId}' socket closed before media send`);
      }
      let result;
      try {
        result = await sock.sendMessage(jid, messagePayload);
      } catch (error) {
        throw formatSendError(error, jid);
      }

      return {
        success: true,
        id: result?.key?.id || null,
        timestamp: result?.messageTimestamp || null,
        accountId: targetId,
      };
    },
    {
      accountId: targetId,
      recipient: jid,
      messageType: isDocument ? "document" : "image",
      payloadHash,
    },
  );
}

function getMimeType(filename) {
  if (!filename) return "application/octet-stream";
  const ext = filename.split(".").pop().toLowerCase();
  const mimeMap = {
    pdf: "application/pdf",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    csv: "text/csv",
    txt: "text/plain",
  };
  return mimeMap[ext] || "application/octet-stream";
}

/**
 * Diagnostics & Benchmarks
 */
export function getGatewayMetrics() {
  const mem = process.memoryUsage();
  const accounts = getAllAccounts();
  let connectedCount = 0;
  let authWriteFailures = 0;
  let decryptionErrors = 0;
  let reconnectCount = 0;
  let webhookFailures = 0;

  for (const acc of accounts) {
    const s = activeSessions.get(acc.id);
    if (s?.connectionState === "CONNECTED") connectedCount += 1;
    authWriteFailures += Number(s?.authWriteFailures || 0);
    decryptionErrors += Number(s?.decryptionErrors || 0);
    reconnectCount += Number(s?.reconnectCount || 0);
    webhookFailures += Number(s?.webhookFailures || 0);
  }

  return {
    memory: {
      rssMb: (mem.rss / 1024 / 1024).toFixed(2),
      heapTotalMb: (mem.heapTotal / 1024 / 1024).toFixed(2),
      heapUsedMb: (mem.heapUsed / 1024 / 1024).toFixed(2),
      externalMb: (mem.external / 1024 / 1024).toFixed(2),
    },
    commitSha:
      process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || "unknown",
    volumeLockActive: Boolean(volumeLockHandle),
    volumeLockOwned: isVolumeLockRequired() ? Boolean(volumeLockHandle?.isOwned()) : Boolean(volumeLockHandle),
    volumeFenced: isVolumeFenced,
    fencingEpoch: volumeLockHandle?.fencingEpoch ?? null,
    accountsTotal: accounts.length,
    accountsConnected: connectedCount,
    activeSenderId: getActiveAccountId(),
    counters: {
      authWriteFailures,
      decryptionErrors,
      reconnectCount,
      webhookFailures,
    },
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  };
}

// Backward-compatible alias
export const logout = logoutSession;
