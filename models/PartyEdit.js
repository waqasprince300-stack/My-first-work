const mongoose = require("mongoose");

const partyEditSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    businessOwnerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BusinessOwner",
      required: true,
      index: true,
    },
    lotId: {
      type: String,
      required: true,
    },
    completeDate: {
      type: Date,
      default: null,
    },
    partyBillAmount: {
      type: Number,
      default: null,
    },
    receipt: {
      type: String,
      default: null,
    },
    /** Lot pictures added by party and/or admin, stored as base64 data URLs (excluded from list payloads for size). */
    lotImages: {
      type: [String],
      default: [],
    },
    notes: {
      type: String,
      default: "",
    },
    /** Voice note recorded by party user (base64 data URL, excluded from list/bootstrap queries). */
    partyVoiceNote: {
      type: String,
      default: "",
    },
    partyVoiceNoteDuration: {
      type: Number,
      default: 0,
    },
    /** Written & voice note from admin (read-only for party users). */
    adminNotes: {
      type: String,
      default: "",
    },
    adminVoiceNote: {
      type: String,
      default: "",
    },
    adminVoiceNoteDuration: {
      type: Number,
      default: 0,
    },
    overrideStatus: {
      type: String,
      default: "",
    },
    /** Optional audit blob when admin changes a completed lot amount */
    amountChangeNote: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    /** When party revises bill while awaiting admin approval — drives owner billing options on approve */
    pendingRevision: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    /** Party-initiated bill-change request on an already approved/completed lot — admin approves to apply */
    billRevisionRequest: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    allotDate: {
      type: Date,
      default: null,
    },
    hasReceipt: {
      type: Boolean,
    },
    hasPartyVoiceNote: {
      type: Boolean,
    },
    hasAdminVoiceNote: {
      type: Boolean,
    },
    lotImagesCount: {
      type: Number,
    },
  },
  {
    timestamps: true,
  },
);

partyEditSchema.pre("save", function (next) {
  if (this.isNew || this.isModified("receipt")) {
    this.hasReceipt = typeof this.receipt === "string" && this.receipt.trim() !== "";
  }
  if (this.isNew || this.isModified("partyVoiceNote")) {
    this.hasPartyVoiceNote =
      typeof this.partyVoiceNote === "string" && this.partyVoiceNote.trim() !== "";
  }
  if (this.isNew || this.isModified("adminVoiceNote")) {
    this.hasAdminVoiceNote =
      typeof this.adminVoiceNote === "string" && this.adminVoiceNote.trim() !== "";
  }
  if (this.isNew || this.isModified("lotImages")) {
    this.lotImagesCount = Array.isArray(this.lotImages) ? this.lotImages.length : 0;
  }
  next();
});

partyEditSchema.index({ userId: 1, businessOwnerId: 1, lotId: 1 });
partyEditSchema.index({ userId: 1, lotId: 1 });
partyEditSchema.index({ userId: 1, businessOwnerId: 1, createdAt: -1 });
partyEditSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model("PartyEdit", partyEditSchema);
