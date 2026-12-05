/**
 * Smart Allocation Planner (Module 6 — 8-Tier Smart Allocation Engine)
 * ------------------------------------------------------------------
 * Pure planning logic: takes a snapshot of pending applications, rooms and
 * student lifestyle data, and returns an allocation plan. It never touches
 * the database, so the same plan can be shown as a preview (dry run) or
 * committed by server/services/smartAllocation.js.
 *
 * How it works
 *  1. Build allocation "units": group bookings are merged into one unit
 *     (union of applicants who listed each other), everyone else is a unit of 1.
 *  2. Put every unit in one of 8 tiers. Most-constrained students go first,
 *     so flexible students fill whatever is left. Inside a tier, higher CGPA
 *     wins, then earlier submission (first come, first served).
 *  3. For each unit, walk its hostel preferences in order. Within a
 *     preference, every feasible room is scored (roommate compatibility,
 *     floor / quiet-zone wishes, packing, peer affinity) and the best room wins.
 *  4. Groups: one room for the whole group first; otherwise neighbouring rooms
 *     on the same floor; otherwise members are placed individually.
 */

"use strict";

const { calculateCompatibility } = require("./roommateMatching");

const MAX_ROOM_SIZE = 4;
const QUIET_ZONE_MIN_FLOOR = 7; // Upper floors (7–9) are treated as quiet-zone floors.
const ACCESSIBILITY_PATTERN = /ground|mobility|wheelchair|accessib|pwd|disab|crutch/i;

const TIERS = {
  1: { key: "ACCESSIBILITY", label: "Accessibility (PwD) request" },
  2: { key: "COMPLETE_GROUP", label: "Complete group booking" },
  3: { key: "PARTIAL_GROUP", label: "Partial / large group booking" },
  4: { key: "FLOOR_PREFERENCE", label: "Floor preference" },
  5: { key: "QUIET_ZONE", label: "Quiet zone / intensive study" },
  6: { key: "LIFESTYLE_PROFILE", label: "Roommate profile (lifestyle matching)" },
  7: { key: "ROOM_PREFERENCE", label: "Specific room preference" },
  8: { key: "GENERAL_POOL", label: "General pool (CGPA merit)" },
};

// Points used to rank rooms that already satisfy a student's preference.
const SCORE_WEIGHTS = {
  compatibility: 40, // lifestyle match with people already in the room
  floor: 15,         // floor preference from roommate profile
  quietZone: 10,     // quiet-zone request -> upper floors
  packing: 10,       // fill partly-used rooms first, keep empty rooms for groups
  peerAffinity: 10,  // same year / same department as roommates
  accessibleReserve: 25, // penalty for using a PwD room when not needed
};

const ORDINAL_SCALES = {
  studyHabits: { light: 0, relaxed: 0, casual: 0, flexible: 1, moderate: 1, "group study": 1, balanced: 1, intensive: 2, silent: 2, quiet: 2, focused: 2 },
  cleanliness: { relaxed: 0, messy: 0, moderate: 1, clean: 1, average: 1, "very clean": 2, "very organized": 2, organized: 2 },
  guestFrequency: { never: 0, rarely: 0, occasionally: 1, sometimes: 1, often: 2, frequently: 2 },
  musicPreference: { quiet: 0, silent: 0, "no music": 0, "low volume": 1, headphones: 1, background: 1, moderate: 1, loud: 2 },
};

const PROFILE_WEIGHTS = {
  sleepSchedule: 25,
  studyHabits: 20,
  cleanliness: 20,
  guestFrequency: 10,
  musicPreference: 10,
  interests: 15,
};

const STUDENT_PREF_DEFAULTS = {
  sleepSchedule: "Flexible",
  foodPreference: "Flexible",
  cleanliness: "Moderate",
  studyHabits: "Flexible",
  socialHabits: "Ambivert",
  noiseTolerance: "Moderate",
};

// ─────────────────────────── helpers ───────────────────────────

const normRoll = (roll) => String(roll || "").trim().toUpperCase();
const idOf = (value) => (value === null || value === undefined ? "" : String(value._id || value));
const ordinal = (n) => {
  const suffix = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return `${n}${suffix[(v - 20) % 10] || suffix[v] || suffix[0]}`;
};
const round1 = (n) => Math.round(n * 10) / 10;

function normalizeHostelCode(code) {
  return String(code || "").trim().toUpperCase().replace(/^([A-Z]{2})-?(\d+)$/, "$1-$2");
}

function needsAccessibleRoom(application) {
  return ACCESSIBILITY_PATTERN.test(application.specialAccommodations || "");
}

/** Bed time expressed as hours after 18:00, so 11 PM = 5 and 1 AM = 7. */
function parseBedtime(value) {
  const text = String(value || "").trim().toLowerCase();
  if (!text || text === "flexible") return null;
  if (text.includes("early")) return 4; // ~10 PM
  if (text.includes("night owl") || text.includes("late")) return 7; // ~1 AM
  const match = text.match(/(\d{1,2})(?::\d{2})?\s*(am|pm)?/);
  if (!match) return undefined;
  let hour = Number(match[1]) % 12;
  if (match[2] === "pm" || (!match[2] && hour >= 6)) hour += 12;
  return hour >= 18 ? hour - 18 : hour + 6;
}

function sleepSimilarity(a, b) {
  const ta = parseBedtime(a);
  const tb = parseBedtime(b);
  if (ta === null || tb === null) return 1; // "Flexible" fits everyone
  if (ta === undefined || tb === undefined) {
    return String(a).trim().toLowerCase() === String(b).trim().toLowerCase() ? 1 : 0.5;
  }
  return Math.max(0, 1 - Math.abs(ta - tb) / 4);
}

function ordinalSimilarity(field, a, b) {
  const scale = ORDINAL_SCALES[field];
  const ka = String(a || "").trim().toLowerCase();
  const kb = String(b || "").trim().toLowerCase();
  if (!ka || !kb) return 0.5;
  if (ka === kb) return 1;
  if (ka === "flexible" || kb === "flexible") return 1;
  if (scale[ka] === undefined || scale[kb] === undefined) return 0.5;
  return 1 - Math.abs(scale[ka] - scale[kb]) / 2;
}

function interestSimilarity(a = [], b = []) {
  const sa = new Set(a.map((x) => String(x).trim().toLowerCase()).filter(Boolean));
  const sb = new Set(b.map((x) => String(x).trim().toLowerCase()).filter(Boolean));
  if (sa.size === 0 || sb.size === 0) return 0.5;
  const common = [...sa].filter((x) => sb.has(x)).length;
  return common / new Set([...sa, ...sb]).size;
}

/** Compatibility (0–100) between two Matchmaker roommate profiles. */
function profileCompatibility(p1, p2) {
  const parts = {
    sleepSchedule: sleepSimilarity(p1.sleepSchedule, p2.sleepSchedule),
    studyHabits: ordinalSimilarity("studyHabits", p1.studyHabits, p2.studyHabits),
    cleanliness: ordinalSimilarity("cleanliness", p1.cleanliness, p2.cleanliness),
    guestFrequency: ordinalSimilarity("guestFrequency", p1.guestFrequency, p2.guestFrequency),
    musicPreference: ordinalSimilarity("musicPreference", p1.musicPreference, p2.musicPreference),
    interests: interestSimilarity(p1.interests, p2.interests),
  };
  let total = 0;
  for (const [field, weight] of Object.entries(PROFILE_WEIGHTS)) total += weight * parts[field];
  return Math.round(total);
}

function hasCustomStudentPrefs(prefs) {
  if (!prefs) return false;
  return Object.entries(STUDENT_PREF_DEFAULTS).some(([k, def]) => prefs[k] && prefs[k] !== def);
}

/**
 * Lifestyle compatibility between two people (0–100), or null when there is
 * not enough data (e.g. an existing resident who never filled a profile).
 */
function lifestyleCompatibility(a, b) {
  if (!a || !b) return null;
  if (a.profile && b.profile) return profileCompatibility(a.profile, b.profile);
  if (hasCustomStudentPrefs(a.prefs) && hasCustomStudentPrefs(b.prefs)) {
    return calculateCompatibility({ roommatePreferences: a.prefs }, { roommatePreferences: b.prefs }).score;
  }
  return null;
}

function floorPreferenceMatch(pref, floor) {
  const text = String(pref || "").trim().toLowerCase();
  if (!text || text.includes("no pref") || text === "any" || text === "flexible") return null;
  if (text.includes("ground")) return floor <= 1;
  if (text.includes("lower") || text === "low") return floor <= 3;
  if (text.includes("middle") || text.includes("mid")) return floor >= 4 && floor <= 6;
  if (text.includes("upper") || text.includes("high") || text.includes("top")) return floor >= 7;
  const n = text.match(/\d+/);
  return n ? floor === Number(n[0]) : null;
}

function wantsQuietZone(person) {
  const p = person && person.profile;
  if (!p) return false;
  return Boolean(p.quietZone) || /intensive|silent/i.test(p.studyHabits || "");
}

function hasFloorPreference(person) {
  const p = person && person.profile;
  return Boolean(p && floorPreferenceMatch(p.floorPreference, 1) !== null);
}

// ─────────────────────────── units & tiers ───────────────────────────

function assignTier(unit, people) {
  if (unit.needsAccessible) return 1;
  if (unit.isGroup) return unit.complete ? 2 : 3;
  const person = people.get(unit.members[0].studentRollNumber);
  if (hasFloorPreference(person)) return 4;
  if (wantsQuietZone(person)) return 5;
  if (person && person.profile) return 6;
  if ((unit.preferences || []).some((p) => p.acPreference && p.acPreference !== "Either")) return 7;
  return 8;
}

function buildUnits(applications, people) {
  const byRoll = new Map();
  for (const app of applications) {
    const roll = normRoll(app.studentRollNumber);
    if (!byRoll.has(roll)) byRoll.set(roll, app);
  }

  // Union-find over pending applicants who asked to room together.
  const parent = new Map([...byRoll.keys()].map((r) => [r, r]));
  const find = (r) => (parent.get(r) === r ? r : (parent.set(r, find(parent.get(r))), parent.get(r)));
  const missingFriends = new Map(); // roll -> [friend rolls with no pending application]
  const warnings = [];

  for (const [roll, app] of byRoll) {
    for (const friendRaw of app.friendRollNumbers || []) {
      const friend = normRoll(friendRaw);
      if (!friend || friend === roll) continue;
      const friendApp = byRoll.get(friend);
      if (!friendApp) {
        if (!missingFriends.has(roll)) missingFriends.set(roll, []);
        missingFriends.get(roll).push(friend);
        continue;
      }
      if (friendApp.gender !== app.gender) {
        warnings.push(`${roll} and ${friend} asked to room together but have different genders; they will be allocated separately.`);
        continue;
      }
      parent.set(find(roll), find(friend));
    }
  }

  const components = new Map();
  for (const roll of byRoll.keys()) {
    const root = find(roll);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(byRoll.get(roll));
  }

  const units = [];
  for (const members of components.values()) {
    members.sort((a, b) => (b.cgpa || 0) - (a.cgpa || 0) || new Date(a.submittedAt) - new Date(b.submittedAt));
    const missing = [...new Set(members.flatMap((m) => missingFriends.get(normRoll(m.studentRollNumber)) || []))];
    const leaders = members
      .filter((m) => m.bookingMode === "group")
      .sort((a, b) => new Date(a.submittedAt) - new Date(b.submittedAt));
    const leader = leaders[0] || members[0];
    const size = members.length;

    const unit = {
      id: size > 1 ? `GRP-${normRoll(leader.studentRollNumber)}` : `IND-${normRoll(leader.studentRollNumber)}`,
      members,
      leader,
      size,
      isGroup: size > 1,
      complete: size > 1 && missing.length === 0 && size <= MAX_ROOM_SIZE,
      missingFriends: missing,
      requestedSize: Math.min(MAX_ROOM_SIZE, size + missing.length),
      gender: leader.gender,
      needsAccessible: members.some(needsAccessibleRoom),
      preferences: [...(leader.preferences || [])].sort((a, b) => (a.priority || 0) - (b.priority || 0)),
      cgpa: members.reduce((s, m) => s + (m.cgpa || 0), 0) / size,
      submittedAt: members.reduce((min, m) => Math.min(min, new Date(m.submittedAt || Date.now()).getTime()), Infinity),
    };
    unit.tier = assignTier(unit, people);
    units.push(unit);
  }

  units.sort(
    (a, b) =>
      a.tier - b.tier ||
      b.cgpa - a.cgpa ||
      a.submittedAt - b.submittedAt ||
      a.id.localeCompare(b.id)
  );

  return { units, warnings };
}

// ─────────────────────────── room scoring ───────────────────────────

function scoreRoom(room, memberPeople, unit) {
  const k = memberPeople.length;
  const breakdown = {};

  // 1. Lifestyle compatibility with people already in the room.
  const pairScores = [];
  for (const m of memberPeople) {
    for (const o of room.occupants) {
      const c = lifestyleCompatibility(m, o);
      if (c !== null) pairScores.push(c);
    }
  }
  const compatibility = pairScores.length
    ? Math.round(pairScores.reduce((s, c) => s + c, 0) / pairScores.length)
    : null;
  breakdown.compatibility =
    compatibility === null ? SCORE_WEIGHTS.compatibility * 0.5 : (SCORE_WEIGHTS.compatibility * compatibility) / 100;

  // 2. Floor preference.
  const floorWishes = memberPeople
    .map((p) => (p.profile ? floorPreferenceMatch(p.profile.floorPreference, room.floor) : null))
    .filter((x) => x !== null);
  breakdown.floor = floorWishes.length ? (SCORE_WEIGHTS.floor * floorWishes.filter(Boolean).length) / floorWishes.length : 0;

  // 3. Quiet zone.
  const quiet = memberPeople.filter(wantsQuietZone);
  breakdown.quietZone = quiet.length && room.floor >= QUIET_ZONE_MIN_FLOOR ? (SCORE_WEIGHTS.quietZone * quiet.length) / k : 0;

  // 4. Packing — or hold space for friends who haven't applied yet.
  if (unit.requestedSize > k) {
    breakdown.packing = room.availableBeds >= unit.requestedSize ? SCORE_WEIGHTS.packing : 0;
  } else {
    const remaining = room.availableBeds - k;
    breakdown.packing = SCORE_WEIGHTS.packing * (1 - remaining / room.totalBeds);
  }

  // 5. Peer affinity — same year / department as current occupants.
  let affinity = 0;
  let affinityPairs = 0;
  for (const m of memberPeople) {
    for (const o of room.occupants) {
      if (!o.department && !o.year) continue;
      affinityPairs += 1;
      if (o.year && m.year && Number(o.year) === Number(m.year)) affinity += 0.5;
      if (o.department && m.department && o.department === m.department) affinity += 0.5;
    }
  }
  breakdown.peerAffinity = affinityPairs ? (SCORE_WEIGHTS.peerAffinity * affinity) / affinityPairs : 0;

  // 6. Keep accessible rooms free for students who need them.
  breakdown.accessibleReserve = room.isPwDAccessible && !unit.needsAccessible ? -SCORE_WEIGHTS.accessibleReserve : 0;

  const score = Object.values(breakdown).reduce((s, v) => s + v, 0);
  for (const key of Object.keys(breakdown)) breakdown[key] = round1(breakdown[key]);
  return { score: round1(score), compatibility, breakdown };
}

function compareRooms(a, b) {
  return (
    b.result.score - a.result.score ||
    a.room.floor - b.room.floor ||
    String(a.room.roomNumber).localeCompare(String(b.room.roomNumber), undefined, { numeric: true })
  );
}

// ─────────────────────────── planner ───────────────────────────

function createState({ hostels, rooms, occupantsByRoom }) {
  const hostelById = new Map();
  const hostelByCode = new Map();
  const hostelByName = new Map();
  for (const h of hostels) {
    const hostel = { ...h, id: idOf(h) };
    hostelById.set(hostel.id, hostel);
    hostelByCode.set(normalizeHostelCode(h.code), hostel);
    hostelByName.set(String(h.name || "").trim().toLowerCase(), hostel);
  }

  const roomsByHostel = new Map();
  for (const r of rooms) {
    const occupants = (occupantsByRoom.get(idOf(r)) || []).map((o) => ({ ...o }));
    const room = {
      ...r,
      id: idOf(r),
      hostelId: idOf(r.hostelId),
      occupants,
      // Seeded rooms may have residents but no gender lock; derive it from residents.
      occupancyGender: r.occupancyGender || (occupants.find((o) => o.gender) || {}).gender || null,
    };
    if (!roomsByHostel.has(room.hostelId)) roomsByHostel.set(room.hostelId, []);
    roomsByHostel.get(room.hostelId).push(room);
  }

  return { hostelById, hostelByCode, hostelByName, roomsByHostel };
}

function resolveHostel(state, pref) {
  if (!pref) return null;
  return (
    (pref.hostelId && state.hostelById.get(idOf(pref.hostelId))) ||
    (pref.hostelCode && state.hostelByCode.get(normalizeHostelCode(pref.hostelCode))) ||
    (pref.hostelName && state.hostelByName.get(String(pref.hostelName).trim().toLowerCase())) ||
    null
  );
}

function hostelAllowsGender(hostel, gender) {
  return hostel.genderAllowed === "Co-ed" || hostel.genderAllowed === gender;
}

function candidateRooms(state, hostel, pref, unit, minBeds) {
  return (state.roomsByHostel.get(hostel.id) || []).filter(
    (r) =>
      r.availableBeds >= minBeds &&
      (!r.occupancyGender || r.occupancyGender === unit.gender) &&
      (!pref || !pref.roomType || r.roomType === pref.roomType) &&
      (!pref || !pref.acPreference || pref.acPreference === "Either" || r.acType === pref.acPreference) &&
      (!unit.needsAccessible || r.isPwDAccessible)
  );
}

function describePreference(pref, hostel) {
  const bits = [hostel.code || hostel.name];
  if (pref && pref.acPreference && pref.acPreference !== "Either") bits.push(pref.acPreference);
  if (pref && pref.roomType) bits.push(pref.roomType);
  return bits.join(" ");
}

/** Try to fit all `people` in one room of `hostel`. */
function tryWholeRoom(state, hostel, pref, unit, people) {
  const rooms = candidateRooms(state, hostel, pref, unit, people.length);
  if (!rooms.length) return null;
  const ranked = rooms.map((room) => ({ room, result: scoreRoom(room, people, unit) })).sort(compareRooms);
  return [{ room: ranked[0].room, people, result: ranked[0].result }];
}

/** Spread a group over the fewest rooms on a single floor of `hostel`. */
function tryFloorSplit(state, hostel, pref, unit, people) {
  const rooms = candidateRooms(state, hostel, pref, unit, 1);
  const byFloor = new Map();
  for (const r of rooms) {
    if (!byFloor.has(r.floor)) byFloor.set(r.floor, []);
    byFloor.get(r.floor).push(r);
  }

  let best = null;
  for (const [floor, floorRooms] of byFloor) {
    const totalFree = floorRooms.reduce((s, r) => s + r.availableBeds, 0);
    if (totalFree < people.length) continue;
    const ordered = [...floorRooms].sort(
      (a, b) =>
        b.availableBeds - a.availableBeds ||
        String(a.roomNumber).localeCompare(String(b.roomNumber), undefined, { numeric: true })
    );
    const chunks = [];
    let i = 0;
    for (const room of ordered) {
      if (i >= people.length) break;
      const take = people.slice(i, i + room.availableBeds);
      chunks.push({ room, people: take, result: scoreRoom(room, take, unit) });
      i += take.length;
    }
    const avgScore = chunks.reduce((s, c) => s + c.result.score, 0) / chunks.length;
    if (!best || chunks.length < best.chunks.length || (chunks.length === best.chunks.length && avgScore > best.avgScore)) {
      best = { floor, chunks, avgScore };
    }
  }
  return best ? best.chunks : null;
}

function placeUnit(state, unit, people, options) {
  const attempts = [];
  for (const pref of unit.preferences) {
    const hostel = resolveHostel(state, pref);
    if (hostel && hostelAllowsGender(hostel, unit.gender)) attempts.push({ pref, hostel, fallback: false });
  }
  if (options.fallbackToAnyHostel) {
    const tried = new Set(attempts.map((a) => a.hostel.id));
    const others = [...state.hostelById.values()]
      .filter((h) => !tried.has(h.id) && hostelAllowsGender(h, unit.gender))
      .sort((a, b) => (b.availableCapacity || 0) - (a.availableCapacity || 0));
    // Keep AC / room type of the first preference where possible, then relax completely.
    const firstPref = unit.preferences[0] || null;
    for (const h of [...tried].map((id) => state.hostelById.get(id)).concat(others)) {
      attempts.push({ pref: firstPref ? { roomType: firstPref.roomType, acPreference: firstPref.acPreference } : null, hostel: h, fallback: true });
    }
    for (const h of [...tried].map((id) => state.hostelById.get(id)).concat(others)) {
      attempts.push({ pref: null, hostel: h, fallback: true });
    }
  }

  // Phase A: everyone in one room.
  if (people.length <= MAX_ROOM_SIZE) {
    for (const attempt of attempts) {
      const chunks = tryWholeRoom(state, attempt.hostel, attempt.pref, unit, people);
      if (chunks) return { ...attempt, chunks, keptTogether: true };
    }
  }
  // Phase B: groups only — neighbouring rooms on the same floor.
  if (people.length > 1) {
    for (const attempt of attempts) {
      const chunks = tryFloorSplit(state, attempt.hostel, attempt.pref, unit, people);
      if (chunks) return { ...attempt, chunks, keptTogether: chunks.length === 1 };
    }
  }
  return null;
}

function applyPlacement(placement, unit) {
  placement.holdsSpace = placement.chunks.length === 1 && placement.chunks[0].room.availableBeds >= unit.requestedSize;
  for (const chunk of placement.chunks) {
    chunk.occupantsBefore = chunk.room.occupants.map((o) => o.name || o.rollNumber);
    chunk.room.availableBeds -= chunk.people.length;
    chunk.room.occupancyGender = unit.gender;
    chunk.room.occupants.push(...chunk.people);
  }
}

function explain(unit, placement, chunk, person) {
  const reasons = [];
  const { pref, hostel, fallback } = placement;
  if (fallback) {
    reasons.push(`No preferred hostel had a matching bed; placed in ${hostel.code} by fallback.`);
  } else {
    reasons.push(`${ordinal(pref.priority || 1)} preference met: ${describePreference(pref, hostel)}.`);
  }
  if (unit.needsAccessible) reasons.push(`Accessible (PwD) room on floor ${chunk.room.floor}.`);
  if (unit.isGroup) {
    const mates = chunk.people.filter((p) => p.rollNumber !== person.rollNumber).map((p) => p.name);
    if (placement.keptTogether) reasons.push(`Group of ${unit.size} kept together in one room.`);
    else reasons.push(`Group of ${unit.size} placed on the same floor (${placement.chunks.length} rooms); room-mates here: ${mates.join(", ") || "none"}.`);
  }
  if (unit.missingFriends.length) {
    reasons.push(`Friend(s) ${unit.missingFriends.join(", ")} have no pending application yet${placement.holdsSpace ? "; a room with spare beds for them was preferred" : ""}.`);
  }
  if (chunk.result.compatibility !== null) {
    reasons.push(`Lifestyle compatibility ${chunk.result.compatibility}% with existing roommates.`);
  }
  if (person.profile) {
    const fm = floorPreferenceMatch(person.profile.floorPreference, chunk.room.floor);
    if (fm === true) reasons.push(`Floor preference "${person.profile.floorPreference}" met (floor ${chunk.room.floor}).`);
    if (fm === false) reasons.push(`Floor preference "${person.profile.floorPreference}" could not be met (floor ${chunk.room.floor}).`);
    if (wantsQuietZone(person)) {
      reasons.push(chunk.room.floor >= QUIET_ZONE_MIN_FLOOR ? `Quiet-zone floor ${chunk.room.floor}.` : "Quiet-zone floor was not available.");
    }
  }
  return reasons;
}

/**
 * Build an allocation plan.
 * @param {object} input
 * @param {Array}  input.applications     pending Application docs (lean)
 * @param {Array}  input.hostels          Hostel docs (lean)
 * @param {Array}  input.rooms            Room docs with availableBeds > 0 (lean)
 * @param {Map}    input.occupantsByRoom  roomId -> [person snapshot] for current residents
 * @param {Map}    input.people           rollNumber -> person snapshot ({ rollNumber, name, gender, year, department, profile, prefs })
 * @param {object} [input.options]        { fallbackToAnyHostel: boolean }
 */
function planAllocation({ applications, hostels, rooms, occupantsByRoom = new Map(), people = new Map(), options = {} }) {
  const state = createState({ hostels, rooms, occupantsByRoom });
  const { units, warnings } = buildUnits(applications, people);
  const assignments = [];
  const unallocated = [];
  let groupsKeptTogether = 0;
  let groupsSameFloor = 0;
  let groupsSplit = 0;

  const personFor = (app) => {
    const roll = normRoll(app.studentRollNumber);
    const known = people.get(roll) || {};
    return {
      ...known,
      rollNumber: roll,
      name: app.studentName || known.name,
      gender: app.gender || known.gender,
      year: app.year || known.year,
      department: app.department || known.department,
    };
  };

  const record = (unit, placement) => {
    applyPlacement(placement, unit);
    for (const chunk of placement.chunks) {
      for (const person of chunk.people) {
        const app = unit.members.find((m) => normRoll(m.studentRollNumber) === person.rollNumber);
        const roommates = chunk.room.occupants.filter((o) => o.rollNumber !== person.rollNumber).map((o) => o.name || o.rollNumber);
        assignments.push({
          applicationDocId: idOf(app._id),
          applicationId: app.applicationId,
          studentRollNumber: person.rollNumber,
          studentName: app.studentName,
          studentEmail: app.studentEmail,
          department: app.department,
          gender: unit.gender,
          bookingMode: app.bookingMode || "individual",
          tier: unit.tier,
          tierLabel: TIERS[unit.tier].label,
          unitId: unit.id,
          commitGroup: unit.id, // members sharing this key are committed all-or-nothing
          groupSize: unit.size,
          keptTogether: unit.isGroup ? placement.keptTogether : null,
          hostelId: placement.hostel.id,
          hostelName: placement.hostel.name,
          hostelCode: placement.hostel.code,
          roomId: chunk.room.id,
          roomNumber: chunk.room.roomNumber,
          floor: chunk.room.floor,
          roomType: chunk.room.roomType,
          acType: chunk.room.acType,
          preference: placement.pref || null,
          preferencePriority: placement.fallback ? null : placement.pref.priority || 1,
          matchedBy: placement.fallback ? "FALLBACK" : "PREFERENCE",
          roomScore: chunk.result.score,
          scoreBreakdown: chunk.result.breakdown,
          compatibility: chunk.result.compatibility,
          roommates,
          reasons: explain(unit, placement, chunk, person),
        });
      }
    }
  };

  for (const unit of units) {
    const people_ = unit.members.map(personFor);
    const placement = placeUnit(state, unit, people_, options);

    if (placement) {
      if (unit.isGroup) {
        if (placement.keptTogether) groupsKeptTogether += 1;
        else groupsSameFloor += 1;
      }
      record(unit, placement);
      continue;
    }

    if (unit.isGroup) {
      // Last resort: place each member on their own preferences.
      groupsSplit += 1;
      for (const member of unit.members) {
        const solo = {
          ...unit,
          id: `${unit.id}/${normRoll(member.studentRollNumber)}`,
          members: [member],
          size: 1,
          isGroup: false,
          requestedSize: 1,
          missingFriends: [],
          needsAccessible: needsAccessibleRoom(member),
          preferences: [...(member.preferences || [])].sort((a, b) => (a.priority || 0) - (b.priority || 0)),
        };
        const soloPlacement = placeUnit(state, solo, [personFor(member)], options);
        if (soloPlacement) {
          record(solo, soloPlacement);
          assignments[assignments.length - 1].reasons.unshift(
            `Group of ${unit.size} could not be kept together; allocated individually.`
          );
          assignments[assignments.length - 1].unitId = unit.id;
          assignments[assignments.length - 1].groupSize = unit.size;
          assignments[assignments.length - 1].keptTogether = false;
        } else {
          unallocated.push(notAllocated(member, unit, `Group of ${unit.size} could not be kept together, and no individual bed matched the ${describeNeeds(solo, state)}.`));
        }
      }
      continue;
    }

    unallocated.push(notAllocated(unit.members[0], unit, `No vacant bed matched the ${describeNeeds(unit, state)}.`));
  }

  return {
    assignments,
    unallocated,
    warnings,
    summary: summarize(applications.length, assignments, unallocated, units, {
      groupsKeptTogether,
      groupsSameFloor,
      groupsSplit,
    }),
  };
}

function describeNeeds(unit, state) {
  const prefs = unit.preferences.map(
    (p) =>
      `${(resolveHostel(state, p) || {}).code || p.hostelCode || p.hostelName || "unknown hostel"}` +
      `${p.acPreference && p.acPreference !== "Either" ? ` ${p.acPreference}` : ""}${p.roomType ? ` ${p.roomType}` : ""}`
  );
  let text = `preferences (${prefs.join(", ") || "none given"})`;
  if (unit.size > 1) text += `; needs ${unit.size} beds together`;
  if (unit.needsAccessible) text += "; needs an accessible (PwD) room";
  return text;
}

function notAllocated(app, unit, reason) {
  return {
    applicationDocId: idOf(app._id),
    applicationId: app.applicationId,
    studentRollNumber: normRoll(app.studentRollNumber),
    studentName: app.studentName,
    tier: unit.tier,
    tierLabel: TIERS[unit.tier].label,
    unitId: unit.id,
    reason,
  };
}

function summarize(total, assignments, unallocated, units, groups) {
  const byTier = {};
  for (const [n, t] of Object.entries(TIERS)) byTier[n] = { label: t.label, units: 0, students: 0, allocated: 0 };
  for (const u of units) {
    byTier[u.tier].units += 1;
    byTier[u.tier].students += u.size;
  }
  for (const a of assignments) byTier[a.tier].allocated += 1;

  const withCompat = assignments.filter((a) => a.compatibility !== null);
  return {
    totalApplications: total,
    allocated: assignments.length,
    notAllocated: unallocated.length,
    firstPreferenceCount: assignments.filter((a) => a.preferencePriority === 1).length,
    fallbackCount: assignments.filter((a) => a.matchedBy === "FALLBACK").length,
    groups: {
      total: units.filter((u) => u.isGroup).length,
      keptTogether: groups.groupsKeptTogether,
      sameFloor: groups.groupsSameFloor,
      splitUp: groups.groupsSplit,
    },
    averageCompatibility: withCompat.length
      ? Math.round(withCompat.reduce((s, a) => s + a.compatibility, 0) / withCompat.length)
      : null,
    byTier,
  };
}

module.exports = {
  planAllocation,
  buildUnits,
  scoreRoom,
  lifestyleCompatibility,
  profileCompatibility,
  floorPreferenceMatch,
  needsAccessibleRoom,
  TIERS,
  SCORE_WEIGHTS,
  QUIET_ZONE_MIN_FLOOR,
  MAX_ROOM_SIZE,
};
