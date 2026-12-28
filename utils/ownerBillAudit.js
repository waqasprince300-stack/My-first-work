const toNum = (v) => {
  const n = Number(v || 0);
  return Number.isFinite(n) ? Math.round(n) : 0;
};

const fmtRs = (v) => `Rs ${toNum(v).toLocaleString("en-US")}`;

function resolveActorName(user) {
  const name = String(user?.name || "").trim();
  if (name) return name;
  const email = String(user?.email || "").trim();
  if (email) return email;
  return "Admin";
}

function buildBillCreatedAudit(bill, user) {
  const lotsCount = Array.isArray(bill?.lots) ? bill.lots.length : 0;
  const currentTotal = toNum(bill?.currentBillTotal);
  const grandTotal = toNum(bill?.grandTotalBaqaya);
  return {
    at: new Date(),
    action: "created",
    actorName: resolveActorName(user),
    summary: `Bill #${bill?.billNo || 1} created (${lotsCount} ${lotsCount === 1 ? "lot" : "lots"}, Kaam ${fmtRs(currentTotal)}, Baqaya ${fmtRs(grandTotal)})`,
    oldGrandTotal: null,
    newGrandTotal: grandTotal,
    oldCurrentTotal: null,
    newCurrentTotal: currentTotal,
  };
}

function buildBillUpdatedAudit(prevBill, nextBill, user) {
  const prev = prevBill || {};
  const next = nextBill || {};
  const parts = [];

  if (Number(prev.bookNo || 1) !== Number(next.bookNo || 1) || Number(prev.billNo || 0) !== Number(next.billNo || 0)) {
    parts.push(`Serial: Bk ${prev.bookNo || 1}/#${prev.billNo || 0} → Bk ${next.bookNo || 1}/#${next.billNo || 0}`);
  }
  if (String(prev.date || "") !== String(next.date || "")) {
    parts.push(`Date: ${prev.date || "-"} → ${next.date || "-"}`);
  }
  if (String(prev.status || "finalized") !== String(next.status || "finalized")) {
    parts.push(`Status: ${prev.status || "finalized"} → ${next.status || "finalized"}`);
  }

  const prevLotsArr = Array.isArray(prev.lots) ? prev.lots : [];
  const nextLotsArr = Array.isArray(next.lots) ? next.lots : [];
  const prevLotsLen = prevLotsArr.length;
  const nextLotsLen = nextLotsArr.length;
  const lotSig = (lots) =>
    lots
      .map((l) => `${l?.lotNo || l?.lotNumber || ""}:${l?.suitComponent || "main"}:${toNum(l?.amount)}`)
      .join("|");
  if (prevLotsLen !== nextLotsLen) {
    parts.push(`Lots: ${prevLotsLen} → ${nextLotsLen}`);
  } else if (lotSig(prevLotsArr) !== lotSig(nextLotsArr)) {
    parts.push("Lots updated");
  }

  const numFields = [
    ["currentBillTotal", "Kaam"],
    ["sabqaBaqaya", "Sabqa"],
    ["totalPaymentsReceived", "Wasooli"],
    ["totalDeductions", "Katoti"],
    ["totalPostBillSettled", "Post-Bill"],
    ["grandTotalBaqaya", "Baqaya"],
  ];

  for (const [key, label] of numFields) {
    const oldVal = toNum(prev[key]);
    const newVal = toNum(next[key]);
    if (oldVal !== newVal) {
      parts.push(`${label}: ${fmtRs(oldVal)} → ${fmtRs(newVal)}`);
    }
  }

  if (parts.length === 0) return null;

  return {
    at: new Date(),
    action: "updated",
    actorName: resolveActorName(user),
    summary: parts.join(" · "),
    oldGrandTotal: toNum(prev.grandTotalBaqaya),
    newGrandTotal: toNum(next.grandTotalBaqaya),
    oldCurrentTotal: toNum(prev.currentBillTotal),
    newCurrentTotal: toNum(next.currentBillTotal),
  };
}

function buildPostBillSettlementAudit({ prevBill, nextBill, kind, amount, note, user }) {
  const kindLabel = kind === "claim" ? "Claim/Katoti" : "Cash";
  const cleanNote = String(note || "").trim();
  return {
    at: new Date(),
    action: "post_bill_settlement",
    actorName: resolveActorName(user),
    summary: `${kindLabel} ${fmtRs(amount)} added${cleanNote ? ` (${cleanNote})` : ""}`,
    oldGrandTotal: toNum(prevBill?.grandTotalBaqaya),
    newGrandTotal: toNum(nextBill?.grandTotalBaqaya),
    oldCurrentTotal: toNum(prevBill?.currentBillTotal),
    newCurrentTotal: toNum(nextBill?.currentBillTotal),
  };
}

function buildCascadeRecalcAudit({ prevBill, nextComputed, triggerBillNo, reason = "updated" }) {
  const oldSabqa = toNum(prevBill?.sabqaBaqaya);
  const newSabqa = toNum(nextComputed?.sabqaBaqaya);
  const triggerText =
    reason === "deleted"
      ? `(Bill #${triggerBillNo} deleted)`
      : reason === "draft_revert"
        ? `(Bill #${triggerBillNo} reverted to draft)`
        : `from Bill #${triggerBillNo}`;
  return {
    at: new Date(),
    action: "cascade_recalc",
    actorName: "System (Chain)",
    summary: `Sabqa Baqaya auto-updated ${triggerText}: ${fmtRs(oldSabqa)} → ${fmtRs(newSabqa)}`,
    oldGrandTotal: toNum(prevBill?.grandTotalBaqaya),
    newGrandTotal: toNum(nextComputed?.grandTotalBaqaya),
    oldCurrentTotal: toNum(prevBill?.currentBillTotal),
    newCurrentTotal: toNum(prevBill?.currentBillTotal),
  };
}

module.exports = {
  resolveActorName,
  buildBillCreatedAudit,
  buildBillUpdatedAudit,
  buildPostBillSettlementAudit,
  buildCascadeRecalcAudit,
};
