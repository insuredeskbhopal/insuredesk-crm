// @vitest-environment node
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  notification: { create: vi.fn(), findFirst: vi.fn(async () => null) },
  whatsAppMessageQueue: { findFirst: vi.fn(), update: vi.fn() },
  whatsAppAccount: { findUnique: vi.fn(async () => null) },
  customerProfile: { findFirst: vi.fn(), findMany: vi.fn(async () => []) },
  organization: { findFirst: vi.fn(async () => ({ id: "org-test-1" })) },
  isRenewalQuoteGroup: vi.fn(() => false),
  buildRenewalQuoteEntry: vi.fn(),
  storeRenewalQuoteEntry: vi.fn(),
  downloadWhatsAppMedia: vi.fn(),
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    notification: m.notification,
    whatsAppMessageQueue: m.whatsAppMessageQueue,
    whatsAppAccount: m.whatsAppAccount,
    customerProfile: m.customerProfile,
    organization: m.organization,
  },
}));

vi.mock("@/lib/whatsapp/renewal-quote-capture", () => ({
  isRenewalQuoteGroup: m.isRenewalQuoteGroup,
  buildRenewalQuoteEntry: m.buildRenewalQuoteEntry,
  storeRenewalQuoteEntry: m.storeRenewalQuoteEntry,
}));

vi.mock("@/lib/whatsapp/whatsapp-client", () => ({
  downloadWhatsAppMedia: m.downloadWhatsAppMedia,
}));

import { POST } from "@/app/api/operations/whatsapp/webhook/route";

function createMockRequest(url, body = {}, headers = {}) {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("WhatsApp Webhook Security (Fail-Closed Secret Enforcement)", () => {
  const originalSecret = process.env.OPENWA_WEBHOOK_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (originalSecret !== undefined) {
      process.env.OPENWA_WEBHOOK_SECRET = originalSecret;
    } else {
      delete process.env.OPENWA_WEBHOOK_SECRET;
    }
  });

  it("rejects request with 401 when OPENWA_WEBHOOK_SECRET is completely unset in the environment", async () => {
    delete process.env.OPENWA_WEBHOOK_SECRET;

    const req = createMockRequest("http://localhost/api/operations/whatsapp/webhook?secret=any-secret", {
      event: "stateChanged",
      state: "DISCONNECTED",
    });

    const res = await POST(req);
    expect(res.status).toBe(401);

    const body = await res.json();
    expect(body).toEqual({ error: "Unauthorized" });

    // Zero database operations
    expect(m.notification.create).not.toHaveBeenCalled();
    expect(m.whatsAppMessageQueue.update).not.toHaveBeenCalled();
    expect(m.storeRenewalQuoteEntry).not.toHaveBeenCalled();
    expect(m.downloadWhatsAppMedia).not.toHaveBeenCalled();
  });

  it("rejects request with 401 when OPENWA_WEBHOOK_SECRET is an empty string", async () => {
    process.env.OPENWA_WEBHOOK_SECRET = "";

    const req = createMockRequest("http://localhost/api/operations/whatsapp/webhook?secret=any-secret", {
      event: "stateChanged",
      state: "DISCONNECTED",
    });

    const res = await POST(req);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });

    expect(m.notification.create).not.toHaveBeenCalled();
  });

  it("rejects request with 401 when OPENWA_WEBHOOK_SECRET is whitespace only", async () => {
    process.env.OPENWA_WEBHOOK_SECRET = "   ";

    const req = createMockRequest("http://localhost/api/operations/whatsapp/webhook?secret=any-secret", {
      event: "stateChanged",
      state: "DISCONNECTED",
    });

    const res = await POST(req);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });

    expect(m.notification.create).not.toHaveBeenCalled();
  });

  it("rejects request with 401 when caller omits the ?secret= query parameter", async () => {
    process.env.OPENWA_WEBHOOK_SECRET = "super-secret-token-12345";

    const req = createMockRequest("http://localhost/api/operations/whatsapp/webhook", {
      event: "stateChanged",
      state: "DISCONNECTED",
    });

    const res = await POST(req);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });

    expect(m.notification.create).not.toHaveBeenCalled();
  });

  it("rejects request with 401 when caller provides an incorrect secret header of matching length", async () => {
    process.env.OPENWA_WEBHOOK_SECRET = "super-secret-token-12345";

    const req = createMockRequest(
      "http://localhost/api/operations/whatsapp/webhook",
      { event: "stateChanged", state: "DISCONNECTED" },
      { "x-webhook-secret": "wrong-secret-token-99999" },
    );

    const res = await POST(req);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });

    expect(m.notification.create).not.toHaveBeenCalled();
  });

  it("rejects query-string ?secret= tokens even when matching OPENWA_WEBHOOK_SECRET (header/HMAC only)", async () => {
    const SECRET = "super-secret-token-12345";
    process.env.OPENWA_WEBHOOK_SECRET = SECRET;

    const req = createMockRequest(
      `http://localhost/api/operations/whatsapp/webhook?secret=${encodeURIComponent(SECRET)}`,
      { event: "stateChanged", state: "DISCONNECTED", organizationId: "org-test-1" },
    );

    const res = await POST(req);
    expect(res.status).toBe(401);
    expect(m.notification.create).not.toHaveBeenCalled();
  });

  it("safely handles different-length secrets without unhandled exceptions and returns 401", async () => {
    process.env.OPENWA_WEBHOOK_SECRET = "super-secret-token-12345";

    const reqShort = createMockRequest(
      "http://localhost/api/operations/whatsapp/webhook",
      { event: "stateChanged", state: "DISCONNECTED" },
      { "x-webhook-secret": "short" },
    );
    const resShort = await POST(reqShort);
    expect(resShort.status).toBe(401);
    expect(await resShort.json()).toEqual({ error: "Unauthorized" });

    const reqLong = createMockRequest(
      "http://localhost/api/operations/whatsapp/webhook",
      { event: "stateChanged", state: "DISCONNECTED" },
      { "x-webhook-secret": "way-longer-than-the-actual-token-here" },
    );
    const resLong = await POST(reqLong);
    expect(resLong.status).toBe(401);
    expect(await resLong.json()).toEqual({ error: "Unauthorized" });

    expect(m.notification.create).not.toHaveBeenCalled();
    expect(m.whatsAppMessageQueue.update).not.toHaveBeenCalled();
  });

  it("does not expose the configured secret in error responses or body", async () => {
    const SECRET = "confidential-production-secret-999";
    process.env.OPENWA_WEBHOOK_SECRET = SECRET;

    const req = createMockRequest(
      "http://localhost/api/operations/whatsapp/webhook",
      {},
      { "x-webhook-secret": "invalid" },
    );
    const res = await POST(req);
    const rawText = await res.text();

    expect(rawText).not.toContain(SECRET);
    expect(JSON.parse(rawText)).toEqual({ error: "Unauthorized" });
  });

  it("never falls back to prisma.organization.findFirst when orgId and accountId mapping are absent (WA-013)", async () => {
    const SECRET = "valid-test-webhook-secret-xyz";
    process.env.OPENWA_WEBHOOK_SECRET = SECRET;

    const req = createMockRequest(
      "http://localhost/api/operations/whatsapp/webhook",
      { event: "stateChanged", state: "DISCONNECTED" },
      { "x-webhook-secret": SECRET },
    );
    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, ignored: "missing_org" });
    expect(m.organization.findFirst).not.toHaveBeenCalled();
    expect(m.notification.create).not.toHaveBeenCalled();
  });

  it("permits signed HMAC / header event processing, org resolution, and monotonic DELIVERED/READ/FAILED acks", async () => {
    const SECRET = "valid-test-webhook-secret-xyz";
    process.env.OPENWA_WEBHOOK_SECRET = SECRET;

    const stateBody = {
      event: "stateChanged",
      state: "DISCONNECTED",
      accountId: "acc-org-1",
    };
    const ts = String(Date.now());
    const sig = createHmac("sha256", SECRET)
      .update(`${ts}.${JSON.stringify(stateBody)}`)
      .digest("hex");

    m.whatsAppAccount.findUnique.mockResolvedValueOnce({ organizationId: "org-test-1" });

    const reqState = createMockRequest(
      "http://localhost/api/operations/whatsapp/webhook",
      stateBody,
      {
        "x-webhook-secret": SECRET,
        "x-webhook-timestamp": ts,
        "x-webhook-signature": `sha256=${sig}`,
      },
    );

    const resState = await POST(reqState);
    expect(resState.status).toBe(200);
    expect(await resState.json()).toEqual({ success: true });
    expect(m.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: "org-test-1",
          category: "SYSTEM",
          severity: "CRITICAL",
          title: "WhatsApp Session Disconnected",
        }),
      }),
    );

    // Pure HMAC signature WITHOUT plaintext x-webhook-secret header is accepted
    const hmacOnlyBody = {
      event: "ack",
      id: "msg-hmac-only",
      ack: "READ",
      accountId: "acc-org-1",
      organizationId: "org-test-1",
    };
    const hmacOnlySig = createHmac("sha256", SECRET)
      .update(`${ts}.${JSON.stringify(hmacOnlyBody)}`)
      .digest("hex");
    m.whatsAppAccount.findUnique.mockResolvedValueOnce({ organizationId: "org-test-1" });
    m.whatsAppMessageQueue.findFirst.mockResolvedValueOnce({
      id: "queue-item-hmac",
      status: "DELIVERED",
    });
    const resHmacOnly = await POST(
      createMockRequest("http://localhost/api/operations/whatsapp/webhook", hmacOnlyBody, {
        "x-webhook-timestamp": ts,
        "x-webhook-signature": `sha256=${hmacOnlySig}`,
      }),
    );
    expect(resHmacOnly.status).toBe(200);
    expect(m.whatsAppMessageQueue.update).toHaveBeenCalledWith({
      where: { id: "queue-item-hmac" },
      data: { status: "READ" },
    });

    // Ack DELIVERED (3) upgrades SENT -> DELIVERED; READ cannot be downgraded back to DELIVERED
    m.whatsAppMessageQueue.findFirst.mockResolvedValueOnce({
      id: "queue-item-1",
      status: "SENT",
    });
    const resDelivered = await POST(
      createMockRequest(
        "http://localhost/api/operations/whatsapp/webhook?orgId=org-test-1",
        { event: "ack", id: "msg-100", ack: 3, accountId: "acc-org-1" },
        { "x-webhook-secret": SECRET },
      ),
    );
    expect(resDelivered.status).toBe(200);
    expect(m.whatsAppMessageQueue.update).toHaveBeenCalledWith({
      where: { id: "queue-item-1" },
      data: { status: "DELIVERED" },
    });

    m.whatsAppMessageQueue.findFirst.mockResolvedValueOnce({
      id: "queue-item-42",
      status: "SENT",
    });
    const resFailed = await POST(
      createMockRequest(
        "http://localhost/api/operations/whatsapp/webhook?orgId=org-test-1",
        { event: "ack", id: "msg-123", ack: -1 },
        { "x-webhook-secret": SECRET },
      ),
    );
    expect(resFailed.status).toBe(200);
    expect(m.whatsAppMessageQueue.update).toHaveBeenCalledWith({
      where: { id: "queue-item-42" },
      data: expect.objectContaining({
        status: "FAILED",
      }),
    });
  });
});
