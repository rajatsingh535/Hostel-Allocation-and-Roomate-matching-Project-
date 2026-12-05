/**
 * Which hostels an admin account manages.
 *  - warden_bh  → Boys hostels only (BH-1 … BH-9), boys' applications
 *  - warden_gh  → Girls hostels only (GH-1 … GH-3), girls' applications
 *  - any other admin (e.g. admin_lpu) → Chief Warden, everything
 * The scope is enforced on the server, so a warden can never see or change
 * the other side's hostels, rooms, applications or swaps.
 */
const jwt = require("jsonwebtoken");

const WARDEN_SCOPES = {
  warden_bh: { gender: "Male", label: "Boys Hostels Warden" },
  warden_gh: { gender: "Female", label: "Girls Hostels Warden" },
};
const CHIEF = { gender: null, label: "Chief Warden" };

function wardenScope(admin) {
  const id = String((admin && admin.email) || "").trim().toLowerCase();
  return WARDEN_SCOPES[id] || CHIEF;
}

/** Admin token on a public route (e.g. GET /api/hostels) — optional, never throws. */
function adminFromRequest(req) {
  if (req.admin) return req.admin;
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) return null;
  try {
    const decoded = jwt.verify(header.slice(7), process.env.JWT_SECRET || "lpu_hostel_jwt_secret_2026");
    return decoded.role === "admin" && decoded.adminId ? decoded : null;
  } catch (_) {
    return null;
  }
}

/** "Male", "Female" or null (no restriction) for the admin making this request. */
function genderScope(req) {
  const admin = adminFromRequest(req);
  return admin ? wardenScope(admin).gender : null;
}

/** Mongo filter for hostels this admin may see. */
function hostelFilter(gender) {
  return gender ? { genderAllowed: { $in: [gender, "Co-ed"] } } : {};
}

function canManageHostel(gender, hostel) {
  return !gender || !hostel || hostel.genderAllowed === gender || hostel.genderAllowed === "Co-ed";
}

function forbidden(res, gender) {
  return res.status(403).json({
    success: false,
    code: "OUT_OF_WARDEN_SCOPE",
    message: `This belongs to the ${gender === "Male" ? "girls" : "boys"} hostels and is managed by the other warden.`,
  });
}

module.exports = { wardenScope, genderScope, hostelFilter, canManageHostel, forbidden, WARDEN_SCOPES };
