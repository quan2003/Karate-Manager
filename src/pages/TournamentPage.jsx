import { useState, useEffect, useRef } from "react";
import { useParams, Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  useTournament,
  useTournamentDispatch,
  ACTIONS,
} from "../context/TournamentContext";
import Modal from "../components/common/Modal";
import ConfirmDialog from "../components/common/ConfirmDialog";
import {
  exportAllBracketsToPDF,
  exportBatchBracketsToFolder,
  exportKataRegistrationFormPDF,
  exportKataShortFormPDF,
  exportKumiteTeamFormPDF,
  exportParentCommitmentFormPDF,
  exportUnitCommitmentFormPDF,
  exportAthleteCommitmentFormPDF,
} from "../services/pdfService";
import {
  parseCategoriesExcel,
  generateCategoriesTemplate,
  parseCoachExcelFile,
} from "../services/excelService";
import {
  createKrtData,
  encodeKrtFile,
  validateKrtData,
} from "../services/krtService";
import { createKmatchData, saveKmatchFile } from "../services/matchService";
import { generateBracket } from "../utils/drawEngine";
import {
  getTeamCountFromAthletes,
  getTeamSizeForCategory,
  getTeamsFromAthletes,
  isTeamCategory as isTeamCategoryMeta,
  syncTeamBracketMembers,
} from "../utils/teamDraw";
import {
  getTournamentDrawMinimum,
  isCategoryDrawEligible,
} from "../utils/drawEligibility";
import DateTimeInput from "../components/common/DateTimeInput";
import { useToast } from "../components/common/Toast";
import { useOnboarding } from "../context/OnboardingContext";
import { publishTournament, unpublishTournament, fetchTournamentById } from "../services/supabaseService";
import { downloadAthleteImportTemplate } from "../services/athleteTemplateService";
import { getOrCreateCloudResultRelayId } from "../services/cloudSyncService";
import { normalizeKataList } from "../domain/kataCatalog.js";
import { BRONZE_MODES, resolveBronzeMode } from "../domain/bronzeMode.js";
import {
  BRONZE_MODE_CHANGE_STATUSES,
  guardBronzeModeChange,
  isSingleBronzeCoreEnabled,
} from "../domain/bronzeIntegration.js";
import appIcon from "../assets/icon.png";
import {
  createSmartChildState,
  createSmartListEntryState,
  getCategoryListKey,
  readSmartListState,
  writeSmartListState,
} from "../utils/smartBackNavigation";
import "./TournamentPage.css";

const categoryNameCollator = new Intl.Collator("vi", {
  sensitivity: "base",
  numeric: true,
});
const REGISTRATION_BASE_URL = "https://k-sport.net/dang-ky";
const enableSingleBronzeCore = isSingleBronzeCoreEnabled();

const normalizeCategorySortText = (value = "") =>
  String(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\u0111/g, "d")
    .replace(/\u0110/g, "D")
    .toLowerCase();

const getCategoryAgeOrder = (category) => {
  const ageText = normalizeCategorySortText(
    category.ageGroup || category.name || ""
  );
  const numericAge = ageText.match(/\d+(?:[.,]\d+)?/);
  if (numericAge) return Number(numericAge[0].replace(",", "."));

  const namedAgeGroups = [
    ["mam non", 0],
    ["mau giao", 0],
    ["nhi dong", 6],
    ["thieu nhi", 6],
    ["thieu nien", 12],
    ["tre", 15],
    ["thanh nien", 18],
    ["senior", 18],
    ["truong thanh", 18],
  ];
  return namedAgeGroups.find(([label]) => ageText.includes(label))?.[1]
    ?? Number.POSITIVE_INFINITY;
};

const getCategorySortInfo = (category) => {
  const name = normalizeCategorySortText(category.name);
  const type = normalizeCategorySortText(category.type);
  const gender = normalizeCategorySortText(category.gender);
  const isMixed = gender === "mixed" || name.includes("hon hop") || name.includes("mixed");
  const isTeam = category.isTeam || name.includes("dong doi") || name.includes("team");
  const isFemale = gender === "female" || name.includes(" nu ") || /\bnu\b/.test(name);
  const genderOrder = isMixed ? 2 : isFemale ? 1 : 0;
  const isKata = type === "kata" || name.includes("kata");
  const isKumite = type === "kumite" || name.includes("kumite");

  let eventOrder = 8;
  if (isKata) {
    if (isMixed) eventOrder = 4;
    else if (isTeam) eventOrder = isFemale ? 3 : 2;
    else eventOrder = isFemale ? 1 : 0;
  } else if (isKumite) {
    eventOrder = isTeam ? 7 : 6;
  }

  return { eventOrder, genderOrder, isKumite, isTeam };
};

const getKumiteWeightOrder = (category) => {
  const weightText = normalizeCategorySortText(
    category.weightClass || category.name || ""
  );
  const kgMatches = [...weightText.matchAll(/(\d+(?:[.,]\d+)?)\s*kg\b/g)];
  const allNumbers = [...weightText.matchAll(/\d+(?:[.,]\d+)?/g)];
  const match = kgMatches.at(-1) || allNumbers.at(-1);
  if (!match) return Number.POSITIVE_INFINITY;

  const rawWeight = match[1] || match[0];
  const weight = Number(rawWeight.replace(",", "."));
  const isUpperClass =
    weightText.includes(`+${rawWeight}`) ||
    weightText.includes(`${rawWeight}+`) ||
    weightText.includes("tren ");
  return weight + (isUpperClass ? 0.5 : 0);
};

const compareCategoriesForPDF = (a, b) => {
  const ageA = getCategoryAgeOrder(a);
  const ageB = getCategoryAgeOrder(b);
  if (ageA !== ageB) return ageA - ageB;

  const infoA = getCategorySortInfo(a);
  const infoB = getCategorySortInfo(b);
  if (infoA.eventOrder !== infoB.eventOrder) {
    return infoA.eventOrder - infoB.eventOrder;
  }

  if (infoA.isKumite && infoB.isKumite) {
    if (infoA.genderOrder !== infoB.genderOrder) {
      return infoA.genderOrder - infoB.genderOrder;
    }
    if (!infoA.isTeam && !infoB.isTeam) {
      const weightDifference = getKumiteWeightOrder(a) - getKumiteWeightOrder(b);
      if (weightDifference !== 0) return weightDifference;
    }
  }

  return categoryNameCollator.compare(a.name || "", b.name || "");
};

export default function TournamentPage() {
  const { id } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const listKey = getCategoryListKey(id);
  const initialSavedListStateRef = useRef(readSmartListState(listKey));
  const shouldRestoreListRef = useRef(
    location.state?.smartListKey === listKey &&
      initialSavedListStateRef.current?.pendingRestore === true
  );
  const hasRestoredListRef = useRef(false);
  const { tournaments, currentTournament } = useTournament();
  const dispatch = useTournamentDispatch();
  const { toast } = useToast();
  const { activeHint, clearHint } = useOnboarding();
  const [editingId, setEditingId] = useState(null);
  const [showSplitPoolsModal, setShowSplitPoolsModal] = useState(false);
  const [showFormsModal, setShowFormsModal] = useState(false);
  const [splitTargetCategory, setSplitTargetCategory] = useState(null);
  const [splitPoolsCount, setSplitPoolsCount] = useState(2);
  const [showModal, setShowModal] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState({
    open: false,
    message: "",
    onConfirm: null,
  });
  const [showBulkDrawModal, setShowBulkDrawModal] = useState(false);
  const [bulkDrawSelection, setBulkDrawSelection] = useState({});
  const [bulkDrawResults, setBulkDrawResults] = useState(null);
  const [bulkDrawing, setBulkDrawing] = useState(false);
  const [bulkDrawCountdown, setBulkDrawCountdown] = useState(30);
  const [allowTwoParticipantsDraw, setAllowTwoParticipantsDraw] = useState(false);
  const fileInputRef = useRef(null);
  const [lanStatus, setLanStatus] = useState({ running: false, ip: '', port: 3000 });
  const [liveServerStatus, setLiveServerStatus] = useState({ state: "checking", mats: [], message: "" });
  const [cloudRelayId] = useState(() => getOrCreateCloudResultRelayId());
  const [cloudReceiveStatus, setCloudReceiveStatus] = useState({ count: 0, receivedAt: "" });
  const [publishing, setPublishing] = useState(false);
  const [showLinkModal, setShowLinkModal] = useState(false);
  const [showSplitModal, setShowSplitModal] = useState(false);
  const [showExportPDFModal, setShowExportPDFModal] = useState(false);
  const [exportingPDF, setExportingPDF] = useState(false);
  const [exportPDFProgress, setExportPDFProgress] = useState({ percent: 0, label: "" });
  // Club Sigma export modal
  const [showClubSigmaModal, setShowClubSigmaModal] = useState(false);
  const [clubSigmaSelectedClub, setClubSigmaSelectedClub] = useState(null);
  const [clubSigmaSelectedClubs, setClubSigmaSelectedClubs] = useState({}); // clubName -> bool (checked for export)
  const [clubSigmaCategoryOverrides, setClubSigmaCategoryOverrides] = useState({}); // clubName -> { [catId]: bool }
  const [exportingClubSigma, setExportingClubSigma] = useState(false);
  const [clubSigmaProgress, setClubSigmaProgress] = useState({ percent: 0, label: '' });
  // Mat Sigma export modal
  const [showMatSigmaModal, setShowMatSigmaModal] = useState(false);
  const [matSigmaSelectedMats, setMatSigmaSelectedMats] = useState({});
  const [exportingMatSigma, setExportingMatSigma] = useState(false);
  const [matSigmaProgress, setMatSigmaProgress] = useState({ percent: 0, label: '' });
  const [exportFilter, setExportFilter] = useState({ type: 'all', format: 'all', gender: 'all' });
  const [exportSelectedIds, setExportSelectedIds] = useState([]);
  const [searchQueryExport, setSearchQueryExport] = useState("");
  const [publishedSlug, setPublishedSlug] = useState("");
  const [linkStartTime, setLinkStartTime] = useState("");
  const [linkEndTime, setLinkEndTime] = useState("");

  // Tự động cuộn tới phần được highlight khi có gợi ý (Re-enactment)
  useEffect(() => {
    if (activeHint && !shouldRestoreListRef.current) {
      setTimeout(() => {
        const highlighted = document.querySelector(".hint-pulse");
        if (highlighted) {
          highlighted.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      }, 500);
    }
  }, [activeHint]);

  const handleOpenModal = () => {
    setEditingId(null);
    setFormData({
      name: "",
      type: "kumite",
      gender: "male",
      ageGroup: "",
      weightClass: "",
      isTeam: false,
      format: "single_elimination",
      bronze_mode: tournament?.default_bronze_mode || BRONZE_MODES.DUAL_BRONZE,
    });
    setShowModal(true);
  };

  const handleEditCategory = (category) => {
    setEditingId(category.id);
    setFormData({
      name: category.name || "",
      type: category.type || "kumite",
      gender: category.gender || "male",
      ageGroup: category.ageGroup || "",
      weightClass: category.weightClass || "",
      isTeam: Boolean(category.isTeam),
      format: category.format || "single_elimination",
      ...(Object.prototype.hasOwnProperty.call(category, "bronze_mode")
        ? { bronze_mode: category.bronze_mode }
        : {}),
    });
    setShowModal(true);
  };
  const [formData, setFormData] = useState({
    name: "",
    type: "kumite",
    gender: "male",
    ageGroup: "",
    weightClass: "",
    isTeam: false,
    format: "single_elimination",
    bronze_mode: BRONZE_MODES.DUAL_BRONZE,
  });

  // Filters
  const [filterType, setFilterType] = useState(() => searchParams.get("type") || "all");
  const [filterGender, setFilterGender] = useState(() => searchParams.get("gender") || "all");
  const [filterDate, setFilterDate] = useState(() => searchParams.get("date") || "all");
  const [filterSession, setFilterSession] = useState(() => searchParams.get("session") || "all");
  const [filterAthleteCount, setFilterAthleteCount] = useState(() => searchParams.get("athletes") || "all");
  const [searchQuery, setSearchQuery] = useState(() => searchParams.get("q") || "");

  // Keep shareable list state in the URL. Marking this history entry lets us
  // distinguish a child-page return from a fresh visit through the main menu.
  // Debounced to prevent tearing IME (Unikey) and excessive re-renders while typing.
  useEffect(() => {
    const timer = setTimeout(() => {
      const nextParams = new URLSearchParams(location.search);
      const setOrDelete = (key, value, defaultValue = "") => {
        if (!value || value === defaultValue) nextParams.delete(key);
        else nextParams.set(key, value);
      };

      setOrDelete("q", searchQuery);
      setOrDelete("type", filterType, "all");
      setOrDelete("gender", filterGender, "all");
      setOrDelete("date", filterDate, "all");
      setOrDelete("session", filterSession, "all");
      setOrDelete("athletes", filterAthleteCount, "all");

      const nextSearch = nextParams.toString();
      const currentSearch = location.search.replace(/^\?/, "");
      const hasListMarker = location.state?.smartListKey === listKey;
      if (nextSearch !== currentSearch || !hasListMarker) {
        navigate(
          { pathname: location.pathname, search: nextSearch ? `?${nextSearch}` : "" },
          {
            replace: true,
            state: createSmartListEntryState(location.state, listKey),
          }
        );
      }
    }, 250);

    return () => clearTimeout(timer);
  }, [filterAthleteCount, filterDate, filterGender, filterSession, filterType, listKey, location.pathname, location.search, location.state, navigate, searchQuery]);

  // Keep session state current when filters are changed or explicitly cleared (debounced).
  useEffect(() => {
    const timer = setTimeout(() => {
      const saved = readSmartListState(listKey) || {};
      writeSmartListState(listKey, {
        ...saved,
        listKey,
        route: `${location.pathname}${location.search}`,
        filters: { searchQuery, filterType, filterGender, filterDate, filterSession, filterAthleteCount },
        sort: saved.sort || "default",
        page: saved.page || 1,
        pendingRestore: shouldRestoreListRef.current
          ? saved.pendingRestore === true
          : false,
      });
    }, 250);

    return () => clearTimeout(timer);
  }, [filterAthleteCount, filterDate, filterGender, filterSession, filterType, listKey, location.pathname, location.search, searchQuery]);

  useEffect(() => {
    dispatch({ type: ACTIONS.SET_CURRENT_TOURNAMENT, payload: id });

    // Fetch initial LAN server status
    const fetchLanStatus = async () => {
      if (window.electronAPI && window.electronAPI.lan) {
        const stats = await window.electronAPI.lan.getServerStatus();
        setLanStatus(stats || { running: false, ip: '', port: 3000 });
      }
    };
    fetchLanStatus();
  }, [id, dispatch]);

  // Fetch published config if exists when opening the modal
  useEffect(() => {
    if (showLinkModal && id) {
      const checkPublished = async () => {
        const result = await fetchTournamentById(id);
        if (result.success) {
          setPublishedSlug(result.slug);
          if (result.data) {
            setLinkStartTime(result.data.startTime || "");
            setLinkEndTime(result.data.endTime || "");
          }
        }
      };
      checkPublished();
    }
  }, [showLinkModal, id]);

  const tournament = currentTournament || tournaments.find((t) => t.id === id);
  const [additionalKatasDraft, setAdditionalKatasDraft] = useState("");
  useEffect(() => {
    if (!tournament) return;
    setAllowTwoParticipantsDraw(getTournamentDrawMinimum(tournament) === 2);
  }, [tournament?.id, tournament?.drawSettings?.minimumParticipants]);
  useEffect(() => {
    const configuredKatas = tournament?.kataSettings?.additionalKatas
      || tournament?.kataSettings?.customKatas
      || [];
    setAdditionalKatasDraft(Array.isArray(configuredKatas) ? configuredKatas.join("\n") : String(configuredKatas || ""));
  }, [tournament?.id]);

  const handleSaveAdditionalKatas = () => {
    if (!tournament) return;
    const additionalKatas = normalizeKataList(additionalKatasDraft);
    dispatch({
      type: ACTIONS.UPDATE_TOURNAMENT,
      payload: {
        id: tournament.id,
        kataSettings: {
          ...(tournament.kataSettings || {}),
          includeWkf: tournament.kataSettings?.includeWkf !== false,
          additionalKatas,
        },
      },
    });
    setAdditionalKatasDraft(additionalKatas.join("\n"));
    toast.success(
      additionalKatas.length
        ? `Đã lưu ${additionalKatas.length} bài quyền bổ sung`
        : "Đã xóa danh sách bài quyền bổ sung"
    );
  };
  useEffect(() => {
    let active = true;

    const refreshLiveStatus = async () => {
      if (!window.electronAPI?.lan) {
        if (active) setLiveServerStatus({ state: "error", mats: [], message: "Chỉ hỗ trợ trong ứng dụng desktop" });
        return;
      }
      const status = await window.electronAPI.lan.getServerStatus();
      if (!active) return;
      setLanStatus(status || { running: false, ip: "", port: 3000 });
      const mats = status?.liveStatuses || [];
      setLiveServerStatus({
        state: status?.running ? "online" : "error",
        mats,
        message: status?.running
          ? (mats.length > 0 ? "Đang nhận dữ liệu từ Thư ký qua LAN" : "Đang chờ Thư ký gửi dữ liệu qua LAN")
          : "Máy chủ LAN đang tắt",
      });
    };

    refreshLiveStatus();
    const intervalId = window.setInterval(refreshLiveStatus, 1500);
    return () => {
      active = false;
      window.clearInterval(intervalId);
    };
  }, []);
  useEffect(() => {
    const handleCloudResult = (event) => {
      if (event.detail?.tournamentId !== id) return;
      setCloudReceiveStatus((current) => ({
        count: current.count + Number(event.detail?.count || 0),
        receivedAt: event.detail?.receivedAt || new Date().toISOString(),
      }));
    };
    window.addEventListener("krt_cloud_result_received", handleCloudResult);
    return () => window.removeEventListener("krt_cloud_result_received", handleCloudResult);
  }, [id]);
  const tvMatIds = Array.from(new Set([
    ...Object.values(tournament?.schedule || {}).map((item) => String(item.mat || 1)),
    ...liveServerStatus.mats.map((item) => String(item.mat_id || 1)),
  ])).sort((a, b) => Number(a) - Number(b));
  if (tvMatIds.length === 0) tvMatIds.push("1");

  const getCategoryMedalMeta = (cat) => {
    const nameLower = cat.name?.toLowerCase() || '';
    const typeLower = cat.type?.toLowerCase() || '';
    const hasTeamKeywords =
      nameLower.includes('đồng đội') ||
      nameLower.includes('hỗn hợp') ||
      nameLower.includes('team');
    const hasIndividualKeywords =
      nameLower.includes('cá nhân') ||
      nameLower.includes('individual');

    let isTeamCategory = false;
    if (hasIndividualKeywords) {
      isTeamCategory = false;
    } else if (cat.isTeam || hasTeamKeywords) {
      isTeamCategory = true;
    } else if ((cat.athletes || []).some(a => a.isTeam)) {
      isTeamCategory = true;
    }

    const type = typeLower === 'kata' || nameLower.includes('kata') ? 'kata' : 'kumite';
    return { isTeamCategory, type };
  };

  const isCategoryFinished = (cat) => {
    if (!cat) return false;
    // 1. Check manually entered results
    const saved = tournament?.categoryResults?.[cat.id];
    if (saved && saved.first && saved.first.trim() !== "") return true;

    // 2. Check bracket final match
    if (cat.bracket?.matches) {
      const bracket = cat.bracket;
      const maxRound = Math.max(...bracket.matches.map(m => m.round || 0));
      const finalMatch = bracket.matches.find(
        (m) => m.round === maxRound && !m.isBye
      );
      if (finalMatch?.winner && finalMatch.athlete1 && finalMatch.athlete2) return true;
    }
    return false;
  };

  // Filter Logic
  const getFilteredCategories = () => {
    if (!tournament?.categories) return [];
    let cats = [...tournament.categories];
    if (filterType !== "all") {
      cats = cats.filter(c => c.type === filterType);
    }
    if (filterGender !== "all") {
      cats = cats.filter(c => c.gender === filterGender);
    }
    if (filterDate !== "all") {
      cats = cats.filter(c => getCategoryScheduleAssignments(c).some((assignment) => assignment.date === filterDate));
    }
    if (filterSession !== "all") {
      cats = cats.filter(c => getCategoryScheduledSessions(c).has(filterSession));
    }
    if (filterAthleteCount === "zero") {
      cats = cats.filter(c => (c.athletes?.length || 0) === 0);
    }
    if (searchQuery.trim() !== "") {
      const q = searchQuery.toLowerCase().trim();
      cats = cats.filter(c => c.name.toLowerCase().includes(q));
    }
    return cats;
  };

  // A category can be split across multiple mats, so include every schedule entry
  // belonging to it. The session is derived from the actual assigned time instead
  // of a category setting, keeping this filter in sync with the schedule page.
  const getCategoryScheduleAssignments = (category) => {
    const schedule = tournament?.schedule || {};
    const categoryId = String(category.id);
    return Object.entries(schedule)
      .filter(([scheduleKey]) => scheduleKey === categoryId || scheduleKey.startsWith(`${categoryId}_split`))
      .map(([, assignment]) => assignment)
      .filter((assignment) => assignment && typeof assignment === "object");
  };

  const getCategoryScheduledSessions = (category) => {
    const morningEnd = tournament?.scheduleConfig?.morningEnd || "11:30";
    const [endHour, endMinute] = morningEnd.split(":").map(Number);
    const morningEndMinutes = Number.isFinite(endHour) && Number.isFinite(endMinute)
      ? endHour * 60 + endMinute
      : 11 * 60 + 30;
    const sessions = new Set();

    getCategoryScheduleAssignments(category).forEach((assignment) => {
      const [hour, minute] = String(assignment?.time || "").split(":").map(Number);
      if (!Number.isFinite(hour) || !Number.isFinite(minute)) return;
      sessions.add(hour * 60 + minute <= morningEndMinutes ? "morning" : "afternoon");
    });

    return sessions;
  };

  const restorableCategories = getFilteredCategories();

  const handleOpenCategory = (categoryId) => {
    const item = document.getElementById(`category-card-${categoryId}`);
    const saved = readSmartListState(listKey) || {};
    writeSmartListState(listKey, {
      ...saved,
      listKey,
      route: `${location.pathname}${location.search}`,
      filters: { searchQuery, filterType, filterGender, filterDate, filterSession, filterAthleteCount },
      sort: saved.sort || "default",
      page: saved.page || 1,
      loadedCount: restorableCategories.length,
      categoryIds: restorableCategories.map((item) => item.id),
      scrollY: window.scrollY,
      openedItemId: categoryId,
      itemViewportTop: item?.getBoundingClientRect().top ?? null,
      pendingRestore: true,
    });
  };

  // Restore only when this exact history entry is revisited from a child page.
  // Waiting for two animation frames ensures the filtered cards are rendered first.
  useEffect(() => {
    if (!shouldRestoreListRef.current || hasRestoredListRef.current || !tournament) return;

    const saved = readSmartListState(listKey);
    if (!saved) return;

    let secondFrame = null;
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        const item = saved.openedItemId
          ? document.getElementById(`category-card-${saved.openedItemId}`)
          : null;
        let targetY = Number(saved.scrollY) || 0;

        if (item && Number.isFinite(saved.itemViewportTop)) {
          targetY = window.scrollY + item.getBoundingClientRect().top - saved.itemViewportTop;
        }

        const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
        window.scrollTo({ top: Math.max(0, Math.min(targetY, maxScroll)), behavior: "auto" });
        hasRestoredListRef.current = true;
        writeSmartListState(listKey, {
          ...saved,
          pendingRestore: false,
          restoredAt: new Date().toISOString(),
        });
      });
    });

    return () => {
      window.cancelAnimationFrame(firstFrame);
      if (secondFrame !== null) window.cancelAnimationFrame(secondFrame);
    };
  }, [listKey, restorableCategories.length, tournament]);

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

  const filteredCategories = restorableCategories;
  const hasScheduledCategories = tournament.categories.some(
    category => getCategoryScheduledSessions(category).size > 0
  );
  const scheduledDates = [...new Set(
    tournament.categories.flatMap((category) =>
      getCategoryScheduleAssignments(category).map((assignment) => String(assignment.date || "").slice(0, 10)).filter(Boolean),
    ),
  )].sort();

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!formData.name.trim()) return;

    const submit = () => {
      dispatch({
        type: editingId ? ACTIONS.UPDATE_CATEGORY : ACTIONS.ADD_CATEGORY,
        payload: editingId
          ? { id: editingId, ...formData }
          : { tournamentId: tournament.id, ...formData },
      });
      toast.success(editingId ? "Đã cập nhật hạng mục!" : "Đã thêm hạng mục mới!");
      setFormData({
        name: "", type: "kumite", gender: "male", ageGroup: "", weightClass: "",
        isTeam: false, format: "single_elimination", bronze_mode: BRONZE_MODES.DUAL_BRONZE,
      });
      setEditingId(null);
      setShowModal(false);
    };

    if (editingId && Object.prototype.hasOwnProperty.call(formData, "bronze_mode")) {
      const existing = tournament.categories.find((category) => category.id === editingId);
      const guard = guardBronzeModeChange({
        category: existing,
        requestedMode: formData.bronze_mode,
        categoryResults: tournament.categoryResults?.[editingId],
        singleEnabled: enableSingleBronzeCore,
      });
      if (guard.status === BRONZE_MODE_CHANGE_STATUSES.NO_CHANGE) {
        const { bronze_mode: _unchangedMode, ...otherFields } = formData;
        dispatch({ type: ACTIONS.UPDATE_CATEGORY, payload: { id: editingId, ...otherFields } });
        toast.success("Đã cập nhật hạng mục!");
        setEditingId(null);
        setShowModal(false);
        return;
      }
      if (!guard.ok) {
        toast.error("Không thể đổi chế độ HCĐ: " + guard.status);
        return;
      }
      if (guard.status === BRONZE_MODE_CHANGE_STATUSES.CONFIRM_BRACKET_EXISTS) {
        setConfirmDialog({
          open: true,
          message: "Nội dung đã có sơ đồ. Đổi chế độ HCĐ nhưng giữ nguyên cây trận chính?",
          onConfirm: () => {
            setConfirmDialog({ open: false, message: "", onConfirm: null });
            submit();
          },
        });
        return;
      }
    }
    submit();
  };
  const handleDeleteCategory = (categoryId) => {
    setConfirmDialog({
      open: true,
      message: "Bạn có chắc muốn xóa hạng mục này?",
      onConfirm: () => {
        dispatch({ type: ACTIONS.DELETE_CATEGORY, payload: categoryId });
        setConfirmDialog({ open: false, message: "", onConfirm: null });
      },
    });
  };

  const getTotalAthletes = () => {
    return tournament.categories.reduce(
      (sum, cat) => sum + (cat.athletes?.length || 0),
      0
    );
  };

  // Statistics helpers
  const getClubs = () => {
    const clubs = new Set();
    tournament.categories?.forEach((c) => {
      c.athletes?.forEach((a) => {
        if (a.club) clubs.add(a.club.trim());
      });
    });
    return clubs;
  };


  const getGenderCount = (gender) => {
    let count = 0;
    tournament.categories.forEach((cat) => {
      (cat.athletes || []).forEach((a) => {
        if (a.gender === gender) count++;
      });
    });
    return count;
  };

  const isMedalEligibleCategory = (cat) => {
    return isCategoryDrawEligible(cat, tournament);
  };

  const getEstimatedMedals = (categories = tournament.categories) => {
    let gold = 0, silver = 0, bronze = 0;
    const splitSettings = tournament.splitSettings || { enabled: false, threshold: 20 };

    categories.forEach((cat) => {
      const { isTeamCategory } = getCategoryMedalMeta(cat);
      
      // Calculate how many sets of medals are awarded (accounts for Sigma splits)
      let setsCount = 1;
      const threshold = splitSettings.threshold || 20;
      const athleteCount = cat.athletes?.length || 0;

      if (cat.sigmaSplitEnabled === false) {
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

  const estimatedMedals = getEstimatedMedals();
  const eligibleMedalCategories = tournament.categories.filter(
    isMedalEligibleCategory
  );
  const actualMedals = getEstimatedMedals(eligibleMedalCategories);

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

  // --- KRT Export Logic ---
  const [showKrtModal, setShowKrtModal] = useState(false);
  const [krtFormData, setKrtFormData] = useState({
    startTime: "",
    endTime: "",
    events: [],
  });
  const [newEvent, setNewEvent] = useState({
    name: "",
    gender: "any",
    type: "kumite",
    weightMin: "",
    weightMax: "",
  });

  const handleOpenKrtModal = () => {
    const events = (tournament.categories || []).map((cat) => ({
      id: cat.id,
      name: cat.name,
      gender: cat.gender || "any",
      type: cat.type || "kumite",
      weightMin: cat.weightMin,
      weightMax: cat.weightMax,
    }));

    // Default times
    const now = new Date();
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const nextWeek = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    setKrtFormData({
      startTime: tomorrow.toISOString().slice(0, 16),
      endTime: nextWeek.toISOString().slice(0, 16),
      events,
    });
    setShowKrtModal(true);
  };

  const handleAddEvent = () => {
    if (!newEvent.name.trim()) return;
    const event = {
      id: crypto.randomUUID(),
      ...newEvent,
      weightMin: newEvent.weightMin
        ? parseFloat(newEvent.weightMin)
        : undefined,
      weightMax: newEvent.weightMax
        ? parseFloat(newEvent.weightMax)
        : undefined,
    };
    setKrtFormData((prev) => ({ ...prev, events: [...prev.events, event] }));
    setNewEvent({
      name: "",
      gender: "any",
      type: "kumite",
      weightMin: "",
      weightMax: "",
    });
  };

  const handleRemoveEvent = (eventId) => {
    setKrtFormData((prev) => ({
      ...prev,
      events: prev.events.filter((e) => e.id !== eventId),
    }));
  };

  const handleExportKrt = async () => {
    const krtData = createKrtData({
      id: tournament.id,
      name: tournament.name,
      events: krtFormData.events,
      startTime: new Date(krtFormData.startTime).toISOString(),
      endTime: new Date(krtFormData.endTime).toISOString(),
    });

    const validation = validateKrtData(krtData);
    if (!validation.valid) {
      alert("Lỗi:\n" + validation.errors.join("\n"));
      return;
    }

    const content = encodeKrtFile(krtData);
    const suggestedName = `${tournament.name.replace(
      /[^a-zA-Z0-9\u00C0-\u1EF9]/g,
      "_"
    )}.krt`;

    try {
      if (window.electronAPI?.saveKrtFile) {
        const result = await window.electronAPI.saveKrtFile(
          content,
          suggestedName
        );
        if (result.success) {
          alert("Đã xuất file .krt thành công!");
          setShowKrtModal(false);
        } else if (!result.canceled) alert("Lỗi: " + result.error);
      } else {
        const blob = new Blob([content], { type: "application/octet-stream" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = suggestedName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        alert("Đã xuất file .krt thành công!");
        setShowKrtModal(false);
      }
    } catch (error) {
      alert("Lỗi xuất file: " + error.message);
    }
  };

  // --- KMatch Export Logic ---
  const [showKmatchModal, setShowKmatchModal] = useState(false);
  const [kmatchSettings, setKmatchSettings] = useState({
    scoringEnabled: true,
    startTime: "",
    endTime: "",
  });

  const handleOpenKmatchModal = () => {
    const now = new Date();
    const nextWeek = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    setKmatchSettings({
      scoringEnabled: true,
      startTime: now.toISOString().slice(0, 16),
      endTime: nextWeek.toISOString().slice(0, 16),
    });
    setShowKmatchModal(true);
  };

  const handleExportKmatch = async () => {
    try {
      const kmatchData = createKmatchData(
        tournament,
        tournament.categories || [],
        kmatchSettings
      );
      const suggestedName = `match_${tournament.id.slice(0, 6)}.kmatch`;
      const result = await saveKmatchFile(kmatchData, suggestedName);

      if (result.success) {
        alert("Đã xuất file chấm điểm (.kmatch) thành công!");
        setShowKmatchModal(false);
      } else if (!result.canceled) alert("Lỗi xuất file: " + result.error);
    } catch (error) {
      alert("Lỗi: " + error.message);
    }
  };

  const handleExportAllPDF = async () => {
    const categoriesWithBracket = tournament.categories.filter((c) => c.bracket);
    if (categoriesWithBracket.length === 0) {
      alert("Chưa có hạng mục nào đã bốc thăm!");
      return;
    }
    setExportSelectedIds(categoriesWithBracket.map(c => c.id));
    setShowExportPDFModal(true);
  };

  const handleExportSelectedPDF = async () => {
    if (exportingPDF) return;
    const categoriesToExport = tournament.categories
      .filter(c => exportSelectedIds.includes(c.id) && c.bracket)
      .map((category) => {
        if (!isTeamCategoryMeta(category)) return category;
        return {
          ...category,
          bracket: syncTeamBracketMembers(
            category.bracket,
            category.athletes || [],
            category,
            tournament
          ),
        };
      });
    if (categoriesToExport.length === 0) {
      alert("Vui lòng chọn ít nhất một hạng mục đã bốc thăm!");
      return;
    }

    setExportingPDF(true);
    setExportPDFProgress({ percent: 0, label: "Đang chuẩn bị PDF..." });
    try {
      const splitSettings = tournament.splitSettings || { enabled: false, threshold: 20 };
      const sponsorLogos = tournament.sponsorLogos || null;

      // PDF order: youngest to oldest; within each age group:
      // Kata individual men/women, Kata team men/women, Kata mixed,
      // Kumite individual (lightest to heaviest), then Kumite team.
      const sorted = [...categoriesToExport].sort(compareCategoriesForPDF);

      await exportAllBracketsToPDF(
        sorted,
        tournament.name,
        null,
        tournament.schedule || null,
        splitSettings,
        sponsorLogos,
        (progress) => setExportPDFProgress(progress),
        { hideTeamMembers: Boolean(tournament.hideTeamMembers) }
      );
      setShowExportPDFModal(false);
      toast.success(`Đã xuất PDF tổng hợp ${sorted.length} sơ đồ`);
    } catch (error) {
      toast.error("Không thể xuất PDF: " + error.message);
    } finally {
      setExportingPDF(false);
      setExportPDFProgress({ percent: 0, label: "" });
    }
  };

  // ===== SIGMA THEO CLB =====
  // Extract all unique clubs from categories that have brackets
  const getClubsFromBrackets = () => {
    const clubMap = new Map(); // clubName -> Set of categoryIds
    (tournament.categories || []).forEach(cat => {
      if (!cat.bracket) return;
      (cat.athletes || []).forEach(a => {
        const club = (a.club || '').trim() || 'Không rõ CLB';
        if (!clubMap.has(club)) clubMap.set(club, new Set());
        clubMap.get(club).add(cat.id);
      });
    });
    return [...clubMap.entries()]
      .map(([name, catIds]) => ({ name, catIds: [...catIds] }))
      .sort((a, b) => a.name.localeCompare(b.name, 'vi'));
  };

  const handleOpenClubSigmaModal = () => {
    const clubs = getClubsFromBrackets();
    const initSelected = {};
    clubs.forEach(c => { initSelected[c.name] = true; });
    setClubSigmaSelectedClubs(initSelected);
    setClubSigmaCategoryOverrides({});
    setClubSigmaSelectedClub(clubs.length > 0 ? clubs[0] : null);
    setShowClubSigmaModal(true);
  };

  const handleToggleClubCheck = (clubName, e) => {
    if (e) e.stopPropagation();
    setClubSigmaSelectedClubs(prev => ({
      ...prev,
      [clubName]: !prev[clubName]
    }));
  };

  const handleToggleAllClubs = () => {
    const clubs = getClubsFromBrackets();
    const allChecked = clubs.length > 0 && clubs.every(c => !!clubSigmaSelectedClubs[c.name]);
    const nextState = {};
    clubs.forEach(c => { nextState[c.name] = !allChecked; });
    setClubSigmaSelectedClubs(nextState);
  };

  const handleSelectClubForSigma = (club) => {
    setClubSigmaSelectedClub(club);
  };

  const isCategorySelectedForClub = (clubName, catId) => {
    if (!clubName) return true;
    const overrides = clubSigmaCategoryOverrides[clubName];
    if (overrides && Object.prototype.hasOwnProperty.call(overrides, catId)) {
      return overrides[catId];
    }
    return true; // Default checked
  };

  const handleToggleCategoryForClub = (clubName, catId) => {
    if (!clubName) return;
    setClubSigmaCategoryOverrides(prev => {
      const currentClubOverrides = prev[clubName] || {};
      const currentVal = isCategorySelectedForClub(clubName, catId);
      return {
        ...prev,
        [clubName]: {
          ...currentClubOverrides,
          [catId]: !currentVal
        }
      };
    });
  };

  const handleSelectAllCategoriesForClub = (club, checkAll) => {
    if (!club) return;
    setClubSigmaCategoryOverrides(prev => {
      const newOverrides = {};
      club.catIds.forEach(id => { newOverrides[id] = checkAll; });
      return {
        ...prev,
        [club.name]: newOverrides
      };
    });
  };

  const handleExportClubSigma = async () => {
    if (exportingClubSigma) return;
    const allClubs = getClubsFromBrackets();
    const selectedClubs = allClubs.filter(c => !!clubSigmaSelectedClubs[c.name]);

    if (selectedClubs.length === 0) {
      toast.error('Vui lòng tích chọn ít nhất một CLB!');
      return;
    }

    setExportingClubSigma(true);
    setClubSigmaProgress({ percent: 0, label: `Đang chuẩn bị xuất ${selectedClubs.length} file PDF...` });

    try {
      const splitSettings = tournament.splitSettings || { enabled: false, threshold: 20 };
      const sponsorLogos = tournament.sponsorLogos || null;
      const batches = [];

      for (let i = 0; i < selectedClubs.length; i++) {
        const club = selectedClubs[i];
        const overrides = clubSigmaCategoryOverrides[club.name];
        const catIdsToExport = club.catIds.filter(id => {
          if (overrides && Object.prototype.hasOwnProperty.call(overrides, id)) {
            return overrides[id];
          }
          return true;
        });

        if (catIdsToExport.length === 0) continue;

        const categoriesToExport = tournament.categories
          .filter(c => catIdsToExport.includes(c.id) && c.bracket)
          .map(category => {
            if (!isTeamCategoryMeta(category)) return category;
            return {
              ...category,
              bracket: syncTeamBracketMembers(category.bracket, category.athletes || [], category, tournament),
            };
          });

        if (categoriesToExport.length === 0) continue;

        const safeClubName = club.name.replace(/[/\\:*?"<>|]/g, '_');
        batches.push({
          filename: `${safeClubName}_sigma.pdf`,
          categories: [...categoriesToExport].sort(compareCategoriesForPDF),
          tournamentName: tournament.name,
        });
      }

      if (batches.length === 0) {
        toast.error("Không có nội dung nào hợp lệ để xuất!");
        return;
      }

      const safeTournamentName = (tournament.name || "Giai_dau").replace(/[/\\:*?"<>|]/g, "_");
      const folderName = `${safeTournamentName}_Sigma_CLB`;

      const result = await exportBatchBracketsToFolder(
        batches,
        folderName,
        tournament.schedule || null,
        splitSettings,
        sponsorLogos,
        (p) => setClubSigmaProgress(p),
        { hideTeamMembers: Boolean(tournament.hideTeamMembers) }
      );

      if (result?.canceled) {
        toast.info("Đã hủy chọn thư mục xuất PDF.");
        return;
      }

      if (!result?.success) {
        toast.error("Không thể xuất PDF: " + (result?.error || "Lỗi không xác định"));
        return;
      }

      const locationNote = result.directoryPath ? ` vào thư mục ${result.directoryPath}` : "";
      toast.success(`🎉 Đã xuất ${result.fileCount || batches.length} file PDF Sigma${locationNote}!`);
      setShowClubSigmaModal(false);
    } catch (err) {
      toast.error('Không thể xuất PDF: ' + err.message);
    } finally {
      setExportingClubSigma(false);
      setClubSigmaProgress({ percent: 0, label: '' });
    }
  };

  const applyBulkFilter = (filters) => {
    const filtered = tournament.categories.filter(c => {
      if (!c.bracket) return false;
      const matchesType = filters.type === 'all' || c.type === filters.type;
      const isTeam = c.isTeam || c.name.toLowerCase().includes('đồng đội') || c.name.toLowerCase().includes('hỗn hợp');
      const matchesFormat = filters.format === 'all' || (filters.format === 'team' ? isTeam : !isTeam);
      const matchesGender = filters.gender === 'all' || c.gender === filters.gender;
      return matchesType && matchesFormat && matchesGender;
    });
    setExportSelectedIds(filtered.map(f => f.id));
  };

  const handleImportCategories = async (e) => {
    const file = e.target.files[0];
    if (!file) return;

    try {
      const { categories, errors } = await parseCategoriesExcel(file);

      if (!enableSingleBronzeCore && categories.some((category) => category.bronze_mode === BRONZE_MODES.SINGLE_BRONZE)) {
        alert("Không thể import SINGLE_BRONZE: tính năng đang tắt trong bản chạy này.");
        e.target.value = "";
        return;
      }

      if (errors.length > 0) {
        alert("Có lỗi khi đọc file:\n" + errors.join("\n"));
      }

      if (categories.length > 0) {
        dispatch({
          type: ACTIONS.IMPORT_CATEGORIES,
          payload: {
            tournamentId: tournament.id,
            categories,
          },
        });
        alert(`Đã import ${categories.length} hạng mục thành công!`);
      } else {
        alert("Không tìm thấy hạng mục nào trong file.");
      }
    } catch (error) {
      alert("Lỗi: " + error.message);
    }

    // Reset file input
    e.target.value = "";
  };

  const handleDownloadTemplate = () => {
    generateCategoriesTemplate();
  };

  const handleDownloadAthleteTemplate = async () => {
    if (!tournament?.categories?.length) {
      toast.warning("Vui lòng tạo hạng mục trước khi tải mẫu VĐV.");
      return;
    }

    try {
      const result = await downloadAthleteImportTemplate({
        tournamentName: tournament.name,
        isSchoolTournament: Boolean(tournament.isSchoolTournament),
        events: tournament.categories.map((cat) => ({
          id: cat.id,
          name: cat.name,
          type: cat.type,
          gender: cat.gender,
          ageGroup: cat.ageGroup,
          minAge: cat.minAge,
          maxAge: cat.maxAge,
          isTeam: isTeamCategoryMeta(cat),
        })),
      });

      if (result?.canceled) return;
      if (result?.success === false) {
        toast.error(result.error || "Không thể tải mẫu VĐV.");
        return;
      }
      toast.success("Đã tạo mẫu VĐV CLB!");
    } catch (error) {
      toast.error("Không thể tải mẫu VĐV: " + error.message);
    }
  };

  // ====== Import VĐV từ nhiều file CLB ======
  const clubFileInputRef = useRef(null);
  const [importingClub, setImportingClub] = useState(false);
  const [clubImportResult, setClubImportResult] = useState(null);

  const handleImportFromClubs = async (e) => {
    const files = Array.from(e.target.files);
    if (!files.length) return;

    setImportingClub(true);
    const allResults = [];
    const allErrors = [];

    for (const file of files) {
      try {
        const { athletes, errors, clubName, coachName, teamLeaderName, additionalCoaches } = await parseCoachExcelFile(file);
        if (errors.length > 0) {
          allErrors.push(...errors.map((err) => `[${file.name}] ${err}`));
        }
        allResults.push({
          fileName: file.name,
          clubName: clubName || file.name,
          coachName,
          teamLeaderName,
          additionalCoaches,
          athletes,
        });
      } catch (error) {
        allErrors.push(`[${file.name}] ${error.message}`);
      }
    }

    // Match athletes to categories
    let totalMatched = 0;
    let totalUnmatched = 0;
    const matchDetails = [];
    const unmatchedAthletes = [];

    for (const result of allResults) {
      for (const athlete of result.athletes) {
        // Try to match by event name
        const matchedCategory = tournament.categories.find((cat) => {
          if (!athlete.eventName) return false;
          const catName = cat.name.toLowerCase();
          const evName = athlete.eventName.toLowerCase();
          return catName === evName || catName.includes(evName) || evName.includes(catName);
        });

        if (matchedCategory) {
          matchDetails.push({
            athlete,
            categoryId: matchedCategory.id,
            categoryName: matchedCategory.name,
            clubName: result.clubName,
          });
          totalMatched++;
        } else {
          unmatchedAthletes.push({
            ...athlete,
            clubName: result.clubName,
            fileName: result.fileName,
          });
          totalUnmatched++;
        }
      }
    }

    setClubImportResult({
      totalFiles: files.length,
      totalAthletes: totalMatched + totalUnmatched,
      totalMatched,
      totalUnmatched,
      matchDetails,
      unmatchedAthletes,
      errors: allErrors,
      results: allResults,
    });

    setImportingClub(false);
    e.target.value = "";
  };

  const handleConfirmClubImport = () => {
    if (!clubImportResult) return;

    // Dispatch update for club registrations based on parsed coach names & team leaders
    const existingRegs = tournament.clubRegistrations || {};
    let newRegs = { ...existingRegs };
    let regsUpdated = false;

    clubImportResult.results.forEach(result => {
       const cName = result.clubName || result.fileName;
       if (!newRegs[cName]) {
          newRegs[cName] = { coaches: [], teamLeader: '' };
       }
       
       if (result.coachName && !newRegs[cName].coaches.includes(result.coachName)) {
           newRegs[cName].coaches.push(result.coachName);
           regsUpdated = true;
       }
       if (result.additionalCoaches && result.additionalCoaches.length > 0) {
           result.additionalCoaches.forEach(hm => {
               if (!newRegs[cName].coaches.includes(hm)) {
                   newRegs[cName].coaches.push(hm);
                   regsUpdated = true;
               }
           });
       }
       if (result.teamLeaderName && !newRegs[cName].teamLeader) {
           newRegs[cName].teamLeader = result.teamLeaderName;
           regsUpdated = true;
       }
    });

    if (regsUpdated) {
        dispatch({
          type: ACTIONS.UPDATE_CLUB_REGISTRATIONS,
          payload: {
             tournamentId: tournament.id,
             clubRegistrations: newRegs
          }
        });
    }

    // Group by categoryId
    const grouped = {};
    for (const item of clubImportResult.matchDetails) {
      if (!grouped[item.categoryId]) {
        grouped[item.categoryId] = [];
      }
      grouped[item.categoryId].push(item.athlete);
    }

    // Dispatch IMPORT_ATHLETES for each category
    for (const [categoryId, athletes] of Object.entries(grouped)) {
      dispatch({
        type: ACTIONS.IMPORT_ATHLETES,
        payload: { categoryId, athletes },
      });
    }

    alert(`Đã import thành công ${clubImportResult.totalMatched} VĐV vào ${Object.keys(grouped).length} hạng mục!`);
    setClubImportResult(null);
  };

  // === Bulk Draw ===
  const isTeamCategoryForDraw = (cat) => isTeamCategoryMeta(cat);


  const canBulkDrawCategory = (cat, allowTwo = allowTwoParticipantsDraw) => {
    if (cat.bracket) return false;
    return isCategoryDrawEligible(cat, tournament, allowTwo ? 2 : 3);
  };

  // ===== SIGMA THEO SÀN =====
  const getSigmaSplitCount = (category) => {
    const athleteCount = category.athletes?.length || 0;
    const splitSettings = tournament.splitSettings || { enabled: false, threshold: 20 };
    const threshold = splitSettings.threshold || 20;
    if (category.sigmaCount && category.sigmaCount > 1) return category.sigmaCount;
    if (category.sigmaSplitEnabled === false) return 1;
    if (category.sigmaSplitEnabled === true) {
      if (athleteCount <= 1) return 1;
      return Math.max(2, Math.floor(athleteCount / threshold));
    }
    if (!splitSettings.enabled || athleteCount <= threshold) return 1;
    return Math.max(2, Math.floor(athleteCount / threshold));
  };

  const getMatSigmaGroups = () => {
    const groups = new Map();
    const schedule = tournament.schedule || {};

    (tournament.categories || []).forEach((category) => {
      if (!category.bracket) return;
      const splitCount = getSigmaSplitCount(category);

      for (let splitIndex = 0; splitIndex < splitCount; splitIndex++) {
        const splitSchedule = splitCount > 1
          ? schedule[`${category.id}_split${splitIndex}`]
          : null;
        const assignment = splitSchedule || schedule[category.id];
        if (!assignment || assignment.mat === undefined || assignment.mat === null || assignment.mat === '') {
          continue;
        }

        const mat = String(assignment.mat);
        if (!groups.has(mat)) {
          groups.set(mat, { mat, entries: new Map(), pageCount: 0 });
        }
        const group = groups.get(mat);
        if (!group.entries.has(category.id)) group.entries.set(category.id, new Set());
        group.entries.get(category.id).add(splitIndex);
        group.pageCount += 1;
      }
    });

    return [...groups.values()].sort((a, b) =>
      String(a.mat).localeCompare(String(b.mat), 'vi', { numeric: true })
    );
  };

  const handleOpenMatSigmaModal = () => {
    const matGroups = getMatSigmaGroups();
    if (matGroups.length === 0) {
      toast.warning('Chưa có sơ đồ nào được xếp sàn. Vui lòng xếp lịch thi đấu trước!');
      return;
    }
    setMatSigmaSelectedMats(Object.fromEntries(matGroups.map(group => [group.mat, true])));
    setShowMatSigmaModal(true);
  };

  const handleToggleAllMatSigma = () => {
    const matGroups = getMatSigmaGroups();
    const allSelected = matGroups.length > 0 && matGroups.every(group => !!matSigmaSelectedMats[group.mat]);
    setMatSigmaSelectedMats(Object.fromEntries(matGroups.map(group => [group.mat, !allSelected])));
  };

  const handleExportMatSigma = async () => {
    if (exportingMatSigma) return;
    const selectedGroups = getMatSigmaGroups().filter(group => !!matSigmaSelectedMats[group.mat]);
    if (selectedGroups.length === 0) {
      toast.error('Vui lòng chọn ít nhất một sàn!');
      return;
    }

    setExportingMatSigma(true);
    setMatSigmaProgress({ percent: 0, label: `Đang chuẩn bị xuất ${selectedGroups.length} file PDF...` });
    let successCount = 0;

    try {
      const splitSettings = tournament.splitSettings || { enabled: false, threshold: 20 };
      const sponsorLogos = tournament.sponsorLogos || null;

      for (let index = 0; index < selectedGroups.length; index++) {
        const group = selectedGroups[index];
        const basePercent = Math.round((index / selectedGroups.length) * 100);
        const categoriesToExport = tournament.categories
          .filter(category => category.bracket && group.entries.has(category.id))
          .map(category => {
            const exportCategory = isTeamCategoryMeta(category)
              ? {
                  ...category,
                  bracket: syncTeamBracketMembers(
                    category.bracket,
                    category.athletes || [],
                    category,
                    tournament
                  ),
                }
              : { ...category };
            return {
              ...exportCategory,
              exportSplitIndexes: [...group.entries.get(category.id)].sort((a, b) => a - b),
            };
          })
          .sort((categoryA, categoryB) => {
            const getFirstAssignment = (category) => {
              const splitIndexes = group.entries.get(category.id) || new Set([0]);
              return [...splitIndexes]
                .map(splitIndex => tournament.schedule?.[`${category.id}_split${splitIndex}`] || tournament.schedule?.[category.id])
                .filter(Boolean)
                .sort((a, b) =>
                  String(a.date || '').localeCompare(String(b.date || '')) ||
                  String(a.time || '').localeCompare(String(b.time || '')) ||
                  (Number(a.order) || 0) - (Number(b.order) || 0)
                )[0] || {};
            };
            const assignmentA = getFirstAssignment(categoryA);
            const assignmentB = getFirstAssignment(categoryB);
            return String(assignmentA.date || '').localeCompare(String(assignmentB.date || '')) ||
              String(assignmentA.time || '').localeCompare(String(assignmentB.time || '')) ||
              (Number(assignmentA.order) || 0) - (Number(assignmentB.order) || 0) ||
              compareCategoriesForPDF(categoryA, categoryB);
          });

        const safeMatName = String(group.mat).replace(/[/\\:*?"<>|]/g, '_');
        setMatSigmaProgress({
          percent: basePercent,
          label: `[${index + 1}/${selectedGroups.length}] Đang xuất Sàn ${group.mat}...`,
        });

        await exportAllBracketsToPDF(
          categoriesToExport,
          tournament.name,
          `San_${safeMatName}_sigma.pdf`,
          tournament.schedule || null,
          splitSettings,
          sponsorLogos,
          (progress) => {
            const stepPercent = Math.round(((progress.percent || 0) / 100) * (100 / selectedGroups.length));
            setMatSigmaProgress({
              percent: Math.min(99, basePercent + stepPercent),
              label: `[${index + 1}/${selectedGroups.length}] Sàn ${group.mat}: ${progress.label || ''}`,
            });
          },
          { hideTeamMembers: Boolean(tournament.hideTeamMembers) }
        );
        successCount += 1;
      }

      toast.success(`Đã xuất thành công ${successCount} file PDF Sigma theo sàn!`);
      setShowMatSigmaModal(false);
    } catch (error) {
      toast.error('Không thể xuất PDF: ' + error.message);
    } finally {
      setExportingMatSigma(false);
      setMatSigmaProgress({ percent: 0, label: '' });
    }
  };

  const handleAllowTwoParticipantsDraw = (enabled) => {
    setAllowTwoParticipantsDraw(enabled);
    dispatch({
      type: ACTIONS.UPDATE_TOURNAMENT,
      payload: {
        id: tournament.id,
        drawSettings: {
          ...(tournament.drawSettings || {}),
          minimumParticipants: enabled ? 2 : 3,
        },
      },
    });
    setBulkDrawSelection((currentSelection) => {
      const nextSelection = { ...currentSelection };
      tournament.categories.forEach((cat) => {
        const canDraw = canBulkDrawCategory(cat, enabled);
        if (!canDraw) nextSelection[cat.id] = false;
        else if (enabled) nextSelection[cat.id] = true;
      });
      return nextSelection;
    });
  };

  const handleOpenBulkDraw = () => {
    const cats = tournament.categories || [];
    const selection = {};
    cats.forEach(cat => {
      selection[cat.id] = canBulkDrawCategory(cat);
    });
    setBulkDrawSelection(selection);
    setBulkDrawResults(null);
    setBulkDrawCountdown(30);
    setShowBulkDrawModal(true);
  };

  const handleBulkDraw = async () => {
    const cats = tournament.categories.filter(cat => bulkDrawSelection[cat.id] && canBulkDrawCategory(cat));
    if (cats.length === 0) {
      toast.error("Vui lòng chọn ít nhất một nội dung!");
      return;
    }

    setBulkDrawing(true);
    const loadingStartedAt = Date.now();
    setBulkDrawCountdown(30);
    const countdownTimer = window.setInterval(() => {
      const elapsedSeconds = Math.floor((Date.now() - loadingStartedAt) / 1000);
      setBulkDrawCountdown(Math.max(0, 30 - elapsedSeconds));
    }, 250);

    // Give React a chance to paint the loading state before generating brackets.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const results = { success: [], failed: [], skipped: [] };

    for (const cat of cats) {
      const isTeamCategory = isTeamCategoryForDraw(cat);
      const athleteCount = (cat.athletes || []).length;

      if (isTeamCategory) {
        // Team category: group by club
        const teams = getTeamsFromAthletes(cat.athletes || [], cat, tournament);
        const minTeams = allowTwoParticipantsDraw ? 2 : 3;
        if (teams.length < minTeams) {
          results.skipped.push({ name: cat.name, reason: `Chỉ có ${teams.length} đội (cần ≥ ${minTeams} đội)` });
          continue;
        }
        try {
          const bracket = generateBracket(teams, { format: cat.format });
          bracket.isTeamBracket = true;
          dispatch({
            type: ACTIONS.SET_BRACKET,
            payload: { categoryId: cat.id, bracket },
          });
          results.success.push({ categoryId: cat.id, id: cat.id, name: cat.name, athletes: `${teams.length} đội` });
        } catch (error) {
          results.failed.push({ name: cat.name, error: error.message });
        }
      } else {
        // Individual category
        const minAthletes = allowTwoParticipantsDraw ? 2 : 3;
        if (athleteCount < minAthletes) {
          results.skipped.push({ name: cat.name, reason: `Chỉ có ${athleteCount} VĐV (cần ≥ ${minAthletes})` });
          continue;
        }

        // Check if all athletes are from the same club, but still allow drawing when the minimum is met.
        const clubs = new Set(cat.athletes.map(a => (a.club || '').trim().toLowerCase()).filter(Boolean));
        if (clubs.size === 1 && athleteCount >= minAthletes) {
          // Still allow but note it
        }

        try {
          const bracket = generateBracket(cat.athletes, { format: cat.format });
          dispatch({
            type: ACTIONS.SET_BRACKET,
            payload: { categoryId: cat.id, bracket },
          });
          results.success.push({ categoryId: cat.id, id: cat.id, name: cat.name, athletes: athleteCount });
        } catch (error) {
          results.failed.push({ name: cat.name, error: error.message });
        }
      }
    }

    // Giữ màn hình bốc thăm trong đủ 30 giây theo yêu cầu.
    const remainingLoadingTime = Math.max(0, 30000 - (Date.now() - loadingStartedAt));
    if (remainingLoadingTime > 0) {
      await new Promise(resolve => setTimeout(resolve, remainingLoadingTime));
    }

    window.clearInterval(countdownTimer);
    setBulkDrawCountdown(0);
    setBulkDrawing(false);
    setBulkDrawResults(results);
    toast.success(`Đã bốc thăm ${results.success.length}/${cats.length} nội dung`);
  };

  const handleReviewBulkDrawCategory = (categoryIdOrObject) => {
    let targetCatId = typeof categoryIdOrObject === "string" ? categoryIdOrObject : categoryIdOrObject?.categoryId || categoryIdOrObject?.id;
    if (!targetCatId && categoryIdOrObject?.name) {
      const found = tournament?.categories?.find(c => c.name === categoryIdOrObject.name);
      if (found) targetCatId = found.id;
    }

    if (!targetCatId) {
      toast.error("Không tìm thấy nội dung để review!");
      return;
    }

    setShowBulkDrawModal(false);
    navigate(`/bracket/${targetCatId}`, {
      state: { ...location.state, reviewSigma: true, reviewSource: "bulk-draw" },
    });
  };

  // Do not pass canBulkDrawCategory directly to filter: Array.filter supplies
  // the item index as argument #2, which would be mistaken for allowTwo.
  const bulkDrawableCategories = tournament.categories.filter((cat) =>
    canBulkDrawCategory(cat)
  );
  const drawableCount = bulkDrawableCategories.length;
  const handlePublishTournament = async () => {
      if (!linkStartTime || !linkEndTime) {
    toast.error("Vui lòng nhập đủ thời gian bắt đầu và kết thúc.");
    return;
  }
  if (new Date(linkEndTime) <= new Date(linkStartTime)) {
    toast.error("Thời gian kết thúc phải sau thời gian bắt đầu.");
    return;
  }
  setPublishing(true);
    try {
      const result = await publishTournament(tournament, linkStartTime, linkEndTime);
      if (result.success) {
        setPublishedSlug(result.slug);
        setShowLinkModal(true);
        toast.success("Đã cài đặt link đăng ký trực tiếp!");
      } else {
        toast.error("Lỗi: " + result.message);
      }
    } catch (err) {
      toast.error("Lỗi xuất bản: " + err.message);
    } finally {
      setPublishing(false);
    }
  };

  const handleUnpublishTournament = async () => {
    if (!window.confirm("Bạn có chắc chắn muốn xóa link đăng ký này? Link sẽ không còn truy cập được nữa.")) return;
    
    setPublishing(true);
    try {
      const result = await unpublishTournament(tournament.id);
      if (result.success) {
        setPublishedSlug("");
        setShowLinkModal(false);
        toast.success("Đã xóa link đăng ký!");
      } else {
        toast.error("Lỗi: " + result.message);
      }
    } catch (err) {
      toast.error("Lỗi xóa link: " + err.message);
    } finally {
      setPublishing(false);
    }
  };

  const alreadyDrawnCount = tournament.categories.filter(c => c.bracket).length;
  return (
    <div className="page tournament-page">
      <div className="container">
        <nav className="breadcrumb">
          <Link to="/admin" className="back-link">
            ← Quay lại
          </Link>
          <span className="breadcrumb-separator">|</span>
          <Link to="/admin">Quản lý giải đấu</Link>
          <span>/</span>
          <span>{tournament.name}</span>
        </nav>

        <header className="page-header">
          <div>
            <h1 className="page-title">
              <img src={appIcon} alt="" className="page-title-logo" />
              {tournament.name}
            </h1>
            <div className="tournament-meta">
              <span>
                📅 {new Date(tournament.date).toLocaleDateString("vi-VN")}
              </span>
              {tournament.location && <span>📍 {tournament.location}</span>}
            </div>
          </div>
        </header>

        {/* ===== ACTION TOOLBAR - UNIFORM GRID ===== */}
        <div className="tournament-actions-toolbar">
          <button
            className="tournament-action-btn action-export"
            onClick={() => setShowFormsModal(true)}
            title="Tải các biểu mẫu đăng ký thi đấu (PDF)"
          >
            <span className="action-icon">📝</span>
            <span className="action-label">Biểu<br/>mẫu</span>
          </button>

          <button
            className={`tournament-action-btn action-export ${activeHint === "export_kmatch" ? "hint-pulse" : ""}`}
            onClick={() => { handleOpenKmatchModal(); clearHint(); }}
            title="Xuất file chấm điểm cho Thư ký"
          >
            <span className="action-icon">🎯</span>
            <span className="action-label">Xuất<br/>(.kmatch)</span>
          </button>

          {tournament.categories.filter((c) => c.bracket).length > 0 && (
            <button
              className={`tournament-action-btn action-export ${activeHint === "publish_bracket" ? "hint-pulse" : ""}`}
              onClick={() => { handleExportAllPDF(); clearHint(); }}
            >
              <span className="action-icon">📄</span>
              <span className="action-label">Xuất tất cả<br/>PDF</span>
            </button>
          )}

          {tournament.categories.filter((c) => c.bracket).length > 0 && (
            <button
              className="tournament-action-btn action-export"
              onClick={handleOpenClubSigmaModal}
              title="Xuất file PDF sigma riêng cho từng CLB"
            >
              <span className="action-icon">🏛️</span>
              <span className="action-label">Sigma<br/>Theo CLB</span>
            </button>
          )}

          {tournament.categories.filter((c) => c.bracket).length > 0 && (
            <button
              className="tournament-action-btn action-export"
              onClick={handleOpenMatSigmaModal}
              title="Xuất file PDF Sigma riêng cho từng sàn theo lịch thi đấu"
            >
              <span className="action-icon">🥋</span>
              <span className="action-label">Sigma<br/>Theo Sàn</span>
            </button>
          )}

          <button
            className={`tournament-action-btn action-export ${activeHint === "create_category" ? "hint-pulse" : ""}`}
            onClick={() => { handleDownloadTemplate(); clearHint(); }}
          >
            <span className="action-icon">📥</span>
            <span className="action-label">Tải mẫu hạng mục <br/>Excel</span>
          </button>

          <label className={`tournament-action-btn action-import ${activeHint === "create_category" ? "hint-pulse" : ""}`} style={{ cursor: "pointer" }} onClick={() => clearHint()}>
            <span className="action-icon">📤</span>
            <span className="action-label">Import hạng mục từ Excel</span>
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx,.xls"
              onChange={handleImportCategories}
              style={{ display: "none" }}
            />
          </label>

          <button
            className="tournament-action-btn action-export"
            onClick={() => { handleDownloadAthleteTemplate(); clearHint(); }}
            title="Tải mẫu nhập VĐV có danh sách chọn theo hạng mục của giải"
          >
            <span className="action-icon">📥</span>
            <span className="action-label">Mẫu VĐV<br/>CLB</span>
          </button>

          <label className={`tournament-action-btn action-import ${activeHint === "import_athletes" ? "hint-pulse" : ""}`} style={{ cursor: "pointer" }} onClick={() => clearHint()}>
            <span className="action-icon">🏢</span>
            <span className="action-label">{importingClub ? "Đang nhập..." : "Import VĐV\ntừ CLB"}</span>
            <input
              ref={clubFileInputRef}
              type="file"
              accept=".xlsx,.xls"
              multiple
              onChange={handleImportFromClubs}
              style={{ display: "none" }}
              disabled={importingClub}
            />
          </label>

          <button
            className={`tournament-action-btn action-draw ${(activeHint === "smart_draw" || activeHint === "smart_draw_need_category") ? "hint-pulse" : ""}`}
            onClick={() => { handleOpenBulkDraw(); clearHint(); }}
            title={`${drawableCount} nội dung có thể bốc thăm`}
          >
            <span className="action-icon">🎲</span>
            <span className="action-label">Bốc thăm<br/>tất cả {drawableCount > 0 && <span className="action-badge">{drawableCount}</span>}</span>
          </button>

          <Link
            to={`/schedule/${tournament.id}`}
            className={`tournament-action-btn action-schedule ${activeHint === "setup_schedule" ? "hint-pulse" : ""}`}
            onClick={() => clearHint()}
            data-hint="BƯỚC 1: XẾP LỊCH"
          >
            <span className="action-icon">📋</span>
            <span className="action-label">Lịch thi<br/>đấu</span>
          </Link>

          <Link
            to={`/referees/${tournament.id}`}
            className="tournament-action-btn action-referee"
            title="Quản lý, phân công và xuất PDF trọng tài"
          >
            <span className="action-icon">⚖️</span>
            <span className="action-label">Quản lý<br/>trọng tài</span>
          </Link>

          <Link
            to={`/athletes/${tournament.id}`}
            className={`tournament-action-btn action-schedule ${activeHint === "import_athletes" ? "hint-pulse" : ""}`}
            title="Quản lý toàn bộ VĐV"
            onClick={() => clearHint()}
            data-hint="QUẢN LÝ VĐV"
          >
            <span className="action-icon">👥</span>
            <span className="action-label">Quản lý<br/>VĐV</span>
          </Link>

          <Link
            to={`/cards/${tournament.id}`}
            className="tournament-action-btn action-referee"
            title="Thiết kế và in thẻ VĐV, HLV, Trưởng đoàn"
          >
            <span className="action-icon">🪪</span>
            <span className="action-label">Thiết kế<br/>thẻ</span>
          </Link>

          <Link
            to={`/certificate/${tournament.id}`}
            className={`tournament-action-btn action-schedule ${activeHint === "closing_ceremony" ? "hint-pulse" : ""}`}
            title="Xuất dữ liệu trộn Word và giấy chứng nhận"
            onClick={() => clearHint()}
            data-hint="XUẤT GIẤY CHỨNG NHẬN"
          >
            <span className="action-icon">🏅</span>
            <span className="action-label">Xuất<br/>GCN</span>
          </Link>

          <button
            className={`tournament-action-btn action-add ${activeHint === "create_category" ? "hint-pulse" : ""}`}
            onClick={() => { handleOpenModal(); clearHint(); }}
            data-hint="THÊM HẠNG MỤC"
          >
            <span className="action-icon">➕</span>
            <span className="action-label">Thêm hạng<br/>mục</span>
          </button>

          <button
            className={`tournament-action-btn action-lan ${activeHint === "lan_sync" ? "hint-pulse" : ""}`}
            onClick={() => {
              clearHint();
              alert("Chức năng Đồng bộ LAN: Kết nối máy Admin với các máy Thư ký qua WIFI/LAN nội bộ để nhận kết quả trực tiếp.");
            }}
            title="Đồng bộ kết quả qua mạng nội bộ LAN/WIFI"
            data-hint="BẬT ĐỒNG BỘ LAN"
          >
            <span className="action-icon">🌐</span>
            <span className="action-label">Đồng bộ<br/>LAN</span>
          </button>

          <button
            className={`tournament-action-btn action-logo ${activeHint === "logo_sponsor" ? "hint-pulse" : ""}`}
            onClick={() => {
              clearHint();
              alert("Chức năng Logo & Tài trợ: Tùy chỉnh Logo giải đấu, Logo nhà tài trợ và Chữ ký số trên các bản in.");
            }}
            title="Tùy chỉnh Logo, Chữ ký và Nhà tài trợ"
            data-hint="LOGO & TÀI TRỢ"
          >
            <span className="action-icon">🏷️</span>
            <span className="action-label">Logo &<br/>Tài trợ</span>
          </button>

          <button
            className={`tournament-action-btn action-link ${activeHint === "direct_link" ? "hint-pulse" : ""}`}
            onClick={() => {
              clearHint();
              setShowLinkModal(true);
            }}
            disabled={publishing}
            title="Tạo link gửi cho HLV đăng ký trực tuyến"
          >
            <span className="action-icon">🔗</span>
            <span className="action-label">Link trực<br/>tiếp</span>
          </button>
        </div>

        <div className="stats-bar">
          <div className="stat-item">
            <span className="stat-value">{tournament.categories.length}</span>
            <span className="stat-label">Hạng mục</span>
          </div>
          <div className="stat-item">
            <span className="stat-value">{getTotalAthletes()}</span>
            <span className="stat-label">Vận động viên</span>
          </div>
          <div className="stat-item">
            <span className="stat-value">{getClubs().size}</span>
            <span className="stat-label">Câu lạc bộ</span>
          </div>
          <div className="stat-item">
            <span className="stat-value" style={{color: '#3b82f6'}}>{getGenderCount('male')}</span>
            <span className="stat-label">VĐV Nam</span>
          </div>
          <div className="stat-item">
            <span className="stat-value" style={{color: '#ec4899'}}>{getGenderCount('female')}</span>
            <span className="stat-label">VĐV Nữ</span>
          </div>
          <div className="stat-item">
            <span className="stat-value">
              {tournament.categories.filter((c) => c.bracket).length}
            </span>
            <span className="stat-label">Đã bốc thăm</span>
          </div>
          <div className="stat-item">
            <span className="stat-value" style={{color: '#059669'}}>
              {tournament.categories.filter(isCategoryFinished).length}
            </span>
            <span className="stat-label">Đã có kết quả</span>
          </div>
        </div>

        {/* Medal estimation */}
        {tournament.categories.length > 0 && (
          <div className="medal-estimation-bar">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
              <h3 className="medal-estimation-title" style={{ margin: 0 }}>🏅 Dự tính huy chương</h3>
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
                      {[
                        { label: "Kumite Nam", mainKey: "kumiteMaleMain", reserveKey: "kumiteMaleReserve", legacyKey: "kumiteMale" },
                        { label: "Kumite Nữ", mainKey: "kumiteFemaleMain", reserveKey: "kumiteFemaleReserve", legacyKey: "kumiteFemale" },
                      ].map(({ label, mainKey, reserveKey, legacyKey }) => {
                        const settings = tournament.teamMedalsSettings || {};
                        const main = settings[mainKey] ?? 3;
                        const reserve = settings[reserveKey] ?? Math.max(0, Number(settings[legacyKey] ?? settings.kumite ?? 3) - 3);
                        const updateSetting = (key, value) => dispatch({
                          type: ACTIONS.UPDATE_TOURNAMENT,
                          payload: {
                            id: tournament.id,
                            teamMedalsSettings: { ...settings, [key]: value },
                          },
                        });
                        return (
                          <div key={label} style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                            <strong>{label}:</strong>
                            <label>Chính
                              <input type="number" min="1" value={main} onChange={(e) => updateSetting(mainKey, Math.max(1, parseInt(e.target.value) || 1))} style={{ width: "45px", marginLeft: "4px" }} />
                            </label>
                            <label>Dự bị
                              <input type="number" min="0" value={reserve} onChange={(e) => updateSetting(reserveKey, Math.max(0, parseInt(e.target.value) || 0))} style={{ width: "45px", marginLeft: "4px" }} />
                            </label>
                          </div>
                        );
                      })}
                    </>
                  )}
                </div>
              )}
            </div>
            <div className="medal-items">
              <div className="medal-item gold">
                <span className="medal-icon">🥇</span>
                <span className="medal-count">{estimatedMedals.gold}</span>
                <span className="medal-label">Vàng</span>
              </div>
              <div className="medal-item silver">
                <span className="medal-icon">🥈</span>
                <span className="medal-count">{estimatedMedals.silver}</span>
                <span className="medal-label">Bạc</span>
              </div>
              <div className="medal-item bronze">
                <span className="medal-icon">🥉</span>
                <span className="medal-count">{estimatedMedals.bronze}</span>
                <span className="medal-label">Đồng</span>
              </div>
              <div className="medal-item total">
                <span className="medal-icon">🏆</span>
                <span className="medal-count">{estimatedMedals.total}</span>
                <span className="medal-label">Tổng</span>
              </div>
            </div>

            <div style={{ borderTop: '1px solid #cbd5e1', marginTop: '16px', paddingTop: '16px' }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap', marginBottom: '12px' }}>
                <h3 className="medal-estimation-title" style={{ margin: 0, color: '#047857' }}>
                  ✅ Huy chương thực tế
                </h3>
                <span style={{ fontSize: '13px', color: '#64748b' }}>
                  {eligibleMedalCategories.length}/{tournament.categories.length} nội dung đủ điều kiện
                </span>
              </div>
              <div className="medal-items">
                <div className="medal-item gold">
                  <span className="medal-icon">🥇</span>
                  <span className="medal-count">{actualMedals.gold}</span>
                  <span className="medal-label">Vàng</span>
                </div>
                <div className="medal-item silver">
                  <span className="medal-icon">🥈</span>
                  <span className="medal-count">{actualMedals.silver}</span>
                  <span className="medal-label">Bạc</span>
                </div>
                <div className="medal-item bronze">
                  <span className="medal-icon">🥉</span>
                  <span className="medal-count">{actualMedals.bronze}</span>
                  <span className="medal-label">Đồng</span>
                </div>
                <div className="medal-item total">
                  <span className="medal-icon">🏆</span>
                  <span className="medal-count">{actualMedals.total}</span>
                  <span className="medal-label">Tổng</span>
                </div>
              </div>
            </div>

            <Link to={`/statistics/${tournament.id}`} className={`btn btn-secondary ${activeHint === "check_fees" ? "hint-pulse" : ""}`} style={{marginTop: '12px', alignSelf: 'flex-start'}}>
              📊 Quản lý thống kê & Bảng tổng sắp huy chương
            </Link>
          </div>
        )}

        {/* Split Settings */}
        <div 
          className={activeHint === "sigma_split" ? "hint-pulse" : ""}
          style={{
            background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '12px',
            padding: '16px 20px', marginBottom: '20px', display: 'flex', alignItems: 'center', gap: '20px', flexWrap: 'wrap'
          }}
        >
          <label
            style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', color: '#111827', fontWeight: 600 }}
            className={activeHint === "sigma_split" ? "hint-pulse" : ""}
            data-hint="BƯỚC 1: BẬT CHIA"
          >
            <input
              type="checkbox"
              checked={tournament.splitSettings?.enabled || false}
              onChange={(e) => {
                dispatch({
                  type: ACTIONS.UPDATE_TOURNAMENT,
                  payload: {
                    id: tournament.id,
                    splitSettings: {
                      ...(tournament.splitSettings || { threshold: 20 }),
                      enabled: e.target.checked,
                    },
                  },
                });
                clearHint();
              }}
              style={{ width: '18px', height: '18px', accentColor: '#7c3aed' }}
            />
            ✂️ Bật chia nhánh sigma
          </label>
          {tournament.splitSettings?.enabled && (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span style={{ fontSize: '13px', color: '#64748b' }}>Ngưỡng:</span>
                <input
                  type="number"
                  data-hint="BƯỚC 2: CHỈNH NGƯỠNG"
                  value={tournament.splitSettings?.threshold || 20}
                  onChange={(e) => {
                    dispatch({
                      type: ACTIONS.UPDATE_TOURNAMENT,
                      payload: {
                        id: tournament.id,
                        splitSettings: {
                          ...(tournament.splitSettings || {}),
                          threshold: Math.max(8, parseInt(e.target.value) || 20),
                        },
                      },
                    });
                  }}
                  min="8" max="64"
                  style={{ width: '60px', padding: '4px 8px', borderRadius: '6px', border: '1px solid #cbd5e1', textAlign: 'center', fontSize: '14px', fontWeight: 700 }}
                />
                <span style={{ fontSize: '13px', color: '#64748b' }}>VĐV trở lên</span>
              </div>
              <span style={{ fontSize: '12px', color: '#94a3b8', fontStyle: 'italic' }}>
                💡 Nội dung trên {tournament.splitSettings?.threshold || 20} VĐV sẽ tự động chia thành nhiều sigma (PDF, Bracket, Thư ký)
              </span>

              <button 
                className="btn btn-secondary btn-sm" 
                style={{ marginLeft: 'auto', background: '#fff', border: '1px solid #7c3aed', color: '#7c3aed', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' }}
                onClick={() => setShowSplitModal(true)}
              >
                📋 Chọn nội dung chia ({tournament.categories.filter(c => {
                   const threshold = tournament.splitSettings?.threshold || 20;
                   const athleteCount = c.athletes?.length || 0;
                   if (c.sigmaSplitEnabled === false) return false;
                   if (c.sigmaSplitEnabled === true) return true;
                   return (tournament.splitSettings?.enabled && athleteCount > threshold);
                }).length})
              </button>
            </>
          )}
        </div>

        <div
          style={{
            background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '12px',
            padding: '16px 20px', marginBottom: '20px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '8px' }}>
            <span style={{ fontSize: '22px' }}>🥋</span>
            <div>
              <h4 style={{ margin: 0, fontSize: '15px', color: '#1e293b' }}>Bài quyền bổ sung</h4>
              <p style={{ margin: '2px 0 0', fontSize: '12px', color: '#64748b' }}>
                Thêm bài quyền ngoài danh sách 102 bài để Thư ký chọn khi nhập Kata.
              </p>
            </div>
          </div>
          <textarea
            className="input"
            value={additionalKatasDraft}
            onChange={(event) => setAdditionalKatasDraft(event.target.value)}
            placeholder={'Nhập mỗi bài một dòng\nVí dụ: Tewaza 1\nTewaza 2'}
            rows={4}
            style={{ width: '100%', resize: 'vertical', boxSizing: 'border-box', marginBottom: '8px' }}
          />
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '12px', color: '#64748b' }}>
              Có thể ngăn cách bằng dòng mới, dấu phẩy hoặc dấu chấm phẩy. Bài trùng với 102 bài chuẩn sẽ tự được bỏ qua.
            </span>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ marginLeft: 'auto', whiteSpace: 'nowrap' }}
              onClick={handleSaveAdditionalKatas}
            >
              💾 Lưu bài quyền bổ sung
            </button>
          </div>
        </div>

        {/* Team Display Settings */}
        <div
          style={{
            background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '12px',
            padding: '16px 20px', marginBottom: '20px', display: 'flex', alignItems: 'center', gap: '20px', flexWrap: 'wrap'
          }}
        >
          <label
            style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', color: '#111827', fontWeight: 600 }}
          >
            <input
              type="checkbox"
              checked={Boolean(tournament.hideTeamMembers)}
              onChange={(e) => {
                dispatch({
                  type: ACTIONS.UPDATE_TOURNAMENT,
                  payload: {
                    id: tournament.id,
                    hideTeamMembers: e.target.checked,
                  },
                });
              }}
              style={{ width: '18px', height: '18px', accentColor: '#7c3aed' }}
            />
            👥 Nội dung đồng đội: Ẩn tên VĐV, chỉ hiển thị tên đội
          </label>
          <span style={{ fontSize: '12px', color: '#64748b', fontStyle: 'italic' }}>
            💡 Áp dụng cho sơ đồ thi đấu, bảng huy chương và xuất PDF
          </span>
        </div>

        {/* Dual Combat (LAN Sync) Settings */}
        <div 
          className={activeHint === "lan_sync" ? "hint-pulse" : ""}
          data-hint="BƯỚC 1: ĐẾN ĐÂY"
          style={{
            background: lanStatus.running ? '#f0fdf4' : '#f8fafc', 
            border: lanStatus.running ? '1px solid #bbf7d0' : '1px solid #e2e8f0', 
            borderRadius: '12px',
            padding: '16px 20px', marginBottom: '20px', display: 'flex', alignItems: 'center', gap: '20px', flexWrap: 'wrap',
            transition: 'all 0.3s'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <span style={{ fontSize: '24px' }}>📡</span>
            <div>
              <h4 style={{ margin: 0, fontSize: '15px', color: '#1e293b' }}>Chế độ Tác chiến kép (Đồng bộ LAN)</h4>
              <p style={{ margin: 0, fontSize: '12px', color: '#64748b' }}>
                Cho phép nhận kết quả trực tiếp từ máy Thư ký qua mạng nội bộ
              </p>
            </div>
          </div>
          
          <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '15px' }}>
            {lanStatus.running && (
              <div style={{ background: '#dcfce7', color: '#166534', padding: '4px 12px', borderRadius: '20px', fontSize: '13px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span style={{ width: '8px', height: '8px', background: '#22c55e', borderRadius: '50%', display: 'inline-block', boxShadow: '0 0 0 rgba(34, 197, 94, 0.4)', animation: 'pulse 2s infinite' }}></span>
                Đang chạy: {lanStatus.ip}:{lanStatus.port}
              </div>
            )}
            
            <button 
              onClick={async () => {
                clearHint();
                if (!window.electronAPI?.lan) {
                  toast.error("Không hỗ trợ tính năng này trên trình duyệt");
                  return;
                }
                
                if (lanStatus.running) {
                  await window.electronAPI.lan.stopServer();
                  setLanStatus({ ...lanStatus, running: false });
                  toast.success("Đã tắt máy chủ nhận điểm");
                } else {
                  const result = await window.electronAPI.lan.startServer();
                  if (result.success) {
                    setLanStatus({ ...lanStatus, running: true, ip: result.ip });
                    toast.success(`Đã bật máy chủ nhận điểm tại IP: ${result.ip}`);
                  } else {
                    toast.error(`Lỗi bật máy chủ: ${result.error}`);
                  }
                }
              }}
              className={`btn ${lanStatus.running ? 'btn-danger' : 'btn-primary'} ${activeHint === "lan_sync" ? "hint-pulse" : ""}`}
              style={{ padding: '8px 16px', borderRadius: '8px', fontWeight: 600 }}
              data-hint="BƯỚC 2: BẬT MÁY CHỦ"
            >
              {lanStatus.running ? '⏹ Tắt máy chủ' : '▶ Bật máy chủ nhận điểm'}
            </button>
          </div>
          <div style={{ width: '100%', borderTop: '1px solid #dbe3ec', paddingTop: '14px', display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: '235px' }}>
              <span style={{ width: '9px', height: '9px', borderRadius: '50%', background: liveServerStatus.state === 'online' ? '#22c55e' : liveServerStatus.state === 'checking' ? '#f59e0b' : '#ef4444', boxShadow: liveServerStatus.state === 'online' ? '0 0 0 4px rgba(34,197,94,.14)' : 'none' }} />
              <div>
                <strong style={{ display: 'block', fontSize: '13px', color: '#1e293b' }}>Màn hình TV nội bộ</strong>
                <span title={liveServerStatus.message} style={{ fontSize: '11px', color: liveServerStatus.state === 'error' ? '#dc2626' : '#64748b' }}>
                  {liveServerStatus.state === 'checking' ? 'Đang kiểm tra kết nối...' : liveServerStatus.message}
                </span>
              </div>
            </div>

            <div style={{ marginLeft: 'auto', display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              <span style={{ alignSelf: 'center', color: '#475569', fontSize: '12px', fontWeight: 600 }}>
                {liveServerStatus.mats.length}/{tvMatIds.length} thảm đã gửi dữ liệu
              </span>
              <button
                type="button"
                className="btn btn-sm"
                title="Mở một màn hình tổng hợp tất cả các thảm"
                style={{ padding: '8px 14px', background: liveServerStatus.mats.length ? '#0f766e' : '#0f172a', color: '#fff', borderRadius: '8px', fontWeight: 700 }}
                onClick={async () => {
                  const result = await window.electronAPI?.lan?.openTvDisplay();
                  if (!result?.success) toast.error(result?.error || 'Không thể mở màn hình TV tổng');
                }}
                disabled={!lanStatus.running}
              >
                📺 Mở TV tổng • {tvMatIds.length} thảm
              </button>
            </div>
          </div>
        </div>

        <div
          style={{
            background:'#eff6ff',border:'1px solid #bfdbfe',borderRadius:'12px',
            padding:'16px 20px',marginBottom:'20px',display:'flex',alignItems:'center',
            gap:'16px',flexWrap:'wrap'
          }}
        >
          <span style={{fontSize:'24px'}}>☁️</span>
          <div style={{minWidth:'260px'}}>
            <h4 style={{margin:0,fontSize:'15px',color:'#1e3a8a'}}>Nhận kết quả qua Cloud Internet</h4>
            <p style={{margin:0,fontSize:'12px',color:'#64748b'}}>
              Hoạt động song song với LAN; gửi mã dưới đây cho máy Thư ký
            </p>
          </div>
          <input
            readOnly
            value={cloudRelayId}
            title={cloudRelayId}
            style={{flex:'1 1 320px',minWidth:'260px',padding:'8px 10px',border:'1px solid #93c5fd',borderRadius:'7px',background:'#fff',fontSize:'11px',fontFamily:'monospace'}}
          />
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={async () => {
              await navigator.clipboard.writeText(cloudRelayId);
              toast.success('Đã sao chép Mã nhận Cloud');
            }}
          >
            📋 Sao chép mã
          </button>
          <div style={{width:'100%',display:'flex',alignItems:'center',gap:'8px',fontSize:'12px',color:'#1d4ed8'}}>
            <span style={{width:'8px',height:'8px',borderRadius:'50%',background:navigator.onLine?'#22c55e':'#ef4444'}} />
            {navigator.onLine ? 'Đang lắng nghe kết quả Cloud' : 'Đang ngoại tuyến — sẽ nhận lại khi có Internet'}
            {cloudReceiveStatus.receivedAt && (
              <strong style={{marginLeft:'auto'}}>
                Đã nhận {cloudReceiveStatus.count} cập nhật • {new Date(cloudReceiveStatus.receivedAt).toLocaleTimeString('vi-VN')}
              </strong>
            )}
          </div>
        </div>

        {/* Sponsor & Logo Settings */}
        <div 
          className={activeHint === "logo_sponsor" ? "hint-pulse" : ""}
          style={{
            background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '12px',
            padding: '16px 20px', marginBottom: '20px'
          }}
        >
          <h3 
            className={activeHint === "logo_sponsor" ? "hint-pulse" : ""}
            data-hint="BƯỚC 1: XUỐNG ĐÂY"
            style={{ fontSize: '15px', fontWeight: 700, color: '#1e293b', marginBottom: '14px', display: 'flex', alignItems: 'center', gap: '8px' }}
          >
            🏷️ Logo hệ thống & Nhà tài trợ
          </h3>
          
          {/* Tournament Logos (multiple) */}
          <div style={{ marginBottom: '16px' }}>
            <label style={{ fontSize: '13px', fontWeight: 600, color: '#475569', display: 'block', marginBottom: '8px' }}>
              🏆 Logo giải đấu — có thể thêm nhiều logo (hiển thị góc trái trên PDF)
            </label>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', marginBottom: '10px' }}>
              {/* Backward compat: show old systemLogo as first item if exists and no tournamentLogos */}
              {(tournament.sponsorLogos?.tournamentLogos || (tournament.sponsorLogos?.systemLogo ? [tournament.sponsorLogos.systemLogo] : [])).map((logo, idx) => (
                <div key={idx} style={{ position: 'relative', display: 'inline-block' }}>
                  <img 
                    src={logo} 
                    alt={`Logo giải đấu ${idx + 1}`}
                    style={{ height: '60px', maxWidth: '180px', objectFit: 'contain', borderRadius: '8px', border: '2px solid #bfdbfe', background: '#fff', padding: '4px', boxShadow: '0 1px 4px rgba(59,130,246,0.10)' }} 
                  />
                  <div style={{ position: 'absolute', top: '-8px', left: '-8px', background: '#3b82f6', color: '#fff', borderRadius: '50%', width: '18px', height: '18px', fontSize: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700 }}>{idx + 1}</div>
                  <button
                    onClick={() => {
                      const currentLogos = tournament.sponsorLogos?.tournamentLogos || (tournament.sponsorLogos?.systemLogo ? [tournament.sponsorLogos.systemLogo] : []);
                      const newLogos = currentLogos.filter((_, i) => i !== idx);
                      const updated = { ...(tournament.sponsorLogos || {}) };
                      updated.tournamentLogos = newLogos;
                      delete updated.systemLogo; // migrate away from old key
                      dispatch({
                        type: ACTIONS.UPDATE_SPONSOR_LOGOS,
                        payload: { tournamentId: tournament.id, sponsorLogos: updated }
                      });
                      toast.success("Đã xóa logo giải đấu");
                    }}
                    style={{ position: 'absolute', top: '-6px', right: '-6px', background: '#ef4444', color: '#fff', border: 'none', borderRadius: '50%', width: '20px', height: '20px', fontSize: '12px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1 }}
                    title="Xóa logo"
                  >×</button>
                </div>
              ))}
              <label 
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '8px 14px', background: '#e0f2fe', color: '#0369a1', borderRadius: '8px', cursor: 'pointer', fontSize: '13px', fontWeight: 600, border: '1px dashed #7dd3fc', transition: 'all 0.2s' }}
                onClick={() => clearHint()}
                className={activeHint === "logo_sponsor" ? "hint-pulse" : ""}
                data-hint="BƯỚC 2: TẢI LOGO"
              >
                ➕ Thêm logo giải đấu
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const files = Array.from(e.target.files);
                    if (!files.length) return;
                    const currentLogos = tournament.sponsorLogos?.tournamentLogos || (tournament.sponsorLogos?.systemLogo ? [tournament.sponsorLogos.systemLogo] : []);
                    let loaded = 0;
                    const newLogos = [...currentLogos];
                    files.forEach((file) => {
                      if (file.size > 2 * 1024 * 1024) {
                        toast.error(`${file.name}: quá lớn (tối đa 2MB)`);
                        loaded++;
                        return;
                      }
                      const reader = new FileReader();
                      reader.onload = (evt) => {
                        newLogos.push(evt.target.result);
                        loaded++;
                        if (loaded === files.length) {
                          const updated = { ...(tournament.sponsorLogos || {}) };
                          updated.tournamentLogos = newLogos;
                          delete updated.systemLogo; // migrate to new key
                          dispatch({
                            type: ACTIONS.UPDATE_SPONSOR_LOGOS,
                            payload: { tournamentId: tournament.id, sponsorLogos: updated }
                          });
                          toast.success(`Đã thêm ${files.length} logo giải đấu!`);
                        }
                      };
                      reader.readAsDataURL(file);
                    });
                    e.target.value = "";
                  }}
                />
              </label>
            </div>
            {((tournament.sponsorLogos?.tournamentLogos?.length || 0) === 0 && !tournament.sponsorLogos?.systemLogo) && (
              <span style={{ fontSize: '12px', color: '#94a3b8', fontStyle: 'italic' }}>
                💡 Tải lên logo giải đấu để hiển thị góc trái trên tất cả file PDF xuất ra (hỗ trợ nhiều logo)
              </span>
            )}
          </div>

          {/* Sponsor Logos */}
          <div>
            <label style={{ fontSize: '13px', fontWeight: 600, color: '#475569', display: 'block', marginBottom: '8px' }}>
              Logo nhà tài trợ (hiển thị trên PDF & bảng điểm)
            </label>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', marginBottom: '10px' }}>
              {(tournament.sponsorLogos?.sponsors || []).map((logo, idx) => (
                <div key={idx} style={{ position: 'relative', display: 'inline-block' }}>
                  <img 
                    src={logo} 
                    alt={`Tài trợ ${idx + 1}`} 
                    style={{ height: '55px', maxWidth: '160px', objectFit: 'contain', borderRadius: '8px', border: '1px solid #e2e8f0', background: '#fff', padding: '4px' }} 
                  />
                  <button
                    onClick={() => {
                      const newSponsors = [...(tournament.sponsorLogos?.sponsors || [])];
                      newSponsors.splice(idx, 1);
                      dispatch({
                        type: ACTIONS.UPDATE_SPONSOR_LOGOS,
                        payload: {
                          tournamentId: tournament.id,
                          sponsorLogos: {
                            ...(tournament.sponsorLogos || {}),
                            sponsors: newSponsors,
                          }
                        }
                      });
                      toast.success("Đã xóa logo nhà tài trợ");
                    }}
                    style={{ position: 'absolute', top: '-6px', right: '-6px', background: '#ef4444', color: '#fff', border: 'none', borderRadius: '50%', width: '20px', height: '20px', fontSize: '12px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1 }}
                    title="Xóa logo"
                  >×</button>
                </div>
              ))}
              <label 
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '8px 14px', background: '#fef3c7', color: '#92400e', borderRadius: '8px', cursor: 'pointer', fontSize: '13px', fontWeight: 600, border: '1px dashed #fbbf24', transition: 'all 0.2s' }}
                onClick={() => clearHint()}
                className={activeHint === "logo_sponsor" ? "hint-pulse" : ""}
                data-hint="BƯỚC 2: TẢI LOGO"
              >
                ➕ Thêm logo nhà tài trợ
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const files = Array.from(e.target.files);
                    if (!files.length) return;
                    const currentSponsors = [...(tournament.sponsorLogos?.sponsors || [])];
                    let loaded = 0;
                    files.forEach((file) => {
                      if (file.size > 2 * 1024 * 1024) {
                        toast.error(`${file.name}: quá lớn (tối đa 2MB)`);
                        loaded++;
                        return;
                      }
                      const reader = new FileReader();
                      reader.onload = (evt) => {
                        currentSponsors.push(evt.target.result);
                        loaded++;
                        if (loaded === files.length) {
                          dispatch({
                            type: ACTIONS.UPDATE_SPONSOR_LOGOS,
                            payload: {
                              tournamentId: tournament.id,
                              sponsorLogos: {
                                ...(tournament.sponsorLogos || {}),
                                sponsors: currentSponsors,
                              }
                            }
                          });
                          toast.success(`Đã thêm ${files.length} logo nhà tài trợ!`);
                        }
                      };
                      reader.readAsDataURL(file);
                    });
                    e.target.value = "";
                  }}
                />
              </label>
            </div>
            {(tournament.sponsorLogos?.sponsors || []).length === 0 && (
              <span style={{ fontSize: '12px', color: '#94a3b8', fontStyle: 'italic' }}>
                💡 Tải lên logo nhà tài trợ để hiển thị trên file PDF xuất ra và bảng điểm
              </span>
            )}
          </div>
          {/* Signature Images (multiple) */}
          <div style={{ marginTop: '16px' }}>
            <label style={{ fontSize: '13px', fontWeight: 600, color: '#475569', display: 'block', marginBottom: '8px' }}>
              ✍️ Chữ ký Ban tổ chức — có thể thêm nhiều chữ ký (hiển thị cuối PDF)
            </label>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              {/* Backward compat: show old signature as first item if exists and no signatures array */}
              {(tournament.sponsorLogos?.signatures || (tournament.sponsorLogos?.signature ? [tournament.sponsorLogos.signature] : [])).map((sig, idx) => (
                <div key={idx} style={{ position: 'relative', display: 'inline-block' }}>
                  <img 
                    src={sig} 
                    alt={`Chữ ký ${idx + 1}`} 
                    style={{ height: '60px', maxWidth: '180px', objectFit: 'contain', borderRadius: '8px', border: '1px solid #e2e8f0', background: '#fff', padding: '4px' }} 
                  />
                  <div style={{ position: 'absolute', top: '-8px', left: '-8px', background: '#22c55e', color: '#fff', borderRadius: '50%', width: '18px', height: '18px', fontSize: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700 }}>{idx + 1}</div>
                  <button
                    onClick={() => {
                      const currentSigs = tournament.sponsorLogos?.signatures || (tournament.sponsorLogos?.signature ? [tournament.sponsorLogos.signature] : []);
                      const newSigs = currentSigs.filter((_, i) => i !== idx);
                      const updated = { ...(tournament.sponsorLogos || {}) };
                      updated.signatures = newSigs;
                      delete updated.signature; // migrate away from old key
                      dispatch({
                        type: ACTIONS.UPDATE_SPONSOR_LOGOS,
                        payload: { tournamentId: tournament.id, sponsorLogos: updated }
                      });
                      toast.success("Đã xóa chữ ký");
                    }}
                    style={{ position: 'absolute', top: '-6px', right: '-6px', background: '#ef4444', color: '#fff', border: 'none', borderRadius: '50%', width: '20px', height: '20px', fontSize: '12px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1 }}
                    title="Xóa chữ ký"
                  >×</button>
                </div>
              ))}
              <label 
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '8px 14px', background: '#f0fdf4', color: '#16a34a', borderRadius: '8px', cursor: 'pointer', fontSize: '13px', fontWeight: 600, border: '1px dashed #86efac', transition: 'all 0.2s' }}
                onClick={() => clearHint()}
                className={activeHint === "logo_sponsor" ? "hint-pulse" : ""}
                data-hint="BƯỚC 2: TẢI CHỮ KÝ"
              >
                ➕ Thêm chữ ký (PNG/JPG)
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const files = Array.from(e.target.files);
                    if (!files.length) return;
                    const currentSigs = tournament.sponsorLogos?.signatures || (tournament.sponsorLogos?.signature ? [tournament.sponsorLogos.signature] : []);
                    let loaded = 0;
                    const newSigs = [...currentSigs];
                    files.forEach((file) => {
                      if (file.size > 1 * 1024 * 1024) {
                        toast.error(`${file.name}: quá lớn (tối đa 1MB)`);
                        loaded++;
                        return;
                      }
                      const reader = new FileReader();
                      reader.onload = (evt) => {
                        newSigs.push(evt.target.result);
                        loaded++;
                        if (loaded === files.length) {
                          const updated = { ...(tournament.sponsorLogos || {}) };
                          updated.signatures = newSigs;
                          delete updated.signature; // migrate to new key
                          dispatch({
                            type: ACTIONS.UPDATE_SPONSOR_LOGOS,
                            payload: { tournamentId: tournament.id, sponsorLogos: updated }
                          });
                          toast.success(`Đã thêm ${files.length} chữ ký!`);
                        }
                      };
                      reader.readAsDataURL(file);
                    });
                    e.target.value = "";
                  }}
                />
              </label>
            </div>
            {((tournament.sponsorLogos?.signatures?.length || 0) === 0 && !tournament.sponsorLogos?.signature) && (
              <span style={{ fontSize: '12px', color: '#94a3b8', fontStyle: 'italic', display: 'block', marginTop: '6px' }}>
                💡 Tải lên chữ ký Ban tổ chức để hiển thị cuối các file PDF (hỗ trợ nhiều chữ ký, dàn ngang qua phải)
              </span>
            )}
          </div>
        </div>

        {tournament.categories.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon">📋</div>
            <h3>Chưa có hạng mục nào</h3>
            <p>Thêm các hạng mục thi đấu như Kumite Nam -60kg, Kata Nữ...</p>
            <button
              className="btn btn-primary"
              onClick={handleOpenModal}
            >
              Thêm hạng mục
            </button>
          </div>
        ) : (
          <>
            <div className="filter-bar">
              <div className="filter-group">
                <label>Loại:</label>
                <select value={filterType} onChange={e => setFilterType(e.target.value)} className="filter-select">
                  <option value="all">Tất cả</option>
                  <option value="kata">Kata</option>
                  <option value="kumite">Kumite</option>
                </select>
              </div>
              <div className="filter-group">
                <label>Giới tính:</label>
                <select value={filterGender} onChange={e => setFilterGender(e.target.value)} className="filter-select">
                  <option value="all">Tất cả</option>
                  <option value="male">Nam</option>
                  <option value="female">Nữ</option>
                </select>
              </div>
              <div className="filter-group">
                <label>Ngày:</label>
                <select value={filterDate} onChange={e => setFilterDate(e.target.value)} className="filter-select" disabled={!scheduledDates.length}>
                  <option value="all">Tất cả</option>
                  {scheduledDates.map((date) => (
                    <option key={date} value={date}>
                      {new Date(`${date}T00:00:00`).toLocaleDateString("vi-VN")}
                    </option>
                  ))}
                </select>
              </div>
              <div className="filter-group">
                <label>Buổi:</label>
                <select value={filterSession} onChange={e => setFilterSession(e.target.value)} className="filter-select" disabled={!hasScheduledCategories}>
                  <option value="all">Tất cả</option>
                  <option value="morning">☀️ Buổi sáng</option>
                  <option value="afternoon">🌤️ Buổi chiều</option>
                </select>
              </div>
              <div className="filter-group">
                <label>VĐV:</label>
                <select value={filterAthleteCount} onChange={e => setFilterAthleteCount(e.target.value)} className="filter-select">
                  <option value="all">Tất cả</option>
                  <option value="zero">0 VĐV</option>
                </select>
              </div>
              <div
                className="search-filter"
                onClick={(e) => {
                  const input = e.currentTarget.querySelector("input");
                  if (input && document.activeElement !== input) {
                    input.focus();
                  }
                }}
              >
                <input
                  type="text"
                  placeholder="🔍 Tìm kiếm hạng mục..."
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                />
              </div>
              {(filterType !== "all" || filterGender !== "all" || filterDate !== "all" || filterSession !== "all" || filterAthleteCount !== "all" || searchQuery !== "") && (
                <button className="btn btn-sm btn-secondary" onClick={() => { setFilterType("all"); setFilterGender("all"); setFilterDate("all"); setFilterSession("all"); setFilterAthleteCount("all"); setSearchQuery(""); }}>
                  ✕ Xóa lọc
                </button>
              )}
            </div>

            {filteredCategories.length === 0 ? (
              <div className="empty-state" style={{marginTop: '2rem'}}>
                <div className="empty-icon">🔍</div>
                <h3>Không tìm thấy hạng mục</h3>
                <p>Thử xóa bộ lọc hoặc tìm kiếm tên khác.</p>
              </div>
            ) : (
              <div className="categories-grid">
                {filteredCategories.map((category) => (
              <div key={category.id} id={`category-card-${category.id}`} className="category-card card">
                <div className="category-header">
                  <span className={`category-type ${category.type}`}>
                    {category.type === "kumite" ? "⚔️ Kumite" : "🥋 Kata"}
                  </span>
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <button
                      className="edit-btn"
                      onClick={() => {
                        const nextValue = category.sigmaSplitEnabled === undefined ? true : (category.sigmaSplitEnabled === true ? false : undefined);
                        dispatch({
                          type: ACTIONS.UPDATE_CATEGORY,
                          payload: { id: category.id, sigmaSplitEnabled: nextValue }
                        });
                        if (nextValue === true) toast.success(`Đã ép buộc chia Sigma cho: ${category.name}`);
                        else if (nextValue === false) toast.success(`Đã tắt chia Sigma cho: ${category.name}`);
                        else toast.info(`Đã đặt lại Sigma mặc định cho: ${category.name}`);
                      }}
                      title={category.sigmaSplitEnabled === true ? "Đang ép buộc chia Sigma" : (category.sigmaSplitEnabled === false ? "Đang tắt chia Sigma" : "Chia Sigma theo cài đặt chung")}
                      style={{
                        background: category.sigmaSplitEnabled === true ? '#7c3aed' : (category.sigmaSplitEnabled === false ? '#94a3b8' : 'transparent'),
                        color: category.sigmaSplitEnabled !== undefined ? '#fff' : '#475569',
                        padding: '4px',
                        border: category.sigmaSplitEnabled !== undefined ? 'none' : '1px solid #e2e8f0',
                        fontSize: '12px'
                      }}
                    >
                      {category.sigmaSplitEnabled === false ? "🚫" : "✂️"}
                    </button>
                    <button
                      className="edit-btn"
                      onClick={() => handleEditCategory(category)}
                      title="Sửa"
                    >
                      ✏️
                    </button>
                    <button
                      className="edit-btn"
                      style={{ background: '#f59e0b', color: '#fff', border: 'none' }}
                      onClick={() => {
                        setSplitTargetCategory(category);
                        setSplitPoolsCount(2);
                        setShowSplitPoolsModal(true);
                      }}
                      title="Chia hạng mục thành nhiều Bảng thi đấu độc lập"
                    >
                      🔀
                    </button>
                    {/- Bảng [A-Z]$/.test(category.name) && (() => {
                      const baseName = category.name.replace(/ - Bảng [A-Z]$/, '');
                      const siblingCount = tournament.categories.filter(c => new RegExp(`^${baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} - Bảng [A-Z]$`).test(c.name)).length;
                      if (siblingCount < 2) return null;
                      return (
                        <button
                          className="edit-btn"
                          style={{ background: '#0ea5e9', color: '#fff', border: 'none' }}
                          onClick={() => {
                            if (window.confirm(`Gộp tất cả ${siblingCount} bảng của "${baseName}" lại thành 1 hạng mục? Tất cả kết quả bốc thăm sẽ bị xóa.`)) {
                              dispatch({
                                type: ACTIONS.MERGE_CATEGORY_POOLS,
                                payload: { baseName, tournamentId: tournament.id }
                              });
                              toast.success(`Đã gộp ${siblingCount} bảng lại thành công!`);
                              navigate(`/tournament/${id}`, { replace: true });
                            }
                          }}
                          title={`Gộp tất cả các Bảng của "${baseName}" lại thành 1`}
                        >
                          🔗
                        </button>
                      );
                    })()}
                    <button
                      className="delete-btn"
                      onClick={() => handleDeleteCategory(category.id)}
                      title="Xóa"
                    >
                      🗑️
                    </button>
                  </div>
                </div>

                <h3 className="category-name">{category.name}</h3>

                <div className="category-info">
                  <span className="badge">
                    {category.gender === "male"
                      ? "Nam"
                      : category.gender === "female"
                      ? "Nữ"
                      : "Hỗn hợp"}
                  </span>
                  {category.weightClass && (
                    <span className="badge">{category.weightClass}</span>
                  )}
                  {category.ageGroup && (
                    <span className="badge">{category.ageGroup}</span>
                  )}
                </div>

                <div className="category-stats">
                  <span>{category.athletes?.length || 0} VĐV</span>
                  {category.bracket && (() => {
                    const nonByeMatches = category.bracket.matches?.filter(m => !m.isBye && m.athlete1 && m.athlete2) || [];
                    const completedMatches = nonByeMatches.filter(m => m.winner);
                    const total = nonByeMatches.length;
                    const completed = completedMatches.length;
                    const isComplete = isCategoryFinished(category);
                    const hasResults = completed > 0;
                    
                    return (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '4px' }}>
                        <span className="drawn-icon">✓ Đã bốc thăm</span>
                        {isComplete ? (
                          <span style={{
                            padding: '2px 8px',
                            borderRadius: '12px',
                            fontSize: '11px',
                            fontWeight: 600,
                            background: 'linear-gradient(135deg, #dcfce7, #d1fae5)',
                            color: '#059669',
                            border: '1px solid #86efac',
                          }}>
                            🏆 Đã có kết quả
                          </span>
                        ) : hasResults ? (
                          <span style={{
                            padding: '2px 8px',
                            borderRadius: '12px',
                            fontSize: '11px',
                            fontWeight: 600,
                            background: 'linear-gradient(135deg, #fef3c7, #fde68a)',
                            color: '#92400e',
                            border: '1px solid #fcd34d',
                          }}>
                            ⏳ Đang thi đấu {completed}/{total}
                          </span>
                        ) : null}
                      </div>
                    );
                  })()}
                </div>

                <Link
                  to={`/category/${category.id}`}
                  state={createSmartChildState(
                    location.state,
                    listKey,
                    `${location.pathname}${location.search}`,
                    filteredCategories.map((item) => item.id)
                  )}
                  onClick={() => handleOpenCategory(category.id)}
                  className="manage-btn"
                >
                  Quản lý →
                </Link>
              </div>
            ))}
          </div>
          )}
          </>
        )}

        <Modal
          isOpen={showModal}
          onClose={() => setShowModal(false)}
          title={editingId ? "Cập nhật hạng mục" : "Thêm hạng mục mới"}
        >
          <form onSubmit={handleSubmit}>
            <div className="input-group">
              <label className="input-label">Tên hạng mục *</label>
              <input
                type="text"
                className="input"
                value={formData.name}
                onChange={(e) =>
                  setFormData((prev) => ({ ...prev, name: e.target.value }))
                }
                placeholder="VD: Kumite Nam -60kg"
                required
              />
            </div>

            <div className="form-row">
              <div className="input-group">
                <label className="input-label">Nội dung</label>
                <select
                  className="input"
                  value={formData.type}
                  onChange={(e) =>
                    setFormData((prev) => ({ ...prev, type: e.target.value }))
                  }
                >
                  <option value="kumite">⚔️ Kumite (Đối kháng)</option>
                  <option value="kata">🥋 Kata (Quyền)</option>
                </select>
              </div>

              <div className="input-group">
                <label className="input-label">Giới tính</label>
                <select
                  className="input"
                  value={formData.gender}
                  onChange={(e) =>
                    setFormData((prev) => ({ ...prev, gender: e.target.value }))
                  }
                >
                  <option value="male">Nam</option>
                  <option value="female">Nữ</option>
                  <option value="mixed">Hỗn hợp</option>
                </select>
              </div>
            </div>

            <div className="form-row">
              <div className="input-group">
                <label className="input-label">Hạng cân</label>
                <input
                  type="text"
                  className="input"
                  value={formData.weightClass}
                  onChange={(e) =>
                    setFormData((prev) => ({
                      ...prev,
                      weightClass: e.target.value,
                    }))
                  }
                  placeholder="VD: -60kg, -67kg"
                />
              </div>

              <div className="input-group">
                <label className="input-label">Lứa tuổi</label>
                <input
                  type="text"
                  className="input"
                  value={formData.ageGroup}
                  onChange={(e) =>
                    setFormData((prev) => ({
                      ...prev,
                      ageGroup: e.target.value,
                    }))
                  }
                  placeholder="VD: U18, Senior"
                />
              </div>
            </div>

            <div className="input-group">
              <label className="input-label">Hình thức thi đấu</label>
              <select
                className="input"
                value={formData.isTeam ? "team" : "individual"}
                onChange={(e) =>
                  setFormData((prev) => ({
                    ...prev,
                    isTeam: e.target.value === "team",
                  }))
                }
              >
                <option value="individual">👤 Cá nhân</option>
                <option value="team">👥 Đồng đội</option>
              </select>
            </div>

            <div className="input-group">
              <label className="input-label">Thể thức</label>
              <select
                className="input"
                value={formData.format}
                onChange={(e) =>
                  setFormData((prev) => ({ ...prev, format: e.target.value }))
                }
              >
                <option value="single_elimination">
                  Loại trực tiếp (Single Elimination)
                </option>
                <option value="repechage">Có vòng đấu vớt (Repechage)</option>
              </select>
            </div>

            <div className="input-group">
              <label className="input-label">Chế độ huy chương đồng</label>
              <select
                className="input"
                value={formData.bronze_mode ?? resolveBronzeMode(tournament.categories.find((category) => category.id === editingId))}
                onChange={(e) => setFormData((prev) => ({ ...prev, bronze_mode: e.target.value }))}
              >
                <option value={BRONZE_MODES.DUAL_BRONZE}>Hai HCĐ (không có trận tranh HCĐ)</option>
                {enableSingleBronzeCore && (
                  <option value={BRONZE_MODES.SINGLE_BRONZE}>Một HCĐ (trận B1)</option>
                )}
                <option value={BRONZE_MODES.WKF_REPECHAGE}>WKF Repechage (RA/RB)</option>
              </select>
              {!enableSingleBronzeCore && editingId && resolveBronzeMode(tournament.categories.find((category) => category.id === editingId)) === BRONZE_MODES.SINGLE_BRONZE && (
                <small>SINGLE_BRONZE chưa được bật trong bản chạy này; dữ liệu hiện có được giữ nguyên.</small>
              )}
            </div>

            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowModal(false)}
              >
                Hủy
              </button>
              <button type="submit" className="btn btn-primary">
                {editingId ? "Cập nhật" : "Thêm hạng mục"}
              </button>
            </div>
          </form>
        </Modal>

        {/* Modal Biểu mẫu đăng ký thi đấu */}
        <Modal
          isOpen={showFormsModal}
          onClose={() => setShowFormsModal(false)}
          title="📝 Biểu mẫu đăng ký thi đấu"
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            <div
              style={{
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "10px",
                padding: "10px 14px",
                fontSize: "13.5px",
                color: "#334155",
                lineHeight: 1.45,
              }}
            >
              Tên giải tự động điền trên phiếu (PDF A4):{" "}
              <strong style={{ color: "#0f172a" }}>{tournament.name}</strong>
            </div>

            {[
              {
                title: "1. Phiếu đăng ký thi đấu Kata (102 bài)",
                desc: "Có ô Cá nhân / Đồng đội, bảng 3 VĐV và đầy đủ 102 bài Kata",
                onClick: () => exportKataRegistrationFormPDF(tournament.name),
              },
              {
                title: "2. Phiếu đăng ký thi đấu Kata (rút gọn 26 bài)",
                desc: "Có dòng 3 VĐV, Màu đai, Trận đấu thứ và bảng 26 bài Kata phổ biến",
                onClick: () => exportKataShortFormPDF(tournament.name),
              },
              {
                title: "3. Phiếu đăng ký thi đấu Kumite đồng đội",
                desc: "2 phiếu trên 1 trang A4, ô Nam / Nữ, Gặp đội, Màu đai và bảng 5 VĐV",
                onClick: () => exportKumiteTeamFormPDF(tournament.name),
              },
              {
                title: "4. Bản cam kết của phụ huynh VĐV",
                desc: "Tự động điền tên giải, ngày thi đấu và địa điểm tổ chức (1 trang A4)",
                onClick: () => exportParentCommitmentFormPDF(tournament),
              },
              {
                title: "5. Bản cam kết của đại diện đơn vị tham dự giải",
                desc: "Mẫu cam kết dành cho trưởng đoàn / đại diện đơn vị tham dự giải",
                onClick: () => exportUnitCommitmentFormPDF(tournament),
              },
              {
                title: "6. Bản cam kết của VĐV tham dự giải (đủ 18 tuổi trở lên)",
                desc: "Tự động điền tên giải, ngày thi đấu và địa điểm tổ chức",
                onClick: () => exportAthleteCommitmentFormPDF(tournament),
              },
            ].map((item) => (
              <button
                key={item.title}
                type="button"
                onClick={item.onClick}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "16px",
                  padding: "14px 16px",
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "12px",
                  textAlign: "left",
                  cursor: "pointer",
                  transition: "border-color 0.15s ease, background 0.15s ease",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.borderColor = "#2563eb";
                  e.currentTarget.style.background = "#f8fbff";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.borderColor = "#cbd5e1";
                  e.currentTarget.style.background = "#ffffff";
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 700, fontSize: "14.5px", color: "#0f172a" }}>
                    {item.title}
                  </div>
                  <div style={{ fontSize: "12.5px", color: "#64748b", marginTop: "4px", lineHeight: 1.35 }}>
                    {item.desc}
                  </div>
                </div>
                <span
                  style={{
                    flexShrink: 0,
                    whiteSpace: "nowrap",
                    padding: "7px 12px",
                    borderRadius: "8px",
                    background: "#eff6ff",
                    border: "1px solid #bfdbfe",
                    color: "#1d4ed8",
                    fontWeight: 600,
                    fontSize: "13px",
                  }}
                >
                  📥 Tải PDF
                </span>
              </button>
            ))}

            <div className="modal-actions" style={{ marginTop: "6px" }}>
              <button type="button" className="btn btn-secondary" onClick={() => setShowFormsModal(false)}>
                Đóng
              </button>
            </div>
          </div>
        </Modal>

        {/* Modal xuất KRT */}
        <Modal
          isOpen={showKrtModal}
          onClose={() => setShowKrtModal(false)}
          title="Xuất file .krt cho HLV"
        >
          <div className="krt-form">
            <p className="krt-description">
              File .krt chứa thông tin giải đấu và thời gian cho phép HLV nhập
              danh sách VĐV.
            </p>
            <div className="form-row">
              <div className="input-group">
                <label className="input-label">Thời gian bắt đầu nhập *</label>
                <DateTimeInput
                  value={krtFormData.startTime}
                  onChange={(e) =>
                    setKrtFormData((prev) => ({
                      ...prev,
                      startTime: e.target.value,
                    }))
                  }
                />
              </div>
              <div className="input-group">
                <label className="input-label">Thời gian kết thúc nhập *</label>
                <DateTimeInput
                  value={krtFormData.endTime}
                  onChange={(e) =>
                    setKrtFormData((prev) => ({
                      ...prev,
                      endTime: e.target.value,
                    }))
                  }
                />
              </div>
            </div>
            <div className="events-section">
              <h4>Nội dung thi đấu ({krtFormData.events.length})</h4>
              {krtFormData.events.length > 0 && (
                <div className="events-list">
                  {krtFormData.events.map((event) => (
                    <div key={event.id} className="event-item">
                      <span>{event.name}</span>
                      <button
                        type="button"
                        className="remove-event-btn"
                        onClick={() => handleRemoveEvent(event.id)}
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="add-event-form">
                <input
                  type="text"
                  className="input"
                  value={newEvent.name}
                  onChange={(e) =>
                    setNewEvent((prev) => ({ ...prev, name: e.target.value }))
                  }
                  placeholder="Tên nội dung (VD: Kumite Nam -60kg)"
                />
                <div style={{ display: "flex", gap: "8px", marginTop: "8px" }}>
                  <select
                    className="input"
                    value={newEvent.gender}
                    onChange={(e) =>
                      setNewEvent((prev) => ({
                        ...prev,
                        gender: e.target.value,
                      }))
                    }
                  >
                    <option value="any">Tất cả</option>
                    <option value="male">Nam</option>
                    <option value="female">Nữ</option>
                  </select>
                  <select
                    className="input"
                    value={newEvent.type}
                    onChange={(e) =>
                      setNewEvent((prev) => ({ ...prev, type: e.target.value }))
                    }
                  >
                    <option value="kumite">Kumite</option>
                    <option value="kata">Kata</option>
                  </select>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={handleAddEvent}
                  >
                    + Thêm
                  </button>
                </div>
              </div>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowKrtModal(false)}
              >
                Hủy
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleExportKrt}
              >
                📤 Xuất file .krt
              </button>
            </div>
          </div>
        </Modal>

        {/* Modal xuất KMatch */}
        <Modal
          isOpen={showKmatchModal}
          onClose={() => setShowKmatchModal(false)}
          title="Xuất file chấm điểm cho Thư ký"
        >
          <div className="krt-form">
            <p className="krt-description">
              Tạo file .kmatch chứa thông tin trận đấu để Thư ký nhập điểm.
            </p>
            <div className="input-group">
              <label
                className="checkbox-label"
                style={{ display: "flex", gap: "8px", alignItems: "center" }}
              >
                <input
                  type="checkbox"
                  checked={kmatchSettings.scoringEnabled}
                  onChange={(e) =>
                    setKmatchSettings((prev) => ({
                      ...prev,
                      scoringEnabled: e.target.checked,
                    }))
                  }
                />
                Cho phép nhập điểm ngay
              </label>
            </div>
            <div className="form-row">
              <div className="input-group">
                <label className="input-label">Thời gian bắt đầu nhập</label>
                <DateTimeInput
                  value={kmatchSettings.startTime}
                  onChange={(e) =>
                    setKmatchSettings((prev) => ({
                      ...prev,
                      startTime: e.target.value,
                    }))
                  }
                />
              </div>
              <div className="input-group">
                <label className="input-label">Thời gian kết thúc nhập</label>
                <DateTimeInput
                  value={kmatchSettings.endTime}
                  onChange={(e) =>
                    setKmatchSettings((prev) => ({
                      ...prev,
                      endTime: e.target.value,
                    }))
                  }
                />
              </div>
            </div>
            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowKmatchModal(false)}
              >
                Hủy
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleExportKmatch}
              >
                🎯 Xuất file .kmatch
              </button>
            </div>
          </div>{" "}
        </Modal>

        <ConfirmDialog
          isOpen={confirmDialog.open}
          title="Xác nhận xóa"
          message={confirmDialog.message}
          onConfirm={() => confirmDialog.onConfirm?.()}
          onCancel={() =>
            setConfirmDialog({ open: false, message: "", onConfirm: null })
          }
          confirmText="Xóa"
          cancelText="Hủy"
          type="danger"
        />

        {/* Modal xem trước import VĐV từ CLB */}
        <Modal
          isOpen={!!clubImportResult}
          onClose={() => setClubImportResult(null)}
          title="📥 Xem trước Import VĐV từ CLB"
        >
          {clubImportResult && (
            <div style={{ maxHeight: '60vh', overflowY: 'auto' }}>
              {/* Summary */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '12px', marginBottom: '16px' }}>
                <div style={{ background: 'rgba(99, 102, 241, 0.1)', padding: '12px', borderRadius: '8px', textAlign: 'center' }}>
                  <div style={{ fontSize: '24px', fontWeight: 'bold', color: '#6366f1' }}>{clubImportResult.totalFiles}</div>
                  <div style={{ fontSize: '13px', color: '#94a3b8' }}>File CLB</div>
                </div>
                <div style={{ background: 'rgba(16, 185, 129, 0.1)', padding: '12px', borderRadius: '8px', textAlign: 'center' }}>
                  <div style={{ fontSize: '24px', fontWeight: 'bold', color: '#10b981' }}>{clubImportResult.totalMatched}</div>
                  <div style={{ fontSize: '13px', color: '#94a3b8' }}>VĐV khớp hạng mục</div>
                </div>
                <div style={{ background: clubImportResult.totalUnmatched > 0 ? 'rgba(239, 68, 68, 0.1)' : 'rgba(100, 116, 139, 0.1)', padding: '12px', borderRadius: '8px', textAlign: 'center' }}>
                  <div style={{ fontSize: '24px', fontWeight: 'bold', color: clubImportResult.totalUnmatched > 0 ? '#ef4444' : '#64748b' }}>{clubImportResult.totalUnmatched}</div>
                  <div style={{ fontSize: '13px', color: '#94a3b8' }}>Không khớp</div>
                </div>
              </div>

              {/* Per-club breakdown */}
              {clubImportResult.results.map((result, idx) => (
                <div key={idx} style={{ background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(148, 163, 184, 0.2)', borderRadius: '8px', padding: '12px', marginBottom: '8px' }}>
                  <div style={{ fontWeight: '600', marginBottom: '4px' }}>
                    🏢 {result.clubName || result.fileName}
                    {result.coachName && <span style={{ fontWeight: '400', color: '#94a3b8', marginLeft: '8px' }}>HLV: {result.coachName}</span>}
                  </div>
                  <div style={{ fontSize: '13px', color: '#94a3b8' }}>
                    {result.athletes.length} VĐV • File: {result.fileName}
                  </div>
                </div>
              ))}

              {/* Matched details by category */}
              {clubImportResult.totalMatched > 0 && (
                <div style={{ marginTop: '16px' }}>
                  <h4 style={{ marginBottom: '8px' }}>✅ VĐV khớp hạng mục:</h4>
                  {Object.entries(
                    clubImportResult.matchDetails.reduce((acc, item) => {
                      if (!acc[item.categoryName]) acc[item.categoryName] = [];
                      acc[item.categoryName].push(item);
                      return acc;
                    }, {})
                  ).map(([catName, items]) => (
                    <div key={catName} style={{ background: 'rgba(16, 185, 129, 0.1)', border: '1px solid rgba(16, 185, 129, 0.2)', borderRadius: '6px', padding: '8px 12px', marginBottom: '6px', fontSize: '13px' }}>
                      <strong>{catName}</strong> — {items.length} VĐV
                      <span style={{ color: '#94a3b8', marginLeft: '8px' }}>
                        ({items.map((i) => i.athlete.name).join(', ')})
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* Unmatched athletes */}
              {clubImportResult.totalUnmatched > 0 && (
                <div style={{ marginTop: '16px' }}>
                  <h4 style={{ color: '#ef4444', marginBottom: '8px' }}>⚠️ VĐV không khớp hạng mục ({clubImportResult.totalUnmatched}):</h4>
                  <div style={{ background: 'rgba(239, 68, 68, 0.1)', border: '1px solid rgba(239, 68, 68, 0.2)', borderRadius: '8px', padding: '12px', fontSize: '13px' }}>
                    {clubImportResult.unmatchedAthletes.map((a, idx) => (
                      <div key={idx} style={{ marginBottom: '4px' }}>
                        • <strong>{a.name}</strong> ({a.clubName}) — Nội dung: "{a.eventName || 'Trống'}"
                      </div>
                    ))}
                    <p style={{ marginTop: '8px', color: '#fca5a5', fontStyle: 'italic' }}>
                      Các VĐV này sẽ KHÔNG được import. Kiểm tra lại tên nội dung trong file Excel khớp với tên hạng mục trong giải đấu.
                    </p>
                  </div>
                </div>
              )}

              {/* Errors */}
              {clubImportResult.errors.length > 0 && (
                <div style={{ marginTop: '16px', background: 'rgba(239, 68, 68, 0.1)', border: '1px solid #ef4444', borderRadius: '8px', padding: '12px' }}>
                  <strong style={{ color: '#ef4444' }}>Lỗi:</strong>
                  <ul style={{ margin: '8px 0 0 16px', fontSize: '13px', color: '#fca5a5' }}>
                    {clubImportResult.errors.map((error, i) => (
                      <li key={i}>{error}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Actions */}
              <div className="modal-actions" style={{ marginTop: '20px' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setClubImportResult(null)}
                >
                  Hủy
                </button>
                {clubImportResult.totalMatched > 0 && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleConfirmClubImport}
                  >
                    ✅ Import {clubImportResult.totalMatched} VĐV
                  </button>
                )}
              </div>
            </div>
          )}
        </Modal>

        {/* Bulk Draw Modal */}
        <Modal
          isOpen={showBulkDrawModal}
          onClose={() => {
            if (!bulkDrawing) setShowBulkDrawModal(false);
          }}
          title="🎲 Bốc thăm hàng loạt"
        >
          <div style={{maxHeight: '60vh', overflowY: 'auto'}}>
            {bulkDrawing ? (
              <div style={{minHeight:'360px',display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',padding:'32px 24px',textAlign:'center'}}>
                <div style={{fontSize:'64px',marginBottom:'8px'}}>🎲</div>
                <h3 style={{margin:'0 0 8px',fontSize:'22px',color:'#1e293b'}}>Đang bốc thăm tất cả...</h3>
                <p style={{margin:'0 0 18px',fontSize:'13px',color:'#64748b'}}>
                  Hệ thống đang xáo trộn và tạo sơ đồ thi đấu
                </p>
                <div style={{fontSize:'76px',lineHeight:1,fontWeight:900,color:'#4f46e5',fontVariantNumeric:'tabular-nums'}}>
                  {bulkDrawCountdown}
                </div>
                <div style={{fontSize:'13px',fontWeight:600,color:'#64748b',marginTop:'6px'}}>giây</div>
                <div style={{width:'min(360px, 90%)',height:'10px',background:'#e2e8f0',borderRadius:'999px',overflow:'hidden',marginTop:'24px'}}>
                  <div
                    style={{
                      width:`${((30 - bulkDrawCountdown) / 30) * 100}%`,
                      height:'100%',
                      background:'linear-gradient(90deg,#6366f1,#8b5cf6)',
                      borderRadius:'999px',
                      transition:'width 0.25s linear'
                    }}
                  />
                </div>
                <p style={{margin:'14px 0 0',fontSize:'12px',color:'#94a3b8'}}>
                  Vui lòng chờ, không đóng cửa sổ trong lúc bốc thăm.
                </p>
              </div>
            ) : !bulkDrawResults ? (
              <>
                <p style={{color:'#64748b',fontSize:'13px',marginBottom:'12px'}}>
                  Chọn các nội dung muốn bốc thăm. Ngưỡng hiện tại là ≥ {allowTwoParticipantsDraw ? 2 : 3} VĐV/đội.
                </p>

                <label
                  style={{
                    display:'flex',alignItems:'center',gap:'10px',padding:'10px 12px',
                    background:allowTwoParticipantsDraw?'#ecfdf5':'#fffbeb',
                    border:`1px solid ${allowTwoParticipantsDraw?'#86efac':'#fde68a'}`,
                    borderRadius:'8px',marginBottom:'10px',cursor:'pointer'
                  }}
                >
                  <input
                    type="checkbox"
                    checked={allowTwoParticipantsDraw}
                    disabled={bulkDrawing}
                    onChange={(e) => handleAllowTwoParticipantsDraw(e.target.checked)}
                    style={{width:'17px',height:'17px',accentColor:'#16a34a'}}
                  />
                  <span style={{fontSize:'13px',fontWeight:700,color:'#334155'}}>
                    ⚙️ Cho phép bốc thăm khi chỉ có 2 VĐV hoặc 2 đội
                  </span>
                  <span style={{marginLeft:'auto',fontSize:'11px',fontWeight:700,color:allowTwoParticipantsDraw?'#15803d':'#a16207'}}>
                    {allowTwoParticipantsDraw ? 'Đang bật' : 'Mặc định: cần 3'}
                  </span>
                </label>

                {/* Select all */}
                <div style={{display:'flex',alignItems:'center',gap:'8px',padding:'8px 12px',background:'#f1f5f9',borderRadius:'8px',marginBottom:'8px'}}>
                  <input
                    type="checkbox"
                    disabled={bulkDrawing}
                    checked={bulkDrawableCategories.length > 0 && bulkDrawableCategories.every(c => bulkDrawSelection[c.id])}
                    onChange={(e) => {
                      const newSel = {...bulkDrawSelection};
                      tournament.categories.forEach(cat => {
                        if (canBulkDrawCategory(cat)) newSel[cat.id] = e.target.checked;
                      });
                      setBulkDrawSelection(newSel);
                    }}
                    style={{width:'16px',height:'16px',accentColor:'#6366f1'}}
                  />
                  <span style={{fontWeight:600,fontSize:'13px',color:'#334155'}}>Chọn tất cả</span>
                  <span style={{marginLeft:'auto',fontSize:'12px',color:'#64748b'}}>
                    {Object.values(bulkDrawSelection).filter(Boolean).length} / {drawableCount} đã chọn
                  </span>
                </div>

                {/* Category list */}
                <div style={{display:'flex',flexDirection:'column',gap:'4px'}}>
                  {tournament.categories.map(cat => {
                    const athleteCount = cat.athletes?.length || 0;
                    const isTeamCategory = isTeamCategoryForDraw(cat);
                    const teamCount = isTeamCategory
                      ? getTeamCountFromAthletes(cat.athletes || [], cat, tournament)
                      : 0;
                    const canDraw = canBulkDrawCategory(cat);
                    const hasBracket = !!cat.bracket;
                    return (
                      <label
                        key={cat.id}
                        style={{
                          display:'flex',alignItems:'center',gap:'10px',padding:'8px 12px',
                          borderRadius:'8px',border:'1px solid #e2e8f0',cursor: canDraw ? 'pointer' : 'not-allowed',
                          opacity: canDraw ? 1 : 0.5,
                          background: bulkDrawSelection[cat.id] ? '#eef2ff' : '#fff',
                          transition: 'all 0.15s'
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={!!bulkDrawSelection[cat.id]}
                          disabled={!canDraw || bulkDrawing}
                          onChange={(e) => setBulkDrawSelection(prev => ({...prev, [cat.id]: e.target.checked}))}
                          style={{width:'16px',height:'16px',accentColor:'#6366f1'}}
                        />
                        <span className={`cat-type-dot ${cat.type}`} style={{width:'8px',height:'8px',borderRadius:'50%',background: cat.type==='kumite'?'#ef4444':'#3b82f6',flexShrink:0}}></span>
                        <span style={{flex:1,fontWeight:600,fontSize:'13px',color:'#1e293b'}}>{cat.name}</span>
                        <span style={{fontSize:'11px',color:'#64748b'}}>
                          {isTeamCategory ? `${teamCount} đội (${athleteCount} VĐV)` : `${athleteCount} VĐV`}
                        </span>
                        {hasBracket && <span style={{fontSize:'10px',background:'#dcfce7',color:'#16a34a',padding:'2px 6px',borderRadius:'4px',fontWeight:600}}>✓ Đã bốc</span>}
                        {!hasBracket && !canDraw && <span style={{fontSize:'10px',background:'#fef2f2',color:'#dc2626',padding:'2px 6px',borderRadius:'4px',fontWeight:600}}>Không đủ điều kiện</span>}
                      </label>
                    );
                  })}
                </div>

                <div className="modal-actions" style={{marginTop:'16px'}}>
                  <button className="btn btn-secondary" onClick={() => setShowBulkDrawModal(false)} disabled={bulkDrawing}>Hủy</button>
                  <button
                    className="btn btn-primary"
                    onClick={handleBulkDraw}
                    disabled={bulkDrawing || Object.values(bulkDrawSelection).filter(Boolean).length === 0}
                  >
                    {bulkDrawing ? (
                      <span className="bulk-draw-loading">
                        <span className="bulk-draw-spinner" aria-hidden="true" />
                        Đang bốc thăm...
                      </span>
                    ) : `🎲 Bốc thăm ${Object.values(bulkDrawSelection).filter(Boolean).length} nội dung`}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:'12px',gap:'12px',flexWrap:'wrap'}}>
                  <h3 style={{color:'#16a34a',margin:0,fontSize:'18px'}}>✅ Kết quả bốc thăm</h3>
                  {bulkDrawResults.success.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => handleReviewBulkDrawCategory(bulkDrawResults.success[0])}
                      style={{
                        background:'linear-gradient(135deg,#6366f1,#4f46e5)',
                        border:'none',fontSize:'13px',fontWeight:700,padding:'8px 16px',
                        display:'inline-flex',alignItems:'center',gap:'6px',borderRadius:'8px',
                        boxShadow:'0 3px 10px rgba(99,102,241,0.25)',cursor:'pointer'
                      }}
                    >
                      📊 Kiểm tra tất cả sơ đồ ({bulkDrawResults.success.length}) →
                    </button>
                  )}
                </div>

                {bulkDrawResults.success.length > 0 && (
                  <div style={{marginBottom:'16px'}}>
                    <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:'6px'}}>
                      <h4 style={{color:'#16a34a',fontSize:'14px',fontWeight:700,margin:0}}>
                        ✅ Thành công ({bulkDrawResults.success.length} nội dung)
                      </h4>
                    </div>
                    <p style={{fontSize:'12px',color:'#475569',margin:'0 0 10px',lineHeight:1.4}}>
                      👇 Chọn một nội dung bên dưới để xem sơ đồ, hoặc bấm <strong>"Kiểm tra tất cả sơ đồ"</strong> để duyệt lần lượt; bạn có thể <strong>kéo-thả hoán đổi VĐV</strong> hoặc <strong>bốc lại</strong>:
                    </p>
                    <div style={{display:'flex',flexDirection:'column',gap:'6px',maxHeight:'42vh',overflowY:'auto',paddingRight:'4px'}}>
                      {bulkDrawResults.success.map((r, i) => (
                        <button
                          key={r.categoryId || r.id || i}
                          type="button"
                          onClick={() => handleReviewBulkDrawCategory(r)}
                          style={{
                            width:'100%', display:'flex', alignItems:'center', gap:'10px', textAlign:'left',
                            padding:'10px 12px', borderRadius:'8px', cursor:'pointer',
                            background:'#ffffff', border:'1px solid #cbd5e1',
                            boxShadow:'0 1px 3px rgba(0,0,0,0.05)', transition:'all 0.15s ease-in-out'
                          }}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.borderColor = '#6366f1';
                            e.currentTarget.style.background = '#f5f3ff';
                            e.currentTarget.style.transform = 'translateY(-1px)';
                            e.currentTarget.style.boxShadow = '0 4px 12px rgba(99,102,241,0.15)';
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.borderColor = '#cbd5e1';
                            e.currentTarget.style.background = '#ffffff';
                            e.currentTarget.style.transform = 'none';
                            e.currentTarget.style.boxShadow = '0 1px 3px rgba(0,0,0,0.05)';
                          }}
                          title={`Xem sơ đồ thi đấu: ${r.name}`}
                        >
                          <span style={{
                            display:'inline-flex',alignItems:'center',justifyContent:'center',
                            width:'22px',height:'22px',borderRadius:'50%',background:'#dcfce7',color:'#16a34a',
                            fontWeight:700,fontSize:'12px',flexShrink:0
                          }}>✓</span>
                          <div style={{flex:1,minWidth:0}}>
                            <div style={{fontWeight:600,fontSize:'13px',color:'#1e293b',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>
                              {r.name}
                            </div>
                            <div style={{fontSize:'11px',color:'#64748b'}}>
                              {r.athletes}{typeof r.athletes === "number" ? " VĐV" : ""} • Đã tạo sơ đồ thi đấu
                            </div>
                          </div>
                          <span style={{
                            fontSize:'12px',fontWeight:700,color:'#4f46e5',background:'#eef2ff',
                            padding:'4px 10px',borderRadius:'6px',border:'1px solid #c7d2fe',
                            display:'inline-flex',alignItems:'center',gap:'4px',flexShrink:0
                          }}>
                            📊 Xem sơ đồ →
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {bulkDrawResults.failed.length > 0 && (
                  <div style={{marginBottom:'12px'}}>
                    <h4 style={{color:'#dc2626',fontSize:'13px',marginBottom:'6px'}}>❌ Thất bại ({bulkDrawResults.failed.length})</h4>
                    {bulkDrawResults.failed.map((r, i) => (
                      <div key={i} style={{padding:'4px 8px',fontSize:'12px',color:'#dc2626'}}>
                        • {r.name}: {r.error}
                      </div>
                    ))}
                  </div>
                )}

                {bulkDrawResults.skipped.length > 0 && (
                  <div style={{marginBottom:'12px'}}>
                    <h4 style={{color:'#d97706',fontSize:'13px',marginBottom:'6px'}}>⚠️ Bỏ qua ({bulkDrawResults.skipped.length})</h4>
                    {bulkDrawResults.skipped.map((r, i) => (
                      <div key={i} style={{padding:'4px 8px',fontSize:'12px',color:'#92400e'}}>
                        • {r.name}: {r.reason}
                      </div>
                    ))}
                  </div>
                )}

                <div className="modal-actions" style={{marginTop:'16px',display:'flex',gap:'10px',flexWrap:'wrap',justifyContent:'flex-end'}}>
                  {bulkDrawResults.success.length > 0 && (
                    <>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => {
                          setShowBulkDrawModal(false);
                          const drawnCats = tournament.categories.filter(c => c.bracket);
                          setCategoriesToExport(drawnCats);
                          setShowExportPDFModal(true);
                        }}
                      >
                        📄 Xuất PDF tất cả ({bulkDrawResults.success.length} sơ đồ)
                      </button>

                    </>
                  )}
                  <button className="btn btn-secondary" onClick={() => setShowBulkDrawModal(false)}>Đóng</button>
                </div>
              </>
            )}
          </div>
        </Modal>

        {/* Link Modal */}
        <Modal
          isOpen={showLinkModal}
          onClose={() => setShowLinkModal(false)}
          title="🔗 Link đăng ký trực tiếp"
        >
        <div style={{ padding: "20px" }}>
          <p
            style={{
              fontSize: "14px",
              color: "#64748b",
              marginBottom: "16px",
              lineHeight: 1.5,
            }}
          >
            HLV chỉ cần mở link này là có thể nhập danh sách VĐV ngay lập tức mà
            không cần tải file .krt:
          </p>
          
          <div className="link-time-settings" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px', marginBottom: '16px' }}>
            <div className="input-group">
              <label className="input-label" style={{ marginBottom: '4px', display: 'block' }}>Thời gian bắt đầu nhập</label>
              <DateTimeInput
                value={linkStartTime}
                onChange={(e) => setLinkStartTime(e.target.value)}
              />
            </div>
            <div className="input-group">
              <label className="input-label" style={{ marginBottom: '4px', display: 'block' }}>Thời gian kết thúc nhập</label>
              <DateTimeInput
                value={linkEndTime}
                onChange={(e) => setLinkEndTime(e.target.value)}
              />
            </div>
          </div>

          <div
            style={{
              background: "#f1f5f9",
              padding: "12px",
              borderRadius: "8px",
              border: "1px solid #e2e8f0",
              wordBreak: "break-all",
              fontFamily: "monospace",
              fontSize: "13px",
              color: "#0f172a",
              marginBottom: "20px",
            }}
          >
            {`${REGISTRATION_BASE_URL}/${publishedSlug || '...'}`}
          </div>
          <div className="modal-actions" style={{ flexDirection: 'column', gap: '8px' }}>
            <button
              className="btn btn-primary"
              onClick={() => {
                const url = `${REGISTRATION_BASE_URL}/${publishedSlug}`;
                navigator.clipboard.writeText(url);
                toast.success("Đã sao chép link!");
              }}
              style={{ width: "100%" }}
              disabled={!publishedSlug}
            >
              📋 Sao chép Link
            </button>
            <div style={{ display: 'flex', gap: '8px', width: '100%' }}>
              <button
                className="btn btn-secondary"
                onClick={handlePublishTournament}
                style={{ flex: 1 }}
                disabled={publishing}
              >
                {publishedSlug ? "🔄 Cập nhật" : "🚀 Tạo Link"}
              </button>
              {publishedSlug && (
                <button
                  className="btn btn-danger"
                  onClick={handleUnpublishTournament}
                  style={{ flex: 1 }}
                  disabled={publishing}
                >
                  🗑️ Xóa link
                </button>
              )}
            </div>
          </div>
        </div>
        </Modal>

        {/* Modal chọn nội dung chia Sigma */}
        <Modal
          isOpen={showSplitModal}
          onClose={() => setShowSplitModal(false)}
          title="Chọn nội dung áp dụng Sigma"
        >
          <div className="split-selection-modal" style={{ maxHeight: '70vh', overflowY: 'auto' }}>
            <p style={{ fontSize: '14px', color: '#64748b', marginBottom: '16px' }}>
              Dưới đây là danh sách các nội dung. Bạn có thể ép buộc chia nhánh (✂️) hoặc tắt chia nhánh (🚫) cho từng hạng mục.
              Nhánh Sigma giúp chia các bảng đông người thành nhiều phần để thi đấu song song.
            </p>
            
            <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', flexWrap: 'wrap' }}>
               <button className="btn btn-sm btn-secondary" onClick={() => {
                 tournament.categories.forEach(c => {
                   dispatch({ type: ACTIONS.UPDATE_CATEGORY, payload: { id: c.id, sigmaSplitEnabled: undefined } });
                 });
                 toast.info("Đã đặt lại tất cả về mặc định");
               }} style={{ padding: '4px 12px', fontSize: '12px' }}>Đặt lại tất cả</button>
               <button className="btn btn-sm btn-secondary" onClick={() => {
                 tournament.categories.filter(c => c.type === 'kata').forEach(c => {
                   dispatch({ type: ACTIONS.UPDATE_CATEGORY, payload: { id: c.id, sigmaSplitEnabled: true } });
                 });
                 toast.success("Đã bật Sigma cho toàn bộ Kata");
               }} style={{ padding: '4px 12px', fontSize: '12px' }}>Bật toàn bộ Kata</button>
               <button className="btn btn-sm btn-secondary" onClick={() => {
                 tournament.categories.filter(c => c.type === 'kumite').forEach(c => {
                   dispatch({ type: ACTIONS.UPDATE_CATEGORY, payload: { id: c.id, sigmaSplitEnabled: true } });
                 });
                 toast.success("Đã bật Sigma cho toàn bộ Kumite");
               }} style={{ padding: '4px 12px', fontSize: '12px' }}>Bật toàn bộ Kumite</button>
            </div>

            <table className="table table-compact" style={{ width: '100%', fontSize: '13px' }}>
              <thead>
                <tr style={{ textAlign: 'left', background: '#f8fafc' }}>
                  <th style={{ padding: '8px' }}>Hạng mục</th>
                  <th style={{ padding: '8px', textAlign: 'center' }}>VĐV</th>
                  <th style={{ padding: '8px', textAlign: 'center' }}>Trạng thái</th>
                  <th style={{ padding: '8px', textAlign: 'center' }}>Hành động</th>
                </tr>
              </thead>
              <tbody>
                {tournament.categories.map(cat => {
                  const threshold = tournament.splitSettings?.threshold || 20;
                  const athleteCount = cat.athletes?.length || 0;
                  const isSplitting = cat.sigmaSplitEnabled === true || (cat.sigmaSplitEnabled !== false && tournament.splitSettings?.enabled && athleteCount > threshold);
                  
                  return (
                    <tr key={cat.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                      <td style={{ padding: '8px' }}>
                        <div style={{ fontWeight: 600 }}>{cat.name}</div>
                        <div style={{ fontSize: '11px', color: '#94a3b8' }}>
                          {cat.type === 'kata' ? '🥋 Kata' : '⚔️ Kumite'} • {cat.gender === 'male' ? 'Nam' : 'Nữ'}
                        </div>
                      </td>
                      <td style={{ padding: '8px', textAlign: 'center' }}>{athleteCount}</td>
                      <td style={{ padding: '8px', textAlign: 'center' }}>
                        {isSplitting ? (
                          <span style={{ color: '#059669', fontWeight: 600 }}>✅ Sẽ chia</span>
                        ) : (
                          <span style={{ color: '#94a3b8' }}>Không chia</span>
                        )}
                      </td>
                      <td style={{ padding: '8px', textAlign: 'center' }}>
                         <div style={{ display: 'flex', gap: '4px', justifyContent: 'center' }}>
                            <button 
                              onClick={() => dispatch({ type: ACTIONS.UPDATE_CATEGORY, payload: { id: cat.id, sigmaSplitEnabled: true } })}
                              title="Bắt buộc chia"
                              style={{ 
                                padding: '4px 8px', borderRadius: '4px', border: '1px solid #7c3aed', 
                                background: cat.sigmaSplitEnabled === true ? '#7c3aed' : '#fff',
                                color: cat.sigmaSplitEnabled === true ? '#fff' : '#7c3aed',
                                cursor: 'pointer', fontSize: '12px'
                              }}
                            >✂️</button>
                            <button 
                              onClick={() => dispatch({ type: ACTIONS.UPDATE_CATEGORY, payload: { id: cat.id, sigmaSplitEnabled: false } })}
                              title="Tắt chia"
                              style={{ 
                                padding: '4px 8px', borderRadius: '4px', border: '1px solid #94a3b8',
                                background: cat.sigmaSplitEnabled === false ? '#64748b' : '#fff',
                                color: cat.sigmaSplitEnabled === false ? '#fff' : '#64748b',
                                cursor: 'pointer', fontSize: '12px'
                              }}
                            >🚫</button>
                            <button 
                              onClick={() => dispatch({ type: ACTIONS.UPDATE_CATEGORY, payload: { id: cat.id, sigmaSplitEnabled: undefined } })}
                              title="Theo cài đặt chung"
                              style={{ 
                                padding: '4px 8px', borderRadius: '4px', border: '1px solid #e2e8f0',
                                background: cat.sigmaSplitEnabled === undefined ? '#f1f5f9' : '#fff',
                                color: '#475569',
                                cursor: 'pointer', fontSize: '12px'
                              }}
                            >⚙️</button>
                         </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="modal-actions" style={{ marginTop: '20px' }}>
            <button className="btn btn-primary" onClick={() => setShowSplitModal(false)} style={{ width: '100%' }}>Đóng</button>
          </div>
        </Modal>

        {/* Modal xuất PDF chọn lọc - Giao diện nâng cấp đầy đủ */}
        <Modal
          isOpen={showExportPDFModal}
          onClose={() => {
            if (!exportingPDF) setShowExportPDFModal(false);
          }}
          title="Tùy chọn xuất PDF tất cả sơ đồ"
        >
          <div className="export-pdf-selection" style={{ padding: '4px' }}>
            <p style={{ fontSize: '14px', color: '#64748b', marginBottom: '20px', lineHeight: '1.5' }}>
              Hệ thống sẽ tổng hợp các sơ đồ đã chọn vào một file PDF vector chất lượng cao, giúp bạn in ấn hàng loạt nhanh chóng.
            </p>

            {/* Bộ lọc Dimension - Sửa lỗi tràn ngang bằng cách xếp chồng dọc */}
            <div style={{ 
              background: '#f8fafc', 
              padding: '16px 20px', 
              borderRadius: '16px', 
              border: '1px solid #e2e8f0',
              display: 'flex',
              flexDirection: 'column',
              gap: '16px',
              marginBottom: '20px'
            }}>
              {/* Thể thức */}
              <div className="filter-group">
                <label style={{ fontSize: '12px', fontWeight: 800, color: '#475569', display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '8px', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  🥋 Thể thức
                </label>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  {[
                    { id: 'all', label: 'Tất cả', color: '#7c3aed' },
                    { id: 'kata', label: 'KATA', color: '#7c3aed' },
                    { id: 'kumite', label: 'KUMITE', color: '#7c3aed' }
                  ].map(t => (
                    <button 
                      key={t.id}
                      onClick={() => {
                        const nextFilter = { ...exportFilter, type: t.id };
                        setExportFilter(nextFilter);
                        applyBulkFilter(nextFilter);
                      }}
                      style={{ 
                        padding: '8px 16px', fontSize: '11px', borderRadius: '10px', cursor: 'pointer',
                        transition: 'all 0.2s',
                        border: exportFilter.type === t.id ? `2px solid ${t.color}` : '2px solid #e2e8f0',
                        background: exportFilter.type === t.id ? t.color : '#fff',
                        color: exportFilter.type === t.id ? '#fff' : '#64748b',
                        fontWeight: 700,
                        minWidth: '80px'
                      }}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Tính chất */}
              <div className="filter-group">
                <label style={{ fontSize: '12px', fontWeight: 800, color: '#475569', display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '8px', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  👥 Tính chất
                </label>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  {[
                    { id: 'all', label: 'Tất cả', color: '#2563eb' },
                    { id: 'individual', label: 'Cá nhân', color: '#2563eb' },
                    { id: 'team', label: 'Đồng đội', color: '#2563eb' }
                  ].map(f => (
                    <button 
                      key={f.id}
                      onClick={() => {
                        const nextFilter = { ...exportFilter, format: f.id };
                        setExportFilter(nextFilter);
                        applyBulkFilter(nextFilter);
                      }}
                      style={{ 
                        padding: '8px 16px', fontSize: '11px', borderRadius: '10px', cursor: 'pointer',
                        transition: 'all 0.2s',
                        border: exportFilter.format === f.id ? `2px solid ${f.color}` : '2px solid #e2e8f0',
                        background: exportFilter.format === f.id ? f.color : '#fff',
                        color: exportFilter.format === f.id ? '#fff' : '#64748b',
                        fontWeight: 700,
                        minWidth: '80px'
                      }}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Giới tính */}
              <div className="filter-group">
                  <label style={{ fontSize: '12px', fontWeight: 800, color: '#475569', display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '8px', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                    ⚤ Giới tính
                  </label>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    {[
                      { id: 'all', label: 'Tất cả', color: '#059669' },
                      { id: 'male', label: '♂ NAM', color: '#3b82f6' },
                      { id: 'female', label: '♀ NỮ', color: '#ec4899' }
                    ].map(g => (
                      <button 
                        key={g.id}
                        onClick={() => {
                          const nextFilter = { ...exportFilter, gender: g.id };
                          setExportFilter(nextFilter);
                          applyBulkFilter(nextFilter);
                        }}
                        style={{ 
                          padding: '8px 16px', fontSize: '11px', borderRadius: '10px', cursor: 'pointer',
                          transition: 'all 0.2s',
                          border: exportFilter.gender === g.id ? `2px solid ${g.color}` : '2px solid #e2e8f0',
                          background: exportFilter.gender === g.id ? g.color : '#fff',
                          color: exportFilter.gender === g.id ? '#fff' : '#64748b',
                          fontWeight: 700,
                          minWidth: '80px'
                        }}
                      >
                        {g.label}
                      </button>
                    ))}
                  </div>
              </div>
            </div>

            {/* Search & Actions */}
            <div style={{ display: 'flex', gap: '12px', marginBottom: '12px', alignItems: 'center' }}>
                <div style={{ position: 'relative', flex: 1 }}>
                  <input 
                    type="text" 
                    placeholder="Tìm tên nội dung..." 
                    value={searchQueryExport}
                    onChange={(e) => setSearchQueryExport(e.target.value)}
                    style={{ 
                      width: '100%', padding: '10px 12px 10px 36px', borderRadius: '10px', 
                      border: '1px solid #e2e8f0', fontSize: '14px', outline: 'none' 
                    }}
                  />
                  <span style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)', grayscale: 1 }}>🔍</span>
                </div>
                <div style={{ display: 'flex', gap: '8px' }}>
                   <button 
                     className="btn btn-secondary btn-sm"
                     onClick={() => setExportSelectedIds(tournament.categories.filter(c => c.bracket).map(c => c.id))}
                     style={{ borderRadius: '10px', fontWeight: 600 }}
                   >Chọn hết</button>
                   <button 
                     className="btn btn-secondary btn-sm"
                     onClick={() => setExportSelectedIds([])}
                     style={{ borderRadius: '10px', fontWeight: 600, color: '#ef4444' }}
                   >Bỏ chọn</button>
                </div>
            </div>

            {/* Category List */}
            <div style={{ 
              maxHeight: '400px', 
              overflowY: 'auto', 
              border: '1px solid #e2e8f0', 
              borderRadius: '16px',
              background: '#fff'
            }}>
              {tournament.categories
                .filter(c => c.bracket)
                .filter(c => {
                   if (!searchQueryExport) return true;
                   return c.name.toLowerCase().includes(searchQueryExport.toLowerCase());
                })
                .map((cat, idx) => {
                 const isChecked = exportSelectedIds.includes(cat.id);
                 const isTeam = cat.isTeam || cat.name.toLowerCase().includes('đồng đội') || cat.name.toLowerCase().includes('hỗn hợp');
                 
                 return (
                   <label 
                     key={cat.id} 
                     style={{ 
                       display: 'flex', alignItems: 'center', gap: '16px', padding: '12px 16px', 
                       background: isChecked ? 'linear-gradient(to right, #f5f3ff, #ede9fe)' : (idx % 2 === 0 ? '#fff' : '#f8fafc'), 
                       borderBottom: '1px solid #f1f5f9', cursor: 'pointer',
                       transition: 'background 0.2s'
                     }}
                   >
                     <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                       <input 
                         type="checkbox" 
                         checked={isChecked} 
                         onChange={() => {
                           if (isChecked) {
                             setExportSelectedIds(prev => prev.filter(id => id !== cat.id));
                           } else {
                             setExportSelectedIds(prev => [...prev, cat.id]);
                           }
                         }}
                         style={{ width: '20px', height: '20px', cursor: 'pointer', accentColor: '#7c3aed' }}
                       />
                     </div>
                     <div style={{ flex: 1 }}>
                        <div style={{ 
                          fontSize: '14px', 
                          fontWeight: 700, 
                          color: isChecked ? '#5b21b6' : '#1e293b',
                          marginBottom: '2px'
                        }}>
                          {cat.name}
                        </div>
                        <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
                          <span style={{ 
                            fontSize: '10px', fontWeight: 800, padding: '2px 6px', borderRadius: '4px',
                            background: cat.type === 'kata' ? '#f5f3ff' : '#fff1f2',
                            color: cat.type === 'kata' ? '#7c3aed' : '#e11d48',
                            border: `1px solid ${cat.type === 'kata' ? '#ddd6fe' : '#fecdd3'}`
                          }}>
                            {cat.type.toUpperCase()}
                          </span>
                          <span style={{ fontSize: '12px', color: '#94a3b8', display: 'flex', alignItems: 'center', gap: '4px' }}>
                            {isTeam ? '👥 Nhóm' : '👤 Cá nhân'} • {cat.athletes?.length || 0} VĐV
                          </span>
                          {cat.gender === 'male' ? <span style={{color:'#3b82f6'}}>♂️</span> : <span style={{color:'#ec4899'}}>♀️</span>}
                        </div>
                     </div>
                     {isChecked && <span style={{ color: '#7c3aed', fontWeight: 900 }}>✓</span>}
                   </label>
                 );
              })}
            </div>
            
            <div style={{ marginTop: '12px', textAlign: 'right', fontSize: '13px', color: '#64748b', fontWeight: 600 }}>
               Đã chọn <span style={{ color: '#7c3aed', fontSize: '16px' }}>{exportSelectedIds.length}</span> sơ đồ
            </div>
          </div>
          
          <div className="modal-actions" style={{ marginTop: '12px', gap: '12px' }}>
             <button 
               className="btn btn-primary" 
               style={{ 
                 flex: 2, background: 'linear-gradient(135deg, #7c3aed, #6d28d9)', 
                 padding: '14px', borderRadius: '12px', fontSize: '14px', fontWeight: 700,
                 boxShadow: '0 4px 15px -1px rgba(124, 58, 237, 0.4)'
               }}
               onClick={handleExportSelectedPDF}
               disabled={exportingPDF || exportSelectedIds.length === 0}
             >
               {exportingPDF ? "⏳ ĐANG XUẤT PDF..." : `🚀 XUẤT FILE PDF TỔNG HỢP (${exportSelectedIds.length})`}
             </button>
             <button 
               className="btn btn-secondary" 
               onClick={() => setShowExportPDFModal(false)}
               disabled={exportingPDF}
               style={{ flex: 1, padding: '14px', borderRadius: '12px', fontSize: '14px', fontWeight: 600 }}
             >
               HUỶ BỎ
             </button>
          </div>
          {exportingPDF && (
            <div style={{ marginTop: '12px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px', fontSize: '13px', fontWeight: 700, color: '#475569' }}>
                <span>{exportPDFProgress.label || "Đang xuất PDF..."}</span>
                <span>{exportPDFProgress.percent || 0}%</span>
              </div>
              <div style={{ height: '10px', background: '#e2e8f0', borderRadius: '999px', overflow: 'hidden' }}>
                <div
                  style={{
                    width: `${exportPDFProgress.percent || 0}%`,
                    height: '100%',
                    background: 'linear-gradient(90deg, #7c3aed, #0ea5e9)',
                    borderRadius: '999px',
                    transition: 'width 180ms ease',
                  }}
                />
              </div>
            </div>
          )}
        </Modal>


        {/* Modal Chia Bảng Đấu (Pools) */}
        <Modal
          isOpen={showSplitPoolsModal}
          onClose={() => setShowSplitPoolsModal(false)}
          title="Chia Hạng Mục Thành Nhiều Bảng"
        >
          <div style={{ padding: '10px' }}>
            <label style={{ fontWeight: 'bold', marginBottom: '10px', display: 'block' }}>
              Hạng mục: <em>{splitTargetCategory?.name}</em>
            </label>
            <p style={{ fontSize: '13px', color: '#64748b', marginBottom: '15px' }}>
              Hệ thống sẽ tự động phân bổ VĐV đồng đều vào các bảng. Mỗi bảng thi đấu độc lập, có huy chương riêng và được tính chung vào bảng toàn đoàn.
            </p>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '20px' }}>
              <label style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>Số bảng muốn chia:</label>
              <input
                type="number"
                value={splitPoolsCount}
                onChange={(e) => setSplitPoolsCount(Number(e.target.value))}
                min="2"
                max="16"
                style={{ width: '80px', padding: '6px 10px', border: '1px solid #cbd5e1', borderRadius: '6px', fontSize: '16px', fontWeight: 700, textAlign: 'center' }}
              />
              <span style={{ fontSize: '13px', color: '#64748b' }}>bảng (A, B, C...)</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
              <button
                className="btn btn-secondary"
                onClick={() => setShowSplitPoolsModal(false)}
              >
                Hủy
              </button>
              <button
                className="btn btn-primary"
                onClick={() => {
                  const n = parseInt(splitPoolsCount, 10);
                  if (n >= 2) {
                    dispatch({
                      type: ACTIONS.SPLIT_CATEGORY_POOLS,
                      payload: { categoryId: splitTargetCategory.id, numPools: n }
                    });
                    toast.success(`Đã chia thành ${n} bảng thành công! Xem danh sách bên dưới.`);
                    setShowSplitPoolsModal(false);
                    navigate(`/tournament/${id}`, { replace: true });
                  } else {
                    toast.error('Vui lòng nhập số lượng bảng hợp lệ (từ 2 trở lên).');
                  }
                }}
              >
                ✅ Xác nhận Chia Bảng
              </button>
            </div>
          </div>
        </Modal>

        {/* ===== MODAL XUẤT SIGMA THEO CLB ===== */}
        <Modal
          isOpen={showClubSigmaModal}
          onClose={() => { if (!exportingClubSigma) setShowClubSigmaModal(false); }}
          title="Xuất Sigma (Sơ đồ thi đấu) Theo CLB"
          size="large"
        >
          <div style={{ display: 'flex', height: '520px', margin: '-20px -24px 0', overflow: 'hidden' }}>

            {/* ── Panel trái: Danh sách CLB ── */}
            <div style={{
              width: '290px', flexShrink: 0,
              borderRight: '2px solid #e2e8f0',
              display: 'flex', flexDirection: 'column',
              background: '#f8fafc',
            }}>
              {/* Header Panel trái with Master Checkbox */}
              <div style={{
                padding: '12px 14px',
                borderBottom: '2px solid #cbd5e1',
                background: '#f1f5f9',
                flexShrink: 0,
                display: 'flex', alignItems: 'center', gap: '10px'
              }}>
                <input
                  type="checkbox"
                  checked={getClubsFromBrackets().length > 0 && getClubsFromBrackets().every(c => !!clubSigmaSelectedClubs[c.name])}
                  onChange={handleToggleAllClubs}
                  style={{ width: '18px', height: '18px', accentColor: '#7c3aed', cursor: 'pointer', flexShrink: 0 }}
                  title="Chọn tất cả / Bỏ chọn tất cả CLB"
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: '12px', fontWeight: 800, color: '#334155', textTransform: 'uppercase', letterSpacing: '0.03em' }}>
                    Tất cả CLB ({getClubsFromBrackets().length})
                  </div>
                  <div style={{ fontSize: '11px', color: '#64748b', marginTop: '1px' }}>
                    Đã tích chọn <strong>{getClubsFromBrackets().filter(c => !!clubSigmaSelectedClubs[c.name]).length}</strong> CLB
                  </div>
                </div>
              </div>

              {/* Club List */}
              <div style={{ flex: 1, overflowY: 'auto' }}>
                {getClubsFromBrackets().length === 0 ? (
                  <div style={{ padding: '24px 16px', fontSize: '13px', color: '#94a3b8', textAlign: 'center' }}>
                    Chưa có dữ liệu bốc thăm
                  </div>
                ) : (
                  getClubsFromBrackets().map(club => {
                    const isSelected = clubSigmaSelectedClub?.name === club.name;
                    const isChecked = !!clubSigmaSelectedClubs[club.name];
                    return (
                      <div
                        key={club.name}
                        onClick={() => handleSelectClubForSigma(club)}
                        style={{
                          width: '100%', padding: '11px 14px',
                          background: isSelected ? 'linear-gradient(to right, #ede9fe 0%, #f5f3ff 100%)' : 'transparent',
                          borderLeft: isSelected ? '4px solid #7c3aed' : '4px solid transparent',
                          borderBottom: '1px solid #e2e8f0',
                          cursor: 'pointer',
                          transition: 'all 0.15s',
                          display: 'flex', alignItems: 'center', gap: '10px',
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={(e) => handleToggleClubCheck(club.name, e)}
                          style={{ width: '17px', height: '17px', accentColor: '#7c3aed', cursor: 'pointer', flexShrink: 0 }}
                        />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{
                            fontSize: '13px', fontWeight: isSelected ? 700 : (isChecked ? 600 : 400),
                            color: isSelected ? '#5b21b6' : (isChecked ? '#1e293b' : '#64748b'),
                            lineHeight: 1.3,
                            wordBreak: 'break-word',
                          }}>{club.name}</div>
                          <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '2px' }}>
                            {club.catIds.length} nội dung
                          </div>
                        </div>
                        {isSelected && (
                          <span style={{ color: '#7c3aed', fontSize: '16px', fontWeight: 800, flexShrink: 0 }}>›</span>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* ── Panel phải: Nội dung CLB đang chọn ── */}
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: '#fff' }}>
              {!clubSigmaSelectedClub ? (
                <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: '14px', color: '#94a3b8' }}>
                  <div style={{ fontSize: '56px' }}>🏛️</div>
                  <div style={{ fontSize: '16px', fontWeight: 600, color: '#64748b' }}>Chọn hoặc tích chọn CLB ở cột bên trái</div>
                  <div style={{ fontSize: '13px', color: '#94a3b8', textAlign: 'center', maxWidth: '300px' }}>
                    Tích chọn tất cả CLB để xuất hàng loạt (mỗi CLB 1 file PDF) hoặc chọn từng CLB để lọc nội dung.
                  </div>
                </div>
              ) : (
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>

                  {/* Info bar */}
                  <div style={{
                    padding: '14px 20px', flexShrink: 0,
                    background: 'linear-gradient(135deg, #1e293b 0%, #334155 100%)',
                    borderBottom: '2px solid #7c3aed',
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px',
                  }}>
                    <div>
                      <div style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: '3px' }}>
                        Đang xem cấu hình CLB:
                      </div>
                      <div style={{ fontSize: '18px', fontWeight: 800, color: '#fff', lineHeight: 1.2 }}>
                        {clubSigmaSelectedClub.name}
                      </div>
                    </div>
                    <div style={{ textAlign: 'right', flexShrink: 0 }}>
                      <div style={{ fontSize: '24px', fontWeight: 900, color: '#a78bfa', lineHeight: 1 }}>
                        {clubSigmaSelectedClub.catIds.filter(id => isCategorySelectedForClub(clubSigmaSelectedClub.name, id)).length}
                      </div>
                      <div style={{ fontSize: '11px', color: '#94a3b8' }}>
                        / {clubSigmaSelectedClub.catIds.length} nội dung được chọn
                      </div>
                    </div>
                  </div>

                  {/* Filename & batch hint */}
                  <div style={{
                    padding: '8px 20px', flexShrink: 0,
                    background: '#fafafa', borderBottom: '1px solid #f1f5f9',
                    fontSize: '12px', color: '#64748b',
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px',
                  }}>
                    <div>
                      <span>📁 Tên file PDF: </span>
                      <strong style={{ color: '#7c3aed', fontFamily: 'monospace', fontSize: '11px' }}>
                        {clubSigmaSelectedClub.name.replace(/[/\\:*?"<>|]/g, '_')}_sigma.pdf
                      </strong>
                    </div>
                    <span style={{ fontSize: '11px', color: '#64748b', background: '#f1f5f9', padding: '2px 8px', borderRadius: '4px' }}>
                      (Tạo 1 thư mục chứa tất cả file PDF theo CLB)
                    </span>
                  </div>

                  {/* Quick select bar for this club */}
                  <div style={{
                    padding: '8px 20px', flexShrink: 0,
                    background: '#f8fafc', borderBottom: '1px solid #e2e8f0',
                    display: 'flex', gap: '8px', alignItems: 'center',
                  }}>
                    <span style={{ fontSize: '12px', color: '#64748b', fontWeight: 600, marginRight: '4px' }}>Nội dung của CLB này:</span>
                    <button
                      className="btn btn-sm btn-secondary"
                      style={{ fontSize: '12px', padding: '4px 10px', borderRadius: '6px' }}
                      onClick={() => handleSelectAllCategoriesForClub(clubSigmaSelectedClub, true)}
                    >✅ Tất cả</button>
                    <button
                      className="btn btn-sm btn-secondary"
                      style={{ fontSize: '12px', padding: '4px 10px', borderRadius: '6px', color: '#ef4444' }}
                      onClick={() => handleSelectAllCategoriesForClub(clubSigmaSelectedClub, false)}
                    >☐ Bỏ hết</button>
                  </div>

                  {/* Category list — 2 columns */}
                  <div style={{ flex: 1, overflowY: 'auto', padding: '12px 16px' }}>
                    {(() => {
                      const clubCats = tournament.categories
                        .filter(c => c.bracket && clubSigmaSelectedClub.catIds.includes(c.id));
                      const athleteCountForClub = (cat) =>
                        (cat.athletes || []).filter(a => (a.club || '').trim() === clubSigmaSelectedClub.name).length;
                      return (
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                          {clubCats.map((cat) => {
                            const checked = isCategorySelectedForClub(clubSigmaSelectedClub.name, cat.id);
                            const count = athleteCountForClub(cat);
                            const isTeam = cat.isTeam || cat.name.toLowerCase().includes('đồng đội') || cat.name.toLowerCase().includes('hỗn hợp');
                            return (
                              <label
                                key={cat.id}
                                style={{
                                  display: 'flex', alignItems: 'flex-start', gap: '10px',
                                  padding: '12px 14px',
                                  background: checked ? 'linear-gradient(135deg, #f5f3ff 0%, #ede9fe 100%)' : '#f8fafc',
                                  border: checked ? '2px solid #c4b5fd' : '2px solid #e2e8f0',
                                  borderRadius: '10px',
                                  cursor: 'pointer',
                                  transition: 'all 0.15s',
                                  boxShadow: checked ? '0 2px 8px -1px rgba(124,58,237,0.15)' : 'none',
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => handleToggleCategoryForClub(clubSigmaSelectedClub.name, cat.id)}
                                  style={{ width: '18px', height: '18px', accentColor: '#7c3aed', flexShrink: 0, marginTop: '2px', cursor: 'pointer' }}
                                />
                                <div style={{ flex: 1, minWidth: 0 }}>
                                  <div style={{
                                    fontSize: '13px', fontWeight: 700,
                                    color: checked ? '#5b21b6' : '#1e293b',
                                    lineHeight: 1.3, marginBottom: '6px',
                                    wordBreak: 'break-word',
                                  }}>
                                    {cat.name}
                                  </div>
                                  <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                                    <span style={{
                                      fontSize: '10px', fontWeight: 800, padding: '1px 6px', borderRadius: '3px',
                                      background: cat.type === 'kata' ? '#f5f3ff' : '#fff1f2',
                                      color: cat.type === 'kata' ? '#7c3aed' : '#e11d48',
                                      border: `1px solid ${cat.type === 'kata' ? '#ddd6fe' : '#fecdd3'}`,
                                    }}>{cat.type.toUpperCase()}</span>
                                    <span style={{ fontSize: '11px', color: '#64748b' }}>
                                      {cat.gender === 'male' ? '♂' : '♀'} {isTeam ? 'Đội' : 'CN'}
                                    </span>
                                    <span style={{ fontSize: '11px', fontWeight: 700, color: '#7c3aed' }}>
                                      {count} {isTeam ? 'đội' : 'VĐV'}
                                    </span>
                                  </div>
                                </div>
                              </label>
                            );
                          })}
                        </div>
                      );
                    })()}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* ── Modal actions ── */}
          <div className="modal-actions" style={{ gap: '12px', marginTop: '16px', display: 'flex', alignItems: 'center' }}>
            {exportingClubSigma ? (
              <div style={{ flex: 2, padding: '10px 16px', background: '#f5f3ff', borderRadius: '10px', border: '1px solid #ddd6fe' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', fontWeight: 700, color: '#6d28d9', marginBottom: '6px' }}>
                  <span>{clubSigmaProgress.label}</span>
                  <span>{clubSigmaProgress.percent}%</span>
                </div>
                <div style={{ width: '100%', height: '8px', background: '#e9d5ff', borderRadius: '4px', overflow: 'hidden' }}>
                  <div style={{ width: `${clubSigmaProgress.percent}%`, height: '100%', background: '#7c3aed', transition: 'width 0.25s ease' }} />
                </div>
              </div>
            ) : (
              <button
                className="btn btn-primary"
                style={{
                  flex: 2, padding: '13px 20px', borderRadius: '12px', fontSize: '15px', fontWeight: 700,
                  background: (getClubsFromBrackets().filter(c => !!clubSigmaSelectedClubs[c.name]).length === 0)
                    ? '#94a3b8'
                    : 'linear-gradient(135deg, #7c3aed 0%, #5b21b6 100%)',
                  boxShadow: '0 4px 15px -1px rgba(124,58,237,0.35)',
                  transition: 'all 0.2s',
                  cursor: (getClubsFromBrackets().filter(c => !!clubSigmaSelectedClubs[c.name]).length === 0) ? 'not-allowed' : 'pointer',
                }}
                onClick={handleExportClubSigma}
                disabled={getClubsFromBrackets().filter(c => !!clubSigmaSelectedClubs[c.name]).length === 0}
              >
                {`📄 XUẤT ${getClubsFromBrackets().filter(c => !!clubSigmaSelectedClubs[c.name]).length} FILE PDF SIGMA (${getClubsFromBrackets().filter(c => !!clubSigmaSelectedClubs[c.name]).length} CLB)`}
              </button>
            )}
            <button
              className="btn btn-secondary"
              style={{ flex: 1, padding: '13px 20px', borderRadius: '12px', fontSize: '14px', fontWeight: 600 }}
              onClick={() => { if (!exportingClubSigma) setShowClubSigmaModal(false); }}
              disabled={exportingClubSigma}
            >
              Đóng
            </button>
          </div>
        </Modal>

        {/* ===== MODAL XUẤT SIGMA THEO SÀN ===== */}
        <Modal
          isOpen={showMatSigmaModal}
          onClose={() => { if (!exportingMatSigma) setShowMatSigmaModal(false); }}
          title="Xuất Sigma (Sơ đồ thi đấu) Theo Sàn"
          size="large"
        >
          {(() => {
            const matGroups = getMatSigmaGroups();
            const selectedCount = matGroups.filter(group => !!matSigmaSelectedMats[group.mat]).length;
            const allSelected = matGroups.length > 0 && selectedCount === matGroups.length;

            return (
              <>
                <div style={{
                  padding: '14px 16px', marginBottom: '14px', borderRadius: '10px',
                  background: '#f8fafc', border: '1px solid #e2e8f0',
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px',
                }}>
                  <div>
                    <div style={{ fontWeight: 800, color: '#1e293b', marginBottom: '3px' }}>
                      Chọn các sàn cần xuất
                    </div>
                    <div style={{ fontSize: '13px', color: '#64748b' }}>
                      Mỗi sàn tạo một file PDF; các nhánh Sigma được lấy đúng theo lịch đã xếp.
                    </div>
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', whiteSpace: 'nowrap', cursor: 'pointer', fontWeight: 700, color: '#5b21b6' }}>
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={handleToggleAllMatSigma}
                      style={{ width: '18px', height: '18px', accentColor: '#7c3aed', cursor: 'pointer' }}
                    />
                    Chọn tất cả
                  </label>
                </div>

                <div style={{
                  display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                  gap: '12px', maxHeight: '380px', overflowY: 'auto', padding: '2px',
                }}>
                  {matGroups.map(group => {
                    const checked = !!matSigmaSelectedMats[group.mat];
                    const categoryNames = tournament.categories
                      .filter(category => group.entries.has(category.id))
                      .map(category => category.name);
                    return (
                      <label
                        key={group.mat}
                        style={{
                          padding: '14px', borderRadius: '12px', cursor: 'pointer',
                          border: checked ? '2px solid #8b5cf6' : '2px solid #e2e8f0',
                          background: checked ? 'linear-gradient(135deg, #f5f3ff, #ede9fe)' : '#fff',
                          boxShadow: checked ? '0 3px 10px rgba(124,58,237,0.12)' : 'none',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => setMatSigmaSelectedMats(prev => ({ ...prev, [group.mat]: !prev[group.mat] }))}
                            style={{ width: '19px', height: '19px', accentColor: '#7c3aed', cursor: 'pointer' }}
                          />
                          <div style={{ flex: 1 }}>
                            <div style={{ fontSize: '17px', fontWeight: 900, color: checked ? '#5b21b6' : '#1e293b' }}>
                              🥋 Sàn {group.mat}
                            </div>
                            <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                              {group.pageCount} sơ đồ Sigma · {group.entries.size} nội dung
                            </div>
                          </div>
                        </div>
                        <div style={{
                          marginTop: '10px', paddingTop: '9px', borderTop: '1px solid #ddd6fe',
                          fontSize: '11px', lineHeight: 1.5, color: '#64748b',
                          display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                        }}>
                          {categoryNames.join(' • ')}
                        </div>
                        <div style={{ marginTop: '8px', fontSize: '11px', color: '#7c3aed', fontFamily: 'monospace', fontWeight: 700 }}>
                          San_{String(group.mat).replace(/[/\\:*?"<>|]/g, '_')}_sigma.pdf
                        </div>
                      </label>
                    );
                  })}
                </div>

                <div className="modal-actions" style={{ gap: '12px', marginTop: '18px', display: 'flex', alignItems: 'center' }}>
                  {exportingMatSigma ? (
                    <div style={{ flex: 2, padding: '10px 16px', background: '#f5f3ff', borderRadius: '10px', border: '1px solid #ddd6fe' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', fontWeight: 700, color: '#6d28d9', marginBottom: '6px' }}>
                        <span>{matSigmaProgress.label}</span>
                        <span>{matSigmaProgress.percent}%</span>
                      </div>
                      <div style={{ width: '100%', height: '8px', background: '#e9d5ff', borderRadius: '4px', overflow: 'hidden' }}>
                        <div style={{ width: `${matSigmaProgress.percent}%`, height: '100%', background: '#7c3aed', transition: 'width 0.25s ease' }} />
                      </div>
                    </div>
                  ) : (
                    <button
                      className="btn btn-primary"
                      style={{ flex: 2, padding: '13px 20px', borderRadius: '12px', fontSize: '15px', fontWeight: 700 }}
                      onClick={handleExportMatSigma}
                      disabled={selectedCount === 0}
                    >
                      📄 XUẤT {selectedCount} FILE PDF SIGMA THEO SÀN
                    </button>
                  )}
                  <button
                    className="btn btn-secondary"
                    style={{ flex: 1, padding: '13px 20px', borderRadius: '12px', fontSize: '14px', fontWeight: 600 }}
                    onClick={() => { if (!exportingMatSigma) setShowMatSigmaModal(false); }}
                    disabled={exportingMatSigma}
                  >
                    Đóng
                  </button>
                </div>
              </>
            );
          })()}
        </Modal>


      </div>
    </div>
  );
}
