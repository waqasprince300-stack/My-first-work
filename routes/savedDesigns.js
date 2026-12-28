const express = require("express");
const router = express.Router();
const SavedDesign = require("../models/SavedDesign");
const { safeErrorJson } = require("../utils/safeError");
const {
  getDataOwnerId,
  requireAdminUser,
  validateObjectIdParam,
} = require("../utils/access");

router.param("id", validateObjectIdParam);

const stripOwnership = ({
  userId: _userId,
  businessOwnerId: _businessOwnerId,
  _id: _mongoId,
  id: _id,
  createdAt: _createdAt,
  updatedAt: _updatedAt,
  ...data
}) => data;

// Get all saved designs
router.get("/", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const designs = await SavedDesign.find({
      userId: getDataOwnerId(req.user),
      businessOwnerId: req.businessOwnerId,
    })
      .sort({ createdAt: -1 })
      .lean();
    const normalized = designs.map((d) => ({
      ...d,
      id: d._id.toString(),
    }));
    res.json(normalized);
  } catch (error) {
    res
      .status(500)
      .json(safeErrorJson("Error fetching saved designs", error));
  }
});

// Get single saved design
router.get("/:id", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const design = await SavedDesign.findOne({
      _id: req.params.id,
      userId: getDataOwnerId(req.user),
      businessOwnerId: req.businessOwnerId,
    }).lean();
    if (!design) {
      return res.status(404).json({ message: "Saved design not found" });
    }
    res.json({ ...design, id: design._id.toString() });
  } catch (error) {
    res
      .status(500)
      .json(safeErrorJson("Error fetching saved design", error));
  }
});

// Create saved design
router.post("/", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const design = new SavedDesign({
      ...stripOwnership(req.body),
      userId: getDataOwnerId(req.user),
      businessOwnerId: req.businessOwnerId,
    });
    const saved = await design.save();
    res.status(201).json({ ...saved.toObject(), id: saved._id.toString() });
  } catch (error) {
    res
      .status(400)
      .json({ message: "Error creating saved design", error: error.message });
  }
});

// Update saved design
router.patch("/:id", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const design = await SavedDesign.findOneAndUpdate(
      {
        _id: req.params.id,
        userId: getDataOwnerId(req.user),
        businessOwnerId: req.businessOwnerId,
      },
      stripOwnership(req.body),
      { new: true, runValidators: true },
    );
    if (!design) {
      return res.status(404).json({ message: "Saved design not found" });
    }
    res.json({ ...design.toObject(), id: design._id.toString() });
  } catch (error) {
    res
      .status(400)
      .json({ message: "Error updating saved design", error: error.message });
  }
});

// Delete saved design
router.delete("/:id", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const design = await SavedDesign.findOneAndDelete({
      _id: req.params.id,
      userId: getDataOwnerId(req.user),
      businessOwnerId: req.businessOwnerId,
    });
    if (!design) {
      return res.status(404).json({ message: "Saved design not found" });
    }
    res.json({ message: "Saved design deleted successfully" });
  } catch (error) {
    res
      .status(500)
      .json(safeErrorJson("Error deleting saved design", error));
  }
});

module.exports = router;
