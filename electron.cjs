const { app, BrowserWindow, shell, dialog, ipcMain } = require("electron");
const { PDFDocument } = require("pdf-lib");
const { autoUpdater } = require("electron-updater");
const path = require("path");
const fs = require("fs");
const http = require("http");
const os = require("os");
const crypto = require("crypto");
const dbService = require("./database.cjs");
const licenseVault = require("./licenseVault.cjs");
const {
  createLiveStatusStore,
  isDisplayRequest,
  isWriteMethod,
} = require("./lanDisplayState.cjs");

// Thiết lập ngôn ngữ mặc định của Chromium cho app để input date formating là vi-VN (dd/mm/yyyy)
app.commandLine.appendSwitch("lang", "vi-VN");

// Biến giữ window chính
let mainWindow = null;
let lanServer = null;
const lanLiveStatusStore = createLiveStatusStore();
const tvDisplayWindows = new Map();
const lanLiveStatusClients = new Map();
// Secretary clients subscribe here to receive results relayed by the Admin.
const lanSecretaryResultClients = new Map();
const lanSecretaryResultSnapshots = new Map();
let lanCheckInSnapshot = {
  currentTournamentId: "",
  tournaments: [],
  updatedAt: "",
};
let lanCheckInAccess = { enabled: false, pin: "", tournamentId: "" };
const lanCheckInSessions = new Map();
const lanCheckInLoginAttempts = new Map();
const CHECK_IN_SESSION_MS = 12 * 60 * 60 * 1000;
const CHECK_IN_LOGIN_WINDOW_MS = 60 * 1000;
const CHECK_IN_MAX_LOGIN_ATTEMPTS = 5;

function getLanRequestIp(req) {
  return String(req.socket?.remoteAddress || "unknown");
}

function authorizeCheckInRequest(req) {
  const token = String(req.headers["x-check-in-token"] || "");
  const session = lanCheckInSessions.get(token);
  if (!lanCheckInAccess.enabled || !session) return false;
  if (session.expiresAt <= Date.now() || session.ip !== getLanRequestIp(req)) {
    lanCheckInSessions.delete(token);
    return false;
  }
  return String(session.tournamentId) === String(lanCheckInAccess.tournamentId);
}

function normalizeCheckInText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .trim();
}

function getCheckInAthleteIdentity(athlete) {
  return [
    athlete.name,
    athlete.club,
    athlete.birthDate || athlete.birthYear,
    athlete.gender,
  ]
    .map(normalizeCheckInText)
    .join("|");
}

function getAllowedCheckInKeys(tournament) {
  const identities = new Set();
  const registrations = new Set();
  for (const category of tournament?.categories || []) {
    for (const athlete of category.athletes || []) {
      const identity = getCheckInAthleteIdentity(athlete);
      identities.add(identity);
      registrations.add(`${category.id}|${athlete.id || identity}`);
    }
  }
  return { identities, registrations };
}

function updateLanCheckInSnapshot(data) {
  const tournament = lanCheckInSnapshot.tournaments.find(
    (item) => String(item.id) === String(data.tournamentId),
  );
  if (!tournament) return;
  const checks = tournament.athleteChecks || { cards: {}, weighIns: {} };
  if (data.updateType === "card") {
    checks.cards = checks.cards || {};
    checks.cards[data.identityKey] = {
      ...(checks.cards[data.identityKey] || {}),
      checked: data.checked,
      checkedAt: data.checked ? data.updatedAt : "",
    };
  } else {
    checks.weighIns = checks.weighIns || {};
    checks.weighIns[data.registrationKey] = {
      ...(checks.weighIns[data.registrationKey] || {}),
      [data.field]: data.value,
      ...(data.field === "actualWeight"
        ? { weighedAt: data.value !== "" ? data.updatedAt : "" }
        : {}),
    };
  }
  tournament.athleteChecks = checks;
  lanCheckInSnapshot.updatedAt = data.updatedAt;
}

function sendLanLiveStatusEvent(res, eventName, payload) {
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function broadcastLanLiveStatuses(changedRow = null) {
  for (const [client, tournamentId] of lanLiveStatusClients) {
    try {
      sendLanLiveStatusEvent(
        client,
        "live-status",
        lanLiveStatusStore.list(tournamentId),
      );
      if (
        changedRow &&
        (!tournamentId || changedRow.tournament_id === tournamentId)
      ) {
        sendLanLiveStatusEvent(client, "tatami.state.changed", changedRow);
      }
    } catch {
      lanLiveStatusClients.delete(client);
    }
  }
}

function broadcastLanSecretaryResult(result) {
  const tournamentId = String(result?.tournamentId || "");
  if (!tournamentId) return;
  if (result?.matchId) {
    if (!lanSecretaryResultSnapshots.has(tournamentId)) {
      lanSecretaryResultSnapshots.set(tournamentId, new Map());
    }
    lanSecretaryResultSnapshots.get(tournamentId).set(String(result.matchId), result);
  }
  for (const [client, subscribedTournamentId] of lanSecretaryResultClients) {
    if (subscribedTournamentId !== tournamentId) continue;
    try {
      client.write(`event: secretary-result\n`);
      client.write(`data: ${JSON.stringify(result)}\n\n`);
    } catch {
      lanSecretaryResultClients.delete(client);
    }
  }
}

// =============================================
// KATA RECEIVE SERVER (port 3002)
// Phục vụ trang đăng ký bài quyền cho thiết bị ngoài
// =============================================
let kataReceiveServer = null;
const kataReceiveState = {
  matId: "1",
  pin: "",
  matches: [], // danh sách trận hiện tại
  lockedMatchIds: new Set(), // matchId đang thi đấu -> khoá
  receivedRequestIds: new Set(), // chống gửi trùng
  revision: 0, // tăng mỗi khi dữ liệu thay đổi để thiết bị ngoài nhận biết
};

function normalizeKataName(value = "") {
  return String(value)
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function getKataWarnings(match, slot, kataName) {
  const kata = normalizeKataName(kataName);
  const history = (slot === 1 ? match.previousKatas1 : match.previousKatas2)
    .map(normalizeKataName)
    .filter(Boolean);
  const warnings = [];
  const usedCount = history.filter((item) => item === kata).length;
  if (history.at(-1) === kata) warnings.push("Trùng Kata với vòng ngay trước.");
  if (usedCount === 1)
    warnings.push("Kata đã sử dụng 1 lần và đây là lần thứ 2.");
  else if (usedCount > 1)
    warnings.push(`Kata đã sử dụng ${usedCount} lần trước đó.`);
  return warnings;
}

function sendKataReceiveJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readBodyJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
      if (body.length > 512 * 1024) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function startKataReceiveServer(matId, pin) {
  if (kataReceiveServer) {
    const sameConfig =
      String(kataReceiveState.matId) === String(matId || "1") &&
      kataReceiveState.pin === (pin || "");
    return sameConfig
      ? { success: true, message: "Đã chạy", ip: getLocalIp(), port: 3002 }
      : {
          success: false,
          error:
            "Máy chủ đang chạy cho thảm hoặc PIN khác. Hãy tắt trước khi đổi.",
        };
  }
  kataReceiveState.matId = matId || "1";
  kataReceiveState.pin = pin || "";

  kataReceiveServer = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1:3002");
    const pathname = url.pathname;
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Cache-Control", "no-store");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // Phục vụ trang HTML tiếp nhận
    if (
      req.method === "GET" &&
      (pathname === "/" ||
        pathname === "/kata-receive" ||
        pathname === "/kata-receive.html")
    ) {
      try {
        const html = fs.readFileSync(
          path.join(__dirname, "public", "kata-receive.html"),
          "utf8",
        );
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
      } catch (e) {
        res.writeHead(500);
        res.end("Lỗi tải trang: " + e.message);
      }
      return;
    }

    // API: Lấy danh sách trận của thảm
    if (req.method === "GET" && pathname === "/api/kata-receive/matches") {
      const reqPin = url.searchParams.get("pin") || "";
      if (kataReceiveState.pin && reqPin !== kataReceiveState.pin) {
        res.writeHead(403, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify({ success: false, error: "Sai mã PIN" }));
        return;
      }
      const matchesWithLock = kataReceiveState.matches.map((m) => ({
        ...m,
        isLocked: kataReceiveState.lockedMatchIds.has(m.id),
      }));
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          success: true,
          matId: kataReceiveState.matId,
          revision: kataReceiveState.revision,
          matches: matchesWithLock,
        }),
      );
      return;
    }

    // API: Nhận đăng ký bài quyền từ thiết bị ngoài
    if (req.method === "POST" && pathname === "/api/kata-receive/submit") {
      readBodyJson(req)
        .then((data) => {
          if (!data || typeof data !== "object" || Array.isArray(data)) {
            sendKataReceiveJson(res, 400, {
              success: false,
              error: "Dữ liệu đăng ký không hợp lệ",
            });
            return;
          }
          // Kiểm tra PIN
          if (kataReceiveState.pin && data.pin !== kataReceiveState.pin) {
            sendKataReceiveJson(res, 403, {
              success: false,
              error: "Sai mã PIN",
            });
            return;
          }
          if (
            data.requestId &&
            (typeof data.requestId !== "string" || data.requestId.length > 128)
          ) {
            sendKataReceiveJson(res, 400, {
              success: false,
              error: "Mã yêu cầu không hợp lệ",
            });
            return;
          }
          // Chống gửi trùng bằng requestId
          if (
            data.requestId &&
            kataReceiveState.receivedRequestIds.has(data.requestId)
          ) {
            sendKataReceiveJson(res, 200, {
              success: true,
              duplicate: true,
              message: "Đã nhận trước đó",
            });
            return;
          }
          if (String(data.matId || "") !== String(kataReceiveState.matId)) {
            sendKataReceiveJson(res, 409, {
              success: false,
              error: "Đăng ký không thuộc thảm đang tiếp nhận",
            });
            return;
          }
          if (data.slot !== 1 && data.slot !== 2) {
            sendKataReceiveJson(res, 400, {
              success: false,
              error: "Vị trí VĐV không hợp lệ",
            });
            return;
          }
          const match = kataReceiveState.matches.find(
            (item) => item.id === data.matchId,
          );
          if (!match) {
            sendKataReceiveJson(res, 404, {
              success: false,
              error: "Không tìm thấy trận đấu",
            });
            return;
          }
          if (match.isCompleted) {
            sendKataReceiveJson(res, 409, {
              success: false,
              error: "Trận đã hoàn thành – không thể đăng ký",
            });
            return;
          }
          // Kiểm tra khóa
          if (kataReceiveState.lockedMatchIds.has(data.matchId)) {
            sendKataReceiveJson(res, 409, {
              success: false,
              error: "Trận đang diễn ra – không thể đăng ký",
            });
            return;
          }
          if (
            (data.slot === 1 && !match.athlete1) ||
            (data.slot === 2 && !match.athlete2)
          ) {
            sendKataReceiveJson(res, 409, {
              success: false,
              error: "Vị trí VĐV đang trống",
            });
            return;
          }
          const kataName =
            typeof data.kataName === "string" ? data.kataName.trim() : "";
          if (!kataName || kataName.length > 120) {
            sendKataReceiveJson(res, 400, {
              success: false,
              error: "Tên bài quyền không hợp lệ",
            });
            return;
          }
          const kataWarnings = getKataWarnings(match, data.slot, kataName);
          // Ghi nhận requestId
          if (data.requestId) {
            kataReceiveState.receivedRequestIds.add(data.requestId);
            if (kataReceiveState.receivedRequestIds.size > 5000) {
              const arr = [...kataReceiveState.receivedRequestIds];
              kataReceiveState.receivedRequestIds = new Set(arr.slice(-2000));
            }
          }
          // Cập nhật trận trong state local
          if (data.slot === 1) match.kata1 = kataName;
          else match.kata2 = kataName;
          kataReceiveState.revision += 1;
          // Forward sang renderer
          if (mainWindow && mainWindow.webContents) {
            mainWindow.webContents.send("kata-receive:kata-registered", {
              matchId: data.matchId,
              slot: data.slot,
              kataName,
              requestId: data.requestId,
              registeredBy:
                typeof data.registeredBy === "string"
                  ? data.registeredBy.trim().slice(0, 100)
                  : "",
              registeredAt: new Date().toISOString(),
              source: "remote",
              warning: kataWarnings.join(" "),
            });
          }
          sendKataReceiveJson(res, 200, {
            success: true,
            message: "Thư ký đã nhận",
            warning: kataWarnings.join(" "),
          });
        })
        .catch((e) => {
          res.writeHead(400, {
            "Content-Type": "application/json; charset=utf-8",
          });
          res.end(JSON.stringify({ success: false, error: e.message }));
        });
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ success: false, error: "Not found" }));
  });

  kataReceiveServer.listen(3002, "0.0.0.0", () =>
    console.log("Kata Receive Server on port 3002"),
  );
  kataReceiveServer.on("error", (err) => {
    console.error("KataReceive error:", err);
    kataReceiveServer = null;
  });
  return { success: true, ip: getLocalIp(), port: 3002 };
}

function stopKataReceiveServer() {
  if (kataReceiveServer) {
    kataReceiveServer.close();
    kataReceiveServer = null;
  }
  kataReceiveState.matches = [];
  kataReceiveState.lockedMatchIds.clear();
  kataReceiveState.receivedRequestIds.clear();
  kataReceiveState.pin = "";
}

// =============================================
// Smart File Association - Nhận diện file khi khởi động
// =============================================

// Lưu đường dẫn file được mở (qua double-click hoặc command line)
let startupFilePath = null;

/**
 * Lấy đường dẫn file .krt hoặc .kmatch từ command line arguments
 * Electron nhận file path như một argument khi user double-click file
 */
function getFilePathFromArgs(argv) {
  // Trong production: argv = [execPath, filePath]
  // Trong dev: argv = [node, electronPath, filePath]
  const args = argv.slice(app.isPackaged ? 1 : 2);
  for (const arg of args) {
    // Bỏ qua các flag bắt đầu bằng '--'
    if (arg.startsWith("--")) continue;
    // Kiểm tra xem arg có phải là đường dẫn file .krt hoặc .kmatch không
    const ext = path.extname(arg).toLowerCase();
    if ((ext === ".krt" || ext === ".kmatch") && fs.existsSync(arg)) {
      return arg;
    }
  }
  return null;
}

// Phát hiện file ngay khi app khởi động (trước khi createWindow)
startupFilePath = getFilePathFromArgs(process.argv);

// macOS: Xử lý event 'open-file' (user drop file lên dock icon)
app.on("open-file", (event, filePath) => {
  event.preventDefault();
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".krt" || ext === ".kmatch") {
    startupFilePath = filePath;
    // Nếu window đã mở, gửi file path ngay
    if (mainWindow && mainWindow.webContents) {
      mainWindow.webContents.send("app:open-file", {
        filePath,
        content: fs.readFileSync(filePath, "utf8"),
      });
    }
  }
});

// Windows: Xử lý second-instance (app đã mở, user click file khác)
app.on("second-instance", (event, argv) => {
  const filePath = getFilePathFromArgs(argv);
  if (filePath && mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    try {
      const content = fs.readFileSync(filePath, "utf8");
      mainWindow.webContents.send("app:open-file", { filePath, content });
    } catch (err) {
      console.error("Error reading file:", err);
    }
  }
});

// Đảm bảo chỉ có một instance của app
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
}

function getLocalIp() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      // Skip over non-IPv4 and internal (i.e. 127.0.0.1) addresses
      if (iface.family === "IPv4" && !iface.internal) {
        return iface.address;
      }
    }
  }
  return "127.0.0.1";
}

// =============================================
// IPC Handlers cho file .krt
// =============================================

// Lưu file .krt
ipcMain.handle("krt:save", async (event, content, suggestedName) => {
  try {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: "Lưu file giải đấu",
      defaultPath: suggestedName || "tournament.krt",
      filters: [{ name: "K-SPORT File", extensions: ["krt"] }],
    });

    if (result.canceled || !result.filePath) {
      return { success: false, canceled: true };
    }

    fs.writeFileSync(result.filePath, content, "utf8");
    return { success: true, filePath: result.filePath };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Mở file .krt
ipcMain.handle("krt:open", async () => {
  try {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Mở file giải đấu",
      filters: [{ name: "K-SPORT File", extensions: ["krt"] }],
      properties: ["openFile"],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true };
    }

    const content = fs.readFileSync(result.filePaths[0], "utf8");
    return { success: true, content, filePath: result.filePaths[0] };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Lưu file xuất (Excel/JSON) cho HLV
ipcMain.handle(
  "export:save",
  async (event, content, suggestedName, fileType) => {
    try {
      let filters = [];
      if (fileType === "json") {
        filters = [{ name: "JSON File", extensions: ["json"] }];
      } else if (fileType === "kbackup") {
        filters = [{ name: "Karate Backup File", extensions: ["kbackup"] }];
      } else if (fileType === "docx") {
        filters = [{ name: "Microsoft Word Document", extensions: ["docx"] }];
      } else {
        filters = [{ name: "Excel File", extensions: ["xlsx"] }];
      }

      const result = await dialog.showSaveDialog(mainWindow, {
        title: "Lưu file",
        defaultPath: suggestedName,
        filters,
      });

      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true };
      }

      // Content có thể là string (JSON) hoặc base64 (Excel)
      if (fileType === "xlsx" || fileType === "docx") {
        const buffer = Buffer.from(content, "base64");
        fs.writeFileSync(result.filePath, buffer);
      } else {
        fs.writeFileSync(result.filePath, content, "utf8");
      }

      return { success: true, filePath: result.filePath };
    } catch (error) {
      return { success: false, error: error.message };
    }
  },
);

function sanitizeExportFileName(fileName, fallbackName) {
  const baseName = path.basename(String(fileName || fallbackName || "export"));
  const sanitized = baseName
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/[. ]+$/g, "")
    .slice(0, 180);
  return sanitized || fallbackName || "export";
}

function createBatchExportDirectory(parentDirectory, folderName) {
  const safeFolderName = sanitizeExportFileName(folderName, "KSPORT_Export");
  let exportDirectory = path.join(parentDirectory, safeFolderName);
  let suffix = 2;
  while (fs.existsSync(exportDirectory)) {
    exportDirectory = path.join(parentDirectory, `${safeFolderName}_${suffix}`);
    suffix += 1;
  }
  fs.mkdirSync(exportDirectory, { recursive: true });
  return exportDirectory;
}

// Choose a folder once and save every generated Excel file into one subfolder.
ipcMain.handle("export:saveBatch", async (event, { files, folderName }) => {
  try {
    if (!Array.isArray(files) || files.length === 0 || files.length > 500) {
      return { success: false, error: "Danh sách file xuất không hợp lệ." };
    }

    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Chọn thư mục lưu các file",
      defaultPath: app.getPath("documents"),
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true };
    }

    const exportDirectory = createBatchExportDirectory(result.filePaths[0], folderName);
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index] || {};
      const fileName = sanitizeExportFileName(file.name, `CLB_${index + 1}.xlsx`);
      const content = Buffer.from(String(file.contentBase64 || ""), "base64");
      fs.writeFileSync(path.join(exportDirectory, fileName), content);
    }

    return { success: true, directoryPath: exportDirectory, fileCount: files.length };
  } catch (error) {
    console.error("Error in export:saveBatch:", error);
    return { success: false, error: error.message };
  }
});

// Mở file HLV (JSON/Excel) cho Admin import
ipcMain.handle("import:open", async () => {
  try {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Import file từ HLV",
      filters: [
        { name: "Gói đăng ký / Excel", extensions: ["json", "xlsx", "zip"] },
        { name: "JSON File", extensions: ["json"] },
        { name: "Excel File", extensions: ["xlsx"] },
        { name: "Gói ảnh thẻ ZIP", extensions: ["zip"] },
      ],
      properties: ["openFile"],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true };
    }

    const filePath = result.filePaths[0];
    const ext = path.extname(filePath).toLowerCase();

    if (ext === ".json") {
      const content = fs.readFileSync(filePath, "utf8");
      return { success: true, content, filePath, fileType: "json" };
    } else {
      const content = fs.readFileSync(filePath);
      return {
        success: true,
        content: content.toString("base64"),
        filePath,
        fileType: ext === ".zip" ? "zip" : "xlsx",
      };
    }
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// =============================================
// IPC Handlers cho Secretary (.kmatch)
// =============================================

// Lưu file .kmatch (Admin xuất cho thư ký)
ipcMain.handle("kmatch:save", async (event, content, suggestedName) => {
  try {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: "Xuất file chấm điểm cho Thư ký",
      defaultPath: suggestedName || "match_data.kmatch",
      filters: [{ name: "Karate Match File", extensions: ["kmatch"] }],
    });

    if (result.canceled || !result.filePath) {
      return { success: false, canceled: true };
    }

    fs.writeFileSync(result.filePath, content, "utf8");
    return { success: true, filePath: result.filePath };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Mở file .kmatch (Thư ký mở để chấm điểm)
ipcMain.handle("kmatch:open", async () => {
  try {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Mở file chấm điểm",
      filters: [{ name: "Karate Match File", extensions: ["kmatch"] }],
      properties: ["openFile"],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true };
    }

    const content = fs.readFileSync(result.filePaths[0], "utf8");
    return { success: true, content, filePath: result.filePaths[0] };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Kiểm tra xem đang ở chế độ development hay production
const isDev = !app.isPackaged;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 768,
    title: "K-SPORT",
    icon: path.join(__dirname, "public", "icon.ico"),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, "preload.cjs"),
    },
    show: false, // Ẩn cho đến khi sẵn sàng
    autoHideMenuBar: true, // Ẩn menu bar
  });

  // Load ứng dụng
  if (isDev) {
    // Development: load từ Vite dev server
    mainWindow.loadURL("http://localhost:5173");
    mainWindow.webContents.openDevTools();
  } else {
    // Production: load từ build folder
    mainWindow.loadFile(path.join(__dirname, "dist", "index.html"));
  }

  // Hiện window khi đã load xong
  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
    mainWindow.focus();
  });

  // Gửi startup file tới renderer sau khi load xong
  mainWindow.webContents.once("did-finish-load", () => {
    if (startupFilePath) {
      try {
        const content = fs.readFileSync(startupFilePath, "utf8");
        // Gửi sau 500ms để đảm bảo React đã mount xong
        setTimeout(() => {
          if (mainWindow && mainWindow.webContents) {
            mainWindow.webContents.send("app:open-file", {
              filePath: startupFilePath,
              content,
            });
          }
        }, 800);
      } catch (err) {
        console.error("Error reading startup file:", err);
      }
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

const activeScoreboardDisplays = new Set();

// Xử lý mở cửa sổ mới (popup) cho tất cả webContents
app.on("web-contents-created", (event, contents) => {
  // Intercept the close button of the audience window while its Admin is open.
  // When Admin closes or another scoreboard display opens, close this display cleanly.
  contents.on("did-create-window", (childWindow, details) => {
    const isScoreboardDisplay =
      details.url.includes("kata-scoreboard/display.html") ||
      details.url.includes("kumite-scoreboard/display.html");
    if (!isScoreboardDisplay) return;
    const parentWindow = BrowserWindow.fromWebContents(contents);
    let forceCloseDisplay = false;

    const closeDisplayWindow = () => {
      forceCloseDisplay = true;
      if (!childWindow.isDestroyed()) {
        childWindow.close();
      }
    };

    // Close any previous Kumite/Kata display so switching modes never leaves an old screen on the TV.
    for (const existing of activeScoreboardDisplays) {
      if (existing.win !== childWindow) {
        existing.forceClose();
      }
    }
    const entry = { win: childWindow, forceClose: closeDisplayWindow };
    activeScoreboardDisplays.add(entry);

    if (parentWindow && !parentWindow.isDestroyed()) {
      parentWindow.once("closed", closeDisplayWindow);
    }

    childWindow.on("closed", () => {
      activeScoreboardDisplays.delete(entry);
      if (parentWindow && !parentWindow.isDestroyed()) {
        parentWindow.removeListener("closed", closeDisplayWindow);
      }
    });

    childWindow.on("close", (closeEvent) => {
      if (forceCloseDisplay || childWindow.isDestroyed() || !parentWindow || parentWindow.isDestroyed()) {
        return;
      }

      closeEvent.preventDefault();
      const idleUrl = new URL(details.url);
      idleUrl.searchParams.set("idle", "1");
      childWindow.loadURL(idleUrl.toString()).catch((error) => {
        console.error("Không thể hiển thị logo chờ trên màn hình khán giả:", error);
      });
    });
  });

  contents.setWindowOpenHandler(({ url }) => {
    // Cho phép mở scoreboard windows bên trong Electron
    if (
      url.includes("kata-scoreboard") ||
      url.includes("kumite-scoreboard") ||
      url.includes("display.html") ||
      url.includes("medals.html")
    ) {
      const { screen } = require("electron");
      const displays = screen.getAllDisplays();

      let x = undefined;
      let y = undefined;
      let fullscreen = false;
      let width = 1400;
      let height = 900;

      // CHỈ bắn luồng thẳng ra màn hình thứ 2 nếu là màn hình DISPLAY (Dành cho khán giả)
      const isDisplayWindow =
        url.includes("display.html") || url.includes("display_new.html");

      if (isDisplayWindow && displays.length > 1) {
        // Tìm màn hình phụ
        const externalDisplay =
          displays.find((d) => d.bounds.x !== 0 || d.bounds.y !== 0) ||
          displays[1];
        if (externalDisplay) {
          x = externalDisplay.bounds.x;
          y = externalDisplay.bounds.y;
          width = externalDisplay.bounds.width;
          height = externalDisplay.bounds.height;
          fullscreen = true;
        }
      }

      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: width,
          height: height,
          x: x,
          y: y,
          fullscreen: fullscreen,
          autoHideMenuBar: true,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            preload: path.join(__dirname, "preload.cjs"),
          },
        },
      };
    }

    // Mở link external bằng trình duyệt mặc định
    shell.openExternal(url);
    return { action: "deny" };
  });
});

// =============================================
// IPC Handler: Lấy thông tin startup file
// =============================================
ipcMain.handle("app:getStartupFile", () => {
  if (!startupFilePath) return { success: false };
  try {
    const content = fs.readFileSync(startupFilePath, "utf8");
    const result = { success: true, filePath: startupFilePath, content };
    return result;
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// IPC Handler: Đọc nội dung file từ đường dẫn
ipcMain.handle("app:readFile", (event, filePath) => {
  try {
    const content = fs.readFileSync(filePath, "utf8");
    return { success: true, content, filePath };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// =============================================
// IPC Handlers cho SQLite Database
// =============================================

// --- Tournaments ---
ipcMain.handle("db:getTournaments", () => {
  return dbService.getAllTournaments();
});

ipcMain.handle("db:saveTournaments", (event, tournaments) => {
  return dbService.saveTournaments(tournaments);
});

ipcMain.handle("db:deleteTournament", (event, id) => {
  return dbService.deleteTournament(id);
});

// --- Settings ---
ipcMain.handle("db:getSetting", (event, key) => {
  return dbService.getSetting(key);
});

ipcMain.handle("db:setSetting", (event, key, value) => {
  return dbService.setSetting(key, value);
});

ipcMain.handle("db:deleteSetting", (event, key) => {
  return dbService.deleteSetting(key);
});

// License data is encrypted by Electron safeStorage (DPAPI on Windows).
ipcMain.on("license-store:get", (event, key) => {
  try {
    event.returnValue = { success: true, value: licenseVault.get(key) };
  } catch (error) {
    event.returnValue = { success: false, error: error.message };
  }
});

ipcMain.on("license-store:set", (event, key, value) => {
  try {
    event.returnValue = { success: licenseVault.set(key, value) };
  } catch (error) {
    event.returnValue = { success: false, error: error.message };
  }
});

ipcMain.on("license-store:remove", (event, key) => {
  try {
    event.returnValue = { success: licenseVault.remove(key) };
  } catch (error) {
    event.returnValue = { success: false, error: error.message };
  }
});

ipcMain.on("license-store:clear", (event) => {
  try {
    event.returnValue = { success: licenseVault.clear() };
  } catch (error) {
    event.returnValue = { success: false, error: error.message };
  }
});
// --- Auto Backups ---
ipcMain.handle("db:saveAutoBackup", (event, id, reason, data, size) => {
  return dbService.saveAutoBackup(id, reason, data, size);
});

ipcMain.handle("db:getAutoBackups", () => {
  return dbService.getAutoBackups();
});

ipcMain.handle("db:getAutoBackupById", (event, id) => {
  return dbService.getAutoBackupById(id);
});

// --- Backup History ---
ipcMain.handle("db:saveBackupHistory", (event, meta) => {
  return dbService.saveBackupHistory(meta);
});

ipcMain.handle("db:getBackupHistory", () => {
  return dbService.getBackupHistory();
});

// --- Session Data (Coach/Secretary) ---
ipcMain.handle("db:getSessionData", (event, tournamentId, key) => {
  return dbService.getSessionData(tournamentId, key);
});

ipcMain.handle("db:setSessionData", (event, tournamentId, key, value) => {
  return dbService.setSessionData(tournamentId, key, value);
});

ipcMain.handle("db:deleteSessionData", (event, tournamentId, key) => {
  return dbService.deleteSessionData(tournamentId, key);
});

// --- Migration from localStorage ---
ipcMain.handle("db:importFromLocalStorage", (event, lsData) => {
  return dbService.importFromLocalStorage(lsData);
});

ipcMain.handle("db:isMigrationDone", () => {
  return dbService.isMigrationDone();
});

ipcMain.handle("db:markMigrationDone", () => {
  dbService.markMigrationDone();
  return true;
});

// --- Stats ---
ipcMain.handle("db:getDataStats", () => {
  return dbService.getDataStats();
});

// --- LAN Server (Dual Combat Mode) ---
ipcMain.handle("lan:getServerStatus", () => {
  return {
    running: lanServer !== null,
    ip: getLocalIp(),
    port: 3000,
    liveStatuses: lanLiveStatusStore.list(),
    checkIn: {
      enabled: lanCheckInAccess.enabled,
      tournamentId: lanCheckInAccess.tournamentId,
      url: `http://${getLocalIp()}:3000/check-in`,
      pin: lanCheckInAccess.enabled ? lanCheckInAccess.pin : "",
    },
  };
});

ipcMain.handle("lan:setCheckInData", (event, data) => {
  const tournaments = Array.isArray(data?.tournaments) ? data.tournaments : [];
  lanCheckInSnapshot = {
    currentTournamentId: String(data?.currentTournamentId || ""),
    tournaments,
    updatedAt: new Date().toISOString(),
  };
  if (
    lanCheckInAccess.enabled &&
    !tournaments.some(
      (item) => String(item.id) === String(lanCheckInAccess.tournamentId),
    )
  ) {
    lanCheckInAccess = { enabled: false, pin: "", tournamentId: "" };
    lanCheckInSessions.clear();
  }
  return { success: true };
});

ipcMain.handle("lan:configureCheckIn", (event, config) => {
  if (!config?.enabled) {
    lanCheckInAccess = { enabled: false, pin: "", tournamentId: "" };
    lanCheckInSessions.clear();
    lanCheckInLoginAttempts.clear();
    return { success: true, enabled: false };
  }
  const pin = String(config.pin || "").trim();
  const tournamentId = String(config.tournamentId || "");
  if (!/^\d{6}$/.test(pin))
    return { success: false, error: "Mã PIN phải có đúng 6 chữ số" };
  if (
    !lanCheckInSnapshot.tournaments.some(
      (item) => String(item.id) === tournamentId,
    )
  ) {
    return { success: false, error: "Không tìm thấy dữ liệu giải để chia sẻ" };
  }
  lanCheckInAccess = { enabled: true, pin, tournamentId };
  lanCheckInSessions.clear();
  lanCheckInLoginAttempts.clear();
  return {
    success: true,
    enabled: true,
    url: `http://${getLocalIp()}:3000/check-in`,
  };
});

ipcMain.handle("lan:openTvDisplay", async () => {
  if (!lanServer)
    return { success: false, error: "Hãy bật máy chủ nhận điểm trước" };
  const displayId = "all";

  const existingWindow = tvDisplayWindows.get(displayId);
  if (existingWindow && !existingWindow.isDestroyed()) {
    existingWindow.show();
    existingWindow.focus();
    existingWindow.webContents.reloadIgnoringCache();
    return { success: true, reused: true };
  }

  const { screen } = require("electron");
  const displays = screen.getAllDisplays();
  const externalDisplay = displays.find(
    (display) => display.bounds.x !== 0 || display.bounds.y !== 0,
  );
  const bounds = externalDisplay?.bounds;
  const tvWindow = new BrowserWindow({
    width: bounds?.width || 1400,
    height: bounds?.height || 900,
    x: bounds?.x,
    y: bounds?.y,
    fullscreen: Boolean(externalDisplay),
    autoHideMenuBar: true,
    backgroundColor: "#0d192b",
    title: "K-SPORT TV - Tất cả thảm",
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  tvDisplayWindows.set(displayId, tvWindow);
  tvWindow.on("closed", () => tvDisplayWindows.delete(displayId));
  await tvWindow.loadURL("http://127.0.0.1:3000/tv/all");
  return { success: true };
});
ipcMain.handle("lan:startServer", (event) => {
  if (lanServer) return { success: true, message: "Máy chủ đang chạy" };

  try {
    lanServer = http.createServer((req, res) => {
      const requestUrl = new URL(req.url, "http://127.0.0.1:3000");
      const pathname = requestUrl.pathname;
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, X-Check-In-Token",
      );
      res.setHeader("Cache-Control", "no-store");

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      // DISPLAY is read-only. Keep this before all routes so future writes are denied by default.
      if (isDisplayRequest(req, requestUrl) && isWriteMethod(req.method)) {
        res.writeHead(403, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(
          JSON.stringify({ success: false, error: "DISPLAY chỉ có quyền xem" }),
        );
        return;
      }

      if (req.method === "GET" && pathname === "/api/live-status") {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(
          JSON.stringify({
            success: true,
            data: lanLiveStatusStore.list(
              requestUrl.searchParams.get("tournamentId"),
            ),
          }),
        );
        return;
      }

      if (req.method === "GET" && pathname === "/api/display/snapshot") {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(
          JSON.stringify({
            success: true,
            data: lanLiveStatusStore.snapshot(
              requestUrl.searchParams.get("tournamentId"),
            ),
          }),
        );
        return;
      }

      if (req.method === "GET" && pathname === "/assets/ksport-logo.png") {
        try {
          const logo = fs.readFileSync(
            path.join(__dirname, "public", "icon.png"),
          );
          res.writeHead(200, {
            "Content-Type": "image/png",
            "Content-Length": logo.length,
          });
          res.end(logo);
        } catch (error) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`Không thể tải logo K-SPORT: ${error.message}`);
        }
        return;
      }

      if (req.method === "GET" && pathname === "/check-in") {
        try {
          const html = fs.readFileSync(
            path.join(__dirname, "public", "lan-checkin.html"),
            "utf8",
          );
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(html);
        } catch (error) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`Không thể mở bàn Check-in: ${error.message}`);
        }
        return;
      }

      if (req.method === "GET" && pathname === "/api/check-in/status") {
        const sharedTournament = lanCheckInSnapshot.tournaments.find(
          (item) => String(item.id) === String(lanCheckInAccess.tournamentId),
        );
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(
          JSON.stringify({
            success: true,
            enabled: lanCheckInAccess.enabled,
            tournamentName: lanCheckInAccess.enabled
              ? sharedTournament?.name || "Giải đấu"
              : "",
          }),
        );
        return;
      }

      if (req.method === "POST" && pathname === "/api/check-in/login") {
        const ip = getLanRequestIp(req);
        const now = Date.now();
        const currentAttempt = lanCheckInLoginAttempts.get(ip);
        const attempt =
          !currentAttempt ||
          now - currentAttempt.startedAt >= CHECK_IN_LOGIN_WINDOW_MS
            ? { count: 0, startedAt: now }
            : currentAttempt;
        if (attempt.count >= CHECK_IN_MAX_LOGIN_ATTEMPTS) {
          res.writeHead(429, {
            "Content-Type": "application/json; charset=utf-8",
          });
          res.end(
            JSON.stringify({
              success: false,
              error: "Nhập sai quá nhiều lần. Vui lòng chờ 1 phút.",
            }),
          );
          return;
        }
        readBodyJson(req)
          .then((data) => {
            if (!lanCheckInAccess.enabled)
              throw new Error("Admin chưa bật bàn Check-in");
            if (String(data?.pin || "") !== lanCheckInAccess.pin) {
              attempt.count += 1;
              lanCheckInLoginAttempts.set(ip, attempt);
              const error = new Error("Mã PIN không đúng");
              error.statusCode =
                attempt.count >= CHECK_IN_MAX_LOGIN_ATTEMPTS ? 429 : 403;
              throw error;
            }
            lanCheckInLoginAttempts.delete(ip);
            const token = crypto.randomBytes(24).toString("hex");
            lanCheckInSessions.set(token, {
              ip,
              tournamentId: lanCheckInAccess.tournamentId,
              expiresAt: now + CHECK_IN_SESSION_MS,
            });
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
            });
            res.end(
              JSON.stringify({
                success: true,
                token,
                expiresIn: CHECK_IN_SESSION_MS,
              }),
            );
          })
          .catch((error) => {
            res.writeHead(error.statusCode || 400, {
              "Content-Type": "application/json; charset=utf-8",
            });
            res.end(
              JSON.stringify({
                success: false,
                error: error.message || "Không thể đăng nhập",
              }),
            );
          });
        return;
      }

      if (req.method === "GET" && pathname === "/api/check-in/snapshot") {
        if (!authorizeCheckInRequest(req)) {
          res.writeHead(401, {
            "Content-Type": "application/json; charset=utf-8",
          });
          res.end(
            JSON.stringify({
              success: false,
              error: "Phiên Check-in không hợp lệ hoặc đã hết hạn",
            }),
          );
          return;
        }
        const tournament = lanCheckInSnapshot.tournaments.find(
          (item) => String(item.id) === String(lanCheckInAccess.tournamentId),
        );
        if (!tournament) {
          res.writeHead(404, {
            "Content-Type": "application/json; charset=utf-8",
          });
          res.end(
            JSON.stringify({
              success: false,
              error: "Giải đang chia sẻ không còn tồn tại",
            }),
          );
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(
          JSON.stringify({
            success: true,
            data: { tournament, updatedAt: lanCheckInSnapshot.updatedAt },
          }),
        );
        return;
      }

      if (req.method === "POST" && pathname === "/api/check-in/update") {
        if (!authorizeCheckInRequest(req)) {
          res.writeHead(401, {
            "Content-Type": "application/json; charset=utf-8",
          });
          res.end(
            JSON.stringify({
              success: false,
              error: "Phiên Check-in không hợp lệ hoặc đã hết hạn",
            }),
          );
          return;
        }
        readBodyJson(req)
          .then((data) => {
            const tournamentId = String(data?.tournamentId || "");
            const tournament = lanCheckInSnapshot.tournaments.find(
              (item) => String(item.id) === tournamentId,
            );
            if (
              !tournament ||
              tournamentId !== String(lanCheckInAccess.tournamentId)
            )
              throw new Error("Giải đấu không hợp lệ");
            if (!["card", "weigh"].includes(data?.updateType))
              throw new Error("Thao tác Check-in không hợp lệ");
            const allowedKeys = getAllowedCheckInKeys(tournament);
            if (
              data.updateType === "card" &&
              !allowedKeys.identities.has(String(data.identityKey || ""))
            ) {
              throw new Error("VĐV không tồn tại trong giải đang chia sẻ");
            }
            if (
              data.updateType === "weigh" &&
              (!allowedKeys.registrations.has(
                String(data.registrationKey || ""),
              ) ||
                !["actualWeight", "note"].includes(data.field))
            ) {
              throw new Error("Dữ liệu cân không hợp lệ");
            }
            const rawValue = String(data.value ?? "");
            if (
              data.field === "actualWeight" &&
              rawValue !== "" &&
              !/^\d{1,3}(?:[,.]\d{0,2})?$/.test(rawValue)
            ) {
              throw new Error("Số cân không hợp lệ");
            }
            const safeData = {
              tournamentId,
              updateType: data.updateType,
              identityKey: String(data.identityKey || ""),
              registrationKey: String(data.registrationKey || ""),
              checked: data.checked === true,
              field: data.field,
              value: rawValue.slice(0, data.field === "note" ? 500 : 30),
              updatedAt: new Date().toISOString(),
            };
            updateLanCheckInSnapshot(safeData);
            if (mainWindow)
              mainWindow.webContents.send("lan:receive-check-in", safeData);
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
            });
            res.end(JSON.stringify({ success: true, data: safeData }));
          })
          .catch((error) => {
            res.writeHead(400, {
              "Content-Type": "application/json; charset=utf-8",
            });
            res.end(
              JSON.stringify({
                success: false,
                error: error.message || "Dữ liệu không hợp lệ",
              }),
            );
          });
        return;
      }

      if (
        req.method === "GET" &&
        (pathname === "/display" || /^\/tv\/[A-Za-z0-9_-]+$/.test(pathname))
      ) {
        // The TV route is a single dashboard showing every active mat.
        try {
          const html = fs.readFileSync(
            path.join(__dirname, "public", "lan-tv.html"),
            "utf8",
          );
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(html);
        } catch (error) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`Không thể mở màn hình TV: ${error.message}`);
        }
        return;
      }

      if (req.method === "GET" && pathname === "/api/live-status/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write("retry: 1500\n\n");
        const tournamentId = requestUrl.searchParams.get("tournamentId");
        lanLiveStatusClients.set(res, tournamentId || "");
        sendLanLiveStatusEvent(
          res,
          "live-status",
          lanLiveStatusStore.list(tournamentId),
        );
        const heartbeatId = setInterval(
          () => res.write(": heartbeat\n\n"),
          10000,
        );
        req.on("close", () => {
          clearInterval(heartbeatId);
          lanLiveStatusClients.delete(res);
        });
        return;
      }

      // Admin is the LAN relay hub: every Secretary can subscribe to results
      // submitted by every other Secretary for the same tournament.
      if (req.method === "GET" && pathname === "/api/secretary-results/events") {
        const tournamentId = String(requestUrl.searchParams.get("tournamentId") || "");
        if (!tournamentId) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ success: false, error: "Thiếu mã giải đấu" }));
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write("retry: 1500\n\n");
        lanSecretaryResultClients.set(res, tournamentId);
        for (const result of lanSecretaryResultSnapshots.get(tournamentId)?.values() || []) {
          res.write(`event: secretary-result\n`);
          res.write(`data: ${JSON.stringify(result)}\n\n`);
        }
        const heartbeatId = setInterval(() => res.write(": heartbeat\n\n"), 10000);
        req.on("close", () => {
          clearInterval(heartbeatId);
          lanSecretaryResultClients.delete(res);
        });
        return;
      }

      const jsonPostRoutes = [
        "/api/match-result",
        "/api/category-medals",
        "/api/live-status",
      ];
      if (req.method === "POST" && jsonPostRoutes.includes(pathname)) {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk.toString();
          if (body.length > 1024 * 1024) req.destroy();
        });
        req.on("end", () => {
          try {
            const data = JSON.parse(body);
            if (pathname === "/api/live-status") {
              const matId = String(data.matId || "1");
              if (!/^[A-Za-z0-9_-]{1,32}$/.test(matId) || !data.current?.name) {
                throw new Error("Thiếu mã thảm hoặc nội dung đang thi đấu");
              }
              const liveRow = lanLiveStatusStore.upsert(data);
              broadcastLanLiveStatuses(liveRow);
              if (mainWindow)
                mainWindow.webContents.send("lan:live-status", liveRow);
              res.writeHead(200, {
                "Content-Type": "application/json; charset=utf-8",
              });
              res.end(JSON.stringify({ success: true, data: liveRow }));
              return;
            }

            if (mainWindow)
              mainWindow.webContents.send("lan:receive-result", data);
            broadcastLanSecretaryResult(data);
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
            });
            res.end(JSON.stringify({ success: true }));
          } catch (error) {
            res.writeHead(400, {
              "Content-Type": "application/json; charset=utf-8",
            });
            res.end(
              JSON.stringify({
                success: false,
                error: error.message || "Dữ liệu không hợp lệ",
              }),
            );
          }
        });
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({ success: false, error: "Không tìm thấy đường dẫn" }),
      );
    });
    lanServer.listen(3000, "0.0.0.0", () => {
      console.log("LAN Score Server running on port 3000");
    });

    lanServer.on("error", (err) => {
      console.error("LAN Server error:", err);
      lanServer = null;
    });

    return { success: true, ip: getLocalIp() };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle("lan:stopServer", () => {
  if (lanServer) {
    for (const window of tvDisplayWindows.values()) {
      if (!window.isDestroyed()) window.close();
    }
    tvDisplayWindows.clear();
    for (const client of lanLiveStatusClients.keys()) client.end();
    lanLiveStatusClients.clear();
    for (const client of lanSecretaryResultClients.keys()) client.end();
    lanSecretaryResultClients.clear();
    lanSecretaryResultSnapshots.clear();
    lanLiveStatusStore.clear();
    lanCheckInAccess = { enabled: false, pin: "", tournamentId: "" };
    lanCheckInSessions.clear();
    lanCheckInLoginAttempts.clear();
    lanServer.close();
    lanServer = null;
    return { success: true };
  }
  return { success: true, message: "Máy chủ chưa chạy" };
});
// =============================================
// IPC Handlers cho Kata Receive Server
// =============================================

ipcMain.handle("kata-receive:start", (event, { matId, pin }) => {
  return startKataReceiveServer(matId, pin);
});

ipcMain.handle("kata-receive:stop", () => {
  stopKataReceiveServer();
  return { success: true };
});

ipcMain.handle("kata-receive:getStatus", () => {
  return {
    running: kataReceiveServer !== null,
    ip: getLocalIp(),
    port: 3002,
    matId: kataReceiveState.matId,
    pin: kataReceiveState.pin,
    matchCount: kataReceiveState.matches.length,
  };
});

ipcMain.handle("kata-receive:updateMatches", (event, matches) => {
  kataReceiveState.matches = (matches || []).map((m) => ({
    id: m.id,
    matchCode: m.matchCode || "",
    roundName: m.roundName || "",
    categoryId: m.categoryId || "",
    categoryName: m.categoryName || "",
    ageGroup: m.ageGroup || "",
    round: Number(m.round) || 1,
    isFinal: !!m.isFinal,
    previousKatas1: Array.isArray(m.previousKatas1) ? m.previousKatas1 : [],
    previousKatas2: Array.isArray(m.previousKatas2) ? m.previousKatas2 : [],
    kataOptions: Array.isArray(m.kataOptions) ? m.kataOptions : [],
    isCompleted: !!m.isCompleted,
    athlete1: m.athlete1
      ? { id: m.athlete1.id, name: m.athlete1.name, club: m.athlete1.club }
      : null,
    athlete2: m.athlete2
      ? { id: m.athlete2.id, name: m.athlete2.name, club: m.athlete2.club }
      : null,
    kata1: m.kata1 || "",
    kata2: m.kata2 || "",
  }));
  kataReceiveState.revision += 1;
  return { success: true, revision: kataReceiveState.revision };
});

ipcMain.handle("kata-receive:lockMatch", (event, matchId) => {
  kataReceiveState.lockedMatchIds.clear();
  if (matchId) kataReceiveState.lockedMatchIds.add(matchId);
  kataReceiveState.revision += 1;
  return { success: true, revision: kataReceiveState.revision };
});

ipcMain.handle("kata-receive:unlockMatch", (event, matchId) => {
  kataReceiveState.lockedMatchIds.delete(matchId);
  kataReceiveState.revision += 1;
  return { success: true, revision: kataReceiveState.revision };
});

// =============================================
// IPC Handlers cho Vector PDF Export (printToPDF)
// =============================================

/**
 * Helper: Write HTML to a temp file and return file:// URL.
 * We use temp files instead of data: URLs because base64 data URLs
 * have a size limit in Chromium (~2MB) and bracket HTML with embedded
 * base64 images easily exceeds this.
 */
function writeTempHtml(htmlContent) {
  const tmpDir = path.join(os.tmpdir(), "karate-pdf-export");
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });
  const tmpFile = path.join(
    tmpDir,
    `bracket_${Date.now()}_${Math.random().toString(36).slice(2)}.html`,
  );
  fs.writeFileSync(tmpFile, htmlContent, "utf-8");
  return tmpFile;
}

function cleanupTempFile(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (e) {
    /* ignore */
  }
}

/**
 * Render bracket HTML in a hidden BrowserWindow and export to PDF.
 * Key: We measure the ACTUAL rendered content size INSIDE the hidden window
 * using executeJavaScript, then set the PDF page to match exactly.
 * This prevents any shrinking or mismatched scaling.
 */
ipcMain.handle(
  "pdf:printBracket",
  async (event, { htmlContent, widthMM, heightMM, filename, pageFormat, dialogTitle }) => {
    let tmpFile = null;
    try {
      const result = await dialog.showSaveDialog(mainWindow, {
        title: dialogTitle || "Lưu sơ đồ thi đấu PDF",
        defaultPath: filename || "so_do_thi_dau.pdf",
        filters: [{ name: "PDF File", extensions: ["pdf"] }],
      });

      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true };
      }

      if (pageFormat === "A4") {
        const printWin = new BrowserWindow({
          show: false,
          width: 900,
          height: 1200,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            offscreen: true,
          },
        });
        tmpFile = writeTempHtml(htmlContent);
        await printWin.loadFile(tmpFile);
        await new Promise((resolve) => setTimeout(resolve, 400));
        const pdfBuffer = await printWin.webContents.printToPDF({
          printBackground: true,
          pageSize: "A4",
          landscape: false,
          margins: { top: 0.35, bottom: 0.35, left: 0.35, right: 0.35 },
          preferCSSPageSize: true,
        });
        printWin.close();
        cleanupTempFile(tmpFile);
        fs.writeFileSync(result.filePath, pdfBuffer);
        return { success: true, filePath: result.filePath };
      }

      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true };
      }

      // Create hidden window — very wide so content never wraps
      const printWin = new BrowserWindow({
        show: false,
        width: 4000,
        height: 3000,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          offscreen: true,
        },
      });

      // Write HTML to temp file and load
      tmpFile = writeTempHtml(htmlContent);
      await printWin.loadFile(tmpFile);

      // Wait for content to fully render
      await new Promise((resolve) => setTimeout(resolve, 1200));

      // Measure ACTUAL content size inside the hidden window (in CSS px)
      const measured = await printWin.webContents.executeJavaScript(`
      (function() {
        var el = document.querySelector('.pdf-bracket');
        if (!el) return JSON.stringify({ width: document.body.scrollWidth, height: document.body.scrollHeight });
        return JSON.stringify({
          width: el.offsetWidth,
          height: el.offsetHeight
        });
      })()
    `);
      const contentSize = JSON.parse(measured);

      // A3 landscape: 420x297mm
      const A3_W_IN = 420 / 25.4;
      const A3_H_IN = 297 / 25.4;
      const MARGIN_IN = 0.15;
      const printableW_px = (A3_W_IN - MARGIN_IN * 2) * 96;
      const printableH_px = (A3_H_IN - MARGIN_IN * 2) * 96;

      // Compute zoom to fit content into A3 (scale uniformly, no 2nd blank page)
      const zoomX = printableW_px / contentSize.width;
      const zoomY = printableH_px / contentSize.height;
      const zoom = Math.min(zoomX, zoomY);
      const zoomPct = (zoom * 100).toFixed(3) + "%";

      // Apply CSS zoom + overflow:hidden to enforce single-page
      await printWin.webContents.executeJavaScript(`
      (function() {
        var el = document.querySelector('.pdf-bracket') || document.body.firstElementChild;
        if (el) el.style.zoom = '${zoomPct}';
        document.body.style.overflow = 'hidden';
        document.body.style.margin = '0';
        document.body.style.padding = '0';
        document.documentElement.style.overflow = 'hidden';
      })()
    `);
      await new Promise((resolve) => setTimeout(resolve, 400));

      // Always output single A3 landscape page
      const pdfBuffer = await printWin.webContents.printToPDF({
        printBackground: true,
        pageSize: { width: A3_W_IN, height: A3_H_IN },
        margins: {
          top: MARGIN_IN,
          bottom: MARGIN_IN,
          left: MARGIN_IN,
          right: MARGIN_IN,
        },
        scale: 1,
      });

      printWin.close();
      cleanupTempFile(tmpFile);

      fs.writeFileSync(result.filePath, pdfBuffer);
      return { success: true, filePath: result.filePath };
    } catch (error) {
      if (tmpFile) cleanupTempFile(tmpFile);
      console.error("Error in pdf:printBracket:", error);
      return { success: false, error: error.message };
    }
  },
);

/**
 * Render multiple bracket HTML pages into a single merged PDF.
 * Each page is measured individually in its hidden window.
 */
async function renderBracketPagesToPdfBytes(pages, tmpFiles, onPageDone) {
  const mergedPdf = await PDFDocument.create();

  // A3 landscape constants
  const A3_W_IN = 420 / 25.4;
  const A3_H_IN = 297 / 25.4;
  const MARGIN_IN = 0.2;
  const printableW_px = (A3_W_IN - MARGIN_IN * 2) * 96;
  const printableH_px = (A3_H_IN - MARGIN_IN * 2) * 96;

  for (let i = 0; i < pages.length; i++) {
    const { htmlContent } = pages[i];

    const printWin = new BrowserWindow({
      show: false,
      width: 4000,
      height: 3000,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        offscreen: true,
      },
    });

    try {
      const tmpFile = writeTempHtml(htmlContent);
      tmpFiles.push(tmpFile);
      await printWin.loadFile(tmpFile);
      await new Promise((resolve) => setTimeout(resolve, 1200));

      // Measure content size
      const measured = await printWin.webContents.executeJavaScript(`
        (function() {
          var el = document.querySelector('.pdf-bracket');
          if (!el) return JSON.stringify({ width: document.body.scrollWidth, height: document.body.scrollHeight });
          return JSON.stringify({
            width: el.offsetWidth,
            height: el.offsetHeight
          });
        })()
      `);
      const contentSize = JSON.parse(measured);

      // Compute zoom to fit content into A3 (scale uniformly, no 2nd blank page)
      const zoomX = printableW_px / contentSize.width;
      const zoomY = printableH_px / contentSize.height;
      const zoom = Math.min(zoomX, zoomY);
      const zoomPct = (zoom * 100).toFixed(3) + "%";

      // Apply CSS zoom + overflow:hidden to enforce single-page output
      await printWin.webContents.executeJavaScript(`
        (function() {
          var el = document.querySelector('.pdf-bracket') || document.body.firstElementChild;
          if (el) el.style.zoom = '${zoomPct}';
          document.body.style.overflow = 'hidden';
          document.body.style.margin = '0';
          document.body.style.padding = '0';
          document.documentElement.style.overflow = 'hidden';
        })()
      `);
      await new Promise((resolve) => setTimeout(resolve, 400));

      const pdfBuffer = await printWin.webContents.printToPDF({
        printBackground: true,
        pageSize: { width: A3_W_IN, height: A3_H_IN },
        margins: {
          top: MARGIN_IN,
          bottom: MARGIN_IN,
          left: MARGIN_IN,
          right: MARGIN_IN,
        },
        scale: 1,
      });

      // Merge this page into the combined PDF
      const pagePdf = await PDFDocument.load(pdfBuffer);
      const copiedPages = await mergedPdf.copyPages(
        pagePdf,
        pagePdf.getPageIndices(),
      );
      copiedPages.forEach((page) => mergedPdf.addPage(page));
    } finally {
      if (!printWin.isDestroyed()) printWin.close();
    }

    if (typeof onPageDone === "function") {
      onPageDone(i + 1);
    }
  }

  return mergedPdf.save();
}

ipcMain.handle("pdf:printBracketMulti", async (event, { pages, filename }) => {
  const tmpFiles = [];
  try {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: "Lưu tất cả sơ đồ thi đấu PDF",
      defaultPath: filename || "tat_ca_so_do.pdf",
      filters: [{ name: "PDF File", extensions: ["pdf"] }],
    });

    if (result.canceled || !result.filePath) {
      return { success: false, canceled: true };
    }

    const mergedBytes = await renderBracketPagesToPdfBytes(
      pages,
      tmpFiles,
      (current) => {
        if (mainWindow && mainWindow.webContents) {
          mainWindow.webContents.send("pdf:progress", {
            current,
            total: pages.length,
          });
        }
      },
    );

    // Cleanup temp files
    tmpFiles.forEach((f) => cleanupTempFile(f));

    fs.writeFileSync(result.filePath, Buffer.from(mergedBytes));
    return {
      success: true,
      filePath: result.filePath,
      pageCount: pages.length,
    };
  } catch (error) {
    tmpFiles.forEach((f) => cleanupTempFile(f));
    console.error("Error in pdf:printBracketMulti:", error);
    return { success: false, error: error.message };
  }
});

// Choose one folder and render multiple multi-page bracket PDFs into it.
ipcMain.handle("pdf:printBracketBatch", async (event, { batches, folderName }) => {
  const tmpFiles = [];
  try {
    if (!Array.isArray(batches) || batches.length === 0) {
      return { success: false, error: "Danh sách PDF xuất không hợp lệ." };
    }

    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Chọn thư mục lưu các file PDF",
      defaultPath: app.getPath("documents"),
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true };
    }

    const exportDirectory = createBatchExportDirectory(
      result.filePaths[0],
      folderName || "Sigma_Theo_CLB",
    );
    const totalPages = batches.reduce(
      (sum, batch) => sum + (Array.isArray(batch?.pages) ? batch.pages.length : 0),
      0,
    );
    let completedPages = 0;

    for (let index = 0; index < batches.length; index += 1) {
      const batch = batches[index] || {};
      const pages = Array.isArray(batch.pages) ? batch.pages : [];
      if (pages.length === 0) continue;

      const mergedBytes = await renderBracketPagesToPdfBytes(
        pages,
        tmpFiles,
        () => {
          completedPages += 1;
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("pdf:progress", {
              current: completedPages,
              total: Math.max(totalPages, 1),
            });
          }
        },
      );

      const fileName = sanitizeExportFileName(
        batch.filename,
        `CLB_${index + 1}_sigma.pdf`,
      );
      fs.writeFileSync(path.join(exportDirectory, fileName), Buffer.from(mergedBytes));
    }

    tmpFiles.forEach((f) => cleanupTempFile(f));
    return {
      success: true,
      directoryPath: exportDirectory,
      fileCount: batches.length,
      pageCount: totalPages,
    };
  } catch (error) {
    tmpFiles.forEach((f) => cleanupTempFile(f));
    console.error("Error in pdf:printBracketBatch:", error);
    return { success: false, error: error.message };
  }
});

// Khi Electron sẵn sàng
// Choose one folder and render each HTML document as an independent A4 PDF.
ipcMain.handle("pdf:printHtmlBatch", async (event, { documents, folderName }) => {
  const tmpFiles = [];
  try {
    if (!Array.isArray(documents) || documents.length === 0 || documents.length > 500) {
      return { success: false, error: "Danh sách PDF xuất không hợp lệ." };
    }

    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Chọn thư mục lưu các file PDF",
      defaultPath: app.getPath("documents"),
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true };
    }

    const exportDirectory = createBatchExportDirectory(result.filePaths[0], folderName);
    for (let index = 0; index < documents.length; index += 1) {
      const document = documents[index] || {};
      const printWin = new BrowserWindow({
        show: false,
        width: 1200,
        height: 1600,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          offscreen: true,
        },
      });

      try {
        const tmpFile = writeTempHtml(String(document.htmlContent || ""));
        tmpFiles.push(tmpFile);
        await printWin.loadFile(tmpFile);
        await new Promise((resolve) => setTimeout(resolve, 500));
        const pdfBuffer = await printWin.webContents.printToPDF({
          printBackground: true,
          pageSize: "A4",
          landscape: false,
          margins: { top: 0.35, bottom: 0.35, left: 0.35, right: 0.35 },
          preferCSSPageSize: true,
        });
        const fileName = sanitizeExportFileName(document.name, `CLB_${index + 1}.pdf`);
        fs.writeFileSync(path.join(exportDirectory, fileName), pdfBuffer);
      } finally {
        if (!printWin.isDestroyed()) printWin.close();
      }

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("pdf:progress", {
          current: index + 1,
          total: documents.length,
        });
      }
    }

    tmpFiles.forEach((filePath) => cleanupTempFile(filePath));
    return {
      success: true,
      directoryPath: exportDirectory,
      fileCount: documents.length,
    };
  } catch (error) {
    tmpFiles.forEach((filePath) => cleanupTempFile(filePath));
    console.error("Error in pdf:printHtmlBatch:", error);
    return { success: false, error: error.message };
  }
});

app.whenReady().then(() => {
  // Khởi tạo SQLite Database
  const userDataPath = app.getPath("userData");
  dbService.initDatabase(userDataPath);

  createWindow();

  // Cấu hình cập nhật
  autoUpdater.autoDownload = false; // Không tự động tải, hỏi người dùng trước

  autoUpdater.on("update-available", (info) => {
    dialog
      .showMessageBox(mainWindow, {
        type: "info",
        title: "Có bản cập nhật mới",
        message: `Đã có phiên bản mới (${info.version}). Bạn có muốn tải xuống và cập nhật ngay không?`,
        buttons: ["Tải xuống", "Để sau"],
      })
      .then((result) => {
        if (result.response === 0) {
          autoUpdater.downloadUpdate();
        }
      });
  });

  autoUpdater.on("update-not-available", () => {
    console.log("Đang sử dụng phiên bản mới nhất.");
  });

  autoUpdater.on("error", (err) => {
    console.error("Lỗi hệ thống cập nhật:", err);
  });

  autoUpdater.on("update-downloaded", () => {
    dialog
      .showMessageBox(mainWindow, {
        type: "info",
        title: "Đã tải xong bản cập nhật",
        message:
          "Bản cập nhật đã tải xong. Ứng dụng sẽ khởi động lại để cài đặt.",
        buttons: ["Cài đặt ngay", "Để sau"],
      })
      .then((result) => {
        if (result.response === 0) {
          autoUpdater.quitAndInstall();
        }
      });
  });

  if (!isDev) {
    setTimeout(() => {
      autoUpdater.checkForUpdates();
    }, 1500);
  }

  // macOS: Tạo lại window khi click vào dock icon
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

// Thoát khi tất cả windows đóng (trừ macOS)
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    dbService.closeDatabase();
    app.quit();
  }
});

app.on("before-quit", () => {
  dbService.closeDatabase();
});

// Xử lý lỗi
process.on("uncaughtException", (error) => {
  console.error("Uncaught Exception:", error);
});
