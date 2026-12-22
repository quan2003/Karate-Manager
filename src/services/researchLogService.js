import { buildBenchmarkExportPayload } from "./smartScheduleService.js";

export const RESEARCH_LOG_SCHEMA_VERSION = "ksport-research-log-v1";
const RESEARCH_LOG_STORAGE_KEY = "ksport_smart_research_logs_v1";
const MAX_STORED_LOGS = 80;

function extractMethodRecord({
  methodId,
  methodTitle,
  status,
  solutionSource,
  runtimeMs = null,
  objectiveValue = null,
  bestBound = null,
  gapPercent = null,
  lowerBounds = null,
  stages = [],
  validation = null,
  schedule = null,
  categories = [],
  customEvents = [],
  sessionConfig = {},
}) {
  const v = validation || {};
  const catMap = new Map(categories.map((c) => [c.id, c]));
  const aStart = sessionConfig?.afternoonStart || "13:30";

  const detailedTimeline = [];
  if (schedule && typeof schedule === "object") {
    const entries = Object.entries(schedule)
      .filter(([, slot]) => slot && slot.mat && slot.time)
      .sort((a, b) => {
        const sa = a[1];
        const sb = b[1];
        return (
          String(sa.date || "").localeCompare(String(sb.date || "")) ||
          Number(sa.mat) - Number(sb.mat) ||
          String(sa.time || "").localeCompare(String(sb.time || ""))
        );
      });

    const matOrderCounter = {};
    for (const [catId, slot] of entries) {
      const cat = catMap.get(catId);
      const orderKey = `${slot.date}_${slot.mat}`;
      matOrderCounter[orderKey] = (matOrderCounter[orderKey] || 0) + 1;
      detailedTimeline.push({
        date: slot.date,
        session: String(slot.time) < aStart ? "morning" : "afternoon",
        mat: Number(slot.mat),
        categoryId: catId,
        categoryName: cat?.name || catId,
        order: matOrderCounter[orderKey],
        startTime: slot.time,
        endTime: slot.endTime || null,
        durationMinutes: Number(slot.duration) || cat?.duration || null,
        matchCount: cat?.matchCount ?? null,
        pinned: Boolean(slot.pinned),
      });
    }
  }

  return {
    methodId,
    methodTitle,
    solverStatus: status,
    solutionSource,
    validationScope: v.validationScope || "category_level",
    metrics: {
      scheduledCount: v.scheduledCount ?? 0,
      unscheduledCount: v.unscheduledCount ?? 0,
      totalCategories: v.totalCategories ?? categories.length,
      totalMatches: v.totalMatches ?? null,
      makespanTime: v.makespanTime ?? null,
      makespanAbs: v.makespanAbs ?? null,
      overtimeMinutes: v.overtimeMinutes ?? null,
      completionSpreadMinutes: v.completionSpreadMinutes ?? null,
      workloadStdDevMinutes: v.workloadStdDevMinutes ?? null,
      totalIdleMinutes: v.totalIdleMinutes ?? null,
      totalBlockedMinutes: v.totalBlockedMinutes ?? null,
      totalTransitionMinutes: v.totalTransitionMinutes ?? null,
      athleteOverlaps: v.athleteOverlaps ?? null,
      athleteMatSwitches: v.athleteMatSwitches ?? null,
      restViolations: v.restViolations ?? null,
      hardViolations: v.hardViolations ?? null,
      matLoads: v.matLoads || [],
    },
    runtimeMs,
    objectiveValue,
    bestBound,
    gapPercent,
    lowerBounds,
    lexicographicStages: stages,
    validationResult: validation,
    fullSchedule: schedule,
    fixedEventsInScope: customEvents,
    detailedTimeline,
  };
}

export function buildResearchLogEntry({
  runId,
  outcome, // "success" | "infeasible_or_empty" | "timeout" | "cancelled" | "error"
  errorMessage = null,
  startedAt,
  finishedAt,
  tournamentId = "unknown",
  tournamentName = "Giải đấu K-SPORT",
  categories = [],
  existingSchedule = {},
  tournamentDays = [],
  matCount = 3,
  sessionConfig = {},
  daySessionConfigs = null,
  matOperatingWindows = null,
  customEvents = [],
  scheduleConfig = {},
  durations = {},
  categoryDurationOverrides = null,
  categoryDaySessionRules = null,
  minRestMinutes = 15,
  transitionMinutes = 0,
  karateOrderMode = "kata_then_kumite",
  kataMode = "per_mat_kata_first",
  intraAgeMode = "preferred",
  absoluteLast = "preferred",
  strictTargetEndTime = false,
  perMatRules = null,
  selectedStrategies = [],
  maxTimeSeconds = 30,
  keepPinned = true,
  skipEmptyCategories = true,
  analysis = {},
  datasetFingerprint = "",
  solveResponse = null,
  batchMeta = null,
  appVersion = "3.0.15",
}) {
  const inputPayload = buildBenchmarkExportPayload({
    categories,
    existingSchedule,
    tournamentDays,
    matCount,
    sessionConfig,
    customEvents,
    scheduleConfig,
    durations,
    minRestMinutes,
    transitionMinutes,
    karateOrderMode,
    kataMode,
    intraAgeMode,
    strictTargetEndTime,
    perMatRules,
    skipEmptyCategories,
    keepPinned,
    anonymize: true,
  });

  const methods = {};
  if (solveResponse?.manualBaseline?.validation) {
    methods.manualBaseline = extractMethodRecord({
      methodId: "manual_baseline",
      methodTitle: "Lịch thủ công hiện tại",
      status: solveResponse.manualBaseline.validation.valid ? "VALID" : "INVALID",
      solutionSource: "manual",
      lowerBounds: solveResponse.lowerBounds || null,
      validation: solveResponse.manualBaseline.validation,
      schedule: existingSchedule,
      categories: inputPayload.categories,
      customEvents: inputPayload.customEvents,
      sessionConfig,
    });
  }

  if (solveResponse?.greedyBaseline?.validation) {
    methods.greedyBaseline = extractMethodRecord({
      methodId: "greedy_baseline",
      methodTitle: "Greedy Algorithm",
      status: solveResponse.greedyBaseline.validation.valid ? "FEASIBLE" : "INVALID",
      solutionSource: "greedy",
      lowerBounds: solveResponse.lowerBounds || null,
      validation: solveResponse.greedyBaseline.validation,
      schedule: solveResponse.greedyBaseline.schedule || null,
      categories: inputPayload.categories,
      customEvents: inputPayload.customEvents,
      sessionConfig,
    });
  }

  for (const plan of solveResponse?.plans || []) {
    methods[plan.id] = extractMethodRecord({
      methodId: plan.id,
      methodTitle: plan.title,
      status: plan.status,
      solutionSource: plan.engine || "ortools-cp-sat",
      runtimeMs: solveResponse.elapsedMs ?? null,
      objectiveValue: plan.objectiveValue ?? null,
      bestBound: plan.bestBound ?? null,
      gapPercent: plan.gapPercent ?? null,
      lowerBounds: solveResponse.lowerBounds || null,
      stages: plan.stages || [],
      validation: plan.validation || null,
      schedule: plan.schedule || null,
      categories: inputPayload.categories,
      customEvents: inputPayload.customEvents,
      sessionConfig,
    });
  }

  const totalRuntimeMs =
    solveResponse?.elapsedMs ??
    (startedAt && finishedAt ? Math.max(0, new Date(finishedAt).getTime() - new Date(startedAt).getTime()) : null);

  return {
    schemaVersion: RESEARCH_LOG_SCHEMA_VERSION,
    runId,
    batchMeta: batchMeta || null,
    outcome,
    errorMessage,
    timestamps: {
      startedAt,
      finishedAt,
      totalRuntimeMs,
    },
    scientificIntegrityNote:
      "Mọi kết quả lịch và chỉ số dưới đây là dự kiến từ mô hình tối ưu ở phạm vi Category-level (chưa bao gồm Match-level), không phải kết quả thi đấu thực tế; dữ liệu VĐV đã được giả danh hóa ổn định.",
    tournament: {
      tournamentId,
      tournamentName,
      tournamentDays,
      extractedAt: new Date().toISOString(),
      dayCount: tournamentDays.length,
      matCount,
      athleteCount: analysis.athleteCount ?? null,
      clubCount: analysis.clubCount ?? null,
      teamCategoryCount: analysis.teamCount ?? null,
      totalCategories: analysis.activeCategories ?? inputPayload.categories.length,
      kataCount: analysis.kataCount ?? null,
      kumiteCount: analysis.kumiteCount ?? null,
      individualCount: analysis.individualCount ?? null,
      genderDistribution: {
        male: analysis.maleCount ?? null,
        female: analysis.femaleCount ?? null,
      },
      ageGroupDistribution: analysis.ageGroups || [],
      weightClassCount: analysis.weightClassCount ?? null,
      totalRemainingMatches: analysis.totalRemainingMatches ?? null,
      hasBracketCount: analysis.hasBracketCount ?? null,
      estimatedBracketCount: analysis.estimatedBracketCount ?? null,
      isMatchCountEstimated: Boolean(analysis.isMatchCountEstimated),
      totalEstimatedMinutes: analysis.totalEstimatedMinutes ?? null,
      datasetFingerprint,
    },
    algorithmInput: {
      ...inputPayload,
      durationConfig: durations,
      categoryDurationOverrides: categoryDurationOverrides || null,
      categoryDaySessionRules: categoryDaySessionRules || null,
      daySessionConfigs: daySessionConfigs || null,
      matOperatingWindows: matOperatingWindows || null,
      perMatRules: perMatRules || null,
      hardConstraints: {
        noMatOverlap: true,
        athleteConflictMinRestMinutes: minRestMinutes,
        kataMode,
        intraAgeHardRequired: intraAgeMode === "required",
        strictTargetEndTime: Boolean(strictTargetEndTime),
        keepPinned: Boolean(keepPinned),
      },
      softConstraints: {
        karateOrderMode,
        intraAgeSoftPreferred: intraAgeMode === "preferred",
        absoluteLast,
        targetEndTime: sessionConfig?.targetEndTime || null,
      },
      selectedStrategies,
      maxTimeSeconds,
      randomSeed: solveResponse?.solverEnvironment?.randomSeed ?? 0,
      searchWorkers: solveResponse?.solverEnvironment?.searchWorkers ?? 2,
    },
    solverSummary: {
      success: Boolean(solveResponse?.success),
      solverStatus: solveResponse?.solverStatus || (outcome === "cancelled" ? "CANCELLED" : outcome.toUpperCase()),
      hasOrtools: solveResponse?.hasOrtools ?? null,
      usedFallback: solveResponse?.usedFallback ?? null,
      lowerBounds: solveResponse?.lowerBounds || null,
      diagnosis: solveResponse?.diagnosis || null,
    },
    methods,
    environment: {
      ksportVersion: appVersion,
      solverEnvironment: solveResponse?.solverEnvironment || null,
      clientPlatform: typeof navigator !== "undefined" ? navigator.platform : null,
    },
  };
}

export function loadResearchLogs() {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(RESEARCH_LOG_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function appendResearchLog(entry) {
  const existing = loadResearchLogs();
  const next = [entry, ...existing.filter((x) => x.runId !== entry.runId)].slice(0, MAX_STORED_LOGS);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(RESEARCH_LOG_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // If quota exceeded, keep latest 20
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(RESEARCH_LOG_STORAGE_KEY, JSON.stringify(next.slice(0, 20)));
      }
    } catch {
      // Ignore
    }
  }
  return next;
}

export function deleteResearchLog(runId) {
  const next = loadResearchLogs().filter((x) => x.runId !== runId);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(RESEARCH_LOG_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // Ignore
  }
  return next;
}

export function clearResearchLogs() {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(RESEARCH_LOG_STORAGE_KEY);
    }
  } catch {
    // Ignore
  }
  return [];
}

export function filterResearchLogs(logs = [], { tournamentId = "", date = "", strategy = "", minRuntimeMs = "", maxRuntimeMs = "" } = {}) {
  return logs.filter((log) => {
    if (tournamentId && log.tournament?.tournamentId !== tournamentId) return false;
    if (date && !(log.tournament?.tournamentDays || []).includes(date) && !String(log.timestamps?.startedAt || "").startsWith(date)) {
      return false;
    }
    if (strategy && !(log.algorithmInput?.selectedStrategies || []).includes(strategy) && !log.methods?.[strategy]) {
      return false;
    }
    const rt = Number(log.timestamps?.totalRuntimeMs);
    if (minRuntimeMs !== "" && Number.isFinite(Number(minRuntimeMs)) && (!Number.isFinite(rt) || rt < Number(minRuntimeMs))) {
      return false;
    }
    if (maxRuntimeMs !== "" && Number.isFinite(Number(maxRuntimeMs)) && (!Number.isFinite(rt) || rt > Number(maxRuntimeMs))) {
      return false;
    }
    return true;
  });
}

export function formatResearchLogFilename({ tournamentId = "TOURNAMENT", startedAt = new Date().toISOString(), runId = "RUN" }) {
  const safeTid = String(tournamentId || "TOURNAMENT").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "TOURNAMENT";
  const safeDt = String(startedAt || new Date().toISOString()).replace(/[:.]/g, "-").slice(0, 19);
  const safeRun = String(runId || "RUN").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16);
  return `KSPORT_ResearchLog_${safeTid}_${safeDt}_${safeRun}.json`;
}

export function buildMultiRunResearchBundle({ logs = [], label = "multi" }) {
  return {
    schemaVersion: RESEARCH_LOG_SCHEMA_VERSION,
    bundleType: label,
    exportedAt: new Date().toISOString(),
    totalRuns: logs.length,
    runs: logs,
  };
}

