import fs from "fs";
import path from "path";
import crypto from "crypto";
import { atomicWriteJsonSync, preserveCorruptFileSync } from "./safe-store.js";

const ACCOUNT_ID_REGEX = /^[a-zA-Z0-9_-]{3,50}$/;

let registryFilePath = null;
let registryRootDir = null;
let memoryRegistry = null;
let registryWriteGuard = null;

export function setRegistryWriteGuard(guardFn) {
  registryWriteGuard = typeof guardFn === "function" ? guardFn : null;
}

function canWriteRegistry() {
  return typeof registryWriteGuard !== "function" || Boolean(registryWriteGuard());
}

function writeRegistry(filePath, data) {
  if (!canWriteRegistry()) {
    throw Object.assign(new Error("Registry write blocked: gateway volume ownership lock not held"), {
      code: "VOLUME_WRITE_FENCED",
    });
  }
  atomicWriteJsonSync(filePath, data, 2);
}

export function generateAccountId() {
  return `account_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function backupRegistryAndMetadata(sessionsRoot, { maxSnapshots = 3 } = {}) {
  if (!sessionsRoot || !fs.existsSync(sessionsRoot)) return null;
  const backupsDir = path.join(sessionsRoot, ".backups");
  const snapshotDir = path.join(backupsDir, `snapshot_${Date.now()}`);
  try {
    fs.mkdirSync(snapshotDir, { recursive: true });
    for (const fileName of ["accounts.json", "groups.json"]) {
      const src = path.join(sessionsRoot, fileName);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(snapshotDir, fileName));
      }
    }
    const accounts = memoryRegistry?.accounts ? Object.keys(memoryRegistry.accounts) : [];
    for (const accountId of accounts) {
      const credsSrc = path.join(sessionsRoot, accountId, "creds.json");
      if (fs.existsSync(credsSrc)) {
        const destDir = path.join(snapshotDir, accountId);
        fs.mkdirSync(destDir, { recursive: true });
        fs.copyFileSync(credsSrc, path.join(destDir, "creds.json"));
      }
    }
    const entries = fs
      .readdirSync(backupsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith("snapshot_"))
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const stale of entries.slice(Math.max(1, maxSnapshots))) {
      fs.rmSync(path.join(backupsDir, stale), { recursive: true, force: true });
    }
    return snapshotDir;
  } catch (err) {
    console.warn("[Registry] Snapshot backup notice:", err?.message || err);
    return null;
  }
}

export function initAccountRegistry(sessionsRoot, { createBackup = true } = {}) {
  registryRootDir = sessionsRoot;
  registryFilePath = path.join(sessionsRoot, "accounts.json");

  if (!fs.existsSync(sessionsRoot)) {
    fs.mkdirSync(sessionsRoot, { recursive: true });
  }

  // Read or recover accounts.json without discarding corrupt file evidence
  if (fs.existsSync(registryFilePath)) {
    try {
      const raw = fs.readFileSync(registryFilePath, "utf8");
      memoryRegistry = JSON.parse(raw);
    } catch (err) {
      const backup = preserveCorruptFileSync(registryFilePath);
      console.error(
        `[Registry] Corrupt accounts.json preserved${backup ? ` at ${path.basename(backup)}` : ""}:`,
        err.message,
      );
      memoryRegistry = null;
    }
  }

  if (!memoryRegistry || typeof memoryRegistry !== "object" || !memoryRegistry.accounts) {
    memoryRegistry = {
      activeAccountId: "insuredesk_session",
      accounts: {
        insuredesk_session: {
          id: "insuredesk_session",
          label: "Primary Operations",
          phoneNumber: null,
          status: "DISCONNECTED",
          createdAt: new Date().toISOString(),
          lastSeenAt: null,
        },
      },
    };
    if (canWriteRegistry()) {
      writeRegistry(registryFilePath, memoryRegistry);
    }
  }

  // Ensure insuredesk_session is always registered
  if (!memoryRegistry.accounts.insuredesk_session) {
    memoryRegistry.accounts.insuredesk_session = {
      id: "insuredesk_session",
      label: "Primary Operations",
      phoneNumber: null,
      status: "DISCONNECTED",
      createdAt: new Date().toISOString(),
      lastSeenAt: null,
    };
    if (canWriteRegistry()) {
      writeRegistry(registryFilePath, memoryRegistry);
    }
  }

  // Validate activeAccountId points to an existing account
  if (!memoryRegistry.accounts[memoryRegistry.activeAccountId]) {
    memoryRegistry.activeAccountId = "insuredesk_session";
    if (canWriteRegistry()) {
      writeRegistry(registryFilePath, memoryRegistry);
    }
  }

  if (createBackup && canWriteRegistry()) {
    backupRegistryAndMetadata(registryRootDir);
  }
  return memoryRegistry;
}

export function getActiveAccountId() {
  return memoryRegistry?.activeAccountId || "insuredesk_session";
}

export function setActiveAccountId(accountId) {
  if (!memoryRegistry) throw new Error("Account registry not initialized");
  if (!memoryRegistry.accounts[accountId]) {
    throw new Error(`Account '${accountId}' does not exist in registry`);
  }
  memoryRegistry.activeAccountId = accountId;
  writeRegistry(registryFilePath, memoryRegistry);
  console.log(`[Registry] Active sender switched to: ${accountId}`);
  return memoryRegistry.accounts[accountId];
}

export function getAllAccounts() {
  if (!memoryRegistry) return [];
  const activeId = getActiveAccountId();
  return Object.values(memoryRegistry.accounts).map((acc) => ({
    ...acc,
    isDefault: acc.id === activeId,
  }));
}

export function getAccount(accountId) {
  return memoryRegistry?.accounts?.[accountId] || null;
}

export function registerAccount(id, label, owner) {
  if (!memoryRegistry) throw new Error("Account registry not initialized");
  const cleanId = String(id || "").trim();
  if (!ACCOUNT_ID_REGEX.test(cleanId)) {
    throw new Error("Invalid Account ID. Must be 3-50 alphanumeric characters or underscores.");
  }
  if (memoryRegistry.accounts[cleanId]) {
    throw new Error(`Account '${cleanId}' is already registered.`);
  }

  if (!owner?.ownerUserId) throw new Error("Account owner is required");
  const newAccount = {
    ownerUserId: String(owner.ownerUserId),
    organizationId: owner.organizationId ? String(owner.organizationId) : null,
    ownerName: String(owner.ownerName || "Staff member"),
    id: cleanId,
    label: String(label || cleanId).trim(),
    phoneNumber: null,
    status: "DISCONNECTED",
    createdAt: new Date().toISOString(),
    lastSeenAt: null,
  };

  memoryRegistry.accounts[cleanId] = newAccount;
  writeRegistry(registryFilePath, memoryRegistry);
  return newAccount;
}

export function updateAccount(accountId, updates = {}) {
  if (!memoryRegistry?.accounts?.[accountId]) return null;
  const current = memoryRegistry.accounts[accountId];
  const updated = {
    ...current,
    ...updates,
    id: current.id, // Immutable ID and ownership unless explicitly reassigned via updateAccountOwnership
    ownerUserId: current.ownerUserId,
    organizationId: current.organizationId,
    ownerName: current.ownerName,
    lastSeenAt: new Date().toISOString(),
  };
  if (!canWriteRegistry()) return current;
  writeRegistry(registryFilePath, {
    ...memoryRegistry,
    accounts: { ...memoryRegistry.accounts, [accountId]: updated },
  });
  memoryRegistry.accounts[accountId] = updated;
  return updated;
}

export function updateAccountOwnership(accountId, ownership = {}) {
  if (!memoryRegistry?.accounts?.[accountId]) {
    throw new Error(`Account '${accountId}' not found`);
  }
  const current = memoryRegistry.accounts[accountId];
  const updated = {
    ...current,
    ...(Object.hasOwn(ownership, "ownerUserId")
      ? { ownerUserId: ownership.ownerUserId ? String(ownership.ownerUserId) : null }
      : {}),
    ...(Object.hasOwn(ownership, "organizationId")
      ? { organizationId: ownership.organizationId ? String(ownership.organizationId) : null }
      : {}),
    ...(Object.hasOwn(ownership, "ownerName")
      ? { ownerName: ownership.ownerName ? String(ownership.ownerName) : null }
      : {}),
    ...(Object.hasOwn(ownership, "label") && ownership.label
      ? { label: String(ownership.label).trim() }
      : {}),
    lastSeenAt: new Date().toISOString(),
  };
  memoryRegistry.accounts[accountId] = updated;
  writeRegistry(registryFilePath, memoryRegistry);
  return updated;
}

export function removeAccount(accountId) {
  if (!memoryRegistry) throw new Error("Account registry not initialized");
  if (!memoryRegistry.accounts[accountId]) {
    throw new Error(`Account '${accountId}' not found`);
  }

  const accountKeys = Object.keys(memoryRegistry.accounts);
  if (accountKeys.length <= 1) {
    throw new Error("Cannot delete the only remaining WhatsApp account.");
  }

  delete memoryRegistry.accounts[accountId];

  // If we deleted the active account, reassign to another account
  if (memoryRegistry.activeAccountId === accountId) {
    const remaining = Object.keys(memoryRegistry.accounts);
    memoryRegistry.activeAccountId = remaining.includes("insuredesk_session")
      ? "insuredesk_session"
      : remaining[0];
    console.log(`[Registry] Active sender reassigned to: ${memoryRegistry.activeAccountId}`);
  }

  writeRegistry(registryFilePath, memoryRegistry);
  return true;
}
