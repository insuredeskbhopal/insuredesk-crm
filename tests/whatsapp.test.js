import { describe, expect, it, vi } from "vitest";
import { compileTemplate } from "../src/lib/whatsapp/queue-manager.js";
import {
  getWhatsAppGroups,
  getWhatsAppStatus,
  matchWhatsAppGroups,
  refreshWhatsAppGroups,
  sendWhatsAppText,
  sendWhatsAppFile,
  getWhatsAppSessions,
  createWhatsAppSession,
} from "../src/lib/whatsapp/whatsapp-client.js";
import { extractVehicleNumber, isRenewalQuoteGroup, buildRenewalQuoteEntry, prepareRenewalQuotePayload } from "../src/lib/whatsapp/renewal-quote-capture.js";

// Mock global fetch for REST API tests
global.fetch = vi.fn();

describe("WhatsApp Template Compiler", () => {
  it("compiles variables correctly in templates", () => {
    const template = "Hello {{customerName}}, your {{policyType}} policy {{policyNumber}} with {{companyName}} expires on {{expiryDate}}. Contact {{agentName}}.";
    const variables = {
      customerName: "Abhishek",
      policyType: "Motor",
      policyNumber: "POL-12345",
      companyName: "InsureDesk",
      expiryDate: "15-08-2026",
      agentName: "Agent Amit",
    };

    const compiled = compileTemplate(template, variables);
    expect(compiled).toBe(
      "Hello Abhishek, your Motor policy POL-12345 with InsureDesk expires on 15-08-2026. Contact Agent Amit."
    );
  });

  it("handles empty or missing variables gracefully", () => {
    const template = "Dear {{customerName}}, thank you from {{companyName}}.";
    const compiled = compileTemplate(template, {});
    expect(compiled).toBe("Dear , thank you from .");
  });

  it("ignores whitespace variations inside double brackets", () => {
    const template = "Hello {{ customerName  }}.";
    const compiled = compileTemplate(template, { customerName: "John" });
    expect(compiled).toBe("Hello John.");
  });
});

describe("Renewal quote capture", () => {
  it("extracts a vehicle number from a typical quote message", () => {
    const vehicleNumber = extractVehicleNumber("Please find quote for MP04CL3716 from ICICI Lombard");
    expect(vehicleNumber).toBe("MP04CL3716");
  });

  it("matches the renewal quote group even with a typo in the group name", () => {
    expect(isRenewalQuoteGroup("Renwal Quote New")).toBe(true);
    expect(isRenewalQuoteGroup("Renewal Quote New")).toBe(true);
    expect(isRenewalQuoteGroup("Some Other Group")).toBe(false);
  });

  it("builds a quote entry with the extracted vehicle number and message body", async () => {
    const entry = await buildRenewalQuoteEntry({
      groupName: "Renwal Quote New",
      senderName: "Anand",
      body: "MP04CL3716\nICICI Lombard",
      timestamp: new Date("2026-07-29T11:30:00.000Z"),
    });

    expect(entry).toMatchObject({
      groupName: "Renwal Quote New",
      vehicleNumber: "MP04CL3716",
      senderName: "Anand",
      messageBody: "MP04CL3716\nICICI Lombard",
    });
    expect(entry.vehicleNumber).toBe("MP04CL3716");
  });

  it("prepares a quote payload for sending with the renewal message", () => {
    const payload = prepareRenewalQuotePayload({
      attachmentData: "abc123",
      attachmentType: "image",
      attachmentFileName: "quote.jpg",
      messageBody: "ICICI Lombard quote",
    });

    expect(payload).toMatchObject({
      mediaBase64: "abc123",
      mediaType: "image",
      filename: "quote.jpg",
      caption: "ICICI Lombard quote",
    });
  });
});

describe("WhatsApp Gateway REST Client Wrapper", () => {
  it("surfaces unsupported multi-account gateways for listing and creation", async () => {
    for (const operation of [getWhatsAppSessions, () => createWhatsAppSession("Support")]) {
      fetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        headers: { get: () => "text/html" },
        text: async () => "Cannot GET /sessions",
      });
      await expect(operation()).rejects.toThrow("Deploy and restart the latest whatsapp-gateway service");
    }
  });

  it("returns the gateway account list", async () => {
    const accounts = [{ id: "support", label: "Support", connected: true }];
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, accounts }) });
    await expect(getWhatsAppSessions()).resolves.toEqual(accounts);
  });

  it("returns status object when server responds successfully", async () => {
    fetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ connected: true, state: "CONNECTED" }),
    });

    const status = await getWhatsAppStatus();
    expect(status.connected).toBe(true);
    expect(status.state).toBe("CONNECTED");
    expect(status.error).toBeUndefined();
  });

  it("returns unreachable state when server fetch fails", async () => {
    fetch.mockRejectedValueOnce(new Error("Connection refused"));

    const status = await getWhatsAppStatus();
    expect(status.connected).toBe(false);
    expect(status.state).toBe("UNREACHABLE");
    expect(status.error).toBe("Connection refused");
  });

  it("preserves a WhatsApp group JID when sending", async () => {
    fetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, id: "group-message" }),
    });

    await sendWhatsAppText("120363412345678901@g.us", "Group reminder", "selected_account");

    expect(fetch).toHaveBeenLastCalledWith(
      expect.stringContaining("/send-text"),
      expect.objectContaining({
        body: JSON.stringify({ to: "120363412345678901@g.us", content: "Group reminder", accountId: "selected_account" }),
      }),
    );
  });

  it("keeps individual number formatting backward compatible", async () => {
    fetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, id: "individual-message" }),
    });

    await sendWhatsAppText("9876543210", "Individual reminder", "selected_account");

    expect(fetch).toHaveBeenLastCalledWith(
      expect.stringContaining("/send-text"),
      expect.objectContaining({
        body: JSON.stringify({ to: "919876543210", content: "Individual reminder", accountId: "selected_account" }),
      }),
    );
  });

  it("loads and refreshes cached WhatsApp groups", async () => {
    const groups = [{ id: "120363412345678901@g.us", name: "Renewal Team", participants: 5 }];
    fetch
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(groups) })
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(groups) });

    await expect(getWhatsAppGroups({ accountId: "selected_account" })).resolves.toEqual(groups);
    await expect(refreshWhatsAppGroups("selected_account")).resolves.toEqual(groups);
    expect(fetch.mock.calls.at(-2)[0]).toContain("/groups");
    expect(fetch.mock.calls.at(-1)[0]).toContain("/groups/refresh");
  });

  it("matches synced groups using a customer phone number", async () => {
    const match = {
      phone: "919111111692",
      groups: [{ id: "120363412345678901@g.us", name: "Renewal Team", participants: 5 }],
    };
    fetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(match) });

    await expect(matchWhatsAppGroups("+91 91111 11692", "selected_account")).resolves.toEqual(match);
    expect(fetch.mock.calls.at(-1)[0]).toContain("/groups/match?phone=%2B91+91111+11692");
  });

  it("replaces an HTML 404 response with a readable group deployment error", async () => {
    fetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      headers: { get: () => "text/html" },
      text: () => Promise.resolve("<!DOCTYPE html><pre>Cannot GET /groups</pre>"),
    });

    await expect(getWhatsAppGroups({ accountId: "selected_account" })).rejects.toThrow(
      "WhatsApp group discovery is not active on the gateway. Deploy and restart the latest gateway version.",
    );
  });

  it("sends attached policy document via sendWhatsAppFile", async () => {
    fetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, id: "file-message-123", timestamp: 1727083000 }),
    });

    const res = await sendWhatsAppFile(
      "9876543210",
      "JVBERi0xLjQKJ...",
      "POLICY_MP04CL3716.pdf",
      "Dear Customer, please find attached policy copy.",
      "selected_account"
    );

    expect(res).toEqual({
      id: "file-message-123",
      success: true,
      timestamp: 1727083000,
      accountId: "selected_account",
    });

    expect(fetch).toHaveBeenLastCalledWith(
      expect.stringContaining("/send-media"),
      expect.objectContaining({
        body: JSON.stringify({
          to: "919876543210",
          mediaBase64: "JVBERi0xLjQKJ...",
          filename: "POLICY_MP04CL3716.pdf",
          caption: "Dear Customer, please find attached policy copy.",
          type: "document",
          accountId: "selected_account",
        }),
      }),
    );
  });
});
