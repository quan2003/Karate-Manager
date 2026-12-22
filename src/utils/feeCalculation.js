import { getCategoryCompetitionType, getTeamsFromAthletes } from "./teamDraw.js";

const normalizeText = (value) =>
  String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

export const isTeamFeeCategory = (category) => {
  return getCategoryCompetitionType(category) === "team";
};

export const FEE_MODES = {
  PER_ATHLETE: "per_athlete",
  PER_ENTRY: "per_entry",
  TIERED_QUANTITY: "tiered_quantity",
};

const getFeeMode = (feeSettings) => {
  const mode = String(feeSettings?.feeMode || FEE_MODES.PER_ATHLETE);
  return Object.values(FEE_MODES).includes(mode) ? mode : FEE_MODES.PER_ATHLETE;
};

const getQuantityTier = (tiers, quantity) => {
  const normalized = (Array.isArray(tiers) ? tiers : [])
    .map((tier) => ({
      min: Math.max(1, Number(tier?.min) || 1),
      max: Number.isFinite(Number(tier?.max)) && Number(tier.max) > 0 ? Number(tier.max) : null,
      fee: Math.max(0, Number(tier?.fee) || 0),
    }))
    .sort((left, right) => left.min - right.min);

  return normalized.find((tier) => quantity >= tier.min && (tier.max === null || quantity <= tier.max)) || null;
};

export const calculateClubFeeSummary = ({ categories = [], clubs = [], feeSettings = {}, tournament = {} }) => {
  const feeMode = getFeeMode(feeSettings);
  const individualFee = Number(feeSettings.individualFee) || 0;
  const teamFee = Number(feeSettings.teamFee) || 0;
  const surchargeFee = Number(feeSettings.surchargeFee) || 0;
  const enableSurcharge = Boolean(feeSettings.enableSurcharge);

  return clubs.map((club) => {
    const normalizedClub = String(club || "").trim();
    let teamEntries = 0;
    let individualCount = 0;
    const individualEventsByAthlete = new Map();

    categories.forEach((category) => {
      const clubAthletes = (category?.athletes || []).filter(
        (athlete) => String(athlete?.club || "").trim() === normalizedClub
      );
      if (isTeamFeeCategory(category)) {
        teamEntries += getTeamsFromAthletes(
          category?.athletes || [],
          category,
          tournament
        ).filter(
          (team) => String(team?.club || "").trim() === normalizedClub
        ).length;
        return;
      }
      clubAthletes.forEach((athlete, index) => {
        const athleteName = normalizeText(athlete?.name);
        const athleteKey = athleteName || `__unnamed_${category?.id || category?.name || "category"}_${index}`;
        const eventKey = String(category?.id || category?.name || `category_${index}`);
        if (!individualEventsByAthlete.has(athleteKey)) individualEventsByAthlete.set(athleteKey, new Set());
        individualEventsByAthlete.get(athleteKey).add(eventKey);
      });
    });

    let extraEventsForSurcharge = 0;
    if (enableSurcharge) {
      individualEventsByAthlete.forEach((events) => {
        extraEventsForSurcharge += Math.max(0, events.size - 1);
      });
    }
    // Imports can contain the same registration more than once. A fee entry
    // is one athlete in one category, never one duplicated row in an import.
    individualCount = [...individualEventsByAthlete.values()].reduce(
      (sum, events) => sum + events.size,
      0,
    );
    const individualAthleteCount = individualEventsByAthlete.size;
    const teamFeeTotal = teamEntries * teamFee;
    const feeQuantity = feeMode === FEE_MODES.PER_ENTRY ? individualCount : individualAthleteCount;
    const quantityTier = feeMode === FEE_MODES.TIERED_QUANTITY
      ? getQuantityTier(feeSettings.quantityTiers, feeQuantity)
      : null;
    const quantityTierMethod = feeSettings.quantityTierMethod === "flat" ? "flat" : "per_unit";
    const individualFeeTotal = quantityTier
      ? quantityTierMethod === "flat"
        ? quantityTier.fee
        : feeQuantity * quantityTier.fee
      : feeQuantity * individualFee;
    const surchargeTotal = extraEventsForSurcharge * surchargeFee;
    return {
      club: normalizedClub,
      feeMode,
      feeQuantity,
      quantityTier,
      quantityTierMethod,
      teamEntries,
      teamFeeTotal,
      individualCount,
      individualAthleteCount,
      individualFeeTotal,
      extraEventsForSurcharge,
      surchargeTotal,
      totalFee: teamFeeTotal + individualFeeTotal + surchargeTotal,
    };
  }).sort((a, b) => a.club.localeCompare(b.club, "vi"));
};
