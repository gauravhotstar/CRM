"use client";

import type React from "react";
import { useState, useEffect, useMemo } from "react";
import ExcelJS from "exceljs";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
  CardFooter,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Progress } from "@/components/ui/progress";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuCheckboxItem,
} from "@/components/ui/dropdown-menu";
import {
  Upload,
  CheckCircle,
  AlertCircle,
  Download,
  Zap,
  ArrowRight,
  History,
  PieChart,
  Share2,
  Sparkles,
  Search,
  Copy,
  Check,
  Phone,
  ChevronDown,
  FileSpreadsheet,
  ClipboardPaste,
  Loader2,
  Trash2,
  RotateCcw,
  Wand2,
} from "lucide-react";
import {
  autoMapColumns,
  cleanPhoneNumber,
  DuplicatePolicy,
  IMPORT_DB_FIELDS,
  ImportTelecallerOption,
  isValidIndianPhone,
  parseQuickPasteText,
  parseSpreadsheetFile,
  UploadLogRecord,
} from "@/lib/lead-import";
import {
  FailedRowSummary,
  finalizeImportLogsAction,
  getImportContextAction,
  ImportRowInput,
  preflightDuplicateCheckAction,
  PreflightMatchInfo,
  processLeadImportBatchAction,
  SkippedRowSummary,
  undoImportBatchAction,
} from "@/app/actions/lead-import";
import { formatRelativeTime } from "@/lib/team-performance";
import { cn } from "@/lib/utils";

type AllocationMode = "present_lowest_queue" | "present_round_robin" | "selected_users" | "unassigned";

interface EditableMappedRow extends ImportRowInput {
  _id: number;
  _rawPhone: string;
  _cleanPhone: string;
  _phoneValid: boolean;
  _inFileDuplicate: boolean;
}

const mappingStorageKey = (tenantId: string) => `hanva_upload_mapping_v2_${tenantId}`;

function shuffleArray<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function makeBatchTag(): string {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const ymd = ist.toISOString().slice(0, 10).replace(/-/g, "");
  const hm = ist.toISOString().slice(11, 16).replace(":", "");
  return `import-${ymd}-${hm}`;
}

export default function UploadPage() {
  const router = useRouter();

  // --- General Context ---
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [tenantId, setTenantId] = useState<string>("");
  const [telecallers, setTelecallers] = useState<ImportTelecallerOption[]>([]);
  const [recentLogs, setRecentLogs] = useState<UploadLogRecord[]>([]);
  const [contextLoading, setContextLoading] = useState(true);

  // --- Step 1: Source ---
  const [sourceTab, setSourceTab] = useState<"file" | "paste">("file");
  const [file, setFile] = useState<File | null>(null);
  const [fileNameLabel, setFileNameLabel] = useState<string>("");
  const [pasteText, setPasteText] = useState<string>("");
  const [isDragging, setIsDragging] = useState(false);
  const [isParsing, setIsParsing] = useState(false);
  const [sheetNames, setSheetNames] = useState<string[]>([]);
  const [activeSheet, setActiveSheet] = useState<string>("");
  const [csvHeaders, setCsvHeaders] = useState<string[]>([]);
  const [rawRows, setRawRows] = useState<Record<string, string>[]>([]);

  // --- Step 2: Column Mapping ---
  const [columnMapping, setColumnMapping] = useState<Record<string, string>>({});
  const [showAllOptionalFields, setShowAllOptionalFields] = useState(false);

  // --- Step 3: Full Review, Preflight & Rules ---
  const [mappedRows, setMappedRows] = useState<EditableMappedRow[]>([]);
  const [preflightMatches, setPreflightMatches] = useState<Record<string, PreflightMatchInfo>>({});
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [reviewFilter, setReviewFilter] = useState<"all" | "issues" | "duplicates">("all");
  const [duplicatePolicy, setDuplicatePolicy] = useState<DuplicatePolicy>("skip_all");
  const [globalSource, setGlobalSource] = useState("other");
  const [globalTags, setGlobalTags] = useState("");
  const [useBatchTag, setUseBatchTag] = useState(true);
  const [batchTag, setBatchTag] = useState<string>(() => makeBatchTag());
  const [allocationMode, setAllocationMode] = useState<AllocationMode>("present_lowest_queue");
  const [selectedTelecallers, setSelectedTelecallers] = useState<string[]>([]);
  const [autoPrioritize, setAutoPrioritize] = useState(true);

  // --- Step 4: Upload Progress & Results ---
  const [isUploading, setIsUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [uploadStats, setUploadStats] = useState({
    total: 0,
    success: 0,
    updated: 0,
    failed: 0,
    skipped: 0,
  });
  const [highPriorityCount, setHighPriorityCount] = useState(0);
  const [mediumPriorityCount, setMediumPriorityCount] = useState(0);
  const [lowPriorityCount, setLowPriorityCount] = useState(0);
  const [failedRows, setFailedRows] = useState<FailedRowSummary[]>([]);
  const [skippedRows, setSkippedRows] = useState<SkippedRowSummary[]>([]);
  const [assignmentSummary, setAssignmentSummary] = useState<Record<string, number>>({});
  const [showSummaryDialog, setShowSummaryDialog] = useState(false);
  const [showSkippedDialog, setShowSkippedDialog] = useState(false);
  const [skippedSearchQuery, setSkippedSearchQuery] = useState("");
  const [copiedPhone, setCopiedPhone] = useState<string | null>(null);
  const [isUndoing, setIsUndoing] = useState(false);
  const [batchUndone, setBatchUndone] = useState(false);

  const loadContext = async () => {
    setContextLoading(true);
    const ctx = await getImportContextAction();
    if (ctx.error) {
      toast.error(ctx.error);
    } else {
      setTenantId(ctx.tenantId);
      setTelecallers(ctx.telecallers);
      setRecentLogs(ctx.recentLogs);
    }
    setContextLoading(false);
  };

  useEffect(() => {
    loadContext();
  }, []);

  const presentTelecallers = useMemo(
    () =>
      telecallers.filter(
        (t) => t.attendanceStatus === "present" || t.attendanceStatus === "half_day"
      ),
    [telecallers]
  );

  // --- Parse Uploaded File or Sheet Change ---
  const processSelectedFile = async (selectedFile: File, targetSheet?: string) => {
    const lower = selectedFile.name.toLowerCase();
    const isSupported =
      lower.endsWith(".csv") ||
      lower.endsWith(".xlsx") ||
      lower.endsWith(".xls") ||
      selectedFile.type === "text/csv" ||
      selectedFile.type.includes("spreadsheet");

    if (!isSupported) {
      toast.error("Please select a .xlsx or .csv spreadsheet.");
      return;
    }

    setIsParsing(true);
    try {
      const parsed = await parseSpreadsheetFile(selectedFile, targetSheet);
      setFile(selectedFile);
      setFileNameLabel(selectedFile.name);
      setCsvHeaders(parsed.headers);
      setRawRows(parsed.rows);
      setSheetNames(parsed.sheetNames);
      setActiveSheet(parsed.activeSheet);

      let saved: Record<string, string> | null = null;
      if (tenantId) {
        try {
          const rawSaved = localStorage.getItem(mappingStorageKey(tenantId));
          if (rawSaved) saved = JSON.parse(rawSaved);
        } catch {
          // ignore invalid localStorage
        }
      }

      setColumnMapping(autoMapColumns(parsed.headers, saved));
      toast.success(`Loaded ${parsed.rows.length.toLocaleString()} rows from ${parsed.activeSheet}.`);
    } catch (err: any) {
      toast.error(err?.message || "Failed to read file");
    } finally {
      setIsParsing(false);
    }
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files?.[0];
    if (selected) processSelectedFile(selected);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    const dropped = e.dataTransfer.files?.[0];
    if (dropped) processSelectedFile(dropped);
  };

  const handleParseQuickPaste = () => {
    try {
      const parsed = parseQuickPasteText(pasteText);
      setFile(null);
      setFileNameLabel(`Quick Paste (${parsed.rows.length} rows)`);
      setCsvHeaders(parsed.headers);
      setRawRows(parsed.rows);
      setSheetNames(parsed.sheetNames);
      setActiveSheet(parsed.activeSheet);
      setColumnMapping(autoMapColumns(parsed.headers, null));
      setStep(2);
    } catch (err: any) {
      toast.error(err?.message || "Could not parse pasted text");
    }
  };

  const goToStep2FromFile = () => {
    if (rawRows.length === 0) {
      toast.error("Please select a valid spreadsheet with data first.");
      return;
    }
    setStep(2);
  };

  // --- Build Full Mapped Rows & Run Pre-Flight DB Duplicate Check ---
  const goToStep3 = async () => {
    const missingReq = IMPORT_DB_FIELDS.filter((f) => f.required && !columnMapping[f.key]);
    if (missingReq.length > 0) {
      toast.error(`Please map required fields: ${missingReq.map((f) => f.label).join(", ")}`);
      return;
    }

    if (tenantId) {
      try {
        localStorage.setItem(mappingStorageKey(tenantId), JSON.stringify(columnMapping));
      } catch {
        // ignore storage quota errors
      }
    }

    const seenInFile = new Set<string>();
    const built: EditableMappedRow[] = rawRows.map((srcRow, idx) => {
      const entry: EditableMappedRow = {
        _id: idx,
        _rowNum: idx + 2,
        _rawPhone: "",
        _cleanPhone: "",
        _phoneValid: false,
        _inFileDuplicate: false,
      };

      Object.entries(columnMapping).forEach(([dbKey, csvHeader]) => {
        if (!csvHeader) return;
        const rawVal = String(srcRow[csvHeader] ?? "").trim();
        (entry as any)[dbKey] = rawVal;
      });

      const rawPhone = String(entry.phone || "");
      const clean = cleanPhoneNumber(rawPhone);
      entry._rawPhone = rawPhone;
      entry._cleanPhone = clean;
      entry.phone = clean;
      entry._phoneValid = isValidIndianPhone(clean);

      if (clean) {
        if (seenInFile.has(clean)) {
          entry._inFileDuplicate = true;
        } else {
          seenInFile.add(clean);
        }
      }

      return entry;
    });

    setMappedRows(built);
    setBatchTag(makeBatchTag());
    setStep(3);

    setPreflightLoading(true);
    const cleanPhones = built.map((r) => r._cleanPhone).filter(Boolean);
    const check = await preflightDuplicateCheckAction(cleanPhones);
    if (check.error) {
      toast.error(check.error);
    } else {
      setPreflightMatches(check.matches);
    }
    setPreflightLoading(false);
  };

  // Update inline edit directly inside mappedRows so fixes actually persist on upload
  const handleCellEdit = (rowId: number, fieldKey: string, value: string) => {
    setMappedRows((prev) =>
      prev.map((row) => {
        if (row._id !== rowId) return row;
        const updated: EditableMappedRow = { ...row, [fieldKey]: value };
        if (fieldKey === "phone") {
          const clean = cleanPhoneNumber(value);
          updated._rawPhone = value;
          updated._cleanPhone = clean;
          updated.phone = value;
          updated._phoneValid = isValidIndianPhone(clean);
        }
        return updated;
      })
    );
  };

  const handleNormalizeAllPhones = () => {
    setMappedRows((prev) => {
      const seen = new Set<string>();
      return prev.map((r) => {
        const clean = cleanPhoneNumber(r.phone);
        const dup = clean ? seen.has(clean) : false;
        if (clean) seen.add(clean);
        return {
          ...r,
          phone: clean,
          _cleanPhone: clean,
          _phoneValid: isValidIndianPhone(clean),
          _inFileDuplicate: dup,
        };
      });
    });
    toast.success("Cleaned formatting across all phone numbers.");
  };

  const handleRemoveInvalidRows = () => {
    const before = mappedRows.length;
    const kept = mappedRows.filter((r) => Boolean((r.name || "").trim()) && r._phoneValid);
    setMappedRows(kept);
    toast.success(`Removed ${before - kept.length} invalid row(s).`);
  };

  // Pre-flight Stats
  const preflightStats = useMemo(() => {
    let validNew = 0;
    let invalid = 0;
    let inFileDup = 0;
    let dbProtected = 0;
    let dbInactive = 0;

    mappedRows.forEach((r) => {
      if (!r._phoneValid || !(r.name || "").trim()) {
        invalid++;
        return;
      }
      if (r._inFileDuplicate) {
        inFileDup++;
        return;
      }
      const match = preflightMatches[r._cleanPhone];
      if (match) {
        if (match.protected) dbProtected++;
        else dbInactive++;
      } else {
        validNew++;
      }
    });

    return {
      total: mappedRows.length,
      validNew,
      invalid,
      inFileDup,
      dbProtected,
      dbInactive,
    };
  }, [mappedRows, preflightMatches]);

  const filteredReviewRows = useMemo(() => {
    return mappedRows.filter((r) => {
      const match = r._cleanPhone ? preflightMatches[r._cleanPhone] : undefined;
      const isInvalid = !r._phoneValid || !(r.name || "").trim();
      const isDup = r._inFileDuplicate || Boolean(match);

      if (reviewFilter === "issues") return isInvalid || isDup;
      if (reviewFilter === "duplicates") return isDup;
      return true;
    });
  }, [mappedRows, preflightMatches, reviewFilter]);

  const mappedFieldDefs = useMemo(
    () => IMPORT_DB_FIELDS.filter((f) => Boolean(columnMapping[f.key])),
    [columnMapping]
  );

  // --- Resolve Ordered Assignee List ---
  const buildAssigneeCycle = (): string[] => {
    if (allocationMode === "unassigned") return [];
    if (allocationMode === "selected_users") return selectedTelecallers;

    const pool = presentTelecallers.length > 0 ? presentTelecallers : telecallers;
    if (pool.length === 0) return [];

    if (allocationMode === "present_lowest_queue") {
      return [...pool]
        .sort((a, b) => a.untouchedBacklog - b.untouchedBacklog)
        .map((a) => a.id);
    }
    return shuffleArray(pool.map((a) => a.id));
  };

  // --- Process Bulk Import ---
  const processUpload = async () => {
    if (mappedRows.length === 0) {
      toast.error("No rows available to import.");
      return;
    }

    setIsUploading(true);
    setBatchUndone(false);
    setProgress(0);
    setUploadStats({ total: mappedRows.length, success: 0, updated: 0, failed: 0, skipped: 0 });
    setHighPriorityCount(0);
    setMediumPriorityCount(0);
    setLowPriorityCount(0);
    setFailedRows([]);
    setSkippedRows([]);
    setAssignmentSummary({});

    // Handle in-file deduplication upfront cleanly before sending batches
    const seenPhones = new Set<string>();
    const rowsToSend: ImportRowInput[] = [];
    const localSkipped: SkippedRowSummary[] = [];

    for (const row of mappedRows) {
      const clean = cleanPhoneNumber(row.phone);
      if (duplicatePolicy !== "allow_all" && clean) {
        if (seenPhones.has(clean)) {
          localSkipped.push({
            rowNum: row._rowNum,
            name: row.name || "Unknown",
            phone: clean,
            reason: "Duplicate in file",
            agent: "-",
          });
          continue;
        }
        seenPhones.add(clean);
      }
      rowsToSend.push({
        _rowNum: row._rowNum,
        name: row.name,
        phone: clean || row.phone,
        alternative_mobile_number: row.alternative_mobile_number,
        email: row.email,
        loan_amount: row.loan_amount,
        loan_type: row.loan_type,
        nth_salary: row.nth_salary,
        occupation: row.occupation,
        company: row.company,
        designation: row.designation,
        bank_name: row.bank_name,
        pan_number: row.pan_number,
        address: row.address,
        city: row.city,
        state: row.state,
        zip_code: row.zip_code,
        application_number: row.application_number,
        DSA: row.DSA,
        source: row.source,
        notes: row.notes,
      });
    }

    const assigneeCycleIds = buildAssigneeCycle();
    const parsedTags = globalTags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const activeBatchTag = useBatchTag ? batchTag : null;

    const BATCH_SIZE = 100;
    let accSuccess = 0;
    let accUpdated = 0;
    let accSkipped = localSkipped.length;
    let accFailed = 0;
    let accHigh = 0;
    let accMed = 0;
    let accLow = 0;
    const accAssignments: Record<string, number> = {};
    const accSkippedRows: SkippedRowSummary[] = [...localSkipped];
    const accFailedRows: FailedRowSummary[] = [];

    if (rowsToSend.length === 0) {
      setProgress(100);
    }

    for (let i = 0; i < rowsToSend.length; i += BATCH_SIZE) {
      const slice = rowsToSend.slice(i, i + BATCH_SIZE);
      const res = await processLeadImportBatchAction({
        rows: slice,
        duplicatePolicy,
        globalSource,
        globalTags: parsedTags,
        batchTag: activeBatchTag,
        autoPrioritize,
        assigneeCycleIds,
      });

      accSuccess += res.successCount;
      accUpdated += res.updatedCount;
      accSkipped += res.skippedCount;
      accFailed += res.failedCount;
      accHigh += res.highCount;
      accMed += res.mediumCount;
      accLow += res.lowCount;

      Object.entries(res.assignmentDelta).forEach(([agentId, cnt]) => {
        accAssignments[agentId] = (accAssignments[agentId] || 0) + cnt;
      });
      accSkippedRows.push(...res.skippedRows);
      accFailedRows.push(...res.failedRows);

      const processedCount = Math.min(i + BATCH_SIZE, rowsToSend.length);
      setProgress(Math.round((processedCount / rowsToSend.length) * 100));
    }

    await finalizeImportLogsAction({
      fileName: fileNameLabel || "spreadsheet_import",
      totalRecords: mappedRows.length,
      successCount: accSuccess,
      failedCount: accFailed,
      skippedCount: accSkipped,
      source: globalSource,
      batchTag: activeBatchTag,
      assignmentSummary: accAssignments,
    });

    setUploadStats({
      total: mappedRows.length,
      success: accSuccess,
      updated: accUpdated,
      skipped: accSkipped,
      failed: accFailed,
    });
    setHighPriorityCount(accHigh);
    setMediumPriorityCount(accMed);
    setLowPriorityCount(accLow);
    setAssignmentSummary(accAssignments);
    setSkippedRows(accSkippedRows);
    setFailedRows(accFailedRows);
    setIsUploading(false);
    setStep(4);

    if (Object.keys(accAssignments).length > 0) {
      setShowSummaryDialog(true);
    }
    await loadContext();
  };

  // --- Downloads & Sharing ---
  const downloadTemplateCSV = () => {
    const template = [
      "Name,Phone,Alt Phone,Email,Loan Amount,Loan Type,Monthly Salary,Occupation,Company,Designation,Bank Name,PAN Number,City,State,PIN Code,Source,Notes",
      "Rahul Verma,9876543210,9876501234,rahul@example.com,850000,Personal Loan,75000,Salaried,Infosys,Senior Engineer,HDFC Bank,ABCDE1234F,Mumbai,Maharashtra,400001,Campaign,Urgent requirement next week",
    ].join("\n");
    const blob = new Blob([template], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "leads_import_template.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  const downloadTemplateExcel = async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Leads");
    ws.addRow([
      "Name",
      "Phone",
      "Alt Phone",
      "Email",
      "Loan Amount",
      "Loan Type",
      "Monthly Salary",
      "Occupation",
      "Company",
      "Designation",
      "Bank Name",
      "PAN Number",
      "City",
      "State",
      "PIN Code",
      "Source",
      "Notes",
    ]);
    ws.addRow([
      "Rahul Verma",
      "9876543210",
      "9876501234",
      "rahul@example.com",
      850000,
      "Personal Loan",
      75000,
      "Salaried",
      "Infosys",
      "Senior Engineer",
      "HDFC Bank",
      "ABCDE1234F",
      "Mumbai",
      "Maharashtra",
      "400001",
      "Campaign",
      "Urgent requirement",
    ]);
    const buf = await wb.xlsx.writeBuffer();
    const blob = new Blob([buf], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "leads_import_template.xlsx";
    a.click();
    URL.revokeObjectURL(url);
  };

  const downloadErrorCSV = () => {
    if (failedRows.length === 0) return;
    const headers = ["Row", "Name", "Phone", "Error Message"];
    const csvContent = [
      headers.join(","),
      ...failedRows.map(
        (r) => `${r.rowNum},"${r.name.replace(/"/g, '""')}","${r.phone}","${r.error.replace(/"/g, '""')}"`
      ),
    ].join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `upload-errors-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const downloadSkippedCSV = () => {
    if (skippedRows.length === 0) return;
    const headers = ["Row", "Name", "Phone", "Reason", "Assigned Agent"];
    const csvContent = [
      headers.join(","),
      ...skippedRows.map(
        (r) =>
          `${r.rowNum},"${r.name.replace(/"/g, '""')}","${r.phone}","${r.reason.replace(/"/g, '""')}","${r.agent.replace(/"/g, '""')}"`
      ),
    ].join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `skipped-duplicates-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopyPhone = (phone: string) => {
    navigator.clipboard.writeText(phone);
    setCopiedPhone(phone);
    setTimeout(() => setCopiedPhone(null), 2000);
  };

  const handleUndoBatch = async () => {
    if (!useBatchTag || !batchTag) return;
    setIsUndoing(true);
    const res = await undoImportBatchAction(batchTag);
    setIsUndoing(false);
    if (!res.success) {
      toast.error(res.error || "Could not undo batch");
      return;
    }
    setBatchUndone(true);
    toast.success(`Rolled back ${res.deletedCount} newly imported lead(s).`);
    await loadContext();
  };

  const handleShareReport = async () => {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const entries = Object.entries(assignmentSummary);
    const rowHeight = 44;
    const paddingTop = 140;
    const paddingBottom = 60;

    canvas.width = 600;
    canvas.height = paddingTop + entries.length * rowHeight + paddingBottom;

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(0, 0, canvas.width, 100);
    ctx.strokeStyle = "#e2e8f0";
    ctx.strokeRect(0, 0, canvas.width, 100);

    ctx.fillStyle = "#0f172a";
    ctx.font = "bold 26px system-ui, -apple-system, sans-serif";
    ctx.fillText("Lead Allocation Report", 40, 48);

    ctx.fillStyle = "#64748b";
    ctx.font = "15px system-ui, -apple-system, sans-serif";
    ctx.fillText(
      new Date().toLocaleString("en-IN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }),
      40,
      78
    );

    ctx.fillStyle = "#0284c7";
    ctx.font = "bold 17px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "right";
    ctx.fillText(`${uploadStats.success} Leads Imported`, 560, 78);

    let y = paddingTop;
    ctx.textAlign = "left";

    entries.forEach(([id, count]) => {
      const agent = telecallers.find((t) => t.id === id);
      ctx.fillStyle = "#334155";
      ctx.font = "600 17px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "left";
      ctx.fillText(agent?.full_name || "Agent", 40, y);

      ctx.fillStyle = "#f1f5f9";
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(480, y - 22, 80, 30, 15);
      else ctx.fillRect(480, y - 22, 80, 30);
      ctx.fill();

      ctx.fillStyle = "#0f172a";
      ctx.font = "bold 15px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(`${count}`, 520, y - 2);
      y += rowHeight;
    });

    canvas.toBlob(async (blob) => {
      if (!blob) return;
      const shareFile = new File([blob], `Allocation_Report_${Date.now()}.png`, { type: "image/png" });
      if (navigator.share && navigator.canShare && navigator.canShare({ files: [shareFile] })) {
        try {
          await navigator.share({ title: "Lead Allocation Report", files: [shareFile] });
          return;
        } catch {
          // fallback below
        }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = shareFile.name;
      a.click();
      URL.revokeObjectURL(url);
    });
  };

  const resetWizard = () => {
    setStep(1);
    setFile(null);
    setFileNameLabel("");
    setPasteText("");
    setCsvHeaders([]);
    setRawRows([]);
    setMappedRows([]);
    setPreflightMatches({});
    setSheetNames([]);
    setActiveSheet("");
    setBatchUndone(false);
  };

  const mappedCount = Object.values(columnMapping).filter(Boolean).length;
  const visibleMappingFields = useMemo(() => {
    if (showAllOptionalFields) return IMPORT_DB_FIELDS;
    return IMPORT_DB_FIELDS.filter(
      (f) => f.group === "core" || f.group === "financial" || Boolean(columnMapping[f.key])
    );
  }, [showAllOptionalFields, columnMapping]);

  return (
    <div className="p-4 md:p-6 max-w-6xl mx-auto space-y-5 min-h-screen">
      {/* Header + Non-Overlapping Sub-Header Stepper */}
      <div className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight text-slate-900 dark:text-slate-100">
              Import Leads Wizard
            </h1>
            <p className="text-xs md:text-sm text-slate-500 mt-1">
              Upload Excel (`.xlsx`) or CSV spreadsheets, paste lead lists directly, pre-check duplicates, and assign cleanly.
            </p>
          </div>
          {step > 1 && step < 4 && (
            <Button variant="outline" size="sm" onClick={resetWizard} className="w-fit text-xs">
              Start Over
            </Button>
          )}
        </div>

        {/* Dedicated Stepper Row (placed cleanly below title so top-right toasts never overlap it) */}
        <div className="flex flex-wrap items-center gap-2 p-1.5 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 w-fit shadow-xs">
          {[
            { num: 1, label: "Source (.xlsx / .csv / Paste)" },
            { num: 2, label: "Map Fields" },
            { num: 3, label: "Review & Assign" },
            { num: 4, label: "Results" },
          ].map((item, idx) => (
            <div key={item.num} className="flex items-center gap-2">
              <div
                className={cn(
                  "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all",
                  step === item.num
                    ? "bg-blue-600 text-white shadow-xs"
                    : step > item.num
                    ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                    : "text-slate-500"
                )}
              >
                <span
                  className={cn(
                    "w-4 h-4 rounded-full text-[10px] flex items-center justify-center font-extrabold",
                    step === item.num
                      ? "bg-white/20 text-white"
                      : step > item.num
                      ? "bg-emerald-500 text-white"
                      : "bg-slate-200 dark:bg-slate-800"
                  )}
                >
                  {step > item.num ? "✓" : item.num}
                </span>
                <span>{item.label}</span>
              </div>
              {idx < 3 && <div className="h-0.5 w-3 bg-slate-200 dark:bg-slate-800 hidden sm:block" />}
            </div>
          ))}
        </div>
      </div>

      {/* STEP 1: FILE UPLOAD OR QUICK PASTE */}
      {step === 1 && (
        <div className="space-y-6">
          <Card className="border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm rounded-2xl overflow-hidden">
            <CardHeader className="pb-3 border-b border-slate-100 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/30">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <CardTitle className="text-base font-bold flex items-center gap-2">
                    <FileSpreadsheet className="h-4 w-4 text-blue-600" />
                    Choose Lead Source
                  </CardTitle>
                  <CardDescription className="text-xs mt-0.5">
                    Supports Excel (`.xlsx`), CSV (`.csv`) with commas/quotes, or direct copy-paste.
                  </CardDescription>
                </div>

                <Tabs value={sourceTab} onValueChange={(v) => setSourceTab(v as "file" | "paste")}>
                  <TabsList className="h-9">
                    <TabsTrigger value="file" className="text-xs gap-1.5">
                      <Upload className="h-3.5 w-3.5" /> Spreadsheet File
                    </TabsTrigger>
                    <TabsTrigger value="paste" className="text-xs gap-1.5">
                      <ClipboardPaste className="h-3.5 w-3.5" /> Quick Paste
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
            </CardHeader>

            <CardContent className="pt-5 space-y-5">
              {sourceTab === "file" ? (
                <>
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setIsDragging(true);
                    }}
                    onDragLeave={(e) => {
                      e.preventDefault();
                      setIsDragging(false);
                    }}
                    onDrop={handleDrop}
                    className={cn(
                      "border-2 border-dashed rounded-2xl p-8 text-center transition-all flex flex-col items-center justify-center",
                      isDragging
                        ? "border-blue-500 bg-blue-50/70 dark:bg-blue-950/30"
                        : "border-slate-200 dark:border-slate-800 hover:bg-slate-50/60 dark:hover:bg-slate-950/30"
                    )}
                  >
                    <div className="w-12 h-12 rounded-2xl bg-blue-500/10 border border-blue-500/20 text-blue-600 flex items-center justify-center mb-3">
                      {isParsing ? <Loader2 className="h-6 w-6 animate-spin" /> : <Upload className="h-6 w-6" />}
                    </div>

                    <Label
                      htmlFor="lead-spreadsheet-file"
                      className="cursor-pointer inline-flex items-center gap-1.5 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs py-2.5 px-5 rounded-xl shadow-sm transition-all"
                    >
                      Browse Excel / CSV File
                    </Label>
                    <Input
                      id="lead-spreadsheet-file"
                      type="file"
                      accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                      onChange={handleFileInputChange}
                      className="hidden"
                    />
                    <p className="text-xs text-slate-500 font-medium mt-3">
                      {file
                        ? `${file.name} (${rawRows.length.toLocaleString()} rows detected)`
                        : "Drag & drop your .xlsx or .csv file here, or click Browse"}
                    </p>

                    {file && rawRows.length > 0 && (
                      <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                        <Badge className="bg-emerald-50 text-emerald-700 border border-emerald-200">
                          <CheckCircle className="w-3.5 h-3.5 mr-1" />
                          {rawRows.length.toLocaleString()} rows · {csvHeaders.length} columns
                        </Badge>
                        {sheetNames.length > 1 && (
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs text-slate-500">Sheet:</span>
                            <Select
                              value={activeSheet}
                              onValueChange={(sheet) => file && processSelectedFile(file, sheet)}
                            >
                              <SelectTrigger className="h-7 text-xs w-[160px]">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {sheetNames.map((name) => (
                                  <SelectItem key={name} value={name}>
                                    {name}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={downloadTemplateExcel}
                      className="font-semibold text-xs h-10 rounded-xl gap-2"
                    >
                      <Download className="h-4 w-4 text-emerald-600" /> Download Sample Excel (.xlsx)
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={downloadTemplateCSV}
                      className="font-semibold text-xs h-10 rounded-xl gap-2"
                    >
                      <Download className="h-4 w-4 text-blue-600" /> Download Sample CSV (.csv)
                    </Button>
                  </div>
                </>
              ) : (
                <div className="space-y-3">
                  <Label className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                    Paste rows directly from Excel, Google Sheets, or WhatsApp (Name + Phone, tab or comma separated):
                  </Label>
                  <Textarea
                    value={pasteText}
                    onChange={(e) => setPasteText(e.target.value)}
                    placeholder={`Rahul Sharma, 9876543210, 500000\nPriya Nair\t9988776655\t1200000\n9811223344`}
                    rows={8}
                    className="font-mono text-xs"
                  />
                  <p className="text-[11px] text-slate-400">
                    Supports headerless paste (`Name Phone Amount` or just phone numbers) as well as tables copied straight from Excel.
                  </p>
                </div>
              )}
            </CardContent>

            <CardFooter className="flex justify-end border-t border-slate-100 dark:border-slate-800 pt-4 bg-slate-50/40 dark:bg-slate-950/20">
              {sourceTab === "file" ? (
                <Button
                  onClick={goToStep2FromFile}
                  disabled={rawRows.length === 0 || isParsing}
                  className="bg-blue-600 hover:bg-blue-700 font-bold rounded-xl px-6 gap-1.5"
                >
                  Next: Map Columns <ArrowRight className="h-4 w-4" />
                </Button>
              ) : (
                <Button
                  onClick={handleParseQuickPaste}
                  disabled={!pasteText.trim()}
                  className="bg-blue-600 hover:bg-blue-700 font-bold rounded-xl px-6 gap-1.5"
                >
                  Parse &amp; Map Columns <ArrowRight className="h-4 w-4" />
                </Button>
              )}
            </CardFooter>
          </Card>

          {/* Persistent Upload History from upload_logs */}
          <Card className="border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm rounded-2xl overflow-hidden">
            <CardHeader className="pb-3 border-b border-slate-100 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/30">
              <CardTitle className="flex items-center gap-2 text-base font-bold text-slate-800 dark:text-slate-200">
                <History className="h-4 w-4 text-slate-500" /> Recent Upload Activities
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {contextLoading ? (
                <div className="p-6 text-xs text-slate-400 flex items-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin" /> Loading upload history...
                </div>
              ) : recentLogs.length === 0 ? (
                <div className="p-6 text-xs text-slate-400">
                  No imports logged yet for this workspace. Completed uploads will appear here automatically.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="text-[11px] uppercase tracking-wider bg-slate-50/70 dark:bg-slate-950/30">
                        <TableHead>File / Source</TableHead>
                        <TableHead>Uploaded By</TableHead>
                        <TableHead className="text-right">Total</TableHead>
                        <TableHead className="text-right">Added</TableHead>
                        <TableHead className="text-right">Skipped</TableHead>
                        <TableHead className="text-right">Failed</TableHead>
                        <TableHead className="text-right">When</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody className="text-xs">
                      {recentLogs.map((log) => (
                        <TableRow key={log.id}>
                          <TableCell className="font-semibold text-slate-800 dark:text-slate-200 max-w-[220px] truncate">
                            {log.file_name}
                          </TableCell>
                          <TableCell className="text-slate-600 dark:text-slate-400">
                            {log.uploader_name}
                          </TableCell>
                          <TableCell className="text-right tabular-nums">{log.total_records}</TableCell>
                          <TableCell className="text-right font-bold text-emerald-600 tabular-nums">
                            {log.success_count}
                          </TableCell>
                          <TableCell className="text-right text-amber-600 tabular-nums">
                            {log.skipped_count}
                          </TableCell>
                          <TableCell className="text-right text-rose-600 tabular-nums">
                            {log.failed_count}
                          </TableCell>
                          <TableCell className="text-right text-slate-400">
                            {formatRelativeTime(log.created_at)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {/* STEP 2: COLUMN MAPPING */}
      {step === 2 && (
        <Card className="border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm rounded-2xl overflow-hidden">
          <CardHeader className="pb-3 border-b border-slate-100 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/30">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <CardTitle className="text-base font-bold">Map Spreadsheet Columns to CRM Fields</CardTitle>
                <CardDescription className="text-xs mt-0.5">
                  Auto-matched <strong className="text-blue-600">{mappedCount}</strong> fields from{" "}
                  <span className="font-semibold">{fileNameLabel}</span>. Remembered presets are applied automatically.
                </CardDescription>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="text-xs w-fit"
                onClick={() => setShowAllOptionalFields((v) => !v)}
              >
                {showAllOptionalFields ? "Show Fewer Fields" : `Show All ${IMPORT_DB_FIELDS.length} Fields`}
              </Button>
            </div>
          </CardHeader>

          <CardContent className="pt-5">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              {visibleMappingFields.map((field) => {
                const selectedHeader = columnMapping[field.key] || "";
                const sampleVal = selectedHeader && rawRows[0] ? String(rawRows[0][selectedHeader] ?? "") : "";
                return (
                  <div
                    key={field.key}
                    className={cn(
                      "flex items-center justify-between gap-3 p-3 border rounded-xl transition-colors",
                      field.required && !selectedHeader
                        ? "border-rose-300 bg-rose-50/40 dark:border-rose-900"
                        : selectedHeader
                        ? "border-emerald-200/70 bg-emerald-50/20 dark:border-emerald-900/40"
                        : "border-slate-200 dark:border-slate-800"
                    )}
                  >
                    <div className="min-w-0">
                      <span className="font-bold text-slate-800 dark:text-slate-100 text-xs flex items-center gap-1">
                        {field.label}
                        {field.required && <span className="text-rose-500">*</span>}
                      </span>
                      <span className="text-[11px] text-slate-400 block truncate mt-0.5">
                        {sampleVal ? `e.g. "${sampleVal}"` : `Optional · ${field.group}`}
                      </span>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <ArrowRight className="h-3.5 w-3.5 text-slate-300" />
                      <Select
                        value={selectedHeader || "ignore"}
                        onValueChange={(val) =>
                          setColumnMapping((prev) => ({
                            ...prev,
                            [field.key]: val === "ignore" ? "" : val,
                          }))
                        }
                      >
                        <SelectTrigger className="w-[175px] font-semibold text-xs rounded-xl bg-white dark:bg-slate-900">
                          <SelectValue placeholder="Ignore column" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="ignore" className="text-slate-400 italic">
                            Ignore column
                          </SelectItem>
                          {csvHeaders.map((header) => (
                            <SelectItem key={header} value={header}>
                              {header}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                );
              })}
            </div>
          </CardContent>

          <CardFooter className="flex justify-between border-t border-slate-100 dark:border-slate-800 pt-4 bg-slate-50/40 dark:bg-slate-950/20">
            <Button variant="ghost" onClick={() => setStep(1)} className="rounded-xl">
              Back
            </Button>
            <Button
              onClick={goToStep3}
              className="bg-blue-600 hover:bg-blue-700 font-bold rounded-xl px-6 gap-1.5"
            >
              Next: Pre-Flight Review <ArrowRight className="h-4 w-4" />
            </Button>
          </CardFooter>
        </Card>
      )}

      {/* STEP 3: PRE-FLIGHT HEALTH CHECK, INLINE EDIT & RULES */}
      {step === 3 && (
        <div className="space-y-4">
          {/* Pre-Flight Health Banner */}
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            <div className="p-3 rounded-xl border bg-white dark:bg-slate-900">
              <div className="text-lg font-extrabold text-slate-900 dark:text-slate-100">{preflightStats.total}</div>
              <div className="text-[11px] font-medium text-slate-500">Total Rows</div>
            </div>
            <div className="p-3 rounded-xl border border-emerald-200 bg-emerald-50/50 dark:bg-emerald-950/20">
              <div className="text-lg font-extrabold text-emerald-700 dark:text-emerald-400">{preflightStats.validNew}</div>
              <div className="text-[11px] font-medium text-emerald-700/80">Ready New Leads</div>
            </div>
            <div className="p-3 rounded-xl border border-amber-200 bg-amber-50/50 dark:bg-amber-950/20">
              <div className="text-lg font-extrabold text-amber-700 dark:text-amber-400">
                {preflightLoading ? "…" : preflightStats.dbProtected}
              </div>
              <div className="text-[11px] font-medium text-amber-700/80">Protected Active Dup</div>
            </div>
            <div className="p-3 rounded-xl border border-blue-200 bg-blue-50/50 dark:bg-blue-950/20">
              <div className="text-lg font-extrabold text-blue-700 dark:text-blue-400">
                {preflightLoading ? "…" : preflightStats.dbInactive + preflightStats.inFileDup}
              </div>
              <div className="text-[11px] font-medium text-blue-700/80">Other / File Dups</div>
            </div>
            <div className="p-3 rounded-xl border border-rose-200 bg-rose-50/50 dark:bg-rose-950/20">
              <div className="text-lg font-extrabold text-rose-700 dark:text-rose-400">{preflightStats.invalid}</div>
              <div className="text-[11px] font-medium text-rose-700/80">Invalid Phone / Name</div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            {/* Inline Validation Preview */}
            <Card className="lg:col-span-2 border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm rounded-2xl overflow-hidden flex flex-col">
              <CardHeader className="pb-3 border-b border-slate-100 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/30">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <CardTitle className="text-base font-bold">Pre-Flight Data Review</CardTitle>
                    <CardDescription className="text-xs">
                      Any cell fix you type here is saved directly into your import.
                    </CardDescription>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant={reviewFilter === "all" ? "default" : "outline"}
                      size="sm"
                      className="h-7 text-[11px]"
                      onClick={() => setReviewFilter("all")}
                    >
                      All ({mappedRows.length})
                    </Button>
                    <Button
                      type="button"
                      variant={reviewFilter === "issues" ? "default" : "outline"}
                      size="sm"
                      className="h-7 text-[11px]"
                      onClick={() => setReviewFilter("issues")}
                    >
                      Issues &amp; Dups
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 text-[11px] gap-1"
                      onClick={handleNormalizeAllPhones}
                      title="Strip +91, 0, spaces and symbols from phone column"
                    >
                      <Wand2 className="h-3 w-3" /> Clean Phones
                    </Button>
                    {preflightStats.invalid > 0 && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 text-[11px] text-rose-600 gap-1"
                        onClick={handleRemoveInvalidRows}
                      >
                        <Trash2 className="h-3 w-3" /> Drop {preflightStats.invalid} Invalid
                      </Button>
                    )}
                  </div>
                </div>
              </CardHeader>

              <CardContent className="p-0 flex-grow">
                <div className="overflow-x-auto max-h-[500px]">
                  <Table className="border-collapse text-left min-w-[740px]">
                    <TableHeader>
                      <TableRow className="bg-slate-50 dark:bg-slate-950/50 text-[11px] uppercase tracking-wider">
                        <TableHead className="w-12 text-center">#</TableHead>
                        <TableHead className="min-w-[120px]">Check</TableHead>
                        {mappedFieldDefs.map((f) => (
                          <TableHead key={f.key} className="whitespace-nowrap">
                            {f.label}
                          </TableHead>
                        ))}
                      </TableRow>
                    </TableHeader>
                    <TableBody className="text-xs divide-y divide-slate-100 dark:divide-slate-800">
                      {filteredReviewRows.slice(0, 100).map((row) => {
                        const dbMatch = row._cleanPhone ? preflightMatches[row._cleanPhone] : undefined;
                        const missingName = !(row.name || "").trim();
                        return (
                          <TableRow key={row._id} className="hover:bg-slate-50/50 dark:hover:bg-slate-900/40">
                            <TableCell className="text-center text-slate-400 font-mono text-[11px]">
                              {row._rowNum}
                            </TableCell>
                            <TableCell>
                              {missingName || !row._phoneValid ? (
                                <Badge variant="outline" className="bg-rose-50 text-rose-700 border-rose-200 text-[10px]">
                                  {missingName ? "No Name" : "Bad Phone"}
                                </Badge>
                              ) : row._inFileDuplicate ? (
                                <Badge variant="outline" className="bg-amber-50 text-amber-700 border-amber-200 text-[10px]">
                                  File Dup
                                </Badge>
                              ) : dbMatch ? (
                                <Badge
                                  variant="outline"
                                  className={cn(
                                    "text-[10px]",
                                    dbMatch.protected
                                      ? "bg-amber-50 text-amber-700 border-amber-200"
                                      : "bg-blue-50 text-blue-700 border-blue-200"
                                  )}
                                  title={`Existing owner: ${dbMatch.agentName}`}
                                >
                                  {dbMatch.status}
                                </Badge>
                              ) : (
                                <Badge variant="outline" className="bg-emerald-50 text-emerald-700 border-emerald-200 text-[10px]">
                                  Ready
                                </Badge>
                              )}
                            </TableCell>
                            {mappedFieldDefs.map((f) => {
                              const cellBad =
                                (f.key === "phone" && !row._phoneValid) ||
                                (f.key === "name" && !(row.name || "").trim());
                              return (
                                <TableCell key={f.key} className="p-1">
                                  <input
                                    className={cn(
                                      "w-full bg-transparent text-xs px-2 py-1.5 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500/40",
                                      cellBad && "bg-rose-50 text-rose-700 font-semibold ring-1 ring-rose-300"
                                    )}
                                    value={String((row as any)[f.key] ?? "")}
                                    onChange={(e) => handleCellEdit(row._id, f.key, e.target.value)}
                                  />
                                </TableCell>
                              );
                            })}
                          </TableRow>
                        );
                      })}
                      {filteredReviewRows.length === 0 && (
                        <TableRow>
                          <TableCell colSpan={mappedFieldDefs.length + 2} className="h-24 text-center text-slate-400">
                            No rows match this filter.
                          </TableCell>
                        </TableRow>
                      )}
                    </TableBody>
                  </Table>
                </div>
                {filteredReviewRows.length > 100 && (
                  <p className="text-[11px] text-slate-400 text-center py-2 border-t">
                    Showing first 100 of {filteredReviewRows.length.toLocaleString()} rows. All {mappedRows.length.toLocaleString()} rows will be imported.
                  </p>
                )}
              </CardContent>
            </Card>

            {/* Rules & Allocation Sidebar */}
            <Card className="h-fit border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm rounded-2xl overflow-hidden">
              <CardHeader className="pb-3 border-b border-slate-100 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/30">
                <CardTitle className="text-base font-bold">Import &amp; Assignment Rules</CardTitle>
              </CardHeader>

              <CardContent className="space-y-5 pt-5">
                {/* Duplicate Policy */}
                <div className="space-y-1.5">
                  <Label className="text-xs font-bold text-slate-500 uppercase tracking-wider">
                    Duplicate Protection
                  </Label>
                  <Select value={duplicatePolicy} onValueChange={(v) => setDuplicatePolicy(v as DuplicatePolicy)}>
                    <SelectTrigger className="text-xs font-semibold rounded-xl">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="skip_all" className="text-xs font-semibold">
                        Skip all existing numbers (Safest)
                      </SelectItem>
                      <SelectItem value="update_inactive" className="text-xs font-semibold">
                        Smart Update non-active leads only
                      </SelectItem>
                      <SelectItem value="allow_all" className="text-xs font-semibold">
                        Allow all duplicates as new leads
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-[11px] text-slate-400 leading-snug">
                    Active stages (`Interested`, `Docs Pending`, `Follow Up`, **`Login Done`**, `Disbursed`) are always protected from overwrite.
                  </p>
                </div>

                {/* Metadata */}
                <div className="space-y-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                  <div className="space-y-1.5">
                    <Label className="text-xs font-semibold text-slate-600">Default Lead Source</Label>
                    <Select value={globalSource} onValueChange={setGlobalSource}>
                      <SelectTrigger className="text-xs font-semibold rounded-xl">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="website">Website</SelectItem>
                        <SelectItem value="referral">Referral</SelectItem>
                        <SelectItem value="campaign">Campaign</SelectItem>
                        <SelectItem value="cold_call">Cold Call</SelectItem>
                        <SelectItem value="other">Other</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1.5">
                    <Label className="text-xs font-semibold text-slate-600">Tags (comma separated)</Label>
                    <Input
                      value={globalTags}
                      onChange={(e) => setGlobalTags(e.target.value)}
                      placeholder="e.g. Dec Batch, High Salary"
                      className="text-xs rounded-xl"
                    />
                  </div>

                  <div className="flex items-center justify-between text-xs pt-1">
                    <div>
                      <span className="font-semibold text-slate-700 dark:text-slate-200 block">
                        Tag Batch (`{batchTag}`)
                      </span>
                      <span className="text-[10px] text-slate-400">Enables 1-click Undo if needed</span>
                    </div>
                    <Switch checked={useBatchTag} onCheckedChange={setUseBatchTag} />
                  </div>
                </div>

                {/* Allocation Mode */}
                <div className="space-y-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                  <Label className="text-xs font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1.5">
                    <Zap className="h-3.5 w-3.5 text-amber-500" /> Lead Allocation
                  </Label>
                  <Select value={allocationMode} onValueChange={(v) => setAllocationMode(v as AllocationMode)}>
                    <SelectTrigger className="text-xs font-semibold rounded-xl">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="present_lowest_queue">
                        Auto-Assign Present Agents ({presentTelecallers.length} P · Lowest Queue First)
                      </SelectItem>
                      <SelectItem value="present_round_robin">
                        Auto-Assign Present Agents (Random Round-Robin)
                      </SelectItem>
                      <SelectItem value="selected_users">Choose Specific Agents Manually</SelectItem>
                      <SelectItem value="unassigned">Keep Unassigned (Available Pool)</SelectItem>
                    </SelectContent>
                  </Select>

                  {allocationMode === "selected_users" && (
                    <DropdownMenu>
                      <DropdownMenuTrigger className="flex items-center w-full justify-between font-semibold text-xs rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 h-10 px-3">
                        <span className="truncate">
                          {selectedTelecallers.length === 0
                            ? "Select telecallers..."
                            : `${selectedTelecallers.length} agent(s) selected`}
                        </span>
                        <ChevronDown className="h-4 w-4 opacity-50 shrink-0" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent className="w-[290px] max-h-[300px] overflow-y-auto" align="start">
                        <DropdownMenuLabel className="text-xs">
                          Active Telecallers (Attendance &amp; Queue)
                        </DropdownMenuLabel>
                        <DropdownMenuSeparator />
                        {telecallers.map((tc) => {
                          const checked = selectedTelecallers.includes(tc.id);
                          const isPresent =
                            tc.attendanceStatus === "present" || tc.attendanceStatus === "half_day";
                          return (
                            <DropdownMenuCheckboxItem
                              key={tc.id}
                              checked={checked}
                              onCheckedChange={(c) =>
                                setSelectedTelecallers((prev) =>
                                  c ? [...prev, tc.id] : prev.filter((id) => id !== tc.id)
                                )
                              }
                              className="text-xs"
                            >
                              <div className="flex items-center justify-between w-full gap-2">
                                <span className="flex items-center gap-1.5 truncate">
                                  <span
                                    className={cn(
                                      "inline-flex items-center justify-center h-4 w-4 rounded-full text-[9px] font-bold shrink-0",
                                      isPresent
                                        ? "bg-emerald-100 text-emerald-700"
                                        : "bg-rose-100 text-rose-700"
                                    )}
                                  >
                                    {isPresent ? "P" : "A"}
                                  </span>
                                  <span className="truncate">{tc.full_name}</span>
                                </span>
                                <span className="text-[10px] text-slate-400 shrink-0">
                                  {tc.untouchedBacklog} Q
                                </span>
                              </div>
                            </DropdownMenuCheckboxItem>
                          );
                        })}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>

                {/* AI Prioritization */}
                <div className="pt-3 border-t border-slate-100 dark:border-slate-800">
                  <div className="flex items-center justify-between bg-slate-50/70 dark:bg-slate-950/30 p-3 rounded-xl border">
                    <div className="pr-2">
                      <Label className="text-xs font-bold flex items-center gap-1.5">
                        <Sparkles className="h-3.5 w-3.5 text-indigo-500" /> AI Intent Scoring
                      </Label>
                      <p className="text-[10px] text-slate-400 mt-0.5">
                        Auto-sets High/Low priority from Loan Amount, Designation &amp; Notes.
                      </p>
                    </div>
                    <Switch checked={autoPrioritize} onCheckedChange={setAutoPrioritize} />
                  </div>
                </div>
              </CardContent>

              <CardFooter className="flex flex-col gap-2 border-t border-slate-100 dark:border-slate-800 pt-4 bg-slate-50/40 dark:bg-slate-950/20">
                <Button
                  className="w-full bg-blue-600 hover:bg-blue-700 font-bold rounded-xl gap-2"
                  onClick={processUpload}
                  disabled={
                    isUploading ||
                    (allocationMode === "selected_users" && selectedTelecallers.length === 0)
                  }
                >
                  <CheckCircle className="h-4 w-4" />
                  Start Import ({mappedRows.length.toLocaleString()} Rows)
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full rounded-xl"
                  onClick={() => setStep(2)}
                  disabled={isUploading}
                >
                  Back to Mapping
                </Button>
              </CardFooter>
            </Card>
          </div>
        </div>
      )}

      {/* UPLOADING MODAL OVERLAY */}
      {isUploading && (
        <div className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center z-50">
          <Card className="w-[380px] border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl rounded-2xl">
            <CardContent className="p-8 text-center space-y-4">
              <div className="w-12 h-12 rounded-2xl bg-blue-500/10 text-blue-600 flex items-center justify-center mx-auto">
                <Loader2 className="h-6 w-6 animate-spin" />
              </div>
              <div>
                <CardTitle className="text-lg font-bold">Importing Leads...</CardTitle>
                <CardDescription className="text-xs mt-1">
                  Validating, deduplicating, and allocating leads cleanly. Keep this tab open.
                </CardDescription>
              </div>
              <Progress value={progress} className="h-2 rounded-full" />
              <p className="text-xs font-bold text-blue-600">{progress}% completed</p>
            </CardContent>
          </Card>
        </div>
      )}

      {/* STEP 4: RESULTS SUMMARY */}
      {step === 4 && (
        <Card className="max-w-2xl mx-auto text-center border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm rounded-2xl overflow-hidden">
          <CardHeader className="pb-4 pt-7">
            <div className="mx-auto bg-emerald-500/10 border border-emerald-500/20 p-3 rounded-2xl w-fit mb-3 text-emerald-600">
              <CheckCircle className="h-7 w-7" />
            </div>
            <CardTitle className="text-2xl font-extrabold">
              {batchUndone ? "Import Batch Rolled Back" : "Lead Import Completed"}
            </CardTitle>
            <CardDescription className="text-xs">
              {fileNameLabel} {useBatchTag ? `· Tag: ${batchTag}` : ""}
            </CardDescription>
          </CardHeader>

          <CardContent className="space-y-5 px-6">
            <div className="grid grid-cols-3 gap-3">
              <div className="bg-slate-50 dark:bg-slate-950/30 p-4 rounded-xl border">
                <div className="text-2xl font-extrabold">{uploadStats.total}</div>
                <div className="text-[10px] uppercase font-bold text-slate-400 mt-1">Total Rows</div>
              </div>
              <div className="bg-emerald-50/60 dark:bg-emerald-950/20 p-4 rounded-xl border border-emerald-200/70">
                <div className="text-2xl font-extrabold text-emerald-600">{uploadStats.success}</div>
                <div className="text-[10px] uppercase font-bold text-emerald-700 mt-1">
                  Added{uploadStats.updated > 0 ? ` (${uploadStats.updated} updated)` : ""}
                </div>
              </div>
              <div
                onClick={() => {
                  if (uploadStats.skipped > 0) setShowSkippedDialog(true);
                }}
                className={cn(
                  "bg-amber-50/60 dark:bg-amber-950/20 p-4 rounded-xl border border-amber-200/70",
                  uploadStats.skipped > 0 && "cursor-pointer hover:bg-amber-100/60 transition-colors"
                )}
              >
                <div className="text-2xl font-extrabold text-amber-600">{uploadStats.skipped}</div>
                <div className="text-[10px] uppercase font-bold text-amber-700 mt-1">
                  Skipped Dups {uploadStats.skipped > 0 ? "↗" : ""}
                </div>
              </div>
            </div>

            {autoPrioritize && uploadStats.success > 0 && (
              <div className="p-4 rounded-xl border bg-slate-50/60 dark:bg-slate-950/20 text-left space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-indigo-700 dark:text-indigo-300 flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5" /> AI Priority Breakdown
                </h3>
                <div className="grid grid-cols-3 gap-3 text-center">
                  <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border">
                    <div className="text-base font-extrabold text-rose-600">{highPriorityCount}</div>
                    <div className="text-[10px] text-slate-400 uppercase font-bold">High</div>
                  </div>
                  <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border">
                    <div className="text-base font-extrabold text-blue-600">{mediumPriorityCount}</div>
                    <div className="text-[10px] text-slate-400 uppercase font-bold">Medium</div>
                  </div>
                  <div className="bg-white dark:bg-slate-900 p-2.5 rounded-lg border">
                    <div className="text-base font-extrabold text-slate-600">{lowPriorityCount}</div>
                    <div className="text-[10px] text-slate-400 uppercase font-bold">Low</div>
                  </div>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-center gap-2.5">
              {Object.keys(assignmentSummary).length > 0 && (
                <Dialog open={showSummaryDialog} onOpenChange={setShowSummaryDialog}>
                  <DialogTrigger asChild>
                    <Button variant="outline" size="sm" className="gap-1.5 rounded-xl text-xs font-bold">
                      <PieChart className="h-3.5 w-3.5 text-blue-600" />
                      Allocation Breakdown
                    </Button>
                  </DialogTrigger>
                  <DialogContent className="max-w-md rounded-2xl">
                    <DialogHeader className="flex flex-row items-center justify-between pr-6 border-b pb-3">
                      <div className="text-left">
                        <DialogTitle className="text-base font-bold">Roster Distribution Report</DialogTitle>
                        <DialogDescription className="text-xs">Leads assigned per telecaller.</DialogDescription>
                      </div>
                      <Button size="sm" variant="secondary" onClick={handleShareReport} className="gap-1.5 text-xs">
                        <Share2 className="h-3.5 w-3.5" /> Share PNG
                      </Button>
                    </DialogHeader>
                    <div className="max-h-[300px] overflow-y-auto divide-y">
                      {Object.entries(assignmentSummary).map(([id, cnt]) => {
                        const agent = telecallers.find((t) => t.id === id);
                        return (
                          <div key={id} className="flex items-center justify-between py-2.5 text-xs">
                            <span className="font-semibold">{agent?.full_name || "Agent"}</span>
                            <Badge variant="secondary">{cnt} leads</Badge>
                          </div>
                        );
                      })}
                    </div>
                  </DialogContent>
                </Dialog>
              )}

              {uploadStats.skipped > 0 && (
                <Dialog open={showSkippedDialog} onOpenChange={setShowSkippedDialog}>
                  <DialogTrigger asChild>
                    <Button variant="outline" size="sm" className="gap-1.5 rounded-xl text-xs font-bold text-amber-700">
                      <AlertCircle className="h-3.5 w-3.5" />
                      Skipped Duplicates ({uploadStats.skipped})
                    </Button>
                  </DialogTrigger>
                  <DialogContent className="max-w-xl max-h-[85vh] flex flex-col rounded-2xl">
                    <DialogHeader className="flex flex-row items-center justify-between pr-6 border-b pb-3">
                      <div className="text-left">
                        <DialogTitle className="text-base font-bold">Skipped Duplicate Numbers</DialogTitle>
                        <DialogDescription className="text-xs">
                          Already present in your workspace or duplicated inside the file.
                        </DialogDescription>
                      </div>
                      <Button size="sm" variant="outline" onClick={downloadSkippedCSV} className="gap-1.5 text-xs">
                        <Download className="h-3.5 w-3.5" /> Export CSV
                      </Button>
                    </DialogHeader>
                    <div className="relative my-2">
                      <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                      <Input
                        placeholder="Search skipped phone, name, or agent..."
                        value={skippedSearchQuery}
                        onChange={(e) => setSkippedSearchQuery(e.target.value)}
                        className="pl-9 h-9 text-xs"
                      />
                    </div>
                    <div className="overflow-y-auto max-h-[360px] divide-y">
                      {skippedRows
                        .filter((r) => {
                          if (!skippedSearchQuery) return true;
                          const q = skippedSearchQuery.toLowerCase();
                          return (
                            r.phone.toLowerCase().includes(q) ||
                            r.name.toLowerCase().includes(q) ||
                            r.reason.toLowerCase().includes(q) ||
                            r.agent.toLowerCase().includes(q)
                          );
                        })
                        .map((r, i) => (
                          <div key={i} className="flex items-center justify-between py-2.5 text-left text-xs">
                            <div>
                              <div className="font-mono font-bold flex items-center gap-1.5">
                                <Phone className="h-3 w-3 text-slate-400" />
                                {r.phone}
                              </div>
                              <div className="text-slate-500">
                                Row #{r.rowNum} · {r.name} · Owner: {r.agent}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <Badge variant="outline" className="text-[10px]">
                                {r.reason}
                              </Badge>
                              <Button
                                size="icon"
                                variant="ghost"
                                className="h-7 w-7"
                                onClick={() => handleCopyPhone(r.phone)}
                              >
                                {copiedPhone === r.phone ? (
                                  <Check className="h-3.5 w-3.5 text-emerald-600" />
                                ) : (
                                  <Copy className="h-3.5 w-3.5" />
                                )}
                              </Button>
                            </div>
                          </div>
                        ))}
                    </div>
                  </DialogContent>
                </Dialog>
              )}

              {useBatchTag && uploadStats.success > 0 && !batchUndone && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleUndoBatch}
                  disabled={isUndoing}
                  className="gap-1.5 rounded-xl text-xs font-bold text-rose-600 border-rose-200 hover:bg-rose-50"
                >
                  {isUndoing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
                  Undo This Batch
                </Button>
              )}
            </div>

            {uploadStats.failed > 0 && (
              <div className="bg-rose-50 border border-rose-200 rounded-xl p-3.5 flex items-center justify-between text-left">
                <div className="flex items-center gap-2.5 text-rose-700 text-xs">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span>
                    <strong>{uploadStats.failed} row(s)</strong> failed validation. Download error log to review.
                  </span>
                </div>
                <Button size="sm" variant="outline" onClick={downloadErrorCSV} className="text-xs gap-1">
                  <Download className="h-3.5 w-3.5" /> Error Log
                </Button>
              </div>
            )}
          </CardContent>

          <CardFooter className="flex justify-center gap-3 border-t pt-4 bg-slate-50/40 dark:bg-slate-950/20">
            <Button variant="outline" onClick={resetWizard} className="rounded-xl text-xs font-bold">
              Upload Another File
            </Button>
            <Button
              onClick={() => router.push("/admin/leads")}
              className="bg-blue-600 hover:bg-blue-700 rounded-xl text-xs font-bold"
            >
              View All Leads
            </Button>
          </CardFooter>
        </Card>
      )}
    </div>
  );
}
