const test = require("node:test");
const assert = require("node:assert/strict");
const { createPublicAthleteSourceMap, createPublicTournamentData } = require("./public-data");

function buildPublicData(schedule, category = {}, summary = {}) {
  return createPublicTournamentData({
    tournamentId: "test-tournament",
    tournamentName: "Giải kiểm thử",
    startDate: "2026-10-31",
    backupData: {
      data: {
        tournaments: [{
          id: "test-tournament",
          categories: [{
            id: "kata-u14",
            name: "Kata cá nhân Nam Dưới 14 tuổi",
            ...category,
            bracket: {
              matches: [{
                id: "match-1",
                athlete1: { name: "Nguyễn Văn A" },
                athlete2: { name: "Trần Văn B" },
              }],
            },
          }],
          schedule: { "kata-u14": schedule },
        }],
      },
    },
    summary,
  });
}

test("public schedule keeps a numeric mat number and uses the Vietnamese label", () => {
  const data = buildPublicData({ date: "2026-10-31", time: "15:00", mat: 2 });
  assert.equal(data.schedule[0].tatami, "Thảm 2");
});

test("public schedule supports legacy category mat fields", () => {
  const data = buildPublicData({ date: "2026-10-31", time: "15:00" }, { matId: 3 });
  assert.equal(data.schedule[0].tatami, "Thảm 3");
});

test("public athlete ID remains stable after correcting a display name", () => {
  const input = (name) => createPublicTournamentData({
    tournamentId: "stable-athlete-tournament",
    tournamentName: "Giải kiểm thử định danh",
    startDate: "2026-10-31",
    backupData: { data: { tournaments: [{
      id: "stable-athlete-tournament",
      categories: [{
        id: "kata-u14",
        name: "Kata cá nhân Nữ",
        athletes: [{ id: "registration-1", profileId: "profile-1", name, club: "CLB Kiểm thử", country: "VN" }],
      }],
    }] } },
    summary: {},
  });

  const before = input("Lê Nguễn Linh Chi").athletes[0];
  const after = input("Lê Nguyễn Linh Chi").athletes[0];
  assert.equal(after.id, before.id);
  assert.equal(after.name, "Lê Nguyễn Linh Chi");
});

test("public athlete source map links a legacy record to its renamed profile", () => {
  const buildBackup = (name, profileId = undefined) => ({ data: { tournaments: [{
    id: "alias-tournament",
    categories: [{ id: "kata", name: "Kata cá nhân Nữ", athletes: [{ id: "registration-1", ...(profileId ? { profileId } : {}), name, club: "CLB Kiểm thử" }] }],
  }] } });
  const previous = createPublicAthleteSourceMap({ tournamentId: "alias-tournament", backupData: buildBackup("Lê Nguễn Linh Chi") });
  const current = createPublicAthleteSourceMap({ tournamentId: "alias-tournament", backupData: buildBackup("Lê Nguyễn Linh Chi", "registration-1") });
  assert.notEqual(previous.get("registration-1"), current.get("registration-1"));
});

test("public organiser statistics exposes desktop aggregates without private names", () => {
  const data = buildPublicData({}, {}, {
    delegationStatistics: { rows: [{ club: "CLB Kiá»ƒm thá»­", teamLeaderCount: 1, coachCount: 2, maleCount: 4, femaleCount: 3, athleteCount: 7, totalEntries: 10, teamLeader: "RiÃªng tÆ°" }] },
    feeStatistics: { settings: { feeMode: "per_entry", individualFee: 150000 }, rows: [{ club: "CLB Kiá»ƒm thá»­", individualCount: 10, totalFee: 1500000 }] },
  });
  assert.deepEqual(data.statistics.delegation.totals, { teamLeaderCount: 1, coachCount: 2, maleCount: 4, femaleCount: 3, athleteCount: 7, totalEntries: 10 });
  assert.equal(data.statistics.fees.rows[0].totalFee, 1500000);
  assert.equal("teamLeader" in data.statistics.delegation.rows[0], false);
});

test("public medal tally keeps Desktop delegation totals and filters confirmed medals", () => {
  const data = buildPublicData({}, { id: "kata-male", type: "kata", gender: "male" }, {
    delegationRankings: [{ club: "CLB A", gold: 2, silver: 1, bronze: 0, total: 3 }],
    medalists: [{ categoryId: "kata-male", goldClub: "CLB A", silverClub: "CLB B", bronze1Club: "CLB C" }],
  });
  assert.deepEqual(data.statistics.medalTally.rows, [{ club: "CLB A", gold: 2, silver: 1, bronze: 0, total: 3 }]);
  assert.deepEqual(data.statistics.medalTally.byFilter["kata:male"], [
    { club: "CLB A", gold: 1, silver: 0, bronze: 0, total: 1 },
    { club: "CLB B", gold: 0, silver: 1, bronze: 0, total: 1 },
    { club: "CLB C", gold: 0, silver: 0, bronze: 1, total: 1 },
  ]);
});

test("public medal tally rebuilds unconfirmed saved Desktop results", () => {
  const data = createPublicTournamentData({
    tournamentId: "saved-results-tournament",
    tournamentName: "Giải kiểm thử",
    startDate: "2026-10-31",
    backupData: { data: { tournaments: [{
      id: "saved-results-tournament",
      categoryResults: { kata: { first: "A", second: "B", club1: "CLB A", club2: "CLB B" } },
      categories: [{ id: "kata", name: "Kata cá nhân Nam", type: "kata", gender: "male", athletes: [] }],
    }] } },
    summary: {},
  });
  assert.deepEqual(data.statistics.medalTally.rows, [
    { club: "CLB A", gold: 1, silver: 0, bronze: 0, total: 1 },
    { club: "CLB B", gold: 0, silver: 1, bronze: 0, total: 1 },
  ]);
});

test("public medal tally keeps registered clubs with zero medals", () => {
  const data = createPublicTournamentData({
    tournamentId: "zero-medal-club-tournament",
    tournamentName: "Giải kiểm thử",
    startDate: "2026-10-31",
    backupData: { data: { tournaments: [{
      id: "zero-medal-club-tournament",
      categories: [{ id: "kata", name: "Kata cá nhân Nam", athletes: [{ name: "A", club: "CLB Có huy chương" }, { name: "B", club: "CLB Chưa có huy chương" }] }],
      categoryResults: { kata: { first: "A", club1: "CLB Có huy chương" } },
    }] } },
    summary: {},
  });
  assert.deepEqual(data.statistics.medalTally.rows, [
    { club: "CLB Có huy chương", gold: 1, silver: 0, bronze: 0, total: 1 },
    { club: "CLB Chưa có huy chương", gold: 0, silver: 0, bronze: 0, total: 0 },
  ]);
});

test("confirmed category medals move matches from schedule to results", () => {
  const data = buildPublicData(
    { date: "2026-10-30", time: "15:00", mat: 1 },
    {},
    { medalists: [{ categoryName: "Kata cá nhân Nam Dưới 14 tuổi", confirmedAt: "2026-10-30T16:00:00Z" }] }
  );
  assert.equal(data.schedule.length, 0);
  assert.equal(data.results.length, 1);
  assert.equal(data.results[0].state, "Đã kết thúc");
});

test("confirmed team medals are published on every team member profile", () => {
  const categoryName = "Kata đồng đội Nam 15 tuổi trở lên";
  const members = [
    { id: "athlete-1", name: "Bùi Duy Mạnh", club: "Xã Lạc Sơn" },
    { id: "athlete-2", name: "Bùi Nguyễn Hoàng Vũ", club: "Xã Lạc Sơn" },
    { id: "athlete-3", name: "Bùi Phát Tài", club: "Xã Lạc Sơn" },
  ];
  const data = createPublicTournamentData({
    tournamentId: "team-tournament",
    tournamentName: "Giải kiểm thử đội",
    startDate: "2026-10-31",
    backupData: {
      data: {
        tournaments: [{
          id: "team-tournament",
          categories: [{
            id: "team-kata",
            name: categoryName,
            type: "kata",
            athletes: members,
            bracket: { matches: [{ athlete1: { isTeam: true, name: "Xã Lạc Sơn - Đội 1", club: "Xã Lạc Sơn", members } }] },
          }],
        }],
      },
    },
    summary: {
      medalists: [{
        categoryId: "team-kata",
        categoryName,
        confirmedAt: "2026-10-31T12:00:00Z",
        gold: "Xã Lạc Sơn - Đội 1",
        goldClub: "Xã Lạc Sơn",
      }],
    },
  });
  assert.equal(data.athletes.filter((athlete) => athlete.publicResult === "Huy chương vàng").length, 3);
  assert.equal(data.ranking.length, 3);
});

test("team medals use saved team codes when a bracket snapshot is unavailable", () => {
  const categoryName = "Kata đồng đội Nam 15 tuổi trở lên";
  const members = [
    { id: "athlete-1", name: "Bùi Duy Mạnh", club: "Xã Lạc Sơn", teamCode: "1" },
    { id: "athlete-2", name: "Bùi Nguyễn Hoàng Vũ", club: "Xã Lạc Sơn", teamCode: "1" },
    { id: "athlete-3", name: "Bùi Phát Tài", club: "Xã Lạc Sơn", teamCode: "1" },
  ];
  const data = createPublicTournamentData({
    tournamentId: "coded-team-tournament",
    tournamentName: "Giải kiểm thử đội có mã",
    startDate: "2026-10-31",
    backupData: { data: { tournaments: [{ id: "coded-team-tournament", categories: [{ id: "team-kata", name: categoryName, type: "kata", athletes: members }] }] } },
    summary: { medalists: [{ categoryId: "team-kata", categoryName, confirmedAt: "2026-10-31T12:00:00Z", silver: "Xã Lạc Sơn - Đội 1", silverClub: "Xã Lạc Sơn" }] },
  });
  assert.equal(data.athletes.filter((athlete) => athlete.publicResult === "Huy chương bạc").length, 3);
});

test("public athlete records keep one profile identity across categories in the same club and tournament", () => {
  const data = createPublicTournamentData({
    tournamentId: "lac-son-2026",
    tournamentName: "Giải vô địch CLB Karate tỉnh Phú Thọ 2026",
    startDate: "2026-10-31",
    backupData: { data: { tournaments: [{
      id: "lac-son-2026",
      categories: [
        { id: "kata-individual", name: "Kata cá nhân Nam 15 tuổi trở lên", athletes: [{ id: "registration-1", name: "Bùi Tuấn Cường", club: "Xã Lạc Sơn", birthYear: 2009, gender: "male" }] },
        { id: "kata-team", name: "Kata đồng đội Nam 15 tuổi trở lên", athletes: [{ id: "registration-2", name: "Bùi Tuấn Cường", club: "Lạc Sơn", birthYear: 2009, gender: "male" }] },
      ],
    }] } },
    summary: {},
  });

  assert.equal(data.athletes.length, 2);
  assert.equal(data.athletes[0].id, data.athletes[1].id);
  assert.equal(data.athletes[0].clubId, data.athletes[1].clubId);
  assert.equal(data.athletes[0].eventSlug, data.athletes[1].eventSlug);
});

test("public athlete profiles merge separate category registration IDs for the same person", () => {
  const data = createPublicTournamentData({
    tournamentId: "lac-son-2026-source-ids",
    tournamentName: "Giải kiểm thử",
    startDate: "2026-10-31",
    backupData: { data: { tournaments: [{
      id: "lac-son-2026-source-ids",
      categories: [
        { id: "kata-individual", name: "Kata cá nhân Nam Dưới 14 tuổi", athletes: [{ id: "entry-individual", athleteId: "source-individual", name: "Bùi Chính Hạo", club: "Xã Lạc Sơn", gender: "Nam" }] },
        { id: "kata-team", name: "Kata đồng đội Nam Dưới 14 tuổi", athletes: [{ id: "entry-team", athleteId: "source-team", name: "Bùi Chính Hạo", club: "Lạc Sơn" }] },
      ],
    }] } },
    summary: {},
  });

  assert.equal(data.athletes.length, 2);
  assert.equal(data.athletes[0].id, data.athletes[1].id);
});

test("public athlete profiles normalise Desktop gender and birth-date formats before grouping", () => {
  const data = createPublicTournamentData({
    tournamentId: "identity-format-tournament",
    tournamentName: "Giải kiểm thử",
    startDate: "2026-10-31",
    backupData: { data: { tournaments: [{
      id: "identity-format-tournament",
      categories: [
        { id: "individual", name: "Kumite cá nhân Nam", athletes: [{ id: "entry-1", athleteId: "individual-id", profileId: "profile-individual", name: "Lê Quang Khải", club: "Đại học Đông Á", gender: "male", birthDate: "2004-05-01" }] },
        { id: "team", name: "Kumite đồng đội Nam", athletes: [{ id: "entry-2", athleteId: "team-id", profileId: "profile-team", name: "Lê Quang Khải", club: "Đại học Đông Á", gender: "Nữ", birthYear: 2005 }] },
      ],
    }] } },
    summary: {},
  });
  assert.equal(data.athletes[0].id, data.athletes[1].id);
});

test("duplicate athlete rows in one category produce one public registration", () => {
  const data = createPublicTournamentData({
    tournamentId: "duplicate-registration",
    tournamentName: "Giải kiểm thử",
    startDate: "2026-10-31",
    backupData: { data: { tournaments: [{
      id: "duplicate-registration",
      categories: [{ id: "kata", name: "Kata cá nhân Nam", athletes: [
        { id: "row-1", name: "Nguyễn Văn A", club: "CLB A", gender: "male" },
        { id: "row-2", name: "Nguyễn Văn A", club: "CLB A", gender: "male" },
      ] }],
    }] } },
    summary: {},
  });
  assert.equal(data.athletes.length, 1);
  assert.equal(data.clubs[0].athleteCount, 1);
});

test("a durable K-SPORT profile ID keeps the same public athlete ID across tournaments", () => {
  const create = (tournamentId) => createPublicTournamentData({
    tournamentId,
    tournamentName: "Giải kiểm thử",
    startDate: "2026-10-31",
    backupData: { data: { tournaments: [{
      id: tournamentId,
      categories: [{ id: "kata", name: "Kata cá nhân", athletes: [{ id: `entry-${tournamentId}`, athleteId: `entry-${tournamentId}`, profileId: "f5a73914-27f7-4e47-a310-2ca067d22d1e", name: "Bùi Chính Hạo", club: "Xã Lạc Sơn" }] }],
    }] } },
    summary: {},
  });
  assert.equal(create("event-1").athletes[0].id, create("event-2").athletes[0].id);
});
