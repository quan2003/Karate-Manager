/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useReducer, useEffect, useRef } from "react";
import { v4 as uuidv4 } from "uuid";
import { createAutoBackup } from "../services/backupService";
import {
  getOrCreateCloudResultRelayId,
  pullResultsFromCloudRelay,
  triggerDebouncedCloudSync,
} from "../services/cloudSyncService";
import {
  dbGetTournaments,
  dbSaveTournaments,
  runMigrationIfNeeded,
} from "../services/dbService";
import { useToast } from "../components/common/Toast";
import { disqualifyAthlete, updateMatchResult } from "../utils/drawEngine";
import {
  DEFAULT_BRONZE_MODE,
  resolveBronzeMode,
  validateBronzeMode,
} from "../domain/bronzeMode.js";
import {
  isSingleBronzeCoreEnabled,
  reconcileBronzeAfterMainBracketChange,
  updateAuxiliaryMatchResult,
} from "../domain/bronzeIntegration.js";
import {
  isTeamCategory,
  getTeamsFromAthletes,
} from "../utils/teamDraw.js";
import {
  normalizeClubComparisonKey,
  normalizeClubAliasKey,
  resolveCanonicalClubName,
  renameTeamLabelForClub,
  normalizeResultClubReferences,
} from "../utils/clubNameNormalization.js";

// Auto-backup counter to avoid backing up too frequently
let autoBackupCounter = 0;
const AUTO_BACKUP_INTERVAL = 5; // Backup every N important changes

const TournamentContext = createContext(null);
const TournamentDispatchContext = createContext(null);

// Không còn dùng localStorage key trực tiếp - SQLite quản lý

// Initial state
const initialState = {
  tournaments: [],
  currentTournament: null,
  currentCategory: null,
};

const normalizeCategoryImportKey = normalizeClubComparisonKey;

function getCanonicalTournamentClubs(tournament = {}) {
  const clubNameAliases = tournament.clubNameAliases || {};
  return Array.from(
    new Set(
      (tournament.categories || [])
        .flatMap((category) => category.athletes || [])
        .map((athlete) => resolveCanonicalClubName(athlete.club, [], clubNameAliases))
        .filter(Boolean),
    ),
  );
}

function normalizeTournamentClubReferences(tournament) {
  const clubNameAliases = tournament.clubNameAliases || {};
  const canonicalClubs = getCanonicalTournamentClubs(tournament);
  if (canonicalClubs.length === 0) return tournament;

  const categoryResults = Object.fromEntries(
    Object.entries(tournament.categoryResults || {}).map(([categoryId, result]) => [
      categoryId,
      normalizeResultClubReferences(result, canonicalClubs, clubNameAliases),
    ]),
  );

  const categories = (tournament.categories || []).map((category) => ({
    ...category,
    athletes: (category.athletes || []).map((athlete) => ({
      ...athlete,
      ...(athlete.club
        ? { club: resolveCanonicalClubName(athlete.club, canonicalClubs, clubNameAliases) }
        : {}),
    })),
  }));

  return { ...tournament, categories, categoryResults };
}

function findKnownClubId(tournaments, clubName) {
  const key = normalizeCategoryImportKey(clubName);
  if (!key) return null;
  for (const tournament of tournaments || []) {
    for (const category of tournament.categories || []) {
      const match = (category.athletes || []).find(
        (athlete) => athlete.clubId && normalizeCategoryImportKey(athlete.club) === key,
      );
      if (match) return match.clubId;
    }
  }
  return null;
}

function ensureAthleteProfileIdentity(athlete) {
  if (!athlete || typeof athlete !== "object") return athlete;
  const stableId = athlete.profileId || athlete.personId || athlete.athleteId || athlete.sourceAthleteId || athlete.id;
  if (!stableId || (athlete.profileId && athlete.athleteId)) return athlete;
  return {
    ...athlete,
    profileId: athlete.profileId || stableId,
    athleteId: athlete.athleteId || stableId,
  };
}

function ensureTournamentAthleteProfileIdentities(tournaments) {
  return (tournaments || []).map((tournament) => ({
    ...tournament,
    categories: (tournament.categories || []).map((category) => ({
      ...category,
      athletes: (category.athletes || []).map(ensureAthleteProfileIdentity),
    })),
  }));
}

function buildImportedCategory(
  cat,
  existingCategory = null,
  defaultBronzeMode = DEFAULT_BRONZE_MODE,
) {
  const hasIncomingBronzeMode = Object.prototype.hasOwnProperty.call(
    cat,
    "bronze_mode",
  );
  if (hasIncomingBronzeMode) validateBronzeMode(cat.bronze_mode);
  const imported = {
    ...(existingCategory || {}),
    id: existingCategory?.id || uuidv4(),
    name: cat.name,
    type: cat.type,
    isTeam: cat.isTeam || false,
    weightClass: cat.weightClass || "",
    ageGroup: cat.ageGroup || "",
    gender: cat.gender || "male",
    athletes: existingCategory?.athletes || [],
    bracket: existingCategory?.bracket || null,
    format: cat.format || existingCategory?.format || "single_elimination",
  };
  if (hasIncomingBronzeMode) imported.bronze_mode = cat.bronze_mode;
  else if (!existingCategory) imported.bronze_mode = defaultBronzeMode;
  if (!existingCategory)
    imported.eligibilityPolicy = cat.eligibilityPolicy || { version: 1 };
  return imported;
}

function getParticipantRestoreKey(athlete) {
  if (athlete?.id) return `id:${athlete.id}`;
  return [
    "fallback",
    athlete?.name || "",
    athlete?.club || "",
    athlete?.birthDate || athlete?.birthYear || "",
  ]
    .join("|")
    .normalize("NFC")
    .toLowerCase();
}

function normalizeRestoredAthlete(athlete, fallbackClub = "") {
  return {
    id: athlete.id || uuidv4(),
    name: athlete.name || "",
    gender: athlete.gender || null,
    birthDate: athlete.birthDate || null,
    birthYear: athlete.birthYear || null,
    club: athlete.club || fallbackClub || "",
    country: athlete.country || "VN",
    weight: athlete.weight || null,
    isTeam: athlete.isTeam || false,
    teamCode: String(athlete.teamCode || "").trim(),
    seed: athlete.seed || null,
    flagUrl: athlete.flagUrl || null,
  };
}

function extractAthletesFromBracket(bracket) {
  const restored = new Map();
  const addAthlete = (athlete, fallbackClub = "") => {
    if (!athlete?.name) return;
    const normalized = normalizeRestoredAthlete(athlete, fallbackClub);
    restored.set(getParticipantRestoreKey(normalized), normalized);
  };

  (bracket?.matches || []).forEach((match) => {
    [match.athlete1, match.athlete2, match.winner].forEach((participant) => {
      if (!participant) return;
      if (
        Array.isArray(participant.members) &&
        participant.members.length > 0
      ) {
        participant.members.forEach((member) =>
          addAthlete(member, participant.club || participant.name),
        );
      } else if (!participant.isTeam) {
        addAthlete(participant);
      }
    });
  });

  return Array.from(restored.values());
}

function syncParticipantAthlete(participant, updatedAthlete) {
  if (!participant) return { participant, changed: false };
  let changed = false;
  let nextParticipant = participant;

  if (participant.id === updatedAthlete.id) {
    nextParticipant = { ...nextParticipant, ...updatedAthlete };
    changed = true;
  }

  if (Array.isArray(participant.members)) {
    const nextMembers = participant.members.map((member) => {
      if (member.id !== updatedAthlete.id) return member;
      changed = true;
      return { ...member, ...updatedAthlete };
    });
    if (changed) nextParticipant = { ...nextParticipant, members: nextMembers };
  }

  return { participant: nextParticipant, changed };
}

function removeAthleteFromParticipant(participant, athleteId) {
  if (!participant) return { participant, changed: false };

  if (Array.isArray(participant.members)) {
    const nextMembers = participant.members.filter(
      (member) => member.id !== athleteId,
    );
    if (nextMembers.length === participant.members.length) {
      return { participant, changed: false };
    }
    if (nextMembers.length === 0) {
      return { participant: null, changed: true };
    }
    return {
      participant: { ...participant, members: nextMembers },
      changed: true,
    };
  }

  if (participant.id === athleteId) {
    return { participant: null, changed: true };
  }

  return { participant, changed: false };
}

function syncAthleteInBracket(bracket, updatedAthlete) {
  if (!bracket?.matches) return bracket;
  const updatedMatches = bracket.matches.map((match) => {
    let changed = false;
    const nextMatch = { ...match };

    ["athlete1", "athlete2", "winner"].forEach((field) => {
      const synced = syncParticipantAthlete(match[field], updatedAthlete);
      if (synced.changed) {
        nextMatch[field] = synced.participant;
        changed = true;
      }
    });

    return changed ? nextMatch : match;
  });

  return { ...bracket, matches: updatedMatches };
}

function removeAthleteFromBracket(bracket, athleteId) {
  if (!bracket?.matches) return bracket;
  const updatedMatches = bracket.matches.map((match) => {
    let changed = false;
    const nextMatch = { ...match };

    ["athlete1", "athlete2", "winner"].forEach((field) => {
      const removed = removeAthleteFromParticipant(match[field], athleteId);
      if (removed.changed) {
        nextMatch[field] = removed.participant;
        changed = true;
      }
    });

    if (match.winnerId === athleteId) {
      nextMatch.winnerId = null;
      nextMatch.winner = null;
      changed = true;
    }

    return changed ? nextMatch : match;
  });

  return { ...bracket, matches: updatedMatches };
}

function bracketHasParticipants(bracket) {
  return (bracket?.matches || []).some(
    (match) =>
      match?.athlete1 || match?.athlete2 || match?.winner || match?.winnerId,
  );
}

function addAthleteToExistingTeamBracket(bracket, athlete) {
  if (!bracket?.isTeamBracket || !bracket.matches || !athlete?.club)
    return bracket;

  const clubKey = athlete.club.trim().toLowerCase();
  const teamIds = new Set();
  bracket.matches.forEach((match) => {
    ["athlete1", "athlete2", "winner"].forEach((field) => {
      const participant = match[field];
      const participantClub = (participant?.club || participant?.name || "")
        .trim()
        .toLowerCase();
      if (participant?.isTeam && participantClub === clubKey) {
        teamIds.add(participant.id || participant.name);
      }
    });
  });

  if (teamIds.size !== 1) return bracket;
  const [targetTeamId] = Array.from(teamIds);

  const updatedMatches = bracket.matches.map((match) => {
    let changed = false;
    const nextMatch = { ...match };

    ["athlete1", "athlete2", "winner"].forEach((field) => {
      const participant = match[field];
      const participantId = participant?.id || participant?.name;
      if (!participant?.isTeam || participantId !== targetTeamId) return;

      const members = Array.isArray(participant.members)
        ? participant.members
        : [];
      if (members.some((member) => member.id === athlete.id)) return;

      nextMatch[field] = {
        ...participant,
        members: [...members, athlete],
      };
      changed = true;
    });

    return changed ? nextMatch : match;
  });

  return { ...bracket, matches: updatedMatches };
}

function renameClubInParticipant(participant, oldClubKey, oldClubName, newClubName) {
  if (!participant) return participant;

  const matchesClub = normalizeCategoryImportKey(participant.club) === oldClubKey;
  const members = Array.isArray(participant.members)
    ? participant.members.map((member) =>
        normalizeCategoryImportKey(member.club) === oldClubKey
          ? { ...member, club: newClubName }
          : member,
      )
    : participant.members;

  if (!matchesClub && members === participant.members) return participant;

  const nextParticipant = {
    ...participant,
    ...(matchesClub ? { club: newClubName } : {}),
    ...(members !== participant.members ? { members } : {}),
  };

  if (matchesClub && typeof participant.name === "string") {
    nextParticipant.name = renameTeamLabelForClub(
      participant.name,
      oldClubKey,
      newClubName,
    );
  }
  return nextParticipant;
}

function renameClubInBracket(bracket, oldClubKey, oldClubName, newClubName) {
  if (!bracket) return bracket;
  const renameMatch = (match) => {
    const nextMatch = { ...match };
    let changed = false;
    ["athlete1", "athlete2", "winner"].forEach((field) => {
      const participant = renameClubInParticipant(
        match[field],
        oldClubKey,
        oldClubName,
        newClubName,
      );
      if (participant !== match[field]) {
        nextMatch[field] = participant;
        changed = true;
      }
    });
    return changed ? nextMatch : match;
  };

  const matches = (bracket.matches || []).map(renameMatch);
  const auxiliaryMatches = (bracket.auxiliaryMatches || []).map(renameMatch);
  return {
    ...bracket,
    ...(bracket.matches ? { matches } : {}),
    ...(bracket.auxiliaryMatches ? { auxiliaryMatches } : {}),
  };
}

function renameClubRegistration(registrations = {}, oldClubKey, newClubName) {
  const entries = Object.entries(registrations);
  const oldEntry = entries.find(([club]) => normalizeCategoryImportKey(club) === oldClubKey);
  if (!oldEntry) return registrations;

  const [oldClubName, oldRegistration] = oldEntry;
  const next = { ...registrations };
  delete next[oldClubName];
  const current = next[newClubName];
  next[newClubName] = current
    ? {
        ...current,
        coaches: Array.from(new Set([...(current.coaches || []), ...(oldRegistration.coaches || [])])),
        teamLeader: current.teamLeader || oldRegistration.teamLeader || "",
      }
    : oldRegistration;
  return next;
}

function renameClubInResult(result, oldClubKey, newClubName) {
  if (!result || typeof result !== "object") return result;
  const renamed = Object.fromEntries(
    Object.entries(result).map(([field, value]) => [
      field,
      field.startsWith("club") && normalizeCategoryImportKey(value) === oldClubKey
        ? newClubName
        : value,
    ]),
  );
  [
    ["first", "club1"],
    ["second", "club2"],
    ["third1", "club3a"],
    ["third2", "club3b"],
  ].forEach(([posField, clubField]) => {
    const rawClub = result[clubField] || result.awardTeams?.[posField]?.club;
    if (normalizeCategoryImportKey(rawClub) === oldClubKey && typeof result[posField] === "string") {
      renamed[posField] = renameTeamLabelForClub(result[posField], oldClubKey, newClubName);
    }
  });
  if (result.awardTeams && typeof result.awardTeams === "object") {
    renamed.awardTeams = Object.fromEntries(
      Object.entries(result.awardTeams).map(([position, award]) => {
        if (!award || typeof award !== "object") return [position, award];
        const clubMatches = normalizeCategoryImportKey(award.club) === oldClubKey;
        const members = Array.isArray(award.members)
          ? award.members.map((member) =>
              normalizeCategoryImportKey(member?.club) === oldClubKey
                ? { ...member, club: newClubName }
                : member,
            )
          : award.members;
        return [
          position,
          {
            ...award,
            ...(clubMatches
              ? {
                  club: newClubName,
                  ...(typeof award.name === "string"
                    ? { name: renameTeamLabelForClub(award.name, oldClubKey, newClubName) }
                    : {}),
                }
              : {}),
            ...(members !== award.members ? { members } : {}),
          },
        ];
      }),
    );
  }
  return renamed;
}

// Actions
const ACTIONS = {
  LOAD_DATA: "LOAD_DATA",
  ADD_TOURNAMENT: "ADD_TOURNAMENT",
  UPDATE_TOURNAMENT: "UPDATE_TOURNAMENT",
  DELETE_TOURNAMENT: "DELETE_TOURNAMENT",
  SET_CURRENT_TOURNAMENT: "SET_CURRENT_TOURNAMENT",
  ADD_CATEGORY: "ADD_CATEGORY",
  UPDATE_CATEGORY: "UPDATE_CATEGORY",
  DELETE_CATEGORY: "DELETE_CATEGORY",
  SET_CURRENT_CATEGORY: "SET_CURRENT_CATEGORY",
  ADD_ATHLETE: "ADD_ATHLETE",
  UPDATE_ATHLETE: "UPDATE_ATHLETE",
  RENAME_CLUB: "RENAME_CLUB",
  DELETE_ATHLETE: "DELETE_ATHLETE",
  REMOVE_WITHDRAWN_ATHLETES: "REMOVE_WITHDRAWN_ATHLETES",
  SET_BRACKET: "SET_BRACKET",
  UPDATE_MATCH: "UPDATE_MATCH",
  IMPORT_ATHLETES: "IMPORT_ATHLETES",
  IMPORT_CATEGORIES: "IMPORT_CATEGORIES",
  UPDATE_SCHEDULE: "UPDATE_SCHEDULE",
  UPDATE_CUSTOM_EVENTS: "UPDATE_CUSTOM_EVENTS",
  UPDATE_SPONSOR_LOGOS: "UPDATE_SPONSOR_LOGOS",
  UPDATE_CLUB_REGISTRATIONS: "UPDATE_CLUB_REGISTRATIONS",
  MOVE_ATHLETE: "MOVE_ATHLETE",
  SYNC_MATCH_RESULT: "SYNC_MATCH_RESULT",
  SYNC_ATHLETE_CHECK: "SYNC_ATHLETE_CHECK",
  SYNC_CATEGORY_MEDALS: "SYNC_CATEGORY_MEDALS",
  CLEAR_TOURNAMENT_ATHLETES: "CLEAR_TOURNAMENT_ATHLETES",
  RESTORE_ATHLETES_FROM_BRACKET: "RESTORE_ATHLETES_FROM_BRACKET",
  SPLIT_CATEGORY_POOLS: "SPLIT_CATEGORY_POOLS",
  MERGE_CATEGORY_POOLS: "MERGE_CATEGORY_POOLS",
};

function applySyncedTeamLineups(category, lineups = []) {
  if (!category || !Array.isArray(lineups) || lineups.length === 0)
    return category;
  const updateParticipant = (participant) => {
    if (!participant?.isTeam) return participant;
    const lineup = lineups.find(
      (item) =>
        (item.teamId && String(item.teamId) === String(participant.id)) ||
        (item.teamName === participant.name && item.club === participant.club),
    );
    if (!lineup) return participant;
    const members = (lineup.members || []).map((member) => ({ ...member }));
    return {
      ...participant,
      members,
      mainMembers: members.filter((member) => !member.isReserve),
      reserveMembers: members.filter((member) => member.isReserve),
      lineupConfirmedAt: lineup.confirmedAt,
      lineupConfirmedBy: lineup.confirmedBy,
    };
  };
  const updateMatch = (match) => ({
    ...match,
    athlete1: updateParticipant(match.athlete1),
    athlete2: updateParticipant(match.athlete2),
    winner: updateParticipant(match.winner),
  });
  return {
    ...category,
    bracket: category.bracket
      ? {
          ...category.bracket,
          matches: (category.bracket.matches || []).map(updateMatch),
          auxiliaryMatches: (category.bracket.auxiliaryMatches || []).map(
            updateMatch,
          ),
        }
      : category.bracket,
    matches: (category.matches || []).map(updateMatch),
  };
}

function tournamentReducer(state, action) {
  let newState;

  switch (action.type) {
    case ACTIONS.CLEAR_TOURNAMENT_ATHLETES:
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) =>
          t.id === action.payload
            ? {
                ...t,
                categories: t.categories.map((c) => ({
                  ...c,
                  athletes: [],
                  bracket: null, // Also reset brackets to be safe
                })),
                clubRegistrations: {}, // Also reset registrations
              }
            : t,
        ),
      };
      if (state.currentTournament?.id === action.payload) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === action.payload,
        );
      }
      break;
    case ACTIONS.LOAD_DATA: {
      // Repair legacy result snapshots once when they are read. Older Desktop
      // versions renamed the roster but left the saved medal-club fields behind,
      // which split one club into two rows in the medal table.
      const tournaments = ensureTournamentAthleteProfileIdentities(
        action.payload.tournaments,
      ).map(normalizeTournamentClubReferences);
      newState = {
        ...state,
        ...action.payload,
        tournaments,
      };
      break;
    }

    case ACTIONS.ADD_TOURNAMENT:
      validateBronzeMode(
        action.payload.default_bronze_mode ?? DEFAULT_BRONZE_MODE,
      );
      newState = {
        ...state,
        tournaments: [
          ...state.tournaments,
          {
            id: uuidv4(),
            name: action.payload.name,
            date: action.payload.date || action.payload.startDate,
            startDate: action.payload.startDate || action.payload.date,
            endDate:
              action.payload.endDate ||
              action.payload.startDate ||
              action.payload.date,
            location: action.payload.location,
            isSchoolTournament: Boolean(action.payload.isSchoolTournament),
            default_bronze_mode:
              action.payload.default_bronze_mode ?? DEFAULT_BRONZE_MODE,
            defaultEligibilityPolicy: action.payload
              .defaultEligibilityPolicy || { version: 1 },
            categories: [],
            createdAt: new Date().toISOString(),
          },
        ],
      };
      break;

    case ACTIONS.UPDATE_TOURNAMENT:
      if (
        Object.prototype.hasOwnProperty.call(
          action.payload,
          "default_bronze_mode",
        )
      ) {
        validateBronzeMode(action.payload.default_bronze_mode);
      }
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) =>
          t.id === action.payload.id ? { ...t, ...action.payload } : t,
        ),
      };
      if (state.currentTournament?.id === action.payload.id) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === action.payload.id,
        );
      }
      break;

    case ACTIONS.SYNC_ATHLETE_CHECK: {
      const {
        tournamentId,
        updateType,
        identityKey,
        registrationKey,
        checked,
        field,
        value,
        updatedAt,
      } = action.payload;
      const nextTournaments = state.tournaments.map((tournament) => {
        if (String(tournament.id) !== String(tournamentId)) return tournament;
        const currentChecks = tournament.athleteChecks || {};
        const cards = currentChecks.cards || {};
        const weighIns = currentChecks.weighIns || {};
        if (updateType === "card") {
          return {
            ...tournament,
            athleteChecks: {
              cards: {
                ...cards,
                [identityKey]: {
                  ...(cards[identityKey] || {}),
                  checked,
                  checkedAt: checked ? updatedAt : "",
                },
              },
              weighIns,
            },
          };
        }
        return {
          ...tournament,
          athleteChecks: {
            cards,
            weighIns: {
              ...weighIns,
              [registrationKey]: {
                ...(weighIns[registrationKey] || {}),
                [field]: value,
                ...(field === "actualWeight"
                  ? { weighedAt: value !== "" ? updatedAt : "" }
                  : {}),
              },
            },
          },
        };
      });
      newState = {
        ...state,
        tournaments: nextTournaments,
        currentTournament: state.currentTournament
          ? nextTournaments.find(
              (item) => item.id === state.currentTournament.id,
            ) || null
          : null,
      };
      break;
    }

    case ACTIONS.DELETE_TOURNAMENT:
      newState = {
        ...state,
        tournaments: state.tournaments.filter((t) => t.id !== action.payload),
        currentTournament:
          state.currentTournament?.id === action.payload
            ? null
            : state.currentTournament,
      };
      break;

    case ACTIONS.SET_CURRENT_TOURNAMENT:
      newState = {
        ...state,
        currentTournament:
          state.tournaments.find((t) => t.id === action.payload) || null,
        currentCategory: null,
      };
      break;

    case ACTIONS.ADD_CATEGORY:
      validateBronzeMode(action.payload.bronze_mode ?? DEFAULT_BRONZE_MODE);
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) =>
          t.id === action.payload.tournamentId
            ? {
                ...t,
                categories: [
                  ...t.categories,
                  {
                    id: uuidv4(),
                    name: action.payload.name,
                    type: action.payload.type, // 'kumite' or 'kata'
                    weightClass: action.payload.weightClass,
                    ageGroup: action.payload.ageGroup,
                    gender: action.payload.gender,
                    athletes: [],
                    bracket: null,
                    format: action.payload.format || "single_elimination", // or 'repechage'
                    bronze_mode:
                      action.payload.bronze_mode ??
                      t.default_bronze_mode ??
                      DEFAULT_BRONZE_MODE,
                    eligibilityPolicy: action.payload.eligibilityPolicy ||
                      t.defaultEligibilityPolicy || { version: 1 },
                  },
                ],
              }
            : t,
        ),
      };
      // Update currentTournament if it matches
      if (state.currentTournament?.id === action.payload.tournamentId) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === action.payload.tournamentId,
        );
      }
      break;

    case ACTIONS.IMPORT_CATEGORIES:
      // Import hạng mục theo kiểu sync: Excel là danh sách nguồn.
      // Trùng tên thì cập nhật và giữ VĐV/bracket cũ; không còn trong Excel thì bỏ khỏi danh sách.
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => {
          if (t.id !== action.payload.tournamentId) return t;

          const existingByName = new Map();
          t.categories.forEach((cat) => {
            const key = normalizeCategoryImportKey(cat.name);
            if (key) existingByName.set(key, cat);
          });

          const syncedCategories = Array.from(
            new Map(
              (action.payload.categories || [])
                .map((cat) => [normalizeCategoryImportKey(cat.name), cat])
                .filter(([key]) => key),
            ).entries(),
          ).map(([key, cat]) =>
            buildImportedCategory(
              {
                ...cat,
                eligibilityPolicy: cat.eligibilityPolicy ||
                  t.defaultEligibilityPolicy || { version: 1 },
              },
              existingByName.get(key),
              t.default_bronze_mode ?? DEFAULT_BRONZE_MODE,
            ),
          );

          return {
            ...t,
            categories: syncedCategories,
          };
        }),
      };
      if (state.currentTournament?.id === action.payload.tournamentId) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === action.payload.tournamentId,
        );
      }
      break;

    case ACTIONS.UPDATE_CATEGORY:
      if (Object.prototype.hasOwnProperty.call(action.payload, "bronze_mode")) {
        validateBronzeMode(action.payload.bronze_mode);
      }
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => ({
          ...t,
          categories: t.categories.map((c) =>
            c.id === action.payload.id
              ? (() => {
                  if (
                    !Object.prototype.hasOwnProperty.call(
                      action.payload,
                      "bracket",
                    )
                  )
                    return { ...c, ...action.payload };
                  const prepared = reconcileBronzeAfterMainBracketChange({
                    category: c,
                    candidateBracket: action.payload.bracket,
                    singleEnabled: isSingleBronzeCoreEnabled(),
                  });
                  if (!prepared.ok) {
                    console.error(
                      "[BRONZE] Atomic bracket update blocked",
                      prepared,
                    );
                    return c;
                  }
                  return {
                    ...c,
                    ...action.payload,
                    bracket: prepared.bracketCopy,
                  };
                })()
              : c,
          ),
        })),
      };
      if (state.currentTournament) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === state.currentTournament.id,
        );
      }
      if (state.currentCategory?.id === action.payload.id) {
        newState.currentCategory = {
          ...state.currentCategory,
          ...action.payload,
        };
      }
      break;

    case ACTIONS.DELETE_CATEGORY:
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => ({
          ...t,
          categories: t.categories.filter((c) => c.id !== action.payload),
        })),
        currentCategory:
          state.currentCategory?.id === action.payload
            ? null
            : state.currentCategory,
      };
      if (state.currentTournament) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === state.currentTournament.id,
        );
      }
      break;

    case ACTIONS.SET_CURRENT_CATEGORY:
      const category = state.currentTournament?.categories.find(
        (c) => c.id === action.payload,
      );
      newState = {
        ...state,
        currentCategory: category || null,
      };
      break;

    case ACTIONS.ADD_ATHLETE: {
      const existingClubId = findKnownClubId(state.tournaments, action.payload.club);
      const durableProfileId = action.payload.profileId || action.payload.personId || action.payload.athleteId || uuidv4();
      const newAthlete = {
        id: uuidv4(),
        athleteId: action.payload.athleteId || durableProfileId,
        athleteCode: action.payload.athleteCode || null,
        profileId: durableProfileId,
        clubId: action.payload.clubId || existingClubId || (action.payload.identityRegistryEnabled === true && action.payload.club ? uuidv4() : null),
        name: action.payload.name,
        gender: action.payload.gender || null,
        birthDate: action.payload.birthDate || null,
        club: action.payload.club,
        school: String(action.payload.school || "").trim(),
        athleteClass: String(action.payload.athleteClass || action.payload.className || "").trim(),
        country: action.payload.country || "VN",
        weight: action.payload.weight || null,
        isTeam: action.payload.isTeam || false,
        teamCode: String(action.payload.teamCode || "").trim(),
        seed: action.payload.seed || null,
        flagUrl: action.payload.flagUrl || null,
      };
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => ({
          ...t,
          categories: t.categories.map((c) =>
            c.id === action.payload.categoryId
              ? {
                  ...c,
                  athletes: [...c.athletes, newAthlete],
                  bracket: addAthleteToExistingTeamBracket(
                    c.bracket,
                    newAthlete,
                  ),
                }
              : c,
          ),
        })),
      };
      if (state.currentTournament) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === state.currentTournament.id,
        );
      }
      if (state.currentCategory?.id === action.payload.categoryId) {
        newState.currentCategory = newState.currentTournament?.categories.find(
          (c) => c.id === action.payload.categoryId,
        );
      }
      break;
    }

    case ACTIONS.UPDATE_ATHLETE: {
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => ({
          ...t,
          categories: t.categories.map((c) => ({
            ...c,
            athletes: c.athletes.map((a) =>
              a.id === action.payload.id ? { ...a, ...action.payload } : a,
            ),
            bracket: syncAthleteInBracket(c.bracket, action.payload),
          })),
        })),
      };
      if (state.currentTournament) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === state.currentTournament.id,
        );
      }
      if (state.currentCategory) {
        newState.currentCategory = newState.currentTournament?.categories.find(
          (c) => c.id === state.currentCategory.id,
        );
      }
      break;
    }

    case ACTIONS.RENAME_CLUB: {
      const { tournamentId, oldClubName, newClubName } = action.payload;
      const oldClubKey = normalizeCategoryImportKey(oldClubName);
      const nextClubName = String(newClubName || "").trim().replace(/\s+/g, " ");
      if (!tournamentId || !oldClubKey || !nextClubName) return state;

      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => {
          if (t.id !== tournamentId) return t;

          const categories = t.categories.map((category) => ({
            ...category,
            athletes: (category.athletes || []).map((athlete) =>
              normalizeCategoryImportKey(athlete.club) === oldClubKey
                ? { ...athlete, club: nextClubName }
                : athlete,
            ),
            bracket: renameClubInBracket(
              category.bracket,
              oldClubKey,
              oldClubName,
              nextClubName,
            ),
          }));

          const categoryResults = Object.fromEntries(
            Object.entries(t.categoryResults || {}).map(([categoryId, result]) => [
              categoryId,
              renameClubInResult(result, oldClubKey, nextClubName),
            ]),
          );

          const feePayments = { ...(t.feePayments || {}) };
          const oldPaymentKeys = Object.keys(feePayments).filter(
            (club) => normalizeCategoryImportKey(club) === oldClubKey,
          );
          if (oldPaymentKeys.length > 0) {
            const wasPaid = oldPaymentKeys.some((club) => Boolean(feePayments[club]));
            oldPaymentKeys.forEach((club) => delete feePayments[club]);
            feePayments[nextClubName] = Boolean(feePayments[nextClubName]) || wasPaid;
          }

          // Keep aliases inside this tournament only. Future result syncs and
          // older snapshots can therefore resolve the former name without
          // applying any Huế-specific rule to another tournament.
          const clubNameAliases = { ...(t.clubNameAliases || {}) };
          Object.keys(clubNameAliases).forEach((key) => {
            if (normalizeCategoryImportKey(clubNameAliases[key]) === oldClubKey) {
              clubNameAliases[key] = nextClubName;
            }
          });
          clubNameAliases[oldClubKey] = nextClubName;
          clubNameAliases[normalizeClubAliasKey(oldClubName)] = nextClubName;

          return {
            ...t,
            categories,
            categoryResults,
            feePayments,
            clubNameAliases,
            clubRegistrations: renameClubRegistration(
              t.clubRegistrations,
              oldClubKey,
              nextClubName,
            ),
          };
        }),
      };
      if (state.currentTournament?.id === tournamentId) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === tournamentId,
        );
        if (state.currentCategory) {
          newState.currentCategory = newState.currentTournament?.categories.find(
            (c) => c.id === state.currentCategory.id,
          );
        }
      }
      break;
    }

    case ACTIONS.DELETE_ATHLETE:
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => ({
          ...t,
          categories: t.categories.map((c) => {
            const athletes = c.athletes.filter((a) => a.id !== action.payload);
            const bracket = removeAthleteFromBracket(c.bracket, action.payload);
            return {
              ...c,
              athletes,
              bracket:
                athletes.length === 0 && !bracketHasParticipants(bracket)
                  ? null
                  : bracket,
            };
          }),
        })),
      };
      if (state.currentTournament) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === state.currentTournament.id,
        );
      }
      if (state.currentCategory) {
        newState.currentCategory = newState.currentTournament?.categories.find(
          (c) => c.id === state.currentCategory.id,
        );
      }
      break;

    case ACTIONS.REMOVE_WITHDRAWN_ATHLETES: {
      const { tournamentId, athleteIds } = action.payload;
      const removedIds = new Set(athleteIds || []);
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => {
          if (t.id !== tournamentId) return t;

          const categories = t.categories.map((c) => {
            const removedAthleteIds = c.athletes
              .filter((a) => removedIds.has(a.id))
              .map((a) => a.id);
            if (removedAthleteIds.length === 0) return c;

            const athletes = c.athletes.filter((a) => !removedIds.has(a.id));
            const bracket = removedAthleteIds.reduce(
              (currentBracket, athleteId) =>
                removeAthleteFromBracket(currentBracket, athleteId),
              c.bracket,
            );

            return {
              ...c,
              athletes,
              bracket:
                athletes.length === 0 && !bracketHasParticipants(bracket)
                  ? null
                  : bracket,
            };
          });

          return { ...t, categories };
        }),
      };
      if (state.currentTournament?.id === tournamentId) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === tournamentId,
        );
        if (state.currentCategory) {
          newState.currentCategory =
            newState.currentTournament?.categories.find(
              (c) => c.id === state.currentCategory.id,
            );
        }
      }
      break;
    }

    case ACTIONS.MOVE_ATHLETE: {
      const { athleteId, newCategoryId } = action.payload;
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => {
          let athleteToMove = null;
          t.categories.forEach((c) => {
            const found = c.athletes.find((a) => a.id === athleteId);
            if (found) athleteToMove = found;
          });
          if (!athleteToMove) return t;

          return {
            ...t,
            categories: t.categories.map((c) => {
              if (c.id === newCategoryId) {
                if (c.athletes.some((a) => a.id === athleteId)) return c;
                return {
                  ...c,
                  athletes: [...c.athletes, athleteToMove],
                  bracket: addAthleteToExistingTeamBracket(
                    c.bracket,
                    athleteToMove,
                  ),
                };
              }
              return {
                ...c,
                athletes: c.athletes.filter((a) => a.id !== athleteId),
                bracket: (() => {
                  if (!c.athletes.some((a) => a.id === athleteId))
                    return c.bracket;
                  const athletes = c.athletes.filter((a) => a.id !== athleteId);
                  const bracket = removeAthleteFromBracket(
                    c.bracket,
                    athleteId,
                  );
                  return athletes.length === 0 &&
                    !bracketHasParticipants(bracket)
                    ? null
                    : bracket;
                })(),
              };
            }),
          };
        }),
      };
      if (state.currentTournament) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === state.currentTournament.id,
        );
      }
      if (state.currentCategory) {
        newState.currentCategory = newState.currentTournament?.categories.find(
          (c) => c.id === state.currentCategory.id,
        );
      }
      break;
    }

        case ACTIONS.SPLIT_CATEGORY_POOLS: {
      const { categoryId, numPools } = action.payload;
      const tournament = state.tournaments.find((t) => t.id === state.currentTournament?.id);
      if (!tournament) return state;

      const categoryIndex = tournament.categories.findIndex(c => c.id === categoryId);
      if (categoryIndex === -1) return state;

      const category = tournament.categories[categoryIndex];
      const athletes = category.athletes || [];
      if (athletes.length === 0 || numPools <= 1) return state;

      const isTeamCat = isTeamCategory(category);

      // For team categories: group by complete teams, then split teams across pools
      // For individual categories: group by club, then split athletes across pools
      let itemsToDistribute = [];
      let getAthletesForPool;

      if (isTeamCat) {
        // Get complete teams from athletes list
        const teams = getTeamsFromAthletes(athletes, category, tournament);
        if (teams.length === 0) return state;

        // Group teams by club
        const clubMap = {};
        teams.forEach(team => {
          const club = team.club || 'Unknown';
          if (!clubMap[club]) clubMap[club] = [];
          clubMap[club].push(team);
        });
        const clubsSorted = Object.keys(clubMap).sort((a, b) => clubMap[b].length - clubMap[a].length);

        // Interleave teams from different clubs
        let hasMore = true;
        while (hasMore) {
          hasMore = false;
          for (const club of clubsSorted) {
            if (clubMap[club].length > 0) {
              itemsToDistribute.push(clubMap[club].shift());
              hasMore = true;
            }
          }
        }

        // For team pools: athletes of each pool = all members of the teams assigned to that pool
        getAthletesForPool = (poolTeams) => {
          const poolAthletes = [];
          poolTeams.forEach(team => {
            if (team.members && Array.isArray(team.members)) {
              poolAthletes.push(...team.members);
            }
          });
          return poolAthletes;
        };
      } else {
        // Individual: group by club
        const clubMap = {};
        athletes.forEach(a => {
          const club = a.club || 'Unknown';
          if (!clubMap[club]) clubMap[club] = [];
          clubMap[club].push(a);
        });
        const clubsSorted = Object.keys(clubMap).sort((a, b) => clubMap[b].length - clubMap[a].length);
        let hasMore = true;
        while (hasMore) {
          hasMore = false;
          for (const club of clubsSorted) {
            if (clubMap[club].length > 0) {
              itemsToDistribute.push(clubMap[club].shift());
              hasMore = true;
            }
          }
        }
        getAthletesForPool = (poolItems) => poolItems;
      }

      // Greedy least-loaded pool distribution with per-club quotas:
      // - Each club's max items per pool = ceil(clubSize / numPools)
      // - Each item is placed in the least-loaded pool that hasn't exceeded
      //   the club's quota, ensuring even distribution even when one club
      //   has more members than the number of pools.

      // Re-group items by club
      const clubOrderMap = new Map(); // club -> [items]
      itemsToDistribute.forEach(item => {
        const club = item.club || 'Unknown';
        if (!clubOrderMap.has(club)) clubOrderMap.set(club, []);
        clubOrderMap.get(club).push(item);
      });

      const pools = Array.from({ length: numPools }, () => []);

      // Process clubs from largest to smallest so big clubs get spread first
      const sortedClubs = [...clubOrderMap.entries()].sort((a, b) => b[1].length - a[1].length);

      sortedClubs.forEach(([, clubItems]) => {
        const quota = Math.ceil(clubItems.length / numPools); // max per pool for this club
        const clubCountInPool = Array(numPools).fill(0); // how many of this club per pool

        clubItems.forEach(item => {
          // Find pool with fewest total items that still has room for this club
          let bestPool = -1;
          let bestSize = Infinity;
          for (let p = 0; p < numPools; p++) {
            if (clubCountInPool[p] < quota && pools[p].length < bestSize) {
              bestSize = pools[p].length;
              bestPool = p;
            }
          }
          // Fallback: if all pools exceeded quota (shouldn't happen), pick least-loaded
          if (bestPool === -1) {
            bestPool = pools.reduce((minP, pool, p) => pool.length < pools[minP].length ? p : minP, 0);
          }
          pools[bestPool].push(item);
          clubCountInPool[bestPool]++;
        });
      });

      // Create new categories
      const newCategories = [];
      for (let i = 0; i < numPools; i++) {
        if (pools[i].length > 0) {
          newCategories.push({
            ...category,
            id: uuidv4(),
            name: `${category.name} - Bảng ${String.fromCharCode(65 + i)}`,
            bracket: null,
            matches: [],
            athletes: getAthletesForPool(pools[i])
          });
        }
      }

      // Insert new categories and remove the old one
      const updatedCategories = [
        ...tournament.categories.slice(0, categoryIndex),
        ...newCategories,
        ...tournament.categories.slice(categoryIndex + 1)
      ];

      const updatedTournamentSplit = { ...tournament, categories: updatedCategories };
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) =>
          t.id === tournament.id ? updatedTournamentSplit : t
        ),
        currentTournament: state.currentTournament?.id === tournament.id ? updatedTournamentSplit : state.currentTournament,
        currentCategory: state.currentCategory === categoryId ? null : state.currentCategory,
      };
      break;
    }

    case ACTIONS.MERGE_CATEGORY_POOLS: {
      const { baseName, tournamentId } = action.payload;
      const tournament = state.tournaments.find((t) => t.id === tournamentId);
      if (!tournament) return state;

      // Find all pool categories matching the base name pattern
      const escapedBase = baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const poolRegex = new RegExp(`^${escapedBase} - B\u1ea3ng [A-Z]$`);
      const poolCategories = tournament.categories.filter(c => poolRegex.test(c.name));
      if (poolCategories.length < 2) return state;

      // Sort pools alphabetically so athletes are in consistent order
      poolCategories.sort((a, b) => a.name.localeCompare(b.name));

      // Merge all athletes back
      const mergedAthletes = poolCategories.flatMap(c => c.athletes || []);

      // Use first pool as template, restore original name
      const mergedCategory = {
        ...poolCategories[0],
        id: uuidv4(),
        name: baseName,
        athletes: mergedAthletes,
        bracket: null,
        matches: [],
      };

      // Find index of first pool category, remove all pools, insert merged
      const firstPoolIndex = tournament.categories.findIndex(c => poolRegex.test(c.name));
      const withoutPools = tournament.categories.filter(c => !poolRegex.test(c.name));
      withoutPools.splice(firstPoolIndex, 0, mergedCategory);

      const updatedTournamentMerge = { ...tournament, categories: withoutPools };
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) =>
          t.id === tournamentId ? updatedTournamentMerge : t
        ),
        currentTournament: state.currentTournament?.id === tournamentId ? updatedTournamentMerge : state.currentTournament,
        currentCategory: null,
      };
      break;
    }

    case ACTIONS.IMPORT_ATHLETES: {
      // Keep one club ID for every incoming row of the same import, including
      // a brand-new club that does not exist in an earlier tournament yet.
      const incomingClubIds = new Map();
      const incomingBySourceId = new Map();
      action.payload.athletes.forEach((a) => {
        const sourceId = a?.registrationSourceId || a?.cloudAthleteId || a?.id || null;
        if (sourceId) {
          incomingBySourceId.set(sourceId, a);
        }
      });
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => ({
          ...t,
          categories: t.categories.map((c) =>
            c.id === action.payload.categoryId
              ? {
                  ...c,
                  athletes: [
                    ...c.athletes.map((oldA) => {
                      const sourceId = oldA.registrationSourceId || oldA.cloudAthleteId;
                      if (!sourceId) return oldA;
                      const incoming = incomingBySourceId.get(sourceId);
                      if (!incoming) return oldA;
                      const nextSchool = String(incoming.school || "").trim();
                      const nextClass = String(incoming.athleteClass || incoming.className || "").trim();
                      if (
                        (!nextSchool || nextSchool === (oldA.school || "")) &&
                        (!nextClass || nextClass === (oldA.athleteClass || ""))
                      ) {
                        return oldA;
                      }
                      return {
                        ...oldA,
                        school: nextSchool || oldA.school || "",
                        athleteClass: nextClass || oldA.athleteClass || "",
                      };
                    }),
                    ...action.payload.athletes
                      .filter(
                        (newA) =>
                          // A name and club are not an identity. Deduplicate
                          // only a repeated source registration, never people.
                          !newA.registrationSourceId ||
                          !c.athletes.some(
                            (oldA) => oldA.registrationSourceId === newA.registrationSourceId,
                          ),
                      )
                      .map((a) => {
                        const profileId = a.profileId || a.personId || a.athleteId || a.sourceAthleteId || uuidv4();
                        return {
                        id: uuidv4(),
                        athleteId: a.athleteId || profileId,
                        athleteCode: a.athleteCode || null,
                        profileId,
                        clubId: a.clubId || findKnownClubId(state.tournaments, a.club) || (() => {
                          if (action.payload.identityRegistryEnabled !== true || !a.club) return null;
                          const clubKey = normalizeCategoryImportKey(a.club);
                          if (incomingClubIds.has(clubKey)) return incomingClubIds.get(clubKey);
                          const clubId = uuidv4();
                          incomingClubIds.set(clubKey, clubId);
                          return clubId;
                        })(),
                        registrationSourceId: a.registrationSourceId || a.cloudAthleteId || a.id || null,
                        cloudAthleteId: a.cloudAthleteId || a.id || null,
                        name: a.name,
                        gender: a.gender || null,
                        birthDate: a.birthDate || null,
                        birthYear: a.birthYear || null,
                        club: a.club,
                        school: String(a.school || "").trim(),
                        athleteClass: String(a.athleteClass || a.className || "").trim(),
                        country: a.country || "VN",
                        weight: a.weight || null,
                        isTeam: a.isTeam || false,
                        teamCode: String(a.teamCode || "").trim(),
                        seed: a.seed || null,
                        flagUrl: null,
                      };
                      }),
                  ],
                }
              : c,
          ),
        })),
      };
      if (state.currentTournament) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === state.currentTournament.id,
        );
      }
      if (state.currentCategory?.id === action.payload.categoryId) {
        newState.currentCategory = newState.currentTournament?.categories.find(
          (c) => c.id === action.payload.categoryId,
        );
      }
      break;
    }

    case ACTIONS.RESTORE_ATHLETES_FROM_BRACKET:
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => ({
          ...t,
          categories: t.categories.map((c) => {
            if (c.id !== action.payload.categoryId) return c;
            const restoredAthletes = extractAthletesFromBracket(c.bracket);
            if (restoredAthletes.length === 0) return c;
            return {
              ...c,
              athletes: restoredAthletes,
              restoredAthletesFromBracket: true,
            };
          }),
        })),
      };
      if (state.currentTournament) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === state.currentTournament.id,
        );
      }
      if (state.currentCategory?.id === action.payload.categoryId) {
        newState.currentCategory = newState.currentTournament?.categories.find(
          (c) => c.id === action.payload.categoryId,
        );
      }
      break;

    case ACTIONS.SET_BRACKET:
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => ({
          ...t,
          categories: t.categories.map((c) =>
            c.id === action.payload.categoryId
              ? { ...c, bracket: action.payload.bracket }
              : c,
          ),
        })),
      };
      if (state.currentTournament) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === state.currentTournament.id,
        );
      }
      if (state.currentCategory?.id === action.payload.categoryId) {
        newState.currentCategory = newState.currentTournament?.categories.find(
          (c) => c.id === action.payload.categoryId,
        );
      }
      break;

    case ACTIONS.UPDATE_MATCH:
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => ({
          ...t,
          categories: t.categories.map((c) => {
            if (!c.bracket) return c;
            return {
              ...c,
              bracket: {
                ...c.bracket,
                matches: c.bracket.matches.map((m) =>
                  m.id === action.payload.matchId
                    ? { ...m, ...action.payload.updates }
                    : m,
                ),
              },
            };
          }),
        })),
      };
      if (state.currentTournament) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === state.currentTournament.id,
        );
      }
      if (state.currentCategory) {
        newState.currentCategory = newState.currentTournament?.categories.find(
          (c) => c.id === state.currentCategory.id,
        );
      }
      break;

    case ACTIONS.UPDATE_SCHEDULE:
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) =>
          t.id === action.payload.tournamentId
            ? { ...t, schedule: action.payload.schedule }
            : t,
        ),
      };
      if (state.currentTournament?.id === action.payload.tournamentId) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === action.payload.tournamentId,
        );
      }
      break;

    case ACTIONS.UPDATE_CUSTOM_EVENTS:
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) =>
          t.id === action.payload.tournamentId
            ? { ...t, customEvents: action.payload.customEvents }
            : t,
        ),
      };
      if (state.currentTournament?.id === action.payload.tournamentId) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === action.payload.tournamentId,
        );
      }
      break;

    case ACTIONS.UPDATE_SPONSOR_LOGOS:
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) =>
          t.id === action.payload.tournamentId
            ? { ...t, sponsorLogos: action.payload.sponsorLogos }
            : t,
        ),
      };
      if (state.currentTournament?.id === action.payload.tournamentId) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === action.payload.tournamentId,
        );
      }
      break;

    case ACTIONS.UPDATE_CLUB_REGISTRATIONS:
      newState = {
        ...state,
        tournaments: state.tournaments.map((t) =>
          t.id === action.payload.tournamentId
            ? { ...t, clubRegistrations: action.payload.clubRegistrations }
            : t,
        ),
      };
      if (state.currentTournament?.id === action.payload.tournamentId) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === action.payload.tournamentId,
        );
      }
      break;

    case ACTIONS.SYNC_CATEGORY_MEDALS: {
      const { tournamentId, categoryId, categoryName, medals, syncedAt } =
        action.payload;
      if (!tournamentId || !medals) return state;

      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => {
          if (t.id !== tournamentId) return t;
          const category = t.categories.find(
            (c) =>
              c.id === categoryId || (categoryName && c.name === categoryName),
          );
          if (!category) return t;
          // A result deliberately corrected by Admin is authoritative. The
          // Secretary client keeps retrying its latest relay payload, so do
          // not let that older source overwrite the correction on each poll.
          const existingResult = t.categoryResults?.[category.id];
          if (existingResult?._adminOverrideAt) return t;
          const incomingResult = normalizeResultClubReferences(
            {
              first: medals.gold?.name || "",
              club1: medals.gold?.club || "",
              second: medals.silver?.name || "",
              club2: medals.silver?.club || "",
              third1: medals.bronze1?.name || "",
              club3a: medals.bronze1?.club || "",
              third2: medals.bronze2?.name || "",
              club3b: medals.bronze2?.club || "",
              awardTeams: {
                first: medals.gold || null,
                second: medals.silver || null,
                third1: medals.bronze1 || null,
                third2: medals.bronze2 || null,
              },
            },
            getCanonicalTournamentClubs(t),
            t.clubNameAliases || {},
          );
          // A repeated Secretary sync must not revoke a BTC publication. Only
          // require confirmation again when the published medal recipients
          // actually change.
          const medalFields = [
            "first", "club1", "second", "club2",
            "third1", "club3a", "third2", "club3b",
          ];
          const medalsUnchanged = Boolean(existingResult?.confirmedAt) &&
            medalFields.every((field) =>
              (existingResult[field] || "") === (incomingResult[field] || ""),
            );
          return {
            ...t,
            categoryResults: {
              ...(t.categoryResults || {}),
              [category.id]: {
                ...incomingResult,
                ...(medalsUnchanged
                  ? {
                      confirmedAt: existingResult.confirmedAt,
                      confirmedBy: existingResult.confirmedBy,
                      resultUpdatedAt: existingResult.resultUpdatedAt,
                    }
                  : {}),
                _lanSyncedAt: syncedAt || new Date().toISOString(),
                resultReceivedAt: syncedAt || new Date().toISOString(),
              },
            },
          };
        }),
      };
      if (state.currentTournament?.id === tournamentId) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === tournamentId,
        );
      }
      break;
    }
    case ACTIONS.SYNC_MATCH_RESULT: {
      const {
        matchId,
        matchCode,
        categoryId,
        score1,
        score2,
        winnerId,
        tournamentId,
        disqualification,
        disqualifiedSlot,
        disqualifiedReason,
        teamLineups,
      } = action.payload;

      console.log(
        `[SYNC] Processing match ${matchId} (${matchCode || "N/A"}) for tournament ${tournamentId}`,
      );

      newState = {
        ...state,
        tournaments: state.tournaments.map((t) => {
          if (t.id !== tournamentId) return t;

          let found = false;
          const matchCodeCandidates = matchCode
            ? t.categories.flatMap((category) =>
                (category.bracket?.matches || [])
                  .filter((match) => match.matchCode === matchCode)
                  .map((match) => ({ categoryId: category.id, match })),
              )
            : [];
          const updatedCategories = t.categories.map((c) => {
            if (!c.bracket?.matches) return c;
            if (categoryId && c.id !== categoryId) return c;

            const syncedCategory = applySyncedTeamLineups(c, teamLineups);

            const auxiliaryMatch = (
              syncedCategory.bracket.auxiliaryMatches || []
            ).find((m) => m.id === matchId);
            if (auxiliaryMatch) {
              const auxiliaryResult = updateAuxiliaryMatchResult({
                bracket: syncedCategory.bracket,
                matchId,
                winnerId,
                score1,
                score2,
              });
              if (!auxiliaryResult.ok) return syncedCategory;
              found = true;
              return {
                ...syncedCategory,
                bracket: auxiliaryResult.bracketCopy,
              };
            }

            // 1. Try finding by matchId (UUID)
            let match = syncedCategory.bracket.matches.find(
              (m) => m.id === matchId,
            );

            // 2. Fallback: Try finding by matchCode if available (e.g., "M6")
            // This handles cases where ID might have changed but structure is same
            if (!match && matchCode && matchCodeCandidates.length === 1) {
              match = syncedCategory.bracket.matches.find(
                (m) => m.matchCode === matchCode,
              );
              if (match) {
                console.log(`[SYNC] Match found by matchCode: ${matchCode}`);
              } else {
                return c; // Not in this category
              }
            } else if (!match) {
              return c; // Not in this category
            }

            found = true;
            const targetMatchId = match.id; // Use the actual ID in the bracket

            const updatedBracket =
              disqualification && disqualifiedSlot
                ? disqualifyAthlete(
                    JSON.parse(JSON.stringify(syncedCategory.bracket)),
                    targetMatchId,
                    disqualifiedSlot,
                    disqualifiedReason || "KIKEN",
                  )
                : updateMatchResult(
                    syncedCategory.bracket,
                    targetMatchId,
                    score1,
                    score2,
                    winnerId,
                  );
            return { ...syncedCategory, bracket: updatedBracket };
          });

          if (!found) {
            console.warn(
              `[SYNC] Match ${matchId}/${matchCode} not found in tournament ${tournamentId}`,
            );
            return t;
          }
          return { ...t, categories: updatedCategories };
        }),
      };

      if (state.currentTournament?.id === tournamentId) {
        newState.currentTournament = newState.tournaments.find(
          (t) => t.id === tournamentId,
        );
        if (state.currentCategory) {
          newState.currentCategory = newState.currentTournament.categories.find(
            (c) => c.id === state.currentCategory.id,
          );
        }
      }
      break;
    }

    default:
      return state;
  }

  // Save to localStorage
  saveToStorage(newState, action);
  return newState;
}

let saveTimeout = null;
async function saveToStorage(state, action) {
  const actionType = action.type;
  // Debounce save to avoid blocking UI
  if (saveTimeout) clearTimeout(saveTimeout);
  saveTimeout = setTimeout(async () => {
    try {
      await dbSaveTournaments(state.tournaments);

      // Tự động đẩy dữ liệu ngầm lên Cloud VPS khi có bất kỳ thay đổi nào
      // Creating/selecting/deleting a tournament does not modify the currently
      // open tournament's contents. Syncing here would push the previously
      // selected tournament and make a new test copy appear linked to it.
      const actionsWithoutTournamentContentChanges = [
        ACTIONS.LOAD_DATA,
        ACTIONS.ADD_TOURNAMENT,
        ACTIONS.DELETE_TOURNAMENT,
        ACTIONS.SET_CURRENT_TOURNAMENT,
      ];
      const explicitTournamentId =
        action.payload?.tournamentId ||
        (actionType === ACTIONS.UPDATE_TOURNAMENT ? action.payload?.id : null);
      const targetTournamentId =
        explicitTournamentId || state.currentTournament?.id;
      if (
        targetTournamentId &&
        !actionsWithoutTournamentContentChanges.includes(actionType)
      ) {
        const targetTour = state.tournaments.find(t => t.id === targetTournamentId);
        if (targetTour) {
          triggerDebouncedCloudSync(targetTour.id, targetTour, 2500);
        }
      }

      // Auto-backup for important changes
      const importantActions = [
        ACTIONS.DELETE_TOURNAMENT,
        ACTIONS.SET_BRACKET,
        ACTIONS.IMPORT_ATHLETES,
        ACTIONS.IMPORT_CATEGORIES,
        ACTIONS.UPDATE_MATCH,
        ACTIONS.SYNC_MATCH_RESULT,
        ACTIONS.SYNC_ATHLETE_CHECK,
        ACTIONS.REMOVE_WITHDRAWN_ATHLETES,
      ];

      if (importantActions.includes(actionType)) {
        autoBackupCounter++;
        if (autoBackupCounter >= AUTO_BACKUP_INTERVAL) {
          autoBackupCounter = 0;
          createAutoBackup(
            `Auto-backup sau ${AUTO_BACKUP_INTERVAL} thay đổi quan trọng`,
          );
        }
      }
    } catch (error) {
      console.error("Failed to save to database:", error);
    }
  }, 100);
}

async function loadFromStorage() {
  try {
    const loadedTournaments = await dbGetTournaments();
    if (loadedTournaments && loadedTournaments.length > 0) {
      return { tournaments: loadedTournaments };
    }
  } catch (error) {
    console.error("Failed to load from database:", error);
  }
  return null;
}

export function TournamentProvider({ children }) {
  const [state, dispatch] = useReducer(tournamentReducer, initialState);
  const { toast } = useToast();
  const seenCloudResultEventsRef = useRef(new Set());

  // Load data from SQLite on mount (run migration first if needed)
  useEffect(() => {
    const initialize = async () => {
      // 1. Migrate localStorage -> SQLite (chỉ chạy 1 lần)
      await runMigrationIfNeeded();
      // 2. Load data từ SQLite
      const savedData = await loadFromStorage();
      if (savedData) {
        dispatch({ type: ACTIONS.LOAD_DATA, payload: savedData });
      }
    };
    initialize();
  }, []);

  // Keep only the fields needed by the PIN-protected LAN Check-in page.
  useEffect(() => {
    if (!window.electronAPI?.lan?.setCheckInData) return;
    const tournaments = state.tournaments.map((tournament) => ({
      id: tournament.id,
      name: tournament.name,
      athleteCheckSettings: tournament.athleteCheckSettings || {},
      athleteChecks: tournament.athleteChecks || { cards: {}, weighIns: {} },
      categories: (tournament.categories || []).map((category) => ({
        id: category.id,
        name: category.name,
        type: category.type,
        weightClass: category.weightClass,
        weightMin: category.weightMin,
        weightMax: category.weightMax,
        athletes: (category.athletes || []).map((athlete) => ({
          id: athlete.id,
          name: athlete.name,
          club: athlete.club,
          birthDate: athlete.birthDate,
          birthYear: athlete.birthYear,
          gender: athlete.gender,
        })),
      })),
    }));
    window.electronAPI.lan.setCheckInData({
      currentTournamentId: state.currentTournament?.id || "",
      tournaments,
    });
  }, [state.currentTournament?.id, state.tournaments]);

  // Merge secretary card/weight updates into the latest reducer state.
  useEffect(() => {
    if (!window.electronAPI?.receive) return undefined;
    return window.electronAPI.receive("lan:receive-check-in", (data) => {
      if (!data?.tournamentId || !["card", "weigh"].includes(data.updateType))
        return;
      dispatch({ type: ACTIONS.SYNC_ATHLETE_CHECK, payload: data });
      if (data.updateType === "card") {
        toast.success(
          data.checked
            ? "🪪 Thư ký đã check thẻ VĐV"
            : "↩️ Thư ký đã bỏ check thẻ",
          2500,
        );
      }
    });
  }, [toast]);

  // Listen for LAN match results (Admin side)
  useEffect(() => {
    if (window.electronAPI && window.electronAPI.receive) {
      const cleanup = window.electronAPI.receive(
        "lan:receive-result",
        (data) => {
          console.log("Received match result via LAN:", data);

          // Old Secretary builds could publish medal summaries immediately from
          // restored local results. Reject them at the Admin boundary.
          if (
            data.syncType === "category-medals" &&
            (data.syncProtocol !== 2 ||
              data.confirmedInCurrentRun !== true ||
              !data.exportId)
          ) {
            console.warn(
              "Rejected unverified category-medals payload from an old Secretary session.",
            );
            return;
          }

          // Use tournamentId from payload if provided, fallback to current
          const targetTournamentId =
            data.tournamentId || state.currentTournament?.id;

          if (targetTournamentId) {
            dispatch({
              type:
                data.syncType === "category-medals"
                  ? ACTIONS.SYNC_CATEGORY_MEDALS
                  : ACTIONS.SYNC_MATCH_RESULT,
              payload: {
                ...data,
                tournamentId: targetTournamentId,
              },
            });

            if (data.syncType === "category-medals") {
              const categoryLabel = data.categoryName || "nội dung thi đấu";
              toast.success(
                `🏆 Đã hoàn tất và đồng bộ nội dung: ${categoryLabel}`,
                7000,
              );
            }
          } else {
            console.warn(
              "Received match result but no target tournament identified.",
            );
          }
        },
      );
      return cleanup;
    }
  }, [state.currentTournament?.id, toast]); // Keep dependency to allow fallback to current if payload missing id

  // Receive Secretary results over the Internet. This is independent from LAN,
  // so both channels can stay active at the same time.
  useEffect(() => {
    if (!Array.isArray(state.tournaments) || state.tournaments.length === 0) return undefined;
    const relayId = getOrCreateCloudResultRelayId();
    let active = true;
    let polling = false;

    const pollCloudResults = async () => {
      if (!active || polling || !navigator.onLine) return;
      polling = true;
      try {
        for (const tournament of state.tournaments) {
          if (!active) break;
          const cursorKey = `krt_cloud_result_cursor_${tournament.id}_${relayId.slice(-16)}`;
          const since = localStorage.getItem(cursorKey) || "";
          const response = await pullResultsFromCloudRelay(relayId, tournament.id, since);
          if (!response.success || !response.events.length) continue;

          let newestTimestamp = since;
          response.events.forEach((event) => {
            // Preserve the server's timestamp string. Converting it through
            // Date#toISOString drops PostgreSQL microseconds and makes the
            // same row look newer again on every poll.
            if (typeof event.updatedAt === "string" && !Number.isNaN(Date.parse(event.updatedAt))) {
              newestTimestamp = event.updatedAt;
            }

            const data = event.payload || {};
            if (
              data.syncType === "category-medals" &&
              (data.syncProtocol !== 2 || data.confirmedInCurrentRun !== true || !data.exportId)
            ) return;

            const eventIdentity = `${tournament.id}:${event.eventKey || event.id}:${event.updatedAt || ""}`;
            if (seenCloudResultEventsRef.current.has(eventIdentity)) return;
            seenCloudResultEventsRef.current.add(eventIdentity);
            if (seenCloudResultEventsRef.current.size > 5000) {
              const oldestIdentity = seenCloudResultEventsRef.current.values().next().value;
              seenCloudResultEventsRef.current.delete(oldestIdentity);
            }

            dispatch({
              type: data.syncType === "category-medals"
                ? ACTIONS.SYNC_CATEGORY_MEDALS
                : ACTIONS.SYNC_MATCH_RESULT,
              payload: { ...data, tournamentId: tournament.id },
            });
            if (data.syncType === "category-medals") {
              toast.success(`☁️ Đã nhận kết quả Cloud: ${data.categoryName || "nội dung thi đấu"}`, 7000);
            }
          });

          // serverTime is a compatibility fallback for servers that still
          // serialize PostgreSQL timestamps at millisecond precision.
          const nextCursor = response.cursor || response.serverTime || newestTimestamp;
          if (nextCursor) localStorage.setItem(cursorKey, nextCursor);
          window.dispatchEvent(new CustomEvent("krt_cloud_result_received", {
            detail: {
              tournamentId: tournament.id,
              count: response.events.length,
              receivedAt: newestTimestamp || new Date().toISOString(),
            },
          }));
        }
      } finally {
        polling = false;
      }
    };

    pollCloudResults();
    const intervalId = window.setInterval(pollCloudResults, 2500);
    window.addEventListener("online", pollCloudResults);
    return () => {
      active = false;
      window.clearInterval(intervalId);
      window.removeEventListener("online", pollCloudResults);
    };
  }, [state.tournaments, toast]);

  return (
    <TournamentContext.Provider value={state}>
      <TournamentDispatchContext.Provider value={dispatch}>
        {children}
      </TournamentDispatchContext.Provider>
    </TournamentContext.Provider>
  );
}

export function useTournament() {
  const context = useContext(TournamentContext);
  if (context === null) {
    throw new Error("useTournament must be used within a TournamentProvider");
  }
  return context;
}

export function useTournamentDispatch() {
  const context = useContext(TournamentDispatchContext);
  if (context === null) {
    throw new Error(
      "useTournamentDispatch must be used within a TournamentProvider",
    );
  }
  return context;
}

export { ACTIONS };
