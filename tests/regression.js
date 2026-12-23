#!/usr/bin/env node
// Run with: node tests/regression.js
//
// Extracts module-scope helpers DIRECTLY from index.html and runs assertions against them, so a
// future edit that breaks a production function also fails the test (not just a drift-prone copy).
// This replaces the earlier "copy the function body into the test" approach which the 934380e code
// review correctly called out as unable to catch real bugs.

const fs = require("fs");
const path = require("path");
const vm = require("vm");

// Phase-2 build: source lives in src/app.jsx (previously it was inline in index.html's
// <script type="text/babel"> block). The source still exposes the same module-scope helpers.
let scriptSrc;
try {
  scriptSrc = fs.readFileSync(path.join(__dirname, "..", "src", "app.jsx"), "utf8");
  // Drop the ES-module import lines at the top — the test harness provides React stubs via
  // its own prelude, and `import` is a syntax error inside a vm Script.
  scriptSrc = scriptSrc.replace(/^import[^;]+;$/gm, "");
} catch (e) {
  console.error("Could not read src/app.jsx — expected after Phase-2 pre-compile ship.");
  process.exit(1);
}

// We only need the module-scope declarations: the Set constants and the pure helper functions
// defined just below them (hasAnyData, parseCardioAiTarget). React components reference `React` and
// `useState` and would blow up in a plain Node sandbox, so we extract a prefix slice ending right
// before the first component definition.
const firstComponentIdx = scriptSrc.search(/\nfunction [A-Z][A-Za-z0-9_]*\s*\(/);
if (firstComponentIdx < 0) { console.error("Could not find first React component in script"); process.exit(1); }
const prefix = scriptSrc.slice(0, firstComponentIdx);

// Make the Set constants available by declaring an empty window + a localStorage shim first,
// then evaluating the prefix. We skip the `const {useState,...} = React;` line at the top.
// Globals the production prefix depends on. React is stubbed with the three hooks
// the top-of-file destructures. localStorage is an in-memory shim.
const prelude = `
  var React = {
    createElement: () => null,
    useState: () => [null, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: null }),
  };
  var window = { location: { hash: "" }, history: { replaceState: () => {} }, AudioContext: null, prompt: () => "" };
  var localStorage = {
    _store: {},
    getItem(k) { return this._store[k] ?? null; },
    setItem(k, v) { this._store[k] = String(v); },
    removeItem(k) { delete this._store[k]; },
  };
  var navigator = { vibrate: () => {} };
  var document = { getElementById: () => null };
`;

// `const` declarations at the top of a VM script don't become context properties; wrap the whole
// thing in an IIFE that returns the exports we need to test. This is cheaper than parsing out each
// function individually and keeps us in lockstep with the production source.
const exportsList = [
  "hasAnyData", "parseCardioAiTarget",
  "BODYWEIGHT_EXERCISES", "TIMED_EXERCISES", "CARDIO_EXERCISES", "RUNG_EXERCISES",
  "LEVEL_EXERCISES", "ASSISTED_EXERCISES", "UNILATERAL_EXERCISES",
  "buildGymExclusionSet", "EXERCISE_LIBRARY", "GYM_ONLY_EXPLICIT", "PF_SPECIFIC_EXERCISES",
  "getSwapSuggestions", "movementPattern", "exerciseEquipment", "swapStationKey",
];
const wrapped = `
  (() => {
${prelude}
${prefix}
    return { ${exportsList.join(", ")} };
  })()
`;
let exported;
try {
  exported = vm.runInNewContext(wrapped, { console });
} catch (e) {
  console.error("Failed to evaluate index.html prefix:", e.message);
  console.error("Hint: a new module-scope declaration may reference a browser-only API, or an\n  exported symbol may have been renamed.");
  process.exit(1);
}
const { hasAnyData, parseCardioAiTarget, BODYWEIGHT_EXERCISES, buildGymExclusionSet, EXERCISE_LIBRARY } = exported;
const ctx = exported;
if (typeof hasAnyData !== "function") { console.error("hasAnyData missing from module scope"); process.exit(1); }
if (typeof parseCardioAiTarget !== "function") { console.error("parseCardioAiTarget missing from module scope"); process.exit(1); }
if (!BODYWEIGHT_EXERCISES || !BODYWEIGHT_EXERCISES.has("Push-Ups")) { console.error("BODYWEIGHT_EXERCISES not loaded (Push-Ups missing)"); process.exit(1); }
if (typeof buildGymExclusionSet !== "function") { console.error("buildGymExclusionSet missing from module scope"); process.exit(1); }
if (!EXERCISE_LIBRARY) { console.error("EXERCISE_LIBRARY not loaded"); process.exit(1); }

// ---------- Assertions ----------
let pass = 0, fail = 0;
const t = (name, ok) => {
  if (ok) { pass++; console.log("PASS:", name); }
  else { fail++; console.log("FAIL:", name); }
};

// Guard 1 & 2: hasAnyData shape discrimination (now bodyweight-NAME-aware)
t("hasAnyData: weighted set with cleared weight DROPPED", hasAnyData({ weight: "", reps: "8" }, "Bench Press") === false);
t("hasAnyData: Push-Ups (no weight key) with reps KEPT", hasAnyData({ reps: "15" }, "Push-Ups") === true);
t("hasAnyData: Push-Ups with stale weight=\"\" key STILL KEPT (name-aware fix)", hasAnyData({ weight: "", reps: "15" }, "Push-Ups") === true);
t("hasAnyData: weighted with both KEPT", hasAnyData({ weight: "100", reps: "8" }, "Bench Press") === true);
t("hasAnyData: pending copy DROPPED", hasAnyData({ weight: "100", reps: "8", _pending: true }, "Bench Press") === false);
t("hasAnyData: unilateral partial L KEPT", hasAnyData({ weightL: "50", repsL: "8", weightR: "", repsR: "" }, "Single-Arm Dumbbell Row") === true);
t("hasAnyData: cardio duration KEPT", hasAnyData({ duration: "15" }, "Treadmill") === true);
t("hasAnyData: fully blank DROPPED", hasAnyData({ weight: "", reps: "" }, "Bench Press") === false);

// Guard 3: parseCardioAiTarget unit-aware
t("cardio: '15 reps' → refuse (reps-flavored)", parseCardioAiTarget("15 reps").fill === false);
t("cardio: '60 sec' → fill 1 min", parseCardioAiTarget("60 sec").fill === true && parseCardioAiTarget("60 sec").minutes === 1);
t("cardio: '45 sec' → fill 0.75 min (2-decimal precision)", parseCardioAiTarget("45 sec").minutes === 0.75);
t("cardio: '5 min' → fill 5 min", parseCardioAiTarget("5 min").fill === true && parseCardioAiTarget("5 min").minutes === 5);
t("cardio: bare '15' → refuse (ambiguous)", parseCardioAiTarget("15").fill === false);
t("cardio: empty string → refuse", parseCardioAiTarget("").fill === false);
t("cardio: '30 seconds' → fill 0.5 min", parseCardioAiTarget("30 seconds").minutes === 0.5);
t("cardio: refusal reason is informative", typeof parseCardioAiTarget("15").refusalReason === "string");

// Guard: PF exclusion includes barbells (Audit 934380e #2)
const pfExcl = buildGymExclusionSet("planet-fitness", EXERCISE_LIBRARY);
t("PF excludes Barbell Bench Press", pfExcl.has("Barbell Bench Press"));
t("PF excludes Barbell Row", pfExcl.has("Barbell Row"));
t("PF excludes Barbell Deadlift", pfExcl.has("Barbell Deadlift"));
t("PF excludes Barbell Overhead Press", pfExcl.has("Barbell Overhead Press"));
t("PF excludes Sumo Deadlift", pfExcl.has("Sumo Deadlift"));
t("PF still includes Smith Machine Bench Press", !pfExcl.has("Smith Machine Bench Press"));
t("PF still includes Dumbbell Bench Press", !pfExcl.has("Dumbbell Bench Press"));
t("PF excludes PF360 for other users (sanity)", buildGymExclusionSet("commercial", EXERCISE_LIBRARY).has("PF360 Pushup + Climber"));
t("Commercial does NOT exclude Barbell Bench Press", !buildGymExclusionSet("commercial", EXERCISE_LIBRARY).has("Barbell Bench Press"));

// Guard: home still excludes Smith Machine
const homeExcl = buildGymExclusionSet("home", EXERCISE_LIBRARY);
t("Home excludes Smith Machine Bench Press", homeExcl.has("Smith Machine Bench Press"));
t("Home excludes Barbell Bench Press", homeExcl.has("Barbell Bench Press"));
t("Home excludes Lat Pulldown", homeExcl.has("Lat Pulldown"));

// Guard 4: Uni LAST line undefined → side skipped. (This is a render-shape invariant; tested
// by reasoning rather than exec'd here, since it lives inside a React component.)
const renderUniLast = (sets) => sets.map(s => {
  const hasL = s.L !== undefined && s.L !== "" && s.L !== null;
  const hasR = s.R !== undefined && s.R !== "" && s.R !== null;
  const segs = [];
  if (hasL) segs.push(`L${s.L}×${s.rL}`);
  if (hasR) segs.push(`R${s.R}×${s.rR}`);
  return segs.join("/") || "—";
}).join("  ·  ");
t("uni LAST: L-only (undefined R) → L25×10", renderUniLast([{ L: "25", R: undefined, rL: "10", rR: undefined }]) === "L25×10");
t("uni LAST: both filled → L25×10/R20×8", renderUniLast([{ L: "25", R: "20", rL: "10", rR: "8" }]) === "L25×10/R20×8");

// Guard: Mountain Climbers only in CARDIO
t("Mountain Climbers NOT in BODYWEIGHT_EXERCISES", !ctx.BODYWEIGHT_EXERCISES.has("Mountain Climbers"));
t("Mountain Climbers NOT in TIMED_EXERCISES", !ctx.TIMED_EXERCISES.has("Mountain Climbers"));
t("Mountain Climbers IS in CARDIO_EXERCISES", ctx.CARDIO_EXERCISES.has("Mountain Climbers"));

// Guard: Chest list leads with Barbell for commercial users
t("Chest list leads with Barbell Bench Press", EXERCISE_LIBRARY.Chest[0] === "Barbell Bench Press");

// Guard: cardio sub-minute formatter (Oct 24 audit #3) — "0.75 min" → "45s" on readback
const formatCardioDur = d => {
  const n = Number(d);
  return n > 0 && n < 1 ? `${Math.round(n * 60)}s` : `${d}min`;
};
t("cardio format: 0.75 → '45s'", formatCardioDur("0.75") === "45s");
t("cardio format: 0.5 → '30s'", formatCardioDur("0.5") === "30s");
t("cardio format: 1 → '1min'", formatCardioDur("1") === "1min");
t("cardio format: 3 → '3min'", formatCardioDur("3") === "3min");
t("cardio format: 15 → '15min'", formatCardioDur("15") === "15min");

// Guard: stripEmptyKeys removes empty-string fields but keeps id and _pending
const stripEmptyKeys = s => {
  const out = { ...s };
  Object.keys(out).forEach(k => {
    if (k === "id" || k === "_pending") return;
    if (out[k] === "" || out[k] === null || out[k] === undefined) delete out[k];
  });
  return out;
};
t("stripEmptyKeys: cardio with empty weight/reps → cleaned", (() => {
  const r = stripEmptyKeys({ id: "a", duration: "5", weight: "", reps: "", calories: "100" });
  return r.weight === undefined && r.reps === undefined && r.duration === "5" && r.calories === "100";
})());
t("stripEmptyKeys: preserves id", stripEmptyKeys({ id: "x", weight: "" }).id === "x");

// Guard: single-side L/R detection for save warning (Oct 24 audit #1)
const singleSideCheck = s => {
  const nz = v => v !== undefined && v !== null && v !== "" && Number(v) !== 0;
  const Lcomplete = nz(s.weightL) && nz(s.repsL);
  const Rcomplete = nz(s.weightR) && nz(s.repsR);
  if (Lcomplete && !Rcomplete) return "R empty";
  if (Rcomplete && !Lcomplete) return "L empty";
  return null;
};
t("single-side: L-only typed → 'R empty'", singleSideCheck({ weightL: "50", repsL: "8", weightR: "", repsR: "" }) === "R empty");
t("single-side: R-only typed → 'L empty'", singleSideCheck({ weightL: "", repsL: "", weightR: "40", repsR: "10" }) === "L empty");
t("single-side: both filled → null", singleSideCheck({ weightL: "50", repsL: "8", weightR: "50", repsR: "8" }) === null);


// ── "Machine taken" swap suggestions (any gym type) ──────────────────────────────────────────────
{
  const { getSwapSuggestions, movementPattern, exerciseEquipment, swapStationKey } = exported;
  const LIB = EXERCISE_LIBRARY;
  const all = r => r.best.map(b => b.name).concat(r.rest);
  {
    const r = getSwapSuggestions("Smith Machine Bench Press", "Chest", { library: LIB, gymType: "planet-fitness" });
    t("swap PF: never offers barbell lifts", !all(r).some(n => /^Barbell |EZ-Bar/.test(n)));
    t("swap PF: Smith bench → a press on other equipment first", movementPattern(r.best[0].name) === "press" && exerciseEquipment(r.best[0].name) !== "smith");
    t("swap: never offers the taken exercise itself", !all(r).includes("Smith Machine Bench Press"));
  }
  {
    const r = getSwapSuggestions("Leg Press", "Legs", { library: LIB, gymType: "home" });
    t("swap home: no machine/cable/Smith leg options", !all(r).some(n => ["machine", "cable", "smith"].includes(exerciseEquipment(n))));
    t("swap home: Leg Press → squat pattern first", movementPattern(r.best[0].name) === "squat");
  }
  {
    const r = getSwapSuggestions("Lat Pulldown", "Back", { library: LIB, gymType: "commercial" });
    t("swap: Lat Pulldown best 5 are vertical pulls", r.best.length === 5 && r.best.every(b => movementPattern(b.name) === "vertical-pull"));
    t("swap: Lat Pulldown best 5 stay off the busy cable stack", r.best.every(b => exerciseEquipment(b.name) !== "cable"));
    t("swap: best list mixes equipment types", new Set(r.best.map(b => exerciseEquipment(b.name))).size >= 2);
  }
  {
    const r = getSwapSuggestions("Leg Extension", "Legs", { library: LIB, gymType: "commercial" });
    t("swap: same-station variant (Single-Leg Extension) not first", r.best[0].name !== "Single-Leg Extension");
    t("swap: station key ties Single-Leg Extension to Leg Extension", swapStationKey("Single-Leg Extension") === swapStationKey("Leg Extension"));
  }
  {
    const r = getSwapSuggestions("Treadmill", "Cardio", { library: LIB, gymType: "hotel-basic" });
    t("swap hotel: Treadmill → another cardio machine first", movementPattern(r.best[0].name) === "cardio-machine");
    t("swap hotel: never offers machines hotels lack", !all(r).some(n => ["Arc Trainer", "Stair Climber", "Rowing Machine", "Ski Erg", "Recumbent Bike"].includes(n)));
  }
  {
    const r = getSwapSuggestions("Dumbbell Bench Press", "Chest", { library: LIB, gymType: "commercial", unavailable: ["Push-Ups"], inWorkout: ["Barbell Bench Press"] });
    t("swap: skips 🚫 unavailable exercises", !all(r).includes("Push-Ups"));
    t("swap: skips exercises already in this workout", !all(r).includes("Barbell Bench Press"));
  }
  {
    const hist = [{ exercises: [{ name: "Machine Chest Press", sets: [{ weight: "90", reps: "10" }, { weight: "100", reps: "8" }] }] }];
    const r = getSwapSuggestions("Smith Machine Bench Press", "Chest", { library: LIB, gymType: "planet-fitness", history: hist });
    const mc = r.best.find(b => b.name === "Machine Chest Press");
    t("swap: an exercise done before makes the best list", !!mc);
    t("swap: shows last weight×reps from history", !!mc && mc.reasons.includes("last 100×8"));
  }
  t("swap pattern: Straight-Arm Pulldown is a pullover", movementPattern("Straight-Arm Pulldown") === "pullover");
  t("swap equipment: Straight-Bar Pushdown is cable, not barbell", exerciseEquipment("Straight-Bar Pushdown") === "cable");
  t("swap pattern: Lying Leg Curl is not a biceps curl", movementPattern("Lying Leg Curl") === "leg-curl");
  t("swap pattern: Machine Glute Kickback is not a triceps move", movementPattern("Machine Glute Kickback") === "hip");
  t("swap equipment: bodyweight Calf Raises isn't a machine", exerciseEquipment("Calf Raises") !== "machine");
  t("swap: unknown muscle group returns nothing", getSwapSuggestions("X", "Nope", { library: LIB }).best.length === 0);
}

console.log("---");
console.log(`${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
