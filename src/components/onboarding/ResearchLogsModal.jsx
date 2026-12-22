import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  buildMultiRunResearchBundle,
  clearResearchLogs,
  deleteResearchLog,
  filterResearchLogs,
  formatResearchLogFilename,
  loadResearchLogs,
} from "../../services/researchLogService";

function downloadJsonFile(filename, dataObj) {
  const blob = new Blob([JSON.stringify(dataObj, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function ResearchLogsModal({ isOpen, onClose, currentTournamentId = "" }) {
  const [logs, setLogs] = useState(() => loadResearchLogs());
  const [filterTid, setFilterTid] = useState("");
  const [filterDate, setFilterDate] = useState("");
  const [filterStrategy, setFilterStrategy] = useState("");
  const [minRuntime, setMinRuntime] = useState("");
  const [maxRuntime, setMaxRuntime] = useState("");
  const [selectedRunId, setSelectedRunId] = useState("");

  const tournaments = useMemo(() => {
    const map = new Map();
    for (const l of logs) {
      const tid = l.tournament?.tournamentId;
      if (tid && !map.has(tid)) map.set(tid, l.tournament?.tournamentName || tid);
    }
    return Array.from(map.entries());
  }, [logs]);

  const filtered = useMemo(
    () =>
      filterResearchLogs(logs, {
        tournamentId: filterTid,
        date: filterDate,
        strategy: filterStrategy,
        minRuntimeMs: minRuntime,
        maxRuntimeMs: maxRuntime,
      }),
    [logs, filterTid, filterDate, filterStrategy, minRuntime, maxRuntime]
  );

  const selectedLog = useMemo(
    () => filtered.find((l) => l.runId === selectedRunId) || filtered[0] || null,
    [filtered, selectedRunId]
  );

  if (!isOpen) return null;

  const handleDeleteOne = (runId) => {
    if (!window.confirm("Bạn có chắc muốn xóa bản ghi nhật ký tối ưu này?")) return;
    setLogs(deleteResearchLog(runId));
  };

  const handleClearAll = () => {
    if (!window.confirm("Bạn có chắc muốn xóa TOÀN BỘ nhật ký tối ưu đã lưu?")) return;
    setLogs(clearResearchLogs());
  };

  return createPortal(
    <div role="dialog" aria-modal="true" style={{ position: "fixed", inset: 0, zIndex: 10046, background: "rgba(15, 23, 42, 0.58)", display: "flex", alignItems: "center", justifyContent: "center", padding: "16px" }}>
      <div style={{ width: "900px", maxWidth: "100%", maxHeight: "88vh", background: "#fff", borderRadius: "14px", padding: "18px", display: "flex", flexDirection: "column", gap: "10px", boxShadow: "0 20px 50px rgba(15,23,42,0.35)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid #e2e8f0", paddingBottom: "10px" }}>
          <strong style={{ fontSize: "15px", color: "#0f172a" }}>📊 Nhật ký tối ưu & Xuất Research Log JSON ({filtered.length}/{logs.length} lần chạy)</strong>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Đóng</button>
        </div>

        {/* Filters */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(145px, 1fr))", gap: "6px", padding: "8px", background: "#f8fafc", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
          <select className="input" style={{ fontSize: "11px" }} value={filterTid} onChange={(e) => setFilterTid(e.target.value)}>
            <option value="">Tất cả giải đấu</option>
            {tournaments.map(([tid, name]) => <option key={tid} value={tid}>{name}</option>)}
          </select>
          <input type="date" className="input" style={{ fontSize: "11px" }} value={filterDate} onChange={(e) => setFilterDate(e.target.value)} title="Lọc theo ngày thi đấu hoặc ngày chạy" />
          <select className="input" style={{ fontSize: "11px" }} value={filterStrategy} onChange={(e) => setFilterStrategy(e.target.value)}>
            <option value="">Tất cả chiến lược</option>
            <option value="balanced_time">Cân bằng thời gian</option>
            <option value="earliest_finish">Kết thúc sớm nhất</option>
            <option value="organization_priority">Thuận tiện công tác tổ chức</option>
            <option value="athlete_experience">Ưu tiên trải nghiệm VĐV</option>
            <option value="minimal_disruption">Giữ lịch hiện tại</option>
          </select>
          <input type="number" className="input" style={{ fontSize: "11px" }} placeholder="Runtime từ (ms)" value={minRuntime} onChange={(e) => setMinRuntime(e.target.value)} />
          <input type="number" className="input" style={{ fontSize: "11px" }} placeholder="Runtime đến (ms)" value={maxRuntime} onChange={(e) => setMaxRuntime(e.target.value)} />
        </div>

        {/* Bulk Export / Clear Actions */}
        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            {currentTournamentId && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ fontSize: "11px" }}
                onClick={() => {
                  const tLogs = logs.filter((l) => l.tournament?.tournamentId === currentTournamentId);
                  downloadJsonFile(
                    `KSPORT_ResearchLog_${currentTournamentId}_ALL_${tLogs.length}runs.json`,
                    buildMultiRunResearchBundle({ logs: tLogs, label: "single_tournament" })
                  );
                }}
              >
                📥 Xuất toàn bộ log giải này
              </button>
            )}
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ fontSize: "11px" }}
              disabled={filtered.length === 0}
              onClick={() =>
                downloadJsonFile(
                  `KSPORT_ResearchLog_Bundle_${new Date().toISOString().slice(0, 10)}_${filtered.length}runs.json`,
                  buildMultiRunResearchBundle({ logs: filtered, label: "multi_tournament_filtered" })
                )
              }
            >
              📦 Xuất JSON tổng hợp ({filtered.length} lần chạy)
            </button>
          </div>
          <button type="button" className="btn btn-sm" style={{ background: "#fee2e2", color: "#991b1b", border: "1px solid #fecaca", fontSize: "11px" }} disabled={logs.length === 0} onClick={handleClearAll}>
            🗑️ Xóa tất cả log
          </button>
        </div>

        {/* Split View: Run List + Detail Inspector */}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1.2fr", gap: "10px", flex: 1, minHeight: "280px", overflow: "hidden" }}>
          <div style={{ overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "6px", display: "flex", flexDirection: "column", gap: "6px" }}>
            {filtered.length === 0 ? (
              <div style={{ fontSize: "12px", color: "#64748b", padding: "12px" }}>Chưa có bản ghi tối ưu nào khớp bộ lọc.</div>
            ) : (
              filtered.map((log) => {
                const active = selectedLog?.runId === log.runId;
                return (
                  <div
                    key={log.runId}
                    onClick={() => setSelectedRunId(log.runId)}
                    style={{
                      padding: "8px",
                      borderRadius: "6px",
                      cursor: "pointer",
                      border: `1.5px solid ${active ? "#2563eb" : "#e2e8f0"}`,
                      background: active ? "#eff6ff" : "#fff",
                      fontSize: "11px",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, color: "#0f172a" }}>
                      <span>{log.tournament?.tournamentName}</span>
                      <span style={{ color: log.outcome === "success" ? "#15803d" : "#b91c1c" }}>{log.solverSummary?.solverStatus || log.outcome}</span>
                    </div>
                    <div style={{ color: "#475569", marginTop: "2px" }}>
                      {String(log.timestamps?.startedAt || "").slice(0, 19).replace("T", " ")} · {log.timestamps?.totalRuntimeMs ?? "—"}ms · {log.tournament?.totalCategories} nd / {log.tournament?.matCount} thảm
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div style={{ overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px", background: "#f8fafc", fontSize: "11.5px" }}>
            {!selectedLog ? (
              <div style={{ color: "#64748b" }}>Chọn một lần chạy bên trái để xem chi tiết.</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  <strong>Run ID: <code>{selectedLog.runId}</code></strong>
                  <div style={{ display: "flex", gap: "6px" }}>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      style={{ fontSize: "11px" }}
                      onClick={() =>
                        downloadJsonFile(
                          formatResearchLogFilename({
                            tournamentId: selectedLog.tournament?.tournamentId,
                            startedAt: selectedLog.timestamps?.startedAt,
                            runId: selectedLog.runId,
                          }),
                          selectedLog
                        )
                      }
                    >
                      📥 Xuất JSON lần này
                    </button>
                    <button type="button" className="btn btn-secondary btn-sm" style={{ fontSize: "11px", color: "#991b1b" }} onClick={() => handleDeleteOne(selectedLog.runId)}>
                      Xóa
                    </button>
                  </div>
                </div>
                <div><strong>Giải đấu:</strong> {selectedLog.tournament?.tournamentName} ({selectedLog.tournament?.totalCategories} nội dung, {selectedLog.tournament?.totalRemainingMatches} trận, {selectedLog.tournament?.athleteCount} VĐV)</div>
                <div><strong>Môi trường Solver:</strong> Python {selectedLog.environment?.solverEnvironment?.pythonVersion || "—"} · OR-Tools {selectedLog.environment?.solverEnvironment?.ortoolsVersion || "—"} · OS {selectedLog.environment?.solverEnvironment?.os || "—"}</div>
                <div><strong>Lower Bound:</strong> {selectedLog.solverSummary?.lowerBounds?.makespanLowerBoundTime || "—"} (Workload {selectedLog.solverSummary?.lowerBounds?.totalDurationMinutes ?? "—"}p / Capacity {selectedLog.solverSummary?.lowerBounds?.totalCapacityToTargetMinutes ?? "—"}p)</div>
                <div><strong>Các phương pháp đã ghi nhận:</strong></div>
                <ul style={{ margin: "0 0 0 16px", padding: 0 }}>
                  {Object.values(selectedLog.methods || {}).map((m) => (
                    <li key={m.methodId}>
                      <strong>{m.methodTitle}</strong> ({m.solverStatus} · {m.solutionSource}): Xong {m.metrics?.makespanTime}, Lệch {m.metrics?.completionSpreadMinutes}p, Idle {m.metrics?.totalIdleMinutes}p, Trùng {m.metrics?.athleteOverlaps}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

