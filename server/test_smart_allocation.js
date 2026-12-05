/**
 * SMART ALLOCATION ENGINE — AUTOMATED TEST SUITE
 * ------------------------------------------------
 * Self-contained: starts the API in-process against a SEPARATE test database,
 * re-seeds it, builds test scenarios, and checks the results in MongoDB.
 *
 *   node server/test_smart_allocation.js
 *
 * Uses SMART_ALLOC_TEST_URI (default mongodb://127.0.0.1:27017/hostel_smart_alloc_test).
 * The database name must contain "test" because this script wipes it.
 */

const TEST_URI = process.env.SMART_ALLOC_TEST_URI || "mongodb://127.0.0.1:27017/hostel_smart_alloc_test";
if (!/test/i.test(TEST_URI.split("/").pop() || "")) {
  console.error("Refusing to run: the test database name must contain 'test' because it is wiped.");
  process.exit(1);
}
process.env.MONGODB_URI = TEST_URI;
// Keep the mailer offline: it records approval emails in the EmailLog collection.
delete process.env.SMTP_HOST;

const mongoose = require("mongoose");
const { app, initBackend } = require("./index");
const seedData = require("./seed");
const Application = require("./models/Application");
const Hostel = require("./models/Hostel");
const Room = require("./models/Room");
const Bed = require("./models/Bed");
const Student = require("./models/Student");
const RoommateProfile = require("./models/RoommateProfile");
const AllocationDraft = require("./models/AllocationDraft");
const { buildPlan, commitPlan } = require("./services/smartAllocation");

let BASE_URL = "";
let passed = 0;

function assert(condition, message) {
  if (!condition) {
    console.error(`❌ FAILED: ${message}`);
    process.exitCode = 1;
    throw new Error(message);
  }
  passed += 1;
  console.log(`✅ PASSED: ${message}`);
}

async function request(method, path, body = null, token = null) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE_URL}${path}`, { method, headers, body: body ? JSON.stringify(body) : null });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// ─────────────── fixtures ───────────────

let appCounter = 0;
async function makeStudent({ roll, name, gender = "Male", cgpa = 8, year = 2, department = "Computer Science", profile = null }) {
  await Student.create({ rollNumber: roll, name, email: `${roll}@student.lpu.co.in`, department, year, gender, cgpa });
  if (profile) {
    await RoommateProfile.create({ studentRoll: roll, studentName: name, gender, department, year, cgpa, ...profile });
  }
}

async function makeApplication({ roll, prefs, friends = [], special = "", status = "SUBMITTED", submittedAt }) {
  const student = await Student.findOne({ rollNumber: roll }).lean();
  const preferences = [];
  for (let i = 0; i < prefs.length; i++) {
    const [code, roomType, acPreference] = prefs[i];
    const hostel = await Hostel.findOne({ code }).lean();
    preferences.push({ hostelId: hostel._id, hostelCode: hostel.code, hostelName: hostel.name, roomType, acPreference, priority: i + 1 });
  }
  appCounter += 1;
  return Application.create({
    applicationId: `APP-TEST-${String(appCounter).padStart(4, "0")}`,
    studentRollNumber: roll,
    studentName: student.name,
    studentEmail: student.email,
    department: student.department,
    year: student.year,
    gender: student.gender,
    cgpa: student.cgpa,
    preferences,
    specialAccommodations: special,
    bookingMode: friends.length ? "group" : "individual",
    friendRollNumbers: friends,
    status,
    submittedAt: submittedAt || new Date(Date.now() - (1000 - appCounter) * 1000),
  });
}

/** Occupy every free bed of a hostel except the beds listed in keep (roomNumber -> beds to keep free). */
async function fillHostel(code, keep = {}) {
  const hostel = await Hostel.findOne({ code });
  const rooms = await Room.find({ hostelId: hostel._id });
  let n = 0;
  for (const room of rooms) {
    const keepFree = keep[room.roomNumber] || 0;
    const freeBeds = await Bed.find({ roomId: room._id, isOccupied: false }).sort({ bedNumber: 1 });
    const toFill = freeBeds.slice(0, Math.max(0, freeBeds.length - keepFree));
    for (const bed of toFill) {
      n += 1;
      bed.isOccupied = true;
      bed.occupiedBy = { rollNumber: `FILL${code}${n}`, name: `Filler ${n}`, department: "Civil", gender: hostel.genderAllowed };
      await bed.save();
    }
    room.availableBeds = freeBeds.length - toFill.length;
    await room.save();
  }
  await resyncHostel(hostel._id);
}

async function resyncHostel(hostelId) {
  const [t] = await Room.aggregate([{ $match: { hostelId } }, { $group: { _id: null, a: { $sum: "$availableBeds" } } }]);
  await Hostel.updateOne({ _id: hostelId }, { $set: { availableCapacity: t ? t.a : 0 } });
}

/** Put a resident (with optional profile) into a free bed of a given room. */
async function addResident(code, roomNumber, student) {
  const hostel = await Hostel.findOne({ code });
  const room = await Room.findOne({ hostelId: hostel._id, roomNumber });
  await makeStudent(student);
  const bed = await Bed.findOne({ roomId: room._id, isOccupied: false }).sort({ bedNumber: 1 });
  bed.isOccupied = true;
  bed.occupiedBy = { rollNumber: student.roll, name: student.name, department: student.department || "Computer Science", gender: student.gender || "Male" };
  await bed.save();
  room.availableBeds -= 1;
  room.occupancyGender = student.gender || "Male";
  await room.save();
  await resyncHostel(hostel._id);
  return room;
}

async function freeRoom(code, roomNumber) {
  const hostel = await Hostel.findOne({ code });
  const room = await Room.findOne({ hostelId: hostel._id, roomNumber });
  await Bed.updateMany({ roomId: room._id }, { $set: { isOccupied: false }, $unset: { occupiedBy: 1 } });
  room.availableBeds = room.totalBeds;
  room.occupancyGender = null;
  await room.save();
  await resyncHostel(hostel._id);
  return room;
}

async function allocationOf(roll) {
  return Application.findOne({ studentRollNumber: roll }).lean();
}

async function checkInventoryConsistency(label) {
  const hostels = await Hostel.find().lean();
  for (const h of hostels) {
    const rooms = await Room.find({ hostelId: h._id }).lean();
    const roomFree = rooms.reduce((s, r) => s + r.availableBeds, 0);
    const bedFree = await Bed.countDocuments({ hostelId: h._id, isOccupied: false });
    if (roomFree !== bedFree || h.availableCapacity !== roomFree) {
      assert(false, `${label}: ${h.code} counters out of sync (hostel=${h.availableCapacity}, rooms=${roomFree}, beds=${bedFree})`);
    }
  }
  const dupes = await Bed.aggregate([
    { $match: { isOccupied: true } },
    { $group: { _id: "$occupiedBy.rollNumber", n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
  ]);
  assert(dupes.length === 0, `${label}: hostel/room/bed counters consistent and no student holds two beds`);
}

// ─────────────── tests ───────────────

async function run() {
  await initBackend();
  await seedData();
  await Application.deleteMany({});
  await RoommateProfile.deleteMany({});
  await AllocationDraft.deleteMany({});

  const server = app.listen(0);
  BASE_URL = `http://127.0.0.1:${server.address().port}/api`;

  console.log("================================================================");
  console.log(" SMART ALLOCATION ENGINE — TEST SUITE");
  console.log("================================================================\n");

  const login = await request("POST", "/admin-auth/login", { email: "admin_lpu", password: "adminpassword" });
  const adminToken = login.data.token || login.data.data?.token;
  assert(Boolean(adminToken), "Admin can log in");

  // Scenario set-up --------------------------------------------------------
  const quiet = { sleepSchedule: "10PM-6AM", studyHabits: "Intensive", cleanliness: "Very Clean", guestFrequency: "Rarely", musicPreference: "Quiet", interests: ["Coding", "Reading"] };
  const loud = { sleepSchedule: "3AM-11AM", studyHabits: "Relaxed", cleanliness: "Relaxed", guestFrequency: "Frequently", musicPreference: "Loud", interests: ["Gaming", "Parties"] };

  // BH-3: one room with a quiet resident, rest of BH-3 empty rooms as seeded.
  const bh3 = await Hostel.findOne({ code: "BH-3" }).lean();
  const bh3Free = await Room.find({ hostelId: bh3._id, availableBeds: 4, acType: "AC" }).sort({ floor: 1, roomNumber: 1 }).lean();
  const quietRoom = await addResident("BH-3", bh3Free[0].roomNumber, { roll: "30000001", name: "Quiet Resident", profile: quiet });

  // BH-2: free one accessible ground-floor room for the PwD test.
  const pwdRoom = await freeRoom("BH-2", "101");

  // BH-6: only one AC bed left in the whole hostel (CGPA tie-break test).
  await fillHostel("BH-6", { "910": 0, "905": 1 });

  // Students & applications
  await makeStudent({ roll: "40000001", name: "Quiet Coder", cgpa: 8.0, profile: quiet });
  await makeStudent({ roll: "40000002", name: "Party Gamer", cgpa: 8.9, profile: loud });
  await makeApplication({ roll: "40000001", prefs: [["BH-3", "Quad", "AC"]] });
  await makeApplication({ roll: "40000002", prefs: [["BH-3", "Quad", "AC"]] });

  await makeStudent({ roll: "40000003", name: "Wheelchair User", cgpa: 6.5 });
  await makeApplication({ roll: "40000003", prefs: [["BH-1", "Quad", "AC"], ["BH-2", "Quad", "Either"]], special: "Wheelchair user, needs ground floor" });

  for (const [roll, name, cgpa] of [["40000011", "Group Lead", 7.0], ["40000012", "Group Two", 9.0], ["40000013", "Group Three", 8.0]]) {
    await makeStudent({ roll, name, cgpa });
  }
  await makeApplication({ roll: "40000011", prefs: [["BH-5", "Quad", "AC"]], friends: ["40000012", "40000013"] });
  await makeApplication({ roll: "40000012", prefs: [["BH-9", "Quad", "Non-AC"]] });
  await makeApplication({ roll: "40000013", prefs: [["BH-9", "Quad", "Non-AC"]] });

  const bigGroup = ["40000021", "40000022", "40000023", "40000024", "40000025", "40000026"];
  for (let i = 0; i < bigGroup.length; i++) await makeStudent({ roll: bigGroup[i], name: `Big Group ${i + 1}`, cgpa: 7 + i / 10 });
  await makeApplication({ roll: bigGroup[0], prefs: [["BH-7", "Quad", "AC"]], friends: bigGroup.slice(1) });
  for (const r of bigGroup.slice(1)) await makeApplication({ roll: r, prefs: [["BH-7", "Quad", "AC"]] });

  await makeStudent({ roll: "40000031", name: "Waiting For Friend", cgpa: 7.7 });
  await makeApplication({ roll: "40000031", prefs: [["BH-8", "Quad", "AC"]], friends: ["49999999"] });

  await makeStudent({ roll: "40000041", name: "Topper", cgpa: 9.6 });
  await makeStudent({ roll: "40000042", name: "Average", cgpa: 7.1 });
  await makeApplication({ roll: "40000042", prefs: [["BH-6", "Quad", "AC"]] }); // submitted first
  await makeApplication({ roll: "40000041", prefs: [["BH-6", "Quad", "AC"]] });

  await makeStudent({ roll: "40000051", name: "Single Seeker", cgpa: 8.2 });
  await makeApplication({ roll: "40000051", prefs: [["BH-4", "Single", "AC"]] });

  await makeStudent({ roll: "40000061", name: "Upper Floor Fan", cgpa: 7.4, profile: { ...quiet, floorPreference: "Upper (7-9)" } });
  await makeApplication({ roll: "40000061", prefs: [["BH-1", "Quad", "Either"]] });

  await makeStudent({ roll: "40000071", name: "Girl Student", gender: "Female", cgpa: 8.8 });
  await makeApplication({ roll: "40000071", prefs: [["GH-2", "Quad", "AC"]] });

  await makeStudent({ roll: "40000081", name: "Mixed Gender Friend", gender: "Female", cgpa: 8.0 });
  await makeStudent({ roll: "40000082", name: "Boy Friend", cgpa: 8.0 });
  await makeApplication({ roll: "40000082", prefs: [["BH-8", "Quad", "Non-AC"]], friends: ["40000081"] });
  await makeApplication({ roll: "40000081", prefs: [["GH-1", "Quad", "AC"]] });

  // 1. Security ----------------------------------------------------------------
  console.log("\n--- [1] Access control ---");
  const noToken = await request("POST", "/allocations/preview", {});
  assert(noToken.status === 401, `Preview without admin token is rejected (${noToken.status})`);
  const badId = await request("POST", "/allocations/run", { applicationId: 123 }, adminToken);
  assert(badId.status === 400, "Run rejects a non-string applicationId (400)");
  const engine = await request("GET", "/allocations/engine", null, adminToken);
  assert(engine.status === 200 && engine.data.data.tiers.length === 8, "GET /allocations/engine lists 8 tiers");

  // 2. Preview -----------------------------------------------------------------
  console.log("\n--- [2] Preview (dry run) changes nothing ---");
  const freeBefore = await Bed.countDocuments({ isOccupied: false });
  const preview = await request("POST", "/allocations/preview", {}, adminToken);
  assert(preview.status === 200 && preview.data.success, `Preview succeeded: ${preview.data.message}`);
  assert((await Bed.countDocuments({ isOccupied: false })) === freeBefore, "Preview reserved no beds");
  assert((await Application.countDocuments({ status: "ALLOCATED" })) === 0, "Preview allocated no applications");
  const draft = await AllocationDraft.findById(preview.data.data.draftId).lean();
  assert(draft && draft.status === "DRAFT" && draft.assignments.length === preview.data.data.allocated.length, "Preview saved as an AllocationDraft (DRAFT) for audit");
  const dry = await request("POST", "/allocations/run", { dryRun: true }, adminToken);
  assert(dry.data.dryRun === true && dry.data.data.allocated.length === preview.data.data.allocated.length, "run with dryRun:true behaves like preview");

  // 3. Real run -----------------------------------------------------------------
  console.log("\n--- [3] Run allocation ---");
  const runRes = await request("POST", "/allocations/run", {}, adminToken);
  assert(runRes.status === 200 && runRes.data.success, `Run succeeded: ${runRes.data.message}`);
  const data = runRes.data.data;
  assert(Array.isArray(data.allocated) && Array.isArray(data.notAllocated), "Response keeps the dashboard's { allocated, notAllocated } shape");
  assert(
    data.allocated.length === preview.data.data.allocated.length,
    `Run matches the preview (${data.allocated.length} allocated)`
  );
  const byRoll = Object.fromEntries(data.allocated.map((a) => [a.studentRollNumber, a]));

  // Compatibility
  const qc = await allocationOf("40000001");
  const pg = await allocationOf("40000002");
  assert(String(qc.assignedRoomId) === String(quietRoom._id), `Quiet Coder joined the quiet resident's room ${quietRoom.roomNumber} (compatibility ${byRoll["40000001"].compatibility}%)`);
  assert(String(pg.assignedRoomId) !== String(quietRoom._id), `Party Gamer kept out of the quiet room despite higher CGPA (got room ${pg.assignedRoomNumber})`);

  // PwD
  const pwd = await allocationOf("40000003");
  assert(String(pwd.assignedRoomId) === String(pwdRoom._id), `Wheelchair user got accessible ground-floor room BH-2/${pwd.assignedRoomNumber} (BH-1 had none free)`);
  assert(byRoll["40000003"].tier === 1 && byRoll["40000003"].preferencePriority === 2, "PwD student was Tier 1 and matched on 2nd preference");

  // Complete group
  const g = await Promise.all(["40000011", "40000012", "40000013"].map(allocationOf));
  assert(g.every((x) => x.status === "ALLOCATED") && new Set(g.map((x) => String(x.assignedRoomId))).size === 1, `Group of 3 shares one room (${g[0].assignedHostelName} ${g[0].assignedRoomNumber}), using the leader's preference`);
  assert(byRoll["40000011"].tier === 2, "Complete group is Tier 2");

  // Large group
  const big = await Promise.all(bigGroup.map(allocationOf));
  const bigRooms = await Room.find({ _id: { $in: big.map((x) => x.assignedRoomId) } }).lean();
  assert(big.every((x) => x.status === "ALLOCATED") && new Set(bigRooms.map((r) => r.floor)).size === 1 && bigRooms.length >= 2, `Group of 6 placed on one floor (floor ${bigRooms[0].floor}) across ${new Set(bigRooms.map(String)).size === 0 ? 0 : new Set(big.map((x) => String(x.assignedRoomId))).size} rooms`);
  assert(byRoll[bigGroup[0]].tier === 3, "Group larger than a room is Tier 3");

  // Friend missing
  assert(byRoll["40000031"] && byRoll["40000031"].reasons.some((r) => r.includes("49999999")), "Student whose friend hasn't applied is allocated and the reason names the friend");

  // CGPA tie-break
  const topper = await allocationOf("40000041");
  const average = await allocationOf("40000042");
  assert(topper.status === "ALLOCATED" && average.status !== "ALLOCATED", "Last AC bed in BH-6 went to the higher CGPA (9.6) even though 7.1 applied first");
  assert(data.notAllocated.some((n) => n.studentRollNumber === "40000042" && /BH-6/.test(n.reason)), "Not-allocated reason explains the unmet preference");

  // Single room that doesn't exist
  assert(data.notAllocated.some((n) => n.studentRollNumber === "40000051"), "Request for a Single room (none exist) is not force-allocated");

  // Floor preference
  const upper = await allocationOf("40000061");
  const upperRoom = await Room.findById(upper.assignedRoomId).lean();
  assert(upperRoom.floor >= 7, `Floor preference "Upper" met (floor ${upperRoom.floor})`);
  assert(byRoll["40000061"].tier === 4, "Floor-preference student is Tier 4");

  // Gender
  const girl = await allocationOf("40000071");
  assert(girl.assignedHostelName === "Girls Hostel 2", "Girl allocated to her Girls Hostel preference");
  const mixedA = await allocationOf("40000081");
  const mixedB = await allocationOf("40000082");
  assert(/Girls/.test(mixedA.assignedHostelName) && /Boys/.test(mixedB.assignedHostelName), "Cross-gender 'friends' are never put together");
  const roomGenders = await Bed.aggregate([
    { $match: { isOccupied: true } },
    { $group: { _id: "$roomId", g: { $addToSet: "$occupiedBy.gender" } } },
    { $match: { "g.1": { $exists: true } } },
  ]);
  assert(roomGenders.length === 0, "No room contains mixed genders");

  await checkInventoryConsistency("After run");

  const published = await AllocationDraft.findById(data.draftId).lean();
  assert(published.status === "PUBLISHED" && published.assignments.every((a) => a.bedNumber !== "TBD"), "Run recorded as PUBLISHED with real bed numbers");
  const history = await request("GET", "/allocations/drafts", null, adminToken);
  assert(history.data.count >= 3, `Allocation history lists previews and runs (${history.data.count})`);

  // Overview (what the dashboard tab loads on open)
  const freeBeforeOverview = await Bed.countDocuments({ isOccupied: false });
  const ov = await request("GET", "/allocations/overview", null, adminToken);
  const allocatedCount = await Application.countDocuments({ status: "ALLOCATED" });
  assert(ov.status === 200 && ov.data.data.allocated.length === allocatedCount, `Overview lists all ${allocatedCount} allocated students on open`);
  const slots = ov.data.data.buildings.flatMap((b) => b.floors.flatMap((f) => f.rooms.flatMap((r) => r.slots)));
  assert(slots.filter((x) => x.kind === "allocated").length === allocatedCount, "Every allocated student appears as a bed on the floor map");
  assert((await Bed.countDocuments({ isOccupied: false })) === freeBeforeOverview, "Opening the overview books nothing");

  // 4. Fallback option -----------------------------------------------------------
  console.log("\n--- [4] Fallback to any hostel ---");
  const fb = await request("POST", "/allocations/run", { fallbackToAnyHostel: true }, adminToken);
  const single = await allocationOf("40000051");
  assert(single.status === "ALLOCATED" && fb.data.data.allocated.find((a) => a.studentRollNumber === "40000051").matchedBy === "FALLBACK", `With fallbackToAnyHostel, Single Seeker placed in ${single.assignedHostelName} ${single.assignedRoomNumber} (flagged FALLBACK)`);

  // 5. Group rollback --------------------------------------------------------------
  console.log("\n--- [5] All-or-nothing group commit ---");
  for (const [roll, name] of [["40000091", "Roll Back A"], ["40000092", "Roll Back B"], ["40000093", "Roll Back C"]]) {
    await makeStudent({ roll, name, cgpa: 8 });
  }
  await makeApplication({ roll: "40000091", prefs: [["BH-9", "Quad", "AC"]], friends: ["40000092", "40000093"] });
  await makeApplication({ roll: "40000092", prefs: [["BH-9", "Quad", "AC"]] });
  await makeApplication({ roll: "40000093", prefs: [["BH-9", "Quad", "AC"]] });
  const plan = await buildPlan({});
  const target = plan.assignments.find((a) => a.studentRollNumber === "40000091");
  // Someone grabs 2 beds of that room after planning, so only 1 of 3 fits.
  const stolen = await Bed.find({ roomId: target.roomId, isOccupied: false }).sort({ bedNumber: 1 }).limit(target.groupSize - 1);
  for (const b of stolen) {
    b.isOccupied = true;
    b.occupiedBy = { rollNumber: `THIEF${b.bedNumber}`, name: "Manual Approval", department: "x", gender: "Male" };
    await b.save();
  }
  await Room.updateOne({ _id: target.roomId }, { $inc: { availableBeds: -stolen.length } });
  await resyncHostel(new mongoose.Types.ObjectId(target.hostelId));
  const result = await commitPlan(plan, { sendEmails: false });
  const rb = await Promise.all(["40000091", "40000092", "40000093"].map(allocationOf));
  assert(rb.every((x) => x.status === "SUBMITTED" && !x.assignedRoomId), "When a group member's bed is taken mid-run, the whole group is rolled back to SUBMITTED");
  assert(result.notAllocated.filter((n) => n.studentRollNumber.startsWith("4000009")).length === 3, "All 3 group members reported as not allocated with a conflict reason");
  await checkInventoryConsistency("After rollback");

  // 6. Concurrent runs --------------------------------------------------------------
  console.log("\n--- [6] Concurrent runs ---");
  for (let i = 0; i < 12; i++) {
    const roll = String(41000000 + i);
    await makeStudent({ roll, name: `Rush ${i}`, cgpa: 6 + (i % 4) });
    await makeApplication({ roll, prefs: [["BH-4", "Quad", i % 2 ? "AC" : "Non-AC"]] });
  }
  const [r1, r2] = await Promise.all([
    request("POST", "/allocations/run", {}, adminToken),
    request("POST", "/allocations/run", {}, adminToken),
  ]);
  assert([r1.status, r2.status].includes(200) && [r1.status, r2.status].every((s) => s === 200 || s === 409), `Two simultaneous runs: statuses ${r1.status} / ${r2.status}`);
  await checkInventoryConsistency("After concurrent runs");

  // 7. Separate boys / girls wardens ------------------------------------------------------
  console.log("\n--- [7] Boys and girls hostel wardens ---");
  await makeStudent({ roll: "42000001", name: "Warden Test Boy", cgpa: 8 });
  await makeStudent({ roll: "42000002", name: "Warden Test Girl", gender: "Female", cgpa: 8 });
  await makeApplication({ roll: "42000001", prefs: [["BH-9", "Quad", "Non-AC"]] });
  await makeApplication({ roll: "42000002", prefs: [["GH-3", "Quad", "AC"]] });
  const loginAs = async (email) => {
    const r = await request("POST", "/admin-auth/login", { email, password: "adminpassword" });
    return r.data.token || r.data.data?.token;
  };
  const bhToken = await loginAs("warden_bh");
  const ghToken = await loginAs("warden_gh");
  const bhView = await request("GET", "/allocations/overview", null, bhToken);
  const bhAll = [...bhView.data.data.allocated, ...bhView.data.data.proposed];
  assert(bhView.data.data.scope.gender === "Male" && bhAll.length > 0 && bhAll.every((x) => /^BH/.test(x.hostelCode)), "Boys warden only sees boys hostels");
  const ghView = await request("GET", "/allocations/overview", null, ghToken);
  const ghAll = [...ghView.data.data.allocated, ...ghView.data.data.proposed];
  assert(ghAll.length > 0 && ghAll.every((x) => /^GH/.test(x.hostelCode)), "Girls warden only sees girls hostels");
  await request("POST", "/allocations/run", {}, bhToken);
  assert((await allocationOf("42000001")).status === "ALLOCATED" && (await allocationOf("42000002")).status === "SUBMITTED", "Boys warden's Allocate books only boys; the pending girl is untouched");
  await request("POST", "/allocations/run", {}, ghToken);
  assert((await allocationOf("42000002")).status === "ALLOCATED", "Girls warden then allocates the girl");
  await checkInventoryConsistency("After warden runs");

  // 8. Whole admin panel is scoped per warden -------------------------------------------
  console.log("\n--- [8] Admin panel scoped per warden ---");
  const hostelsFor = async (tok) => (await request("GET", "/hostels", null, tok)).data.data;
  const [bhH, ghH, allH] = [await hostelsFor(bhToken), await hostelsFor(ghToken), await hostelsFor(adminToken)];
  assert(bhH.length === 9 && bhH.every((h) => h.genderAllowed === "Male"), `warden_bh sees 9 boys hostels (${bhH.length})`);
  assert(ghH.length === 3 && ghH.every((h) => h.genderAllowed === "Female"), `warden_gh sees 3 girls hostels (${ghH.length})`);
  assert(allH.length === 12, `admin_lpu sees all 12 hostels (${allH.length})`);
  const sumRooms = (list) => list.reduce((x, h) => x + h.totalRooms, 0);
  assert(sumRooms(bhH) === 810 && sumRooms(ghH) === 270 && sumRooms(allH) === 1080, "Total rooms follow the warden (810 / 270 / 1080)");
  const appsFor = async (tok) => (await request("GET", "/applications", null, tok)).data.data;
  const [bhA, ghA, allA] = [await appsFor(bhToken), await appsFor(ghToken), await appsFor(adminToken)];
  assert(bhA.every((a) => a.gender === "Male") && ghA.every((a) => a.gender === "Female") && bhA.length + ghA.length === allA.length, `Boys' applications go to warden_bh (${bhA.length}), girls' to warden_gh (${ghA.length}), both to admin_lpu (${allA.length})`);
  const girlApp = ghA[0];
  const cross = await request("PATCH", `/applications/${girlApp._id}/status`, { status: "UNDER_REVIEW" }, bhToken);
  assert(cross.status === 403, "warden_bh cannot change a girl's application (403)");
  const ghHostelRooms = await request("GET", `/hostels/${ghH[0]._id}/rooms`, null, bhToken);
  assert(ghHostelRooms.status === 403, "warden_bh cannot open a girls hostel's rooms (403)");
  const heat = await request("GET", "/stats/heatmap", null, ghToken);
  assert(heat.data.data.every((h) => h.genderAllowed === "Female" || /^GH/.test(h.code)), "Heatmap for warden_gh only has girls hostels");

  // 9. Rejection reasons ------------------------------------------------------------------
  console.log("\n--- [9] Rejection reasons ---");
  await makeStudent({ roll: "43000001", name: "Reject Me", cgpa: 6 });
  const rApp = await makeApplication({ roll: "43000001", prefs: [["BH-2", "Quad", "AC"]] });
  const noReason = await request("PATCH", `/applications/${rApp._id}/status`, { status: "REJECTED" }, bhToken);
  assert(noReason.status === 400, "Rejecting without a reason is refused (400)");
  const otherNoNote = await request("PATCH", `/applications/${rApp._id}/status`, { status: "REJECTED", rejectionReason: "Other" }, bhToken);
  assert(otherNoNote.status === 400, "'Other' without a description is refused (400)");
  const rej = await request("PATCH", `/applications/${rApp._id}/status`, { status: "REJECTED", rejectionReason: "Hostel fee not paid", rejectionNote: "Fee receipt not uploaded" }, bhToken);
  const saved = await allocationOf("43000001");
  assert(rej.status === 200 && saved.status === "REJECTED" && saved.rejectionReason === "Hostel fee not paid" && saved.rejectionNote === "Fee receipt not uploaded", "Rejection saves the reason and description");
  const reasons = await request("GET", "/applications/rejection-reasons");
  assert(reasons.data.data.includes("Other") && reasons.data.data.length >= 5, "Reason list is available for the dropdown");

  console.log(`\n================================================================`);
  console.log(` ${passed} checks passed`);
  console.log("================================================================");
  server.close();
}

run()
  .catch((err) => {
    if (!process.exitCode) {
      console.error(err);
      process.exitCode = 1;
    }
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
    process.exit(process.exitCode || 0);
  });
