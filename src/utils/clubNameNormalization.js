/**
 * Shared club-name normalization, alias resolution, and team-label rewriting
 * helpers used across TournamentContext, StatisticsPage, AthletesPage, and cloudSyncService.
 */

export function normalizeClubComparisonKey(value) {
  return String(value || "")
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "d")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/**
 * Narrow punctuation/abbreviation key used only to disambiguate minor
 * spelling variants when a tournament has a single matching canonical club.
 */
export function normalizeClubAliasKey(value) {
  return normalizeClubComparisonKey(value)
    .replace(/truong dai hoc the duc the thao/g, "truong dai hoc tdtt")
    .replace(/phan hieu/g, "phan vien")
    .replace(/\btp\b/g, "thanh pho")
    .replace(/[^a-z0-9]+/g, "");
}

export function resolveCanonicalClubName(value, canonicalClubs = [], clubNameAliases = {}) {
  const name = String(value || "").trim().replace(/\s+/g, " ");
  if (!name) return name;

  const exactKey = normalizeClubComparisonKey(name);
  const aliasKey = normalizeClubAliasKey(name);
  const savedAlias = clubNameAliases[exactKey] || clubNameAliases[aliasKey];
  if (savedAlias) return savedAlias;

  const exactMatches = canonicalClubs.filter(
    (club) => normalizeClubComparisonKey(club) === exactKey,
  );
  if (exactMatches.length === 1) return exactMatches[0];

  const aliasMatches = canonicalClubs.filter(
    (club) => normalizeClubAliasKey(club) === aliasKey,
  );
  return aliasMatches.length === 1 ? aliasMatches[0] : name;
}

/**
 * Rewrites a team participant/result label ("<club>" or "<club> - Đội 1")
 * when its club prefix matches `oldClubKey`.
 */
export function renameTeamLabelForClub(label, oldClubKey, newClubName) {
  if (typeof label !== "string" || !oldClubKey || !newClubName) return label;
  const trimmed = label.trim().replace(/\s+/g, " ");
  if (!trimmed) return label;

  if (normalizeClubComparisonKey(trimmed) === oldClubKey) {
    return newClubName;
  }

  const dashIndex = trimmed.indexOf(" - ");
  if (dashIndex > 0) {
    const prefix = trimmed.slice(0, dashIndex);
    if (normalizeClubComparisonKey(prefix) === oldClubKey) {
      return `${newClubName}${trimmed.slice(dashIndex)}`;
    }
  }
  return label;
}

const MEDAL_POSITION_CLUB_PAIRS = [
  ["first", "club1"],
  ["second", "club2"],
  ["third1", "club3a"],
  ["third2", "club3b"],
];

function normalizeAwardTeamEntry(award, resolveClub) {
  if (!award || typeof award !== "object") return award;
  const rawClub = award.club;
  const resolvedClub = rawClub ? resolveClub(rawClub) : rawClub;
  const clubChanged = Boolean(rawClub && resolvedClub && resolvedClub !== rawClub);
  const members = Array.isArray(award.members)
    ? award.members.map((member) =>
        member?.club
          ? { ...member, club: resolveClub(member.club) }
          : member,
      )
    : award.members;

  return {
    ...award,
    ...(rawClub ? { club: resolvedClub } : {}),
    ...(clubChanged && typeof award.name === "string"
      ? { name: renameTeamLabelForClub(award.name, normalizeClubComparisonKey(rawClub), resolvedClub) }
      : {}),
    ...(members !== award.members ? { members } : {}),
  };
}

/**
 * Normalizes club names (including team names such as "<oldClub> - Đội 1" and
 * awardTeams snapshots) inside a saved or incoming category result object.
 */
export function normalizeResultClubReferences(result, canonicalClubs = [], clubNameAliases = {}) {
  if (!result || typeof result !== "object") return result;
  const resolveClub = (club) => resolveCanonicalClubName(club, canonicalClubs, clubNameAliases);

  const nextResult = { ...result };
  Object.keys(nextResult).forEach((field) => {
    if (field.startsWith("club") && typeof nextResult[field] === "string" && nextResult[field].trim()) {
      nextResult[field] = resolveClub(nextResult[field]);
    }
  });

  MEDAL_POSITION_CLUB_PAIRS.forEach(([posField, clubField]) => {
    const rawClub = result[clubField] || result.awardTeams?.[posField]?.club;
    if (!rawClub || typeof result[posField] !== "string") return;
    const resolvedClub = resolveClub(rawClub);
    if (resolvedClub && resolvedClub !== rawClub) {
      nextResult[posField] = renameTeamLabelForClub(
        result[posField],
        normalizeClubComparisonKey(rawClub),
        resolvedClub,
      );
    }
  });

  if (result.awardTeams && typeof result.awardTeams === "object") {
    nextResult.awardTeams = Object.fromEntries(
      Object.entries(result.awardTeams).map(([position, award]) => [
        position,
        normalizeAwardTeamEntry(award, resolveClub),
      ]),
    );
  }

  return nextResult;
}

/**
 * Collects club names still referenced in brackets, saved results, fee records,
 * or club registrations that no longer exist in any category's athlete roster.
 */
export function collectOrphanClubsInTournament(tournament = {}) {
  const rosterKeys = new Set();
  (tournament.categories || []).forEach((category) => {
    (category.athletes || []).forEach((athlete) => {
      const key = normalizeClubComparisonKey(athlete?.club);
      if (key) rosterKeys.add(key);
    });
  });

  const orphanByKey = new Map();
  const addCandidate = (rawClub) => {
    const cleaned = String(rawClub || "").trim().replace(/\s+/g, " ");
    if (!cleaned) return;
    const key = normalizeClubComparisonKey(cleaned);
    if (!key || rosterKeys.has(key) || orphanByKey.has(key)) return;
    orphanByKey.set(key, cleaned);
  };

  (tournament.categories || []).forEach((category) => {
    const matches = [
      ...(category?.bracket?.matches || []),
      ...(category?.bracket?.auxiliaryMatches || []),
    ];
    matches.forEach((match) => {
      ["athlete1", "athlete2", "winner"].forEach((field) => {
        const participant = match?.[field];
        if (!participant) return;
        addCandidate(participant.club);
        if (Array.isArray(participant.members)) {
          participant.members.forEach((member) => addCandidate(member?.club));
        }
      });
    });
  });

  Object.values(tournament.categoryResults || {}).forEach((result) => {
    if (!result || typeof result !== "object") return;
    ["club1", "club2", "club3a", "club3b"].forEach((field) => addCandidate(result[field]));
    if (result.awardTeams && typeof result.awardTeams === "object") {
      Object.values(result.awardTeams).forEach((award) => {
        if (!award || typeof award !== "object") return;
        addCandidate(award.club);
        if (Array.isArray(award.members)) {
          award.members.forEach((member) => addCandidate(member?.club));
        }
      });
    }
  });

  Object.keys(tournament.feePayments || {}).forEach(addCandidate);
  Object.keys(tournament.clubRegistrations || {}).forEach(addCandidate);

  return Array.from(orphanByKey.values()).sort((a, b) => a.localeCompare(b, "vi"));
}

