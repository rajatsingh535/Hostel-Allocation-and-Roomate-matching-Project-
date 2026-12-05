# Smart Allocation Engine (Module 6)

**Owner:** Aditi (Backend)
**Code:** `server/utils/smartAllocationPlanner.js` (the algorithm, no database access) · `server/services/smartAllocation.js` (loads data, commits beds) · `server/routes/allocations.js` (API)
**Tests:** `npm run test:allocation` (58 automated checks against a separate test database)

---

## What it does

When the warden opens the Smart Allocation tab, the plan is already shown on a floor map; one click on **Allocate** books it. The engine takes every application in `SUBMITTED` or `UNDER_REVIEW`. It gives each student a bed that respects their preferences, keeps friends together, and puts compatible people in the same room. Every decision comes with a plain-English reason.

## Step 1 — Build allocation units

Students who listed each other in a **group booking** (`friendRollNumbers`) are merged into one *unit*. This uses union-find, so A→B and B→C makes one group {A, B, C}.

- Only friends who have a pending application are merged. A friend who hasn't applied yet is reported in the reason ("Friend 12350099 has no pending application yet"). The engine prefers a room with spare beds for them.
- Friends of a different gender are **never** merged. The engine records a warning and allocates them separately.
- The group uses the preferences of the student who made the group booking.

## Step 2 — Order units by the 8 tiers

The most-constrained students go first, so flexible students fill the beds that are left. This is the classic *most-constrained-first* heuristic from scheduling, and it raises the number of students whose needs are met.

| Tier | Who | Why first |
|---|---|---|
| 1 | **Accessibility (PwD)**: `specialAccommodations` mentions wheelchair, mobility, ground floor… | Only `isPwDAccessible` rooms work |
| 2 | **Complete group**: every friend applied, and the group fits one room (≤ 4) | Needs several free beds in one room |
| 3 | **Partial / large group**: a friend is missing, or more than 4 students | Needs neighbouring rooms |
| 4 | **Floor preference** in the roommate profile | Narrows the room choice |
| 5 | **Quiet zone / intensive study** | Wants upper floors 7–9 |
| 6 | **Roommate profile filled**: lifestyle matching possible | Benefits from choosing roommates |
| 7 | **Specific room preference**: AC or Non-AC chosen | Narrower than "Either" |
| 8 | **General pool** | Fully flexible |

**Inside a tier:** higher CGPA first, then earlier submission (first come, first served). A group uses its members' average CGPA.

## Step 3 — Choose a room

For each unit, the engine walks the student's hostel preferences **in order** (1st, 2nd, 3rd…). For each preference, it lists every room that fits:

- the hostel allows the student's gender, and the room is empty or already the same gender
- the room type and AC/Non-AC match the preference
- an accessible room, if the student needs one
- enough free beds for the whole unit

If more than one room fits, each room gets a score out of about 85, and the highest score wins:

| Factor | Points | Meaning |
|---|---|---|
| Lifestyle compatibility | 0–40 | Average match with people already in the room (sleep time, study habits, cleanliness, guests, music, shared interests). An unknown match counts as 20 (neutral). |
| Floor preference | 0–15 | Profile says Ground / Lower / Middle / Upper / a floor number |
| Quiet zone | 0–10 | Floors 7–9 for quiet-zone or intensive-study students |
| Packing | 0–10 | Fill partly used rooms first, so empty rooms stay free for groups |
| Peer affinity | 0–10 | Same year / same department as the roommates |
| Accessible-room reserve | −25 | A non-PwD student is steered away from PwD rooms |

The student's **preference order always wins over the score**. A 1st-choice hostel is never given up for a better-scoring room in the 2nd-choice hostel.

**Groups:** first the engine tries to put the whole group in one room. If that fails, it tries the fewest rooms **on one floor** of the same hostel. If that fails too, each member is allocated on their own preferences, and the result says so.

**Fallback (optional, off by default):** with `fallbackToAnyHostel: true`, a student whose preferred hostels are all full gets any hostel of the right gender. The engine first keeps the student's room type and AC choice; if nothing matches, it drops them. Such allocations are flagged `FALLBACK`.

## Step 4 — Commit safely

- **Preview** (`/preview`, or `/run` with `dryRun: true`) reserves nothing. It saves the plan as an `AllocationDraft` with status `DRAFT`.
- **Run** reserves each bed with **conditional atomic updates**: room gender lock → bed → room count → hostel count → application status. If anything changed since planning (for example, the warden manually approved someone into that room), that step fails cleanly and its counters are restored.
- **Groups are all-or-nothing.** If the 3rd member of a group can't get their bed, the first two are rolled back to their previous status, so a group is never half-placed.
- Only one run at a time per server (a second click gets `409`).
- Approval emails are sent after a unit has fully committed. A failed email never undoes an allocation.
- Each run is saved as an `AllocationDraft` with status `PUBLISHED` (an audit trail with bed numbers, tiers, scores and reasons).

## Wardens

| Login | Sees and allocates |
|---|---|
| `warden_bh` | Boys hostels only (BH-1 to BH-9) |
| `warden_gh` | Girls hostels only (GH-1 to GH-3) |
| `admin_lpu` | Chief Warden: both, with a Boys / Girls switch |

This applies to the **whole admin panel**, not only Smart Allocation: hostels, total rooms and vacant beds, Room Management, applications, the occupancy heatmap, room swaps, student lists, email logs and the CSV export. The server enforces it (`server/utils/wardenScope.js`), so a boys warden can't approve, reject or open anything on the girls' side (they get a 403 error), and the reverse.

**Rejecting an application** needs a reason from a dropdown (fee not paid, documents not verified, no vacancy, and so on). If the reason is "Other", a written description is also required. The student sees the reason in My Applications.

## API

All endpoints need an **admin** token.

| Method | Endpoint | Body / query | Purpose |
|---|---|---|---|
| `GET` | `/api/allocations/overview` | `?fallbackToAnyHostel=true` | What the dashboard loads on open: current allocations, where pending students would go, and the floor map. Read-only. |
| `POST` | `/api/allocations/preview` | `{ fallbackToAnyHostel?, applicationId?, academicYear?, semester? }` | Dry run. Returns the plan and saves a DRAFT. |
| `POST` | `/api/allocations/run` | same, plus `dryRun?` | Runs and reserves beds |
| `GET` | `/api/allocations/engine` | — | Lists the tiers and scoring weights |
| `GET` | `/api/allocations/drafts` | `?limit=10` | History of previews and runs |
| `GET` | `/api/allocations/drafts/:id` | — | One run with every assignment |
| `GET` | `/api/allocations/roommates/:rollNumber` | — | (unchanged) Roommates and compatibility |

`applicationId` limits a run to one application **plus its booking group**, so the group still stays together.

**Response (`data`):**

```json
{
  "draftId": "…",
  "summary": {
    "totalApplications": 23, "allocated": 20, "notAllocated": 3,
    "firstPreferenceCount": 20, "fallbackCount": 0,
    "groups": { "total": 2, "keptTogether": 2, "sameFloor": 0, "splitUp": 0 },
    "averageCompatibility": 72,
    "byTier": { "1": { "label": "Accessibility (PwD) request", "units": 2, "students": 2, "allocated": 0 } }
  },
  "allocated": [{
    "applicationId": "APP-DEMO-006", "studentName": "Ishaan Gupta",
    "hostel": "Boys Hostel 1", "hostelCode": "BH-1", "roomNumber": "801", "bedNumber": "4",
    "tier": 5, "tierLabel": "Quiet zone / intensive study",
    "preferencePriority": 1, "matchedBy": "PREFERENCE",
    "compatibility": 53, "roomScore": 41.2,
    "reasons": ["1st preference met: BH-1 AC Quad.", "Lifestyle compatibility 53% with existing roommates.", "Quiet-zone floor 8."],
    "emailNotification": { "sent": true, "mode": "smtp" }
  }],
  "notAllocated": [{ "studentName": "Pooja Nair", "reason": "No vacant bed matched the preferences (GH-2 AC Single)." }]
}
```

`allocated` and `notAllocated` keep the same shape the dashboard already used, with extra fields added.

## Demo for the presentation

```bash
npm run seed                    # fresh hostels, rooms, beds (wipes the database)
npm run seed:allocation-demo    # 16 demo applicants: groups, PwD, quiet / night-owl profiles, girls
npm run dev
```

Admin dashboard → **Smart Allocation**. The floor map loads on its own: solid orange beds are allocated students, and dashed beds are students ready to allocate. Click any bed for details, then click **Allocate**. `seed:allocation-demo` can be re-run at any time: it frees its own students' beds and recreates them.

## Known limits

- The planner is **greedy**: it places one unit at a time in tier order and never moves someone already placed. It is fast and easy to explain, but not a global optimum. Two students who would match perfectly can end up apart if an earlier student took the last good bed.
- The quiet zone (floors 7–9) is a project policy assumption, set by `QUIET_ZONE_MIN_FLOOR` in the planner.
- The default seed fills every ground-floor (accessible) room, so PwD applicants are reported as not allocated until a floor-1 room is freed.
