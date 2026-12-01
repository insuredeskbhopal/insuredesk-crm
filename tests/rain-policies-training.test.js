/* @vitest-environment node */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const pdf = require("pdf-parse/lib/pdf-parse.js");
const { extractPolicyFromText } = require("../src/lib/policies/pdf/extractor.cjs");
const {
  deriveTrainingScope,
  selectScopedTraining,
  applyScopedTraining,
} = require("../src/lib/policies/pdf/training/registry.cjs");

describe("Rain folder PDFs training & isolation", () => {
  const dir = path.join(process.cwd(), "storage", "rain");

  it("extracts NHAI AND SHRINATH SHIKSHA_CAR_LION 1.pdf as IFFCO-Tokio CAR", async () => {
    const filePath = path.join(dir, "NHAI AND SHRINATH SHIKSHA_CAR_LION 1.pdf");
    const parsed = await pdf(fs.readFileSync(filePath));
    const res = extractPolicyFromText(parsed.text, filePath);

    expect(res.insuranceCompany).toBe("IFFCO Tokio General Insurance Company Limited");
    expect(res.documentCategory).toBe("Contractors All Risk Insurance");
    expect(res.documentFormat).toBe("IFFCO_TOKIO_CAR_V1");
    expect(res.policyType).toBe("Contractor All Risk Insurance Policy");
    expect(res.policyNumber).toBe("32287421");
    expect(res.insuredName).toBe("NHAI AND SHRINATH SHIKSHA AVAM SAMAJ KALYAN PRACHAR PRASAR SAMITI");
    expect(res.communicationAddress).toContain("3RD FLOOR, 97 ELEGANT ESTATE LION TOWER");
    expect(res.pinCode).toBe("462042");
    expect(res.gstin).toBe("23AARAS7581C1Z7");
    expect(res.startDate).toBe("20/11/2026");
    expect(res.expiryDate).toBe("09/02/2027");
    expect(res.sumInsured).toBe("7,91,43,000.00");
    expect(res.netPremium).toBe("28,017.00");
    expect(res.cgst).toBe("2,521.53");
    expect(res.sgst).toBe("2,521.53");
    expect(res.gstAmount).toBe("5,043.06");
    expect(res.totalPremium).toBe("33,060.06");
    expect(res.riskLocation).toContain("Ayodhya Bypass Road Village Jhirniya");
    expect(res.tehsil).toBe("Huzur");
    expect(res.district).toBe("Bhopal");
    expect(res.makeModel).toBe("");
    expect(res.engineNumber).toBe("");
    expect(res.chassisNumber).toBe("");
    expect(res.proposalNumber).toBe("20261112/0285");
    expect(res.financerName).toBe("");
  });

  it("extracts NHAI AND SHRINATH SHIKSHA_CAR_LION 2.pdf as IFFCO-Tokio CAR", async () => {
    const filePath = path.join(dir, "NHAI AND SHRINATH SHIKSHA_CAR_LION 2.pdf");
    const parsed = await pdf(fs.readFileSync(filePath));
    const res = extractPolicyFromText(parsed.text, filePath);

    expect(res.insuranceCompany).toBe("IFFCO Tokio General Insurance Company Limited");
    expect(res.documentCategory).toBe("Contractors All Risk Insurance");
    expect(res.documentFormat).toBe("IFFCO_TOKIO_CAR_V1");
    expect(res.policyNumber).toBe("32287407");
    expect(res.insuredName).toBe("NHAI AND SHRINATH SHIKSHA AVAM SAMAJ KALYAN PRACHAR PRASAR SAMITI");
    expect(res.startDate).toBe("20/11/2026");
    expect(res.expiryDate).toBe("09/02/2027");
    expect(res.sumInsured).toBe("8,25,84,000.00");
    expect(res.netPremium).toBe("29,234.75");
    expect(res.cgst).toBe("2,631.13");
    expect(res.sgst).toBe("2,631.13");
    expect(res.gstAmount).toBe("5,262.26");
    expect(res.totalPremium).toBe("34,497.01");
    expect(res.riskLocation).toContain("Jhirniya and Jhagariya Khurd");
    expect(res.tehsil).toBe("Huzur");
    expect(res.district).toBe("Bhopal");
    expect(res.makeModel).toBe("");
  });

  it("extracts SHRI BALAJI FROZEN FOOD_EAR POLICY.pdf as ICICI Lombard EAR", async () => {
    const filePath = path.join(dir, "SHRI BALAJI FROZEN FOOD_EAR POLICY.pdf");
    const parsed = await pdf(fs.readFileSync(filePath));
    const res = extractPolicyFromText(parsed.text, filePath);

    expect(res.insuranceCompany).toBe("ICICI Lombard General Insurance Company Limited");
    expect(res.documentCategory).toBe("Erection All Risks Insurance");
    expect(res.documentFormat).toBe("ICICI_LOMBARD_EAR_V1");
    expect(res.policyType).toBe("Erection All Risks Insurance Policy");
    expect(res.policyNumber).toBe("5006/463207936/00/000");
    expect(res.insuredName).toBe("SHRI BALAJI FROZEN FOOD");
    expect(res.communicationAddress).toContain("K.No.139,140/2");
    expect(res.pinCode).toBe("483119");
    expect(res.startDate).toBe("17/11/2026");
    expect(res.expiryDate).toBe("16/01/2027");
    expect(res.sumInsured).toBe("20,00,00,000.00");
    expect(res.totalPremium).toBe("19,667.06");
    expect(res.riskLocation).toContain("K.NO.139,140/2");
    expect(res.district).toBe("JABALPUR");
    expect(res.description).toBe("FROZEN PEAS PLANT");
    expect(res.agentCode).toBe("ILGD00006859");
    expect(res.contactNumber).toBe("9522021100");
    expect(res.makeModel).toBe("");
    expect(res.financerName).toBe("");
  }, 20000);

  it("extracts Shri satguru Agro mills Policy_261117_184740.pdf as Bajaj Flexi Business", async () => {
    const filePath = path.join(dir, "Shri satguru Agro mills Policy_261117_184740.pdf");
    const parsed = await pdf(fs.readFileSync(filePath));
    const res = extractPolicyFromText(parsed.text, filePath);

    expect(res.insuranceCompany).toBe("Bajaj Allianz General Insurance Company Limited");
    expect(res.documentCategory).toBe("Package Insurance");
    expect(res.documentFormat).toBe("BAJAJ_ALLIANZ_FLEXI_BUSINESS_V1");
    expect(res.policyType).toBe("Flexi Business Advantage Insurance Policy");
    expect(res.policyNumber).toBe("OG-27-2301-4106-00000002");
    expect(res.insuredName).toBe("SHRI SATGURU AGROMILLS PRIVATE LIMITED");
    expect(res.contactNumber).toBe("8120272988");
    expect(res.customerEmail).toBe("shrisatguruagromills@gmail.com");
    expect(res.panNumber).toBe("ABJCS4644R");
    expect(res.gstin).toBe("23ABJCS4644R1Z0");
    expect(res.pinCode).toBe("461775");
    expect(res.startDate).toBe("19/11/2026");
    expect(res.expiryDate).toBe("18/11/2027");
    expect(res.duration).toBe("12 months");
    expect(res.sumInsured).toBe("1,29,70,00,000.00");
    expect(res.netPremium).toBe("11,56,269.00");
    expect(res.cgst).toBe("1,04,064.00");
    expect(res.sgst).toBe("1,04,064.00");
    expect(res.gstAmount).toBe("2,08,128.00");
    expect(res.totalPremium).toBe("13,64,397.00");
    expect(res.financerName).toBe("HDFC BANK LTD AND PNB BANK");
    expect(res.riskLocation).toContain("JHEEL PIPARIYA");
    expect(res.tehsil).toBe("PIPARIYA");
    expect(["HOSHANGABAD", "NARMADAPURAM"]).toContain(res.district);
    expect(res.totalIdv).toBe("");
    expect(res.previousPolicyNumber).toBe("");
  });

  it("isolates iffco-tokio/car from IFFCO Motor and other insurers", () => {
    const carText = "IFFCO - TOKIO GENERAL INSURANCE CO. LTD Contractor All Risk Insurance - Policy Schedule UIN No. IRDAN106P0011V01200001";
    expect(deriveTrainingScope({}, { text: carText })).toEqual({ insurer: "iffco-tokio", category: "car" });

    const iffcoMotor = {
      insuranceCompany: "IFFCO Tokio General Insurance Company Limited",
      documentCategory: "Motor Insurance",
      policyNumber: "M-1",
    };
    expect(selectScopedTraining(iffcoMotor, { text: "IFFCO - TOKIO Private Car Motor Policy" })).toHaveLength(1);
    expect(selectScopedTraining(iffcoMotor, { text: "IFFCO - TOKIO Private Car Motor Policy" })[0].scope).toEqual({
      insurer: "iffco-tokio",
      category: "motor",
    });

    const iciciCarLike = {
      insuranceCompany: "ICICI Lombard General Insurance Company Limited",
      documentCategory: "Contractors All Risk Insurance",
      policyNumber: "CAR-1",
    };
    expect(applyScopedTraining(iciciCarLike, { text: "ICICI Lombard Contractor All Risk" })).toEqual(iciciCarLike);
  });

  it("isolates icici-lombard/ear from ICICI CPM and other insurers", () => {
    const earText = "ICICI Lombard General Insurance Company Limited UIN-IRDAN115CP0052V01201920 Engg 06 ERECTION ALL RISKS INSURANCE POLICY SCHEDULE 5006/463207936/00/000";
    expect(deriveTrainingScope({}, { text: earText })).toEqual({ insurer: "icici-lombard", category: "ear" });

    const cpmText = "ICICI Lombard General Insurance Company Limited Engg 06 Contractors Plant and Machinery Insurance Policy 5006/123456/00/000";
    expect(deriveTrainingScope({}, { text: cpmText })).toEqual({ insurer: "icici-lombard", category: "cpm" });

    const iffcoEarLike = {
      insuranceCompany: "IFFCO Tokio General Insurance Company Limited",
      documentCategory: "Erection All Risks Insurance",
      policyNumber: "EAR-1",
    };
    expect(applyScopedTraining(iffcoEarLike, { text: "IFFCO TOKIO Erection All Risks" })).toEqual(iffcoEarLike);
  });

  it("isolates bajaj-allianz/flexi-business from Bajaj Motor, Fire, and other insurers", () => {
    const flexiText = "Bajaj General Insurance Limited. FLEXI BUSINESS ADVANTAGE INSURANCE POLICY UIN: IRDAN113RPMS0032V01202425";
    expect(deriveTrainingScope({}, { text: flexiText })).toEqual({
      insurer: "bajaj-allianz",
      category: "flexi-business",
    });

    const bajajMotor = {
      insuranceCompany: "Bajaj Allianz General Insurance Company Limited",
      documentCategory: "Motor Insurance",
      policyNumber: "BM-1",
    };
    expect(selectScopedTraining(bajajMotor, { text: "Bajaj Allianz Private Car Package Policy" })[0].scope).toEqual({
      insurer: "bajaj-allianz",
      category: "motor",
    });

    const tataFlexiLike = {
      insuranceCompany: "Tata AIG General Insurance Company Limited",
      documentCategory: "Package Insurance",
      policyNumber: "PKG-1",
    };
    expect(applyScopedTraining(tataFlexiLike, { text: "Tata AIG Flexi Business Advantage" })).toEqual(tataFlexiLike);
  });
});
