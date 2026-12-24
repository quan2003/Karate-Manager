import { useRef, useState, useMemo } from "react";
import { useParams, Link } from "react-router-dom";
import {
  useTournament,
  useTournamentDispatch,
  ACTIONS,
} from "../context/TournamentContext";
import Modal from "../components/common/Modal";
import ConfirmDialog from "../components/common/ConfirmDialog";
import AthleteForm from "../components/AthleteForm/AthleteForm";
import SearchableSelect from "../components/common/SearchableSelect";
import { useToast } from "../components/common/Toast";
import {
  fetchSubmissions,
  deleteSubmissions,
  removeAthletesFromClubSubmission,
} from "../services/supabaseService";
import {
  KSPORT_CLOUD_API_URL,
  getCloudAuthHeaders,
} from "../services/cloudSyncService";
import { collectOrphanClubsInTournament } from "../utils/clubNameNormalization";
import { isTeamCategory } from "../utils/teamDraw";
import {
  getCategoryDrawParticipantCount,
  getTournamentDrawMinimum,
} from "../utils/drawEligibility";
import { useOnboarding } from "../context/OnboardingContext";
import appIcon from "../assets/icon.png";
import * as XLSX from "xlsx";
import "./AthletesPage.css";

export default function AthletesPage() {
  const { id } = useParams();
  const { tournaments } = useTournament();
  const dispatch = useTournamentDispatch();
  const { toast } = useToast();
  const { activeHint, clearHint } = useOnboarding();

  const tournament = tournaments.find((t) => t.id === id);
  const isSchoolTournament = Boolean(tournament?.isSchoolTournament);

  const [searchQuery, setSearchQuery] = useState("");
  const [filterCategory, setFilterCategory] = useState("all");
  const [filterClub, setFilterClub] = useState("all");
  const [filterGender, setFilterGender] = useState("all");

  const [editingAthlete, setEditingAthlete] = useState(null);
  const [movingAthlete, setMovingAthlete] = useState(null);
  const [targetCategory, setTargetCategory] = useState("");
  const [confirmDialog, setConfirmDialog] = useState({
    open: false,
    title: "",
    message: "",
    onConfirm: null,
    type: "danger"
  });
  const [syncing, setSyncing] = useState(false);
  const [showCleanupMenu, setShowCleanupMenu] = useState(false);
  const [showCloudIdModal, setShowCloudIdModal] = useState(false);
  const [customCloudId, setCustomCloudId] = useState("");
  const [showWithdrawAthletesModal, setShowWithdrawAthletesModal] = useState(false);
  const [withdrawClubName, setWithdrawClubName] = useState("");
  const [showRenameClubModal, setShowRenameClubModal] = useState(false);
  const [renameClubSource, setRenameClubSource] = useState("");
  const [renameClubTarget, setRenameClubTarget] = useState("");
  const [selectedWithdrawAthleteIds, setSelectedWithdrawAthleteIds] = useState([]);
  const [withdrawingAthletes, setWithdrawingAthletes] = useState(false);
  const [photoPreview, setPhotoPreview] = useState({
    open: false,
    athleteId: "",
    athleteName: "",
    url: "",
    publicApproved: false,
  });
  const [loadingPhotoId, setLoadingPhotoId] = useState("");
  const [replacingPhoto, setReplacingPhoto] = useState(false);
  const [publishingPhoto, setPublishingPhoto] = useState(false);
  const [publishingAllPhotos, setPublishingAllPhotos] = useState(false);
  const photoFileInputRef = useRef(null);

  if (!tournament) {
    return (
      <div className="page">
        <div className="container">
          <h2>Không tìm thấy giải đấu</h2>
          <Link to="/admin" className="btn btn-primary">Về quản lý giải đấu</Link>
        </div>
      </div>
    );
  }

  const allAthletes = useMemo(() => {
    const list = [];
    tournament.categories.forEach((cat) => {
      (cat.athletes || []).forEach((a) => {
        list.push({
          ...a,
          categoryName: cat.name,
          categoryId: cat.id,
          categoryType: cat.type,
        });
      });
    });
    return list;
  }, [tournament]);

  const uniqueClubs = useMemo(() => {
    const clubs = new Set();
    allAthletes.forEach((a) => {
      if (a.club) clubs.add(a.club.trim());
    });
    return Array.from(clubs).sort();
  }, [allAthletes]);

  const orphanClubsInResults = collectOrphanClubsInTournament(tournament);

  const categoryMetaById = useMemo(() => {
    const minRequired = getTournamentDrawMinimum(tournament);
    const map = new Map();
    (tournament.categories || []).forEach((cat) => {
      const isTeam = isTeamCategory(cat);
      const count = getCategoryDrawParticipantCount(cat, tournament);
      const hasAthletes = (cat.athletes || []).length > 0;
      map.set(cat.id, {
        count,
        isTeam,
        unitLabel: isTeam ? "đội" : "VĐV",
        minRequired,
        hasAthletes,
        isInsufficient: count < minRequired,
      });
    });
    return map;
  }, [tournament]);

  const insufficientWithAthletesCount = useMemo(() => {
    let total = 0;
    categoryMetaById.forEach((meta) => {
      if (meta.hasAthletes && meta.isInsufficient) total += 1;
    });
    return total;
  }, [categoryMetaById]);

  const filteredAthletes = useMemo(() => {
    return allAthletes.filter((a) => {
      if (filterCategory === "insufficient") {
        if (!categoryMetaById.get(a.categoryId)?.isInsufficient) return false;
      } else if (filterCategory !== "all" && a.categoryId !== filterCategory) {
        return false;
      }
      if (filterClub !== "all" && (a.club || "").trim() !== filterClub) return false;
      if (filterGender !== "all" && a.gender !== filterGender) return false;
      if (searchQuery.trim() !== "") {
        const q = searchQuery.toLowerCase();
        if (
          !a.name.toLowerCase().includes(q) &&
          !(a.club || "").toLowerCase().includes(q) &&
          !(a.school || "").toLowerCase().includes(q) &&
          !(a.athleteClass || a.className || "").toLowerCase().includes(q)
        ) {
          return false;
        }
      }
      return true;
    });
  }, [allAthletes, filterCategory, filterClub, filterGender, searchQuery, categoryMetaById]);

  const handleEdit = (athlete) => {
    // AthleteForm expects standard athlete object without categoryName inside
    setEditingAthlete(athlete);
  };

  const handleSaveAthlete = (data) => {
    // If we're editing
    dispatch({
      type: ACTIONS.UPDATE_ATHLETE,
      payload: { ...data, id: editingAthlete.id },
    });
    toast.success("Cập nhật thành công!");
    setEditingAthlete(null);
  };

  const handleDeleteClick = (athleteId) => {
    setConfirmDialog({
      open: true,
      title: "Xóa VĐV",
      message: "Bạn có chắc chắn muốn xóa VĐV này khỏi danh sách?",
      type: "danger",
      onConfirm: () => {
        dispatch({ type: ACTIONS.DELETE_ATHLETE, payload: athleteId });
        setConfirmDialog(p => ({ ...p, open: false }));
        toast.success("Đã xóa VĐV.");
      }
    });
  };

  const handleClearAllLocal = () => {
    setConfirmDialog({
      open: true,
      title: "⚠️ XÓA TOÀN BỘ VĐV",
      message: "Cảnh báo: Hành động này sẽ xóa SẠCH danh sách vận động viên của giải đấu này trên máy của bạn. Bạn có chắc chắn không?",
      type: "danger",
      onConfirm: () => {
        dispatch({ type: ACTIONS.CLEAR_TOURNAMENT_ATHLETES, payload: tournament.id });
        setConfirmDialog(p => ({ ...p, open: false }));
        toast.success("Đã xóa toàn bộ VĐV địa phương.");
      }
    });
  };

  const handleClearCloudData = () => {
    setConfirmDialog({
      open: true,
      title: "☁️ XÓA DỮ LIỆU ĐÁM MÂY",
      message: "Hành động này sẽ xóa tất cả các bản đăng ký trực tuyến của giải đấu này trên Server. Sau khi xóa, các CLB phải nộp lại từ đầu. Tiếp tục?",
      type: "danger",
      onConfirm: async () => {
        const result = await deleteSubmissions(tournament.id);
        if (result.success) {
          toast.success("Đã xóa dữ liệu trên đám mây.");
        } else {
          toast.error("Lỗi: " + result.message);
        }
        setConfirmDialog(p => ({ ...p, open: false }));
      }
    });
  };

  const handleViewPhoto = async (athlete) => {
    const athleteId = String(athlete.athleteId || "").trim();
    if (!athleteId) {
      toast.info("VĐV này chưa có mã ảnh thẻ để xem.");
      return;
    }

    setLoadingPhotoId(athleteId);
    try {
      const response = await fetch(
        `${KSPORT_CLOUD_API_URL}/api/media/athletes/${encodeURIComponent(athleteId)}/view-url`,
        { headers: await getCloudAuthHeaders() },
      );
      const data = await response.json().catch(() => ({}));
      if (response.status === 404) {
        setPhotoPreview({ open: true, athleteId, athleteName: athlete.name, url: "", publicApproved: false });
        return;
      }
      if (!response.ok || !data?.viewUrl) {
        throw new Error(data?.message || "Không tìm thấy ảnh thẻ");
      }
      setPhotoPreview({
        open: true,
        athleteId,
        athleteName: athlete.name,
        url: data.viewUrl,
        publicApproved: data.publicApproved === true,
      });
    } catch (error) {
      toast.info(error.message || "Chưa có ảnh thẻ để xem.");
    } finally {
      setLoadingPhotoId("");
    }
  };

  const handleReplacePhoto = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !photoPreview.athleteId) return;

    if (!new Set(["image/jpeg", "image/png", "image/webp"]).has(file.type)) {
      toast.error("Ảnh thẻ phải là JPG, PNG hoặc WebP.");
      return;
    }
    if (file.size < 1 || file.size > 5 * 1024 * 1024) {
      toast.error("Ảnh thẻ không được vượt quá 5 MB.");
      return;
    }

    setReplacingPhoto(true);
    try {
      const authHeaders = await getCloudAuthHeaders();
      const path = `/api/media/athletes/${encodeURIComponent(photoPreview.athleteId)}`;
      const uploadRequest = await fetch(`${KSPORT_CLOUD_API_URL}${path}/upload-url`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ contentType: file.type, sizeBytes: file.size }),
      });
      const uploadData = await uploadRequest.json().catch(() => ({}));
      if (!uploadRequest.ok || !uploadData?.uploadUrl || !uploadData?.objectKey) {
        throw new Error(uploadData?.message || "Không thể chuẩn bị thay ảnh thẻ");
      }

      const put = await fetch(uploadData.uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": file.type },
        body: file,
      });
      if (!put.ok) throw new Error("Không thể tải ảnh thẻ mới lên kho lưu trữ");

      const complete = await fetch(`${KSPORT_CLOUD_API_URL}${path}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({
          objectKey: uploadData.objectKey,
          contentType: file.type,
          sizeBytes: file.size,
        }),
      });
      const completed = await complete.json().catch(() => ({}));
      if (!complete.ok) throw new Error(completed?.message || "Không thể lưu ảnh thẻ mới");

      setPhotoPreview((current) => ({
        ...current,
        url: URL.createObjectURL(file),
        publicApproved: false,
      }));
      toast.success("Đã thay ảnh thẻ. Ảnh vẫn ở chế độ riêng tư chờ duyệt.");
    } catch (error) {
      toast.error(error.message || "Không thể thay ảnh thẻ.");
    } finally {
      setReplacingPhoto(false);
    }
  };

  const publishPhoto = async () => {
    if (!photoPreview.athleteId) return;
    setPublishingPhoto(true);
    try {
      const response = await fetch(
        `${KSPORT_CLOUD_API_URL}/api/media/athletes/${encodeURIComponent(photoPreview.athleteId)}/publication`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(await getCloudAuthHeaders()) },
          body: JSON.stringify({ isPublic: true }),
        },
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data?.message || "Không thể công khai ảnh thẻ");
      setPhotoPreview((current) => ({ ...current, publicApproved: true }));
      toast.success("Đã duyệt và công khai ảnh thẻ.");
    } catch (error) {
      toast.error(error.message || "Không thể công khai ảnh thẻ.");
    } finally {
      setPublishingPhoto(false);
    }
  };

  const handlePublishPhoto = () => {
    setConfirmDialog({
      open: true,
      title: "Công khai ảnh thẻ",
      message: "Ảnh sẽ được đánh dấu đã duyệt và có thể hiển thị trên các kênh công khai của giải. Bạn có muốn tiếp tục?",
      type: "warning",
      onConfirm: async () => {
        setConfirmDialog((current) => ({ ...current, open: false }));
        await publishPhoto();
      },
    });
  };

  const publishAllPhotos = async () => {
    setPublishingAllPhotos(true);
    try {
      const response = await fetch(
        `${KSPORT_CLOUD_API_URL}/api/media/tournaments/${encodeURIComponent(tournament.id)}/photos/publication`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(await getCloudAuthHeaders()) },
          body: JSON.stringify({ isPublic: true }),
        },
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data?.message || "Không thể công khai ảnh thẻ");
      toast.success(`Đã duyệt và công khai ${data.count || 0} ảnh thẻ.`);
    } catch (error) {
      toast.error(error.message || "Không thể công khai ảnh thẻ.");
    } finally {
      setPublishingAllPhotos(false);
    }
  };

  const handlePublishAllPhotos = () => {
    setConfirmDialog({
      open: true,
      title: "Duyệt tất cả ảnh thẻ",
      message: "Tất cả ảnh thẻ VĐV đã nộp cho giải này sẽ được công khai. Bạn có muốn tiếp tục?",
      type: "warning",
      onConfirm: async () => {
        setConfirmDialog((current) => ({ ...current, open: false }));
        await publishAllPhotos();
      },
    });
  };

  const normalizeClubName = (value) =>
    String(value || "").trim().normalize("NFC").toLowerCase();

  const handleRenameClub = () => {
    const oldClubName = renameClubSource.trim();
    const newClubName = renameClubTarget.trim().replace(/\s+/g, " ");
    if (!oldClubName || !newClubName) {
      toast.error("Vui lòng chọn CLB và nhập tên mới.");
      return;
    }
    if (normalizeClubName(oldClubName) === normalizeClubName(newClubName)) {
      toast.error("Tên mới chưa khác tên CLB hiện tại.");
      return;
    }
    const isOrphanSource = orphanClubsInResults.some(
      (club) => normalizeClubName(club) === normalizeClubName(oldClubName),
    );
    const targetExistsInRoster = uniqueClubs.some(
      (club) => normalizeClubName(club) === normalizeClubName(newClubName),
    );
    if (!isOrphanSource && targetExistsInRoster) {
      toast.error("Tên CLB mới đã tồn tại. Hãy dùng tên khác để tránh gộp dữ liệu ngoài ý muốn.");
      return;
    }

    const athleteCount = allAthletes.filter(
      (athlete) => normalizeClubName(athlete.club) === normalizeClubName(oldClubName),
    ).length;
    setShowRenameClubModal(false);
    setConfirmDialog({
      open: true,
      title: isOrphanSource ? "Xác nhận gộp tên CLB cũ" : "Xác nhận đổi tên CLB",
      message: isOrphanSource
        ? `Gộp tên cũ “${oldClubName}” (còn sót trong bảng đấu, kết quả hoặc lệ phí) về “${newClubName}”?`
        : `Đổi “${oldClubName}” thành “${newClubName}” cho ${athleteCount} VĐV? Tên CLB trong bảng đấu, kết quả, lệ phí và thông tin đoàn cũng được cập nhật.`,
      type: "warning",
      onConfirm: () => {
        dispatch({
          type: ACTIONS.RENAME_CLUB,
          payload: { tournamentId: tournament.id, oldClubName, newClubName },
        });
        if (uniqueClubs.some((club) => normalizeClubName(club) === normalizeClubName(newClubName))) {
          setFilterClub(newClubName);
        }
        setRenameClubSource("");
        setRenameClubTarget("");
        setConfirmDialog((current) => ({ ...current, open: false }));
        toast.success(
          isOrphanSource
            ? `Đã gộp “${oldClubName}” về “${newClubName}”.`
            : `Đã đổi tên CLB thành “${newClubName}”.`,
        );
      },
    });
  };

  const athletesInWithdrawClub = withdrawClubName
    ? allAthletes.filter(
        (athlete) =>
          normalizeClubName(athlete.club) === normalizeClubName(withdrawClubName)
      )
    : [];

  const handleWithdrawAthletes = () => {
    const clubName = withdrawClubName.trim();
    if (!clubName) {
      toast.error("Vui lòng chọn CLB.");
      return;
    }

    const selectedAthletes = allAthletes.filter((athlete) =>
      selectedWithdrawAthleteIds.includes(athlete.id)
    );
    if (selectedAthletes.length === 0) {
      toast.error("Vui lòng tích chọn ít nhất một VĐV rút lui.");
      return;
    }

    setShowWithdrawAthletesModal(false);
    setConfirmDialog({
      open: true,
      title: "Xác nhận VĐV rút lui",
      message: `Bạn đã chọn ${selectedAthletes.length} VĐV của CLB “${clubName}”. Hệ thống chỉ loại những VĐV này khỏi Cloud, máy hiện tại và bảng đấu liên quan; các thành viên còn lại vẫn được giữ nguyên. Tiếp tục?`,
      type: "danger",
      onConfirm: async () => {
        setConfirmDialog((current) => ({ ...current, open: false }));
        setWithdrawingAthletes(true);
        try {
          const submissionsResult = await fetchSubmissions(tournament.id);
          if (!submissionsResult.success) {
            toast.error("Không thể kiểm tra dữ liệu Cloud: " + submissionsResult.message);
            return;
          }

          const cloudSubmission = submissionsResult.data.find((submission) => {
            const submittedData =
              typeof submission.data === "string"
                ? JSON.parse(submission.data)
                : submission.data;
            return [submission.club_name, submittedData?.clubName]
              .filter(Boolean)
              .some((name) => normalizeClubName(name) === normalizeClubName(clubName));
          });

          if (cloudSubmission) {
            const updateResult = await removeAthletesFromClubSubmission(
              tournament.id,
              cloudSubmission.club_name,
              selectedAthletes
            );
            if (!updateResult.success) {
              toast.error("Không thể cập nhật danh sách CLB trên Cloud: " + updateResult.message);
              return;
            }
          }

          dispatch({
            type: ACTIONS.REMOVE_WITHDRAWN_ATHLETES,
            payload: {
              tournamentId: tournament.id,
              athleteIds: selectedAthletes.map((athlete) => athlete.id),
            },
          });
          setWithdrawClubName("");
          setSelectedWithdrawAthleteIds([]);
          toast.success(
            cloudSubmission
              ? `Đã ghi nhận ${selectedAthletes.length} VĐV của CLB “${clubName}” rút lui.`
              : `Không tìm thấy submission Cloud; đã xóa ${selectedAthletes.length} VĐV tại máy.`
          );
        } catch (error) {
          console.error("Withdraw athletes error:", error);
          toast.error("Không thể xử lý VĐV rút lui: " + (error.message || "Lỗi không xác định"));
        } finally {
          setWithdrawingAthletes(false);
          setConfirmDialog((current) => ({ ...current, open: false }));
        }
      },
    });
  };

  const handleSyncOnline = async (overrideCloudId) => {
    setSyncing(true);
    const cloudTournamentId = overrideCloudId || tournament.id;
    try {
      const result = await fetchSubmissions(cloudTournamentId);
      if (result.success && result.data.length > 0) {
        let totalAthletes = 0;
        let totalClubs = result.data.length;

        // Collect all data BEFORE dispatching to avoid race conditions in loops
        let currentClubRegs = { ...(tournament.clubRegistrations || {}) };
        const athletesToImportMap = {}; // { categoryId: [athletes] }

        for (const submission of result.data) {
          const data =
            typeof submission.data === "string"
              ? JSON.parse(submission.data)
              : submission.data;
          if (!data) continue;
          const clubName = (data.clubName || data.coachName || "Chưa Rõ").trim();

          // 1. Merge Club Regs
          const existingReg = currentClubRegs[clubName] || { coaches: [], teamLeader: "" };
          const allCoaches = [data.coachName, ...(data.additionalCoaches || [])].filter(Boolean);
          const mergedCoaches = [...new Set([...existingReg.coaches, ...allCoaches])].filter(Boolean);
          const teamLeader = data.teamLeaderName || existingReg.teamLeader || "";
          const submittedAt = data.updated_at_local || (submission.submitted_at ? new Date(submission.submitted_at).toLocaleString('vi-VN') : '—');
          
          currentClubRegs[clubName] = { 
            coaches: mergedCoaches, 
            teamLeader,
            submittedAt: submittedAt // Save the time here
          };

          // 2. Group Athletes
          if (data.athletes && data.athletes.length > 0) {
            data.athletes.forEach(a => {
              // Try to find the correct category by ID first, then by explicit name match
              let categoryId = a.eventId;
              let targetCategory = tournament.categories.find(c => c.id === categoryId);
              
              if (!targetCategory && a.eventName) {
                // Find by exact name if ID didn't match, handling Vietnamese NFC/NFD variations
                const evNameNorm = a.eventName.trim().normalize("NFC");
                const targetCategoryByName = tournament.categories.find(c => c.name.trim().normalize("NFC") === evNameNorm);
                if (targetCategoryByName) {
                  categoryId = targetCategoryByName.id;
                }
              }
              
              if (!athletesToImportMap[categoryId]) athletesToImportMap[categoryId] = [];
              // Force athlete club and category ID to match
              athletesToImportMap[categoryId].push({
                ...a,
                club: clubName,
                eventId: categoryId,
                // A Supabase row ID identifies this submission only; it is
                // never promoted to the cross-event athlete identity.
                registrationSourceId: a.registrationSourceId || a.cloudAthleteId || a.id || null,
              });
              totalAthletes++;
            });
          }
        }

        // Dispatch ONCE for all club registrations
        dispatch({
          type: ACTIONS.UPDATE_CLUB_REGISTRATIONS,
          payload: {
            tournamentId: tournament.id,
            clubRegistrations: currentClubRegs
          }
        });

        // Dispatch per category for athletes
        Object.keys(athletesToImportMap).forEach(categoryId => {
          if (tournament.categories.find(c => c.id === categoryId)) {
            dispatch({
              type: ACTIONS.IMPORT_ATHLETES,
              payload: {
                categoryId,
                athletes: athletesToImportMap[categoryId],
                identityRegistryEnabled: tournament.identityRegistryEnabled === true,
              }
            });
          }
        });

        const syncDetails = result.data.map(sub => {
          // Robust parsing of time
          const jsonVal = typeof sub.data === 'string' ? JSON.parse(sub.data) : sub.data;
          let time = jsonVal?.updated_at_local;
          
          if (!time && sub.submitted_at) {
            // Manual fallback if toLocaleString fails to catch TZ
            const d = new Date(sub.submitted_at);
            time = d.toLocaleTimeString('vi-VN', { hour12: false });
          }
          
          return `${sub.club_name} (${time || '—'})`;
        }).join(', ');
        toast.success(`✅ Đồng bộ thành công ${totalClubs} đoàn: ${syncDetails}. Tổng ${totalAthletes} VĐV.`);
      } else if (result.success) {
        toast.info("☁️ Không có đăng ký mới nào trên Server.");
      } else {
        toast.error("Lỗi đồng bộ: " + result.message);
      }
    } catch (err) {
      console.error("Sync Online Error:", err);
      toast.error("Lỗi đồng bộ hoặc kết nối Server: " + (err.message || "Không xác định"));
    } finally {
      setSyncing(false);
    }
  };

  const handleMoveClick = (athlete) => {
    setMovingAthlete(athlete);
    setTargetCategory(athlete.categoryId);
  };

  const handleConfirmMove = () => {
    if (!movingAthlete || !targetCategory) return;
    if (movingAthlete.categoryId === targetCategory) {
      setMovingAthlete(null);
      return;
    }

    dispatch({
      type: ACTIONS.MOVE_ATHLETE,
      payload: {
        athleteId: movingAthlete.id,
        newCategoryId: targetCategory,
      },
    });
    toast.success("Chuyển VĐV thành công");
    setMovingAthlete(null);
  };

  const handleExportExcel = () => {
    if (filteredAthletes.length === 0) {
      toast.error("Không có dữ liệu để xuất");
      return;
    }

    const data = filteredAthletes.map((a, index) => ({
      STT: index + 1,
      "Mã VĐV K-SPORT": a.athleteId || "",
      "Tên file ảnh thẻ": a.photoFileName || "",
      "Tên VĐV": a.name,
      "Loại": a.isTeam ? "Đồng đội" : "Cá nhân",
      "Giới tính": a.gender === "male" ? "Nam" : a.gender === "female" ? "Nữ" : "",
      "Năm sinh": a.birthDate || a.birthYear || "",
      "Đơn vị / CLB": a.club || "",
      ...(isSchoolTournament
        ? {
            "Trường": a.school || "",
            "Lớp": a.athleteClass || a.className || "",
          }
        : {}),
      "Hạng mục (Nội dung)": a.categoryName,
      "Cân nặng": a.weight || "",
    }));

    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Danh_sach_VDV");
    XLSX.writeFile(wb, `Danh_sach_VDV_${new Date().getTime()}.xlsx`);
  };

  const printIframeWithLoading = (htmlContent, title = "In PDF") => {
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

    const doAfterLoad = () => {
      try {
        printFrame.contentWindow.focus();
        printFrame.contentWindow.print();
      } catch (e) {
        console.error("Print error:", e);
      }
      setTimeout(() => {
        if (document.body.contains(printFrame)) {
          document.body.removeChild(printFrame);
        }
      }, 1000);
    };

    setTimeout(doAfterLoad, 1000);
  };

  const handleExportPDF = () => {
    if (filteredAthletes.length === 0) {
      toast.error("Không có dữ liệu để xuất");
      return;
    }

    let htmlContent = `
      <div style="text-align: center; margin-bottom: 20px;">
        <h2>DANH SÁCH VẬN ĐỘNG VIÊN - ${tournament.name}</h2>
      </div>
      <table>
        <thead>
          <tr>
            <th>STT</th>
            <th>Tên VĐV</th>
            <th>Giới tính</th>
            <th>Năm sinh</th>
            <th>Đơn vị / CLB</th>
            ${isSchoolTournament ? "<th>Trường</th><th>Lớp</th>" : ""}
            <th>Hạng mục thi đấu</th>
            <th>Loại</th>
          </tr>
        </thead>
        <tbody>
          ${filteredAthletes.map((a, i) => `
            <tr>
              <td style="text-align:center">${i + 1}</td>
              <td style="font-weight:bold">${a.name}</td>
              <td style="text-align:center">${a.gender === "male" ? "Nam" : a.gender === "female" ? "Nữ" : ""}</td>
              <td style="text-align:center">${a.birthDate || a.birthYear || ""}</td>
              <td>${a.club || ""}</td>
              ${isSchoolTournament ? `<td>${a.school || ""}</td><td style="text-align:center">${a.athleteClass || a.className || ""}</td>` : ""}
              <td>${a.categoryName}</td>
              <td style="text-align:center">${a.isTeam ? "Đồng đội" : "Cá nhân"}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;

    printIframeWithLoading(
      `<!DOCTYPE html><html><head>
      <meta charset="utf-8"/>
      <title>Danh sách VĐV - ${tournament.name}</title>
      <style>
        @page { size: portrait; margin: 10mm; }
        body { font-family: 'Times New Roman', Times, serif; color: #000; padding: 10px; }
        h2 { text-align: center; font-size: 16px; font-weight: bold; text-transform: uppercase; margin-bottom: 14px; }
        table { width: 100%; border-collapse: collapse; font-size: 11px; }
        th { color: #000; padding: 6px 4px; text-align: center; font-size: 10px; font-weight: bold; border: 1px solid #000; background-color: #f1f5f9; }
        td { padding: 5px 4px; border: 1px solid #000; word-break: break-word; }
        td:nth-child(1) { text-align: center; width: 6%; }
        td:nth-child(2) { width: 18%; }
        td:nth-child(3) { text-align: center; width: 8%; }
        td:nth-child(4) { text-align: center; width: 10%; }
        ${isSchoolTournament ? `
        td:nth-child(5) { width: 16%; }
        td:nth-child(6) { width: 16%; }
        td:nth-child(7) { text-align: center; width: 7%; }
        td:nth-child(8) { width: 23%; }
        td:nth-child(9) { text-align: center; width: 7%; }
        ` : `
        td:nth-child(5) { width: 20%; }
        td:nth-child(6) { width: 30%; }
        td:nth-child(7) { text-align: center; width: 8%; }
        `}
      </style>
      </head><body>${htmlContent}</body></html>`
    );
  };

  return (
    <div className="page athletes-page">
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
          <span>Quản lý VĐV</span>
        </nav>

        <header className="page-header">
          <div>
            <h1 className="page-title">
              <img src={appIcon} alt="" className="page-title-logo" />
              Tổng quan Vận Động Viên
            </h1>
            <p className="page-subtitle">Quản lý tất cả VĐV trong giải đấu</p>
          </div>
          <div className="header-actions" style={{ gap: '10px', position: 'relative' }}>
            <div style={{ display: 'flex', gap: '4px' }}>
              <button 
                className={`btn-sync-premium ${activeHint === "import_athletes" ? "hint-pulse" : ""}`} 
                onClick={() => { handleSyncOnline(); clearHint(); }} 
                disabled={syncing}
                data-hint="ĐỒNG BỘ CLOUD"
                title={`Sync với Tournament ID: ${tournament.id}`}
                style={{ 
                  background: 'linear-gradient(135deg, #0284c7, #0369a1)', 
                  color: '#fff',
                  padding: '10px 20px',
                  borderRadius: '8px 0 0 8px',
                  border: 'none',
                  fontWeight: 600,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  boxShadow: '0 4px 6px -1px rgba(2, 132, 199, 0.3)',
                  cursor: 'pointer'
                }}
              >
                <span style={{ fontSize: '18px' }}>☁️</span>
                {syncing ? "Đang đồng bộ..." : "Đồng bộ từ Cloud"}
              </button>
              <button
                onClick={() => setShowCloudIdModal(true)}
                disabled={syncing}
                title="Sync với Cloud ID tùy chỉnh (khi ID local khác cloud)"
                style={{
                  background: 'linear-gradient(135deg, #0369a1, #1e3a5f)',
                  color: '#fff',
                  padding: '10px 12px',
                  borderRadius: '0 8px 8px 0',
                  border: 'none',
                  borderLeft: '1px solid rgba(255,255,255,0.2)',
                  fontWeight: 600,
                  fontSize: '14px',
                  cursor: 'pointer',
                  boxShadow: '0 4px 6px -1px rgba(2, 132, 199, 0.3)',
                }}
              >
                🔧
              </button>
            </div>

            <button
              className="btn btn-secondary"
              onClick={handlePublishAllPhotos}
              disabled={publishingAllPhotos}
              title="Duyệt và công khai tất cả ảnh thẻ VĐV đã nộp cho giải này"
              style={{ borderRadius: '8px' }}
            >
              {publishingAllPhotos ? "Đang duyệt ảnh..." : "Duyệt tất cả ảnh"}
            </button>

            <Link
              to={`/cards/${tournament.id}`}
              className="btn btn-primary"
              title="Thiết kế và in thẻ VĐV, HLV, Trưởng đoàn"
              style={{ borderRadius: '8px' }}
            >
              🪪 In thẻ
            </Link>

            <button
              className="btn btn-secondary"
              onClick={() => {
                setRenameClubSource(filterClub === "all" ? "" : filterClub);
                setRenameClubTarget("");
                setShowRenameClubModal(true);
              }}
              disabled={uniqueClubs.length === 0 && orphanClubsInResults.length === 0}
              title="Đổi tên CLB trên toàn bộ dữ liệu của giải"
              style={{ borderRadius: '8px' }}
            >
              ✏️ Đổi tên CLB
            </button>

            <button className="btn btn-secondary" onClick={handleExportExcel} style={{ borderRadius: '8px' }}>
              📥 Xuất Excel
            </button>
            
            <button className="btn btn-secondary" onClick={handleExportPDF} style={{ borderRadius: '8px' }}>
              📄 Xuất PDF
            </button>

            <div style={{ position: 'relative' }}>
              <button 
                className="btn btn-secondary"
                onClick={() => setShowCleanupMenu(!showCleanupMenu)}
                disabled={withdrawingAthletes}
                style={{ 
                  borderRadius: '8px', 
                  borderColor: showCleanupMenu ? '#ef4444' : '#e2e8f0',
                  color: showCleanupMenu ? '#ef4444' : 'inherit'
                }}
              >
                🛠️ Công cụ Admin {showCleanupMenu ? '▼' : '▶'}
              </button>
              
              {showCleanupMenu && (
                <div style={{
                  position: 'absolute',
                  top: '100%',
                  right: 0,
                  marginTop: '10px',
                  background: '#fff',
                  borderRadius: '12px',
                  boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.1)',
                  padding: '8px',
                  zIndex: 100,
                  width: '260px',
                  border: '1px solid #e2e8f0'
                }}>
                  <button
                    className="menu-item"
                    onClick={() => {
                      setWithdrawClubName(filterClub === "all" ? "" : filterClub);
                      setSelectedWithdrawAthleteIds([]);
                      setShowWithdrawAthletesModal(true);
                      setShowCleanupMenu(false);
                    }}
                    style={{
                      width: '100%', textAlign: 'left', padding: '10px', borderRadius: '6px',
                      background: 'none', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '10px',
                      color: '#b45309'
                    }}
                  >
                    <span>🚪</span> <strong>Chọn VĐV rút lui</strong>
                  </button>
                  <div style={{ height: '1px', background: '#f1f5f9', margin: '4px 0' }} />
                  <button 
                    className="menu-item"
                    onClick={() => { handleClearAllLocal(); setShowCleanupMenu(false); }}
                    style={{ 
                      width: '100%', textAlign: 'left', padding: '10px', borderRadius: '6px', 
                      background: 'none', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '10px',
                      color: '#ef4444'
                    }}
                  >
                    <span>🗑️</span> <strong>Xóa sạch dữ liệu địa phương</strong>
                  </button>
                  <div style={{ height: '1px', background: '#f1f5f9', margin: '4px 0' }} />
                  <button 
                    className="menu-item"
                    onClick={() => { handleClearCloudData(); setShowCleanupMenu(false); }}
                    style={{ 
                      width: '100%', textAlign: 'left', padding: '10px', borderRadius: '6px', 
                      background: 'none', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '10px',
                      color: '#64748b'
                    }}
                  >
                    <span>🧹</span> <strong>Xóa dữ liệu trên Cloud</strong>
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        <div className="filter-bar">
          <div className="search-filter">
            <input
              type="text"
              placeholder="🔍 Tìm VĐV, CLB..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
          <div className="filter-group">
            <select
              value={filterCategory}
              onChange={(e) => setFilterCategory(e.target.value)}
              className="filter-select"
            >
              <option value="all">- Mọi hạng mục -</option>
              <option
                value="insufficient"
                style={{ backgroundColor: "#fee2e2", color: "#b91c1c", fontWeight: 700 }}
              >
                ⚠️ Chưa đủ ĐK bốc thăm ({insufficientWithAthletesCount} nội dung)
              </option>
              {tournament.categories.map((c) => {
                const meta = categoryMetaById.get(c.id);
                const isInsufficient = Boolean(meta?.isInsufficient);
                return (
                  <option
                    key={c.id}
                    value={c.id}
                    style={
                      isInsufficient
                        ? { backgroundColor: "#fee2e2", color: "#b91c1c", fontWeight: 600 }
                        : undefined
                    }
                  >
                    {c.name} — {meta?.count ?? 0} {meta?.unitLabel || "VĐV"}
                    {isInsufficient ? " (Thiếu)" : ""}
                  </option>
                );
              })}
            </select>
          </div>
          <div className="filter-group">
            <select
              value={filterClub}
              onChange={(e) => setFilterClub(e.target.value)}
              className="filter-select"
            >
              <option value="all">- Mọi Câu Lạc Bộ -</option>
              {uniqueClubs.map((club) => (
                <option key={club} value={club}>
                  {club}
                </option>
              ))}
            </select>
          </div>
          <div className="filter-group">
            <select
              value={filterGender}
              onChange={(e) => setFilterGender(e.target.value)}
              className="filter-select"
            >
              <option value="all">- Mọi giới tính -</option>
              <option value="male">Nam</option>
              <option value="female">Nữ</option>
            </select>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() =>
              setFilterCategory(
                filterCategory === "insufficient" ? "all" : "insufficient"
              )
            }
            title="Lọc nhanh các VĐV thuộc nội dung chưa đủ VĐV/đội tối thiểu để bốc thăm"
            style={{
              background:
                filterCategory === "insufficient" ? "#dc2626" : "#fef2f2",
              color: filterCategory === "insufficient" ? "#fff" : "#b91c1c",
              border: "1px solid #fca5a5",
              fontWeight: 600,
              whiteSpace: "nowrap",
            }}
          >
            ⚠️ Chưa đủ ĐK ({insufficientWithAthletesCount})
          </button>
        </div>

        <div className="table-responsive" style={{ background: '#fff', borderRadius: '8px', boxShadow: '0 1px 3px rgba(0,0,0,0.1)'}}>
          <table className="athletes-table">
            <thead>
              <tr>
                <th>STT</th>
                <th>Tên VĐV</th>
                <th>Giới/NămSinh</th>
                <th>CLB</th>
                {isSchoolTournament && <th>Trường</th>}
                {isSchoolTournament && <th>Lớp</th>}
                <th>Hạng mục</th>
                <th className="actions-col">Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {filteredAthletes.length === 0 ? (
                <tr>
                  <td colSpan={isSchoolTournament ? 8 : 6} style={{ textAlign: "center", padding: "40px 0", color: "#64748b" }}>
                    Không tìm thấy VĐV nào phù hợp!
                  </td>
                </tr>
              ) : (
                filteredAthletes.map((a, idx) => (
                  <tr key={a.id}>
                    <td>{idx + 1}</td>
                    <td style={{ fontWeight: 600 }}>{a.name}</td>
                    <td>
                      {a.gender === "male" ? "Nam" : a.gender === "female" ? "Nữ" : "—"}{" "}
                      {a.birthDate || a.birthYear ? `(${a.birthDate || a.birthYear})` : ""}
                    </td>
                    <td>{a.club || "—"}</td>
                    {isSchoolTournament && <td>{a.school || "—"}</td>}
                    {isSchoolTournament && <td>{a.athleteClass || a.className || "—"}</td>}
                    <td>
                      {(() => {
                        const meta = categoryMetaById.get(a.categoryId);
                        const isInsufficient = Boolean(meta?.isInsufficient);
                        return (
                          <span
                            className="cat-badge"
                            style={
                              isInsufficient
                                ? {
                                    background: "#fef2f2",
                                    color: "#b91c1c",
                                    border: "1px solid #fecaca",
                                  }
                                : undefined
                            }
                            title={
                              isInsufficient
                                ? `Chưa đủ điều kiện bốc thăm: ${meta.count}/${meta.minRequired} ${meta.unitLabel}`
                                : undefined
                            }
                          >
                            {a.categoryName}
                            {isInsufficient
                              ? ` (${meta.count}/${meta.minRequired} ${meta.unitLabel})`
                              : ""}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="actions-col">
                      <button
                        className="btn-photo-upload"
                        onClick={() => handleViewPhoto(a)}
                        disabled={loadingPhotoId === a.athleteId}
                        title="Xem hoặc tải ảnh thẻ VĐV"
                      >
                        {loadingPhotoId === a.athleteId ? "Đang mở..." : "📷 Tải ảnh thẻ"}
                      </button>
                      <button className="btn-icon text-blue" onClick={() => handleEdit(a)} title="Sửa thông tin">
                        ✏️
                      </button>
                      <button className="btn-icon text-orange" onClick={() => handleMoveClick(a)} title="Chuyển hạng cân">
                        🔄
                      </button>
                       <button className="btn-icon text-red" onClick={() => handleDeleteClick(a.id)} title="Xóa VĐV">
                        🗑️
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
          <div style={{ padding: '12px 16px', background: '#f8fafc', borderTop: '1px solid #e2e8f0', color: '#64748b', fontSize: '13px' }}>
             Hiển thị <strong>{filteredAthletes.length}</strong> / {allAthletes.length} VĐV
          </div>
        </div>

        <Modal
          isOpen={photoPreview.open}
          onClose={() => setPhotoPreview({ open: false, athleteId: "", athleteName: "", url: "", publicApproved: false })}
          title={`Ảnh thẻ VĐV${photoPreview.athleteName ? ` — ${photoPreview.athleteName}` : ""}`}
        >
          <>
            {photoPreview.url ? (
              <img
                src={photoPreview.url}
                alt={`Ảnh thẻ ${photoPreview.athleteName}`}
                style={{ display: "block", width: "100%", maxHeight: "65vh", objectFit: "contain", borderRadius: "8px" }}
              />
            ) : (
              <p style={{ color: "#64748b", margin: "8px 0 16px" }}>VĐV chưa có ảnh thẻ. Chọn tải ảnh để thêm ảnh đầu tiên.</p>
            )}
            <input
              ref={photoFileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              onChange={handleReplacePhoto}
              style={{ display: "none" }}
            />
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", flexWrap: "wrap", marginTop: "16px" }}>
                {photoPreview.url && (photoPreview.publicApproved ? (
                  <span style={{ alignSelf: "center", color: "#15803d", fontWeight: 600 }}>
                    ✓ Đã công khai
                  </span>
                ) : (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={publishingPhoto || replacingPhoto}
                    onClick={handlePublishPhoto}
                  >
                    {publishingPhoto ? "Đang công khai..." : "Duyệt & công khai"}
                  </button>
                ))}
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={replacingPhoto}
                  onClick={() => photoFileInputRef.current?.click()}
                >
                  {replacingPhoto ? "Đang tải ảnh..." : photoPreview.url ? "Thay ảnh thẻ" : "Tải ảnh thẻ"}
                </button>
              </div>
          </>
        </Modal>

        <Modal
          isOpen={showRenameClubModal}
          onClose={() => {
            setShowRenameClubModal(false);
            setRenameClubSource("");
            setRenameClubTarget("");
          }}
          title="Đổi tên đơn vị / CLB"
        >
          <div style={{ padding: "10px" }}>
            <p style={{ margin: "0 0 16px", color: "#64748b", lineHeight: 1.6 }}>
              Tên mới sẽ được áp dụng cho VĐV, bảng đấu, kết quả, lệ phí và thông tin đoàn của giải này.
            </p>
            <div className="form-group">
              <label>CLB hiện tại</label>
              <select
                className="form-control"
                value={renameClubSource}
                onChange={(event) => setRenameClubSource(event.target.value)}
              >
                <option value="">-- Chọn CLB --</option>
                {uniqueClubs.map((club) => (
                  <option key={club} value={club}>{club}</option>
                ))}
                {orphanClubsInResults.length > 0 && (
                  <optgroup label="Tên CLB cũ còn sót trong bảng đấu / kết quả">
                    {orphanClubsInResults.map((club) => (
                      <option key={`orphan:${club}`} value={club}>{club}</option>
                    ))}
                  </optgroup>
                )}
              </select>
            </div>
            <div className="form-group" style={{ marginTop: "14px" }}>
              <label>Tên CLB mới</label>
              <input
                className="form-control"
                list="rename-club-target-suggestions"
                value={renameClubTarget}
                onChange={(event) => setRenameClubTarget(event.target.value)}
                placeholder="Nhập tên đơn vị / CLB mới (hoặc chọn tên chuẩn gợi ý)"
                autoFocus
              />
              <datalist id="rename-club-target-suggestions">
                {uniqueClubs.map((club) => (
                  <option key={club} value={club} />
                ))}
              </datalist>
            </div>
            <div className="modal-actions" style={{ marginTop: "20px" }}>
              <button
                className="btn btn-secondary"
                onClick={() => {
                  setShowRenameClubModal(false);
                  setRenameClubSource("");
                  setRenameClubTarget("");
                }}
              >
                Hủy
              </button>
              <button className="btn btn-primary" onClick={handleRenameClub}>
                Tiếp tục
              </button>
            </div>
          </div>
        </Modal>

        <Modal
          isOpen={showWithdrawAthletesModal}
          onClose={() => {
            setShowWithdrawAthletesModal(false);
            setWithdrawClubName("");
            setSelectedWithdrawAthleteIds([]);
          }}
          title="Chọn VĐV rút lui"
        >
          <div style={{ padding: "10px" }}>
            <p style={{ margin: "0 0 16px", color: "#64748b", lineHeight: 1.6 }}>
              Chọn CLB, sau đó tích đúng những VĐV rút lui. Các thành viên không
              được tích vẫn được giữ nguyên trên Cloud và trong giải đấu.
            </p>
            <div className="form-group">
              <label>CLB</label>
              <select
                className="form-control"
                value={withdrawClubName}
                onChange={(event) => {
                  setWithdrawClubName(event.target.value);
                  setSelectedWithdrawAthleteIds([]);
                }}
              >
                <option value="">-- Chọn CLB --</option>
                {uniqueClubs.map((club) => (
                  <option key={club} value={club}>
                    {club} ({allAthletes.filter((athlete) => normalizeClubName(athlete.club) === normalizeClubName(club)).length} VĐV)
                  </option>
                ))}
              </select>
            </div>
            {withdrawClubName && (
              <div style={{ marginTop: "16px" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", marginBottom: "8px" }}>
                  <strong>Danh sách VĐV ({athletesInWithdrawClub.length})</strong>
                  <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer", fontSize: "13px" }}>
                    <input
                      type="checkbox"
                      checked={
                        athletesInWithdrawClub.length > 0 &&
                        selectedWithdrawAthleteIds.length === athletesInWithdrawClub.length
                      }
                      onChange={(event) =>
                        setSelectedWithdrawAthleteIds(
                          event.target.checked
                            ? athletesInWithdrawClub.map((athlete) => athlete.id)
                            : []
                        )
                      }
                    />
                    Chọn tất cả
                  </label>
                </div>
                <div style={{ maxHeight: "300px", overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
                  {athletesInWithdrawClub.map((athlete) => (
                    <label
                      key={athlete.id}
                      style={{ display: "grid", gridTemplateColumns: "24px 1fr", gap: "8px", alignItems: "start", padding: "10px 12px", borderBottom: "1px solid #f1f5f9", cursor: "pointer" }}
                    >
                      <input
                        type="checkbox"
                        checked={selectedWithdrawAthleteIds.includes(athlete.id)}
                        onChange={(event) =>
                          setSelectedWithdrawAthleteIds((current) =>
                            event.target.checked
                              ? [...current, athlete.id]
                              : current.filter((id) => id !== athlete.id)
                          )
                        }
                      />
                      <span>
                        <strong>{athlete.name}</strong>
                        <span style={{ display: "block", color: "#64748b", fontSize: "12px", marginTop: "2px" }}>
                          {athlete.categoryName}
                          {athlete.birthDate || athlete.birthYear
                            ? ` · ${athlete.birthDate || athlete.birthYear}`
                            : ""}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
                <div style={{ marginTop: "8px", color: "#b45309", fontSize: "13px" }}>
                  Đã chọn: <strong>{selectedWithdrawAthleteIds.length}</strong> VĐV
                </div>
              </div>
            )}
            <div className="modal-actions" style={{ marginTop: "20px" }}>
              <button
                className="btn btn-secondary"
                onClick={() => {
                  setShowWithdrawAthletesModal(false);
                  setWithdrawClubName("");
                  setSelectedWithdrawAthleteIds([]);
                }}
              >
                Hủy
              </button>
              <button
                className="btn btn-danger"
                onClick={handleWithdrawAthletes}
                disabled={!withdrawClubName || selectedWithdrawAthleteIds.length === 0}
              >
                Xác nhận {selectedWithdrawAthleteIds.length} VĐV rút lui
              </button>
            </div>
          </div>
        </Modal>

        {/* Modal chỉnh sửa */}
        <Modal
          isOpen={!!editingAthlete}
          onClose={() => setEditingAthlete(null)}
          title="Chỉnh sửa VĐV"
        >
          {editingAthlete && (
            <AthleteForm
              initialData={editingAthlete}
              onSubmit={handleSaveAthlete}
              onCancel={() => setEditingAthlete(null)}
              category={tournament.categories.find(c => c.id === editingAthlete.categoryId)}
              isSchoolTournament={isSchoolTournament}
            />
          )}
        </Modal>

        {/* Modal chuyển hạng mục */}
        <Modal
          isOpen={!!movingAthlete}
          onClose={() => setMovingAthlete(null)}
          title="Chuyển hạng mục thi đấu"
        >
          {movingAthlete && (
            <div style={{ padding: "10px" }}>
              <p style={{ marginBottom: "16px" }}>
                VĐV: <strong>{movingAthlete.name}</strong>
                <br />
                Đang ở nội dung: <span style={{ color: "#ef4444", fontWeight: 600 }}>{movingAthlete.categoryName}</span>
              </p>
              <div className="form-group">
                <label>Chọn nội dung mới:</label>
                {(() => {
                  const minRequired = getTournamentDrawMinimum(tournament);
                  const selectedTarget = tournament.categories.find((c) => c.id === targetCategory);
                  const selectedCount = selectedTarget ? getCategoryDrawParticipantCount(selectedTarget, tournament) : 0;
                  const selectedIsTeam = selectedTarget ? isTeamCategory(selectedTarget) : false;
                  const selectedInsufficient = selectedTarget && selectedCount < minRequired;
                  return (
                    <>
                      <select
                        className="form-control"
                        value={targetCategory}
                        onChange={(e) => setTargetCategory(e.target.value)}
                      >
                        {tournament.categories.map((c) => {
                          const isTeam = isTeamCategory(c);
                          const count = getCategoryDrawParticipantCount(c, tournament);
                          const isInsufficient = count < minRequired;
                          const unitLabel = isTeam ? "đội" : "VĐV";
                          return (
                            <option
                              key={c.id}
                              value={c.id}
                              disabled={c.id === movingAthlete.categoryId}
                              style={
                                isInsufficient
                                  ? { backgroundColor: "#fee2e2", color: "#b91c1c", fontWeight: 600 }
                                  : { color: "#0f172a" }
                              }
                            >
                              {c.name} — {count} {unitLabel}
                              {isInsufficient ? " (Thiếu)" : ""}
                              {c.id === movingAthlete.categoryId ? " (Hiện tại)" : ""}
                            </option>
                          );
                        })}
                      </select>
                      {selectedTarget && (
                        <div
                          style={{
                            marginTop: "8px",
                            padding: "8px 10px",
                            borderRadius: "8px",
                            fontSize: "12.5px",
                            fontWeight: 600,
                            background: selectedInsufficient ? "#fef2f2" : "#f0fdf4",
                            border: `1px solid ${selectedInsufficient ? "#fecaca" : "#bbf7d0"}`,
                            color: selectedInsufficient ? "#b91c1c" : "#15803d",
                          }}
                        >
                          {selectedInsufficient
                            ? `⚠️ Nội dung đang chọn chỉ có ${selectedCount}/${minRequired} ${selectedIsTeam ? "đội" : "VĐV"} tối thiểu (chưa đủ bốc thăm)`
                            : `✅ Nội dung đang chọn có ${selectedCount} ${selectedIsTeam ? "đội" : "VĐV"} (đủ điều kiện bốc thăm ≥ ${minRequired})`}
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
              <div className="modal-actions" style={{ marginTop: "20px" }}>
                <button className="btn btn-secondary" onClick={() => setMovingAthlete(null)}>
                  Hủy
                </button>
                <button className="btn btn-primary" onClick={handleConfirmMove}>
                  Xác nhận chuyển
                </button>
              </div>
            </div>
          )}
        </Modal>

        {/* Modal đổi Cloud ID */}
        {showCloudIdModal && (
          <div style={{
            position: 'fixed', inset: 0, zIndex: 1000,
            background: 'rgba(0,0,0,0.5)',
            display: 'flex', alignItems: 'center', justifyContent: 'center'
          }}>
            <div style={{
              background: '#fff', borderRadius: '16px', padding: '28px',
              width: '480px', maxWidth: '90vw',
              boxShadow: '0 25px 50px -12px rgba(0,0,0,0.3)'
            }}>
              <h3 style={{ margin: '0 0 8px', fontSize: '18px', fontWeight: 700 }}>🔧 Sync với Cloud ID tùy chỉnh</h3>
              <p style={{ margin: '0 0 20px', color: '#64748b', fontSize: '14px', lineHeight: 1.6 }}>
                Dùng khi ID giải đấu local <strong>không khớp</strong> với ID trên Cloud (ví dụ: sau khi tạo lại giải đấu).
                Nhập <strong>Tournament ID trên Supabase</strong> để kéo dữ liệu về.
              </p>
              
              <div style={{ marginBottom: '12px' }}>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#475569', marginBottom: '6px', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Cloud Tournament ID
                </label>
                <input
                  type="text"
                  value={customCloudId}
                  onChange={e => setCustomCloudId(e.target.value.trim())}
                  placeholder="ví dụ: d3c564c9-3ff3-4d71-9d7f-9d3a93851f64"
                  style={{
                    width: '100%', boxSizing: 'border-box',
                    padding: '10px 14px', borderRadius: '8px',
                    border: '1.5px solid #cbd5e1', fontSize: '13px',
                    fontFamily: 'monospace', outline: 'none',
                    transition: 'border-color 0.2s'
                  }}
                  onFocus={e => e.target.style.borderColor = '#0284c7'}
                  onBlur={e => e.target.style.borderColor = '#cbd5e1'}
                />
              </div>

              <div style={{ background: '#f0f9ff', borderRadius: '8px', padding: '12px', marginBottom: '20px', fontSize: '12px', color: '#0369a1' }}>
                <strong>ID local hiện tại:</strong><br/>
                <code style={{ fontSize: '11px' }}>{tournament.id}</code>
              </div>

              <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
                <button
                  onClick={() => { setShowCloudIdModal(false); setCustomCloudId(""); }}
                  style={{
                    padding: '9px 20px', borderRadius: '8px',
                    border: '1.5px solid #e2e8f0', background: '#fff',
                    cursor: 'pointer', fontWeight: 600, color: '#64748b'
                  }}
                >Hủy</button>
                <button
                  onClick={() => {
                    if (!customCloudId) { toast.error('Vui lòng nhập Cloud ID!'); return; }
                    setShowCloudIdModal(false);
                    handleSyncOnline(customCloudId);
                    clearHint();
                  }}
                  style={{
                    padding: '9px 20px', borderRadius: '8px',
                    border: 'none', background: 'linear-gradient(135deg, #0284c7, #0369a1)',
                    color: '#fff', cursor: 'pointer', fontWeight: 600
                  }}
                >☁️ Đồng bộ ngay</button>
              </div>
            </div>
          </div>
        )}

        {/* Modal xóa */}
        <ConfirmDialog
          isOpen={confirmDialog.open}
          title={confirmDialog.title}
          message={confirmDialog.message}
          onConfirm={confirmDialog.onConfirm}
          onCancel={() => setConfirmDialog(p => ({ ...p, open: false }))}
          type={confirmDialog.type}
          confirmText="Xác nhận"
          cancelText="Hủy"
        />
      </div>
    </div>
  );
}
