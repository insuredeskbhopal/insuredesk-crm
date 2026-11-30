"use client";

import React, { useMemo, useState, useEffect } from "react";
import { createPortal } from "react-dom";
import Image from "next/image";
import { AlertTriangle, X, Printer, Pencil, LoaderCircle, CheckCircle, FileText, Eye, Download } from "lucide-react";
import EndorsementManagementDrawer from "@/app/components/shared/EndorsementManagementDrawer";
import {
  FIELD_GROUPS,
  FIELD_SETUP,
  FUEL_TYPE_OPTIONS,
  PAYMENT_MODE_OPTIONS,
  getReviewValidation,
} from "@/app/lib/dashboard-helpers";
import { validateContactPerson, validateContactNumber } from "@/lib/records/validation";
import PreviewField from "@/app/components/shared/PreviewField";


const FIELD_OPTIONS = {
  fuelType: FUEL_TYPE_OPTIONS,
  modeOfPayment: PAYMENT_MODE_OPTIONS,
  newOrRenewal: [
    { value: "", label: "Select New / Renewal" },
    { value: "New", label: "New" },
    { value: "Renewal", label: "Renewal" },
  ],
};

const formatDate = (dateVal) => {
  if (!dateVal) return "";
  const str = String(dateVal).trim().replace(/^["']|["']$/g, "");
  const ymdMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  if (ymdMatch) {
    const [, year, month, day] = ymdMatch;
    return `${day}-${month}-${year}`;
  }
  const num = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (num) {
    const day = num[1].padStart(2, "0");
    const month = num[2].padStart(2, "0");
    const year = num[3].length === 2 ? `20${num[3]}` : num[3];
    return `${day}-${month}-${year}`;
  }
  const named = str.match(/^(\d{1,2})[/-]([A-Za-z]{3})[/-](\d{2,4})$/);
  if (named) {
    const monthMap = { JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06", JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12" };
    const day = named[1].padStart(2, "0");
    const month = monthMap[named[2].toUpperCase()] || "01";
    const year = named[3].length === 2 ? `20${named[3]}` : named[3];
    return `${day}-${month}-${year}`;
  }
  const d = new Date(str);
  if (isNaN(d.getTime())) return str;
  const day = String(d.getDate()).padStart(2, "0");
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const year = d.getFullYear();
  return `${day}-${month}-${year}`;
};

const formatDateTime = (dateVal) => {
  if (!dateVal) return "";
  const str = String(dateVal).trim().replace(/^["']|["']$/g, "");
  const d = new Date(str);
  if (isNaN(d.getTime())) return str;
  return d.toLocaleString("en-IN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
};

function DetailField({ label, value, wide }) {
  let displayValue = value;
  if (typeof displayValue === "object" && displayValue !== null) {
    if (Array.isArray(displayValue)) {
      displayValue = displayValue
        .map((item) =>
          typeof item === "object" && item !== null
            ? item.name || item.insuredName || item.label || JSON.stringify(item)
            : String(item),
        )
        .join(", ");
    } else {
      displayValue = displayValue.name || displayValue.insuredName || displayValue.label || JSON.stringify(displayValue);
    }
  }

  if (displayValue === undefined || displayValue === null || String(displayValue).trim() === "") return null;
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "4px",
        padding: "10px 14px",
        background: "#f8fafc",
        borderRadius: "10px",
        border: "1px solid #e2e8f0",
        gridColumn: wide ? "span 2" : undefined,
      }}
    >
      <span
        style={{
          fontSize: "11px",
          fontWeight: "700",
          color: "#475569",
          textTransform: "uppercase",
          letterSpacing: "0.5px",
        }}
      >
        {label}
      </span>
      <span style={{ fontSize: "14px", fontWeight: "700", color: "#0f172a", wordBreak: "break-word" }}>
        {String(displayValue)}
      </span>
    </div>
  );
}

function DetailSection({ title, children }) {
  const validChildren = React.Children.toArray(children).filter((child) => child !== null);
  if (validChildren.length === 0) return null;

  return (
    <div
      className="tb-detail-section"
      style={{
        background: "#ffffff",
        borderRadius: "16px",
        border: "1px solid #e2e8f0",
        padding: "20px",
        display: "flex",
        flexDirection: "column",
        gap: "16px",
      }}
    >
      <h3
        style={{
          margin: 0,
          fontSize: "14px",
          fontWeight: "700",
          color: "#1e3a8a",
          borderBottom: "2px solid #f1f5f9",
          paddingBottom: "8px",
          display: "flex",
          alignItems: "center",
          gap: "8px",
        }}
      >
        {title}
      </h3>
      <div className="tb-detail-grid" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
        {children}
      </div>
    </div>
  );
}

function InsuredMembersDetails({ members = [] }) {
  if (!Array.isArray(members) || members.length === 0) return null;

  return (
    <div style={{ gridColumn: "span 2", display: "flex", flexDirection: "column", gap: "12px" }}>
      {members.map((member, index) => (
        <div
          key={`${member.name || member.insuredName || "member"}-${index}`}
          style={{
            border: "1px solid #e2e8f0",
            borderRadius: "12px",
            padding: "12px",
            background: "#f8fafc",
          }}
        >
          <div
            style={{
              marginBottom: "10px",
              color: "#1e3a8a",
              fontSize: "12px",
              fontWeight: "700",
              textTransform: "uppercase",
            }}
          >
            Member {index + 1}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
            <DetailField label="Insured Name" value={member.name || member.insuredName} />
            <DetailField label="Date of Birth" value={member.dateOfBirth} />
            <DetailField label="Age" value={member.age} />
            <DetailField label="Gender" value={member.gender} />
            <DetailField
              label="Relationship with Policyholder"
              value={member.relationship || member.relationshipWithPolicyholder}
            />
            <DetailField label="ABHA ID" value={member.abhaId} />
            <DetailField label="Pre-existing Diseases" value={member.preExistingDiseases} wide />
            <DetailField label="First Policy Inception Date" value={member.firstPolicyInceptionDate} />
            <DetailField label="Specific Conditions" value={member.specificConditions} wide />
          </div>
        </div>
      ))}
    </div>
  );
}

export default function PolicyDetailCard({
  mode = "view",
  record,
  onClose,
  // Edit mode specific props:
  editForm,
  updateEditField,
  onSave,
  isSaving = false,
  editError = "",
  editFieldErrors = {},
  clientIdLocked = false,
  // View mode specific props:
  onPrint,
}) {
  const [mounted, setMounted] = useState(false);
  const [showEndorsementModal, setShowEndorsementModal] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  const validation = useMemo(() => {
    return getReviewValidation({
      sourceFile: record?.sourceFile || "",
      extractedData: mode === "edit" ? editForm : record,
    });
  }, [record, editForm, mode]);

  const fieldGroups = useMemo(() => {
    const visibleFields = validation?.visibleFields || FIELD_SETUP;
    return FIELD_GROUPS.map((group) => {
      const fieldsInGroup = group.fields
        .map((key) => visibleFields.find(([, visibleKey]) => visibleKey === key))
        .filter(Boolean);
      return {
        title: group.title,
        fields: fieldsInGroup,
      };
    }).filter((group) => group.fields.length > 0);
  }, [validation?.visibleFields]);

  if (!mounted || !record) return null;

  const resolvedSchema = validation.resolvedSchema;

  return createPortal(
    <div
      className="tb-modal-overlay"
      style={{
        position: "fixed",
        inset: 0,
        backgroundColor: "rgba(15, 23, 42, 0.3)",
        backdropFilter: "blur(12px)",
        WebkitBackdropFilter: "blur(12px)",
        zIndex: 2000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "24px",
      }}
      onClick={onClose}
    >
      <div
        className="tb-modal-card"
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          borderRadius: "24px",
          boxShadow:
            "0 25px 70px -10px rgba(0, 0, 0, 0.08), 0 10px 30px -15px rgba(0, 0, 0, 0.05), 0 0 0 1px rgba(0, 0, 0, 0.03)",
          width: "100%",
          maxWidth: "800px",
          maxHeight: "85vh",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          border: "none",
          animation: "modal-pop 320ms cubic-bezier(0.2, 0, 0, 1) both",
        }}
      >
        {/* Header */}
        <div
          className="tb-modal-header"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            padding: "20px 24px",
            borderBottom: "1px solid #f1f5f9",
            backgroundColor: "#ffffff",
            color: "#0f172a",
          }}
        >
          <div className="tb-modal-header-content" style={{ display: "flex", alignItems: "center", gap: "16px" }}>
            <Image
              className="tb-modal-logo"
              src="/brand/main-logo-wide.svg"
              alt="Bima Headquarter"
              width={133}
              height={74}
              unoptimized
              style={{ height: "74px", width: "auto", objectFit: "contain" }}
            />
            <div className="tb-modal-header-text" style={{ borderLeft: "1px solid #e2e8f0", paddingLeft: "16px" }}>
              <span
                style={{
                  fontSize: "11px",
                  fontWeight: "700",
                  textTransform: "uppercase",
                  letterSpacing: "1px",
                  color: "#64748b",
                }}
              >
                {mode === "edit"
                  ? (resolvedSchema ? `${resolvedSchema.groupLabel} / ${resolvedSchema.policyName}` : "Edit policy record")
                  : "Policy Record Details"}
              </span>
              <h2
                style={{
                  margin: "4px 0 0",
                  fontSize: "20px",
                  fontWeight: "800",
                  color: "#0f172a",
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                }}
              >
                {mode === "edit" && <Pencil size={18} style={{ color: "#64748b" }} />}
                {mode === "edit" ? "Edit policy record" : (record.policyNumber || "No Policy Number")}
              </h2>
            </div>
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            style={{
              background: "rgba(15, 23, 42, 0.05)",
              border: "none",
              color: "#64748b",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: "44px",
              height: "44px",
              borderRadius: "50%",
              transition: "background-color 0.2s, color 0.2s",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = "rgba(15, 23, 42, 0.1)";
              e.currentTarget.style.color = "#0f172a";
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = "rgba(15, 23, 42, 0.05)";
              e.currentTarget.style.color = "#64748b";
            }}
          >
            <X size={24} />
          </button>
        </div>

        {/* Body */}
        <div
          className="tb-modal-body"
          style={{
            padding: "24px",
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: "24px",
            backgroundColor: "#ffffff",
          }}
        >
          {mode === "view" ? (
            <>
              {fieldGroups.map((group) => {
                const fieldsWithValue = group.fields.filter(([, key]) => {
                  const val = record[key];
                  return val !== undefined && val !== null && String(val).trim() !== "";
                });

                if (fieldsWithValue.length === 0) return null;

                return (
                  <DetailSection key={group.title} title={group.title}>
                    {fieldsWithValue.map(([label, key]) => {
                      if (key === "insuredMembers") {
                        return <InsuredMembersDetails key={key} members={record[key]} />;
                      }
                      const isDate = [
                        "startDate",
                        "expiryDate",
                        "registrationDate",
                        "savedAt",
                        "createdAt",
                      ].includes(key);
                      const displayVal = isDate ? formatDate(record[key]) : record[key];
                      return (
                        <DetailField
                          key={key}
                          label={label}
                          value={displayVal}
                          wide={["riskLocation", "description", "occupancy", "remark", "insuredName", "insuranceCompany", "makeModel"].includes(key)}
                        />
                      );
                    })}
                  </DetailSection>
                );
              })}

              <DetailSection title="Metadata">
                <DetailField label="Source PDF File" value={record.sourceFile} wide />
                <DetailField
                  label="Created By"
                  value={
                    (typeof record.uploadedBy === "object" ? record.uploadedBy?.name || record.uploadedBy?.email : record.uploadedBy) ||
                    (typeof record.createdBy === "object" ? record.createdBy?.name || record.createdBy?.email : record.createdBy) ||
                    record.uploadedByEmail ||
                    record.createdByEmail ||
                    record.createdByName ||
                    ""
                  }
                />
                <DetailField
                  label="Saved Date"
                  value={record.savedAt ? formatDateTime(record.savedAt) : ""}
                />
                <DetailField label="Renewal Status" value={record.renewalStatus} />
                <DetailField
                  label="PDF Status"
                  value={record.hasPdf ? "Matched" : (record.isExcelImport ? "No PDF - Excel Import" : (record.pdfStatus || "PDF Missing"))}
                />
              </DetailSection>
            </>
          ) : (
            <div className="preview-form-grouped" style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
              {editError ? (
                <section className="alert-card error preview-inline-error">
                  <div className="alert-icon">
                    <AlertTriangle size={18} />
                  </div>
                  <div>
                    <strong>Update failed</strong>
                    <p>{editError}</p>
                  </div>
                </section>
              ) : null}
              {fieldGroups.map((group) => (
                <fieldset
                  key={group.title}
                  className="tb-edit-fieldset"
                  style={{
                    background: "#ffffff",
                    borderRadius: "16px",
                    border: "1px solid #e2e8f0",
                    padding: "20px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "16px",
                    margin: 0,
                  }}
                >
                  <legend
                    style={{
                      fontSize: "14px",
                      fontWeight: "700",
                      color: "#1e3a8a",
                      padding: "0 8px",
                    }}
                  >
                    {group.title}
                  </legend>
                  <div className="tb-edit-grid" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                    {group.fields.map(([label, key]) => {
                      const contactPersonError = validateContactPerson(editForm.contactPerson);
                      const isContactNumber = key === "contactNumber";
                      const error =
                        key === "contactPerson"
                          ? contactPersonError
                          : isContactNumber
                            ? validateContactNumber(editForm.contactNumber)
                            : "";
                      const fieldError = editFieldErrors[key] || error;
                      return (
                        <PreviewField
                          key={key}
                          fieldKey={key}
                          label={label}
                          value={editForm[key] || ""}
                          onChange={(value) => updateEditField(key, value)}
                          options={FIELD_OPTIONS[key]}
                          wide={["riskLocation", "description", "occupancy", "remark"].includes(key)}
                          error={fieldError}
                          disabled={false}
                          insuredName={editForm.insuredName}
                          contactNumber={editForm.contactNumber}
                          email={editForm.email}
                          clientIdRequestId={editForm.clientIdRequestId}
                          clientIdLocked={clientIdLocked}
                          onClientIdRequestChange={(requestId) =>
                            updateEditField("clientIdRequestId", requestId)
                          }
                        />
                      );
                    })}
                  </div>
                </fieldset>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="tb-modal-footer"
          style={{
            display: "flex",
            justifyContent: "flex-end",
            alignItems: "center",
            gap: "10px",
            padding: "14px 24px",
            borderTop: "1px solid #f1f5f9",
            backgroundColor: "#ffffff",
            flexWrap: "nowrap",
          }}
        >
          {mode === "view" ? (
            <>
              {record.hasPdf ? (
                <>
                  <a
                    href={`/api/records/${record.id}/pdf?view=true`}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{
                      height: "38px",
                      padding: "0 16px",
                      borderRadius: "10px",
                      border: "1px solid #cbd5e1",
                      backgroundColor: "#ffffff",
                      color: "#0f172a",
                      fontWeight: "600",
                      fontSize: "13px",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "7px",
                      textDecoration: "none",
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                      transition: "background-color 0.2s, border-color 0.2s",
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.backgroundColor = "#f8fafc";
                      e.currentTarget.style.borderColor = "#94a3b8";
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.backgroundColor = "#ffffff";
                      e.currentTarget.style.borderColor = "#cbd5e1";
                    }}
                  >
                    <Eye size={15} />
                    <span>View PDF</span>
                  </a>
                  <a
                    href={`/api/records/${record.id}/pdf`}
                    download
                    style={{
                      height: "38px",
                      padding: "0 16px",
                      borderRadius: "10px",
                      border: "1px solid #cbd5e1",
                      backgroundColor: "#ffffff",
                      color: "#0f172a",
                      fontWeight: "600",
                      fontSize: "13px",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "7px",
                      textDecoration: "none",
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                      transition: "background-color 0.2s, border-color 0.2s",
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.backgroundColor = "#f8fafc";
                      e.currentTarget.style.borderColor = "#94a3b8";
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.backgroundColor = "#ffffff";
                      e.currentTarget.style.borderColor = "#cbd5e1";
                    }}
                  >
                    <Download size={15} />
                    <span>Download PDF</span>
                  </a>
                </>
              ) : (
                <div style={{ display: "inline-flex", alignItems: "center", height: "38px", padding: "0 14px", borderRadius: "10px", background: "#f8fafc", flexShrink: 0 }}>
                  <span style={{
                    fontSize: "13px",
                    fontWeight: "600",
                    color: record.isExcelImport ? "#64748b" : (record.pdfStatus === "PDF Match Review Required" ? "#b45309" : "#dc2626")
                  }}>
                    {record.isExcelImport
                      ? "No PDF - Excel Import"
                      : (record.pdfStatus === "PDF Match Review Required" ? "PDF Match Review Required" : "PDF Missing")}
                  </span>
                </div>
              )}
              <button
                type="button"
                onClick={() => onPrint && onPrint(record)}
                style={{
                  height: "38px",
                  padding: "0 16px",
                  borderRadius: "10px",
                  border: "1px solid #cbd5e1",
                  backgroundColor: "#ffffff",
                  color: "#0f172a",
                  cursor: "pointer",
                  fontWeight: "600",
                  fontSize: "13px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "7px",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                  boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                  transition: "background-color 0.2s, border-color 0.2s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = "#f8fafc";
                  e.currentTarget.style.borderColor = "#94a3b8";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = "#ffffff";
                  e.currentTarget.style.borderColor = "#cbd5e1";
                }}
              >
                <Printer size={15} />
                <span>Print Details</span>
              </button>
              <button
                type="button"
                onClick={() => setShowEndorsementModal(true)}
                style={{
                  height: "38px",
                  padding: "0 16px",
                  borderRadius: "10px",
                  border: "1px solid #cbd5e1",
                  backgroundColor: "#ffffff",
                  color: "#0f172a",
                  cursor: "pointer",
                  fontWeight: "600",
                  fontSize: "13px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "7px",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                  boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                  transition: "background-color 0.2s, border-color 0.2s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = "#f8fafc";
                  e.currentTarget.style.borderColor = "#94a3b8";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = "#ffffff";
                  e.currentTarget.style.borderColor = "#cbd5e1";
                }}
              >
                <FileText size={15} />
                <span>Endorsement</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                style={{
                  height: "38px",
                  padding: "0 20px",
                  borderRadius: "10px",
                  border: "1px solid #cbd5e1",
                  backgroundColor: "#ffffff",
                  color: "#475569",
                  cursor: "pointer",
                  fontWeight: "600",
                  fontSize: "13px",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                  boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                  transition: "background-color 0.2s, border-color 0.2s, color 0.2s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = "#f8fafc";
                  e.currentTarget.style.borderColor = "#94a3b8";
                  e.currentTarget.style.color = "#0f172a";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = "#ffffff";
                  e.currentTarget.style.borderColor = "#cbd5e1";
                  e.currentTarget.style.color = "#475569";
                }}
              >
                <span>Close</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={onClose}
                disabled={isSaving}
                style={{
                  height: "38px",
                  padding: "0 20px",
                  borderRadius: "10px",
                  border: "1px solid #cbd5e1",
                  backgroundColor: "#ffffff",
                  color: "#475569",
                  cursor: "pointer",
                  fontWeight: "600",
                  fontSize: "13px",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                  boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                  transition: "background-color 0.2s, border-color 0.2s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = "#f8fafc";
                  e.currentTarget.style.borderColor = "#94a3b8";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = "#ffffff";
                  e.currentTarget.style.borderColor = "#cbd5e1";
                }}
              >
                <span>Cancel</span>
              </button>
              <button
                type="button"
                onClick={onSave}
                disabled={isSaving}
                style={{
                  height: "38px",
                  padding: "0 20px",
                  borderRadius: "10px",
                  border: "1px solid #cbd5e1",
                  backgroundColor: "#ffffff",
                  color: "#0f172a",
                  cursor: "pointer",
                  fontWeight: "600",
                  fontSize: "13px",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "7px",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                  boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                  transition: "background-color 0.2s, border-color 0.2s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = "#f8fafc";
                  e.currentTarget.style.borderColor = "#0f172a";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = "#ffffff";
                  e.currentTarget.style.borderColor = "#cbd5e1";
                }}
              >
                {isSaving ? <LoaderCircle size={15} className="spin" /> : <CheckCircle size={15} />}
                <span>Save Changes</span>
              </button>
            </>
          )}
        </div>
      </div>
      {showEndorsementModal && (
        <EndorsementManagementDrawer
          record={record}
          onClose={() => {
            setShowEndorsementModal(false);
            if (onClose) onClose();
          }}
        />
      )}
    </div>,
    document.body
  );
}
