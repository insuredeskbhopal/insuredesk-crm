import { NextResponse } from "next/server";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { isRenewalQuoteGroup, buildRenewalQuoteEntry, storeRenewalQuoteEntry } from "@/lib/whatsapp/renewal-quote-capture";
import { downloadWhatsAppMedia } from "@/lib/whatsapp/whatsapp-client";

export const runtime = "nodejs";
const WEBHOOK_REPLAY_WINDOW_MS = 5 * 60 * 1000;

function constantTimeEquals(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  return bufA.length > 0 && bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function verifyWebhookAuth(request, rawBody) {
  const expectedSecret = String(
    process.env.WHATSAPP_WEBHOOK_SECRET || process.env.OPENWA_WEBHOOK_SECRET || "",
  ).trim();
  if (!expectedSecret) return false;

  const headerSecret = request.headers?.get?.("x-webhook-secret");
  if (headerSecret && constantTimeEquals(headerSecret, expectedSecret)) {
    // Also verify timestamp freshness if signature headers are present
    const sigHeader = request.headers?.get?.("x-webhook-signature");
    const tsHeader = request.headers?.get?.("x-webhook-timestamp");
    if (!sigHeader || !tsHeader) return true;
    return verifyHmacHeaders(expectedSecret, tsHeader, sigHeader, rawBody);
  }

  const sigHeader = request.headers?.get?.("x-webhook-signature");
  const tsHeader = request.headers?.get?.("x-webhook-timestamp");
  if (sigHeader && tsHeader) {
    return verifyHmacHeaders(expectedSecret, tsHeader, sigHeader, rawBody);
  }

  return false;
}

function verifyHmacHeaders(secret, tsHeader, sigHeader, rawBody) {
  const tsMs = Number(tsHeader);
  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > WEBHOOK_REPLAY_WINDOW_MS) {
    return false;
  }
  const providedSig = String(sigHeader).replace(/^sha256=/i, "").trim().toLowerCase();
  const expectedSig = createHmac("sha256", secret)
    .update(`${tsHeader}.${rawBody}`)
    .digest("hex")
    .toLowerCase();
  return constantTimeEquals(providedSig, expectedSig);
}

function mapAckStatus(rawAck) {
  if (rawAck === -1 || rawAck === 0 || String(rawAck).toUpperCase() === "FAILED" || String(rawAck).toUpperCase() === "ERROR") {
    return "FAILED";
  }
  if (rawAck === 4 || rawAck === 5 || ["READ", "PLAYED"].includes(String(rawAck).toUpperCase())) {
    return "READ";
  }
  if (rawAck === 3 || String(rawAck).toUpperCase() === "DELIVERED") {
    return "DELIVERED";
  }
  return null;
}

const ACK_RANK = { PENDING: 0, SENDING: 0, UNCERTAIN: 1, SENT: 1, DELIVERED: 2, READ: 3, FAILED: 2 };

export async function POST(request) {
  try {
    const rawBody = await request.text();
    if (!verifyWebhookAuth(request, rawBody)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let payload;
    try {
      payload = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }

    const { searchParams } = new URL(request.url);
    const queryOrgId = searchParams.get("orgId") || null;
    const payloadOrgId = payload.organizationId || null;
    const accountId = String(payload.accountId || "").trim() || null;

    // Resolve organization strictly from WhatsAppAccount record or explicit orgId; NEVER fallback to findFirst()
    let organizationId = null;
    if (accountId && typeof prisma.whatsAppAccount?.findUnique === "function") {
      const accountRow = await prisma.whatsAppAccount
        .findUnique({ where: { id: accountId }, select: { organizationId: true } })
        .catch(() => null);
      if (accountRow?.organizationId) {
        const requestedOrg = payloadOrgId || queryOrgId;
        if (requestedOrg && requestedOrg !== accountRow.organizationId) {
          return NextResponse.json({ error: "Organization mismatch for WhatsApp account" }, { status: 403 });
        }
        organizationId = accountRow.organizationId;
      }
    }
    if (!organizationId) {
      organizationId = payloadOrgId || queryOrgId || null;
    }
    if (!organizationId) {
      console.warn("[Webhook] Ignored WhatsApp event without resolvable organizationId.");
      return NextResponse.json({ success: true, ignored: "missing_org" });
    }

    const event = payload.event; // "message", "stateChanged", "ack"
    const data = payload.data;

    if (event === "stateChanged" || payload.type === "stateChanged") {
      const state = typeof data === "string" ? data : payload.state || data?.state;

      if (["UNPAIRED", "DISCONNECTED", "AUTH_ERROR", "LOGGED_OUT"].includes(state)) {
        const windowBucket = Math.floor(Date.now() / (15 * 60 * 1000));
        const sourceKey = payload.eventId
          ? `whatsapp_disconnected:${organizationId}:${payload.eventId}`
          : `whatsapp_disconnected:${organizationId}:${accountId || "default"}:${state}:${windowBucket}`;

        const existingNotif =
          typeof prisma.notification.findFirst === "function"
            ? await prisma.notification.findFirst({ where: { organizationId, sourceKey }, select: { id: true } }).catch(() => null)
            : null;
        if (!existingNotif) {
          try {
            await prisma.notification.create({
              data: {
                organizationId,
                category: "SYSTEM",
                severity: "CRITICAL",
                title: "WhatsApp Session Disconnected",
                message: "Your WhatsApp gateway session disconnected. Open WhatsApp Setup to inspect status or scan the QR code.",
                module: "whatsapp-setup",
                actionUrl: "/operations/whatsapp-setup",
                sourceKey,
                metadata: { state, accountId },
              },
            });
          } catch (notifErr) {
            if (notifErr?.code !== "P2002") throw notifErr;
          }
        }
      }
    } else if (event === "message" || payload.type === "message") {
      const message = data || payload.message || {};
      const isGroup = Boolean(message.isGroupMsg || message.chat?.isGroup);
      const groupName = message.chat?.name || message.chat?.contact?.name || message.chat?.subject || "";
      const bodyText = String(message.body || message.caption || message.text || "").trim();
      const senderName = message.sender?.name || message.chat?.contact?.name || "Unknown";

      if (isGroup && isRenewalQuoteGroup(groupName)) {
        let mediaBase64 = message.mediaData?.data || (typeof message.body === "string" && (message.body.startsWith("data:image") || message.body.length > 500) ? message.body : "") || message.base64 || message.jpegThumbnail || "";
        const sourceMessageId = message.id || message.key?.id || "";

        if (!mediaBase64 && sourceMessageId && (message.isMedia || message.type === "image" || message.mimetype?.startsWith("image/"))) {
          try {
            mediaBase64 = await downloadWhatsAppMedia(sourceMessageId);
          } catch (err) {
            console.warn("[Webhook] Media fetch failed for quote capture:", err?.message || "error");
          }
        }

        const entry = await buildRenewalQuoteEntry({
          groupName,
          senderName,
          body: bodyText,
          caption: message.caption,
          mediaBase64,
          timestamp: message.messageTimestamp ? new Date(Number(message.messageTimestamp) * 1000) : new Date(),
          sourceMessageId,
        });

        if (entry) {
          await storeRenewalQuoteEntry(entry);
        }
      }

      if (!message.fromMe && !isGroup) {
        const rawFrom = String(message.from || "");
        const fromDigits = rawFrom.endsWith("@lid")
          ? ""
          : rawFrom.split("@")[0].replace(/\D/g, "");
        const last10 = fromDigits.length >= 10 ? fromDigits.slice(-10) : "";

        let profile = null;
        let ambiguousPhoneMatch = false;
        if (last10) {
          const candidates = [...new Set([fromDigits, last10, `91${last10}`, `+91${last10}`, `0${last10}`].filter(Boolean))];
          if (typeof prisma.customerProfile.findMany === "function") {
            const matches = await prisma.customerProfile.findMany({
              where: {
                organizationId,
                deletedAt: null,
                phone: { in: candidates },
              },
              take: 2,
            });
            if (matches.length === 1) profile = matches[0];
            else if (matches.length > 1) ambiguousPhoneMatch = true;
          } else {
            profile = await prisma.customerProfile.findFirst({
              where: {
                organizationId,
                deletedAt: null,
                phone: { in: candidates },
              },
            });
          }
        }

        const replyHash =
          message.id ||
          message.key?.id ||
          payload.eventId ||
          createHash("sha256")
            .update(`${rawFrom}|${message.messageTimestamp || ""}|${bodyText}`)
            .digest("hex")
            .slice(0, 16);
        const sourceKey = `whatsapp_reply:${organizationId}:${accountId || "default"}:${replyHash}`;

        const existingReply =
          typeof prisma.notification.findFirst === "function"
            ? await prisma.notification.findFirst({ where: { organizationId, sourceKey }, select: { id: true } }).catch(() => null)
            : null;

        if (!existingReply) {
          try {
            await prisma.notification.create({
              data: {
                organizationId,
                category: "CUSTOMER",
                severity: "INFO",
                title: `WhatsApp Reply from ${senderName}`,
                message: bodyText.length > 100 ? `${bodyText.substring(0, 100)}...` : bodyText,
                module: "customer-profiles",
                recordId: profile?.id || null,
                recordLabel: profile ? profile.name : fromDigits ? `***${fromDigits.slice(-4)}` : "WhatsApp Contact",
                actionUrl: profile ? `/operations/birthday-management` : null,
                sourceKey,
                metadata: {
                  accountId,
                  fromLast4: fromDigits ? fromDigits.slice(-4) : null,
                  ambiguousPhoneMatch,
                  messageId: message.id || null,
                },
              },
            });
          } catch (notifErr) {
            if (notifErr?.code !== "P2002") throw notifErr;
          }
        }
      }
    } else if (event === "ack" || payload.type === "ack") {
      const rawAck = data?.ack ?? (typeof data !== "object" ? data : undefined) ?? payload.ack;
      const messageId = payload.id || data?.id;
      const targetStatus = mapAckStatus(rawAck);

      if (messageId && targetStatus) {
        const queueItem = await prisma.whatsAppMessageQueue.findFirst({
          where: {
            openwaMessageId: String(messageId),
            organizationId,
            ...(accountId ? { accountId } : {}),
          },
        });
        if (queueItem) {
          const currentRank = ACK_RANK[queueItem.status] ?? 0;
          const nextRank = ACK_RANK[targetStatus] ?? 0;
          const canUpdate =
            targetStatus === "FAILED"
              ? !["DELIVERED", "READ"].includes(queueItem.status)
              : nextRank > currentRank && queueItem.status !== "FAILED";
          if (canUpdate) {
            await prisma.whatsAppMessageQueue.update({
              where: { id: queueItem.id },
              data: {
                status: targetStatus,
                ...(targetStatus === "FAILED"
                  ? { errorMessage: "Failed to deliver (WhatsApp gateway delivery error)" }
                  : {}),
              },
            });
          }
        }
      }
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("[Webhook] Processing failed:", error?.message || "internal_error");
    return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
  }
}
