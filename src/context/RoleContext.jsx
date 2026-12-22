/* eslint-disable react-refresh/only-export-components */
import {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
} from "react";
import {
  dbGetSessionData,
  dbSetSessionData,
} from "../services/dbService";
import { isTeamCategory } from "../utils/teamDraw";
import { updateAuxiliaryMatchResult } from "../domain/bronzeIntegration.js";
import { selectCategoryMedalists } from "../domain/bronzeMedalSelection.js";

const RoleContext = createContext(null);

const getMatchSessionId = (data) => {
  const explicitId = data?.exportId || data?.exportSessionId || data?.matchSessionId;
  if (explicitId) return explicitId;

  // Legacy .kmatch files used tournamentId directly, so every export of the
  // same tournament shared one result cache. Include immutable export data to
  // isolate those files and deliberately avoid loading the old shared cache.
  const categoryKey = (data?.categories || [])
    .map((category) => category?.id || category?.name || 'unknown')
    .join('|');
  const seed = `${data?.tournamentId || 'unknown'}|${data?.createdAt || 'legacy'}|${categoryKey}`;
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `legacy_${data?.tournamentId || 'unknown'}_${(hash >>> 0).toString(36)}`;
};

const applySecretaryLineupsToCategory = (category, lineups = []) => {
  if (!category || !Array.isArray(lineups) || lineups.length === 0) return category;
  const findLineup = (participant) => {
    if (!participant?.isTeam) return null;
    return lineups.find((lineup) =>
      (lineup.teamId && String(lineup.teamId) === String(participant.id)) ||
      (lineup.teamName === participant.name && lineup.club === participant.club)
    );
  };
  const updateParticipant = (participant) => {
    const lineup = findLineup(participant);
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
  const bracket = category.bracket
    ? {
        ...category.bracket,
        matches: (category.bracket.matches || []).map(updateMatch),
        auxiliaryMatches: (category.bracket.auxiliaryMatches || []).map(updateMatch),
      }
    : category.bracket;
  return {
    ...category,
    bracket,
    matches: (category.matches || []).map(updateMatch),
  };
};

/**
 * Trạng thái thời gian nhập liệu
 * - 'before': Chưa đến thời gian nhập
 * - 'during': Đang trong thời gian nhập
 * - 'after': Đã hết thời gian nhập
 */
export const TIME_STATUS = {
  BEFORE: "before",
  DURING: "during",
  AFTER: "after",
};

/**
 * Vai trò người dùng
 */
export const ROLES = {
  ADMIN: "admin",
  COACH: "coach",
  SECRETARY: "secretary",
  DISPLAY: "display",
};

export const PERMISSIONS = {
  DISPLAY_VIEW_ALL_TATAMIS: "display:view-all-tatamis",
  DISPLAY_FULLSCREEN: "display:fullscreen",
};

/**
 * RoleProvider - Quản lý vai trò và dữ liệu giải từ file .krt/.kmatch
 */
export function RoleProvider({ children }) {
  const [role, setRole] = useState(null);
  const [tournamentData, setTournamentData] = useState(null);
  const [timeStatus, setTimeStatus] = useState(null);
  const [coachAthletes, setCoachAthletes] = useState([]);
  const [coachName, setCoachName] = useState("");
  const [clubName, setClubName] = useState("");
  const [teamLeaderName, setTeamLeaderName] = useState("");
  const [additionalCoaches, setAdditionalCoaches] = useState([]);

  // Secretary state
  const [matchData, setMatchData] = useState(null);
  const [matchResults, setMatchResults] = useState([]);
  const [matchResultsRevision, setMatchResultsRevision] = useState(0);
  const [scoringEnabled, setScoringEnabled] = useState(false);
  const [isRestored, setIsRestored] = useState(false);

  // Owner/System state - Removed

  /**
   * Kiểm tra thời gian hiện tại so với StartTime và EndTime
   */
  const checkTimeStatus = useCallback((startTime, endTime) => {
    const now = new Date();
    const start = new Date(startTime);
    const end = new Date(endTime);

    if (now < start) {
      return TIME_STATUS.BEFORE;
    } else if (now >= start && now <= end) {
      return TIME_STATUS.DURING;
    } else {
      return TIME_STATUS.AFTER;
    }
  }, []);

  /**
   * Load dữ liệu từ file .krt (Coach)
   */
  const loadKrtData = useCallback(
    async (data) => {
      setTournamentData(data);
      const status = checkTimeStatus(data.startTime, data.endTime);
      setTimeStatus(status);

      // Load danh sách VĐV từ SQLite nếu có
      const savedAthletes = await dbGetSessionData(data.tournamentId, 'coach_athletes');
      if (savedAthletes) {
        try { setCoachAthletes(JSON.parse(savedAthletes)); } catch { setCoachAthletes([]); }
      } else {
        setCoachAthletes([]);
      }

      const savedCoachName = await dbGetSessionData(data.tournamentId, 'coach_name');
      if (savedCoachName) setCoachName(savedCoachName);

      const savedClubName = await dbGetSessionData(data.tournamentId, 'club_name');
      if (savedClubName) setClubName(savedClubName);

      const savedTeamLeader = await dbGetSessionData(data.tournamentId, 'team_leader');
      if (savedTeamLeader) setTeamLeaderName(savedTeamLeader);

      const savedAdditionalCoaches = await dbGetSessionData(data.tournamentId, 'additional_coaches');
      if (savedAdditionalCoaches) {
        try { setAdditionalCoaches(JSON.parse(savedAdditionalCoaches)); } catch { setAdditionalCoaches([]); }
      }

      // Save as last active session
      dbSetSessionData('system', 'last_role', ROLES.COACH);
      dbSetSessionData('system', 'last_tournament_id', data.tournamentId);
      dbSetSessionData('system', `tournament_json_${data.tournamentId}`, JSON.stringify(data));
    },
    [checkTimeStatus]
  );

  /**
   * Load dữ liệu từ file .kmatch (Secretary)
   */
  const loadMatchData = useCallback(
    async (data) => {
      const matchSessionId = getMatchSessionId(data);
      setMatchData(data);
      setMatchResultsRevision(0);
      setScoringEnabled(data.scoringEnabled || false);

      // Load kết quả từ SQLite nếu có
      const savedResults = await dbGetSessionData(matchSessionId, 'match_results');
      if (savedResults) {
        try {
          const restoredResults = JSON.parse(savedResults).map((result) => {
            const { _confirmedInCurrentRun, ...restored } = result;
            return restored;
          });
          setMatchResults(restoredResults);
        } catch { setMatchResults([]); }
      } else {
        setMatchResults([]);
      }

      // Check scoring time
      if (data.startTime && data.endTime) {
        const status = checkTimeStatus(data.startTime, data.endTime);
        setTimeStatus(status);
      }

      // Save as last active session
      dbSetSessionData('system', 'last_role', ROLES.SECRETARY);
      dbSetSessionData('system', 'last_match_id', matchSessionId);
      dbSetSessionData('system', `match_json_${matchSessionId}`, JSON.stringify(data));
    },
    [checkTimeStatus]
  );

  // Note: setLicenseData/setSystemConfig were removed with Owner state - cleaned up

  /**
   * Owner actions removed
   */

  /**
   * Cập nhật trạng thái thời gian (gọi định kỳ)
   */
  const refreshTimeStatus = useCallback(() => {
    if (tournamentData) {
      const status = checkTimeStatus(
        tournamentData.startTime,
        tournamentData.endTime
      );
      setTimeStatus(status);
      return status;
    }
    if (matchData && matchData.startTime && matchData.endTime) {
      const status = checkTimeStatus(matchData.startTime, matchData.endTime);
      setTimeStatus(status);
      return status;
    }
    return null;
  }, [tournamentData, matchData, checkTimeStatus]);

  /**
   * Thêm VĐV mới (chỉ khi trong thời hạn)
   */
  const addAthlete = useCallback(
    async (athlete) => {
      if (timeStatus !== TIME_STATUS.DURING) {
        return {
          success: false,
          error: "Không thể thêm VĐV ngoài thời gian cho phép",
        };
      }

      const event = tournamentData?.events?.find((item) => item.id === athlete.eventId) || {
        name: athlete.eventName,
      };
      const newAthlete = {
        ...athlete,
        isTeam: isTeamCategory(event) ? Boolean(athlete.isTeam) : false,
        teamCode: isTeamCategory(event) ? String(athlete.teamCode || "").trim() : "",
        id: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
      };

      setCoachAthletes((prev) => {
        const updated = [...prev, newAthlete];
        dbSetSessionData(tournamentData.tournamentId, 'coach_athletes', JSON.stringify(updated));
        return updated;
      });

      return { success: true, athlete: newAthlete };
    },
    [timeStatus, tournamentData]
  );

  /**
   * Cập nhật VĐV (chỉ khi trong thời hạn)
   */
  const updateAthlete = useCallback(
    (id, updates) => {
      if (timeStatus !== TIME_STATUS.DURING) {
        return {
          success: false,
          error: "Không thể sửa VĐV ngoài thời gian cho phép",
        };
      }

      setCoachAthletes((prev) => {
        const updated = prev.map((a) => {
          if (a.id !== id) return a;
          const eventId = updates.eventId || a.eventId;
          const event = tournamentData?.events?.find((item) => item.id === eventId) || {
            name: updates.eventName || a.eventName,
          };
          return {
            ...a,
            ...updates,
            isTeam: isTeamCategory(event) ? Boolean(updates.isTeam ?? a.isTeam) : false,
            teamCode: isTeamCategory(event)
              ? String(updates.teamCode ?? a.teamCode ?? "").trim()
              : "",
            updatedAt: new Date().toISOString(),
          };
        });
        dbSetSessionData(tournamentData.tournamentId, 'coach_athletes', JSON.stringify(updated));
        return updated;
      });

      return { success: true };
    },
    [timeStatus, tournamentData]
  );

  /**
   * Xóa VĐV (chỉ khi trong thời hạn)
   */
  const deleteAthlete = useCallback(
    (id) => {
      if (timeStatus !== TIME_STATUS.DURING) {
        return {
          success: false,
          error: "Không thể xóa VĐV ngoài thời gian cho phép",
        };
      }

      setCoachAthletes((prev) => {
        const updated = prev.filter((a) => a.id !== id);
        dbSetSessionData(tournamentData.tournamentId, 'coach_athletes', JSON.stringify(updated));
        return updated;
      });

      return { success: true };
    },
    [timeStatus, tournamentData]
  );
 
  /**
   * Xóa tất cả VĐV (Coach)
   */
  const clearAthletes = useCallback(async () => {
    if (timeStatus !== TIME_STATUS.DURING) {
      return {
        success: false,
        error: "Không thể xóa VĐV ngoài thời gian cho phép",
      };
    }
 
    setCoachAthletes([]);
    if (tournamentData) {
      await dbSetSessionData(tournamentData.tournamentId, 'coach_athletes', JSON.stringify([]));
    }
    return { success: true };
  }, [timeStatus, tournamentData]);

  /**
   * Cập nhật tên HLV
   */
  const updateCoachName = useCallback(
    (name) => {
      setCoachName(name);
      if (tournamentData) {
        dbSetSessionData(tournamentData.tournamentId, 'coach_name', name);
      }
    },
    [tournamentData]
  );

  /**
   * Cập nhật tên CLB
   */
  const updateClubName = useCallback(
    (name) => {
      setClubName(name);
      if (tournamentData) {
        dbSetSessionData(tournamentData.tournamentId, 'club_name', name);
      }
    },
    [tournamentData]
  );

  /**
   * Cập nhật tên Trưởng đoàn
   */
  const updateTeamLeaderName = useCallback(
    (name) => {
      setTeamLeaderName(name);
      if (tournamentData) {
        dbSetSessionData(tournamentData.tournamentId, 'team_leader', name);
      }
    },
    [tournamentData]
  );

  /**
   * Cập nhật danh sách HLV phụ
   */
  const updateAdditionalCoaches = useCallback(
    (coaches) => {
      setAdditionalCoaches(coaches);
      if (tournamentData) {
        dbSetSessionData(
          tournamentData.tournamentId,
          'additional_coaches',
          JSON.stringify(coaches)
        );
      }
    },
    [tournamentData]
  );

  /**
   * Lấy dữ liệu để xuất file (Coach) - File xuất từ HLV gửi Admin có targetRole: "admin"
   */ const getExportData = useCallback(() => {
    return {
      tournamentId: tournamentData?.tournamentId,
      tournamentName: tournamentData?.tournamentName,
      isSchoolTournament: Boolean(tournamentData?.isSchoolTournament),
      coachName,
      clubName,
      teamLeaderName,
      additionalCoaches,
      exportTime: new Date().toISOString(),
      athletes: coachAthletes.map((athlete) => {
        const event = tournamentData?.events?.find((item) => item.id === athlete.eventId) || {
          name: athlete.eventName,
        };
        return isTeamCategory(event)
          ? athlete
          : { ...athlete, isTeam: false };
      }),
      // Khi HLV xuất file gửi Admin - app phải mở giao diện Admin
      targetRole: 'admin',
    };
  }, [tournamentData, coachName, clubName, teamLeaderName, additionalCoaches, coachAthletes]);

  // ============ SECRETARY FUNCTIONS ============

  const updateSecretaryTeamLineups = useCallback((categoryId, lineups) => {
    setMatchData((current) => {
      if (!current) return current;
      const confirmedLineups = lineups.map((lineup) => ({
        ...lineup,
        confirmedAt: lineup.confirmedAt || new Date().toISOString(),
        confirmedBy: lineup.confirmedBy || "Thư ký",
      }));
      const updated = {
        ...current,
        teamLineups: {
          ...(current.teamLineups || {}),
          [categoryId]: confirmedLineups,
        },
        categories: (current.categories || []).map((category) =>
          category.id === categoryId
            ? applySecretaryLineupsToCategory(category, confirmedLineups)
            : category
        ),
      };
      dbSetSessionData('system', `match_json_${getMatchSessionId(updated)}`, JSON.stringify(updated));
      return updated;
    });
    // Đội hình là một phần của kết quả huy chương. Tăng revision để LAN tự gửi
    // lại snapshot mới, kể cả khi thư ký sửa sau khi các trận đã hoàn tất.
    setMatchResultsRevision((revision) => revision + 1);
    return { success: true };
  }, []);

  /**
   * Cập nhật kết quả trận đấu (Secretary)
   */
  const updateMatchResult = useCallback(
    (matchId, result) => {
      if (!scoringEnabled) {
        return {
          success: false,
          error: "Chức năng bấm điểm chưa được Admin bật",
        };
      }

      const relayedFromLan = result?._lanRelayed === true;
      const { _lanRelayed, ...storedResult } = result || {};
      setMatchResults((prev) => {
        const existing = prev.findIndex((r) => r.matchId === matchId);
        let updated;
        if (existing >= 0) {
          updated = prev.map((r, i) =>
            i === existing
              ? { ...r, ...storedResult, _confirmedInCurrentRun: true, updatedAt: new Date().toISOString() }
              : r
          );
        } else {
          updated = [
            ...prev,
            { matchId, ...storedResult, _confirmedInCurrentRun: true, createdAt: new Date().toISOString() },
          ];
        }
        if (matchData) {
          dbSetSessionData(getMatchSessionId(matchData), 'match_results', JSON.stringify(updated));
        }
        return updated;
      });
      // Relay updates are already distributed by Admin. Do not re-send them
      // through LAN/Cloud and create a feedback loop.
      if (!relayedFromLan) setMatchResultsRevision((revision) => revision + 1);

      return { success: true };
    },
    [scoringEnabled, matchData]
  );
  /**
   * Xóa kết quả trận đấu (dùng cho reset match)
   */
  const removeMatchResult = useCallback(
    (matchId) => {
      setMatchResults((prev) => {
        const updated = prev.filter((r) => r.matchId !== matchId);
        if (matchData) {
          dbSetSessionData(getMatchSessionId(matchData), 'match_results', JSON.stringify(updated));
        }
        return updated;
      });
      setMatchResultsRevision((revision) => revision + 1);
      return { success: true };
    },
    [matchData]
  );

  /**
   * Lấy kết quả trận đấu
   */
  const getMatchResult = useCallback(
    (matchId) => {
      return matchResults.find((r) => r.matchId === matchId) || null;
    },
    [matchResults]
  );
  /**
   * Lấy dữ liệu để xuất file (Secretary)
   * Bao gồm thông tin huy chương theo hạng mục để admin import được
   */
  const getMatchExportData = useCallback(() => {
    // Tính toán huy chương từ bracket cho mỗi hạng mục
    const categoryMedals = [];

    if (matchData?.categories) {
      matchData.categories.forEach((cat) => {
        const bracket = cat.bracket;
        if (!bracket?.matches) return;

        // Deep clone bracket và apply kết quả từ thư ký
        let clonedBracket = JSON.parse(JSON.stringify(bracket));

        // Bước 1: Auto-advance BYE matches ở vòng 1 (nếu chưa có winner)
        clonedBracket.matches.forEach((match) => {
          if (match.isBye && match.round === 1 && !match.winner) {
            const byeWinner = match.athlete1 || match.athlete2;
            if (byeWinner) {
              match.winner = byeWinner;
              // Advance to next match
              if (match.nextMatchId) {
                const nextMatch = clonedBracket.matches.find(
                  (m) => m.id === match.nextMatchId
                );
                if (nextMatch) {
                  const feedingMatches = clonedBracket.matches
                    .filter((m) => m.nextMatchId === nextMatch.id)
                    .sort((a, b) => a.position - b.position);
                  const isFirst = feedingMatches[0]?.id === match.id;
                  if (isFirst) nextMatch.athlete1 = byeWinner;
                  else nextMatch.athlete2 = byeWinner;
                }
              }
            }
          }
        });

        // Apply kết quả từ thư ký (Sắp xếp theo vòng đấu để đảm bảo advancement đúng thứ tự)
        const sortedResults = [...matchResults].sort((a, b) => {
          const matchA = clonedBracket.matches.find(m => m.id === a.matchId);
          const matchB = clonedBracket.matches.find(m => m.id === b.matchId);
          return (matchA?.round || 0) - (matchB?.round || 0);
        });

        sortedResults.forEach((result) => {
          const auxiliaryMatch = (clonedBracket.auxiliaryMatches || []).find((m) => m.id === result.matchId);
          if (auxiliaryMatch) {
            let winnerId = result.winnerId;
            if (!winnerId && result.winner === "athlete1") winnerId = auxiliaryMatch.athlete1?.id;
            if (!winnerId && result.winner === "athlete2") winnerId = auxiliaryMatch.athlete2?.id;
            if (winnerId) {
              const updated = updateAuxiliaryMatchResult({ bracket: clonedBracket, matchId: result.matchId, winnerId, score1: result.score1, score2: result.score2 });
              if (updated.ok) clonedBracket = updated.bracketCopy;
            }
            return;
          }
          const match = clonedBracket.matches.find(
            (m) => m.id === result.matchId
          );
          if (!match) return;
          
          if (result.disqualification && result.disqualifiedSlot) {
            // Disqualification
            const opponent = result.disqualifiedSlot === 1 
              ? match.athlete2 
              : match.athlete1;
            if (opponent) {
              match.winner = opponent;
              match.disqualification = true;
              // Advance
              if (match.nextMatchId) {
                const next = clonedBracket.matches.find(
                  (m) => m.id === match.nextMatchId
                );
                if (next) {
                  const feeding = clonedBracket.matches
                    .filter((m) => m.nextMatchId === next.id)
                    .sort((a, b) => a.position - b.position);
                  const isFirst = feeding[0]?.id === match.id;
                  if (isFirst) next.athlete1 = opponent;
                  else next.athlete2 = opponent;
                }
              }
            }
          } else {
            // Normal result
            let winnerId = result.winnerId;
            if (!winnerId) {
              if (result.winner === "athlete1") winnerId = match.athlete1?.id;
              else if (result.winner === "athlete2") winnerId = match.athlete2?.id;
            }
            if (winnerId) {
              match.winner = match.athlete1?.id === winnerId 
                ? match.athlete1 
                : match.athlete2;
              match.score1 = result.score1;
              match.score2 = result.score2;
              // Advance
              if (match.winner && match.nextMatchId) {
                const next = clonedBracket.matches.find(
                  (m) => m.id === match.nextMatchId
                );
                if (next) {
                  const feeding = clonedBracket.matches
                    .filter((m) => m.nextMatchId === next.id)
                    .sort((a, b) => a.position - b.position);
                  const isFirst = feeding[0]?.id === match.id;
                  if (isFirst) next.athlete1 = match.winner;
                  else next.athlete2 = match.winner;
                }
              }
            }
          }
        });

        // Bước 3: Auto-advance trận chỉ có 1 VĐV ở vòng 2+
        // CHỈ auto-advance khi CẢ 2 trận feed (vòng trước) đã có kết quả
        // Nếu 1 trận feed chưa có winner → bracket chưa hoàn thành → KHÔNG advance
        const numRounds =
          bracket.numRounds ||
          Math.max(...clonedBracket.matches.map((m) => m.round || 0));
        
        for (let r = 2; r <= numRounds; r++) {
          clonedBracket.matches
            .filter((m) => m.round === r && !m.winner)
            .forEach((match) => {
              const hasOnly1 =
                (match.athlete1 && !match.athlete2) ||
                (!match.athlete1 && match.athlete2);
              if (hasOnly1) {
                // Kiểm tra cả 2 trận feed đã có kết quả chưa
                const feedingMatches = clonedBracket.matches.filter(
                  (m) => m.nextMatchId === match.id
                );
                const allFeedResolved = feedingMatches.length > 0 &&
                  feedingMatches.every(
                    (fm) => fm.winner || (!fm.athlete1 && !fm.athlete2)
                  );
                
                if (allFeedResolved) {
                  const autoWinner = match.athlete1 || match.athlete2;
                  match.winner = autoWinner;
                  if (match.nextMatchId) {
                    const next = clonedBracket.matches.find(
                      (m) => m.id === match.nextMatchId
                    );
                    if (next) {
                      const feeding = clonedBracket.matches
                        .filter((m) => m.nextMatchId === next.id)
                        .sort((a, b) => a.position - b.position);
                      const isFirst = feeding[0]?.id === match.id;
                      if (isFirst) next.athlete1 = autoWinner;
                      else next.athlete2 = autoWinner;
                    }
                  }
                }
              }
            });
        }

        // Bước 4: Tìm huy chương
        const finalMatch = clonedBracket.matches.find(
          (m) => m.round === numRounds
        );

        const getLoser = (match) => {
          if (!match?.winner) return null;
          if (match.athlete1?.id === match.winner.id) return match.athlete2;
          if (match.athlete2?.id === match.winner.id) return match.athlete1;
          return null;
        };

        let champion = finalMatch?.winner || null;
        let silverMedalist = getLoser(finalMatch);

        // Semi-final losers = bronze
        const semiFinalRound = numRounds - 1;
        const semiFinalMatches = clonedBracket.matches.filter(
          (m) => m.round === semiFinalRound && !m.isBye
        );
        const bronzeMedalists = semiFinalMatches
          .map((m) => getLoser(m))
          .filter((a) => a !== null);

        // Tìm thêm bronze từ tứ kết nếu bán kết có auto-advance
        if (bronzeMedalists.length < 2 && semiFinalRound > 1) {
          const quarterRound = semiFinalRound - 1;
          const quarterFinals = clonedBracket.matches.filter(
            (m) => m.round === quarterRound && !m.isBye && m.winner
          );
          // Tìm bán kết auto-advance (chỉ 1 VĐV)
          const autoAdvanceSemis = semiFinalMatches.filter(
            (m) => m.winner && (!m.athlete1 || !m.athlete2)
          );
          autoAdvanceSemis.forEach((semi) => {
            const advAthlete = semi.winner || semi.athlete1 || semi.athlete2;
            if (!advAthlete) return;
            const qMatch = quarterFinals.find(
              (m) => m.winner?.id === advAthlete.id
            );
            if (qMatch) {
              const qLoser = getLoser(qMatch);
              if (qLoser && !bronzeMedalists.some((b) => b.id === qLoser.id)) {
                bronzeMedalists.push(qLoser);
              }
            }
          });
          // Fallback: tất cả loser tứ kết
          if (bronzeMedalists.length < 2) {
            quarterFinals.forEach((qm) => {
              const qLoser = getLoser(qm);
              if (
                qLoser &&
                qLoser.id !== champion?.id &&
                qLoser.id !== silverMedalist?.id &&
                !bronzeMedalists.some((b) => b.id === qLoser.id)
              ) {
                bronzeMedalists.push(qLoser);
              }
            });
          }
        }

        const selected = selectCategoryMedalists({ category: { ...cat, bracket: clonedBracket }, bracket: clonedBracket });

        // Existing bracket winners are not proof that this secretary scored the match.
        // Publish medals only after all deciding matches have saved local results.
        const categoryMatches = [
          ...clonedBracket.matches,
          ...(clonedBracket.auxiliaryMatches || []),
        ];
        const categoryMatchIds = new Set(categoryMatches.map((match) => match.id));
        const savedResultIds = new Set(
          matchResults
            .filter((result) => result._confirmedInCurrentRun === true && categoryMatchIds.has(result.matchId) && (
              result.winnerId || result.winner || result.disqualification
            ))
            .map((result) => result.matchId)
        );
        const isRecordedDecision = (matchId) => {
          if (!matchId) return false;
          if (savedResultIds.has(matchId)) return true;
          return categoryMatches.find((item) => item.id === matchId)?.isBye === true;
        };
        const decidingMatchIds = selected.ok
          ? [selected.sources?.finalMatchId, ...(selected.sources?.bronzeMatchIds || [])]
              .filter(Boolean)
          : [];
        const hasOfficialDecisions =
          selected.ok &&
          decidingMatchIds.length > 0 &&
          decidingMatchIds.every(isRecordedDecision);

        if (hasOfficialDecisions) {
          champion = selected.medals.gold;
          silverMedalist = selected.medals.silver;
          bronzeMedalists.splice(0, bronzeMedalists.length,
            ...[selected.medals.bronze1, selected.medals.bronze2].filter(Boolean));
        } else {
          champion = null;
          silverMedalist = null;
          bronzeMedalists.splice(0, bronzeMedalists.length);
        }

        const toMedalEntry = (participant) => participant
          ? {
              name: participant.name,
              club: participant.club || "",
              teamId: participant.isTeam ? participant.id : null,
              members: participant.isTeam
                ? (participant.members || []).map((member) => ({ ...member }))
                : [],
              lineupConfirmedAt: participant.lineupConfirmedAt || null,
              lineupConfirmedBy: participant.lineupConfirmedBy || null,
            }
          : null;

        categoryMedals.push({
          categoryName: cat.name,
          categoryId: cat.id,
          type: cat.type === "kumite" ? "Kumite" : "Kata",
          gender:
            cat.gender === "male"
              ? "Nam"
              : cat.gender === "female"
              ? "Nữ"
              : "Hỗn hợp",
          gold: toMedalEntry(champion),
          silver: toMedalEntry(silverMedalist),
          bronze1: toMedalEntry(bronzeMedalists[0]),
          bronze2: toMedalEntry(bronzeMedalists[1]),
        });
      });
    }

    // Lưu lại clonedBrackets cho mỗi hạng mục để enrich results
    const processedBrackets = {};
    if (matchData?.categories) {
      matchData.categories.forEach((cat) => {
        const bracket = cat.bracket;
        if (!bracket?.matches) return;

        // Deep clone bracket và apply kết quả (giống logic tìm huy chương ở trên)
        let clonedBracket = JSON.parse(JSON.stringify(bracket));

        // Auto-advance BYE vòng 1
        clonedBracket.matches.forEach((match) => {
          if (match.isBye && match.round === 1 && !match.winner) {
            const byeWinner = match.athlete1 || match.athlete2;
            if (byeWinner) {
              match.winner = byeWinner;
              if (match.nextMatchId) {
                const nextMatch = clonedBracket.matches.find(
                  (m) => m.id === match.nextMatchId
                );
                if (nextMatch) {
                  const feedingMatches = clonedBracket.matches
                    .filter((m) => m.nextMatchId === nextMatch.id)
                    .sort((a, b) => a.position - b.position);
                  const isFirst = feedingMatches[0]?.id === match.id;
                  if (isFirst) nextMatch.athlete1 = byeWinner;
                  else nextMatch.athlete2 = byeWinner;
                }
              }
            }
          }
        });

        // Apply matchResults
        matchResults.forEach((result) => {
          const match = clonedBracket.matches.find(
            (m) => m.id === result.matchId
          );
          if (!match) return;
          let winnerId = result.winnerId;
          if (!winnerId) {
            if (result.winner === "athlete1") winnerId = match.athlete1?.id;
            else if (result.winner === "athlete2") winnerId = match.athlete2?.id;
          }
          if (winnerId) {
            match.winner = match.athlete1?.id === winnerId
              ? match.athlete1
              : match.athlete2;
            match.score1 = result.score1;
            match.score2 = result.score2;
            if (match.winner && match.nextMatchId) {
              const next = clonedBracket.matches.find(
                (m) => m.id === match.nextMatchId
              );
              if (next) {
                const feeding = clonedBracket.matches
                  .filter((m) => m.nextMatchId === next.id)
                  .sort((a, b) => a.position - b.position);
                const isFirst = feeding[0]?.id === match.id;
                if (isFirst) next.athlete1 = match.winner;
                else next.athlete2 = match.winner;
              }
            }
          }
        });

        // Auto-advance (chỉ khi cả 2 feed đã resolved)
        const numR = bracket.numRounds ||
          Math.max(...clonedBracket.matches.map((m) => m.round || 0));
        for (let r = 2; r <= numR; r++) {
          clonedBracket.matches
            .filter((m) => m.round === r && !m.winner)
            .forEach((match) => {
              const hasOnly1 =
                (match.athlete1 && !match.athlete2) ||
                (!match.athlete1 && match.athlete2);
              if (hasOnly1) {
                const feedingMatches = clonedBracket.matches.filter(
                  (m) => m.nextMatchId === match.id
                );
                const allFeedResolved = feedingMatches.length > 0 &&
                  feedingMatches.every(
                    (fm) => fm.winner || (!fm.athlete1 && !fm.athlete2)
                  );
                if (allFeedResolved) {
                  const autoWinner = match.athlete1 || match.athlete2;
                  match.winner = autoWinner;
                  if (match.nextMatchId) {
                    const next = clonedBracket.matches.find(
                      (m) => m.id === match.nextMatchId
                    );
                    if (next) {
                      const feeding = clonedBracket.matches
                        .filter((m) => m.nextMatchId === next.id)
                        .sort((a, b) => a.position - b.position);
                      const isFirst = feeding[0]?.id === match.id;
                      if (isFirst) next.athlete1 = autoWinner;
                      else next.athlete2 = autoWinner;
                    }
                  }
                }
              }
            });
        }

        // Lưu processed bracket theo category name
        processedBrackets[cat.name] = clonedBracket;
      });
    }

    // Enrich match results with category/athlete info
    // SỬ DỤNG processedBrackets (đã apply results + advance) thay vì bracket gốc
    const enrichedResults = matchResults.map((result) => {
      let categoryName = "";
      let roundName = "";
      let athlete1Name = "",
        athlete1Club = "";
      let athlete2Name = "",
        athlete2Club = "";
      let winnerName = "",
        winnerClub = "";

      if (matchData?.categories) {
        for (const cat of matchData.categories) {
          // Tìm trong processedBracket (có athletes đã advance)
          const processedBracket = processedBrackets[cat.name];
          const match = processedBracket?.matches?.find(
            (m) => m.id === result.matchId
          );
          if (match) {
            categoryName = cat.name;
            roundName =
              cat.bracket?.roundNames?.[match.round - 1] ||
              `Vòng ${match.round}`;
            athlete1Name = match.athlete1?.name || "";
            athlete1Club = match.athlete1?.club || "";
            athlete2Name = match.athlete2?.name || "";
            athlete2Club = match.athlete2?.club || "";

            if (
              result.winner === "athlete1" ||
              result.winnerId === match.athlete1?.id
            ) {
              winnerName = athlete1Name;
              winnerClub = athlete1Club;
            } else if (
              result.winner === "athlete2" ||
              result.winnerId === match.athlete2?.id
            ) {
              winnerName = athlete2Name;
              winnerClub = athlete2Club;
            }
            break;
          }
        }
      }

      return {
        ...result,
        categoryName,
        roundName,
        athlete1Name,
        athlete1Club,
        athlete2Name,
        athlete2Club,
        winnerName,
        winnerClub,
      };
    });

    return {
      exportId: matchData?.exportId,
      tournamentId: matchData?.tournamentId,
      tournamentName: matchData?.tournamentName,
      exportTime: new Date().toISOString(),
      results: enrichedResults,
      categoryMedals,
      teamLineups: matchData?.teamLineups || {},
    };
  }, [matchData, matchResults]);

  /**
   * Reset role và dữ liệu
   */ const resetRole = useCallback(() => {
    setRole(null);
    setTournamentData(null);
    setTimeStatus(null);
    setCoachAthletes([]);
    setCoachName("");
    setClubName("");
    setTeamLeaderName("");
    setAdditionalCoaches([]);
    setMatchData(null);
    setMatchResults([]);
    setMatchResultsRevision(0);
    setScoringEnabled(false);
    dbSetSessionData('system', 'last_role', null);
  }, []);

  // Effect to restore session
  useEffect(() => {
    const restore = async () => {
      const lastRole = await dbGetSessionData('system', 'last_role');
      if (!lastRole) {
        setIsRestored(true);
        return;
      }

      setRole(lastRole);
      
      if (lastRole === ROLES.COACH) {
        const lastTid = await dbGetSessionData('system', 'last_tournament_id');
        const lastTJson = await dbGetSessionData('system', `tournament_json_${lastTid}`);
        if (lastTJson) {
          try {
            await loadKrtData(JSON.parse(lastTJson));
          } catch (e) { console.error("Restore coach fail", e); }
        }
      } else if (lastRole === ROLES.SECRETARY) {
        const lastMid = await dbGetSessionData('system', 'last_match_id');
        const lastMJson = await dbGetSessionData('system', `match_json_${lastMid}`);
        if (lastMJson) {
          try {
            await loadMatchData(JSON.parse(lastMJson));
          } catch (e) { console.error("Restore secretary fail", e); }
        }
      }
      setIsRestored(true);
    };
    restore();
  }, [loadKrtData, loadMatchData]);

  /**
   * Kiểm tra xem có thể chỉnh sửa không (Coach)
   */
  const canEdit = role === ROLES.COACH && timeStatus === TIME_STATUS.DURING;

  /**
   * Kiểm tra xem có thể bấm điểm không (Secretary)
   */
  const canScore = role === ROLES.SECRETARY && scoringEnabled;

  const value = {
    // State
    role,
    tournamentData,
    timeStatus,
    coachAthletes,
    coachName,
    clubName,
    teamLeaderName,
    additionalCoaches,
    canEdit,

    // Secretary State
    matchData,
    matchResults,
    matchResultsRevision,
    scoringEnabled,
    isRestored,
    canScore,

    // Actions
    setRole,
    loadKrtData,
    loadMatchData,
    refreshTimeStatus,
    addAthlete,
    updateAthlete,
    deleteAthlete,
    updateCoachName,
    updateClubName,
    updateTeamLeaderName,
    updateAdditionalCoaches,
    clearAthletes,
    getExportData, // Secretary Actions
    updateMatchResult,
    updateSecretaryTeamLineups,
    removeMatchResult,
    getMatchResult,
    getMatchExportData,

    // Owner Actions - Removed

    resetRole,
  };

  return <RoleContext.Provider value={value}>{children}</RoleContext.Provider>;
}

/**
 * Hook để sử dụng RoleContext
 */
export function useRole() {
  const context = useContext(RoleContext);
  if (!context) {
    throw new Error("useRole must be used within a RoleProvider");
  }
  return context;
}

export default RoleContext;
