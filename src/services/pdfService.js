import jsPDF from "jspdf";
import html2canvas from "html2canvas";
import JSZip from "jszip";
import { isTrialLicense, getCurrentLicense } from "./licenseService";
import { BRONZE_MODES, resolveBronzeMode } from "../domain/bronzeMode.js";
import packageJson from "../../package.json";

/**
 * PDF Export Service - Client-side
 * 
 * PRIMARY: Electron printToPDF (vector, custom page size, no shrinking)
 * FALLBACK: jsPDF + html2canvas (raster, for browser-only mode)
 * 
 * Theme: SportData Replica (Gradient backgrounds, Header with Logo, Referees Table)
 */

const DEFAULT_SPLIT_THRESHOLD = 20; // Mặc định chia nhánh khi > 20 VĐV
const RENDER_SCALE = 4; // Render siêu nét (dùng cho fallback)

// 1px ≈ 0.2646mm (at 96 DPI)
const PX_TO_MM = 25.4 / 96;
// Minimum page dimensions (mm) - at least A4 landscape
const MIN_PAGE_WIDTH_MM = 297;
const MIN_PAGE_HEIGHT_MM = 210;
// Padding added around content (mm)
const PAGE_PADDING_MM = 10;

/**
 * Check if Electron's printToPDF API is available
 */
function isElectronPdfAvailable() {
  return !!(window.electronAPI && window.electronAPI.pdf && window.electronAPI.pdf.printBracket);
}

/**
 * Convert an image URL to a base64 data URL.
 * This is needed because the hidden BrowserWindow (loaded via data: URL)
 * cannot resolve relative or file:// image URLs.
 */
function imageToBase64(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'Anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        resolve(canvas.toDataURL('image/png'));
      } catch (e) {
        resolve(url); // fallback: keep original
      }
    };
    img.onerror = () => resolve(''); // return empty on error
    img.src = url;
  });
}

/**
 * Process all <img> tags in HTML string:
 * Convert their src attributes from file:///... or relative URLs to inline base64 data URLs.
 * This ensures images render correctly in the hidden BrowserWindow.
 */
async function processHtmlImages(htmlContent) {
  // Extract all img src values
  const imgRegex = /<img[^>]+src="([^"]+)"[^>]*>/gi;
  const matches = [...htmlContent.matchAll(imgRegex)];
  
  // Collect unique URLs
  const uniqueUrls = [...new Set(matches.map(m => m[1]))];
  
  // Convert each unique URL to base64 (skip ones already base64)
  const urlMap = {};
  for (const url of uniqueUrls) {
    if (url.startsWith('data:')) {
      urlMap[url] = url; // already base64
    } else {
      urlMap[url] = await imageToBase64(url);
    }
  }
  
  // Replace all src values in HTML
  let result = htmlContent;
  for (const [originalUrl, base64Url] of Object.entries(urlMap)) {
    if (base64Url && base64Url !== originalUrl) {
      // Escape special regex characters in URL
      const escaped = originalUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      result = result.replace(new RegExp(escaped, 'g'), base64Url);
    }
  }
  
  return result;
}

/**
 * Measure the natural dimensions (in px) of bracket HTML by rendering in a hidden container.
 * The container is unstyled (no max-width constraints) so the bracket renders at its natural size.
 */
function measureBracketSize(htmlContent) {
  return new Promise((resolve) => {
    const container = document.createElement("div");
    container.style.position = "absolute";
    container.style.left = "-99999px";
    container.style.top = "0";
    container.style.background = "white";
    container.style.padding = "0";
    container.style.display = "inline-block"; // shrink-wrap to content
    container.style.whiteSpace = "nowrap";
    container.innerHTML = htmlContent;
    document.body.appendChild(container);

    // Use requestAnimationFrame to ensure layout is computed
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const width = container.scrollWidth;
        const height = container.scrollHeight;
        document.body.removeChild(container);
        resolve({ width, height });
      });
    });
  });
}

/**
 * Wrap bracket HTML fragment into a full standalone HTML document.
 * Includes @page CSS to remove print margins and set page size.
 */
function wrapAsFullDocument(htmlContent) {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  @page {
    margin: 0;
    size: landscape;
  }
  * {
    scrollbar-width: none !important;
    -ms-overflow-style: none !important;
  }
  ::-webkit-scrollbar { 
    display: none !important;
    width: 0 !important;
    height: 0 !important;
  }
  html, body {
    margin: 0;
    padding: 0;
    background: white;
    overflow: hidden !important;
  }
  body {
    padding: 0;
    display: inline-block; 
    vertical-align: top;
  }
  @media print {
    html, body {
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
  }
</style>
</head>
<body>
${htmlContent}
</body>
</html>`;
}

/**
 * Calculate the custom page size (in mm) from the content's natural pixel dimensions.
 * The page grows to fit the content; never shrinks below A4 landscape.
 */
function calculatePageSize(contentWidthPx, contentHeightPx) {
  // Thêm buffer 5% để đảm bảo content không bị tràn viền gây co nhỏ
  const bufferFactor = 1.05;
  const contentWidthMM = contentWidthPx * PX_TO_MM * bufferFactor + PAGE_PADDING_MM * 2;
  const contentHeightMM = contentHeightPx * PX_TO_MM * bufferFactor + PAGE_PADDING_MM * 2;

  return {
    widthMM: Math.max(MIN_PAGE_WIDTH_MM, Math.ceil(contentWidthMM)),
    heightMM: Math.max(MIN_PAGE_HEIGHT_MM, Math.ceil(contentHeightMM)),
  };
}

// ====================================================================
// FALLBACK: old jsPDF + html2canvas pipeline (raster, for non-Electron)
// ====================================================================

/**
 * Render one bracket HTML to a canvas image (fallback)
 */
async function renderBracketToCanvas(htmlContent) {
  const tempContainer = document.createElement("div");
  tempContainer.style.position = "absolute";
  tempContainer.style.left = "-9999px";
  tempContainer.style.background = "white";
  tempContainer.style.padding = "0";
  tempContainer.innerHTML = htmlContent;
  document.body.appendChild(tempContainer);
  const canvas = await html2canvas(tempContainer, {
    scale: RENDER_SCALE, useCORS: true, allowTaint: true,
    backgroundColor: "#ffffff", logging: false,
    windowWidth: tempContainer.scrollWidth + 40,
    windowHeight: tempContainer.scrollHeight + 40,
  });
  document.body.removeChild(tempContainer);
  return canvas;
}

/**
 * Add a canvas image as a page to a jsPDF (fallback)
 */
function addCanvasPage(pdf, canvas, isFirstPage) {
  const imgWidth = canvas.width;
  const imgHeight = canvas.height;
  
  const orientation = 'landscape';
  const A4_WIDTH = 297;
  const A4_HEIGHT = 210;
  const MARGIN = 10;
  
  const safeWidth = A4_WIDTH - MARGIN * 2;
  const safeHeight = A4_HEIGHT - MARGIN * 2;
  
  const scaleX = safeWidth / (imgWidth / RENDER_SCALE);
  const scaleY = safeHeight / (imgHeight / RENDER_SCALE);
  const scale = Math.min(scaleX, scaleY);
  
  const finalWidth = (imgWidth / RENDER_SCALE) * scale;
  const finalHeight = (imgHeight / RENDER_SCALE) * scale;
  
  const offsetX = MARGIN + (safeWidth - finalWidth) / 2;
  const offsetY = MARGIN + (safeHeight - finalHeight) / 2;
  
  if (isFirstPage) {
    pdf = new jsPDF({ orientation, unit: "mm", format: "a4" });
  } else {
    pdf.addPage("a4", orientation);
  }
  
  pdf.addImage(canvas.toDataURL("image/png", 1.0), "PNG", offsetX, offsetY, finalWidth, finalHeight, undefined, 'FAST');
  
  if (isTrialLicense()) addTrialWatermark(pdf, A4_WIDTH, A4_HEIGHT);
  return pdf;
}

/**
 * Gets the base absolute URL, handling Electron file:// protocol correctly
 */
export function getAppBaseUrl() {
  if (typeof window === 'undefined') return '/';
  let url = window.location.href.split('#')[0].split('?')[0];
  if (url.endsWith('.html')) url = url.substring(0, url.lastIndexOf('/'));
  return url.endsWith('/') ? url : url + '/';
}

/**
 * Get tournament logos array (backward compatible: supports tournamentLogos (new) or systemLogo (old))
 * @param {Object} sponsorLogos
 * @returns {string[]} array of logo data URLs
 */
export function getTournamentLogos(sponsorLogos) {
  if (!sponsorLogos) return [];
  if (sponsorLogos.tournamentLogos && sponsorLogos.tournamentLogos.length > 0) {
    return sponsorLogos.tournamentLogos;
  }
  if (sponsorLogos.systemLogo) return [sponsorLogos.systemLogo];
  return [];
}

/**
 * Get tournament signatures array (backward compatible: supports signatures (new) or signature (old))
 * @param {Object} sponsorLogos
 * @returns {string[]} array of signature data URLs
 */
export function getTournamentSignatures(sponsorLogos) {
  if (!sponsorLogos) return [];
  if (sponsorLogos.signatures && sponsorLogos.signatures.length > 0) {
    return sponsorLogos.signatures;
  }
  if (sponsorLogos.signature) return [sponsorLogos.signature];
  return [];
}

/**
 * Determine how many splits a category needs based on tournament settings
 * @param {Object} category
 * @param {Object} splitSettings - { enabled: bool, threshold: number }
 */
function getSplitCount(category, splitSettings) {
  const athleteCount = category.athletes?.length || 0;
  const threshold = splitSettings?.threshold || DEFAULT_SPLIT_THRESHOLD;

  // Ưu tiên cài đặt riêng của hạng mục nếu có
  if (category.sigmaCount && category.sigmaCount > 1) return category.sigmaCount;
  if (category.sigmaSplitEnabled === false) return 1;
  if (category.sigmaSplitEnabled === true) {
    if (athleteCount <= 1) return 1;
    return Math.max(2, Math.floor(athleteCount / threshold));
  }

  // Nếu không có cài đặt riêng, dùng cài đặt chung của giải
  if (!splitSettings?.enabled) return 1;
  if (athleteCount <= threshold) return 1;
  
  // Ưu tiên chia đôi thay vì chia 3 (Dùng floor để chỉ tạo nhánh mới khi đủ số VĐV cho các nhánh cũ)
  return Math.max(2, Math.floor(athleteCount / threshold));
}

// ====================================================================
// MAIN EXPORT: exportBracketToPDF
// Uses Electron printToPDF (vector) if available, else fallback to raster
// ====================================================================

export async function exportBracketToPDF(
  category,
  tournamentName,
  filename = "so_do_thi_dau.pdf",
  options = {}
) {
  const scheduleInfo = options.scheduleInfo || null;
  const splitSettings = options.splitSettings || null;
  const sponsorLogos = options.sponsorLogos || null;
  const hideTeamMembers = Boolean(options.hideTeamMembers);

  try {
    const originalCursor = document.body.style.cursor;
    document.body.style.cursor = "wait";
    const numSplits = getSplitCount(category, splitSettings);

    // ─── Electron printToPDF path (VECTOR, custom page size) ───
    if (isElectronPdfAvailable()) {
      if (numSplits <= 1) {
        // Single page
        const html = generateBracketHTML(category, tournamentName, scheduleInfo, null, 1, 1, sponsorLogos, hideTeamMembers);
        const processedHtml = await processHtmlImages(html);
        const fullDoc = wrapAsFullDocument(processedHtml);

        const result = await window.electronAPI.pdf.printBracket({
          htmlContent: fullDoc,
          filename,
        });

        document.body.style.cursor = originalCursor;
        if (result.success) {
          alert("Đã xuất PDF thành công!");
        } else if (!result.canceled) {
          alert("Lỗi xuất PDF: " + result.error);
        }
      } else {
        // Multiple splits → merge into one PDF
        const pages = [];
        for (let half = 0; half < numSplits; half++) {
          const splitSchedule = { ...scheduleInfo, splitLabel: `Trận ${half + 1}/${numSplits}` };
          const html = generateBracketHTML(category, tournamentName, splitSchedule, half, half + 1, numSplits, sponsorLogos, hideTeamMembers);
          const processedHtml = await processHtmlImages(html);
          pages.push({
            htmlContent: wrapAsFullDocument(processedHtml),
          });
        }

        const result = await window.electronAPI.pdf.printBracketMulti({
          pages,
          filename,
        });

        document.body.style.cursor = originalCursor;
        if (result.success) {
          alert(`Đã xuất ${result.pageCount} trang PDF thành công!`);
        } else if (!result.canceled) {
          alert("Lỗi xuất PDF: " + result.error);
        }
      }
      return;
    }

    // ─── Fallback: jsPDF + html2canvas (raster) ───
    let pdf = null;

    if (numSplits <= 1) {
      const html = generateBracketHTML(category, tournamentName, scheduleInfo, null, 1, 1, sponsorLogos, hideTeamMembers);
      const canvas = await renderBracketToCanvas(html);
      pdf = addCanvasPage(null, canvas, true);
    } else {
      for (let half = 0; half < numSplits; half++) {
        const splitSchedule = { ...scheduleInfo, splitLabel: `Trận ${half + 1}/${numSplits}` };
        const html = generateBracketHTML(category, tournamentName, splitSchedule, half, half + 1, numSplits, sponsorLogos, hideTeamMembers);
        const canvas = await renderBracketToCanvas(html);
        pdf = half === 0 ? addCanvasPage(null, canvas, true) : addCanvasPage(pdf, canvas, false);
      }
    }

    if (pdf) pdf.save(filename);
    document.body.style.cursor = originalCursor;
  } catch (error) {
    console.error("Lỗi xuất PDF:", error);
    alert("Lỗi xuất PDF: " + error.message);
    document.body.style.cursor = "default";
  }
}

function addTrialWatermark(pdf, pageWidth, pageHeight) {
  pdf.setFontSize(9);
  pdf.setTextColor(150, 150, 150);
  pdf.setFont("helvetica", "italic");
  pdf.text("TRIAL VERSION - PLEASE REGISTER", pageWidth - 5, pageHeight - 5, {
    align: "right",
  });
}

// ====================================================================
// MAIN EXPORT: exportAllBracketsToPDF
// Uses Electron printToPDF (vector) if available, else fallback to raster
// ====================================================================

export async function exportAllBracketsToPDF(
  categories,
  tournamentName = "Giai_dau",
  filename = null,
  schedule = null,
  splitSettings = null,
  sponsorLogos = null,
  onProgress = null,
  options = {}
) {
  const hideTeamMembers = Boolean(options?.hideTeamMembers);
  const categoriesWithBracket = categories.filter((c) => c.bracket);

  const getExportSplitIndexes = (category) => {
    const splitCount = getSplitCount(category, splitSettings);
    const requestedIndexes = Array.isArray(category.exportSplitIndexes)
      ? category.exportSplitIndexes
      : null;

    if (!requestedIndexes) {
      return Array.from({ length: splitCount }, (_, index) => index);
    }

    return [...new Set(requestedIndexes)]
      .map(Number)
      .filter((index) => Number.isInteger(index) && index >= 0 && index < splitCount)
      .sort((a, b) => a - b);
  };

  if (categoriesWithBracket.length === 0) {
    alert("Không có hạng mục nào đã bốc thăm để xuất!");
    return;
  }

  const finalFilename = filename || `${tournamentName.replace(/\\s+/g, "_")}_tat_ca_so_do.pdf`;
  const totalPages = categoriesWithBracket.reduce(
    (total, category) => total + getExportSplitIndexes(category).length,
    0
  );

  if (totalPages === 0) {
    alert("Không có nhánh Sigma nào được chọn để xuất!");
    return;
  }
  const totalSteps = Math.max(totalPages + 1, 1);
  let completedSteps = 0;
  const reportProgress = (label = "", percentOverride = null) => {
    if (!onProgress) return;
    const percent = percentOverride ?? Math.min(100, Math.round((completedSteps / totalSteps) * 100));
    onProgress({ percent, completed: Math.min(completedSteps, totalSteps), total: totalSteps, label });
  };

  try {
    const originalCursor = document.body.style.cursor;
    document.body.style.cursor = "wait";
    reportProgress("Đang chuẩn bị PDF...", 0);

    // ─── Electron printToPDF path (VECTOR, custom page size) ───
    if (isElectronPdfAvailable()) {
      const pages = [];

      for (let i = 0; i < categoriesWithBracket.length; i++) {
        const category = categoriesWithBracket[i];
        const numSplits = getSplitCount(category, splitSettings);

        const splitIndexes = getExportSplitIndexes(category);
        for (const half of splitIndexes) {
          let scheduleInfo = schedule ? schedule[category.id] : null;
          
          // Ưu tiên lịch thi đấu riêng của nhánh Sigma nếu có (Dùng cho trang Lịch)
          if (numSplits > 1 && schedule) {
            const splitKey = `${category.id}_split${half}`;
            if (schedule[splitKey]) {
              scheduleInfo = schedule[splitKey];
            }
          }

          const splitSchedule = numSplits > 1
            ? { ...scheduleInfo, splitLabel: `Trận ${half + 1}/${numSplits}` }
            : scheduleInfo;
          const splitHalf = numSplits > 1 ? half : null;
          const html = generateBracketHTML(category, tournamentName, splitSchedule, splitHalf, half + 1, numSplits, sponsorLogos, hideTeamMembers);
          const processedHtml = await processHtmlImages(html);
          pages.push({
            htmlContent: wrapAsFullDocument(processedHtml),
          });
          completedSteps++;
          const preparePercent = Math.round((completedSteps / Math.max(totalPages, 1)) * 20);
          reportProgress(`Đang chuẩn bị sơ đồ ${completedSteps}/${totalPages}`, preparePercent);
        }
      }

      reportProgress("Chọn nơi lưu file PDF...", 20);
      const stopElectronProgress = window.electronAPI?.pdf?.onProgress?.((progress) => {
        const current = progress?.current || 0;
        const total = progress?.total || pages.length || 1;
        const renderPercent = 20 + Math.round((current / total) * 75);
        reportProgress(`Đang render PDF ${current}/${total}`, Math.min(renderPercent, 95));
      });

      let result;
      try {
        result = await window.electronAPI.pdf.printBracketMulti({
          pages,
          filename: finalFilename,
        });
      } finally {
        if (stopElectronProgress) stopElectronProgress();
      }
      completedSteps = totalSteps;
      reportProgress("Hoàn tất");

      document.body.style.cursor = originalCursor;
      if (result.success) {
        alert(`Đã xuất ${result.pageCount} sơ đồ thành công!`);
      } else if (!result.canceled) {
        alert("Lỗi xuất PDF: " + result.error);
      }
      return;
    }

    // ─── Fallback: jsPDF + html2canvas (raster) ───
    let pdf = null;
    let pageCount = 0;

    for (let i = 0; i < categoriesWithBracket.length; i++) {
      const category = categoriesWithBracket[i];
      const numSplits = getSplitCount(category, splitSettings);

      const splitIndexes = getExportSplitIndexes(category);
      for (const half of splitIndexes) {
        let scheduleInfo = schedule ? schedule[category.id] : null;
        if (numSplits > 1 && schedule) {
          const splitKey = `${category.id}_split${half}`;
          if (schedule[splitKey]) {
            scheduleInfo = schedule[splitKey];
          }
        }
        const splitSchedule = numSplits > 1
          ? { ...scheduleInfo, splitLabel: `Trận ${half + 1}/${numSplits}` }
          : scheduleInfo;
        const splitHalf = numSplits > 1 ? half : null;
        const html = generateBracketHTML(category, tournamentName, splitSchedule, splitHalf, half + 1, numSplits, sponsorLogos, hideTeamMembers);
        const canvas = await renderBracketToCanvas(html);
        if (pageCount === 0) {
          pdf = addCanvasPage(null, canvas, true);
        } else {
          pdf = addCanvasPage(pdf, canvas, false);
        }
        pageCount++;
        completedSteps++;
        reportProgress(`Đang tạo sơ đồ ${completedSteps}/${totalPages}`);
      }
    }

    if (pdf) {
      reportProgress("Đang lưu file PDF...");
      pdf.save(finalFilename);
    }
    completedSteps = totalSteps;
    reportProgress("Hoàn tất");
    document.body.style.cursor = originalCursor;
    alert(`Đã xuất ${pageCount} sơ đồ thành công!`);
  } catch (error) {
    console.error("Lỗi xuất PDF hàng loạt:", error);
    alert("Lỗi xuất PDF: " + error.message);
    document.body.style.cursor = "default";
  }
}

// ====================================================================
/**
 * Export multiple independent multi-page bracket PDFs into a single folder
 * (1 folder dialog in Electron, or 1 ZIP file in browser fallback).
 */
export async function exportBatchBracketsToFolder(
  batches,
  folderName = "Sigma_Theo_CLB",
  schedule = null,
  splitSettings = null,
  sponsorLogos = null,
  onProgress = null,
  options = {}
) {
  const hideTeamMembers = Boolean(options?.hideTeamMembers);
  const validBatches = (batches || [])
    .map((batch) => ({
      ...batch,
      categories: (batch.categories || []).filter((c) => c.bracket),
    }))
    .filter((batch) => batch.categories.length > 0);

  if (validBatches.length === 0) {
    return { success: false, error: "Không có hạng mục nào đã bốc thăm để xuất!" };
  }

  const getExportSplitIndexes = (category) => {
    const splitCount = getSplitCount(category, splitSettings);
    const requestedIndexes = Array.isArray(category.exportSplitIndexes)
      ? category.exportSplitIndexes
      : null;

    if (!requestedIndexes) {
      return Array.from({ length: splitCount }, (_, index) => index);
    }

    return [...new Set(requestedIndexes)]
      .map(Number)
      .filter((index) => Number.isInteger(index) && index >= 0 && index < splitCount)
      .sort((a, b) => a - b);
  };

  const totalPages = validBatches.reduce(
    (sum, batch) =>
      sum +
      batch.categories.reduce(
        (catSum, category) => catSum + getExportSplitIndexes(category).length,
        0
      ),
    0
  );

  if (totalPages === 0) {
    return { success: false, error: "Không có nhánh Sigma nào được chọn để xuất!" };
  }

  const reportProgress = (percent, label = "") => {
    if (onProgress) onProgress({ percent, label });
  };

  const originalCursor = document.body.style.cursor;
  document.body.style.cursor = "wait";

  try {
    if (isElectronPdfAvailable() && window.electronAPI?.pdf?.printBracketBatch) {
      const preparedBatches = [];
      let preparedPages = 0;

      for (let b = 0; b < validBatches.length; b++) {
        const batch = validBatches[b];
        const pages = [];

        for (let i = 0; i < batch.categories.length; i++) {
          const category = batch.categories[i];
          const numSplits = getSplitCount(category, splitSettings);
          const splitIndexes = getExportSplitIndexes(category);

          for (const half of splitIndexes) {
            let scheduleInfo = schedule ? schedule[category.id] : null;
            if (numSplits > 1 && schedule) {
              const splitKey = `${category.id}_split${half}`;
              if (schedule[splitKey]) scheduleInfo = schedule[splitKey];
            }
            const splitSchedule =
              numSplits > 1
                ? { ...scheduleInfo, splitLabel: `Trận ${half + 1}/${numSplits}` }
                : scheduleInfo;
            const splitHalf = numSplits > 1 ? half : null;
            const html = generateBracketHTML(
              category,
              batch.tournamentName || "",
              splitSchedule,
              splitHalf,
              half + 1,
              numSplits,
              sponsorLogos,
              hideTeamMembers
            );
            const processedHtml = await processHtmlImages(html);
            pages.push({ htmlContent: wrapAsFullDocument(processedHtml) });
            preparedPages++;
            const pct = Math.round((preparedPages / Math.max(totalPages, 1)) * 20);
            reportProgress(pct, `Đang chuẩn bị (${b + 1}/${validBatches.length}): ${batch.filename}`);
          }
        }

        if (pages.length > 0) {
          preparedBatches.push({ filename: batch.filename, pages });
        }
      }

      reportProgress(20, "Chọn thư mục lưu các file PDF...");
      const stopElectronProgress = window.electronAPI?.pdf?.onProgress?.((progress) => {
        const current = progress?.current || 0;
        const total = progress?.total || totalPages || 1;
        const renderPercent = 20 + Math.round((current / total) * 78);
        reportProgress(Math.min(renderPercent, 98), `Đang xuất PDF (${current}/${total} trang)...`);
      });

      let result;
      try {
        result = await window.electronAPI.pdf.printBracketBatch({
          batches: preparedBatches,
          folderName,
        });
      } finally {
        if (stopElectronProgress) stopElectronProgress();
      }

      document.body.style.cursor = originalCursor;
      if (result?.success) {
        reportProgress(100, "Hoàn tất");
      }
      return result;
    }

    // Browser fallback: bundle all club PDFs into one ZIP download
    const zip = new JSZip();
    let donePages = 0;

    for (let b = 0; b < validBatches.length; b++) {
      const batch = validBatches[b];
      let pdf = null;
      let pageCount = 0;

      for (let i = 0; i < batch.categories.length; i++) {
        const category = batch.categories[i];
        const numSplits = getSplitCount(category, splitSettings);
        const splitIndexes = getExportSplitIndexes(category);

        for (const half of splitIndexes) {
          let scheduleInfo = schedule ? schedule[category.id] : null;
          if (numSplits > 1 && schedule) {
            const splitKey = `${category.id}_split${half}`;
            if (schedule[splitKey]) scheduleInfo = schedule[splitKey];
          }
          const splitSchedule =
            numSplits > 1
              ? { ...scheduleInfo, splitLabel: `Trận ${half + 1}/${numSplits}` }
              : scheduleInfo;
          const splitHalf = numSplits > 1 ? half : null;
          const html = generateBracketHTML(
            category,
            batch.tournamentName || "",
            splitSchedule,
            splitHalf,
            half + 1,
            numSplits,
            sponsorLogos,
            hideTeamMembers
          );
          const canvas = await renderBracketToCanvas(html);
          pdf = pageCount === 0 ? addCanvasPage(null, canvas, true) : addCanvasPage(pdf, canvas, false);
          pageCount++;
          donePages++;
          reportProgress(
            Math.round((donePages / Math.max(totalPages, 1)) * 90),
            `Đang tạo PDF (${b + 1}/${validBatches.length}): ${batch.filename}`
          );
        }
      }

      if (pdf) {
        const blob = pdf.output("blob");
        zip.file(batch.filename, blob);
      }
    }

    reportProgress(95, "Đang nén thư mục ZIP...");
    const zipBlob = await zip.generateAsync({ type: "blob" });
    const url = URL.createObjectURL(zipBlob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${folderName}.zip`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);

    reportProgress(100, "Hoàn tất");
    document.body.style.cursor = originalCursor;
    return { success: true, fileCount: validBatches.length, pageCount: totalPages };
  } catch (error) {
    console.error("Lỗi xuất PDF theo thư mục:", error);
    document.body.style.cursor = originalCursor;
    return { success: false, error: error.message };
  }
}

// EXPORT SIGMA BY CLUB
// Generates a per-club summary sheet: one page per club, listing every
// athlete/team from that club across all selected categories, with
// their seed slot, bracket position, and first-round opponent.
// ====================================================================

/**
 * Build a per-club index from the selected categories + their brackets.
 * Returns Map<clubName, Array<{ categoryName, athleteName, seedSlot, opponent, matchNum, matchCode }>>
 */
function buildClubSigmaIndex(categories) {
  const clubMap = new Map(); // clubName -> []

  categories.forEach(cat => {
    const { bracket, name: catName } = cat;
    if (!bracket || !bracket.matches) return;

    const isTeamBracket = bracket.isTeamBracket || false;
    const round1 = bracket.matches
      .filter(m => m.round === 1)
      .sort((a, b) => a.position - b.position);

    round1.forEach(match => {
      [
        { athlete: match.athlete1, slot: 'aka' },
        { athlete: match.athlete2, slot: 'ao' },
      ].forEach(({ athlete, slot }) => {
        if (!athlete) return;

        // Determine club
        let club;
        let athleteLabel;
        if (isTeamBracket) {
          club = athlete.club || 'Không CLB';
          athleteLabel = athlete.name || club;
        } else {
          club = athlete.club || 'Không CLB';
          athleteLabel = athlete.name || '';
        }

        // Determine opponent
        const opponent = slot === 'aka' ? match.athlete2 : match.athlete1;
        const opponentLabel = opponent
          ? (opponent.name || opponent.club || 'BYE')
          : 'BYE (Miễn đấu)';
        const opponentClub = (!isTeamBracket && opponent?.club) ? ` (${opponent.club})` : '';

        // Seed slot number (1-based, pairs: position*2+1 for aka, position*2+2 for ao)
        const seedNum = match.position * 2 + (slot === 'aka' ? 1 : 2);

        // Match number / code
        const matchCode = match.matchCode || (match.isBye ? 'BYE' : `#${match.position + 1}`);
        const isBye = match.isBye;

        if (!clubMap.has(club)) clubMap.set(club, []);
        clubMap.get(club).push({
          categoryName: catName,
          athleteName: athleteLabel,
          seedSlot: seedNum,
          slot: slot.toUpperCase(), // AKA or AO
          opponent: isBye ? 'BYE (Miễn đấu vòng 1)' : (opponentLabel + opponentClub),
          matchCode: isBye ? '—' : matchCode,
          isBye,
        });
      });
    });
  });

  return clubMap;
}

/**
 * Generate a full standalone HTML page for one club's sigma summary.
 */
function generateClubSigmaPageHTML(clubName, entries, tournamentName, sponsorLogos, pageIndex, totalPages) {
  const appIconUrl = `${getAppBaseUrl()}icon.png`;
  const tournamentLogosList = getTournamentLogos(sponsorLogos);
  const sponsorsList = sponsorLogos?.sponsors || [];

  // Group entries by category
  const byCategory = {};
  entries.forEach(e => {
    if (!byCategory[e.categoryName]) byCategory[e.categoryName] = [];
    byCategory[e.categoryName].push(e);
  });

  const rows = Object.entries(byCategory).flatMap(([catName, items]) =>
    items.map((item, i) => ({ ...item, catName: i === 0 ? catName : '' }))
  );

  const rowsHTML = rows.map((r, idx) => {
    const bg = idx % 2 === 0 ? '#f8fafc' : '#ffffff';
    const slotColor = r.slot === 'AKA' ? '#dc2626' : '#2563eb';
    const byeStyle = r.isBye ? 'color:#059669;font-style:italic;' : '';
    return `
      <tr style="background:${bg};border-bottom:1px solid #e2e8f0;">
        <td style="padding:7px 10px;font-weight:700;color:#374151;font-size:12px;border-right:1px solid #e2e8f0;">${r.catName}</td>
        <td style="padding:7px 10px;font-weight:700;color:#111827;font-size:13px;border-right:1px solid #e2e8f0;">${r.athleteName}</td>
        <td style="padding:7px 10px;text-align:center;border-right:1px solid #e2e8f0;">
          <span style="display:inline-block;background:${slotColor};color:#fff;font-size:10px;font-weight:800;padding:2px 7px;border-radius:4px;">${r.slot}</span>
        </td>
        <td style="padding:7px 10px;text-align:center;font-weight:700;color:#111827;font-size:12px;border-right:1px solid #e2e8f0;">${r.seedSlot}</td>
        <td style="padding:7px 10px;font-size:12px;color:#374151;border-right:1px solid #e2e8f0;${byeStyle}">${r.opponent}</td>
        <td style="padding:7px 10px;text-align:center;font-weight:700;color:#7c3aed;font-size:12px;">${r.matchCode}</td>
      </tr>`;
  }).join('');

  const logoBarHTML = (() => {
    let h = `<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;padding:6px 14px;background:#f8fafc;border-bottom:2px solid #e2e8f0;">`;
    if (tournamentLogosList.length > 0) {
      h += `<div style="display:flex;gap:8px;">` + tournamentLogosList.map(l => `<img src="${l}" style="height:44px;max-width:120px;object-fit:contain;">`).join('') + `</div>`;
    } else {
      h += `<div></div>`;
    }
    h += `<img src="${appIconUrl}" style="height:44px;width:44px;object-fit:contain;">`;
    if (sponsorsList.length > 0) {
      h += `<div style="display:flex;gap:8px;">` + sponsorsList.map(l => `<img src="${l}" style="height:40px;max-width:100px;object-fit:contain;">`).join('') + `</div>`;
    } else {
      h += `<div></div>`;
    }
    h += `</div>`;
    return h;
  })();

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  @page { margin: 0; size: A4 portrait; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: Arial, sans-serif; background: white; padding: 0; }
  table { border-collapse: collapse; width: 100%; }
  thead th { background: #1e293b; color: #fff; font-size: 11px; font-weight: 800; padding: 8px 10px; text-align: left; text-transform: uppercase; letter-spacing: 0.05em; }
  thead th:nth-child(3), thead th:nth-child(4), thead th:nth-child(6) { text-align: center; }
  @media print { body { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
</style>
</head>
<body>
  <div style="width:210mm;min-height:297mm;padding:0 0 20px 0;position:relative;">
    ${logoBarHTML}
    <div style="padding:10px 20px 12px 20px;background:linear-gradient(135deg,#1e293b 0%,#334155 100%);margin-bottom:12px;">
      <div style="font-size:11px;color:#94a3b8;font-weight:600;text-transform:uppercase;letter-spacing:0.08em;margin-bottom:4px;">Danh sách bốc thăm theo CLB</div>
      <div style="font-size:26px;font-weight:900;color:#fff;line-height:1.2;">${clubName}</div>
      <div style="font-size:13px;color:#cbd5e1;margin-top:4px;">${tournamentName} &nbsp;•&nbsp; Trang ${pageIndex} / ${totalPages}</div>
    </div>
    <div style="padding:0 20px;">
      <div style="font-size:12px;color:#64748b;margin-bottom:10px;font-weight:600;">
        Tổng cộng <span style="color:#7c3aed;font-weight:800;">${entries.length}</span> VĐV/đội tham gia &nbsp;•&nbsp;
        <span style="color:#059669;">${entries.filter(e=>e.isBye).length} miễn đấu vòng 1</span>
      </div>
      <table>
        <thead>
          <tr>
            <th style="width:28%;border-right:1px solid #334155;">Hạng mục</th>
            <th style="width:22%;border-right:1px solid #334155;">VĐV / Đội</th>
            <th style="width:7%;border-right:1px solid #334155;">Màu</th>
            <th style="width:7%;border-right:1px solid #334155;">Vị trí</th>
            <th style="width:28%;border-right:1px solid #334155;">Đối thủ vòng 1</th>
            <th style="width:8%;">Trận</th>
          </tr>
        </thead>
        <tbody>${rowsHTML}</tbody>
      </table>
      <div style="margin-top:16px;padding:12px 14px;background:#f1f5f9;border-radius:8px;border-left:4px solid #7c3aed;">
        <div style="font-size:11px;font-weight:700;color:#374151;margin-bottom:6px;">📋 Chú thích:</div>
        <div style="font-size:10px;color:#64748b;display:flex;gap:20px;flex-wrap:wrap;">
          <span><span style="display:inline-block;background:#dc2626;color:#fff;font-size:9px;font-weight:800;padding:1px 5px;border-radius:3px;">AKA</span> = Mặc Đỏ (vị trí lẻ)</span>
          <span><span style="display:inline-block;background:#2563eb;color:#fff;font-size:9px;font-weight:800;padding:1px 5px;border-radius:3px;">AO</span> = Mặc Xanh (vị trí chẵn)</span>
          <span style="color:#059669;font-weight:700;">BYE = Miễn đấu, tự động vào vòng tiếp theo</span>
        </div>
      </div>
    </div>
    <div style="position:absolute;bottom:10px;left:20px;right:20px;display:flex;justify-content:space-between;font-size:9px;color:#94a3b8;">
      <span>© K-SPORT – Xuất sigma theo CLB</span>
      <span>${new Date().toLocaleDateString('vi-VN')}</span>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Export a per-club sigma summary PDF.
 * Each page = one club, listing all their athletes/teams with bracket info.
 * @param {Object[]} categories - categories with brackets
 * @param {string} tournamentName
 * @param {string|null} filename
 * @param {Object|null} sponsorLogos
 * @param {Function|null} onProgress
 */
export async function exportSigmaByClubToPDF(
  categories,
  tournamentName = 'Giai_dau',
  filename = null,
  sponsorLogos = null,
  onProgress = null,
  options = {}
) {
  const categoriesWithBracket = categories.filter(c => c.bracket);
  if (categoriesWithBracket.length === 0) {
    alert('Không có hạng mục nào đã bốc thăm để xuất!');
    return;
  }

  const clubMap = buildClubSigmaIndex(categoriesWithBracket);
  if (clubMap.size === 0) {
    alert('Không tìm thấy VĐV nào trong sơ đồ!');
    return;
  }

  const finalFilename = filename || `${tournamentName.replace(/\s+/g, '_')}_sigma_theo_club.pdf`;
  const clubs = [...clubMap.entries()].sort((a, b) => a[0].localeCompare(b[0], 'vi'));
  const totalPages = clubs.length;

  const report = (label, percent) => onProgress?.({ percent: percent ?? 0, label, completed: 0, total: totalPages });

  try {
    const originalCursor = document.body.style.cursor;
    document.body.style.cursor = 'wait';
    report('Đang chuẩn bị dữ liệu CLB...', 0);

    if (isElectronPdfAvailable()) {
      const pages = [];
      for (let i = 0; i < clubs.length; i++) {
        const [clubName, entries] = clubs[i];
        const html = generateClubSigmaPageHTML(clubName, entries, tournamentName, sponsorLogos, i + 1, totalPages);
        const processedHtml = await processHtmlImages(html);
        pages.push({ htmlContent: processedHtml });
        report(`Chuẩn bị trang CLB ${i + 1}/${totalPages}: ${clubName}`, Math.round(((i + 1) / totalPages) * 20));
      }

      report('Chọn nơi lưu file PDF...', 20);
      const stopProgress = window.electronAPI?.pdf?.onProgress?.((p) => {
        const cur = p?.current || 0;
        const tot = p?.total || pages.length || 1;
        report(`Đang render PDF ${cur}/${tot}`, 20 + Math.round((cur / tot) * 75));
      });

      let result;
      try {
        result = await window.electronAPI.pdf.printBracketMulti({ pages, filename: finalFilename });
      } finally {
        if (stopProgress) stopProgress();
      }
      report('Hoàn tất', 100);
      document.body.style.cursor = originalCursor;
      if (result.success) alert(`Đã xuất sigma ${totalPages} CLB thành công!`);
      else if (!result.canceled) alert('Lỗi xuất PDF: ' + result.error);
      return;
    }

    // Fallback: jsPDF + html2canvas
    let pdf = null;
    for (let i = 0; i < clubs.length; i++) {
      const [clubName, entries] = clubs[i];
      const html = generateClubSigmaPageHTML(clubName, entries, tournamentName, sponsorLogos, i + 1, totalPages);
      const canvas = await renderBracketToCanvas(html);
      pdf = i === 0 ? addCanvasPage(null, canvas, true) : addCanvasPage(pdf, canvas, false);
      report(`Đang tạo trang ${i + 1}/${totalPages}: ${clubName}`, Math.round(((i + 1) / totalPages) * 95));
    }
    if (pdf) pdf.save(finalFilename);
    report('Hoàn tất', 100);
    document.body.style.cursor = originalCursor;
    alert(`Đã xuất sigma ${totalPages} CLB thành công!`);
  } catch (error) {
    console.error('Lỗi xuất sigma theo CLB:', error);
    alert('Lỗi xuất PDF: ' + error.message);
    document.body.style.cursor = 'default';
  }
}

/**
 * Helper to load image for jsPDF
 */
function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'Anonymous';
    img.onload = () => resolve(img);
    img.onerror = (e) => reject(e);
    img.src = url;
  });
}

/**
 * Export Score Sheet to PDF
 * Generates a printable score sheet for all real matches in a category
 */
export async function exportScoreSheetToPDF(
  category,
  matches,
  filename = "bang_diem.pdf",
  sponsorLogos = null
) {
  if (!matches || matches.length === 0) {
    alert("Không có trận đấu nào để xuất bảng điểm!");
    return;
  }

  try {
    const pdf = new jsPDF({
      orientation: "portrait",
      unit: "mm",
      format: "a4",
    });

    const pageWidth = 210;
    const pageHeight = 297;
    const margin = 15;
    const contentWidth = pageWidth - margin * 2;

    // Logo header area
    let logoY = margin;
    const tournamentLogos = getTournamentLogos(sponsorLogos);
    const sponsors = sponsorLogos?.sponsors || [];
    
    // Always load the app icon
    let appIcon = null;
    try {
      appIcon = await loadImage(`${getAppBaseUrl()}icon.png`);
    } catch (e) {
      console.warn("Could not load default icon.png", e);
    }
    
    // Left: tournament logos (multiple)
    let lx = margin;
    for (const tLogo of tournamentLogos) {
      try {
        pdf.addImage(tLogo, 'PNG', lx, logoY, 25, 25);
        lx += 28;
      } catch(e) { /* ignore logo errors */ }
    }
    // Center: app icon (always shown)
    if (appIcon) {
      try {
        const centerX = (pageWidth - 20) / 2;
        pdf.addImage(appIcon, 'PNG', centerX, logoY, 20, 20);
      } catch(e) { /* ignore */ }
    }
    // Right: sponsor logos
    if (sponsors.length > 0) {
      const sponsorWidth = 22;
      const sponsorGap = 3;
      let sx = pageWidth - margin;
      for (let i = sponsors.length - 1; i >= 0; i--) {
        sx -= sponsorWidth;
        try {
          pdf.addImage(sponsors[i], 'PNG', sx, logoY, sponsorWidth, 20);
        } catch(e) { /* ignore */ }
        sx -= sponsorGap;
      }
    }
    logoY += 28;

    // Title
    pdf.setFontSize(16);
    pdf.setFont("helvetica", "bold");
    pdf.text("BANG DIEM THI DAU", pageWidth / 2, logoY + 5, {
      align: "center",
    });

    // Category name
    pdf.setFontSize(12);
    pdf.setFont("helvetica", "normal");
    const categoryName = transliterate(category.name || "");
    pdf.text(categoryName, pageWidth / 2, logoY + 12, { align: "center" });

    // Table header
    const tableTop = logoY + 20;
    const colWidths = {
      stt: 12,
      round: 30,
      athlete1: 50,
      vs: 10,
      athlete2: 50,
      score: 28,
    };

    let currentY = tableTop;
    const rowHeight = 8;

    // Draw header row
    pdf.setFillColor(0, 0, 0);
    pdf.rect(margin, currentY, contentWidth, rowHeight, "F");
    pdf.setTextColor(255, 255, 255);
    pdf.setFontSize(9);
    pdf.setFont("helvetica", "bold");

    let x = margin;
    pdf.text("STT", x + colWidths.stt / 2, currentY + 5.5, {
      align: "center",
    });
    x += colWidths.stt;
    pdf.text("VONG", x + colWidths.round / 2, currentY + 5.5, {
      align: "center",
    });
    x += colWidths.round;
    pdf.text("VDV AKA", x + colWidths.athlete1 / 2, currentY + 5.5, {
      align: "center",
    });
    x += colWidths.athlete1;
    pdf.text("VS", x + colWidths.vs / 2, currentY + 5.5, {
      align: "center",
    });
    x += colWidths.vs;
    pdf.text("VDV AO", x + colWidths.athlete2 / 2, currentY + 5.5, {
      align: "center",
    });
    x += colWidths.athlete2;
    pdf.text("KET QUA", x + colWidths.score / 2, currentY + 5.5, {
      align: "center",
    });

    currentY += rowHeight;
    pdf.setTextColor(0, 0, 0);

    // Draw match rows
    const roundNames = category.bracket?.roundNames || [];
    matches.forEach((match, idx) => {
      if (currentY + rowHeight > pageHeight - margin - 10) {
        pdf.addPage();
        currentY = margin;
      }

      const bgColor = idx % 2 === 0 ? [255, 255, 255] : [240, 240, 240];
      pdf.setFillColor(...bgColor);
      pdf.rect(margin, currentY, contentWidth, rowHeight, "F");
      pdf.rect(margin, currentY, contentWidth, rowHeight, "S");

      pdf.setFontSize(8);
      pdf.setFont("helvetica", "normal");

      let cx = margin;

      // STT
      pdf.text(String(idx + 1), cx + colWidths.stt / 2, currentY + 5.5, {
        align: "center",
      });
      cx += colWidths.stt;

      // Round name
      const roundName =
        roundNames[match.round - 1] || `Vong ${match.round}`;
      pdf.text(
        transliterate(roundName).substring(0, 15),
        cx + 2,
        currentY + 5.5
      );
      cx += colWidths.round;

      // Athlete 1
      const name1 = transliterate(match.athlete1?.name || "---");
      const club1 = match.athlete1?.club
        ? ` (${transliterate(match.athlete1.club)})`
        : "";
      pdf.setFont("helvetica", "bold");
      pdf.text(
        (name1 + club1).substring(0, 28),
        cx + 2,
        currentY + 5.5
      );
      cx += colWidths.athlete1;

      // VS
      pdf.setFont("helvetica", "normal");
      pdf.text("-", cx + colWidths.vs / 2, currentY + 5.5, {
        align: "center",
      });
      cx += colWidths.vs;

      // Athlete 2
      const name2 = transliterate(match.athlete2?.name || "---");
      const club2 = match.athlete2?.club
        ? ` (${transliterate(match.athlete2.club)})`
        : "";
      pdf.setFont("helvetica", "bold");
      pdf.text(
        (name2 + club2).substring(0, 28),
        cx + 2,
        currentY + 5.5
      );
      cx += colWidths.athlete2;

      // Score (empty for filling in)
      pdf.setFont("helvetica", "normal");
      pdf.text("___:___", cx + colWidths.score / 2, currentY + 5.5, {
        align: "center",
      });

      currentY += rowHeight;
    });

    // Draw table border
    pdf.rect(margin, tableTop, contentWidth, currentY - tableTop, "S");

    // Add signature if available
    const signatures = getTournamentSignatures(sponsorLogos);
    if (signatures.length > 0) {
      const sigWidth = 40;
      const sigHeight = 20;
      const sigGap = 5; // Gap between signatures
      const totalWidth = signatures.length * sigWidth + (signatures.length - 1) * sigGap;
      const sigY = currentY + 10;
      
      // Check if signatures fit on current page
      if (sigY + sigHeight > pageHeight - margin) {
        pdf.addPage();
        pdf.setFontSize(10);
        pdf.setFont("helvetica", "bold");
        pdf.text("BAN TO CHUC", pageWidth - margin - (totalWidth / 2), margin + 5, { align: "center" });
        signatures.forEach((sig, idx) => {
          const currentX = pageWidth - margin - totalWidth + idx * (sigWidth + sigGap);
          try {
            pdf.addImage(sig, 'PNG', currentX, margin + 8, sigWidth, sigHeight);
          } catch(e) { console.error("Error adding signature to PDF", e); }
        });
      } else {
        pdf.setFontSize(10);
        pdf.setFont("helvetica", "bold");
        pdf.text("BAN TO CHUC", pageWidth - margin - (totalWidth / 2), sigY, { align: "center" });
        signatures.forEach((sig, idx) => {
          const currentX = pageWidth - margin - totalWidth + idx * (sigWidth + sigGap);
          try {
            pdf.addImage(sig, 'PNG', currentX, sigY + 3, sigWidth, sigHeight);
          } catch(e) { console.error("Error adding signature to PDF", e); }
        });
      }
    }

    if (isTrialLicense()) {
      addTrialWatermark(pdf, pageWidth, pageHeight);
    }

    pdf.save(filename);

  } catch (error) {
    console.error("Lỗi xuất bảng điểm PDF:", error);
    alert("Lỗi xuất bảng điểm: " + error.message);
  }
}

/**
 * Generate HTML cho bracket từ category data
 * Style: SportData gradients, Box Logo, Referees, Footer custom
 */
function generateBracketHTML(category, tournamentName = "", scheduleInfo = null, splitHalf = null, splitIndex = 1, totalSplits = 1, sponsorLogos = null, hideTeamMembers = false) {
  const { bracket, name } = category;
  if (!bracket || !bracket.matches) return "<div>Không có dữ liệu</div>";
  const isTeamBracket = bracket.isTeamBracket || false;

  // Organize matches by round
  const fullMatchesByRound = {};
  bracket.matches.forEach((m) => {
    if (!fullMatchesByRound[m.round]) fullMatchesByRound[m.round] = [];
    fullMatchesByRound[m.round].push(m);
  });
  Object.keys(fullMatchesByRound).forEach((r) => {
    fullMatchesByRound[r].sort((a, b) => a.position - b.position);
  });

  const roundNames = bracket.roundNames || [];
  const numRounds = bracket.numRounds || Object.keys(fullMatchesByRound).length;

  // === SPLIT LOGIC: xác định số vòng hiển thị và lọc matches ===
  let displayRounds = numRounds;
  const matchesByRound = {};

  if (splitHalf !== null && totalSplits > 1) {
    // Thu hẹp số vòng hiển thị khi chia nhánh Sigma
    displayRounds = numRounds - Math.ceil(Math.log2(totalSplits));
    
    const round1 = fullMatchesByRound[1] || [];
    const totalR1 = round1.length;
    const perHalf = Math.ceil(totalR1 / totalSplits);
    const startPos = splitHalf * perHalf;
    const endPos = Math.min((splitHalf + 1) * perHalf, totalR1);

    for (let r = 1; r <= displayRounds; r++) {
      const allMatches = fullMatchesByRound[r] || [];
      const divisor = Math.pow(2, r - 1);
      const rStart = Math.floor(startPos / divisor);
      const rEnd = Math.ceil(endPos / divisor);
      matchesByRound[r] = allMatches.slice(rStart, rEnd);
    }
  } else {
    Object.assign(matchesByRound, fullMatchesByRound);
  }

  // ── Sizing: Tỉ lệ HTML cố định để lấp đầy Aspect Ratio chuẩn (A4/A3 Landscape) ──
  const HTML_TARGET_H = 1100; // Chiều cao chuẩn để tính toán giãn cách
  const HTML_TARGET_W = Math.round(1.414 * HTML_TARGET_H); // ~1556px

  // Tăng vùng trống chân trang để tránh đè lên trận cuối
  const OVERHEAD_H = 325; 
  const availableRoundsH = HTML_TARGET_H - OVERHEAD_H;

  const numMatchesR1 = Math.pow(2, displayRounds - 1);
  const numSlotsR1 = numMatchesR1 * 2;

  // Bước 1: Tính cellHeight cơ bản
  const MIN_CELL_GAP = 4;
  const MIN_MATCH_GAP = 2;
  const minGapsH = (numMatchesR1 * MIN_CELL_GAP) + ((numMatchesR1 - 1) * MIN_MATCH_GAP);
  
  let cellHeight = Math.floor((availableRoundsH - minGapsH) / numSlotsR1);
  cellHeight = Math.max(26, Math.min(cellHeight, 35)); // Giảm chiều cao ô để gọn hơn

  // Bước 2: Phân bổ phần dư vào cellGap và matchGap để FILL TRANG (SportData style)
  const totalCellH = numSlotsR1 * cellHeight;
  const remainingH = availableRoundsH - totalCellH;
  
  let cellGap = MIN_CELL_GAP;
  let matchGap = MIN_MATCH_GAP;
  
  if (remainingH > 0 && numMatchesR1 > 1) {
    // Phân bổ phần dư: 70% cho cellGap (giữa 2 VĐV), 30% cho matchGap (giữa các trận)
    const factor = numMatchesR1 + 0.3 * (numMatchesR1 - 1);
    cellGap = Math.floor(remainingH / factor);
    matchGap = Math.max(MIN_MATCH_GAP, Math.round(cellGap * 0.3));
  } else if (remainingH > 0 && numMatchesR1 === 1) {
    cellGap = remainingH;
    matchGap = 0;
  }

  // Bước 3: Chiều ngang (Tối ưu khoảng cách Sigma)
  const RIGHT_PANEL_W = 280; // Dành khoảng trống rộng rãi cho Champion và Kết quả
  const numCellCols = displayRounds;
  let cellWidth = displayRounds <= 2 ? 380 : displayRounds <= 3 ? 320 : displayRounds <= 4 ? 260 : 190;
  let connectorWidth = Math.floor((HTML_TARGET_W - RIGHT_PANEL_W - (numCellCols * cellWidth)) / displayRounds);
  connectorWidth = Math.max(50, Math.min(connectorWidth, 120));

  const matchHeight = cellHeight + cellGap + cellHeight; 
  const BASE_LINE_SPACING = matchHeight + matchGap; 

  // Helper: Adaptive Font Size for names
  const getFontSize = (text, type = "name") => {
    if (!text) return type === "name" ? "15px" : "13px";
    const len = text.length;
    if (type === "name") {
      if (len > 35) return "11px";
      if (len > 28) return "12px";
      if (len > 22) return "13.5px";
      return "15px";
    } else {
      // Club/Members - Dễ đọc hơn cho tên dài
      if (len > 45) return "10px";
      if (len > 35) return "11px";
      if (len > 25) return "12px";
      return "13px";
    }
  };

  // Match Numbering
  let globalMatchNumber = 0;
  const matchNumbers = {};
  for (let r = 1; r <= numRounds; r++) {
    const roundMatches = matchesByRound[r] || [];
    roundMatches.forEach((match) => {
      if (!match.isBye) {
        globalMatchNumber++;
        matchNumbers[match.id] = globalMatchNumber;
      }
    });
  }
  const license = getCurrentLicense();
  const year = new Date().getFullYear();
  let licenseText = "BẢN DÙNG THỬ / CHƯA KÍCH HOẠT";
  
  if (license && license.active && !license.isTrial) {
    const rawOwner = String(license.organizationName || license.owner || "").trim();
    const owner = (!rawOwner || rawOwner.toLowerCase() === "admin") ? "Ban Tổ Chức" : rawOwner;

    let expiryInfo = "";
    if (license.expiryDate) {
      const expDate = new Date(license.expiryDate);
      if (!isNaN(expDate.getTime()) && expDate.getFullYear() <= 2099) {
        expiryInfo = ` (Hết hạn: ${expDate.toLocaleDateString("vi-VN")})`;
      }
    }
    licenseText = `Cấp quyền sử dụng: ${owner}${expiryInfo}`;
  }

  const footerText = `© ${year} K-SPORT v${packageJson.version} • ${licenseText}`;

  const css = `
    <style>
      .pdf-bracket * { box-sizing: border-box; margin: 0; padding: 0; }
      .pdf-bracket { 
        width: ${HTML_TARGET_W}px;
        height: ${HTML_TARGET_H}px;
        font-family: 'Arial', sans-serif; 
        background: white; 
        padding: 10px 15px; 
        position: relative; 
        overflow: hidden;
      }
      
      /* Header */
      .pdf-header { 
        display: flex; justify-content: space-between; align-items: flex-start;
        padding: 8px 14px; 
        background: #e2e8f0; 
        border: 1px solid #94a3b8;
        margin-bottom: 5px;
        position: relative;
        min-height: 50px;
      }
      .pdf-header-left { display: flex; flex-direction: column; }
      .pdf-category-name { font-size: 32px; font-weight: bold; color: #000; }
      .pdf-tournament-name { font-size: 16px; color: #333; margin-top: 4px; font-weight: 600; }
      
      .pdf-header-right { 
        position: absolute; right: 0; top: 0;
        background: white; border: 1px solid #000;
        padding: 10px; width: 220px; height: 70px;
        display: flex; flex-direction: column; align-items: center; justify-content: center;
      }
      .pdf-logo-text { font-size: 18px; font-weight: 800; font-style: italic; color: #333; }
      .pdf-logo-sub { font-size: 10px; color: #666; }
      
      .pdf-info-bar { 
        position: absolute; right: 230px; top: 5px;
        display: flex; gap: 0; font-size: 14px; border: 1px solid #000;
      }
      .pdf-info-item { padding: 5px 12px; border-right: 1px solid #000; background: #ddd; font-weight: 600; }
      .pdf-info-item:last-child { border-right: none; background: #fff; }

      /* Rounds Layout */
      .pdf-content { display: flex; align-items: flex-start; gap: 0; margin-top: 5px; position: relative; }
      .pdf-bracket-area { 
        display: flex; 
        flex: 1; 
        padding-right: ${connectorWidth + 150}px; /* Chỗ chứa Champion & Kết quả linh động */
      }
      .pdf-rounds { display: flex; align-items: flex-start; }
      .pdf-round { display: flex; flex-direction: column; min-width: ${cellWidth + connectorWidth}px; flex-shrink: 0; }
      .pdf-round-header { 
        text-align: center; padding: 5px 0; margin-bottom: 10px; min-width: ${cellWidth}px;
      }
      .pdf-round-title { font-size: 24px; font-weight: bold; color: #000; text-transform: uppercase; border-bottom: 4px solid #ccc; display: inline-block; padding-bottom: 6px; }
      .pdf-round-body { display: flex; flex-direction: column; padding-right: ${connectorWidth}px; }
      
      /* Match Wrapper - ABSOLUTE LAYOUT */
      .pdf-match-wrapper { 
        display: flex; 
        flex-direction: column; 
        width: ${cellWidth}px; 
        position: relative; 
      }
      .pdf-match-pair { display: contents; } 
      .pdf-match-wrapper.is-bye .pdf-cell,
      .pdf-match-wrapper.is-bye .pdf-connector,
      .pdf-match-wrapper.is-bye .pdf-match-number {
        visibility: hidden !important;
      }

      /* Cells - Gradient */
      .pdf-cell { 
        display: flex; align-items: center; justify-content: flex-start; gap: 6px;
        width: 100%; 
        height: ${cellHeight}px; min-height: ${cellHeight}px; max-height: ${cellHeight}px; 
        padding: 0 6px 0 10px; 
        box-sizing: border-box;
        background: #fff;
        position: relative;
        overflow: visible;
        border: none; /* Xóa viền đen */
      }
      .pdf-cell.aka {
        background: linear-gradient(to right, #fee2e2 0%, #ffffff 80%);
        border-left: 5px solid #dc2626;
        border-bottom: 1.5px solid #dc2626;
        border-top: 1.5px solid #dc2626;
      }
      .pdf-cell.ao {
        background: linear-gradient(to right, #dbeafe 0%, #ffffff 80%);
        border-left: 5px solid #2563eb;
        border-bottom: 1.5px solid #2563eb;
        border-top: 1.5px solid #2563eb;
      }
      .pdf-cell.aka.empty {
        background: linear-gradient(to right, #fee2e2 0%, #ffffff 80%);
        border-left: 5px solid #dc2626;
        border-bottom: 1.5px solid #dc2626;
        border-top: 1.5px solid #dc2626;
      }
      .pdf-cell.ao.empty {
        background: linear-gradient(to right, #dbeafe 0%, #ffffff 80%);
        border-left: 5px solid #2563eb;
        border-bottom: 1.5px solid #2563eb;
        border-top: 1.5px solid #2563eb;
      }
      /* VĐV Kiken/loại: giữ tên để lưu vết trận đấu nhưng hiển thị rõ là đã loại. */
      .pdf-cell.disqualified {
        opacity: 0.62;
        background: linear-gradient(to right, #fef2f2 0%, #f5f5f5 80%) !important;
        border-color: #d1d5db !important;
        border-left-color: #9ca3af !important;
      }
      .pdf-cell.disqualified .pdf-name {
        color: #9ca3af;
        text-decoration: line-through;
        text-decoration-color: #ef4444;
        text-decoration-thickness: 2px;
      }
      .pdf-cell.disqualified .pdf-club { color: #9ca3af; }
      .pdf-dq-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 16px;
        height: 16px;
        margin-left: auto;
        border-radius: 50%;
        flex-shrink: 0;
        background: #ef4444;
        color: #fff;
        font-size: 11px;
        font-weight: 700;
        line-height: 1;
      }
      
      .pdf-name { 
        font-size: inherit; font-weight: 700; color: #000; 
        flex-shrink: 1;
        white-space: nowrap; 
        line-height: 1.2;
      }
      .pdf-club { 
        font-size: inherit; color: #000; font-weight: 700;
        flex-shrink: 1;
        white-space: nowrap;
        opacity: 0.85;
      }

      /* Connectors - In đậm để rõ khi print */
      .pdf-connector { 
        position: absolute; 
        right: -${connectorWidth}px;
        top: 0; 
        width: ${connectorWidth}px; 
        z-index: 10;
        pointer-events: none;
      }
      .pdf-v-line { position: absolute; left: 0; width: 1.5px; background: #1e293b; }
      .pdf-h-mid { position: absolute; left: 0; width: 100%; height: 1.5px; background: #1e293b; }

      /* Match Number */
      .pdf-match-number { 
        position: absolute; 
        right: 8px;
        transform: translateY(-50%);
        font-size: 16px; font-weight: 700; color: #000; 
        background: #fff; border-radius: 50%;
        width: 22px; height: 22px;
        display: flex; align-items: center; justify-content: center;
        z-index: 60;
        border: 1.5px solid #ef4444;
        box-shadow: none;
      }

      /* Champion Slot - ABSOLUTE positioning */
      .pdf-champion-slot {
        position: absolute;
        /* Dynamic right position set in JS */
        display: flex;
        align-items: center;
        justify-content: flex-start;
        gap: 6px;
        height: ${cellHeight}px;
        padding: 0 6px 0 10px;
        background: linear-gradient(to right, #fff7ed 0%, #ffffff 80%); 
        border: none;
        border-left: 5px solid #f59e0b;
        border-bottom: 1.5px solid #f59e0b;
        border-top: 1.5px solid #f59e0b;
        width: ${cellWidth}px;
        z-index: 100;
      }
      .pdf-champion-icon { display: none; }
      .pdf-champion-name { 
        font-size: 15px; font-weight: 700; color: #000; 
        flex-shrink: 0;
        white-space: nowrap; 
        line-height: ${cellHeight}px; 
      }
      .pdf-champion-club {
        font-size: inherit; color: #000; font-weight: 700;
        flex-shrink: 1;
        white-space: nowrap;
        opacity: 0.85;
      }

      /* Champion Connector */
      .pdf-champion-connector {
        position: absolute;
        width: ${connectorWidth}px; 
        height: 1.5px; 
        background: #1e293b;
        z-index: 9;
      }
      
      /* Medal Table - FIXED RIGHT */
      .pdf-medal-table { 
        position: absolute;
        top: 130px; 
        right: 10px;
        width: 180px; 
        border: 1px solid #000; background: white;
        z-index: 200;
        box-shadow: -2px 2px 5px rgba(0,0,0,0.1);
      }
      .pdf-medal-header { background: #000; color: white; padding: 6px 10px; font-size: 11px; font-weight: bold; text-align: center; text-transform: uppercase; }
      .pdf-medal-row { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-bottom: 1px solid #ccc; font-size: 10px; font-weight: 600; }
      .pdf-medal-row:last-child { border-bottom: none; }
      .pdf-medal-label { width: 14px; font-weight: bold; }
      
      /* Referees Box - FIXED BOTTOM RIGHT */
      .pdf-referees-box { 
        position: absolute;
        bottom: 25px;
        right: 15px; 
        border: 1px solid #333; 
        width: 320px; 
        background: white;
        z-index: 50;
      }
      .pdf-ref-header { background: #ccc; font-size: 10px; font-weight: bold; padding: 2px 5px; border-bottom: 1px solid #333; text-align: center; }
      .pdf-ref-grid { display: grid; grid-template-columns: 1fr 1fr 1fr; }
      .pdf-ref-cell { height: 22px; border-right: 1px solid #333; border-bottom: 1px solid #333; }
      .pdf-ref-cell:last-child { border-right: none; }
      
      /* Footer */
      .pdf-footer { 
        position: absolute; 
        bottom: 5px; 
        left: 0; 
        width: 100%; 
        text-align: center; 
        font-size: 10px; 
        color: #999; 
        font-family: 'Courier New', monospace; 
      }

    </style>
  `;

  // Construction
  let html = `${css}<div class="pdf-bracket">`;
  // Schedule info for header
  const matLabel = scheduleInfo?.mat ? `Thảm ${scheduleInfo.mat}` : 'Thảm';
  const timeLabel = scheduleInfo?.time || '';
  const dateLabel = scheduleInfo?.date 
    ? new Date(scheduleInfo.date).toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' })
    : '';
  const splitLabel = totalSplits > 1 
    ? (scheduleInfo?.splitLabel || `Trận ${splitIndex}/${totalSplits}`)
    : 'Trận';
  
  // Sponsor logos bar above header
  const appIconUrl = `${getAppBaseUrl()}icon.png`;
  const sponsorsList = sponsorLogos?.sponsors || [];
  const tournamentLogosList = getTournamentLogos(sponsorLogos);
  
  // Always show logo bar with app icon in center
  html += `<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;padding:4px 10px;">`;
  // Left: tournament logos (multiple) if available
  if (tournamentLogosList.length > 0) {
    html += `<div style="display:flex;align-items:center;gap:8px;">`;
    tournamentLogosList.forEach(logo => {
      html += `<img src="${logo}" style="height:50px;max-width:140px;object-fit:contain;" />`;
    });
    html += `</div>`;
  } else {
    html += `<div></div>`;
  }
  // Center: app icon (always shown)
  html += `<img src="${appIconUrl}" style="height:55px;width:55px;object-fit:contain;" />`;
  // Right: sponsor logos if available
  if (sponsorsList.length > 0) {
    html += `<div style="display:flex;align-items:center;gap:10px;">`;
    sponsorsList.forEach(logo => {
      html += `<img src="${logo}" style="height:45px;max-width:120px;object-fit:contain;" />`;
    });
    html += `</div>`;
  } else {
    html += `<div></div>`;
  }
  html += `</div>`;
  
  html += `<div class="pdf-header">`;
  html += `<div class="pdf-header-left"><div class="pdf-category-name">${name}${totalSplits > 1 ? ' - ' + splitLabel : ''}</div><div class="pdf-tournament-name">${tournamentName}</div></div>`;
  html += `<div class="pdf-info-bar">`;
  if (dateLabel) html += `<div class="pdf-info-item">${dateLabel}</div>`;
  html += `<div class="pdf-info-item">${matLabel}</div>`;
  if (timeLabel) html += `<div class="pdf-info-item">${timeLabel}</div>`;
  html += `<div class="pdf-info-item" style="background:#fff;">${splitLabel}</div>`;
  html += `</div>`;
  // Header right: first tournament logo or app icon
  if (tournamentLogosList.length > 0) {
    html += `<div class="pdf-header-right" style="padding:4px;"><img src="${tournamentLogosList[0]}" style="max-height:60px;max-width:210px;object-fit:contain;" /></div>`;
  } else {
    html += `<div class="pdf-header-right" style="padding:4px;"><img src="${appIconUrl}" style="max-height:60px;max-width:60px;object-fit:contain;" /></div>`;
  }
  html += `</div>`; 
  html += `<div class="pdf-content"><div class="pdf-bracket-area"><div class="pdf-rounds">`;

  // Render Rounds
  for (let r = 1; r <= displayRounds; r++) {
    const roundMatches = matchesByRound[r] || [];
    const roundTitle = roundNames[r - 1] || `Vòng ${r}`;
    const roundIndex = r - 1;
    const gapMultiplier = Math.pow(2, roundIndex);
    const CELL_CENTER = cellHeight / 2;
    const lineSpacing = (BASE_LINE_SPACING * gapMultiplier) / 2;
    const athleteGap = roundIndex === 0 ? cellGap : lineSpacing - cellHeight;
    const currentMatchHeight = cellHeight + athleteGap + cellHeight;
    const matchGapValue = BASE_LINE_SPACING * gapMultiplier - currentMatchHeight;

    let topOffset = 0;
    if (roundIndex > 0) {
      let prevTopOffset = 0;
      let prevAthleteGap = cellGap;
      for (let i = 1; i < roundIndex; i++) {
        const iGapMultiplier = Math.pow(2, i);
        const iLineSpacing = (BASE_LINE_SPACING * iGapMultiplier) / 2;
        const iAthleteGap = iLineSpacing - cellHeight;
        const prevLineY = prevTopOffset + cellHeight + prevAthleteGap / 2;
        prevTopOffset = prevLineY - CELL_CENTER;
        prevAthleteGap = iAthleteGap;
      }
      const prevLineY = prevTopOffset + cellHeight + prevAthleteGap / 2;
      topOffset = prevLineY - CELL_CENTER;
    }

    html += `<div class="pdf-round"><div class="pdf-round-body">`;

    roundMatches.forEach((match, idx) => {
      const { athlete1, athlete2, winner } = match;
      const isWinner1 = winner?.id === athlete1?.id;
      const isWinner2 = winner?.id === athlete2?.id;
      const marginTop = idx === 0 ? topOffset : 0;
      const isLastRound = r === displayRounds;
      const matchNum = matchNumbers[match.id];
      const isByeMatch = match.isBye || !matchNum;
      
      html += `<div class="pdf-match-wrapper ${isByeMatch ? "is-bye" : ""}" style="margin-top: ${marginTop}px; margin-bottom: ${matchGapValue}px;">`;
      
      // Cell 1
      const name1 = athlete1?.name || "";
      const club1 = !isTeamBracket ? (athlete1?.club || "") : (hideTeamMembers ? "" : (athlete1?.members?.map(m => m.name.trim().split(/\s+/).pop()).join(', ') || ""));
      html += `<div class="pdf-cell aka ${isWinner1 ? "winner" : ""} ${athlete1?.disqualified ? "disqualified" : ""} ${!athlete1 ? "empty" : ""}" style="font-size: ${getFontSize(name1, "name")};">`;
      html += `<span class="pdf-name">${name1}</span>`;
      if (club1) html += `<span class="pdf-club" style="font-size: ${getFontSize(club1, "club")};">(${club1})</span>`;
      if (athlete1?.disqualified) html += `<span class="pdf-dq-badge" title="${athlete1.disqualifiedReason || "Loại"}">✕</span>`;
      html += `</div>`;

      // Cell 2
      const name2 = athlete2?.name || "";
      const club2 = !isTeamBracket ? (athlete2?.club || "") : (hideTeamMembers ? "" : (athlete2?.members?.map(m => m.name.trim().split(/\s+/).pop()).join(', ') || ""));
      html += `<div class="pdf-cell ao ${isWinner2 ? "winner" : ""} ${athlete2?.disqualified ? "disqualified" : ""} ${!athlete2 ? "empty" : ""}" style="margin-top: ${athleteGap}px; font-size: ${getFontSize(name2, "name")};">`;
      html += `<span class="pdf-name">${name2}</span>`;
      if (club2) html += `<span class="pdf-club" style="font-size: ${getFontSize(club2, "club")};">(${club2})</span>`;
      if (athlete2?.disqualified) html += `<span class="pdf-dq-badge" title="${athlete2.disqualifiedReason || "Loại"}">✕</span>`;
      html += `</div>`;

      // Connectors
      const lineTop = cellHeight;
      const lineHeight = athleteGap;
      const lineCenter = cellHeight + athleteGap / 2;

      // Vertical line always rendered
      html += `<div class="pdf-connector" style="height: ${currentMatchHeight}px;">`;
      html += `<div class="pdf-v-line" style="top: ${lineTop}px; height: ${lineHeight}px;"></div>`;
      html += `<div class="pdf-h-mid" style="top: ${lineCenter}px;"></div>`;
      html += `</div>`;

      // Match Number
      if (matchNum) {
        html += `<div class="pdf-match-number" style="top: ${lineCenter}px;">${matchNum}</div>`;
      }

      // Champion Slot (Dynamic Positioning)
      if (isLastRound) {
        const champOffset = -(connectorWidth + 5);
        const champName = winner?.name || "";
        const champClub = !isTeamBracket ? (winner?.club || "") : (hideTeamMembers ? "" : (winner?.members?.map(m => m.name.trim().split(/\s+/).pop()).join(', ') || ""));
        
        html += `<div class="pdf-champion-connector" style="top: ${lineCenter}px; right: ${champOffset}px;"></div>`;
        html += `<div class="pdf-champion-slot" style="top: ${lineCenter - cellHeight / 2}px; right: ${champOffset}px; font-size: ${getFontSize(champName, "name")};">`;
        html += `<span class="pdf-champion-name">${champName}</span>`;
        if (champClub) html += `<span class="pdf-champion-club" style="font-size: ${getFontSize(champClub, "club")};">(${champClub})</span>`;
        html += `</div>`;
      }

      html += `</div>`; // end match-wrapper
    });
    html += `</div></div>`; // end round
  }
  html += `</div></div>`; // end rounds & bracket-area

  if ((bracket.auxiliaryMatches || []).length || (bracket.directBronzeAthletes || []).length) {
    html += `<div style="margin:12px 0;padding:10px;border:1px solid #cbd5e1;border-radius:8px;">`;
    html += `<div style="font-weight:700;margin-bottom:6px;">TRẬN PHỤ HUY CHƯƠNG ĐỒNG / REPECHAGE</div>`;
    (bracket.auxiliaryMatches || []).forEach((match) => {
      html += `<div style="display:flex;gap:12px;padding:4px 0;"><strong>${match.matchCode || ""}</strong><span>${match.athlete1?.name || "Chưa xác định"} - ${match.athlete2?.name || "Chưa xác định"}</span></div>`;
    });
    (bracket.directBronzeAthletes || []).forEach((item) => {
      html += `<div style="padding:4px 0;"><strong>HCĐ trực tiếp nhánh ${item.side || ""}:</strong> ${item.athlete?.name || "Chưa xác định"}</div>`;
    });
    html += `</div>`;
  }

  // Medal Table
  html += `<div class="pdf-medal-table">`;
  html += `<div class="pdf-medal-header">KẾT QUẢ</div>`;
  html += `<div class="pdf-medal-row"><span class="pdf-medal-label">1.</span><span class="pdf-medal-name">...................................</span></div>`;
  html += `<div class="pdf-medal-row"><span class="pdf-medal-label">2.</span><span class="pdf-medal-name">...................................</span></div>`;
  html += `<div class="pdf-medal-row"><span class="pdf-medal-label">3.</span><span class="pdf-medal-name">...................................</span></div>`;
  if (resolveBronzeMode(category) !== BRONZE_MODES.SINGLE_BRONZE) {
    html += `<div class="pdf-medal-row"><span class="pdf-medal-label">3.</span><span class="pdf-medal-name">...................................</span></div>`;
  }
  html += `</div>`;

  html += `</div>`; // end content

  // Referees Box
  html += `<div class="pdf-referees-box">`;
  html += `<div class="pdf-ref-header">TRỌNG TÀI</div>`;
  html += `<div class="pdf-ref-grid">`;
  html += `<div class="pdf-ref-cell"></div><div class="pdf-ref-cell"></div><div class="pdf-ref-cell"></div>`;
  html += `<div class="pdf-ref-cell"></div><div class="pdf-ref-cell"></div><div class="pdf-ref-cell"></div>`;
  html += `</div></div>`;

  // Footer
  html += `<div class="pdf-footer">${footerText}</div>`;


  html += `</div>`; // end pdf-bracket
  return html;
}

function transliterate(str) {
  if (!str) return "";
  const map = {
    à: "a",
    á: "a",
    ả: "a",
    ã: "a",
    ạ: "a",
    ă: "a",
    ằ: "a",
    ắ: "a",
    ẳ: "a",
    ẵ: "a",
    ặ: "a",
    â: "a",
    ầ: "a",
    ấ: "a",
    ẩ: "a",
    ẫ: "a",
    ậ: "a",
    đ: "d",
    è: "e",
    é: "e",
    ẻ: "e",
    ẽ: "e",
    ẹ: "e",
    ê: "e",
    ề: "e",
    ế: "e",
    ể: "e",
    ễ: "e",
    ệ: "e",
    ì: "i",
    í: "i",
    ỉ: "i",
    ĩ: "i",
    ị: "i",
    ò: "o",
    ó: "o",
    ỏ: "o",
    õ: "o",
    ọ: "o",
    ô: "o",
    ồ: "o",
    ố: "o",
    ổ: "o",
    ỗ: "o",
    ộ: "o",
    ơ: "o",
    ờ: "o",
    ớ: "o",
    ở: "o",
    ỡ: "o",
    ợ: "o",
    ù: "u",
    ú: "u",
    ủ: "u",
    ũ: "u",
    ụ: "u",
    ư: "u",
    ừ: "u",
    ứ: "u",
    ử: "u",
    ữ: "u",
    ự: "u",
    ỳ: "y",
    ý: "y",
    ỷ: "y",
    ỹ: "y",
    ỵ: "y",
    À: "A",
    Á: "A",
    Ả: "A",
    Ã: "A",
    Ạ: "A",
    Ă: "A",
    Ằ: "A",
    Ắ: "A",
    Ẳ: "A",
    Ẵ: "A",
    Ặ: "A",
    Â: "A",
    Ầ: "A",
    Ấ: "A",
    Ẩ: "A",
    Ẫ: "A",
    Ậ: "A",
    Đ: "D",
    È: "E",
    É: "E",
    Ẻ: "E",
    Ẽ: "E",
    Ẹ: "E",
    Ê: "E",
    Ề: "E",
    Ế: "E",
    Ể: "E",
    Ễ: "E",
    Ệ: "E",
    Ì: "I",
    Í: "I",
    Ỉ: "I",
    Ĩ: "I",
    Ị: "I",
    Ò: "O",
    Ó: "O",
    Ỏ: "O",
    Õ: "O",
    Ọ: "O",
    Ô: "O",
    Ồ: "O",
    Ố: "O",
    Ổ: "O",
    Ỗ: "O",
    Ộ: "O",
    Ơ: "O",
    Ờ: "O",
    Ớ: "O",
    Ở: "O",
    Ỡ: "O",
    Ợ: "O",
    Ù: "U",
    Ú: "U",
    Ủ: "U",
    Ũ: "U",
    Ụ: "U",
    Ư: "U",
    Ừ: "U",
    Ứ: "U",
    Ử: "U",
    Ữ: "U",
    Ự: "U",
    Ỳ: "Y",
    Ý: "Y",
    Ỷ: "Y",
    Ỹ: "Y",
    Ỵ: "Y",
  };
  return str
    .split("")
    .map((char) => map[char] || char)
    .join("");
}

function removeVietnameseTones(str) {
  if (!str) return "";
  const map = {
    à: "a",
    á: "a",
    ả: "a",
    ã: "a",
    ạ: "a",
    ă: "a",
    ằ: "a",
    ắ: "a",
    ẳ: "a",
    ẵ: "a",
    ặ: "a",
    â: "a",
    ầ: "a",
    ấ: "a",
    ẩ: "a",
    ẫ: "a",
    ậ: "a",
    đ: "d",
    è: "e",
    é: "e",
    ẻ: "e",
    ẽ: "e",
    ẹ: "e",
    ê: "e",
    ề: "e",
    ế: "e",
    ể: "e",
    ễ: "e",
    ệ: "e",
    ì: "i",
    í: "i",
    ỉ: "i",
    ĩ: "i",
    ị: "i",
    ò: "o",
    ó: "o",
    ỏ: "o",
    õ: "o",
    ọ: "o",
    ô: "o",
    ồ: "o",
    ố: "o",
    ổ: "o",
    ỗ: "o",
    ộ: "o",
    ơ: "o",
    ờ: "o",
    ớ: "o",
    ở: "o",
    ỡ: "o",
    ợ: "o",
    ù: "u",
    ú: "u",
    ủ: "u",
    ũ: "u",
    ụ: "u",
    ư: "u",
    ừ: "u",
    ứ: "u",
    ử: "u",
    ữ: "u",
    ự: "u",
    ỳ: "y",
    ý: "y",
    ỷ: "y",
    ỹ: "y",
    ỵ: "y",
    À: "A",
    Á: "A",
    Ả: "A",
    Ã: "A",
    Ạ: "A",
    Ă: "A",
    Ằ: "A",
    Ắ: "A",
    Ẳ: "A",
    Ẵ: "A",
    Ặ: "A",
    Â: "A",
    Ầ: "A",
    Ấ: "A",
    Ẩ: "A",
    Ẫ: "A",
    Ậ: "A",
    Đ: "D",
    È: "E",
    É: "E",
    Ẻ: "E",
    Ẽ: "E",
    Ẹ: "E",
    Ê: "E",
    Ề: "E",
    Ế: "E",
    Ể: "E",
    Ễ: "E",
    Ệ: "E",
    Ì: "I",
    Í: "I",
    Ỉ: "I",
    Ĩ: "I",
    Ị: "I",
    Ò: "O",
    Ó: "O",
    Ỏ: "O",
    Õ: "O",
    Ọ: "O",
    Ô: "O",
    Ồ: "O",
    Ố: "O",
    Ổ: "O",
    Ỗ: "O",
    Ộ: "O",
    Ơ: "O",
    Ờ: "O",
    Ớ: "O",
    Ở: "O",
    Ỡ: "O",
    Ợ: "O",
    Ù: "U",
    Ú: "U",
    Ủ: "U",
    Ũ: "U",
    Ụ: "U",
    Ư: "U",
    Ừ: "U",
    Ứ: "U",
    Ử: "U",
    Ữ: "U",
    Ự: "U",
    Ỳ: "Y",
    Ý: "Y",
    Ỷ: "Y",
    Ỹ: "Y",
    Ỵ: "Y",
  };
  return str
    .split("")
    .map((char) => map[char] || char)
    .join("");
}


const KATA_REGISTRATION_LIST = [
  "Anan", "Anan Dai", "Ananko", "Aoyagi", "Bassai", "Bassai Dai", "Bassai Sho",
  "Chatanyara Kusanku", "Chibana No Kushanku", "Chinte", "Chinto", "Enpi",
  "Fukyugata Ichi", "Fukyugata Ni", "Gankaku", "Garyu", "Gekisai (Geksai) 1",
  "Gekisai (Geksai) 2", "Gojushiho", "Gojushiho Dai", "Gojushiho Sho",
  "Hakucho", "Hangetsu", "Haufa (Haffa)", "Heian Shodan", "Heian Nidan",
  "Heian Sandan", "Heian Yondan", "Heian Godan", "Heiku", "Ishimine Bassai",
  "Itosu Rohai Shodan", "Itosu Rohai Nidan", "Itosu Rohai Sandan",
  "Jiin", "Jion", "Jitte", "Juroku", "Kanchin", "Kanku Dai", "Kanku Sho",
  "Kanshu", "Kishimoto No Kushanku", "Kousoukun", "Kousoukun Dai",
  "Kousoukun Sho", "Kururunfa", "Kusanku", "Kyan No Chinto", "Kyan No Wanshu",
  "Matsukaze", "Matsumura Bassai", "Matsumura Rohai", "Meikyo", "Myojo",
  "Naifanchin Shodan", "Naifanchin Nidan", "Naifanchin Sandan", "Naihanchi",
  "Nijushiho", "Nipaipo", "Niseishi", "Ohan", "Ohan Dai",
  "Oyadomari No Passai", "Pachu", "Paiku", "Papuren",
  "Passai", "Pinan Shodan", "Pinan Nidan", "Pinan Sandan", "Pinan Yondan",
  "Pinan Godan", "Rohai", "Saifa", "Sanchin", "Sansai", "Sanseiru", "Sanseru",
  "Seichin", "Seienchin (Seiyunchin)", "Seipai", "Seiryu", "Seishan",
  "Seisan (Sesan)", "Shiho Kousoukun", "Shinpa", "Shinsei", "Shisochin",
  "Sochin", "Suparinpei", "Tekki Shodan", "Tekki Nidan", "Tekki Sandan",
  "Tensho", "Tomari Bassai", "Unshu", "Unsu", "Useishi", "Wankan", "Wanshu",
];

function escapeHtmlText(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildKataRegistrationFormHtml(tournamentName) {
  const safeTournamentName = escapeHtmlText(
    String(tournamentName || "GIẢI KARATE").trim().toUpperCase()
  );
  const rowsPerColumn = 34;
  let kataRowsHtml = "";
  for (let i = 0; i < rowsPerColumn; i++) {
    const idx1 = i + 1;
    const idx2 = i + 1 + rowsPerColumn;
    const idx3 = i + 1 + rowsPerColumn * 2;
    const k1 = escapeHtmlText(KATA_REGISTRATION_LIST[idx1 - 1] || "");
    const k2 = escapeHtmlText(KATA_REGISTRATION_LIST[idx2 - 1] || "");
    const k3 = escapeHtmlText(KATA_REGISTRATION_LIST[idx3 - 1] || "");
    kataRowsHtml += `
      <tr>
        <td class="num-col">${idx1}</td>
        <td class="name-col">${k1}</td>
        <td class="num-col">${idx2}</td>
        <td class="name-col">${k2}</td>
        <td class="num-col">${idx3}</td>
        <td class="name-col">${k3}</td>
      </tr>`;
  }

  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <title>Đăng ký thi đấu Kata</title>
  <style>
    @page {
      size: A4 portrait;
      margin: 10mm 12mm;
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    body {
      font-family: "Times New Roman", Times, serif;
      color: #000;
      background: #fff;
      font-size: 11.5pt;
      line-height: 1.25;
      padding: 2mm 4mm;
    }
    .header-tournament {
      text-align: center;
      font-weight: bold;
      font-size: 11.5pt;
      text-transform: uppercase;
      line-height: 1.3;
      margin-bottom: 4px;
    }
    .header-title {
      text-align: center;
      font-weight: bold;
      font-size: 15.5pt;
      text-transform: uppercase;
      margin-bottom: 10px;
    }
    .meta-grid {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      margin-bottom: 10px;
      font-size: 11.5pt;
      font-weight: bold;
    }
    .meta-left {
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 150px;
    }
    .checkbox-row {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .checkbox-box {
      display: inline-block;
      width: 16px;
      height: 16px;
      border: 1.5px solid #000;
      flex-shrink: 0;
    }
    .meta-right {
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .dotted-field {
      display: flex;
      align-items: baseline;
      gap: 4px;
      white-space: nowrap;
    }
    .dotted-line {
      flex: 1;
      border-bottom: 1.5px dotted #000;
      height: 14px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    .athlete-table {
      margin-bottom: 12px;
    }
    .athlete-table th,
    .athlete-table td {
      border: 1.2px solid #000;
      padding: 3px 6px;
      font-size: 11pt;
    }
    .athlete-table th {
      font-weight: bold;
      text-align: center;
    }
    .athlete-table .tt-col {
      width: 48px;
      text-align: center;
    }
    .kata-table td {
      border: 1px solid #000;
      padding: 1.5px 5px;
      font-size: 9.5pt;
      line-height: 1.2;
    }
    .kata-table .num-col {
      width: 26px;
      text-align: center;
    }
    .kata-table .name-col {
      width: calc((100% - 78px) / 3);
      text-align: left;
    }
    .footer-sign {
      margin-top: 12px;
      width: 42%;
      margin-left: auto;
      text-align: center;
      font-size: 11pt;
    }
    .footer-sign .sign-title {
      font-weight: bold;
      text-transform: uppercase;
    }
    .footer-sign .sign-note {
      font-style: italic;
      font-size: 10pt;
    }
  </style>
</head>
<body>
  <div class="header-tournament">${safeTournamentName}</div>
  <div class="header-title">ĐĂNG KÝ THI ĐẤU KATA</div>

  <div class="meta-grid">
    <div class="meta-left">
      <div class="checkbox-row"><span class="checkbox-box"></span><span>CÁ NHÂN</span></div>
      <div class="checkbox-row"><span class="checkbox-box"></span><span>ĐỒNG ĐỘI</span></div>
    </div>
    <div class="meta-right">
      <div class="dotted-field"><span>LỨA TUỔI:</span><span class="dotted-line"></span></div>
      <div class="dotted-field"><span>ĐƠN VỊ:</span><span class="dotted-line"></span></div>
    </div>
  </div>

  <table class="athlete-table">
    <thead>
      <tr>
        <th class="tt-col">TT</th>
        <th>TÊN VĐV</th>
      </tr>
    </thead>
    <tbody>
      <tr><td class="tt-col">1</td><td>&nbsp;</td></tr>
      <tr><td class="tt-col">2</td><td>&nbsp;</td></tr>
      <tr><td class="tt-col">3</td><td>&nbsp;</td></tr>
    </tbody>
  </table>

  <table class="kata-table">
    <tbody>
      ${kataRowsHtml}
    </tbody>
  </table>

  <div class="footer-sign">
    <div class="sign-title">HUẤN LUYỆN VIÊN</div>
    <div class="sign-note">(Ký và ghi rõ họ tên)</div>
  </div>
</body>
</html>`;
}

async function exportA4HtmlFormPDF(htmlContent, filename, dialogTitle, successMessage) {
  const originalCursor = document.body.style.cursor;
  document.body.style.cursor = "wait";
  try {
    if (isElectronPdfAvailable()) {
      const result = await window.electronAPI.pdf.printBracket({
        htmlContent,
        filename,
        pageFormat: "A4",
        dialogTitle,
      });
      if (result.success) {
        alert(successMessage);
      } else if (!result.canceled) {
        alert("Lỗi xuất PDF: " + result.error);
      }
      return result;
    }

    const iframe = document.createElement("iframe");
    iframe.style.position = "fixed";
    iframe.style.left = "-9999px";
    iframe.style.top = "0";
    iframe.style.width = "794px";
    iframe.style.height = "1123px";
    iframe.style.border = "0";
    document.body.appendChild(iframe);
    try {
      const doc = iframe.contentDocument;
      doc.open();
      doc.write(htmlContent);
      doc.close();
      await new Promise((resolve) => setTimeout(resolve, 250));
      const canvas = await html2canvas(doc.body, {
        scale: 2,
        backgroundColor: "#ffffff",
        useCORS: true,
      });
      const pdf = new jsPDF("p", "mm", "a4");
      const imgData = canvas.toDataURL("image/png");
      const pageWidth = pdf.internal.pageSize.getWidth();
      const pageHeight = (canvas.height * pageWidth) / canvas.width;
      pdf.addImage(imgData, "PNG", 0, 0, pageWidth, Math.min(pageHeight, 297));
      pdf.save(filename);
      return { success: true };
    } finally {
      document.body.removeChild(iframe);
    }
  } finally {
    document.body.style.cursor = originalCursor;
  }
}

function getSafeFileSuffix(tournamentName) {
  return (
    removeVietnameseTones(String(tournamentName || "Giai_Karate"))
      .replace(/[^a-zA-Z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "Mau"
  );
}

export async function exportKataRegistrationFormPDF(tournamentName) {
  const filename = `Phieu_Dang_Ky_Kata_102_${getSafeFileSuffix(tournamentName)}.pdf`;
  return exportA4HtmlFormPDF(
    buildKataRegistrationFormHtml(tournamentName),
    filename,
    "Lưu mẫu phiếu đăng ký thi đấu Kata 102 bài (PDF)",
    "Đã xuất mẫu phiếu đăng ký Kata (102 bài) thành công!"
  );
}

const KATA_SHORT_COLUMNS = [
  [
    [6, "Bassai Dai"],
    [7, "Bassai Sho"],
    [10, "Chinte"],
    [12, "Enpi"],
    [15, "Gankaku"],
    [20, "Gojushiho Dai"],
    [21, "Gojushiho Sho"],
    [23, "Hangetsu"],
    [25, "Heian Shodan"],
  ],
  [
    [26, "Heian Nidan"],
    [27, "Heian Sandan"],
    [28, "Heian Yondan"],
    [29, "Heian Godan"],
    [35, "Jiin"],
    [36, "Jion"],
    [37, "Jitte"],
    [40, "Kanku Dai"],
    [41, "Kanku Sho"],
  ],
  [
    [54, "Meikyo"],
    [60, "Nijushiho"],
    [91, "Sochin"],
    [93, "Tekki Shodan"],
    [94, "Tekki Nidan"],
    [95, "Tekki Sandan"],
    [99, "Unsu"],
    [101, "Wankan"],
    ["", ""],
  ],
];

function buildKataShortFormHtml(tournamentName) {
  const safeTournamentName = escapeHtmlText(
    String(tournamentName || "GIẢI KARATE").trim().toUpperCase()
  );
  let rowsHtml = "";
  for (let i = 0; i < 9; i++) {
    const [n1, k1] = KATA_SHORT_COLUMNS[0][i];
    const [n2, k2] = KATA_SHORT_COLUMNS[1][i];
    const [n3, k3] = KATA_SHORT_COLUMNS[2][i];
    rowsHtml += `
      <tr>
        <td class="num-col">${n1}</td>
        <td class="name-col">${escapeHtmlText(k1)}</td>
        <td class="num-col">${n2}</td>
        <td class="name-col">${escapeHtmlText(k2)}</td>
        <td class="num-col">${n3}</td>
        <td class="name-col">${escapeHtmlText(k3)}</td>
      </tr>`;
  }

  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <title>Đăng ký thi đấu Kata (rút gọn)</title>
  <style>
    @page { size: A4 portrait; margin: 12mm 14mm; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: "Times New Roman", Times, serif;
      color: #000;
      background: #fff;
      font-size: 12pt;
      line-height: 1.35;
      padding: 4mm;
    }
    .header-tournament {
      text-align: center;
      font-weight: bold;
      font-size: 11.5pt;
      text-transform: uppercase;
      line-height: 1.35;
    }
    .divider {
      width: 140px;
      border-bottom: 1.5px dashed #000;
      margin: 6px auto 16px;
    }
    .title-line {
      display: flex;
      align-items: baseline;
      justify-content: center;
      gap: 6px;
      font-weight: bold;
      font-size: 14pt;
      margin-bottom: 16px;
      white-space: nowrap;
    }
    .title-dots-sm {
      display: inline-block;
      width: 95px;
      border-bottom: 1.5px dotted #000;
    }
    .title-dots-md {
      display: inline-block;
      width: 130px;
      border-bottom: 1.5px dotted #000;
    }
    .field-row {
      display: flex;
      align-items: baseline;
      gap: 6px;
      margin-bottom: 8px;
      font-size: 12pt;
    }
    .field-label {
      font-weight: bold;
      white-space: nowrap;
    }
    .dots {
      flex: 1;
      border-bottom: 1.5px dotted #000;
      height: 15px;
    }
    .athlete-lines {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      margin-bottom: 8px;
    }
    .athlete-slots {
      width: 240px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .athlete-slot {
      display: flex;
      align-items: baseline;
      gap: 4px;
    }
    .section-caption {
      margin: 18px 0 8px;
      font-size: 11.5pt;
    }
    .section-caption strong {
      font-weight: bold;
    }
    .section-caption em {
      font-style: italic;
      font-size: 10.5pt;
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th, td {
      border: 1.2px solid #000;
      padding: 6px 8px;
      font-size: 11.5pt;
    }
    th {
      background: #ececec;
      font-weight: bold;
      text-align: center;
      text-transform: uppercase;
    }
    .num-col {
      width: 42px;
      text-align: center;
    }
    .name-col {
      width: calc((100% - 126px) / 3);
      text-align: left;
    }
    .footer-sign {
      margin-top: 22px;
      width: 38%;
      margin-left: auto;
      text-align: center;
      font-size: 11.5pt;
    }
    .footer-sign .sign-title {
      font-weight: bold;
      text-transform: uppercase;
    }
    .footer-sign .sign-note {
      font-style: italic;
      font-size: 10.5pt;
    }
  </style>
</head>
<body>
  <div class="header-tournament">${safeTournamentName}</div>
  <div class="divider"></div>

  <div class="title-line">
    <span>ĐĂNG KÝ THI ĐẤU KATA</span>
    <span class="title-dots-sm"></span>
    <span>- LỨA TUỔI:</span>
    <span class="title-dots-md"></span>
  </div>

  <div class="athlete-lines">
    <div class="field-label">VẬN ĐỘNG VIÊN:</div>
    <div class="athlete-slots">
      <div class="athlete-slot"><span>1/</span><span class="dots"></span></div>
      <div class="athlete-slot"><span>2/</span><span class="dots"></span></div>
      <div class="athlete-slot"><span>3/</span><span class="dots"></span></div>
    </div>
  </div>

  <div class="field-row"><span class="field-label">ĐƠN VỊ:</span><span class="dots"></span></div>
  <div class="field-row"><span class="field-label">MÀU ĐAI:</span><span class="dots"></span></div>
  <div class="field-row"><span class="field-label">TRẬN ĐẤU THỨ:</span><span class="dots"></span></div>

  <div class="section-caption">
    <strong>Danh sách bài kata đăng ký thi đấu</strong>
    <em>(HLV vòng tròn từ số đến hết tên bài kata đăng ký thi đấu)</em>
  </div>

  <table>
    <thead>
      <tr>
        <th class="num-col">SỐ</th>
        <th class="name-col">TÊN BÀI KATA</th>
        <th class="num-col">SỐ</th>
        <th class="name-col">TÊN BÀI KATA</th>
        <th class="num-col">SỐ</th>
        <th class="name-col">TÊN BÀI KATA</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>

  <div class="footer-sign">
    <div class="sign-title">HUẤN LUYỆN VIÊN</div>
    <div class="sign-note">(ký, ghi rõ họ tên)</div>
  </div>
</body>
</html>`;
}

export async function exportKataShortFormPDF(tournamentName) {
  const filename = `Phieu_Dang_Ky_Kata_Rut_Gon_${getSafeFileSuffix(tournamentName)}.pdf`;
  return exportA4HtmlFormPDF(
    buildKataShortFormHtml(tournamentName),
    filename,
    "Lưu mẫu phiếu đăng ký thi đấu Kata rút gọn (PDF)",
    "Đã xuất mẫu phiếu đăng ký Kata (rút gọn) thành công!"
  );
}

function buildKumiteTeamHalfHtml(safeTournamentName) {
  return `
    <div class="half-form">
      <div class="header-tournament">${safeTournamentName}</div>
      <div class="solid-line"></div>
      <div class="form-title">ĐĂNG KÝ THI ĐẤU KUMITE ĐỒNG ĐỘI</div>
      <div class="dashed-line"></div>

      <div class="row-checks">
        <div class="check-item"><span>NAM</span><span class="box"></span></div>
        <div class="check-item"><span>NỮ</span><span class="box"></span></div>
        <div class="age-field"><span>LỨA TUỔI:</span><span class="dots"></span></div>
      </div>

      <div class="two-col-row">
        <div class="col-left"><span>ĐƠN VỊ:</span><span class="dots"></span></div>
        <span class="sep">-</span>
        <div class="col-right"><span>MÀU ĐAI:</span><span class="dots"></span></div>
      </div>

      <div class="two-col-row">
        <div class="col-left"><span>GẶP ĐỘI:</span><span class="dots"></span></div>
        <span class="sep">/</span>
        <div class="col-right"><span>TRẬN ĐẤU THỨ:</span><span class="dots"></span></div>
      </div>

      <table>
        <thead>
          <tr>
            <th class="tt-col">TT</th>
            <th>TÊN VẬN ĐỘNG VIÊN</th>
          </tr>
        </thead>
        <tbody>
          <tr><td class="tt-col">1</td><td>&nbsp;</td></tr>
          <tr><td class="tt-col">2</td><td>&nbsp;</td></tr>
          <tr><td class="tt-col">3</td><td>&nbsp;</td></tr>
          <tr><td class="tt-col">4</td><td>&nbsp;</td></tr>
          <tr><td class="tt-col">5</td><td>&nbsp;</td></tr>
        </tbody>
      </table>

      <div class="footer-sign">
        <div class="sign-title">HUẤN LUYỆN VIÊN</div>
        <div class="sign-note">(ký và ghi rõ họ tên)</div>
      </div>
    </div>`;
}

function buildKumiteTeamFormHtml(tournamentName) {
  const safeTournamentName = escapeHtmlText(
    String(tournamentName || "GIẢI KARATE").trim().toUpperCase()
  );
  const half = buildKumiteTeamHalfHtml(safeTournamentName);
  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <title>Đăng ký thi đấu Kumite đồng đội</title>
  <style>
    @page { size: A4 portrait; margin: 8mm 12mm; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: "Times New Roman", Times, serif;
      color: #000;
      background: #fff;
      font-size: 11.5pt;
      line-height: 1.28;
    }
    .page-wrap {
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      min-height: 274mm;
    }
    .cut-divider {
      border-top: 1px dashed #666;
      margin: 6mm 0;
    }
    .half-form {
      padding: 2mm 2mm 0;
    }
    .header-tournament {
      text-align: center;
      font-weight: bold;
      font-size: 10.5pt;
      text-transform: uppercase;
      line-height: 1.28;
    }
    .solid-line {
      width: 180px;
      border-bottom: 1.8px solid #000;
      margin: 5px auto 8px;
    }
    .form-title {
      text-align: center;
      font-weight: bold;
      font-size: 16pt;
      text-transform: uppercase;
    }
    .dashed-line {
      width: 130px;
      border-bottom: 1.5px dashed #000;
      margin: 4px auto 12px;
    }
    .row-checks {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 24px;
      margin-bottom: 10px;
      font-weight: bold;
    }
    .check-item {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .box {
      display: inline-block;
      width: 44px;
      height: 22px;
      border: 1.5px solid #1e293b;
    }
    .age-field {
      display: flex;
      align-items: baseline;
      gap: 6px;
      width: 310px;
    }
    .two-col-row {
      display: flex;
      align-items: baseline;
      gap: 8px;
      margin-bottom: 8px;
    }
    .col-left {
      flex: 1.35;
      display: flex;
      align-items: baseline;
      gap: 6px;
      white-space: nowrap;
    }
    .col-right {
      flex: 1;
      display: flex;
      align-items: baseline;
      gap: 6px;
      white-space: nowrap;
    }
    .dots {
      flex: 1;
      border-bottom: 1.5px dotted #000;
      height: 14px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 8px;
    }
    th, td {
      border: 1.2px solid #000;
      padding: 4px 8px;
      font-size: 11pt;
    }
    th {
      font-weight: bold;
      text-align: center;
    }
    .tt-col {
      width: 72px;
      text-align: center;
    }
    .footer-sign {
      margin-top: 10px;
      width: 42%;
      margin-left: auto;
      text-align: center;
      font-size: 11pt;
    }
    .footer-sign .sign-title {
      font-weight: bold;
      text-transform: uppercase;
    }
    .footer-sign .sign-note {
      font-style: italic;
      font-size: 10.5pt;
    }
  </style>
</head>
<body>
  <div class="page-wrap">
    ${half}
    <div class="cut-divider"></div>
    ${half}
  </div>
</body>
</html>`;
}

export async function exportKumiteTeamFormPDF(tournamentName) {
  const filename = `Phieu_Dang_Ky_Kumite_Dong_Doi_${getSafeFileSuffix(tournamentName)}.pdf`;
  return exportA4HtmlFormPDF(
    buildKumiteTeamFormHtml(tournamentName),
    filename,
    "Lưu mẫu phiếu đăng ký thi đấu Kumite đồng đội (PDF)",
    "Đã xuất mẫu phiếu đăng ký Kumite đồng đội thành công!"
  );
}


function formatTournamentScheduleText(tournament) {
  const dateObj = tournament?.date ? new Date(tournament.date) : null;
  const hasValidDate = dateObj && !Number.isNaN(dateObj.getTime());
  const startStr = hasValidDate ? dateObj.toLocaleDateString("vi-VN") : "";
  const endObj = tournament?.endDate ? new Date(tournament.endDate) : null;
  const hasValidEnd = endObj && !Number.isNaN(endObj.getTime());
  const endStr = hasValidEnd ? endObj.toLocaleDateString("vi-VN") : "";

  let datePhrase = "";
  if (startStr && endStr && startStr !== endStr) {
    datePhrase = `, diễn ra từ ngày ${startStr} đến ngày ${endStr}`;
  } else if (startStr) {
    datePhrase = `, diễn ra vào ngày ${startStr}`;
  }

  const location = String(tournament?.location || "").trim();
  const locationPhrase = location ? ` tại ${escapeHtmlText(location)}` : "";
  const year = hasValidDate ? dateObj.getFullYear() : new Date().getFullYear();

  return { datePhrase, locationPhrase, year };
}

function buildCommitmentDocumentHtml({
  tournamentName,
  title,
  subtitle = "",
  introFieldsHtml = "",
  introLine,
  clauses,
  closingLine,
  signTitle,
  signNote,
  year,
}) {
  const safeName = escapeHtmlText(String(tournamentName || "GIẢI KARATE").trim());
  const clausesHtml = clauses
    .map((text, idx) => `<p class="clause">${idx + 1}. ${text}</p>`)
    .join("");

  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtmlText(title)}</title>
  <style>
    @page { size: A4 portrait; margin: 12mm 16mm; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: "Times New Roman", Times, serif;
      color: #000;
      background: #fff;
      font-size: 11.5pt;
      line-height: 1.35;
      padding: 2mm 4mm;
    }
    .nation-motto {
      text-align: center;
      font-weight: bold;
      font-size: 12pt;
    }
    .nation-sub {
      text-align: center;
      font-weight: bold;
      font-size: 11.5pt;
    }
    .motto-line {
      width: 170px;
      border-bottom: 1.2px solid #000;
      margin: 3px auto 14px;
    }
    .doc-title {
      text-align: center;
      font-weight: bold;
      font-size: 13pt;
      text-transform: uppercase;
      line-height: 1.3;
    }
    .doc-subtitle {
      text-align: center;
      font-style: italic;
      font-size: 11pt;
      margin-top: 2px;
    }
    .recipient-row {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      margin: 12px auto 14px;
      width: 88%;
      font-size: 11.5pt;
    }
    .recipient-label {
      font-weight: bold;
      font-style: italic;
      text-decoration: underline;
      white-space: nowrap;
    }
    .field-row {
      display: flex;
      align-items: baseline;
      gap: 6px;
      margin-bottom: 6px;
      white-space: nowrap;
    }
    .field-row-multi {
      display: flex;
      align-items: baseline;
      gap: 6px;
      margin-bottom: 6px;
    }
    .dots {
      flex: 1;
      border-bottom: 1.3px dotted #000;
      height: 14px;
      min-width: 40px;
    }
    .intro-line {
      margin: 8px 0 6px;
    }
    .clause {
      margin-bottom: 6px;
      text-align: justify;
    }
    .closing-line {
      margin: 8px 0 12px;
      text-align: justify;
    }
    .footer-sign {
      width: 44%;
      margin-left: auto;
      text-align: center;
      page-break-inside: avoid;
    }
    .sign-date {
      font-style: italic;
      margin-bottom: 4px;
    }
    .sign-title {
      font-weight: bold;
      text-transform: uppercase;
    }
    .sign-note {
      font-style: italic;
      font-size: 10.5pt;
      margin-top: 34px;
    }
  </style>
</head>
<body>
  <div class="nation-motto">CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM</div>
  <div class="nation-sub">Độc lập – Tự do – Hạnh phúc</div>
  <div class="motto-line"></div>

  <div class="doc-title">${title}</div>
  ${subtitle ? `<div class="doc-subtitle">${subtitle}</div>` : ""}

  <div class="recipient-row">
    <span class="recipient-label">Kính gửi :</span>
    <span>Ban tổ chức ${safeName}</span>
  </div>

  ${introFieldsHtml}

  <p class="intro-line">${introLine}</p>
  ${clausesHtml}
  <p class="closing-line">${closingLine}</p>

  <div class="footer-sign">
    <div class="sign-date">............., ngày...... tháng...... năm ${year}</div>
    <div class="sign-title">${signTitle}</div>
    <div class="sign-note">${signNote}</div>
  </div>
</body>
</html>`;
}

export async function exportParentCommitmentFormPDF(tournament) {
  const tournamentName = String(tournament?.name || "GIẢI KARATE").trim();
  const safeName = escapeHtmlText(tournamentName);
  const { datePhrase, locationPhrase, year } = formatTournamentScheduleText(tournament);

  const introFieldsHtml = `
    <div class="field-row"><span>Tên tôi là:</span><span class="dots"></span></div>
    <div class="field-row-multi">
      <span>Số CCCD:</span><span class="dots" style="flex:1.2;"></span>
      <span>cấp ngày</span><span class="dots" style="flex:0.25;"></span><span>/</span><span class="dots" style="flex:0.25;"></span><span>/</span><span class="dots" style="flex:0.35;"></span>
      <span>tại</span><span class="dots" style="flex:1;"></span>
    </div>
    <div class="field-row"><span>Địa chỉ thường trú:</span><span class="dots"></span></div>
    <div class="field-row"><span>Là phụ huynh/người giám hộ của vận động viên:</span><span class="dots"></span></div>
    <div class="field-row"><span>Đơn vị/đoàn:</span><span class="dots"></span></div>
    <div class="field-row"><span>Số điện thoại liên hệ:</span><span class="dots"></span></div>`;

  const htmlContent = buildCommitmentDocumentHtml({
    tournamentName,
    title: "BẢN CAM KẾT<br/>CỦA PHỤ HUYNH VẬN ĐỘNG VIÊN",
    introFieldsHtml,
    introLine: "Tôi xin đại diện gia đình vận động viên nêu trên cam kết thực hiện đầy đủ các nội dung sau:",
    clauses: [
      `Đồng ý cho vận động viên tham gia thi đấu tại ${safeName}${datePhrase}${locationPhrase}.`,
      "Chấp hành nghiêm túc Điều lệ giải, Nội quy thi đấu và các quy định của Ban Tổ chức; tôn trọng sự điều hành của Ban Tổ chức, Hội đồng Trọng tài và Ban Giải quyết khiếu nại trong suốt thời gian diễn ra giải đấu.",
      "Cam kết không có các hành vi, lời nói thiếu chuẩn mực gây ảnh hưởng đến uy tín, danh dự của Ban Tổ chức, Trọng tài, các đoàn, huấn luyện viên, vận động viên và những cá nhân tham gia giải đấu trước, trong và sau giải.",
      "Cam kết vận động viên có đủ điều kiện sức khỏe để tham gia thi đấu. Gia đình tự chịu trách nhiệm về tình trạng sức khỏe của vận động viên trong quá trình tham gia giải đấu.",
      "Trong trường hợp xảy ra chấn thương, tai nạn hoặc các vấn đề phát sinh ngoài ý muốn trong quá trình thi đấu, gia đình cam kết phối hợp giải quyết trên tinh thần thiện chí, đúng quy định và không khiếu nại, khiếu kiện đối với Ban Tổ chức.",
    ],
    closingLine: "Tôi xin hoàn toàn chịu trách nhiệm về các nội dung cam kết nêu trên và nghiêm túc thực hiện.",
    signTitle: "TM. GIA ĐÌNH",
    signNote: "(Ký và ghi rõ họ tên)",
    year,
  });

  const filename = `Ban_Cam_Ket_Phu_Huynh_${getSafeFileSuffix(tournamentName)}.pdf`;
  return exportA4HtmlFormPDF(
    htmlContent,
    filename,
    "Lưu Bản cam kết của phụ huynh VĐV (PDF)",
    "Đã xuất Bản cam kết của phụ huynh VĐV thành công!"
  );
}

export async function exportUnitCommitmentFormPDF(tournament) {
  const tournamentName = String(tournament?.name || "GIẢI KARATE").trim();
  const { year } = formatTournamentScheduleText(tournament);

  const htmlContent = buildCommitmentDocumentHtml({
    tournamentName,
    title: "BẢN CAM KẾT<br/>CỦA ĐẠI DIỆN ĐƠN VỊ THAM DỰ GIẢI",
    introLine: "Tôi xin đại diện đơn vị tham dự giải cam kết thực hiện đầy đủ các nội dung sau:",
    clauses: [
      "Chấp hành nghiêm túc Điều lệ giải, Nội quy thi đấu và tuyệt đối tuân thủ sự điều hành của Ban Tổ chức, Hội đồng Trọng tài, Ban Giải quyết khiếu nại trong suốt thời gian diễn ra giải đấu.",
      "Đảm bảo các thành viên thuộc đơn vị quản lý không có hành vi, lời nói thiếu chuẩn mực làm ảnh hưởng đến uy tín, danh dự của Ban Tổ chức, Trọng tài, các đoàn, huấn luyện viên, vận động viên và các cá nhân tham gia giải đấu.",
      "Đảm bảo các vận động viên thuộc đơn vị có đủ điều kiện sức khỏe để tham gia thi đấu và tự chịu trách nhiệm về tình trạng sức khỏe của vận động viên trong suốt quá trình tham dự giải.",
      "Trong trường hợp xảy ra chấn thương, tai nạn hoặc các sự cố ngoài ý muốn đối với vận động viên thuộc đơn vị quản lý, chúng tôi cam kết phối hợp giải quyết trên tinh thần thiện chí, đúng quy định và không khiếu nại, khiếu kiện đối với Ban tổ chức.",
      "Đảm bảo công tác quản lý, chỉ đạo và điều hành đơn vị tham dự giải theo đúng tinh thần thượng võ, trung thực, đoàn kết, văn minh và fair-play.",
    ],
    closingLine: "Tôi xin hoàn toàn chịu trách nhiệm về các nội dung cam kết nêu trên và nghiêm túc thực hiện. Tôi xin cam kết thực hiện các nội dung như đã nêu trên!",
    signTitle: "Đại diện đơn vị cam kết",
    signNote: "(ký và ghi rõ họ tên)",
    year,
  });

  const filename = `Ban_Cam_Ket_Don_Vi_${getSafeFileSuffix(tournamentName)}.pdf`;
  return exportA4HtmlFormPDF(
    htmlContent,
    filename,
    "Lưu Bản cam kết của đại diện đơn vị (PDF)",
    "Đã xuất Bản cam kết của đại diện đơn vị thành công!"
  );
}

export async function exportAthleteCommitmentFormPDF(tournament) {
  const tournamentName = String(tournament?.name || "GIẢI KARATE").trim();
  const safeName = escapeHtmlText(tournamentName);
  const { datePhrase, locationPhrase, year } = formatTournamentScheduleText(tournament);

  const introFieldsHtml = `
    <div class="field-row"><span>Tên tôi là:</span><span class="dots"></span></div>
    <div class="field-row"><span>Ngày tháng năm sinh:</span><span class="dots"></span></div>
    <div class="field-row-multi">
      <span>Số CCCD:</span><span class="dots" style="flex:1.2;"></span>
      <span>cấp ngày</span><span class="dots" style="flex:0.25;"></span><span>/</span><span class="dots" style="flex:0.25;"></span><span>/</span><span class="dots" style="flex:0.35;"></span>
      <span>tại</span><span class="dots" style="flex:1;"></span>
    </div>
    <div class="field-row"><span>Địa chỉ thường trú:</span><span class="dots"></span></div>
    <div class="field-row"><span>Đơn vị/đoàn:</span><span class="dots"></span></div>
    <div class="field-row"><span>Số điện thoại liên hệ:</span><span class="dots"></span></div>`;

  const htmlContent = buildCommitmentDocumentHtml({
    tournamentName,
    title: "BẢN CAM KẾT<br/>CỦA VẬN ĐỘNG VIÊN THAM DỰ GIẢI",
    subtitle: "(Áp dụng với Vận động viên đủ 18 tuổi trở lên)",
    introFieldsHtml,
    introLine: "Tôi xin cam kết thực hiện đầy đủ các nội dung sau:",
    clauses: [
      `Tự nguyện tham gia thi đấu tại ${safeName}${datePhrase}${locationPhrase}.`,
      "Chấp hành nghiêm túc Điều lệ giải, Nội quy thi đấu và tuyệt đối tuân thủ sự điều hành của Ban Tổ chức, Hội đồng Trọng tài, Ban Giải quyết khiếu nại trong suốt thời gian diễn ra giải đấu.",
      "Cam kết không có các hành vi, lời nói thiếu chuẩn mực làm ảnh hưởng đến uy tín, danh dự của Ban Tổ chức, Trọng tài, các đoàn, huấn luyện viên, vận động viên và những cá nhân tham gia giải đấu trước, trong và sau giải.",
      "Cam kết bản thân có đủ điều kiện sức khỏe để tham gia thi đấu và tự chịu trách nhiệm về tình trạng sức khỏe của mình trong suốt quá trình tham dự giải.",
      "Trong trường hợp xảy ra chấn thương, tai nạn hoặc các sự cố ngoài ý muốn trong quá trình tham gia giải đấu, tôi cam kết phối hợp giải quyết trên tinh thần thiện chí, đúng quy định và không khiếu nại, khiếu kiện đối với Ban tổ chức nếu sự việc xảy ra ngoài phạm vi trách nhiệm của Ban Tổ chức.",
      "Cam kết thi đấu trung thực, cao thượng, đúng tinh thần võ đạo và fair-play.",
    ],
    closingLine: "Tôi xin hoàn toàn chịu trách nhiệm về các nội dung cam kết nêu trên và nghiêm túc thực hiện.",
    signTitle: "NGƯỜI CAM KẾT",
    signNote: "(Ký và ghi rõ họ tên)",
    year,
  });

  const filename = `Ban_Cam_Ket_VDV_${getSafeFileSuffix(tournamentName)}.pdf`;
  return exportA4HtmlFormPDF(
    htmlContent,
    filename,
    "Lưu Bản cam kết của VĐV (PDF)",
    "Đã xuất Bản cam kết của VĐV thành công!"
  );
}


export async function exportProgramSchedulePDF(
  schedule,
  categories,
  customEvents,
  matCount,
  tournament,
  selectedDate,
  sessionConfig,
  tournamentDays = []
) {
  const tournamentName = String(tournament?.name || "GIẢI KARATE").trim();
  const safeName = escapeHtmlText(tournamentName.toUpperCase());
  const location = String(tournament?.location || "").trim();

  const morningStart = sessionConfig?.morningStart || "07:30";
  const morningEnd = sessionConfig?.morningEnd || "12:00";
  const afternoonStart = sessionConfig?.afternoonStart || "13:30";

  const toMinutes = (hhmm) => {
    const [h, m] = String(hhmm || "00:00").split(":").map(Number);
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
  };
  const fromMinutes = (totalMins) => {
    const m = Math.max(0, Math.round(totalMins));
    const hh = String(Math.floor(m / 60)).padStart(2, "0");
    const mm = String(m % 60).padStart(2, "0");
    return `${hh}h${mm}`;
  };
  const formatTimeLabel = (hhmm) => String(hhmm || "").replace(":", "h");

  const afternoonStartMin = toMinutes(afternoonStart);

  const daysList =
    Array.isArray(tournamentDays) && tournamentDays.length > 0
      ? tournamentDays
      : selectedDate
        ? [selectedDate]
        : [tournament?.date || new Date().toISOString().slice(0, 10)];

  const formatDayHeader = (dateValue) => {
    const d = dateValue ? new Date(dateValue) : null;
    if (!d || Number.isNaN(d.getTime())) return String(dateValue || "");
    return `ngày ${String(d.getDate()).padStart(2, "0")} tháng ${String(d.getMonth() + 1).padStart(2, "0")} năm ${d.getFullYear()}`;
  };

  const renderMatList = (entries) => {
    const byMat = new Map();
    for (const entry of entries) {
      const mat = Number(entry.mat) || 1;
      if (!byMat.has(mat)) byMat.set(mat, []);
      byMat.get(mat).push(entry);
    }
    const mats = [...byMat.keys()].sort((a, b) => a - b);
    return mats
      .map((mat) => {
        const items = byMat
          .get(mat)
          .slice()
          .sort((a, b) => {
            const diff = toMinutes(a.time) - toMinutes(b.time);
            return diff !== 0 ? diff : (Number(a.order) || 0) - (Number(b.order) || 0);
          });
        const lines = items
          .map((item) => `<div>${escapeHtmlText(item.category.name)}</div>`)
          .join("");
        return `<div class="mat-block"><div class="mat-title">Thảm ${mat}:</div>${lines}</div>`;
      })
      .join("");
  };

  const renderDayRows = (dayDate) => {
    const dayEntries = Object.entries(schedule || {})
      .filter(([, item]) => item && (!dayDate || !item.date || item.date === dayDate))
      .map(([categoryId, item]) => {
        const cat = (categories || []).find((c) => c.id === categoryId);
        return cat ? { ...item, category: cat } : null;
      })
      .filter(Boolean)
      .sort((a, b) => toMinutes(a.time) - toMinutes(b.time));

    const dayEvents = (customEvents || [])
      .filter((ev) => ev && (!dayDate || !ev.date || ev.date === dayDate))
      .map((ev) => {
        const startMin = toMinutes(ev.time || "00:00");
        const duration = Math.max(5, Number(ev.duration) || 30);
        return {
          ...ev,
          startMin,
          endMin: startMin + duration,
        };
      })
      .sort((a, b) => a.startMin - b.startMin);

    if (dayEntries.length === 0 && dayEvents.length === 0) {
      return `<tr><td colspan="3" style="text-align:center;">Chưa có lịch thi đấu cho ${escapeHtmlText(formatDayHeader(dayDate))}.</td></tr>`;
    }

    // Build chronological segments: customEvents split match entries into before/between/after blocks.
    const rows = [];
    let cursorMin = 0;
    let shownMorningHeading = false;
    let shownAfternoonHeading = false;

    const pushMatchSegment = (segmentEntries, rangeStartMin, rangeEndMin) => {
      if (segmentEntries.length === 0) return;
      const firstEntryMin = Math.min(...segmentEntries.map((e) => toMinutes(e.time)));
      const lastEntryMax = Math.max(
        ...segmentEntries.map((e) => toMinutes(e.endTime || e.time) + (e.endTime ? 0 : 15))
      );
      const startLabel = fromMinutes(rangeStartMin > 0 ? Math.min(rangeStartMin, firstEntryMin) : firstEntryMin);
      const endLabel =
        rangeEndMin !== null && rangeEndMin < 24 * 60
          ? fromMinutes(Math.max(rangeEndMin, lastEntryMax))
          : "hết nội dung";

      const isAfternoon = firstEntryMin >= afternoonStartMin;
      let heading = "";
      if (!isAfternoon) {
        heading = shownMorningHeading
          ? "Tiếp tục các nội dung thi đấu buổi sáng:"
          : "Nội dung thi đấu buổi sáng:";
        shownMorningHeading = true;
      } else {
        heading = shownAfternoonHeading
          ? "Tiếp tục các nội dung thi đấu buổi chiều:"
          : "Nội dung thi đấu buổi chiều:";
        shownAfternoonHeading = true;
      }

      rows.push(`
        <tr>
          <td class="time-col">${startLabel} –<br/>${endLabel}</td>
          <td>
            <div class="session-heading">${heading}</div>
            ${renderMatList(segmentEntries)}
          </td>
          <td class="actor-col">BTC, Trọng tài, HLV, VĐV các đoàn</td>
        </tr>`);
    };

    for (const ev of dayEvents) {
      const beforeEntries = dayEntries.filter((entry) => {
        const t = toMinutes(entry.time);
        return t >= cursorMin && t < ev.startMin;
      });
      pushMatchSegment(beforeEntries, cursorMin, ev.startMin);

      const isLunch = /nghỉ trưa/i.test(String(ev.name || ""));
      const matNote = Number(ev.mat) > 0 ? ` (Thảm ${ev.mat})` : "";
      if (isLunch) {
        rows.push(`
          <tr>
            <td class="time-col">${fromMinutes(ev.startMin)} –<br/>${fromMinutes(ev.endMin)}</td>
            <td colspan="2" style="text-align:center;font-weight:bold;font-style:italic;">${escapeHtmlText(ev.name)}${escapeHtmlText(matNote)}</td>
          </tr>`);
      } else {
        rows.push(`
          <tr>
            <td class="time-col">${fromMinutes(ev.startMin)} –<br/>${fromMinutes(ev.endMin)}</td>
            <td><strong>${escapeHtmlText(ev.name || "Sự kiện")}${escapeHtmlText(matNote)}</strong>${ev.description ? `<div>${escapeHtmlText(ev.description)}</div>` : ""}</td>
            <td class="actor-col">BTC, Trọng tài, các đoàn</td>
          </tr>`);
      }
      cursorMin = Math.max(cursorMin, ev.endMin);
    }

    const remainingEntries = dayEntries.filter((entry) => toMinutes(entry.time) >= cursorMin);
    const remainingMorning = remainingEntries.filter((e) => toMinutes(e.time) < afternoonStartMin);
    const remainingAfternoon = remainingEntries.filter((e) => toMinutes(e.time) >= afternoonStartMin);

    if (remainingMorning.length > 0 && remainingAfternoon.length > 0) {
      pushMatchSegment(remainingMorning, cursorMin, toMinutes(morningEnd));
      rows.push(`
        <tr>
          <td class="time-col">${formatTimeLabel(morningEnd)} –<br/>${formatTimeLabel(afternoonStart)}</td>
          <td colspan="2" style="text-align:center;font-weight:bold;font-style:italic;">Nghỉ trưa</td>
        </tr>`);
      pushMatchSegment(remainingAfternoon, afternoonStartMin, null);
    } else if (remainingMorning.length > 0) {
      pushMatchSegment(remainingMorning, cursorMin, toMinutes(morningEnd));
    } else if (remainingAfternoon.length > 0) {
      pushMatchSegment(remainingAfternoon, Math.max(cursorMin, afternoonStartMin), null);
    }

    return rows.join("");
  };

  let allDaysHtml = "";
  for (let i = 0; i < daysList.length; i++) {
    const dayDate = daysList[i];
    if (daysList.length > 1) {
      allDaysHtml += `
        <tr>
          <td colspan="3" style="background:#f1f5f9;font-weight:bold;text-align:center;text-transform:uppercase;">
            Ngày ${i + 1} (${escapeHtmlText(formatDayHeader(dayDate))})
          </td>
        </tr>`;
    }
    allDaysHtml += renderDayRows(dayDate);
  }

  const firstDayText = formatDayHeader(daysList[0]);

  const htmlContent = `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <title>Chương trình thi đấu</title>
  <style>
    @page { size: A4 portrait; margin: 12mm 14mm; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: "Times New Roman", Times, serif;
      color: #000;
      background: #fff;
      font-size: 11.5pt;
      line-height: 1.35;
    }
    .nation-block {
      text-align: right;
      font-weight: bold;
      font-size: 11pt;
      margin-bottom: 10px;
    }
    .nation-block span {
      display: inline-block;
      text-align: center;
    }
    .nation-line {
      border-bottom: 1px solid #000;
      width: 150px;
      margin: 2px auto 0;
    }
    .program-title {
      text-align: center;
      font-weight: bold;
      font-size: 13.5pt;
      text-transform: uppercase;
      line-height: 1.35;
      margin-bottom: 10px;
    }
    .meta-line {
      margin-bottom: 4px;
      font-size: 11.5pt;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 10px;
    }
    thead { display: table-header-group; }
    th, td {
      border: 1.2px solid #000;
      padding: 6px 8px;
      vertical-align: top;
      font-size: 11pt;
    }
    th {
      text-align: center;
      font-weight: bold;
    }
    .time-col {
      width: 95px;
      text-align: center;
      font-weight: bold;
      white-space: nowrap;
    }
    .actor-col {
      width: 115px;
    }
    .session-heading {
      font-weight: bold;
      text-decoration: underline;
      margin-bottom: 6px;
    }
    .mat-block {
      margin-bottom: 8px;
    }
    .mat-title {
      font-weight: bold;
      text-decoration: underline;
      margin-bottom: 2px;
    }
    .footer-sign {
      margin-top: 14px;
      width: 40%;
      margin-left: auto;
      text-align: center;
      font-weight: bold;
      text-transform: uppercase;
      page-break-inside: avoid;
    }
  </style>
</head>
<body>
  <div class="nation-block">
    <span>
      CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM<br/>
      Độc lập – Tự do – Hạnh phúc
      <div class="nation-line"></div>
    </span>
  </div>

  <div class="program-title">CHƯƠNG TRÌNH<br/>${safeName}</div>
  <div class="meta-line">Thời gian: Từ ${escapeHtmlText(formatTimeLabel(morningStart))} ${escapeHtmlText(firstDayText)}</div>
  ${location ? `<div class="meta-line">Địa điểm: ${escapeHtmlText(location)}</div>` : ""}

  <table>
    <thead>
      <tr>
        <th class="time-col">Thời gian</th>
        <th>Nội dung</th>
        <th class="actor-col">Thực hiện</th>
      </tr>
    </thead>
    <tbody>
      ${allDaysHtml}
    </tbody>
  </table>

  <div class="footer-sign">TM. BAN TỔ CHỨC</div>
</body>
</html>`;

  const filename = `Chuong_Trinh_Thi_Dau_${getSafeFileSuffix(tournamentName)}.pdf`;
  return exportA4HtmlFormPDF(
    htmlContent,
    filename,
    "Lưu Chương trình thi đấu (PDF)",
    "Đã xuất Chương trình thi đấu thành công!"
  );
}
