import { v4 as uuidv4 } from "uuid";

/**
 * Bracket Generation Engine - WKF Standard (Improved)
 *
 * Logic phân bố:
 * 1. Số bracket = 2^n (ví dụ 32 slot cho 20 VĐV)
 * 2. Số trận vòng 1 = bracketSize / 2 = 16 trận.
 * 3. Số BYE = 32 - 20 = 12.
 * 4. Số trận được BYE (chỉ có 1 VĐV) = 12.
 * 5. Số trận Full (2 VĐV đấu nhau) = 16 - 12 = 4.
 *
 * Nguyên tắc Seeding:
 * - Các trận chứa hạt giống cao (Seed 1, 2, 3...) được ưu tiên nhận BYE.
 * - Các trận còn lại (ít ưu tiên hơn) sẽ là các trận đấu (Full Matches).
 */

// ============ HELPER FUNCTIONS ============

function nextPowerOf2(n) {
  let power = 1;
  while (power < n) power *= 2;
  return power;
}

function shuffle(array) {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function getClubKey(athlete, fallbackIndex) {
  const club = athlete?.club?.trim();
  if (!club) return `__no_club_${fallbackIndex}`;

  return club
    .toLocaleLowerCase("vi")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

/**
 * Select and pair athletes for round one fairly without biasing BYEs
 * against larger clubs, while avoiding same-club Round 1 pairings when possible.
 */
function selectCombatPairs(candidates, pairCount) {
  if (pairCount <= 0 || candidates.length < 2) {
    return { pairs: [], unusedAthletes: shuffle(candidates) };
  }

  const totalCombatNeeded = pairCount * 2;
  const shuffled = shuffle(candidates);
  const combatPool = shuffled.slice(0, totalCombatNeeded);
  const unusedAthletes = shuffled.slice(totalCombatNeeded);

  const countByClub = (list) => {
    const counts = new Map();
    list.forEach((athlete, idx) => {
      const key = getClubKey(athlete, idx);
      counts.set(key, (counts.get(key) || 0) + 1);
    });
    return counts;
  };

  if (unusedAthletes.length > 0) {
    const combatCounts = countByClub(combatPool);
    for (let i = 0; i < combatPool.length; i++) {
      const key = getClubKey(combatPool[i], i);
      if ((combatCounts.get(key) || 0) > pairCount) {
        const swapIdx = unusedAthletes.findIndex(
          (u, uIdx) => (combatCounts.get(getClubKey(u, uIdx + 10000)) || 0) < pairCount
        );
        if (swapIdx !== -1) {
          const incoming = unusedAthletes[swapIdx];
          const inKey = getClubKey(incoming, swapIdx + 10000);
          unusedAthletes[swapIdx] = combatPool[i];
          combatPool[i] = incoming;
          combatCounts.set(key, combatCounts.get(key) - 1);
          combatCounts.set(inKey, (combatCounts.get(inKey) || 0) + 1);
        }
      }
    }
  }

  const clubGroups = new Map();
  combatPool.forEach((athlete, index) => {
    const key = getClubKey(athlete, index);
    if (!clubGroups.has(key)) clubGroups.set(key, []);
    clubGroups.get(key).push(athlete);
  });

  const groups = shuffle([...clubGroups.values()]).map((group) => shuffle(group));
  const pairs = [];

  while (pairs.length < pairCount) {
    const activeGroups = groups
      .filter((group) => group.length > 0)
      .sort((a, b) => b.length - a.length);

    if (activeGroups.length === 0) break;

    if (activeGroups.length >= 2) {
      pairs.push([activeGroups[0].pop(), activeGroups[1].pop()]);
    } else {
      pairs.push([activeGroups[0].pop(), activeGroups[0].pop()]);
    }
  }

  return {
    pairs,
    unusedAthletes: shuffle(unusedAthletes),
  };
}

/**
 * Compute the earliest round (2..numRounds) in which two Round 1 match indices can meet.
 */
function getMeetingRound(matchA, matchB, numRounds) {
  let a = matchA;
  let b = matchB;
  for (let round = 2; round <= numRounds; round++) {
    a = Math.floor(a / 2);
    b = Math.floor(b / 2);
    if (a === b) return round;
  }
  return numRounds;
}

/**
 * Score how undesirable placing `clubKeys` at `candidateMatchIdx` is,
 * heavily penalizing same-half / same-quarter placements with already-placed same-club athletes.
 */
function getBranchConflictScore(assignedClubsByMatch, candidateMatchIdx, clubKeys, numRounds) {
  let score = 0;
  for (const [otherMatchIdx, otherClubs] of assignedClubsByMatch.entries()) {
    let sharedCount = 0;
    for (const k of clubKeys) {
      if (otherClubs.includes(k)) sharedCount++;
    }
    if (sharedCount === 0) continue;

    const meetRound = getMeetingRound(candidateMatchIdx, otherMatchIdx, numRounds);
    const penalty = Math.pow(4, numRounds - meetRound);
    score += sharedCount * penalty;
  }
  return score;
}

function pickBestMatchForClubs(availableMatchIndices, assignedClubsByMatch, clubKeys, numRounds) {
  let bestIdx = availableMatchIndices[0];
  let bestScore = Infinity;

  for (const matchIdx of availableMatchIndices) {
    const score = getBranchConflictScore(assignedClubsByMatch, matchIdx, clubKeys, numRounds);
    if (score < bestScore) {
      bestScore = score;
      bestIdx = matchIdx;
      if (score === 0) break;
    }
  }
  return bestIdx;
}

/**
 * Return match indices in seed-priority order.
 */
function getMatchPriorityOrder(numMatches) {
  // Mảng thứ tự match index dựa trên seeding chuẩn
  // Seed 1 -> Match 0
  // Seed 2 -> Match N-1
  // Seed 3 -> Match N/2
  // Seed 4 -> Match N/2 - 1
  // ...
  // Ta có thể đệ quy để lấy thứ tự này

  if (numMatches === 1) return [0];

  // Pattern đệ quy seeding:
  // [0, 1] -> [0, 3, 2, 1] (positions)
  // Nhưng ở đây ta cần Match Indices.
  // Match Indices cho bracket size 32 (16 matches) tương ứng với Seed Positions của bracket size 16.

  const seedOrder = getWKFSeedOrder(numMatches); // Trả về thứ tự match indices
  return seedOrder;
}

/**
 * Trả về danh sách Match Indices theo thứ tự Seeding (0 đến numMatches-1)
 */
function getWKFSeedOrder(n) {
  let rounds = Math.log2(n);
  let seeds = [0, 1];

  for (let i = 1; i < rounds; i++) {
    const nextSeeds = [];
    const sum = Math.pow(2, i + 1) - 1;
    for (let j = 0; j < seeds.length; j++) {
      nextSeeds.push(seeds[j]);
      nextSeeds.push(sum - seeds[j]);
    }
    seeds = nextSeeds;
  }

  // seeds lúc này là thứ tự hạt giống (1, 2, 3, 4...) mapping vào vị trí
  // Nhưng ta cần ngược lại: Vị trí nào ứng với hạt giống tốt nhất.
  // Mảng `seeds` hiện tại: index 0 là Seed 1 (val 0), index 1 là Seed 2 (val 15)...
  // Nghĩa là: Seed 1 ở Match seeds[0]. Seed 2 ở Match seeds[1].

  return seeds;
}

// ============ MAIN FUNCTION ============

export function generateBracket(athletes, options = {}) {
  const { format = "single_elimination" } = options;

  if (athletes.length < 2) {
    throw new Error("Cần ít nhất 2 VĐV");
  }

  const bracketSize = nextPowerOf2(athletes.length);
  const numRounds = Math.log2(bracketSize);
  const numMatches = bracketSize / 2;

  // 1. Phân loại số trận
  // Số BYE = bracketSize - athletes.length
  // 20 VĐV, 32 Slots -> 12 BYE.
  // Số trận có 1 VĐV (Bye Match) = 12.
  // Số trận có 2 VĐV (Full Match) = 16 - 12 = 4.
  const numByes = bracketSize - athletes.length;
  const numByeMatches = numByes;

  // 2. Xác định trận nào là Bye Match, trận nào là Full Match
  // Dùng thứ tự ưu tiên seeding: Các trận ưu tiên cao nhất được nhận Bye trước (giữ sức cho hạt giống).
  // Các trận ưu tiên thấp nhất (cuối bảng priority) sẽ phải đấu (Full Match).
  const matchPriority = getMatchPriorityOrder(numMatches);

  const byeMatchIndices = new Set(matchPriority.slice(0, numByeMatches));
  // Các trận còn lại là Full Matches (đấu loại)

  // 3. Sắp xếp VĐV
  // Seeded top đầu -> Unseeded
  const seeded = athletes
      .filter((a) => a.seed && a.seed > 0)
      .sort((a, b) => a.seed - b.seed),
    unseeded = shuffle(athletes.filter((a) => !a.seed || a.seed <= 0));

  const slots = new Array(bracketSize).fill(null);

  const protectedByeAthletes = seeded.slice(
    0,
    Math.min(seeded.length, numByeMatches),
  );
  const combatCandidates = [
    ...seeded.slice(numByeMatches),
    ...unseeded,
  ];
  const {
    pairs: combatPairs,
    unusedAthletes,
  } = selectCombatPairs(combatCandidates, numMatches - numByeMatches);
  const byeAthletes = [...protectedByeAthletes, ...unusedAthletes];

  const availableByeMatches = matchPriority.filter((idx) => byeMatchIndices.has(idx));
  const availableCombatMatches = matchPriority.filter((idx) => !byeMatchIndices.has(idx));
  const assignedClubsByMatch = new Map();

  // Place protected seeded BYEs in top seed order, then place unseeded BYEs splitting same-club branches.
  const protectedCount = protectedByeAthletes.length;
  byeAthletes.forEach((athlete, idx) => {
    if (availableByeMatches.length === 0) return;
    const clubKeys = [getClubKey(athlete, idx)];
    const chosenMatchIdx =
      idx < protectedCount
        ? availableByeMatches[0]
        : pickBestMatchForClubs(availableByeMatches, assignedClubsByMatch, clubKeys, numRounds);

    const removeAt = availableByeMatches.indexOf(chosenMatchIdx);
    if (removeAt !== -1) availableByeMatches.splice(removeAt, 1);

    slots[chosenMatchIdx * 2] = athlete;
    assignedClubsByMatch.set(chosenMatchIdx, clubKeys);
  });

  // Place Round 1 combat pairs so same-club athletes are separated into opposite branches.
  const clubFreq = new Map();
  athletes.forEach((a, idx) => {
    const k = getClubKey(a, idx);
    clubFreq.set(k, (clubFreq.get(k) || 0) + 1);
  });
  const sortedCombatPairs = [...combatPairs].sort((p1, p2) => {
    const max1 = Math.max(clubFreq.get(getClubKey(p1[0], 1)) || 1, clubFreq.get(getClubKey(p1[1], 2)) || 1);
    const max2 = Math.max(clubFreq.get(getClubKey(p2[0], 3)) || 1, clubFreq.get(getClubKey(p2[1], 4)) || 1);
    return max2 - max1;
  });

  sortedCombatPairs.forEach((pair, idx) => {
    if (availableCombatMatches.length === 0) return;
    const clubKeys = [
      getClubKey(pair[0], idx * 2 + 100),
      getClubKey(pair[1], idx * 2 + 101),
    ];
    const chosenMatchIdx = pickBestMatchForClubs(
      availableCombatMatches,
      assignedClubsByMatch,
      clubKeys,
      numRounds
    );
    const removeAt = availableCombatMatches.indexOf(chosenMatchIdx);
    if (removeAt !== -1) availableCombatMatches.splice(removeAt, 1);

    slots[chosenMatchIdx * 2] = pair[0];
    slots[chosenMatchIdx * 2 + 1] = pair[1];
    assignedClubsByMatch.set(chosenMatchIdx, clubKeys);
  });


  // TẠO MATCHES OBJECTS
  const matches = [];
  // No initial matchNumber assignment

  const round1Matches = [];
  for (let i = 0; i < bracketSize; i += 2) {
    const athlete1 = slots[i];
    const athlete2 = slots[i + 1];

    // Mark IS_BYE if one is missing
    const isBye =
      (athlete1 && !athlete2) ||
      (!athlete1 && athlete2) ||
      (!athlete1 && !athlete2);

    const match = {
      id: uuidv4(),
      matchNumber: null, // Will assign later
      matchCode: null,
      round: 1,
      position: Math.floor(i / 2),
      athlete1,
      athlete2,
      score1: null,
      score2: null,
      winner: null,
      isBye: isBye,
      nextMatchId: null,
    };
    round1Matches.push(match);
    matches.push(match);
  }

  // Next Rounds
  let prevRoundMatches = round1Matches;
  for (let r = 2; r <= numRounds; r++) {
    const roundMatches = [];
    for (let i = 0; i < prevRoundMatches.length; i += 2) {
      const p1 = prevRoundMatches[i];
      const p2 = prevRoundMatches[i + 1];
      const match = {
        id: uuidv4(),
        matchNumber: null, // Will assign later
        matchCode: null,
        round: r,
        position: Math.floor(i / 2),
        athlete1: null,
        athlete2: null,
        score1: null,
        score2: null,
        winner: null,
        isBye: false,
        nextMatchId: null,
      };
      p1.nextMatchId = match.id;
      p2.nextMatchId = match.id;
      roundMatches.push(match);
      matches.push(match);
    }
    prevRoundMatches = roundMatches;
  }

  // --- POST-PROCESSING: NUMBERING & CODES ---
  // Sort by Round ASC, then Position ASC
  matches.sort((a, b) => {
    if (a.round !== b.round) return a.round - b.round;
    return a.position - b.position;
  });

  let counter = 1;
  for (const match of matches) {
    // Only number real matches (skip round 1 Byes)
    // Future round matches are always considered 'real' potential fights initially
    if (!match.isBye) {
      match.matchNumber = counter++;
      // Mã trận: M + số thứ tự (ví dụ M1, M2...)
      match.matchCode = `M${match.matchNumber}`;
    }
  }

  // AUTO-ADVANCE: Xử lý BYE matches - VĐV có BYE tự động vào vòng tiếp theo
  for (const match of matches) {
    if (match.isBye && match.round === 1) {
      // Xác định VĐV được BYE
      const byeWinner = match.athlete1 || match.athlete2;

      if (byeWinner) {
        // Đánh dấu winner
        match.winner = byeWinner;

        // Đẩy vào trận vòng tiếp theo
        if (match.nextMatchId) {
          const nextMatch = matches.find((m) => m.id === match.nextMatchId);
          if (nextMatch) {
            // Xác định vị trí (athlete1 hoặc athlete2) dựa trên position
            const feedingMatches = matches
              .filter((m) => m.nextMatchId === nextMatch.id)
              .sort((a, b) => a.position - b.position);

            const isFirstFeeder = feedingMatches[0]?.id === match.id;

            if (isFirstFeeder) {
              nextMatch.athlete1 = byeWinner;
            } else {
              nextMatch.athlete2 = byeWinner;
            }
          }
        }
      }
    }
  }

  return {
    id: uuidv4(),
    size: bracketSize,
    numRounds,
    format,
    matches,
    seedAssignments: Object.fromEntries(
      slots.map((athlete, index) => [index + 1, athlete?.id || null]),
    ),
    roundNames: getRoundNames(numRounds),
    createdAt: new Date().toISOString(),
  };
}

export function getSeedAssignments(bracket) {
  const assignments = bracket?.seedAssignments
    ? { ...bracket.seedAssignments }
    : {};

  if (!bracket?.seedAssignments) {
    bracket?.matches
      ?.filter((match) => match.round === 1)
      .sort((a, b) => a.position - b.position)
      .forEach((match) => {
        assignments[match.position * 2 + 1] = match.athlete1?.id || null;
        assignments[match.position * 2 + 2] = match.athlete2?.id || null;
      });
  }

  if (validateSeedAssignments(assignments)) return assignments;

  // Recover brackets corrupted by the legacy match-level swap. In that bug,
  // one Round 1 athlete was duplicated while the displaced athlete still
  // existed in a derived round (typically through an old BYE propagation).
  const participantIds = [];
  const knownIds = new Set();
  bracket?.matches?.forEach((match) => {
    [match.athlete1, match.athlete2, match.winner].forEach((athlete) => {
      if (athlete?.id && !knownIds.has(athlete.id)) {
        knownIds.add(athlete.id);
        participantIds.push(athlete.id);
      }
    });
  });

  const usedIds = new Set();
  const duplicateSeeds = [];
  Object.keys(assignments)
    .sort((a, b) => Number(a) - Number(b))
    .forEach((seed) => {
      const athleteId = assignments[seed];
      if (!athleteId) return;
      if (usedIds.has(athleteId)) duplicateSeeds.push(seed);
      else usedIds.add(athleteId);
    });

  const missingIds = participantIds.filter((id) => !usedIds.has(id));
  if (duplicateSeeds.length === missingIds.length) {
    duplicateSeeds.forEach((seed, index) => {
      assignments[seed] = missingIds[index];
    });
  }

  if (!validateSeedAssignments(assignments)) {
    console.error("DUPLICATE ATHLETE IN BRACKET");
  } else if (duplicateSeeds.length > 0) {
    console.warn("Recovered legacy duplicate seed assignments", {
      duplicateSeeds,
      restoredAthleteIds: missingIds,
    });
  }

  return assignments;
}
export function validateSeedAssignments(seedAssignments) {
  const ids = Object.values(seedAssignments).filter(Boolean);
  return ids.length === new Set(ids).size;
}

export function rebuildBracketFromSeeds(bracket, seedAssignments) {
  if (!validateSeedAssignments(seedAssignments)) {
    console.error("DUPLICATE ATHLETE IN BRACKET");
    throw new Error("Một VĐV không thể xuất hiện ở nhiều seed");
  }
  const participantsById = new Map();
  bracket.matches.forEach((match) => {
    [match.athlete1, match.athlete2, match.winner].forEach((athlete) => {
      if (athlete?.id) participantsById.set(athlete.id, athlete);
    });
  });
  const matches = bracket.matches.map((match) => ({ ...match })).sort((a, b) => a.round - b.round || a.position - b.position);
  const sameParticipants = (match, athlete1, athlete2) =>
    (match.athlete1?.id || null) === (athlete1?.id || null) &&
    (match.athlete2?.id || null) === (athlete2?.id || null);

  matches.forEach((match) => {
    let athlete1;
    let athlete2;
    if (match.round === 1) {
      athlete1 = participantsById.get(seedAssignments[match.position * 2 + 1]) || null;
      athlete2 = participantsById.get(seedAssignments[match.position * 2 + 2]) || null;
    } else {
      const feeders = matches.filter((candidate) => candidate.nextMatchId === match.id).sort((a, b) => a.position - b.position);
      athlete1 = feeders[0]?.winner || null;
      athlete2 = feeders[1]?.winner || null;
    }
    const keepResult = sameParticipants(match, athlete1, athlete2);
    match.athlete1 = athlete1;
    match.athlete2 = athlete2;
    match.isBye =
      match.round === 1 &&
      ((!!athlete1 && !athlete2) || (!athlete1 && !!athlete2));
    if (!keepResult) {
      match.score1 = null;
      match.score2 = null;
      match.winner = null;
      match.winMethod = null;
      match.hantei = null;
      match.disqualification = null;
    }
    if (match.isBye) match.winner = athlete1 || athlete2;
    else if (!athlete1 || !athlete2) match.winner = null;
    else if (match.winner?.id !== athlete1.id && match.winner?.id !== athlete2.id) match.winner = null;
  });
  return { ...bracket, seedAssignments: { ...seedAssignments }, matches };
}

export function swapBracketSeeds(bracket, sourceSeed, targetSeed) {
  const seedAssignments = getSeedAssignments(bracket);
  [seedAssignments[sourceSeed], seedAssignments[targetSeed]] = [seedAssignments[targetSeed], seedAssignments[sourceSeed]];
  return rebuildBracketFromSeeds(bracket, seedAssignments);
}

function getRoundNames(n) {
  const names = [];
  for (let i = 1; i <= n; i++) {
    const rem = n - i;
    if (rem === 0) names.push("Chung kết");
    else if (rem === 1) names.push("Bán kết");
    else if (rem === 2) names.push("Tứ kết");
    else names.push(`Vòng ${i}`);
  }
  return names;
}

export function updateMatchResult(
  bracket,
  matchId,
  score1,
  score2,
  winnerId,
  resultMeta = null
) {
  const match = bracket.matches.find((m) => m.id === matchId);
  if (!match) return bracket;

  match.score1 = score1;
  match.score2 = score2;
  if (resultMeta) {
    match.winMethod = resultMeta.winMethod || null;
    match.hantei = resultMeta.hantei || null;
  }


  if (winnerId) {
    match.winner =
      match.athlete1?.id === winnerId ? match.athlete1 : match.athlete2;
  } else if (score1 !== null && score2 !== null) {
    match.winner =
      parseInt(score1) > parseInt(score2) ? match.athlete1 : match.athlete2;
  }

  // Advance
  if (match.winner && match.nextMatchId) {
    const next = bracket.matches.find((m) => m.id === match.nextMatchId);
    if (next) {
      const feeding = bracket.matches
        .filter((m) => m.nextMatchId === next.id)
        .sort((a, b) => a.position - b.position);
      const isFirst = feeding[0].id === match.id;
      if (isFirst) next.athlete1 = match.winner;
      else next.athlete2 = match.winner;
    }
  }

  return { ...bracket, matches: [...bracket.matches] };
}

export function swapAthletes(bracket, a1id, a2id) {
  // Simple swap in Round 1
  let m1, s1, m2, s2;
  for (const m of bracket.matches) {
    if (m.round !== 1) continue;
    if (m.athlete1?.id === a1id) {
      m1 = m;
      s1 = "athlete1";
    } else if (m.athlete2?.id === a1id) {
      m1 = m;
      s1 = "athlete2";
    }

    if (m.athlete1?.id === a2id) {
      m2 = m;
      s2 = "athlete1";
    } else if (m.athlete2?.id === a2id) {
      m2 = m;
      s2 = "athlete2";
    }
  }
  if (m1 && m2) {
    const tmp = m1[s1];
    m1[s1] = m2[s2];
    m2[s2] = tmp;

    // Re-check isBye
    [m1, m2].forEach((m) => {
      m.isBye = (!!m.athlete1 && !m.athlete2) || (!m.athlete1 && !!m.athlete2);
      // Reset winner if it was auto-set? (Though we are not auto-setting winner now)
      if (m.isBye && !m.winner) {
        // Keep as is
      }
    });
  }
  return { ...bracket, matches: [...bracket.matches] };
}

export function getMatchesByRound(bracket) {
  const byRound = {};
  bracket.matches.forEach((m) => {
    if (!byRound[m.round]) byRound[m.round] = [];
    byRound[m.round].push(m);
  });
  Object.keys(byRound).forEach((r) =>
    byRound[r].sort((a, b) => a.position - b.position)
  );
  return byRound;
}

/**
 * Loại VĐV (disqualify) - đánh dấu disqualified, đối thủ tự động thắng và advance
 * @param {Object} bracket
 * @param {string} matchId
 * @param {number} athleteSlot - 1 hoặc 2 (VĐV bị loại)
 * @param {string} reason - lý do loại (sức khỏe, vi phạm, ...)
 */
export function disqualifyAthlete(
  bracket,
  matchId,
  athleteSlot,
  reason = "Loại"
) {
  const match = bracket.matches.find((m) => m.id === matchId);
  if (!match) return bracket;

  const disqualifiedAthlete =
    athleteSlot === 1 ? match.athlete1 : match.athlete2;
  const opponent = athleteSlot === 1 ? match.athlete2 : match.athlete1;

  if (!disqualifiedAthlete) return bracket;

  // Đánh dấu VĐV bị loại
  disqualifiedAthlete.disqualified = true;
  disqualifiedAthlete.disqualifiedReason = reason;

  // Đối thủ tự động thắng (nếu có)
  if (opponent) {
    match.winner = opponent;
    match.score1 = null;
    match.score2 = null;
    match.disqualification = true;

    // Advance winner lên vòng tiếp theo
    if (match.nextMatchId) {
      const next = bracket.matches.find((m) => m.id === match.nextMatchId);
      if (next) {
        const feeding = bracket.matches
          .filter((m) => m.nextMatchId === next.id)
          .sort((a, b) => a.position - b.position);
        const isFirst = feeding[0]?.id === match.id;
        if (isFirst) next.athlete1 = opponent;
        else next.athlete2 = opponent;
      }
    }
  }

  return { ...bracket, matches: [...bracket.matches] };
}

/**
 * Reset trận đấu - xóa kết quả, reset disqualification, rút winner khỏi vòng sau
 */
export function resetMatch(bracket, matchId) {
  const match = bracket.matches.find((m) => m.id === matchId);
  if (!match) return bracket;

  // Lưu lại winner cũ để rút khỏi vòng sau
  const oldWinner = match.winner;

  // Reset trận
  match.winner = null;
  match.score1 = null;
  match.score2 = null;
  match.disqualification = false;

  // Reset disqualified flags
  if (match.athlete1?.disqualified) {
    match.athlete1 = {
      ...match.athlete1,
      disqualified: false,
      disqualifiedReason: null,
    };
  }
  if (match.athlete2?.disqualified) {
    match.athlete2 = {
      ...match.athlete2,
      disqualified: false,
      disqualifiedReason: null,
    };
  }

  // Rút winner cũ khỏi vòng tiếp theo (nếu đã advance)
  if (oldWinner && match.nextMatchId) {
    _clearAdvancedAthlete(bracket, match.nextMatchId, oldWinner.id, match.id);
  }

  return { ...bracket, matches: [...bracket.matches] };
}

/**
 * Đệ quy rút VĐV đã advance khỏi các vòng tiếp theo
 */
function _clearAdvancedAthlete(bracket, matchId, athleteId, sourceMatchId) {
  const match = bracket.matches.find((m) => m.id === matchId);
  if (!match) return;

  // Xác định VĐV này ở slot nào
  const feeding = bracket.matches
    .filter((m) => m.nextMatchId === matchId)
    .sort((a, b) => a.position - b.position);
  const isFirst = feeding[0]?.id === sourceMatchId;

  if (isFirst && match.athlete1?.id === athleteId) {
    // Nếu trận này đã có winner là VĐV bị rút → reset cả trận
    if (match.winner?.id === athleteId) {
      const nextId = match.nextMatchId;
      match.winner = null;
      match.score1 = null;
      match.score2 = null;
      if (nextId) _clearAdvancedAthlete(bracket, nextId, athleteId, matchId);
    }
    match.athlete1 = null;
  } else if (!isFirst && match.athlete2?.id === athleteId) {
    if (match.winner?.id === athleteId) {
      const nextId = match.nextMatchId;
      match.winner = null;
      match.score1 = null;
      match.score2 = null;
      if (nextId) _clearAdvancedAthlete(bracket, nextId, athleteId, matchId);
    }
    match.athlete2 = null;
  }
}
