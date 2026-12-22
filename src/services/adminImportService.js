/**
 * Admin Import Service
 * Import file từ HLV (JSON/Excel)
 */
import * as XLSX from 'xlsx';
import JSZip from 'jszip';

/**
 * Mở và đọc file từ HLV
 */
export async function importCoachFile() {
  // Kiểm tra Electron API
  if (window.electronAPI?.openImportFile) {
    const result = await window.electronAPI.openImportFile();
    
    if (!result.success) {
      return result;
    }
    
    if (result.fileType === 'json') {
      return parseJsonFile(result.content);
    } else {
      return result.fileType === 'zip' ? await parseRegistrationPackage(result.content) : parseExcelFile(result.content);
    }
  }
  
  // Browser fallback
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,.xlsx,.zip';
    
    input.onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) {
        resolve({ success: false, canceled: true });
        return;
      }
      
      try {
        const ext = file.name.split('.').pop().toLowerCase();
        
        if (ext === 'json') {
          const content = await file.text();
          resolve(parseJsonFile(content));
        } else {
          const buffer = await file.arrayBuffer();
          resolve(ext === 'zip' ? await parseRegistrationPackage(buffer) : parseExcelFile(buffer));
        }
      } catch (error) {
        resolve({ success: false, error: error.message });
      }
    };
    
    input.click();
  });
}

// A registration package contains one .xlsx file plus optional card photos.
// Photos remain separate from the spreadsheet to keep the roster editable and
// avoid Excel image corruption/size limits.
async function parseRegistrationPackage(content) {
  try {
    const bytes = typeof content === 'string'
      ? Uint8Array.from(atob(content), (char) => char.charCodeAt(0)).buffer
      : content;
    const zip = await JSZip.loadAsync(bytes);
    const workbooks = Object.values(zip.files).filter((file) => !file.dir && /\.xlsx$/i.test(file.name));
    if (workbooks.length !== 1) return { success: false, error: 'Gói ZIP phải có đúng một file Excel (.xlsx).' };
    const workbookBuffer = await workbooks[0].async('arraybuffer');
    const parsed = parseExcelFile(workbookBuffer);
    if (!parsed.success) return parsed;
    const photoFiles = {};
    for (const file of Object.values(zip.files)) {
      if (file.dir || !/\.(jpe?g|png|webp)$/i.test(file.name)) continue;
      photoFiles[file.name.split('/').pop()] = {
        name: file.name.split('/').pop(),
        type: /\.png$/i.test(file.name) ? 'image/png' : /\.webp$/i.test(file.name) ? 'image/webp' : 'image/jpeg',
        data: await file.async('base64'),
      };
    }
    return { ...parsed, fileType: 'registration-package', photoFiles };
  } catch (error) {
    return { success: false, error: `Gói ZIP không hợp lệ: ${error.message}` };
  }
}

/**
 * Parse file JSON từ HLV
 */
function parseJsonFile(content) {
  try {
    const data = JSON.parse(content);
    
    // Validate required fields
    if (!data.tournamentId) {
      return { success: false, error: 'File không có Tournament ID' };
    }
    
    if (!data.coachName) {
      return { success: false, error: 'File không có tên HLV/CLB' };
    }
    
    if (!Array.isArray(data.athletes)) {
      return { success: false, error: 'File không có danh sách VĐV' };
    }
    
    // Ensure teamLeaderName and additionalCoaches exist
    if (!data.teamLeaderName) data.teamLeaderName = '';
    if (!Array.isArray(data.additionalCoaches)) data.additionalCoaches = [];
    
    // Check if late submission
    const exportTime = new Date(data.exportTime);
    const isLate = false; // TODO: Compare with tournament endTime
    
    return {
      success: true,
      data,
      isLate,
      fileType: 'json'
    };
  } catch (error) {
    return { success: false, error: 'File JSON không hợp lệ: ' + error.message };
  }
}

/**
 * Parse file Excel từ HLV
 */
function parseExcelFile(content) {
  try {
    // Decode base64 if from Electron
    let data;
    if (typeof content === 'string') {
      const binary = atob(content);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      data = bytes.buffer;
    } else {
      data = content;
    }
    
    const workbook = XLSX.read(data, { type: 'array' });
    
    // Try to find Data sheet with JSON
    if (workbook.SheetNames.includes('Data')) {
      const dataSheet = workbook.Sheets['Data'];
      const jsonData = XLSX.utils.sheet_to_json(dataSheet, { header: 1 });
      
      if (jsonData.length >= 2) {
        if (jsonData[0][0] === 'JSON_DATA') {
          try {
            const parsedData = JSON.parse(jsonData[1][0]);
            return parseJsonFile(JSON.stringify(parsedData));
          } catch (e) {
            // Continue to manual parsing
          }
        } else if (jsonData[0][0] === 'JSON_DATA_CHUNKS') {
          try {
            // Reassemble chunks
            const fullJson = jsonData.slice(1).map(row => row[0]).join('');
            return parseJsonFile(fullJson);
          } catch (e) {
            // Continue to manual parsing
          }
        }
      }
    }
    
    // Manual parsing from athlete sheet
    const athleteSheet = workbook.Sheets['Danh sách VĐV'] || workbook.Sheets[workbook.SheetNames[1]];
    if (!athleteSheet) {
      return { success: false, error: 'Không tìm thấy sheet danh sách VĐV' };
    }
    
    const rows = XLSX.utils.sheet_to_json(athleteSheet, { header: 1 });
    const headers = (rows[0] || []).map((value) =>
      String(value || "")
        .trim()
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/đ/g, "d")
    );
    const findColumn = (terms, fallback) => {
      const index = headers.findIndex((header) => terms.some((term) => header.includes(term)));
      return index >= 0 ? index : fallback;
    };
    const findOptionalColumn = (terms) =>
      headers.findIndex((header) => terms.some((term) => header.includes(term)));
    const nameCol = findColumn(["ho ten", "ten vdv", "name"], 1);
    const birthCol = findColumn(["ngay sinh", "nam sinh", "birth"], 2);
    const genderCol = findColumn(["gioi tinh", "gender"], 3);
    const clubCol = findColumn(["clb", "don vi", "club"], 4);
    const schoolCol = findOptionalColumn(["truong", "school"]);
    const classCol = findOptionalColumn(["lop", "class"]);
    const eventCol = findColumn(["noi dung", "event"], 5);
    const weightCol = findColumn(["can nang", "weight", "kg"], 6);
    const teamCol = findColumn(["dong doi"], 7);
    const teamCodeCol = findOptionalColumn(["ma doi", "team code", "teamcode"]);
    const seedCol = findColumn(["hat giong", "seed"], 9);
    const athleteIdCol = findOptionalColumn(["ma vdv k-sport", "athlete id", "athleteid"]);
    const photoFileNameCol = findOptionalColumn(["ten file anh the", "anh the", "photo file", "photo"]);
    
    // Skip header row
    const athletes = [];
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row[nameCol]) continue; // Skip empty rows
      
      athletes.push({
        name: row[nameCol],
        birthYear: parseInt(row[birthCol]) || null,
        gender: row[genderCol] === 'Nam' ? 'male' : 'female',
        club: row[clubCol] || '',
        school: schoolCol >= 0 ? String(row[schoolCol] ?? '').trim() : '',
        athleteClass: classCol >= 0 ? String(row[classCol] ?? '').trim() : '',
        eventName: row[eventCol] || '',
        weight: row[weightCol] ? parseFloat(row[weightCol]) : undefined,
        isTeam: String(row[teamCol] || '').trim().toLowerCase() === 'có',
        teamCode: teamCodeCol >= 0 ? String(row[teamCodeCol] ?? '').trim() : '',
        seed: row[seedCol] || null,
        athleteId: athleteIdCol >= 0 && row[athleteIdCol] ? String(row[athleteIdCol]).trim() : null,
        photoFileName: photoFileNameCol >= 0 && row[photoFileNameCol] ? String(row[photoFileNameCol]).trim() : ''
      });
    }
    
    // Try to get info from first sheet
    const infoSheet = workbook.Sheets['Thông tin'] || workbook.Sheets[workbook.SheetNames[0]];
    let tournamentId = '';
    let coachName = '';
    let clubName = '';
    let teamLeaderName = '';
    let additionalCoachesStr = '';
    let exportTime = new Date().toISOString();
    
    if (infoSheet) {
      const infoRows = XLSX.utils.sheet_to_json(infoSheet, { header: 1 });
      for (const row of infoRows) {
        if (row[0] === 'Mã giải đấu:') tournamentId = row[1];
        if (row[0] === 'HLV / CLB:' || row[0] === 'Tên HLV:') coachName = row[1];
        if (row[0] === 'Tên CLB:') clubName = row[1] || '';
        if (row[0] === 'Trưởng đoàn:') teamLeaderName = row[1] || '';
        if (row[0] === 'HLV phụ:') additionalCoachesStr = row[1] || '';
        if (row[0] === 'Thời gian xuất:') {
          // Try to parse Vietnamese date format
          exportTime = row[1];
        }
      }
    }
    
    const additionalCoaches = additionalCoachesStr 
      ? additionalCoachesStr.split(',').map(s => s.trim()).filter(Boolean)
      : [];
    
    return {
      success: true,
      data: {
        tournamentId,
        coachName,
        clubName,
        teamLeaderName,
        additionalCoaches,
        exportTime,
        athletes
      },
      isLate: false,
      fileType: 'xlsx'
    };
  } catch (error) {
    return { success: false, error: 'File Excel không hợp lệ: ' + error.message };
  }
}

/**
 * Validate imported athletes against tournament events
 */
export function validateImportedAthletes(athletes, events) {
  const validAthletes = [];
  const errors = [];
  
  athletes.forEach((athlete, index) => {
    const athleteErrors = [];
    
    if (!athlete.name) {
      athleteErrors.push('Thiếu họ tên');
    }
    
    if (!athlete.birthYear) {
      athleteErrors.push('Thiếu năm sinh');
    }
    
    if (!athlete.eventName) {
      athleteErrors.push('Chưa chọn nội dung');
    } else {
      const event = events.find(e => e.name === athlete.eventName);
      if (!event) {
        athleteErrors.push(`Nội dung "${athlete.eventName}" không tồn tại trong giải đấu`);
      }
    }
    
    if (athleteErrors.length > 0) {
      errors.push({
        row: index + 1,
        name: athlete.name || 'Không tên',
        errors: athleteErrors
      });
    } else {
      validAthletes.push(athlete);
    }
  });
  
  return { validAthletes, errors };
}

export default {
  importCoachFile,
  validateImportedAthletes
};
