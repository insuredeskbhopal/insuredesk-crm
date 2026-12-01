const { buildDuration, normalizeWarehouseDate } = require("../../utils/dates.cjs");
const { matchGroup } = require("../../utils/regex.cjs");

const scope = { insurer: "bajaj-allianz", category: "flexi-business" };

function formatAmount(val) {
  if (!val) return "";
  const cleaned = String(val).replace(/[^0-9.]/g, "");
  const num = parseFloat(cleaned);
  if (Number.isNaN(num)) return "";
  return num.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function matches({ text = "" }) {
  return (
    /BAJAJ\s*(?:ALLIANZ|GENERAL)/i.test(text) &&
    !/Private\s+Car|Two\s+Wheeler|Two-Wheeler|Commercial\s+Vehicle|Goods\s+Carrying|Passenger\s+Carrying|Motor\s+Package|Motor\s+Policy|Drive\s*Smart|Drive\s*Assure/i.test(text) &&
    /FLEXI\s+BUSINESS\s+ADVANTAGE\s+INSURANCE\s+POLICY|IRDAN113RPMS0032V01202425/i.test(text)
  );
}

function train({ text = "", result = {} }) {
  const normalizedText = String(text).replace(/\u00a0/g, " ");
  const patch = {};

  patch.policyCategory = "Package / SME";
  patch.policyType = "Flexi Business Advantage Insurance Policy";
  patch.productName = "Flexi Business Advantage Insurance Policy";

  // Clear bogus motor fields that motor fallback may have populated
  patch.vehicleNumber = "";
  patch.registrationNumber = "";
  patch.makeModel = "";
  patch.vehicleMake = "";
  patch.vehicleModel = "";
  patch.variant = "";
  patch.manufacturingYear = "";
  patch.engineNumber = "";
  patch.chassisNumber = "";
  patch.fuelType = "";
  patch.cubicCapacity = "";
  patch.seatingCapacity = "";
  patch.idv = "";
  patch.totalIdv = "";
  patch.ncb = "";
  patch.ncbPercentage = "";
  patch.rtoLocation = "";
  patch.rto = "";
  patch.bodyType = "";
  patch.compulsoryDeductible = "";
  patch.voluntaryDeductible = "";
  patch.totalPackagePremium = "";
  if (result.previousPolicyNumber === "Policy") {
    patch.previousPolicyNumber = "";
  }

  const polMatch =
    normalizedText.match(/Policy\s+No\.?\s*(OG-\d{2}-\d{4}-\d{4}-\d{8})/i) ||
    normalizedText.match(/(OG-\d{2}-\d{4}-\d{4}-\d{8})/i);
  if (polMatch) {
    patch.policyNumber = polMatch[1].trim();
  }

  const invMatch = normalizedText.match(/Invoice\s+No\s*:\s*([0-9A-Za-z/-]+)/i);
  if (invMatch) {
    patch.invoiceNumber = invMatch[1].trim();
  }

  const issMatch = normalizedText.match(/Policy\s+Issued\s+On\s*\n?\s*(\d{1,2}-[A-Za-z]{3}-\d{2,4})/i);
  if (issMatch) {
    patch.issuanceDate = normalizeWarehouseDate(issMatch[1]);
  }

  const receiptNoMatch = normalizedText.match(/Receipt\s+Number\s*([0-9-]+)/i);
  if (receiptNoMatch) {
    patch.receiptNumber = receiptNoMatch[1].trim();
  }
  const receiptDateMatch = normalizedText.match(/Receipt\s+Date\s*(\d{1,2}\/\d{1,2}\/\d{4})/i);
  if (receiptDateMatch) {
    patch.receiptDate = receiptDateMatch[1].trim();
  }

  const custIdMatch = normalizedText.match(/Customer\s+ID\s*:\s*(\d+)/i);
  if (custIdMatch) {
    patch.customerId = custIdMatch[1].trim();
  }

  const nameMatch =
    normalizedText.match(/Insured\s+Name\s*([^\n]+)/i) ||
    normalizedText.match(/Dear\s+([^\n,]+),/i);
  if (nameMatch) {
    const cleanedName = nameMatch[1].replace(/\s+/g, " ").trim();
    patch.insuredName = cleanedName;
    patch.customerName = cleanedName;
    patch.proposerName = cleanedName;
    patch.contactPerson = cleanedName;
  }

  const emailMatch = normalizedText.match(/Email\s+Address\s*([^\s]+@[^\s]+?)(?=Mobile\s+Number|\s|$)/i);
  if (emailMatch) {
    patch.customerEmail = emailMatch[1].trim();
  }
  const mobileMatch = normalizedText.match(/Mobile\s+Number\s*(\d{10})/i);
  if (mobileMatch) {
    patch.contactNumber = mobileMatch[1].trim();
    patch.customerMobile = patch.contactNumber;
  }

  const panMatch = normalizedText.match(/Pan\s+No\s*([A-Z]{5}\d{4}[A-Z])/i);
  if (panMatch) {
    patch.panNumber = panMatch[1].toUpperCase();
  }

  const gstinMatch = normalizedText.match(/GSTIN\s*\/\s*UIN\s*([0-9A-Z]{15})/i);
  if (gstinMatch) {
    patch.gstin = gstinMatch[1].toUpperCase();
  }

  const addrMatch = normalizedText.match(/Insured\s+Address\s*([\s\S]+?)(?=\n\s*Bank\s+Details\s*:)/i);
  if (addrMatch) {
    const addr = addrMatch[1]
      .replace(/\s+/g, " ")
      .replace(/,\s*,/g, ",")
      .trim();
    patch.communicationAddress = addr;
    patch.address = addr;
    const pin = matchGroup(addr, /\b(\d{6})\b/);
    if (pin) patch.pinCode = pin;
  }

  const periodMatch = normalizedText.match(
    /Period\s+of\s+Insurance[\s\S]{0,60}?From\s*(?:\d{2}:\d{2}:\d{2}\s+)?(\d{1,2}-[A-Za-z]{3}-\d{2,4})\s+To\s+(\d{1,2}-[A-Za-z]{3}-\d{2,4})/i
  );
  if (periodMatch) {
    patch.startDate = normalizeWarehouseDate(periodMatch[1]);
    patch.expiryDate = normalizeWarehouseDate(periodMatch[2]);
    patch.policyStartDate = patch.startDate;
    patch.policyEndDate = patch.expiryDate;
    patch.policyExpiryDate = patch.expiryDate;
    const dur = buildDuration(patch.startDate, patch.expiryDate);
    if (dur) patch.duration = dur;
  }

  // Financials
  const netMatch = normalizedText.match(/Net\s+Premium\s*([0-9,]+\.\d{2})/i);
  if (netMatch) {
    patch.netPremium = formatAmount(netMatch[1]);
    patch.basicPremium = patch.netPremium;
  }
  const sgstMatch = normalizedText.match(/State\s+GST\s*\(\d+%\)\s*([0-9,]+\.\d{2})/i);
  const cgstMatch = normalizedText.match(/Central\s+GST\s*\(\d+%\)\s*([0-9,]+\.\d{2})/i);
  if (sgstMatch) patch.sgst = formatAmount(sgstMatch[1]);
  if (cgstMatch) patch.cgst = formatAmount(cgstMatch[1]);
  if (sgstMatch && cgstMatch) {
    const sgstNum = parseFloat(sgstMatch[1].replace(/,/g, ""));
    const cgstNum = parseFloat(cgstMatch[1].replace(/,/g, ""));
    if (!Number.isNaN(sgstNum) && !Number.isNaN(cgstNum)) {
      patch.gstAmount = formatAmount(sgstNum + cgstNum);
      patch.gst = patch.gstAmount;
      patch.taxAmount = patch.gstAmount;
    }
  }

  const finalMatch = normalizedText.match(/Final\s+Premium\s*([0-9,]+\.\d{2})/i);
  if (finalMatch) {
    patch.totalPremium = formatAmount(finalMatch[1]);
    patch.grossPremium = patch.totalPremium;
    patch.premium = patch.totalPremium;
    patch.premiumIncludingGst = patch.totalPremium;
  }

  // Sum Insured: Section 1 Material Damage
  const siMatch =
    normalizedText.match(/Section\s*1\s*-\s*c\.\)\s*Material\s+Damage\s*([0-9,]+\.\d{2})/i) ||
    normalizedText.match(/indicate\s+the\s+sum\s+to\s+be\s+insured[\s\S]{0,80}?([0-9,]+\.\d{2})/i);
  if (siMatch) {
    patch.sumInsured = formatAmount(siMatch[1]);
    patch.totalSumInsured = patch.sumInsured;
  }

  // Risk location & hypothecation
  const riskMatch = normalizedText.match(/Risk\s+Location\s+Address\s*-\s*([\s\S]+?)(?=Hypothecation\s+as|\n\s*Limit\s+of\s+Indemnity)/i);
  if (riskMatch) {
    const loc = riskMatch[1].replace(/\s+/g, " ").replace(/\.$/, "").trim();
    patch.riskLocation = loc;
    const tehsil = matchGroup(loc, /TEHSIL\s+([A-Za-z]+)/i);
    const district = matchGroup(loc, /(HOSHANGABAD|NARMADAPURAM)/i);
    if (tehsil) patch.tehsil = tehsil;
    if (district) patch.district = district;
  }

  const hypMatch = normalizedText.match(/Hypothecation\s+as\s+([^\n]+)/i);
  if (hypMatch) {
    patch.financerName = hypMatch[1].replace(/\s+/g, " ").trim();
  }

  const occMatch = normalizedText.match(/Risk\s+Occupancy\s*:\s*([^\n]+)/i);
  if (occMatch) {
    patch.occupancy = occMatch[1].replace(/\s+/g, " ").trim();
    patch.description = patch.occupancy;
  }

  const agentMatch = normalizedText.match(/Agency\s+Code\s+([A-Z0-9]+)/i);
  if (agentMatch) {
    patch.agentCode = agentMatch[1].trim();
  }

  patch.extractionTrainingVersion = "BAJAJ_ALLIANZ_FLEXI_BUSINESS_V1";

  return patch;
}

module.exports = { scope, matches, train };
