import Papa from "papaparse";
import ExcelJS from "exceljs";
import { DEFAULT_WORKFLOW_TRIGGERS } from "@/lib/lead-statuses";

export interface ImportDBField {
  key: string;
  label: string;
  required: boolean;
  group: "core" | "financial" | "location";
  synonyms: string[];
}

export const IMPORT_DB_FIELDS: ImportDBField[] = [
  {
    key: "name",
    label: "Full Name",
    required: true,
    group: "core",
    synonyms: ["name", "full name", "customer name", "applicant name", "lead name", "client name", "first name"],
  },
  {
    key: "phone",
    label: "Phone Number",
    required: true,
    group: "core",
    synonyms: ["phone", "mobile", "mobile number", "phone number", "contact", "contact no", "mob", "cell", "whatsapp"],
  },
  {
    key: "alternative_mobile_number",
    label: "Alternate Phone",
    required: false,
    group: "core",
    synonyms: ["alt", "alternate", "alternative", "secondary phone", "alt mobile", "alt phone", "alternate number"],
  },
  {
    key: "email",
    label: "Email Address",
    required: false,
    group: "core",
    synonyms: ["email", "email id", "mail", "e-mail", "personal email"],
  },
  {
    key: "loan_amount",
    label: "Loan Amount",
    required: false,
    group: "financial",
    synonyms: ["loan amount", "amount", "loan amt", "req amount", "required amount", "amt", "ticket size"],
  },
  {
    key: "loan_type",
    label: "Loan Type",
    required: false,
    group: "financial",
    synonyms: ["loan type", "product", "product type", "category", "pl", "bl", "hl"],
  },
  {
    key: "nth_salary",
    label: "Monthly Salary (NTH)",
    required: false,
    group: "financial",
    synonyms: ["salary", "nth salary", "nth", "net salary", "monthly income", "income", "take home"],
  },
  {
    key: "occupation",
    label: "Occupation",
    required: false,
    group: "financial",
    synonyms: ["occupation", "employment", "employment type", "salaried", "prof", "job type"],
  },
  {
    key: "company",
    label: "Company Name",
    required: false,
    group: "financial",
    synonyms: ["company", "employer", "organization", "company name", "firm", "org"],
  },
  {
    key: "designation",
    label: "Designation",
    required: false,
    group: "financial",
    synonyms: ["designation", "role", "job title", "position", "post"],
  },
  {
    key: "bank_name",
    label: "Bank Name",
    required: false,
    group: "financial",
    synonyms: ["bank", "bank name", "salary bank", "lender"],
  },
  {
    key: "pan_number",
    label: "PAN Number",
    required: false,
    group: "financial",
    synonyms: ["pan", "pan number", "pan no", "pancard"],
  },
  {
    key: "address",
    label: "Address",
    required: false,
    group: "location",
    synonyms: ["address", "street", "residence address", "full address", "location"],
  },
  {
    key: "city",
    label: "City",
    required: false,
    group: "location",
    synonyms: ["city", "town", "district"],
  },
  {
    key: "state",
    label: "State",
    required: false,
    group: "location",
    synonyms: ["state", "province", "region"],
  },
  {
    key: "zip_code",
    label: "PIN / ZIP Code",
    required: false,
    group: "location",
    synonyms: ["pin", "pincode", "pin code", "zip", "zip code", "postal code"],
  },
  {
    key: "application_number",
    label: "Application #",
    required: false,
    group: "core",
    synonyms: ["application number", "app no", "application no", "app id", "ref no", "reference"],
  },
  {
    key: "DSA",
    label: "DSA / Partner",
    required: false,
    group: "core",
    synonyms: ["dsa", "partner", "channel", "connector"],
  },
  {
    key: "source",
    label: "Row Source",
    required: false,
    group: "core",
    synonyms: ["source", "lead source", "campaign", "origin"],
  },
  {
    key: "notes",
    label: "Notes / Remarks",
    required: false,
    group: "core",
    synonyms: ["notes", "note", "remarks", "comment", "comments", "description"],
  },
];

export type DuplicatePolicy = "skip_all" | "update_inactive" | "allow_all";

export interface ParsedSpreadsheetResult {
  headers: string[];
  rows: Record<string, string>[];
  sheetNames: string[];
  activeSheet: string;
}

export interface ImportTelecallerOption {
  id: string;
  full_name: string;
  email: string;
  attendanceStatus: "present" | "half_day" | "on_leave" | "checked_out" | "absent";
  untouchedBacklog: number;
}

export interface UploadLogRecord {
  id: string;
  created_at: string;
  user_id: string;
  uploader_name: string;
  file_name: string;
  total_records: number;
  success_count: number;
  failed_count: number;
  skipped_count: number;
}

/**
 * Normalizes phone numbers consistently (strips spaces/symbols and Indian 91/0 prefixes).
 */
export function cleanPhoneNumber(raw?: string | number | null): string {
  if (raw === null || raw === undefined) return "";
  let digits = String(raw).replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith("0")) {
    digits = digits.slice(1);
  } else if (digits.length > 10 && digits.startsWith("91")) {
    digits = digits.slice(2);
  }
  return digits;
}

export function isValidIndianPhone(cleanedPhone: string): boolean {
  return /^\d{10}$/.test(cleanedPhone);
}

/**
 * Generates common stored phone string formats to catch duplicates reliably in DB lookups.
 */
export function buildPhoneVariants(cleaned10: string): string[] {
  if (!cleaned10) return [];
  const set = new Set<string>([cleaned10]);
  if (cleaned10.length === 10) {
    set.add(`+91${cleaned10}`);
    set.add(`91${cleaned10}`);
    set.add(`0${cleaned10}`);
  }
  return Array.from(set);
}

/**
 * Converts formatted financial text ("₹5,00,000", "5.5L", "50k") into a clean number or null.
 */
export function parseNumericAmount(raw?: string | number | null): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;

  const str = String(raw).trim().toLowerCase().replace(/[₹,\s]/g, "");
  if (!str) return null;

  const croreMatch = str.match(/^(\d+(?:\.\d+)?)(cr|crore|crores)$/);
  if (croreMatch) return Math.round(parseFloat(croreMatch[1]) * 10000000);

  const lakhMatch = str.match(/^(\d+(?:\.\d+)?)(l|lac|lakh|lakhs)$/);
  if (lakhMatch) return Math.round(parseFloat(lakhMatch[1]) * 100000);

  const kMatch = str.match(/^(\d+(?:\.\d+)?)(k)$/);
  if (kMatch) return Math.round(parseFloat(kMatch[1]) * 1000);

  const num = Number(str.replace(/[^\d.-]/g, ""));
  return Number.isFinite(num) && num >= 0 ? num : null;
}

export function buildProtectedStatusSet(
  enabledStatuses?: string[] | null,
  workflowTriggers?: Record<string, any> | null
): Set<string> {
  const triggers = { ...DEFAULT_WORKFLOW_TRIGGERS, ...(workflowTriggers || {}) };
  const protectedList = [
    "Interested",
    "Documents_Sent",
    "Login Done",
    "Login",
    "Transferred to KYC",
    "Underwriting",
    "Approved",
    "Disbursed",
    "DISBURSED",
    "follow_up",
    "site_visit_scheduled",
    "site_visit_done",
    "negotiation",
    "booked",
    triggers.on_document_request,
    triggers.on_kyc_transfer,
    triggers.on_login_done,
    triggers.on_revenue_marked,
  ].filter(Boolean) as string[];

  const set = new Set<string>();
  protectedList.forEach((s) => set.add(s));
  (enabledStatuses || []).forEach((s) => {
    const low = s.toLowerCase();
    if (
      low.includes("login") ||
      low.includes("disburs") ||
      low.includes("kyc") ||
      low.includes("underwrit") ||
      low.includes("approv") ||
      low === "interested" ||
      low === "documents_sent" ||
      low === "follow_up" ||
      low === "booked"
    ) {
      set.add(s);
    }
  });
  return set;
}

export function autoMapColumns(
  headers: string[],
  savedMapping?: Record<string, string> | null
): Record<string, string> {
  const mapping: Record<string, string> = {};
  const usedHeaders = new Set<string>();
  const headerSet = new Set(headers);

  // 1. Apply remembered tenant mapping first if exact header still exists
  if (savedMapping) {
    IMPORT_DB_FIELDS.forEach((field) => {
      const candidate = savedMapping[field.key];
      if (candidate && headerSet.has(candidate) && !usedHeaders.has(candidate)) {
        mapping[field.key] = candidate;
        usedHeaders.add(candidate);
      }
    });
  }

  // 2. Match remaining fields by exact / synonym / substring scoring
  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

  IMPORT_DB_FIELDS.forEach((field) => {
    if (mapping[field.key]) return;

    let bestHeader = "";
    let bestScore = 0;

    for (const rawHeader of headers) {
      if (usedHeaders.has(rawHeader)) continue;
      const h = normalize(rawHeader);
      if (!h) continue;

      let score = 0;
      if (h === normalize(field.key) || h === normalize(field.label)) {
        score = 100;
      } else if (field.synonyms.some((syn) => h === normalize(syn))) {
        score = 90;
      } else if (field.synonyms.some((syn) => h.includes(normalize(syn)))) {
        score = 65;
      }

      if (score > bestScore) {
        bestScore = score;
        bestHeader = rawHeader;
      }
    }

    if (bestHeader) {
      mapping[field.key] = bestHeader;
      usedHeaders.add(bestHeader);
    }
  });

  return mapping;
}

function cellValueToString(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "object") {
    if ("text" in val && typeof val.text === "string") return val.text.trim();
    if ("richText" in val && Array.isArray(val.richText)) {
      return val.richText.map((r) => r.text).join("").trim();
    }
    if ("result" in val && val.result !== undefined) return String(val.result).trim();
    if (val instanceof Date) return val.toISOString().split("T")[0];
  }
  return String(val).trim();
}

export async function parseSpreadsheetFile(
  file: File,
  requestedSheetName?: string
): Promise<ParsedSpreadsheetResult> {
  const lowerName = file.name.toLowerCase();

  if (lowerName.endsWith(".xlsx") || lowerName.endsWith(".xls")) {
    const buffer = await file.arrayBuffer();
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(buffer);
    } catch {
      throw new Error(
        "Could not read this Excel file. Legacy binary .xls files should be saved as .xlsx or .csv first."
      );
    }

    const sheetNames = workbook.worksheets.map((ws) => ws.name);
    if (sheetNames.length === 0) {
      throw new Error("No worksheets found in this Excel file.");
    }

    const activeSheet =
      requestedSheetName && sheetNames.includes(requestedSheetName)
        ? requestedSheetName
        : sheetNames[0];
    const worksheet = workbook.getWorksheet(activeSheet);
    if (!worksheet) {
      throw new Error("Could not read worksheet.");
    }

    const rawMatrix: string[][] = [];
    worksheet.eachRow({ includeEmpty: false }, (row) => {
      const rowValues: string[] = [];
      const colCount = row.cellCount;
      for (let c = 1; c <= colCount; c++) {
        rowValues.push(cellValueToString(row.getCell(c).value));
      }
      if (rowValues.some((cell) => cell !== "")) {
        rawMatrix.push(rowValues);
      }
    });

    if (rawMatrix.length < 2) {
      throw new Error("Sheet must contain a header row and at least 1 data row.");
    }

    const headers = rawMatrix[0].map((h, idx) => h || `Column ${idx + 1}`);
    const rows = rawMatrix.slice(1).map((vals) => {
      const obj: Record<string, string> = {};
      headers.forEach((h, i) => {
        obj[h] = vals[i] ?? "";
      });
      return obj;
    });

    return { headers, rows, sheetNames, activeSheet };
  }

  // CSV / TSV via PapaParse (handles commas in quotes, UTF-8 BOM, multi-line cells)
  const text = await file.text();
  const parsed = Papa.parse<Record<string, string>>(text, {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (h) => h.replace(/^\uFEFF/, "").trim(),
  });

  if (parsed.errors.length > 0 && (!parsed.data || parsed.data.length === 0)) {
    throw new Error(parsed.errors[0].message || "Failed to parse CSV file.");
  }

  const headers = (parsed.meta.fields || []).filter(Boolean);
  if (headers.length === 0) {
    throw new Error("Could not detect column headers in the CSV file.");
  }

  const rows = (parsed.data || []).map((r) => {
    const normalized: Record<string, string> = {};
    headers.forEach((h) => {
      normalized[h] = String(r[h] ?? "").trim();
    });
    return normalized;
  });

  return {
    headers,
    rows,
    sheetNames: ["CSV"],
    activeSheet: "CSV",
  };
}

/**
 * Parses quick pasted lines (Excel TSV, CSV, or raw "Name Phone" text).
 */
export function parseQuickPasteText(rawText: string): ParsedSpreadsheetResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Paste at least one row before continuing.");
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Detect if first line looks like headers ("name" / "phone" / "mobile")
  const firstLineLower = lines[0].toLowerCase();
  const hasHeader =
    lines.length > 1 &&
    (firstLineLower.includes("name") ||
      firstLineLower.includes("phone") ||
      firstLineLower.includes("mobile"));

  const delimiter = lines[0].includes("\t") ? "\t" : ",";

  if (hasHeader) {
    const parsed = Papa.parse<Record<string, string>>(trimmed, {
      header: true,
      delimiter,
      skipEmptyLines: "greedy",
      transformHeader: (h) => h.trim(),
    });
    const headers = (parsed.meta.fields || []).filter(Boolean);
    const rows = (parsed.data || []).map((r) => {
      const obj: Record<string, string> = {};
      headers.forEach((h) => {
        obj[h] = String(r[h] ?? "").trim();
      });
      return obj;
    });
    return { headers, rows, sheetNames: ["Pasted"], activeSheet: "Pasted" };
  }

  // Headerless paste: try splitting each line by tab, comma, or extracting phone + rest as name
  const headers = ["Name", "Phone", "Loan Amount"];
  const rows: Record<string, string>[] = lines.map((line) => {
    if (line.includes("\t") || line.includes(",")) {
      const parts = line.split(line.includes("\t") ? "\t" : ",").map((p) => p.trim());
      // Identify which column looks like phone if user pasted "9876543210, Rahul"
      const col0Digits = parts[0]?.replace(/\D/g, "") || "";
      const col1Digits = parts[1]?.replace(/\D/g, "") || "";
      if (col0Digits.length >= 10 && col1Digits.length < 10) {
        return {
          Name: parts[1] || "Lead",
          Phone: parts[0] || "",
          "Loan Amount": parts[2] || "",
        };
      }
      return {
        Name: parts[0] || "Lead",
        Phone: parts[1] || "",
        "Loan Amount": parts[2] || "",
      };
    }

    // Single space-separated line like "Rahul Sharma 9876543210" or just "9876543210"
    const phoneMatch = line.match(/(?:\+?91[-\s]?)?[6-9]\d{9}|\d{10,12}/);
    const phone = phoneMatch ? phoneMatch[0] : "";
    const name = phone ? line.replace(phone, "").replace(/[-|,]/g, " ").trim() : line;
    return {
      Name: name || "Lead",
      Phone: phone,
      "Loan Amount": "",
    };
  });

  return {
    headers,
    rows,
    sheetNames: ["Pasted"],
    activeSheet: "Pasted",
  };
}
