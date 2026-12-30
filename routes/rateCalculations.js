const express = require("express");
const router = express.Router();
const RateCalculation = require("../models/RateCalculation");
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

// Get all rate calculations
router.get("/", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const calculations = await RateCalculation.find({
      userId: getDataOwnerId(req.user),
      businessOwnerId: req.businessOwnerId,
    })
      .sort({ calculationDate: -1 })
      .lean();
    res.json(calculations.map((c) => ({ ...c, id: String(c._id) })));
  } catch (error) {
    res
      .status(500)
      .json(safeErrorJson("Error fetching calculations", error));
  }
});

// Create rate calculation
router.post("/", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const calculation = new RateCalculation({
      ...stripOwnership(req.body),
      userId: getDataOwnerId(req.user),
      businessOwnerId: req.businessOwnerId,
    });
    const savedCalculation = await calculation.save();
    res.status(201).json(savedCalculation);
  } catch (error) {
    res
      .status(400)
      .json({ message: "Error creating calculation", error: error.message });
  }
});

// Update rate calculation
router.patch("/:id", async (req, res) => {
  try {
    if (!requireAdminUser(req, res)) return;
    const calculation = await RateCalculation.findOneAndUpdate(
      {
        _id: req.params.id,
        userId: getDataOwnerId(req.user),
        businessOwnerId: req.businessOwnerId,
      },
      stripOwnership(req.body),
      { new: true, runValidators: true },
    );
    if (!calculation) {
      return res.status(404).json({ message: "Calculation not found" });
    }
    res.json(calculation);
  } catch (error) {
    res
      .status(400)
      .json({ message: "Error updating calculation", error: error.message });
  }
});

module.exports = router;
