import { prisma } from "@/lib/db/prisma";
import { normalizeRecord } from "@/lib/records";
import { enqueueMessage } from "./queue-manager";
import { moveOverdueRenewalsToLost } from "@/lib/renewals/auto-lost";

const INTERNAL_AUTOMATION_PHONE = process.env.INTERNAL_WHATSAPP_ALERT_PHONE || "8818889660";
const OPEN_TASK_STATUSES = [
  "DRAFT",
  "OPEN",
  "ASSIGNED",
  "IN_PROGRESS",
  "WAITING_CUSTOMER",
  "WAITING_INSURANCE_COMPANY",
  "WAITING_DOCUMENTS",
  "ESCALATED",
];

// Resolve calendar year/month/day strictly in Asia/Kolkata (IST) regardless of server container TZ
function getIstDateParts(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month = Number(parts.find((p) => p.type === "month")?.value);
  const day = Number(parts.find((p) => p.type === "day")?.value);
  if (!year || !month || !day) return null;
  return {
    year,
    month,
    day,
    isoDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    ddMmYyyy: `${String(day).padStart(2, "0")}-${String(month).padStart(2, "0")}-${year}`,
    utcMidnightMs: Date.UTC(year, month - 1, day),
  };
}

// Helper to format dates nicely in IST (DD-MM-YYYY)
function formatDate(dateStr) {
  if (!dateStr) return "N/A";
  const parts = getIstDateParts(dateStr);
  return parts ? parts.ddMmYyyy : dateStr;
}

// Calculate days left until a date strictly on IST calendar boundaries
function calculateDaysLeft(dateStr, referenceDate = new Date()) {
  if (!dateStr) return null;
  const expiryParts = getIstDateParts(dateStr);
  const todayParts = getIstDateParts(referenceDate);
  if (!expiryParts || !todayParts) return null;
  return Math.round((expiryParts.utcMidnightMs - todayParts.utcMidnightMs) / (1000 * 60 * 60 * 24));
}

// Triggers daily birthday wishes queueing
export async function triggerDailyBirthdays({ organizationId = undefined, initiatedByUserId = null } = {}) {
  console.log("Running daily birthday automation scan...");

  const istNow = getIstDateParts(new Date());
  const currentMonth = istNow.month; // 1-12
  const currentDate = istNow.day; // 1-31
  const todayStr = istNow.isoDate;

  // Find all customers with a non-null DOB
  const customers = await prisma.customerProfile.findMany({
    where: {
      deletedAt: null,
      dob: { not: null },
      ...(organizationId !== undefined ? { organizationId } : {}),
    },
    select: {
      id: true,
      name: true,
      phone: true,
      dob: true,
      organizationId: true,
      contactPersonName: true,
    },
  });

  const orgNameCache = new Map();
  const templateCache = new Map();
  let queuedCount = 0;
  let failedCount = 0;

  for (const customer of customers) {
    const dobParts = getIstDateParts(customer.dob);
    if (!dobParts || dobParts.month !== currentMonth || dobParts.day !== currentDate) {
      continue;
    }
    if (!customer.phone) continue;

    const orgId = customer.organizationId || organizationId;
    try {
      let companyName = orgNameCache.get(orgId);
      if (companyName === undefined) {
        const org = orgId
          ? await prisma.organization.findUnique({
              where: { id: orgId },
              select: { name: true },
            })
          : null;
        companyName = org?.name || "Bima Headquarter";
        orgNameCache.set(orgId, companyName);
      }

      let template = templateCache.get(orgId);
      if (template === undefined) {
        template = await prisma.whatsAppTemplate.findFirst({
          where: {
            name: "birthday_wish",
            OR: [
              ...(orgId ? [{ organizationId: orgId }] : []),
              { organizationId: null },
            ],
          },
          orderBy: { organizationId: "desc" },
        });
        templateCache.set(orgId, template || null);
      }

      const customerDisplayName = customer.contactPersonName || customer.name || "Valued Customer";
      const templateBody =
        template?.body ||
        "Dear {{customerName}},\n\nWishing you a very Happy Birthday! 🎂 May this special day bring you joy, good health, and prosperity.\n\nWarm regards,\n*Team Bima Headquarter by InsureDesk IMF Pvt. Ltd.*";

      const variables = {
        customerName: customerDisplayName,
        companyName,
      };

      let bodyText = templateBody;
      for (const [key, val] of Object.entries(variables)) {
        const regex = new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, "g");
        bodyText = bodyText.replace(regex, val);
      }

      const uniqueKey = `birthday:${customer.id}:${todayStr}`;

      const enqueueResult = await enqueueMessage({
        initiatedByUserId,
        organizationId: orgId,
        recipientPhone: customer.phone,
        recipientName: customerDisplayName,
        messageType: "IMAGE",
        messageBody: bodyText,
        mediaUrl: null,
        fileName: "birthday_greeting.png",
        caption: bodyText,
        uniqueKey,
      });

      if (enqueueResult.success) {
        queuedCount++;
      }
    } catch (customerErr) {
      failedCount++;
      console.warn(
        `[Automations] Birthday enqueue isolated failure for customer ${customer.id}:`,
        customerErr?.message || customerErr,
      );
    }
  }

  console.log(`Birthday scan complete. Queued ${queuedCount} messages (isolated failures: ${failedCount}).`);
  return { queuedCount, failedCount };
}

// Triggers upcoming renewals scan. These automated renewal alerts are internal only;
// agents can still manually send WhatsApp reminders to clients from the UI.
export async function triggerUpcomingRenewals({ organizationId, initiatedByUserId = null } = {}) {
  console.log("Running internal upcoming renewals scan...");

  const now = new Date();
  const istNow = getIstDateParts(now);
  const todayStr = istNow.isoDate;
  const autoLostCount = await moveOverdueRenewalsToLost({ organizationId, referenceDate: now });

  // Find all active policy records
  const policies = await prisma.policyRecord.findMany({
    where: {
      deletedAt: null,
      isActivePolicy: true,
      ...(organizationId !== undefined ? { organizationId } : {}),
      renewalStatus: {
        notIn: ["RENEWED", "LOST", "NOT_INTERESTED", "WRONG_NUMBER", "RENEWED_ELSEWHERE"],
      },
    },
    select: {
      id: true,
      data: true,
      reviewedData: true,
      renewalStatus: true,
      selectedCompany: true,
      selectedPolicyType: true,
      organizationId: true,
    },
  });

  const thresholds = [30, 15, 7, 0];
  let queuedCount = 0;
  let failedCount = 0;

  for (const rawPolicy of policies) {
    const orgId = rawPolicy.organizationId;
    if (!orgId) continue;

    const policy = normalizeRecord(rawPolicy);
    const expiryDate = policy.expiryDate;
    if (!expiryDate) continue;

    const daysLeft = calculateDaysLeft(expiryDate, now);
    if (daysLeft === null || !thresholds.includes(daysLeft)) continue;

    const customerDisplayName = policy.contactPerson || policy.insuredName || "Valued Customer";
    const daysLeftText = daysLeft === 0 ? "today" : `${daysLeft} days`;
    const bodyText = [
      "Internal confidential CRM alert.",
      "",
      `Renewal follow-up pending for ${customerDisplayName}.`,
      `Policy: ${policy.policyNumber || "N/A"}`,
      `Type: ${policy.policyType || rawPolicy.selectedPolicyType || "insurance"}`,
      `Expiry: ${formatDate(expiryDate)} (${daysLeftText})`,
      policy.assignedTo ? `Assigned to: ${policy.assignedTo}` : null,
      "",
      "Do not forward this automated internal update to the client.",
    ]
      .filter(Boolean)
      .join("\n");

    const uniqueKey = `internal-renewal:${rawPolicy.id}:${daysLeft}days:${todayStr}`;

    try {
      const enqueueResult = await enqueueMessage({
        initiatedByUserId,
        organizationId: orgId,
        recipientPhone: INTERNAL_AUTOMATION_PHONE,
        recipientName: "Internal Operations",
        messageType: "TEXT",
        messageBody: bodyText,
        mediaUrl: null,
        fileName: null,
        caption: null,
        uniqueKey,
      });

      if (enqueueResult.success) {
        queuedCount++;
      }
    } catch (renewalErr) {
      failedCount++;
      console.warn(
        `[Automations] Renewal alert isolated failure for policy ${rawPolicy.id}:`,
        renewalErr?.message || renewalErr,
      );
    }
  }

  console.log(`Internal renewal notice scan complete. Queued ${queuedCount} messages (isolated failures: ${failedCount}).`);
  return { queuedCount, autoLostCount, failedCount };
}

export async function triggerInternalOperationsDigest({ organizationId = undefined, initiatedByUserId = null } = {}) {
  console.log("Running internal operations WhatsApp digest scan...");

  const now = new Date();
  const istNow = getIstDateParts(now);
  // End of IST calendar day in UTC epoch ms (23:59:59.999 IST = UTC - 5h30m from UTC 23:59:59.999)
  const todayEnd = new Date(
    Date.UTC(istNow.year, istNow.month - 1, istNow.day, 23, 59, 59, 999) - 5.5 * 3600 * 1000,
  );
  const todayStr = istNow.isoDate;

  const tasks = await prisma.task.findMany({
    where: {
      archivedAt: null,
      status: { in: OPEN_TASK_STATUSES },
      type: { in: ["FOLLOW_UP", "CALL", "RENEWAL", "CLAIM"] },
      dueAt: { lte: todayEnd },
      ...(organizationId !== undefined ? { organizationId } : {}),
    },
    orderBy: [{ dueAt: "asc" }, { updatedAt: "desc" }],
    take: 200,
    select: {
      id: true,
      organizationId: true,
      title: true,
      type: true,
      priority: true,
      module: true,
      customerName: true,
      policyNumber: true,
      dueAt: true,
    },
  });

  const tasksByOrg = new Map();
  for (const task of tasks) {
    if (!tasksByOrg.has(task.organizationId)) tasksByOrg.set(task.organizationId, []);
    tasksByOrg.get(task.organizationId).push(task);
  }

  let queuedCount = 0;
  let failedCount = 0;

  for (const [orgId, orgTasks] of tasksByOrg.entries()) {
    const counts = orgTasks.reduce(
      (acc, task) => {
        acc[task.type] = (acc[task.type] || 0) + 1;
        return acc;
      },
      { FOLLOW_UP: 0, CALL: 0, RENEWAL: 0, CLAIM: 0 },
    );

    const taskLines = orgTasks.slice(0, 12).map((task, index) => {
      const due = task.dueAt ? formatDate(task.dueAt) : "N/A";
      const customer = task.customerName ? ` - ${task.customerName}` : "";
      const policy = task.policyNumber ? ` (${task.policyNumber})` : "";
      return `${index + 1}. [${task.type}] ${task.title}${customer}${policy} | Due: ${due} | ${task.priority}`;
    });

    const bodyText = [
      "Internal confidential CRM digest.",
      "",
      `Pending work due up to ${formatDate(now)}:`,
      `Follow-ups: ${counts.FOLLOW_UP + counts.CALL}`,
      `Renewals: ${counts.RENEWAL}`,
      `Claims: ${counts.CLAIM}`,
      "",
      ...taskLines,
      orgTasks.length > taskLines.length ? `...and ${orgTasks.length - taskLines.length} more.` : null,
      "",
      "Do not forward this automated internal update to clients.",
    ]
      .filter(Boolean)
      .join("\n");

    try {
      const enqueueResult = await enqueueMessage({
        initiatedByUserId,
        organizationId: orgId,
        recipientPhone: INTERNAL_AUTOMATION_PHONE,
        recipientName: "Internal Operations",
        messageType: "TEXT",
        messageBody: bodyText,
        uniqueKey: `internal-operations-digest:${orgId}:${todayStr}`,
      });

      if (enqueueResult.success) {
        queuedCount++;
      }
    } catch (digestErr) {
      failedCount++;
      console.warn(
        `[Automations] Digest enqueue isolated failure for org ${orgId}:`,
        digestErr?.message || digestErr,
      );
    }
  }

  console.log(`Internal operations digest scan complete. Queued ${queuedCount} messages (isolated failures: ${failedCount}).`);
  return { queuedCount, failedCount };
}
