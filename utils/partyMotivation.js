const GhausiaLot = require("../models/GhausiaLot");
const { getPartyAllBusinessLotsFilter } = require("./access");

const LOOKBACK_DAYS = 90;

/**
 * Calculate performance metrics and generate Roman Urdu motivational
 * messages for a single party (identified by partyId + ownerId).
 */
function computePartyMotivationFromLots({ lots, now = new Date(), isAdminView = false }) {
  if (!lots || !lots.length) {
    return {
      messages: [
        {
          type: "warning",
          icon: "📋",
          title: "Koi kaam nahi mila",
          body: isAdminView 
            ? "Pichle 3 mahine mein inko koi lot assign nahi hua. Party se rabta karein."
            : "Pichle 3 mahine mein koi lot assign nahi hua. Business se rabta karein.",
        },
      ],
      stats: { totalLots: 0 },
    };
  }

  // ── Metrics ──
  const totalLots = lots.length;
  const completedLots = lots.filter(
    (l) => l.status === "completed" || l.status === "received back"
  );
  const completedCount = completedLots.length;
  const rejectedLots = lots.filter((l) => l.status === "rejected");
  const rejectedCount = rejectedLots.length;
  const pendingLots = lots.filter(
    (l) =>
      l.status === "pending" ||
      l.status === "dispatched" ||
      l.status === "in progress" ||
      l.status === "processing"
  );
  const pendingCount = pendingLots.length;

  // Average return days (allotDate/receivedDate → receivedBackDate/completionApprovedAt)
  const returnDays = [];
  completedLots.forEach((l) => {
    const start = l.allotDate || l.receivedDate || l.createdAt;
    const end = l.completionApprovedAt || l.receivedBackDate || l.updatedAt;
    if (start && end) {
      const days = Math.max(1, Math.ceil((new Date(end) - new Date(start)) / (1000 * 60 * 60 * 24)));
      if (!Number.isNaN(days)) {
        returnDays.push(days);
      }
    }
  });
  const avgReturnDays = returnDays.length
    ? Math.round((returnDays.reduce((s, d) => s + d, 0) / returnDays.length) * 10) / 10
    : null;
  const fastestReturn = returnDays.length ? Math.min(...returnDays) : null;

  // Current month completed
  const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const completedThisMonth = completedLots.filter(
    (l) => new Date(l.completionApprovedAt || l.receivedBackDate || l.updatedAt) >= thisMonthStart
  ).length;

  // Last month completed (for comparison)
  const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const completedLastMonth = completedLots.filter((l) => {
    const d = new Date(l.completionApprovedAt || l.receivedBackDate || l.updatedAt);
    return d >= lastMonthStart && d < thisMonthStart;
  }).length;

  // Rejection rate
  const rejectionRate = totalLots > 0 ? Math.round((rejectedCount / totalLots) * 100) : 0;

  // Streak: consecutive approved lots without rejection (from newest)
  let streak = 0;
  const sorted = [...lots].sort(
    (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
  );
  for (const l of sorted) {
    if (l.status === "completed" || l.status === "received back") {
      streak++;
    } else if (l.status === "rejected") {
      break;
    }
    // skip pending/dispatched — they are neither good nor bad
  }

  // Total admin bill value completed — exposed ONLY to admin views, never party users.
  const totalBillCompleted = isAdminView
    ? completedLots.reduce((s, l) => s + (Number(l.billAmount) || 0), 0)
    : undefined;

  const stats = {
    totalLots,
    completedCount,
    rejectedCount,
    pendingCount,
    avgReturnDays,
    fastestReturn,
    completedThisMonth,
    completedLastMonth,
    rejectionRate,
    streak,
    ...(isAdminView ? { totalBillCompleted } : {}),
  };

  // ── Generate Messages (max 3, prioritized) ──
  const achievements = [];
  const encouragements = [];
  const warnings = [];

  // 1. Fast return
  if (avgReturnDays !== null && avgReturnDays <= 7) {
    achievements.push({
      type: "achievement",
      icon: "🚀",
      title: "Bohat tez kaam!",
      body: isAdminView 
        ? `Ye party average ${avgReturnDays} din mein lot return karti hai — Shandar speed!` 
        : `Aap average ${avgReturnDays} din mein lot return karte hain — Shandar speed!`,
    });
  } else if (avgReturnDays !== null && avgReturnDays <= 14) {
    encouragements.push({
      type: "encouragement",
      icon: "⚡",
      title: isAdminView ? "Inki speed achi hai!" : "Achi speed hai!",
      body: isAdminView 
        ? `Average ${avgReturnDays} din mein lot return — inho ne acha maintain kia hai!` 
        : `Average ${avgReturnDays} din mein lot return — thori aur mehnat se top pe aa sakte hain!`,
    });
  } else if (avgReturnDays !== null && avgReturnDays > 20) {
    warnings.push({
      type: "warning",
      icon: "⏳",
      title: isAdminView ? "Party ka return slow hai" : "Return slow hai",
      body: isAdminView 
        ? `Average ${avgReturnDays} din lag rahe hain lot return mein — inki speed check karein.` 
        : `Average ${avgReturnDays} din lag rahe hain lot return mein — jaldi kaam karne ki koshish karein.`,
    });
  }

  // 2. Completion streak
  if (streak >= 10) {
    achievements.push({
      type: "achievement",
      icon: "🔥",
      title: `${streak} lots lagatar approved!`,
      body: isAdminView 
        ? "Koi rejection nahi — Inki quality bohat behtareen chal rahi hai!" 
        : "Koi rejection nahi — Behtareen quality ka kaam kar rahe hain!",
    });
  } else if (streak >= 5) {
    encouragements.push({
      type: "encouragement",
      icon: "🔥",
      title: `${streak} lots lagatar bina rejection!`,
      body: isAdminView 
        ? "Inho ne quality achi maintain ki hui hai!" 
        : "Bohat acha — isi tarah quality maintain karein!",
    });
  }

  // 3. Monthly volume comparison
  if (completedThisMonth > 0 && completedThisMonth > completedLastMonth) {
    const diff = completedThisMonth - completedLastMonth;
    achievements.push({
      type: "achievement",
      icon: "🌟",
      title: `Is mahine ${completedThisMonth} lots complete!`,
      body:
        completedLastMonth > 0
          ? `Pichle mahine se ${diff} zyada — Great progress!`
          : (isAdminView ? "Inki progress achi ja rahi hai!" : "Bohat acha kaam ho raha hai — keep going!"),
    });
  } else if (completedThisMonth > 0 && completedThisMonth === completedLastMonth) {
    encouragements.push({
      type: "encouragement",
      icon: "📊",
      title: `Is mahine ${completedThisMonth} lots complete`,
      body: isAdminView ? "Pichle mahine jitna hi volume hai." : "Pichle mahine jitna hi — thora aur push karein!",
    });
  } else if (completedThisMonth < completedLastMonth && completedLastMonth > 0) {
    warnings.push({
      type: "warning",
      icon: "📉",
      title: `Is mahine sirf ${completedThisMonth} lots complete`,
      body: isAdminView 
        ? `Pichle mahine ${completedLastMonth} the — inko mazeed lots dein ya speed ka bolein.` 
        : `Pichle mahine ${completedLastMonth} the — speed barhaein!`,
    });
  }

  // 4. Zero rejection rate
  if (rejectionRate === 0 && completedCount >= 3) {
    achievements.push({
      type: "achievement",
      icon: "✅",
      title: "0% rejection rate!",
      body: isAdminView 
        ? "Inka koi bhi lot reject nahi hua — Perfect quality record!" 
        : "Aap ka koi bhi lot reject nahi hua — Perfect quality record!",
    });
  } else if (rejectionRate > 20) {
    warnings.push({
      type: "warning",
      icon: "⚠️",
      title: `Rejection rate ${rejectionRate}% hai`,
      body: isAdminView 
        ? `${rejectedCount} lots reject hue hain — inki quality monitor karein.` 
        : `${rejectedCount} lots reject hue hain — quality pe dhyan dein.`,
    });
  }

  // 5. Pending lots alert
  if (pendingCount >= 5) {
    warnings.push({
      type: "warning",
      icon: "📋",
      title: `${pendingCount} lots pending hain`,
      body: isAdminView 
        ? "Inke paas pending kaam zyada hai — follow-up karein." 
        : "Pending kaam zyada hai — jaldi complete karne ki koshish karein.",
    });
  }

  // 6. Fastest return achievement
  if (fastestReturn !== null && fastestReturn <= 3 && completedCount >= 2) {
    achievements.push({
      type: "achievement",
      icon: "⚡",
      title: `Sabse tez lot sirf ${fastestReturn} din mein!`,
      body: isAdminView 
        ? "Super fast return — is party ka record zabardast hai!" 
        : "Super fast return — bohat zabardast kaam!",
    });
  }

  // 7. High bill value (Admin-only insight — never leak business lot.billAmount to party users)
  if (isAdminView && totalBillCompleted >= 100000) {
    const formatted = `₨${Math.round(totalBillCompleted / 1000)}K`;
    encouragements.push({
      type: "encouragement",
      icon: "💰",
      title: `${formatted} ka kaam complete!`,
      body: "3 mahine mein inho ne acha business generate kia hai!",
    });
  } else if (!isAdminView && completedCount >= 10) {
    encouragements.push({
      type: "encouragement",
      icon: "🏆",
      title: `${completedCount} lots complete!`,
      body: "3 mahine mein bohat acha kaam kia hai — isi tarah lagey rahein!",
    });
  }

  // Prioritize: achievements first, then encouragement, then warnings. Max 3.
  const messages = [...achievements, ...encouragements, ...warnings].slice(0, 3);

  // If no messages generated, add a neutral one
  if (!messages.length) {
    messages.push({
      type: "encouragement",
      icon: "👋",
      title: "Kaam jaari hai",
      body: isAdminView 
        ? `Inke paas ${totalLots} lots aayi hain pichle 3 mahine mein.` 
        : `Aap ke paas ${totalLots} lots hain pichle 3 mahine mein — mehnat jaari rakhein!`,
    });
  }

  return { messages, stats };
}

/**
 * Calculate performance metrics and generate Roman Urdu motivational
 * messages for a single party (identified by partyId + ownerId).
 */
async function calculatePartyMotivation({ partyId, partyName, ownerId, isAdminView = false }) {
  const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const now = new Date();

  const lotFilter = getPartyAllBusinessLotsFilter({
    role: "party",
    ownerId,
    _id: ownerId,
    partyId: String(partyId || "").trim(),
    partyName: String(partyName || "").trim(),
  });
  if (lotFilter._id && lotFilter._id.$in && lotFilter._id.$in.length === 0) {
    return { messages: [], stats: {} };
  }

  let singleLotsQ = GhausiaLot.find({
    ...lotFilter,
    createdAt: { $gte: since },
  })
    .select(
      isAdminView
        ? "status createdAt allotDate receivedDate completionApprovedAt receivedBackDate updatedAt billAmount"
        : "status createdAt allotDate receivedDate completionApprovedAt receivedBackDate updatedAt",
    )
    .sort({ createdAt: -1 });
  if (singleLotsQ && typeof singleLotsQ.batchSize === "function") {
    singleLotsQ = singleLotsQ.batchSize(2000);
  }
  const lots = await singleLotsQ.lean();

  return computePartyMotivationFromLots({ lots, now, isAdminView });
}

/**
 * Calculate motivation for ALL parties of an org (for admin dashboard).
 * Runs 1 batched GhausiaLot query instead of N per-party queries.
 */
async function calculateAllPartiesMotivation({ ownerId, parties }) {
  if (!parties || !parties.length) return [];

  const since = new Date(Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const now = new Date();
  let allLotsQ = GhausiaLot.find({
    userId: ownerId,
    createdAt: { $gte: since },
  })
    .select("partyId partyName status createdAt allotDate receivedDate completionApprovedAt receivedBackDate updatedAt billAmount")
    .sort({ createdAt: -1 });
  if (allLotsQ && typeof allLotsQ.batchSize === "function") {
    allLotsQ = allLotsQ.batchSize(5000);
  }
  const allLots = await allLotsQ.lean();

  const lotsByPartyId = new Map();
  const unlinkedLotsByName = new Map();

  for (const lot of allLots) {
    const pid = String(lot?.partyId || "").trim();
    if (pid) {
      let bucket = lotsByPartyId.get(pid);
      if (!bucket) {
        bucket = [];
        lotsByPartyId.set(pid, bucket);
      }
      bucket.push(lot);
    } else {
      const pname = String(lot?.partyName || "").trim().toLowerCase();
      if (pname && pname !== "owner") {
        let bucket = unlinkedLotsByName.get(pname);
        if (!bucket) {
          bucket = [];
          unlinkedLotsByName.set(pname, bucket);
        }
        bucket.push(lot);
      }
    }
  }

  const results = parties.map((p) => {
    const pid = String(p._id || p.id || "").trim();
    const pname = String(p.name || "").trim().toLowerCase();
    const byId = pid ? lotsByPartyId.get(pid) || [] : [];
    const byLegacyName = pname && pname !== "owner" ? unlinkedLotsByName.get(pname) || [] : [];

    let partyLots;
    if (!pid && !byLegacyName.length) {
      partyLots = [];
    } else if (byId.length && byLegacyName.length) {
      partyLots = [...byId, ...byLegacyName];
    } else {
      partyLots = byId.length ? byId : byLegacyName;
    }

    const { messages, stats } =
      !pid && (!pname || pname === "owner")
        ? { messages: [], stats: {} }
        : computePartyMotivationFromLots({ lots: partyLots, now, isAdminView: true });

    return {
      partyId: pid,
      partyName: p.name || "Unknown",
      messages,
      stats,
    };
  });

  // Filter out parties with 0 lots (no data)
  return results.filter((r) => r.stats.totalLots > 0 || r.messages.length > 0);
}

module.exports = {
  calculatePartyMotivation,
  calculateAllPartiesMotivation,
};
