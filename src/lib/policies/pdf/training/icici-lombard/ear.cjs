const { buildDuration, normalizeWarehouseDate, parseRobustDate } = require("../../utils/dates.cjs");
const { matchGroup } = require("../../utils/regex.cjs");

const scope = { insurer: "icici-lombard", category: "ear" };

function normalizePdfText(text = "") {
  return String(text)
    .replace(/\u00a0/g, " ")
    .replace(/\u00ad/g, "-");
}

function formatAmount(val) {
  if (!val) return "";
  const cleaned = String(val).replace(/[^0-9.]/g, "");
  const num = parseFloat(cleaned);
  if (Number.isNaN(num)) return "";
  return num.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function matches({ text = "" }) {
  const clean = normalizePdfText(text);
  return (
    /ICICI\s+Lombard/i.test(clean) &&
    !/SMT\s+ANSHU\s+SINGH\s+PARIHAR|5006\/451959722/i.test(clean) &&
    !/Contractor'?s?\s+Plant\s+(?:and|&)\s+Machinery/i.test(clean) &&
    /ERECTION\s+ALL\s+RISKS\s+INSURANCE\s+POLICY\s*\n?\s*S\s*C\s*H\s*E\s*D\s*U\s*L\s*E/i.test(clean)
  );
}

function train({ text = "", result = {} }) {
  const normalizedText = normalizePdfText(text);
  const patch = {};

  patch.policyCategory = "Engineering / EAR";
  patch.policyType = "Erection All Risks Insurance Policy";
  patch.productName = "Erection All Risks Insurance";

  // Clear bogus motor / generic fallback fields
  patch.vehicleNumber = "";
  patch.registrationNumber = "";
  patch.makeModel = "";
  patch.vehicleMake = "";
  patch.vehicleModel = "";
  patch.financerName = result.financerName === "Details" ? "" : (result.financerName || "");

  const polMatch =
    normalizedText.match(/Policy\s+No\s*:\s*(5006\/[0-9/]+)/i) ||
    normalizedText.match(/(5006\/[0-9/]+)/);
  if (polMatch) {
    patch.policyNumber = polMatch[1].trim();
  }

  const issMatch = normalizedText.match(/Issued\s+At\s*:[^\n]*?Date\s*:\s*(\d{1,2}\/\d{1,2}\/\d{4})/i);
  if (issMatch) {
    patch.issuanceDate = parseRobustDate(issMatch[1]) || issMatch[1];
  }

  // Insured name & address from the Engg 06 header block (preserve newlines via .match)
  const headerBlockMatch = normalizedText.match(
    /UIN-IRDAN115CP0052V01201920\s*Engg\s*06\s*\n([\s\S]+?)(?=\n\s*Premium\s+Break\s+Up)/i
  );
  const headerBlock = headerBlockMatch?.[1] || "";
  if (headerBlock) {
    const lines = headerBlock.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && l !== ".");
    if (lines.length > 0) {
      patch.insuredName = lines[0].replace(/\s+/g, " ").trim();
      patch.customerName = patch.insuredName;
      patch.proposerName = patch.insuredName;
    }
    // Address lines follow insuredName until the repeated title-case insured name or state/pin line
    const addrLines = [];
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (patch.insuredName && line.toUpperCase() === patch.insuredName.toUpperCase()) break;
      addrLines.push(line);
    }
    if (addrLines.length > 0) {
      const joined = addrLines
        .join(", ")
        .replace(/Pin-(\d{6})-\1/i, "Pin-$1")
        .replace(/,\s*,/g, ",")
        .replace(/\s+/g, " ")
        .trim();
      patch.communicationAddress = joined;
      patch.address = joined;
      const pin = matchGroup(joined, /\b(\d{6})\b/);
      if (pin) patch.pinCode = pin;
    }
  }

  // Intermediary details
  const agencyMatch = normalizedText.match(/Agency\s+Code\d*\s*:\s*([A-Z0-9]+)/i);
  if (agencyMatch) {
    patch.agentCode = agencyMatch[1].trim();
  }
  const mobileMatch = normalizedText.match(/Agent's\s+mobile\s+no\.?\s*:\s*(\d{10})/i);
  if (mobileMatch) {
    patch.contactNumber = mobileMatch[1].trim();
  }

  // Site of Erection / Storage
  const siteBlock = matchGroup(
    normalizedText,
    /E\)Site\s+of\s+Erection\/Storage\s*:\s*\n([\s\S]+?)(?=\n\s*F\)Period\s+of\s+Insurance)/i
  );
  if (siteBlock) {
    const site = siteBlock
      .replace(/-+\.-+/g, " ")
      .replace(/-{2,}/g, ", ")
      .replace(/\s+/g, " ")
      .replace(/,\s*,/g, ",")
      .trim();
    patch.riskLocation = site;
  }

  // Period of Insurance
  const periodMatch = normalizedText.match(
    /F\)Period\s+of\s+Insurance\s*:\s*\n\s*From\s*:\s*(\d{1,2}\/\d{1,2}\/\d{4})[\s\S]*?To\s+Midnight\s+of\s+(\d{1,2}\/\d{1,2}\/\d{4})/i
  );
  if (periodMatch) {
    patch.startDate = parseRobustDate(periodMatch[1]) || normalizeWarehouseDate(periodMatch[1]);
    patch.expiryDate = parseRobustDate(periodMatch[2]) || normalizeWarehouseDate(periodMatch[2]);
    patch.policyStartDate = patch.startDate;
    patch.policyEndDate = patch.expiryDate;
    patch.policyExpiryDate = patch.expiryDate;
    const dur = buildDuration(patch.startDate, patch.expiryDate);
    if (dur) patch.duration = dur;
  }

  // Nature of Project
  const projectMatch = normalizedText.match(/I\)Nature\s+of\s+Project\s*\n\s*([^\n]+)/i);
  if (projectMatch) {
    patch.description = projectMatch[1].replace(/\s+/g, " ").trim();
    patch.occupancy = patch.description;
  }

  // Total Premium (inclusive of taxes)
  const totMatch = normalizedText.match(/\*?Total\s+Premium\s*\(Rs\.?\)\s*([0-9,.]+)/i);
  if (totMatch) {
    patch.totalPremium = formatAmount(totMatch[1]);
    patch.grossPremium = patch.totalPremium;
    patch.premium = patch.totalPremium;
    patch.premiumIncludingGst = patch.totalPremium;
    // Do not fabricate netPremium when only tax-inclusive total is printed
    if (patch.netPremium === undefined && result.netPremium === totMatch[1]) {
      patch.netPremium = "";
    }
  }

  // Sum Insured (Total for Section I)
  const siMatch =
    normalizedText.match(/Total\s+for\s+Section\s+I\s*\n?\s*INR\s*([0-9,.]+)/i) ||
    normalizedText.match(/Invoice\s+Cost\s*INR\s*([0-9,.]+)/i);
  if (siMatch) {
    patch.sumInsured = formatAmount(siMatch[1]);
    patch.totalSumInsured = patch.sumInsured;
  }

  patch.extractionTrainingVersion = "ICICI_LOMBARD_EAR_V1";

  return patch;
}

module.exports = { scope, matches, train };
