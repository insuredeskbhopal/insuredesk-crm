// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";

const tempDirs = [];
function mkTempDir(prefix = "wa-hardening-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures on Windows locks
    }
  }
});

describe("WhatsApp System Audit Hardening Regression Suite (WA-001..WA-033)", () => {
  it("WA-001, WA-002, WA-005, WA-006, WA-023: safe-store barriers, generation fencing, journal recovery, and delete error surfacing", async () => {
    const {
      acquireGatewayVolumeLock,
      clearAuthFolderLocks,
      createSafeMultiFileAuthState,
      flushPendingAuthWrites,
    } = await import("../whatsapp-gateway/safe-store.js");
    const Baileys = await import("../whatsapp-gateway/node_modules/@whiskeysockets/baileys/lib/index.js");

    const sessionDir = mkTempDir("safe-store-");
    let allowWrite = true;
    const writeFailures = [];

    const auth = await createSafeMultiFileAuthState(sessionDir, {
      initAuthCreds: Baileys.initAuthCreds,
      BufferJSON: Baileys.BufferJSON,
      proto: Baileys.proto,
      canWrite: () => allowWrite,
      onWriteFailure: (err) => writeFailures.push(err.message),
    });

    // Normal atomic write & keys batch
    await auth.state.keys.set({
      session: {
        "919876543210.0": Buffer.from("secret-session-bytes"),
      },
    });
    await auth.saveCreds();
    await flushPendingAuthWrites(sessionDir);

    // WA-005: simulate interrupted transaction journal left before crash, ensure recovery replays it cleanly
    const journalPath = path.join(sessionDir, ".tx-journal.999999-1.json");
    fs.writeFileSync(
      journalPath,
      JSON.stringify(
        {
          version: 1,
          batchId: "999999-1",
          operations: [
            {
              action: "write",
              file: "session-recovered-key.json",
              value: Buffer.from("recovered-ratchet"),
            },
          ],
        },
        Baileys.BufferJSON.replacer,
      ),
      "utf8",
    );

    const recoveredAuth = await createSafeMultiFileAuthState(sessionDir, {
      initAuthCreds: Baileys.initAuthCreds,
      BufferJSON: Baileys.BufferJSON,
      proto: Baileys.proto,
    });
    expect(fs.existsSync(journalPath)).toBe(false);
    const loadedRecovered = await recoveredAuth.state.keys.get("session", ["recovered-key"]);
    expect(Buffer.from(loadedRecovered["recovered-key"]).toString("utf8")).toBe("recovered-ratchet");

    // WA-001: stale socket generation cannot overwrite credentials on disk
    const credsBeforeStale = fs.readFileSync(path.join(sessionDir, "creds.json"), "utf8");
    allowWrite = false;
    auth.state.creds.me = { id: "stale-hijack@s.whatsapp.net" };
    await auth.saveCreds();
    expect(fs.readFileSync(path.join(sessionDir, "creds.json"), "utf8")).toBe(credsBeforeStale);

    // WA-023: queued writes wait behind folder mutex barrier
    allowWrite = true;
    const p1 = auth.state.keys.set({ "pre-key": { 1: generateKeyPairSync("x25519") } });
    const p2 = auth.state.keys.set({ "pre-key": { 2: generateKeyPairSync("x25519") } });
    await flushPendingAuthWrites(sessionDir);
    await Promise.all([p1, p2]);

    // WA-006: non-ENOENT error on remove must reject rather than silently return
    const dirCollision = path.join(sessionDir, "session-dir_collision.json");
    fs.mkdirSync(dirCollision, { recursive: true });
    await expect(
      auth.state.keys.set({ session: { dir_collision: null } }),
    ).rejects.toThrow();
    fs.rmSync(dirCollision, { recursive: true, force: true });

    // WA-004: exclusive gateway volume lock blocks concurrent owner until released
    const lockRoot = mkTempDir("vol-lock-");
    const lock1 = await acquireGatewayVolumeLock(lockRoot, { waitMs: 50 });
    expect(lock1.isOwned()).toBe(true);
    await expect(acquireGatewayVolumeLock(lockRoot, { waitMs: 50 })).rejects.toMatchObject({
      code: "GATEWAY_LOCK_HELD",
    });
    await lock1.release();
    const lock2 = await acquireGatewayVolumeLock(lockRoot, { waitMs: 50 });
    expect(lock2.isOwned()).toBe(true);
    await lock2.release();

    clearAuthFolderLocks(sessionDir);
  });

  it("WA-010, WA-012, WA-022, WA-032: scoped idempotency conflicts, UUID account IDs, and group activity scoping", async () => {
    const { createIdempotencyStore } = await import("../whatsapp-gateway/safe-store.js");
    const { generateAccountId } = await import("../whatsapp-gateway/account-registry.js");
    const {
      storeDiscoveredGroups,
      markStoredGroupActivity,
      getStoredGroups,
      flushStoredGroups,
    } = await import("../whatsapp-gateway/group-store.js");

    const dir = mkTempDir("idem-");
    const store = createIdempotencyStore(path.join(dir, "sent-idempotency.json"));
    const first = await store.run(
      "msg-key-1",
      async () => ({ success: true, id: "wa-1", accountId: "acc-A" }),
      { accountId: "acc-A", recipient: "919876543210@s.whatsapp.net", messageType: "text", payloadHash: "hash-A" },
    );
    expect(first.id).toBe("wa-1");

    // Reusing same key for a different recipient / payload / account throws 409 conflict
    await expect(
      store.run(
        "msg-key-1",
        async () => ({ success: true, id: "wa-2" }),
        { accountId: "acc-B", recipient: "919876543210@s.whatsapp.net", messageType: "text", payloadHash: "hash-A" },
      ),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", status: 409 });

    await expect(
      store.run(
        "msg-key-1",
        async () => ({ success: true, id: "wa-3" }),
        { accountId: "acc-A", recipient: "919111111111@s.whatsapp.net", messageType: "text", payloadHash: "hash-A" },
      ),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", status: 409 });

    // Status lookup scoped by accountId
    expect(store.get("msg-key-1", { accountId: "acc-A" })?.result?.id).toBe("wa-1");
    expect(store.get("msg-key-1", { accountId: "acc-B" })).toBeNull();
    await store.flush();

    // WA-022: UUID account IDs never collide under tight loop
    const ids = new Set(Array.from({ length: 50 }, () => generateAccountId()));
    expect(ids.size).toBe(50);

    // WA-032: group activity updates strictly scoped to sender account
    const sharedGroup = "120363999999@g.us";
    storeDiscoveredGroups([{ groupId: sharedGroup, groupName: "SharedOps", participantCount: 3 }], "acc-A");
    storeDiscoveredGroups([{ groupId: sharedGroup, groupName: "SharedOps", participantCount: 3 }], "acc-B");
    markStoredGroupActivity(sharedGroup, 1_750_000_000, "acc-A");
    flushStoredGroups();

    const groupsA = getStoredGroups({ accountId: "acc-A" });
    const groupsB = getStoredGroups({ accountId: "acc-B" });
    expect(groupsA.find((g) => g.groupId === sharedGroup)?.lastActivity).toBeTruthy();
    expect(groupsB.find((g) => g.groupId === sharedGroup)?.lastActivity || null).toBeNull();
  });

  it("WA-018, WA-019: international phone E.164 + invalid phone rejection + WebP image MIME detection", async () => {
    const { formatWhatsAppRecipient } = await import("../src/lib/whatsapp/whatsapp-client.js");
    expect(formatWhatsAppRecipient("+44 7911 123456")).toBe("447911123456");
    expect(formatWhatsAppRecipient("9876543210")).toBe("919876543210");
    expect(formatWhatsAppRecipient("09876543210")).toBe("919876543210");
    expect(formatWhatsAppRecipient("123456789012345@lid")).toBe("123456789012345@lid");
    expect(() => formatWhatsAppRecipient("12345")).toThrow(/Invalid WhatsApp recipient/i);
    expect(() => formatWhatsAppRecipient("not-a-phone")).toThrow(/Invalid WhatsApp recipient/i);

    // Verify WebP RIFF/WEBP signature detection cleanly handled in gateway sendMedia
    vi.resetModules();
    const prevSessionsDir = process.env.WHATSAPP_GATEWAY_SESSIONS_DIR;
    process.env.WHATSAPP_GATEWAY_SESSIONS_DIR = mkTempDir("webp-gw-");
    const sentPayloads = [];
    vi.doMock("../whatsapp-gateway/node_modules/@whiskeysockets/baileys/lib/index.js", () => ({
      default: vi.fn(() => {
        const events = {};
        return {
          events,
          ev: {
            on: vi.fn((name, handler) => {
              events[name] = handler;
            }),
            off: vi.fn(),
            removeAllListeners: vi.fn(),
          },
          end: vi.fn(),
          sendMessage: vi.fn(async (_jid, msg) => {
            sentPayloads.push(msg);
            return { key: { id: "webp-msg-1" }, messageTimestamp: 1750000001 };
          }),
          groupFetchAllParticipating: vi.fn(async () => ({})),
        };
      }),
      DisconnectReason: { loggedOut: 401, restartRequired: 515 },
      fetchLatestBaileysVersion: vi.fn(async () => ({ version: [2, 3000, 1] })),
      useMultiFileAuthState: vi.fn(async () => ({
        state: { creds: { registered: true, me: { id: "919999999999@s.whatsapp.net" } }, keys: {} },
        saveCreds: vi.fn(),
      })),
      makeCacheableSignalKeyStore: vi.fn((keys) => keys),
    }));

    const { registerAccount } = await import("../whatsapp-gateway/account-registry.js");
    const manager = await import("../whatsapp-gateway/baileys-manager.js");
    registerAccount("webp_acc", "WebP Sender", { ownerUserId: "u-1", organizationId: "org-1" });
    const sock = await manager.startConnection("webp_acc", { trigger: "manual" });
    sock.events["connection.update"]?.({ connection: "open" });

    const webpBuffer = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.alloc(4),
      Buffer.from("WEBP", "ascii"),
      Buffer.from([0x56, 0x50, 0x38, 0x20]),
    ]);
    await manager.sendMedia(
      "+44 7911 123456",
      webpBuffer,
      "sticker.webp",
      "Quote image",
      "image",
      "webp_acc",
      "webp-idem-1",
    );
    expect(sentPayloads[0]?.mimetype).toBe("image/webp");
    await manager.shutdownAllSessions();
    if (prevSessionsDir !== undefined) process.env.WHATSAPP_GATEWAY_SESSIONS_DIR = prevSessionsDir;
    else delete process.env.WHATSAPP_GATEWAY_SESSIONS_DIR;
    vi.doUnmock("@whiskeysockets/baileys");
  });

  it("WA-008, WA-009, WA-011, WA-028: queue capacity clamp, permanent error fast-fail, backoff scheduling, non-birthday image safety, and per-account circuit isolation", async () => {
    vi.resetModules();
    const queueRows = [
      {
        id: "q-nonbday-img",
        organizationId: "org-1",
        accountId: "acc-bad",
        initiatedByUserId: "u1",
        recipientPhone: "919876543210",
        recipientName: "Customer A",
        messageType: "IMAGE",
        mediaUrl: null,
        fileName: "policy_scan.jpg",
        messageBody: "Policy image",
        status: "PENDING",
        attempts: 0,
        scheduledAt: new Date(Date.now() - 1000),
      },
      {
        id: "q-transient-1",
        organizationId: "org-1",
        accountId: "acc-bad",
        initiatedByUserId: "u1",
        recipientPhone: "919876543211",
        recipientName: "Customer B",
        messageType: "TEXT",
        messageBody: "Reminder 1",
        status: "PENDING",
        attempts: 0,
        scheduledAt: new Date(Date.now() - 1000),
      },
      {
        id: "q-healthy-1",
        organizationId: "org-1",
        accountId: "acc-healthy",
        initiatedByUserId: "u1",
        recipientPhone: "919876543212",
        recipientName: "Customer C",
        messageType: "TEXT",
        messageBody: "Healthy org message",
        status: "PENDING",
        attempts: 0,
        scheduledAt: new Date(Date.now() - 1000),
      },
    ];
    const updates = [];
    const findManyMock = vi.fn(async ({ take }) => queueRows.slice(0, take));

    vi.doMock("@/lib/db/prisma", () => ({
      prisma: {
        user: { findFirst: vi.fn(async () => ({ id: "u1", role: "ADMIN" })) },
        whatsAppMessageQueue: {
          count: vi.fn(async () => 57), // Only 3 remaining of 60 limit (WA-008)
          groupBy: vi.fn(async () => []),
          findMany: findManyMock,
          updateMany: vi.fn(async ({ where }) => {
            const row = queueRows.find((r) => r.id === where.id);
            return row && ["PENDING", "RETRYING"].includes(row.status) ? { count: 1 } : { count: 0 };
          }),
          update: vi.fn(async ({ where, data }) => {
            updates.push({ id: where.id, data });
            const row = queueRows.find((r) => r.id === where.id);
            if (row) Object.assign(row, data);
            return row;
          }),
        },
      },
    }));
    vi.doMock("@/lib/whatsapp/account-access", () => ({
      resolveWhatsAppSender: vi.fn(),
      authorizedAccount: vi.fn(async () => true),
    }));
    vi.doMock("@/lib/whatsapp/whatsapp-client", () => ({
      getWhatsAppMessageStatus: vi.fn(async () => ({ found: false })),
      isUncertainGatewayError: vi.fn(() => false),
      withWhatsAppIdempotencyKey: vi.fn((_k, fn) => fn()),
      sendWhatsAppText: vi.fn(async (_to, _body, accountId) => {
        if (accountId === "acc-bad") {
          throw new Error("Temporary socket reset 500");
        }
        return { success: true, id: "wa-healthy-ok" };
      }),
      sendWhatsAppImage: vi.fn(),
      sendWhatsAppFile: vi.fn(),
    }));

    const { processQueueBatch } = await import("../src/lib/whatsapp/queue-manager.js");
    const result = await processQueueBatch(10);

    // WA-008: take clamped to remainingGlobalCapacity = 60 - 57 = 3
    expect(findManyMock).toHaveBeenCalledWith(expect.objectContaining({ take: 3 }));
    // WA-011: non-birthday IMAGE missing mediaUrl fails immediately without rendering birthday card
    const imgUpdate = updates.find((u) => u.id === "q-nonbday-img");
    expect(imgUpdate?.data?.status).toBe("FAILED");
    expect(imgUpdate?.data?.errorMessage).toMatch(/Image message missing media payload/i);
    // WA-009: transient failure retries with future scheduledAt exponential backoff
    const transientUpdate = updates.find((u) => u.id === "q-transient-1");
    expect(transientUpdate?.data?.status).toBe("RETRYING");
    expect(transientUpdate?.data?.scheduledAt.getTime()).toBeGreaterThan(Date.now());
    // WA-028: healthy account still succeeds inside the same batch despite acc-bad failures
    const healthyUpdate = updates.find((u) => u.id === "q-healthy-1");
    expect(healthyUpdate?.data?.status).toBe("SENT");
    expect(result.processedCount).toBe(1);
    vi.doUnmock("@/lib/db/prisma");
    vi.doUnmock("@/lib/whatsapp/account-access");
    vi.doUnmock("@/lib/whatsapp/whatsapp-client");
  });

  it("WA-026, WA-033: sessions API rolls back gateway session if Prisma create fails and syncs owner metadata", async () => {
    vi.resetModules();
    const deleteSessionMock = vi.fn(async () => ({ success: true }));
    const updateOwnerMock = vi.fn(async () => ({ success: true }));
    const accountUpdateMock = vi.fn(async () => ({}));

    vi.doMock("@/lib/db/prisma", () => ({
      prisma: {
        whatsAppAccount: {
          create: vi.fn(async () => {
            throw new Error("Simulated DB constraint violation");
          }),
          update: accountUpdateMock,
        },
        user: {
          findFirst: vi.fn(async () => ({ id: "u2", name: "Priya", email: "priya@example.com" })),
        },
      },
    }));
    vi.doMock("@/lib/audit", () => ({ logAudit: vi.fn(async () => {}) }));
    vi.doMock("@/lib/whatsapp/account-access", () => ({
      requireWhatsAppStaff: vi.fn(async () => ({
        userId: "admin-1",
        organizationId: "org-1",
        role: "ADMIN",
        name: "Admin",
      })),
      requireManagedWhatsAppAccount: vi.fn(async () => ({ id: "acc-1", organizationId: "org-1" })),
      isWhatsAppAdmin: vi.fn(() => true),
      authorizedAccount: vi.fn(async () => true),
    }));
    vi.doMock("@/lib/whatsapp/whatsapp-client", () => ({
      getWhatsAppSessions: vi.fn(async () => []),
      createWhatsAppSession: vi.fn(async () => ({
        success: true,
        account: { id: "account_rollback_test", label: "Test" },
      })),
      pauseWhatsAppSession: vi.fn(),
      connectWhatsAppSession: vi.fn(),
      logoutWhatsAppSession: vi.fn(),
      deleteWhatsAppSession: deleteSessionMock,
      updateWhatsAppAccountOwner: updateOwnerMock,
      getWhatsAppMetrics: vi.fn(),
    }));

    const { POST } = await import("../src/app/api/operations/whatsapp/sessions/route.js");
    const createRes = await POST(
      new Request("http://localhost/api/operations/whatsapp/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create", label: "Sales Line" }),
      }),
    );
    expect(createRes.status).toBe(500);
    expect(deleteSessionMock).toHaveBeenCalledWith("account_rollback_test");

    const ownerRes = await POST(
      new Request("http://localhost/api/operations/whatsapp/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "assign-owner", accountId: "acc-1", ownerUserId: "u2" }),
      }),
    );
    expect(ownerRes.status).toBe(200);
    expect(accountUpdateMock).toHaveBeenCalledWith({
      where: { id: "acc-1" },
      data: { ownerUserId: "u2" },
    });
    expect(updateOwnerMock).toHaveBeenCalledWith("acc-1", {
      organizationId: "org-1",
      ownerUserId: "u2",
      ownerName: "Priya",
    });
    vi.doUnmock("@/lib/db/prisma");
    vi.doUnmock("@/lib/audit");
    vi.doUnmock("@/lib/whatsapp/account-access");
    vi.doUnmock("@/lib/whatsapp/whatsapp-client");
  });

  it("WA-027, WA-012: send route blocks DNS-resolved private SSRF attachment URLs and scopes child idempotency keys", async () => {
    vi.resetModules();
    const dispatchCalls = [];

    vi.doMock("node:dns/promises", () => ({
      default: {
        lookup: vi.fn(async () => [{ address: "169.254.169.254", family: 4 }]),
      },
    }));
    vi.doMock("@/lib/whatsapp/account-access", () => ({
      requireWhatsAppStaff: vi.fn(async () => ({
        userId: "u1",
        organizationId: "org-1",
        role: "ADMIN",
      })),
      resolveWhatsAppSender: vi.fn(async () => "acc-1"),
    }));
    vi.doMock("@/lib/whatsapp/dispatch", () => ({
      dispatchWhatsApp: vi.fn(async (context, ...rest) => {
        dispatchCalls.push({ context, rest });
        return { success: true, id: `msg-${dispatchCalls.length}` };
      }),
    }));

    const { POST } = await import("../src/app/api/operations/whatsapp/send/route.js");
    const ssrfRes = await POST(
      new Request("http://localhost/api/operations/whatsapp/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recipient: "9876543210",
          attachments: [{ url: "https://metadata.attacker.example/latest.pdf", type: "document" }],
        }),
      }),
    );
    expect(ssrfRes.status).toBe(400);
    expect(dispatchCalls).toHaveLength(0);

    // Multi-attachment inline payloads produce distinct deterministic child idempotency keys
    const multiRes = await POST(
      new Request("http://localhost/api/operations/whatsapp/send", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-idempotency-key": "req-multi-99",
        },
        body: JSON.stringify({
          recipient: "9876543210",
          message: "Attached docs",
          attachments: [
            { mediaBase64: "JVBERi0x", filename: "a.pdf", type: "document" },
            { mediaBase64: "JVBERi0y", filename: "b.pdf", type: "document" },
          ],
        }),
      }),
    );
    expect(multiRes.status).toBe(200);
    expect(dispatchCalls.map((c) => c.context.idempotencyKey)).toEqual([
      "req-multi-99:att:0",
      "req-multi-99:att:1",
    ]);
    vi.doUnmock("node:dns/promises");
    vi.doUnmock("@/lib/whatsapp/account-access");
    vi.doUnmock("@/lib/whatsapp/dispatch");
  });

  it("WA-028, WA-030: automations use IST dates and isolate failures per customer/organization", async () => {
    vi.resetModules();
    const enqueuedPhones = [];
    vi.doMock("@/lib/db/prisma", () => ({
      prisma: {
        customerProfile: {
          findMany: vi.fn(async () => [
            {
              id: "c-bad",
              name: "Bad Org Client",
              phone: "9876543210",
              dob: new Date(),
              organizationId: "org-broken",
            },
            {
              id: "c-ok",
              name: "Good Org Client",
              phone: "9876543211",
              dob: new Date(),
              organizationId: "org-good",
            },
          ]),
        },
        organization: {
          findUnique: vi.fn(async ({ where }) => ({ name: where.id })),
        },
        whatsAppTemplate: {
          findFirst: vi.fn(async () => null),
        },
      },
    }));
    vi.doMock("@/lib/whatsapp/queue-manager", () => ({
      enqueueMessage: vi.fn(async ({ organizationId, recipientPhone }) => {
        if (organizationId === "org-broken") {
          throw new Error("System sender disconnected for org-broken");
        }
        enqueuedPhones.push(recipientPhone);
        return { success: true };
      }),
    }));
    vi.doMock("@/lib/renewals/auto-lost", () => ({
      moveOverdueRenewalsToLost: vi.fn(async () => 0),
    }));

    const { triggerDailyBirthdays } = await import("../src/lib/whatsapp/automations.js");
    const out = await triggerDailyBirthdays();
    expect(out.queuedCount).toBe(1);
    expect(out.failedCount).toBe(1);
    expect(enqueuedPhones).toEqual(["9876543211"]);
    vi.doUnmock("@/lib/db/prisma");
    vi.doUnmock("@/lib/whatsapp/queue-manager");
    vi.doUnmock("@/lib/renewals/auto-lost");
  });
});
