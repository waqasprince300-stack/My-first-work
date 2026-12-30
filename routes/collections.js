const express = require("express");
const router = express.Router();
const Collection = require("../models/Collection");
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

// Get all collections
router.get("/", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const collections = await Collection.find({
      userId: getDataOwnerId(req.user),
      businessOwnerId: req.businessOwnerId,
    })
      .sort({ date: -1 })
      .lean();
    res.json(collections.map((c) => ({ ...c, id: String(c._id) })));
  } catch (error) {
    res
      .status(500)
      .json(safeErrorJson("Error fetching collections", error));
  }
});

// Get single collection
router.get("/:id", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const collection = await Collection.findOne({
      _id: req.params.id,
      userId: getDataOwnerId(req.user),
      businessOwnerId: req.businessOwnerId,
    }).lean();
    if (!collection) {
      return res.status(404).json({ message: "Collection not found" });
    }
    res.json({ ...collection, id: String(collection._id) });
  } catch (error) {
    res
      .status(500)
      .json(safeErrorJson("Error fetching collection", error));
  }
});

// Create collection
router.post("/", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const collection = new Collection({
      ...stripOwnership(req.body),
      userId: getDataOwnerId(req.user),
      businessOwnerId: req.businessOwnerId,
    });
    const savedCollection = await collection.save();
    res.status(201).json(savedCollection);
  } catch (error) {
    res
      .status(400)
      .json({ message: "Error creating collection", error: error.message });
  }
});

// Update collection
router.patch("/:id", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const collection = await Collection.findOneAndUpdate(
      {
        _id: req.params.id,
        userId: getDataOwnerId(req.user),
        businessOwnerId: req.businessOwnerId,
      },
      stripOwnership(req.body),
      { new: true, runValidators: true },
    );
    if (!collection) {
      return res.status(404).json({ message: "Collection not found" });
    }
    res.json({ ...collection, id: String(collection._id) });
  } catch (error) {
    res
      .status(400)
      .json({ message: "Error updating collection", error: error.message });
  }
});

// Delete collection
router.delete("/:id", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const collection = await Collection.findOneAndDelete({
      _id: req.params.id,
      userId: getDataOwnerId(req.user),
      businessOwnerId: req.businessOwnerId,
    });
    if (!collection) {
      return res.status(404).json({ message: "Collection not found" });
    }
    res.json({ message: "Collection deleted successfully" });
  } catch (error) {
    res
      .status(500)
      .json(safeErrorJson("Error deleting collection", error));
  }
});

module.exports = router;
