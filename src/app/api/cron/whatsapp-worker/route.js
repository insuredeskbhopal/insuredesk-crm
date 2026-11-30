import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import {
  triggerDailyBirthdays,
  triggerInternalOperationsDigest,
  triggerUpcomingRenewals,
} from "@/lib/whatsapp/automations";
import { processQueueBatch } from "@/lib/whatsapp/queue-manager";
import { evaluateStaffPresence } from "@/lib/presence/presence-monitor";

export const runtime = "nodejs";

export async function GET(request) {
  return handleWorker(request);
}

export async function POST(request) {
  return handleWorker(request);
}

function constantTimeMatch(provided, expected) {
  const a = Buffer.from(String(provided || ""), "utf8");
  const b = Buffer.from(String(expected || ""), "utf8");
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

function isAuthorized(request) {
  const secret = String(process.env.CRON_SECRET || "").trim();
  if (!secret && process.env.NODE_ENV !== "production") return true;
  if (!secret) return false;

  const authHeader = String(request.headers.get("authorization") || "");
  const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const cronHeader = String(request.headers.get("x-cron-secret") || "").trim();

  // WA-031: Header-only authentication so secrets never leak via URL query strings or referrer/access logs
  return constantTimeMatch(bearerToken, secret) || constantTimeMatch(cronHeader, secret);
}

async function handleWorker(request) {
  try {
    // Secure the cron endpoint.
    if (!isAuthorized(request)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);

    const runScans = searchParams.get("runScans") === "true";
    let scansResult = null;

    // 1. Run daily scans if requested
    if (runScans) {
      console.log("Triggering daily WhatsApp automation scans...");
      const birthdays = await triggerDailyBirthdays();
      const renewals = await triggerUpcomingRenewals();
      const internalDigest = await triggerInternalOperationsDigest();
      scansResult = {
        birthdaysQueued: birthdays.queuedCount,
        renewalsQueued: renewals.queuedCount,
        renewalsAutoLost: renewals.autoLostCount,
        internalDigestQueued: internalDigest.queuedCount,
      };
    }

    // 2. Evaluate staff presence and queue absence warnings (active 10:00 AM - 6:30 PM IST)
    let presenceResult = null;
    try {
      presenceResult = await evaluateStaffPresence();
    } catch (presenceErr) {
      console.error("Presence evaluation failed in cron worker:", presenceErr);
    }

    // 3. Process a batch of messages from the queue
    console.log("Processing WhatsApp message queue batch...");
    const batchResult = await processQueueBatch(5);

    return NextResponse.json({
      success: true,
      scansExecuted: runScans,
      scansResult,
      presenceResult,
      batchResult,
      timestamp: new Date(),
    });
  } catch (error) {
    console.error("WhatsApp worker execution failed:", error);
    return NextResponse.json(
      { error: error.message || "Worker execution failed" },
      { status: 500 }
    );
  }
}
