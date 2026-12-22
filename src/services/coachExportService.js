/**
 * Coach Export Service
 * Xuất file Excel cho HLV gửi Admin
 */
import * as XLSX from "xlsx";

/**
 * Xuất dữ liệu VĐV ra file Excel
 */
export async function exportToExcel(data) {
  const includeSchoolFields = Boolean(data.isSchoolTournament) || (data.athletes || []).some((a) => a.school || a.athleteClass || a.className);
  // Tạo workbook
  const wb = XLSX.utils.book_new();

  // Sheet 1: Thông tin chung
  const allCoaches = [data.coachName, ...(data.additionalCoaches || [])].filter(Boolean);
  const infoData = [
    ["DANH SÁCH VĐV"],
    [""],
    ["Mã giải đấu:", data.tournamentId],
    ["Tên giải đấu:", data.tournamentName],
    ["Tên HLV:", data.coachName],
    ["HLV phụ:", (data.additionalCoaches || []).filter(Boolean).join(", ")],
    ["Tên CLB:", data.clubName || ""],
    ["Trưởng đoàn:", data.teamLeaderName || ""],
    ["Tổng số HLV:", allCoaches.length],
    ["Thời gian xuất:", new Date(data.exportTime).toLocaleString("vi-VN")],
    ["Số VĐV:", data.athletes.length],
    [""],
  ];

  const infoSheet = XLSX.utils.aoa_to_sheet(infoData);
  XLSX.utils.book_append_sheet(wb, infoSheet, "Thông tin");

  // Sheet 2: Danh sách VĐV
  const athleteHeaders = [
    "STT",
    "Mã VĐV K-SPORT",
    "Tên file ảnh thẻ",
    "Họ tên",
    "Ngày sinh",
    "Giới tính",
    "CLB",
    ...(includeSchoolFields ? ["Trường", "Lớp"] : []),
    "Nội dung",
    "Cân nặng (kg)",
    "Đồng đội",
    "Mã đội",
    "Hạt giống",
  ];
  const athleteRows = data.athletes.map((a, i) => {
    let birthDisplay = "";
    if (a.birthDate) {
      const [y, m, d] = a.birthDate.split("-");
      birthDisplay = `${d}/${m}/${y}`;
    } else if (a.birthYear) {
      birthDisplay = String(a.birthYear);
    }
    return [
      i + 1,
      a.athleteId || "",
      a.photoFileName || "",
      a.name,
      birthDisplay,
      a.gender === "male" ? "Nam" : (a.gender === "female" ? "Nữ" : "—"),
      a.club || data.clubName || "",
      ...(includeSchoolFields ? [a.school || "", a.athleteClass || a.className || ""] : []),
      a.eventName,
      a.weight || "",
      a.isTeam ? "Có" : "Không",
      a.teamCode || "",
      a.seed || "",
    ];
  });

  const athleteData = [athleteHeaders, ...athleteRows];
  const athleteSheet = XLSX.utils.aoa_to_sheet(athleteData);

  // Set column widths
  athleteSheet["!cols"] = [
    { wch: 5 }, // STT
    { wch: 38 }, // Mã VĐV K-SPORT
    { wch: 30 }, // Tên file ảnh thẻ
    { wch: 25 }, // Họ tên
    { wch: 12 }, // Ngày sinh
    { wch: 10 }, // Giới tính
    { wch: 25 }, // CLB
    ...(includeSchoolFields ? [{ wch: 24 }, { wch: 12 }] : []),
    { wch: 30 }, // Nội dung
    { wch: 12 }, // Cân nặng
    { wch: 10 }, // Đồng đội
    { wch: 12 }, // Mã đội
    { wch: 10 }, // Hạt giống
  ];

  XLSX.utils.book_append_sheet(wb, athleteSheet, "Danh sách VĐV");

  // Sheet 3: Dữ liệu JSON (để Admin import)
  // Xử lý chia nhỏ JSON nếu quá 30,000 ký tự (giới hạn của Excel cell)
  const jsonStr = JSON.stringify(data);
  const CHUNK_SIZE = 30000;
  const jsonChunks = [];
  for (let i = 0; i < jsonStr.length; i += CHUNK_SIZE) {
    jsonChunks.push([jsonStr.substring(i, i + CHUNK_SIZE)]);
  }

  const jsonSheetContent = [
    ["JSON_DATA_CHUNKS"],
    ...jsonChunks
  ];

  const jsonSheet = XLSX.utils.aoa_to_sheet(jsonSheetContent);
  XLSX.utils.book_append_sheet(wb, jsonSheet, "Data");

  // Xuất file
  const suggestedName = `VDV_${
    data.clubName || data.coachName || "HLV"
  }_${formatDate(new Date())}.xlsx`;

  // Kiểm tra Electron API
  if (window.electronAPI?.saveExportFile) {
    const buffer = XLSX.write(wb, { bookType: "xlsx", type: "array" });
    return await window.electronAPI.saveExportFile(
      Array.from(new Uint8Array(buffer)),
      suggestedName,
      "xlsx"
    );
  }

  // Fallback browser download
  XLSX.writeFile(wb, suggestedName);
  return { success: true };
}

/**
 * Hàm chính để xuất file
 */
export async function exportCoachData(data, format = "excel") {
  return await exportToExcel(data);
}

/**
 * Định dạng ngày tháng
 */
function formatDate(date) {
  const d = new Date(date);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hours = String(d.getHours()).padStart(2, "0");
  const minutes = String(d.getMinutes()).padStart(2, "0");
  return `${year}${month}${day}_${hours}${minutes}`;
}

export default {
  exportToExcel,
  exportCoachData,
};
