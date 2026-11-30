import { NextResponse } from "next/server";
import dns from "node:dns/promises";
import net from "node:net";
import { resolveWhatsAppSender, requireWhatsAppStaff } from "@/lib/whatsapp/account-access";
import { dispatchWhatsApp } from "@/lib/whatsapp/dispatch";

export const runtime = "nodejs";
const MAX_REMOTE_ATTACHMENT_BYTES = 15 * 1024 * 1024;

function buildDefaultAgentSignature(session) {
  return [
    "*Warm regards,*",
    "",
    `*${session.name || session.email || "CRM Team"}*`,
    "Insurance Advisor",
    "",
    "*Bima Headquarter*",
    "by *InsureDesk IMF Pvt. Ltd.*",
    "",
    "Phone: +91 88188 89660",
    "Email: insuredeskbhopal@gmail.com",
    "Website: www.bimaheadquarter.com",
    "",
    "*Comprehensive Insurance Solutions*",
    "Motor Insurance • Health Insurance • Life Insurance • Commercial Insurance • Marine Insurance • Policy Renewals • Claims Assistance",
  ].join("\n");
}

function hasExistingSignature(message) {
  const text = String(message || "").toLowerCase();
  return [
    "*comprehensive insurance solutions*",
    "team bimaheadquarter",
    "bima headquarter",
    "insuredesk imf",
    "your trusted insurance partner",
  ].some((marker) => text.includes(marker));
}

function withAgentSignature(message, signature) {
  const text = String(message || "").trim();
  const signOff = String(signature || "").trim();
  if (!signOff || hasExistingSignature(text)) return text;
  return `${text}\n\n${signOff}`;
}

function isDisallowedIpAddress(ip) {
  const cleanIp = String(ip || "").split("%")[0].trim().toLowerCase();
  const ipVersion = net.isIP(cleanIp);
  if (!ipVersion) return true;

  if (cleanIp.startsWith("::ffff:")) {
    return isDisallowedIpAddress(cleanIp.slice(7));
  }

  if (ipVersion === 6) {
    if (cleanIp === "::" || cleanIp === "::1") return true;
    // fc00::/7 (Unique local) & fe80::/10 (Link-local) & ff00::/8 (Multicast)
    if (/^(fc|fd|fe[89ab]|ff)/i.test(cleanIp)) return true;
    return false;
  }

  const parts = cleanIp.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

async function validateRemoteAttachmentUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw Object.assign(new Error("Invalid remote attachment URL"), { status: 400 });
  }

  if (
    parsed.protocol !== "https:" &&
    !(process.env.NODE_ENV !== "production" && parsed.protocol === "http:")
  ) {
    throw Object.assign(new Error("Remote attachments must use HTTPS"), { status: 400 });
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw Object.assign(new Error("Disallowed remote attachment host"), { status: 400 });
  }

  const allowedDomains = String(process.env.WHATSAPP_ALLOWED_MEDIA_DOMAINS || "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  if (
    allowedDomains.length > 0 &&
    !allowedDomains.some((d) => host === d || host.endsWith(`.${d}`))
  ) {
    throw Object.assign(new Error("Remote attachment host is not in allowed media domains"), {
      status: 400,
    });
  }

  if (net.isIP(host)) {
    if (isDisallowedIpAddress(host)) {
      throw Object.assign(new Error("Private or internal IP addresses are not permitted"), {
        status: 400,
      });
    }
    return parsed.toString();
  }

  let resolved;
  try {
    resolved = await dns.lookup(host, { all: true });
  } catch {
    throw Object.assign(new Error("Could not resolve remote attachment hostname"), {
      status: 400,
    });
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw Object.assign(new Error("Remote attachment host returned no DNS records"), {
      status: 400,
    });
  }

  for (const record of resolved) {
    if (isDisallowedIpAddress(record.address)) {
      throw Object.assign(
        new Error("Remote attachment resolved to a private or internal network address"),
        { status: 400 },
      );
    }
  }

  return parsed.toString();
}

async function resolveAttachmentPayload(attachment = {}, session = null) {
  const attachmentData =
    attachment.mediaBase64 || attachment.data || attachment.attachmentData || attachment.base64 || "";
  const attachmentUrl = attachment.attachmentUrl || attachment.url || attachment.mediaUrl || "";
  const rawFilename = String(
    attachment.filename || attachment.attachmentFileName || attachment.fileName || attachment.name || "",
  ).trim();
  const isPdf =
    String(attachment.mediaType || attachment.type || attachment.attachmentType || "").toLowerCase() ===
      "document" ||
    rawFilename.toLowerCase().endsWith(".pdf") ||
    String(attachmentData).startsWith("data:application/pdf") ||
    String(attachmentUrl).toLowerCase().endsWith(".pdf");

  const attachmentType = isPdf ? "document" : "image";
  const filename = rawFilename || (isPdf ? "quote.pdf" : "quote.jpg");
  const caption = attachment.caption || attachment.messageBody || "";

  if (attachmentData) {
    return {
      mediaBase64: String(attachmentData),
      mediaType: attachmentType,
      filename,
      caption,
    };
  }

  if (attachment.policyId || attachment.recordId) {
    try {
      const { prisma } = await import("@/lib/db/prisma");
      const record = await prisma.policyRecord.findFirst({
        where: {
          id: attachment.policyId || attachment.recordId,
          deletedAt: null,
          ...(session?.organizationId ? { organizationId: session.organizationId } : {}),
        },
        include: { uploadedFile: true },
      });
      if (record) {
        let pdfBuffer = null;
        if (record.pdfBytes) {
          pdfBuffer = Buffer.from(record.pdfBytes);
        } else if (record.uploadedFile?.storagePath) {
          const { getLocalPhysicalPath } = await import("@/lib/storage");
          const fs = await import("fs/promises");
          const localPath = getLocalPhysicalPath(record.uploadedFile.storagePath);
          pdfBuffer = await fs.readFile(localPath);
        }
        if (pdfBuffer) {
          const cleanNum = String(record.data?.policyNumber || record.selectedPolicyType || "Policy").replace(
            /[^a-zA-Z0-9_-]/g,
            "_",
          );
          const policyFileName = rawFilename || record.pdfFileName || `${cleanNum}.pdf`;
          return {
            mediaBase64: pdfBuffer.toString("base64"),
            mediaType: "document",
            filename: policyFileName.toLowerCase().endsWith(".pdf")
              ? policyFileName
              : `${policyFileName}.pdf`,
            caption,
          };
        }
      }
    } catch (err) {
      console.error("Failed to resolve policy attachment from DB:", err);
    }
  }

  if (!attachmentUrl) return null;
  const safeUrl = await validateRemoteAttachmentUrl(attachmentUrl);

  const response = await fetch(safeUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    throw Object.assign(new Error("Could not download remote attachment"), { status: 400 });
  }

  const contentLength = Number.parseInt(response.headers?.get?.("content-length") || "", 10);
  if (Number.isFinite(contentLength) && contentLength > MAX_REMOTE_ATTACHMENT_BYTES) {
    throw Object.assign(new Error("Remote attachment exceeds maximum allowed size (15MB)"), {
      status: 400,
    });
  }

  const contentType = String(response.headers?.get?.("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const allowedMime =
    contentType === "application/pdf" ||
    contentType.startsWith("image/") ||
    (!contentType && /\.(pdf|jpe?g|png|webp)$/i.test(filename)) ||
    (contentType === "application/octet-stream" && /\.(pdf|jpe?g|png|webp)$/i.test(filename));
  if (!allowedMime) {
    throw Object.assign(new Error("Unsupported remote attachment file type"), { status: 400 });
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0 || buffer.length > MAX_REMOTE_ATTACHMENT_BYTES) {
    throw Object.assign(new Error("Remote attachment size is invalid or exceeds 15MB limit"), {
      status: 400,
    });
  }

  return {
    mediaBase64: buffer.toString("base64"),
    mediaType: contentType === "application/pdf" ? "document" : attachmentType,
    filename,
    caption,
  };
}

export async function POST(request) {
  try {
    const session = await requireWhatsAppStaff(request, true);
    if (session.errorResponse) return session.errorResponse;

    const body = await request.json();

    // Allow all active staff roles (SUPER_ADMIN, ADMIN, MANAGER, AGENT) to send messages;
    // block VIEWERs (read-only) from sending WhatsApp messages.
    if (session.role === "VIEWER") {
      return NextResponse.json(
        { error: "Unauthorized: Viewer role has read-only access and cannot send WhatsApp messages" },
        { status: 403 },
      );
    }

    const recipient = body.recipient || body.phone;
    const { message } = body;
    let attachments = Array.isArray(body.attachments) ? [...body.attachments] : [];
    if (attachments.length === 0 && (body.attachPolicyDocument || body.attachedPolicy) && body.policyId) {
      attachments.push({
        policyId: body.policyId,
        filename: body.attachmentFilename || undefined,
      });
    }

    if (!recipient || (!message && attachments.length === 0 && !body.attachBirthdayCard)) {
      return NextResponse.json(
        { error: "Recipient and a message or attachment are required" },
        { status: 400 },
      );
    }

    const signedMessage = body.attachBirthdayCard
      ? String(message || "").trim()
      : withAgentSignature(message, body.signature || buildDefaultAgentSignature(session));

    const targetAccountId = await resolveWhatsAppSender(session);
    const idempotencyKey =
      request.headers?.get?.("x-idempotency-key") || body.idempotencyKey || null;
    const baseKey = idempotencyKey ? String(idempotencyKey).trim() : null;
    const makeContext = (suffix = null) => ({
      userId: session.userId,
      organizationId: session.organizationId,
      accountId: targetAccountId,
      recipientName: body.recipientName,
      ...(baseKey ? { idempotencyKey: suffix ? `${baseKey}:${suffix}` : baseKey } : {}),
    });

    // Render personalized birthday card directly in memory on-the-fly and dispatch
    if (body.attachBirthdayCard) {
      const { generateBirthdayCard } = await import("@/lib/birthday/card-renderer");
      const card = await generateBirthdayCard({ recipientName: body.recipientName || "Valued Client" });
      const imgRes = await dispatchWhatsApp(
        makeContext("bday"),
        "IMAGE",
        recipient,
        card.base64,
        "birthday_greeting.jpg",
        signedMessage,
      );
      return NextResponse.json({
        success: true,
        messageId: imgRes.id || null,
        accountId: targetAccountId,
      });
    }

    const resolvedAttachments = [];
    for (const attachment of attachments) {
      const resolved = await resolveAttachmentPayload(attachment, session);
      if (resolved) resolvedAttachments.push(resolved);
    }

    const responses = [];

    if (resolvedAttachments.length > 0) {
      for (let i = 0; i < resolvedAttachments.length; i++) {
        const att = resolvedAttachments[i];
        const attCaption = i === 0 ? signedMessage || att.caption || "" : att.caption;
        const attContext = makeContext(resolvedAttachments.length > 1 ? `att:${i}` : null);
        const attRes =
          att.mediaType === "document"
            ? await dispatchWhatsApp(attContext, "PDF", recipient, att.mediaBase64, att.filename, attCaption)
            : await dispatchWhatsApp(attContext, "IMAGE", recipient, att.mediaBase64, att.filename, attCaption);
        responses.push(attRes);
      }
    } else if (signedMessage) {
      const textRes = await dispatchWhatsApp(makeContext(), "TEXT", recipient, signedMessage);
      responses.push(textRes);
    }

    const firstResponse = responses[0];
    const msgId =
      typeof firstResponse === "object" ? firstResponse.id || firstResponse.response : firstResponse;

    return NextResponse.json({
      success: true,
      messageId: msgId ? String(msgId) : null,
      response: firstResponse,
      accountId: targetAccountId,
      attachmentCount: resolvedAttachments.length,
    });
  } catch (error) {
    console.error("Failed to send WhatsApp message:", error);
    return NextResponse.json(
      { error: error.message || "Failed to send WhatsApp message" },
      { status: error.status || 500 },
    );
  }
}
