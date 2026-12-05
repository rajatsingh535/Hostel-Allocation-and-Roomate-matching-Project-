/**
 * SMART ALLOCATION DEMO DATA
 * --------------------------
 * Adds a realistic batch of pending applications (with roommate profiles and
 * group bookings) so the Smart Allocation tab has something to show.
 *
 *   npm run seed:allocation-demo
 *
 * Safe to re-run: it only removes its own demo students (roll numbers
 * 12350001–12350099), frees any beds they hold, and recreates them.
 * Default login password for demo students: password123
 */

const bcrypt = require("bcryptjs");
const { connectDB } = require("./db");
const Application = require("./models/Application");
const Hostel = require("./models/Hostel");
const Room = require("./models/Room");
const Bed = require("./models/Bed");
const Student = require("./models/Student");
const Auth = require("./models/Auth");
const RoommateProfile = require("./models/RoommateProfile");

const DEMO_ROLL = /^1235\d{4}$/;
const isDemoRoll = (roll) => DEMO_ROLL.test(roll) && Number(roll) >= 12350001 && Number(roll) <= 12350099;

const QUIET = { sleepSchedule: "10PM-6AM", wakeUpTime: "6AM", studyHabits: "Intensive", cleanliness: "Very Clean", guestFrequency: "Rarely", musicPreference: "Quiet" };
const BALANCED = { sleepSchedule: "11PM-7AM", wakeUpTime: "7AM", studyHabits: "Moderate", cleanliness: "Clean", guestFrequency: "Occasionally", musicPreference: "Low Volume" };
const NIGHT_OWL = { sleepSchedule: "2AM-10AM", wakeUpTime: "10AM", studyHabits: "Relaxed", cleanliness: "Relaxed", guestFrequency: "Frequently", musicPreference: "Loud" };

// [roll, name, gender, dept, year, cgpa, profile|null, prefs[[code, type, ac]], friends[], special]
const DEMO = [
  ["12350001", "Rohan Malhotra", "Male", "Computer Science", 2, 8.7, { ...BALANCED, interests: ["Coding", "Cricket"] }, [["BH-1", "Quad", "AC"], ["BH-3", "Quad", "AC"]], ["12350002", "12350003"], ""],
  ["12350002", "Karan Bedi", "Male", "Computer Science", 2, 8.1, { ...BALANCED, interests: ["Coding", "Music"] }, [["BH-1", "Quad", "AC"]], [], ""],
  ["12350003", "Vikram Rao", "Male", "Electronics", 2, 7.6, null, [["BH-1", "Quad", "AC"]], [], ""],
  ["12350004", "Aman Khanna", "Male", "Mechanical Engineering", 3, 7.9, null, [["BH-3", "Quad", "Non-AC"]], ["12350099"], ""],
  ["12350005", "Harsh Vardhan", "Male", "Civil Engineering", 1, 7.2, null, [["BH-3", "Quad", "AC"]], [], "Wheelchair user — needs a ground-floor accessible room"],
  ["12350006", "Ishaan Gupta", "Male", "Computer Science", 3, 9.3, { ...QUIET, interests: ["Reading", "Coding", "Chess"], quietZone: true }, [["BH-1", "Quad", "AC"], ["BH-5", "Quad", "AC"]], [], ""],
  ["12350007", "Nikhil Jain", "Male", "Information Technology", 3, 8.4, { ...QUIET, interests: ["Chess", "Reading"] }, [["BH-1", "Quad", "AC"]], [], ""],
  ["12350008", "Sahil Arora", "Male", "Business Administration", 2, 8.9, { ...NIGHT_OWL, interests: ["Gaming", "Football"] }, [["BH-1", "Quad", "AC"]], [], ""],
  ["12350009", "Dev Chauhan", "Male", "Business Administration", 2, 7.4, { ...NIGHT_OWL, interests: ["Gaming", "Movies"] }, [["BH-1", "Quad", "AC"]], [], ""],
  ["12350010", "Arnav Sinha", "Male", "Computer Science", 1, 8.0, { ...BALANCED, interests: ["Photography"], floorPreference: "Upper (7-9)" }, [["BH-5", "Quad", "Either"]], [], ""],
  ["12350011", "Yash Thakur", "Male", "Electrical Engineering", 4, 6.8, null, [["BH-2", "Quad", "AC"]], [], ""],
  ["12350012", "Manav Sethi", "Male", "Electrical Engineering", 4, 8.6, null, [["BH-2", "Quad", "AC"]], [], ""],
  ["12350013", "Ritika Sharma", "Female", "Computer Science", 2, 9.1, { ...QUIET, interests: ["Reading", "Art"] }, [["GH-1", "Quad", "AC"]], ["12350014"], ""],
  ["12350014", "Meera Iyer", "Female", "Computer Science", 2, 8.8, { ...QUIET, interests: ["Art", "Music"] }, [["GH-1", "Quad", "AC"]], [], ""],
  ["12350015", "Tanya Kapoor", "Female", "Fashion Design", 1, 7.7, { ...NIGHT_OWL, interests: ["Dance", "Movies"] }, [["GH-1", "Quad", "AC"], ["GH-2", "Quad", "AC"]], [], ""],
  ["12350016", "Pooja Nair", "Female", "Biotechnology", 3, 8.2, null, [["GH-2", "Single", "AC"]], [], ""],
];

async function removeOldDemo() {
  const beds = await Bed.find({ isOccupied: true, "occupiedBy.rollNumber": { $in: DEMO.map((d) => d[0]) } });
  for (const bed of beds) {
    if (!isDemoRoll(bed.occupiedBy.rollNumber)) continue;
    await Bed.updateOne({ _id: bed._id }, { $set: { isOccupied: false }, $unset: { occupiedBy: 1 } });
    await Room.updateOne({ _id: bed.roomId }, { $inc: { availableBeds: 1 } });
    await Hostel.updateOne({ _id: bed.hostelId }, { $inc: { availableCapacity: 1 } });
    if ((await Bed.countDocuments({ roomId: bed.roomId, isOccupied: true })) === 0) {
      await Room.updateOne({ _id: bed.roomId }, { $set: { occupancyGender: null } });
    }
  }
  const rolls = DEMO.map((d) => d[0]);
  await Promise.all([
    Application.deleteMany({ studentRollNumber: { $in: rolls } }),
    Student.deleteMany({ rollNumber: { $in: rolls } }),
    Auth.deleteMany({ rollNumber: { $in: rolls } }),
    RoommateProfile.deleteMany({ studentRoll: { $in: rolls } }),
  ]);
  return beds.length;
}

async function seedAllocationDemo() {
  await connectDB();
  const freed = await removeOldDemo();
  const hostels = new Map((await Hostel.find().lean()).map((h) => [h.code, h]));
  const passwordHash = await bcrypt.hash("password123", 10);
  const base = Date.now() - DEMO.length * 60000;

  for (let i = 0; i < DEMO.length; i++) {
    const [roll, name, gender, department, year, cgpa, profile, prefs, friends, special] = DEMO[i];
    const email = `${name.toLowerCase().replace(/\s+/g, ".")}@student.lpu.co.in`;
    await Student.create({ rollNumber: roll, name, email, department, year, gender, cgpa });
    await Auth.create({ rollNumber: roll, passwordHash });
    if (profile) {
      await RoommateProfile.create({ studentRoll: roll, studentName: name, studentEmail: email, gender, department, year, cgpa, ...profile, lookingForRoommate: true });
    }
    const preferences = prefs.map(([code, roomType, acPreference], p) => {
      const h = hostels.get(code);
      if (!h) throw new Error(`Hostel ${code} not found — run "npm run seed" first.`);
      return { hostelId: h._id, hostelCode: h.code, hostelName: h.name, roomType, acPreference, priority: p + 1 };
    });
    await Application.create({
      applicationId: `APP-DEMO-${roll.slice(-3)}`,
      studentRollNumber: roll,
      studentName: name,
      studentEmail: email,
      department,
      year,
      gender,
      cgpa,
      preferences,
      specialAccommodations: special,
      bookingMode: friends.length ? "group" : "individual",
      friendRollNumbers: friends,
      status: i % 3 === 0 ? "UNDER_REVIEW" : "SUBMITTED",
      submittedAt: new Date(base + i * 60000),
    });
  }

  console.log(`[Demo] Freed ${freed} bed(s) from a previous demo run.`);
  console.log(`[Demo] Created ${DEMO.length} pending applications with roommate profiles and group bookings.`);
  console.log("[Demo] Open the admin dashboard → Smart Allocation → Preview.");
}

module.exports = seedAllocationDemo;

if (require.main === module) {
  seedAllocationDemo()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("[Demo] Failed:", err);
      process.exit(1);
    });
}
