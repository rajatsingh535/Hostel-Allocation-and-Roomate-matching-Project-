/**
 * Smart Allocation Service
 * ------------------------
 * Loads a snapshot from MongoDB, asks the planner for an allocation plan,
 * and (for a real run) commits it with atomic, conditional updates.
 *
 * Commit guarantees
 *  - Every bed / room / hostel counter change is conditional, so two admins
 *    (or a manual approval running at the same time) can never double-book a bed.
 *  - Group members are committed all-or-nothing: if one member's bed cannot be
 *    reserved, the members already committed for that group are rolled back.
 *  - Approval emails are sent only after a unit has fully committed, and an
 *    email failure never undoes an allocation.
 */

"use strict";

const Application = require("../models/Application");
const Hostel = require("../models/Hostel");
const Room = require("../models/Room");
const Bed = require("../models/Bed");
const Student = require("../models/Student");
const RoommateProfile = require("../models/RoommateProfile");
const AllocationDraft = require("../models/AllocationDraft");
const { planAllocation, lifestyleCompatibility } = require("../utils/smartAllocationPlanner");
const { dispatchRoomAllotmentEmail } = require("./mailer");

const PENDING_STATUSES = ["SUBMITTED", "UNDER_REVIEW"];
const normRoll = (roll) => String(roll || "").trim().toUpperCase();

function conflict(message) {
  const error = new Error(message);
  error.code = "ALLOCATION_CONFLICT";
  return error;
}

function currentSession(date = new Date()) {
  const y = date.getFullYear();
  const m = date.getMonth(); // 0 = Jan
  // LPU odd semester runs Aug–Dec, even semester Jan–May.
  const startYear = m >= 6 ? y : y - 1;
  return {
    academicYear: `${startYear}-${String(startYear + 1).slice(-2)}`,
    semester: m >= 6 ? "Odd" : "Even",
  };
}

// ─────────────────────────── loading ───────────────────────────

async function loadPendingApplications(applicationId, gender = null) {
  const scope = gender ? { gender } : {};
  if (!applicationId) {
    return Application.find({ status: { $in: PENDING_STATUSES }, ...scope })
      .sort({ cgpa: -1, submittedAt: 1 })
      .lean();
  }

  const target = await Application.findOne({ applicationId, status: { $in: PENDING_STATUSES }, ...scope }).lean();
  if (!target) return [];

  // Pull in the rest of the student's booking group so it stays together.
  const rolls = [normRoll(target.studentRollNumber), ...(target.friendRollNumbers || []).map(normRoll)];
  return Application.find({
    status: { $in: PENDING_STATUSES },
    ...scope,
    $or: [{ studentRollNumber: { $in: rolls } }, { friendRollNumbers: normRoll(target.studentRollNumber) }],
  })
    .sort({ cgpa: -1, submittedAt: 1 })
    .lean();
}

async function loadAllocationInput(applications) {
  const genders = new Set(applications.map((a) => a.gender));
  const hostels = await Hostel.find({}).lean();
  const eligibleHostelIds = hostels
    .filter((h) => h.genderAllowed === "Co-ed" || genders.has(h.genderAllowed))
    .map((h) => h._id);

  const rooms = await Room.find({ hostelId: { $in: eligibleHostelIds }, availableBeds: { $gt: 0 } }).lean();
  const occupiedBeds = await Bed.find({ roomId: { $in: rooms.map((r) => r._id) }, isOccupied: true }).lean();

  const rolls = [
    ...new Set([
      ...applications.map((a) => normRoll(a.studentRollNumber)),
      ...occupiedBeds.map((b) => normRoll(b.occupiedBy && b.occupiedBy.rollNumber)).filter(Boolean),
    ]),
  ];

  const [students, profiles] = await Promise.all([
    Student.find({ rollNumber: { $in: rolls } }).lean(),
    RoommateProfile.find({ studentRoll: { $in: rolls }, isActive: { $ne: false } }).lean(),
  ]);
  const studentByRoll = new Map(students.map((s) => [normRoll(s.rollNumber), s]));
  const profileByRoll = new Map(profiles.map((p) => [normRoll(p.studentRoll), p]));

  const people = new Map();
  for (const roll of rolls) {
    const s = studentByRoll.get(roll);
    people.set(roll, {
      rollNumber: roll,
      name: s ? s.name : undefined,
      gender: s ? s.gender : undefined,
      year: s ? s.year : undefined,
      department: s ? s.department : undefined,
      prefs: (s && s.roommatePreferences) || null,
      profile: profileByRoll.get(roll) || null,
    });
  }

  const occupantsByRoom = new Map();
  for (const bed of occupiedBeds) {
    const roll = normRoll(bed.occupiedBy && bed.occupiedBy.rollNumber);
    const key = String(bed.roomId);
    if (!occupantsByRoom.has(key)) occupantsByRoom.set(key, []);
    occupantsByRoom.get(key).push({
      ...(people.get(roll) || {}),
      rollNumber: roll,
      name: (bed.occupiedBy && bed.occupiedBy.name) || roll,
      gender: (bed.occupiedBy && bed.occupiedBy.gender) || undefined,
      department: (bed.occupiedBy && bed.occupiedBy.department) || (people.get(roll) || {}).department,
    });
  }

  return { hostels, rooms, occupantsByRoom, people };
}

async function buildPlan({ applicationId, options = {}, gender = null } = {}) {
  const applications = await loadPendingApplications(applicationId, gender);
  if (!applications.length) {
    return planAllocation({ applications: [], hostels: [], rooms: [], options });
  }
  const input = await loadAllocationInput(applications);
  return planAllocation({ applications, ...input, options });
}

// ─────────────────────────── committing ───────────────────────────

async function clearRoomGenderIfEmpty(roomId, gender) {
  const occupied = await Bed.countDocuments({ roomId, isOccupied: true });
  if (occupied === 0) {
    await Room.updateOne({ _id: roomId, occupancyGender: gender }, { $set: { occupancyGender: null } });
  }
}

async function releaseCounters({ assignment, bed, roomCountUpdated, hostelCountUpdated }) {
  if (hostelCountUpdated) {
    await Hostel.updateOne({ _id: assignment.hostelId }, { $inc: { availableCapacity: 1 } });
  }
  if (roomCountUpdated) {
    await Room.updateOne({ _id: assignment.roomId }, { $inc: { availableBeds: 1 } });
  }
  if (bed) {
    await Bed.updateOne(
      { _id: bed._id, isOccupied: true, "occupiedBy.rollNumber": assignment.studentRollNumber },
      { $set: { isOccupied: false }, $unset: { occupiedBy: 1 } }
    );
  }
  await clearRoomGenderIfEmpty(assignment.roomId, assignment.gender);
}

/** Reserve one bed for one planned assignment. Throws ALLOCATION_CONFLICT if the world changed. */
async function commitAssignment(assignment) {
  const lockedRoom = await Room.findOneAndUpdate(
    {
      _id: assignment.roomId,
      availableBeds: { $gt: 0 },
      $or: [{ occupancyGender: null }, { occupancyGender: assignment.gender }],
    },
    { $set: { occupancyGender: assignment.gender } },
    { new: true }
  );
  if (!lockedRoom) throw conflict(`Room ${assignment.roomNumber} is no longer available.`);

  let bed = null;
  let roomCountUpdated = false;
  let hostelCountUpdated = false;

  try {
    bed = await Bed.findOneAndUpdate(
      { roomId: assignment.roomId, isOccupied: false },
      {
        $set: {
          isOccupied: true,
          occupiedBy: {
            rollNumber: assignment.studentRollNumber,
            name: assignment.studentName,
            department: assignment.department || "LPU Student",
            gender: assignment.gender,
          },
        },
      },
      { new: true, sort: { bedNumber: 1 }, runValidators: true }
    );
    if (!bed) throw conflict(`Room ${assignment.roomNumber} has no free bed left.`);

    const roomUpdate = await Room.updateOne(
      { _id: assignment.roomId, availableBeds: { $gt: 0 }, occupancyGender: assignment.gender },
      { $inc: { availableBeds: -1 } }
    );
    if (roomUpdate.modifiedCount !== 1) throw conflict("Room capacity update failed.");
    roomCountUpdated = true;

    const hostelUpdate = await Hostel.updateOne(
      { _id: assignment.hostelId, availableCapacity: { $gt: 0 } },
      { $inc: { availableCapacity: -1 } }
    );
    if (hostelUpdate.modifiedCount !== 1) throw conflict("Hostel capacity update failed.");
    hostelCountUpdated = true;

    // Returns the document as it was BEFORE the update, so we can restore its status on rollback.
    const previous = await Application.findOneAndUpdate(
      { _id: assignment.applicationDocId, status: { $in: PENDING_STATUSES } },
      {
        $set: {
          status: "ALLOCATED",
          assignedHostelId: assignment.hostelId,
          assignedHostelName: assignment.hostelName,
          assignedRoomId: assignment.roomId,
          assignedRoomNumber: assignment.roomNumber,
          assignedBedNumber: String(bed.bedNumber),
          allocatedAt: new Date(),
        },
      },
      { new: false, runValidators: true }
    );
    if (!previous) throw conflict("Application status changed during allocation.");

    return { assignment, room: lockedRoom, bed, previousStatus: previous.status };
  } catch (error) {
    await releaseCounters({ assignment, bed, roomCountUpdated, hostelCountUpdated });
    throw error;
  }
}

/** Fully undo a committed assignment (used when a group member fails). */
async function undoAssignment(committed) {
  const { assignment, bed, previousStatus } = committed;
  await Application.updateOne(
    { _id: assignment.applicationDocId, status: "ALLOCATED", assignedRoomId: assignment.roomId },
    {
      $set: {
        status: previousStatus,
        assignedHostelId: null,
        assignedHostelName: "",
        assignedRoomId: null,
        assignedRoomNumber: "",
        assignedBedNumber: "",
        allocatedAt: null,
      },
    }
  );
  await releaseCounters({ assignment, bed, roomCountUpdated: true, hostelCountUpdated: true });
}

async function sendApprovalEmail(committed) {
  const { assignment, room, bed } = committed;
  try {
    const hostel = { _id: assignment.hostelId, name: assignment.hostelName, code: assignment.hostelCode };
    const isGroup = assignment.bookingMode === "group" || assignment.groupSize > 1;
    const notification = await dispatchRoomAllotmentEmail({
      studentName: assignment.studentName,
      studentRollNumber: assignment.studentRollNumber,
      studentEmail: assignment.studentEmail,
      applicationId: assignment.applicationId,
      hostel,
      room,
      bedNumber: String(bed.bedNumber),
      pref: assignment.preference || {},
      type: isGroup ? "GROUP_BOOKING_APPROVAL" : "BOOKING_APPROVAL",
      bookingLabel: isGroup ? "Group Booking" : "Booking",
    });
    if (notification) {
      await Application.updateOne(
        { _id: assignment.applicationDocId },
        {
          $set: {
            approvalEmail: {
              sent: Boolean(notification.sent),
              mode: notification.mode || "",
              to: notification.to || "",
              subject: notification.subject || "",
              previewUrl: notification.previewUrl || "",
              sentAt: notification.sentAt || new Date(),
            },
          },
        }
      );
    }
    return notification;
  } catch (err) {
    console.error(`[SmartAllocation] Email failed for ${assignment.studentRollNumber}:`, err.message);
    return { sent: false, mode: "failed", reason: err.message };
  }
}

async function commitPlan(plan, { sendEmails = true } = {}) {
  const allocated = [];
  const notAllocated = [...plan.unallocated];

  // Keep plan order; group by commit key.
  const groups = new Map();
  for (const a of plan.assignments) {
    const key = a.commitGroup || a.unitId;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }

  for (const members of groups.values()) {
    const committed = [];
    let failure = null;

    for (const assignment of members) {
      try {
        committed.push(await commitAssignment(assignment));
      } catch (error) {
        failure = error;
        break;
      }
    }

    if (failure) {
      for (const c of committed.reverse()) await undoAssignment(c);
      if (failure.code !== "ALLOCATION_CONFLICT") throw failure;
      for (const a of members) {
        notAllocated.push({
          applicationDocId: a.applicationDocId,
          applicationId: a.applicationId,
          studentRollNumber: a.studentRollNumber,
          studentName: a.studentName,
          tier: a.tier,
          tierLabel: a.tierLabel,
          unitId: a.unitId,
          reason: `${failure.message} ${members.length > 1 ? "The whole group was rolled back so it stays together. " : ""}Re-run allocation to retry.`,
        });
      }
      continue;
    }

    for (const c of committed) {
      const emailNotification = sendEmails ? await sendApprovalEmail(c) : null;
      allocated.push(toResult(c.assignment, String(c.bed.bedNumber), emailNotification));
    }
  }

  return { allocated, notAllocated };
}

function toResult(a, bedNumber, emailNotification = null) {
  return {
    applicationId: a.applicationId,
    studentRollNumber: a.studentRollNumber,
    studentName: a.studentName,
    hostel: a.hostelName,
    hostelCode: a.hostelCode,
    hostelId: a.hostelId,
    roomId: a.roomId,
    roomNumber: a.roomNumber,
    floor: a.floor,
    roomType: a.roomType,
    acType: a.acType,
    bedNumber,
    preferencePriority: a.preferencePriority,
    matchedBy: a.matchedBy,
    tier: a.tier,
    tierLabel: a.tierLabel,
    groupId: a.groupSize > 1 ? a.unitId : null,
    groupSize: a.groupSize,
    keptTogether: a.keptTogether,
    compatibility: a.compatibility,
    roomScore: a.roomScore,
    scoreBreakdown: a.scoreBreakdown,
    roommates: a.roommates,
    reasons: a.reasons,
    emailNotification,
  };
}

/**
 * Floor plan for the dashboard: every floor that received a new student,
 * with all its rooms, current residents and the newcomers.
 */
async function buildFloorMap(allocated) {
  if (!allocated.length) return [];
  const newcomerRolls = new Set(allocated.map((a) => a.studentRollNumber));
  const byRoom = new Map();
  const floorKeys = new Map(); // hostelId|floor -> { hostelId, floor }
  for (const a of allocated) {
    if (!byRoom.has(a.roomId)) byRoom.set(a.roomId, []);
    byRoom.get(a.roomId).push(a);
    floorKeys.set(`${a.hostelId}|${a.floor}`, { hostelId: a.hostelId, floor: a.floor });
  }

  const hostelIds = [...new Set([...floorKeys.values()].map((k) => k.hostelId))];
  const hostels = await Hostel.find({ _id: { $in: hostelIds } }).lean();
  const floorCounts = await Room.aggregate([
    { $match: { hostelId: { $in: hostels.map((h) => h._id) } } },
    { $group: { _id: "$hostelId", top: { $max: "$floor" } } },
  ]);
  const topFloor = new Map(floorCounts.map((f) => [String(f._id), f.top]));
  const rooms = await Room.find({
    $or: [...floorKeys.values()].map((k) => ({ hostelId: k.hostelId, floor: k.floor })),
  }).lean();
  const beds = await Bed.find({ roomId: { $in: rooms.map((r) => r._id) }, isOccupied: true }).lean();
  const residentCount = new Map();
  for (const b of beds) {
    if (newcomerRolls.has(normRoll(b.occupiedBy && b.occupiedBy.rollNumber))) continue;
    const key = String(b.roomId);
    residentCount.set(key, (residentCount.get(key) || 0) + 1);
  }

  return hostels
    .map((h) => {
      const floors = [...floorKeys.values()]
        .filter((k) => k.hostelId === String(h._id))
        .map((k) => k.floor)
        .sort((x, y) => y - x)
        .map((floor) => ({
          floor,
          rooms: rooms
            .filter((r) => String(r.hostelId) === String(h._id) && r.floor === floor)
            .sort((x, y) => String(x.roomNumber).localeCompare(String(y.roomNumber), undefined, { numeric: true }))
            .map((r) => ({
              roomNumber: r.roomNumber,
              acType: r.acType,
              totalBeds: r.totalBeds,
              residents: residentCount.get(String(r._id)) || 0,
              newcomers: (byRoom.get(String(r._id)) || []).map((a) => a.applicationId),
            })),
        }));
      return { hostelCode: h.code, hostelName: h.name, totalFloors: topFloor.get(String(h._id)) || 0, floors };
    })
    .sort((x, y) => x.hostelCode.localeCompare(y.hostelCode, undefined, { numeric: true }));
}

function stripInternal(item) {
  const { applicationDocId, ...rest } = item;
  return rest;
}

async function saveDraft({ status, results, summary, warnings, options, runBy, session }) {
  const { academicYear, semester } = { ...currentSession(), ...session };
  const draft = await AllocationDraft.create({
    academicYear,
    semester,
    status,
    assignments: results.allocated.map((r) => ({
      applicationId: r.applicationId,
      studentRollNumber: r.studentRollNumber,
      studentName: r.studentName,
      hostelName: r.hostel,
      hostelCode: r.hostelCode,
      roomNumber: String(r.roomNumber),
      bedNumber: r.bedNumber || "TBD",
      score: r.roomScore,
      tier: r.tier,
      tierLabel: r.tierLabel,
      preferencePriority: r.preferencePriority,
      matchedBy: r.matchedBy,
      compatibility: r.compatibility,
      groupId: r.groupId || "",
      reasons: r.reasons,
    })),
    unallocated: results.notAllocated.map(stripInternal),
    summary: { ...summary, warnings },
    options,
    runBy: runBy || "",
  });
  return draft;
}

/**
 * Preview: plan only, nothing is written except an audit draft.
 */
async function previewAllocation({ applicationId, options, runBy, session, gender = null } = {}) {
  const plan = await buildPlan({ applicationId, options, gender });
  const results = {
    allocated: plan.assignments.map((a) => toResult(a, "TBD")),
    notAllocated: plan.unallocated.map(stripInternal),
  };
  const draft = await saveDraft({ status: "DRAFT", results, summary: plan.summary, warnings: plan.warnings, options, runBy, session });
  const buildings = await buildFloorMap(results.allocated);
  return { draftId: String(draft._id), summary: plan.summary, warnings: plan.warnings, ...results, buildings };
}

/**
 * Run: plan and commit. Summary counts are recomputed from what was really committed.
 */
async function runAllocation({ applicationId, options, runBy, session, sendEmails = true, gender = null } = {}) {
  const plan = await buildPlan({ applicationId, options, gender });
  const committed = await commitPlan(plan, { sendEmails });
  const results = { allocated: committed.allocated, notAllocated: committed.notAllocated.map(stripInternal) };

  const summary = {
    ...plan.summary,
    allocated: results.allocated.length,
    notAllocated: results.notAllocated.length,
    conflicts: committed.notAllocated.length - plan.unallocated.length,
  };
  const draft = await saveDraft({ status: "PUBLISHED", results, summary, warnings: plan.warnings, options, runBy, session });
  const buildings = await buildFloorMap(results.allocated);
  return { draftId: String(draft._id), summary, warnings: plan.warnings, ...results, buildings };
}

// ─────────────────────────── dashboard overview ───────────────────────────

async function loadPeople(rolls) {
  const list = [...rolls].filter(Boolean);
  const [students, profiles] = await Promise.all([
    Student.find({ rollNumber: { $in: list } }).lean(),
    RoommateProfile.find({ studentRoll: { $in: list }, isActive: { $ne: false } }).lean(),
  ]);
  const studentByRoll = new Map(students.map((x) => [normRoll(x.rollNumber), x]));
  const profileByRoll = new Map(profiles.map((x) => [normRoll(x.studentRoll), x]));
  const people = new Map();
  for (const roll of list) {
    const st = studentByRoll.get(roll);
    people.set(roll, {
      rollNumber: roll,
      year: st && st.year,
      department: st && st.department,
      prefs: (st && st.roommatePreferences) || null,
      profile: profileByRoll.get(roll) || null,
    });
  }
  return people;
}

const ordinal = (n) => `${n}${["th", "st", "nd", "rd"][((n % 100) - 20) % 10] || ["th", "st", "nd", "rd"][n % 100] || "th"}`;

/**
 * Everything the Smart Allocation tab shows when it opens:
 *  - allocated: students who already have a bed (status ALLOCATED)
 *  - proposed:  where every pending student WOULD go (a preview; nothing is booked)
 *  - notAllocated: pending students with no matching bed, with reasons
 *  - buildings: floor map with allocated / proposed / occupied / vacant beds
 * Nothing is written to the database.
 */
async function getOverview({ options = {}, gender = null } = {}) {
  const plan = await buildPlan({ options, gender });
  const proposed = plan.assignments.map((a) => ({ ...toResult(a, "TBD"), status: "PROPOSED" }));
  const current = await Application.find({ status: "ALLOCATED", assignedRoomId: { $ne: null }, ...(gender ? { gender } : {}) }).lean();

  // Rooms that hold allocated or proposed students
  const roomIds = [...new Set([...current.map((a) => String(a.assignedRoomId)), ...proposed.map((p) => String(p.roomId))])];
  const usedRooms = await Room.find({ _id: { $in: roomIds } }).lean();
  const roomById = new Map(usedRooms.map((r) => [String(r._id), r]));

  // Whole floors around them
  const floorKeys = new Map();
  for (const r of usedRooms) floorKeys.set(`${r.hostelId}|${r.floor}`, { hostelId: r.hostelId, floor: r.floor });
  const floorRooms = floorKeys.size ? await Room.find({ $or: [...floorKeys.values()] }).lean() : [];
  const hostelIds = [...new Set(floorRooms.map((r) => String(r.hostelId)))];
  const hostels = await Hostel.find({ _id: { $in: hostelIds } }).lean();
  const hostelById = new Map(hostels.map((h) => [String(h._id), h]));
  const topFloors = await Room.aggregate([
    { $match: { hostelId: { $in: hostels.map((h) => h._id) } } },
    { $group: { _id: "$hostelId", top: { $max: "$floor" } } },
  ]);
  const topFloor = new Map(topFloors.map((f) => [String(f._id), f.top]));

  const beds = await Bed.find({ roomId: { $in: floorRooms.map((r) => r._id) }, isOccupied: true }).sort({ bedNumber: 1 }).lean();
  const bedsByRoom = new Map();
  for (const b of beds) {
    const key = String(b.roomId);
    if (!bedsByRoom.has(key)) bedsByRoom.set(key, []);
    bedsByRoom.get(key).push({ roll: normRoll(b.occupiedBy && b.occupiedBy.rollNumber), name: (b.occupiedBy && b.occupiedBy.name) || "" });
  }

  const people = await loadPeople(new Set([...beds.map((b) => normRoll(b.occupiedBy && b.occupiedBy.rollNumber)), ...proposed.map((p) => p.studentRollNumber)]));

  // Reasons recorded by earlier allocation runs
  const ids = current.map((a) => a.applicationId);
  const drafts = ids.length
    ? await AllocationDraft.find({ status: "PUBLISHED", "assignments.applicationId": { $in: ids } }, { assignments: 1 }).sort({ createdAt: -1 }).lean()
    : [];
  const fromRun = new Map();
  for (const d of drafts) for (const a of d.assignments) if (!fromRun.has(a.applicationId)) fromRun.set(a.applicationId, a);

  const allocated = [];
  for (const app of current) {
    const room = roomById.get(String(app.assignedRoomId));
    if (!room) continue;
    const hostel = hostelById.get(String(room.hostelId)) || {};
    const roll = normRoll(app.studentRollNumber);
    const mates = (bedsByRoom.get(String(room._id)) || []).filter((o) => o.roll !== roll);
    const me = people.get(roll);
    const scores = mates.map((m) => lifestyleCompatibility(me, people.get(m.roll))).filter((c) => c !== null);
    const prefs = [...(app.preferences || [])].sort((a, b) => (a.priority || 0) - (b.priority || 0));
    const prefIndex = prefs.findIndex((p) => String(p.hostelId) === String(room.hostelId) || (p.hostelCode && p.hostelCode === hostel.code));
    const run = fromRun.get(app.applicationId);
    allocated.push({
      status: "ALLOCATED",
      applicationId: app.applicationId,
      studentRollNumber: roll,
      studentName: app.studentName,
      hostel: hostel.name,
      hostelCode: hostel.code,
      hostelId: String(room.hostelId),
      roomId: String(room._id),
      roomNumber: room.roomNumber,
      floor: room.floor,
      roomType: room.roomType,
      acType: room.acType,
      bedNumber: app.assignedBedNumber,
      preferencePriority: prefIndex >= 0 ? prefIndex + 1 : null,
      matchedBy: prefIndex >= 0 ? "PREFERENCE" : "FALLBACK",
      compatibility: scores.length ? Math.round(scores.reduce((x, y) => x + y, 0) / scores.length) : null,
      roommates: mates.map((m) => m.name || m.roll),
      reasons: run && run.reasons && run.reasons.length
        ? run.reasons
        : [prefIndex >= 0 ? `${ordinal(prefIndex + 1)} preference met: ${hostel.code}.` : `Placed in ${hostel.code}.`, "Approved by the warden."],
    });
  }

  // Floor map
  const allocatedByRoom = new Map();
  for (const a of allocated) {
    if (!allocatedByRoom.has(a.roomId)) allocatedByRoom.set(a.roomId, new Map());
    allocatedByRoom.get(a.roomId).set(a.studentRollNumber, a.applicationId);
  }
  const proposedByRoom = new Map();
  for (const p of proposed) {
    if (!proposedByRoom.has(String(p.roomId))) proposedByRoom.set(String(p.roomId), []);
    proposedByRoom.get(String(p.roomId)).push(p.applicationId);
  }
  const buildings = hostels
    .map((h) => {
      const floors = [...floorKeys.values()]
        .filter((k) => String(k.hostelId) === String(h._id))
        .map((k) => k.floor)
        .sort((x, y) => y - x)
        .map((floor) => ({
          floor,
          rooms: floorRooms
            .filter((r) => String(r.hostelId) === String(h._id) && r.floor === floor)
            .sort((x, y) => String(x.roomNumber).localeCompare(String(y.roomNumber), undefined, { numeric: true }))
            .map((r) => {
              const key = String(r._id);
              const mine = allocatedByRoom.get(key) || new Map();
              const slots = (bedsByRoom.get(key) || []).map((o) =>
                mine.has(o.roll) ? { kind: "allocated", id: mine.get(o.roll) } : { kind: "occupied" }
              );
              for (const id of proposedByRoom.get(key) || []) slots.push({ kind: "proposed", id });
              while (slots.length < r.totalBeds) slots.push({ kind: "vacant" });
              return { roomNumber: r.roomNumber, acType: r.acType, slots: slots.slice(0, r.totalBeds) };
            }),
        }));
      return { hostelCode: h.code, hostelName: h.name, genderAllowed: h.genderAllowed, totalFloors: topFloor.get(String(h._id)) || 0, floors };
    })
    .sort((x, y) => x.hostelCode.localeCompare(y.hostelCode, undefined, { numeric: true }));

  // Summary across everyone shown
  const shown = [...allocated, ...proposed];
  const roomOf = new Map(shown.map((x) => [x.studentRollNumber, String(x.roomId)]));
  const friendApps = await Application.find(
    { studentRollNumber: { $in: [...roomOf.keys()] }, friendRollNumbers: { $exists: true, $ne: [] } },
    { studentRollNumber: 1, friendRollNumbers: 1 }
  ).lean();
  const parent = new Map([...roomOf.keys()].map((r) => [r, r]));
  const find = (r) => (parent.get(r) === r ? r : (parent.set(r, find(parent.get(r))), parent.get(r)));
  for (const fa of friendApps) {
    for (const f of fa.friendRollNumbers) {
      const fr = normRoll(f);
      if (parent.has(fr)) parent.set(find(normRoll(fa.studentRollNumber)), find(fr));
    }
  }
  const groups = new Map();
  for (const r of parent.keys()) {
    const root = find(r);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(r);
  }
  const realGroups = [...groups.values()].filter((g) => g.length > 1);
  const together = realGroups.filter((g) => new Set(g.map((r) => roomOf.get(r))).size === 1).length;
  const matches = shown.map((x) => x.compatibility).filter((c) => c !== null && c !== undefined);

  return {
    allocated,
    proposed,
    notAllocated: plan.unallocated.map(stripInternal),
    buildings,
    summary: {
      allocated: allocated.length,
      proposed: proposed.length,
      notAllocated: plan.unallocated.length,
      firstChoicePct: shown.length ? Math.round((shown.filter((x) => x.preferencePriority === 1).length / shown.length) * 100) : null,
      groups: { total: realGroups.length, keptTogether: together },
      averageCompatibility: matches.length ? Math.round(matches.reduce((x, y) => x + y, 0) / matches.length) : null,
    },
  };
}

module.exports = {
  getOverview,
  previewAllocation,
  runAllocation,
  buildPlan,
  commitPlan,
  currentSession,
  PENDING_STATUSES,
};
