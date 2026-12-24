import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ROLES, useRole } from "../context/RoleContext";

const DISPLAY_SERVER_STORAGE_KEY = "ksport_display_server_url";

function normalizeServerUrl(input) {
  const trimmed = String(input || "").trim();
  if (!trimmed) return "http://127.0.0.1:3000";
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withProto);
    if (!parsed.port) parsed.port = "3000";
    return parsed.origin;
  } catch {
    return "http://127.0.0.1:3000";
  }
}

export default function DisplayPage() {
  const { role, resetRole } = useRole();
  const navigate = useNavigate();
  const [serverInput, setServerInput] = useState(
    () => localStorage.getItem(DISPLAY_SERVER_STORAGE_KEY) || "http://127.0.0.1:3000"
  );
  const [serverUrl, setServerUrl] = useState(() =>
    normalizeServerUrl(localStorage.getItem(DISPLAY_SERVER_STORAGE_KEY))
  );
  const [status, setStatus] = useState("checking"); // "checking" | "connected" | "offline"
  const [startingServer, setStartingServer] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  useEffect(() => {
    if (role && role !== ROLES.DISPLAY && role !== ROLES.ADMIN) {
      navigate("/admin", { replace: true });
    }
  }, [navigate, role]);

  const checkConnection = useCallback(async (targetUrl) => {
    setStatus("checking");
    setErrorMessage("");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(`${targetUrl}/api/display/snapshot`, {
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setStatus("connected");
    } catch {
      setStatus("offline");
    } finally {
      clearTimeout(timer);
    }
  }, []);

  useEffect(() => {
    checkConnection(serverUrl);
  }, [serverUrl, checkConnection]);

  const handleConnect = (e) => {
    e.preventDefault();
    const normalized = normalizeServerUrl(serverInput);
    setServerInput(normalized);
    localStorage.setItem(DISPLAY_SERVER_STORAGE_KEY, normalized);
    if (normalized === serverUrl) {
      checkConnection(normalized);
    } else {
      setServerUrl(normalized);
    }
  };

  const handleStartLocalServer = async () => {
    if (!window.electronAPI?.lan?.startServer) return;
    setStartingServer(true);
    setErrorMessage("");
    try {
      const result = await window.electronAPI.lan.startServer();
      if (result?.success) {
        const localUrl = "http://127.0.0.1:3000";
        setServerInput(localUrl);
        setServerUrl(localUrl);
        localStorage.setItem(DISPLAY_SERVER_STORAGE_KEY, localUrl);
        await checkConnection(localUrl);
      } else {
        setErrorMessage(result?.error || "Không thể bật máy chủ LAN.");
      }
    } catch (err) {
      setErrorMessage(err?.message || "Không thể bật máy chủ LAN.");
    } finally {
      setStartingServer(false);
    }
  };

  const handleBack = () => {
    resetRole();
    navigate("/");
  };

  if (status === "connected") {
    return (
      <iframe
        src={`${serverUrl}/display`}
        title="K-SPORT DISPLAY"
        style={{
          position: "fixed",
          inset: 0,
          width: "100%",
          height: "100%",
          border: 0,
          zIndex: 10000,
          background: "#050a12",
        }}
      />
    );
  }

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 10000,
        background: "#0f172a",
        color: "#f8fafc",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "24px",
        fontFamily: "system-ui, -apple-system, sans-serif",
      }}
    >
      <div
        style={{
          width: "100%",
          maxWidth: "520px",
          background: "#1e293b",
          border: "1px solid #334155",
          borderRadius: "16px",
          padding: "28px",
          boxShadow: "0 20px 45px rgba(0, 0, 0, 0.45)",
        }}
      >
        <div style={{ fontSize: "20px", fontWeight: 700, marginBottom: "8px" }}>
          📺 Màn hình Trình chiếu (DISPLAY)
        </div>
        <p style={{ margin: "0 0 18px", color: "#cbd5e1", fontSize: "14px", lineHeight: 1.55 }}>
          {status === "checking"
            ? `Đang kết nối tới máy chủ LAN (${serverUrl})...`
            : `Chưa kết nối được tới máy chủ LAN tại ${serverUrl}. Hãy bật "Tác chiến kép (Đồng bộ LAN)" trên máy Admin hoặc nhập IP của máy Admin bên dưới.`}
        </p>

        <form onSubmit={handleConnect} style={{ display: "flex", gap: "8px", marginBottom: "14px" }}>
          <input
            type="text"
            value={serverInput}
            onChange={(e) => setServerInput(e.target.value)}
            placeholder="Ví dụ: 192.168.1.10 hoặc http://127.0.0.1:3000"
            style={{
              flex: 1,
              padding: "10px 12px",
              borderRadius: "8px",
              border: "1px solid #475569",
              background: "#0f172a",
              color: "#f8fafc",
              fontSize: "13px",
            }}
          />
          <button
            type="submit"
            disabled={status === "checking"}
            style={{
              padding: "10px 16px",
              borderRadius: "8px",
              border: 0,
              background: "#2563eb",
              color: "#fff",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            🔌 Kết nối
          </button>
        </form>

        {errorMessage && (
          <div style={{ marginBottom: "12px", color: "#fca5a5", fontSize: "13px" }}>
            ⚠️ {errorMessage}
          </div>
        )}

        <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", marginTop: "8px" }}>
          {window.electronAPI?.lan?.startServer && (
            <button
              type="button"
              onClick={handleStartLocalServer}
              disabled={startingServer}
              style={{
                padding: "9px 14px",
                borderRadius: "8px",
                border: 0,
                background: "#059669",
                color: "#fff",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              {startingServer ? "⏳ Đang bật..." : "▶ Bật máy chủ LAN trên máy này"}
            </button>
          )}
          <button
            type="button"
            onClick={() => checkConnection(serverUrl)}
            disabled={status === "checking"}
            style={{
              padding: "9px 14px",
              borderRadius: "8px",
              border: "1px solid #475569",
              background: "#334155",
              color: "#f8fafc",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            🔄 Thử lại
          </button>
          <button
            type="button"
            onClick={handleBack}
            style={{
              marginLeft: "auto",
              padding: "9px 14px",
              borderRadius: "8px",
              border: "1px solid #475569",
              background: "transparent",
              color: "#cbd5e1",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            ← Quay lại
          </button>
        </div>
      </div>
    </div>
  );
}
