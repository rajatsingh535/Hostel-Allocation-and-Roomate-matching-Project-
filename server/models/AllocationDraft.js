const mongoose = require("mongoose");

const DraftAssignmentSchema = new mongoose.Schema({
  applicationId: { type: String, default: "" },
  studentRollNumber: { type: String, required: true },
  studentName: { type: String, required: true },
  hostelId: { type: mongoose.Schema.Types.ObjectId, ref: "Hostel" },
  hostelName: { type: String, required: true },
  hostelCode: { type: String, default: "" },
  roomId: { type: mongoose.Schema.Types.ObjectId, ref: "Room" },
  roomNumber: { type: String, required: true },
  bedNumber: { type: String, required: true },
  score: { type: Number, default: 100 },
  // Smart Allocation Engine details
  tier: { type: Number, min: 1, max: 8 },
  tierLabel: { type: String, default: "" },
  preferencePriority: { type: Number, default: null },
  matchedBy: { type: String, enum: ["PREFERENCE", "FALLBACK"], default: "PREFERENCE" },
  compatibility: { type: Number, default: null },
  groupId: { type: String, default: "" },
  reasons: [{ type: String }],
});

const AllocationDraftSchema = new mongoose.Schema(
  {
    academicYear: { type: String, required: true },
    semester: { type: String, required: true },
    status: { type: String, enum: ["DRAFT", "LOCKED", "PUBLISHED"], default: "DRAFT" },
    assignments: [DraftAssignmentSchema],
    unallocated: { type: [mongoose.Schema.Types.Mixed], default: [] },
    summary: { type: mongoose.Schema.Types.Mixed, default: {} },
    options: { type: mongoose.Schema.Types.Mixed, default: {} },
    runBy: { type: String, default: "" },
    generatedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

module.exports = mongoose.models.AllocationDraft || mongoose.model("AllocationDraft", AllocationDraftSchema);
