
const express = require("express");
const mongoose = require("mongoose");
const router = express.Router();

const Application = require("../models/Application");
const Bed = require("../models/Bed");
const Student = require("../models/Student");

const { calculateCompatibility } = require("../utils/roommateMatching");
const authMiddleware = require("../middleware/authMiddleware");
const adminMiddleware = require("../middleware/adminMiddleware");

const {
  previewAllocation,
  runAllocation,
  getOverview,
} = require("../services/smartAllocation");
const AllocationDraft = require("../models/AllocationDraft");
const { wardenScope } = require("../utils/wardenScope");
const {
  TIERS,
  SCORE_WEIGHTS,
  QUIET_ZONE_MIN_FLOOR,
} = require("../utils/smartAllocationPlanner");

// Prevent overlapping allocation runs in the same server process.
let allocationRunInProgress = false;


// Read and validate the shared request body for preview / run.
function readAllocationRequest(req) {
  const body = req.body || {};

  if (body.applicationId !== undefined) {
    if (typeof body.applicationId !== "string" || !body.applicationId.trim()) {
      return { error: "A valid application ID is required." };
    }
  }

  for (const field of ["academicYear", "semester"]) {
    if (body[field] !== undefined && (typeof body[field] !== "string" || body[field].length > 20)) {
      return { error: `${field} must be a short text value.` };
    }
  }

  const session = {};
  if (body.academicYear) session.academicYear = body.academicYear.trim();
  if (body.semester) session.semester = body.semester.trim();

  return {
    applicationId: body.applicationId ? body.applicationId.trim() : undefined,
    options: {
      // Off by default: students only get hostels they asked for.
      fallbackToAnyHostel: body.fallbackToAnyHostel === true,
    },
    session,
    runBy: (req.admin && (req.admin.email || String(req.admin.adminId))) || "",
    // Boys / girls hostel wardens only ever see and allocate their own side.
    gender: wardenScope(req.admin).gender,
  };
}


// GET /api/allocations/engine
// Describe the 8 tiers and room-scoring weights (used by the admin dashboard).
router.get("/engine", adminMiddleware, (req, res) => {
  res.json({
    success: true,
    data: {
      tiers: Object.entries(TIERS).map(([tier, t]) => ({ tier: Number(tier), ...t })),
      scoreWeights: SCORE_WEIGHTS,
      quietZoneMinFloor: QUIET_ZONE_MIN_FLOOR,
      ordering: "Tier (1 first), then higher CGPA, then earlier submission.",
    },
  });
});


// GET /api/allocations/overview?fallbackToAnyHostel=true
// Everything the Smart Allocation tab shows on open: current allocations,
// where pending students would go, and the floor map. Read-only.
router.get("/overview", adminMiddleware, async (req, res) => {
  try {
    const scope = wardenScope(req.admin);
    const data = await getOverview({
      options: { fallbackToAnyHostel: req.query.fallbackToAnyHostel === "true" },
      gender: scope.gender,
    });
    return res.json({ success: true, data: { ...data, scope } });
  } catch (err) {
    console.error("[API:Allocations] Overview failed:", err);
    return res.status(500).json({ success: false, message: "Could not load the allocation overview." });
  }
});


// POST /api/allocations/preview
// Dry run: build the full plan without reserving any bed. Saved as a DRAFT for audit.
router.post("/preview", adminMiddleware, async (req, res) => {
  const request = readAllocationRequest(req);
  if (request.error) {
    return res.status(400).json({ success: false, message: request.error });
  }

  try {
    const data = await previewAllocation(request);
    return res.json({
      success: true,
      message: `Preview: ${data.allocated.length} would be allocated, ${data.notAllocated.length} would not.`,
      data,
    });
  } catch (err) {
    console.error("[API:Allocations] Preview failed:", err);
    return res.status(500).json({ success: false, message: "Allocation preview failed." });
  }
});


// POST /api/allocations/run
// Run the 8-tier Smart Allocation Engine and reserve beds.
// Body (all optional): { applicationId, fallbackToAnyHostel, dryRun, academicYear, semester }
router.post("/run", adminMiddleware, async (req, res) => {
  const request = readAllocationRequest(req);
  if (request.error) {
    return res.status(400).json({ success: false, message: request.error });
  }

  if (req.body && req.body.dryRun === true) {
    try {
      const data = await previewAllocation(request);
      return res.json({
        success: true,
        dryRun: true,
        message: `Dry run: ${data.allocated.length} would be allocated, ${data.notAllocated.length} would not.`,
        data,
      });
    } catch (err) {
      console.error("[API:Allocations] Dry run failed:", err);
      return res.status(500).json({ success: false, message: "Allocation preview failed." });
    }
  }

  if (allocationRunInProgress) {
    return res.status(409).json({
      success: false,
      message: "An allocation run is already in progress. Please try again later."
    });
  }

  allocationRunInProgress = true;

  try {
    const data = await runAllocation(request);
    return res.json({
      success: true,
      message: `Allocation run complete: ${data.allocated.length} allocated, ${data.notAllocated.length} not allocated.`,
      data,
    });
  } catch (err) {
    console.error("[API:Allocations] Allocation run failed:", err);

    return res.status(500).json({
      success: false,
      message:
        "Allocation failed. Check the server logs and current bed occupancy before retrying."
    });
  } finally {
    allocationRunInProgress = false;
  }
});


// GET /api/allocations/drafts
// Recent previews (DRAFT) and runs (PUBLISHED), newest first, without the per-student list.
router.get("/drafts", adminMiddleware, async (req, res) => {
  try {
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 10));
    const drafts = await AllocationDraft.find({}, { assignments: 0, unallocated: 0 })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    return res.json({ success: true, count: drafts.length, data: drafts });
  } catch (err) {
    console.error("[API:Allocations] Draft list failed:", err);
    return res.status(500).json({ success: false, message: "Could not load allocation history." });
  }
});


// GET /api/allocations/drafts/:id
router.get("/drafts/:id", adminMiddleware, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid draft ID." });
    }
    const draft = await AllocationDraft.findById(req.params.id).lean();
    if (!draft) {
      return res.status(404).json({ success: false, message: "Allocation draft not found." });
    }
    return res.json({ success: true, data: draft });
  } catch (err) {
    console.error("[API:Allocations] Draft fetch failed:", err);
    return res.status(500).json({ success: false, message: "Could not load allocation draft." });
  }
});


// GET /api/allocations/roommates/:rollNumber
// Retrieve roommates and compatibility scores.
router.get(
  "/roommates/:rollNumber",
  authMiddleware,
  async (req, res) => {
    try {
      const rollNumber = req.params.rollNumber.trim().toUpperCase();

      const application = await Application.findOne({
        studentRollNumber: rollNumber,
        status: "ALLOCATED",
        assignedRoomId: { $ne: null }
      });

      if (!application) {
        return res.status(404).json({
          success: false,
          message: "Student has no confirmed room allocation yet."
        });
      }

      const currentStudent = await Student.findOne({
        rollNumber
      }).lean();

      if (!currentStudent) {
        return res.status(404).json({
          success: false,
          message: "Student profile not found."
        });
      }

      const beds = await Bed.find({
        roomId: application.assignedRoomId,
        isOccupied: true
      }).lean();

      const roommateRollNumbers = beds
        .filter(
          bed => bed.occupiedBy?.rollNumber !== rollNumber
        )
        .map(bed => bed.occupiedBy?.rollNumber)
        .filter(Boolean);

      const roommates = [];

      for (const roommateRollNumber of roommateRollNumbers) {
        const roommate = await Student.findOne({
          rollNumber: roommateRollNumber
        }).lean();

        if (!roommate) continue;

        const compatibility = calculateCompatibility(
          currentStudent,
          roommate
        );

        roommates.push({
          rollNumber: roommate.rollNumber,
          name: roommate.name,
          department: roommate.department,
          compatibility
        });
      }

      return res.json({
        success: true,
        data: {
          hostel: application.assignedHostelName,
          roomNumber: application.assignedRoomNumber,
          roommates
        }
      });

    } catch (err) {
      console.error("Roommate matching error:", err);

      return res.status(500).json({
        success: false,
        message: "Could not retrieve roommate compatibility."
      });
    }
  }
);

module.exports = router;
