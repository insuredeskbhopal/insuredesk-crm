const { normalizeAmount } = require("../../utils/amounts.cjs");
const { buildDuration, normalizeWarehouseDate, parseRobustDate } = require("../../utils/dates.cjs");
const { matchGroup } = require("../../utils/regex.cjs");

const scope = { insurer: "iffco-tokio", category: "car" };

function formatAmount(val) {
  if (!val) return "";
  const cleaned = String(val).replace(/[^0-9.]/g, "");
  const num = parseFloat(cleaned);
  if (Number.isNaN(num)) return "";
  return num.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function matches({ text = "" }) {
  return (
    /IFFCO\s*[- ]?\s*TOKIO/i.test(text) &&
    !/Private\s+Car|Two\s+Wheeler|Goods\s+Carrying\s+Commercial|Passenger\s+Carrying/i.test(text) &&
    /Contractors?\s+All\s+Risk|IRDAN106P0011V01200001/i.test(text)
  );
}

function train({ text = "", result = {} }) {
  const normalizedText = String(text).replace(/\u00a0/g, " ");
  const patch = {};

  patch.policyCategory = "Engineering / CAR";
  patch.policyType = "Contractor All Risk Insurance Policy";
  patch.productName = "Contractors All Risk Insurance";

  // Clear bogus motor fields that generic/motor fallback may have populated
  patch.vehicleNumber = "";
  patch.registrationNumber = "";
  patch.makeModel = "";
  patch.vehicleMake = "";
  patch.vehicleModel = "";
  patch.variant = "";
  patch.manufacturingYear = "";
  patch.registrationDate = "";
  patch.engineNumber = "";
  patch.chassisNumber = "";
  patch.fuelType = "";
  patch.cubicCapacity = "";
  patch.seatingCapacity = "";
  patch.grossVehicleWeight = "";
  patch.idv = "";
  patch.totalIdv = "";
  patch.ncb = "";
  patch.ncbPercentage = "";
  patch.policyCoverType = "";
  patch.rtoLocation = "";
  patch.rto = "";
  patch.bodyType = "";
  patch.totalPackagePremium = "";
  patch.financerName = "";

  const polMatch =
    normalizedText.match(/Policy\s+No\.?[\s.:]*([0-9A-Za-z/-]{6,25})/i) ||
    normalizedText.match(/Policy\s+Number\s+([0-9A-Za-z/-]{6,25})/i);
  if (polMatch) {
    patch.policyNumber = polMatch[1].trim();
  }

  const invMatch = normalizedText.match(/Unique\s+Invoice\s+No\.?[\s.:]*([0-9A-Za-z/-]{6,25})/i);
  if (invMatch) {
    patch.invoiceNumber = invMatch[1].trim();
  }

  const issMatch = normalizedText.match(/Date\s+of\s+Issuance\.?[\s.:]*(\d{1,2}\/\d{1,2}\/\d{4})/i);
  if (issMatch) {
    patch.issuanceDate = parseRobustDate(issMatch[1]) || issMatch[1];
  }

  const cnMatch = normalizedText.match(/C\/N\s+No\s*:\s*([0-9]+\/[0-9]+)/i);
  if (cnMatch) {
    patch.proposalNumber = cnMatch[1].trim();
  }

  const agentMatch = normalizedText.match(/Intermediary\s+No\.?\s*([0-9A-Za-z]+)/i);
  if (agentMatch) {
    patch.agentCode = agentMatch[1].trim();
    patch.intermediaryNo = patch.agentCode;
  }

  const nameMatch = normalizedText.match(/Insured's\s+name\s*:\s*([^\n]+)/i);
  if (nameMatch) {
    const cleanedName = nameMatch[1].replace(/\s+S\s+AMITI\b/i, " SAMITI").replace(/\s+/g, " ").trim();
    patch.insuredName = cleanedName;
    patch.customerName = cleanedName;
    patch.proposerName = cleanedName;
    patch.contactPerson = cleanedName;
  }

  // Extract address lines between "Address:" and "State Code:" while stripping right-hand column labels
  const addrBlock = matchGroup(normalizedText, /Address\s*:\s*([\s\S]+?)(?=\n\s*State\s+Code\s*:)/i);
  if (addrBlock) {
    const cleanedLines = addrBlock
      .split(/\r?\n/)
      .map((line) =>
        line
          .replace(/Unique\s+Invoice\s+No\.?.*$/i, "")
          .replace(/Policy\s+No\.?.*$/i, "")
          .replace(/Date\s+of\s+Issuance\.?.*$/i, "")
          .replace(/Pincode\s*:\s*\d{6}.*$/i, "")
          .trim()
      )
      .filter(Boolean);
    const pin = matchGroup(addrBlock, /Pincode\s*:\s*(\d{6})/i);
    if (pin) patch.pinCode = pin;
    const fullAddr = cleanedLines.join(", ").replace(/,\s*,/g, ",").replace(/\s+/g, " ").trim();
    if (fullAddr) {
      patch.communicationAddress = pin && !fullAddr.includes(pin) ? `${fullAddr} - ${pin}` : fullAddr;
      patch.address = patch.communicationAddress;
    }
  }

  const gstinMatch = normalizedText.match(/Country\s+Name\s*:[^\n]*GSTIN\s*:\s*([0-9A-Z]{15})/i);
  if (gstinMatch) {
    patch.gstin = gstinMatch[1].trim();
  }

  const periodMatch = normalizedText.match(
    /Policy\s+effective\s+from\s+\d+\s+hrs\s+(\d{1,2}\/\d{1,2}\/\d{4})[\s\S]*?To\s+MidNight\s+(\d{1,2}\/\d{1,2}\/\d{4})/i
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

  // Financials: Taxable Value / CGST / SGST / IGST / Total Tax / Total Value
  const amtMatch = normalizedText.match(
    /Amount\s*([0-9,.]+?)(\d+\.\d{2})(\d+\.\d{2})(\d+\.\d{2})(\d+\.\d{2})/i
  );
  if (amtMatch) {
    // When concatenated like 28017.002521.532521.530.000.00, fall back to Total Tax & Total Value if needed
    const taxable = matchGroup(normalizedText, /Amount\s*([0-9,]+\.\d{2})/i);
    if (taxable) patch.netPremium = formatAmount(taxable);
  }
  const taxMatch = normalizedText.match(/Total\s+Tax\s*([0-9,.]+)[₹\s]*Total\s+Value\s*([0-9,.]+)/i);
  if (taxMatch) {
    const totalTaxNum = parseFloat(taxMatch[1].replace(/,/g, ""));
    const totalValNum = parseFloat(taxMatch[2].replace(/,/g, ""));
    if (!Number.isNaN(totalTaxNum)) {
      patch.gstAmount = formatAmount(totalTaxNum);
      patch.gst = patch.gstAmount;
      patch.taxAmount = patch.gstAmount;
    }
    if (!Number.isNaN(totalValNum)) {
      patch.totalPremium = formatAmount(totalValNum);
      patch.grossPremium = patch.totalPremium;
      patch.premium = patch.totalPremium;
      patch.premiumIncludingGst = patch.totalPremium;
    }
    if (!Number.isNaN(totalValNum) && !Number.isNaN(totalTaxNum)) {
      const netNum = +(totalValNum - totalTaxNum).toFixed(2);
      patch.netPremium = formatAmount(netNum);
      patch.basicPremium = patch.netPremium;
    }
  }

  if (patch.gstAmount && !patch.cgst && /Rate\s*9\.00\s*9\.00/i.test(normalizedText)) {
    const halfTax = +(parseFloat(patch.gstAmount.replace(/,/g, "")) / 2).toFixed(2);
    patch.cgst = formatAmount(halfTax);
    patch.sgst = formatAmount(halfTax);
  }

  // Sum Insured: Section I Material Damage Total Sum Insured
  const siMatch =
    normalizedText.match(/Contract\s+Works\s*-\s*Total\s+Sum\s+Insured\s*\(Section\s*I\)\s*([0-9,.]+)/i) ||
    normalizedText.match(/Complete\s+Project\s+Cost\s*([0-9,.]+)/i) ||
    normalizedText.match(/Contract\s+value\s*[-:]\s*([0-9,.]+)/i);
  if (siMatch) {
    patch.sumInsured = formatAmount(siMatch[1]);
    patch.totalSumInsured = patch.sumInsured;
  }

  // Risk location, tehsil, district
  const siteMatch = normalizedText.match(/Site\s+of\s+Errection\s*([^\n]+)/i);
  if (siteMatch) {
    const site = siteMatch[1].replace(/\s+/g, " ").trim();
    patch.riskLocation = site;
    const tehsil = matchGroup(site, /Tehsil\s+([A-Za-z]+)/i);
    const district = matchGroup(site, /District\s+([A-Za-z]+)/i);
    if (tehsil) patch.tehsil = tehsil;
    if (district) patch.district = district;
  }

  const workMatch = normalizedText.match(/Nature\s+of\s+work\s*-\s*([\s\S]+?)(?=\n\s*---|\n\s*Location\s+where)/i);
  if (workMatch) {
    patch.description = workMatch[1].replace(/\s+/g, " ").trim();
    patch.occupancy = patch.description;
  }

  patch.extractionTrainingVersion = "IFFCO_TOKIO_CAR_V1";

  return patch;
}

module.exports = { scope, matches, train };
