import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  appendResearchLog,
  buildMultiRunResearchBundle,
  buildResearchLogEntry,
} from "../../services/researchLogService";
import {
  checkResearchServerHealth,
  solveSmartSchedule,
} from "../../services/smartScheduleService";

const BUDGET_OPTIONS = [10, 30, 120, 300];
const REPEAT_OPTIONS = [1, 3, 5, 10];
const VARIANT_OPTIONS = [
  { id: "manual_baseline", label: "1. Manual Scheduling (nếu có lịch đối chứng)" },
  { id: "greedy_only", label: "2. Greedy Algorithm" },
  { id: "cpsat_no_warmstart", label: "3. CP-SAT (không Greedy Warm-start)" },
  { id: "cpsat_warmstart", label: "4. CP-SAT (có Greedy Warm-start)" },
  { id: "hybrid_full", label: "5. Hybrid đầy đủ (Warm-start + Best Selector)" },
];
const STRATEGY_OPTIONS = [
  { id: "balanced_time", label: "Cân bằng thời gian" },
  { id: "earliest_finish", label: "Kết thúc sớm nhất" },
  { id: "organization_priority", label: "Ưu tiên công tác tổ chức" },
];

export default function ResearchBenchmarkModal({
  isOpen,
  onClose,
  tournamentId,
  tournamentName,
  categories,
  existingSchedule,
  tournamentDays,
  matCount,
  sessionConfig,
  daySessionConfigs,
  matOperatingWindows,
  customEvents,
  scheduleConfig,
  durations,
  categoryDurationOverrides,
  categoryDaySessionRules,
  minRestMinutes,
  transitionMinutes,
  karateOrderMode,
  kataMode,
  intraAgeMode,
  absoluteLast,
  strictTargetEndTime,
  perMatRules,
  keepPinned,
  skipEmptyCategories,
  analysis,
  datasetFingerprint,
}) {
  const [serverUrl, setServerUrl] = useState("http://127.0.0.1:4000");
  const [budgets, setBudgets] = useState([10, 30]);
  const [repeats, setRepeats] = useState(1);
  const [seedsInput, setSeedsInput] = useState("42, 123, 456, 789, 2026");
  const [variants, setVariants] = useState(["greedy_only", "cpsat_no_warmstart", "cpsat_warmstart", "hybrid_full"]);
  const [strategies, setStrategies] = useState(["balanced_time", "earliest_finish", "organization_priority"]);

  const [queue, setQueue] = useState([]);
  const [completedLogs, setCompletedLogs] = useState([]);
  const [nextIndex, setNextIndex] = useState(0);
  const [status, setStatus] = useState("idle"); // "idle" | "running" | "paused" | "done" | "cancelled"
  const [currentLabel, setCurrentLabel] = useState("");
  const [batchId, setBatchId] = useState("");
  const [healthState, setHealthState] = useState(null);
  const [checkingHealth, setCheckingHealth] = useState(false);
  const [expandedErrorRunId, setExpandedErrorRunId] = useState(null);
  const [autoPauseNotice, setAutoPauseNotice] = useState("");
  const [diagnosticErrors, setDiagnosticErrors] = useState([]);

  const pauseRequestedRef = useRef(false);
  const cancelRequestedRef = useRef(false);
  const abortControllerRef = useRef(null);
  const snapshotRef = useRef(null);
  const lastInfraErrorRef = useRef({ key: null, count: 0 });

  const parsedSeeds = useMemo(() => {
    const arr = seedsInput
      .split(/[\s,;]+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 0);
    return arr.length > 0 ? arr : [42];
  }, [seedsInput]);

  const isProdVps = /api\.k-sport\.net/i.test(serverUrl);

  const toggleItem = (list, setList, val) => {
    setList((prev) => {
      if (prev.includes(val)) return prev.length > 1 ? prev.filter((x) => x !== val) : prev;
      return [...prev, val];
    });
  };

  const buildQueue = () => {
    const items = [];
    for (const variant of variants) {
      if (variant === "manual_baseline" || variant === "greedy_only") {
        items.push({ variant, budget: budgets[0] || 10, repeat: 1, seed: parsedSeeds[0] });
        continue;
      }
      for (const budget of budgets) {
        for (let r = 1; r <= repeats; r += 1) {
          const seed = parsedSeeds[(r - 1) % parsedSeeds.length];
          items.push({ variant, budget, repeat: r, seed });
        }
      }
    }
    return items;
  };

  const runFromIndex = async (startIdx, qItems, bId) => {
    const snap = snapshotRef.current;
    if (!snap) return;
    pauseRequestedRef.current = false;
    cancelRequestedRef.current = false;
    setStatus("running");

    for (let idx = startIdx; idx < qItems.length; idx += 1) {
      if (cancelRequestedRef.current) {
        setStatus("cancelled");
        setNextIndex(idx);
        return;
      }
      if (pauseRequestedRef.current) {
        setStatus("paused");
        setNextIndex(idx);
        return;
      }

      const item = qItems[idx];
      setCurrentLabel(`${item.variant} · ${item.budget}s · Lần ${item.repeat} · Seed ${item.seed}`);
      const startedAt = new Date().toISOString();
      const runId = `${bId}_${idx + 1}`;
      const ctrl = new AbortController();
      abortControllerRef.current = ctrl;

      let outcome = "error";
      let errMsg = null;
      let solveRes = null;

      try {
        if (item.variant === "manual_baseline") {
          solveRes = await solveSmartSchedule({
            ...snap.solverArgs,
            algorithmVariant: "greedy_only",
            maxTimeSeconds: 5,
            randomSeed: item.seed,
            researchMode: true,
            serverUrlOverride: snap.serverUrl,
            signal: ctrl.signal,
          });
          outcome = solveRes?.manualBaseline?.validation ? "success" : "infeasible_or_empty";
        } else {
          solveRes = await solveSmartSchedule({
            ...snap.solverArgs,
            algorithmVariant: item.variant,
            maxTimeSeconds: item.budget,
            randomSeed: item.seed,
            requireCpSat: item.variant !== "greedy_only",
            researchMode: true,
            serverUrlOverride: snap.serverUrl,
            signal: ctrl.signal,
          });
          outcome = solveRes?.success && (solveRes.plans || []).length > 0
            ? "success"
            : solveRes?.solverStatus === "UNKNOWN"
              ? "timeout"
              : "infeasible_or_empty";
          lastInfraErrorRef.current = { key: null, count: 0 };
          if (outcome !== "success") {
            errMsg = solveRes?.message || `Status: ${solveRes?.solverStatus}`;
            setDiagnosticErrors((prev) => [
              ...prev,
              {
                runId,
                variant: item.variant,
                budgetSeconds: item.budget,
                randomSeed: item.seed,
                timestamp: new Date().toISOString(),
                errorType: solveRes?.errorCode || (outcome === "timeout" ? "TIMEOUT" : "SOLVER_ERROR"),
                httpStatus: 200,
                errorCode: solveRes?.errorCode || solveRes?.solverStatus || null,
                endpoint: `${snap.serverUrl}/api/smart-schedule/solve`,
                message: errMsg,
              },
            ]);
          }
        }
      } catch (err) {
        if (err?.name === "AbortError" || cancelRequestedRef.current) {
          outcome = "cancelled";
          errMsg = "Bị hủy giữa chừng";
        } else {
          outcome = err?.errorType === "TIMEOUT" ? "timeout" : "error";
          errMsg = err?.message || "Lỗi kết nối máy chủ nghiên cứu";
          const diagItem = {
            runId,
            variant: item.variant,
            budgetSeconds: item.budget,
            randomSeed: item.seed,
            timestamp: new Date().toISOString(),
            errorType: err?.errorType || "SOLVER_ERROR",
            httpStatus: err?.httpStatus ?? null,
            errorCode: err?.errorCode || null,
            endpoint: err?.endpoint || `${snap.serverUrl}/api/smart-schedule/solve`,
            message: errMsg,
          };
          setDiagnosticErrors((prev) => [...prev, diagItem]);

          const isInfra = ["CONNECTION_REFUSED", "CORS_OR_NETWORK", "AUTH_FAILED", "PYTHON_PROCESS_ERROR"].includes(diagItem.errorType);
          const infraKey = `${diagItem.errorType}:${diagItem.httpStatus || ""}:${diagItem.errorCode || ""}`;
          if (isInfra) {
            if (lastInfraErrorRef.current.key === infraKey) {
              lastInfraErrorRef.current.count += 1;
            } else {
              lastInfraErrorRef.current = { key: infraKey, count: 1 };
            }
          } else {
            lastInfraErrorRef.current = { key: null, count: 0 };
          }
        }
      } finally {
        abortControllerRef.current = null;
      }

      const finishedAt = new Date().toISOString();
      const entry = buildResearchLogEntry({
        runId,
        batchMeta: {
          batchId: bId,
          algorithmVariant: item.variant,
          budgetSeconds: item.budget,
          repeatIndex: item.repeat,
          randomSeed: item.seed,
          queueIndex: idx + 1,
          queueTotal: qItems.length,
        },
        outcome,
        errorMessage: errMsg,
        startedAt,
        finishedAt,
        tournamentId: snap.tournamentId,
        tournamentName: snap.tournamentName,
        categories: snap.categories,
        existingSchedule: snap.existingSchedule,
        tournamentDays: snap.tournamentDays,
        matCount: snap.matCount,
        sessionConfig: snap.sessionConfig,
        daySessionConfigs: snap.daySessionConfigs,
        matOperatingWindows: snap.matOperatingWindows,
        customEvents: snap.customEvents,
        scheduleConfig: snap.scheduleConfig,
        durations: snap.durations,
        categoryDurationOverrides: snap.categoryDurationOverrides,
        categoryDaySessionRules: snap.categoryDaySessionRules,
        minRestMinutes: snap.minRestMinutes,
        transitionMinutes: snap.transitionMinutes,
        karateOrderMode: snap.karateOrderMode,
        kataMode: snap.kataMode,
        intraAgeMode: snap.intraAgeMode,
        absoluteLast: snap.absoluteLast,
        strictTargetEndTime: snap.strictTargetEndTime,
        perMatRules: snap.perMatRules,
        selectedStrategies: snap.strategies,
        maxTimeSeconds: item.budget,
        keepPinned: snap.keepPinned,
        skipEmptyCategories: snap.skipEmptyCategories,
        analysis: snap.analysis,
        datasetFingerprint: snap.datasetFingerprint,
        solveResponse: solveRes,
      });

      appendResearchLog(entry);
      setCompletedLogs((prev) => [...prev, entry]);
      setNextIndex(idx + 1);

      if (cancelRequestedRef.current) {
        setStatus("cancelled");
        return;
      }
      if (lastInfraErrorRef.current.count >= 2 && idx + 1 < qItems.length) {
        setAutoPauseNotice(
          `Batch đã tự động tạm dừng sau 2 lượt liên tiếp gặp lỗi hạ tầng (${lastInfraErrorRef.current.key}). Hãy kiểm tra máy chủ rồi bấm Tiếp tục.`
        );
        setStatus("paused");
        return;
      }
      if (pauseRequestedRef.current && idx + 1 < qItems.length) {
        setStatus("paused");
        return;
      }
    }

    setStatus("done");
    setCurrentLabel("");
  };

  const handleCheckServerHealth = async () => {
    setCheckingHealth(true);
    setAutoPauseNotice("");
    try {
      const res = await checkResearchServerHealth(serverUrl);
      const checked = {
        ...res,
        serverUrl: String(serverUrl || "").trim().replace(/\/+$/, ""),
        checkedAt: new Date().toISOString(),
      };
      setHealthState(checked);
      return checked;
    } finally {
      setCheckingHealth(false);
    }
  };

  const handleStartBatch = async () => {
    const normalizedUrl = String(serverUrl || "").trim().replace(/\/+$/, "");
    let currentHealth = healthState;
    if (!currentHealth || currentHealth.serverUrl !== normalizedUrl || !currentHealth.ok) {
      currentHealth = await handleCheckServerHealth();
      if (!currentHealth?.ok) {
        return;
      }
    }
    setAutoPauseNotice("");
    setDiagnosticErrors([]);
    lastInfraErrorRef.current = { key: null, count: 0 };
    const q = buildQueue();
    const bId = `BATCH_${Date.now().toString(36).toUpperCase()}`;
    snapshotRef.current = {
      serverUrl,
      tournamentId: tournamentId || datasetFingerprint.slice(0, 12),
      tournamentName: tournamentName || "Giải đấu K-SPORT",
      categories,
      existingSchedule,
      tournamentDays,
      matCount,
      sessionConfig,
      daySessionConfigs,
      matOperatingWindows,
      customEvents,
      scheduleConfig,
      durations,
      categoryDurationOverrides,
      categoryDaySessionRules,
      minRestMinutes,
      transitionMinutes,
      karateOrderMode,
      kataMode,
      intraAgeMode,
      absoluteLast,
      strictTargetEndTime,
      perMatRules,
      strategies,
      keepPinned,
      skipEmptyCategories,
      analysis,
      datasetFingerprint,
      solverArgs: {
        categories,
        existingSchedule,
        tournamentDays,
        matCount,
        sessionConfig,
        daySessionConfigs,
        customEvents,
        scheduleConfig,
        durations,
        categoryDurationOverrides,
        categoryDaySessionRules,
        minRestMinutes,
        transitionMinutes,
        keepPinned,
        karateOrderMode,
        kataMode,
        intraAgeMode,
        absoluteLast,
        strictTargetEndTime,
        perMatRules,
        matOperatingWindows,
        skipEmptyCategories,
        multiPlan: true,
        selectedStrategies: strategies,
        previewOnly: false,
      },
    };
    setBatchId(bId);
    setQueue(q);
    setCompletedLogs([]);
    setNextIndex(0);
    void runFromIndex(0, q, bId);
  };

  const handleExportBatchJson = () => {
    const bundle = buildMultiRunResearchBundle({
      logs: completedLogs,
      label: `research_batch_${batchId}`,
    });
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `KSPORT_ResearchBatch_${tournamentId || "STUDY"}_${batchId}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleExportDiagnosticsJson = () => {
    const payload = {
      schemaVersion: "ksport-research-diagnostic-v1",
      exportedAt: new Date().toISOString(),
      serverUrl: String(serverUrl || "").trim(),
      preflightHealth: healthState || null,
      batchSummary: {
        batchId: batchId || null,
        totalQueued: queue.length,
        completedCount: completedLogs.length,
        errorCount: diagnosticErrors.length,
      },
      errors: diagnosticErrors,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `KSPORT_Research_Diagnostics_${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  if (!isOpen) return null;

  const previewTotal = buildQueue().length;

  return createPortal(
    <div role="dialog" aria-modal="true" style={{ position: "fixed", inset: 0, zIndex: 10047, background: "rgba(15, 23, 42, 0.6)", display: "flex", alignItems: "center", justifyContent: "center", padding: "16px" }}>
      <div style={{ width: "860px", maxWidth: "100%", maxHeight: "88vh", background: "#fff", borderRadius: "14px", padding: "18px", display: "flex", flexDirection: "column", gap: "10px", boxShadow: "0 20px 50px rgba(15,23,42,0.35)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid #e2e8f0", paddingBottom: "10px" }}>
          <strong style={{ fontSize: "15px", color: "#0f172a" }}>🔬 Research Benchmark Mode (Ablation & Multi-Seed Study)</strong>
          <button type="button" className="btn btn-secondary btn-sm" disabled={status === "running"} onClick={onClose}>Đóng</button>
        </div>

        <div style={{ overflowY: "auto", flex: 1, display: "flex", flexDirection: "column", gap: "10px", fontSize: "12px" }}>
          <div style={{ padding: "8px 10px", borderRadius: "8px", background: "#f0fdf4", border: "1px solid #bbf7d0", color: "#166534", fontSize: "11.5px" }}>
            🛡️ <strong>An toàn dữ liệu:</strong> Tất cả lượt chạy dùng chung 1 snapshot cố định (Fingerprint: <code>{datasetFingerprint.slice(0, 12)}</code>), không ghi đè lịch thi đấu thật, tự động lưu Research Log JSON kể cả lượt lỗi/timeout.
          </div>

          {/* Local / Research Server URL & Pre-flight Health Check */}
          <div style={{ padding: "8px 10px", borderRadius: "8px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ display: "flex", gap: "8px", alignItems: "flex-end", flexWrap: "wrap" }}>
              <label style={{ fontWeight: 700, display: "flex", flexDirection: "column", gap: "4px", flex: 1, minWidth: "260px" }}>
                🖥️ Địa chỉ máy chủ nghiên cứu / local (tránh làm quá tải VPS production):
                <input
                  type="text"
                  className="input"
                  value={serverUrl}
                  disabled={status === "running"}
                  onChange={(e) => {
                    setServerUrl(e.target.value);
                    setHealthState(null);
                  }}
                />
              </label>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={status === "running" || checkingHealth || isProdVps}
                onClick={() => { void handleCheckServerHealth(); }}
              >
                {checkingHealth ? "⏳ Đang kiểm tra..." : "🔍 Kiểm tra kết nối máy chủ"}
              </button>
            </div>
            {isProdVps && (
              <div style={{ color: "#b91c1c", fontWeight: 700, marginTop: "4px", fontSize: "11px" }}>
                🚫 Không chạy batch hàng loạt trực tiếp lên VPS production (api.k-sport.net). Hãy dùng máy chủ local (ví dụ <code>http://127.0.0.1:4000</code>).
              </div>
            )}
            {healthState && (
              <div
                style={{
                  marginTop: "6px",
                  padding: "6px 8px",
                  borderRadius: "6px",
                  fontSize: "11px",
                  background: healthState.ok ? "#f0fdf4" : "#fef2f2",
                  border: `1px solid ${healthState.ok ? "#bbf7d0" : "#fecaca"}`,
                  color: healthState.ok ? "#166534" : "#991b1b",
                }}
              >
                <div style={{ fontWeight: 700 }}>
                  {healthState.ok ? "✅ Máy chủ nghiên cứu sẵn sàng" : `❌ Kiểm tra kết nối thất bại (${healthState.errorType || "ERROR"})`}
                  {healthState.elapsedMs != null ? ` · ${healthState.elapsedMs}ms` : ""}
                  {healthState.httpStatus != null ? ` · HTTP ${healthState.httpStatus}` : ""}
                </div>
                <div>{healthState.message}</div>
                <div style={{ marginTop: "2px", color: "#475569" }}>
                  Python: {healthState.pythonAvailable ? `✅ ${healthState.pythonVersion || "OK"}` : "❌ Không khả dụng"} ·
                  OR-Tools: {healthState.ortoolsAvailable ? `✅ ${healthState.ortoolsVersion || "OK"}` : "❌ Không khả dụng"} ·
                  Schema: {healthState.schemaVersion || "—"} ·
                  Variants: {(healthState.supportedVariants || []).join(", ") || "—"}
                </div>
              </div>
            )}
          </div>

          {/* Budgets, Repeats, Seeds */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "8px" }}>
            <div style={{ padding: "8px 10px", borderRadius: "8px", border: "1px solid #cbd5e1" }}>
              <div style={{ fontWeight: 700, marginBottom: "6px" }}>⏱️ Ngân sách thời gian (chọn nhiều):</div>
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                {BUDGET_OPTIONS.map((b) => (
                  <label key={b} style={{ display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" }}>
                    <input type="checkbox" disabled={status === "running"} checked={budgets.includes(b)} onChange={() => toggleItem(budgets, setBudgets, b)} />
                    {b}s
                  </label>
                ))}
              </div>
            </div>
            <div style={{ padding: "8px 10px", borderRadius: "8px", border: "1px solid #cbd5e1" }}>
              <div style={{ fontWeight: 700, marginBottom: "6px" }}>🔁 Số lần lặp & Random Seeds:</div>
              <div style={{ display: "flex", gap: "6px", alignItems: "center", marginBottom: "6px" }}>
                <span>Lặp:</span>
                {REPEAT_OPTIONS.map((r) => (
                  <button key={r} type="button" disabled={status === "running"} className={`btn btn-sm ${repeats === r ? "btn-primary" : "btn-secondary"}`} style={{ padding: "2px 8px", fontSize: "11px" }} onClick={() => setRepeats(r)}>{r}x</button>
                ))}
              </div>
              <input type="text" className="input" style={{ fontSize: "11px" }} disabled={status === "running"} value={seedsInput} onChange={(e) => setSeedsInput(e.target.value)} placeholder="42, 123, 456, 789, 2026" />
            </div>
          </div>

          {/* Algorithm Variants & Strategies */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "8px" }}>
            <div style={{ padding: "8px 10px", borderRadius: "8px", border: "1px solid #cbd5e1" }}>
              <div style={{ fontWeight: 700, marginBottom: "6px" }}>🧬 Biến thể thuật toán (Ablation Study):</div>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                {VARIANT_OPTIONS.map((v) => (
                  <label key={v.id} style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer", fontSize: "11.5px" }}>
                    <input type="checkbox" disabled={status === "running"} checked={variants.includes(v.id)} onChange={() => toggleItem(variants, setVariants, v.id)} />
                    {v.label}
                  </label>
                ))}
              </div>
            </div>
            <div style={{ padding: "8px 10px", borderRadius: "8px", border: "1px solid #cbd5e1" }}>
              <div style={{ fontWeight: 700, marginBottom: "6px" }}>🎯 Chiến lược tối ưu:</div>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                {STRATEGY_OPTIONS.map((s) => (
                  <label key={s.id} style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer", fontSize: "11.5px" }}>
                    <input type="checkbox" disabled={status === "running"} checked={strategies.includes(s.id)} onChange={() => toggleItem(strategies, setStrategies, s.id)} />
                    {s.label}
                  </label>
                ))}
              </div>
            </div>
          </div>

          {/* Progress & Live Results */}
          {queue.length > 0 && (
            <div style={{ padding: "10px", borderRadius: "8px", background: "#f8fafc", border: "1px solid #cbd5e1" }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, marginBottom: "4px" }}>
                <span>Tiến độ: {completedLogs.length} / {queue.length} lượt ({status})</span>
                <span>{currentLabel}</span>
              </div>
              <div style={{ width: "100%", height: "8px", background: "#e2e8f0", borderRadius: "999px", overflow: "hidden", marginBottom: "8px" }}>
                <div style={{ width: `${Math.round((completedLogs.length / queue.length) * 100)}%`, height: "100%", background: "#2563eb", transition: "width 0.2s ease" }} />
              </div>
              {autoPauseNotice && (
                <div style={{ marginBottom: "8px", padding: "6px 8px", borderRadius: "6px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: "11px", fontWeight: 600 }}>
                  ⚠️ {autoPauseNotice}
                </div>
              )}
              <div style={{ maxHeight: "190px", overflowY: "auto", fontSize: "11px" }}>
                {completedLogs.map((l) => {
                  const diag = diagnosticErrors.find((d) => d.runId === l.runId);
                  const isExpanded = expandedErrorRunId === l.runId;
                  return (
                    <div key={l.runId} style={{ padding: "4px 0", borderBottom: "1px dashed #cbd5e1" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", alignItems: "center" }}>
                        <span><code>{l.batchMeta?.algorithmVariant}</code> · {l.batchMeta?.budgetSeconds}s · Seed {l.batchMeta?.randomSeed}</span>
                        <span style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                          <span style={{ color: l.outcome === "success" ? "#15803d" : "#b91c1c", fontWeight: 700 }}>
                            {l.outcome}{diag?.errorType ? ` [${diag.errorType}${diag.httpStatus ? ` · HTTP ${diag.httpStatus}` : ""}]` : ""} ({l.timestamps?.totalRuntimeMs ?? "—"}ms)
                          </span>
                          {l.outcome !== "success" && l.errorMessage && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              style={{ padding: "1px 6px", fontSize: "10px" }}
                              onClick={() => setExpandedErrorRunId(isExpanded ? null : l.runId)}
                            >
                              {isExpanded ? "Ẩn" : "Chi tiết"}
                            </button>
                          )}
                        </span>
                      </div>
                      {isExpanded && l.errorMessage && (
                        <div style={{ marginTop: "4px", padding: "6px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "10.5px" }}>
                          <div><strong>Nguyên nhân:</strong> {l.errorMessage}</div>
                          {diag && (
                            <div style={{ color: "#7f1d1d", marginTop: "2px" }}>
                              Endpoint: <code>{diag.endpoint}</code> · ErrorCode: <code>{diag.errorCode || "—"}</code> · HTTP: <code>{diag.httpStatus ?? "—"}</code>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Footer Controls */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", borderTop: "1px solid #e2e8f0", paddingTop: "10px" }}>
          <span style={{ fontSize: "11.5px", color: "#475569", fontWeight: 600 }}>
            Tổng số lượt dự kiến: <strong>{previewTotal}</strong>
          </span>
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            {status !== "running" && status !== "paused" && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={isProdVps || previewTotal === 0 || checkingHealth || (healthState && !healthState.ok)}
                onClick={() => { void handleStartBatch(); }}
              >
                ▶️ Bắt đầu Benchmark ({previewTotal} lượt)
              </button>
            )}
            {status === "running" && (
              <>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => { pauseRequestedRef.current = true; }}>
                  ⏸️ Tạm dừng sau lượt này
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ background: "#dc2626", color: "#fff", border: "none" }}
                  onClick={() => {
                    cancelRequestedRef.current = true;
                    abortControllerRef.current?.abort();
                  }}
                >
                  ❌ Hủy Batch
                </button>
              </>
            )}
            {status === "paused" && (
              <button type="button" className="btn btn-primary btn-sm" onClick={() => { void runFromIndex(nextIndex, queue, batchId); }}>
                ▶️ Tiếp tục ({queue.length - nextIndex} lượt còn lại)
              </button>
            )}
            {completedLogs.length > 0 && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={handleExportBatchJson}>
                📦 Xuất JSON Batch ({completedLogs.length} lượt)
              </button>
            )}
            {(diagnosticErrors.length > 0 || (healthState && !healthState.ok)) && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={handleExportDiagnosticsJson}>
                🩺 Xuất log chẩn đoán JSON
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

