import { useState, useEffect, useRef } from "react";
import { useParams, Link } from "react-router-dom";
import {
  useTournament,
  useTournamentDispatch,
  ACTIONS,
} from "../context/TournamentContext";
import Modal from "../components/common/Modal";
import { useToast } from "../components/common/Toast";
import * as XLSX from "xlsx";
import { updateMatchResult as applyMatchResult, getSeedAssignments, rebuildBracketFromSeeds } from "../utils/drawEngine";
import {
  getTeamSizeForCategory,
  getTeamsFromAthletes,
  isTeamCategory as isTeamCategoryMeta,
} from "../utils/teamDraw";
import { calculateClubFeeSummary } from "../utils/feeCalculation";
import { getEstimatedMatchCount } from "../services/scheduleService";
import { exportAchievementConfirmationDocx } from "../services/achievementConfirmationDocxService";
import { getAppBaseUrl, getTournamentLogos, getTournamentSignatures } from "../services/pdfService";
import { useOnboarding } from "../context/OnboardingContext";
import appIcon from "../assets/icon.png";
import excelLogo from "../assets/excel-logo.svg";
import wordLogo from "../assets/word-logo.svg";
import "./StatisticsPage.css";
import { getComputedCategoryResults, getSavedResultWarnings } from "../domain/bronzeIntegration.js";
import AthleteCheckPanel from "../components/AthleteCheck/AthleteCheckPanel";
import { isCategoryDrawEligible } from "../utils/drawEligibility";
import { buildDelegationStatistics } from "../utils/delegationStatistics";
import {
  normalizeClubComparisonKey,
  normalizeResultClubReferences,
  resolveCanonicalClubName,
} from "../utils/clubNameNormalization";
import { mergeFeePaymentState, pullFeePaymentStateFromCloud } from "../services/cloudSyncService";

const escapeHtml = (value = "") =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");

const DEFAULT_FEE_SETTINGS = {
  feeMode: "per_athlete",
  individualFee: 300000,
  teamFee: 500000,
  enableSurcharge: false,
  surchargeFee: 150000,
  quantityTierMethod: "per_unit",
  quantityTiers: [],
};

export default function StatisticsPage() {
  const { id } = useParams();
  const { tournaments } = useTournament();
  const dispatch = useTournamentDispatch();
  const fileInputRef = useRef(null);
  const { toast } = useToast();
  const { activeHint, clearHint } = useOnboarding();

  const tournament = tournaments.find((t) => t.id === id);
  const isSchoolTournament = Boolean(tournament?.isSchoolTournament);
  const [activeTab, setActiveTab] = useState("overview"); // overview | results | medals | delegation | club-progress | fees

  // Tự động chuyển tab và cuộn tới phần được highlight khi có gợi ý (Re-enactment)
  useEffect(() => {
    if (activeHint === "check_fees") {
      setActiveTab("fees");
    }
    
    if (activeHint) {
      setTimeout(() => {
        const highlighted = document.querySelector(".hint-pulse");
        if (highlighted) {
          highlighted.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      }, 500);
    }
  }, [activeHint]);
  const [showResultModal, setShowResultModal] = useState(null);
  const [resultForm, setResultForm] = useState({
    first: "",
    second: "",
    third1: "",
    third2: "",
    club1: "",
    club2: "",
    club3a: "",
    club3b: "",
  });

  // Filters
  const [filterType, setFilterType] = useState("all"); // all | kata | kumite
  const [filterGender, setFilterGender] = useState("all"); // all | male | female
  const [filterSession, setFilterSession] = useState("all"); // all | buoi1 | buoi2 | ...
  const [filterClub, setFilterClub] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedForExport, setSelectedForExport] = useState(new Set());
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [exportBirthYear, setExportBirthYear] = useState(false);
  const [filterPrinted, setFilterPrinted] = useState("all"); // all | printed | unprinted
  const [clubProgressDate, setClubProgressDate] = useState("all");
  const [clubProgressSession, setClubProgressSession] = useState("all");
  const [clubProgressCategory, setClubProgressCategory] = useState("all");
  const [expandedClubProgress, setExpandedClubProgress] = useState(() => new Set());
  const [importPreview, setImportPreview] = useState(null); // { rows, fileName, mergedResults, stats }
  const [importMode, setImportMode] = useState("merge"); // 'merge' | 'overwrite'
  const [editingClubReg, setEditingClubReg] = useState(null); // club name being edited
  const [clubRegForm, setClubRegForm] = useState({
    coaches: [""],
    teamLeader: "",
  });
  const [feeSettings, setFeeSettings] = useState(() => {
    return { ...DEFAULT_FEE_SETTINGS, ...(tournament?.feeSettings || {}) };
  });
  const [feePayments, setFeePayments] = useState(() => {
    return tournament?.feePayments || {};
  });
  const [feePaymentUpdatedAt, setFeePaymentUpdatedAt] = useState(() => {
    return tournament?.feePaymentUpdatedAt || {};
  });
  useEffect(() => {
    setFeeSettings({ ...DEFAULT_FEE_SETTINGS, ...(tournament?.feeSettings || {}) });
    setFeePayments(tournament?.feePayments || {});
    setFeePaymentUpdatedAt(tournament?.feePaymentUpdatedAt || {});
  }, [tournament?.id]);
  useEffect(() => {
    if (!tournament?.id) return undefined;
    let active = true;
    pullFeePaymentStateFromCloud(tournament.id).then((cloudState) => {
      if (!active || Object.keys(cloudState.payments).length === 0) return;
      const mergedState = mergeFeePaymentState(
        tournament.feePayments,
        tournament.feePaymentUpdatedAt,
        cloudState.payments,
        cloudState.updatedAt,
      );
      setFeePayments(mergedState.payments);
      setFeePaymentUpdatedAt(mergedState.updatedAt);
      dispatch({
        type: ACTIONS.UPDATE_TOURNAMENT,
        payload: { id: tournament.id, feePayments: mergedState.payments, feePaymentUpdatedAt: mergedState.updatedAt },
      });
    });
    return () => {
      active = false;
    };
  }, [tournament?.id]);
  // States for checkbox selection in Delegation tab
  const [selectedDelegationCategories, setSelectedDelegationCategories] =
    useState(new Set());
  const [delegationEligibilityFilter, setDelegationEligibilityFilter] =
    useState("all"); // all | eligible | ineligible
  const [selectedDelegationClubs, setSelectedDelegationClubs] = useState(
    new Set()
  );
  const [clubBatchExport, setClubBatchExport] = useState({
    type: "",
    current: 0,
    total: 0,
  });

  // PDF loading state
  const [isPdfLoading, setIsPdfLoading] = useState(false);

  // States for checkbox selection in Medal Tally tab
  const [selectedTallyClubs, setSelectedTallyClubs] = useState(new Set());

  if (!tournament) {
    return (
      <div className="page">
        <div className="container">
          <div className="not-found">
            <h2>Không tìm thấy giải đấu</h2>
            <Link to="/admin" className="btn btn-primary">
              Về quản lý giải đấu
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const getCategoryMedalMeta = (cat) => {
    const nameLower = cat.name?.toLowerCase() || '';
    const typeLower = cat.type?.toLowerCase() || '';
    const type = typeLower === 'kata' || nameLower.includes('kata') ? 'kata' : 'kumite';
    return { isTeamCategory: isTeamCategoryMeta(cat), type };
  };

  // ===== PDF PRINT HELPER =====
  /**
   * Tạo iframe ẩn, ghi HTML vào, chờ load xong rồi mới print.
   * Hiển thị loading overlay trong lúc chờ.
   */
  const printIframeWithLoading = (htmlContent, title = "In PDF") => {
    setIsPdfLoading(true);
    const printFrame = document.createElement("iframe");
    printFrame.style.position = "fixed";
    printFrame.style.left = "-9999px";
    printFrame.style.top = "0";
    printFrame.style.width = "210mm";
    printFrame.style.height = "297mm";
    printFrame.style.border = "none";
    document.body.appendChild(printFrame);

    const doc = printFrame.contentDocument || printFrame.contentWindow.document;
    doc.open();
    doc.write(htmlContent);
    doc.close();

    // Chờ iframe load xong (bao gồm cả ảnh logo)
    const doAfterLoad = () => {
      // Thêm thêm 400ms sau load để đảm bảo ảnh render xong
      setTimeout(() => {
        setIsPdfLoading(false);
        printFrame.contentWindow.print();
        setTimeout(() => {
          if (document.body.contains(printFrame)) {
            document.body.removeChild(printFrame);
          }
        }, 1500);
      }, 400);
    };

    // Dùng onload nếu có thể, fallback sang setTimeout nếu iframe load quá nhanh
    if (printFrame.contentDocument?.readyState === "complete") {
      doAfterLoad();
    } else {
      printFrame.onload = doAfterLoad;
      // Safety timeout: nếu 8 giây vẫn chưa load thì vẫn print
      setTimeout(() => {
        if (isPdfLoading) {
          setIsPdfLoading(false);
          try {
            printFrame.contentWindow.print();
          } catch (e) {}
          setTimeout(() => {
            if (document.body.contains(printFrame))
              document.body.removeChild(printFrame);
          }, 1500);
        }
      }, 8000);
    }
  };

  // ===== SCHEDULE SESSION HELPERS =====
  const schedule = tournament.schedule || {};

  // Get category's schedule session key (e.g., "2026-03-01_morning")
  const getCategorySessionKey = (catId) => {
    const s = schedule[catId];
    if (!s || !s.date) return null;
    const timeNum = parseInt((s.time || "08:00").replace(":", ""));
    const period = timeNum < 1200 ? "morning" : "afternoon";
    return `${s.date}_${period}`;
  };

  // Generate schedule-based sessions
  const getScheduleSessions = () => {
    const sessSet = new Set();
    tournament.categories.forEach((c) => {
      const key = getCategorySessionKey(c.id);
      if (key) sessSet.add(key);
    });
    return Array.from(sessSet).sort();
  };

  const scheduleSessions = getScheduleSessions();

  const getScheduleSessionLabel = (key) => {
    if (!key) return "";
    const [date, period] = key.split("_");
    const startDate = tournament.startDate || tournament.date;
    const d = new Date(date);
    const startD = new Date(startDate);
    const dayDiff = Math.round((d - startD) / (1000 * 60 * 60 * 24));
    const dayNum = dayDiff + 1;
    const periodLabel = period === "morning" ? "Sáng" : "Chiều";
    return `Ngày ${dayNum} - ${periodLabel} (${d.toLocaleDateString("vi-VN", {
      day: "2-digit",
      month: "2-digit",
    })})`;
  };

  // ===== FILTER CATEGORIES =====
  const getFilteredCategories = () => {
    let cats = [...tournament.categories];
    if (filterType !== "all") {
      cats = cats.filter((c) => c.type === filterType);
    }
    if (filterGender !== "all") {
      cats = cats.filter((c) => c.gender === filterGender);
    }
    if (filterSession !== "all") {
      cats = cats.filter((c) => getCategorySessionKey(c.id) === filterSession);
    }
    if (filterClub !== "all") {
      const clubKey = normalizeClubComparisonKey(filterClub);
      cats = cats.filter((c) => {
        const r = getCategoryResults(c.id);
        if (!r) return false;
        return [r.club1, r.club2, r.club3a, r.club3b].some(
          (club) => normalizeClubComparisonKey(resolveTallyClubName(club)) === clubKey,
        );
      });
    }
    if (searchQuery.trim() !== "") {
      const q = searchQuery.toLowerCase().trim();
      cats = cats.filter((c) => c.name.toLowerCase().includes(q));
    }
    if (filterPrinted !== "all") {
      const printedSet = tournament.printedResults || {};
      cats = cats.filter((c) =>
        filterPrinted === "printed" ? !!printedSet[c.id] : !printedSet[c.id]
      );
    }
    return cats;
  };

  // ===== TOGGLE PRINTED STATUS =====
  const handleTogglePrinted = (catId) => {
    const current = tournament.printedResults || {};
    const newPrinted = { ...current, [catId]: !current[catId] };
    dispatch({
      type: ACTIONS.UPDATE_TOURNAMENT,
      payload: { id: tournament.id, printedResults: newPrinted },
    });
  };

  const handleResetPrintedStatus = () => {
    dispatch({
      type: ACTIONS.UPDATE_TOURNAMENT,
      payload: { id: tournament.id, printedResults: {} },
    });
    toast.success("Đã reset trạng thái in!");
  };

  // ===== STATISTICS HELPERS =====
  const getAllAthletes = () => {
    const athletes = [];
    tournament.categories.forEach((cat) => {
      (cat.athletes || []).forEach((a) => {
        athletes.push({
          ...a,
          categoryName: cat.name,
          categoryId: cat.id,
          isTeam: Boolean(a.isTeam || cat.isTeam || isTeamCategoryMeta(cat)),
        });
      });
    });
    return athletes;
  };

  const getAthleteIdentityKey = (athlete) =>
    `${(athlete.name || "").replace(/\s+/g, " ").trim().toLowerCase()}_${(athlete.club || "").trim().toLowerCase()}`;

  const dedupeRegistrationEntries = (athletes) => {
    const entries = new Map();
    athletes.forEach((athlete) => {
      const key = `${getAthleteIdentityKey(athlete)}_${athlete.categoryId || athlete.categoryName || ""}`;
      if (!entries.has(key)) entries.set(key, athlete);
    });
    return [...entries.values()];
  };

  const handleFeeSettingsChange = (field, value) => {
    const newSettings = { ...feeSettings, [field]: value };
    setFeeSettings(newSettings);
    dispatch({
      type: ACTIONS.UPDATE_TOURNAMENT,
      payload: { id: tournament.id, feeSettings: newSettings },
    });
  };

  const handleTogglePayment = (clubName) => {
    const newPayments = { ...feePayments, [clubName]: !feePayments[clubName] };
    const newUpdatedAt = { ...feePaymentUpdatedAt, [clubName]: Date.now() };
    setFeePayments(newPayments);
    setFeePaymentUpdatedAt(newUpdatedAt);
    dispatch({
      type: ACTIONS.UPDATE_TOURNAMENT,
      payload: { id: tournament.id, feePayments: newPayments, feePaymentUpdatedAt: newUpdatedAt },
    });
  };

  const getClubFeeSummary = () => {
    return calculateClubFeeSummary({
      categories: tournament.categories,
      clubs,
      feeSettings,
      tournament,
    });
  };

  const formatCurrency = (amount) => {
    return new Intl.NumberFormat("vi-VN", {
      style: "currency",
      currency: "VND",
    }).format(amount);
  };

  const formatFeeInput = (amount) =>
    new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 }).format(
      Number(amount) || 0
    );

  const handleFeeInputChange = (field, inputValue) => {
    const numericValue = Number(inputValue.replace(/\D/g, "")) || 0;
    handleFeeSettingsChange(field, numericValue);
  };

  const feeMode = feeSettings.feeMode || "per_athlete";
  const quantityTiers = Array.isArray(feeSettings.quantityTiers) ? feeSettings.quantityTiers : [];

  const updateQuantityTier = (index, field, value) => {
    const next = quantityTiers.map((tier, tierIndex) =>
      tierIndex === index ? { ...tier, [field]: Number(value.replace(/\D/g, "")) || 0 } : tier
    );
    handleFeeSettingsChange("quantityTiers", next);
  };

  const getClubs = () => {
    const clubSet = new Set();
    tournament.categories.forEach((cat) => {
      (cat.athletes || []).forEach((a) => {
        if (a.club) clubSet.add(a.club.trim());
      });
    });
    return Array.from(clubSet).sort();
  };

  const getGenderCount = (gender) => {
    return getAllAthletes().filter((a) => a.gender === gender).length;
  };

  const getUniqueAthletesCount = () => {
    const unique = new Set();
    getAllAthletes().forEach((a) => {
      const key = getAthleteIdentityKey(a);
      unique.add(key);
    });
    return unique.size;
  };

  const getEstimatedMedals = () => {
    let gold = 0, silver = 0, bronze = 0;
    const splitSettings = tournament.splitSettings || { enabled: false, threshold: 20 };

    tournament.categories.forEach((cat) => {
      const { isTeamCategory } = getCategoryMedalMeta(cat);
      
      // Calculate how many sets of medals are awarded (accounts for Sigma splits)
      let setsCount = 1;
      const threshold = splitSettings.threshold || 20;
      const athleteCount = cat.athletes?.length || 0;

      if (cat.sigmaCount && cat.sigmaCount > 1) {
        setsCount = cat.sigmaCount;
      } else if (cat.sigmaSplitEnabled === false) {
        setsCount = 1;
      } else if (cat.sigmaSplitEnabled === true) {
        setsCount = athleteCount > 1 ? Math.max(2, Math.floor(athleteCount / threshold)) : 1;
      } else if (splitSettings.enabled && athleteCount > threshold) {
        setsCount = Math.max(2, Math.floor(athleteCount / threshold));
      }

      if (isTeamCategory) {
        // Team: medals per participant depending on type
        const teamSize = getTeamSizeForCategory(cat, tournament);
        gold += teamSize * setsCount;
        silver += teamSize * setsCount;
        bronze += (teamSize * 2) * setsCount;
      } else {
        // Individual: 1 gold, 1 silver, 2 bronze per category (per set)
        gold += 1 * setsCount;
        silver += 1 * setsCount;
        bronze += 2 * setsCount;
      }
    });
    return { gold, silver, bronze, total: gold + silver + bronze };
  };

  const teamCategoryAvailability = (tournament.categories || []).reduce(
    (availability, cat) => {
      const { isTeamCategory, type } = getCategoryMedalMeta(cat);
      if (isTeamCategory) {
        availability[type] = true;
      }
      return availability;
    },
    { kata: false, kumite: false }
  );
  // ===== RESULTS MANAGEMENT =====
  /**
   * Lấy kết quả hạng mục - merge categoryResults đã lưu với auto-compute từ bracket.
   * Ưu tiên: dữ liệu nhập tay (nếu có giá trị) > auto-compute từ bracket > rỗng
   */
  const getCategoryResults = (categoryId) => {
    const saved = tournament.categoryResults?.[categoryId];

    // Auto-compute từ bracket nếu có
    const cat = tournament.categories.find((c) => c.id === categoryId);
    const selectedMedals = cat?.bracket ? getComputedCategoryResults(cat) : null;
    let computed = selectedMedals?.ok ? selectedMedals.results : null;

    if (cat?.bracket?.matches && computed === undefined) {
      const bracket = cat.bracket;
      const finalMatch = bracket.matches.find(
        (m) => m.nextMatchId === null && m.round > 0
      );

      if (finalMatch?.winner) {
        const getLoser = (match) => {
          if (!match?.winner) return null;
          if (match.athlete1?.id === match.winner.id) return match.athlete2;
          if (match.athlete2?.id === match.winner.id) return match.athlete1;
          return null;
        };

        const champion = finalMatch.winner;
        const silver = getLoser(finalMatch);
        const semiFinalRound = bracket.numRounds - 1;
        const semiFinals = bracket.matches.filter(
          (m) => m.round === semiFinalRound && !m.isBye
        );
        const bronzes = semiFinals.map((m) => getLoser(m)).filter(Boolean);

        // Nếu chỉ có ít hơn 2 bronze từ bán kết, tìm thêm từ tứ kết
        // Trường hợp: 1 trận bán kết chỉ có 1 VĐV (auto-advance do BYE vòng trước)
        // → không có loser ở bán kết → tìm loser tứ kết làm HCĐ
        if (bronzes.length < 2 && semiFinalRound > 1) {
          const quarterRound = semiFinalRound - 1;
          const quarterFinals = bracket.matches.filter(
            (m) => m.round === quarterRound && !m.isBye && m.winner
          );
          // Tìm bán kết mà chỉ có 1 VĐV (auto-advance, không có trận thật)
          // Bán kết này có winner nhưng 1 trong 2 athlete là null
          const autoAdvanceSemis = semiFinals.filter(
            (m) => m.winner && (!m.athlete1 || !m.athlete2)
          );
          autoAdvanceSemis.forEach((semi) => {
            // VĐV đã tự advance qua bán kết
            const advancedAthlete =
              semi.winner || semi.athlete1 || semi.athlete2;
            if (!advancedAthlete) return;
            // Tìm trận tứ kết mà VĐV này thắng
            const qMatch = quarterFinals.find(
              (m) => m.winner?.id === advancedAthlete.id
            );
            if (qMatch) {
              const qLoser = getLoser(qMatch);
              if (qLoser && !bronzes.some((b) => b.id === qLoser.id)) {
                bronzes.push(qLoser);
              }
            }
          });

          // Nếu vẫn thiếu bronze: tìm tất cả loser tứ kết mà không phải champion/silver
          if (bronzes.length < 2) {
            quarterFinals.forEach((qm) => {
              const qLoser = getLoser(qm);
              if (
                qLoser &&
                qLoser.id !== champion?.id &&
                qLoser.id !== silver?.id &&
                !bronzes.some((b) => b.id === qLoser.id)
              ) {
                bronzes.push(qLoser);
              }
            });
          }
        }

        computed = {
          first: champion?.name || "",
          club1: champion?.club || "",
          second: silver?.name || "",
          club2: silver?.club || "",
          third1: bronzes[0]?.name || "",
          club3a: bronzes[0]?.club || "",
          third2: bronzes[1]?.name || "",
          club3b: bronzes[1]?.club || "",
          _fromBracket: true,
        };
      }
    }

    const canonicalClubs = getClubs();
    const clubNameAliases = tournament?.clubNameAliases || {};
    const normalizeResult = (result) =>
      normalizeResultClubReferences(result, canonicalClubs, clubNameAliases);

    // Nếu không có saved và không có computed → null
    if (!saved && !computed) return null;
    // Nếu chỉ có 1 trong 2 → trả về cái có
    if (!saved) return normalizeResult(computed);
    if (!computed) return normalizeResult(saved);

    const normalizedSaved = normalizeResult(saved);
    const normalizedComputed = normalizeResult(computed);
    const savedWarnings = getSavedResultWarnings(cat, normalizedSaved);
    if (savedWarnings.length) normalizedComputed._warnings = savedWarnings;

    // Merge: ưu tiên saved (nếu có giá trị), fallback sang computed
    const fields = [
      "first",
      "second",
      "third1",
      "third2",
      "club1",
      "club2",
      "club3a",
      "club3b",
    ];
    const merged = { _fromBracket: false };
    fields.forEach((f) => {
      merged[f] =
        normalizedSaved[f] && normalizedSaved[f].trim() !== ""
          ? normalizedSaved[f]
          : normalizedComputed[f] || "";
    });
    merged.awardTeams = normalizedSaved.awardTeams || normalizedComputed.awardTeams || null;
    return merged;
  };

  const handleSaveResult = (categoryId, { confirm = false } = {}) => {
    const category = tournament.categories.find((item) => item.id === categoryId);
    const isTeam = isTeamCategoryMeta(category);
    let normalizedForm = { ...resultForm };
    let awardTeams = tournament.categoryResults?.[categoryId]?.awardTeams || null;

    if (isTeam) {
      const teams = getTeamsFromAthletes(category?.athletes || [], category, tournament);
      const positions = [
        ["first", "club1"],
        ["second", "club2"],
        ["third1", "club3a"],
        ["third2", "club3b"],
      ];
      for (const [resultField, clubField] of positions) {
        const value = String(normalizedForm[resultField] || "").trim();
        if (!value) continue;
        const team = teams.find((entry) => entry.name === value);
        if (!team) {
          toast.error(`Hãy chọn đúng đội cho ${value}; không thể trao huy chương chung cho cả CLB.`);
          return;
        }
        normalizedForm = {
          ...normalizedForm,
          [resultField]: team.name,
          [clubField]: team.club,
        };
      }
      awardTeams = Object.fromEntries(positions.map(([resultField]) => {
        const team = teams.find((entry) => entry.name === normalizedForm[resultField]);
        return [resultField, team ? { name: team.name, club: team.club, members: team.members } : null];
      }));
    }

    if (confirm && (!normalizedForm.first?.trim() || !normalizedForm.second?.trim())) {
      toast.error("Cần có HCV và HCB trước khi xác nhận công bố.");
      return;
    }

    dispatch({
      type: ACTIONS.UPDATE_TOURNAMENT,
      payload: {
        id: tournament.id,
        categoryResults: {
          ...(tournament.categoryResults || {}),
          [categoryId]: {
            first: normalizedForm.first,
            second: normalizedForm.second,
            third1: normalizedForm.third1,
            third2: normalizedForm.third2,
            club1: normalizedForm.club1,
            club2: normalizedForm.club2,
            club3a: normalizedForm.club3a,
            club3b: normalizedForm.club3b,
            awardTeams,
            // Saving edits requires another review; confirming publishes the
            // values currently visible in this modal in the same action.
            confirmedAt: confirm ? new Date().toISOString() : null,
            confirmedBy: confirm ? "ADMIN" : null,
            resultUpdatedAt: new Date().toISOString(),
            // Admin edits take precedence over the Secretary's continuously
            // retried LAN/Cloud relay result for this category.
            _adminOverrideAt: new Date().toISOString(),
          },
        },
      },
    });
    setShowResultModal(null);
    toast.success(confirm ? "Đã xác nhận kết quả. Huy chương và ranking sẽ được công khai khi đồng bộ." : "Đã lưu kết quả!");
  };

  const handleConfirmAllResults = () => {
    const publishable = tournament.categories
      .map((category) => ({ category, result: getCategoryResults(category.id) }))
      .filter(({ category, result }) =>
        result?.first?.trim() &&
        result?.second?.trim() &&
        !tournament.categoryResults?.[category.id]?.confirmedAt
      );
    if (publishable.length === 0) {
      toast.error("Không có hạng mục nào đủ HCV và HCB để công bố.");
      return;
    }
    if (!window.confirm(`Xác nhận công bố ${publishable.length} hạng mục đã đủ HCV và HCB?`)) return;

    const confirmedAt = new Date().toISOString();
    const categoryResults = { ...(tournament.categoryResults || {}) };
    publishable.forEach(({ category, result }) => {
      const { _fromBracket, ...savedResult } = result;
      categoryResults[category.id] = {
        ...savedResult,
        confirmedAt,
        confirmedBy: "ADMIN",
        resultUpdatedAt: savedResult.resultUpdatedAt || confirmedAt,
        // A BTC publication is the official result. Keep Secretary relay
        // retries from replacing it until BTC explicitly unpublishes it.
        _adminOverrideAt: confirmedAt,
      };
    });
    dispatch({ type: ACTIONS.UPDATE_TOURNAMENT, payload: { id: tournament.id, categoryResults } });
    toast.success(`Đã xác nhận công bố ${publishable.length} hạng mục.`);
  };

  const handleUnpublishResult = (categoryId) => {
    const saved = tournament.categoryResults?.[categoryId];
    if (!saved?.confirmedAt) return;
    if (!window.confirm("Bỏ công bố kết quả hạng mục này? Kết quả vẫn được giữ trong phần mềm nhưng sẽ không còn xuất hiện công khai sau khi đồng bộ.")) return;
    const { _adminOverrideAt: _ignoredOverride, ...unpublishedResult } = saved;
    dispatch({
      type: ACTIONS.UPDATE_TOURNAMENT,
      payload: {
        id: tournament.id,
        categoryResults: {
          ...(tournament.categoryResults || {}),
          [categoryId]: {
            ...unpublishedResult,
            confirmedAt: null,
            confirmedBy: null,
            resultUpdatedAt: new Date().toISOString(),
          },
        },
      },
    });
    toast.success("Đã bỏ công bố. Đồng bộ để cập nhật website.");
  };

  const handleOpenResultModal = (cat) => {
    const existing = getCategoryResults(cat.id);
    if (existing) {
      setResultForm({
        first: existing.first || "",
        second: existing.second || "",
        third1: existing.third1 || "",
        third2: existing.third2 || "",
        club1: existing.club1 || "",
        club2: existing.club2 || "",
        club3a: existing.club3a || "",
        club3b: existing.club3b || "",
      });
    } else {
      setResultForm({
        first: "",
        second: "",
        third1: "",
        third2: "",
        club1: "",
        club2: "",
        club3a: "",
        club3b: "",
      });
    }
    setShowResultModal(cat.id);
  };

  // Xóa toàn bộ kết quả bracket của một nội dung (giữ bốc thăm, giữ categoryResults)
  const handleResetCategoryBracket = (cat) => {
    if (!cat?.bracket) return;
    if (!window.confirm(`Xóa toàn bộ kết quả bracket của "${cat.name}"?\nSơ đồ bốc thăm giữ nguyên, chỉ xóa điểm số và người thắng.\nKết quả nhập tay (nếu có) vẫn được giữ nguyên.`)) return;
    const seeds = getSeedAssignments(cat.bracket);
    const updatedBracket = rebuildBracketFromSeeds(cat.bracket, seeds);
    dispatch({
      type: ACTIONS.UPDATE_CATEGORY,
      payload: { id: cat.id, bracket: updatedBracket },
    });
  };

  // ===== EXPORT RESULTS TO EXCEL =====
  const handleExportResults = () => {
    const cats = getFilteredCategories();
    const data = [];
    cats.forEach((cat) => {
      const result = getCategoryResults(cat.id);
      const row = {
        "Hạng mục": cat.name,
        Loại: cat.type === "kumite" ? "Kumite" : "Kata",
        "Giới tính":
          cat.gender === "male"
            ? "Nam"
            : cat.gender === "female"
            ? "Nữ"
            : "Hỗn hợp",
        "HCV (Vàng)": result?.first || "",
        "CLB HCV": result?.club1 || "",
        "Thành viên HCV":
          getAwardedTeamMemberNames(cat, result, "first", result?.first, result?.club1) ||
          "",
        "HCB (Bạc)": result?.second || "",
        "CLB HCB": result?.club2 || "",
        "Thành viên HCB":
          getAwardedTeamMemberNames(cat, result, "second", result?.second, result?.club2) ||
          "",
        "HCĐ 1 (Đồng)": result?.third1 || "",
        "CLB HCĐ 1": result?.club3a || "",
        "Thành viên HCĐ 1":
          getAwardedTeamMemberNames(cat, result, "third1", result?.third1, result?.club3a) ||
          "",
        "HCĐ 2 (Đồng)": result?.third2 || "",
        "CLB HCĐ 2": result?.club3b || "",
        "Thành viên HCĐ 2":
          getAwardedTeamMemberNames(cat, result, "third2", result?.third2, result?.club3b) ||
          "",
      };
      data.push(row);
    });

    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Kết quả");

    const colWidths = Object.keys(data[0] || {}).map((key) => ({
      wch:
        Math.max(
          key.length,
          ...data.map((r) => (r[key] || "").toString().length)
        ) + 2,
    }));
    ws["!cols"] = colWidths;

    XLSX.writeFile(
      wb,
      `KetQua_${tournament.name.replace(
        /[^a-zA-Z0-9\u00C0-\u1EF9]/g,
        "_"
      )}.xlsx`
    );
    toast.success("Đã xuất kết quả Excel!");
  };

  const handleExportAchievementConfirmationWord = async () => {
    try {
      const { rowCount } = await exportAchievementConfirmationDocx(tournament);
      toast.success(`Đã xuất giấy xác nhận thành tích cho ${rowCount} VĐV!`);
    } catch (error) {
      toast.error(error?.message || "Không thể xuất giấy xác nhận thành tích.");
    }
  };

  const handleExportClubAchievementConfirmationWord = async (clubName) => {
    try {
      const { rowCount } = await exportAchievementConfirmationDocx(tournament, {
        clubNames: [clubName],
      });
      toast.success(
        `Đã xuất giấy xác nhận thành tích của ${clubName} cho ${rowCount} VĐV!`
      );
    } catch (error) {
      toast.error(error?.message || "Không thể xuất giấy xác nhận thành tích.");
    }
  };
  // ===== EXPORT SINGLE CATEGORY RESULT =====
  // Resolve the actual team first. A club may have multiple teams, whose result
  // names are "<club> - Đội 1/2", while the raw athletes only store <club>.
  const getTeamMembers = (cat, teamName, clubName = "") => {
    if (!teamName && !clubName) return [];
    const isTeamCat = isTeamCategoryMeta(cat);
    if (!isTeamCat) return [];

    const normalize = (value) => String(value || "").trim().toLowerCase();
    const teamKey = normalize(teamName);
    const bracketTeams = [];
    const splitClubs = new Set();
    (cat.bracket?.matches || []).forEach((match) => {
      [match.athlete1, match.athlete2, match.winner].forEach((participant) => {
        if (participant?.isTeam && participant.members?.length) {
          bracketTeams.push(participant);
        }
        if (participant?.isTeam && participant.teamNumber) {
          splitClubs.add(participant.club || participant.name);
        }
      });
    });

    const generatedTeams = getTeamsFromAthletes(
      cat.athletes || [],
      cat,
      tournament,
      { splitClubs: Array.from(splitClubs) }
    );
    // Prefer current registrations over the bracket's older lineup snapshot.
    const exactTeam = [...generatedTeams, ...bracketTeams].find(
      (team) => normalize(team.name) === teamKey
    );
    if (exactTeam) return exactTeam.members || [];

    const clubKey = normalize(resolveTallyClubName(clubName || teamName));
    return (cat.athletes || []).filter(
      (athlete) => normalize(athlete.club) === clubKey
    );
  };

  const getTeamMemberNames = (cat, teamName, clubName = "") => {
    return getTeamMembers(cat, teamName, clubName)
      .map((member) => member.name)
      .filter(Boolean)
      .join(", ");
  };
  const getAwardedTeamMemberNames = (cat, result, position, teamName, clubName = "") => {
    const snapshot = result?.awardTeams?.[position]?.members;
    if (Array.isArray(snapshot) && snapshot.length > 0) {
      return snapshot.map((member) => member.name).filter(Boolean).join(", ");
    }
    return getTeamMemberNames(cat, teamName, clubName);
  };
  const formatAthleteBirthYear = (athlete) => {
    if (!athlete) return "";
    if (athlete.birthYear) return String(athlete.birthYear);
    return athlete.birthDate ? String(athlete.birthDate).slice(0, 4) : "";
  };

  const findResultAthlete = (cat, athleteName, clubName) => {
    const normalize = (value) => String(value || "").trim().toLowerCase();
    const name = normalize(athleteName);
    const club = normalize(clubName);
    return (cat.athletes || []).find((athlete) => {
      if (normalize(athlete.name) !== name) return false;
      return !club || normalize(athlete.club) === club;
    });
  };

  const getResultBirthYears = (cat, athleteName, clubName) => {
    const isTeamCat = isTeamCategoryMeta(cat);
    if (!isTeamCat) {
      return formatAthleteBirthYear(
        findResultAthlete(cat, athleteName, clubName)
      );
    }

    return getTeamMembers(cat, athleteName, clubName)
      .map(formatAthleteBirthYear)
      .filter(Boolean)
      .join(", ");
  };

  // Helper: generate medal cell HTML for PDF
  const getMedalCellHTML = (cat, result, position, name, club) => {
    if (!name) return "-";
    // Prefer the lineup snapshot saved when medals were assigned. Rebuilding
    // today's teams can differ after a team name/code is edited.
    const memberNames = getAwardedTeamMemberNames(cat, result, position, name, club);
    let html = `<strong>${name}</strong>`;
    if (club && club !== name) html += `<br/><small>${club}</small>`;
    if (memberNames)
      html += `<br/><small style="color:#1e40af;font-style:italic">${memberNames}</small>`;
    return html;
  };

  const handleExportCategoryResult = (cat) => {
    const result = getCategoryResults(cat.id);
    const printWindow = document.createElement("iframe");
    printWindow.style.display = "none";
    document.body.appendChild(printWindow);
    const genderLabel =
      cat.gender === "male"
        ? "Nam"
        : cat.gender === "female"
        ? "Nữ"
        : "Hỗn hợp";
    const typeLabel = cat.type === "kumite" ? "Kumite" : "Kata";
    const isTeamCat = isTeamCategoryMeta(cat);

    // Build member names for team categories
    const getMemberList = (position, teamName, clubName = "") => {
      if (!isTeamCat || !teamName) return "";
      const snapshot = result?.awardTeams?.[position]?.members;
      const members = Array.isArray(snapshot) && snapshot.length > 0
        ? snapshot
        : getTeamMembers(cat, teamName, clubName);
      if (members.length === 0) return "";
      return `<div class="member-list">${members
        .map((m, i) => `${i + 1}. ${m.name}${m.isReserve ? " (Dự bị)" : ""}`)
        .join("<br/>")}</div>`;
    };

    const getSchoolClassLine = (athleteName, clubName = "") => {
      if (!isSchoolTournament || isTeamCat || !athleteName) return "";
      const found = (cat.athletes || []).find(
        (a) => a.name === athleteName && (!clubName || a.club === clubName)
      );
      const parts = [found?.school, found?.athleteClass || found?.className].filter(Boolean);
      return parts.length > 0 ? `<div class="club-name">${escapeHtml(parts.join(" - "))}</div>` : "";
    };

    printWindow.contentDocument.write(`<!DOCTYPE html><html><head>
      <meta charset="utf-8"/>
      <title>Kết quả - ${cat.name}</title>
      <style>
        @page { size: portrait; margin: 15mm; }
        body { font-family: Arial, sans-serif; color: #1e293b; padding: 20px; }
        .logo-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; padding: 0; }
        .header-left, .header-center, .header-right { flex: 1; display: flex; align-items: center; }
        .header-left { justify-content: flex-start; }
        .header-center { justify-content: center; }
        .header-right { justify-content: flex-end; }
        .system-logo { height: 55px; max-width: 160px; object-fit: contain; }
        .app-icon { height: 60px; width: 60px; object-fit: contain; }
        .sponsor-logos { display: flex; align-items: center; gap: 10px; }
        .sponsor-logo { height: 45px; max-width: 120px; object-fit: contain; }
        .header { text-align: center; margin-bottom: 24px; }
        .header h1 { font-size: 22px; margin: 0; color: #0f172a; }
        .header h2 { font-size: 16px; margin: 4px 0; color: #64748b; font-weight: normal; }
        .header h3 { font-size: 14px; color: #475569; margin: 4px 0; }
        table { width: 100%; border-collapse: collapse; margin-top: 16px; }
        th { background: #1e3a5f; color: white; padding: 10px 12px; text-align: left; font-size: 13px; }
        td { padding: 10px 12px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }
        tr:nth-child(even) { background: #f8fafc; }
        .medal-icon { font-size: 18px; }
        .athlete-name { font-size: 15px; font-weight: bold; color: #0f172a; }
        .club-name { font-size: 12px; color: #64748b; margin-top: 2px; }
        .member-list { font-size: 11px; color: #1e40af; margin-top: 6px; font-style: italic; line-height: 1.6; }
        .signature-section { margin-top: 40px; display: flex; flex-direction: column; align-items: flex-end; padding-right: 40px; }
        .signature-label { font-size: 14px; font-weight: bold; margin-bottom: 5px; text-align: center; width: 150px; }
        .signature-img { height: 70px; max-width: 180px; object-fit: contain; }
      </style>

    </head><body>
      ${(() => {
        const appIconUrl = `${getAppBaseUrl()}icon.png`;
        const sl = tournament.sponsorLogos || {};
        const tournamentLogosList = getTournamentLogos(sl);
        const spons = sl.sponsors || [];
        
        let h = '<div class="logo-header">';
        h += `<div class="header-left">`;
        if (tournamentLogosList.length > 0) {
          h += `<div class="sponsor-logos">`;
          tournamentLogosList.forEach(logo => {
            h += `<img src="${logo}" class="system-logo" />`;
          });
          h += `</div>`;
        }
        h += `</div>`;
        h += `<div class="header-center"><img src="${appIconUrl}" class="app-icon" /></div>`;
        h += `<div class="header-right">`;
        if (spons.length > 0) {
          h += '<div class="sponsor-logos">';
          spons.forEach((l) => {
            h += `<img src="${l}" class="sponsor-logo" />`;
          });
          h += "</div>";
        }
        h += "</div></div>";
        return h;
      })()}
    <div class="header">
      <h1>KẾT QUẢ THI ĐẤU</h1>
      <h2>${tournament.name}</h2>
      <h3>${cat.name}</h3>
    </div>
      <table>
        <thead>
          <tr>
            <th style="width:40px">Hạng</th>
            <th>Huy chương</th>
            <th>Đơn vị / VĐV</th>
            ${isTeamCat ? "<th>Thành viên</th>" : ""}
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><span class="medal-icon">🥇</span></td>
            <td>HUY CHƯƠNG VÀNG</td>
            <td>
              <div class="athlete-name">${result?.first || "—"}</div>
              ${
                result?.club1 && result.club1 !== result.first
                  ? `<div class="club-name">${result.club1}</div>`
                  : ""
              }
              ${getSchoolClassLine(result?.first, result?.club1)}
            </td>
            ${
              isTeamCat
                ? `<td>${getMemberList("first", result?.first || result?.club1, result?.club1)}</td>`
                : ""
            }
          </tr>
          <tr>
            <td><span class="medal-icon">🥈</span></td>
            <td>HUY CHƯƠNG BẠC</td>
            <td>
              <div class="athlete-name">${result?.second || "—"}</div>
              ${
                result?.club2 && result.club2 !== result.second
                  ? `<div class="club-name">${result.club2}</div>`
                  : ""
              }
              ${getSchoolClassLine(result?.second, result?.club2)}
            </td>
            ${
              isTeamCat
                ? `<td>${getMemberList("second", result?.second || result?.club2, result?.club2)}</td>`
                : ""
            }
          </tr>
          <tr>
            <td><span class="medal-icon">🥉</span></td>
            <td>HUY CHƯƠNG ĐỒNG (1)</td>
            <td>
              <div class="athlete-name">${result?.third1 || "—"}</div>
              ${
                result?.club3a && result.club3a !== result.third1
                  ? `<div class="club-name">${result.club3a}</div>`
                  : ""
              }
              ${getSchoolClassLine(result?.third1, result?.club3a)}
            </td>
            ${
              isTeamCat
                ? `<td>${getMemberList("third1", result?.third1 || result?.club3a, result?.club3a)}</td>`
                : ""
            }
          </tr>
          <tr>
            <td><span class="medal-icon">🥉</span></td>
            <td>HUY CHƯƠNG ĐỒNG (2)</td>
            <td>
              <div class="athlete-name">${result?.third2 || "—"}</div>
              ${
                result?.club3b && result.club3b !== result.third2
                  ? `<div class="club-name">${result.club3b}</div>`
                  : ""
              }
              ${getSchoolClassLine(result?.third2, result?.club3b)}
            </td>
            ${
              isTeamCat
                ? `<td>${getMemberList("third2", result?.third2 || result?.club3b, result?.club3b)}</td>`
                : ""
            }
          </tr>
        </tbody>
      </table>
      ${(() => {
        const sigs = getTournamentSignatures(tournament.sponsorLogos);
        if (sigs.length > 0) {
          return `
            <div class="signature-section">
              <div class="signature-label" style="width: auto; min-width: 150px; text-align: center;">BAN TỔ CHỨC</div>
              <div style="display: flex; gap: 10px; justify-content: flex-end;">
                ${sigs.map(sig => `<img src="${sig}" class="signature-img" style="margin-top: 5px;" />`).join("")}
              </div>
            </div>
          `;
        }
        return "";
      })()}
    </body></html>`);

    printWindow.contentDocument.close();
    setTimeout(() => {
      printWindow.contentWindow.print();
      setTimeout(() => document.body.removeChild(printWindow), 1000);
    }, 300);
  };

  // ===== EXPORT BY SESSION =====
  const handleExportBySession = () => {
    const cats = getFilteredCategories();
    const sessionLabel =
      filterSession !== "all" ? getScheduleSessionLabel(filterSession) : "";
    const filterLabel = [
      filterType !== "all" ? filterType.toUpperCase() : "",
      filterGender !== "all" ? (filterGender === "male" ? "Nam" : "Nữ") : "",
      sessionLabel,
    ]
      .filter(Boolean)
      .join(" - ");

    const data = [];
    cats.forEach((cat) => {
      const result = getCategoryResults(cat.id);
      data.push({
        "Hạng mục": cat.name,
        Loại: cat.type === "kumite" ? "Kumite" : "Kata",
        "Giới tính":
          cat.gender === "male"
            ? "Nam"
            : cat.gender === "female"
            ? "Nữ"
            : "Hỗn hợp",
        "HCV (Vàng)": result?.first || "",
        "CLB HCV": result?.club1 || "",
        "Thành viên HCV":
          getAwardedTeamMemberNames(cat, result, "first", result?.first, result?.club1) ||
          "",
        "HCB (Bạc)": result?.second || "",
        "CLB HCB": result?.club2 || "",
        "Thành viên HCB":
          getAwardedTeamMemberNames(cat, result, "second", result?.second, result?.club2) ||
          "",
        "HCĐ 1 (Đồng)": result?.third1 || "",
        "CLB HCĐ 1": result?.club3a || "",
        "Thành viên HCĐ 1":
          getAwardedTeamMemberNames(cat, result, "third1", result?.third1, result?.club3a) ||
          "",
        "HCĐ 2 (Đồng)": result?.third2 || "",
        "CLB HCĐ 2": result?.club3b || "",
        "Thành viên HCĐ 2":
          getAwardedTeamMemberNames(cat, result, "third2", result?.third2, result?.club3b) ||
          "",
      });
    });

    if (data.length === 0) {
      toast.error("Không có dữ liệu để xuất!");
      return;
    }

    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, filterLabel || "Kết quả");

    const colWidths = Object.keys(data[0] || {}).map((key) => ({
      wch:
        Math.max(
          key.length,
          ...data.map((r) => (r[key] || "").toString().length)
        ) + 2,
    }));
    ws["!cols"] = colWidths;

    const filename = `KetQua_${tournament.name.replace(
      /[^a-zA-Z0-9\u00C0-\u1EF9]/g,
      "_"
    )}${filterLabel ? `_${filterLabel.replace(/\s+/g, "_")}` : ""}.xlsx`;
    XLSX.writeFile(wb, filename);
    toast.success(
      `Đã xuất ${data.length} kết quả ${filterLabel ? `(${filterLabel})` : ""}`
    );
  };

  // ===== RESULTS BY CLUB HELPERS =====
  const getResultsByClub = () => {
    const clubMap = {};
    const cats = getFilteredCategories();

    cats.forEach((cat) => {
      const result = getCategoryResults(cat.id);
      if (!result) return;

      const addResult = (clubName, medalType, athleteName, awardedTeam = null) => {
        if (!clubName) return;
        const club = resolveTallyClubName(clubName);
        if (!clubMap[club]) {
          clubMap[club] = [];
        }
        const memberNames = Array.isArray(awardedTeam?.members) && awardedTeam.members.length > 0
          ? awardedTeam.members.map((member) => member.name).filter(Boolean).join(", ")
          : getTeamMemberNames(cat, athleteName, clubName);
        clubMap[club].push({
          categoryName: cat.name,
          medal: medalType,
          athleteName: athleteName,
          memberNames: memberNames,
        });
      };

      if (result.club1) addResult(result.club1, "🥇 HCV", result.first, result.awardTeams?.first);
      if (result.club2) addResult(result.club2, "🥈 HCB", result.second, result.awardTeams?.second);
      if (result.club3a) addResult(result.club3a, "🥉 HCĐ", result.third1, result.awardTeams?.third1);
      if (result.club3b) addResult(result.club3b, "🥉 HCĐ", result.third2, result.awardTeams?.third2);
    });

    return clubMap;
  };

  const handleExportResultsByClubExcel = (specificClubs = null) => {
    let clubMap = getResultsByClub();
    
    if (specificClubs) {
      const filteredMap = {};
      specificClubs.forEach(c => {
        if (clubMap[c]) filteredMap[c] = clubMap[c];
      });
      clubMap = filteredMap;
    }

    if (Object.keys(clubMap).length === 0) {
      toast.error("Không có kết quả nào để xuất!");
      return;
    }
    const data = [];

    Object.keys(clubMap)
      .sort()
      .forEach((club) => {
        clubMap[club].forEach((res, idx) => {
          data.push({
            "CLB/Đơn vị": idx === 0 ? club : "",
            STT: idx + 1,
            "VĐV/Đội": res.memberNames
              ? `${res.athleteName} (${res.memberNames})`
              : res.athleteName,
            "Hạng mục": res.categoryName,
            "Huy chương": res.medal,
          });
        });
        // Add a blank row between clubs for readability
        data.push({});
      });

    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Kết quả theo CLB");

    const colWidths = [
      { wch: 30 },
      { wch: 5 },
      { wch: 40 },
      { wch: 40 },
      { wch: 15 },
    ];
    ws["!cols"] = colWidths;

    XLSX.writeFile(
      wb,
      `KetQua_TheoCLB_${tournament.name.replace(
        /[^a-zA-Z0-9\u00C0-\u1EF9]/g,
        "_"
      )}.xlsx`
    );
    toast.success("Đã xuất kết quả theo CLB (Excel)!");
  };

  const handleExportResultsByClubPDF = (specificClubs = null) => {
    let clubMap = getResultsByClub();

    if (specificClubs) {
      const filteredMap = {};
      specificClubs.forEach(c => {
        if (clubMap[c]) filteredMap[c] = clubMap[c];
      });
      clubMap = filteredMap;
    }

    if (Object.keys(clubMap).length === 0) {
      toast.error("Không có kết quả nào để xuất!");
      return;
    }
    const appIconUrl = `${getAppBaseUrl()}icon.png`;
    const sponsorLogos = tournament.sponsorLogos || {};
    const tournamentLogosList = getTournamentLogos(sponsorLogos);
    const sponsors = sponsorLogos.sponsors || [];

    let logoHeaderHTML = `
      <div class="logo-header">
        <div class="header-left">
          ${tournamentLogosList.length > 0 ? `<div class="sponsor-logos">${tournamentLogosList.map(logo => `<img src="${logo}" class="system-logo" />`).join("")}</div>` : ""}
        </div>
        <div class="header-center"><img src="${appIconUrl}" class="app-icon" /></div>
        <div class="header-right">
          ${sponsors.length > 0 ? `<div class="sponsor-logos">${sponsors.map(l => `<img src="${l}" class="sponsor-logo" />`).join("")}</div>` : ""}
        </div>
      </div>
    `;


    let htmlContent = `
      ${logoHeaderHTML}
      <h1 style="text-align:center;text-transform:uppercase;font-size:24px;margin-bottom:5px;">KẾT QUẢ THI ĐẤU THEO ĐƠN VỊ</h1>
      <h2 style="text-align:center;font-size:16px;color:#000;margin-bottom:20px;font-weight:bold;font-style:italic;">${tournament.name}</h2>
    `;

    Object.keys(clubMap)
      .sort()
      .forEach((club) => {
        htmlContent += `
        <div style="margin-bottom:24px;">
          <h3 style="background:#f1f5f9; padding:8px 12px; border-left:4px solid #1e3a5f; margin-bottom:8px; page-break-after: avoid;">${club}</h3>
          <table style="width:100%; border-collapse:collapse; font-size:14px; border: 1px solid black;">
            <thead style="display: table-header-group;">
              <tr style="background:#f8fafc; page-break-inside: avoid;">
                <th style="border:1px solid black; padding:8px; width:40px;">STT</th>
                <th style="border:1px solid black; padding:8px; text-align:left;">VĐV / Đội</th>
                <th style="border:1px solid black; padding:8px; text-align:left;">Hạng mục</th>
                <th style="border:1px solid black; padding:8px; width:100px;">Huy chương</th>
              </tr>
            </thead>
            <tbody>
              ${clubMap[club]
                .map(
                  (res, idx) => `
                <tr style="page-break-inside: avoid;">
                  <td style="border:1px solid black; padding:8px; text-align:center;">${
                    idx + 1
                  }</td>
                  <td style="border:1px solid black; padding:8px; font-weight:bold;">
                    ${res.athleteName}
                    ${
                      res.memberNames
                        ? `<br/><small style="color:#1e40af;font-style:italic;font-weight:normal;">(${res.memberNames})</small>`
                        : ""
                    }
                  </td>
                  <td style="border:1px solid black; padding:8px;">${
                    res.categoryName
                  }</td>
                  <td style="border:1px solid black; padding:8px; text-align:center; font-weight:bold;">${
                    res.medal
                  }</td>
                </tr>
              `
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `;
      });

    const styleStr = `
      @page { size: portrait; margin: 10mm; }
      body { font-family: 'Times New Roman', Times, serif; color: #000; }
      .logo-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; }
      .header-left, .header-center, .header-right { flex: 1; display: flex; align-items: center; }
      .header-left { justify-content: flex-start; }
      .header-center { justify-content: center; }
      .header-right { justify-content: flex-end; }
      .system-logo { height: 55px; max-width: 160px; object-fit: contain; }
      .app-icon { height: 60px; width: 60px; object-fit: contain; }
      .sponsor-logos { display: flex; align-items: center; gap: 10px; }
      .sponsor-logo { height: 45px; max-width: 120px; object-fit: contain; }

      .signature-section { margin-top: 40px; display: flex; flex-direction: column; align-items: flex-end; padding-right: 40px; }
      .signature-label { font-size: 14px; font-weight: bold; margin-bottom: 5px; text-align: center; width: 150px; }
      .signature-img { height: 70px; max-width: 180px; object-fit: contain; }
    `;

    const sigsList = getTournamentSignatures(sponsorLogos);
    const signatureHTML = sigsList.length > 0 ? `
      <div class="signature-section">
        <div class="signature-label" style="width: auto; min-width: 150px; text-align: center;">BAN TỔ CHỨC</div>
        <div style="display: flex; gap: 10px; justify-content: flex-end;">
          ${sigsList.map(sig => `<img src="${sig}" class="signature-img" style="margin-top: 5px;" />`).join("")}
        </div>
      </div>
    ` : "";

    printIframeWithLoading(
      `<!DOCTYPE html><html><head><style>${styleStr}</style></head><body>${htmlContent}${signatureHTML}</body></html>`
    );
  };

  // ===== IMPORT RESULTS FROM EXCEL =====
  // Hỗ trợ import nhiều file cùng lúc từ nhiều thư ký
  // Merge dữ liệu thay vì ghi đè, cảnh báo trùng lặp

  /**
   * Đọc 1 row Excel và trích xuất kết quả huy chương
   * Hỗ trợ nhiều format header từ các nguồn khác nhau
   */
  const parseResultRow = (row) => {
    const catName = (
      row["Hạng mục"] ||
      row["Nội dung thi đấu"] ||
      row["Nội Dung"] ||
      row["categoryName"] ||
      ""
    )
      .toString()
      .trim();
    if (!catName) return null;

    const parseMembers = (value) => {
      if (!value) return [];
      try {
        const parsed = JSON.parse(String(value));
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };
    const result = {
      catName,
      first: (
        row["HCV (Vàng)"] ||
        row["Nhất (Vàng)"] ||
        row["HCV"] ||
        row["HCV - Chung Kết"] ||
        ""
      )
        .toString()
        .trim(),
      second: (
        row["HCB (Bạc)"] ||
        row["Nhì (Bạc)"] ||
        row["HCB"] ||
        row["HCB - Chung Kết"] ||
        ""
      )
        .toString()
        .trim(),
      third1: (
        row["HCĐ 1 (Đồng)"] ||
        row["Ba 1 (Đồng)"] ||
        row["HCĐ 1"] ||
        row["HCĐ #1 - Bán Kết"] ||
        ""
      )
        .toString()
        .trim(),
      third2: (
        row["HCĐ 2 (Đồng)"] ||
        row["Ba 2 (Đồng)"] ||
        row["HCĐ 2"] ||
        row["HCĐ #2 - Bán Kết"] ||
        ""
      )
        .toString()
        .trim(),
      club1: (
        row["CLB HCV"] ||
        row["CLB Nhất"] ||
        row["Đơn Vị HCV"] ||
        row["Đơn vị"] ||
        ""
      )
        .toString()
        .trim(),
      club2: (
        row["CLB HCB"] ||
        row["CLB Nhì"] ||
        row["Đơn Vị HCB"] ||
        row["Đơn vị_2"] ||
        ""
      )
        .toString()
        .trim(),
      club3a: (
        row["CLB HCĐ 1"] ||
        row["CLB Ba 1"] ||
        row["Đơn Vị HCĐ 1"] ||
        row["Đơn vị_3"] ||
        ""
      )
        .toString()
        .trim(),
      club3b: (
        row["CLB HCĐ 2"] ||
        row["CLB Ba 2"] ||
        row["Đơn Vị HCĐ 2"] ||
        row["Đơn vị_4"] ||
        ""
      )
        .toString()
        .trim(),
    };
    result.awardTeams = {
      first: result.first ? { name: result.first, club: result.club1, members: parseMembers(row["Đội hình HCV"]) } : null,
      second: result.second ? { name: result.second, club: result.club2, members: parseMembers(row["Đội hình HCB"]) } : null,
      third1: result.third1 ? { name: result.third1, club: result.club3a, members: parseMembers(row["Đội hình HCĐ 1"]) } : null,
      third2: result.third2 ? { name: result.third2, club: result.club3b, members: parseMembers(row["Đội hình HCĐ 2"]) } : null,
    };
    return result;
  };

  /**
   * Kiểm tra 1 sheet có phải là sheet kết quả chi tiết (match-level) không
   * Trả về true nếu có cột "Match ID" hoặc "Vòng" + "VĐV 1" + "Điểm 1"
   */
  const isMatchDetailSheet = (headers) => {
    const h = headers.map((s) => (s || "").toString().toLowerCase());
    return (
      h.includes("match id") || (h.includes("vđv 1") && h.includes("điểm 1"))
    );
  };

  /**
   * Tổng hợp kết quả match-level thành medal-level (theo hạng mục)
   * Tìm trận chung kết/bán kết để xác định HCV, HCB, HCĐ
   */
  const aggregateMatchesToMedals = (matchRows) => {
    // Group by category
    const byCategory = {};
    matchRows.forEach((row) => {
      const catName = (row["Hạng mục"] || "").toString().trim();
      if (!catName) return;
      if (!byCategory[catName]) byCategory[catName] = [];
      byCategory[catName].push(row);
    });

    const results = [];
    Object.entries(byCategory).forEach(([catName, matches]) => {
      // Tìm trận chung kết (Vòng = "Chung kết" hoặc vòng cao nhất)
      const roundCol =
        matches[0]["Vòng"] !== undefined
          ? "Vòng"
          : matches[0]["roundName"] !== undefined
          ? "roundName"
          : null;

      let finalMatch = null;
      let semiMatches = [];

      if (roundCol) {
        finalMatch = matches.find((m) => {
          const r = (m[roundCol] || "").toString().toLowerCase();
          return r.includes("chung kết") || r.includes("final");
        });
        semiMatches = matches.filter((m) => {
          const r = (m[roundCol] || "").toString().toLowerCase();
          return r.includes("bán kết") || r.includes("semi");
        });
      }

      // Nếu không tìm thấy theo tên vòng, dùng trận cuối cùng
      if (!finalMatch && matches.length > 0) {
        finalMatch = matches[matches.length - 1];
      }

      if (!finalMatch) return;

      // Xác định winner/loser từ trận chung kết
      const winnerName = (
        finalMatch["Người thắng"] ||
        finalMatch["winnerName"] ||
        ""
      )
        .toString()
        .trim();
      const winnerClub = (
        finalMatch["CLB thắng"] ||
        finalMatch["winnerClub"] ||
        ""
      )
        .toString()
        .trim();
      const a1 = (finalMatch["VĐV 1"] || finalMatch["athlete1Name"] || "")
        .toString()
        .trim();
      const a1Club = (finalMatch["CLB 1"] || finalMatch["athlete1Club"] || "")
        .toString()
        .trim();
      const a2 = (finalMatch["VĐV 2"] || finalMatch["athlete2Name"] || "")
        .toString()
        .trim();
      const a2Club = (finalMatch["CLB 2"] || finalMatch["athlete2Club"] || "")
        .toString()
        .trim();

      let gold = winnerName,
        goldClub = winnerClub;
      let silver = "",
        silverClub = "";

      if (winnerName && winnerName === a1) {
        silver = a2;
        silverClub = a2Club;
      } else if (winnerName && winnerName === a2) {
        silver = a1;
        silverClub = a1Club;
      } else if (winnerName) {
        // winner doesn't match either name — use it as gold, guess silver
        silver = a1 === winnerName ? a2 : a1;
        silverClub = a1 === winnerName ? a2Club : a1Club;
      }

      // Bronze từ bán kết losers
      const bronzes = [];
      semiMatches.forEach((m) => {
        const sw = (m["Người thắng"] || m["winnerName"] || "")
          .toString()
          .trim();
        const sa1 = (m["VĐV 1"] || m["athlete1Name"] || "").toString().trim();
        const sa1C = (m["CLB 1"] || m["athlete1Club"] || "").toString().trim();
        const sa2 = (m["VĐV 2"] || m["athlete2Name"] || "").toString().trim();
        const sa2C = (m["CLB 2"] || m["athlete2Club"] || "").toString().trim();
        if (sw === sa1) bronzes.push({ name: sa2, club: sa2C });
        else if (sw === sa2) bronzes.push({ name: sa1, club: sa1C });
      });

      results.push({
        catName,
        first: gold,
        club1: goldClub,
        second: silver,
        club2: silverClub,
        third1: bronzes[0]?.name || "",
        club3a: bronzes[0]?.club || "",
        third2: bronzes[1]?.name || "",
        club3b: bronzes[1]?.club || "",
      });
    });

    return results;
  };

  /**
   * Đọc file Excel và trích xuất kết quả
   * Hỗ trợ nhiều format:
   * 1. Sheet "Kết Quả Import" / "Huy chương" - format medal trực tiếp
   * 2. Sheet "Bảng Kết Quả" - format medals.js với header dòng 4
   * 3. Sheet "Kết quả chi tiết" - match-level data → tổng hợp thành medal
   * 4. Sheet "Kết quả" - admin export format
   */
  const parseExcelFileForResults = (binaryStr) => {
    const wb = XLSX.read(binaryStr, { type: "binary" });
    const allParsedRows = [];

    // Phân loại sheets theo ưu tiên
    const importSheets = []; // "Kết Quả Import", "Huy chương" - format medal
    const displaySheets = []; // "Bảng Kết Quả", "Kết Quả" - format bảng đẹp
    const detailSheets = []; // "Kết quả chi tiết" - match-level
    const otherSheets = [];

    wb.SheetNames.forEach((name) => {
      const lower = name.toLowerCase();
      if (
        lower.includes("import") ||
        lower.includes("huy chương") ||
        lower.includes("huy chuong")
      ) {
        importSheets.push(name);
      } else if (lower.includes("chi tiết") || lower.includes("chi tiet")) {
        detailSheets.push(name);
      } else if (
        lower.includes("kết quả") ||
        lower.includes("ket qua") ||
        lower.includes("bảng")
      ) {
        displaySheets.push(name);
      } else {
        otherSheets.push(name);
      }
    });

    // Thứ tự ưu tiên: import > display > other > detail (detail là fallback cuối)
    const sheetsToTry = [...importSheets, ...displaySheets, ...otherSheets];

    for (const sheetName of sheetsToTry) {
      const ws = wb.Sheets[sheetName];
      if (!ws) continue;

      let rows = XLSX.utils.sheet_to_json(ws);

      // Kiểm tra nếu là match-detail (có "Match ID"), bỏ qua ở đây
      if (rows.length > 0 && isMatchDetailSheet(Object.keys(rows[0]))) continue;

      // Thử parse bình thường (header row đầu tiên)
      if (rows.length > 0 && parseResultRow(rows[0])) {
        // Kiểm tra có dữ liệu medal thực sự (không chỉ có catName)
        const validRows = rows.map((r) => parseResultRow(r)).filter(Boolean);
        const hasRealData = validRows.some(
          (r) => r.first || r.second || r.third1 || r.third2
        );
        if (hasRealData) {
          allParsedRows.push(...validRows);
          break;
        }
      }

      // Thử skip header rows (medals.js format có 3 dòng tiêu đề)
      const rawRows = XLSX.utils.sheet_to_json(ws, { header: 1 });
      for (let i = 0; i < Math.min(rawRows.length, 10); i++) {
        const headerRow = rawRows[i];
        if (!headerRow) continue;
        const headerStr = headerRow.join("|").toLowerCase();
        if (headerStr.includes("nội dung") || headerStr.includes("hạng mục")) {
          // Kiểm tra nếu đây là match-detail header
          if (isMatchDetailSheet(headerRow)) break;

          // Deduplicate headers trùng tên (format cũ nhiều cột "Đơn vị")
          const headers = headerRow.map((h, idx) => {
            if (!h) return null;
            const name = h.toString().trim();
            const prevCount = headerRow
              .slice(0, idx)
              .filter((prev) => prev && prev.toString().trim() === name).length;
            return prevCount > 0 ? `${name}_${prevCount + 1}` : name;
          });
          for (let j = i + 1; j < rawRows.length; j++) {
            if (!rawRows[j] || !rawRows[j][1]) continue;
            const rowObj = {};
            headers.forEach((h, idx) => {
              if (h) rowObj[h.toString().trim()] = rawRows[j][idx] ?? "";
            });
            const parsed = parseResultRow(rowObj);
            if (parsed) allParsedRows.push(parsed);
          }
          break;
        }
      }

      if (allParsedRows.length > 0) {
        const hasRealData = allParsedRows.some(
          (r) => r.first || r.second || r.third1 || r.third2
        );
        if (hasRealData) break;
        // Nếu chỉ có catName mà không có medal data, reset và thử sheet tiếp theo
        allParsedRows.length = 0;
      }
    }

    // Fallback: nếu không tìm thấy medal data, thử tổng hợp từ match-detail sheets
    if (allParsedRows.length === 0 && detailSheets.length > 0) {
      for (const sheetName of detailSheets) {
        const ws = wb.Sheets[sheetName];
        if (!ws) continue;
        const rows = XLSX.utils.sheet_to_json(ws);
        if (rows.length > 0 && isMatchDetailSheet(Object.keys(rows[0]))) {
          const medals = aggregateMatchesToMedals(rows);
          allParsedRows.push(...medals);
          break;
        }
      }
    }

    // Fallback cuối: thử tổng hợp từ BẤT KỲ sheet nào có match-detail format
    if (allParsedRows.length === 0) {
      for (const sheetName of wb.SheetNames) {
        const ws = wb.Sheets[sheetName];
        if (!ws) continue;
        const rows = XLSX.utils.sheet_to_json(ws);
        if (rows.length > 0 && isMatchDetailSheet(Object.keys(rows[0]))) {
          const medals = aggregateMatchesToMedals(rows);
          if (medals.length > 0) {
            allParsedRows.push(...medals);
            break;
          }
        }
      }
    }

    // Deduplicate: nếu cùng catName xuất hiện nhiều lần, giữ lại cái có data
    const deduped = [];
    const seen = new Set();
    allParsedRows.forEach((row) => {
      const key = row.catName.toLowerCase();
      if (seen.has(key)) {
        // Nếu đã có nhưng chưa có data, thay thế
        const existIdx = deduped.findIndex(
          (r) => r.catName.toLowerCase() === key
        );
        if (existIdx >= 0 && !deduped[existIdx].first && row.first) {
          deduped[existIdx] = row;
        }
      } else {
        seen.add(key);
        deduped.push(row);
      }
    });

    return deduped;
  };

  /**
   * Trích xuất chi tiết trận đấu từ Excel (sheet "Kết quả chi tiết")
   * Trả về mảng { catName, matchId, roundName, athlete1Name, athlete1Club,
   *   score1, athlete2Name, athlete2Club, score2, winnerName, winnerClub }
   */
  const parseMatchDetailsFromExcel = (binaryStr) => {
    const wb = XLSX.read(binaryStr, { type: "binary" });
    const matchDetails = [];

    for (const sheetName of wb.SheetNames) {
      const ws = wb.Sheets[sheetName];
      if (!ws) continue;
      const rows = XLSX.utils.sheet_to_json(ws);
      if (rows.length === 0) continue;
      const headers = Object.keys(rows[0]);
      if (!isMatchDetailSheet(headers)) continue;

      rows.forEach((row) => {
        const catName = (row["Hạng mục"] || "").toString().trim();
        const matchId = (row["Match ID"] || "").toString().trim();
        const winnerName = (row["Người thắng"] || row["winnerName"] || "")
          .toString()
          .trim();
        const kata1 = (row["Bài quyền VĐV 1"] || "").toString().trim();
        const kata2 = (row["Bài quyền VĐV 2"] || "").toString().trim();
        if (!catName || (!winnerName && !kata1 && !kata2)) return;

        matchDetails.push({
          catName,
          matchId,
          roundName: (row["Vòng"] || "").toString().trim(),
          athlete1Name: (row["VĐV 1"] || "").toString().trim(),
          athlete1Club: (row["CLB 1"] || "").toString().trim(),
          score1: row["Điểm 1"] ?? null,
          athlete2Name: (row["VĐV 2"] || "").toString().trim(),
          athlete2Club: (row["CLB 2"] || "").toString().trim(),
          score2: row["Điểm 2"] ?? null,
          kata1,
          kata1Source: (row["Nguồn đăng ký VĐV 1"] || "").toString().trim(),
          kata1RegisteredBy: (row["Người đăng ký VĐV 1"] || "").toString().trim(),
          kata1RegisteredAt: (row["Thời gian đăng ký VĐV 1"] || "").toString().trim(),
          kata2,
          kata2Source: (row["Nguồn đăng ký VĐV 2"] || "").toString().trim(),
          kata2RegisteredBy: (row["Người đăng ký VĐV 2"] || "").toString().trim(),
          kata2RegisteredAt: (row["Thời gian đăng ký VĐV 2"] || "").toString().trim(),
          winnerName,
          winnerClub: (row["CLB thắng"] || "").toString().trim(),
          notes: (row["Ghi chú"] || "").toString().trim(),
        });
      });
      if (matchDetails.length > 0) break;
    }
    return matchDetails;
  };

  const handleImportResults = (e) => {
    const files = Array.from(e.target.files);
    if (!files || files.length === 0) return;

    const allParsedRows = [];
    const allMatchDetails = [];
    const fileNames = [];
    let filesRead = 0;

    files.forEach((file) => {
      const reader = new FileReader();
      reader.onload = (evt) => {
        try {
          const parsed = parseExcelFileForResults(evt.target.result);
          allParsedRows.push(...parsed);
          // Cũng parse match details từ sheet "Kết quả chi tiết"
          const matchDetails = parseMatchDetailsFromExcel(evt.target.result);
          allMatchDetails.push(...matchDetails);
          fileNames.push(file.name);
        } catch (error) {
          toast.error(`Lỗi đọc file ${file.name}: ${error.message}`);
        }

        filesRead++;
        if (filesRead === files.length) {
          showImportPreview(allParsedRows, fileNames, allMatchDetails);
        }
      };
      reader.readAsBinaryString(file);
    });

    e.target.value = "";
  };

  /**
   * Hiển thị preview trước khi import
   */
  const showImportPreview = (parsedRows, fileNames, matchDetails = []) => {
    if (parsedRows.length === 0 && matchDetails.length === 0) {
      toast.error(
        "Không tìm thấy dữ liệu kết quả trong file Excel! Kiểm tra lại format file."
      );
      return;
    }

    const existingResults = { ...(tournament.categoryResults || {}) };
    let matched = 0;
    let skipped = 0;
    let overwritten = 0;
    let newCount = 0;
    const details = [];

    parsedRows.forEach((parsed) => {
      const matchedCat = tournament.categories.find(
        (c) =>
          c.name.toLowerCase().trim() === parsed.catName.toLowerCase().trim()
      );

      if (!matchedCat) {
        skipped++;
        details.push({
          catName: parsed.catName,
          status: "not_found",
          message: "Không tìm thấy hạng mục trong giải đấu",
        });
        return;
      }

      const hasExisting = !!existingResults[matchedCat.id]?.first;
      const hasNewData = !!(
        parsed.first ||
        parsed.second ||
        parsed.third1 ||
        parsed.third2
      );

      if (!hasNewData) {
        skipped++;
        details.push({
          catName: parsed.catName,
          status: "empty",
          message: "Dữ liệu trống",
        });
        return;
      }

      matched++;
      if (hasExisting) {
        overwritten++;
        details.push({
          catName: parsed.catName,
          catId: matchedCat.id,
          status: "overwrite",
          message: `⚠️ Sẽ ghi đè kết quả cũ`,
          oldData: existingResults[matchedCat.id],
          newData: parsed,
        });
      } else {
        newCount++;
        details.push({
          catName: parsed.catName,
          catId: matchedCat.id,
          status: "new",
          message: "✅ Kết quả mới",
          newData: parsed,
        });
      }
    });

    setImportPreview({
      parsedRows,
      fileNames,
      matchDetails,
      details,
      stats: {
        total: parsedRows.length,
        matched,
        skipped,
        overwritten,
        newCount,
        matchDetailsCount: matchDetails.length,
      },
    });
  };

  /**
   * Xác nhận import sau khi preview
   */
  const confirmImport = () => {
    if (!importPreview) return;

    const newResults = { ...(tournament.categoryResults || {}) };
    let imported = 0;

    importPreview.details.forEach((detail) => {
      if (detail.status === "not_found" || detail.status === "empty") return;

      if (importMode === "merge" && detail.status === "overwrite") {
        const existing = newResults[detail.catId] || {};
        const newData = detail.newData;
        newResults[detail.catId] = {
          first: existing.first || newData.first || "",
          second: existing.second || newData.second || "",
          third1: existing.third1 || newData.third1 || "",
          third2: existing.third2 || newData.third2 || "",
          club1: existing.club1 || newData.club1 || "",
          club2: existing.club2 || newData.club2 || "",
          club3a: existing.club3a || newData.club3a || "",
          club3b: existing.club3b || newData.club3b || "",
          awardTeams: existing.awardTeams || newData.awardTeams || null,
        };
        imported++;
      } else {
        const newData = detail.newData;
        newResults[detail.catId] = {
          first: newData.first || "",
          second: newData.second || "",
          third1: newData.third1 || "",
          third2: newData.third2 || "",
          club1: newData.club1 || "",
          club2: newData.club2 || "",
          club3a: newData.club3a || "",
          club3b: newData.club3b || "",
          awardTeams: newData.awardTeams || null,
        };
        imported++;
      }
    });

    // Lưu kết quả huy chương
    dispatch({
      type: ACTIONS.UPDATE_TOURNAMENT,
      payload: {
        id: tournament.id,
        categoryResults: Object.fromEntries(
          Object.entries(newResults).map(([categoryId, result]) => [
            categoryId,
            { ...result, resultUpdatedAt: result.resultUpdatedAt || new Date().toISOString() },
          ]),
        ),
      },
    });

    // ===== APPLY MATCH DETAILS TO BRACKETS =====
    // Nếu có dữ liệu chi tiết trận đấu từ thư ký, cập nhật vào bracket
    const matchDetails = importPreview.matchDetails || [];
    let bracketUpdated = 0;

    if (matchDetails.length > 0) {
      // Gom match details theo tên hạng mục
      const detailsByCat = {};
      matchDetails.forEach((md) => {
        const key = md.catName.toLowerCase().trim();
        if (!detailsByCat[key]) detailsByCat[key] = [];
        detailsByCat[key].push(md);
      });

      // Duyệt từng hạng mục và apply kết quả vào bracket
      Object.entries(detailsByCat).forEach(([catNameLower, details]) => {
        const cat = tournament.categories.find(
          (c) => c.name.toLowerCase().trim() === catNameLower
        );
        if (!cat?.bracket?.matches) return;

        let updatedBracket = JSON.parse(JSON.stringify(cat.bracket));
        let hasUpdates = false;

        // Sắp xếp theo round để apply đúng thứ tự (vòng 1 trước, vòng 2 sau,...)
        // Dùng roundNames từ bracket để xác định thứ tự chính xác
        const roundNames = updatedBracket.roundNames || [];
        details.sort((a, b) => {
          let ra = roundNames.indexOf(a.roundName);
          let rb = roundNames.indexOf(b.roundName);
          // Fallback: parse "Vòng X" format
          if (ra === -1) {
            const matchA = a.roundName.match(/Vòng\s+(\d+)/i);
            ra = matchA ? parseInt(matchA[1]) - 1 : 999;
          }
          if (rb === -1) {
            const matchB = b.roundName.match(/Vòng\s+(\d+)/i);
            rb = matchB ? parseInt(matchB[1]) - 1 : 999;
          }
          return ra - rb;
        });

        details.forEach((md) => {
          // Tìm match bằng matchId (UUID) hoặc bằng tên VĐV
          let match = updatedBracket.matches.find((m) => m.id === md.matchId);

          // Fallback: tìm bằng tên VĐV nếu matchId không khớp
          if (!match && md.athlete1Name && md.athlete2Name) {
            match = updatedBracket.matches.find(
              (m) =>
                m.athlete1 &&
                m.athlete2 &&
                ((m.athlete1.name === md.athlete1Name &&
                  m.athlete2.name === md.athlete2Name) ||
                  (m.athlete1.name === md.athlete2Name &&
                    m.athlete2.name === md.athlete1Name))
            );
          }

          if (!match) return;

          const reversed = md.athlete1Name
            && match.athlete2?.name === md.athlete1Name
            && match.athlete1?.name === md.athlete2Name;
          const kataForSlot1 = reversed
            ? {
                name: md.kata2,
                source: md.kata2Source,
                registeredBy: md.kata2RegisteredBy,
                registeredAt: md.kata2RegisteredAt,
              }
            : {
                name: md.kata1,
                source: md.kata1Source,
                registeredBy: md.kata1RegisteredBy,
                registeredAt: md.kata1RegisteredAt,
              };
          const kataForSlot2 = reversed
            ? {
                name: md.kata1,
                source: md.kata1Source,
                registeredBy: md.kata1RegisteredBy,
                registeredAt: md.kata1RegisteredAt,
              }
            : {
                name: md.kata2,
                source: md.kata2Source,
                registeredBy: md.kata2RegisteredBy,
                registeredAt: md.kata2RegisteredAt,
              };

          if (kataForSlot1.name) {
            match.kata1 = kataForSlot1.name;
            match.kata1Source = kataForSlot1.source;
            match.kata1RegisteredBy = kataForSlot1.registeredBy;
            match.kata1RegisteredAt = kataForSlot1.registeredAt;
            hasUpdates = true;
          }
          if (kataForSlot2.name) {
            match.kata2 = kataForSlot2.name;
            match.kata2Source = kataForSlot2.source;
            match.kata2RegisteredBy = kataForSlot2.registeredBy;
            match.kata2RegisteredAt = kataForSlot2.registeredAt;
            hasUpdates = true;
          }

          if (!match.athlete1 || !match.athlete2 || !md.winnerName) return;
          if (match.winner) return; // Đã có kết quả rồi, chỉ cập nhật bài quyền

          // Xác định winnerId từ winnerName
          let winnerId = null;
          if (md.winnerName === match.athlete1?.name) {
            winnerId = match.athlete1.id;
          } else if (md.winnerName === match.athlete2?.name) {
            winnerId = match.athlete2.id;
          }
          if (!winnerId) return;

          // Apply kết quả và advance VĐV
          updatedBracket = applyMatchResult(
            updatedBracket,
            match.id,
            md.score1 ?? 0,
            md.score2 ?? 0,
            winnerId
          );
          hasUpdates = true;
        });

        if (hasUpdates) {
          dispatch({
            type: ACTIONS.UPDATE_CATEGORY,
            payload: { id: cat.id, bracket: updatedBracket },
          });
          bracketUpdated++;
        }
      });
    }

    const stats = importPreview.stats;
    let message = `✅ Import thành công! ${imported} hạng mục (${stats.newCount} mới, ${stats.overwritten} cập nhật, ${stats.skipped} bỏ qua)`;
    if (bracketUpdated > 0) {
      message += ` | 🏆 Cập nhật bracket ${bracketUpdated} hạng mục`;
    }
    toast.success(message);

    setImportPreview(null);
  };

  // ===== MEDAL TALLY (Bảng tổng sắp) =====
  // Saved results from older Desktop builds can retain an old spelling after
  // the roster club was renamed. Resolve only an unambiguous alias to one of
  // the current roster clubs, so the live table, exports and printouts do not
  // split a delegation while the data migration is being saved.
  const resolveTallyClubName = (value) =>
    resolveCanonicalClubName(
      value,
      getClubs(),
      tournament?.clubNameAliases || {},
    );

  const createMedalTallyMap = () => {
    const clubMap = {};
    getClubs().forEach((club) => {
      if (club) {
        clubMap[club] = {
          name: club,
          gold: 0,
          silver: 0,
          bronze: 0,
          total: 0,
        };
      }
    });
    return clubMap;
  };

  const addMedalToTallyMap = (clubMap, clubName, type) => {
    if (!clubName) return;
    const club = resolveTallyClubName(clubName);
    if (!clubMap[club]) {
      clubMap[club] = {
        name: club,
        gold: 0,
        silver: 0,
        bronze: 0,
        total: 0,
      };
    }
    clubMap[club][type] += 1;
    clubMap[club].total += 1;
  };

  const sortMedalTally = (clubMap, onlyWithMedals = false) => {
    return Object.values(clubMap)
      .filter((club) => !onlyWithMedals || club.total > 0)
      .sort((a, b) => {
        if (b.gold !== a.gold) return b.gold - a.gold;
        if (b.silver !== a.silver) return b.silver - a.silver;
        if (b.bronze !== a.bronze) return b.bronze - a.bronze;
        return a.name.localeCompare(b.name, "vi");
      });
  };

  const normalizeAgeGroupLabel = (value) =>
    (value || "")
      .toString()
      .normalize("NFC")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/\s+/g, " ")
      .trim();

  const getAgeGroupKey = (label) =>
    normalizeAgeGroupLabel(label).toLocaleLowerCase("vi");

  const getCategoryAgeGroupLabel = (cat) =>
    normalizeAgeGroupLabel(cat.ageGroup) || "Chưa xác định lứa tuổi";

  const getAgeGroupSortValue = (label) => {
    const normalized = label
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    const numberMatch = normalized.match(/\d+/);
    return numberMatch ? Number(numberMatch[0]) : Number.MAX_SAFE_INTEGER;
  };

  const getMedalTally = () => {
    const clubMap = {};
    
    // Khởi tạo trước tất cả các CLB (ngay cả khi chưa có huy chương)
    getClubs().forEach(club => {
      if (club) {
        clubMap[club] = {
          name: club,
          gold: 0,
          silver: 0,
          bronze: 0,
          total: 0,
        };
      }
    });

    const cats = getFilteredCategories();

    cats.forEach((cat) => {
      const result = getCategoryResults(cat.id);
      if (!result) return;

      const addMedal = (clubName, type) => {
        if (!clubName) return;
        const club = resolveTallyClubName(clubName);
        if (!clubMap[club]) {
          clubMap[club] = {
            name: club,
            gold: 0,
            silver: 0,
            bronze: 0,
            total: 0,
          };
        }
        clubMap[club][type] += 1;
        clubMap[club].total += 1;
      };

      if (result.club1) addMedal(result.club1, "gold");
      if (result.club2) addMedal(result.club2, "silver");
      if (result.club3a) addMedal(result.club3a, "bronze");
      if (result.club3b) addMedal(result.club3b, "bronze");
    });

    return Object.values(clubMap).sort((a, b) => {
      if (b.gold !== a.gold) return b.gold - a.gold;
      if (b.silver !== a.silver) return b.silver - a.silver;
      return b.bronze - a.bronze;
    });
  };

  const getMedalTallyByAgeGroup = () => {
    const groups = new Map();

    getFilteredCategories().forEach((cat) => {
      const groupLabel = getCategoryAgeGroupLabel(cat);
      const groupKey = getAgeGroupKey(groupLabel);
      if (!groups.has(groupKey)) {
        groups.set(groupKey, {
          label: groupLabel,
          clubMap: createMedalTallyMap(),
        });
      }
      const clubMap = groups.get(groupKey).clubMap;

      const result = getCategoryResults(cat.id);
      if (!result) return;

      if (result.club1) addMedalToTallyMap(clubMap, result.club1, "gold");
      if (result.club2) addMedalToTallyMap(clubMap, result.club2, "silver");
      if (result.club3a) addMedalToTallyMap(clubMap, result.club3a, "bronze");
      if (result.club3b) addMedalToTallyMap(clubMap, result.club3b, "bronze");
    });

    return Array.from(groups.entries())
      .map(([id, { label, clubMap }]) => ({
        id,
        label,
        tally: sortMedalTally(clubMap, true),
      }))
      .filter((group) => group.tally.length > 0)
      .sort((a, b) => {
        const sortA = getAgeGroupSortValue(a.label);
        const sortB = getAgeGroupSortValue(b.label);
        if (sortA !== sortB) return sortA - sortB;
        return a.label.localeCompare(b.label, "vi");
      });
  };

  // ===== EXPORT MEDAL TALLY TO EXCEL =====
  const handleExportMedalTally = () => {
    const tally = getMedalTally();
    const data = tally.map((club, idx) => ({
      Hạng: idx === 0 ? "NHẤT TOÀN ĐOÀN" : idx === 1 ? "NHÌ TOÀN ĐOÀN" : idx === 2 ? "BA TOÀN ĐOÀN" : idx + 1,
      "Đơn vị/CLB": club.name,
      "HCV 🥇": club.gold,
      "HCB 🥈": club.silver,
      "HCĐ 🥉": club.bronze,
      Tổng: club.total,
    }));

    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Bảng tổng sắp");

    const colWidths = Object.keys(data[0] || {}).map((key) => ({
      wch:
        Math.max(
          key.length,
          ...data.map((r) => (r[key] || "").toString().length)
        ) + 2,
    }));
    ws["!cols"] = colWidths;

    XLSX.writeFile(
      wb,
      `BangTongSap_${tournament.name.replace(
        /[^a-zA-Z0-9\u00C0-\u1EF9]/g,
        "_"
      )}.xlsx`
    );
    toast.success("Đã xuất bảng tổng sắp Excel!");
  };
  const buildAgeGroupMedalData = (group) =>
    group.tally.map((club, idx) => ({
      "Hạng": idx === 0 ? "NHẤT LỨA TUỔI" : idx === 1 ? "NHÌ LỨA TUỔI" : idx === 2 ? "BA LỨA TUỔI" : idx + 1,
      "Đơn vị/CLB": club.name,
      "HCV": club.gold,
      "HCB": club.silver,
      "HCĐ": club.bronze,
      "Tổng": club.total,
    }));

  const getSafeExportName = (value, fallback = "XuatFile") =>
    (value || fallback).replace(/[^a-zA-Z0-9\u00C0-\u1EF9]/g, "_");

  const handleExportAgeGroupMedalsExcel = (groups = ageGroupMedalTallies) => {
    if (!groups.length) {
      toast.error("Chưa có dữ liệu huy chương theo lứa tuổi để xuất!");
      return;
    }

    const wb = XLSX.utils.book_new();
    groups.forEach((group) => {
      const data = buildAgeGroupMedalData(group);
      const ws = XLSX.utils.json_to_sheet(data);
      ws["!cols"] = Object.keys(data[0] || {}).map((key) => ({
        wch:
          Math.max(
            key.length,
            ...data.map((r) => (r[key] || "").toString().length)
          ) + 2,
      }));
      XLSX.utils.book_append_sheet(
        wb,
        ws,
        group.label.replace(/[:\\/?*\[\]]/g, "").slice(0, 31)
      );
    });

    const suffix = groups.length === 1 ? `_${getSafeExportName(groups[0].label)}` : "";
    XLSX.writeFile(
      wb,
      `HuyChuong_LuaTuoi${suffix}_${getSafeExportName(tournament.name)}.xlsx`
    );
    toast.success(
      groups.length === 1
        ? `Đã xuất Excel lứa tuổi ${groups[0].label}!`
        : "Đã xuất Excel các lứa tuổi!"
    );
  };

  const buildAgeGroupMedalTablesHTML = (groups) =>
    groups
      .map(
        (group) => `
          <h3 class="age-group-title">${group.label}</h3>
          <table class="age-group-table">
            <thead>
              <tr>
                <th>Hạng</th>
                <th>Đơn vị / CLB</th>
                <th>HCV</th>
                <th>HCB</th>
                <th>HCĐ</th>
                <th>Tổng</th>
              </tr>
            </thead>
            <tbody>
              ${group.tally
                .map(
                  (club, idx) => `<tr class="${idx < 3 ? "top" : ""}">
                    <td style="text-align:center;font-weight:bold">${idx === 0 ? "NHẤT LỨA TUỔI" : idx === 1 ? "NHÌ LỨA TUỔI" : idx === 2 ? "BA LỨA TUỔI" : idx + 1}</td>
                    <td><strong>${club.name}</strong></td>
                    <td style="text-align:center;color:#000">${club.gold || "-"}</td>
                    <td style="text-align:center;color:#000">${club.silver || "-"}</td>
                    <td style="text-align:center;color:#000">${club.bronze || "-"}</td>
                    <td style="text-align:center;font-weight:bold">${club.total}</td>
                  </tr>`
                )
                .join("")}
            </tbody>
            <tfoot>
              <tr>
                <td colspan="2" style="font-weight:bold">Tổng cộng</td>
                <td style="text-align:center;font-weight:bold">${group.tally.reduce((s, c) => s + c.gold, 0)}</td>
                <td style="text-align:center;font-weight:bold">${group.tally.reduce((s, c) => s + c.silver, 0)}</td>
                <td style="text-align:center;font-weight:bold">${group.tally.reduce((s, c) => s + c.bronze, 0)}</td>
                <td style="text-align:center;font-weight:bold">${group.tally.reduce((s, c) => s + c.total, 0)}</td>
              </tr>
            </tfoot>
          </table>
        `
      )
      .join("");

  const handleExportAgeGroupMedalsPDF = (groups = ageGroupMedalTallies) => {
    if (!groups.length) {
      toast.error("Chưa có dữ liệu huy chương theo lứa tuổi để xuất!");
      return;
    }

    const appIconUrl = `${getAppBaseUrl()}icon.png`;
    const sponsorLogos = tournament.sponsorLogos || {};
    const tournamentLogosList = getTournamentLogos(sponsorLogos);
    const sponsors = sponsorLogos.sponsors || [];
    const title =
      groups.length === 1
        ? `BẢNG HUY CHƯƠNG LỨA TUỔI ${groups[0].label}`
        : "BẢNG HUY CHƯƠNG THEO LỨA TUỔI";
    const logoHeaderHTML = `
      <div class="logo-header">
        <div class="header-left">
          ${tournamentLogosList.length > 0 ? `<div class="sponsor-logos">${tournamentLogosList.map(logo => `<img src="${logo}" class="system-logo" />`).join("")}</div>` : ""}
        </div>
        <div class="header-center"><img src="${appIconUrl}" class="app-icon" /></div>
        <div class="header-right">
          ${sponsors.length > 0 ? `<div class="sponsor-logos">${sponsors.map(l => `<img src="${l}" class="sponsor-logo" />`).join("")}</div>` : ""}
        </div>
      </div>
    `;

    printIframeWithLoading(`<!DOCTYPE html><html><head>
      <meta charset="utf-8"/>
      <title>${title} - ${tournament.name}</title>
      <style>
        @page { size: portrait; margin: 10mm; }
        body { font-family: 'Times New Roman', Times, serif; color: #000; padding: 20px; }
        h1 { text-align: center; font-size: 24px; font-weight: bold; text-transform: uppercase; margin-bottom: 4px; }
        h2 { text-align: center; font-size: 16px; font-weight: bold; font-style: italic; color: #000; margin-bottom: 16px; }
        table { width: 100%; border-collapse: collapse; font-size: 13px; }
        th { color: #000; padding: 8px 6px; text-align: center; font-size: 12px; font-weight: bold; border: 1px solid #000; }
        td { padding: 6px; border: 1px solid #000; }
        tfoot td { border: 1px solid #000; font-weight: bold; }
        .age-group-title { font-size: 16px; font-weight: bold; margin: 22px 0 8px; text-transform: uppercase; break-after: avoid; page-break-after: avoid; }
        .age-group-table { break-inside: auto; page-break-inside: auto; margin-bottom: 12px; }
        .age-group-table thead { display: table-header-group; }
        .age-group-table tfoot { display: table-row-group; }
        .age-group-table tr { break-inside: avoid; page-break-inside: avoid; }
        .logo-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; }
        .header-left, .header-center, .header-right { flex: 1; display: flex; align-items: center; }
        .header-left { justify-content: flex-start; }
        .header-center { justify-content: center; }
        .header-right { justify-content: flex-end; }
        .system-logo { height: 55px; max-width: 160px; object-fit: contain; }
        .app-icon { height: 60px; width: 60px; object-fit: contain; }
        .sponsor-logos { display: flex; align-items: center; gap: 10px; }
        .sponsor-logo { height: 45px; max-width: 120px; object-fit: contain; }
      </style>
    </head><body>
      ${logoHeaderHTML}
      <h1>${title}</h1>
      <h2>${tournament.name}</h2>
      <div style="text-align: right; font-style: italic; font-size: 13px; margin-bottom: 8px; color: #000;">
        Cập nhật: ${new Date().toLocaleTimeString('vi-VN', {hour: '2-digit', minute:'2-digit'})}, ngày ${new Date().toLocaleDateString('vi-VN')}
      </div>
      ${buildAgeGroupMedalTablesHTML(groups)}
    </body></html>`);
  };

  // ===== EXPORT PDF =====
  const handleExportPDF = (type) => {
    let htmlContent = "";
    const filterLabel =
      filterType !== "all" || filterGender !== "all" || filterSession !== "all"
        ? ` (${filterType !== "all" ? filterType.toUpperCase() : ""}${
            filterGender !== "all"
              ? filterGender === "male"
                ? " Nam"
                : " Nữ"
              : ""
          }${
            filterSession !== "all"
              ? ` ${getScheduleSessionLabel(filterSession)}`
              : ""
          })`
        : "";

    // Build logo header HTML - always include app icon.png
    const appIconUrl = `${getAppBaseUrl()}icon.png`;
    const sponsorLogos = tournament.sponsorLogos || {};
    const tournamentLogosList = getTournamentLogos(sponsorLogos);
    const sponsors = sponsorLogos.sponsors || [];
    let logoHeaderHTML = `
      <div class="logo-header">
        <div class="header-left">
          ${tournamentLogosList.length > 0 ? `<div class="sponsor-logos">${tournamentLogosList.map(logo => `<img src="${logo}" class="system-logo" />`).join("")}</div>` : ""}
        </div>
        <div class="header-center"><img src="${appIconUrl}" class="app-icon" /></div>
        <div class="header-right">
          ${sponsors.length > 0 ? `<div class="sponsor-logos">${sponsors.map(l => `<img src="${l}" class="sponsor-logo" />`).join("")}</div>` : ""}
        </div>
      </div>
    `;


    if (type === "results") {
      const cats = getFilteredCategories();
      htmlContent = `
        ${logoHeaderHTML}
        <h1>KẾT QUẢ THI ĐẤU${filterLabel}</h1>
        <h2>${tournament.name}</h2>
        <div style="text-align: right; font-style: italic; font-size: 13px; margin-bottom: 8px; color: #000;">
          Cập nhật: ${new Date().toLocaleTimeString('vi-VN', {hour: '2-digit', minute:'2-digit'})}, ngày ${new Date().toLocaleDateString('vi-VN')}
        </div>
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Hạng mục</th>
              <th>🥇 HCV</th>
              <th>🥈 HCB</th>
              <th>🥉 HCĐ (1)</th>
              <th>🥉 HCĐ (2)</th>
            </tr>
          </thead>
          <tbody>
            ${cats
              .map((cat, idx) => {
                const r = getCategoryResults(cat.id);
                return `<tr>
                <td>${idx + 1}</td>
                <td><strong>${cat.name}</strong></td>
                <td>${getMedalCellHTML(cat, r, "first", r?.first, r?.club1)}</td>
                <td>${getMedalCellHTML(cat, r, "second", r?.second, r?.club2)}</td>
                <td>${getMedalCellHTML(cat, r, "third1", r?.third1, r?.club3a)}</td>
                <td>${getMedalCellHTML(cat, r, "third2", r?.third2, r?.club3b)}</td>
              </tr>`;
              })
              .join("")}
          </tbody>
        </table>`;
    } else {
      const tally = getMedalTally();
      htmlContent = `
        ${logoHeaderHTML}
        <h1>BẢNG TỔNG SẮP HUY CHƯƠNG${filterLabel}</h1>
        <h2>${tournament.name}</h2>
        <div style="text-align: right; font-style: italic; font-size: 13px; margin-bottom: 8px; color: #000;">
          Cập nhật: ${new Date().toLocaleTimeString('vi-VN', {hour: '2-digit', minute:'2-digit'})}, ngày ${new Date().toLocaleDateString('vi-VN')}
        </div>
        <table>
          <thead>
            <tr>
              <th>Hạng</th>
              <th>Đơn vị / CLB</th>
              <th>🥇 HCV</th>
              <th>🥈 HCB</th>
              <th>🥉 HCĐ</th>
              <th>Tổng</th>
            </tr>
          </thead>
          <tbody>
            ${tally
              .map(
                (club, idx) => `<tr class="${idx < 3 ? "top" : ""}">
              <td style="text-align:center;font-weight:bold">${idx === 0 ? "NHẤT TOÀN ĐOÀN" : idx === 1 ? "NHÌ TOÀN ĐOÀN" : idx === 2 ? "BA TOÀN ĐOÀN" : idx + 1}</td>
              <td><strong>${club.name}</strong></td>
              <td style="text-align:center;color:#000">${
                club.gold || "-"
              }</td>
              <td style="text-align:center;color:#000">${
                club.silver || "-"
              }</td>
              <td style="text-align:center;color:#000">${
                club.bronze || "-"
              }</td>
              <td style="text-align:center;font-weight:bold">${club.total}</td>
            </tr>`
              )
              .join("")}
          </tbody>
          <tfoot>
            <tr>
              <td colspan="2" style="font-weight:bold">Tổng cộng</td>
              <td style="text-align:center;font-weight:bold">${tally.reduce(
                (s, c) => s + c.gold,
                0
              )}</td>
              <td style="text-align:center;font-weight:bold">${tally.reduce(
                (s, c) => s + c.silver,
                0
              )}</td>
              <td style="text-align:center;font-weight:bold">${tally.reduce(
                (s, c) => s + c.bronze,
                0
              )}</td>
              <td style="text-align:center;font-weight:bold">${tally.reduce(
                (s, c) => s + c.total,
                0
              )}</td>
            </tr>
          </tfoot>
        </table>
        `;
    }
    printIframeWithLoading(`<!DOCTYPE html><html><head>
      <meta charset="utf-8"/>
      <title>${type === "results" ? "Kết quả thi đấu" : "Bảng tổng sắp"} - ${
      tournament.name
    }</title>
      <style>
        @page { size: portrait; margin: 10mm; }
        body { font-family: 'Times New Roman', Times, serif; color: #000; padding: 20px; }
        h1 { text-align: center; font-size: 24px; font-weight: bold; text-transform: uppercase; margin-bottom: 4px; }
        h2 { text-align: center; font-size: 16px; font-weight: bold; font-style: italic; color: #000; margin-bottom: 16px; }
        table { width: 100%; border-collapse: collapse; font-size: 13px; }
        th { color: #000; padding: 8px 6px; text-align: center; font-size: 12px; font-weight: bold; border: 1px solid #000; }
        td { padding: 6px; border: 1px solid #000; }
        small { font-size: 11px; }
        tfoot td { border: 1px solid #000; font-weight: bold; }
        .age-group-title { font-size: 16px; font-weight: bold; margin: 22px 0 8px; text-transform: uppercase; break-after: avoid; page-break-after: avoid; }
        .age-group-table { break-inside: auto; page-break-inside: auto; margin-bottom: 12px; }
        .age-group-table thead { display: table-header-group; }
        .age-group-table tfoot { display: table-row-group; }
        .age-group-table tr { break-inside: avoid; page-break-inside: avoid; }
        .logo-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; }
        .header-left, .header-center, .header-right { flex: 1; display: flex; align-items: center; }
        .header-left { justify-content: flex-start; }
        .header-center { justify-content: center; }
        .header-right { justify-content: flex-end; }
        .system-logo { height: 55px; max-width: 160px; object-fit: contain; }
        .app-icon { height: 60px; width: 60px; object-fit: contain; }
        .sponsor-logos { display: flex; align-items: center; gap: 10px; }
        .sponsor-logo { height: 45px; max-width: 120px; object-fit: contain; }

        .signature-section { margin-top: 40px; display: flex; flex-direction: column; align-items: flex-end; padding-right: 40px; }
        .signature-label { font-size: 14px; font-weight: bold; margin-bottom: 5px; text-align: center; width: 150px; }
        .signature-img { height: 70px; max-width: 180px; object-fit: contain; }
      </style>
    </head><body>
      ${htmlContent}
      ${(() => {
        const sigs = getTournamentSignatures(sponsorLogos);
        if (sigs.length > 0) {
          return `
            <div class="signature-section">
              <div class="signature-label" style="width: auto; min-width: 150px; text-align: center;">BAN TỔ CHỨC</div>
              <div style="display: flex; gap: 10px; justify-content: flex-end;">
                ${sigs.map(sig => `<img src="${sig}" class="signature-img" style="margin-top: 5px;" />`).join("")}
              </div>
            </div>
          `;
        }
        return "";
      })()}
    </body></html>`);

  };

  const handleExportTournamentSummaryReport = () => {
    const escapeReportHtml = (value) =>
      String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
    const formatPercent = (value, total) =>
      total > 0 ? `${((value / total) * 100).toFixed(1)}%` : "0.0%";

    const allEntries = getAllAthletes();
    const uniqueAthletes = new Map();
    allEntries.forEach((athlete) => {
      const key = getAthleteIdentityKey(athlete);
      if (!uniqueAthletes.has(key)) uniqueAthletes.set(key, athlete);
    });
    const uniqueList = Array.from(uniqueAthletes.values());
    const maleCount = uniqueList.filter((athlete) => athlete.gender === "male").length;
    const femaleCount = uniqueList.filter((athlete) => athlete.gender === "female").length;
    const uniqueCount = uniqueList.length;

    let totalMatches = 0;
    let completedMatches = 0;
    let completedCategories = 0;
    tournament.categories.forEach((category) => {
      const bracketMatches = Array.isArray(category.bracket?.matches)
        ? category.bracket.matches.filter((match) => !match.isBye)
        : [];
      const categoryMatchCount = bracketMatches.length > 0
        ? bracketMatches.length
        : getEstimatedMatchCount(category);
      const result = getCategoryResults(category.id);
      const categoryCompleted = Boolean(result?.first?.trim());
      totalMatches += categoryMatchCount;
      completedMatches += categoryCompleted
        ? categoryMatchCount
        : bracketMatches.filter((match) => Boolean(match.winner)).length;
      if (categoryCompleted) completedCategories += 1;
    });
    completedMatches = Math.min(completedMatches, totalMatches);

    const clubMap = new Map(
      getClubs().map((name) => [name, { name, gold: 0, silver: 0, bronze: 0, total: 0 }])
    );
    const addMedal = (clubName, medal) => {
      const name = String(clubName || "").trim();
      if (!name) return;
      if (!clubMap.has(name)) {
        clubMap.set(name, { name, gold: 0, silver: 0, bronze: 0, total: 0 });
      }
      const club = clubMap.get(name);
      club[medal] += 1;
      club.total += 1;
    };
    tournament.categories.forEach((category) => {
      const result = getCategoryResults(category.id);
      if (!result) return;
      addMedal(result.club1, "gold");
      addMedal(result.club2, "silver");
      addMedal(result.club3a, "bronze");
      addMedal(result.club3b, "bronze");
    });
    const ranking = Array.from(clubMap.values()).sort((a, b) =>
      b.gold - a.gold ||
      b.silver - a.silver ||
      b.bronze - a.bronze ||
      a.name.localeCompare(b.name, "vi")
    );

    const totalCategories = tournament.categories.length;
    const pendingCategories = Math.max(0, totalCategories - completedCategories);
    const pendingMatches = Math.max(0, totalMatches - completedMatches);
    const rankingRows = ranking.map((club, index) => `
      <tr class="rank-${index + 1}">
        <td>${index + 1}</td>
        <td class="club-name">${escapeReportHtml(club.name)}</td>
        <td>${club.gold}</td>
        <td>${club.silver}</td>
        <td>${club.bronze}</td>
        <td class="medal-total">${club.total}</td>
        <td>${index + 1}</td>
      </tr>`).join("");

    const reportHtml = `<!DOCTYPE html><html lang="vi"><head><meta charset="UTF-8">
      <title>Báo cáo thống kê tổng hợp - ${escapeReportHtml(tournament.name)}</title>
      <style>
        @page { size: A4 portrait; margin: 11mm 10mm 12mm; }
        * { box-sizing: border-box; }
        body { margin: 0; color: #17384a; font-family: Arial, "Segoe UI", sans-serif; background: #fff; }
        .report { width: 100%; }
        .title { text-align: center; font-size: 18px; font-weight: 800; text-transform: uppercase; letter-spacing: .2px; margin: 7px 0 18px; }
        .subtitle { text-align: center; color: #374151; font-size: 14px; font-weight: 800; text-transform: uppercase; margin-bottom: 24px; }
        .summary { width: 100%; border-collapse: collapse; table-layout: fixed; margin-bottom: 21px; }
        .summary td { border: 1px solid #cbd5e1; text-align: center; padding: 7px 5px; }
        .summary .label { color: #4b5563; font-size: 9px; text-transform: uppercase; height: 28px; }
        .summary .value { color: #173f59; font-size: 21px; font-weight: 800; height: 38px; }
        .two-column { display: grid; grid-template-columns: 1fr 1.12fr; gap: 28px; align-items: start; margin-bottom: 20px; }
        .section-title { font-size: 12px; font-weight: 800; text-transform: uppercase; margin: 0 0 5px 2px; }
        table.data { width: 100%; border-collapse: collapse; table-layout: fixed; color: #252525; font-size: 10px; }
        table.data th { background: #16577c; color: #fff; border: 1px solid #b6c2ca; padding: 6px 4px; font-weight: 700; }
        table.data td { border: 1px solid #c7cdd1; padding: 5px 4px; text-align: center; }
        table.data td:first-child { text-align: left; }
        table.data tr.total-row td { font-weight: 800; border-bottom: 2px solid #87949c; }
        .ranking-title { margin-top: 8px; }
        .ranking { font-size: 9px !important; }
        .ranking thead { display: table-header-group; }
        .ranking tr { break-inside: avoid; page-break-inside: avoid; }
        .ranking th, .ranking td { height: 23px; padding: 4px !important; }
        .ranking td { text-align: center !important; }
        .ranking .club-name { text-align: left !important; font-weight: 500; }
        .ranking .medal-total { font-weight: 800; color: #174f70; }
        .ranking .rank-1 td { background: #fff6cf; font-weight: 800; }
        .ranking .rank-2 td { background: #edf4f7; }
        .ranking .rank-3 td { background: #fff0df; font-weight: 700; }
        .ranking .rank-4 td { background: #e3f5fc; color: #126586; font-weight: 700; }
        .generated { margin-top: 9px; text-align: right; color: #718096; font-size: 8px; }
        @media print { body { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
      </style></head><body><main class="report">
        <h1 class="title">${escapeReportHtml(tournament.name)}</h1>
        <div class="subtitle">Báo cáo thống kê tổng hợp giải đấu</div>
        <table class="summary"><tr>
          <td><div class="label">Tổng số đoàn</div><div class="value">${clubMap.size}</div></td>
          <td><div class="label">Tổng VĐV</div><div class="value">${uniqueCount}</div></td>
          <td><div class="label">Tổng lượt đăng ký</div><div class="value">${allEntries.length}</div></td>
          <td><div class="label">Tổng số nội dung</div><div class="value">${totalCategories}</div></td>
          <td><div class="label">Tổng số trận đấu</div><div class="value">${totalMatches}</div></td>
        </tr></table>
        <div class="two-column">
          <section><h2 class="section-title">Cơ cấu giới tính</h2>
            <table class="data"><thead><tr><th>Giới tính</th><th>Số lượng</th><th>Tỷ lệ (%)</th></tr></thead><tbody>
              <tr><td>Nam</td><td>${maleCount}</td><td>${formatPercent(maleCount, uniqueCount)}</td></tr>
              <tr><td>Nữ</td><td>${femaleCount}</td><td>${formatPercent(femaleCount, uniqueCount)}</td></tr>
              <tr class="total-row"><td>Tổng cộng</td><td>${uniqueCount}</td><td>100.0%</td></tr>
            </tbody></table>
          </section>
          <section><h2 class="section-title">Nội dung & tiến độ thi đấu</h2>
            <table class="data"><thead><tr><th>Trạng thái</th><th>Số nội dung</th><th>Số trận</th><th>Tỷ lệ (%)</th></tr></thead><tbody>
              <tr><td>Đã thi đấu</td><td>${completedCategories}</td><td>${completedMatches}</td><td>${formatPercent(completedMatches, totalMatches)}</td></tr>
              <tr><td>Chưa thi đấu</td><td>${pendingCategories}</td><td>${pendingMatches}</td><td>${formatPercent(pendingMatches, totalMatches)}</td></tr>
              <tr class="total-row"><td>Tổng cộng</td><td>${totalCategories}</td><td>${totalMatches}</td><td>${totalMatches > 0 ? "100.0%" : "0.0%"}</td></tr>
            </tbody></table>
          </section>
        </div>
        <h2 class="section-title ranking-title">Bảng xếp hạng toàn đoàn</h2>
        <table class="data ranking"><thead><tr><th style="width:7%">STT</th><th style="width:31%">Đoàn / Đơn vị</th><th>Vàng</th><th>Bạc</th><th>Đồng</th><th>Tổng HC</th><th>Hạng</th></tr></thead><tbody>
          ${rankingRows || '<tr><td colspan="7">Chưa có dữ liệu đoàn</td></tr>'}
        </tbody></table>
        <div class="generated">Ngày xuất báo cáo: ${new Date().toLocaleDateString("vi-VN")}</div>
      </main></body></html>`;

    printIframeWithLoading(reportHtml, "Báo cáo thống kê tổng hợp");
  };
  const medals = getEstimatedMedals();
  const clubs = getClubs();
  const isDelegationCategoryEligible = (category) => {
    return isCategoryDrawEligible(category, tournament);
  };
  const delegationCategories = tournament.categories.filter(
    (category) => (category.athletes || []).length > 0
  );
  const eligibleDelegationCategories = delegationCategories.filter(
    isDelegationCategoryEligible
  );
  const ineligibleDelegationCategories = delegationCategories.filter(
    (category) => !isDelegationCategoryEligible(category)
  );
  const visibleDelegationCategories = delegationCategories.filter((category) =>
    delegationEligibilityFilter === "all"
      ? true
      : delegationEligibilityFilter === "eligible"
        ? isDelegationCategoryEligible(category)
        : !isDelegationCategoryEligible(category)
  );
  const medalTally = getMedalTally();
  const ageGroupMedalTallies = getMedalTallyByAgeGroup();
  const filteredCategories = getFilteredCategories();
  const categoriesWithResults = tournament.categories.filter((c) => {
    const r = getCategoryResults(c.id);
    return r && r.first && r.first.trim() !== "";
  });

  // ===== CLUB REGISTRATION HELPERS =====
  const clubRegistrations = tournament.clubRegistrations || {};

  const getClubRegistration = (clubName) => {
    return clubRegistrations[clubName] || { coaches: [], teamLeader: "" };
  };

  const saveClubRegistration = (clubName, regData) => {
    dispatch({
      type: ACTIONS.UPDATE_CLUB_REGISTRATIONS,
      payload: {
        tournamentId: tournament.id,
        clubRegistrations: {
          ...clubRegistrations,
          [clubName]: regData,
        },
      },
    });
  };

  const handleEditClubReg = (club) => {
    const reg = getClubRegistration(club);
    setClubRegForm({
      coaches: reg.coaches.length > 0 ? [...reg.coaches] : [""],
      teamLeader: reg.teamLeader || "",
    });
    setEditingClubReg(club);
  };

  const handleSaveClubReg = () => {
    if (!editingClubReg) return;
    saveClubRegistration(editingClubReg, {
      coaches: clubRegForm.coaches.filter(Boolean),
      teamLeader: clubRegForm.teamLeader.trim(),
    });
    setEditingClubReg(null);
    toast.success(`Đã lưu thông tin đoàn ${editingClubReg}!`);
  };

  const handleDeleteClubReg = () => {
    if (!editingClubReg) return;
    if (
      !window.confirm(
        `Bạn có chắc muốn xóa tất cả VĐV và thông tin của đoàn ${editingClubReg}?`
      )
    )
      return;

    // Delete all athletes belonging to this club across all categories
    tournament.categories.forEach((cat) => {
      if (cat.athletes) {
        cat.athletes
          .filter((a) => a.club?.trim() === editingClubReg)
          .forEach((a) => {
            dispatch({ type: ACTIONS.DELETE_ATHLETE, payload: a.id });
          });
      }
    });

    // Remove club registration info
    const newClubRegistrations = { ...clubRegistrations };
    delete newClubRegistrations[editingClubReg];

    dispatch({
      type: ACTIONS.UPDATE_CLUB_REGISTRATIONS,
      payload: {
        tournamentId: tournament.id,
        clubRegistrations: newClubRegistrations,
      },
    });

    setEditingClubReg(null);
    toast.success(`Đã xóa toàn bộ dữ liệu của đoàn ${editingClubReg}!`);
  };

  // Get athletes grouped by category
  const getAthletesByCategory = () => {
    return tournament.categories.map((cat) => ({
      category: cat,
      athletes: cat.athletes || [],
    }));
  };

  const getClubDelegationSummary = () => {
    const summary = buildDelegationStatistics(tournament).rows;
    return summary.map((item) => {
      const regInfo = getClubRegistration(item.club);
      return {
        ...item,
        teamLeader: regInfo.teamLeader || "",
        coaches: regInfo.coaches || [],
        submittedAt: regInfo.submittedAt || "",
      };
    });
  };

  const getProgressSessionFromTime = (time) => {
    const hour = Number.parseInt(String(time || "").split(":")[0] || "", 10);
    if (!Number.isFinite(hour)) return "unspecified";
    if (hour < 12) return "morning";
    if (hour < 17) return "afternoon";
    return "evening";
  };

  const getProgressSessionLabel = (session) => ({
    morning: "Buổi sáng",
    afternoon: "Buổi chiều",
    evening: "Buổi tối",
    unspecified: "Chưa có giờ thi",
  }[session] || session);

  const getProgressSchedule = (category) => schedule[category.id] || {};
  const clubProgressDates = [...new Set(
    (tournament.categories || []).map((category) => getProgressSchedule(category).date).filter(Boolean),
  )].sort();
  const clubProgressSessions = [...new Set(
    (tournament.categories || [])
      .filter((category) => clubProgressDate === "all" || getProgressSchedule(category).date === clubProgressDate)
      .map((category) => getProgressSessionFromTime(getProgressSchedule(category).time)),
  )].sort();

  const isCategoryInClubProgressScope = (category) => {
    const itemSchedule = getProgressSchedule(category);
    if (clubProgressDate !== "all" && itemSchedule.date !== clubProgressDate) return false;
    if (clubProgressSession !== "all" && getProgressSessionFromTime(itemSchedule.time) !== clubProgressSession) return false;
    // A selected date/session represents actual scheduled content only.
    if ((clubProgressDate !== "all" || clubProgressSession !== "all") && !itemSchedule.date) return false;
    return true;
  };

  const clubProgressPendingCategories = (tournament.categories || [])
    .filter((category) => isCategoryInClubProgressScope(category))
    .filter((category) => !String(getCategoryResults(category.id)?.first || "").trim())
    .sort((left, right) => String(left.name || "").localeCompare(String(right.name || ""), "vi"));

  // A delegation still has an item to compete in while one of its registered
  // categories in the selected schedule scope has not produced a final result.
  // It is intentionally counted by category, not by athlete or match.
  const getClubCompetitionProgress = () => {
    const rows = new Map();
    for (const category of tournament.categories || []) {
      if (!isCategoryInClubProgressScope(category)) continue;
      if (clubProgressCategory !== "all" && category.id !== clubProgressCategory) continue;
      const clubsInCategory = new Set(
        (category.athletes || [])
          .map((athlete) => String(athlete.club || "").trim())
          .filter(Boolean),
      );
      if (clubsInCategory.size === 0) continue;
      const result = getCategoryResults(category.id);
      const completed = Boolean(String(result?.first || "").trim());
      for (const club of clubsInCategory) {
        if (!rows.has(club)) {
          rows.set(club, { club, total: 0, completed: 0, pending: 0, pendingNames: [] });
        }
        const row = rows.get(club);
        row.total += 1;
        if (completed) row.completed += 1;
        else {
          row.pending += 1;
          row.pendingNames.push(category.name || "Nội dung chưa đặt tên");
        }
      }
    }
    return [...rows.values()].sort(
      (left, right) => right.pending - left.pending || left.club.localeCompare(right.club, "vi"),
    );
  };

  const clubCompetitionProgress = getClubCompetitionProgress();
  const allClubProgressExpanded = clubCompetitionProgress.length > 0
    && clubCompetitionProgress.every((item) => expandedClubProgress.has(item.club));

  // Export delegation stats to Excel (official format)
  const handleExportDelegation = () => {
    const delegations = getClubDelegationSummary();
    const wb = XLSX.utils.book_new();

    // ===== Sheet 1: Thống kê (official format) =====
    const titleRows = [["THỐNG KÊ"], [tournament.name], []];
    // Header row 1 (merged)
    const headerRow1 = ["TT", "ĐƠN VỊ", "CÁN BỘ", "", "", "VĐV", "", "", "TỔNG CỘNG"];
    // Header row 2
    const headerRow2 = ["", "", "TĐ", "HLV", "Cộng", "Nam", "Nữ", "Cộng", ""];

    const dataRows = delegations.map((d, i) => {
      const cbTotal = d.teamLeaderCount + d.coachCount;
      const vdvTotal = d.maleCount + d.femaleCount;
      const grandTotal = cbTotal + vdvTotal;
      return [
        i + 1,
        d.club,
        d.teamLeaderCount,
        d.coachCount,
        cbTotal,
        d.maleCount,
        d.femaleCount,
        vdvTotal,
        grandTotal,
      ];
    });
    // Totals
    const totalTD = delegations.reduce((s, d) => s + d.teamLeaderCount, 0);
    const totalHLV = delegations.reduce((s, d) => s + d.coachCount, 0);
    const totalCB = totalTD + totalHLV;
    const totalMale = delegations.reduce((s, d) => s + d.maleCount, 0);
    const totalFemale = delegations.reduce((s, d) => s + d.femaleCount, 0);
    const totalVDV = totalMale + totalFemale;
    const totalAll = totalCB + totalVDV;

    dataRows.push([
      "",
      "TỔNG CỘNG",
      totalTD,
      totalHLV,
      totalCB,
      totalMale,
      totalFemale,
      totalVDV,
      totalAll,
    ]);

    const ws1 = XLSX.utils.aoa_to_sheet([
      ...titleRows,
      headerRow1,
      headerRow2,
      ...dataRows,
    ]);
    // Merge cells for headers
    ws1["!merges"] = [
      { s: { r: 0, c: 0 }, e: { r: 0, c: 8 } }, // Title
      { s: { r: 1, c: 0 }, e: { r: 1, c: 8 } }, // Tournament name
      { s: { r: 3, c: 2 }, e: { r: 3, c: 4 } }, // CÁN BỘ (cols 2, 3, 4)
      { s: { r: 3, c: 5 }, e: { r: 3, c: 7 } }, // VĐV (cols 5, 6, 7)
      { s: { r: 3, c: 0 }, e: { r: 4, c: 0 } }, // TT
      { s: { r: 3, c: 1 }, e: { r: 4, c: 1 } }, // ĐƠN VỊ
      { s: { r: 3, c: 8 }, e: { r: 4, c: 8 } }, // TỔNG CỘNG
    ];
    ws1["!cols"] = [
      { wch: 5 },
      { wch: 30 },
      { wch: 7 },
      { wch: 7 },
      { wch: 9 },
      { wch: 7 },
      { wch: 7 },
      { wch: 9 },
      { wch: 12 },
    ];
    XLSX.utils.book_append_sheet(wb, ws1, "Thống kê");

    // ===== Sheet 2: Chi tiết đoàn =====
    const detailData = delegations.map((d, i) => ({
      STT: i + 1,
      "CLB/Đơn vị": d.club,
      "Trưởng đoàn": d.teamLeader,
      HLV: d.coaches.join(", "),
      "Số TĐ": d.teamLeaderCount,
      "Số HLV": d.coachCount,
      "VĐV Nam": d.maleCount,
      "VĐV Nữ": d.femaleCount,
      "Tổng VĐV": d.athleteCount,
    }));
    const ws2 = XLSX.utils.json_to_sheet(detailData);
    ws2["!cols"] = [
      { wch: 5 },
      { wch: 30 },
      { wch: 20 },
      { wch: 40 },
      { wch: 8 },
      { wch: 8 },
      { wch: 10 },
      { wch: 10 },
      { wch: 10 },
    ];
    XLSX.utils.book_append_sheet(wb, ws2, "Chi tiết đoàn");

    XLSX.writeFile(
      wb,
      `ThongKe_${tournament.name.replace(
        /[^a-zA-Z0-9\u00C0-\u1EF9]/g,
        "_"
      )}.xlsx`
    );
    toast.success("Đã xuất Excel thống kê đoàn!");
  };

  // Export the editable "Chi tiết thông tin đoàn" table to its own Excel file.
  const handleExportClubDetailsExcel = () => {
    const delegations = getClubDelegationSummary();
    if (delegations.length === 0) {
      toast.error("Chưa có thông tin đoàn để xuất!");
      return;
    }

    const rows = delegations.map((d, index) => [
      index + 1,
      d.club,
      d.teamLeader || "Chưa có",
      d.coaches.filter(Boolean).join(", ") || "Chưa có",
      d.maleCount,
      d.femaleCount,
      d.athleteCount,
      d.submittedAt || "—",
    ]);
    const totalMale = delegations.reduce((sum, d) => sum + d.maleCount, 0);
    const totalFemale = delegations.reduce((sum, d) => sum + d.femaleCount, 0);
    const totalAthletes = delegations.reduce((sum, d) => sum + d.athleteCount, 0);

    const worksheet = XLSX.utils.aoa_to_sheet([
      ["CHI TIẾT THÔNG TIN ĐOÀN"],
      [tournament.name],
      [],
      [
        "STT",
        "CLB/Đơn vị",
        "Trưởng đoàn",
        "HLV",
        "VĐV Nam",
        "VĐV Nữ",
        "Tổng VĐV",
        "Thời gian nộp",
      ],
      ...rows,
      ["", "TỔNG CỘNG", "", "", totalMale, totalFemale, totalAthletes, ""],
    ]);
    worksheet["!merges"] = [
      { s: { r: 0, c: 0 }, e: { r: 0, c: 7 } },
      { s: { r: 1, c: 0 }, e: { r: 1, c: 7 } },
    ];
    worksheet["!cols"] = [
      { wch: 6 },
      { wch: 32 },
      { wch: 24 },
      { wch: 40 },
      { wch: 11 },
      { wch: 11 },
      { wch: 12 },
      { wch: 22 },
    ];

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Chi tiết đoàn");
    const safeTournamentName = tournament.name.replace(
      /[^a-zA-Z0-9\u00C0-\u1EF9]/g,
      "_"
    );
    XLSX.writeFile(workbook, `ChiTietThongTinDoan_${safeTournamentName}.xlsx`);
    toast.success("Đã xuất Excel chi tiết thông tin đoàn!");
  };

  // Export the editable "Chi tiết thông tin đoàn" table through the print/PDF flow.
  const handleExportClubDetailsPDF = () => {
    const delegations = getClubDelegationSummary();
    if (delegations.length === 0) {
      toast.error("Chưa có thông tin đoàn để xuất!");
      return;
    }

    const totalMale = delegations.reduce((sum, d) => sum + d.maleCount, 0);
    const totalFemale = delegations.reduce((sum, d) => sum + d.femaleCount, 0);
    const totalAthletes = delegations.reduce((sum, d) => sum + d.athleteCount, 0);
    const sponsorLogos = tournament.sponsorLogos || {};
    const tournamentLogos = getTournamentLogos(sponsorLogos);
    const sponsors = sponsorLogos.sponsors || [];
    const logoHeader = `
      <div class="logo-header">
        <div class="header-left">${tournamentLogos
          .map((logo) => `<img src="${escapeHtml(logo)}" class="system-logo" />`)
          .join("")}</div>
        <div class="header-center"><img src="${escapeHtml(
          `${getAppBaseUrl()}icon.png`
        )}" class="app-icon" /></div>
        <div class="header-right">${sponsors
          .map((logo) => `<img src="${escapeHtml(logo)}" class="sponsor-logo" />`)
          .join("")}</div>
      </div>`;

    const tableRows = delegations
      .map(
        (d, index) => `
          <tr>
            <td class="center">${index + 1}</td>
            <td class="club">${escapeHtml(d.club)}</td>
            <td>${escapeHtml(d.teamLeader || "Chưa có")}</td>
            <td>${escapeHtml(d.coaches.filter(Boolean).join(", ") || "Chưa có")}</td>
            <td class="center">${d.maleCount}</td>
            <td class="center">${d.femaleCount}</td>
            <td class="center strong">${d.athleteCount}</td>
            <td class="center submitted">${escapeHtml(d.submittedAt || "—")}</td>
          </tr>`
      )
      .join("");

    printIframeWithLoading(`<!DOCTYPE html><html><head>
      <meta charset="utf-8" />
      <title>Chi tiết thông tin đoàn - ${escapeHtml(tournament.name)}</title>
      <style>
        @page { size: A4 landscape; margin: 10mm; }
        body { font-family: 'Times New Roman', Times, serif; color: #000; padding: 10px; }
        h1 { text-align: center; font-size: 23px; margin: 0 0 5px; text-transform: uppercase; }
        h2 { text-align: center; font-size: 16px; margin: 0 0 18px; font-style: italic; }
        table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 12px; }
        th, td { border: 1px solid #000; padding: 6px 5px; vertical-align: middle; overflow-wrap: anywhere; }
        th { font-weight: bold; text-align: center; background: #e2e8f0; }
        tr { page-break-inside: avoid; }
        tfoot td { font-weight: bold; background: #f1f5f9; }
        .center { text-align: center; }
        .strong, .club { font-weight: bold; }
        .submitted { font-size: 10px; }
        .logo-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; min-height: 55px; }
        .header-left, .header-center, .header-right { flex: 1; display: flex; align-items: center; gap: 8px; }
        .header-center { justify-content: center; }
        .header-right { justify-content: flex-end; }
        .system-logo { height: 48px; max-width: 145px; object-fit: contain; }
        .app-icon { height: 52px; width: 52px; object-fit: contain; }
        .sponsor-logo { height: 42px; max-width: 110px; object-fit: contain; }
      </style>
    </head><body>
      ${logoHeader}
      <h1>Chi tiết thông tin đoàn</h1>
      <h2>${escapeHtml(tournament.name)}</h2>
      <table>
        <colgroup>
          <col style="width:4%" /><col style="width:20%" /><col style="width:14%" />
          <col style="width:22%" /><col style="width:7%" /><col style="width:7%" />
          <col style="width:8%" /><col style="width:18%" />
        </colgroup>
        <thead><tr>
          <th>STT</th><th>CLB/Đơn vị</th><th>Trưởng đoàn</th><th>HLV</th>
          <th>VĐV Nam</th><th>VĐV Nữ</th><th>Tổng VĐV</th><th>Thời gian nộp</th>
        </tr></thead>
        <tbody>${tableRows}</tbody>
        <tfoot><tr>
          <td colspan="4" class="center">TỔNG CỘNG</td>
          <td class="center">${totalMale}</td><td class="center">${totalFemale}</td>
          <td class="center">${totalAthletes}</td><td></td>
        </tr></tfoot>
      </table>
    </body></html>`);
  };

  // ----- VĐV THEO HẠNG MỤC EXPORT -----
  const handleExportAthsByCatExcel = () => {
    if (selectedDelegationCategories.size === 0) {
      toast.error("Vui lòng chọn ít nhất một hạng mục để xuất!");
      return;
    }
    const wb = XLSX.utils.book_new();
    const catData = [];
    tournament.categories
      .filter((c) => selectedDelegationCategories.has(c.id))
      .forEach((cat) => {
        (cat.athletes || []).forEach((a, i) => {
          catData.push({
            "Hạng mục": cat.name,
            Loại: cat.type === "kumite" ? "Kumite" : "Kata",
            STT: i + 1,
            "Họ tên VĐV": a.name,
            "Giới tính": a.gender === "male" ? "Nam" : (a.gender === "female" ? "Nữ" : "—"),
            CLB: a.club || "",
            ...(isSchoolTournament ? { Trường: a.school || "", Lớp: a.athleteClass || a.className || "" } : {}),
            "Cân nặng": a.weight || "",
          });
        });
      });
    const ws = XLSX.utils.json_to_sheet(catData);
    ws["!cols"] = [
      { wch: 30 },
      { wch: 10 },
      { wch: 5 },
      { wch: 25 },
      { wch: 10 },
      { wch: 25 },
      ...(isSchoolTournament ? [{ wch: 24 }, { wch: 12 }] : []),
      { wch: 10 },
    ];
    XLSX.utils.book_append_sheet(wb, ws, "VĐV theo hạng mục");
    XLSX.writeFile(
      wb,
      `VDV_HangMuc_${tournament.name.replace(
        /[^a-zA-Z0-9\u00C0-\u1EF9]/g,
        "_"
      )}.xlsx`
    );
  };

  const handleExportAthsByCatPDF = () => {
    if (selectedDelegationCategories.size === 0) {
      toast.error("Vui lòng chọn ít nhất một hạng mục để xuất!");
      return;
    }
    const selectedCats = tournament.categories.filter((c) =>
      selectedDelegationCategories.has(c.id)
    );

    const printFrame = document.createElement("iframe");
    printFrame.style.display = "none";
    document.body.appendChild(printFrame);

    // Logos
    const appIconUrl = `${getAppBaseUrl()}icon.png`;
    const sponsorLogos = tournament.sponsorLogos || {};
    const tournamentLogosList = getTournamentLogos(sponsorLogos);
    const sponsors = sponsorLogos.sponsors || [];
    let logoHeaderHTML = `
      <div class="logo-header">
        <div class="header-left">
          ${tournamentLogosList.length > 0 ? `<div class="sponsor-logos">${tournamentLogosList.map(logo => `<img src="${logo}" class="system-logo" />`).join("")}</div>` : ""}
        </div>
        <div class="header-center"><img src="${appIconUrl}" class="app-icon" /></div>
        <div class="header-right">
          ${sponsors.length > 0 ? `<div class="sponsor-logos">${sponsors.map(l => `<img src="${l}" class="sponsor-logo" />`).join("")}</div>` : ""}
        </div>
      </div>
    `;


    let htmlContent = `
      ${logoHeaderHTML}
      <h1 style="text-align:center;text-transform:uppercase;font-size:24px;margin-bottom:5px;">DANH SÁCH VĐV THEO HẠNG MỤC</h1>
      <h2 style="text-align:center;font-size:16px;color:#000;margin-bottom:20px;font-weight:bold;font-style:italic;">${tournament.name}</h2>
    `;

    selectedCats.forEach((cat) => {
      const athletes = cat.athletes || [];
      if (athletes.length === 0) return;
      htmlContent += `
        <div style="margin-bottom:20px;">
          <h3 style="margin:0 0 10px 0;font-size:16px;page-break-after:avoid;">
            ${cat.name} <span style="font-weight:normal;font-size:14px;">(${
        athletes.length
      } VĐV)</span>
          </h3>
          <table style="width:100%;border-collapse:collapse;font-size:14px;">
            <thead>
              <tr>
                <th style="border:1px solid #000;padding:6px;width:40px;">STT</th>
                <th style="border:1px solid #000;padding:6px;text-align:left;">Họ tên</th>
                <th style="border:1px solid #000;padding:6px;width:80px;">Giới tính</th>
                <th style="border:1px solid #000;padding:6px;text-align:left;">Đơn vị/CLB</th>
                ${isSchoolTournament ? '<th style="border:1px solid #000;padding:6px;text-align:left;">Trường</th><th style="border:1px solid #000;padding:6px;width:70px;">Lớp</th>' : ""}
                ${
                  cat.type === "kumite"
                    ? '<th style="border:1px solid #000;padding:6px;width:80px;">Cân nặng</th>'
                    : ""
                }
              </tr>
            </thead>
            <tbody>
              ${athletes
                .map(
                  (a, i) => `
                <tr style="page-break-inside:avoid;">
                  <td style="border:1px solid #000;padding:6px;text-align:center;">${
                    i + 1
                  }</td>
                  <td style="border:1px solid #000;padding:6px;font-weight:bold;">${
                    a.name
                  }</td>
                  <td style="border:1px solid #000;padding:6px;text-align:center;">${
                    a.gender === "male" ? "Nam" : (a.gender === "female" ? "Nữ" : "—")
                  }</td>
                  <td style="border:1px solid #000;padding:6px;">${
                    a.club || ""
                  }</td>
                  ${isSchoolTournament ? `<td style="border:1px solid #000;padding:6px;">${escapeHtml(a.school || "")}</td><td style="border:1px solid #000;padding:6px;text-align:center;">${escapeHtml(a.athleteClass || a.className || "")}</td>` : ""}
                  ${
                    cat.type === "kumite"
                      ? `<td style="border:1px solid #000;padding:6px;text-align:center;">${
                          a.weight ? a.weight + "kg" : ""
                        }</td>`
                      : ""
                  }
                </tr>
              `
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `;
    });
    const styleStr = `
      @page { size: portrait; margin: 10mm; }
      body { font-family: 'Times New Roman', Times, serif; color: #000; }
      .logo-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; }
      .header-left, .header-center, .header-right { flex: 1; display: flex; align-items: center; }
      .header-left { justify-content: flex-start; }
      .header-center { justify-content: center; }
      .header-right { justify-content: flex-end; }
      .system-logo { height: 55px; max-width: 160px; object-fit: contain; }
      .app-icon { height: 60px; width: 60px; object-fit: contain; }
      .sponsor-logos { display: flex; align-items: center; gap: 10px; }
      .sponsor-logo { height: 45px; max-width: 120px; object-fit: contain; }

      .signature-section { margin-top: 40px; display: flex; flex-direction: column; align-items: flex-end; padding-right: 40px; }
      .signature-label { font-size: 14px; font-weight: bold; margin-bottom: 5px; text-align: center; width: 150px; }
      .signature-img { height: 70px; max-width: 180px; object-fit: contain; }
    `;

    printIframeWithLoading(
      `<!DOCTYPE html><html><head><style>${styleStr}</style></head><body>${htmlContent}
      ${(() => {
        const sigs = getTournamentSignatures(sponsorLogos);
        if (sigs.length > 0) {
          return `
            <div class="signature-section">
              <div class="signature-label" style="width: auto; min-width: 150px; text-align: center;">BAN TỔ CHỨC</div>
              <div style="display: flex; gap: 10px; justify-content: flex-end;">
                ${sigs.map(sig => `<img src="${sig}" class="signature-img" style="margin-top: 5px;" />`).join("")}
              </div>
            </div>
          `;
        }
        return "";
      })()}
      </body></html>`
    );
  };

  // ----- VĐV THEO CLB EXPORT -----
  const handleExportAthsByClubExcel = () => {
    if (selectedDelegationClubs.size === 0) {
      toast.error("Vui lòng chọn ít nhất một CLB để xuất!");
      return;
    }
    const delegations = getClubDelegationSummary().filter((d) =>
      selectedDelegationClubs.has(d.club)
    );
    const wb = XLSX.utils.book_new();
    const clubAthleteData = [];
    const hasAnyTeam = delegations.some((d) =>
      dedupeRegistrationEntries(getAllAthletes().filter((a) => a.club?.trim() === d.club)).some((a) => a.isTeam)
    );
    delegations.forEach((d) => {
      const allAth = dedupeRegistrationEntries(getAllAthletes().filter((a) => a.club?.trim() === d.club));
      allAth.forEach((a, i) => {
        clubAthleteData.push({
          CLB: d.club,
          STT: i + 1,
          "Họ tên VĐV": a.name,
          "Giới tính": a.gender === "male" ? "Nam" : (a.gender === "female" ? "Nữ" : "—"),
          ...(isSchoolTournament ? { Trường: a.school || "", Lớp: a.athleteClass || a.className || "" } : {}),
          "Hạng mục": a.categoryName,
          ...(hasAnyTeam ? { "Mã đội": a.isTeam ? (a.teamCode || "") : "" } : {}),
          "Cân nặng": a.weight || "",
        });
      });
    });
    const ws = XLSX.utils.json_to_sheet(clubAthleteData);
    ws["!cols"] = [
      { wch: 25 },
      { wch: 5 },
      { wch: 25 },
      { wch: 10 },
      ...(isSchoolTournament ? [{ wch: 24 }, { wch: 12 }] : []),
      { wch: 30 },
      ...(hasAnyTeam ? [{ wch: 12 }] : []),
      { wch: 10 },
    ];
    XLSX.utils.book_append_sheet(wb, ws, "VĐV theo CLB");
    XLSX.writeFile(
      wb,
      `VDV_CLB_${tournament.name.replace(
        /[^a-zA-Z0-9\u00C0-\u1EF9]/g,
        "_"
      )}.xlsx`
    );
  };

  const handleExportAthsByClubPDF = () => {
    if (selectedDelegationClubs.size === 0) {
      toast.error("Vui lòng chọn ít nhất một CLB để xuất!");
      return;
    }
    const delegations = getClubDelegationSummary().filter((d) =>
      selectedDelegationClubs.has(d.club)
    );
    const printFrame = document.createElement("iframe");
    printFrame.style.display = "none";
    document.body.appendChild(printFrame);

    // Logos
    const appIconUrl = `${getAppBaseUrl()}icon.png`;
    const sponsorLogos = tournament.sponsorLogos || {};
    const tournamentLogosList = getTournamentLogos(sponsorLogos);
    const sponsors = sponsorLogos.sponsors || [];
    let logoHeaderHTML = `
      <div class="logo-header">
        <div class="header-left">
          ${tournamentLogosList.length > 0 ? `<div class="sponsor-logos">${tournamentLogosList.map(logo => `<img src="${logo}" class="system-logo" />`).join("")}</div>` : ""}
        </div>
        <div class="header-center"><img src="${appIconUrl}" class="app-icon" /></div>
        <div class="header-right">
          ${sponsors.length > 0 ? `<div class="sponsor-logos">${sponsors.map(l => `<img src="${l}" class="sponsor-logo" />`).join("")}</div>` : ""}
        </div>
      </div>
    `;


    let htmlContent = `
      ${logoHeaderHTML}
      <h1 style="text-align:center;text-transform:uppercase;font-size:24px;margin-bottom:5px;">DANH SÁCH VĐV THEO ĐƠN VỊ</h1>
      <h2 style="text-align:center;font-size:16px;color:#000;margin-bottom:20px;font-weight:bold;font-style:italic;">${tournament.name}</h2>
    `;

    delegations.forEach((d) => {
      const allAth = dedupeRegistrationEntries(getAllAthletes().filter((a) => a.club?.trim() === d.club));
      const uniqueAthleteCount = new Set(allAth.map(getAthleteIdentityKey)).size;
      if (allAth.length === 0) return;
      const hasTeamEvent = allAth.some((a) => a.isTeam);
      htmlContent += `
        <div style="margin-bottom:20px;">
          <h3 style="margin:0 0 10px 0;font-size:16px;display:flex;justify-content:space-between;page-break-after:avoid;">
            <span>${d.club}</span>
            <span style="font-weight:normal;font-size:14px;">(${uniqueAthleteCount} VĐV / ${allAth.length} lượt đăng ký)</span>
          </h3>
          <table style="width:100%;border-collapse:collapse;font-size:14px;">
            <thead>
              <tr>
                <th style="border:1px solid #000;padding:6px;width:40px;">STT</th>
                <th style="border:1px solid #000;padding:6px;text-align:left;">Họ tên</th>
                <th style="border:1px solid #000;padding:6px;width:80px;">Giới tính</th>
                ${isSchoolTournament ? '<th style="border:1px solid #000;padding:6px;text-align:left;">Trường</th><th style="border:1px solid #000;padding:6px;width:70px;">Lớp</th>' : ""}
                <th style="border:1px solid #000;padding:6px;text-align:left;">Hạng mục</th>
                ${hasTeamEvent ? '<th style="border:1px solid #000;padding:6px;width:72px;">Mã đội</th>' : ""}
                <th style="border:1px solid #000;padding:6px;width:80px;">Cân nặng</th>
              </tr>
            </thead>
            <tbody>
              ${allAth
                .map(
                  (a, i) => `
                <tr style="page-break-inside:avoid;">
                  <td style="border:1px solid #000;padding:6px;text-align:center;">${
                    i + 1
                  }</td>
                  <td style="border:1px solid #000;padding:6px;font-weight:bold;">${
                    a.name
                  }</td>
                  <td style="border:1px solid #000;padding:6px;text-align:center;">${
                    a.gender === "male" ? "Nam" : (a.gender === "female" ? "Nữ" : "—")
                  }</td>
                  ${isSchoolTournament ? `<td style="border:1px solid #000;padding:6px;">${escapeHtml(a.school || "")}</td><td style="border:1px solid #000;padding:6px;text-align:center;">${escapeHtml(a.athleteClass || a.className || "")}</td>` : ""}
                  <td style="border:1px solid #000;padding:6px;">${
                    a.categoryName
                  }</td>
                  ${hasTeamEvent ? `<td style="border:1px solid #000;padding:6px;text-align:center;">${a.isTeam ? escapeHtml(a.teamCode || "-") : ""}</td>` : ""}
                  <td style="border:1px solid #000;padding:6px;text-align:center;">${
                    a.weight ? a.weight + "kg" : ""
                  }</td>
                </tr>
              `
                )
                .join("")}
            </tbody>
          </table>
        </div>
      `;
    });

    const styleStr = `
      @page { size: portrait; margin: 10mm; }
      body { font-family: 'Times New Roman', Times, serif; color: #000; }
      .logo-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; }
      .header-left, .header-center, .header-right { flex: 1; display: flex; align-items: center; }
      .header-left { justify-content: flex-start; }
      .header-center { justify-content: center; }
      .header-right { justify-content: flex-end; }
      .system-logo { height: 55px; max-width: 160px; object-fit: contain; }
      .app-icon { height: 60px; width: 60px; object-fit: contain; }
      .sponsor-logos { display: flex; align-items: center; gap: 10px; }
      .sponsor-logo { height: 45px; max-width: 120px; object-fit: contain; }
      .signature-section { margin-top: 40px; display: flex; flex-direction: column; align-items: flex-end; padding-right: 40px; }
      .signature-label { font-size: 14px; font-weight: bold; margin-bottom: 5px; text-align: center; width: 150px; }
      .signature-img { height: 70px; max-width: 180px; object-fit: contain; }
    `;

    printIframeWithLoading(
      `<!DOCTYPE html><html><head><style>${styleStr}</style></head><body>${htmlContent}
      ${(() => {
        const sigs = getTournamentSignatures(sponsorLogos);
        if (sigs.length > 0) {
          return `
            <div class="signature-section">
              <div class="signature-label" style="width: auto; min-width: 150px; text-align: center;">BAN TỔ CHỨC</div>
              <div style="display: flex; gap: 10px; justify-content: flex-end;">
                ${sigs.map(sig => `<img src="${sig}" class="signature-img" style="margin-top: 5px;" />`).join("")}
              </div>
            </div>
          `;
        }
        return "";
      })()}
      </body></html>`
    );
  };

  const getSelectedClubExportData = () =>
    getClubDelegationSummary()
      .filter((delegation) => selectedDelegationClubs.has(delegation.club))
      .map((delegation) => ({
        delegation,
        athletes: dedupeRegistrationEntries(getAllAthletes().filter(
          (athlete) => athlete.club?.trim() === delegation.club
        )),
      }))
      .filter((item) => item.athletes.length > 0);

  const safeBatchName = (value) =>
    String(value || "CLB")
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
      .replace(/[. ]+$/g, "")
      .slice(0, 100) || "CLB";

  const handleExportAthsByClubSeparateExcel = async () => {
    const clubData = getSelectedClubExportData();
    if (clubData.length === 0) {
      toast.error("Vui lòng chọn ít nhất một CLB để xuất!");
      return;
    }
    if (!window.electronAPI?.saveBatchExportFiles) {
      toast.error("Chức năng xuất nhiều file cần chạy trong ứng dụng K-SPORT.");
      return;
    }

    setClubBatchExport({ type: "excel", current: 0, total: clubData.length });
    try {
      const files = clubData.map(({ delegation, athletes }, index) => {
        const hasTeamEvent = athletes.some((athlete) => athlete.isTeam);
        const rows = athletes.map((athlete, athleteIndex) => ({
          STT: athleteIndex + 1,
          "Họ tên VĐV": athlete.name,
          "Giới tính": athlete.gender === "male" ? "Nam" : athlete.gender === "female" ? "Nữ" : "—",
          ...(isSchoolTournament ? { Trường: athlete.school || "", Lớp: athlete.athleteClass || athlete.className || "" } : {}),
          "Hạng mục": athlete.categoryName,
          ...(hasTeamEvent ? { "Mã đội": athlete.isTeam ? (athlete.teamCode || "") : "" } : {}),
          "Cân nặng": athlete.weight || "",
        }));
        const worksheet = XLSX.utils.json_to_sheet(rows);
        worksheet["!cols"] = [
          { wch: 6 },
          { wch: 28 },
          { wch: 12 },
          ...(isSchoolTournament ? [{ wch: 24 }, { wch: 12 }] : []),
          { wch: 36 },
          ...(hasTeamEvent ? [{ wch: 12 }] : []),
          { wch: 12 },
        ];
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, "Danh sách VĐV");
        return {
          name: `${String(index + 1).padStart(2, "0")}_${safeBatchName(delegation.club)}.xlsx`,
          contentBase64: XLSX.write(workbook, { bookType: "xlsx", type: "base64" }),
        };
      });

      const result = await window.electronAPI.saveBatchExportFiles({
        files,
        folderName: `VDV_CLB_Excel_${safeBatchName(tournament.name)}`,
      });
      if (result?.success) {
        toast.success(`Đã xuất ${result.fileCount} file Excel riêng theo CLB!`);
      } else if (!result?.canceled) {
        toast.error(result?.error || "Không thể xuất hàng loạt file Excel.");
      }
    } catch (error) {
      toast.error(error?.message || "Không thể xuất hàng loạt file Excel.");
    } finally {
      setClubBatchExport({ type: "", current: 0, total: 0 });
    }
  };

  const buildClubAthletePdfHtml = (delegation, athletes) => {
    const sponsorLogos = tournament.sponsorLogos || {};
    const systemLogos = getTournamentLogos(sponsorLogos);
    const sponsors = sponsorLogos.sponsors || [];
    const signatures = getTournamentSignatures(sponsorLogos);
    const uniqueAthleteCount = new Set(athletes.map(getAthleteIdentityKey)).size;
    const imageList = (images, className) =>
      images.map((src) => `<img src="${escapeHtml(src)}" class="${className}" />`).join("");

    const hasTeamEvent = athletes.some((athlete) => athlete.isTeam);
    return `<!DOCTYPE html><html><head><meta charset="utf-8" />
      <style>
        @page { size: A4 portrait; margin: 10mm; }
        * { box-sizing: border-box; }
        body { font-family: 'Times New Roman', Times, serif; color: #000; margin: 0; }
        .logo-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
        .logo-side { width: 38%; display: flex; align-items: center; gap: 8px; }
        .logo-side.right { justify-content: flex-end; }
        .system-logo { height: 48px; max-width: 120px; object-fit: contain; }
        .app-icon { height: 54px; width: 54px; object-fit: contain; }
        h1 { text-align: center; text-transform: uppercase; font-size: 21px; margin: 0 0 5px; }
        h2 { text-align: center; font-size: 15px; margin: 0 0 16px; }
        .club-title { display: flex; justify-content: space-between; font-size: 16px; margin-bottom: 8px; }
        table { width: 100%; border-collapse: collapse; font-size: 13px; }
        th, td { border: 1px solid #000; padding: 5px; }
        th { text-align: center; }
        .center { text-align: center; }
        tr { page-break-inside: avoid; }
        .signature { margin-top: 28px; margin-left: auto; width: 210px; text-align: center; page-break-inside: avoid; }
        .signature img { height: 65px; max-width: 170px; object-fit: contain; }
      </style></head><body>
      <div class="logo-header">
        <div class="logo-side">${imageList(systemLogos, "system-logo")}</div>
        <img src="${escapeHtml(`${getAppBaseUrl()}icon.png`)}" class="app-icon" />
        <div class="logo-side right">${imageList(sponsors, "system-logo")}</div>
      </div>
      <h1>Danh sách VĐV theo đơn vị</h1>
      <h2>${escapeHtml(tournament.name)}</h2>
      <div class="club-title"><strong>${escapeHtml(delegation.club)}</strong><span>${uniqueAthleteCount} VĐV / ${athletes.length} lượt đăng ký</span></div>
      <table><thead><tr><th style="width:42px">STT</th><th>Họ tên</th><th style="width:78px">Giới tính</th>${isSchoolTournament ? '<th>Trường</th><th style="width:68px">Lớp</th>' : ""}<th>Hạng mục</th>${hasTeamEvent ? '<th style="width:72px">Mã đội</th>' : ""}<th style="width:76px">Cân nặng</th></tr></thead>
      <tbody>${athletes.map((athlete, index) => `<tr>
        <td class="center">${index + 1}</td>
        <td><strong>${escapeHtml(athlete.name)}</strong></td>
        <td class="center">${athlete.gender === "male" ? "Nam" : athlete.gender === "female" ? "Nữ" : "—"}</td>
        ${isSchoolTournament ? `<td>${escapeHtml(athlete.school || "")}</td><td class="center">${escapeHtml(athlete.athleteClass || athlete.className || "")}</td>` : ""}
        <td>${escapeHtml(athlete.categoryName)}</td>
        ${hasTeamEvent ? `<td class="center">${athlete.isTeam ? escapeHtml(athlete.teamCode || "-") : ""}</td>` : ""}
        <td class="center">${athlete.weight ? `${escapeHtml(athlete.weight)}kg` : ""}</td>
      </tr>`).join("")}</tbody></table>
      ${signatures.length > 0 ? `<div class="signature"><strong>BAN TỔ CHỨC</strong><div>${imageList(signatures, "")}</div></div>` : ""}
      </body></html>`;
  };

  const handleExportAthsByClubSeparatePDF = async () => {
    const clubData = getSelectedClubExportData();
    if (clubData.length === 0) {
      toast.error("Vui lòng chọn ít nhất một CLB để xuất!");
      return;
    }
    if (!window.electronAPI?.pdf?.printHtmlBatch) {
      toast.error("Chức năng xuất nhiều PDF cần chạy trong ứng dụng K-SPORT.");
      return;
    }

    setClubBatchExport({ type: "pdf", current: 0, total: clubData.length });
    const stopProgress = window.electronAPI.pdf.onProgress?.((progress) => {
      setClubBatchExport({ type: "pdf", current: progress.current, total: progress.total });
    });
    try {
      const documents = clubData.map(({ delegation, athletes }, index) => ({
        name: `${String(index + 1).padStart(2, "0")}_${safeBatchName(delegation.club)}.pdf`,
        htmlContent: buildClubAthletePdfHtml(delegation, athletes),
      }));
      const result = await window.electronAPI.pdf.printHtmlBatch({
        documents,
        folderName: `VDV_CLB_PDF_${safeBatchName(tournament.name)}`,
      });
      if (result?.success) {
        toast.success(`Đã xuất ${result.fileCount} file PDF riêng theo CLB!`);
      } else if (!result?.canceled) {
        toast.error(result?.error || "Không thể xuất hàng loạt file PDF.");
      }
    } catch (error) {
      toast.error(error?.message || "Không thể xuất hàng loạt file PDF.");
    } finally {
      stopProgress?.();
      setClubBatchExport({ type: "", current: 0, total: 0 });
    }
  };

  // ----- FEES EXPORT -----
  const handleExportFeesExcel = () => {
    const summary = getClubFeeSummary();
    const data = summary.map((d, i) => ({
      STT: i + 1,
      "CLB/Đơn vị": d.club,
      "Số lượt nội dung cá nhân": d.individualCount,
      "Thành tiền (Cá nhân)": d.individualFeeTotal,
      "Số Đội tham gia": d.teamEntries,
      "Thành tiền (Đồng đội)": d.teamFeeTotal,
      "Nội dung thi thêm": d.extraEventsForSurcharge,
      "Thành tiền (Phụ thu)": d.surchargeTotal,
      "Tổng lệ phí": d.totalFee,
      "Tình trạng": feePayments[d.club] ? "Đã đóng" : "Chưa đóng",
    }));

    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Thong Ke Le Phi");
    XLSX.writeFile(wb, `LePhi_${tournament.name.replace(/\s+/g, "_")}.xlsx`);
    toast.success("Đã xuất file Excel Thống kê Lệ phí");
  };

  const handleExportFeesPDF = () => {
    const summary = getClubFeeSummary();
    const totalInd = summary.reduce((s, d) => s + d.individualFeeTotal, 0);
    const totalTeam = summary.reduce((s, d) => s + d.teamFeeTotal, 0);
    const totalSur = summary.reduce((s, d) => s + d.surchargeTotal, 0);
    const totalAll = summary.reduce((s, d) => s + d.totalFee, 0);

    const sponsorLogos = tournament.sponsorLogos || {};

    // Logos HTML using the same method
    const logoUrl = getAppBaseUrl() + "icon.png";
    const appLogoHTML = `<img src="${logoUrl}" class="app-icon" alt="App Logo" />`;
    const getSystemLogoHTML = () => {
      const savedLogosList = getTournamentLogos(sponsorLogos);
      if (savedLogosList.length > 0) {
        return `<div class="sponsor-logos">${savedLogosList.map(logo => `<img src="${logo}" class="system-logo" alt="System Logo" />`).join("")}</div>`;
      }
      return "";
    };
    const getSponsorLogosHTML = () => {
      const sponsors = tournament.sponsorLogos?.sponsors || [];
      if (sponsors.length === 0) return "";
      return sponsors
        .map(
          (logo) =>
            `<img src="${logo}" class="sponsor-logo" alt="Sponsor Logo" />`
        )
        .join("");
    };

    const logoHeaderHTML = `
      <div class="logo-header">
        <div class="header-left">${getSystemLogoHTML()}</div>
        <div class="header-center">${appLogoHTML}</div>
        <div class="header-right"><div class="sponsor-logos">${getSponsorLogosHTML()}</div></div>
      </div>
    `;

    let htmlContent = `
      ${logoHeaderHTML}
      <h1 style="text-align:center;text-transform:uppercase;font-size:24px;margin-bottom:5px;">BẢNG KÊ LỆ PHÍ THAM GIA ĐOÀN</h1>
      <h2 style="text-align:center;font-size:16px;color:#000;margin-bottom:20px;font-weight:bold;font-style:italic;">${tournament.name}</h2>
    `;

    htmlContent += `
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        <thead>
          <tr>
            <th style="border:1px solid #000;padding:6px;width:40px;">STT</th>
            <th style="border:1px solid #000;padding:6px;text-align:left;">Đơn vị/CLB</th>
            <th style="border:1px solid #000;padding:6px;text-align:right;">Tổng lệ phí (VNĐ)</th>
            <th style="border:1px solid #000;padding:6px;text-align:center;">Tình trạng</th>
          </tr>
        </thead>
        <tbody>
          ${summary
            .map(
              (d, i) => `
            <tr style="page-break-inside:avoid;">
              <td style="border:1px solid #000;padding:6px;text-align:center;">${
                i + 1
              }</td>
              <td style="border:1px solid #000;padding:6px;font-weight:bold;">${
                d.club
              }</td>
              <td style="border:1px solid #000;padding:6px;text-align:right;">${formatCurrency(
                d.totalFee
              )}</td>
              <td style="border:1px solid #000;padding:6px;text-align:center;color:${
                feePayments[d.club] ? "#059669" : "#dc2626"
              }">
                 ${feePayments[d.club] ? "Đã đóng" : "Chưa đóng"}
              </td>
            </tr>
          `
            )
            .join("")}
        </tbody>
        <tfoot>
          <tr style="font-weight:bold;background:#f8fafc;">
            <td colspan="2" style="border:1px solid #000;padding:6px;text-align:center;">TỔNG CỘNG</td>
            <td style="border:1px solid #000;padding:6px;text-align:right;">${formatCurrency(
              totalAll
            )}</td>
            <td style="border:1px solid #000;padding:6px;"></td>
          </tr>
        </tfoot>
      </table>
    `;

    const styleStr = `
      @page { size: portrait; margin: 10mm; }
      body { font-family: 'Times New Roman', Times, serif; color: #000; }
      .logo-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; }
      .header-left, .header-center, .header-right { flex: 1; display: flex; align-items: center; }
      .header-left { justify-content: flex-start; }
      .header-center { justify-content: center; }
      .header-right { justify-content: flex-end; }
      .system-logo { height: 55px; max-width: 160px; object-fit: contain; }
      .app-icon { height: 60px; width: 60px; object-fit: contain; }      .sponsor-logos { display: flex; align-items: center; gap: 10px; justify-content: flex-end;}
      .sponsor-logo { height: 45px; max-width: 120px; object-fit: contain; }
      .signature-section { margin-top: 40px; display: flex; flex-direction: column; align-items: flex-end; padding-right: 40px; }
      .signature-label { font-size: 14px; font-weight: bold; margin-bottom: 5px; text-align: center; width: 150px; }
      .signature-img { height: 70px; max-width: 180px; object-fit: contain; }
    `;

    printIframeWithLoading(
      `<!DOCTYPE html><html><head><style>${styleStr}</style></head><body>${htmlContent}
      ${(() => {
        const sigs = getTournamentSignatures(sponsorLogos);
        if (sigs.length > 0) {
          return `
            <div class="signature-section">
              <div class="signature-label" style="width: auto; min-width: 150px; text-align: center;">BAN TỔ CHỨC</div>
              <div style="display: flex; gap: 10px; justify-content: flex-end;">
                ${sigs.map(sig => `<img src="${sig}" class="signature-img" style="margin-top: 5px;" />`).join("")}
              </div>
            </div>
          `;
        }
        return "";
      })()}
      </body></html>`
    );
  };

  // Export delegation stats to PDF (print via iframe)
  const handleExportDelegationPDF = () => {
    const delegations = getClubDelegationSummary();

    // Logos
    const appIconUrl = `${getAppBaseUrl()}icon.png`;
    const sponsorLogos = tournament.sponsorLogos || {};
    const tournamentLogosList = getTournamentLogos(sponsorLogos);
    const sponsors = sponsorLogos.sponsors || [];
    let logoHeaderHTML = `
      <div class="logo-header">
        <div class="header-left">
          ${tournamentLogosList.length > 0 ? `<div class="sponsor-logos">${tournamentLogosList.map(logo => `<img src="${logo}" class="system-logo" />`).join("")}</div>` : ""}
        </div>
        <div class="header-center"><img src="${appIconUrl}" class="app-icon" /></div>
        <div class="header-right">
          ${sponsors.length > 0 ? `<div class="sponsor-logos">${sponsors.map(l => `<img src="${l}" class="sponsor-logo" />`).join("")}</div>` : ""}
        </div>
      </div>
    `;


    const totalTD = delegations.reduce((s, d) => s + d.teamLeaderCount, 0);
    const totalHLV = delegations.reduce((s, d) => s + d.coachCount, 0);
    const totalCB = totalTD + totalHLV;
    const totalMale = delegations.reduce((s, d) => s + d.maleCount, 0);
    const totalFemale = delegations.reduce((s, d) => s + d.femaleCount, 0);
    const totalVDV = totalMale + totalFemale;
    const totalAll = totalCB + totalVDV;

    const htmlContent = `
      ${logoHeaderHTML}
      <h1>THỐNG KÊ</h1>
      <h2>${tournament.name}</h2>
      <table>
        <thead>
          <tr>
            <th rowspan="2" style="text-align:center;width:35px">TT</th>
            <th rowspan="2">ĐƠN VỊ</th>
            <th colspan="3" style="text-align:center">CÁN BỘ</th>
            <th colspan="3" style="text-align:center">VĐV</th>
            <th rowspan="2" style="text-align:center;width:75px">TỔNG CỘNG</th>
          </tr>
          <tr>
            <th style="text-align:center;width:40px">TĐ</th>
            <th style="text-align:center;width:40px">HLV</th>
            <th style="text-align:center;width:45px">Cộng</th>
            <th style="text-align:center;width:40px">Nam</th>
            <th style="text-align:center;width:40px">Nữ</th>
            <th style="text-align:center;width:45px">Cộng</th>
          </tr>
        </thead>
        <tbody>
          ${delegations
            .map(
              (d, i) => `
            <tr>
              <td style="text-align:center">${i + 1}</td>
              <td>${d.club}</td>
              <td style="text-align:center">${d.teamLeaderCount}</td>
              <td style="text-align:center">${d.coachCount}</td>
              <td style="text-align:center;font-weight:bold">${d.teamLeaderCount + d.coachCount}</td>
              <td style="text-align:center">${d.maleCount}</td>
              <td style="text-align:center">${d.femaleCount}</td>
              <td style="text-align:center;font-weight:bold">${d.maleCount + d.femaleCount}</td>
              <td style="text-align:center;font-weight:bold">${d.teamLeaderCount + d.coachCount + d.maleCount + d.femaleCount}</td>
            </tr>
          `
            )
            .join("")}
        </tbody>
        <tfoot>
          <tr>
            <td colspan="2" style="font-weight:bold;text-align:center">TỔNG CỘNG</td>
            <td style="text-align:center;font-weight:bold">${totalTD}</td>
            <td style="text-align:center;font-weight:bold">${totalHLV}</td>
            <td style="text-align:center;font-weight:bold">${totalCB}</td>
            <td style="text-align:center;font-weight:bold">${totalMale}</td>
            <td style="text-align:center;font-weight:bold">${totalFemale}</td>
            <td style="text-align:center;font-weight:bold">${totalVDV}</td>
            <td style="text-align:center;font-weight:bold">${totalAll}</td>
          </tr>
        </tfoot>
      </table>
    `;
    printIframeWithLoading(`<!DOCTYPE html><html><head>
      <meta charset="utf-8"/>
      <title>Thống kê - ${tournament.name}</title>
      <style>
        @page { size: portrait; margin: 10mm; }
        body { font-family: 'Times New Roman', Times, serif; color: #000; padding: 20px; }
        h1 { text-align: center; font-size: 24px; font-weight: bold; margin-bottom: 4px; text-transform: uppercase; }
        h2 { text-align: center; font-size: 16px; font-weight: bold; font-style: italic; color: #000; margin-bottom: 20px; }
        table { width: 100%; border-collapse: collapse; font-size: 14px; }
        th { color: #000; padding: 8px 6px; text-align: left; font-size: 13px; font-weight: bold; border: 1px solid #000; }
        td { padding: 7px 6px; border: 1px solid #000; }
        tfoot td { border: 1px solid #000; font-weight: bold; }
        .logo-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; }
        .header-left, .header-center, .header-right { flex: 1; display: flex; align-items: center; }
        .header-left { justify-content: flex-start; }
        .header-center { justify-content: center; }
        .header-right { justify-content: flex-end; }
        .system-logo { height: 55px; max-width: 160px; object-fit: contain; }
        .app-icon { height: 60px; width: 60px; object-fit: contain; }
        .sponsor-logos { display: flex; align-items: center; gap: 10px; }
        .sponsor-logo { height: 45px; max-width: 120px; object-fit: contain; }
        .signature-section { margin-top: 40px; display: flex; flex-direction: column; align-items: flex-end; padding-right: 40px; }
        .signature-label { font-size: 14px; font-weight: bold; margin-bottom: 5px; text-align: center; width: 150px; }
        .signature-img { height: 70px; max-width: 180px; object-fit: contain; }
      </style>
    </head><body>
      ${htmlContent}
      ${sponsorLogos.signature ? `
        <div class="signature-section">
          <div class="signature-label">BAN TỔ CHỨC</div>
          <img src="${sponsorLogos.signature}" class="signature-img" />
        </div>
      ` : ""}
    </body></html>`);

  };
  return (
    <div className="page statistics-page">
      {/* PDF Loading Overlay */}
      {isPdfLoading && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 9999,
            background: "rgba(15,23,42,0.65)",
            backdropFilter: "blur(3px)",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: "20px",
          }}
        >
          <div
            style={{
              background: "#fff",
              borderRadius: "16px",
              padding: "36px 48px",
              boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "16px",
              minWidth: "280px",
            }}
          >
            {/* Spinner */}
            <div
              style={{
                width: "52px",
                height: "52px",
                border: "5px solid #e2e8f0",
                borderTopColor: "#3b82f6",
                borderRadius: "50%",
                animation: "pdf-spin 0.8s linear infinite",
              }}
            />
            <div style={{ textAlign: "center" }}>
              <div
                style={{
                  fontSize: "17px",
                  fontWeight: 700,
                  color: "#0f172a",
                  marginBottom: "6px",
                }}
              >
                📄 Đang chuẩn bị file PDF...
              </div>
              <div style={{ fontSize: "13px", color: "#64748b" }}>
                Vui lòng chờ, đừng đóng cửa sổ
              </div>
            </div>
          </div>
          <style>{`@keyframes pdf-spin { to { transform: rotate(360deg); } }`}</style>
        </div>
      )}

      <div className="container">
        <nav className="breadcrumb">
          <Link to={`/tournament/${tournament.id}`} className="back-link">
            ← Quay lại
          </Link>
          <span className="breadcrumb-separator">|</span>
          <Link to="/admin">Quản lý giải đấu</Link>
          <span>/</span>
          <Link to={`/tournament/${tournament.id}`}>{tournament.name}</Link>
          <span>/</span>
          <span>Thống kê</span>
        </nav>

        <header className="page-header">
          <div>
            <h1 className="page-title">
              <img src={appIcon} alt="" className="page-title-logo" />
              Thống kê & Bảng tổng sắp
            </h1>
            <p className="page-subtitle">{tournament.name}</p>
          </div>
        </header>

        {/* Tab navigation */}
        <div className="stats-tabs">
          <button
            className={`stats-tab ${activeTab === "overview" ? "active" : ""}`}
            onClick={() => setActiveTab("overview")}
          >
            📋 Tổng quan
          </button>
          <button
            className={`stats-tab ${
              activeTab === "delegation" ? "active" : ""
            }`}
            onClick={() => setActiveTab("delegation")}
          >
            🏢 Thống kê đoàn
          </button>
          <button
            className={`stats-tab ${
              activeTab === "club-progress" ? "active" : ""
            }`}
            onClick={() => setActiveTab("club-progress")}
          >
            ⚡ Tiến độ CLB/đội
          </button>
          <button
            className={`stats-tab ${activeTab === "athlete-check" ? "active" : ""}`}
            onClick={() => setActiveTab("athlete-check")}
          >
            🪪 Kiểm tra VĐV
          </button>
          <button
            className={`stats-tab ${activeTab === "results" ? "active" : ""}`}
            onClick={() => setActiveTab("results")}
          >
            🏆 Kết quả thi đấu
          </button>
          <button
            className={`stats-tab ${activeTab === "medals" ? "active" : ""}`}
            onClick={() => setActiveTab("medals")}
          >
            🥇 Bảng tổng sắp huy chương
          </button>
          <button
            className={`stats-tab ${activeTab === "fees" ? "active" : ""}`}
            onClick={() => setActiveTab("fees")}
          >
            💰 Thống kê lệ phí
          </button>
        </div>

        {/* ===== TAB: ATHLETE CHECK ===== */}
        {activeTab === "athlete-check" && (
          <div className="stats-content">
            <AthleteCheckPanel tournament={tournament} dispatch={dispatch} toast={toast} />
          </div>
        )}

        {/* ===== TAB: CLUB COMPETITION PROGRESS ===== */}
        {activeTab === "club-progress" && (
          <div className="stats-content">
            <div className="section-card">
              <h3 style={{ margin: "0 0 6px" }}>⚡ Tiến độ thi đấu theo CLB/đội</h3>
              <p style={{ color: "#64748b", fontSize: "13px", margin: "0 0 12px" }}>
                Mỗi nội dung có VĐV/đội của CLB được tính một lần. Khi chọn ngày hoặc buổi, bảng chỉ tính nội dung đã xếp trong phạm vi đó.
              </p>
              <div className="filter-bar club-progress-filter-bar" aria-label="Lọc tiến độ CLB và đội">
                <div className="filter-group">
                  <label htmlFor="club-progress-date">Ngày thi</label>
                  <select
                    id="club-progress-date"
                    className="filter-select"
                    value={clubProgressDate}
                    onChange={(event) => {
                      setClubProgressDate(event.target.value);
                      setClubProgressSession("all");
                      setClubProgressCategory("all");
                    }}
                  >
                    <option value="all">Tất cả ngày</option>
                    {clubProgressDates.map((date) => <option key={date} value={date}>{String(date).split("-").reverse().join("/")}</option>)}
                  </select>
                </div>
                <div className="filter-group">
                  <label htmlFor="club-progress-session">Buổi thi</label>
                  <select
                    id="club-progress-session"
                    className="filter-select"
                    value={clubProgressSession}
                    onChange={(event) => {
                      setClubProgressSession(event.target.value);
                      setClubProgressCategory("all");
                    }}
                  >
                    <option value="all">Tất cả buổi</option>
                    {clubProgressSessions.map((session) => <option key={session} value={session}>{getProgressSessionLabel(session)}</option>)}
                  </select>
                </div>
                <div className="filter-group club-progress-category-filter">
                  <label htmlFor="club-progress-category">Nội dung chưa đánh</label>
                  <select
                    id="club-progress-category"
                    className="filter-select"
                    value={clubProgressCategory}
                    onChange={(event) => setClubProgressCategory(event.target.value)}
                  >
                    <option value="all">Tất cả nội dung còn thi</option>
                    {clubProgressPendingCategories.map((category) => <option key={category.id} value={category.id}>{category.name || "Nội dung chưa đặt tên"}</option>)}
                  </select>
                </div>
              </div>
              {clubCompetitionProgress.length > 0 && (
                <div className="club-progress-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setExpandedClubProgress(
                      allClubProgressExpanded ? new Set() : new Set(clubCompetitionProgress.map((item) => item.club)),
                    )}
                  >
                    {allClubProgressExpanded ? "Thu gọn tất cả" : "Mở tất cả"}
                  </button>
                </div>
              )}
              <div className="table-responsive">
                <table className="stats-table">
                  <thead>
                    <tr>
                      <th style={{ width: "42px", textAlign: "center" }}>TT</th>
                      <th>Đơn vị / CLB</th>
                      <th style={{ width: "100px", textAlign: "center" }}>Tham gia</th>
                      <th style={{ width: "100px", textAlign: "center" }}>Đã xong</th>
                      <th style={{ width: "100px", textAlign: "center" }}>Còn thi</th>
                      <th>Nội dung chưa đánh</th>
                    </tr>
                  </thead>
                  {clubCompetitionProgress.map((item, index) => {
                    const expanded = expandedClubProgress.has(item.club);
                    return (
                      <tbody key={item.club} className="club-progress-group">
                        <tr>
                          <td style={{ textAlign: "center" }}>{index + 1}</td>
                          <td style={{ fontWeight: 600 }}>{item.club}</td>
                          <td style={{ textAlign: "center" }}>{item.total}</td>
                          <td style={{ textAlign: "center", color: "#15803d", fontWeight: 700 }}>{item.completed}</td>
                          <td style={{ textAlign: "center", color: item.pending ? "#dc2626" : "#15803d", fontWeight: 800 }}>
                            {item.pending}
                          </td>
                          <td>
                            {item.pending > 0 ? (
                              <button
                                type="button"
                                className="club-progress-toggle"
                                aria-expanded={expanded}
                                onClick={() => setExpandedClubProgress((current) => {
                                  const next = new Set(current);
                                  if (next.has(item.club)) next.delete(item.club);
                                  else next.add(item.club);
                                  return next;
                                })}
                              >
                                {expanded ? "Thu gọn" : `Mở ${item.pending} nội dung`}
                              </button>
                            ) : "Đã hoàn tất"}
                          </td>
                        </tr>
                        {expanded && item.pendingNames.map((name, pendingIndex) => (
                          <tr key={`${item.club}-${name}`} className="club-progress-detail-row">
                            <td style={{ textAlign: "center" }}>{pendingIndex + 1}</td>
                            <td colSpan={5}>{name}</td>
                          </tr>
                        ))}
                      </tbody>
                    );
                  })}
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ===== TAB: OVERVIEW ===== */}
        {activeTab === "overview" && (
          <div className="stats-content">
            <div className="results-actions" style={{ marginBottom: "16px", justifyContent: "flex-end" }}>
              <button
                className="btn btn-primary"
                onClick={handleExportTournamentSummaryReport}
              >
                📊 Báo cáo tổng hợp (PDF)
              </button>
            </div>
            <div className="overview-grid">
              <div className="overview-card">
                <div className="overview-card-icon">📋</div>
                <div className="overview-card-value">
                  {tournament.categories.length}
                </div>
                <div className="overview-card-label">Hạng mục thi đấu</div>
              </div>
              <div className="overview-card">
                <div className="overview-card-icon">👥</div>
                <div className="overview-card-value">
                  {getAllAthletes().length}
                </div>
                <div className="overview-card-label">Tổng VĐV (Lượt)</div>
              </div>
              <div className="overview-card">
                <div className="overview-card-icon">👤</div>
                <div className="overview-card-value">
                  {getUniqueAthletesCount()}
                </div>
                <div className="overview-card-label">VĐV Thực Tế (Unique)</div>
              </div>
              <div className="overview-card">
                <div className="overview-card-icon">🏢</div>
                <div className="overview-card-value">{clubs.length}</div>
                <div className="overview-card-label">Câu lạc bộ</div>
              </div>
              <div className="overview-card male">
                <div className="overview-card-icon">♂️</div>
                <div className="overview-card-value">
                  {getGenderCount("male")}
                </div>
                <div className="overview-card-label">Lượt VĐV Nam</div>
              </div>
              <div className="overview-card female">
                <div className="overview-card-icon">♀️</div>
                <div className="overview-card-value">
                  {getGenderCount("female")}
                </div>
                <div className="overview-card-label">Lượt VĐV Nữ</div>
              </div>
              <div className="overview-card">
                <div className="overview-card-icon">✅</div>
                <div className="overview-card-value">
                  {categoriesWithResults.length}
                </div>
                <div className="overview-card-label">Đã có kết quả</div>
              </div>
            </div>

            {clubs.length > 0 && (
              <div className="section-card">
                <h3>🏢 Danh sách CLB ({clubs.length})</h3>
                <div className="club-list">
                  {clubs.map((club) => {
                    const athletesInClub = getAllAthletes().filter(
                      (a) => a.club?.trim() === club
                    );
                    const uniqueAthletes = new Set();
                    const uniqueMale = new Set();
                    const uniqueFemale = new Set();

                    athletesInClub.forEach((a) => {
                      const key = getAthleteIdentityKey(a);
                      uniqueAthletes.add(key);
                      if (a.gender === "male") uniqueMale.add(key);
                      if (a.gender === "female") uniqueFemale.add(key);
                    });

                    return (
                      <div key={club} className="club-item">
                        <span className="club-name">{club}</span>
                        <div
                          className="club-stats"
                          title={`Lượt: ${athletesInClub.length} | Nam: ${
                            athletesInClub.filter((a) => a.gender === "male")
                              .length
                          } | Nữ: ${
                            athletesInClub.filter((a) => a.gender === "female")
                              .length
                          }`}
                        >
                          <span className="club-stat">
                            {uniqueAthletes.size} VĐV
                          </span>
                          <span className="club-stat male">
                            ♂ {uniqueMale.size}
                          </span>
                          <span className="club-stat female">
                            ♀ {uniqueFemale.size}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="section-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '16px' }}>
                <h3 style={{ margin: 0 }}>🏅 Dự tính huy chương</h3>
                {(teamCategoryAvailability.kata || teamCategoryAvailability.kumite) && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '15px', fontSize: '13px', color: '#475569', background: '#f1f5f9', padding: '6px 12px', borderRadius: '8px' }}>
                    {teamCategoryAvailability.kata && (
                      <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                        Số VĐV Kata ĐĐ/đội:
                        <input
                          type="number"
                          min="1"
                          value={tournament.teamMedalsSettings?.kata || 3}
                          onChange={(e) => {
                            dispatch({
                              type: ACTIONS.UPDATE_TOURNAMENT,
                              payload: {
                                id: tournament.id,
                                teamMedalsSettings: {
                                  ...(tournament.teamMedalsSettings || {}),
                                  kata: parseInt(e.target.value) || 3
                                }
                              }
                            });
                          }}
                          style={{ width: '45px', padding: '2px 4px', borderRadius: '4px', border: '1px solid #cbd5e1', textAlign: 'center' }}
                        />
                      </label>
                    )}
                    {teamCategoryAvailability.kumite && (
                    <>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                        Số VĐV Kumite Nam/đội:
                        <input
                          type="number"
                          min="1"
                          value={tournament.teamMedalsSettings?.kumiteMale ?? tournament.teamMedalsSettings?.kumite ?? 3}
                          onChange={(e) => {
                            dispatch({
                              type: ACTIONS.UPDATE_TOURNAMENT,
                              payload: {
                                id: tournament.id,
                                teamMedalsSettings: {
                                  ...(tournament.teamMedalsSettings || {}),
                                  kumiteMale: parseInt(e.target.value) || 3
                                }
                              }
                            });
                          }}
                          style={{ width: '45px', padding: '2px 4px', borderRadius: '4px', border: '1px solid #cbd5e1', textAlign: 'center' }}
                        />
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                        Số VĐV Kumite Nữ/đội:
                        <input
                          type="number"
                          min="1"
                          value={tournament.teamMedalsSettings?.kumiteFemale ?? tournament.teamMedalsSettings?.kumite ?? 3}
                          onChange={(e) => {
                            dispatch({
                              type: ACTIONS.UPDATE_TOURNAMENT,
                              payload: {
                                id: tournament.id,
                                teamMedalsSettings: {
                                  ...(tournament.teamMedalsSettings || {}),
                                  kumiteFemale: parseInt(e.target.value) || 3
                                }
                              }
                            });
                          }}
                          style={{ width: '45px', padding: '2px 4px', borderRadius: '4px', border: '1px solid #cbd5e1', textAlign: 'center' }}
                        />
                      </label>
                    </>
                  )}
                  </div>
                )}
              </div>
              <div className="medal-items">
                <div className="medal-item gold">
                  <span className="medal-icon">🥇</span>
                  <span className="medal-count">{medals.gold}</span>
                  <span className="medal-label">HCV</span>
                </div>
                <div className="medal-item silver">
                  <span className="medal-icon">🥈</span>
                  <span className="medal-count">{medals.silver}</span>
                  <span className="medal-label">HCB</span>
                </div>
                <div className="medal-item bronze">
                  <span className="medal-icon">🥉</span>
                  <span className="medal-count">{medals.bronze}</span>
                  <span className="medal-label">HCĐ</span>
                </div>
                <div className="medal-item total">
                  <span className="medal-icon">🏆</span>
                  <span className="medal-count">{medals.total}</span>
                  <span className="medal-label">Tổng</span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ===== TAB: DELEGATION STATISTICS ===== */}
        {activeTab === "delegation" && (
          <div className="stats-content">
            <div className="results-actions" style={{ marginBottom: "16px" }}>
              <button
                className="btn btn-secondary"
                onClick={handleExportDelegation}
              >
                📤 Xuất Excel
              </button>
              <button
                className="btn btn-primary"
                onClick={handleExportDelegationPDF}
              >
                📄 Xuất PDF
              </button>
            </div>

            {/* Official Statistics Table */}
            <div className="section-card">
              <h3
                style={{
                  textAlign: "center",
                  fontSize: "18px",
                  fontWeight: 800,
                  textTransform: "uppercase",
                  marginBottom: "2px",
                }}
              >
                THỐNG KÊ
              </h3>
              <p
                style={{
                  textAlign: "center",
                  fontSize: "14px",
                  fontWeight: 600,
                  fontStyle: "italic",
                  color: "#334155",
                  marginBottom: "16px",
                }}
              >
                {tournament.name}
              </p>
              <div className="table-responsive">
                <table className="stats-table delegation-table">
                  <thead>
                    <tr>
                      <th
                        rowSpan={2}
                        style={{
                          textAlign: "center",
                          verticalAlign: "middle",
                          width: "40px",
                        }}
                      >
                        TT
                      </th>
                      <th rowSpan={2} style={{ verticalAlign: "middle" }}>
                        ĐƠN VỊ
                      </th>
                      <th
                        colSpan={3}
                        style={{
                          textAlign: "center",
                          background: "#f59e0b",
                          color: "#000",
                          borderBottom: "1px solid #d97706",
                        }}
                      >
                        CÁN BỘ
                      </th>
                      <th
                        colSpan={3}
                        style={{
                          textAlign: "center",
                          background: "#22c55e",
                          color: "#fff",
                          borderBottom: "1px solid #16a34a",
                        }}
                      >
                        VĐV
                      </th>
                      <th
                        rowSpan={2}
                        style={{
                          textAlign: "center",
                          verticalAlign: "middle",
                          background: "#1e3a5f",
                          color: "#fff",
                          width: "80px",
                        }}
                      >
                        TỔNG CỘNG
                      </th>
                    </tr>
                    <tr>
                      <th
                        style={{
                          textAlign: "center",
                          background: "#fbbf24",
                          color: "#000",
                          width: "50px",
                        }}
                      >
                        TĐ
                      </th>
                      <th
                        style={{
                          textAlign: "center",
                          background: "#fbbf24",
                          color: "#000",
                          width: "50px",
                        }}
                      >
                        HLV
                      </th>
                      <th
                        style={{
                          textAlign: "center",
                          background: "#d97706",
                          color: "#fff",
                          fontWeight: 700,
                          width: "55px",
                        }}
                      >
                        Cộng
                      </th>
                      <th
                        style={{
                          textAlign: "center",
                          background: "#4ade80",
                          color: "#000",
                          width: "50px",
                        }}
                      >
                        Nam
                      </th>
                      <th
                        style={{
                          textAlign: "center",
                          background: "#4ade80",
                          color: "#000",
                          width: "50px",
                        }}
                      >
                        Nữ
                      </th>
                      <th
                        style={{
                          textAlign: "center",
                          background: "#16a34a",
                          color: "#fff",
                          fontWeight: 700,
                          width: "55px",
                        }}
                      >
                        Cộng
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {getClubDelegationSummary().map((d, i) => {
                      const cbTotal = d.teamLeaderCount + d.coachCount;
                      const vdvTotal = d.maleCount + d.femaleCount;
                      const grandTotal = cbTotal + vdvTotal;
                      return (
                        <tr key={d.club}>
                          <td style={{ textAlign: "center" }}>{i + 1}</td>
                          <td style={{ fontWeight: 500 }}>{d.club}</td>
                          <td style={{ textAlign: "center" }}>
                            {d.teamLeaderCount}
                          </td>
                          <td style={{ textAlign: "center" }}>{d.coachCount}</td>
                          <td
                            style={{
                              textAlign: "center",
                              fontWeight: 700,
                              background: "#fef3c7",
                              color: "#92400e",
                            }}
                          >
                            {cbTotal}
                          </td>
                          <td style={{ textAlign: "center", fontWeight: 600 }}>
                            {d.maleCount}
                          </td>
                          <td style={{ textAlign: "center", fontWeight: 600 }}>
                            {d.femaleCount}
                          </td>
                          <td
                            style={{
                              textAlign: "center",
                              fontWeight: 700,
                              background: "#dcfce7",
                              color: "#15803d",
                            }}
                          >
                            {vdvTotal}
                          </td>
                          <td
                            style={{
                              textAlign: "center",
                              fontWeight: 800,
                              background: "#e0f2fe",
                              color: "#0369a1",
                            }}
                          >
                            {grandTotal}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    {(() => {
                      const list = getClubDelegationSummary();
                      const sumTD = list.reduce(
                        (s, d) => s + d.teamLeaderCount,
                        0
                      );
                      const sumHLV = list.reduce(
                        (s, d) => s + d.coachCount,
                        0
                      );
                      const sumCB = sumTD + sumHLV;
                      const sumMale = list.reduce(
                        (s, d) => s + d.maleCount,
                        0
                      );
                      const sumFemale = list.reduce(
                        (s, d) => s + d.femaleCount,
                        0
                      );
                      const sumVDV = sumMale + sumFemale;
                      const sumAll = sumCB + sumVDV;
                      return (
                        <tr style={{ fontWeight: 700, background: "#fef9c3" }}>
                          <td
                            colSpan={2}
                            style={{ textAlign: "center", fontWeight: 800 }}
                          >
                            TỔNG CỘNG
                          </td>
                          <td style={{ textAlign: "center" }}>{sumTD}</td>
                          <td style={{ textAlign: "center" }}>{sumHLV}</td>
                          <td
                            style={{
                              textAlign: "center",
                              background: "#fde68a",
                              fontWeight: 800,
                            }}
                          >
                            {sumCB}
                          </td>
                          <td style={{ textAlign: "center" }}>{sumMale}</td>
                          <td style={{ textAlign: "center" }}>{sumFemale}</td>
                          <td
                            style={{
                              textAlign: "center",
                              background: "#bbf7d0",
                              fontWeight: 800,
                            }}
                          >
                            {sumVDV}
                          </td>
                          <td
                            style={{
                              textAlign: "center",
                              background: "#bae6fd",
                              fontWeight: 800,
                            }}
                          >
                            {sumAll}
                          </td>
                        </tr>
                      );
                    })()}
                  </tfoot>
                </table>
              </div>
            </div>

            {/* Detailed Club Registration Info (editable) */}
            <div className="section-card" style={{ marginTop: "20px" }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "10px",
                  marginBottom: "8px",
                }}
              >
                <h3 style={{ margin: 0 }}>
                  📝 Chi tiết thông tin đoàn ({clubs.length} CLB)
                </h3>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                  <button
                    className="btn btn-sm btn-secondary"
                    onClick={handleExportClubDetailsExcel}
                  >
                    📤 Xuất Excel
                  </button>
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={handleExportClubDetailsPDF}
                  >
                    📄 Xuất PDF
                  </button>
                </div>
              </div>
              <p
                style={{
                  color: "#64748b",
                  fontSize: "13px",
                  marginBottom: "12px",
                }}
              >
                Nhấn "✏️" để chỉnh sửa tên Trưởng đoàn & HLV cho từng CLB.
              </p>
              <div className="table-responsive">
                <table className="stats-table">
                  <thead>
                    <tr>
                      <th style={{ width: "40px" }}>STT</th>
                      <th>CLB/Đơn vị</th>
                      <th>Trưởng đoàn</th>
                      <th>HLV</th>
                      <th style={{ textAlign: "center" }}>VĐV Nam</th>
                      <th style={{ textAlign: "center" }}>VĐV Nữ</th>
                      <th style={{ textAlign: "center" }}>Tổng VĐV</th>
                      <th style={{ textAlign: "center", width: "120px" }}>Thời gian nộp</th>
                      <th style={{ width: "60px" }}></th>
                    </tr>
                  </thead>
                  <tbody>
                    {getClubDelegationSummary().map((d, i) => (
                      <tr key={d.club}>
                        <td style={{ textAlign: "center" }}>{i + 1}</td>
                        <td style={{ fontWeight: 600 }}>{d.club}</td>
                        <td>
                          {editingClubReg === d.club ? (
                            <input
                              type="text"
                              value={clubRegForm.teamLeader}
                              onChange={(e) =>
                                setClubRegForm({
                                  ...clubRegForm,
                                  teamLeader: e.target.value,
                                })
                              }
                              placeholder="Tên trưởng đoàn"
                              style={{
                                width: "100%",
                                fontSize: "13px",
                                padding: "4px 6px",
                              }}
                            />
                          ) : (
                            d.teamLeader || (
                              <span
                                style={{
                                  color: "#94a3b8",
                                  fontStyle: "italic",
                                }}
                              >
                                Chưa có
                              </span>
                            )
                          )}
                        </td>
                        <td>
                          {editingClubReg === d.club ? (
                            <div
                              style={{
                                display: "flex",
                                flexDirection: "column",
                                gap: "4px",
                              }}
                            >
                              {clubRegForm.coaches.map((c, ci) => (
                                <div
                                  key={ci}
                                  style={{ display: "flex", gap: "4px" }}
                                >
                                  <input
                                    type="text"
                                    value={c}
                                    onChange={(e) => {
                                      const updated = [...clubRegForm.coaches];
                                      updated[ci] = e.target.value;
                                      setClubRegForm({
                                        ...clubRegForm,
                                        coaches: updated,
                                      });
                                    }}
                                    placeholder={`HLV ${ci + 1}`}
                                    style={{
                                      flex: 1,
                                      fontSize: "13px",
                                      padding: "4px 6px",
                                    }}
                                  />
                                  {clubRegForm.coaches.length > 1 && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const updated =
                                          clubRegForm.coaches.filter(
                                            (_, j) => j !== ci
                                          );
                                        setClubRegForm({
                                          ...clubRegForm,
                                          coaches: updated,
                                        });
                                      }}
                                      style={{
                                        border: "none",
                                        background: "none",
                                        cursor: "pointer",
                                        color: "#ef4444",
                                        fontSize: "14px",
                                      }}
                                    >
                                      ✕
                                    </button>
                                  )}
                                </div>
                              ))}
                              {clubRegForm.coaches.length < 3 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setClubRegForm({
                                      ...clubRegForm,
                                      coaches: [...clubRegForm.coaches, ""],
                                    })
                                  }
                                  style={{
                                    fontSize: "11px",
                                    padding: "2px 6px",
                                    border: "1px dashed #94a3b8",
                                    background: "none",
                                    borderRadius: "4px",
                                    cursor: "pointer",
                                    color: "#64748b",
                                  }}
                                >
                                  + Thêm HLV
                                </button>
                              )}
                            </div>
                          ) : d.coaches.length > 0 ? (
                            d.coaches.join(", ")
                          ) : (
                            <span
                              style={{ color: "#94a3b8", fontStyle: "italic" }}
                            >
                              Chưa có
                            </span>
                          )}
                        </td>
                        <td style={{ textAlign: "center", color: "#3b82f6" }}>
                          {d.maleCount}
                        </td>
                        <td style={{ textAlign: "center", color: "#ec4899" }}>
                          {d.femaleCount}
                        </td>
                        <td style={{ textAlign: "center", fontWeight: 600 }}>
                          {d.athleteCount}
                        </td>
                        <td style={{ textAlign: "center", fontStyle: "italic", fontSize: "11px", color: "#64748b" }}>
                          {d.submittedAt || "—"}
                        </td>
                        <td>
                          {editingClubReg === d.club ? (
                            <div style={{ display: "flex", gap: "4px" }}>
                              <button
                                className="btn btn-sm"
                                style={{
                                  background: "#22c55e",
                                  color: "#fff",
                                  border: "none",
                                  padding: "4px 8px",
                                  fontSize: "12px",
                                  borderRadius: "4px",
                                  cursor: "pointer",
                                }}
                                onClick={handleSaveClubReg}
                                title="Lưu lại"
                              >
                                ✔
                              </button>
                              <button
                                className="btn btn-sm"
                                style={{
                                  background: "#f1f5f9",
                                  color: "#64748b",
                                  border: "1px solid #e2e8f0",
                                  padding: "4px 8px",
                                  fontSize: "12px",
                                  borderRadius: "4px",
                                  cursor: "pointer",
                                }}
                                onClick={() => setEditingClubReg(null)}
                                title="Hủy bỏ"
                              >
                                ✕
                              </button>
                              <button
                                className="btn btn-sm"
                                style={{
                                  background: "#ef4444",
                                  color: "#fff",
                                  border: "none",
                                  padding: "4px 8px",
                                  fontSize: "12px",
                                  borderRadius: "4px",
                                  cursor: "pointer",
                                }}
                                onClick={handleDeleteClubReg}
                                title="Xóa toàn bộ đoàn bộ này"
                              >
                                🗑
                              </button>
                            </div>
                          ) : (
                            <button
                              className="btn btn-sm"
                              style={{
                                background: "#3b82f6",
                                color: "#fff",
                                border: "none",
                                padding: "4px 8px",
                                fontSize: "12px",
                                borderRadius: "4px",
                                cursor: "pointer",
                              }}
                              onClick={() => handleEditClubReg(d.club)}
                              title="Chỉnh sửa Ban huấn luyện"
                            >
                              ✏️
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Athletes by Category */}
            <div className="section-card" style={{ marginTop: "20px" }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  marginBottom: "16px",
                }}
              >
                <h3>
                  📋 Danh sách VĐV theo hạng mục ({visibleDelegationCategories.length}/{delegationCategories.length}
                  )
                </h3>
                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    className="btn btn-sm btn-secondary"
                    onClick={handleExportAthsByCatExcel}
                  >
                    📤 Xuất Excel ({selectedDelegationCategories.size})
                  </button>
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={handleExportAthsByCatPDF}
                  >
                    📄 Xuất PDF ({selectedDelegationCategories.size})
                  </button>
                </div>
              </div>

              <div style={{ marginBottom: "12px", display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                <select
                  aria-label="Lọc điều kiện nội dung"
                  value={delegationEligibilityFilter}
                  onChange={(event) => setDelegationEligibilityFilter(event.target.value)}
                  style={{ padding: "6px 8px", border: "1px solid #cbd5e1", borderRadius: "4px", background: "#fff" }}
                >
                  <option value="all">Tất cả ({delegationCategories.length})</option>
                  <option value="eligible">Đủ điều kiện ({eligibleDelegationCategories.length})</option>
                  <option value="ineligible">Không đủ điều kiện ({ineligibleDelegationCategories.length})</option>
                </select>
              </div>
              <div
                style={{ marginBottom: "12px", display: "flex", gap: "8px" }}
              >
                <button
                  className="btn btn-sm"
                  onClick={() =>
                    setSelectedDelegationCategories(
                      new Set(visibleDelegationCategories.map((c) => c.id))
                    )
                  }
                  style={{ background: "#f1f5f9", border: "1px solid #cbd5e1" }}
                >
                  Chọn tất cả
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => setSelectedDelegationCategories(new Set())}
                  style={{ background: "#f1f5f9", border: "1px solid #cbd5e1" }}
                >
                  Bỏ chọn tất cả
                </button>
              </div>

              {visibleDelegationCategories.map((cat) => {
                const athletes = cat.athletes || [];
                const isEligible = isDelegationCategoryEligible(cat);
                const isSelected = selectedDelegationCategories.has(cat.id);

                return (
                  <div
                    key={cat.id}
                    style={{
                      marginBottom: "16px",
                      opacity: isSelected ? 1 : 0.6,
                      transition: "opacity 0.2s",
                    }}
                  >
                    <h4
                      style={{
                        fontSize: "14px",
                        color: "#1e293b",
                        marginBottom: "8px",
                        padding: "6px 10px",
                        background: isSelected ? "#eff6ff" : "#f8fafc",
                        borderRadius: "6px",
                        borderLeft: `3px solid ${
                          isSelected ? "#3b82f6" : "#cbd5e1"
                        }`,
                        display: "flex",
                        alignItems: "center",
                        cursor: "pointer",
                      }}
                      onClick={() => {
                        const newSet = new Set(selectedDelegationCategories);
                        if (isSelected) newSet.delete(cat.id);
                        else newSet.add(cat.id);
                        setSelectedDelegationCategories(newSet);
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={isSelected}
                        readOnly
                        style={{
                          marginRight: "10px",
                          width: "16px",
                          height: "16px",
                          cursor: "pointer",
                        }}
                      />
                      {cat.name}
                      <span
                        style={{
                          color: "#64748b",
                          fontWeight: 400,
                          marginLeft: "8px",
                        }}
                      >
                        ({athletes.length} VĐV -{" "}
                        {cat.type === "kumite" ? "Kumite" : "Kata"} -{" "}
                        {cat.gender === "male"
                          ? "Nam"
                          : cat.gender === "female"
                          ? "Nữ"
                          : "Hỗn hợp"}
                        )
                      </span>
                      <span
                        style={{
                          marginLeft: "8px",
                          padding: "2px 6px",
                          borderRadius: "999px",
                          fontSize: "11px",
                          fontWeight: 600,
                          color: isEligible ? "#166534" : "#b91c1c",
                          background: isEligible ? "#dcfce7" : "#fee2e2",
                        }}
                      >
                        {isEligible ? "Đủ điều kiện" : "Không đủ điều kiện"}
                      </span>
                    </h4>
                    {isSelected && (
                      <div className="table-responsive">
                        <table
                          className="stats-table"
                          style={{ fontSize: "13px" }}
                        >
                          <thead>
                            <tr>
                              <th style={{ width: "40px" }}>STT</th>
                              <th>Họ tên</th>
                              <th>Giới tính</th>
                              <th>CLB</th>
                              {cat.type === "kumite" && <th>Cân nặng</th>}
                            </tr>
                          </thead>
                          <tbody>
                            {athletes.map((a, idx) => (
                              <tr key={a.id || idx}>
                                <td>{idx + 1}</td>
                                <td style={{ fontWeight: 500 }}>{a.name}</td>
                                <td>{a.gender === "male" ? "Nam" : (a.gender === "female" ? "Nữ" : "—")}</td>
                                <td>{a.club || "-"}</td>
                                {cat.type === "kumite" && (
                                  <td>{a.weight ? `${a.weight}kg` : "-"}</td>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Athletes by Club */}
            <div className="section-card" style={{ marginTop: "20px" }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  marginBottom: "16px",
                }}
              >
                <h3>🏢 Danh sách VĐV theo Đơn vị / CLB ({clubs.length})</h3>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                  <button
                    className="btn btn-sm btn-secondary"
                    onClick={handleExportAthsByClubExcel}
                    disabled={Boolean(clubBatchExport.type)}
                  >
                    📤 Xuất Excel ({selectedDelegationClubs.size})
                  </button>
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={handleExportAthsByClubPDF}
                    disabled={Boolean(clubBatchExport.type)}
                  >
                    📄 Xuất PDF ({selectedDelegationClubs.size})
                  </button>
                  <button
                    className="btn btn-sm btn-secondary"
                    onClick={handleExportAthsByClubSeparateExcel}
                    disabled={Boolean(clubBatchExport.type)}
                    title="Mỗi CLB được lưu thành một file Excel riêng; chỉ chọn thư mục một lần"
                  >
                    {clubBatchExport.type === "excel"
                      ? "⏳ Đang xuất Excel..."
                      : `📚 Excel riêng (${selectedDelegationClubs.size} file)`}
                  </button>
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={handleExportAthsByClubSeparatePDF}
                    disabled={Boolean(clubBatchExport.type)}
                    title="Mỗi CLB được lưu thành một file PDF riêng; chỉ chọn thư mục một lần"
                  >
                    {clubBatchExport.type === "pdf"
                      ? `⏳ PDF ${clubBatchExport.current}/${clubBatchExport.total}`
                      : `📚 PDF riêng (${selectedDelegationClubs.size} file)`}
                  </button>
                </div>
              </div>

              <div style={{ margin: "-8px 0 12px", color: "#64748b", fontSize: "12px" }}>
                “Excel/PDF riêng” sẽ tạo một file cho mỗi CLB đã tích chọn và chỉ hỏi thư mục lưu một lần.
              </div>

              <div
                style={{ marginBottom: "12px", display: "flex", gap: "8px" }}
              >
                <button
                  className="btn btn-sm"
                  onClick={() => setSelectedDelegationClubs(new Set(clubs))}
                  style={{ background: "#f1f5f9", border: "1px solid #cbd5e1" }}
                >
                  Chọn tất cả
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => setSelectedDelegationClubs(new Set())}
                  style={{ background: "#f1f5f9", border: "1px solid #cbd5e1" }}
                >
                  Bỏ chọn tất cả
                </button>
              </div>

              {clubs.map((club) => {
                const allAth = dedupeRegistrationEntries(getAllAthletes().filter(
                  (a) => a.club?.trim() === club
                ));
                if (allAth.length === 0) return null;
                const isSelected = selectedDelegationClubs.has(club);

                return (
                  <div
                    key={club}
                    style={{
                      marginBottom: "16px",
                      opacity: isSelected ? 1 : 0.6,
                      transition: "opacity 0.2s",
                    }}
                  >
                    <h4
                      style={{
                        fontSize: "14px",
                        color: "#1e293b",
                        marginBottom: "8px",
                        padding: "6px 10px",
                        background: isSelected ? "#fefce8" : "#f8fafc",
                        borderRadius: "6px",
                        borderLeft: `3px solid ${
                          isSelected ? "#eab308" : "#cbd5e1"
                        }`,
                        display: "flex",
                        alignItems: "center",
                        cursor: "pointer",
                      }}
                      onClick={() => {
                        const newSet = new Set(selectedDelegationClubs);
                        if (isSelected) newSet.delete(club);
                        else newSet.add(club);
                        setSelectedDelegationClubs(newSet);
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={isSelected}
                        readOnly
                        style={{
                          marginRight: "10px",
                          width: "16px",
                          height: "16px",
                          cursor: "pointer",
                        }}
                      />
                      {club}
                      <span
                        style={{
                          color: "#64748b",
                          fontWeight: 400,
                          marginLeft: "8px",
                        }}
                      >
                        ({new Set(allAth.map(getAthleteIdentityKey)).size} VĐV / {allAth.length} lượt đăng ký)
                      </span>
                    </h4>
                    {isSelected && (() => {
                      const hasTeamEvent = allAth.some((a) => a.isTeam);
                      return (
                        <div className="table-responsive">
                          <table
                            className="stats-table"
                            style={{ fontSize: "13px" }}
                          >
                            <thead>
                              <tr>
                                <th style={{ width: "40px" }}>STT</th>
                                <th>Họ tên</th>
                                <th>Giới tính</th>
                                <th>Hạng mục</th>
                                {hasTeamEvent && <th>Mã đội</th>}
                                <th>Cân nặng</th>
                              </tr>
                            </thead>
                            <tbody>
                              {allAth.map((a, idx) => (
                                <tr key={a.id || idx}>
                                  <td>{idx + 1}</td>
                                  <td style={{ fontWeight: 500 }}>{a.name}</td>
                                  <td>{a.gender === "male" ? "Nam" : (a.gender === "female" ? "Nữ" : "—")}</td>
                                  <td>{a.categoryName}</td>
                                  {hasTeamEvent && (
                                    <td>{a.isTeam ? (a.teamCode || "-") : "-"}</td>
                                  )}
                                  <td>{a.weight ? `${a.weight}kg` : "-"}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      );
                    })()}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* ===== TAB: LỆ PHÍ ===== */}
        {activeTab === "fees" && (
          <div className="stats-content">
            <div className="section-card" style={{ marginBottom: "20px" }}>
              <h3>⚙️ Cài đặt Mức lệ phí</h3>
              <div className="form-group" style={{ marginTop: "16px", maxWidth: "420px" }}>
                <label htmlFor="fee-mode">Phương thức tính lệ phí</label>
                <select id="fee-mode" value={feeMode} onChange={(e) => handleFeeSettingsChange("feeMode", e.target.value)} className="form-input">
                  <option value="per_athlete">Theo số VĐV cá nhân</option>
                  <option value="per_entry">Theo từng nội dung cá nhân đăng ký</option>
                  <option value="tiered_quantity">Theo bậc số lượng</option>
                </select>
                <small style={{ color: "#64748b", marginTop: "4px", display: "block" }}>
                  {feeMode === "per_athlete"
                    ? "Mỗi VĐV cá nhân chỉ tính một lần, dù đăng ký nhiều nội dung."
                    : feeMode === "per_entry"
                      ? "Mỗi lượt đăng ký nội dung cá nhân được tính phí riêng."
                      : "Áp dụng mức phí theo tổng số VĐV cá nhân của từng đoàn."}
                </small>
              </div>
              <div
                style={{
                  display: "flex",
                  gap: "20px",
                  flexWrap: "wrap",
                  marginTop: "16px",
                }}
              >
                <div
                  className="form-group"
                  style={{ flex: 1, minWidth: "200px" }}
                >
                  <label>{feeMode === "per_entry" ? "Lệ phí mặc định (VNĐ/lượt)" : "Lệ phí mặc định (VNĐ/VĐV)"}</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={formatFeeInput(feeSettings.individualFee)}
                    onChange={(e) =>
                      handleFeeInputChange(
                        "individualFee",
                        e.target.value
                      )
                    }
                    className="form-input"
                  />
                </div>
                <div
                  className="form-group"
                  style={{ flex: 1, minWidth: "200px" }}
                >
                  <label>Lệ phí đồng đội/hỗn hợp (VNĐ/đội)</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={formatFeeInput(feeSettings.teamFee)}
                    onChange={(e) =>
                      handleFeeInputChange(
                        "teamFee",
                        e.target.value
                      )
                    }
                    className="form-input"
                  />
                </div>
                <div
                  className="form-group"
                  style={{
                    flex: 1,
                    minWidth: "200px",
                    display: "flex",
                    flexDirection: "column",
                  }}
                >
                  <label
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      cursor: "pointer",
                      fontWeight: "bold",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={feeSettings.enableSurcharge}
                      onChange={(e) =>
                        handleFeeSettingsChange(
                          "enableSurcharge",
                          e.target.checked
                        )
                      }
                    />
                    Phụ thu VĐV thi &ge; 2 nội dung
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={formatFeeInput(feeSettings.surchargeFee)}
                    onChange={(e) =>
                      handleFeeInputChange(
                        "surchargeFee",
                        e.target.value
                      )
                    }
                    className="form-input"
                    disabled={!feeSettings.enableSurcharge}
                  />
                  <small style={{ color: "#64748b", marginTop: "4px" }}>
                    Mức cộng thêm cho mỗi nội dung thứ 2 trở lên.
                  </small>
                </div>
              </div>
              {feeMode === "tiered_quantity" && (
                <div style={{ display: "grid", gap: "10px", marginTop: "16px" }}>
                  <div className="form-group" style={{ maxWidth: "360px" }}>
                    <label htmlFor="quantity-tier-method">Cách áp dụng mức bậc</label>
                    <select id="quantity-tier-method" value={feeSettings.quantityTierMethod || "per_unit"} onChange={(e) => handleFeeSettingsChange("quantityTierMethod", e.target.value)} className="form-input">
                      <option value="per_unit">Đơn giá × số lượng trong bậc</option>
                      <option value="flat">Khoán cố định cho cả đoàn trong bậc</option>
                    </select>
                  </div>
                  {quantityTiers.map((tier, index) => (
                    <div key={`${tier.min || 0}-${index}`} style={{ display: "flex", flexWrap: "wrap", gap: "10px", alignItems: "end" }}>
                      <label className="form-group" style={{ flex: 1, minWidth: "120px" }}><span>Từ số lượng</span><input type="text" inputMode="numeric" value={formatFeeInput(tier.min)} onChange={(e) => updateQuantityTier(index, "min", e.target.value)} className="form-input" /></label>
                      <label className="form-group" style={{ flex: 1, minWidth: "120px" }}><span>Đến số lượng</span><input type="text" inputMode="numeric" value={tier.max ? formatFeeInput(tier.max) : ""} placeholder="Không giới hạn" onChange={(e) => updateQuantityTier(index, "max", e.target.value)} className="form-input" /></label>
                      <label className="form-group" style={{ flex: 1, minWidth: "160px" }}><span>{feeSettings.quantityTierMethod === "flat" ? "Mức khoán (VNĐ)" : "Đơn giá (VNĐ)"}</span><input type="text" inputMode="numeric" value={formatFeeInput(tier.fee)} onChange={(e) => updateQuantityTier(index, "fee", e.target.value)} className="form-input" /></label>
                      <button type="button" className="btn btn-secondary" onClick={() => handleFeeSettingsChange("quantityTiers", quantityTiers.filter((_, tierIndex) => tierIndex !== index))}>Xóa bậc</button>
                    </div>
                  ))}
                  <button type="button" className="btn btn-secondary" style={{ width: "fit-content" }} onClick={() => handleFeeSettingsChange("quantityTiers", [...quantityTiers, { min: 1, max: 0, fee: 0 }])}>Thêm bậc số lượng</button>
                </div>
              )}
            </div>

            <div 
              className={`section-card ${activeHint === "check_fees" ? "hint-pulse" : ""}`}
              data-hint="BƯỚC 1: XEM LỆ PHÍ"
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  marginBottom: "16px",
                }}
              >
                <h3>💰 Bảng kê lệ phí theo CLB/Đoàn</h3>
                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    className="btn btn-sm btn-secondary"
                    onClick={handleExportFeesExcel}
                  >
                    📤 Xuất Excel
                  </button>
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={handleExportFeesPDF}
                  >
                    📄 Xuất PDF
                  </button>
                </div>
              </div>
              <div className="table-responsive">
                <table className="stats-table">
                  <thead>
                    <tr>
                      <th style={{ width: "40px" }}>STT</th>
                      <th>CLB/Đơn vị</th>
                      <th style={{ textAlign: "center" }}>VĐV / lượt nội dung cá nhân</th>
                      <th style={{ textAlign: "center" }}>Số Đội tham gia</th>
                      <th style={{ textAlign: "center" }}>
                        Nội dung cá nhân thi thêm
                      </th>
                      <th style={{ textAlign: "right" }}>Tổng lệ phí đóng</th>
                      <th style={{ textAlign: "center" }}>Tình trạng đóng</th>
                    </tr>
                  </thead>
                  <tbody>
                    {getClubFeeSummary().map((d, i) => (
                      <tr key={d.club}>
                        <td style={{ textAlign: "center" }}>{i + 1}</td>
                        <td style={{ fontWeight: 600 }}>{d.club}</td>
                        <td style={{ textAlign: "center" }}>
                          {d.individualAthleteCount} VĐV / {d.individualCount} lượt <br />
                          <small style={{ color: "#94a3b8" }}>
                            {formatCurrency(d.individualFeeTotal)}
                          </small>
                        </td>
                        <td style={{ textAlign: "center" }}>
                          {d.teamEntries} <br />
                          <small style={{ color: "#94a3b8" }}>
                            {formatCurrency(d.teamFeeTotal)}
                          </small>
                        </td>
                        <td style={{ textAlign: "center" }}>
                          {d.extraEventsForSurcharge} <br />
                          <small style={{ color: "#94a3b8" }}>
                            {formatCurrency(d.surchargeTotal)}
                          </small>
                        </td>
                        <td
                          style={{
                            textAlign: "right",
                            fontWeight: "bold",
                            color: "#b91c1c",
                          }}
                        >
                          {formatCurrency(d.totalFee)}
                        </td>
                        <td style={{ textAlign: "center" }}>
                          <button
                            className="btn btn-sm"
                            onClick={() => handleTogglePayment(d.club)}
                            style={{
                              background: feePayments[d.club]
                                ? "#ecfdf5"
                                : "#fef2f2",
                              color: feePayments[d.club]
                                ? "#059669"
                                : "#dc2626",
                              border: `1px solid ${
                                feePayments[d.club] ? "#34d399" : "#f87171"
                              }`,
                              fontWeight: 600,
                              padding: "4px 8px",
                              borderRadius: "4px",
                              cursor: "pointer",
                              minWidth: "85px",
                            }}
                          >
                            {feePayments[d.club] ? "Đã đóng" : "Chưa đóng"}
                          </button>
                        </td>
                      </tr>
                    ))}
                    {/* Total row */}
                    {(() => {
                      const summary = getClubFeeSummary();
                      const totalInd = summary.reduce(
                        (s, d) => s + d.individualFeeTotal,
                        0
                      );
                      const totalTeam = summary.reduce(
                        (s, d) => s + d.teamFeeTotal,
                        0
                      );
                      const totalSur = summary.reduce(
                        (s, d) => s + d.surchargeTotal,
                        0
                      );
                      const totalAll = summary.reduce(
                        (s, d) => s + d.totalFee,
                        0
                      );

                      return (
                        <tr
                          style={{
                            background: "#f8fafc",
                            borderTop: "2px solid #cbd5e1",
                          }}
                        >
                          <td
                            colSpan={2}
                            style={{ textAlign: "center", fontWeight: "bold" }}
                          >
                            TỔNG CỘNG
                          </td>
                          <td
                            style={{ textAlign: "center", fontWeight: "bold" }}
                          >
                            {summary.reduce((s, d) => s + d.individualCount, 0)}{" "}
                            <br />
                            <span
                              style={{ color: "#94a3b8", fontSize: "12px" }}
                            >
                              {formatCurrency(totalInd)}
                            </span>
                          </td>
                          <td
                            style={{ textAlign: "center", fontWeight: "bold" }}
                          >
                            {summary.reduce((s, d) => s + d.teamEntries, 0)}{" "}
                            <br />
                            <span
                              style={{ color: "#94a3b8", fontSize: "12px" }}
                            >
                              {formatCurrency(totalTeam)}
                            </span>
                          </td>
                          <td
                            style={{ textAlign: "center", fontWeight: "bold" }}
                          >
                            {summary.reduce(
                              (s, d) => s + d.extraEventsForSurcharge,
                              0
                            )}{" "}
                            <br />
                            <span
                              style={{ color: "#94a3b8", fontSize: "12px" }}
                            >
                              {formatCurrency(totalSur)}
                            </span>
                          </td>
                          <td
                            style={{
                              textAlign: "right",
                              color: "#b91c1c",
                              fontSize: "16px",
                              fontWeight: "bold",
                            }}
                          >
                            {formatCurrency(totalAll)}
                          </td>
                          <td
                            style={{ textAlign: "center", fontWeight: "bold" }}
                          >
                            <span style={{ color: "#059669" }}>
                              {formatCurrency(
                                summary.reduce(
                                  (s, d) =>
                                    s + (feePayments[d.club] ? d.totalFee : 0),
                                  0
                                )
                              )}
                            </span>
                            <br />
                            <span
                              style={{ color: "#dc2626", fontSize: "12px" }}
                            >
                              Còn nợ:{" "}
                              {formatCurrency(
                                summary.reduce(
                                  (s, d) =>
                                    s + (!feePayments[d.club] ? d.totalFee : 0),
                                  0
                                )
                              )}
                            </span>
                          </td>
                        </tr>
                      );
                    })()}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ===== TAB: RESULTS ===== */}
        {activeTab === "results" && (
          <div className="stats-content">
            <div className="filter-bar">
              <div className="filter-group">
                <label>Loại:</label>
                <select
                  value={filterType}
                  onChange={(e) => setFilterType(e.target.value)}
                  className="filter-select"
                >
                  <option value="all">Tất cả</option>
                  <option value="kata">Kata</option>
                  <option value="kumite">Kumite</option>
                </select>
              </div>
              <div className="filter-group">
                <label>Giới tính:</label>
                <select
                  value={filterGender}
                  onChange={(e) => setFilterGender(e.target.value)}
                  className="filter-select"
                >
                  <option value="all">Tất cả</option>
                  <option value="male">Nam</option>
                  <option value="female">Nữ</option>
                </select>
              </div>
              <div className="filter-group">
                <label>Buổi:</label>
                <select
                  value={filterSession}
                  onChange={(e) => setFilterSession(e.target.value)}
                  className="filter-select"
                >
                  <option value="all">Tất cả</option>
                  {scheduleSessions.map((s) => (
                    <option key={s} value={s}>
                      {getScheduleSessionLabel(s)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="filter-group">
                <label>Đơn vị/CLB:</label>
                <select
                  value={filterClub}
                  onChange={(e) => setFilterClub(e.target.value)}
                  className="filter-select"
                >
                  <option value="all">Tất cả</option>
                  {getClubs().map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="search-filter">
                <input
                  type="text"
                  placeholder="🔍 Tìm kiếm hạng mục..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
              <div className="filter-group">
                <label>Trạng thái in:</label>
                <select
                  value={filterPrinted}
                  onChange={(e) => setFilterPrinted(e.target.value)}
                  className="filter-select"
                  style={{ minWidth: "130px" }}
                >
                  <option value="all">Tất cả</option>
                  <option value="printed">✅ Đã in</option>
                  <option value="unprinted">⬜ Chưa in</option>
                </select>
              </div>
              {(filterType !== "all" ||
                filterGender !== "all" ||
                filterSession !== "all" ||
                filterClub !== "all" ||
                filterPrinted !== "all" ||
                searchQuery !== "") && (
                <button
                  className="btn btn-sm btn-secondary"
                  onClick={() => {
                    setFilterType("all");
                    setFilterGender("all");
                    setFilterSession("all");
                    setFilterClub("all");
                    setFilterPrinted("all");
                    setSearchQuery("");
                  }}
                >
                  ✕ Xóa lọc
                </button>
              )}
            </div>
            <div className="results-actions">
              {(() => {
                const readyToPublish = tournament.categories.filter((category) => {
                  const result = getCategoryResults(category.id);
                  return result?.first?.trim() && result?.second?.trim() && !tournament.categoryResults?.[category.id]?.confirmedAt;
                }).length;
                return readyToPublish > 0 ? (
                  <button
                    className="btn btn-success"
                    onClick={handleConfirmAllResults}
                    title="Công bố tất cả hạng mục đã có đủ HCV và HCB"
                  >
                    ✓ Xác nhận công bố tất cả ({readyToPublish})
                  </button>
                ) : null;
              })()}
              {(() => {
                const printedSet = tournament.printedResults || {};
                const printedCount = tournament.categories.filter(c => printedSet[c.id]).length;
                const total = tournament.categories.length;
                return printedCount > 0 ? (
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <span style={{ fontSize: "13px", color: "#16a34a", fontWeight: 600 }}>
                      ✅ Đã in: {printedCount}/{total}
                    </span>
                    <button
                      className="btn btn-sm btn-secondary"
                      style={{ fontSize: "11px", padding: "3px 8px" }}
                      onClick={handleResetPrintedStatus}
                    >
                      🔄 Reset trạng thái in
                    </button>
                  </div>
                ) : null;
              })()}
              <button
                className="btn btn-secondary"
                onClick={handleExportResults}
              >
                📤 Xuất Excel
              </button>
              <button
                className="btn btn-secondary"
                style={{ background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe" }}
                onClick={handleExportAchievementConfirmationWord}
              >
                📝 Xuất Word - Giấy xác nhận thành tích
              </button>
              <button
                className="btn btn-secondary"
                style={{
                  background: "#fef3c7",
                  color: "#92400e",
                  border: "1px solid #fde68a",
                }}
                onClick={handleExportBySession}
              >
                📤 Xuất theo bộ lọc ({filteredCategories.length})
              </button>
              <button
                className="btn btn-secondary"
                style={{ background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd" }}
                onClick={() => handleExportResultsByClubExcel(filterClub !== "all" ? [filterClub] : null)}
              >
                🏢 Kết quả CLB (Excel)
              </button>
              <button
                className="btn btn-secondary"
                style={{ background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd" }}
                onClick={() => handleExportResultsByClubPDF(filterClub !== "all" ? [filterClub] : null)}
              >
                🏢 Kết quả CLB (PDF)
              </button>
              {selectedForExport.size > 0 && (
                <div style={{ position: "relative", display: "inline-block" }}>
                  <button
                    className="btn btn-sm"
                    style={{
                      background: "#dcfce7",
                      color: "#16a34a",
                      border: "1px solid #86efac",
                      fontWeight: 700,
                    }}
                    onClick={() => setShowExportMenu(!showExportMenu)}
                  >
                    ✅ Xuất {selectedForExport.size} đã chọn ▾
                  </button>
                  {showExportMenu && (
                    <div
                      style={{
                        position: "absolute",
                        top: "100%",
                        left: 0,
                        zIndex: 100,
                        marginTop: "4px",
                        background: "#fff",
                        borderRadius: "8px",
                        boxShadow: "0 4px 16px rgba(0,0,0,0.15)",
                        border: "1px solid #e2e8f0",
                        overflow: "hidden",
                        minWidth: "220px",
                      }}
                    >
                      <label
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: "8px",
                          padding: "10px 16px",
                          cursor: "pointer",
                          fontSize: "13px",
                          fontWeight: 600,
                          color: "#334155",
                          background: "#f8fafc",
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={exportBirthYear}
                          onChange={(e) => setExportBirthYear(e.target.checked)}
                        />
                        Xuất kèm năm sinh
                      </label>
                      <div style={{ height: "1px", background: "#e2e8f0" }} />

                      <button
                        style={{
                          display: "block",
                          width: "100%",
                          padding: "10px 16px",
                          border: "none",
                          background: "none",
                          textAlign: "left",
                          cursor: "pointer",
                          fontSize: "13px",
                          fontWeight: 600,
                          color: "#16a34a",
                        }}
                        onMouseOver={(e) =>
                          (e.currentTarget.style.background = "#f0fdf4")
                        }
                        onMouseOut={(e) =>
                          (e.currentTarget.style.background = "none")
                        }
                        onClick={() => {
                          const cats = tournament.categories.filter((c) =>
                            selectedForExport.has(c.id)
                          );
                          const data = [];
                          cats.forEach((cat) => {
                            const result = getCategoryResults(cat.id);
                            if (!result) return;
                            
                            const addMedalRow = (athleteName, clubName, medal) => {
                              if (!String(athleteName || "").trim()) return;
                              
                              const isTeamCat = isTeamCategoryMeta(cat);

                              const members = isTeamCat
                                ? getTeamMembers(cat, athleteName, clubName)
                                : [];

                              if (isTeamCat && members.length > 0) {
                                members.forEach((m) => {
                                  data.push({
                                    "Hạng mục": cat.name,
                                    "Họ và tên": m.name || "",
                                    ...(exportBirthYear
                                      ? { "Năm sinh": formatAthleteBirthYear(m) }
                                      : {}),
                                    "Đơn vị": clubName || athleteName || "",
                                    "Huy chương": medal
                                  });
                                });
                              } else {
                                data.push({
                                  "Hạng mục": cat.name,
                                  "Họ và tên": athleteName || "",
                                  ...(exportBirthYear
                                    ? {
                                        "Năm sinh": getResultBirthYears(
                                          cat,
                                          athleteName,
                                          clubName
                                        ),
                                      }
                                    : {}),
                                  "Đơn vị": clubName || "",
                                  "Huy chương": medal
                                });
                              }
                            };

                            addMedalRow(result.first, result.club1, "Huy chương vàng");
                            addMedalRow(result.second, result.club2, "Huy chương bạc");
                            addMedalRow(result.third1, result.club3a, "Huy chương đồng");
                            addMedalRow(result.third2, result.club3b, "Huy chương đồng");
                          });
                          
                          if (!data.length) {
                            toast.error("Không có dữ liệu kết quả để xuất!");
                            return;
                          }
                          const ws = XLSX.utils.json_to_sheet(data);
                          const wb = XLSX.utils.book_new();
                          XLSX.utils.book_append_sheet(wb, ws, "Kết quả chọn");
                          const colWidths = Object.keys(data[0]).map((key) => ({
                            wch:
                              Math.max(
                                key.length,
                                ...data.map(
                                  (r) => (r[key] || "").toString().length
                                )
                              ) + 2,
                          }));
                          ws["!cols"] = colWidths;
                          XLSX.writeFile(
                            wb,
                            `KetQua_DaChon_Doc_${selectedForExport.size}.xlsx`
                          );
                          toast.success(
                            `Đã xuất ${selectedForExport.size} nội dung ra Excel (Hàng dọc)!`
                          );
                          setShowExportMenu(false);
                        }}
                      >
                        📤 Xuất Excel (Hàng dọc)
                      </button>
                      <div style={{ height: "1px", background: "#e2e8f0" }} />
                      <button
                        style={{
                          display: "block",
                          width: "100%",
                          padding: "10px 16px",
                          border: "none",
                          background: "none",
                          textAlign: "left",
                          cursor: "pointer",
                          fontSize: "13px",
                          fontWeight: 600,
                          color: "#16a34a",
                        }}
                        onMouseOver={(e) =>
                          (e.currentTarget.style.background = "#f0fdf4")
                        }
                        onMouseOut={(e) =>
                          (e.currentTarget.style.background = "none")
                        }
                        onClick={() => {
                          const cats = tournament.categories.filter((c) =>
                            selectedForExport.has(c.id)
                          );
                          const data = cats.map((cat) => {
                            const result = getCategoryResults(cat.id);
                            return {
                              "Hạng mục": cat.name,
                              Loại: cat.type === "kumite" ? "Kumite" : "Kata",
                              "Giới tính":
                                cat.gender === "male"
                                  ? "Nam"
                                  : cat.gender === "female"
                                  ? "Nữ"
                                  : "Hỗn hợp",
                              HCV: result?.first || "",
                              "CLB HCV": result?.club1 || "",
                              "Thành viên HCV":
                                getAwardedTeamMemberNames(cat, result, "first", result?.first, result?.club1) ||
                                "",
                              ...(exportBirthYear
                                ? {
                                    "Năm sinh HCV": getResultBirthYears(
                                      cat,
                                      result?.first,
                                      result?.club1
                                    ),
                                  }
                                : {}),
                              HCB: result?.second || "",
                              "CLB HCB": result?.club2 || "",
                              "Thành viên HCB":
                                getAwardedTeamMemberNames(cat, result, "second", result?.second, result?.club2) ||
                                "",
                              ...(exportBirthYear
                                ? {
                                    "Năm sinh HCB": getResultBirthYears(
                                      cat,
                                      result?.second,
                                      result?.club2
                                    ),
                                  }
                                : {}),
                              "HCĐ 1": result?.third1 || "",
                              "CLB HCĐ 1": result?.club3a || "",
                              "Thành viên HCĐ 1":
                                getAwardedTeamMemberNames(cat, result, "third1", result?.third1, result?.club3a) ||
                                "",
                              ...(exportBirthYear
                                ? {
                                    "Năm sinh HCĐ 1": getResultBirthYears(
                                      cat,
                                      result?.third1,
                                      result?.club3a
                                    ),
                                  }
                                : {}),
                              "HCĐ 2": result?.third2 || "",
                              "CLB HCĐ 2": result?.club3b || "",
                              "Thành viên HCĐ 2":
                                getAwardedTeamMemberNames(cat, result, "third2", result?.third2, result?.club3b) ||
                                "",
                              ...(exportBirthYear
                                ? {
                                    "Năm sinh HCĐ 2": getResultBirthYears(
                                      cat,
                                      result?.third2,
                                      result?.club3b
                                    ),
                                  }
                                : {}),
                            };
                          });
                          if (!data.length) return;
                          const ws = XLSX.utils.json_to_sheet(data);
                          const wb = XLSX.utils.book_new();
                          XLSX.utils.book_append_sheet(wb, ws, "Kết quả chọn");
                          const colWidths = Object.keys(data[0]).map((key) => ({
                            wch:
                              Math.max(
                                key.length,
                                ...data.map(
                                  (r) => (r[key] || "").toString().length
                                )
                              ) + 2,
                          }));
                          ws["!cols"] = colWidths;
                          XLSX.writeFile(
                            wb,
                            `KetQua_DaChon_Ngang_${selectedForExport.size}.xlsx`
                          );
                          toast.success(
                            `Đã xuất ${selectedForExport.size} nội dung ra Excel (Hàng ngang)!`
                          );
                          setShowExportMenu(false);
                        }}
                      >
                        📤 Xuất Excel (Hàng ngang)
                      </button>
                      <div style={{ height: "1px", background: "#e2e8f0" }} />
                      <button
                        style={{
                          display: "block",
                          width: "100%",
                          padding: "10px 16px",
                          border: "none",
                          background: "none",
                          textAlign: "left",
                          cursor: "pointer",
                          fontSize: "13px",
                          fontWeight: 600,
                          color: "#2563eb",
                        }}
                        onMouseOver={(e) =>
                          (e.currentTarget.style.background = "#eff6ff")
                        }
                        onMouseOut={(e) =>
                          (e.currentTarget.style.background = "none")
                        }
                        onClick={() => {
                          const cats = tournament.categories.filter((c) =>
                            selectedForExport.has(c.id)
                          );
                          let rows = "";
                          cats.forEach((cat, idx) => {
                            const r = getCategoryResults(cat.id);
                            rows += `<tr>
                              <td>${idx + 1}</td>
                              <td><strong>${cat.name}</strong></td>
                              <td>${getMedalCellHTML(
                                cat,
                                r,
                                "first",
                                r?.first,
                                r?.club1
                              )}</td>
                              <td>${getMedalCellHTML(
                                cat,
                                r,
                                "second",
                                r?.second,
                                r?.club2
                              )}</td>
                              <td>${getMedalCellHTML(
                                cat,
                                r,
                                "third1",
                                r?.third1,
                                r?.club3a
                              )}</td>
                              <td>${getMedalCellHTML(
                                cat,
                                r,
                                "third2",
                                r?.third2,
                                r?.club3b
                              )}</td>
                            </tr>`;
                          });
                          const appIconUrl = `${getAppBaseUrl()}icon.png`;
                          const sponsorLogos = tournament.sponsorLogos || {};
                          const tournamentLogosList = getTournamentLogos(sponsorLogos);
                          const sponsors = sponsorLogos.sponsors || [];
                          const logoHeaderHTML = `
                            <div class="logo-header">
                              <div class="header-left">
                                ${tournamentLogosList.length > 0 ? `<div class="sponsor-logos">${tournamentLogosList.map(logo => `<img src="${logo}" class="system-logo" />`).join("")}</div>` : ""}
                              </div>
                              <div class="header-center"><img src="${appIconUrl}" class="app-icon" /></div>
                              <div class="header-right">
                                ${sponsors.length > 0 ? `<div class="sponsor-logos">${sponsors.map(l => `<img src="${l}" class="sponsor-logo" />`).join("")}</div>` : ""}
                              </div>
                            </div>
                          `;

                          printIframeWithLoading(`<!DOCTYPE html><html><head>
                            <meta charset="utf-8"/><title>Kết quả thi đấu</title>
                            <style>
                              @page { size: portrait; margin: 10mm; }
                              body { font-family: Arial, sans-serif; padding: 20px; }
                              .logo-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; }
                              .header-left, .header-center, .header-right { flex: 1; display: flex; align-items: center; }
                              .header-left { justify-content: flex-start; }
                              .header-center { justify-content: center; }
                              .header-right { justify-content: flex-end; }
                              .system-logo { height: 55px; max-width: 160px; object-fit: contain; }
                              .app-icon { height: 60px; width: 60px; object-fit: contain; }
                              .sponsor-logos { display: flex; align-items: center; gap: 10px; }
                              .sponsor-logo { height: 45px; max-width: 120px; object-fit: contain; }
                              h1 { text-align: center; font-size: 20px; margin-bottom: 4px; }
                              h2 { text-align: center; font-size: 14px; color: #64748b; font-weight: normal; margin-bottom: 16px; }
                              table { width: 100%; border-collapse: collapse; font-size: 12px; }
                              th { background: #1e3a5f; color: white; padding: 8px 6px; text-align: left; font-size: 11px; }
                              td { padding: 6px; border-bottom: 1px solid #e2e8f0; }
                              tr:nth-child(even) { background: #f8fafc; }
                              small { color: #64748b; font-size: 10px; }
                            </style>
                          </head><body>
                            ${logoHeaderHTML}
                            <h1>KẾT QUẢ THI ĐẤU</h1>
                            <h2>${tournament.name} — ${selectedForExport.size} nội dung</h2>
                            <table><thead><tr>
                              <th>#</th><th>Hạng mục</th>
                              <th>🥇 HCV</th><th>🥈 HCB</th><th>🥉 HCĐ (1)</th><th>🥉 HCĐ (2)</th>
                            </tr></thead><tbody>${rows}</tbody></table>
                            ${(() => {
                              const sigs = getTournamentSignatures(sponsorLogos);
                              if (sigs.length > 0) {
                                return `
                                  <div class="signature-section" style="margin-top: 40px; display: flex; flex-direction: column; align-items: flex-end; padding-right: 40px;">
                                    <div class="signature-label" style="font-size: 14px; font-weight: bold; margin-bottom: 5px; text-align: center; width: 150px;">BAN TỔ CHỨC</div>
                                    <div style="display: flex; gap: 10px; justify-content: flex-end;">
                                      ${sigs.map(sig => `<img src="${sig}" style="height: 70px; max-width: 180px; object-fit: contain; margin-top: 5px;" />`).join("")}
                                    </div>
                                  </div>
                                `;
                              }
                              return "";
                            })()}
                          </body></html>`);

                          setShowExportMenu(false);
                        }}
                      >
                        📄 Xuất PDF
                      </button>
                    </div>
                  )}
                </div>
              )}
              <button
                className="btn btn-secondary"
                onClick={() => handleExportPDF("results")}
              >
                📄 Xuất PDF
              </button>{" "}
              <label className="btn btn-primary" style={{ cursor: "pointer" }}>
                📥 Import kết quả từ Excel
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".xlsx,.xls"
                  multiple
                  onChange={handleImportResults}
                  style={{ display: "none" }}
                />
              </label>
            </div>

            <div className="results-table-wrapper">
              <table className="results-table">
                <thead>
                  <tr>
                    <th style={{ width: "30px" }}>
                      <input
                        type="checkbox"
                        checked={
                          filteredCategories.length > 0 &&
                          filteredCategories.every((c) =>
                            selectedForExport.has(c.id)
                          )
                        }
                        onChange={(e) => {
                          const newSet = new Set(selectedForExport);
                          filteredCategories.forEach((c) =>
                            e.target.checked
                              ? newSet.add(c.id)
                              : newSet.delete(c.id)
                          );
                          setSelectedForExport(newSet);
                        }}
                        title="Chọn tất cả"
                      />
                    </th>
                    <th>#</th>
                    <th>Hạng mục</th>
                    <th>Loại</th>
                    <th>🥇 HCV</th>
                    <th>🥈 HCB</th>
                    <th>🥉 HCĐ (1)</th>
                    <th>🥉 HCĐ (2)</th>
                    <th>Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredCategories.map((cat, idx) => {
                    const result = getCategoryResults(cat.id);
                    const isPrinted = !!(tournament.printedResults || {})[cat.id];
                    const isPublished = Boolean(tournament.categoryResults?.[cat.id]?.confirmedAt);
                    return (
                      <tr
                        key={cat.id}
                        className={result ? "has-result" : ""}
                        style={isPrinted ? { opacity: 0.55, background: "#f0fdf4" } : {}}
                      >
                        <td>
                          <input
                            type="checkbox"
                            checked={selectedForExport.has(cat.id)}
                            onChange={(e) => {
                              const newSet = new Set(selectedForExport);
                              e.target.checked
                                ? newSet.add(cat.id)
                                : newSet.delete(cat.id);
                              setSelectedForExport(newSet);
                            }}
                          />
                        </td>
                        <td>{idx + 1}</td>
                        <td className="cat-name-cell">
                          <span>{cat.name}</span>
                          <span className={`type-badge ${cat.type}`}>
                            {cat.type === "kumite" ? "Kumite" : "Kata"}
                          </span>
                        </td>
                        <td>
                          {cat.gender === "male"
                            ? "Nam"
                            : cat.gender === "female"
                            ? "Nữ"
                            : "Hỗn hợp"}
                        </td>
                        <td>
                          {result?.first && (
                            <div className="result-cell">
                              <strong>{result.first}</strong>
                              {result.club1 && <small>{result.club1}</small>}
                            </div>
                          )}
                        </td>
                        <td>
                          {result?.second && (
                            <div className="result-cell">
                              <strong>{result.second}</strong>
                              {result.club2 && <small>{result.club2}</small>}
                            </div>
                          )}
                        </td>
                        <td>
                          {result?.third1 && (
                            <div className="result-cell">
                              <strong>{result.third1}</strong>
                              {result.club3a && <small>{result.club3a}</small>}
                            </div>
                          )}
                        </td>
                        <td>
                          {result?.third2 && (
                            <div className="result-cell">
                              <strong>{result.third2}</strong>
                              {result.club3b && <small>{result.club3b}</small>}
                            </div>
                          )}
                        </td>
                        <td>
                          <div
                            style={{
                              display: "flex",
                              gap: "4px",
                              flexWrap: "wrap",
                            }}
                          >
                            <button
                              className="btn btn-sm btn-secondary"
                              onClick={() => handleOpenResultModal(cat)}
                            >
                              {result ? "✏️ Sửa" : "➕ Nhập"}
                            </button>
                            {isPublished && (
                              <button
                                className="btn btn-sm"
                                style={{
                                  background: "#fef2f2",
                                  color: "#dc2626",
                                  border: "1px solid #fecaca",
                                  fontSize: "11px",
                                }}
                                onClick={() => handleUnpublishResult(cat.id)}
                                title="Bỏ công bố kết quả hạng mục này"
                              >
                                ↩ Bỏ công bố
                              </button>
                            )}
                            {result?._fromBracket && (
                              <button
                                className="btn btn-sm"
                                style={{
                                  background: "#fef2f2",
                                  color: "#dc2626",
                                  border: "1px solid #fca5a5",
                                  fontSize: "11px",
                                }}
                                onClick={() => handleResetCategoryBracket(cat)}
                                title="Xóa kết quả test còn sót - giữ nguyên bốc thăm"
                              >
                                🗑️
                              </button>
                            )}
                            {result && (
                              <button
                                className="btn btn-sm"
                                style={{
                                  background: "#f0fdf4",
                                  color: "#16a34a",
                                  border: "1px solid #bbf7d0",
                                  fontSize: "11px",
                                }}
                                onClick={() => handleExportCategoryResult(cat)}
                                title="Xuất kết quả hạng mục này"
                              >
                                📄
                              </button>
                            )}
                            <button
                              title={isPrinted ? "Bỏ đánh dấu đã in" : "Đánh dấu đã in"}
                              onClick={() => handleTogglePrinted(cat.id)}
                              style={{
                                minWidth: "28px",
                                padding: "3px 7px",
                                fontSize: "13px",
                                border: isPrinted ? "1.5px solid #22c55e" : "1.5px solid #cbd5e1",
                                background: isPrinted ? "#dcfce7" : "#f8fafc",
                                color: isPrinted ? "#16a34a" : "#94a3b8",
                                borderRadius: "6px",
                                cursor: "pointer",
                                lineHeight: 1,
                                transition: "all 0.2s",
                                fontWeight: isPrinted ? 700 : 400,
                              }}
                            >
                              {isPrinted ? "✓" : "🖨️"}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ===== TAB: MEDAL TALLY ===== */}
        {activeTab === "medals" && (
          <div className="stats-content">
            <div className="filter-bar">
              <div className="filter-group">
                <label>Loại:</label>
                <select
                  value={filterType}
                  onChange={(e) => setFilterType(e.target.value)}
                  className="filter-select"
                >
                  <option value="all">Tất cả</option>
                  <option value="kata">Kata</option>
                  <option value="kumite">Kumite</option>
                </select>
              </div>
              <div className="filter-group">
                <label>Giới tính:</label>
                <select
                  value={filterGender}
                  onChange={(e) => setFilterGender(e.target.value)}
                  className="filter-select"
                >
                  <option value="all">Tất cả</option>
                  <option value="male">Nam</option>
                  <option value="female">Nữ</option>
                </select>
              </div>
              <div className="filter-group">
                <label>Buổi:</label>
                <select
                  value={filterSession}
                  onChange={(e) => setFilterSession(e.target.value)}
                  className="filter-select"
                >
                  <option value="all">Tất cả</option>
                  {scheduleSessions.map((s) => (
                    <option key={s} value={s}>
                      {getScheduleSessionLabel(s)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="search-filter">
                <input
                  type="text"
                  placeholder="🔍 Tìm kiếm hạng mục..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
              {(filterType !== "all" ||
                filterGender !== "all" ||
                filterSession !== "all" ||
                searchQuery !== "") && (
                <button
                  className="btn btn-sm btn-secondary"
                  onClick={() => {
                    setFilterType("all");
                    setFilterGender("all");
                    setFilterSession("all");
                    setSearchQuery("");
                  }}
                >
                  ✕ Xóa lọc
                </button>
              )}
            </div>
            <div className="results-actions">
              <button
                className="btn btn-secondary"
                onClick={handleExportMedalTally}
              >
                📤 Xuất Excel
              </button>
              <button
                className="btn btn-secondary"
                onClick={() => handleExportPDF("medals")}
              >
                📄 Xuất PDF
              </button>

              {ageGroupMedalTallies.length > 0 && (
                <>
                  <button
                    className="btn btn-secondary"
                    onClick={() => handleExportAgeGroupMedalsExcel()}
                  >
                    Xuất Excel lứa tuổi
                  </button>
                  <button
                    className="btn btn-secondary"
                    onClick={() => handleExportAgeGroupMedalsPDF()}
                  >
                    Xuất PDF lứa tuổi
                  </button>
                </>
              )}

              {selectedTallyClubs.size > 0 && (
                <>
                  <button
                    className="btn btn-primary"
                    style={{ background: "#f0fdf4", color: "#16a34a", fontWeight: "bold" }}
                    onClick={() => handleExportResultsByClubExcel(Array.from(selectedTallyClubs))}
                  >
                    🏢 Xuất Excel {selectedTallyClubs.size} CLB đã chọn
                  </button>
                  <button
                    className="btn btn-primary"
                    style={{ background: "#f0fdf4", color: "#16a34a", fontWeight: "bold" }}
                    onClick={() => handleExportResultsByClubPDF(Array.from(selectedTallyClubs))}
                  >
                    🏢 Xuất PDF {selectedTallyClubs.size} CLB đã chọn
                  </button>
                </>
              )}
            </div>

            {medalTally.length === 0 ? (
              <div className="empty-state">
                <div className="empty-icon">🏅</div>
                <h3>Chưa có dữ liệu huy chương</h3>
                <p>Hãy nhập kết quả thi đấu trước ở tab "Kết quả thi đấu"</p>
              </div>
            ) : (
              <>
              <div className="medal-tally-wrapper">
                <table className="medal-tally-table">
                  <thead>
                    <tr>
                      <th style={{ width: "30px" }}>
                        <input
                          type="checkbox"
                          checked={
                            medalTally.length > 0 &&
                            medalTally.every((c) => selectedTallyClubs.has(c.name))
                          }
                          onChange={(e) => {
                            const newSet = new Set(selectedTallyClubs);
                            medalTally.forEach((c) =>
                              e.target.checked
                                ? newSet.add(c.name)
                                : newSet.delete(c.name)
                            );
                            setSelectedTallyClubs(newSet);
                          }}
                        />
                      </th>
                      <th className="rank-col">Hạng</th>
                      <th className="club-col">Đơn vị / CLB</th>
                      <th className="medal-col gold-col">🥇 HCV</th>
                      <th className="medal-col silver-col">🥈 HCB</th>
                      <th className="medal-col bronze-col">🥉 HCĐ</th>
                      <th className="medal-col total-col">Tổng</th>
                      <th style={{ width: "100px" }}>Thao tác</th>
                    </tr>
                  </thead>
                  <tbody>
                    {medalTally.map((club, idx) => (
                      <tr
                        key={club.name}
                        className={idx < 3 ? `top-${idx + 1}` : ""}
                      >
                        <td>
                          <input
                            type="checkbox"
                            checked={selectedTallyClubs.has(club.name)}
                            onChange={(e) => {
                              const newSet = new Set(selectedTallyClubs);
                              e.target.checked
                                ? newSet.add(club.name)
                                : newSet.delete(club.name);
                              setSelectedTallyClubs(newSet);
                            }}
                          />
                        </td>
                        <td className="rank-cell">
                          {idx === 0
                            ? "NHẤT TOÀN ĐOÀN"
                            : idx === 1
                            ? "NHÌ TOÀN ĐOÀN"
                            : idx === 2
                            ? "BA TOÀN ĐOÀN"
                            : idx + 1}
                        </td>
                        <td className="club-cell">{club.name}</td>
                        <td className="gold-cell">{club.gold || "-"}</td>
                        <td className="silver-cell">{club.silver || "-"}</td>
                        <td className="bronze-cell">{club.bronze || "-"}</td>
                        <td className="total-cell">{club.total}</td>
                        <td>
                          <div style={{ display: "flex", gap: "4px" }}>
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ padding: "4px 8px", fontSize: "11px" }}
                              onClick={() => handleExportResultsByClubExcel([club.name])}
                              title="Xuất kết quả CLB này (Excel)"
                              aria-label={`Xuất Excel kết quả của ${club.name}`}
                            >
                              <img
                                src={excelLogo}
                                alt=""
                                aria-hidden="true"
                                style={{ width: "16px", height: "16px", display: "block" }}
                              />
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ padding: "4px 8px", fontSize: "11px" }}
                              onClick={() =>
                                handleExportClubAchievementConfirmationWord(club.name)
                              }
                              title="Xuất Word - Giấy xác nhận thành tích của đơn vị"
                              aria-label={`Xuất Word giấy xác nhận thành tích của ${club.name}`}
                            >
                              <img
                                src={wordLogo}
                                alt=""
                                aria-hidden="true"
                                style={{ width: "16px", height: "16px", display: "block" }}
                              />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan="3">
                        <strong>Tổng cộng</strong>
                      </td>
                      <td className="gold-cell">
                        <strong>
                          {medalTally.reduce((s, c) => s + c.gold, 0)}
                        </strong>
                      </td>
                      <td className="silver-cell">
                        <strong>
                          {medalTally.reduce((s, c) => s + c.silver, 0)}
                        </strong>
                      </td>
                      <td className="bronze-cell">
                        <strong>
                          {medalTally.reduce((s, c) => s + c.bronze, 0)}
                        </strong>
                      </td>
                      <td className="total-cell">
                        <strong>
                          {medalTally.reduce((s, c) => s + c.total, 0)}
                        </strong>
                      </td>
                      <td></td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              {ageGroupMedalTallies.map((group) => (
                <div className="age-group-medal-section" key={group.id}>
                  <div className="age-group-medal-header">
                    <h3>{group.label}</h3>
                    <div className="age-group-medal-actions">
                      <button
                        className="btn btn-sm btn-secondary"
                        onClick={() => handleExportAgeGroupMedalsExcel([group])}
                      >
                        Excel lứa tuổi
                      </button>
                      <button
                        className="btn btn-sm btn-secondary"
                        onClick={() => handleExportAgeGroupMedalsPDF([group])}
                      >
                        PDF lứa tuổi
                      </button>
                    </div>
                  </div>
                  <div className="medal-tally-wrapper compact">
                    <table className="medal-tally-table">
                      <thead>
                        <tr>
                          <th className="rank-col">Hạng</th>
                          <th className="club-col">Đơn vị / CLB</th>
                          <th className="medal-col gold-col">HCV</th>
                          <th className="medal-col silver-col">HCB</th>
                          <th className="medal-col bronze-col">HCĐ</th>
                          <th className="medal-col total-col">Tổng</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.tally.map((club, idx) => (
                          <tr key={`${group.id}-${club.name}`} className={idx < 3 ? `top-${idx + 1}` : ""}>
                            <td className="rank-cell">
                              {idx === 0
                                ? "NHẤT LỨA TUỔI"
                                : idx === 1
                                ? "NHÌ LỨA TUỔI"
                                : idx === 2
                                ? "BA LỨA TUỔI"
                                : idx + 1}
                            </td>
                            <td className="club-cell">{club.name}</td>
                            <td className="gold-cell">{club.gold || "-"}</td>
                            <td className="silver-cell">{club.silver || "-"}</td>
                            <td className="bronze-cell">{club.bronze || "-"}</td>
                            <td className="total-cell">{club.total}</td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr>
                          <td colSpan="2">
                            <strong>Tổng cộng</strong>
                          </td>
                          <td className="gold-cell">
                            <strong>{group.tally.reduce((s, c) => s + c.gold, 0)}</strong>
                          </td>
                          <td className="silver-cell">
                            <strong>{group.tally.reduce((s, c) => s + c.silver, 0)}</strong>
                          </td>
                          <td className="bronze-cell">
                            <strong>{group.tally.reduce((s, c) => s + c.bronze, 0)}</strong>
                          </td>
                          <td className="total-cell">
                            <strong>{group.tally.reduce((s, c) => s + c.total, 0)}</strong>
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </div>
              ))}
              </>
            )}
          </div>
        )}

        {/* Modal nhập kết quả */}
        <Modal
          isOpen={!!showResultModal}
          onClose={() => setShowResultModal(null)}
          title={`Nhập kết quả: ${
            tournament.categories.find((c) => c.id === showResultModal)?.name ||
            ""
          }`}
        >
          {(() => {
            const cat = tournament.categories.find(
              (c) => c.id === showResultModal
            );
            const athletes = cat?.athletes || [];
            const isTeam =
              cat?.name?.toLowerCase().includes("đồng đội") ||
              (athletes.length > 0 && cat?.gender === "mixed");
            // Group athletes by club
            const clubGroups = {};
            athletes.forEach((a) => {
              const club = a.club?.trim() || "Không rõ CLB";
              if (!clubGroups[club]) clubGroups[club] = [];
              clubGroups[club].push(a);
            });
            const clubs = Object.keys(clubGroups).sort();
            const teamEntries = isTeam
              ? getTeamsFromAthletes(athletes, cat, tournament)
              : [];
            const resultGroups = isTeam
              ? teamEntries.map((team) => ({
                  key: team.id,
                  label: team.name,
                  club: team.club,
                  members: team.members || [],
                  team,
                }))
              : clubs.map((club) => ({
                  key: club,
                  label: club,
                  club,
                  members: clubGroups[club],
                  team: null,
                }));

            // A team result keeps the distinct team name for certificates, while
            // the owner club remains separate for the overall medal tally.
            const handleSelectTeam = (team, position) => {
              const teamName = team.name;
              const club = team.club;
              if (position === "first")
                setResultForm((prev) => ({
                  ...prev,
                  first: teamName,
                  club1: club,
                }));
              else if (position === "second")
                setResultForm((prev) => ({
                  ...prev,
                  second: teamName,
                  club2: club,
                }));
              else if (position === "third1")
                setResultForm((prev) => ({
                  ...prev,
                  third1: teamName,
                  club3a: club,
                }));
              else if (position === "third2")
                setResultForm((prev) => ({
                  ...prev,
                  third2: teamName,
                  club3b: club,
                }));
            };

            // For individual: select athlete and auto-fill CLB
            const handleSelectAthlete = (name, club, position) => {
              if (position === "first")
                setResultForm((prev) => ({
                  ...prev,
                  first: name,
                  club1: club,
                }));
              else if (position === "second")
                setResultForm((prev) => ({
                  ...prev,
                  second: name,
                  club2: club,
                }));
              else if (position === "third1")
                setResultForm((prev) => ({
                  ...prev,
                  third1: name,
                  club3a: club,
                }));
              else if (position === "third2")
                setResultForm((prev) => ({
                  ...prev,
                  third2: name,
                  club3b: club,
                }));
            };

            // Auto-fill CLB when typing name matches an athlete
            const handleNameChange = (value, field, clubField) => {
              const update = { [field]: value };
              const matchedTeam = isTeam
                ? teamEntries.find((team) => team.name === value)
                : null;
              const match = matchedTeam || athletes.find((a) => a.name === value);
              if (match) update[clubField] = match.club?.trim() || "";
              setResultForm((prev) => ({ ...prev, ...update }));
            };

            return (
              <div
                className="result-form"
                style={{ maxHeight: "70vh", overflowY: "auto" }}
              >
                {/* Athletes / Teams list by CLB */}
                {athletes.length > 0 && (
                  <div
                    style={{
                      marginBottom: "16px",
                      padding: "12px",
                      background: "#f8fafc",
                      borderRadius: "10px",
                      border: "1px solid #e2e8f0",
                    }}
                  >
                    <div
                      style={{
                        fontSize: "13px",
                        fontWeight: 700,
                        color: "#334155",
                        marginBottom: "8px",
                      }}
                    >
                      {isTeam ? "👥" : "📝"}{" "}
                      {isTeam ? "Danh sách Đội" : "Danh sách VĐV"} (
                      {isTeam ? teamEntries.length : athletes.length}) — Click để điền nhanh
                    </div>
                    <div
                      style={{
                        display: "flex",
                        gap: "4px",
                        marginBottom: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      <span
                        style={{
                          fontSize: "10px",
                          padding: "2px 6px",
                          background: "#fef3c7",
                          borderRadius: "4px",
                          color: "#92400e",
                          fontWeight: 600,
                        }}
                      >
                        🥇 Vàng
                      </span>
                      <span
                        style={{
                          fontSize: "10px",
                          padding: "2px 6px",
                          background: "#f1f5f9",
                          borderRadius: "4px",
                          color: "#64748b",
                          fontWeight: 600,
                        }}
                      >
                        🥈 Bạc
                      </span>
                      <span
                        style={{
                          fontSize: "10px",
                          padding: "2px 6px",
                          background: "#fef2f2",
                          borderRadius: "4px",
                          color: "#dc2626",
                          fontWeight: 600,
                        }}
                      >
                        🥉 Đồng 1
                      </span>
                      <span
                        style={{
                          fontSize: "10px",
                          padding: "2px 6px",
                          background: "#fff7ed",
                          borderRadius: "4px",
                          color: "#ea580c",
                          fontWeight: 600,
                        }}
                      >
                        🥉 Đồng 2
                      </span>
                    </div>
                    {resultGroups.map((group) => (
                      <div
                        key={group.key}
                        style={{
                          marginBottom: "10px",
                          padding: "6px",
                          background: "#fff",
                          borderRadius: "6px",
                          border: "1px solid #e2e8f0",
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            marginBottom: "4px",
                          }}
                        >
                          <div
                            style={{
                              fontSize: "12px",
                              fontWeight: 700,
                              color: "#6366f1",
                              display: "flex",
                              alignItems: "center",
                              gap: "4px",
                            }}
                          >
                            🏢 {group.label}
                            <span
                              style={{
                                fontSize: "10px",
                                color: "#94a3b8",
                                fontWeight: 400,
                              }}
                            >
                              ({group.members.length} VĐV)
                            </span>
                          </div>
                          {isTeam && (
                            <div style={{ display: "flex", gap: "2px" }}>
                              <button
                                type="button"
                                onClick={() => handleSelectTeam(group.team, "first")}
                                style={{
                                  fontSize: "9px",
                                  padding: "2px 6px",
                                  border: "1px solid #fde68a",
                                  background: "#fef3c7",
                                  borderRadius: "3px",
                                  cursor: "pointer",
                                  color: "#92400e",
                                }}
                                title="Chọn đội này là HCV"
                              >
                                🥇
                              </button>
                              <button
                                type="button"
                                onClick={() => handleSelectTeam(group.team, "second")}
                                style={{
                                  fontSize: "9px",
                                  padding: "2px 6px",
                                  border: "1px solid #e2e8f0",
                                  background: "#f1f5f9",
                                  borderRadius: "3px",
                                  cursor: "pointer",
                                  color: "#64748b",
                                }}
                                title="HCB"
                              >
                                🥈
                              </button>
                              <button
                                type="button"
                                onClick={() => handleSelectTeam(group.team, "third1")}
                                style={{
                                  fontSize: "9px",
                                  padding: "2px 6px",
                                  border: "1px solid #fecaca",
                                  background: "#fef2f2",
                                  borderRadius: "3px",
                                  cursor: "pointer",
                                  color: "#dc2626",
                                }}
                                title="HCĐ 1"
                              >
                                🥉
                              </button>
                              <button
                                type="button"
                                onClick={() => handleSelectTeam(group.team, "third2")}
                                style={{
                                  fontSize: "9px",
                                  padding: "2px 6px",
                                  border: "1px solid #fed7aa",
                                  background: "#fff7ed",
                                  borderRadius: "3px",
                                  cursor: "pointer",
                                  color: "#ea580c",
                                }}
                                title="HCĐ 2"
                              >
                                🥉
                              </button>
                            </div>
                          )}
                        </div>
                        <div
                          style={{
                            display: "flex",
                            flexWrap: "wrap",
                            gap: "4px",
                            paddingLeft: "4px",
                          }}
                        >
                          {group.members.map((a) => (
                            <div
                              key={a.id}
                              style={{
                                display: "inline-flex",
                                gap: "2px",
                                alignItems: "center",
                              }}
                            >
                              <span
                                style={{
                                  fontSize: "11px",
                                  fontWeight: 600,
                                  color: "#1e293b",
                                  padding: "2px 4px",
                                }}
                              >
                                {a.name}{a.isReserve ? " (Dự bị)" : ""}
                              </span>
                              {!isTeam && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleSelectAthlete(a.name, group.club, "first")
                                    }
                                    style={{
                                      fontSize: "9px",
                                      padding: "1px 4px",
                                      border: "1px solid #fde68a",
                                      background: "#fef3c7",
                                      borderRadius: "3px",
                                      cursor: "pointer",
                                      color: "#92400e",
                                    }}
                                    title="HCV"
                                  >
                                    🥇
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleSelectAthlete(
                                        a.name,
                                        group.club,
                                        "second"
                                      )
                                    }
                                    style={{
                                      fontSize: "9px",
                                      padding: "1px 4px",
                                      border: "1px solid #e2e8f0",
                                      background: "#f1f5f9",
                                      borderRadius: "3px",
                                      cursor: "pointer",
                                      color: "#64748b",
                                    }}
                                    title="HCB"
                                  >
                                    🥈
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleSelectAthlete(
                                        a.name,
                                        group.club,
                                        "third1"
                                      )
                                    }
                                    style={{
                                      fontSize: "9px",
                                      padding: "1px 4px",
                                      border: "1px solid #fecaca",
                                      background: "#fef2f2",
                                      borderRadius: "3px",
                                      cursor: "pointer",
                                      color: "#dc2626",
                                    }}
                                    title="HCĐ 1"
                                  >
                                    🥉
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleSelectAthlete(
                                        a.name,
                                        group.club,
                                        "third2"
                                      )
                                    }
                                    style={{
                                      fontSize: "9px",
                                      padding: "1px 4px",
                                      border: "1px solid #fed7aa",
                                      background: "#fff7ed",
                                      borderRadius: "3px",
                                      cursor: "pointer",
                                      color: "#ea580c",
                                    }}
                                    title="HCĐ 2"
                                  >
                                    🥉
                                  </button>
                                </>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                <div className="result-form-row">
                  <div className="result-form-group">
                    <label>🥇 HCV (Huy chương Vàng)</label>
                    <input
                      type="text"
                      className="input"
                      value={resultForm.first}
                      onChange={(e) =>
                        handleNameChange(e.target.value, "first", "club1")
                      }
                      placeholder="Tên VĐV / Đội"
                      list="athletes-list"
                    />
                    <input
                      type="text"
                      className="input"
                      value={resultForm.club1}
                      onChange={(e) =>
                        setResultForm((prev) => ({
                          ...prev,
                          club1: e.target.value,
                        }))
                      }
                      placeholder="CLB / Đơn vị"
                      style={{ marginTop: "6px" }}
                      list="clubs-list"
                    />
                  </div>
                </div>
                <div className="result-form-row">
                  <div className="result-form-group">
                    <label>🥈 HCB (Huy chương Bạc)</label>
                    <input
                      type="text"
                      className="input"
                      value={resultForm.second}
                      onChange={(e) =>
                        handleNameChange(e.target.value, "second", "club2")
                      }
                      placeholder="Tên VĐV / Đội"
                      list="athletes-list"
                    />
                    <input
                      type="text"
                      className="input"
                      value={resultForm.club2}
                      onChange={(e) =>
                        setResultForm((prev) => ({
                          ...prev,
                          club2: e.target.value,
                        }))
                      }
                      placeholder="CLB / Đơn vị"
                      style={{ marginTop: "6px" }}
                      list="clubs-list"
                    />
                  </div>
                </div>
                <div className="result-form-row two-col">
                  <div className="result-form-group">
                    <label>🥉 HCĐ (1)</label>
                    <input
                      type="text"
                      className="input"
                      value={resultForm.third1}
                      onChange={(e) =>
                        handleNameChange(e.target.value, "third1", "club3a")
                      }
                      placeholder="Tên VĐV / Đội"
                      list="athletes-list"
                    />
                    <input
                      type="text"
                      className="input"
                      value={resultForm.club3a}
                      onChange={(e) =>
                        setResultForm((prev) => ({
                          ...prev,
                          club3a: e.target.value,
                        }))
                      }
                      placeholder="CLB / Đơn vị"
                      style={{ marginTop: "6px" }}
                      list="clubs-list"
                    />
                  </div>
                  <div className="result-form-group">
                    <label>🥉 HCĐ (2)</label>
                    {cat?.bronze_mode === "SINGLE_BRONZE" && (resultForm.third2?.trim() || resultForm.club3b?.trim()) && (
                      <div className="alert alert-warning">
                        SINGLE_BRONZE chỉ có một HCĐ. Dữ liệu HCĐ thứ hai đã lưu được giữ nguyên nhưng không đồng bộ với kết quả B1.
                      </div>
                    )}
                    <input
                      type="text"
                      className="input"
                      value={resultForm.third2}
                      onChange={(e) =>
                        handleNameChange(e.target.value, "third2", "club3b")
                      }
                      placeholder="Tên VĐV / Đội"
                      list="athletes-list"
                    />
                    <input
                      type="text"
                      className="input"
                      value={resultForm.club3b}
                      onChange={(e) =>
                        setResultForm((prev) => ({
                          ...prev,
                          club3b: e.target.value,
                        }))
                      }
                      placeholder="CLB / Đơn vị"
                      style={{ marginTop: "6px" }}
                      list="clubs-list"
                    />
                  </div>
                </div>
                {/* Datalists for autocomplete */}
                <datalist id="athletes-list">
                  {(isTeam ? teamEntries : athletes).map((entry) => (
                    <option key={entry.id} value={entry.name} />
                  ))}
                </datalist>
                <datalist id="clubs-list">
                  {clubs.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>{" "}
                <div className="modal-actions">
                  {tournament.categoryResults?.[showResultModal]?.confirmedAt ? (
                    <>
                      <span className="text-success" style={{ marginRight: "auto", fontSize: "12px", fontWeight: 700 }}>
                        ✓ Đã xác nhận công bố
                      </span>
                      <button type="button" className="btn btn-sm btn-danger" onClick={() => handleUnpublishResult(showResultModal)}>
                        ↩ Bỏ công bố
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-success"
                      onClick={() => handleSaveResult(showResultModal, { confirm: true })}
                    >
                      ✓ Xác nhận công bố
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setShowResultModal(null)}
                  >
                    Hủy
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => handleSaveResult(showResultModal)}
                  >
                    💾 Lưu kết quả
                  </button>
                </div>
              </div>
            );
          })()}
        </Modal>

        {/* ===== IMPORT PREVIEW MODAL ===== */}
        {importPreview && (
          <Modal
            isOpen={true}
            onClose={() => setImportPreview(null)}
            title="📥 Xem trước Import kết quả"
          >
            <div style={{ maxHeight: "70vh", overflowY: "auto" }}>
              {/* File info */}
              <div
                style={{
                  marginBottom: "16px",
                  padding: "12px",
                  background: "#f0fdf4",
                  borderRadius: "10px",
                  border: "1px solid #bbf7d0",
                }}
              >
                <div
                  style={{
                    fontSize: "13px",
                    fontWeight: 700,
                    color: "#166534",
                    marginBottom: "6px",
                  }}
                >
                  📂 File: {importPreview.fileNames.join(", ")}
                </div>
                <div
                  style={{
                    display: "flex",
                    gap: "12px",
                    flexWrap: "wrap",
                    fontSize: "12px",
                  }}
                >
                  <span
                    style={{
                      padding: "4px 8px",
                      background: "#dcfce7",
                      borderRadius: "6px",
                      color: "#166534",
                      fontWeight: 600,
                    }}
                  >
                    📊 Tổng: {importPreview.stats.total} dòng
                  </span>
                  <span
                    style={{
                      padding: "4px 8px",
                      background: "#dbeafe",
                      borderRadius: "6px",
                      color: "#1e40af",
                      fontWeight: 600,
                    }}
                  >
                    ✅ Khớp: {importPreview.stats.matched}
                  </span>
                  <span
                    style={{
                      padding: "4px 8px",
                      background: "#e0f2fe",
                      borderRadius: "6px",
                      color: "#0369a1",
                      fontWeight: 600,
                    }}
                  >
                    🆕 Mới: {importPreview.stats.newCount}
                  </span>
                  {importPreview.stats.overwritten > 0 && (
                    <span
                      style={{
                        padding: "4px 8px",
                        background: "#fef3c7",
                        borderRadius: "6px",
                        color: "#92400e",
                        fontWeight: 600,
                      }}
                    >
                      ⚠️ Ghi đè: {importPreview.stats.overwritten}
                    </span>
                  )}
                  {importPreview.stats.skipped > 0 && (
                    <span
                      style={{
                        padding: "4px 8px",
                        background: "#fef2f2",
                        borderRadius: "6px",
                        color: "#dc2626",
                        fontWeight: 600,
                      }}
                    >
                      ❌ Bỏ qua: {importPreview.stats.skipped}
                    </span>
                  )}
                </div>
                {/* Match details from secretary */}
                {importPreview.matchDetails?.length > 0 && (
                  <div style={{ marginTop: "8px", fontSize: "12px" }}>
                    <span
                      style={{
                        padding: "4px 8px",
                        background: "#ede9fe",
                        borderRadius: "6px",
                        color: "#6d28d9",
                        fontWeight: 600,
                      }}
                    >
                      🎯 Chi tiết trận đấu: {importPreview.matchDetails.length}{" "}
                      trận (sẽ cập nhật vào bracket)
                    </span>
                  </div>
                )}
              </div>

              {/* Import mode toggle */}
              {importPreview.stats.overwritten > 0 && (
                <div
                  style={{
                    marginBottom: "16px",
                    padding: "12px",
                    background: "#fffbeb",
                    borderRadius: "10px",
                    border: "1px solid #fde68a",
                  }}
                >
                  <div
                    style={{
                      fontSize: "13px",
                      fontWeight: 700,
                      color: "#92400e",
                      marginBottom: "8px",
                    }}
                  >
                    ⚠️ Có {importPreview.stats.overwritten} hạng mục đã có kết
                    quả. Chọn cách xử lý:
                  </div>
                  <div style={{ display: "flex", gap: "8px" }}>
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "6px",
                        padding: "8px 12px",
                        background: importMode === "merge" ? "#dbeafe" : "#fff",
                        borderRadius: "8px",
                        border:
                          importMode === "merge"
                            ? "2px solid #3b82f6"
                            : "1px solid #e2e8f0",
                        cursor: "pointer",
                        fontSize: "12px",
                        fontWeight: 600,
                      }}
                    >
                      <input
                        type="radio"
                        name="importMode"
                        value="merge"
                        checked={importMode === "merge"}
                        onChange={() => setImportMode("merge")}
                      />
                      🔀 Merge (chỉ điền vào ô trống)
                    </label>
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "6px",
                        padding: "8px 12px",
                        background:
                          importMode === "overwrite" ? "#fef2f2" : "#fff",
                        borderRadius: "8px",
                        border:
                          importMode === "overwrite"
                            ? "2px solid #ef4444"
                            : "1px solid #e2e8f0",
                        cursor: "pointer",
                        fontSize: "12px",
                        fontWeight: 600,
                      }}
                    >
                      <input
                        type="radio"
                        name="importMode"
                        value="overwrite"
                        checked={importMode === "overwrite"}
                        onChange={() => setImportMode("overwrite")}
                      />
                      ♻️ Ghi đè (thay thế hoàn toàn)
                    </label>
                  </div>
                </div>
              )}

              {/* Details table */}
              <table
                style={{
                  width: "100%",
                  borderCollapse: "collapse",
                  fontSize: "12px",
                  marginBottom: "16px",
                }}
              >
                <thead>
                  <tr style={{ background: "#f1f5f9" }}>
                    <th
                      style={{
                        padding: "8px",
                        textAlign: "left",
                        borderBottom: "2px solid #e2e8f0",
                      }}
                    >
                      Hạng mục
                    </th>
                    <th
                      style={{
                        padding: "8px",
                        textAlign: "left",
                        borderBottom: "2px solid #e2e8f0",
                      }}
                    >
                      Trạng thái
                    </th>
                    <th
                      style={{
                        padding: "8px",
                        textAlign: "left",
                        borderBottom: "2px solid #e2e8f0",
                      }}
                    >
                      🥇 HCV
                    </th>
                    <th
                      style={{
                        padding: "8px",
                        textAlign: "left",
                        borderBottom: "2px solid #e2e8f0",
                      }}
                    >
                      🥈 HCB
                    </th>
                    <th
                      style={{
                        padding: "8px",
                        textAlign: "left",
                        borderBottom: "2px solid #e2e8f0",
                      }}
                    >
                      🥉 HCĐ
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {importPreview.details.map((detail, idx) => (
                    <tr
                      key={idx}
                      style={{
                        background:
                          detail.status === "not_found"
                            ? "#fef2f2"
                            : detail.status === "overwrite"
                            ? "#fffbeb"
                            : detail.status === "new"
                            ? "#f0fdf4"
                            : "#f8fafc",
                        borderBottom: "1px solid #e2e8f0",
                      }}
                    >
                      <td style={{ padding: "6px 8px", fontWeight: 600 }}>
                        {detail.catName}
                      </td>
                      <td style={{ padding: "6px 8px" }}>
                        <span
                          style={{
                            padding: "2px 6px",
                            borderRadius: "4px",
                            fontSize: "11px",
                            fontWeight: 600,
                            background:
                              detail.status === "not_found"
                                ? "#fecaca"
                                : detail.status === "empty"
                                ? "#e2e8f0"
                                : detail.status === "overwrite"
                                ? "#fde68a"
                                : "#bbf7d0",
                            color:
                              detail.status === "not_found"
                                ? "#dc2626"
                                : detail.status === "empty"
                                ? "#64748b"
                                : detail.status === "overwrite"
                                ? "#92400e"
                                : "#166534",
                          }}
                        >
                          {detail.status === "not_found"
                            ? "❌ Không tìm thấy"
                            : detail.status === "empty"
                            ? "⏭️ Trống"
                            : detail.status === "overwrite"
                            ? "⚠️ Ghi đè"
                            : "✅ Mới"}
                        </span>
                      </td>
                      <td style={{ padding: "6px 8px" }}>
                        {detail.newData?.first || "-"}
                        {detail.oldData?.first &&
                          detail.status === "overwrite" && (
                            <div
                              style={{
                                fontSize: "10px",
                                color: "#94a3b8",
                                textDecoration: "line-through",
                              }}
                            >
                              {detail.oldData.first}
                            </div>
                          )}
                      </td>
                      <td style={{ padding: "6px 8px" }}>
                        {detail.newData?.second || "-"}
                        {detail.oldData?.second &&
                          detail.status === "overwrite" && (
                            <div
                              style={{
                                fontSize: "10px",
                                color: "#94a3b8",
                                textDecoration: "line-through",
                              }}
                            >
                              {detail.oldData.second}
                            </div>
                          )}
                      </td>
                      <td style={{ padding: "6px 8px" }}>
                        {detail.newData?.third1 || "-"}
                        {detail.newData?.third2
                          ? ` / ${detail.newData.third2}`
                          : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              {/* Actions */}
              <div
                style={{
                  display: "flex",
                  justifyContent: "flex-end",
                  gap: "8px",
                }}
              >
                <button
                  className="btn btn-secondary"
                  onClick={() => setImportPreview(null)}
                >
                  Hủy
                </button>
                <button
                  className="btn btn-primary"
                  onClick={confirmImport}
                  disabled={importPreview.stats.matched === 0}
                  style={{
                    background:
                      importPreview.stats.matched === 0 ? "#94a3b8" : "#16a34a",
                    borderColor:
                      importPreview.stats.matched === 0 ? "#94a3b8" : "#16a34a",
                  }}
                >
                  ✅ Xác nhận Import ({importPreview.stats.matched} hạng mục)
                </button>
              </div>
            </div>
          </Modal>
        )}
      </div>
    </div>
  );
}
