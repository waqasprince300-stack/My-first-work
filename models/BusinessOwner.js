const mongoose = require("mongoose");

const businessOwnerSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    phone: {
      type: String,
      trim: true,
      default: "",
    },
    address: {
      type: String,
      trim: true,
      default: "",
    },
    isDefault: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      enum: ["active", "inactive"],
      default: "active",
    },
    deletedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

businessOwnerSchema.index({ userId: 1, name: 1 }, { unique: true });
businessOwnerSchema.index({
  userId: 1,
  deletedAt: 1,
  status: 1,
  isDefault: -1,
  createdAt: 1,
});

module.exports = mongoose.model("BusinessOwner", businessOwnerSchema);
