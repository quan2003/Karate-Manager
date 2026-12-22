/* global require, module */
const crypto = require("crypto");

const text = (value, maxLength = 300) =>
  typeof value === "string" ? value.trim().slice(0, maxLength) : "";

// Lịch thi đấu cũ có thể lưu số thảm là number, còn một số bản xuất file
// dùng matId/matNumber/tatamiId. Dữ liệu public cần chấp nhận các dạng này,
// nếu không website sẽ chỉ nhận được nhãn "Thảm" mà không có số thảm.
const matNumber = (assignment = {}, category = {}) => {
  const value = assignment.mat ?? category.matId ?? category.matNumber ?? category.tatamiId;
  if (value === undefined || value === null) return "";
  return String(value).trim().slice(0, 20);
};

const publicId = (...parts) =>
  crypto.createHash("sha256").update(parts.map((part) => String(part || "")).join("\u001f")).digest("hex").slice(0, 20);

const slugify = (value) =>
  text(value, 500)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "giai-dau";

const isoDate = (value) => {
  const normalized = text(value, 50);
  if (!normalized) return "";
  const match = normalized.match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : "";
};

const numberOrUndefined = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const publicRankingPoints = (result, multiplier = 1) => {
  const base = result === "Huy chương vàng" ? 100
    : result === "Huy chương bạc" ? 70
    : result === "Huy chương đồng" ? 50
    : 0;
  const safeMultiplier = Number.isFinite(Number(multiplier)) && Number(multiplier) > 0
    ? Number(multiplier)
    : 1;
  return Math.round(base * safeMultiplier * 100) / 100;
};

const participantName = (participant) => text(participant?.name || participant?.teamName, 200);
const participantClub = (participant) => text(participant?.club || participant?.unit, 200);
const participantId = (participant) => text(participant?.athleteId || participant?.id, 300);

function tournamentFromBackup(backupData, tournamentId) {
  const tournaments = backupData?.data?.tournaments;
  if (!Array.isArray(tournaments)) return null;
  return tournaments.find((item) => String(item?.id) === String(tournamentId)) || tournaments[0] || null;
}

function eventStatus(startDate, endDate, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  if (startDate && today < startDate) return "Sắp diễn ra";
  if (endDate && today > endDate) return "Đã kết thúc";
  return "Đang diễn ra";
}

function filterPublicRanking(items, query = {}) {
  const event = text(query.event || query.eventSlug, 300);
  const season = text(query.season, 10);
  const category = text(query.category, 300);
  const athleteId = text(query.athleteId, 300);
  return (Array.isArray(items) ? items : []).filter((item) =>
    (!event || item.eventSlug === event || item.eventId === event) &&
    (!season || String(item.season) === season) &&
    (!category || item.category === category) &&
    (!athleteId || item.athleteId === athleteId)
  );
}

const normalizedLookupValue = (value) => text(value, 300)
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .replace(/[đĐ]/g, "d")
  .toLowerCase()
  .replace(/\s+/g, " ")
  .trim();

// Club labels in exported registrations are sometimes stored with an
// administrative prefix (for example, "Xã Lạc Sơn") and sometimes without it
// ("Lạc Sơn"). They identify the same club for a single tournament, while
// the original label remains the public display value.
const publicClubIdentity = (value) => normalizedLookupValue(value)
  .replace(/^(xa|phuong|thi tran)\s+/i, "");

const canonicalGender = (value) => {
  const normalized = normalizedLookupValue(value);
  if (normalized === "male" || normalized === "nam") return "male";
  if (normalized === "female" || normalized === "nu") return "female";
  return normalized;
};

const canonicalBirthYear = (value) => text(value, 50).match(/(?:19|20)\d{2}/)?.[0] || "";

function athleteProfileIdentity(athlete, club) {
  const stableId = text(
    athlete?.profileId || athlete?.personId || athlete?.athleteId || athlete?.sourceAthleteId,
    300,
  );
  if (stableId) return `source:${stableId}`;

  // Older tournament exports create a registration ID for every category.
  // The public profile must still stay within one athlete, club and
  // tournament. Birth year/gender only strengthen the internal hash; neither
  // value is included in the public DTO.
  const birthYear = canonicalBirthYear(athlete?.birthYear || athlete?.yearOfBirth || athlete?.birthDate);
  const gender = canonicalGender(athlete?.gender || athlete?.sex);
  return `registration:${normalizedLookupValue(participantName(athlete))}\u001f${publicClubIdentity(club)}\u001f${birthYear}\u001f${normalizedLookupValue(gender)}`;
}

// Registration imports can assign a different source ID when the same person
// enters an individual event and a team event.  Build one identity map for a
// tournament before creating public IDs so those entries lead to one profile.
// We only do this when the name/club group has no conflicting biographical
// details; competitors with the same name at the same club remain separate.
function buildPublicProfileIdentityResolver(tournament) {
  const groups = new Map();
  for (const category of Array.isArray(tournament?.categories) ? tournament.categories : []) {
    for (const athlete of Array.isArray(category?.athletes) ? category.athletes : []) {
      const name = normalizedLookupValue(participantName(athlete));
      const club = publicClubIdentity(participantClub(athlete));
      if (!name || !club) continue;
      const key = `${name}\u001f${club}`;
      if (!groups.has(key)) groups.set(key, {
        registrations: 0,
        birthYears: new Set(),
        genders: new Set(),
        hasTeamRegistration: false,
        hasIndividualRegistration: false,
      });
      const group = groups.get(key);
      group.registrations += 1;
      if (isTeamCategory(category)) group.hasTeamRegistration = true;
      else group.hasIndividualRegistration = true;
      const birthYear = canonicalBirthYear(athlete?.birthYear || athlete?.yearOfBirth || athlete?.birthDate);
      const gender = canonicalGender(athlete?.gender || athlete?.sex);
      if (birthYear) group.birthYears.add(birthYear);
      if (gender) group.genders.add(gender);
    }
  }

  return (athlete, club) => {
    const name = normalizedLookupValue(participantName(athlete));
    const clubIdentity = publicClubIdentity(club);
    const group = groups.get(`${name}\u001f${clubIdentity}`);
    // Desktop can assign a registration-specific profile ID to a team entry.
    // When multiple entries have the same name/club and no conflicting birth
    // year or gender, they are one public athlete across categories.
    const compatibleBiographicalData = group && group.birthYears.size <= 1 && group.genders.size <= 1;
    const pairedIndividualAndTeamRegistration = group?.hasTeamRegistration && group?.hasIndividualRegistration;
    if (name && clubIdentity && group && group.registrations > 1 && (compatibleBiographicalData || pairedIndividualAndTeamRegistration)) {
      return `person:${name}\u001f${clubIdentity}`;
    }
    // A single-record profile keeps its durable ID, so correcting a display
    // name does not alter its public URL.
    const durableId = text(athlete?.profileId || athlete?.personId, 300);
    if (durableId) return `source:${durableId}`;
    return athleteProfileIdentity(athlete, club);
  };
}

const sameLookupValue = (left, right) => {
  const normalizedLeft = normalizedLookupValue(left);
  const normalizedRight = normalizedLookupValue(right);
  return Boolean(normalizedLeft && normalizedRight && normalizedLeft === normalizedRight);
};

function isTeamCategory(category) {
  return /\b(dong doi|team|teams)\b/.test(normalizedLookupValue(category?.name || category?.eventName));
}

function configuredTeamSize(category, tournament) {
  const configured = Number(category?.teamConfig?.main ?? category?.teamSize ?? tournament?.teamMedalsSettings?.kata);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 3;
}

function generatedTeamMembersForMedal(category, tournament, teamName, club) {
  if (!isTeamCategory(category)) return [];
  const members = Array.isArray(category?.athletes) ? category.athletes : [];
  const byClub = new Map();
  for (const member of members) {
    const memberClub = participantClub(member);
    if (!memberClub) continue;
    const key = normalizedLookupValue(memberClub);
    if (!byClub.has(key)) byClub.set(key, { club: memberClub, members: [] });
    byClub.get(key).members.push(member);
  }

  for (const { club: sourceClub, members: clubMembers } of byClub.values()) {
    const codedTeams = new Map();
    const uncodedMembers = [];
    for (const member of clubMembers) {
      const teamCode = text(member?.teamCode, 80);
      if (teamCode) {
        const key = normalizedLookupValue(teamCode);
        if (!codedTeams.has(key)) codedTeams.set(key, { code: teamCode, members: [] });
        codedTeams.get(key).members.push(member);
      } else {
        uncodedMembers.push(member);
      }
    }
    for (const { code, members: teamMembers } of codedTeams.values()) {
      if (sameLookupValue(`${sourceClub} - Đội ${code}`, teamName) && (!club || sameLookupValue(sourceClub, club))) return teamMembers;
    }
    const teamSize = configuredTeamSize(category, tournament);
    const groupCount = Math.floor(uncodedMembers.length / teamSize);
    for (let index = 0; index < groupCount; index += 1) {
      const teamMembers = uncodedMembers.slice(index * teamSize, (index + 1) * teamSize);
      const label = groupCount > 1 || codedTeams.size > 0 ? `${sourceClub} - Đội ${index + 1}` : sourceClub;
      if (sameLookupValue(label, teamName) && (!club || sameLookupValue(sourceClub, club))) return teamMembers;
    }
  }
  return [];
}

function teamMembersForMedal(category, tournament, position, teamName, club) {
  const savedTeam = tournament?.categoryResults?.[category?.id]?.awardTeams?.[position];
  if (Array.isArray(savedTeam?.members) && savedTeam.members.length) return savedTeam.members;

  const participants = [
    ...(Array.isArray(category?.bracket?.matches) ? category.bracket.matches : []),
    ...(Array.isArray(category?.bracket?.auxiliaryMatches) ? category.bracket.auxiliaryMatches : []),
  ].flatMap((match) => [match?.athlete1, match?.athlete2, match?.winner]);
  const team = participants.find((participant) =>
    participant?.isTeam === true &&
    Array.isArray(participant?.members) &&
    participant.members.length > 0 &&
    sameLookupValue(participantName(participant), teamName) &&
    (!club || !participantClub(participant) || sameLookupValue(participantClub(participant), club))
  );
  return Array.isArray(team?.members) ? team.members : generatedTeamMembersForMedal(category, tournament, teamName, club);
}

function buildMedalLookup(summary, tournament) {
  const lookup = new Map();
  const labels = [
    ["gold", "goldClub", "Huy chương vàng", "first"],
    ["silver", "silverClub", "Huy chương bạc", "second"],
    ["bronze1", "bronze1Club", "Huy chương đồng", "third1"],
    ["bronze2", "bronze2Club", "Huy chương đồng", "third2"],
  ];
  for (const medal of Array.isArray(summary?.medalists) ? summary.medalists : []) {
    // BTC standings intentionally follow the Desktop aggregate, including
    // saved/bracket-computed medals that have not been publicly confirmed.
    // Individual public athlete results remain confirmation-gated elsewhere.
    const category = text(medal?.categoryName, 300);
    const sourceCategory = (Array.isArray(tournament?.categories) ? tournament.categories : []).find((item) =>
      (medal?.categoryId && String(item?.id) === String(medal.categoryId)) ||
      sameLookupValue(item?.name || item?.eventName, category)
    );
    for (const [nameKey, clubKey, label, position] of labels) {
      const name = text(medal?.[nameKey], 200);
      const club = text(medal?.[clubKey], 200);
      const athleteId = text(medal?.[`${nameKey}AthleteId`], 300);
      if (athleteId) lookup.set(`id:${athleteId}\u001f${category}`, label);
      // Team results store the team name rather than an individual athlete ID.
      // Publish the confirmed medal on every listed member's public profile.
      if (!athleteId && sourceCategory && name) {
        for (const member of teamMembersForMedal(sourceCategory, tournament, position, name, club)) {
          const memberId = participantId(member);
          if (memberId) lookup.set(`id:${memberId}\u001f${category}`, label);
        }
      }
    }
  }
  return lookup;
}

function completedCategoryNames(summary) {
  return new Set(
    (Array.isArray(summary?.medalists) ? summary.medalists : [])
      .filter((medal) => text(medal?.confirmedAt, 50))
      .map((medal) => text(medal?.categoryName, 300))
      .filter(Boolean)
  );
}

const publicNonNegativeInteger = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
};

const publicFeeSettings = (value) => ({
  feeMode: ["per_athlete", "per_entry", "tiered_quantity"].includes(String(value?.feeMode))
    ? value.feeMode
    : "per_athlete",
  individualFee: publicNonNegativeInteger(value?.individualFee),
  teamFee: publicNonNegativeInteger(value?.teamFee),
  enableSurcharge: value?.enableSurcharge === true,
  surchargeFee: publicNonNegativeInteger(value?.surchargeFee),
  quantityTierMethod: value?.quantityTierMethod === "flat" ? "flat" : "per_unit",
  quantityTiers: (Array.isArray(value?.quantityTiers) ? value.quantityTiers : []).slice(0, 30).map((tier) => ({
    min: Math.max(1, publicNonNegativeInteger(tier?.min)),
    max: publicNonNegativeInteger(tier?.max) || null,
    fee: publicNonNegativeInteger(tier?.fee),
  })),
});

// Only operational aggregates are published for the BTC portal. Individual
// gender, contacts and registration metadata remain inside the desktop backup.
function publicOrganizerStatistics(summary = {}) {
  const rows = (Array.isArray(summary?.delegationStatistics?.rows) ? summary.delegationStatistics.rows : [])
    .slice(0, 5000)
    .map((row) => ({
      club: text(row?.club, 300),
      teamLeaderCount: publicNonNegativeInteger(row?.teamLeaderCount),
      coachCount: publicNonNegativeInteger(row?.coachCount),
      maleCount: publicNonNegativeInteger(row?.maleCount),
      femaleCount: publicNonNegativeInteger(row?.femaleCount),
      athleteCount: publicNonNegativeInteger(row?.athleteCount),
      totalEntries: publicNonNegativeInteger(row?.totalEntries),
    }))
    .filter((row) => row.club);
  const delegationTotals = rows.reduce((sum, row) => ({
    teamLeaderCount: sum.teamLeaderCount + row.teamLeaderCount,
    coachCount: sum.coachCount + row.coachCount,
    maleCount: sum.maleCount + row.maleCount,
    femaleCount: sum.femaleCount + row.femaleCount,
    athleteCount: sum.athleteCount + row.athleteCount,
    totalEntries: sum.totalEntries + row.totalEntries,
  }), { teamLeaderCount: 0, coachCount: 0, maleCount: 0, femaleCount: 0, athleteCount: 0, totalEntries: 0 });
  const feeRows = (Array.isArray(summary?.feeStatistics?.rows) ? summary.feeStatistics.rows : [])
    .slice(0, 5000)
    .map((row) => ({
      club: text(row?.club, 300),
      feeMode: text(row?.feeMode, 40),
      feeQuantity: publicNonNegativeInteger(row?.feeQuantity),
      teamEntries: publicNonNegativeInteger(row?.teamEntries),
      individualCount: publicNonNegativeInteger(row?.individualCount),
      individualAthleteCount: publicNonNegativeInteger(row?.individualAthleteCount),
      extraEventsForSurcharge: publicNonNegativeInteger(row?.extraEventsForSurcharge),
      individualFeeTotal: publicNonNegativeInteger(row?.individualFeeTotal),
      teamFeeTotal: publicNonNegativeInteger(row?.teamFeeTotal),
      surchargeTotal: publicNonNegativeInteger(row?.surchargeTotal),
      totalFee: publicNonNegativeInteger(row?.totalFee),
      isPaid: row?.isPaid === true,
    }))
    .filter((row) => row.club);
  const feeTotals = feeRows.reduce((sum, row) => ({
    individualAthleteCount: sum.individualAthleteCount + row.individualAthleteCount,
    individualCount: sum.individualCount + row.individualCount,
    teamEntries: sum.teamEntries + row.teamEntries,
    extraEventsForSurcharge: sum.extraEventsForSurcharge + row.extraEventsForSurcharge,
    individualFeeTotal: sum.individualFeeTotal + row.individualFeeTotal,
    teamFeeTotal: sum.teamFeeTotal + row.teamFeeTotal,
    surchargeTotal: sum.surchargeTotal + row.surchargeTotal,
    totalFee: sum.totalFee + row.totalFee,
  }), { individualAthleteCount: 0, individualCount: 0, teamEntries: 0, extraEventsForSurcharge: 0, individualFeeTotal: 0, teamFeeTotal: 0, surchargeTotal: 0, totalFee: 0 });
  return {
    source: "desktop",
    delegation: { rows, totals: delegationTotals },
    fees: { settings: publicFeeSettings(summary?.feeStatistics?.settings), rows: feeRows, totals: feeTotals },
  };
}

function medalResultForTally(category, tournament) {
  const saved = tournament?.categoryResults?.[category?.id] || category?.results || {};
  const fields = ["first", "second", "third1", "third2", "club1", "club2", "club3a", "club3b"];
  const result = Object.fromEntries(fields.map((field) => [field, text(saved?.[field], 300)]));
  if (result.first || result.second || result.third1 || result.third2) return result;

  const matches = Array.isArray(category?.bracket?.matches) ? category.bracket.matches : [];
  const final = matches.find((match) => match?.nextMatchId === null && match?.round > 0 && match?.winner);
  if (!final) return result;
  const loser = (match) => match?.winner?.id === match?.athlete1?.id ? match.athlete2
    : match?.winner?.id === match?.athlete2?.id ? match.athlete1 : null;
  const semiRound = Number(category?.bracket?.numRounds) - 1;
  const bronzes = matches
    .filter((match) => match?.round === semiRound && !match?.isBye)
    .map(loser)
    .filter(Boolean);
  return {
    first: text(final.winner?.name, 300),
    club1: text(final.winner?.club, 300),
    second: text(loser(final)?.name, 300),
    club2: text(loser(final)?.club, 300),
    third1: text(bronzes[0]?.name, 300),
    club3a: text(bronzes[0]?.club, 300),
    third2: text(bronzes[1]?.name, 300),
    club3b: text(bronzes[1]?.club, 300),
  };
}

// Medal standings are an event aggregate, not a sum of public athlete rows:
// a team medal is one delegation medal even though it can be shown on several
// member profiles.  The Desktop produces the canonical all-category standing
// during cloud sync; filtered views are derived from the same confirmed medal
// records and category metadata.
function publicMedalTally(summary = {}, tournament = {}) {
  const empty = () => ({ rows: [] });
  const toRows = (items) => Object.values(items)
    .sort((a, b) => b.gold - a.gold || b.silver - a.silver || b.bronze - a.bronze || a.club.localeCompare(b.club, "vi"))
    .map((row) => ({ ...row, total: row.gold + row.silver + row.bronze }));
  const canonicalClubKey = (club) => normalizedLookupValue(club)
    .replace(/\btdtt\b/g, "the duc the thao")
    .replace(/\bgdtc\b/g, "giao duc the chat")
    .replace(/phan hieu/g, "phan vien")
    .replace(/\btp\.?/g, "thanh pho")
    .replace(/[–—,.;:/\\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const normalize = (value) => text(value, 300)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .toLowerCase();
  const categories = Array.isArray(tournament?.categories) ? tournament.categories : [];
  const findCategory = (medal) => categories.find((category) =>
    String(category?.id || "") === String(medal?.categoryId || "")
    || text(category?.name || category?.eventName, 300) === text(medal?.categoryName, 300),
  );
  const buckets = {
    "all:all": {}, "kata:all": {}, "kumite:all": {},
    "all:male": {}, "all:female": {},
    "kata:male": {}, "kata:female": {},
    "kumite:male": {}, "kumite:female": {},
  };
  // Match the Desktop table: initialise every registered delegation before
  // tallying medals, so a club with no medal remains visible with zeroes.
  const clubNames = new Map();
  const registerClubName = (club, preferCurrentName = false) => {
    const name = text(club, 300);
    const key = canonicalClubKey(name);
    if (!name || !key) return;
    // The currently synced Desktop roster owns the display spelling. The key
    // is only for grouping old result snapshots, never for imposing a name
    // from a different event.
    if (preferCurrentName || !clubNames.has(key)) clubNames.set(key, name);
  };
  for (const row of Array.isArray(summary?.delegationStatistics?.rows) ? summary.delegationStatistics.rows : []) {
    registerClubName(row?.club);
  }
  for (const category of categories) {
    for (const athlete of Array.isArray(category?.athletes) ? category.athletes : []) {
      // Athlete management is the current source of truth after BTC renames a
      // club. Medal snapshots can still contain the old spelling.
      registerClubName(participantClub(athlete), true);
    }
  }
  const canonicalClubName = (club) => {
    const key = canonicalClubKey(club);
    return clubNames.get(key) || text(club, 300);
  };
  const add = (items, club, medal) => {
    const name = canonicalClubName(club);
    if (!name || !["gold", "silver", "bronze"].includes(medal)) return;
    if (!items[name]) items[name] = { club: name, gold: 0, silver: 0, bronze: 0, total: 0 };
    items[name][medal] += 1;
  };
  const initialiseClub = (items, club) => {
    if (club && !items[club]) items[club] = { club, gold: 0, silver: 0, bronze: 0, total: 0 };
  };
  for (const items of Object.values(buckets)) {
    for (const club of clubNames.values()) initialiseClub(items, club);
  }
  // Rebuild every category from the saved Desktop snapshot first. This also
  // upgrades existing cloud records that were synced before medalists began
  // including non-confirmed results.
  const medalsByCategory = new Map();
  let hasSavedCategoryResults = false;
  for (const category of categories) {
    const result = medalResultForTally(category, tournament);
    if (!result.club1 && !result.club2 && !result.club3a && !result.club3b) continue;
    hasSavedCategoryResults = true;
    medalsByCategory.set(String(category?.id || category?.name || ""), {
      categoryId: category?.id,
      categoryName: category?.name || category?.eventName,
      goldClub: result.club1,
      silverClub: result.club2,
      bronze1Club: result.club3a,
      bronze2Club: result.club3b,
      _category: category,
    });
  }
  for (const medal of Array.isArray(summary?.medalists) ? summary.medalists : []) {
    const key = String(medal?.categoryId || medal?.categoryName || "");
    medalsByCategory.set(key, { ...medalsByCategory.get(key), ...medal });
  }
  for (const medal of medalsByCategory.values()) {
    const category = medal?._category || findCategory(medal);
    const categoryName = normalize(category?.name || category?.eventName || medal?.categoryName);
    const type = normalize(category?.type) === "kata" || categoryName.includes("kata")
      ? "kata"
      : normalize(category?.type) === "kumite" || categoryName.includes("kumite") ? "kumite" : "all";
    const sourceGender = normalize(category?.gender);
    const gender = sourceGender === "female" || categoryName.includes(" nu") ? "female"
      : sourceGender === "male" || categoryName.includes(" nam") ? "male" : "all";
    const pairs = [["gold", medal?.goldClub], ["silver", medal?.silverClub], ["bronze", medal?.bronze1Club], ["bronze", medal?.bronze2Club]];
    for (const [medalType, club] of pairs) {
      add(buckets["all:all"], club, medalType);
      if (type !== "all") add(buckets[`${type}:all`], club, medalType);
      if (gender !== "all") add(buckets[`all:${gender}`], club, medalType);
      if (type !== "all" && gender !== "all") add(buckets[`${type}:${gender}`], club, medalType);
    }
  }
  const rebuiltRows = toRows(buckets["all:all"]);
  // Older cloud snapshots may not include category records at all. Preserve
  // their Desktop aggregate, while still canonicalising its club labels.
  const legacyItems = {};
  for (const row of Array.isArray(summary?.delegationRankings) ? summary.delegationRankings : []) {
    const club = canonicalClubName(row?.club);
    if (!club) continue;
    initialiseClub(legacyItems, club);
    legacyItems[club].gold += publicNonNegativeInteger(row?.gold);
    legacyItems[club].silver += publicNonNegativeInteger(row?.silver);
    legacyItems[club].bronze += publicNonNegativeInteger(row?.bronze);
  }
  for (const club of clubNames.values()) initialiseClub(legacyItems, club);
  const legacyRows = toRows(legacyItems);
  return {
    ...empty(),
    rows: hasSavedCategoryResults || legacyRows.length === 0 ? rebuiltRows : legacyRows,
    byFilter: Object.fromEntries(Object.entries(buckets).map(([key, items]) => [key, toRows(items)])),
  };
}

function hasCompletedStatus(value) {
  const normalized = text(value, 100)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .toLowerCase();
  return ["finished", "completed", "closed", "done", "complete", "da thi dau xong", "hoan thanh", "da xong"].includes(normalized);
}

function publicAthleteIdForMatchParticipant(participant, category, resolveProfileIdentity) {
  const sourceId = participantId(participant);
  const categoryAthletes = Array.isArray(category?.athletes) ? category.athletes : [];
  const registeredAthlete = categoryAthletes.find((athlete) =>
    sourceId && (participantId(athlete) === sourceId || text(athlete?.id, 300) === sourceId),
  ) || categoryAthletes.find((athlete) =>
    sameLookupValue(participantName(athlete), participantName(participant)) &&
    sameLookupValue(participantClub(athlete), participantClub(participant)),
  );
  if (!registeredAthlete) return "";
  return publicId(
    "athlete",
    resolveProfileIdentity(registeredAthlete, participantClub(registeredAthlete)),
  );
}

function buildMatches(tournament, event, summary) {
  const matches = [];
  const completedCategories = completedCategoryNames(summary);
  const resolveProfileIdentity = buildPublicProfileIdentityResolver(tournament);
  for (const category of Array.isArray(tournament?.categories) ? tournament.categories : []) {
    const categoryName = text(category?.name || category?.eventName, 300);
    const categoryCompleted = hasCompletedStatus(category?.status) || completedCategories.has(categoryName);
    const assignment = tournament?.schedule?.[category?.id] || {};
    const date = isoDate(assignment.date || event.date);
    const time = /^\d{2}:\d{2}$/.test(text(assignment.time, 5)) ? text(assignment.time, 5) : "";
    const tatami = matNumber(assignment, category);
    const categoryMatches = [
      ...(Array.isArray(category?.bracket?.matches) ? category.bracket.matches : []),
      ...(Array.isArray(category?.bracket?.auxiliaryMatches) ? category.bracket.auxiliaryMatches : []),
    ];

    for (const match of categoryMatches) {
      if (!match || match.isBye === true) continue;
      const red = participantName(match.athlete1);
      const blue = participantName(match.athlete2);
      if (!red && !blue) continue;
      // Kata can be finalized directly in the results tab, without a winner
      // assigned to every bracket row. A category with confirmed medals is no
      // longer an upcoming schedule item.
      const finished = match.resultStatus !== "UNDER_APPEAL" && (Boolean(match.winner) || categoryCompleted);
      const state = finished ? "Đã kết thúc" : "Sắp diễn ra";
      const item = {
        id: publicId(event.slug, category?.id, match.id || match.matchCode),
        time,
        date,
        tatami: tatami ? `Thảm ${tatami}` : "",
        category: categoryName,
        red,
        blue,
        redAthleteId: publicAthleteIdForMatchParticipant(match.athlete1, category, resolveProfileIdentity) || undefined,
        blueAthleteId: publicAthleteIdForMatchParticipant(match.athlete2, category, resolveProfileIdentity) || undefined,
        state,
        eventSlug: event.slug,
        eventName: event.name,
      };
      if (finished) {
        const redScore = numberOrUndefined(match.score1 ?? match.akaScore ?? match.redScore);
        const blueScore = numberOrUndefined(match.score2 ?? match.aoScore ?? match.blueScore);
        if (redScore !== undefined) item.redScore = redScore;
        if (blueScore !== undefined) item.blueScore = blueScore;
      }
      matches.push(item);
    }
  }
  return matches;
}

function buildAthleteCompetitionStats(tournament) {
  const stats = new Map();
  const ensure = (athleteId) => {
    if (!athleteId) return null;
    if (!stats.has(athleteId)) stats.set(athleteId, { totalMatches: 0, wins: 0 });
    return stats.get(athleteId);
  };

  for (const category of Array.isArray(tournament?.categories) ? tournament.categories : []) {
    const matches = [
      ...(Array.isArray(category?.bracket?.matches) ? category.bracket.matches : []),
      ...(Array.isArray(category?.bracket?.auxiliaryMatches) ? category.bracket.auxiliaryMatches : []),
    ];
    for (const match of matches) {
      if (!match || match.isBye === true || !match.winner || match.resultStatus === "UNDER_APPEAL") continue;
      const firstId = participantId(match.athlete1);
      const secondId = participantId(match.athlete2);
      const winnerId = participantId(match.winner);
      const first = ensure(firstId);
      const second = ensure(secondId);
      if (first) first.totalMatches += 1;
      if (second) second.totalMatches += 1;
      const winner = ensure(winnerId);
      if (winner) winner.wins += 1;
    }
  }
  return stats;
}

/**
 * Convert a private cloud backup into an intentionally small public DTO.
 * Never copy arbitrary source fields here: every returned key is an allowlisted
 * website field, so birth dates, contact details, check-in/weight data, license
 * data, machine IDs and operational metadata cannot cross the public boundary.
 */
function createPublicTournamentData({ tournamentId, tournamentName, startDate, endDate, location, backupData, summary }) {
  const tournament = tournamentFromBackup(backupData, tournamentId) || {};
  const safeStartDate = isoDate(startDate || tournament.startDate || tournament.date);
  const safeEndDate = isoDate(endDate || tournament.endDate || tournament.date || safeStartDate);
  const slug = `${slugify(tournamentName || tournament.name)}-${publicId(tournamentId).slice(0, 8)}`;
  const categories = (Array.isArray(tournament.categories) ? tournament.categories : [])
    .map((category) => text(category?.name || category?.eventName, 300))
    .filter(Boolean);
  const disciplines = new Set(
    (Array.isArray(tournament.categories) ? tournament.categories : [])
      .map((category) => text(category?.type, 30).toLowerCase())
      .map((type) => type === "kata" ? "Kata" : type === "kumite" ? "Kumite" : "")
      .filter(Boolean)
  );
  const event = {
    id: publicId("event", tournamentId),
    slug,
    name: text(tournamentName || tournament.name, 500),
    discipline: [...disciplines].join(" & ") || "Karate",
    location: text(location || tournament.location, 500),
    date: safeStartDate,
    endDate: safeEndDate,
    status: eventStatus(safeStartDate, safeEndDate),
    categories,
  };

  const medalLookup = buildMedalLookup(summary, tournament);
  const competitionStats = buildAthleteCompetitionStats(tournament);
  const resolveProfileIdentity = buildPublicProfileIdentityResolver(tournament);
  const rankingMultiplier = summary?.rankingMultiplier;
  const athletes = [];
  const athleteKeys = new Set();
  const clubs = new Map();
  for (const category of Array.isArray(tournament.categories) ? tournament.categories : []) {
    const categoryName = text(category?.name || category?.eventName, 300);
    for (const athlete of Array.isArray(category?.athletes) ? category.athletes : []) {
      const name = participantName(athlete);
      const club = participantClub(athlete);
      if (!name) continue;
      const sourceAthleteId = text(athlete?.athleteId || athlete?.id, 300);
      const clubIdentity = publicClubIdentity(club);
      const profileIdentity = resolveProfileIdentity(athlete, club);
      // A registration import can repeat the same athlete/category record.
      // The public list and BTC totals must count that as one registration.
      const key = `${profileIdentity}\u001f${categoryName}`;
      if (!athleteKeys.has(key)) {
        athleteKeys.add(key);
        const publicResult = medalLookup.get(`id:${sourceAthleteId}\u001f${categoryName}`);
        const athleteId = publicId("athlete", profileIdentity);
        const countryCode = text(athlete?.country || athlete?.nationality || athlete?.nation, 4)
          .toUpperCase()
          .replace(/[^A-Z]/g, "");
        const recordedStats = competitionStats.get(sourceAthleteId) || { totalMatches: 0, wins: 0 };
        // Kata is often confirmed directly by a result panel rather than a
        // head-to-head bracket. Treat one confirmed Kata result as one
        // completed performance so its public record is not shown as empty.
        const stats = recordedStats.totalMatches === 0 && publicResult && text(category?.type, 30).toLowerCase() === "kata"
          ? { totalMatches: 1, wins: 1 }
          : recordedStats;
        athletes.push({
          id: athleteId,
          athleteCode: `${countryCode || "VDV"}-${athleteId.slice(0, 8).toUpperCase()}`,
          name,
          clubId: club ? publicId("club", clubIdentity) : undefined,
          club,
          category: categoryName,
          eventId: event.id,
          eventSlug: event.slug,
          ...(text(athlete?.country || athlete?.nationality || athlete?.nation || athlete?.countryName, 100) ? { country: text(athlete?.country || athlete?.nationality || athlete?.nation || athlete?.countryName, 100) } : {}),
          totalMatches: stats.totalMatches,
          wins: stats.wins,
          winRate: stats.totalMatches > 0 ? Math.round((stats.wins / stats.totalMatches) * 1000) / 10 : null,
          ...(publicResult ? { publicResult } : {}),
        });
        if (club) clubs.set(club, (clubs.get(club) || 0) + 1);
      }
    }
  }

  const ranking = athletes
    .filter((athlete) => athlete.publicResult)
    .map((athlete) => ({
      eventId: event.id,
      eventSlug: event.slug,
      eventName: event.name,
      eventDate: event.date,
      season: safeStartDate.slice(0, 4) || null,
      athleteId: athlete.id,
      name: athlete.name,
      clubId: athlete.clubId,
      club: athlete.club,
      category: athlete.category,
      medals: {
        gold: athlete.publicResult === "Huy chương vàng" ? 1 : 0,
        silver: athlete.publicResult === "Huy chương bạc" ? 1 : 0,
        bronze: athlete.publicResult === "Huy chương đồng" ? 1 : 0,
      },
      previousRank: null,
      rankDelta: null,
      points: publicRankingPoints(athlete.publicResult, rankingMultiplier),
    }))
    .sort((a, b) => a.category.localeCompare(b.category, "vi") || b.points - a.points || a.name.localeCompare(b.name, "vi") || a.athleteId.localeCompare(b.athleteId));

  let previousCategory = null;
  let categoryRank = 0;
  ranking.forEach((entry) => {
    if (entry.category !== previousCategory) {
      previousCategory = entry.category;
      categoryRank = 0;
    }
    categoryRank += 1;
    entry.rank = categoryRank;
  });

  return {
    schemaVersion: 2,
    event,
    schedule: buildMatches(tournament, event, summary).filter((match) => match.state !== "Đã kết thúc"),
    results: buildMatches(tournament, event, summary).filter((match) => match.state === "Đã kết thúc"),
    athletes,
    clubs: [...clubs.entries()].map(([name, athleteCount]) => ({
      id: publicId("club", publicClubIdentity(name)),
      name,
      region: "",
      athleteCount,
    })),
    ranking,
    statistics: { ...publicOrganizerStatistics(summary), medalTally: publicMedalTally(summary, tournament) },
  };
}

function createPublicAthleteSourceMap({ tournamentId, backupData }) {
  const tournament = tournamentFromBackup(backupData, tournamentId) || {};
  const resolveProfileIdentity = buildPublicProfileIdentityResolver(tournament);
  const entries = new Map();

  for (const category of Array.isArray(tournament.categories) ? tournament.categories : []) {
    for (const athlete of Array.isArray(category?.athletes) ? category.athletes : []) {
      const sourceId = text(athlete?.id || athlete?.athleteId, 300);
      const name = participantName(athlete);
      if (!sourceId || !name) continue;
      const club = participantClub(athlete);
      const profileIdentity = resolveProfileIdentity(athlete, club);
      entries.set(sourceId, publicId("athlete", profileIdentity));
    }
  }

  return entries;
}

module.exports = { createPublicAthleteSourceMap, createPublicTournamentData, filterPublicRanking, publicId, slugify };
