const normalizeClub = (value) => String(value || "").trim();

const athleteIdentityKey = (athlete = {}) =>
  `${String(athlete.name || "").replace(/\s+/g, " ").trim().toLowerCase()}_${normalizeClub(athlete.club).toLowerCase()}`;

/**
 * Builds the exact aggregate used by the desktop delegation report.
 * Only counts are returned so this snapshot is safe to publish to the web.
 */
export function buildDelegationStatistics(tournament = {}) {
  const registrations = tournament.clubRegistrations || {};
  const athleteEntries = (Array.isArray(tournament.categories) ? tournament.categories : [])
    .flatMap((category) => (Array.isArray(category?.athletes) ? category.athletes : []).map((athlete) => ({
      ...athlete,
      _categoryKey: String(category?.id || category?.name || category?.eventName || ""),
    })));
  const clubs = [...new Set(athleteEntries.map((athlete) => normalizeClub(athlete.club)).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right, "vi"));

  const rows = clubs.map((club) => {
    const registration = registrations[club] || { coaches: [], teamLeader: "" };
    const entries = athleteEntries.filter((athlete) => normalizeClub(athlete.club) === club);
    const athleteKeys = new Set();
    const maleKeys = new Set();
    const femaleKeys = new Set();
    const registrationKeys = new Set();

    for (const athlete of entries) {
      const key = athleteIdentityKey(athlete);
      registrationKeys.add(`${key}\u001f${athlete._categoryKey}`);
      athleteKeys.add(key);
      if (athlete.gender === "male") maleKeys.add(key);
      if (athlete.gender === "female") femaleKeys.add(key);
    }

    const teamLeaderCount = registration.teamLeader ? 1 : 0;
    const coachCount = (registration.coaches || []).filter(Boolean).length;
    const maleCount = maleKeys.size;
    const femaleCount = femaleKeys.size;
    const athleteCount = athleteKeys.size;
    return {
      club,
      teamLeaderCount,
      coachCount,
      maleCount,
      femaleCount,
      athleteCount,
      totalEntries: registrationKeys.size,
    };
  });

  const totals = rows.reduce(
    (sum, row) => ({
      teamLeaderCount: sum.teamLeaderCount + row.teamLeaderCount,
      coachCount: sum.coachCount + row.coachCount,
      maleCount: sum.maleCount + row.maleCount,
      femaleCount: sum.femaleCount + row.femaleCount,
      athleteCount: sum.athleteCount + row.athleteCount,
      totalEntries: sum.totalEntries + row.totalEntries,
    }),
    { teamLeaderCount: 0, coachCount: 0, maleCount: 0, femaleCount: 0, athleteCount: 0, totalEntries: 0 },
  );

  return { rows, totals };
}
