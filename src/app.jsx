// === REGRESSION GUARDS (invariants that broke in past audits — do not undo without tests) ===
//
// 1. hasAnyData: a weighted-exercise set with weight="" and reps=N must DROP, not keep as BW.
//    Required test: {weight:"",reps:"8"} → false. Push-Ups {reps:"8"} (no weight key) → true.
//
// 2. blankSet() for bodyweight exercises MUST NOT include a weight key. Same for parseEx.
//    (Audit 54e8ceb #1: Push-Ups dropped on save when weight="" existed on the set.)
//
// 3. Cardio ✓ MUST NOT auto-fill when the AI target is reps-flavored or a bare number.
//    Required: aiReps="15 reps" → no fill. aiReps="60 sec" → fill 1 min. aiReps="5 min" → fill 5 min.
//    aiReps="5" (bare) → no fill.
//
// 4. L/R uni history: empty side must be undefined (not "—"), so the LAST-line formatter can skip it.
//    Required: a one-side-only set renders as "L25×10" (no R segment), not "L25×10/R—×—".
//
// 5. Save warning MUST name pending copied rows that still carry numbers.
//    Required: {weight:"100",reps:"8",_pending:true} → "exercise set N (copied, not confirmed)".
//
// 6. Mountain Climbers MUST stay in CARDIO_EXERCISES only. Having it also in TIMED_EXERCISES
//    routes "40 seconds" through the sec field but saves as "40min" via cardio defaults.
//
// 7. matchesAi suppresses "below last" when the typed value equals the AI target. Needed because
//    a planned deload at 45 shouldn't show "below last: 45lb" when the user types 45.
//
// 8. Cardio equipment on gym type change: always UNION pruned-current with new-type-defaults so
//    switching never leaves the picker missing common items (home→commercial restores Treadmill etc.).
//
// 9. Grip/arm fields: no longer rendered, no longer in buildUserContextFromProfile, no longer in
//    supersetRules. Stored values on legacy profiles are preserved on spread but ignored.
//
// 10. Bodyweight clear path: saving profile.bodyweight=0 must REMOVE the ironlog:bodyweight key
//     and also strip it from the AI's progression calcs (actualLoad only computes if bw>0).
//
// === END REGRESSION GUARDS ===
import React, { useState, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { Capacitor, registerPlugin } from '@capacitor/core';

// Native Filesystem + Share plugins (@capacitor/filesystem, @capacitor/share — the npm packages
// stay in package.json so `cap sync` bundles their Android code). Registered directly instead of
// importing the packages' JS so the bundle doesn't carry their browser fallbacks (~20 KB of
// IndexedDB code the web build never calls). Only used when isNativeApp() is true, and registered
// lazily so nothing Capacitor-specific runs at module load (keeps the vm regression harness happy).
let _nativeFs=null,_nativeShare=null;
function nativeFilesystem(){return _nativeFs||(_nativeFs=registerPlugin('Filesystem'));}
function nativeShare(){return _nativeShare||(_nativeShare=registerPlugin('Share'));}
const FS_DIR_CACHE = "CACHE";   // Directory.Cache
const FS_ENC_UTF8 = "utf8";     // Encoding.UTF8

// True inside the Google Play / App Store build (Capacitor WebView), false in a normal browser
// tab or installed PWA. Gates native-only behaviour: backup via share sheet, camera capture,
// hiding the PWA install card and the tip jar, skipping the service worker.
function isNativeApp(){try{return Capacitor.isNativePlatform();}catch(e){return false;}}

function loadHistory(){try{return JSON.parse(localStorage.getItem("ironlog:history")||"[]");}catch{return[];}}
function saveHistory(h){try{localStorage.setItem("ironlog:history",JSON.stringify(h));}catch(e){}}
// Returns a Promise<boolean>: true when the backup was handed off, false when the user closed
// the native share sheet without choosing a destination.
async function exportData(){
  // Pull videos/video-logs/lvl3-sessions straight from localStorage so this file doesn't depend on
  // the GymTracker helpers being hoisted above it.
  let videos=[],videoLogs={},lvl3Sessions=[];
  try{videos=JSON.parse(localStorage.getItem("ironlog:videos")||"[]");}catch(e){}
  try{videoLogs=JSON.parse(localStorage.getItem("ironlog:video-logs")||"{}");}catch(e){}
  try{lvl3Sessions=JSON.parse(localStorage.getItem("ironlog:lvl3-sessions")||"[]");}catch(e){}
  const data={
    history:loadHistory(),
    dynamicLibrary:loadDynamicLibrary(),
    youtubeLinks:loadYoutubeUrls(),
    difficultExercises:loadDifficultExercises(),
    unavailableExercises:loadUnavailableExercises(),
    bodyweight:loadBodyweight(),
    intensityLevel:loadIntensityLevel(),
    cardioEquipment:loadCardioEquipment(),
    playlists:loadPlaylists(),activePlaylist:loadActivePlaylist(),
    videos,
    videoLogs,
    lvl3Sessions,
    profile:loadProfile(),
    exportedAt:new Date().toISOString(),
    version:"90strong-v3"
  };
  const json=JSON.stringify(data,null,2);
  const filename=`90strong-backup-${new Date().toISOString().slice(0,10)}.json`;
  if(isNativeApp()){
    // The Android WebView ignores <a download> on blob: URLs, so the browser path below silently
    // does nothing in the store build. Write the file to the app cache and open the system share
    // sheet instead — the user picks Drive, Files, Gmail, etc.
    const res=await nativeFilesystem().writeFile({path:filename,data:json,directory:FS_DIR_CACHE,encoding:FS_ENC_UTF8});
    try{
      await nativeShare().share({title:"90Strong backup",files:[res.uri],dialogTitle:"Save your 90Strong backup"});
    }catch(e){
      if(/cancel/i.test(String(e&&e.message)))return false;
      throw e;
    }
    return true;
  }
  const blob=new Blob([json],{type:"application/json"});
  const url=URL.createObjectURL(blob);
  const a=document.createElement("a");
  a.href=url;a.download=filename;
  document.body.appendChild(a);a.click();
  document.body.removeChild(a);URL.revokeObjectURL(url);
  return true;
}
// Hoisted URL sanitizer — used by import AND by any component rendering a user-supplied link.
// Rejects javascript:, data:, vbscript: etc. Only https:// to YouTube hosts is allowed.
function isSafeYoutubeUrl(raw){
  if(!raw||typeof raw!=="string")return false;
  try{
    const u=new URL(raw.trim());
    if(u.protocol!=="https:"&&u.protocol!=="http:")return false;
    const host=u.hostname.toLowerCase().replace(/^www\./,"");
    return host==="youtube.com"||host==="m.youtube.com"||host==="youtu.be"||host==="youtube-nocookie.com";
  }catch(e){return false;}
}
function importData(file,onDone){
  const reader=new FileReader();
  reader.onload=e=>{
    try{
      const data=JSON.parse(e.target.result);
      if(!data||typeof data!=="object"||!data.version||!data.history||!Array.isArray(data.history))throw new Error("Invalid backup file");
      saveHistory(data.history);
      if(data.dynamicLibrary&&typeof data.dynamicLibrary==="object")saveDynamicLibrary(data.dynamicLibrary);
      // youtubeLinks: filter out any entry whose URL isn't a safe YouTube link (protects against javascript: injection via tampered backups)
      if(data.youtubeLinks&&typeof data.youtubeLinks==="object"){
        const clean={};Object.entries(data.youtubeLinks).forEach(([k,v])=>{if(isSafeYoutubeUrl(v))clean[k]=v;});
        localStorage.setItem("ironlog:ytlinks",JSON.stringify(clean));
      }
      if(Array.isArray(data.difficultExercises))localStorage.setItem("ironlog:difficult",JSON.stringify(data.difficultExercises));
      if(Array.isArray(data.unavailableExercises))localStorage.setItem("ironlog:unavailable",JSON.stringify(data.unavailableExercises));
      // Only overwrite bodyweight if the backup actually has one; a null/0/missing field preserves the current value.
      if((typeof data.bodyweight==="number"&&data.bodyweight>0)||(typeof data.bodyweight==="string"&&data.bodyweight.trim()!==""&&parseFloat(data.bodyweight)>0))saveBodyweight(data.bodyweight);
      if(data.intensityLevel===1||data.intensityLevel===2||data.intensityLevel===3)saveIntensityLevel(data.intensityLevel);
      if(data.cardioEquipment&&typeof data.cardioEquipment==="object")localStorage.setItem("ironlog:cardio",JSON.stringify(data.cardioEquipment));
      if(Array.isArray(data.playlists))savePlaylists(data.playlists);
      if(data.activePlaylist)saveActivePlaylist(data.activePlaylist);
      // v2 additions: videos, video logs, LVL3 sessions. Also sanitize video URLs for safety.
      if(Array.isArray(data.videos)){
        const safeVideos=data.videos.filter(v=>v&&typeof v==="object"&&isSafeYoutubeUrl(v.url));
        localStorage.setItem("ironlog:videos",JSON.stringify(safeVideos));
      }
      if(data.videoLogs&&typeof data.videoLogs==="object")localStorage.setItem("ironlog:video-logs",JSON.stringify(data.videoLogs));
      if(Array.isArray(data.lvl3Sessions))localStorage.setItem("ironlog:lvl3-sessions",JSON.stringify(data.lvl3Sessions));
      if(data.profile&&typeof data.profile==="object"){
        // Imported profiles that lack gymType are treated the same way loadProfile treats a
        // legacy stored profile: no gymType key = pre-gymType-era export = Planet Fitness.
        // Audit 5d5f0f8 Medium #3: the old "commercial" default here didn't match loadProfile's
        // PF default, so a user re-importing their own backup would see their gym type change.
        const merged={...DEFAULT_PROFILE,...data.profile};
        if(!data.profile.gymType)merged.gymType="planet-fitness";
        // Preserve the current bodyweight if the imported profile doesn't have one — stops an older
        // backup from silently wiping a value the user set after that backup was taken.
        if(data.profile.bodyweight===undefined||data.profile.bodyweight===null||Number(data.profile.bodyweight)<=0){
          const current=loadBodyweight();
          if(current>0)merged.bodyweight=current;
        }
        saveProfile(merged);
      }
      onDone(true);
    }catch(err){onDone(false,err.message);}
  };
  reader.readAsText(file);
}
// User profile — personal AI context + progression preferences. Replaces hardcoded "Mike" values.
const DEFAULT_PROFILE={
  gymType:"commercial",     // "planet-fitness" | "commercial" | "home" | "hotel-basic"
  priorityMuscle:"",
  dumbbellMax:75,
  dominantSide:"none",      // "none" | "right" | "left"
  // gripStrength / armLength were removed from the UI and the AI prompt. Any stored values in a
  // legacy profile are preserved on spread, but nothing reads them.
  inclinePreference:false,  // if true, AI defaults bench to incline
  compoundIncrement:5,      // lb to add when all reps completed
  isolationIncrement:2.5,   // lb to add when all reps completed
  sessionTimeBudget:0,      // minutes; 0 = no cap, AI programs normally
  bodyweight:0,             // lb; mirrored to ironlog:bodyweight so header BW button stays in sync
  notes:""                  // freeform additional context for the AI
};
function loadProfile(){
  try{
    const stored=JSON.parse(localStorage.getItem("ironlog:profile")||"null");
    if(!stored){
      // No profile yet — seed bodyweight from the standalone BW key if the header button was used first.
      return {...DEFAULT_PROFILE,bodyweight:loadBodyweight()||0};
    }
    // Back-compat: profiles saved BEFORE the gymType field existed were all Planet Fitness users
    // (that was the only supported gym at the time). Keep that as their default on upgrade so an
    // existing user's PF-specific library doesn't silently change categories under them. Audit
    // d015a4d #9 flagged the earlier "commercial by default" flip as a regression. Fresh installs
    // (no stored profile at all) still get Commercial from DEFAULT_PROFILE.
    const merged={...DEFAULT_PROFILE,...stored};
    if(!stored.gymType)merged.gymType="planet-fitness";
    // Back-compat: profiles saved before bodyweight existed — fall back to the standalone BW key.
    if(stored.bodyweight===undefined)merged.bodyweight=loadBodyweight()||0;
    return merged;
  }catch{return DEFAULT_PROFILE;}
}
function saveProfile(p){
  try{
    localStorage.setItem("ironlog:profile",JSON.stringify(p));
    // Mirror bodyweight to the standalone key so the header BW button, assisted-machine math,
    // and GAINS volume calc see it. A cleared field (0, blank, or NaN) propagates as "cleared"
    // so stale values can't linger behind the scenes and leak into the AI prompt.
    const bw=Number(p.bodyweight);
    if(bw>0)saveBodyweight(bw);
    else try{localStorage.removeItem("ironlog:bodyweight");}catch(e){}
  }catch(e){}
}
// Build the USER CONTEXT paragraph in the AI prompt from the profile. Only emits lines for non-default values,
// so a neutral profile produces no quirks and the AI programs generically.
function buildUserContextFromProfile(p){
  const lines=["IMPORTANT USER CONTEXT:"];
  // Gym equipment line — varies by gym type. Mike's PF context is one option among several.
  const gym=p.gymType||"commercial";
  const dbMax=p.dumbbellMax||75;
  if(gym==="planet-fitness"){
    lines.push(`- GYM: Planet Fitness — Smith machines, dumbbells up to ${dbMax}lb, full cable stations, standard machines. NO FREE BARBELLS. For any barbell press movement (bench, incline, overhead) ALWAYS substitute the Smith Machine version. Never suggest free-barbell exercises.`);
  } else if(gym==="home"){
    lines.push(`- GYM: Home gym — assume dumbbells up to ${dbMax}lb and bodyweight exercises. Do NOT suggest machines, cables, or Smith machines unless the user's notes say they have them. Favor dumbbell and bodyweight compounds, bands if mentioned in notes.`);
  } else if(gym==="hotel-basic"){
    lines.push(`- GYM: Hotel / basic gym — assume limited equipment: a few dumbbells (max ${dbMax}lb), maybe a bench and treadmill. Do NOT suggest cables, specialty machines, barbells, or Smith machines. Favor dumbbell and bodyweight movements the user can do with minimal equipment.`);
  } else {
    lines.push(`- GYM: Full commercial gym — free barbells, dumbbells up to ${dbMax}lb, Smith machines, full cable stations, standard machines all available. Suggest the exercise variant that's most appropriate for the movement; barbells are fine when they're the best fit.`);
  }
  if(p.priorityMuscle)lines.push(`- PRIORITY MUSCLE: ${p.priorityMuscle} — user feels this group is lagging and wants emphasis. Allocate at least 1 extra set or an additional accessory for ${p.priorityMuscle} when the day's focus includes it.`);
  if(p.dominantSide==="right"){
    lines.push("- RIGHT SIDE DOMINANCE causing left-side strength imbalance.");
    lines.push("- PRIORITIZE unilateral exercises for Back and Chest when they fit the day's focus.");
    lines.push("- For bilateral exercises the tip should say: start with LEFT side first, match on right.");
  } else if(p.dominantSide==="left"){
    lines.push("- LEFT SIDE DOMINANCE causing right-side strength imbalance.");
    lines.push("- PRIORITIZE unilateral exercises for Back and Chest when they fit the day's focus.");
    lines.push("- For bilateral exercises the tip should say: start with RIGHT side first, match on left.");
  }
  if(p.inclinePreference)lines.push("- For dumbbell press variations the user PREFERS INCLINE — default to incline (30-45°) unless flat is specifically more appropriate; always state the angle in the tip.");
  // Grip strength and arm length were removed from the Profile UI; the lines they emitted into the
  // AI prompt go with them. If a legacy profile still has non-default values, they're ignored.
  const budget=parseInt(p.sessionTimeBudget||0)||0;
  if(budget>0){
    lines.push(`- TIME BUDGET: user has ~${budget} minutes for the whole session (warm-up to finisher). Size the plan to fit: fewer superset pairs if budget is tight (3 pairs for <30 min, 4 for 30-45 min, 5 for 45+ min), and shorten the finisher to ${budget<30?"3":"4"} exercises if the budget is under 45 min. Keep rest periods tight.`);
  }
  if((p.notes||"").trim())lines.push(`- ADDITIONAL USER NOTES: ${p.notes.trim()}`);
  return lines.join("\n");
}
function loadApiKey(){return localStorage.getItem("ironlog:apikey")||"";}
// Tester key for closed-testing builds of the Android app. build.js injects it from the
// TESTER_API_KEY GitHub secret into the Android bundle only (www/app.js); the web build
// served from the public repo always gets "". A key the user saves themselves wins.
const BUILTIN_TESTER_KEY=(typeof __TESTER_API_KEY__!=="undefined"?__TESTER_API_KEY__:"");
function builtInKey(){return isNativeApp()?BUILTIN_TESTER_KEY:"";}
function loadKeySkipped(){return localStorage.getItem("ironlog:key-skipped")==="1";}
function saveKeySkipped(v){try{if(v)localStorage.setItem("ironlog:key-skipped","1");else localStorage.removeItem("ironlog:key-skipped");}catch(e){}}
// One-tap tester onboarding: if the page loads with #key=sk-ant-... in the URL, grab it, save it,
// and immediately strip it from the URL bar so it's not visible in history / screenshots.
function extractKeyFromHash(){
  try{
    if(typeof window==="undefined"||!window.location.hash)return null;
    const params=new URLSearchParams(window.location.hash.replace(/^#/,""));
    const key=params.get("key");
    if(!key||!/^sk-ant-/.test(key))return null;
    params.delete("key");
    const remaining=params.toString();
    const cleanUrl=window.location.pathname+window.location.search+(remaining?"#"+remaining:"");
    window.history.replaceState(null,"",cleanUrl);
    return key;
  }catch(e){return null;}
}
function saveApiKey(k){localStorage.setItem("ironlog:apikey",k);}
// AI data-sharing consent (Apple App Review 5.1.2(i) + Google Play Data Safety).
// Must be given explicitly before the FIRST request that sends workout/profile data to Anthropic.
// Stored as an ISO timestamp so we can show "accepted on X" and let the user revoke.
function loadAiConsent(){try{return localStorage.getItem("ironlog:ai-consent-at")||"";}catch{return"";}}
function saveAiConsent(ts){try{localStorage.setItem("ironlog:ai-consent-at",ts||new Date().toISOString());}catch(e){}}
function clearAiConsent(){try{localStorage.removeItem("ironlog:ai-consent-at");}catch(e){}}
function loadDynamicLibrary(){try{return JSON.parse(localStorage.getItem("ironlog:library")||"{}");}catch{return{};}
}
function saveDynamicLibrary(lib){try{localStorage.setItem("ironlog:library",JSON.stringify(lib));_mergedLibraryCache=null;}catch(e){}}
let _mergedLibraryCache=null;
function addToLibrary(muscle,name){
  if(!muscle||!name)return;
  const lib=loadDynamicLibrary();
  if(!lib[muscle])lib[muscle]=[];
  if(!lib[muscle].includes(name)){lib[muscle].push(name);saveDynamicLibrary(lib);}
}
function loadDraftSession(){
  try{
    const d=JSON.parse(localStorage.getItem("ironlog:draft")||"null");
    if(!d||!d.exercises||!d.loadedFromAI)return d;
    // Migration: a pre-fix draft from an AI plan may have set values prefilled with the AI's weight/reps.
    // Those should NOT survive restore as "done." Blank them out — the AI target still lives on aiWeight/aiReps.
    // We detect a pre-fix draft by its savedAt timestamp (anything saved before migration cutoff).
    const CUTOFF=new Date("2026-10-14T10:00:00-07:00").getTime();
    if(d.savedAt&&d.savedAt>=CUTOFF)return d;
    const scrubbed={...d,exercises:d.exercises.map(ex=>{
      // Only scrub if aiWeight/aiReps is present (so we know these came from the AI, not the user)
      if(!ex.aiWeight&&!ex.aiReps)return ex;
      return{...ex,sets:(ex.sets||[]).map(s=>{
        const next={...s};
        if(next.weight===ex.aiWeight)next.weight="";
        if(next.reps===ex.aiReps)next.reps="";
        if(next.weightL===ex.aiWeight)next.weightL="";
        if(next.weightR===ex.aiWeight)next.weightR="";
        if(next.repsL===ex.aiReps)next.repsL="";
        if(next.repsR===ex.aiReps)next.repsR="";
        return next;
      })};
    })};
    return scrubbed;
  }catch{return null;}
}
function saveDraftSession(exercises,note,loadedFromAI){try{localStorage.setItem("ironlog:draft",JSON.stringify({exercises,note,loadedFromAI,savedAt:Date.now()}));}catch(e){}}
function clearDraftSession(){try{localStorage.removeItem("ironlog:draft");}catch(e){}}
// Session timing (LVL1/LVL2) — persisted separately from draft so it survives reloads during a workout.
// Shape: {startTime:number, endTime:number|null, exerciseTimes:{[exId]:{start:number,end:number}}}
function loadSessionTiming(){try{return JSON.parse(localStorage.getItem("ironlog:session-timing")||"null");}catch{return null;}}
function saveSessionTiming(t){try{if(t)localStorage.setItem("ironlog:session-timing",JSON.stringify(t));else localStorage.removeItem("ironlog:session-timing");}catch(e){}}
function clearSessionTiming(){try{localStorage.removeItem("ironlog:session-timing");}catch(e){}}
function formatDuration(sec){if(sec<0)sec=0;if(sec<60)return sec+"s";const m=Math.floor(sec/60);const s=sec%60;if(m<60)return m+":"+String(s).padStart(2,"0");const h=Math.floor(m/60);return h+"h "+(m%60)+"m";}
function beep(){try{const AC=window.AudioContext||window.webkitAudioContext;if(!AC)return;const ctx=new AC();const osc=ctx.createOscillator();const gain=ctx.createGain();osc.connect(gain);gain.connect(ctx.destination);osc.frequency.value=880;osc.type="sine";gain.gain.setValueAtTime(0.25,ctx.currentTime);gain.gain.exponentialRampToValueAtTime(0.001,ctx.currentTime+0.4);osc.start();osc.stop(ctx.currentTime+0.4);setTimeout(()=>{try{ctx.close();}catch(e){}},500);}catch(e){}}
function loadPlaylists(){try{return JSON.parse(localStorage.getItem("ironlog:playlists")||"[]");}catch{return[];}}
function savePlaylists(list){try{localStorage.setItem("ironlog:playlists",JSON.stringify(list));}catch(e){}}
function loadActivePlaylist(){try{return JSON.parse(localStorage.getItem("ironlog:playlist-active")||"null");}catch{return null;}}
function saveActivePlaylist(p){try{localStorage.setItem("ironlog:playlist-active",JSON.stringify(p));}catch(e){}}
function loadBodyweight(){return parseFloat(localStorage.getItem("ironlog:bodyweight")||"0")||0;}
function saveBodyweight(w){try{localStorage.setItem("ironlog:bodyweight",String(w));}catch(e){}}
function loadIntensityLevel(){return parseInt(localStorage.getItem("ironlog:intensity")||"1");}
function saveIntensityLevel(l){try{localStorage.setItem("ironlog:intensity",String(l));}catch(e){}}
function loadCardioEquipment(){
  try{
    let gymType="commercial";
    try{const p=JSON.parse(localStorage.getItem("ironlog:profile")||"null");if(p&&p.gymType)gymType=p.gymType;}catch(e){}
    const s=localStorage.getItem("ironlog:cardio");
    // Normalize legacy "Stationary Bike" entries to "Bike" (matches the exercise library's name).
    const normalize=(list)=>Array.from(new Set((list||[]).map(it=>it==="Stationary Bike"?"Bike":it)));
    if(s){
      const stored=normalize(JSON.parse(s));
      // Prune items the current gym type can't have. Covers users who set up with Commercial, picked
      // machines, then switched to Home or Hotel-basic — they shouldn't carry Arc Trainer into Home.
      const impossible=gymType==="home"?["Treadmill","Bike","Recumbent Bike","Elliptical","Arc Trainer","Stair Climber","Rowing Machine","Ski Erg"]
        :gymType==="hotel-basic"?["Arc Trainer","Stair Climber","Rowing Machine","Ski Erg","Recumbent Bike"]
        :[];
      const pruned=stored.filter(it=>!impossible.includes(it));
      // If the prune emptied the list for a home user, give them Jump Rope as a safe default
      if(!pruned.length&&gymType==="home")return["Jump Rope"];
      if(!pruned.length&&gymType==="hotel-basic")return["Treadmill","Jump Rope"];
      return pruned;
    }
    // No stored selection yet — default based on the user's gym type.
    if(gymType==="home")return["Jump Rope"];
    if(gymType==="hotel-basic")return["Treadmill","Elliptical","Jump Rope"];
    return["Treadmill","Bike","Elliptical","Stair Climber","Recumbent Bike"];
  }catch{return["Treadmill","Bike","Elliptical","Stair Climber","Recumbent Bike"];}
}
function saveCardioEquipment(list){try{localStorage.setItem("ironlog:cardio",JSON.stringify(list));}catch(e){}}
function loadUnavailableExercises(){try{return JSON.parse(localStorage.getItem("ironlog:unavailable")||"[]");}catch{return[];}}
function toggleUnavailableExercise(name){
  const list=loadUnavailableExercises();
  const idx=list.indexOf(name);
  if(idx>=0)list.splice(idx,1);else list.push(name);
  try{localStorage.setItem("ironlog:unavailable",JSON.stringify(list));}catch(e){}
  return list.includes(name);
}
function loadDifficultExercises(){try{return JSON.parse(localStorage.getItem("ironlog:difficult")||"[]");}catch{return[];}}
function toggleDifficultExercise(name){
  const list=loadDifficultExercises();
  const idx=list.indexOf(name);
  if(idx>=0)list.splice(idx,1);else list.push(name);
  try{localStorage.setItem("ironlog:difficult",JSON.stringify(list));}catch(e){}
  return list.includes(name);
}
function loadYoutubeUrls(){try{return JSON.parse(localStorage.getItem("ironlog:ytlinks")||"{}");}catch{return{};}}
// PLAY feature: saved YouTube workout videos (Shorts or regular). Videos stored as [{id,name,url,videoId,notes}]
function loadVideos(){try{const raw=JSON.parse(localStorage.getItem("ironlog:videos")||"[]");const migrated=raw.map(migrateVideoToV2);if(migrated.some((v,i)=>v!==raw[i]))saveVideos(migrated);return migrated;}catch{return[];}}
function saveVideos(v){try{localStorage.setItem("ironlog:videos",JSON.stringify(v));}catch(e){}}
// Per-video session logs: { [videoId]: [{ts,date,weight,reps}] } — stored separately from workout history since videos are workouts-of-many-movements, not single exercises
function loadVideoLogs(){try{return JSON.parse(localStorage.getItem("ironlog:video-logs")||"{}");}catch{return{};}}
function saveVideoLogs(logs){try{localStorage.setItem("ironlog:video-logs",JSON.stringify(logs));}catch(e){}}
// Video v2: exercises are now structured, tips remain freeform. Migrate notes → exercises line-by-line.
function migrateVideoToV2(v){
  if(v.exercises)return v; // already migrated
  const lines=(v.notes||"").split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  const exercises=lines.map(l=>({id:Math.random().toString(36).slice(2,10),name:l}));
  return{...v,exercises,tips:""};
}
// LVL3 sessions: cross-video circuits, stored separately. { id, ts, date, status, entries: [{id, name, sourceVideoId, sourceVideoName, weight, reps, done}] }
function loadLvl3Sessions(){try{return JSON.parse(localStorage.getItem("ironlog:lvl3-sessions")||"[]");}catch{return[];}}
function saveLvl3Sessions(s){try{localStorage.setItem("ironlog:lvl3-sessions",JSON.stringify(s));}catch(e){}}
function parseYouTubeId(url){if(!url)return null;const m=url.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);return m?m[1]:null;}
function youtubeThumb(vid){return vid?`https://img.youtube.com/vi/${vid}/mqdefault.jpg`:"";}
function youtubeEmbedUrl(vid){return vid?`https://www.youtube.com/embed/${vid}?loop=1&playlist=${vid}&autoplay=1&mute=1&rel=0&modestbranding=1&playsinline=1`:"";}
// Videos that get seeded into the user's library once (v1). Merged by videoId — deletions stick, dupes skipped.
const CURATED_VIDEOS=[
  {name:"Full Body Dumbbell",url:"https://www.youtube.com/watch?v=vEhgmv1-uSI",videoId:"vEhgmv1-uSI"},
  {name:"Shoulder Barbell Combo",url:"https://youtu.be/uoUwKLabjF4",videoId:"uoUwKLabjF4"},
  {name:"Full Body Flamer",url:"https://youtu.be/aybMUkeJ4NE",videoId:"aybMUkeJ4NE"},
  {name:"Squat Cardio Combo",url:"https://youtu.be/8lpoS231-Hk",videoId:"8lpoS231-Hk"},
  {name:"Ab Dumbbell Combo",url:"https://youtu.be/9jqJiaxmMYo",videoId:"9jqJiaxmMYo"},
  {name:"Bicep Combo",url:"https://youtu.be/utrqnIwGmfU",videoId:"utrqnIwGmfU"},
];
function seedCuratedVideosOnce(){
  try{
    if(localStorage.getItem("ironlog:seeded-videos-v1"))return null;
    const existing=loadVideos();
    const existingIds=new Set(existing.map(v=>v.videoId));
    const additions=CURATED_VIDEOS.filter(v=>!existingIds.has(v.videoId)).map(v=>({id:Math.random().toString(36).slice(2,10),name:v.name,url:v.url,videoId:v.videoId,exercises:[],tips:""}));
    if(!additions.length){localStorage.setItem("ironlog:seeded-videos-v1","1");return null;}
    const merged=[...existing,...additions];
    saveVideos(merged);
    localStorage.setItem("ironlog:seeded-videos-v1","1");
    return merged;
  }catch(e){return null;}
}
function saveYoutubeUrl(name,url){try{const m=loadYoutubeUrls();if(url)m[name]=url;else delete m[name];localStorage.setItem("ironlog:ytlinks",JSON.stringify(m));}catch(e){}}
function generateId(){return Math.random().toString(36).slice(2,10);}
// Robustly extract the first balanced JSON object from an AI response — tolerant of
// markdown fences, preamble, trailing prose (even with braces), and braces inside strings.
// Returns the JSON substring, or null if none/unterminated (e.g. truncated response).
function extractJsonObject(text){
  const cleaned=(text||"").replace(/```json|```/g,"");
  const start=cleaned.indexOf("{");
  if(start<0)return null;
  let depth=0,inStr=false,esc=false;
  for(let i=start;i<cleaned.length;i++){
    const c=cleaned[i];
    if(esc){esc=false;continue;}
    if(c==="\\"){esc=true;continue;}
    if(c==='"'){inStr=!inStr;continue;}
    if(inStr)continue;
    if(c==="{")depth++;
    else if(c==="}"){depth--;if(depth===0)return cleaned.slice(start,i+1);}
  }
  return null;
}
function today(){return new Date().toLocaleDateString("en-US",{weekday:"long",month:"short",day:"numeric"});}
function todayKey(){return new Date().toISOString().slice(0,10);}

function resizeImage(file){
  return new Promise((res,rej)=>{
    const reader=new FileReader();
    reader.onerror=()=>rej(new Error("Read failed"));
    reader.onload=(e)=>{
      const img=new Image();
      img.onerror=()=>rej(new Error("Image load failed"));
      img.onload=()=>{
        const scale=Math.min(1,1024/Math.max(img.width,img.height));
        const w=Math.round(img.width*scale),h=Math.round(img.height*scale);
        const canvas=document.createElement("canvas");
        canvas.width=w;canvas.height=h;
        canvas.getContext("2d").drawImage(img,0,0,w,h);
        res(canvas.toDataURL("image/jpeg",0.82).split(",")[1]);
      };
      img.src=e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

// MUSCLE_GROUPS is derived from the library (below) so new groups can never be missing from the picker
function isUnilateralExercise(name){
  if(!name)return false;
  if(UNILATERAL_EXERCISES&&UNILATERAL_EXERCISES.has(name))return true;
  const lower=name.toLowerCase();
  return lower.includes("single-arm")||lower.includes("single arm")||
         lower.includes("single-leg")||lower.includes("single leg")||
         lower.includes("one-arm")||lower.includes("one arm")||
         lower.includes("one-leg")||lower.includes("one leg")||
         lower.includes("unilateral");
}
function getLastLoggedWeight(name,history){
  for(const w of history){
    const ex=w.exercises.find(e=>e.name===name);
    if(!ex)continue;
    const uni=ex.sets.find(s=>s.weightL||s.weightR);
    const bil=ex.sets.find(s=>s.weight&&Number(s.weight)>0);
    const ast=ex.sets.find(s=>s.assist!==undefined&&s.reps);
    if(uni)return{L:uni.weightL||"",R:uni.weightR||"",type:"uni"};
    if(ast)return{assist:ast.assist,type:"assist"};
    if(bil)return{weight:bil.weight,type:"bil"};
  }
  return null;
}
// Full per-set breakdown (weight + reps) from the most recent session containing this exercise
function getLastLoggedDetail(name,history){
  for(const w of history){
    const ex=w.exercises.find(e=>e.name===name);
    if(!ex)continue;
    const uni=ex.sets.filter(s=>(s.weightL||s.weightR)&&(s.repsL||s.repsR));
    const ast=ex.sets.filter(s=>s.assist!==undefined&&s.reps);
    const bil=ex.sets.filter(s=>s.weight&&Number(s.weight)>0&&s.reps);
    const rng=ex.sets.filter(s=>s.rung!==undefined&&s.rung!==""&&s.duration);
    if(LEVEL_EXERCISES.has(name)){
      const lvT=ex.sets.filter(s=>s.level!==undefined&&s.level!==""&&s.duration);
      const lvR=ex.sets.filter(s=>s.level!==undefined&&s.level!==""&&s.reps);
      if(lvT.length)return{type:"leveltimed",sets:lvT.map(s=>({lv:s.level,dur:s.duration}))};
      if(lvR.length)return{type:"levelreps",sets:lvR.map(s=>({lv:s.level,reps:s.reps}))};
    }
    if(BODYWEIGHT_EXERCISES.has(name)){const bw=ex.sets.filter(s=>s.reps);if(bw.length)return{type:"bw",sets:bw.map(s=>({reps:s.reps}))};}
    if(rng.length)return{type:"rung",sets:rng.map(s=>({rung:s.rung,dur:s.duration}))};
    const tmd=ex.sets.filter(s=>s.duration&&s.rung===undefined&&s.weight===undefined&&s.weightL===undefined);
    if(TIMED_EXERCISES.has(name)&&tmd.length)return{type:"timed",sets:tmd.map(s=>({dur:s.duration}))};
    // Store undefined (not "—") for empty sides so the LAST-line formatter can drop them cleanly.
    if(uni.length)return{type:"uni",sets:uni.map(s=>({
      L:s.weightL||undefined,R:s.weightR||undefined,
      rL:s.repsL||undefined,rR:s.repsR||undefined
    }))};
    if(ast.length)return{type:"assist",sets:ast.map(s=>({assist:s.assist||"0",reps:s.reps}))};
    if(bil.length)return{type:"bil",sets:bil.map(s=>({weight:s.weight,reps:s.reps}))};
    // Cardio: duration + optional resistance + optional calories. Showed as "15min · lv5 · 140cal".
    if(ex.muscle==="Cardio"){
      const cd=ex.sets.filter(s=>s.duration||s.calories);
      if(cd.length)return{type:"cardio",sets:cd.map(s=>({dur:s.duration||"",lvl:s.resistance||"",cal:s.calories||""}))};
    }
  }
  return null;
}
// Peak bilateral weight from the most recent session containing this exercise (0 if none)
function getLastSessionMaxWeight(name,history){
  for(const w of history){
    const ex=w.exercises.find(e=>e.name===name);
    if(!ex)continue;
    const weights=ex.sets.flatMap(s=>[Number(s.weight||0),Number(s.weightL||0),Number(s.weightR||0)]).filter(n=>n>0);
    if(weights.length)return Math.max(...weights);
  }
  return 0;
}
function getMergedLibrary(){
  if(_mergedLibraryCache)return _mergedLibraryCache;
  const base=JSON.parse(JSON.stringify(EXERCISE_LIBRARY));
  const dynamic=loadDynamicLibrary();
  Object.entries(dynamic).forEach(([muscle,exs])=>{
    if(!base[muscle])base[muscle]=[];
    exs.forEach(ex=>{if(!base[muscle].includes(ex))base[muscle].push(ex);});
  });
  _mergedLibraryCache=base;
  return base;
}
// PF-specific items: the only four exercises that are literally Planet Fitness branded gear.
// Commercial-gym users who don't go to PF should NOT see these in their AI picks.
const PF_SPECIFIC_EXERCISES=["PF360 Pushup + Climber","Elevate Core Dynamic Plank","Elevate Core Scrunch","TRUE Stretch Routine"];
// Exercises that genuinely need gym equipment the user may not have at a home or hotel gym.
// Pattern-based match PLUS an explicit list of common misses (Lat Pulldown, Leg Press, etc. — no "Machine" suffix in the name).
const GYM_ONLY_EXPLICIT=new Set([
  // Machines without "Machine" suffix
  "Lat Pulldown","Wide-Grip Lat Pulldown","Close-Grip Lat Pulldown","Reverse-Grip Lat Pulldown","Straight-Arm Pulldown",
  "Seated Row","Wide-Grip Seated Row","Close-Grip Seated Row","T-Bar Row",
  "Leg Press","Single-Leg Press","Hack Squat","Leg Extension","Single-Leg Extension","Leg Curl","Lying Leg Curl","Seated Leg Curl","Single-Leg Curl",
  "Calf Raise Machine","Seated Calf Raise","Standing Calf Raise",
  "Chest Fly Machine","Pec Deck","Reverse Pec Deck",
  "Preacher Curl Machine","Tricep Dip Machine","Assisted Pull-Up Machine","Assisted Dip Machine",
  "Assisted Chin-Up (Wide Grip)","Assisted Chin-Up (Neutral Grip)","Assisted Chin-Up (Narrow Grip)",
  "Assisted Dip (Narrow Grip)","Assisted Dip (Wide Grip)","Assisted Dip (Neutral Grip)",
  "Rope Pushdown","Straight-Bar Pushdown","V-Bar Pushdown",
  "Hyperextension","Reverse Hyperextension","Glute-Ham Raise",
  "Battle Ropes",
  // Barbell items — a hotel/home user told "no free barbells" should not see these:
  "Barbell Bench Press","Barbell Incline Bench Press","Barbell Decline Bench Press",
  "Barbell Row","Barbell Deadlift","Barbell Overhead Press","Barbell Upright Row",
  "Barbell Curl","Barbell Preacher Curl","EZ-Bar Curl","Reverse Barbell Curl","EZ-Bar Preacher Curl",
  "Barbell Wrist Curl","Barbell Reverse Wrist Curl",
  "Barbell Squat","Barbell Romanian Deadlift","Barbell Lunge",
  "Close-Grip Bench Press",
  // Ambiguous names that are typically barbell lifts — exclude for home/hotel so the AI doesn't default to them.
  // Users with dumbbells can log the dumbbell version as a custom entry.
  "Sumo Deadlift","Romanian Deadlift","Sumo Deadlift High Pull","Skull Crushers",
  // Captain's Chair station typically not at home/hotel. Hanging Leg/Knee Raises need only a pull-up bar
  // (which we're already assuming for home/hotel users since Pull-Ups are kept), so those stay in.
  "Captain's Chair Leg Raise",
  "Standing Leg Curl","Hyperextension",
  // NOTE: Pull-Ups/Chin-Ups, Chest Dips/Tricep Dips, and Bench Dips are intentionally NOT excluded here.
  // A doorway pull-up bar costs $20 and many home gyms have one. Bench Dips need only a bench or chair.
  // Users who truly can't do them can mark 🚫 unavailable to drop them individually.
]);
// Cardio machines excluded by gym type. Hotels usually have at least a treadmill, so hotel-basic keeps that.
// Both naming forms ("Bike" and "Stationary Bike") remain in the exclusion set defensively, in case any
// older user data or AI response still carries the legacy "Stationary Bike" label.
const CARDIO_MACHINE_EXERCISES_HOME=new Set([
  "Treadmill","Bike","Stationary Bike","Recumbent Bike","Elliptical","Arc Trainer","Stair Climber","Rowing Machine","Ski Erg","Bike Sprint",
]);
const CARDIO_MACHINE_EXERCISES_HOTEL=new Set([
  // Hotel keeps Treadmill (and Elliptical which is also common at hotels), excludes the specialty rest.
  "Arc Trainer","Stair Climber","Rowing Machine","Ski Erg","Recumbent Bike",
]);
// Build the set of exercises excluded from the AI's "suggest from this list" based on gym type.
function buildGymExclusionSet(gymType,library){
  const g=gymType||"commercial";
  const exclude=new Set();
  // Commercial gyms don't necessarily have PF-branded gear; exclude the 4 PF items from commercial too.
  if(g==="commercial"||g==="home"||g==="hotel-basic"){PF_SPECIFIC_EXERCISES.forEach(e=>exclude.add(e));}
  if(g==="commercial")return exclude;
  // Planet Fitness has no free barbells but keeps machines and Smith Machines. Exclude any exercise
  // whose name starts with "Barbell " or contains "Barbell Preacher Curl" / "EZ-Bar" etc. — tracked
  // via GYM_ONLY_EXPLICIT's "barbell items" group. Audit 934380e #2: without this, PF users saw
  // Barbell Bench Press as the default in the Chest picker and the AI could suggest barbells.
  if(g==="planet-fitness"){
    Object.values(library).forEach(group=>group.forEach(ex=>{
      if(/^Barbell /.test(ex))exclude.add(ex);
      if(GYM_ONLY_EXPLICIT.has(ex)&&/barbell|ez-bar/i.test(ex))exclude.add(ex);
    }));
    // "Sumo Deadlift" / "Romanian Deadlift" / "Skull Crushers" / "Close-Grip Bench Press" are ambiguous
    // but typically barbell at PF — exclude them to match GYM_ONLY_EXPLICIT's intent.
    ["Sumo Deadlift","Romanian Deadlift","Sumo Deadlift High Pull","Skull Crushers","Close-Grip Bench Press"].forEach(e=>exclude.add(e));
    return exclude;
  }
  // Pattern + explicit matches for home/hotel. Cardio exclusion differs: home drops everything,
  // hotel keeps Treadmill and Elliptical (common at hotel gyms).
  const cardioExcl=g==="hotel-basic"?CARDIO_MACHINE_EXERCISES_HOTEL:CARDIO_MACHINE_EXERCISES_HOME;
  Object.values(library).forEach(group=>group.forEach(ex=>{
    if(/^Smith /.test(ex)||/\bCable\b/.test(ex)||/\bMachine$/.test(ex)||/\bMachine\b/.test(ex)||/^TRX /.test(ex))exclude.add(ex);
    if(GYM_ONLY_EXPLICIT.has(ex))exclude.add(ex);
    if(cardioExcl.has(ex))exclude.add(ex);
  }));
  return exclude;
}

// ── "Machine taken" swap suggestions ─────────────────────────────────────────────────────────────
// The library is a flat list of names per muscle group, so equipment and movement pattern are read
// from the exercise NAME. Used by the ⇄ swap drawer to rank same-muscle alternatives for whatever
// gym type the user picked (filtering goes through buildGymExclusionSet, so it works for any gym).
const SWAP_EQUIPMENT_LABELS={barbell:"barbell",smith:"Smith machine",dumbbell:"dumbbells",cable:"cable",machine:"machine",kettlebell:"kettlebell",trx:"TRX",bodyweight:"bodyweight",band:"band"};
function exerciseEquipment(name){
  const n=name||"";
  if(/\bSmith\b/i.test(n))return"smith";
  if(/\bTRX\b/i.test(n))return"trx";
  if(/Kettlebell/i.test(n))return"kettlebell";
  if(/\bBand(ed)?\b/i.test(n))return"band";
  if(/Barbell|EZ-Bar|\bT-Bar\b|Landmine/i.test(n))return"barbell";
  if(/Dumbbell|\bDB\b/i.test(n))return"dumbbell";
  if(/Cable|Pulldown|Pushdown|Crossover|Face Pull|Pallof|Woodchop/i.test(n))return"cable";
  if(/Machine|Pec Deck|Leg Press|Hack Squat|Leg Extension|Leg Curl|Seated Row|Seated Calf|Standing Calf Raise|Calf Raise Machine|Abductor|Adductor|Assisted|Hyperextension|Glute-Ham|Captain|Elevate|PF360|Treadmill|Bike|Elliptical|Arc Trainer|Stair|Rowing|Ski Erg/i.test(n))return"machine";
  if(BODYWEIGHT_EXERCISES.has(n))return"bodyweight";
  if(/Push-Up|Pushup|Pull-Up|Chin-Up|\bDips?\b|Plank|Crunch|Sit-Up|Burpee|Mountain Climber/i.test(n))return"bodyweight";
  return"other";
}
// Order matters: more specific patterns first ("Leg Curl" before "Curl", "Straight-Arm Pulldown"
// before "Pulldown", "Upright Row" before "Row").
const SWAP_PATTERNS=[
  ["cardio-machine",/Treadmill|Bike|Elliptical|Arc Trainer|Stair Climber|Stairmaster|Rowing Machine|Ski Erg/i],
  ["wrist",/Wrist Curl/i],
  ["hip",/Glute Kickback|Abductor|Adductor|Inner Thigh|Outer Thigh|Clamshell|Fire Hydrant|Donkey Kick/i],
  ["leg-curl",/Leg Curl|Hamstring Curl|Glute-Ham|Nordic/i],
  ["leg-extension",/Leg Extension/i],
  ["calf",/Calf/i],
  ["shrug",/Shrug/i],
  ["upright-row",/Upright Row/i],
  ["rear-delt",/Rear Delt|Reverse Fly|Reverse Pec Deck|Face Pull|Bent-Over Lateral|Bent-Over Raise|Y-Fly/i],
  ["lateral-raise",/Lateral Raise|Side Raise|Y-Raise/i],
  ["front-raise",/Front Raise/i],
  ["fly",/Fly|Flye|Crossover|Pec Deck/i],
  ["overhead-press",/Overhead Press|Shoulder Press|Military|Arnold|Push Press|Landmine Press/i],
  ["pullover",/Pullover|Straight-Arm/i],
  ["vertical-pull",/Pulldown|Pull-Up|Pullup|Chin-Up|Chinup/i],
  ["row",/Row/i],
  ["hinge",/Deadlift|RDL|Good Morning|Hip Thrust|Glute Bridge|Hyperextension|Back Extension|Swing/i],
  ["squat",/Squat|Leg Press|Lunge|Step-Up|Hack/i],
  ["triceps-extension",/Pushdown|Skull|Kickback|Triceps? Extension|French Press/i],
  ["dip",/\bDips?\b/i],
  ["press",/Press|Push-Up|Pushup/i],
  ["curl",/Curl/i],
  ["core-flexion",/Crunch|Sit-Up|Leg Raise|Knee Raise|Scrunch|V-Up|Toe Touch/i],
  ["core-rotation",/Twist|Woodchop|Russian|Rotation/i],
  ["core-stability",/Plank|Dead Bug|Pallof|Hollow|Bird Dog/i],
];
function movementPattern(name){for(const[p,re]of SWAP_PATTERNS)if(re.test(name||""))return p;return"other";}
// Second-tier matches: different movement, same job (a squat still hits quads when the leg extension
// is taken; a press still hits chest when the fly station is taken).
const SWAP_RELATED={
  "leg-extension":["squat"],"squat":["leg-extension"],"leg-curl":["hinge"],"hinge":["leg-curl"],
  "fly":["press"],"press":["fly","dip","overhead-press"],"dip":["press","triceps-extension"],"triceps-extension":["dip"],
  "pullover":["vertical-pull"],"vertical-pull":["pullover","row"],"row":["vertical-pull"],
  "lateral-raise":["overhead-press","upright-row"],"overhead-press":["lateral-raise","front-raise","press"],
  "front-raise":["overhead-press"],"upright-row":["lateral-raise","shrug"],"rear-delt":["row"],
};
// Which station an exercise occupies, so variants of a taken station rank low. All cable work shares
// the cable stack and all Smith work the Smith machine; other machines match by name with grip/side
// variants stripped ("Single-Leg Extension" = "Leg Extension"). "" = not station-bound.
function swapStationKey(name){
  const e=exerciseEquipment(name);
  if(e==="cable"||e==="smith")return e;
  if(e!=="machine")return"";
  return(name||"").replace(/\(.*?\)/g,"").replace(/\bSingle-Leg\b/gi,"Leg").replace(/\b(Single-Arm|Wide-Grip|Close-Grip|Neutral-Grip|Reverse-Grip|Narrow-Grip)\b/gi,"").replace(/\s+/g," ").trim().toLowerCase();
}
// Short "last time" label from the most recent session that has this exercise ("" if never done).
function lastSessionSummary(name,history){
  for(const w of history||[]){
    const ex=(w.exercises||[]).find(e=>e.name===name);
    if(!ex)continue;
    let bestW=0,bestR="";
    for(const s of ex.sets||[]){
      for(const[wt,r]of[[s.weight,s.reps],[s.weightL,s.repsL],[s.weightR,s.repsR]]){
        const n=Number(wt||0);if(n>bestW){bestW=n;bestR=r||"";}
      }
    }
    if(bestW>0)return`last ${bestW}${bestR?`×${bestR}`:""}`;
    const reps=(ex.sets||[]).map(s=>Number(s.reps||0)).filter(n=>n>0);
    if(reps.length)return`last ${Math.max(...reps)} reps`;
    return"done before";
  }
  return"";
}
// Ranked alternatives for a taken machine: same muscle group only, minus anything excluded for the
// gym type, flagged 🚫, already in this workout, or the exercise itself. Score: same movement
// pattern (+6) > related movement (+3) > done before (+2) > different equipment from the taken one
// (+1); variants on the same station as the taken one get -5. Ties keep library order. The best list is
// picked greedily with a small penalty for repeating an equipment type, so it offers a mix
// (dumbbells, bodyweight, another machine) instead of five variants on the same station.
// Returns {best:[{name,reasons}], rest:[name]}.
function getSwapSuggestions(name,muscle,{library={},gymType="commercial",unavailable=[],inWorkout=[],history=[],bestCount=5}={}){
  const excl=buildGymExclusionSet(gymType,library);
  const skip=new Set([name,...unavailable,...inWorkout]);
  const pat=movementPattern(name),eq=exerciseEquipment(name),station=swapStationKey(name);
  const scored=(library[muscle]||[]).filter(ex=>!skip.has(ex)&&!excl.has(ex)).map((ex,idx)=>{
    const p=movementPattern(ex),e=exerciseEquipment(ex);
    const samePattern=pat!=="other"&&p===pat;
    const related=!samePattern&&p!=="other"&&(SWAP_RELATED[pat]||[]).includes(p);
    const otherEquip=e!==eq;
    const last=lastSessionSummary(ex,history);
    const reasons=[];
    if(samePattern)reasons.push("same movement");
    else if(related)reasons.push("similar movement");
    if(otherEquip&&SWAP_EQUIPMENT_LABELS[e])reasons.push(SWAP_EQUIPMENT_LABELS[e]);
    if(last)reasons.push(last);
    const sameStation=!!station&&swapStationKey(ex)===station;
    return{name:ex,reasons,idx,equip:e,score:(samePattern?6:related?3:0)+(last?2:0)+(otherEquip?1:0)-(sameStation?5:0)};
  });
  scored.sort((a,b)=>b.score-a.score||a.idx-b.idx);
  const best=[],pool=[...scored],used={};
  while(best.length<bestCount&&pool.length){
    let bi=0,bv=-Infinity;
    pool.forEach((c,i)=>{const v=c.score-0.75*(used[c.equip]||0);if(v>bv){bv=v;bi=i;}});
    const [pick]=pool.splice(bi,1);
    used[pick.equip]=(used[pick.equip]||0)+1;
    best.push(pick);
  }
  return{best:best.map(({name,reasons})=>({name,reasons})),rest:pool.map(s=>s.name)};
}
const EXERCISE_LIBRARY={
  Chest:[
    // Barbell variants listed first so commercial gyms land on the barbell by default; Smith Machine
    // substitution is handled by GYM_ONLY_EXPLICIT excluding barbells for Planet Fitness / home / hotel.
    "Barbell Bench Press",
    "Barbell Incline Bench Press",
    "Barbell Decline Bench Press",
    "Close-Grip Bench Press",
    "Smith Machine Bench Press",
    "Smith Machine Incline Press",
    "Smith Machine Decline Press",
    "Dumbbell Bench Press",
    "Dumbbell Incline Press",
    "Dumbbell Decline Press",
    "Dumbbell Flyes",
    "Incline Dumbbell Flyes",
    "Single-Arm Dumbbell Press",
    "Cable Crossover",
    "Low Cable Fly",
    "High Cable Fly",
    "Single-Arm Cable Fly",
    "Push-Ups",
    "Chest Dips",
    "PF360 Pushup + Climber",
    "Pec Deck Machine",
    "Machine Chest Press",
    "Machine Incline Press",
    "Machine Decline Press",
    "Machine Chest Fly",
    "TRX Chest Press"
  ],
  Back:[
    "Barbell Deadlift",
    "Barbell Row",
    "Sumo Deadlift",
    "Romanian Deadlift",
    "Barbell Romanian Deadlift",
    "Single-Arm Dumbbell Row",
    "Dumbbell Deadlift",
    "Dumbbell Pullover",
    "Lat Pulldown",
    "Wide-Grip Lat Pulldown",
    "Close-Grip Lat Pulldown",
    "Seated Cable Row",
    "Wide-Grip Seated Row",
    "Kneeling Single-Arm Cable Row",
    "Seated Single-Arm Cable Row",
    "Machine Row",
    "Chest-Supported Row Machine",
    "T-Bar Row",
    "Pull-Ups",
    "Wide-Grip Pull-Ups",
    "Close-Grip Pull-Ups",
    "Neutral-Grip Pull-Ups",
    "Chin-Ups",
    "Assisted Chin-Up (Wide Grip)",
    "Assisted Chin-Up (Neutral Grip)",
    "Assisted Chin-Up (Narrow Grip)",
    "Machine Back Extension",
    "Machine Pullover",
    "Straight-Arm Pulldown",
    "Reverse-Grip Lat Pulldown",
    "TRX Row"
  ],
  Shoulders:[
    "Barbell Overhead Press",
    "Barbell Upright Row",
    "Dumbbell Overhead Press",
    "Single-Arm Dumbbell Press",
    "Lateral Raises",
    "Single-Arm Lateral Raise",
    "Front Raises",
    "Single-Arm Front Raise",
    "Bent-Over Lateral Raises",
    "Arnold Press",
    "Cable Lateral Raise",
    "Single-Arm Cable Lateral Raise",
    "Cable Front Raise",
    "Cable Face Pulls",
    "Cable Upright Row",
    "Machine Shoulder Press",
    "Machine Lateral Raise",
    "Machine Rear Delt Fly",
    "Machine Upright Row",
    "Dumbbell Shrugs",
    "Smith Machine Shrugs",
    "Cable Rear Delt Fly",
    "TRX Y-Fly"
  ],
  Biceps:[
    "Barbell Curl",
    "Barbell Preacher Curl",
    "EZ-Bar Curl",
    "EZ-Bar Preacher Curl",
    "Reverse Barbell Curl",
    "Dumbbell Curl",
    "Single-Arm Dumbbell Curl",
    "Hammer Curl",
    "Single-Arm Hammer Curl",
    "Incline Dumbbell Curl",
    "Concentration Curl",
    "Cable Curl",
    "Single-Arm Cable Curl",
    "Cable Hammer Curl",
    "Cable Preacher Curl",
    "Machine Preacher Curl",
    "Machine Bicep Curl",
    "Machine Seated Curl",
    "TRX Bicep Curl"
  ],
  Triceps:[
    "Skull Crushers",
    "Close-Grip Bench Press",
    "Dumbbell Overhead Extension",
    "Single-Arm Overhead Extension",
    "Dumbbell Kickback",
    "Single-Arm Dumbbell Kickback",
    "Rope Pushdown",
    "Straight-Bar Pushdown",
    "Single-Arm Cable Pushdown",
    "Overhead Cable Extension",
    "Single-Arm Overhead Cable Extension",
    "Tricep Dips",
    "Machine Tricep Press",
    "Machine Tricep Pushdown",
    "Machine Tricep Extension",
    "Assisted Dip (Narrow Grip)",
    "Assisted Dip (Wide Grip)",
    "Assisted Dip (Neutral Grip)",
    "Bench Dips",
    "TRX Tricep Extension"
  ],
  Forearms:[
    "Dumbbell Wrist Curl",
    "Single-Arm Wrist Curl",
    "Dumbbell Reverse Wrist Curl",
    "Cable Wrist Curl",
    "Cable Reverse Wrist Curl",
    "Hammer Curl",
    "Single-Arm Hammer Curl",
    "Reverse Barbell Curl",
    "Reverse Dumbbell Curl",
    "Zottman Curl",
    "Single-Arm Zottman Curl",
    "Farmers Carry",
    "Plate Pinch Hold",
    "Dead Hang",
    "Towel Pull-Up",
    "Machine Wrist Roller"
  ],
  Legs:[
    "Barbell Squat",
    "Barbell Lunge",
    "Smith Machine Squat",
    "Smith Machine Lunge",
    "Smith Machine Romanian Deadlift",
    "Leg Press",
    "Single-Leg Press",
    "Leg Extension",
    "Single-Leg Extension",
    "Leg Curl",
    "Single-Leg Curl",
    "Seated Leg Curl",
    "Standing Leg Curl",
    "Hip Abductor Machine",
    "Hip Adductor Machine",
    "Calf Raises",
    "Single-Leg Calf Raise",
    "Seated Calf Raise",
    "Dumbbell Romanian Deadlift",
    "Single-Leg Romanian Deadlift",
    "Dumbbell Lunge",
    "Reverse Lunge",
    "Bulgarian Split Squat",
    "Step-Ups",
    "Goblet Squat",
    "Machine Glute Kickback",
    "Machine Inner Thigh",
    "Machine Outer Thigh",
    "Smith Machine Hip Thrust",
    "Smith Machine Calf Raise",
    "TRX Squat",
    "TRX Hamstring Curl"
  ],
  Core:[
    "Plank",
    "Side Plank",
    "Single-Arm Plank",
    "Crunches",
    "Bicycle Crunches",
    "Reverse Crunches",
    "Russian Twists",
    "Hanging Leg Raises",
    "Hanging Knee Raises",
    "Ab Wheel Rollout",
    "Cable Crunches",
    "Cable Woodchop",
    "Single-Arm Cable Woodchop",
    "Dead Bug",
    "Bird Dog",
    "Decline Sit-Ups",
    "Oblique Crunches",
    "Ab Machine",
    "Machine Ab Crunch",
    "Cable Ab Crunch",
    "Machine Torso Rotation",
    "Captain's Chair Leg Raise",
    "Medicine Ball Slams",
    "Dumbbell Crunch",
    "TRX Pike",
    "TRX Plank",
    "Elevate Core Dynamic Plank",
    "Elevate Core Scrunch"
  ],
  Cardio:[
    "Treadmill",
    "Rowing Machine",
    "Bike",
    "Elliptical",
    "Recumbent Bike",
    "Jump Rope",
    "Stair Climber",
    "Ski Erg",
    "Box Steps",
    "Burpees",
    "Mountain Climbers",
    "Jumping Jacks",
    "High Knees",
    "Battle Ropes"
  ],
  Stretching:[
    "TRUE Stretch Routine",
    "Shoulder Stretch",
    "Chest Stretch",
    "Lat Stretch",
    "Triceps Stretch",
    "Hamstring Stretch",
    "Hip Flexor Stretch",
    "Quad Stretch",
    "Calf Stretch",
    "Glute Stretch"
  ],
  Combo:[
    "Tricep Ext + Hammer Curl + Press",
    "Squat to Press",
    "Curl to Press",
    "RDL to Row",
    "Reverse Lunge to Curl",
    "Clean to Press",
    "Renegade Row + Push-Up",
    "Devil's Press",
    "Man Maker",
    "Goblet Squat to Curl",
    "Sumo Deadlift High Pull",
    "Deadlift to Shrug",
    "Single-DB Suitcase Squat + Lunge",
    "Dumbbell Snatch (single DB)",
    "DB Swing",
    "Alternating Clean",
    "Push-Up + Renegade Row + Squat + Press",
    "Floor Press + Sit-Up",
    "Thruster + Burpee",
    "Farmer's Carry + Reverse Lunge",
    "Curl + Squat + Press",
    "Lateral Lunge to Curl",
    "Curtsy Lunge to Press",
    "Woodchopper Squat",
    "T Push-Up (Push-Up + Rotation)",
    "Step-Up to Curl",
    "Step-Up to Press",
    "Deadlift to Curl",
    "RDL to Reverse Fly",
    "Burpee to Deadlift",
    "Squat Jump to Press",
    "Hip Thrust + Chest Press",
    "Squat + Front Raise",
    "Burpee to Shoulder Press",
    "Alt Bent Row + Rear Fly",
    "Burpee + Lunge"
  ],
};
const MUSCLE_GROUPS=Object.keys(EXERCISE_LIBRARY);

const BODYWEIGHT_EXERCISES=new Set([
  "Push-Ups","Chest Dips","Pull-Ups","Wide-Grip Pull-Ups","Close-Grip Pull-Ups","Neutral-Grip Pull-Ups","Chin-Ups","Tricep Dips","Bench Dips",
  "TRX Chest Press","TRX Row","TRX Y-Fly","TRX Bicep Curl","TRX Tricep Extension","TRX Squat","TRX Hamstring Curl","TRX Pike",
  "Plank","Side Plank","Single-Arm Plank","Crunches","Bicycle Crunches",
  "Reverse Crunches","Hanging Leg Raises","Hanging Knee Raises",
  "Ab Wheel Rollout","Dead Bug","Bird Dog","Decline Sit-Ups","Oblique Crunches",
  "Russian Twists","Reverse Lunge","Bulgarian Split Squat",
  "Dead Hang","Towel Pull-Up","Captain's Chair Leg Raise","Farmers Carry",
]);

const TIMED_EXERCISES=new Set([
  // Mountain Climbers removed — handled as CARDIO (min/level/cal) only, not timed-seconds.
  "Plank","Side Plank","Plank Hold","Dead Hang","Farmer's Carry",
  "Wall Sit","Hollow Body Hold","Superman Hold","L-Sit",
  "TRX Plank",
  "PF360 Pushup + Climber",
  "Elevate Core Dynamic Plank",
  "TRUE Stretch Routine","Shoulder Stretch","Chest Stretch","Lat Stretch","Triceps Stretch",
  "Hamstring Stretch","Hip Flexor Stretch","Quad Stretch","Calf Stretch","Glute Stretch",
]);
// Exercises set by bar/rung height (1-5) on the PF360 rig; logged as rung + duration. Lower rung = harder.
const RUNG_EXERCISES=new Set([
  "PF360 Pushup + Climber",
]);
// Total Gym Elevate Core machine: 1-7 incline level. Level pairs with seconds (timed) or reps.
const LEVEL_EXERCISES=new Set([
  "Elevate Core Dynamic Plank",
  "Elevate Core Scrunch",
]);
// True duration-only cardio (no machine level). Machines like Treadmill/Elliptical/Bike show a LEVEL field.
const CARDIO_EXERCISES=new Set([
  "Jump Rope","Jumping Jacks","High Knees","Mountain Climbers",
  "Burpees","Box Steps","Sprint","Battle Ropes",
]);
const ASSISTED_EXERCISES=new Set([
  "Assisted Dip Machine","Assisted Dip (Narrow Grip)","Assisted Dip (Wide Grip)","Assisted Dip (Neutral Grip)",
  "Assisted Pull-Up Machine","Assisted Chin-Up (Wide Grip)","Assisted Chin-Up (Neutral Grip)","Assisted Chin-Up (Narrow Grip)",
])
const UNILATERAL_EXERCISES=new Set([
  "Single-Arm Dumbbell Row","Single-Arm Cable Fly",
  "Single-Arm Dumbbell Press","Single-Arm Lateral Raise","Single-Arm Front Raise",
  "Cable Lateral Raise","Single-Arm Cable Lateral Raise","Single-Arm Overhead Extension",
  "Single-Arm Dumbbell Kickback","Single-Arm Cable Pushdown",
  "Single-Arm Overhead Cable Extension","Single-Arm Dumbbell Curl",
  "Single-Arm Hammer Curl","Single-Arm Cable Curl","Single-Arm Zottman Curl",
  "Single-Arm Wrist Curl","Single-Arm Plank","Single-Arm Cable Woodchop",
  "Single-Leg Press","Single-Leg Extension","Single-Leg Curl",
  "Single-Leg Calf Raise","Single-Leg Romanian Deadlift",
  "Concentration Curl","Bulgarian Split Squat","Reverse Lunge","Dumbbell Lunge",
]);

// === Module-level helpers so tests/regression.js can test the exact production code ===

// hasAnyData: does this set carry user-logged work? Takes the parent exercise name so a stale
// `weight: ""` key from a legacy LOG path doesn't disqualify a bodyweight exercise's reps-only save.
// This is the second line of defense; the first is making bodyweight blankSet() omit the weight key
// in the first place.
function hasAnyData(s, exerciseName) {
  const nz = v => v !== undefined && v !== null && v !== "" && Number(v) !== 0;
  if (!s) return false;
  if (s._pending) return false;
  const isBW = exerciseName && BODYWEIGHT_EXERCISES.has(exerciseName);
  // weighted: both weight and reps
  if (nz(s.weight) && nz(s.reps)) return true;
  // unilateral: at least one complete side
  if ((nz(s.weightL) && nz(s.repsL)) || (nz(s.weightR) && nz(s.repsR))) return true;
  // assisted: weight-field 0/bw plus reps counts as bodyweight; assist with reps counts
  if (nz(s.assist) && nz(s.reps)) return true;
  // bodyweight: reps alone — accepted when either (a) the set shape has no weight field, or
  // (b) the exercise NAME is a known bodyweight exercise (handles legacy sets that still carry
  // a stale `weight: ""` key from a pre-fix save path).
  if (nz(s.reps) && (s.weight === undefined || isBW) && s.weightL === undefined && s.weightR === undefined && s.assist === undefined) return true;
  // timed with rung or level: duration present
  if ((s.rung !== undefined && s.rung !== "") && nz(s.duration)) return true;
  if ((s.level !== undefined && s.level !== "") && (nz(s.duration) || nz(s.reps))) return true;
  // plain timed — only when the set shape is purely a duration (no weight key defined)
  if (nz(s.duration) && s.weight === undefined && (s.rung === undefined || s.rung === "") && (s.level === undefined || s.level === "")) return true;
  // cardio
  if (nz(s.duration) || nz(s.calories)) return true;
  return false;
}

// parseCardioAiTarget: given an AI target string, decide whether cardio ✓ should fill the MIN box.
// Returns { fill: boolean, minutes: number | null, refusalReason: string | null }.
// Returns fill:false for rep-flavored targets ("15 reps") and bare numbers ("15") since the unit
// is ambiguous. Only "sec" / "second" and "min" / "minute" trigger a fill.
function parseCardioAiTarget(aiReps) {
  const sr = (aiReps || "").toString();
  const m = sr.match(/\d+(\.\d+)?/);
  if (!m) return { fill: false, minutes: null, refusalReason: "no number" };
  const num = Number(m[0]);
  const hasReps = /\brep/i.test(sr);
  const hasMin = /min/i.test(sr);
  const hasSec = /sec/i.test(sr);
  if (hasReps) return { fill: false, minutes: null, refusalReason: "reps-flavored" };
  if (hasMin) return { fill: true, minutes: num, refusalReason: null };
  if (hasSec) {
    // Keep 2 decimals so 45 sec → 0.75 min (was 0.8 = 48s, off by 3s). Minor precision win per the
    // 934380e code review's Should-fix #1.
    const minutes = Math.round((num / 60) * 100) / 100;
    return { fill: true, minutes, refusalReason: null };
  }
  return { fill: false, minutes: null, refusalReason: "bare number — unit ambiguous" };
}

const css=`
  /* Safe-area insets. In the Android app Capacitor's SystemBars plugin sets --safe-area-inset-*
     (non-zero only when the WebView draws under the system bars); in a browser/PWA env() applies. */
  :root{--sat:var(--safe-area-inset-top,env(safe-area-inset-top,0px));--sab:var(--safe-area-inset-bottom,env(safe-area-inset-bottom,0px));}
  :root{--bg:#0a0a0a;--surface:#131313;--surface2:#1c1c1c;--border:#2a2a2a;--accent:#c8f135;--accent2:#ff5c35;--text:#f0f0f0;--muted:#666;--danger:#ff3535;}
  *{box-sizing:border-box;margin:0;padding:0;}
  body{background:var(--bg);color:var(--text);font-family:'IBM Plex Sans',sans-serif;overscroll-behavior:none;}
  .app{min-height:100vh;max-width:480px;margin:0 auto;background:var(--bg);padding-bottom:calc(90px + var(--sab));}
  .header{padding:calc(24px + var(--sat)) 16px 16px;border-bottom:1px solid var(--border);position:sticky;top:0;background:var(--bg);z-index:10;}
  .header-top{display:flex;align-items:center;gap:5px;margin-bottom:4px;flex-wrap:wrap;}
  .logo{font-family:'Bebas Neue',sans-serif;font-size:32px;letter-spacing:2px;color:var(--accent);line-height:1;}
  .logo-sub{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);letter-spacing:3px;text-transform:uppercase;}
  .date-badge{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);margin-top:2px;}
  .header-key{background:none;border:none;color:var(--muted);font-size:15px;cursor:pointer;padding:0 6px;margin-left:0;line-height:1;min-width:44px;min-height:44px;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;}
  .nav{display:flex;border-bottom:1px solid var(--border);background:var(--bg);position:sticky;top:calc(73px + var(--sat));z-index:9;}
  .nav-btn{flex:1;min-width:0;padding:14px 4px;background:none;border:none;border-bottom:2px solid transparent;color:var(--muted);font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:1px;text-transform:uppercase;cursor:pointer;transition:all 0.15s;min-height:44px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
  /* On narrow screens, shrink label font before ellipsis kicks in. Two breakpoints:
     ≤360px — mid-shrink that keeps "HISTORY" readable; ≤300px — Fold-cover rescue. */
  @media (max-width: 360px){
    .nav-btn{font-size:11px;letter-spacing:0.5px;padding:14px 2px;}
  }
  @media (max-width: 300px){
    .nav-btn{font-size:9px;letter-spacing:0;padding:14px 1px;}
  }
  .nav-btn.active{color:var(--accent);border-bottom-color:var(--accent);}
  .section{padding:20px;}
  .content{padding:20px;}
  .section-label{font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:3px;color:var(--muted);text-transform:uppercase;margin-bottom:12px;}
  .help-p{font-family:'IBM Plex Mono',monospace;font-size:12px;line-height:1.65;color:var(--text);margin:0 0 14px 0;}
  .help-p b{color:var(--accent);font-weight:normal;}
  .help-p code{background:var(--surface2);padding:1px 5px;border-radius:3px;color:var(--accent2);font-size:11px;}
  .help-tab .section-label + .help-p{margin-top:-2px;}
  .help-tab .section-label:not(:first-of-type){margin-top:22px;}
  .input{width:100%;background:var(--surface);border:1px solid var(--border);color:var(--text);padding:12px 14px;font-family:'IBM Plex Sans',sans-serif;font-size:14px;border-radius:6px;outline:none;transition:border-color 0.15s;min-height:44px;}
  .input:focus{border-color:var(--accent);}
  select.input{cursor:pointer;}
  .row{display:flex;gap:8px;}
  .btn{padding:10px 18px;border:none;border-radius:6px;font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:1px;cursor:pointer;transition:all 0.15s;white-space:nowrap;}
  .btn-accent{background:var(--accent);color:#000;font-weight:600;}
  .btn-accent:hover{background:#d4f74d;}
  .btn-accent:disabled{opacity:0.4;cursor:not-allowed;}
  .btn-ghost{background:transparent;color:var(--muted);border:1px solid var(--border);}
  .btn-ghost:hover{border-color:var(--text);color:var(--text);}
  .btn-danger{background:transparent;color:var(--danger);border:1px solid transparent;padding:12px 14px;font-size:12px;min-height:44px;min-width:44px;}
  .btn-danger:hover{border-color:var(--danger);}
  .btn-check{background:transparent;color:var(--accent);border:1px solid var(--accent);border-radius:4px;padding:10px 10px;font-size:16px;font-weight:700;min-height:44px;min-width:44px;cursor:pointer;line-height:1;transition:all 0.12s;flex-shrink:0;}
  .btn-check:hover{background:rgba(200,241,53,0.12);}
  .btn-check:active{background:var(--accent);color:#0a0a0a;}
  .scan-btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;padding:12px;background:var(--surface);border:1px dashed var(--accent);border-radius:6px;color:var(--accent);font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:2px;cursor:pointer;transition:all 0.15s;margin-bottom:12px;min-height:44px;}
  .scan-btn:hover{background:rgba(200,241,53,0.06);}
  .scan-result{background:var(--surface);border:1px solid var(--accent);border-radius:8px;padding:12px 14px;margin-bottom:12px;display:flex;align-items:flex-start;gap:10px;}
  .scan-result-icon{font-size:20px;flex-shrink:0;margin-top:2px;}
  .scan-result-body{flex:1;}
  .scan-result-label{font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:2px;color:var(--accent);text-transform:uppercase;margin-bottom:4px;}
  .scan-result-text{font-family:'IBM Plex Sans',sans-serif;font-size:13px;color:var(--text);line-height:1.4;}
  .scan-result-sub{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);margin-top:4px;}
  .scan-dismiss{background:none;border:none;color:var(--muted);cursor:pointer;font-size:16px;padding:0;flex-shrink:0;}
  .scan-loading{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:14px;margin-bottom:12px;display:flex;align-items:center;gap:10px;}
  .scan-spinner{width:16px;height:16px;border:2px solid var(--border);border-top-color:var(--accent);border-radius:50%;animation:spin 0.7s linear infinite;flex-shrink:0;}
  @keyframes spin{to{transform:rotate(360deg);}}
  .scan-loading-text{font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:1px;color:var(--muted);}
  .exercise-card{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:14px;margin-bottom:10px;}
  .exercise-name{font-family:'Bebas Neue',sans-serif;font-size:20px;letter-spacing:1px;color:var(--text);margin-bottom:2px;}
  .exercise-meta{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--accent);margin-bottom:4px;}
  .set-row{display:flex;gap:5px;align-items:center;flex-wrap:wrap;}
  .set-input{flex:1;min-width:0;background:var(--surface2);border:1px solid var(--border);color:var(--text);padding:10px 6px;font-family:'IBM Plex Mono',monospace;font-size:14px;border-radius:4px;outline:none;text-align:center;min-height:44px;box-sizing:border-box;}
  .set-input:focus{border-color:var(--accent);}
  .set-label{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);width:30px;text-align:center;}
  .btn-add-set{font-size:12px;padding:12px 14px;background:var(--surface2);border:1px dashed var(--border);color:var(--muted);border-radius:4px;cursor:pointer;font-family:'IBM Plex Mono',monospace;letter-spacing:1px;transition:all 0.15s;min-height:44px;}
  .btn-add-set:hover{border-color:var(--accent);color:var(--accent);}
  .divider{border:none;border-top:1px solid var(--border);margin:20px 0;}
  .btn-swap{font-size:12px;padding:10px 12px;background:var(--surface2);border:1px solid var(--border);color:var(--muted);border-radius:4px;cursor:pointer;font-family:'IBM Plex Mono',monospace;letter-spacing:1px;transition:all 0.15s;min-height:44px;}
  .btn-swap:hover{border-color:var(--accent2);color:var(--accent2);}
  .swap-drawer{background:var(--surface2);border:1px solid var(--border);border-radius:6px;padding:10px;margin-top:10px;}
  .swap-drawer-label{font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:2px;color:var(--muted);text-transform:uppercase;margin-bottom:8px;}
  .swap-option{display:block;width:100%;text-align:left;padding:10px;background:none;border:1px solid transparent;border-radius:4px;color:var(--text);font-family:'IBM Plex Sans',sans-serif;font-size:14px;cursor:pointer;transition:all 0.12s;}
  .swap-option:hover{background:var(--surface);border-color:var(--border);color:var(--accent);}
  .swap-option.current{color:var(--muted);cursor:default;font-style:italic;}
  .swap-option{min-height:44px;}
  .swap-reason{font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:0.5px;color:var(--muted);margin-top:3px;}
  .swap-more{display:block;width:100%;margin-top:6px;padding:10px;min-height:44px;background:none;border:1px dashed var(--border);border-radius:4px;color:var(--muted);font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:1.5px;text-transform:uppercase;cursor:pointer;}
  .swap-more:hover{border-color:var(--accent2);color:var(--accent2);}
  .history-entry{border:1px solid var(--border);border-radius:8px;margin-bottom:12px;overflow:hidden;}
  .history-header{background:var(--surface);padding:12px 16px;display:flex;justify-content:space-between;align-items:center;cursor:pointer;}
  .history-date{font-family:'Bebas Neue',sans-serif;font-size:18px;letter-spacing:1px;}
  .history-tags{display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;}
  .tag{font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:1px;padding:3px 7px;background:var(--surface2);border:1px solid var(--border);border-radius:3px;color:var(--muted);text-transform:uppercase;}
  .history-body{padding:12px 16px;background:var(--bg);border-top:1px solid var(--border);}
  .hist-exercise{margin-bottom:10px;}
  .hist-name{font-family:'Bebas Neue',sans-serif;font-size:17px;color:var(--text);margin-bottom:4px;}
  .hist-sets{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);display:flex;flex-wrap:wrap;gap:6px;}
  .hist-set-chip{background:var(--surface2);padding:2px 8px;border-radius:3px;color:var(--accent);}
  .ai-panel{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:16px;margin-bottom:16px;}
  .ai-label{font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:3px;color:var(--accent2);text-transform:uppercase;margin-bottom:10px;display:flex;align-items:center;gap:6px;}
  .ai-dot{width:6px;height:6px;border-radius:50%;background:var(--accent2);animation:pulse 1.5s infinite;}
  @keyframes pulse{0%,100%{opacity:1;}50%{opacity:0.3;}}
  .ai-skeleton{display:flex;flex-direction:column;gap:8px;}
  .skeleton-line{height:12px;background:linear-gradient(90deg,var(--surface2) 25%,var(--border) 50%,var(--surface2) 75%);background-size:200% 100%;animation:shimmer 1.5s infinite;border-radius:4px;}
  @keyframes shimmer{0%{background-position:200% 0;}100%{background-position:-200% 0;}}
  .plan-exercise{background:var(--surface2);border:1px solid var(--border);border-radius:6px;padding:12px 14px;margin-bottom:4px;}
  .plan-ex-header{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:4px;}
  .plan-ex-name{font-family:'Bebas Neue',sans-serif;font-size:18px;letter-spacing:1px;color:var(--text);}
  .plan-ex-muscle{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--accent);}
  .plan-ex-detail{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);white-space:nowrap;}
  .plan-rationale{font-family:'IBM Plex Sans',sans-serif;font-size:12px;color:var(--muted);margin-top:6px;font-style:italic;line-height:1.4;}
  .plan-focus{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--accent2);letter-spacing:2px;text-transform:uppercase;margin-bottom:12px;}
  .load-workout-btn{width:100%;padding:16px;background:var(--accent);color:#000;border:none;border-radius:8px;font-family:'Bebas Neue',sans-serif;font-size:20px;letter-spacing:2px;cursor:pointer;transition:all 0.15s;margin-top:8px;}
  .load-workout-btn:hover{background:#d4f74d;}
  .empty-state{text-align:center;padding:48px 20px;color:var(--muted);font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:1px;}
  .empty-icon{font-size:40px;display:block;margin-bottom:12px;opacity:0.3;}
  .note-input{width:100%;background:var(--surface);border:1px solid var(--border);color:var(--text);padding:8px 12px;font-family:'IBM Plex Sans',sans-serif;font-size:13px;border-radius:6px;outline:none;resize:none;}
  .note-input:focus{border-color:var(--accent);}
  .chevron{font-size:12px;transition:transform 0.2s;color:var(--muted);}
  .chevron.open{transform:rotate(180deg);}
  .chevron-btn{background:none;border:none;cursor:pointer;padding:12px 10px;min-width:44px;min-height:44px;display:inline-flex;align-items:center;justify-content:center;}
  .stat-row{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:20px;}
  .stat-box{background:var(--surface);border:1px solid var(--border);border-radius:6px;padding:12px;text-align:center;}
  .stat-val{font-family:'Bebas Neue',sans-serif;font-size:28px;color:var(--accent);line-height:1;}
  .stat-lbl{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);letter-spacing:1px;text-transform:uppercase;margin-top:4px;}
  .prog-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:20px;}
  .prog-stat{background:var(--surface);border:1px solid var(--border);border-radius:6px;padding:10px;text-align:center;}
  .prog-stat-val{font-family:'Bebas Neue',sans-serif;font-size:22px;color:var(--accent);line-height:1;}
  .prog-stat-lbl{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);letter-spacing:1px;text-transform:uppercase;margin-top:3px;}
  .chart-wrap{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:16px;margin-bottom:16px;}
  .chart-title{font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:2px;color:var(--muted);text-transform:uppercase;margin-bottom:12px;}
  .prog-note{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);text-align:center;margin-top:8px;font-style:italic;}
  .ai-badge{display:inline-flex;align-items:center;gap:5px;font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:2px;color:var(--accent2);text-transform:uppercase;background:rgba(255,92,53,0.08);border:1px solid rgba(255,92,53,0.25);border-radius:3px;padding:3px 7px;margin-bottom:14px;}
  .key-modal-overlay{position:fixed;inset:0;background:rgba(0,0,0,0.85);z-index:100;display:flex;align-items:center;justify-content:center;padding:calc(20px + var(--sat)) 20px calc(20px + var(--sab));}
  /* PLAY: video library cards + mini/expanded player */
  .vid-card{display:flex;flex-direction:column;gap:8px;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:8px;margin-bottom:8px;}
  .vid-card-top{display:flex;gap:10px;align-items:center;}
  .vid-card-thumb{width:80px;height:60px;border-radius:4px;background:var(--surface2) center/cover;flex-shrink:0;background-repeat:no-repeat;}
  .vid-card-body{flex:1;min-width:0;}
  .vid-card-name{font-family:'IBM Plex Sans',sans-serif;font-size:13px;color:var(--text);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
  .vid-card-note{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
  .vid-card-last{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--accent);margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
  .vid-card-actions{display:flex;gap:6px;flex-shrink:0;}
  .vid-card-btn{background:var(--surface2);border:1px solid var(--border);border-radius:5px;color:var(--accent);font-size:14px;padding:6px 10px;cursor:pointer;}
  .vid-card-btn.danger{color:var(--danger);}
  .vid-card-log{display:flex;gap:6px;align-items:center;padding-top:8px;border-top:1px dashed var(--border);}
  .vid-card-notes{padding:8px 0;border-top:1px solid var(--border);font-family:'IBM Plex Mono',monospace;font-size:12px;line-height:1.5;}
  .vid-card-notes-text{color:var(--text);white-space:pre-wrap;cursor:pointer;}
  .vid-card-notes-empty{color:var(--muted);cursor:pointer;font-style:italic;}
  .vid-card-notes textarea{width:100%;background:var(--surface2);border:1px solid var(--border);border-radius:4px;color:var(--text);font-family:'IBM Plex Mono',monospace;font-size:11px;padding:6px;line-height:1.4;resize:vertical;box-sizing:border-box;}
  .vid-card-notes-actions{display:flex;gap:6px;margin-top:6px;}
  .vid-exercises{padding:8px 0;border-top:1px solid var(--border);}
  .vid-exercises-label{font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:2px;color:var(--muted);margin-bottom:6px;}
  .vid-ex-row{display:flex;align-items:center;padding:4px 6px;background:var(--surface2);border-radius:4px;margin-bottom:4px;gap:8px;}
  .vid-ex-name{flex:1;font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--text);word-break:break-word;}
  .vid-ex-remove{background:none;border:none;color:var(--muted);font-size:12px;cursor:pointer;padding:2px 6px;flex-shrink:0;}
  .vid-ex-remove:hover{color:var(--danger);}
  .vid-ex-add{display:flex;gap:6px;margin-top:6px;align-items:center;}
  .vid-ex-add input{flex:1;min-width:0;}
  .vid-tips{padding:8px 0 0;border-top:1px solid var(--border);margin-top:6px;font-family:'IBM Plex Mono',monospace;font-size:12px;line-height:1.5;}
  .vid-tips-text{color:var(--text);cursor:pointer;white-space:pre-wrap;}
  .vid-tips-empty{color:var(--muted);cursor:pointer;font-style:italic;}
  .vid-tips textarea{width:100%;background:var(--surface2);border:1px solid var(--border);border-radius:4px;color:var(--text);font-family:'IBM Plex Mono',monospace;font-size:11px;padding:6px;line-height:1.4;resize:vertical;box-sizing:border-box;}
  /* LVL3 tab */
  .lvl3-session-card{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:12px;margin-bottom:8px;cursor:pointer;}
  .lvl3-session-detail{margin-top:10px;padding-top:10px;border-top:1px dashed var(--border);}
  .lvl3-detail-row{display:flex;align-items:center;padding:6px 0;gap:8px;border-bottom:1px solid var(--border);}
  .lvl3-detail-row:last-child{border-bottom:none;}
  .lvl3-draft-row{display:flex;align-items:center;background:var(--surface);border:1px solid var(--border);border-radius:6px;padding:8px;margin-bottom:6px;gap:6px;}
  .lvl3-draft-name{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--text);word-break:break-word;}
  .lvl3-draft-src{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);margin-top:2px;}
  .lvl3-pool-group{margin-bottom:14px;}
  .lvl3-pool-src{font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:1.5px;color:var(--muted);text-transform:uppercase;margin-bottom:6px;padding-bottom:2px;border-bottom:1px solid var(--border);}
  .lvl3-pool-item{display:flex;justify-content:space-between;align-items:center;width:100%;background:var(--surface2);border:1px solid var(--border);border-radius:4px;padding:8px 10px;margin-bottom:4px;color:var(--text);font-family:'IBM Plex Mono',monospace;font-size:12px;cursor:pointer;text-align:left;}
  .lvl3-pool-item:hover{background:var(--surface);border-color:var(--accent);}
  .lvl3-workout-row{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:10px;margin-bottom:8px;}
  .lvl3-workout-row.done{border-color:var(--accent);opacity:0.75;}
  .lvl3-workout-header{display:flex;align-items:center;margin-bottom:8px;}
  .lvl3-workout-inputs{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}
  .vid-card-log input{background:var(--surface2);border:1px solid var(--border);border-radius:5px;color:var(--text);font-family:'IBM Plex Mono',monospace;font-size:14px;padding:8px 10px;width:70px;text-align:center;min-width:0;}
  .vid-card-log-sep{color:var(--muted);font-family:'IBM Plex Mono',monospace;font-size:14px;padding:0 2px;}
  .vid-card-log-lbl{font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:2px;color:var(--muted);text-transform:uppercase;}
  .vid-card-log-btn{background:var(--surface2);border:1px solid var(--accent);border-radius:5px;color:var(--accent);font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:2px;padding:9px 12px;margin-left:auto;cursor:pointer;text-transform:uppercase;flex-shrink:0;}
  .vid-card-log-btn:disabled{opacity:0.35;cursor:default;border-color:var(--border);color:var(--muted);}
  .vid-player{position:fixed;z-index:50;transition:all 0.2s ease;}
  .vid-player.mini{bottom:0;left:0;right:0;background:var(--surface);border-top:1px solid var(--border);height:calc(76px + var(--sab));display:flex;align-items:center;padding:8px 10px calc(8px + var(--sab));gap:10px;}
  .session-timer{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:10px;margin-bottom:10px;}
  .session-timer-start{width:100%;padding:14px 12px;font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:2px;min-height:44px;}
  .session-timer-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}
  .session-timer-stat{display:flex;flex-direction:column;align-items:flex-start;}
  .session-timer-label{font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:2px;color:var(--muted);}
  .session-timer-value{font-family:'Bebas Neue',sans-serif;font-size:22px;letter-spacing:1px;line-height:1.1;}
  .session-timer-actions{margin-left:auto;display:flex;gap:6px;flex-wrap:wrap;}
  .session-timer-btn{padding:12px 14px;border-radius:5px;font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:1.5px;cursor:pointer;background:var(--surface2);border:1px solid var(--border);color:var(--text);min-height:44px;}
  .session-timer-btn.stop{border-color:var(--danger);color:var(--danger);}
  .session-timer-btn.rest{border-color:var(--accent2);color:var(--accent2);}
  .session-timer-btn.reset{border-color:var(--border);color:var(--muted);}
  .session-rest-bar{margin-top:10px;padding:12px;background:var(--surface2);border:1px solid var(--accent2);border-radius:6px;display:flex;align-items:center;gap:10px;}
  .session-rest-countdown{flex:1;font-family:'Bebas Neue',sans-serif;font-size:20px;color:var(--accent2);letter-spacing:1px;}
  .session-rest-done{margin-top:10px;padding:16px 12px;background:var(--accent);color:var(--bg);border-radius:6px;text-align:center;cursor:pointer;animation:rest-done-flash 0.4s ease-in-out;}
  @keyframes rest-done-flash{0%{transform:scale(0.95);opacity:0.3;}100%{transform:scale(1);opacity:1;}}
  .exercise-time-badge{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);letter-spacing:1px;margin-top:2px;}
  .history-duration{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--accent);letter-spacing:1px;margin-top:2px;}
  .profile-field{margin-bottom:12px;}
  .profile-field-row{display:flex;gap:10px;}
  .profile-label{display:block;font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:1.5px;color:var(--muted);text-transform:uppercase;margin-bottom:4px;}
  .profile-input{width:100%;box-sizing:border-box;background:var(--surface2);border:1px solid var(--border);border-radius:5px;color:var(--text);font-family:'IBM Plex Sans',sans-serif;font-size:13px;padding:12px 10px;min-height:44px;text-overflow:ellipsis;}
  .profile-input:focus{outline:none;border-color:var(--accent);}
  select.profile-input{text-overflow:ellipsis;overflow:hidden;white-space:nowrap;}
  .profile-check-row{display:flex;align-items:center;gap:8px;cursor:pointer;font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--text);}
  .profile-check-row input{width:16px;height:16px;cursor:pointer;}
  .profile-section-label{font-family:'IBM Plex Mono',monospace;font-size:12px;letter-spacing:2px;color:var(--muted);text-transform:uppercase;margin:16px 0 10px;padding-top:12px;border-top:1px solid var(--border);}
  .vid-player.mini .vid-frame-wrap{width:100px;height:60px;border-radius:4px;overflow:hidden;flex-shrink:0;pointer-events:none;}
  .vid-player.mini iframe{width:100px;height:60px;border:0;}
  .vid-player.mini .vid-info{flex:1;min-width:0;}
  .vid-player.mini .vid-title{font-family:'IBM Plex Sans',sans-serif;font-size:12px;font-weight:600;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
  .vid-player.mini .vid-status{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);letterspacing:1px;margin-top:2px;}
  .vid-player.mini .vid-btn{background:var(--surface2);border:1px solid var(--border);border-radius:5px;color:var(--accent);font-size:14px;padding:8px 10px;cursor:pointer;flex-shrink:0;}
  .vid-player.mini .vid-btn.close{color:var(--muted);}
  .vid-player.expanded{inset:0;background:rgba(0,0,0,0.96);display:flex;flex-direction:column;padding:calc(16px + var(--sat)) 12px calc(16px + var(--sab));position:fixed;}
  .vid-player.expanded .vid-corner-btns{position:absolute;top:calc(12px + var(--sat));left:0;right:0;display:flex;justify-content:space-between;padding:0 16px;z-index:2;}
  .vid-player.expanded .vid-corner-btn{background:rgba(30,30,30,0.85);border:1px solid var(--border);border-radius:50%;color:var(--accent);width:44px;height:44px;display:flex;align-items:center;justify-content:center;font-size:20px;line-height:1;cursor:pointer;padding:0;}
  .vid-player.expanded .vid-corner-btn.close{color:var(--danger);}
  .vid-player.expanded .vid-frame-wrap{flex:1;display:flex;align-items:center;justify-content:center;min-height:0;margin-top:52px;}
  .vid-player.expanded iframe{width:auto;height:100%;max-width:100%;max-height:100%;aspect-ratio:9/16;border:0;border-radius:8px;background:#000;}
  .vid-player.expanded .vid-info{padding:12px 4px 8px;color:var(--text);}
  .vid-player.expanded .vid-title{font-family:'Bebas Neue',sans-serif;font-size:20px;letter-spacing:1px;color:var(--accent);}
  .vid-player.expanded .vid-status{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);letter-spacing:1px;margin-top:4px;}
  .vid-player.expanded .vid-controls{display:flex;gap:8px;justify-content:center;padding-top:4px;}
  .vid-player.expanded .vid-btn{background:var(--surface2);border:1px solid var(--border);border-radius:6px;color:var(--accent);font-family:'IBM Plex Mono',monospace;font-size:11px;letter-spacing:2px;padding:14px 18px;cursor:pointer;text-transform:uppercase;min-height:48px;}
  .vid-player.expanded .vid-btn.primary{background:var(--accent);color:var(--bg);border-color:var(--accent);font-weight:600;}
  .vid-player.expanded .vid-btn.close{color:var(--muted);}
  body.has-mini-player .app{padding-bottom:calc(170px + var(--sab));}
  .key-modal{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:24px;width:100%;max-width:420px;}
  .key-modal-title{font-family:'Bebas Neue',sans-serif;font-size:24px;letter-spacing:2px;color:var(--accent);margin-bottom:8px;}
  .key-modal-desc{font-family:'IBM Plex Sans',sans-serif;font-size:13px;color:var(--muted);line-height:1.6;margin-bottom:16px;}
  .key-modal-desc a{color:var(--accent);text-decoration:none;}
  .key-input{width:100%;background:var(--surface2);border:1px solid var(--border);color:var(--text);padding:12px;font-family:'IBM Plex Mono',monospace;font-size:13px;border-radius:6px;outline:none;margin-bottom:12px;}
  .key-input:focus{border-color:var(--accent);}
  .key-note{font-family:'IBM Plex Mono',monospace;font-size:12px;color:var(--muted);letter-spacing:1px;margin-top:10px;line-height:1.5;}
`;

function ProfileModal({profile,onSave,onClose,onReset}){
  const [p,setP]=useState(profile||DEFAULT_PROFILE);
  const upd=(k,v)=>setP(prev=>({...prev,[k]:v}));
  return(
    <div className="key-modal-overlay">
      <div className="key-modal" style={{maxWidth:420,maxHeight:"90vh",overflowY:"auto"}}>
        <div className="key-modal-title">YOUR PROFILE</div>
        <div className="key-modal-desc" style={{marginBottom:14}}>
          Tunes the AI's recommendations to <b>you</b>. All fields optional — leave as default for neutral programming.
        </div>

        <div className="profile-field">
          <label className="profile-label">Gym type (shapes AI equipment choices)</label>
          <select className="profile-input" value={p.gymType||"commercial"} onChange={e=>upd("gymType",e.target.value)}>
            <option value="commercial">Full commercial</option>
            <option value="planet-fitness">Planet Fitness</option>
            <option value="home">Home gym</option>
            <option value="hotel-basic">Hotel / basic</option>
          </select>
        </div>

        <div className="profile-field">
          <label className="profile-label">Priority muscle group (feels lagging)</label>
          <select className="profile-input" value={p.priorityMuscle} onChange={e=>upd("priorityMuscle",e.target.value)}>
            <option value="">— none —</option>
            {["Chest","Back","Shoulders","Biceps","Triceps","Forearms","Legs","Core"].map(m=><option key={m} value={m}>{m}</option>)}
          </select>
        </div>

        <div className="profile-field">
          <label className="profile-label">Dumbbell max available (lb)</label>
          <input className="profile-input" type="number" inputMode="numeric" min="0" value={p.dumbbellMax} onChange={e=>upd("dumbbellMax",parseInt(e.target.value)||0)}/>
        </div>

        <div className="profile-field">
          <label className="profile-label">Bodyweight (lb) — used for assisted-machine math</label>
          <input className="profile-input" type="number" inputMode="decimal" min="0" step="0.5" value={p.bodyweight||""} onChange={e=>upd("bodyweight",parseFloat(e.target.value)||0)} placeholder="e.g. 180"/>
        </div>

        <div className="profile-field">
          <label className="profile-label">Dominant side</label>
          <select className="profile-input" value={p.dominantSide} onChange={e=>upd("dominantSide",e.target.value)}>
            <option value="none">no imbalance</option>
            <option value="right">right-side dominant</option>
            <option value="left">left-side dominant</option>
          </select>
        </div>

        <div className="profile-field">
          <label className="profile-check-row">
            <input type="checkbox" checked={!!p.inclinePreference} onChange={e=>upd("inclinePreference",e.target.checked)}/>
            <span>Prefer incline bench (dumbbell presses default to incline)</span>
          </label>
        </div>

        <div className="profile-section-label">Progression</div>
        <div className="profile-field profile-field-row">
          <div style={{flex:1}}>
            <label className="profile-label">Compound +lb when all reps hit</label>
            <input className="profile-input" type="number" inputMode="decimal" step="0.5" min="0" value={p.compoundIncrement} onChange={e=>upd("compoundIncrement",parseFloat(e.target.value)||0)}/>
          </div>
          <div style={{flex:1}}>
            <label className="profile-label">Isolation +lb when all reps hit</label>
            <input className="profile-input" type="number" inputMode="decimal" step="0.5" min="0" value={p.isolationIncrement} onChange={e=>upd("isolationIncrement",parseFloat(e.target.value)||0)}/>
          </div>
        </div>

        <div className="profile-field">
          <label className="profile-label">Session time budget (minutes, 0 = no cap)</label>
          <input className="profile-input" type="number" inputMode="numeric" min="0" step="5" value={p.sessionTimeBudget||0} onChange={e=>upd("sessionTimeBudget",parseInt(e.target.value)||0)} placeholder="e.g. 30 for busy days"/>
        </div>

        <div className="profile-field">
          <label className="profile-label">Additional notes for the AI (optional)</label>
          <textarea className="profile-input" rows={2} placeholder="e.g. 'nagging left shoulder — avoid overhead pressing'" value={p.notes} onChange={e=>upd("notes",e.target.value)} style={{resize:"vertical",minHeight:50,fontFamily:"'IBM Plex Mono',monospace",fontSize:12}}/>
        </div>

        <button className="btn btn-accent" style={{width:"100%",padding:14,marginTop:4}} onClick={()=>onSave(p)}>SAVE PROFILE</button>
        <div style={{display:"flex",gap:8,marginTop:8}}>
          <button style={{flex:1,padding:12,background:"none",border:"1px solid var(--border)",borderRadius:6,color:"var(--muted)",fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:2,cursor:"pointer"}} onClick={onClose}>CANCEL</button>
          <button style={{flex:1,padding:12,background:"none",border:"1px solid var(--border)",borderRadius:6,color:"var(--muted)",fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:2,cursor:"pointer"}} onClick={()=>{if(window.confirm("Reset all profile fields to defaults?"))onReset();}}>RESET</button>
        </div>
        <div className="key-note" style={{marginTop:14}}>STORED LOCALLY · USED ONLY IN AI PROMPTS · NEVER SENT ELSEWHERE</div>
      </div>
    </div>
  );
}

function ApiKeyModal({onSave,hasKey,builtIn=false,onRemove,onClose,onSkip}){
  const [val,setVal]=useState("");
  return(
    <div className="key-modal-overlay">
      <div className="key-modal">
        <div className="key-modal-title">90STRONG</div>
        {builtIn?(
          <div className="key-modal-desc" style={{textAlign:"center"}}>
            <div style={{color:"var(--accent)",fontFamily:"'IBM Plex Mono',monospace",fontSize:13,fontWeight:"bold",letterSpacing:2,marginBottom:8}}>✓ TESTER KEY ACTIVE</div>
            AI features work with the key built into this test version. To use your own Anthropic key instead, paste it below.
          </div>
        ):hasKey?(
          <div className="key-modal-desc" style={{textAlign:"center"}}>
            <div style={{color:"var(--accent)",fontFamily:"'IBM Plex Mono',monospace",fontSize:13,fontWeight:"bold",letterSpacing:2,marginBottom:8}}>✓ KEY SAVED</div>
            A key is currently stored on this device. Enter a new key below to replace it, remove it, or cancel.
          </div>
        ):(
          <div className="key-modal-desc">
            Paste your Anthropic API key to enable AI features. Get one at <a href="https://console.anthropic.com" target="_blank">console.anthropic.com</a>. Stored only on this device. <b>You can skip this</b> — everything except AI REC works without a key.
          </div>
        )}
        <input className="key-input" type="password" autoComplete="off" placeholder="sk-ant-..." value={val} onChange={e=>setVal(e.target.value)}/>
        <button className="btn btn-accent" style={{width:"100%",padding:14,opacity:val.trim()?1:0.5,cursor:val.trim()?"pointer":"default"}} disabled={!val.trim()} onClick={()=>val.trim()&&onSave(val.trim())}>{builtIn?"USE MY KEY":hasKey?"REPLACE KEY":"SAVE & START"}</button>
        {!hasKey&&onSkip&&(
          <button style={{width:"100%",padding:12,marginTop:8,background:"none",border:"1px solid var(--border)",borderRadius:6,color:"var(--muted)",fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:2,cursor:"pointer"}} onClick={onSkip}>SKIP — USE WITHOUT AI</button>
        )}
        {hasKey&&(
          <div style={{display:"flex",gap:8,marginTop:8}}>
            <button style={{flex:1,padding:12,background:"none",border:"1px solid var(--border)",borderRadius:6,color:"var(--muted)",fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:2,cursor:"pointer"}} onClick={onClose}>CANCEL</button>
            {!builtIn&&<button style={{flex:1,padding:12,background:"none",border:"1px solid var(--danger)",borderRadius:6,color:"var(--danger)",fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:2,cursor:"pointer"}} onClick={()=>{if(window.confirm("Remove the API key? AI features won't work until you add a new one."))onRemove();}}>REMOVE KEY</button>}
          </div>
        )}
        <div className="key-note">STORED LOCALLY · NEVER DISPLAYED · NEVER SENT ANYWHERE EXCEPT ANTHROPIC</div>
      </div>
    </div>
  );
}

// Explicit, affirmative consent before the first time workout/profile data leaves the device.
// Required by Apple App Review guideline 5.1.2(i) for AI processing of user data and listed under
// Google Play Data Safety. Rendered when the user taps AI REC's generate or SCAN MACHINE and
// no prior consent timestamp exists. "Accept" writes the timestamp and continues the pending
// action via onAccept(); "Cancel" dismisses without sending anything.
function AIConsentModal({onAccept,onCancel,trigger}){
  const triggerLabel=trigger==="scan"?"Scan Machine":"AI Rec";
  return(
    <div className="key-modal-overlay">
      <div className="key-modal" style={{maxWidth:460,maxHeight:"90vh",overflowY:"auto"}}>
        <div className="key-modal-title">AI DATA SHARING</div>
        <div className="key-modal-desc" style={{marginBottom:12}}>
          You tapped <b style={{color:"var(--accent)"}}>{triggerLabel}</b>. To build this, 90Strong needs to send some of your data to <b>Anthropic</b> (the Claude API). Nothing has been sent yet.
        </div>
        <div className="key-modal-desc" style={{marginBottom:8,color:"var(--text)"}}><b>What gets sent on each AI Rec tap:</b></div>
        <ul style={{margin:"0 0 14px 20px",fontSize:13,color:"var(--muted)",lineHeight:1.6}}>
          <li>A summary of your last ~7 sessions (exercises, max weight, reps, dates).</li>
          <li>Profile fields: gym type, dumbbell max, bodyweight if set, dominant side, incline preference, time budget, notes.</li>
          <li>Exercises you've flagged as unavailable or difficult.</li>
          <li>Your API key, in the request header.</li>
        </ul>
        <div className="key-modal-desc" style={{marginBottom:8,color:"var(--text)"}}><b>What gets sent on each Scan Machine tap:</b></div>
        <ul style={{margin:"0 0 14px 20px",fontSize:13,color:"var(--muted)",lineHeight:1.6}}>
          <li>The photo you take, sent once to identify the equipment.</li>
        </ul>
        <div className="key-modal-desc" style={{marginBottom:16,fontSize:12,color:"var(--muted)"}}>
          Anthropic processes each request to generate the response. Per their API terms, inputs and outputs may be retained for up to 30 days by default for abuse monitoring. See the full <a href="./privacy.html" target="_blank">Privacy Policy</a>. You can revoke this consent any time from the HELP tab.
        </div>
        <button className="btn btn-accent" style={{width:"100%",padding:14}} onClick={onAccept}>ACCEPT & CONTINUE</button>
        <button style={{width:"100%",padding:12,marginTop:8,background:"none",border:"1px solid var(--border)",borderRadius:6,color:"var(--muted)",fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:2,cursor:"pointer"}} onClick={onCancel}>CANCEL — DON'T SEND</button>
      </div>
    </div>
  );
}

function SetRow({set,onChange,onRemove,onConfirm,isCardio=false,isBodyweight=false,isUnilateral=false,isAssisted=false,isTimed=false,isRung=false,isLevel=false,noResistance=false,floor=0,aiWeight="",aiReps=""}){
  // Compute placeholder hints from AI target so empty-field prompts show the target instead of "lbs"/"reps".
  // Prefix with "e.g." so the hint is clearly an example, not a logged value.
  const wPH=aiWeight?`e.g. ${aiWeight}`:"lbs";
  const rPH=aiReps?`e.g. ${aiReps}`:"reps";
  // Effective floor for the "below last" warning: if the AI's own target is below the user's last
  // peak, this is a planned deload — treat the AI target as the new floor so the warning only
  // fires when the user types below the AI's already-lower target.
  const aiW=aiWeight?Number(aiWeight):NaN;
  const effFloor=(floor>0&&!isNaN(aiW)&&aiW<floor)?aiW:floor;
  // Explicit match-check: if the user typed exactly the AI target, suppress the hint regardless of floor.
  const matchesAi=(v)=>!isNaN(aiW)&&v!==""&&v!=null&&Number(v)===aiW;
  // Pending copies (from ADD SET) show their values dimmed/italic as "not yet done" hints. Any typing or
  // the per-row ✓ button clears _pending (handled in updateSet / onConfirm), making them real values.
  const pending=!!set._pending;
  const pendingStyle=pending?{color:"var(--muted)",fontStyle:"italic",opacity:0.65}:undefined;
  const mergeStyle=(base)=>base?(pendingStyle?{...pendingStyle,...base}:base):pendingStyle;
  // Per-row ✓: confirms THIS row only. If row has typed values, lock them in (clear _pending). If row is
  // blank, fill from the AI target. Never touches another row. Styled green/dimmed by state.
  const checkBtn=onConfirm?(
    <button className="btn-check" onClick={onConfirm} title="Confirm this set (fills from AI target if blank, otherwise locks in what's typed)">✓</button>
  ):null;
  if(isLevel)return(
    <div className="set-row">
      <input className="set-input" type="number" inputMode="numeric" placeholder="lvl" value={set.level||""} onChange={e=>onChange({...set,level:e.target.value})} style={{maxWidth:70}}/>
      <span className="set-label" style={{fontSize:12,lineHeight:1.2}}>LEVEL 1-7</span>
      <span className="set-label">×</span>
      {isTimed
        ?<><input className="set-input" type="number" inputMode="decimal" placeholder="sec" value={set.duration||""} onChange={e=>onChange({...set,duration:e.target.value})}/><span className="set-label" style={{fontSize:12,lineHeight:1.2}}>SEC</span></>
        :<input className="set-input" type="number" inputMode="numeric" placeholder="reps" value={set.reps||""} onChange={e=>onChange({...set,reps:e.target.value})}/>}
      {checkBtn}
      <button className="btn btn-danger" onClick={onRemove}>✕</button>
    </div>
  );
  if(isRung)return(
    <div className="set-row">
      <input className="set-input" type="number" inputMode="numeric" placeholder="rung" value={set.rung||""} onChange={e=>onChange({...set,rung:e.target.value})} style={{maxWidth:70}}/>
      <span className="set-label" style={{fontSize:12,lineHeight:1.2}}>RUNG 1-5</span>
      <span className="set-label">×</span>
      <input className="set-input" type="number" inputMode="decimal" placeholder="sec" value={set.duration||""} onChange={e=>onChange({...set,duration:e.target.value})}/>
      <span className="set-label" style={{fontSize:12,lineHeight:1.2}}>SEC</span>
      {checkBtn}
      <button className="btn btn-danger" onClick={onRemove}>✕</button>
    </div>
  );
  if(isCardio)return(
    // Single-row layout: inputs are allowed to shrink to very small widths (minWidth:0 + flex:1 1 0)
    // so the ✓ and ✕ buttons always stay on the same line as the inputs at 390px. The audit's
    // Treadmill-row regression came from grouping both buttons in a shrink:0 sibling that wrapped
    // together — a direct-children flex layout with aggressive input shrinking fixes it.
    // Inputs have a minWidth of 44 so they can't shrink below a readable size (audit d015a4d #3).
    // When the row runs out of space it wraps instead — one row of inputs, buttons flow to row 2.
    // The nowrap-at-all-costs approach broke under 390px with 25px-wide boxes showing "2.5".
    <div className="set-row" style={{flexWrap:"wrap",gap:4,alignItems:"center",width:"100%"}}>
      <input className="set-input" type="number" inputMode="decimal" placeholder="min" value={set.duration||""} onChange={e=>onChange({...set,duration:e.target.value})} style={{minWidth:44,flex:"1 1 56px",padding:"10px 4px"}}/>
      <span className="set-label" style={{fontSize:12,lineHeight:1.2,width:"auto",minWidth:22,flexShrink:0}}>MIN</span>
      {!noResistance&&<>
        <input className="set-input" type="number" inputMode="numeric" placeholder="lvl" value={set.resistance||""} onChange={e=>onChange({...set,resistance:e.target.value})} style={{minWidth:44,flex:"1 1 48px",padding:"10px 4px"}}/>
        <span className="set-label" style={{fontSize:12,lineHeight:1.2,width:"auto",minWidth:22,flexShrink:0}}>LVL</span>
      </>}
      <input className="set-input" type="number" inputMode="numeric" placeholder="cal" value={set.calories||""} onChange={e=>onChange({...set,calories:e.target.value})} style={{minWidth:44,flex:"1 1 56px",padding:"10px 4px"}}/>
      <span className="set-label" style={{fontSize:12,lineHeight:1.2,width:"auto",minWidth:22,flexShrink:0}}>CAL</span>
      {checkBtn}
      <button className="btn btn-danger" onClick={onRemove} style={{flexShrink:0}}>✕</button>
    </div>
  );
  if(isUnilateral){
    const belowL=effFloor>0&&set.weightL!==""&&set.weightL!=null&&Number(set.weightL)<Number(effFloor)&&!matchesAi(set.weightL);
    const belowR=effFloor>0&&set.weightR!==""&&set.weightR!=null&&Number(set.weightR)<Number(effFloor)&&!matchesAi(set.weightR);
    // Half-filled warning: one side typed, the other blank. On save, the empty side is stripped
    // and the set logs as single-side. Flag it inline so the user can fix it before saving.
    const Ltyped=(set.weightL!==""&&set.weightL!=null)||(set.repsL!==""&&set.repsL!=null);
    const Rtyped=(set.weightR!==""&&set.weightR!=null)||(set.repsR!==""&&set.repsR!=null);
    const halfL=Ltyped&&!Rtyped;
    const halfR=Rtyped&&!Ltyped;
    return(
    <div style={{display:"flex",flexDirection:"column",gap:4}}>
      <div className="set-row">
        <span style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--accent)",width:20,fontWeight:600,textAlign:"center"}}>L</span>
        <input className="set-input" type="number" inputMode="decimal" placeholder={wPH} value={set.weightL||""} onChange={e=>onChange({...set,weightL:e.target.value})} style={mergeStyle(belowL?{borderColor:"#e8a13a",color:"#e8a13a"}:null)}/>
        <span className="set-label">×</span>
        <input className="set-input" type="number" inputMode="decimal" placeholder={rPH} value={set.repsL||""} onChange={e=>onChange({...set,repsL:e.target.value})} style={mergeStyle(null)}/>
        {onConfirm&&<button className="btn-check" style={{visibility:"hidden"}} aria-hidden="true" tabIndex={-1}>✓</button>}
        <button className="btn btn-danger" onClick={onRemove} style={{visibility:"hidden"}} aria-hidden="true" tabIndex={-1}>✕</button>
      </div>
      <div className="set-row">
        <span style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",width:20,textAlign:"center"}}>R</span>
        <input className="set-input" type="number" inputMode="decimal" placeholder={wPH} value={set.weightR||""} onChange={e=>onChange({...set,weightR:e.target.value})} style={mergeStyle(belowR?{borderColor:"#e8a13a",color:"#e8a13a"}:null)}/>
        <span className="set-label">×</span>
        <input className="set-input" type="number" inputMode="decimal" placeholder={rPH} value={set.repsR||""} onChange={e=>onChange({...set,repsR:e.target.value})} style={mergeStyle(null)}/>
        {checkBtn}
        <button className="btn btn-danger" onClick={onRemove}>✕</button>
      </div>
      {(belowL||belowR)&&<span style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"#e8a13a",letterSpacing:0.5,paddingLeft:2}}>↓ below {!isNaN(aiW)&&aiW<floor?"AI target":"last"}: {effFloor}lb</span>}
      {(halfL||halfR)&&<span style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"#e8a13a",letterSpacing:0.5,paddingLeft:2}}>⚠ {halfL?"right":"left"} side empty — will save single-side</span>}
    </div>
    );
  }
  if(isTimed){
    return(
      <div className="set-row">
        <span className="set-label">BW</span>
        <span className="set-label">×</span>
        <input className="set-input" type="number" inputMode="decimal" placeholder="sec" value={set.duration||""} onChange={e=>onChange({...set,duration:e.target.value})}/>
        <span className="set-label">SEC</span>
        {checkBtn}
        <button className="btn btn-danger" onClick={onRemove}>✕</button>
      </div>
    );
  }
  if(isAssisted){
    const bw=loadBodyweight();
    const actual=bw>0&&set.assist?Math.max(0,bw-parseFloat(set.assist||0)):null;
    return(
      <div className="set-row" style={{flexWrap:"wrap",gap:4}}>
        <input className="set-input" type="number" inputMode="decimal" placeholder="assist" value={set.assist||""} onChange={e=>onChange({...set,assist:e.target.value})} style={{maxWidth:70}}/>
        <span className="set-label" style={{fontSize:12,lineHeight:1.2}}>ASSIST LB</span>
        {actual!==null&&<span style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--accent)",padding:"0 4px",alignSelf:"center"}}>={actual}lb lifted</span>}
        <span className="set-label">×</span>
        <input className="set-input" type="number" inputMode="decimal" placeholder="reps" value={set.reps||""} onChange={e=>onChange({...set,reps:e.target.value})}/>
        {checkBtn}
        <button className="btn btn-danger" onClick={onRemove}>✕</button>
      </div>
    );
  }
  if(isBodyweight)return(
    <div className="set-row">
      <div className="set-input" style={{display:"flex",alignItems:"center",justifyContent:"center",color:"var(--muted)",fontSize:12,letterSpacing:1}}>BW</div>
      <span className="set-label">×</span>
      <input className="set-input" type="number" inputMode="decimal" placeholder={rPH} value={set.reps||""} onChange={e=>onChange({...set,reps:e.target.value})}/>
      {checkBtn}
      <button className="btn btn-danger" onClick={onRemove}>✕</button>
    </div>
  );
  const belowLast=effFloor>0&&set.weight!==""&&set.weight!=null&&Number(set.weight)<Number(effFloor)&&!matchesAi(set.weight);
  return(
    <div style={{display:"flex",flexDirection:"column",gap:2}}>
      <div className="set-row">
        <input className="set-input" type="number" inputMode="decimal" placeholder={wPH} value={set.weight||""} onChange={e=>onChange({...set,weight:e.target.value})} style={mergeStyle(belowLast?{borderColor:"#e8a13a",color:"#e8a13a"}:null)}/>
        <span className="set-label">×</span>
        <input className="set-input" type="number" inputMode="decimal" placeholder={rPH} value={set.reps||""} onChange={e=>onChange({...set,reps:e.target.value})} style={mergeStyle(null)}/>
        {checkBtn}
        <button className="btn btn-danger" onClick={onRemove}>✕</button>
      </div>
      {belowLast&&<span style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"#e8a13a",letterSpacing:0.5,paddingLeft:2}}>↓ below {!isNaN(aiW)&&aiW<floor?"AI target":"last"}: {effFloor}lb</span>}
    </div>
  );
}

function RestTimer({seconds,activeRest}){
  const [timeLeft,setTimeLeft]=useState(null);
  const [running,setRunning]=useState(false);
  const ref=useRef(null);
  const alertedRef=useRef(false);
  const start=()=>{setTimeLeft(seconds);setRunning(true);alertedRef.current=false;};
  useEffect(()=>{
    if(running&&timeLeft>0){ref.current=setTimeout(()=>setTimeLeft(t=>t-1),1000);}
    else if(timeLeft===0){
      setRunning(false);
      if(!alertedRef.current){
        alertedRef.current=true;
        try{beep();}catch(e){}
        if(typeof navigator!=="undefined"&&navigator.vibrate)navigator.vibrate([120,60,120]);
      }
    }
    return()=>clearTimeout(ref.current);
  },[running,timeLeft]);
  const mins=Math.floor((timeLeft||0)/60);
  const secs=((timeLeft||0)%60).toString().padStart(2,"0");
  const label=activeRest?`ACTIVE REST: ${activeRest}`:`REST ${seconds}s between supersets`;
  return(
    <div style={{display:"flex",alignItems:"center",gap:10,padding:"8px 12px",background:activeRest?"rgba(255,140,0,0.12)":"var(--surface2)",border:activeRest?"1px solid rgba(255,140,0,0.5)":"1px solid var(--border)",borderRadius:6,marginBottom:10,marginTop:2}}>
      <div style={{flex:1}}>
        <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:activeRest?"#ff8c00":"var(--muted)",letterSpacing:1,textTransform:"uppercase"}}>{label}</div>
        {activeRest&&<div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",letterSpacing:1,marginTop:2}}>⏱ {seconds}s — then next superset</div>}
      </div>
      {timeLeft===null&&<button className="btn btn-ghost" style={{padding:"10px 14px",fontSize:12,minHeight:44}} onClick={start}>{activeRest?"GO":"START REST"}</button>}
      {timeLeft!==null&&timeLeft>0&&<span style={{fontFamily:"Bebas Neue",fontSize:22,color:activeRest?"#ff8c00":"var(--accent)",letterSpacing:2}}>{mins}:{secs}</span>}
      {timeLeft===0&&<span style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--accent)",letterSpacing:1}}>NEXT SET ✓</span>}
      {timeLeft!==null&&<button className="btn btn-ghost" style={{padding:"10px 12px",fontSize:14,minHeight:44,minWidth:44}} onClick={()=>{setTimeLeft(null);setRunning(false);}}>↺</button>}
    </div>
  );
}

function ExerciseCard({exercise,onChange,onRemove,allowSwap=false,history=[],onMoveUp,onMoveDown,canMoveUp=false,canMoveDown=false,exerciseTiming=null,workoutNames=[],onSwapContinue=null}){
  const [swapOpen,setSwapOpen]=useState(false);
  const [showAllSwaps,setShowAllSwaps]=useState(false);
  const [flagged,setFlagged]=useState(()=>loadDifficultExercises().includes(exercise.name));
  const [unavailable,setUnavailable]=useState(()=>loadUnavailableExercises().includes(exercise.name));
  // Re-sync flags when exercise name changes (e.g. after swap)
  React.useEffect(()=>{
    setFlagged(loadDifficultExercises().includes(exercise.name));
    setUnavailable(loadUnavailableExercises().includes(exercise.name));
  },[exercise.name]);
  const handleFlag=()=>{
    const nowFlagged=toggleDifficultExercise(exercise.name);
    setFlagged(nowFlagged);
  };
  const handleUnavailable=()=>{
    const nowUnavailable=toggleUnavailableExercise(exercise.name);
    setUnavailable(nowUnavailable);
  };
  const isCardio=exercise.muscle==="Cardio";
  const isBodyweight=BODYWEIGHT_EXERCISES.has(exercise.name);
  const isUnilateral=isUnilateralExercise(exercise.name);
  const isAssisted=ASSISTED_EXERCISES.has(exercise.name);
  const isRung=RUNG_EXERCISES.has(exercise.name);
  const isLevel=LEVEL_EXERCISES.has(exercise.name);
  const isTimed=!isRung&&TIMED_EXERCISES.has(exercise.name);
  // Last-session peak for this exercise; used to flag (not block) any set logged below it
  const weightFloor=(!isAssisted&&!isCardio&&!TIMED_EXERCISES.has(exercise.name)&&!isBodyweight)?getLastSessionMaxWeight(exercise.name,history):0;
  const blankSet=()=>isLevel
    ?(isTimed?{id:generateId(),level:"",duration:""}:{id:generateId(),level:"",reps:""})
    :isRung
    ?{id:generateId(),rung:"",duration:""}
    :isTimed
    ?{id:generateId(),duration:""}
    :isCardio
    ?CARDIO_EXERCISES.has(exercise.name)?{id:generateId(),duration:""}:{id:generateId(),duration:"",resistance:""}
    :isAssisted
    ?{id:generateId(),assist:"",reps:""}
    // Bodyweight exercises: NO weight key at all so hasAnyData's shape check accepts a reps-only save.
    // Push-Ups, Pull-Ups, etc. don't have a weight input; the set must not carry a stale "" weight.
    :isBodyweight
    ?{id:generateId(),reps:""}
    :isUnilateral
    ?{id:generateId(),weightL:"",weightR:"",repsL:"",repsR:""}
    :{id:generateId(),weight:"",reps:""};
  // ADD SET copies the previous set's values AND marks the copy with _pending.
  // Pending copies display their values dimmed (as hints) and are dropped on save unless the
  // user explicitly interacts with any field (which clears _pending in updateSet). This prevents
  // "I added a set I never did" from saving as completed work and inflating progression.
  // If the last set is empty, we don't add another empty row (reviewer item #6).
  const addSet=()=>{
    const last=exercise.sets[exercise.sets.length-1];
    if(!last)return onChange({...exercise,sets:[blankSet()]});
    // Check if last set has any data to copy. If it's empty, don't add another empty duplicate.
    const lastHasData=Object.keys(last).some(k=>k!=="id"&&k!=="_pending"&&last[k]!==undefined&&last[k]!=="");
    if(!lastHasData){
      const label=isCardio?"interval":"set";
      try{window.alert(`Fill in the current ${label} before adding another. ADD ${label.toUpperCase()} copies the last filled row so you can tweak it.`);}catch(e){}
      return;
    }
    const copy={...last,id:generateId(),_pending:true};
    onChange({...exercise,sets:[...exercise.sets,copy]});
  };
  // Per-row ✓ confirm: locks THIS row only, never touches another.
  // If the row has any typed values, strip _pending and keep what's there.
  // If the row is completely blank, fill from the AI target (user asked for this shortcut).
  // Timed/cardio rows: fill the duration (seconds) field from aiReps if the AI target is set.
  // Level/rung rows don't have a universal target shape, so ✓ on a blank one is a no-op.
  const confirmSet=(id)=>{
    const sw=exercise.aiWeight||"",sr=exercise.aiReps||"";
    // Parse a seconds value out of aiReps for timed exercises ("45", "45 sec", "40s" → "45" / "40").
    const srSeconds=(()=>{const m=(sr||"").toString().match(/\d+/);return m?m[0]:"";})();
    const hasAnyTyped=(s)=>{
      if(isUnilateral)return !!(s.weightL||s.weightR||s.repsL||s.repsR);
      if(isBodyweight&&!isTimed)return !!(s.reps);
      if(isAssisted)return !!(s.reps||s.assist);
      if(isCardio)return !!(s.duration||s.resistance||s.calories);
      if(isTimed||isRung)return !!(s.duration||s.rung);
      if(isLevel)return !!(s.level||s.reps||s.duration);
      return !!(s.weight||s.reps);
    };
    // Nothing to fill AND nothing typed → refuse with a short nudge, worded for the row's type,
    // so the tap isn't silent.
    const target=exercise.sets.find(s=>s.id===id);
    if(target&&!hasAnyTyped(target)&&!sw&&!sr){
      const msg=isCardio
        ?"Type minutes (and optional level / calories) first, then tap ✓ to confirm."
        :isTimed
        ?"Type seconds first, then tap ✓ to confirm."
        :isRung
        ?"Pick a rung and seconds first, then tap ✓ to confirm."
        :isLevel
        ?"Pick a level and reps/seconds first, then tap ✓ to confirm."
        :isBodyweight
        ?"Type reps first, then tap ✓ to confirm."
        :isAssisted
        ?"Type assist weight × reps first, then tap ✓ to confirm."
        :"Type weight × reps first, then tap ✓ to confirm. (Or wait for an AI target to fill a blank row.)";
      try{window.alert(msg);}catch(e){}
      return;
    }
    // Cardio refusal nudge: blank cardio row + AI target that can't safely fill (reps-flavored or
    // bare number). Show WHY instead of a silent no-op.
    if(isCardio&&target&&!hasAnyTyped(target)&&sr){
      const r=parseCardioAiTarget(sr);
      if(!r.fill){
        const why=r.refusalReason==="reps-flavored"
          ?`AI target "${sr}" is a rep count — not a time. Type the actual minutes you ran.`
          :r.refusalReason==="bare number — unit ambiguous"
          ?`AI target "${sr}" has no unit — could be seconds, minutes, or reps. Type the actual minutes.`
          :`AI target "${sr}" can't fill the MIN box automatically — type it in.`;
        try{window.alert(why);}catch(e){}
        return;
      }
    }
    onChange({...exercise,sets:exercise.sets.map(s=>{
      if(s.id!==id)return s;
      // Already-typed values: just lock in by clearing pending.
      if(hasAnyTyped(s))return{...s,_pending:false};
      // Blank row + no AI target → nothing to fill, leave as-is.
      if(!sw&&!sr)return s;
      // Blank row + AI target → fill THIS row only.
      if(isUnilateral)return{...s,weightL:sw,weightR:sw,repsL:sr,repsR:sr,_pending:false};
      // Timed exercises (Plank, Dead Hang, etc.): fill duration from parsed seconds.
      if(isTimed)return srSeconds?{...s,duration:srSeconds,_pending:false}:s;
      // Cardio: fillable targets handled above; non-fillable already returned early with an alert.
      if(isCardio){
        const r=parseCardioAiTarget(sr);
        return r.fill?{...s,duration:String(r.minutes),_pending:false}:s;
      }
      if(isBodyweight||isAssisted)return{...s,reps:sr,_pending:false};
      if(isRung||isLevel)return s; // these need user-picked rung/level, can't auto-fill
      return{...s,weight:sw,reps:sr,_pending:false};
    })});
  };
  const updateSet=(id,u)=>onChange({...exercise,sets:exercise.sets.map(s=>s.id===id?{...u,_pending:false}:s)});
  const removeSet=(id)=>onChange({...exercise,sets:exercise.sets.filter(s=>s.id!==id)});
  // Set shapes for the swapped-in exercise, built from srcSets. freshIds=true when the sets belong
  // to a NEW exercise row (machine taken mid-exercise) rather than replacing this one in place.
  const buildSetsFor=(newEx,srcSets,freshIds=false)=>{
    const isNowUni=isUnilateralExercise(newEx);
    const isNowAssist=ASSISTED_EXERCISES.has(newEx);
    const isNowCardio=CARDIO_EXERCISES.has(newEx)||exercise.muscle==="Cardio";
    const isBWCardio=CARDIO_EXERCISES.has(newEx);
    // Start the swapped-in exercise at YOUR last-session peak for THAT exercise — not at the
    // weight of whatever you swapped out of (which is unrelated and often wrong). 0 = no history.
    const newExLastMax=getLastSessionMaxWeight(newEx,history);
    // Always rebuild sets based on what the NEW exercise needs, preserving values where possible
    return srcSets.map(src=>{
      const s={...src,id:freshIds?generateId():src.id};
      if(LEVEL_EXERCISES.has(newEx)){
        return TIMED_EXERCISES.has(newEx)?{id:s.id,level:"",duration:""}:{id:s.id,level:"",reps:s.reps||s.repsL||s.repsR||""};
      } else if(RUNG_EXERCISES.has(newEx)){
        return{id:s.id,rung:"",duration:""};
      } else if(isNowCardio){
        return isBWCardio?{id:s.id,duration:""}:{id:s.id,duration:"",resistance:""};
      } else if(TIMED_EXERCISES.has(newEx)){
        return{id:s.id,duration:""};
      } else if(isNowAssist){
        const r=s.reps||s.repsL||s.repsR||"";
        return{id:s.id,assist:"",reps:r};
      } else if(BODYWEIGHT_EXERCISES.has(newEx)){
        const r=s.reps||s.repsL||s.repsR||"";
        return{id:s.id,weight:"",reps:r};
      } else if(isNowUni){
        const r=s.reps||s.repsL||"";
        const w=newExLastMax>0?String(newExLastMax):(s.weight||s.weightL||"");
        return{id:s.id,weightL:w,weightR:w,repsL:r,repsR:r};
      } else {
        const r=s.repsL||s.repsR||s.reps||"";
        const w=newExLastMax>0?String(newExLastMax):(s.weightL||s.weightR||s.weight||"");
        return{id:s.id,weight:w,reps:r};
      }
    });
  };
  const swappedFields=(newEx)=>{
    const savedUrls=loadYoutubeUrls();
    const isNowCardio=CARDIO_EXERCISES.has(newEx)||exercise.muscle==="Cardio";
    return{name:newEx,aiWeight:"",aiReps:"",youtubeUrl:savedUrls[newEx]||"",muscle:isNowCardio?"Cardio":exercise.muscle};
  };
  const swapTo=(newEx)=>{
    // Preserve superset labels, restore last logged YouTube URL
    onChange({...exercise,...swappedFields(newEx),sets:buildSetsFor(newEx,exercise.sets)});
    setSwapOpen(false);setShowAllSwaps(false);
  };
  // "Machine taken" mid-exercise: sets already done stay logged under this exercise; the new one is
  // inserted right after with the remaining set count. Nothing done yet → plain in-place swap.
  const doneSets=exercise.sets.filter(st=>hasAnyData(st,exercise.name));
  const handleSwap=(newEx)=>{
    if(!doneSets.length||!onSwapContinue){swapTo(newEx);return;}
    const remaining=exercise.sets.filter(st=>!hasAnyData(st,exercise.name));
    const src=remaining.length?remaining:[{id:"new"}];
    onSwapContinue({...exercise,sets:doneSets},{id:generateId(),...swappedFields(newEx),sets:buildSetsFor(newEx,src,true)});
    setSwapOpen(false);setShowAllSwaps(false);
  };
  const unavailableList=loadUnavailableExercises();
  const swapSuggestions=swapOpen?getSwapSuggestions(exercise.name,exercise.muscle,{
    library:getMergedLibrary(),gymType:loadProfile().gymType,unavailable:unavailableList,
    inWorkout:workoutNames.filter(n=>n!==exercise.name),history,
  }):{best:[],rest:[]};
  const ytUrl=exercise.youtubeUrl||"";
  const isValidYt=isSafeYoutubeUrl(ytUrl);
  return(
    <div className="exercise-card">
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:2,gap:8,flexWrap:"wrap"}}>
        <div style={{flex:"1 1 180px",minWidth:0}}>
          <div className="exercise-name">{exercise.name}</div>
          <div style={{display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
            <div className="exercise-meta">{exercise.muscle}{isCardio?(CARDIO_EXERCISES.has(exercise.name)?" · duration + calories":" · duration + level + calories"):""}</div>
            {isBodyweight&&<span style={{fontFamily:"IBM Plex Mono",fontSize:12,letterSpacing:1.5,color:"#0a0a0a",background:"var(--accent)",borderRadius:3,padding:"2px 6px"}}>BODYWEIGHT</span>}
            {isUnilateral&&<span style={{fontFamily:"IBM Plex Mono",fontSize:12,letterSpacing:1.5,color:"#0a0a0a",background:"var(--accent2)",borderRadius:3,padding:"2px 6px"}}>L+R</span>}
            {unavailable&&<span style={{fontFamily:"IBM Plex Mono",fontSize:12,letterSpacing:1.5,color:"#fff",background:"#555",borderRadius:3,padding:"2px 6px"}}>NOT AT MY GYM</span>}
            {flagged&&<span style={{fontFamily:"IBM Plex Mono",fontSize:12,letterSpacing:1.5,color:"#fff",background:"#cc4400",borderRadius:3,padding:"2px 6px"}}>NEEDS WORK</span>}
            {exerciseTiming&&exerciseTiming.start&&<span className="exercise-time-badge">⏱ {formatDuration(Math.max(0,Math.round(((exerciseTiming.end||Date.now())-exerciseTiming.start)/1000)))}</span>}
          </div>
        </div>
        <div style={{display:"flex",gap:6,alignItems:"center",flexShrink:1,flexWrap:"wrap",justifyContent:"flex-end"}}>
          <button onClick={onMoveUp} disabled={!canMoveUp} title="Move up" style={{background:"var(--surface2)",border:"1px solid var(--border)",borderRadius:5,cursor:canMoveUp?"pointer":"default",fontSize:13,lineHeight:1,fontWeight:700,color:canMoveUp?"var(--accent)":"var(--muted)",opacity:canMoveUp?1:0.4,padding:"12px 10px",minWidth:44,minHeight:44}}>↑</button>
          <button onClick={onMoveDown} disabled={!canMoveDown} title="Move down" style={{background:"var(--surface2)",border:"1px solid var(--border)",borderRadius:5,cursor:canMoveDown?"pointer":"default",fontSize:13,lineHeight:1,fontWeight:700,color:canMoveDown?"var(--accent)":"var(--muted)",opacity:canMoveDown?1:0.4,padding:"12px 10px",minWidth:44,minHeight:44}}>↓</button>
          <button onClick={handleUnavailable} title={unavailable?"Mark as available at my gym":"Mark as unavailable at my gym"} style={{background:"none",border:"none",cursor:"pointer",fontSize:16,opacity:unavailable?1:0.25,padding:"10px 10px",transition:"opacity 0.15s",minWidth:44,minHeight:44,display:"inline-flex",alignItems:"center",justifyContent:"center"}}>🚫</button>
          <button onClick={handleFlag} title={flagged?"Remove difficulty flag":"Flag as needs work"} style={{background:"none",border:"none",cursor:"pointer",fontSize:16,opacity:flagged?1:0.3,padding:"10px 10px",transition:"opacity 0.15s",minWidth:44,minHeight:44,display:"inline-flex",alignItems:"center",justifyContent:"center"}}>🚩</button>
          {allowSwap&&<button className="btn-swap" style={{padding:"10px 8px",minWidth:44,flexShrink:0}} title={swapOpen?"Cancel swap":"Machine taken? Swap this exercise"} aria-label={swapOpen?"Cancel swap":"Machine taken? Swap this exercise"} onClick={()=>{setSwapOpen(o=>!o);setShowAllSwaps(false);}}>{swapOpen?"✕":"⇄"}</button>}
          <button className="btn btn-danger" onClick={()=>{if(window.confirm(`Remove ${exercise.name} and its logged sets from this workout?`))onRemove();}} style={{whiteSpace:"nowrap",flexShrink:0,padding:"12px 10px",fontSize:16}} title={`Remove ${exercise.name}`}>🗑</button>
        </div>
      </div>
      {swapOpen&&(
        <div className="swap-drawer">
          <div className="swap-drawer-label">Machine taken? Best swaps</div>
          {swapSuggestions.best.length===0&&(
            <div className="swap-reason" style={{padding:"4px 2px 8px"}}>No other {exercise.muscle} exercises fit your gym type. Change it in your profile, or un-flag 🚫 exercises.</div>
          )}
          {swapSuggestions.best.map(s=>(
            <button key={s.name} className="swap-option" onClick={()=>handleSwap(s.name)}>
              <div>{s.name}</div>
              {s.reasons.length>0&&<div className="swap-reason">{s.reasons.join(" · ")}</div>}
            </button>
          ))}
          {swapSuggestions.rest.length>0&&(showAllSwaps?(
            <>
              <div className="swap-drawer-label" style={{marginTop:10}}>All {exercise.muscle} options</div>
              {swapSuggestions.rest.map(n=>(
                <button key={n} className="swap-option" onClick={()=>handleSwap(n)}>{n}</button>
              ))}
            </>
          ):(
            <button className="swap-more" onClick={()=>setShowAllSwaps(true)}>Show {swapSuggestions.rest.length} more</button>
          ))}
          {doneSets.length>0&&onSwapContinue&&(
            <div className="swap-reason" style={{marginTop:8}}>Your {doneSets.length} finished set{doneSets.length===1?"":"s"} stay{doneSets.length===1?"s":""} logged under {exercise.name}. The swap is added right after it.</div>
          )}
        </div>
      )}
      {exercise.aiWeight&&!isTimed&&(()=>{
        // Deload badge: AI target below the user's last peak = planned deload. Explain it so the
        // user doesn't think the AI made a mistake and bump the weight back up.
        const peak=getLastSessionMaxWeight(exercise.name,history);
        const aiW=Number(exercise.aiWeight);
        const isDeload=peak>0&&!isNaN(aiW)&&aiW<peak;
        return(
          <div style={{marginTop:6,marginBottom:2}}>
            <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--accent2)",letterSpacing:1,lineHeight:1.3}}>
              AI TARGET: {exercise.aiWeight}lb × {exercise.aiReps} reps · <span style={{color:"var(--muted)",letterSpacing:0.5}}>tap ✓ on a blank set to fill</span>
            </div>
            {isDeload&&<div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"#e8a13a",letterSpacing:0.5,marginTop:2,lineHeight:1.3}}>↓ DELOAD — down from last peak {peak}lb to rebuild. This is intentional.</div>}
          </div>
        );
      })()}
      {(()=>{const last=getLastLoggedDetail(exercise.name,history);const st={fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--text)",letterSpacing:0.5,marginBottom:4,lineHeight:1.5,opacity:0.85};if(!last)return(<div style={{...st,color:"var(--muted)",opacity:1,fontStyle:"italic"}}>— new exercise, no prior log</div>);if(last.type==="bw"){const parts=last.sets.map(s=>s.reps).join("  ·  ");return(<div style={st}>LAST: {parts} reps</div>);}if(last.type==="rung"){const parts=last.sets.map(s=>`R${s.rung}×${s.dur}s`).join("  ·  ");return(<div style={st}>LAST: {parts}</div>);}if(last.type==="leveltimed"){const parts=last.sets.map(s=>`Lv${s.lv}×${s.dur}s`).join("  ·  ");return(<div style={st}>LAST: {parts}</div>);}if(last.type==="levelreps"){const parts=last.sets.map(s=>`Lv${s.lv}×${s.reps}`).join("  ·  ");return(<div style={st}>LAST: {parts}</div>);}if(last.type==="timed"){const parts=last.sets.map(s=>`${s.dur}s`).join("  ·  ");return(<div style={st}>LAST: {parts}</div>);}if(last.type==="uni"){const parts=last.sets.map(s=>{const hasL=s.L!==undefined&&s.L!==""&&s.L!==null;const hasR=s.R!==undefined&&s.R!==""&&s.R!==null;const segs=[];if(hasL)segs.push(`L${s.L}lb × ${s.rL}`);if(hasR)segs.push(`R${s.R}lb × ${s.rR}`);return segs.join(" / ")||"—";}).join("  ·  ");return(<div style={st}>LAST: {parts}</div>);}if(last.type==="assist"){const parts=last.sets.map(s=>`${s.assist}lb × ${s.reps}`).join("  ·  ");return(<div style={st}>LAST ASSIST: {parts}</div>);}if(last.type==="cardio"){const parts=last.sets.map(s=>{const segs=[];if(s.dur){const d=Number(s.dur);segs.push(d>0&&d<1?`${Math.round(d*60)}s`:`${s.dur}min`);}if(s.lvl)segs.push(`lv${s.lvl}`);if(s.cal)segs.push(`${s.cal}cal`);return segs.join(" · ")||"—";}).join("  ·  ");return(<div style={st}>LAST: {parts}</div>);}const parts=last.sets.map(s=>`${s.weight}lb × ${s.reps}`).join("  ·  ");return(<div style={st}>LAST: {parts}</div>);})()}
      {isTimed&&exercise.aiReps&&(
        <div style={{marginTop:6,marginBottom:2}}>
          <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--accent2)",letterSpacing:1,lineHeight:1.3}}>
            AI TARGET: {exercise.aiReps} seconds · <span style={{color:"var(--muted)",letterSpacing:0.5}}>tap ✓ on a blank set to fill</span>
          </div>
        </div>
      )}
      {!isTimed&&exercise.aiWeight===""&&exercise.aiReps&&isBodyweight&&(
        <div style={{marginTop:6,marginBottom:2}}>
          <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--accent2)",letterSpacing:1,lineHeight:1.3}}>
            AI TARGET: {exercise.aiReps} reps bodyweight · <span style={{color:"var(--muted)",letterSpacing:0.5}}>tap ✓ on a blank set to fill</span>
          </div>
        </div>
      )}
      {isCardio&&!isTimed&&exercise.aiReps&&(()=>{
        const target=String(exercise.aiReps||"");
        const hasReps=/\brep/i.test(target);
        const hasMin=/min/i.test(target);
        const hasSec=/sec/i.test(target);
        // ✓ only fills when the AI target carries a time unit. For reps, user types the real
        // interval length — we don't guess reps→minutes mapping.
        const canFill=hasMin||hasSec;
        const hint=canFill?"tap ✓ to fill MIN":hasReps?"type MIN × optional lvl × cal to log the interval":"type the interval in MIN";
        return(
          <div style={{marginTop:6,marginBottom:2}}>
            <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--accent2)",letterSpacing:1,lineHeight:1.3}}>
              AI TARGET: {target} · <span style={{color:"var(--muted)",letterSpacing:0.5}}>{hint}</span>
            </div>
          </div>
        );
      })()}
      <div style={{display:"flex",flexDirection:"column",gap:6,marginBottom:10,marginTop:6}}>
        {exercise.sets.map((set,i)=>(
          <div key={set.id}>
            <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginBottom:3,letterSpacing:1}}>{isCardio?`INTERVAL ${i+1}`:`SET ${i+1}`}{set._pending&&<span style={{color:"var(--accent2)",marginLeft:8,fontSize:12,fontStyle:"italic"}}>· copied — type or tap ✓ to confirm</span>}</div>
            <SetRow set={set} isCardio={isCardio} isBodyweight={isBodyweight} isUnilateral={isUnilateral} isAssisted={isAssisted} isRung={isRung} isLevel={isLevel} isTimed={isTimed} floor={weightFloor} noResistance={CARDIO_EXERCISES.has(exercise.name)} aiWeight={exercise.aiWeight||""} aiReps={exercise.aiReps||""} onChange={u=>updateSet(set.id,u)} onRemove={()=>removeSet(set.id)} onConfirm={()=>confirmSet(set.id)}/>
          </div>
        ))}
      </div>
      <button className="btn-add-set" onClick={addSet}>{isCardio?"+ ADD INTERVAL":"+ ADD SET"}</button>
      <div style={{marginTop:10}}>
        <input style={{width:"100%",background:"var(--surface2)",border:"1px solid var(--border)",color:"var(--muted)",padding:"12px 10px",fontFamily:"IBM Plex Mono",fontSize:12,borderRadius:4,outline:"none",minHeight:44}}
          placeholder="📺 Paste YouTube link for reference..."
          value={ytUrl} onChange={e=>{const u=e.target.value;onChange({...exercise,youtubeUrl:u});saveYoutubeUrl(exercise.name,u);}}/>
        {isValidYt&&<a href={ytUrl} target="_blank" rel="noopener noreferrer" style={{display:"block",marginTop:4,fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--accent)",letterSpacing:1,textDecoration:"none"}}>▶ OPEN VIDEO</a>}
      </div>
    </div>
  );
}

function HistoryItem({entry,onDelete}){
  const [open,setOpen]=useState(false);
  const [confirming,setConfirming]=useState(false);
  // Exclude Cardio and Finisher from the muscle tags so the chip count matches the stats box
  // ("2 MUSCLES"), which also excludes them. Decision: cardio is NOT counted as a muscle group
  // anywhere in the app — a conscious call per the Oct 24 audit's #6 "confirm intent" item.
  const muscles=[...new Set(entry.exercises.map(e=>e.muscle).filter(m=>m&&m!=="Cardio"&&m!=="Finisher"))];
  return(
    <div className="history-entry">
      <div className="history-header" onClick={()=>!confirming&&setOpen(!open)}>
        <div>
          <div className="history-date">{entry.date}</div>
          <div className="history-tags">
            {muscles.map(m=><span key={m} className="tag">{m}</span>)}
            <span className="tag">{entry.exercises.length} {entry.exercises.length===1?"exercise":"exercises"}</span>
            {entry.durationSec>0&&<span className="tag" style={{color:"var(--accent)"}}>⏱ {formatDuration(entry.durationSec)}</span>}
          </div>
        </div>
        <div style={{display:"flex",alignItems:"center",gap:8}} onClick={e=>e.stopPropagation()}>
          {confirming
            ?<>
              <span style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",letterSpacing:1}}>DELETE?</span>
              <button className="btn btn-ghost" style={{padding:"4px 10px",fontSize:12,color:"#ff4444"}} onClick={()=>onDelete(entry.id)}>YES</button>
              <button className="btn btn-ghost" style={{padding:"4px 10px",fontSize:12}} onClick={()=>setConfirming(false)}>NO</button>
            </>
            :<button className="btn btn-ghost" style={{padding:"4px 8px",fontSize:12,color:"var(--muted)",opacity:0.5}} onClick={()=>setConfirming(true)}>✕</button>
          }
          <button onClick={e=>{e.stopPropagation();setOpen(!open);}} className={`chevron chevron-btn ${open?"open":""}`} aria-label={open?"Collapse session":"Expand session"} title={open?"Collapse":"Expand"}>▼</button>
        </div>
      </div>
      {open&&(
        <div className="history-body">
          {entry.note&&<div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginBottom:12,fontStyle:"italic"}}>"{entry.note}"</div>}
          {entry.exercises.map(ex=>(
            <div key={ex.id} className="hist-exercise">
              <div style={{display:"flex",alignItems:"center",gap:8}}>
                <div className="hist-name">{ex.name}</div>
                {isSafeYoutubeUrl(ex.youtubeUrl)&&(
                  <a href={ex.youtubeUrl} target="_blank" rel="noopener noreferrer" style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--accent2)",textDecoration:"none",flexShrink:0}}>▶ VIDEO</a>
                )}
              </div>
              <div className="hist-sets">
                {(()=>{
                  const sets=ex.sets||[];
                  // Determine shape in the same priority order used by LOG/SetRow
                  const isCardio=ex.muscle==="Cardio";
                  const isUni=isUnilateralExercise(ex.name);
                  const isRung=RUNG_EXERCISES.has(ex.name);
                  const isLevel=LEVEL_EXERCISES.has(ex.name);
                  const isTimed=TIMED_EXERCISES.has(ex.name)&&!isRung&&!isLevel;
                  const isBW=BODYWEIGHT_EXERCISES.has(ex.name);
                  const isAssist=ASSISTED_EXERCISES.has(ex.name);
                  const chips=[];
                  if(isCardio){
                    sets.filter(s=>s.duration||s.resistance||s.calories).forEach(s=>{
                      const parts=[];
                      if(s.duration){const d=Number(s.duration);parts.push(d>0&&d<1?`${Math.round(d*60)}s`:`${s.duration}min`);}
                      if(s.resistance)parts.push(`lv${s.resistance}`);
                      if(s.calories)parts.push(`${s.calories}cal`);
                      chips.push(<span key={s.id} className="hist-set-chip">{parts.join(" · ")||"–"}</span>);
                    });
                  } else if(isUni){
                    sets.filter(s=>s.weightL||s.weightR||s.repsL||s.repsR).forEach(s=>{
                      // Show only sides that have data. If strip-empty-side ran at save, one half may be absent.
                      const hasL=s.weightL||s.repsL;
                      const hasR=s.weightR||s.repsR;
                      const parts=[];
                      if(hasL)parts.push(`L:${s.weightL||"–"}lb×${s.repsL||"–"}`);
                      if(hasR)parts.push(`R:${s.weightR||"–"}lb×${s.repsR||"–"}`);
                      chips.push(<span key={s.id} className="hist-set-chip">{parts.join(" ")||"–"}</span>);
                    });
                  } else if(isRung){
                    sets.filter(s=>(s.rung!==undefined&&s.rung!=="")||s.duration).forEach(s=>{
                      chips.push(<span key={s.id} className="hist-set-chip">R{s.rung||"–"} · {s.duration?`${s.duration}s`:"–"}</span>);
                    });
                  } else if(isLevel){
                    sets.filter(s=>(s.level!==undefined&&s.level!=="")||s.duration||s.reps).forEach(s=>{
                      const metric=s.duration?`${s.duration}s`:s.reps?`${s.reps} reps`:"–";
                      chips.push(<span key={s.id} className="hist-set-chip">Lv{s.level||"–"} · {metric}</span>);
                    });
                  } else if(isTimed){
                    sets.filter(s=>s.duration).forEach(s=>{
                      chips.push(<span key={s.id} className="hist-set-chip">{s.duration}s</span>);
                    });
                  } else if(isAssist){
                    sets.filter(s=>s.assist!==undefined||s.reps).forEach(s=>{
                      chips.push(<span key={s.id} className="hist-set-chip">assist {s.assist||"–"}lb × {s.reps||"–"}</span>);
                    });
                  } else if(isBW){
                    sets.filter(s=>s.reps).forEach(s=>{
                      chips.push(<span key={s.id} className="hist-set-chip">BW × {s.reps}</span>);
                    });
                  } else {
                    sets.filter(s=>s.weight||s.reps).forEach(s=>{
                      chips.push(<span key={s.id} className="hist-set-chip">{s.weight?`${s.weight}lb`:"–"} × {s.reps||"–"}</span>);
                    });
                  }
                  return chips.length?chips:<span style={{color:"var(--muted)"}}>No data logged</span>;
                })()}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ProgressChart({data,valueKey,color,label,unit="",maxPoints=20}){
  data=data.slice(-maxPoints);
  if(!data.length)return null;
  const vals=data.map(d=>d[valueKey]);
  const max=Math.max(...vals),min=Math.min(...vals),range=max-min||1;
  const W=320,H=120,P={top:10,right:10,bottom:24,left:44};
  const cW=W-P.left-P.right,cH=H-P.top-P.bottom;
  const pts=data.map((d,i)=>({x:P.left+(i/Math.max(data.length-1,1))*cW,y:P.top+(1-(d[valueKey]-min)/range)*cH}));
  const polyline=pts.map(p=>`${p.x},${p.y}`).join(" ");
  const area=`M${pts[0].x},${P.top+cH} `+pts.map(p=>`L${p.x},${p.y}`).join(" ")+` L${pts[pts.length-1].x},${P.top+cH} Z`;
  const yTicks=[min,(min+max)/2,max].map(v=>({y:P.top+(1-(v-min)/range)*cH,label:Math.round(v)+unit}));
  const xIdxs=[0,Math.floor((data.length-1)/2),data.length-1].filter((v,i,a)=>a.indexOf(v)===i&&v<data.length);
  return(
    <div className="chart-wrap">
      <div className="chart-title">{label}</div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{width:"100%",overflow:"visible"}}>
        {yTicks.map((t,i)=>(<g key={i}><line x1={P.left} x2={P.left+cW} y1={t.y} y2={t.y} stroke="var(--border)" strokeWidth="1"/><text x={P.left-4} y={t.y+4} textAnchor="end" fill="var(--muted)" fontSize="8" fontFamily="IBM Plex Mono,monospace">{t.label}</text></g>))}
        {xIdxs.map(i=>(<text key={i} x={pts[i].x} y={H-4} textAnchor="middle" fill="var(--muted)" fontSize="8" fontFamily="IBM Plex Mono,monospace">{data[i].shortDate}</text>))}
        <path d={area} fill={color} opacity="0.08"/>
        <polyline points={polyline} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round"/>
        {pts.map((p,i)=><circle key={i} cx={p.x} cy={p.y} r="3.5" fill={color} stroke="var(--bg)" strokeWidth="1.5"/>)}
      </svg>
    </div>
  );
}


function OverallGains({history}){
  // Session volume over time
  const sessionData=[...history].reverse().map(w=>{
    const bw=loadBodyweight();
      const vol=w.exercises.reduce((sum,ex)=>{
      if(ex.muscle==="Cardio")return sum;
      const setVol=ex.sets.reduce((s,set)=>{
        if(set.assist!==undefined){const actual=bw>0?Math.max(0,bw-Number(set.assist||0)):0;return s+actual*Number(set.reps||0);}
        if(set.weightL||set.weightR)return s+(Number(set.weightL||0)+Number(set.weightR||0))*(Number(set.repsL||set.repsR||0));
        return s+Number(set.weight||0)*Number(set.reps||0);
      },0);
      return sum+setVol;
    },0);
    const shortDate=new Date(w.dateKey).toLocaleDateString("en-US",{month:"numeric",day:"numeric"});
    return{shortDate,volume:Math.round(vol)};
  }).filter(d=>d.volume>0);

  // Muscle group frequency
  const muscleCount={};
  history.forEach(w=>{
    const musclesThisSession=new Set(w.exercises.map(ex=>ex.muscle).filter(m=>m&&m!=="Cardio"&&m!=="Finisher"));
    musclesThisSession.forEach(m=>{muscleCount[m]=(muscleCount[m]||0)+1;});
  });
  const muscles=Object.entries(muscleCount).sort((a,b)=>b[1]-a[1]);
  const maxCount=muscles[0]?.[1]||1;
  const muscleColors={"Chest":"#7fff7f","Back":"#7fbfff","Shoulders":"#ffbf7f","Biceps":"#ff7fbf","Triceps":"#bf7fff","Legs":"#7fffff","Core":"#ffff7f","Forearms":"#ff9f7f","Stretching":"#dfb0ff","Combo":"#ff7f7f"};

  if(!sessionData.length&&!muscles.length)return null;

  return(
    <div className="section" style={{marginBottom:0}}>
      <div className="section-label">Overall Progress</div>

      {sessionData.length>=2&&(
        <div style={{marginBottom:20}}>
          <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",letterSpacing:2,textTransform:"uppercase",marginBottom:8}}>Total Volume Per Session</div>
          <ProgressChart data={sessionData} valueKey="volume" color="var(--accent)" label="Total Volume (all exercises)" unit=""/>
        </div>
      )}

      {muscles.length>0&&(
        <div style={{marginBottom:8}}>
          <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",letterSpacing:2,textTransform:"uppercase",marginBottom:12}}>Muscle Group Frequency</div>
          {muscles.map(([muscle,count])=>(
            <div key={muscle} style={{marginBottom:8}}>
              <div style={{display:"flex",justifyContent:"space-between",marginBottom:3}}>
                <span style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--text)"}}>{muscle}</span>
                <span style={{fontFamily:"Bebas Neue",fontSize:12,color:"var(--muted)",letterSpacing:1}}>{count} {count===1?"session":"sessions"}</span>
              </div>
              <div style={{height:6,background:"var(--surface2)",borderRadius:3,overflow:"hidden"}}>
                <div style={{height:"100%",width:`${Math.round((count/maxCount)*100)}%`,background:muscleColors[muscle]||"var(--accent)",borderRadius:3,transition:"width 0.4s ease"}}/>
              </div>
            </div>
          ))}
        </div>
      )}

      <div style={{height:1,background:"var(--border)",margin:"20px 0"}}/>
    </div>
  );
}

function ProgressTab({history}){
  const exerciseSet=new Set();
  history.forEach(w=>w.exercises.forEach(e=>{if(e.muscle!=="Cardio")exerciseSet.add(e.name);}));
  const allExercises=[...exerciseSet].sort();
  const [selected,setSelected]=useState(allExercises[0]||"");
  useEffect(()=>{if(allExercises.length&&!allExercises.includes(selected))setSelected(allExercises[0]);},[history]);
  if(!allExercises.length)return(<div><OverallGains history={history}/><div className="section"><div className="empty-state"><span style={{fontSize:36,display:"block",marginBottom:12,opacity:0.3}}>📈</span>Log some workouts first<br/>and your progress will appear here.</div></div></div>);
  const isUni=isUnilateralExercise(selected);
  const isAssistEx=ASSISTED_EXERCISES.has(selected);
  const isBodyweightEx=BODYWEIGHT_EXERCISES.has(selected);
  const isRungEx=RUNG_EXERCISES.has(selected);
  const isLevelEx=LEVEL_EXERCISES.has(selected);
  const isTimedEx=TIMED_EXERCISES.has(selected)&&!isRungEx&&!isLevelEx;
  const nonWeight=isBodyweightEx||isRungEx||isLevelEx||isTimedEx;
  const bwGains=loadBodyweight();
  const dataPoints=[];
  [...history].reverse().forEach(w=>{
    const ex=w.exercises.find(e=>e.name===selected);
    if(!ex)return;
    if(isBodyweightEx){
      const valid=ex.sets.filter(s=>s.reps&&!s.weight&&!s.weightL);
      if(!valid.length)return;
      const maxReps=Math.max(...valid.map(s=>Number(s.reps||0)));
      const totalReps=valid.reduce((s,x)=>s+Number(x.reps||0),0);
      const shortDate=new Date(w.dateKey).toLocaleDateString("en-US",{month:"numeric",day:"numeric"});
      // reuse chart shape: maxWeight=peak reps, volume=total reps, unitLabel via nonWeight flag
      dataPoints.push({date:w.date,shortDate,volume:totalReps,maxWeight:maxReps,totalReps,sets:valid.length});
    }else if(isRungEx){
      const valid=ex.sets.filter(s=>s.rung!==undefined&&s.rung!==""&&s.duration);
      if(!valid.length)return;
      const minRung=Math.min(...valid.map(s=>Number(s.rung||99)));
      const maxSecs=Math.max(...valid.map(s=>Number(s.duration||0)));
      const totalSecs=valid.reduce((s,x)=>s+Number(x.duration||0),0);
      const shortDate=new Date(w.dateKey).toLocaleDateString("en-US",{month:"numeric",day:"numeric"});
      // lower rung = harder progress; chart the maxSecs and note minRung
      dataPoints.push({date:w.date,shortDate,volume:totalSecs,maxWeight:maxSecs,totalReps:minRung,sets:valid.length,rungMin:minRung});
    }else if(isLevelEx){
      const valid=ex.sets.filter(s=>s.level!==undefined&&s.level!==""&&(s.duration||s.reps));
      if(!valid.length)return;
      const maxLevel=Math.max(...valid.map(s=>Number(s.level||0)));
      const useReps=valid.some(s=>s.reps)&&!valid.some(s=>s.duration);
      const totalMetric=valid.reduce((s,x)=>s+Number((useReps?x.reps:x.duration)||0),0);
      const peak=Math.max(...valid.map(s=>Number((useReps?s.reps:s.duration)||0)));
      const shortDate=new Date(w.dateKey).toLocaleDateString("en-US",{month:"numeric",day:"numeric"});
      dataPoints.push({date:w.date,shortDate,volume:totalMetric,maxWeight:maxLevel,totalReps:peak,sets:valid.length,levelMetric:useReps?"reps":"sec"});
    }else if(isTimedEx){
      const valid=ex.sets.filter(s=>s.duration&&s.rung===undefined&&s.level===undefined);
      if(!valid.length)return;
      const maxSecs=Math.max(...valid.map(s=>Number(s.duration||0)));
      const totalSecs=valid.reduce((s,x)=>s+Number(x.duration||0),0);
      const shortDate=new Date(w.dateKey).toLocaleDateString("en-US",{month:"numeric",day:"numeric"});
      dataPoints.push({date:w.date,shortDate,volume:totalSecs,maxWeight:maxSecs,totalReps:valid.length,sets:valid.length});
    }else if(isAssistEx){
      const valid=ex.sets.filter(s=>s.assist!==undefined&&s.reps);
      if(!valid.length)return;
      const actualLoads=valid.map(s=>bwGains>0?Math.max(0,bwGains-Number(s.assist||0)):0);
      const maxWeight=Math.max(...actualLoads);
      const volume=actualLoads.reduce((sum,load,i)=>sum+load*Number(valid[i].reps||0),0);
      const totalReps=valid.reduce((s,x)=>s+Number(x.reps||0),0);
      const shortDate=new Date(w.dateKey).toLocaleDateString("en-US",{month:"numeric",day:"numeric"});
      dataPoints.push({date:w.date,shortDate,volume,maxWeight,totalReps,sets:valid.length});
    }else if(isUni){
      const valid=ex.sets.filter(s=>s.weightL||s.weightR);
      if(!valid.length)return;
      const maxWeightL=Math.max(0,...valid.map(s=>Number(s.weightL||0)));
      const maxWeightR=Math.max(0,...valid.map(s=>Number(s.weightR||0)));
      const maxWeight=Math.max(maxWeightL,maxWeightR);
      const volume=valid.reduce((sum,s)=>sum+(Number(s.weightL||0)*Number(s.repsL||0))+(Number(s.weightR||0)*Number(s.repsR||0)),0);
      const totalReps=valid.reduce((sum,s)=>sum+Number(s.repsL||0)+Number(s.repsR||0),0);
      const shortDate=new Date(w.dateKey).toLocaleDateString("en-US",{month:"numeric",day:"numeric"});
      dataPoints.push({date:w.date,shortDate,volume,maxWeight,maxWeightL,maxWeightR,totalReps,sets:valid.length});
    }else{
      const valid=ex.sets.filter(s=>s.weight&&s.reps);
      if(!valid.length)return;
      const volume=valid.reduce((s,x)=>s+Number(x.weight)*Number(x.reps),0);
      const maxWeight=Math.max(...valid.map(s=>Number(s.weight)));
      const totalReps=valid.reduce((s,x)=>s+Number(x.reps),0);
      const shortDate=new Date(w.dateKey).toLocaleDateString("en-US",{month:"numeric",day:"numeric"});
      dataPoints.push({date:w.date,shortDate,volume,maxWeight,totalReps,sets:valid.length});
    }
  });
  const hasData=dataPoints.length>0;
  const latest=dataPoints[dataPoints.length-1];
  const previous=dataPoints[dataPoints.length-2];
  const weightDelta=latest&&previous?latest.maxWeight-previous.maxWeight:null;
  const bestWeight=hasData?Math.max(...dataPoints.map(d=>d.maxWeight)):0;
  return(
    <div>
      <OverallGains history={history}/>
      <div className="section">
      <div className="section-label">Exercise Progress</div>
      <div style={{marginBottom:20}}><select className="input" value={selected} onChange={e=>setSelected(e.target.value)}>{allExercises.map(ex=><option key={ex}>{ex}</option>)}</select></div>
      {!hasData&&<div style={{textAlign:"center",padding:"40px 20px",color:"var(--muted)",fontFamily:"IBM Plex Mono",fontSize:12}}>{nonWeight?"No logged sets for this exercise yet.":"No logged sets with weight for this exercise yet."}</div>}
      {hasData&&(
        <>
          {isUni&&latest?.maxWeightL!==undefined&&(
            <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:6,padding:"10px 14px",marginBottom:12}}>
              <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",letterSpacing:2,textTransform:"uppercase",marginBottom:8}}>Latest — Left vs Right</div>
              <div style={{display:"flex",gap:16,alignItems:"center"}}>
                <div><div style={{fontFamily:"Bebas Neue",fontSize:26,color:"var(--accent)"}}>{latest.maxWeightL}lb</div><div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)"}}>LEFT</div></div>
                <div style={{fontFamily:"IBM Plex Mono",fontSize:18,color:"var(--border)"}}>/</div>
                <div><div style={{fontFamily:"Bebas Neue",fontSize:26,color:"var(--muted)"}}>{latest.maxWeightR}lb</div><div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)"}}>RIGHT</div></div>
                {latest.maxWeightL&&latest.maxWeightR&&(
                  <div style={{marginLeft:"auto",textAlign:"right"}}>
                    <div style={{fontFamily:"Bebas Neue",fontSize:18,color:latest.maxWeightL>=latest.maxWeightR?"var(--accent)":"var(--accent2)"}}>
                      {latest.maxWeightL>=latest.maxWeightR?"BALANCED":`${latest.maxWeightR-latest.maxWeightL}lb GAP`}
                    </div>
                    <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)"}}>L vs R</div>
                  </div>
                )}
              </div>
            </div>
          )}
          {(()=>{const unit=isBodyweightEx?"reps":isTimedEx||isRungEx?"s":isLevelEx?"":"lb";
            const bestLabel=isBodyweightEx?"Best Reps":isRungEx||isTimedEx?"Best Hold":isLevelEx?"Best Level":"Best Weight";
            const bestVal=isLevelEx?`Lv${bestWeight}`:bestWeight;
            const deltaLabel=isBodyweightEx?"reps":isRungEx||isTimedEx?"s":isLevelEx?"lv":"lb";
            return(
          <div className="prog-stats">
            <div className="prog-stat"><div className="prog-stat-val">{bestVal}<span style={{fontSize:12}}>{unit}</span></div><div className="prog-stat-lbl">{bestLabel}</div></div>
            <div className="prog-stat"><div className="prog-stat-val">{dataPoints.length}</div><div className="prog-stat-lbl">Sessions</div></div>
            <div className="prog-stat">
              <div className="prog-stat-val" style={{color:weightDelta===null?"var(--accent)":weightDelta>0?"var(--accent)":weightDelta<0?"var(--danger)":"var(--muted)",fontSize:18,paddingTop:4}}>
                {weightDelta===null?"–":weightDelta>0?`+${weightDelta}`:weightDelta===0?"=":weightDelta}<span style={{fontSize:12}}>{deltaLabel}</span>
              </div>
              <div className="prog-stat-lbl">vs Last</div>
            </div>
          </div>);
          })()}
          {(()=>{const unit=isBodyweightEx?"reps":isTimedEx||isRungEx?"sec":isLevelEx?"level":"lb";
            const peakLabel=isBodyweightEx?"Peak Reps Per Session":isRungEx?"Peak Hold Per Session (sec)":isLevelEx?"Peak Level Per Session":isTimedEx?"Peak Hold Per Session (sec)":"Peak Weight Per Session (lb)";
            const volLabel=isBodyweightEx?"Total Reps Per Session":isRungEx||isTimedEx?"Total Seconds Per Session":isLevelEx?"Total Session Metric":"Total Volume Per Session (lb x reps)";
            return(<>
              {dataPoints.length>=2&&<ProgressChart data={dataPoints} valueKey="maxWeight" color="var(--accent)" label={peakLabel} unit={unit}/>}
              {dataPoints.length>=2&&<ProgressChart data={dataPoints} valueKey="volume" color="var(--accent2)" label={volLabel}/>}
            </>);
          })()}
          {dataPoints.length===1&&<div className="prog-note">Log this exercise again to see your trend.</div>}
          <div className="section-label" style={{marginTop:8}}>Session History</div>
          {[...dataPoints].reverse().map((d,i)=>{
            const unit=isBodyweightEx?"reps":isTimedEx||isRungEx?"s":isLevelEx?`Lv`:"lb";
            const primary=isLevelEx?`Lv${d.maxWeight}`:`${d.maxWeight}${unit}`;
            const subtitle=isBodyweightEx?`${d.sets} sets · ${d.totalReps} total reps`:isRungEx?`${d.sets} sets · min rung ${d.rungMin}`:isLevelEx?`${d.sets} sets · peak ${d.totalReps} ${d.levelMetric}`:isTimedEx?`${d.sets} sets · ${Math.round(d.volume)}s total`:`${d.sets} sets · ${d.totalReps} total reps`;
            const volTag=isBodyweightEx?`${Math.round(d.volume)} reps`:isRungEx||isTimedEx?`${Math.round(d.volume)}s`:isLevelEx?`${Math.round(d.volume)}`:`vol ${Math.round(d.volume).toLocaleString()}`;
            return(
            <div key={i} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"10px 0",borderBottom:"1px solid var(--border)"}}>
              <div>
                <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--text)"}}>{d.shortDate}</div>
                <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginTop:2}}>{subtitle}</div>
              </div>
              <div style={{textAlign:"right"}}>
                <div style={{fontFamily:"Bebas Neue",fontSize:18,color:"var(--accent)",letterSpacing:1}}>{primary}</div>
                <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)"}}>{volTag}</div>
              </div>
            </div>
            );
          })}
        </>
      )}
    </div>
    </div>
  );
}

const ALL_CARDIO_EQUIPMENT=["Treadmill","Bike","Recumbent Bike","Elliptical","Stair Climber","Rowing Machine","Ski Erg","Jump Rope"];

function CardioEquipmentModal({selected,onSave,onClose,gymType}){
  const [choices,setChoices]=useState(selected);
  const toggle=(eq)=>setChoices(prev=>prev.includes(eq)?prev.filter(e=>e!==eq):[...prev,eq]);
  // Equipment that typically doesn't live at a home or hotel gym. We still render all options, but
  // sort the likely-not-available ones to the bottom with a muted "unlikely at your gym" hint.
  // Hotel keeps Treadmill and Elliptical as normal (very common at hotel gyms); home excludes everything.
  const UNLIKELY_AT_HOME=new Set(["Treadmill","Bike","Recumbent Bike","Elliptical","Arc Trainer","Stair Climber","Rowing Machine","Ski Erg"]);
  const UNLIKELY_AT_HOTEL=new Set(["Arc Trainer","Stair Climber","Rowing Machine","Ski Erg","Recumbent Bike"]);
  const unlikely=gymType==="home"?UNLIKELY_AT_HOME:gymType==="hotel-basic"?UNLIKELY_AT_HOTEL:new Set();
  const sorted=[...ALL_CARDIO_EQUIPMENT].sort((a,b)=>{const ua=unlikely.has(a)?1:0;const ub=unlikely.has(b)?1:0;return ua-ub;});
  return(
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.85)",zIndex:1000,display:"flex",alignItems:"center",justifyContent:"center",padding:24}}>
      <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:12,padding:24,width:"100%",maxWidth:360}}>
        <div style={{fontFamily:"Bebas Neue",fontSize:20,letterSpacing:3,color:"var(--accent)",marginBottom:4}}>CARDIO EQUIPMENT</div>
        <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",letterSpacing:1,marginBottom:20}}>SELECT WHAT YOUR GYM HAS — USED FOR ACTIVE REST BURSTS</div>
        {sorted.map(eq=>{const isUnlikely=unlikely.has(eq);return(
          <div key={eq} onClick={()=>toggle(eq)} style={{display:"flex",alignItems:"center",gap:12,padding:"10px 0",borderBottom:"1px solid var(--border)",cursor:"pointer",opacity:isUnlikely?0.55:1}}>
            <div style={{width:18,height:18,borderRadius:4,border:"2px solid",borderColor:choices.includes(eq)?"var(--accent)":"var(--muted)",background:choices.includes(eq)?"var(--accent)":"transparent",flexShrink:0,display:"flex",alignItems:"center",justifyContent:"center"}}>
              {choices.includes(eq)&&<span style={{color:"#000",fontSize:12,fontWeight:"bold"}}>✓</span>}
            </div>
            <span style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--text)"}}>{eq}</span>
            {isUnlikely&&<span style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",letterSpacing:1,marginLeft:"auto"}}>UNLIKELY</span>}
          </div>);})}
        <button className="btn btn-accent" style={{width:"100%",marginTop:20,padding:12}} onClick={()=>{saveCardioEquipment(choices);onSave(choices);onClose();}}>SAVE</button>
        <button className="btn btn-ghost" style={{width:"100%",marginTop:8,padding:10,fontSize:12}} onClick={onClose}>CANCEL</button>
      </div>
    </div>
  );
}

const PLAYLIST_TAGS=["Heavy","Cardio","Morning","Evening","Hype","Chill","Focus","Level 2"];

function PlaylistModal({playlists,activePlaylist,onSave,onClose}){
  const [list,setList]=React.useState(playlists);
  const [active,setActive]=React.useState(activePlaylist);
  const [adding,setAdding]=React.useState(false);
  const [newName,setNewName]=React.useState("");
  const [newUrl,setNewUrl]=React.useState("");
  const [newTags,setNewTags]=React.useState([]);
  const [editIdx,setEditIdx]=React.useState(null);

  const saveNew=()=>{
    if(!newName.trim()||!newUrl.trim())return;
    const entry={id:Math.random().toString(36).slice(2),name:newName.trim(),url:newUrl.trim(),tags:newTags};
    const updated=editIdx!==null?list.map((p,i)=>i===editIdx?entry:p):[...list,entry];
    setList(updated);setAdding(false);setNewName("");setNewUrl("");setNewTags([]);setEditIdx(null);
  };
  const startEdit=(p,i)=>{setNewName(p.name);setNewUrl(p.url);setNewTags(p.tags||[]);setEditIdx(i);setAdding(true);};
  const remove=(i)=>{
    const updated=list.filter((_,idx)=>idx!==i);
    setList(updated);
    if(active?.id===list[i].id)setActive(null);
  };
  const launch=(p)=>{window.open(p.url,"_blank");};
  const setAsActive=(p)=>{setActive(p);};

  return(
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.9)",zIndex:1000,display:"flex",alignItems:"flex-start",justifyContent:"center",padding:"calc(16px + var(--sat)) 16px calc(16px + var(--sab))",overflowY:"auto"}}>
      <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:12,padding:20,width:"100%",maxWidth:400,marginTop:8}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",marginBottom:16}}>
          <div style={{fontFamily:"Bebas Neue",fontSize:22,letterSpacing:2,color:"var(--accent)"}}>PLAYLISTS</div>
          <button className="btn btn-ghost" style={{fontSize:12,letterSpacing:1}} onClick={()=>setAdding(a=>!a)}>{adding?"CANCEL":"+ ADD"}</button>
        </div>

        {adding&&(
          <div style={{background:"var(--surface2)",border:"1px solid var(--border)",borderRadius:8,padding:12,marginBottom:14}}>
            <input className="input" placeholder="Name (e.g. Morning Hype)" value={newName} onChange={e=>setNewName(e.target.value)} style={{marginBottom:8,width:"100%"}}/>
            <input className="input" placeholder="Spotify or YouTube URL" value={newUrl} onChange={e=>setNewUrl(e.target.value)} style={{marginBottom:10,width:"100%"}}/>
            <div style={{display:"flex",flexWrap:"wrap",gap:6,marginBottom:10}}>
              {PLAYLIST_TAGS.map(tag=>(
                <button key={tag} onClick={()=>setNewTags(t=>t.includes(tag)?t.filter(x=>x!==tag):[...t,tag])}
                  style={{fontFamily:"IBM Plex Mono",fontSize:12,letterSpacing:1,padding:"3px 8px",borderRadius:4,cursor:"pointer",
                    background:newTags.includes(tag)?"var(--accent)":"var(--surface)",
                    color:newTags.includes(tag)?"#0a0a0a":"var(--muted)",
                    border:"1px solid",borderColor:newTags.includes(tag)?"var(--accent)":"var(--border)"}}>
                  {tag}
                </button>
              ))}
            </div>
            <button className="btn btn-accent" style={{width:"100%",padding:10,fontSize:12,letterSpacing:2}} onClick={saveNew}>
              {editIdx!==null?"SAVE CHANGES":"ADD PLAYLIST"}
            </button>
          </div>
        )}

        {list.length===0&&!adding&&(
          <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",textAlign:"center",padding:"24px 0"}}>No playlists yet — tap + ADD to get started</div>
        )}

        {list.map((p,i)=>(
          <div key={p.id} style={{background:active?.id===p.id?"rgba(188,255,0,0.06)":"var(--surface2)",border:"1px solid",borderColor:active?.id===p.id?"var(--accent)":"var(--border)",borderRadius:8,padding:12,marginBottom:8}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:6}}>
              <div>
                <div style={{fontFamily:"Bebas Neue",fontSize:16,letterSpacing:1,color:"var(--text)"}}>{p.name}</div>
                <div style={{display:"flex",flexWrap:"wrap",gap:4,marginTop:3}}>
                  {(p.tags||[]).map(tag=>(
                    <span key={tag} style={{fontFamily:"IBM Plex Mono",fontSize:12,letterSpacing:1,color:"var(--muted)",background:"var(--surface)",border:"1px solid var(--border)",borderRadius:3,padding:"1px 5px"}}>{tag}</span>
                  ))}
                </div>
              </div>
              <div style={{display:"flex",gap:6,flexShrink:0}}>
                <button className="btn btn-ghost" style={{padding:"4px 8px",fontSize:12}} onClick={()=>startEdit(p,i)}>✏</button>
                <button className="btn btn-ghost" style={{padding:"4px 8px",fontSize:12,color:"#ff4444"}} onClick={()=>remove(i)}>✕</button>
              </div>
            </div>
            <div style={{display:"flex",gap:6}}>
              <button className="btn btn-accent" style={{flex:1,padding:"8px",fontSize:12,letterSpacing:2}} onClick={()=>launch(p)}>▶ PLAY</button>
              <button onClick={()=>setAsActive(p)} style={{flex:1,padding:"8px",fontSize:12,letterSpacing:1,fontFamily:"IBM Plex Mono",cursor:"pointer",borderRadius:6,border:"1px solid",borderColor:active?.id===p.id?"var(--accent)":"var(--border)",background:active?.id===p.id?"var(--accent)":"none",color:active?.id===p.id?"#0a0a0a":"var(--muted)"}}>
                {active?.id===p.id?"★ ACTIVE":"☆ SET ACTIVE"}
              </button>
            </div>
          </div>
        ))}

        <div style={{display:"flex",gap:8,marginTop:14}}>
          {active&&<button className="btn btn-accent" style={{flex:1,padding:12,fontSize:12,letterSpacing:2}} onClick={()=>window.open(active.url,"_blank")}>▶ PLAY ACTIVE</button>}
          <button className="btn btn-ghost" style={{flex:1,padding:12,fontSize:12,letterSpacing:2}} onClick={()=>{onSave(list,active);onClose();}}>SAVE & CLOSE</button>
        </div>
      </div>
    </div>
  );
}

function DataModal({onClose,onImportDone}){
  const fileRef=React.useRef();
  const [status,setStatus]=React.useState(null);
  return(
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.85)",zIndex:1000,display:"flex",alignItems:"center",justifyContent:"center",padding:24}}>
      <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:12,padding:24,width:"100%",maxWidth:340}}>
        <div style={{fontFamily:"Bebas Neue",fontSize:22,letterSpacing:2,color:"var(--accent)",marginBottom:4}}>BACKUP & RESTORE</div>
        <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",letterSpacing:1,marginBottom:20}}>Export all your data or restore from a backup file.</div>
        <button className="btn btn-accent" style={{width:"100%",padding:12,marginBottom:10,fontSize:12,letterSpacing:2}} onClick={()=>{exportData().then(ok=>{if(ok)setStatus("exported");}).catch(e=>alert("Backup failed: "+(e&&e.message||e)));}}>
          ↓ EXPORT BACKUP
        </button>
        <button className="btn btn-ghost" style={{width:"100%",padding:12,marginBottom:10,fontSize:12,letterSpacing:2}} onClick={()=>fileRef.current.click()}>
          ↑ IMPORT BACKUP
        </button>
        {/* Native: accept any file. Backups saved through Drive/Files can come back typed as
            application/octet-stream and would be greyed out under a .json filter; the import
            itself validates the JSON. */}
        <input ref={fileRef} type="file" accept={isNativeApp()?"*/*":".json"} style={{display:"none"}} onChange={e=>{
          const file=e.target.files?.[0];
          if(!file)return;
          importData(file,(ok,err)=>{
            setStatus(ok?"imported":err||"error");
            if(ok)onImportDone();
          });
          e.target.value="";
        }}/>
        {status==="exported"&&<div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--accent)",textAlign:"center",marginBottom:8}}>✓ Backup downloaded</div>}
        {status==="imported"&&<div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--accent)",textAlign:"center",marginBottom:8}}>✓ Data restored — reload the app</div>}
        {status&&status!=="exported"&&status!=="imported"&&<div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"#ff4444",textAlign:"center",marginBottom:8}}>Error: {status}</div>}
        <button className="btn btn-ghost" style={{width:"100%",padding:10,fontSize:12,letterSpacing:2,marginTop:4}} onClick={onClose}>CLOSE</button>
      </div>
    </div>
  );
}

function PlanUnavailableFlag({name}){
  const [unavailable,setUnavailable]=React.useState(()=>loadUnavailableExercises().includes(name));
  if(!name)return null;
  return(
    <button
      onClick={()=>{const now=toggleUnavailableExercise(name);setUnavailable(now);}}
      title={unavailable?"Mark as available":"Flag as not at my gym"}
      style={{background:"none",border:"none",cursor:"pointer",fontSize:14,opacity:unavailable?1:0.2,padding:"2px 4px",transition:"opacity 0.15s",flexShrink:0}}>
      🚫
    </button>
  );
}

class ErrorBoundary extends React.Component{
  constructor(props){super(props);this.state={hasError:false,message:""};}
  static getDerivedStateFromError(error){return{hasError:true,message:error?.message||"Unknown error"};}
  componentDidCatch(error,info){console.error("App crashed:",error,info);}
  handleBackup(){exportData().catch(e=>alert("Backup failed: "+(e&&e.message||e)));}
  handleReload(){window.location.reload();}
  handleClearDraft(){try{clearDraftSession();clearSessionTiming();window.location.reload();}catch(e){window.location.reload();}}
  render(){
    if(!this.state.hasError)return this.props.children;
    return(
      <div style={{minHeight:"100vh",background:"#0a0a0a",color:"#f0f0f0",fontFamily:"'IBM Plex Sans',sans-serif",padding:"40px 24px",maxWidth:480,margin:"0 auto"}}>
        <div style={{fontFamily:"'Bebas Neue',sans-serif",fontSize:34,letterSpacing:2,color:"#ff5c35",marginBottom:8}}>SOMETHING BROKE</div>
        <div style={{fontFamily:"'IBM Plex Mono',monospace",fontSize:12,color:"#666",letterSpacing:1,marginBottom:24,lineHeight:1.6}}>
          The app hit an error and stopped rendering. Your logged workouts are still saved on this device. Back them up first, then try reloading.
        </div>
        <div style={{background:"#131313",border:"1px solid #2a2a2a",borderRadius:8,padding:"12px 14px",marginBottom:24}}>
          <div style={{fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:2,color:"#666",textTransform:"uppercase",marginBottom:6}}>Error detail</div>
          <div style={{fontFamily:"'IBM Plex Mono',monospace",fontSize:12,color:"#ff3535",wordBreak:"break-word",lineHeight:1.4}}>{this.state.message}</div>
        </div>
        <button onClick={this.handleBackup} style={{width:"100%",padding:14,marginBottom:10,background:"#c8f135",color:"#000",border:"none",borderRadius:8,fontFamily:"'Bebas Neue',sans-serif",fontSize:18,letterSpacing:2,cursor:"pointer"}}>⬇ BACK UP MY DATA</button>
        <button onClick={this.handleReload} style={{width:"100%",padding:12,marginBottom:10,background:"transparent",color:"#f0f0f0",border:"1px solid #2a2a2a",borderRadius:8,fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:2,cursor:"pointer"}}>↺ RELOAD APP</button>
        <button onClick={this.handleClearDraft} style={{width:"100%",padding:12,background:"transparent",color:"#666",border:"1px solid #2a2a2a",borderRadius:8,fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:1,cursor:"pointer"}}>CLEAR UNSAVED DRAFT &amp; RELOAD</button>
        <div style={{fontFamily:"'IBM Plex Mono',monospace",fontSize:12,color:"#444",letterSpacing:1,marginTop:16,lineHeight:1.6}}>
          If reloading keeps failing, "Clear unsaved draft" removes the in-progress session that may be causing the crash. Your saved history is not affected.
        </div>
      </div>
    );
  }
}

// Install prompt — rendered in the HELP tab. Shows a one-tap "Install" button on Chrome / Android
// when the browser has staged a BeforeInstallPromptEvent, and otherwise shows per-browser steps.
function InstallPrompt(){
  const [installable,setInstallable]=useState(()=>!!window.__ninetyStrongInstallPrompt);
  const [installed,setInstalled]=useState(()=>{
    try{return window.matchMedia("(display-mode: standalone)").matches||window.navigator.standalone===true;}catch(e){return false;}
  });
  const [busy,setBusy]=useState(false);
  const [outcome,setOutcome]=useState(null);
  useEffect(()=>{
    const onReady=()=>setInstallable(true);
    const onInstalled=()=>{setInstalled(true);setInstallable(false);};
    window.addEventListener("ninetystrong:installable",onReady);
    window.addEventListener("ninetystrong:installed",onInstalled);
    return()=>{
      window.removeEventListener("ninetystrong:installable",onReady);
      window.removeEventListener("ninetystrong:installed",onInstalled);
    };
  },[]);
  const prompt=async()=>{
    const evt=window.__ninetyStrongInstallPrompt;
    if(!evt)return;
    setBusy(true);
    try{
      await evt.prompt();
      const choice=await evt.userChoice;
      setOutcome(choice&&choice.outcome==="accepted"?"accepted":"dismissed");
      if(choice&&choice.outcome==="accepted")window.__ninetyStrongInstallPrompt=null;
    }catch(e){setOutcome("error");}
    setBusy(false);
  };
  if(installed){
    return(
      <div className="help-p" style={{background:"var(--surface)",border:"1px solid var(--accent)",borderRadius:6,padding:"10px 12px"}}>
        ✓ Installed — you're running the home-screen app. Works offline, no browser tabs.
      </div>
    );
  }
  if(installable){
    return(
      <div style={{background:"var(--surface)",border:"1px solid var(--accent)",borderRadius:6,padding:"12px",marginBottom:12}}>
        <div className="help-p" style={{marginBottom:10}}>Tap below to add 90Strong to your home screen. It runs full-screen, keeps your workouts offline, and launches instantly — like a real app.</div>
        <button className="btn btn-accent" style={{width:"100%",padding:14,minHeight:44,fontSize:14,letterSpacing:2}} disabled={busy} onClick={prompt}>
          {busy?"…":"+ INSTALL 90STRONG"}
        </button>
        {outcome==="dismissed"&&<div className="help-p" style={{marginTop:8,color:"var(--muted)",fontStyle:"italic"}}>You can tap INSTALL again anytime.</div>}
      </div>
    );
  }
  // Fallback: either the browser already handled it, or doesn't support beforeinstallprompt.
  return(
    <div className="help-p" style={{background:"var(--surface2)",border:"1px solid var(--border)",borderRadius:6,padding:"10px 12px"}}>
      <div style={{marginBottom:6}}><b>Chrome (Android):</b> tap the ⋮ menu → <b>Install app</b> or <b>Add to Home screen</b>.</div>
      <div style={{marginBottom:6}}><b>Safari (iOS):</b> tap the share button → <b>Add to Home Screen</b>.</div>
      <div><b>Chrome (desktop):</b> look for the install icon in the address bar, or ⋮ → <b>Install 90Strong</b>.</div>
    </div>
  );
}

function GymTracker(){
  // Pending hash key: if a #key= URL is loaded, we stage it here instead of auto-saving,
  // so the user explicitly confirms before overwriting a stored key (a mitigation against
  // malicious links tricking users into switching to an attacker's API key).
  const [pendingHashKey,setPendingHashKey]=useState(()=>extractKeyFromHash());
  const [apiKey,setApiKey]=useState(()=>loadApiKey()||builtInKey());
  const [showKeyModal,setShowKeyModal]=useState(false);
  // AI data-sharing consent (Apple 5.1.2(i)). Timestamp (ISO) when the user accepted, or "" if not yet.
  // When a user taps AI REC or SCAN MACHINE without consent, we open AIConsentModal and stash the
  // intended action in pendingAiAction so we can resume it after Accept.
  const [aiConsentAt,setAiConsentAt]=useState(()=>loadAiConsent());
  const [pendingAiAction,setPendingAiAction]=useState(null); // {type:"rec"|"scan", payload}
  const [keySkipped,setKeySkipped]=useState(()=>loadKeySkipped());
  const acceptPendingHashKey=()=>{if(pendingHashKey){saveApiKey(pendingHashKey);setApiKey(pendingHashKey);saveKeySkipped(false);setKeySkipped(false);setPendingHashKey(null);}};
  const rejectPendingHashKey=()=>{setPendingHashKey(null);};
  const [profile,setProfile]=useState(()=>loadProfile());
  const [showProfileModal,setShowProfileModal]=useState(false);
  const handleSaveProfile=(p)=>{saveProfile(p);setProfile(p);setShowProfileModal(false);};
  const handleResetProfile=()=>{saveProfile(DEFAULT_PROFILE);setProfile(DEFAULT_PROFILE);setShowProfileModal(false);};
  // Session timing (LVL1/LVL2 only — hidden in LVL3)
  const [sessionTiming,setSessionTiming]=useState(()=>loadSessionTiming());
  const [restTimer,setRestTimer]=useState(null); // {endTime:number, duration:number}
  const [clockTick,setClockTick]=useState(0); // forces re-render for live countdowns
  const startSession=()=>{const t={startTime:Date.now(),endTime:null,exerciseTimes:{}};setSessionTiming(t);saveSessionTiming(t);};
  const stopSession=()=>{if(!sessionTiming||!sessionTiming.startTime)return;const t={...sessionTiming,endTime:Date.now()};setSessionTiming(t);saveSessionTiming(t);};
  const resetSession=()=>{setSessionTiming(null);clearSessionTiming();setRestTimer(null);};
  const startRestTimer=()=>{const dur=intensityLevel===2?40:60;setRestTimer({endTime:Date.now()+dur*1000,duration:dur});};
  const cancelRestTimer=()=>{setRestTimer(null);};
  const [showCardioModal,setShowCardioModal]=useState(false);
  const [cardioEquipment,setCardioEquipment]=useState(()=>loadCardioEquipment());
  // Re-sync the cardio equipment selection whenever gym type changes. The rule is simple: start
  // from the pruned current list, then union in the new gym type's defaults so switching never
  // leaves the user with a picker that's missing the common items for their new gym.
  const prevGymTypeRef=useRef(profile.gymType);
  useEffect(()=>{
    const prev=prevGymTypeRef.current;
    const next=profile.gymType;
    if(prev===next)return;
    prevGymTypeRef.current=next;
    const defaultsFor=(gt)=>{
      if(gt==="home")return["Jump Rope"];
      if(gt==="hotel-basic")return["Treadmill","Elliptical","Jump Rope"];
      if(gt==="planet-fitness")return["Treadmill","Bike","Elliptical","Stair Climber","Recumbent Bike"];
      return["Treadmill","Bike","Elliptical","Stair Climber","Recumbent Bike"];
    };
    const pruned=loadCardioEquipment();
    const merged=Array.from(new Set([...pruned,...defaultsFor(next)]));
    setCardioEquipment(merged);
    saveCardioEquipment(merged);
  },[profile.gymType]);
  const [intensityLevel,setIntensityLevel]=useState(()=>loadIntensityLevel());
  const [showDataModal,setShowDataModal]=useState(false);
  const [playlists,setPlaylists]=useState(()=>loadPlaylists());
  const [activePlaylist,setActivePlaylist]=useState(()=>loadActivePlaylist());
  const [showPlaylistModal,setShowPlaylistModal]=useState(false);
  const [tab,setTab]=useState(()=>{
    // First-time users land on ABOUT so they get oriented; returning users land on LOG as before.
    try{const h=JSON.parse(localStorage.getItem("ironlog:history")||"[]");return h.length===0?"about":"log";}catch{return"about";}
  });
  useEffect(()=>{
    // Redirect if the current tab is hidden by the active mode (e.g. persisted LVL3 on load).
    if(intensityLevel===3&&tab==="ai")setTab("log");
    if(intensityLevel!==3&&tab==="lvl3")setTab("log");
  },[intensityLevel,tab]);
  const [playSubTab,setPlaySubTab]=useState("videos"); // videos | lvl3 — sub-tabs inside PLAY
  const [history,setHistory]=useState(()=>loadHistory());
  const _draft=loadDraftSession();
  const [exercises,setExercises]=useState(_draft?.exercises||[]);
  // Track whether the current exercise list came from a restored draft — clears on save or clear.
  const [wasRestoredFromDraft,setWasRestoredFromDraft]=useState(!!(_draft?.exercises?.length));
  const [loadedFromAI,setLoadedFromAI]=useState(_draft?.loadedFromAI||false);
  const [manualAdd,setManualAdd]=useState(false);
  // Clock tick — runs 1Hz while session or rest timer is active
  useEffect(()=>{
    const sessionRunning=sessionTiming&&sessionTiming.startTime&&!sessionTiming.endTime;
    if(!sessionRunning&&!restTimer)return;
    const id=setInterval(()=>setClockTick(t=>t+1),1000);
    return ()=>clearInterval(id);
  },[sessionTiming,restTimer]);
  const [restDoneFlash,setRestDoneFlash]=useState(false);
  const restDoneFlashTimer=useRef(null);
  // Non-blocking info flash for single-side L/R saves (and anything else we want to tell the user
  // AFTER save, not with a modal confirm). Auto-clears after 6 seconds, or on tap.
  const [saveInfoFlash,setSaveInfoFlash]=useState("");
  const saveInfoFlashTimer=useRef(null);
  useEffect(()=>{
    if(!saveInfoFlash)return;
    if(saveInfoFlashTimer.current)clearTimeout(saveInfoFlashTimer.current);
    saveInfoFlashTimer.current=setTimeout(()=>{setSaveInfoFlash("");saveInfoFlashTimer.current=null;},6000);
    return()=>{if(saveInfoFlashTimer.current)clearTimeout(saveInfoFlashTimer.current);};
  },[saveInfoFlash]);
  // Rest timer beep + visible flash banner when it hits zero. Clears any prior flash timer so back-to-back rests reset cleanly.
  useEffect(()=>{
    if(!restTimer)return;
    const remaining=Math.ceil((restTimer.endTime-Date.now())/1000);
    if(remaining<=0){
      beep();
      if(navigator.vibrate)navigator.vibrate([120,60,120]);
      setRestTimer(null);
      setRestDoneFlash(true);
      if(restDoneFlashTimer.current)clearTimeout(restDoneFlashTimer.current);
      restDoneFlashTimer.current=setTimeout(()=>{setRestDoneFlash(false);restDoneFlashTimer.current=null;},2500);
    }
  },[clockTick,restTimer]);
  useEffect(()=>()=>{if(restDoneFlashTimer.current)clearTimeout(restDoneFlashTimer.current);},[]);
  // Per-exercise timing — stamps start on first-data entry, bumps end on each change
  useEffect(()=>{
    if(!sessionTiming||!sessionTiming.startTime||sessionTiming.endTime)return;
    const now=Date.now();const next={...sessionTiming,exerciseTimes:{...sessionTiming.exerciseTimes}};let changed=false;
    exercises.forEach(ex=>{
      const hasData=(ex.sets||[]).some(s=>s.weight||s.reps||s.weightL||s.weightR||s.repsL||s.repsR||s.duration||s.assist||(s.rung!==undefined&&s.rung!=="")||(s.level!==undefined&&s.level!==""));
      if(!hasData)return;
      const cur=next.exerciseTimes[ex.id];
      if(!cur){next.exerciseTimes[ex.id]={start:now,end:now};changed=true;}
      else if(cur.end!==now){next.exerciseTimes[ex.id]={...cur,end:now};changed=true;}
    });
    if(changed){setSessionTiming(next);saveSessionTiming(next);}
  },[exercises]);
  const _seeded=seedCuratedVideosOnce();
  const [videos,setVideos]=useState(_seeded||loadVideos());
  const [videoLogs,setVideoLogs]=useState(loadVideoLogs());
  const [videoInputs,setVideoInputs]=useState({});
  const logVideoSet=videoId=>{
    const inp=videoInputs[videoId]||{};
    const weight=(inp.weight||"").toString().trim();
    const reps=(inp.reps||"").toString().trim();
    if(!weight&&!reps)return;
    const now=new Date();
    const entry={ts:now.getTime(),date:now.toISOString().slice(0,10),weight,reps};
    const next={...videoLogs,[videoId]:[...(videoLogs[videoId]||[]),entry]};
    setVideoLogs(next);saveVideoLogs(next);
    setVideoInputs({...videoInputs,[videoId]:{weight:"",reps:""}});
  };
  const undoLastVideoLog=videoId=>{
    const arr=videoLogs[videoId]||[];if(!arr.length)return;
    if(!window.confirm("Remove the last logged entry for this video?"))return;
    const next={...videoLogs,[videoId]:arr.slice(0,-1)};
    setVideoLogs(next);saveVideoLogs(next);
  };
  const [activeVideoId,setActiveVideoId]=useState(null);
  const [playerExpanded,setPlayerExpanded]=useState(false);
  const [newVideoUrl,setNewVideoUrl]=useState("");
  const [newVideoName,setNewVideoName]=useState("");
  const [newVideoNotes,setNewVideoNotes]=useState("");
  // Per-video exercise + tips management
  const [newExInputs,setNewExInputs]=useState({}); // {videoId: "typed name"}
  const [editingTipsFor,setEditingTipsFor]=useState(null);
  const [tipsDraft,setTipsDraft]=useState("");
  const addExerciseToVideo=(vid)=>{
    const nm=((newExInputs[vid]||"")+"").trim();if(!nm)return;
    const next=videos.map(v=>v.id===vid?{...v,exercises:[...(v.exercises||[]),{id:generateId(),name:nm}]}:v);
    setVideos(next);saveVideos(next);
    setNewExInputs({...newExInputs,[vid]:""});
  };
  const removeExerciseFromVideo=(vid,exId)=>{
    const next=videos.map(v=>v.id===vid?{...v,exercises:(v.exercises||[]).filter(e=>e.id!==exId)}:v);
    setVideos(next);saveVideos(next);
  };
  const startEditTips=v=>{setEditingTipsFor(v.id);setTipsDraft(v.tips||"");};
  const saveTips=id=>{const next=videos.map(v=>v.id===id?{...v,tips:tipsDraft}:v);setVideos(next);saveVideos(next);setEditingTipsFor(null);setTipsDraft("");};
  const cancelEditTips=()=>{setEditingTipsFor(null);setTipsDraft("");};
  // LVL3 state
  const [lvl3Sessions,setLvl3Sessions]=useState(loadLvl3Sessions());
  const [lvl3View,setLvl3View]=useState("list"); // list | build | workout
  const [lvl3Draft,setLvl3Draft]=useState(null); // {id, entries:[]}
  const [lvl3ViewingSession,setLvl3ViewingSession]=useState(null);
  // pool = union of all video exercises with source refs
  const lvl3Pool=(()=>{
    const items=[];
    videos.forEach(v=>{(v.exercises||[]).forEach(ex=>{items.push({exerciseId:ex.id,name:ex.name,sourceVideoId:v.id,sourceVideoName:v.name});});});
    return items;
  })();
  const startNewLvl3Session=()=>{setLvl3Draft({id:generateId(),entries:[]});setLvl3View("build");};
  const addToLvl3Draft=(poolItem)=>{setLvl3Draft(d=>({...d,entries:[...d.entries,{id:generateId(),name:poolItem.name,sourceVideoId:poolItem.sourceVideoId,sourceVideoName:poolItem.sourceVideoName,weight:"",reps:"",done:false}]}));};
  const removeFromLvl3Draft=(entryId)=>{setLvl3Draft(d=>({...d,entries:d.entries.filter(e=>e.id!==entryId)}));};
  const moveLvl3Entry=(entryId,dir)=>{setLvl3Draft(d=>{const i=d.entries.findIndex(e=>e.id===entryId);if(i<0)return d;const j=dir==="up"?i-1:i+1;if(j<0||j>=d.entries.length)return d;const next=[...d.entries];[next[i],next[j]]=[next[j],next[i]];return{...d,entries:next};});};
  const startLvl3Workout=()=>{if(!lvl3Draft||!lvl3Draft.entries.length)return;setLvl3View("workout");};
  const updateLvl3Entry=(entryId,patch)=>{setLvl3Draft(d=>({...d,entries:d.entries.map(e=>e.id===entryId?{...e,...patch}:e)}));};
  const saveLvl3Session=()=>{
    if(!lvl3Draft||!lvl3Draft.entries.length)return;
    const now=new Date();
    const session={id:lvl3Draft.id,ts:now.getTime(),date:now.toISOString().slice(0,10),entries:lvl3Draft.entries};
    const next=[session,...lvl3Sessions];
    setLvl3Sessions(next);saveLvl3Sessions(next);
    setLvl3Draft(null);setLvl3View("list");
  };
  const cancelLvl3Draft=()=>{
    if(lvl3Draft&&lvl3Draft.entries.length&&!window.confirm("Discard this session?"))return;
    setLvl3Draft(null);setLvl3View("list");
  };
  const deleteLvl3Session=(id)=>{
    if(!window.confirm("Delete this session?"))return;
    const next=lvl3Sessions.filter(s=>s.id!==id);
    setLvl3Sessions(next);saveLvl3Sessions(next);
    if(lvl3ViewingSession&&lvl3ViewingSession.id===id)setLvl3ViewingSession(null);
  };
  const [videoAddError,setVideoAddError]=useState("");
  useEffect(()=>{document.body.classList.toggle("has-mini-player",!!activeVideoId&&!playerExpanded);return()=>document.body.classList.remove("has-mini-player");},[activeVideoId,playerExpanded]);
  const activeVideo=videos.find(v=>v.id===activeVideoId)||null;
  const playVideo=id=>{setActiveVideoId(id);setPlayerExpanded(true);};
  const addVideo=()=>{
    const vid=parseYouTubeId(newVideoUrl.trim());
    if(!vid){setVideoAddError("Not a valid YouTube URL. Try a Shorts or watch link.");return;}
    if(videos.some(v=>v.videoId===vid)){setVideoAddError("You already saved that video.");return;}
    const nm=newVideoName.trim()||"Untitled workout";
    const lines=(newVideoNotes||"").split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
    const exercises=lines.map(l=>({id:generateId(),name:l}));
    const next=[...videos,{id:generateId(),name:nm,url:newVideoUrl.trim(),videoId:vid,exercises,tips:""}];
    setVideos(next);saveVideos(next);setNewVideoUrl("");setNewVideoName("");setNewVideoNotes("");setVideoAddError("");
  };
  const deleteVideo=id=>{
    if(!window.confirm("Delete this video from your library?"))return;
    const next=videos.filter(v=>v.id!==id);
    setVideos(next);saveVideos(next);
    if(activeVideoId===id){setActiveVideoId(null);setPlayerExpanded(false);}
  };
  const moveVideo=(id,dir)=>{
    const i=videos.findIndex(v=>v.id===id);if(i<0)return;
    const j=dir==="up"?i-1:i+1;if(j<0||j>=videos.length)return;
    const next=[...videos];[next[i],next[j]]=[next[j],next[i]];
    setVideos(next);saveVideos(next);
  };
  const [selectedMuscle,setSelectedMuscle]=useState("Chest");
  const [selectedExercise,setSelectedExercise]=useState(getMergedLibrary()["Chest"][0]);
  // Sync picker state with gym-type filtering. If the saved state points at an excluded
  // exercise (e.g. "Smith Machine Bench Press" for a home user), auto-move it to the first
  // allowed option in the current muscle group — otherwise ADD would silently insert an
  // excluded exercise. Runs whenever the gym type or state changes.
  useEffect(()=>{
    const excl=buildGymExclusionSet(profile.gymType,getMergedLibrary());
    const lib=getMergedLibrary();
    const musclesAvail=Object.keys(lib).filter(m=>(lib[m]||[]).some(ex=>!excl.has(ex)));
    if(!musclesAvail.length)return;
    const effMuscle=musclesAvail.includes(selectedMuscle)?selectedMuscle:musclesAvail[0];
    const exs=(lib[effMuscle]||[]).filter(ex=>!excl.has(ex));
    const effExercise=exs.includes(selectedExercise)?selectedExercise:(exs[0]||"");
    if(effMuscle!==selectedMuscle)setSelectedMuscle(effMuscle);
    if(effExercise!==selectedExercise)setSelectedExercise(effExercise);
  },[profile.gymType,selectedMuscle,selectedExercise]);
  const [note,setNote]=useState(_draft?.note||"");
  const [aiPlan,setAiPlan]=useState(null);
  const [aiLoading,setAiLoading]=useState(false);
  const [aiError,setAiError]=useState(null);
  const [allRefusedExercises,setAllRefusedExercises]=useState([]);
  const [focusOverride,setFocusOverride]=useState(null); // null = auto
  // Auto-detect next focus from last session's AI focus tag
  const autoFocus=(()=>{
    const ROTATION=["Push","Pull","Legs"];
    const lastFocus=history[0]?.focus||null;
    if(!lastFocus)return "Push";
    const idx=ROTATION.findIndex(f=>lastFocus.toLowerCase().includes(f.toLowerCase()));
    return ROTATION[(idx+1)%ROTATION.length];
  })();
  const activeFocus=focusOverride||autoFocus;
  const [scanLoading,setScanLoading]=useState(false);
  const [scanResult,setScanResult]=useState(null);

  const handleSaveKey=(k)=>{saveApiKey(k);setApiKey(k);setShowKeyModal(false);saveKeySkipped(false);setKeySkipped(false);};
  const handleRemoveKey=()=>{saveApiKey("");setApiKey(builtInKey());setShowKeyModal(false);};
  const handleCloseKeyModal=()=>{setShowKeyModal(false);};
  const handleSkipKey=()=>{saveKeySkipped(true);setKeySkipped(true);setShowKeyModal(false);setTab("log");};
  // AI consent handlers. Accept stamps the timestamp AND resumes the pending action in the same
  // tick by passing the fresh timestamp straight through — don't read state inside the resumer,
  // because setAiConsentAt won't have flushed yet. Cancel just closes.
  const handleAcceptAiConsent=()=>{
    const ts=new Date().toISOString();
    saveAiConsent(ts);
    setAiConsentAt(ts);
    const act=pendingAiAction;
    setPendingAiAction(null);
    // Resume the gated action with consent now in hand. Both call sites also re-check
    // apiKey, so missing key still falls through to the API key modal.
    if(!act)return;
    if(act.type==="rec"){getAiRecommendation(act.avoidList||[],act.focusOverrideArg||null,true);}
    else if(act.type==="scan"){processPhotoScan(act.file,true);}
  };
  const handleCancelAiConsent=()=>{setPendingAiAction(null);};
  const handleRevokeAiConsent=()=>{
    if(!window.confirm("Revoke AI data-sharing consent? AI REC and SCAN MACHINE will ask again on next use."))return;
    clearAiConsent();setAiConsentAt("");
  };
  const apiHeaders=()=>({"Content-Type":"application/json","x-api-key":apiKey,"anthropic-version":"2023-06-01","anthropic-dangerous-direct-browser-access":"true"});

  const addExercise=()=>{
    // Defensive: if selectedExercise is excluded for the current gym type (race between picker render
    // and state), redirect to the first allowed exercise in the current muscle group.
    let name=selectedExercise,muscle=selectedMuscle;
    const excl=buildGymExclusionSet(profile.gymType,getMergedLibrary());
    if(excl.has(name)){
      const exs=(getMergedLibrary()[muscle]||[]).filter(ex=>!excl.has(ex));
      if(!exs.length){window.alert("No exercises available for this muscle group with your gym type. Try a different group.");return;}
      name=exs[0];
      setSelectedExercise(name);
    }
    const isUni=isUnilateralExercise(name);
    const isCardio=muscle==="Cardio";
    const isTimed=TIMED_EXERCISES.has(name);
    const isRung=RUNG_EXERCISES.has(name);
    const isLevel=LEVEL_EXERCISES.has(name);
    const isBW=BODYWEIGHT_EXERCISES.has(name);
    const isAssist=ASSISTED_EXERCISES.has(name);
    const savedUrls=loadYoutubeUrls();
    // Blank set shape MUST match the exercise type. Bodyweight exercises get NO weight key so the
    // save-time hasAnyData() check accepts reps-only. Audit 934380e #1 fix: previously this path
    // always wrote a weight:"" key, which caused Push-Ups to save as "partial" and get dropped.
    const makeBlankSet=()=>{
      if(isLevel)return isTimed?{id:generateId(),level:"",duration:""}:{id:generateId(),level:"",reps:""};
      if(isRung)return{id:generateId(),rung:"",duration:""};
      if(isCardio)return CARDIO_EXERCISES.has(name)?{id:generateId(),duration:""}:{id:generateId(),duration:"",resistance:""};
      if(isTimed)return{id:generateId(),duration:""};
      if(isAssist)return{id:generateId(),assist:"",reps:""};
      if(isBW)return{id:generateId(),reps:""};
      if(isUni)return{id:generateId(),weightL:"",weightR:"",repsL:"",repsR:""};
      return{id:generateId(),weight:"",reps:""};
    };
    setExercises(prev=>[...prev,{id:generateId(),name:name,muscle:muscle,
      youtubeUrl:savedUrls[name]||"",
      sets:[makeBlankSet()]}]);
    setScanResult(null);
  };
  useEffect(()=>{
    if(exercises.length>0){saveDraftSession(exercises,note,loadedFromAI);}
    else{clearDraftSession();}
  },[exercises,note,loadedFromAI]);

  const handleSetBodyweight=()=>{
    const bw=window.prompt('Enter your bodyweight in lbs (for assisted machine calculations; leave blank to clear):',String(loadBodyweight()||''));
    if(bw===null)return; // cancel
    const n=parseFloat(bw);
    const clean=(!bw.trim()||isNaN(n)||n<=0)?0:n;
    // Route through saveProfile so clearing (0) also wipes the standalone key — no stale value sent to AI.
    const nextProfile={...profile,bodyweight:clean};
    saveProfile(nextProfile);
    setProfile(nextProfile);
  };
  const updateExercise=(id,u)=>setExercises(prev=>prev.map(e=>e.id===id?u:e));
  const removeExercise=(id)=>setExercises(prev=>{
    const next=prev.filter(e=>e.id!==id);
    // If the user has emptied the list, clear the restored-draft marker so a new list isn't mistaken for restored.
    if(next.length===0)setWasRestoredFromDraft(false);
    return next;
  });
  // Machine taken mid-exercise: keep the finished sets on the original row and insert the swap after it.
  const continueWithSwap=(id,trimmed,added)=>setExercises(prev=>{
    const i=prev.findIndex(e=>e.id===id);if(i<0)return prev;
    const next=[...prev];next[i]=trimmed;next.splice(i+1,0,added);return next;
  });
  const moveExercise=(id,dir)=>setExercises(prev=>{
    const i=prev.findIndex(e=>e.id===id);if(i<0)return prev;
    const j=dir==="up"?i-1:i+1;if(j<0||j>=prev.length)return prev;
    const next=[...prev];[next[i],next[j]]=[next[j],next[i]];return next;
  });

  const saveWorkout=()=>{
    if(!exercises.length)return;
    // Strip empty / zero / incomplete sets and skip exercises that have no meaningful logged data.
    // Rules for what counts as a *complete* set (the one that lands in HISTORY):
    //   - Bilateral weighted: needs BOTH weight AND reps (nonzero)
    //   - Unilateral: needs at least one side with both weight and reps
    //   - Bodyweight/assisted: needs reps alone
    //   - Timed (plain / rung / level): needs duration (seconds) OR reps nonzero
    //   - Cardio: needs duration OR calories (level alone is incomplete)
    // Rung "0" and Level "0" still count as valid picks since 0 is a legitimate dial setting on some machines.
    const nz=v=>v!==undefined&&v!==null&&v!==""&&Number(v)!==0;
    // Uses the module-level hasAnyData (defined just below BODYWEIGHT_EXERCISES) so tests exercise
    // the SAME function the app runs. Passing the parent exercise name lets a bodyweight exercise
    // save reps-only even if a stale `weight: ""` key leaked in from a legacy set path.
    // For unilateral sets, zero out the empty side so HISTORY doesn't display R:–lb×–
    const stripIncompleteSide=s=>{
      const out={...s};
      const Lcomplete=nz(out.weightL)&&nz(out.repsL);
      const Rcomplete=nz(out.weightR)&&nz(out.repsR);
      if(Lcomplete&&!Rcomplete){delete out.weightR;delete out.repsR;}
      if(Rcomplete&&!Lcomplete){delete out.weightL;delete out.repsL;}
      return out;
    };
    // Strip empty keys so a cardio or bodyweight row doesn't carry weight:"" / reps:"" into
    // History, where it would clutter the shape and could confuse legacy readers.
    const stripEmptyKeys=s=>{
      const out={...s};
      Object.keys(out).forEach(k=>{
        if(k==="id"||k==="_pending")return;
        if(out[k]===""||out[k]===null||out[k]===undefined)delete out[k];
      });
      return out;
    };
    // Build a per-set audit: for each dropped set that had typed values, record exercise + index + why.
    // A fully cleared row (every value blank or 0 and not pending) is dropped silently — the user
    // never meant to log it. Rows with typed content, OR an unconfirmed copied row that still carries
    // numbers, both earn a mention so the user sees exactly what's leaving.
    const anyTyped=s=>Object.keys(s).some(k=>k!=="id"&&k!=="_pending"&&s[k]!==undefined&&s[k]!=="");
    // Split dropped rows into two piles so the save prompt can treat them differently.
    // Copied-not-confirmed rows aren't "partial" — the user clearly meant to log something, they
    // just forgot the ✓. We offer a dedicated "Save as logged?" prompt for those first.
    let localExercises=exercises;
    const copiedUnconfirmed=[];
    const copiedThenCleared=[]; // Audit a411361 #8: copied row with fields emptied — would drop silently.
    exercises.forEach(ex=>{
      (ex.sets||[]).forEach((s,i)=>{
        if(hasAnyData(s,ex.name))return;
        if(s._pending&&!anyTyped(s)){
          // Copied row where the user cleared every number — don't drop silently.
          copiedThenCleared.push(`${ex.name||"exercise"} set ${i+1}`);
          return;
        }
        if(!anyTyped(s))return;
        if(s._pending)copiedUnconfirmed.push({exId:ex.id,setId:s.id,label:`${ex.name||"exercise"} set ${i+1}`});
      });
    });
    if(copiedUnconfirmed.length>0){
      const list=copiedUnconfirmed.map(c=>c.label).join(", ");
      const noun=copiedUnconfirmed.length===1?"copied set":"copied sets";
      const choice=window.confirm(`${copiedUnconfirmed.length} ${noun} not confirmed with ✓:\n  ${list}\n\nTap OK to save them as-is, or Cancel to drop them.`);
      if(choice){
        // Promote the pending flag off so hasAnyData accepts them.
        const promoted=new Set(copiedUnconfirmed.map(c=>c.setId));
        localExercises=exercises.map(ex=>({...ex,sets:(ex.sets||[]).map(s=>promoted.has(s.id)?{...s,_pending:false}:s)}));
      }
    }
    const droppedSetNotes=[...copiedThenCleared.map(l=>`${l} (copied then cleared)`)];
    localExercises.forEach(ex=>{
      (ex.sets||[]).forEach((s,i)=>{
        if(hasAnyData(s,ex.name))return;
        if(!anyTyped(s))return;
        // Pending rows the user already declined above are dropped silently (they said Cancel).
        if(s._pending)return;
        droppedSetNotes.push(`${ex.name||"exercise"} set ${i+1}`);
      });
    });
    // Track single-side L/R sets so the save warning can mention them explicitly. These SAVE as
    // single-side, but the user should know we dropped the other side.
    const singleSideNotes=[];
    localExercises.forEach(ex=>{
      (ex.sets||[]).forEach((s,i)=>{
        if(s.weightL===undefined&&s.weightR===undefined)return;
        if(!hasAnyData(s,ex.name))return;
        const Lcomplete=nz(s.weightL)&&nz(s.repsL);
        const Rcomplete=nz(s.weightR)&&nz(s.repsR);
        if(Lcomplete&&!Rcomplete)singleSideNotes.push(`${ex.name||"exercise"} set ${i+1} (R empty)`);
        else if(Rcomplete&&!Lcomplete)singleSideNotes.push(`${ex.name||"exercise"} set ${i+1} (L empty)`);
      });
    });
    const withCleanedSets=localExercises.map(ex=>({...ex,sets:(ex.sets||[]).filter(s=>hasAnyData(s,ex.name)).map(s=>{
      const stepA=(s.weightL!==undefined||s.weightR!==undefined)?stripIncompleteSide(s):s;
      return stripEmptyKeys(stepA);
    })}));
    const droppedExerciseNames=withCleanedSets.filter(ex=>ex.sets.length===0).map(ex=>ex.name).filter(Boolean);
    const cleanedExercises=withCleanedSets.filter(ex=>ex.sets.length>0);
    const afterSetCount=cleanedExercises.reduce((s,ex)=>s+ex.sets.length,0);
    if(!cleanedExercises.length){window.alert("No complete sets to save. Each set needs weight × reps (or reps for bodyweight, duration for timed, etc.).");return;}
    // Drop behavior: audit 5d5f0f8 Medium #2 wanted a confirm back, but audit d015a4d #7 said
    // Cancel was blocking saves the user wanted. Compromise: silent drop for EMPTY exercises
    // (nothing lost — just a never-touched row) + post-save banner. For PARTIAL sets (user
    // typed real numbers into one field but not all) we prompt, because that's actual data
    // about to be discarded. Confirm = OK; abort = Cancel.
    if(droppedSetNotes.length>0){
      const list=droppedSetNotes.slice(0,5).join(", ")+(droppedSetNotes.length>5?`, and ${droppedSetNotes.length-5} more`:"");
      const ok=window.confirm(`${droppedSetNotes.length} partial set${droppedSetNotes.length===1?"":"s"} will be dropped (${list}).\n\nTap OK to save without them, or Cancel to go back and fix.`);
      if(!ok)return;
    }
    const infoLines=[];
    if(droppedExerciseNames.length>0){
      infoLines.push(`${droppedExerciseNames.length} ${droppedExerciseNames.length===1?"exercise":"exercises"} with no data were skipped: ${droppedExerciseNames.join(", ")}.`);
    }
    if(droppedSetNotes.length>0){
      infoLines.push(`${droppedSetNotes.length} partial ${droppedSetNotes.length===1?"set":"sets"} dropped: ${droppedSetNotes.join(", ")}.`);
    }
    if(singleSideNotes.length>0){
      infoLines.push(`${singleSideNotes.length} set${singleSideNotes.length===1?"":"s"} logged single-side only: ${singleSideNotes.join(", ")}.`);
    }
    const postSaveInfo=infoLines.length?`Saved. ${infoLines.join(" ")}`:"";
    const workoutFocus=activeFocus;
    // Capture timing: use endTime if stopped, else now; use startTime if present. Only include if we have a start.
    let durationSec=null,exerciseTimings=null;
    if(sessionTiming&&sessionTiming.startTime){
      const end=sessionTiming.endTime||Date.now();
      durationSec=Math.max(0,Math.round((end-sessionTiming.startTime)/1000));
      exerciseTimings=sessionTiming.exerciseTimes||{};
    }
    const entry={id:generateId(),date:today(),dateKey:todayKey(),focus:workoutFocus,exercises:cleanedExercises,note,savedAt:Date.now(),durationSec,exerciseTimings};
    const updated=[entry,...history];
    setHistory(updated);saveHistory(updated);
    if(navigator.vibrate)navigator.vibrate([40,30,40]);
    setExercises([]);setNote("");setScanResult(null);setLoadedFromAI(false);setManualAdd(false);setFocusOverride(null);clearDraftSession();resetSession();setWasRestoredFromDraft(false);setTab("history");
    // Non-blocking info flash about single-side L/R saves. Shows in HISTORY for 6s, then auto-clears.
    if(postSaveInfo)setSaveInfoFlash(postSaveInfo);
  };

  const MOVEMENT_KEYWORDS=["press","row","curl","raise","fly","flye","extension","pulldown","pushdown","squat","lunge","deadlift","shrug","crunch","plank","dip","pullup","pull-up","push-up","pushup","kickback","pullover","rotation","twist","carry","hold","hang","bridge","thrust","step","jump","sprint","climb","swing","cable","machine","dumbbell","barbell","smith","incline","decline","seated","standing","single","unilateral","lateral","front","rear","reverse","close","wide","neutral","hammer","concentration","preacher","drag","zottman","overhead","underhand","overhand","Romanian","Bulgarian","Nordic","Copenhagen","Jefferson","hack","sumo","conventional","stiff","straight","lying","prone","supine","bent","arm","leg","chest","back","shoulder","bicep","tricep","glute","quad","hamstring","calf","ab","core","wrist","grip"];
    const validateExercise=(name,muscle)=>{
    if(!name||typeof name!=="string")return false;
    if(name.length<4||name.length>60)return false;
    const lower=name.toLowerCase();
    const hasMovement=MOVEMENT_KEYWORDS.some(k=>lower.includes(k));
    if(!hasMovement)return false;
    return true;
  };
  const parseEx=(ex,superset,supersetLabel,restSeconds,activeRest)=>{
    try{
    const savedUrls=loadYoutubeUrls();
    try{
      // Force known cardio exercises to Cardio muscle group regardless of what AI returned
      if(ex.name&&CARDIO_EXERCISES.has(ex.name)){ex={...ex,muscle:"Cardio"};}
      const mergedLib=getMergedLibrary();
      const muscleLib=mergedLib[ex.muscle]||[];
      if(ex.name&&ex.muscle&&!muscleLib.includes(ex.name)){
        if(validateExercise(ex.name,ex.muscle)){addToLibrary(ex.muscle,ex.name);}
      }
    }catch(e){}
    const raw=(ex.weight||"").toLowerCase();
    const isBW=BODYWEIGHT_EXERCISES.has(ex.name)||raw.includes("body")||raw.includes("bw");
    const wm=raw.match(/(\d+(\.\d+)?)/);
    let sw=isBW?"":(wm?wm[1]:"");
    // Prefer the AI's "reps" field; if that's empty (finisher items send "duration" instead,
    // e.g. {"name":"Jump Rope","duration":"45 sec"}), fall back to duration so timed finishers
    // get a target shown.
    const rm=(ex.reps||"").toString().match(/(\d+)/)||(ex.duration||"").toString().match(/(\d+)/);
    const sr=rm?rm[1]:"";
    const isUni=isUnilateralExercise(ex.name);
    const isAssist=ASSISTED_EXERCISES.has(ex.name||"");
    const isTimedEx=TIMED_EXERCISES.has(ex.name||"");
    // Deloads are allowed. If the AI's progression logic says to drop a weight after two missed
    // sessions, let that lower weight through. (Removed the old "never go below last peak" clamp.)
    // SetRow still shows an orange "below last" hint, but suppresses it when the AI target itself
    // is the lower value (i.e. a planned deload).
    // Sets start EMPTY. The AI's suggested weight/reps live only on aiWeight/aiReps and show as
    // placeholder hints in the inputs. The user must type what they actually did. Previously the
    // sets were prefilled with the AI numbers, which meant an untouched AI plan saved as completed
    // work and corrupted progression.
    return{
      id:generateId(),name:ex.name||"Exercise",muscle:ex.muscle||"",
      aiWeight:sw,aiReps:sr,superset,supersetLabel,restSeconds,activeRest,youtubeUrl:savedUrls[ex.name]||ex.youtubeUrl||"",
      sets:Array.from({length:ex.sets||3},()=>LEVEL_EXERCISES.has(ex.name||"")
        ?(TIMED_EXERCISES.has(ex.name||"")?{id:generateId(),level:"",duration:""}:{id:generateId(),level:"",reps:""})
        :RUNG_EXERCISES.has(ex.name||"")
        ?{id:generateId(),rung:"",duration:""}
        :isAssist
        ?{id:generateId(),assist:"",reps:""}
        :TIMED_EXERCISES.has(ex.name||"")
          ?{id:generateId(),duration:""}
          // Bodyweight: no weight key, so hasAnyData accepts reps-only on save.
          :isBW
            ?{id:generateId(),reps:""}
            :isUni
              ?{id:generateId(),weightL:"",weightR:"",repsL:"",repsR:""}
              :{id:generateId(),weight:"",reps:""}
      )
    };
    }catch(e){console.error("parseEx error:",e,ex);return{id:generateId(),name:ex?.name||"Exercise",muscle:ex?.muscle||"",sets:[{id:generateId(),weight:"",reps:""}],aiWeight:"",aiReps:"",superset,supersetLabel,restSeconds,activeRest,youtubeUrl:""};}
  };

  const loadPlanIntoLog=()=>{
    if(!aiPlan)return;
    let loaded=[];
    if(aiPlan.supersets?.length){
      aiPlan.supersets.forEach(ss=>{
        const exA=ss.a||ss.exerciseA||ss.exercise_a;
        const exB=ss.b||ss.exerciseB||ss.exercise_b;
        if(exA)loaded.push(parseEx(exA,ss.pair,"A",null,null));
        if(exB)loaded.push(parseEx(exB,ss.pair,"B",ss.activeRest?(ss.restSeconds||60):( ss.restSeconds||75),ss.activeRest||null));
      });
      if(aiPlan.finisher?.exercises?.length){
        aiPlan.finisher.exercises.forEach(ex=>loaded.push(parseEx(ex,"finisher","F",null)));
      }
    }else if(aiPlan.exercises?.length){
      loaded=aiPlan.exercises.map(ex=>parseEx(ex,null,null,null));
    }
    if(!loaded.length)return;
    setExercises(loaded);setLoadedFromAI(true);setManualAdd(false);setTab("log");
  };

  const handlePhotoScan=(e)=>{
    const file=e.target.files?.[0];
    if(!file)return;
    e.target.value="";
    if(!apiKey){setShowKeyModal(true);return;}
    // Gate: require AI data-sharing consent before sending the photo (Apple 5.1.2(i)).
    if(!loadAiConsent()){setPendingAiAction({type:"scan",file});return;}
    processPhotoScan(file,true);
  };
  const processPhotoScan=async(file,_consented)=>{
    if(!file)return;
    if(!apiKey){setShowKeyModal(true);return;}
    setScanLoading(true);setScanResult(null);
    try{
      const base64=await resizeImage(file);
      const _unavail=loadUnavailableExercises();
      const _scanGymExcl=buildGymExclusionSet(profile.gymType,getMergedLibrary());
      const exerciseList=Object.entries(getMergedLibrary()).map(([m,exs])=>`${m}: ${exs.filter(ex=>!_unavail.includes(ex)&&!_scanGymExcl.has(ex)).join(", ")}`).filter(line=>!line.endsWith(": ")).join("\n");
      const prompt=`Identify the gym equipment in the photo and map to this list:\n${exerciseList}\n\nRespond ONLY with JSON:\n{"identified":"short name","muscle":"exact muscle group","exercise":"exact exercise name","confidence":"high|medium|low","note":"max 10 words"}\n\nIf no gym equipment: {"identified":null,"muscle":null,"exercise":null,"confidence":"low","note":"Could not identify gym equipment."}`;
      const res=await fetch("https://api.anthropic.com/v1/messages",{method:"POST",headers:apiHeaders(),
        body:JSON.stringify({model:"claude-sonnet-4-6",max_tokens:300,
          messages:[{role:"user",content:[{type:"image",source:{type:"base64",media_type:"image/jpeg",data:base64}},{type:"text",text:prompt}]}]})});
      const data=await res.json();
      if(data.error){setScanResult({identified:null,note:data.error.message||"API error."});setScanLoading(false);return;}
      const parsed=JSON.parse(extractJsonObject(data.content?.map(b=>b.text||"").join("")||"")||"{}");
      if(parsed.muscle&&parsed.exercise&&getMergedLibrary()[parsed.muscle]){setSelectedMuscle(parsed.muscle);setSelectedExercise(parsed.exercise);setScanResult(parsed);}
      else{setScanResult({identified:null,note:parsed.note||"Could not identify gym equipment."});}
    }catch(err){setScanResult({identified:null,note:`Scan failed: ${err.message}`});}
    setScanLoading(false);
  };

  const getAiRecommendation=async(avoidList=[],focusOverrideArg=null,_consented=false)=>{
    if(!apiKey){setShowKeyModal(true);return;}
    // Gate: require AI data-sharing consent before sending profile/history (Apple 5.1.2(i)).
    // _consented is set by the resumer after Accept so we don't bounce between modals.
    if(!_consented&&!loadAiConsent()){setPendingAiAction({type:"rec",avoidList,focusOverrideArg});return;}
    setAiLoading(true);setAiPlan(null);setAiError(null);setAllRefusedExercises([]);setTab("ai");
    try{
    const unavailableExercises=loadUnavailableExercises();
    // Gym-type exclusions: Commercial users drop PF-specific items; Home/Hotel also drop Smith / Cables / Machines / TRX / cardio machines / pull-up bars.
    const gymExclusionSet=buildGymExclusionSet(profile.gymType,getMergedLibrary());
    const isExcludedByGym=ex=>gymExclusionSet.has(ex);
    const exerciseList=Object.entries(getMergedLibrary()).map(([m,exs])=>`${m}: ${exs.filter(ex=>!(unavailableExercises||[]).includes(ex)&&!isExcludedByGym(ex)).join(", ")}`).filter(line=>!line.endsWith(": ")).join("\n");

    const exerciseHistory={};
    [...history].reverse().forEach(w=>{
      w.exercises.forEach(e=>{
        if(!exerciseHistory[e.name])exerciseHistory[e.name]=[];
        // Handle bilateral, unilateral (L/R), and assisted sets
        const bwGainsProg=loadBodyweight();
        const validBilateral=e.sets.filter(s=>s.weight&&s.reps);
        const validUnilateral=e.sets.filter(s=>(s.weightL||s.weightR)&&(s.repsL||s.repsR));
        const validAssisted=e.sets.filter(s=>s.assist!==undefined&&s.reps);
        const validBodyweight=BODYWEIGHT_EXERCISES.has(e.name)?e.sets.filter(s=>s.reps&&!s.weight&&!s.weightL):[];
        const validRung=RUNG_EXERCISES.has(e.name)?e.sets.filter(s=>s.rung!==undefined&&s.rung!==""&&s.duration):[];
        const validLevelTimed=LEVEL_EXERCISES.has(e.name)?e.sets.filter(s=>s.level!==undefined&&s.level!==""&&s.duration):[];
        const validLevelReps=LEVEL_EXERCISES.has(e.name)?e.sets.filter(s=>s.level!==undefined&&s.level!==""&&s.reps):[];
        const validTimed=TIMED_EXERCISES.has(e.name)&&!LEVEL_EXERCISES.has(e.name)&&!RUNG_EXERCISES.has(e.name)?e.sets.filter(s=>s.duration&&s.rung===undefined&&s.level===undefined):[];
        let maxWeight=0,totalSets=0,avgReps=0,completedAllReps=false;
        // Extra metrics for non-weight types (fed to the AI so it can progress these lifts)
        let entryType="weight",avgSecs=0,maxRung=0,minRung=0,maxLevel=0;
        if(validUnilateral.length){
          maxWeight=Math.max(...validUnilateral.map(s=>Math.max(Number(s.weightL||0),Number(s.weightR||0))));
          totalSets=validUnilateral.length;
          avgReps=Math.round(validUnilateral.reduce((sum,s)=>sum+Math.max(Number(s.repsL||0),Number(s.repsR||0)),0)/totalSets);
          completedAllReps=validUnilateral.every(s=>Math.max(Number(s.repsL||0),Number(s.repsR||0))>=10);
        } else if(validAssisted.length){
          const actualLoads=validAssisted.map(s=>bwGainsProg>0?Math.max(0,bwGainsProg-Number(s.assist||0)):0);
          maxWeight=Math.max(...actualLoads);
          totalSets=validAssisted.length;
          avgReps=Math.round(validAssisted.reduce((sum,s)=>sum+Number(s.reps||0),0)/totalSets);
          completedAllReps=validAssisted.every(s=>Number(s.reps||0)>=8);
        } else if(validBodyweight.length){
          entryType="bodyweight";
          totalSets=validBodyweight.length;
          avgReps=Math.round(validBodyweight.reduce((sum,s)=>sum+Number(s.reps||0),0)/totalSets);
          const target=["dip","pull","chin"].some(k=>e.name.toLowerCase().includes(k))?8:12;
          completedAllReps=validBodyweight.every(s=>Number(s.reps||0)>=target);
        } else if(validRung.length){
          entryType="rung";
          totalSets=validRung.length;
          maxRung=Math.max(...validRung.map(s=>Number(s.rung||0)));
          minRung=Math.min(...validRung.map(s=>Number(s.rung||99)));
          avgSecs=Math.round(validRung.reduce((sum,s)=>sum+Number(s.duration||0),0)/totalSets);
          // Progression on PF360: lower rung = harder. "Completed" means held target duration on hardest rung.
          completedAllReps=validRung.every(s=>Number(s.duration||0)>=40);
        } else if(validLevelTimed.length){
          entryType="leveltimed";
          totalSets=validLevelTimed.length;
          maxLevel=Math.max(...validLevelTimed.map(s=>Number(s.level||0)));
          avgSecs=Math.round(validLevelTimed.reduce((sum,s)=>sum+Number(s.duration||0),0)/totalSets);
          completedAllReps=validLevelTimed.every(s=>Number(s.duration||0)>=45);
        } else if(validLevelReps.length){
          entryType="levelreps";
          totalSets=validLevelReps.length;
          maxLevel=Math.max(...validLevelReps.map(s=>Number(s.level||0)));
          avgReps=Math.round(validLevelReps.reduce((sum,s)=>sum+Number(s.reps||0),0)/totalSets);
          completedAllReps=validLevelReps.every(s=>Number(s.reps||0)>=12);
        } else if(validTimed.length){
          entryType="timed";
          totalSets=validTimed.length;
          avgSecs=Math.round(validTimed.reduce((sum,s)=>sum+Number(s.duration||0),0)/totalSets);
          completedAllReps=validTimed.every(s=>Number(s.duration||0)>=45);
        } else if(validBilateral.length){
          maxWeight=Math.max(...validBilateral.map(s=>Number(s.weight)));
          totalSets=validBilateral.length;
          avgReps=Math.round(validBilateral.reduce((sum,s)=>sum+Number(s.reps),0)/totalSets);
          const targetReps=parseInt((e.aiReps||"0").toString().replace(/[^0-9]/,""))||0;
          const isCompound=["press","row","squat","deadlift","lunge","pull"].some(k=>e.name.toLowerCase().includes(k));
          const defaultTarget=isCompound?6:10;
          const effectiveTarget=targetReps>0?targetReps:defaultTarget;
          completedAllReps=validBilateral.every(s=>Number(s.reps||0)>=effectiveTarget);
        } else return;
        exerciseHistory[e.name].push({date:w.dateKey,maxWeight,totalSets,avgReps,completedAllReps,entryType,avgSecs,maxRung,minRung,maxLevel});
      });
    });
    const progressionSummary=Object.entries(exerciseHistory).map(([name,sessions])=>{
      const recent=sessions.slice(-3);
      const latest=recent[recent.length-1];
      if(!latest)return `${name}: no history`;
      const t=latest.entryType||"weight";
      if(t==="bodyweight"){
        const trend=recent.map(s=>`${s.date}: ${s.totalSets}x${s.avgReps}reps`).join(" -> ");
        const note=latest.completedAllReps?"INCREASE REPS or add difficulty":"HOLD reps";
        return `${name} [BODYWEIGHT — reps-only, no weight field]: ${trend} → ACTION: ${note}, target ~${latest.avgReps+(latest.completedAllReps?2:0)} reps`;
      }
      if(t==="rung"){
        const trend=recent.map(s=>`${s.date}: R${s.minRung}-${s.maxRung}×${s.avgSecs}s (${s.totalSets} sets)`).join(" -> ");
        const note=latest.completedAllReps?"HARDER — try one rung lower next time (lower=harder)":"HOLD rung, aim for longer duration";
        return `${name} [PF360 RUNG-based, no weight — lower rung=harder]: ${trend} → ACTION: ${note}`;
      }
      if(t==="leveltimed"){
        const trend=recent.map(s=>`${s.date}: Lv${s.maxLevel}×${s.avgSecs}s (${s.totalSets} sets)`).join(" -> ");
        const note=latest.completedAllReps?"INCREASE LEVEL next time":"HOLD level, aim for longer hold";
        return `${name} [ELEVATE CORE LEVEL-based (1-7) + seconds, no weight]: ${trend} → ACTION: ${note}`;
      }
      if(t==="levelreps"){
        const trend=recent.map(s=>`${s.date}: Lv${s.maxLevel}×${s.avgReps}reps (${s.totalSets} sets)`).join(" -> ");
        const note=latest.completedAllReps?"INCREASE LEVEL next time":"HOLD level, more reps";
        return `${name} [ELEVATE CORE LEVEL-based (1-7) + reps, no weight]: ${trend} → ACTION: ${note}`;
      }
      if(t==="timed"){
        const trend=recent.map(s=>`${s.date}: ${s.totalSets}×${s.avgSecs}s`).join(" -> ");
        const note=latest.completedAllReps?"INCREASE duration ~10-15s":"HOLD duration";
        return `${name} [TIMED — seconds-only, no weight]: ${trend} → ACTION: ${note}`;
      }
      // weight-based (bilateral / unilateral / assisted)
      const trend=recent.map(s=>`${s.date}: ${s.totalSets}x${s.avgReps} @ ${s.maxWeight}lb`).join(" -> ");
      const isCompound=["press","row","squat","deadlift","lunge","pull","dip","chin"].some(k=>name.toLowerCase().includes(k));
      const increment=isCompound?(profile.compoundIncrement||5):(profile.isolationIncrement||2.5);
      // Weights-can-go-down logic: if the user missed reps for 2+ consecutive sessions on this exercise,
      // suggest a small deload (-5/-2.5 lb). One miss = hold. All reps = add. This replaces the old
      // "never go below last weight" floor that trapped the user on a stuck weight indefinitely.
      const missedCurrent=!latest.completedAllReps;
      const prior=recent.length>=2?recent[recent.length-2]:null;
      const missedPrior=prior&&!prior.completedAllReps;
      let suggested,progressNote;
      if(latest.completedAllReps){
        suggested=latest.maxWeight+increment;
        progressNote="INCREASE — hit all reps";
      } else if(missedCurrent&&missedPrior){
        suggested=Math.max(0,latest.maxWeight-increment);
        progressNote=`DELOAD — missed reps 2 sessions in a row; drop ${increment}lb to rebuild`;
      } else {
        suggested=latest.maxWeight;
        progressNote="HOLD — missed reps once; same weight, aim to complete";
      }
      return `${name}: ${trend} → ACTION: ${progressNote}, USE: ${suggested}lb (prior best: ${latest.maxWeight}lb)`;
    }).join("\n");

    const recentSummary=history.slice(0,7).map(w=>{
      const muscles=[...new Set(w.exercises.map(e=>e.muscle))].join(", ");
      const exNames=w.exercises.map(e=>{
        const top=e.sets.filter(s=>s.weight&&s.reps).sort((a,b)=>Number(b.weight)-Number(a.weight))[0];
        return top?`${e.name} (${top.weight}lbx${top.reps})`:e.name;
      }).join(", ");
      return `${w.date}: ${muscles} - ${exNames}`;
    }).join("\n");

    const userContext=buildUserContextFromProfile(profile);

    const difficultExercises=loadDifficultExercises();
    const intensity=intensityLevel;
    const lastSessionExercises=history.length>0?history[0].exercises.map(e=>e.name).filter(Boolean):[];
    const recentThreeExercises=history.length>0?[...new Set(history.slice(0,3).flatMap(w=>w.exercises.map(e=>e.name).filter(Boolean)))]:[];

    // Build usage frequency map across all sessions
    const exerciseUsageCount={};
    history.forEach(w=>w.exercises.forEach(e=>{
      if(e.name)exerciseUsageCount[e.name]=(exerciseUsageCount[e.name]||0)+1;
    }));
    const usageSummary=Object.entries(exerciseUsageCount)
      .sort((a,b)=>b[1]-a[1])
      .map(([name,count])=>`${name} (used ${count}x)`)
      .join(", ");
    // Build list of exercises never done yet, per muscle group
    const neverDone=Object.entries(getMergedLibrary()).map(([muscle,exs])=>{
      const unused=exs.filter(ex=>!exerciseUsageCount[ex]&&muscle!=="Cardio"&&!(unavailableExercises||[]).includes(ex)&&!isExcludedByGym(ex));
      return unused.length?`${muscle}: ${unused.join(", ")}`:null;
    }).filter(Boolean).join("\n");

    // Scale superset pair count and finisher length to the user's time budget (if set).
    // 0 = no cap (default to 5 pairs / 10-15 min finisher). <30 min = 3 pairs / 5 min finisher.
    // 30-45 min = 4 pairs / 7 min finisher. 45+ or 0 = 5 pairs / 10-15 min finisher.
    const budget=parseInt(profile.sessionTimeBudget||0)||0;
    const pairCount=budget===0?5:(budget<30?3:(budget<45?4:5));
    const finisherMin=budget===0?(intensityLevel===2?15:10):(budget<30?5:(budget<45?7:(intensityLevel===2?15:10)));
    const finisherExCount=budget===0?(intensityLevel===2?"4-5":"3-4"):(budget<30?"2-3":(budget<45?"3":(intensityLevel===2?"4-5":"3-4")));
    const supersetRules=`BUILD A SUPERSET-BASED WORKOUT:
⚠ HARD CONSTRAINTS (non-negotiable):
- UNAVAILABLE exercises — NEVER include these under any circumstances, not even as alternatives: ${unavailableExercises.length>0?unavailableExercises.join(", "):"none"}.

SUPERSETS (${pairCount} pairs - A then B back-to-back no rest, then rest between pairs):
- Pair opposing or complementary muscle groups
- SESSION FOCUS: ${activeFocus} — this session emphasizes ${activeFocus==="Push"?"Chest, Shoulders, and Triceps (at least 3 push exercises)":activeFocus==="Pull"?"Back and Biceps (at least 3 pull exercises)":"Legs (at least 3 leg exercises)"}
- No muscle group should be skipped entirely — always include at least 1 exercise from each of: Push muscles (Chest/Shoulders/Triceps), Pull muscles (Back/Biceps), Legs, Core
- MUST include at least 1 core exercise${profile.priorityMuscle?`
- ${profile.priorityMuscle} is a PRIORITY — user wants emphasis on ${profile.priorityMuscle}. Always include at least 1 ${profile.priorityMuscle} exercise regardless of focus day`:""}
- WEIGHT PROGRESSION (CRITICAL — follow exactly): The progression data below shows each exercise with trend, action (INCREASE / HOLD / DELOAD), and a specific "USE: Xlb" target. You MUST use the "USE:" value for every exercise that has one. The three-way rule: all reps hit → add weight; missed reps once → hold at the same weight; missed reps TWO sessions in a row → deload by one increment (compound ${profile.compoundIncrement||5}lb / isolation ${profile.isolationIncrement||2.5}lb) so the user can rebuild. A deload is normal and healthy — do NOT refuse to go below the prior weight when the data says DELOAD. If no history exists: make a reasonable starting estimate based on the exercise type.
- For unilateral exercises left and right are logged separately. Respect the user's dumbbell max from the USER CONTEXT above.
- BODYWEIGHT exercises (Chest Dips, Push-Ups, Pull-Ups, Chin-Ups, Tricep Dips, Bench Dips, Plank, etc.) must have weight set to "bodyweight" — never assign a number weight to these
- TIMED exercises (Plank, Wall Sit, Dead Hang, all Stretching entries): log seconds only, set reps to duration in seconds and weight to "bodyweight"${profile.gymType==="planet-fitness"?`
- TRX exercises (TRX Row, TRX Chest Press, TRX Bicep Curl, TRX Plank, etc.) — treat as bodyweight × reps (or seconds for TRX Plank)
- PF360 RUNG exercises (PF360 Pushup + Climber): user picks a rung 1–5 on the rig (LOWER rung = HARDER) and holds for seconds. Do NOT assign weight; suggest target rung and seconds in the notes/reps field
- ELEVATE CORE LEVEL exercises (Elevate Core Dynamic Plank timed, Elevate Core Scrunch reps-based): user picks level 1–7 (HIGHER level = HARDER). Do NOT assign weight; suggest target level and duration/reps in the notes`:""}
- STRETCHING group: only use stretches as an optional cool-down block AFTER the main workout, never as a superset partner during strength work
- COMBO exercises (dumbbell complexes like "Squat to Press", "Man Maker", "Curl to Press"): these chain 2–4 movements with one dumbbell weight. Use as conditioning finishers or standalone sessions, not as superset partners for isolation work. Weight = the limiting movement's max
- Equipment constraints come from the USER CONTEXT (gym type) above — follow them strictly. If the user's gym has no barbells, substitute Smith Machine or dumbbell versions.
- REP RANGES: compound movements (press, row, squat, deadlift, lunge, pull) target 6-10 reps. Isolation movements (flyes, lateral raise, curl, extension, pushdown, crossover) target 10-15 reps. Never recommend fewer than 8 reps for isolation.
- WEIGHT: always provide a specific weight value for every non-bodyweight exercise — never leave weight blank or omit it
- VARIETY IS CRITICAL: DO NOT use any exercise from the last session. Last session exercises (forbidden): ${lastSessionExercises.length>0?lastSessionExercises.join(", "):"none"}.
${avoidList.length>0?`- REFRESH REQUEST: User has refreshed ${Math.ceil(avoidList.length/10)} time(s) and rejected these exercises — DO NOT use ANY of them: ${avoidList.join(", ")}. Choose completely different exercises.`:""}
- AVOID exercises from the last 3 sessions unless no alternatives exist: ${recentThreeExercises.length>0?recentThreeExercises.join(", "):"none"}.
- EXERCISE USAGE HISTORY (deprioritize high-count exercises, actively choose lower-count or unused exercises): ${usageSummary||"none yet"}.
- The exercise library has 240+ options. You must explore the full list — do not default to the same 20 popular exercises. Choose movements the user has NOT done or has done least.
- NEVER-DONE EXERCISES (PRIORITIZE THESE — pick from this list before repeating anything):\n${neverDone||"All exercises have been tried — use lowest usage count ones."}
- UNAVAILABLE exercises (user's gym does not have this equipment — NEVER suggest these): ${unavailableExercises.length>0?unavailableExercises.join(", "):"none"}.
- NEEDS WORK exercises (user flagged these as difficult — PRIORITIZE including at least 1-2 per session to build proficiency): ${difficultExercises.length>0?difficultExercises.join(", "):"none flagged yet"}.
- Rotate equipment and movement patterns each session (e.g. if cables used for chest last session, use dumbbells or Smith machine this session)

INTENSITY LEVEL: ${intensity===2?"LEVEL 2 — HIGH INTENSITY":"LEVEL 1 — STANDARD"}

ACTIVE REST (between each superset pair):
- User wants cardio built INTO the workout — no time for separate cardio
- After each superset B exercise, prescribe active cardio rest instead of passive rest
- ${intensity===2?"LEVEL 2: Use restSeconds=40. HIGH INTENSITY ONLY — use only the equipment listed below. Jumping Jacks and High Knees always available bodyweight options. No moderate pace.":"LEVEL 1: Use restSeconds=60. Moderate pace — use only equipment listed below."}
- ONLY use equipment from this list (what the user's gym actually has): ${cardioEquipment.join(", ")}. Do NOT suggest any cardio equipment or exercises not on this list.
- Vary the active rest exercise across pairs — never repeat the same one twice
- activeRest field: short instruction e.g. "${intensity===2?"Treadmill sprint 40 sec max effort":"cardio machine moderate pace 60 sec"}"
${intensity===2?`
CONDITIONING SUPERSET (LEVEL 2 MANDATORY):
- Exactly ONE of the ${pairCount} superset pairs must be a conditioning pair where BOTH A and B are high-intensity bodyweight movements
- Examples: Burpees + Jumping Jacks, Jumping Jacks + High Knees, Box Steps + High Knees
- Label this pair's pairNote as "CONDITIONING PAIR — max effort"
- This pair uses restSeconds=40 same as others`:""}

FINISHER (${finisherMin}-min circuit to spike heart rate):
- ${finisherExCount} exercises back-to-back with minimal rest
- ${intensity===2?"LEVEL 2: Push hard — sprints, burpees, battle movements. Max effort throughout.":"Use cardio machines or bodyweight available at the user's gym (per USER CONTEXT above)."}

Respond ONLY with valid JSON in this exact format (no other text):
{"focus":"e.g. Push/Pull Day","rationale":"1-2 sentences why","supersets":[{"pair":1,"restSeconds":${intensity===2?40:60},"activeRest":"${intensity===2?"Treadmill sprint 40 sec":"cardio machine 60 sec moderate pace"}","a":{"name":"exact name from list","muscle":"exact group","sets":3,"reps":"8-12","weight":"e.g. 135lb","tip":"coaching tip with weight rationale"},"b":{"name":"exact name from list","muscle":"exact group","sets":3,"reps":"8-12","weight":"e.g. 45lb","tip":"coaching tip"}}],"finisher":{"name":"${finisherMin}-Min Finisher","exercises":[{"name":"exact name from list","muscle":"exact group","duration":"40 sec","rest":"20 sec","tip":"tip"}]}}
NOTE: build exactly ${pairCount} superset pairs in the "supersets" array (one object per pair, with pair numbers 1..${pairCount}).`;

    const prompt=history.length===0
      ?`New user starting out. Build a beginner full-body superset workout appropriate for their gym (see USER CONTEXT).\n${userContext}\nKNOWN exercises (prefer these, but you may suggest real exercises not on this list):\n${exerciseList}\n\n${supersetRules}`
      :`Recent workouts:\n${recentSummary}\n\nEXERCISE PROGRESSION DATA:\n${progressionSummary}\n\n${userContext}\n\nKNOWN exercises (prefer these, but you may suggest any real gym exercise not on this list — it will be added automatically):\n${exerciseList}\n\n${supersetRules}`;

    try{
      const res=await fetch("https://api.anthropic.com/v1/messages",{method:"POST",headers:apiHeaders(),
        body:JSON.stringify({model:"claude-sonnet-4-6",max_tokens:4096,messages:[{role:"user",content:prompt}]})});
      const data=await res.json();
      if(data.error){setAiPlan({focus:"API Error",rationale:data.error.message||"API error. Check your key.",supersets:[]});setAiLoading(false);return;}
      const rawText=data.content?.map(b=>b.text||"").join("")||"";
      const jsonStr=extractJsonObject(rawText);
      if(!jsonStr){setAiPlan({focus:"Parse Error",rationale:"Could not read AI response (it may have been cut off). Try again.",supersets:[]});setAiLoading(false);return;}
      const parsed=JSON.parse(jsonStr);
      setAiPlan(parsed);
    }catch(err){setAiPlan({focus:"Error",rationale:`Something went wrong: ${err.message}. Please try again.`,supersets:[]});}
    }catch(outerErr){setAiError(`Error: ${outerErr.message}. Please try again.`);}
    setAiLoading(false);
  };

  const refreshAiRecommendation=async()=>{
    // Accumulate ALL exercises seen across every refresh this session
    const currentExercises=[];
    if(aiPlan?.supersets){aiPlan.supersets.forEach(ss=>{if(ss.a?.name)currentExercises.push(ss.a.name);if(ss.b?.name)currentExercises.push(ss.b.name);});}
    if(aiPlan?.finisher?.exercises){aiPlan.finisher.exercises.forEach(ex=>{if(ex.name)currentExercises.push(ex.name);});}
    const combined=[...new Set([...allRefusedExercises,...currentExercises])];
    setAllRefusedExercises(combined);
    await getAiRecommendation(combined, focusOverride);
  };

  const totalWorkouts=history.length;
  const muscleCount={};
  history.forEach(w=>{
    const musclesThisSession=new Set(w.exercises.map(e=>e.muscle).filter(m=>m&&m!=="Cardio"&&m!=="Finisher"));
    musclesThisSession.forEach(m=>{muscleCount[m]=(muscleCount[m]||0)+1;});
  });
  const topMuscle=Object.entries(muscleCount).sort((a,b)=>b[1]-a[1])[0]?.[0]||"–";

  return(
    <>
      <style>{css}</style>
      {pendingHashKey&&(
        <div className="key-modal-overlay">
          <div className="key-modal">
            <div className="key-modal-title" style={{color:apiKey?"var(--accent2)":"var(--accent)"}}>{apiKey?"⚠ REPLACE SAVED KEY?":"API KEY FROM LINK"}</div>
            <div className="key-modal-desc" style={{marginBottom:14,lineHeight:1.5}}>
              {apiKey?(
                <>This link contains an API key that would <b>replace your currently saved key</b>. Only accept if the link came from a source you trust. Malicious links can trick you into switching to someone else's API key — your workout data would then be sent to their account.</>
              ):(
                <>This link contains an API key for the AI features. Save it to this device? Only accept if the link came from a source you trust.</>
              )}
            </div>
            <div style={{fontFamily:"'IBM Plex Mono',monospace",fontSize:12,color:"var(--muted)",background:"var(--surface2)",padding:"8px 10px",borderRadius:4,marginBottom:14,wordBreak:"break-all"}}>Key starts: <b style={{color:"var(--text)"}}>{pendingHashKey.slice(0,12)}…</b></div>
            <button className="btn btn-accent" style={{width:"100%",padding:14}} onClick={acceptPendingHashKey}>{apiKey?"REPLACE KEY":"SAVE & USE THIS KEY"}</button>
            <button style={{width:"100%",padding:12,marginTop:8,background:"none",border:"1px solid var(--border)",borderRadius:6,color:"var(--muted)",fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:2,cursor:"pointer"}} onClick={rejectPendingHashKey}>CANCEL — DON'T USE THIS KEY</button>
            <div className="key-note" style={{marginTop:12}}>LINK KEYS ARE A COMMON PHISHING VECTOR · CONFIRM THE SENDER</div>
          </div>
        </div>
      )}
      {!pendingHashKey&&((!apiKey&&!keySkipped)||showKeyModal)&&<ApiKeyModal onSave={handleSaveKey} hasKey={!!apiKey} builtIn={!!apiKey&&apiKey===builtInKey()&&!loadApiKey()} onRemove={handleRemoveKey} onClose={handleCloseKeyModal} onSkip={handleSkipKey}/>}
      {pendingAiAction&&<AIConsentModal trigger={pendingAiAction.type} onAccept={handleAcceptAiConsent} onCancel={handleCancelAiConsent}/>}
      {showProfileModal&&<ProfileModal profile={profile} onSave={handleSaveProfile} onClose={()=>setShowProfileModal(false)} onReset={handleResetProfile}/>}
      {showCardioModal&&<CardioEquipmentModal selected={cardioEquipment} onSave={list=>{setCardioEquipment(list);}} onClose={()=>setShowCardioModal(false)} gymType={profile.gymType}/>}
      {showDataModal&&<DataModal onClose={()=>setShowDataModal(false)} onImportDone={()=>{setHistory(loadHistory());setShowDataModal(false);}}/>}
      {showPlaylistModal&&<PlaylistModal playlists={playlists} activePlaylist={activePlaylist} onSave={(list,active)=>{setPlaylists(list);setActivePlaylist(active);savePlaylists(list);saveActivePlaylist(active);}} onClose={()=>setShowPlaylistModal(false)}/>}
      <div className="app">
        <div className="header">
          <div className="header-top">
            <div className="logo">90STRONG</div>
            <div className="logo-sub">Workout Tracker</div>
            <div style={{marginLeft:"auto",display:"flex",alignItems:"center",gap:4,flexWrap:"wrap",justifyContent:"flex-end"}}>
              <button className="header-key" style={{marginLeft:0,fontSize:12,fontFamily:"IBM Plex Mono",letterSpacing:1}} title="Set Bodyweight" onClick={handleSetBodyweight}>{(()=>{const bw=profile.bodyweight||loadBodyweight();if(!bw||bw<=0)return"BW";const str=String(bw);return`${str} BW`;})()}</button>
              <button className="header-key" style={{marginLeft:0,fontSize:12,fontFamily:"IBM Plex Mono",letterSpacing:1,color:intensityLevel===1?"var(--muted)":intensityLevel===2?"var(--accent)":"var(--accent2)",fontWeight:"bold"}} title={intensityLevel===1?"Mode: L1 Standard AI — tap to change":intensityLevel===2?"Mode: L2 High-Intensity AI — tap to change":"Mode: L3 Circuit (no AI) — tap to change"} onClick={()=>{const nl=intensityLevel===3?1:intensityLevel+1;const wasL3=intensityLevel===3;setIntensityLevel(nl);saveIntensityLevel(nl);if(nl===3)setTab("lvl3");else if(wasL3&&tab==="lvl3")setTab("log");}}>LVL{intensityLevel}</button>
              <button className="header-key" style={{marginLeft:0,opacity:playlists.length>0?1:0.35}} title="Playlists" onClick={()=>setShowPlaylistModal(true)}>🎵</button>
              <button className="header-key" style={{marginLeft:0}} title="Backup & Restore" onClick={()=>setShowDataModal(true)}>💾</button>
              <button className="header-key" style={{marginLeft:0}} title="Cardio Equipment" onClick={()=>setShowCardioModal(true)}>🏃</button>
              <button className="header-key" style={{marginLeft:0}} title="Your Profile (AI tuning)" onClick={()=>setShowProfileModal(true)}>👤</button>
              <button className="header-key" style={{marginLeft:0}} title="Update API Key" onClick={()=>setShowKeyModal(true)}>⚙</button>
            </div>
          </div>
          <div className="date-badge">{today()}</div>
        </div>

        <div className="nav">
          {(()=>{
            const isL3=intensityLevel===3;
            // Tab labels are tight at 7 entries on a 360-390px phone — HISTORY and AI REC
            // used to ellipsize. HIST + AI are both common gym-app abbreviations and the
            // generate button inside the AI tab still says "AI REC".
            const tabs=[["about","ABOUT"],["help","HELP"],["log","LOG"],["history","HIST"],["progress","GAINS"]];
            if(!isL3)tabs.push(["ai","AI"]);
            tabs.push(["play","PLAY"]);
            if(isL3)tabs.push(["lvl3","LVL3"]);
            return tabs.map(([id,label])=>(
              <button key={id} className={`nav-btn ${tab===id?"active":""}`} onClick={()=>setTab(id)}>{label}</button>
            ));
          })()}
        </div>

        {tab==="log"&&(
          <div className="section">
            {intensityLevel!==3&&(()=>{
              const running=sessionTiming&&sessionTiming.startTime&&!sessionTiming.endTime;
              const stopped=sessionTiming&&sessionTiming.endTime;
              const now=Date.now();
              const elapsed=running?Math.floor((now-sessionTiming.startTime)/1000):(stopped?Math.floor((sessionTiming.endTime-sessionTiming.startTime)/1000):0);
              // Estimated total: sum of (sets × (45s work + rest)) + 2min buffer
              const restSec=intensityLevel===2?40:60;
              const totalSets=exercises.reduce((s,e)=>s+(e.sets?e.sets.length:0),0);
              const est=totalSets>0?totalSets*(45+restSec)+120:null;
              const restRemaining=restTimer?Math.max(0,Math.ceil((restTimer.endTime-now)/1000)):0;
              return(
                <div className="session-timer">
                  {!sessionTiming&&(
                    <button className="btn btn-accent session-timer-start" onClick={startSession}>▶ START SESSION TIMER</button>
                  )}
                  {sessionTiming&&(
                    <>
                      <div className="session-timer-row">
                        <div className="session-timer-stat">
                          <div className="session-timer-label">{running?"ELAPSED":"TOTAL"}</div>
                          <div className="session-timer-value" style={{color:running?"var(--accent)":"var(--muted)"}}>{formatDuration(elapsed)}</div>
                        </div>
                        {est!==null&&(()=>{
                          const budgetMin=parseInt(profile.sessionTimeBudget||0)||0;
                          const estMin=Math.round(est/60);
                          const overBudget=budgetMin>0&&estMin>budgetMin;
                          return(
                            <div className="session-timer-stat">
                              <div className="session-timer-label">EST{budgetMin>0?` / BUDGET`:""}</div>
                              <div className="session-timer-value" style={{color:overBudget?"#e8a13a":"var(--muted)"}}>{formatDuration(est)}{budgetMin>0?` / ${budgetMin}m`:""}</div>
                            </div>
                          );
                        })()}
                        <div className="session-timer-actions">
                          {running&&!restTimer&&(
                            <button className="session-timer-btn rest" onClick={startRestTimer}>REST {restSec}s</button>
                          )}
                          {running&&(
                            <button className="session-timer-btn stop" onClick={stopSession}>■ STOP</button>
                          )}
                          {stopped&&(
                            <button className="session-timer-btn reset" onClick={resetSession}>RESET</button>
                          )}
                        </div>
                      </div>
                      {restTimer&&(
                        <div className="session-rest-bar">
                          <div className="session-rest-countdown">⏳ REST: {restRemaining}s</div>
                          <button className="session-timer-btn" onClick={cancelRestTimer}>SKIP</button>
                        </div>
                      )}
                      {restDoneFlash&&(
                        <div className="session-rest-done" onClick={()=>setRestDoneFlash(false)}>
                          <div style={{fontFamily:"Bebas Neue",fontSize:22,letterSpacing:2}}>⚡ REST DONE — GO</div>
                          <div style={{fontFamily:"'IBM Plex Mono',monospace",fontSize:12,marginTop:2,opacity:0.8}}>tap to dismiss</div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })()}
            {wasRestoredFromDraft&&exercises.length>0&&!loadedFromAI&&<div style={{fontFamily:"IBM Plex Mono",fontSize:12,letterSpacing:1,color:"var(--muted)",textAlign:"center",padding:"4px 0"}}>⟳ SESSION RESTORED</div>}
            {loadedFromAI&&exercises.length>0&&<div className="ai-badge">🤖 AI Plan loaded — tap ⇄ to swap if a machine is taken</div>}
            {loadedFromAI&&!manualAdd&&<button className="btn btn-ghost" style={{width:"100%",marginBottom:10,minHeight:44,padding:"12px 14px"}} onClick={()=>setManualAdd(true)}>+ Add an exercise to this plan</button>}
            {(!loadedFromAI||manualAdd)&&(
              <>
                <div className="section-label">Add Exercise</div>
                <label className="scan-btn" style={{cursor:scanLoading?"not-allowed":"pointer",opacity:scanLoading?0.4:1}}>
                  {/* Native: capture="environment" makes Capacitor open the camera. Without it the
                      Android WebView only offers the file picker (gallery). The web build keeps the
                      browser's own camera-or-gallery chooser. */}
                  <input type="file" accept="image/*" capture={isNativeApp()?"environment":undefined} style={{display:"none"}} onChange={handlePhotoScan} disabled={scanLoading}/>
                  📷 <span>SCAN MACHINE</span>
                </label>
                {scanLoading&&<div className="scan-loading"><div className="scan-spinner"/><div className="scan-loading-text">IDENTIFYING EQUIPMENT...</div></div>}
                {scanResult&&!scanLoading&&(
                  <div className="scan-result">
                    <div className="scan-result-icon">{scanResult.identified?"✅":"❓"}</div>
                    <div className="scan-result-body">
                      {scanResult.identified
                        ?<><div className="scan-result-label">Identified</div><div className="scan-result-text">{scanResult.identified} → {scanResult.exercise}</div><div className="scan-result-sub">{scanResult.note}</div></>
                        :<><div className="scan-result-label">Not Recognized</div><div className="scan-result-text" style={{color:"var(--muted)"}}>{scanResult.note}</div></>
                      }
                    </div>
                    <button className="scan-dismiss" onClick={()=>setScanResult(null)}>×</button>
                  </div>
                )}
                {(()=>{
                  // Picker uses gym-filtered library. State is kept in sync by the useEffect above,
                  // so by the time the user taps ADD, selectedMuscle/selectedExercise are already valid.
                  const _gymExcl=buildGymExclusionSet(profile.gymType,getMergedLibrary());
                  const _pickerLib=Object.fromEntries(Object.entries(getMergedLibrary()).map(([m,exs])=>[m,exs.filter(ex=>!_gymExcl.has(ex))]).filter(([m,exs])=>exs.length>0));
                  const _availableMuscles=MUSCLE_GROUPS.filter(m=>_pickerLib[m]&&_pickerLib[m].length>0);
                  const _exs=_pickerLib[selectedMuscle]||[];
                  return(<>
                    <div className="row" style={{marginBottom:8}}>
                      <select className="input" value={_availableMuscles.includes(selectedMuscle)?selectedMuscle:(_availableMuscles[0]||"Chest")} onChange={e=>{const next=e.target.value;setSelectedMuscle(next);setSelectedExercise((_pickerLib[next]||[""])[0]);setScanResult(null);}}>
                        {_availableMuscles.map(m=><option key={m}>{m}</option>)}
                      </select>
                    </div>
                    <div className="row" style={{marginBottom:12}}>
                      <select className="input" value={_exs.includes(selectedExercise)?selectedExercise:(_exs[0]||"")} onChange={e=>{setSelectedExercise(e.target.value);setScanResult(null);}}>
                        {_exs.map(ex=><option key={ex}>{ex}</option>)}
                      </select>
                      <button className="btn btn-accent" onClick={addExercise}>ADD</button>
                    </div>
                  </>);
                })()}
              </>
            )}
            {exercises.length>0&&(
              <>
                {!loadedFromAI&&<hr className="divider"/>}
                <div className="section-label">{loadedFromAI?"Today's Plan":"Today's Session"}</div>
                {exercises.map((ex,i)=>{
                  const prevEx=exercises[i-1];
                  const isNewGroup=!prevEx||prevEx.superset!==ex.superset;
                  const isFinisher=ex.superset==="finisher";
                  return(
                    <div key={ex.id}>
                      {isNewGroup&&ex.superset&&!isFinisher&&(
                        <div style={{fontFamily:"IBM Plex Mono",fontSize:12,letterSpacing:3,color:"var(--accent)",textTransform:"uppercase",margin:"14px 0 6px",display:"flex",alignItems:"center",gap:8}}>
                          <span>Superset {ex.superset}</span>
                          <span style={{flex:1,borderTop:"1px solid var(--border)"}}/>
                          <span style={{color:"var(--muted)"}}>A then B, no rest between</span>
                        </div>
                      )}
                      {isNewGroup&&isFinisher&&(
                        <div style={{fontFamily:"IBM Plex Mono",fontSize:12,letterSpacing:3,color:"var(--accent2)",textTransform:"uppercase",margin:"14px 0 6px",display:"flex",alignItems:"center",gap:8}}>
                          <span>🔥 FINISHER</span>
                          <span style={{flex:1,borderTop:"1px solid var(--border)"}}/>
                          <span style={{color:"var(--muted)"}}>spike your heart rate</span>
                        </div>
                      )}
                      {ex.superset&&!isFinisher&&(
                        <div style={{fontFamily:"Bebas Neue",fontSize:14,color:ex.supersetLabel==="A"?"var(--accent)":"var(--muted)",letterSpacing:2,marginBottom:3}}>
                          {ex.supersetLabel==="A"?"A — DO FIRST":"B — DO SECOND"}
                        </div>
                      )}
                      <ExerciseCard exercise={ex} history={history} onChange={u=>updateExercise(ex.id,u)} onRemove={()=>removeExercise(ex.id)} allowSwap workoutNames={exercises.map(e=>e.name)} onSwapContinue={(trimmed,added)=>continueWithSwap(ex.id,trimmed,added)} onMoveUp={()=>moveExercise(ex.id,"up")} onMoveDown={()=>moveExercise(ex.id,"down")} canMoveUp={i>0} canMoveDown={i<exercises.length-1} exerciseTiming={intensityLevel!==3&&sessionTiming&&sessionTiming.exerciseTimes?sessionTiming.exerciseTimes[ex.id]:null}/>
                      {ex.supersetLabel==="B"&&ex.restSeconds&&<RestTimer seconds={ex.restSeconds} activeRest={ex.activeRest||null}/>}
                    </div>
                  );
                })}
                <div style={{marginBottom:10}}><textarea className="note-input" rows={2} placeholder="Session notes (optional)..." value={note} onChange={e=>setNote(e.target.value)}/></div>
                <button className="btn btn-accent" style={{width:"100%",padding:16,minHeight:52,fontSize:14}} onClick={saveWorkout}>SAVE WORKOUT</button>
              </>
            )}
            {exercises.length===0&&!scanLoading&&!scanResult&&(
              <div className="empty-state"><span className="empty-icon">🏋</span>Snap a photo to auto-fill, select manually above,<br/>or get an AI plan from the AI REC tab.</div>
            )}
          </div>
        )}

        {tab==="history"&&(
          <div className="section">
            {saveInfoFlash&&(
              <div onClick={()=>setSaveInfoFlash("")} style={{background:"var(--surface)",border:"1px solid var(--accent2)",borderRadius:6,padding:"10px 12px",marginBottom:16,cursor:"pointer",fontFamily:"IBM Plex Mono,monospace",fontSize:12,color:"var(--text)",lineHeight:1.4}}>
                ℹ {saveInfoFlash} <span style={{color:"var(--muted)",marginLeft:8}}>tap to dismiss</span>
              </div>
            )}
            <div className="stat-row">
              <div className="stat-box"><div className="stat-val">{totalWorkouts}</div><div className="stat-lbl">{totalWorkouts===1?"Workout":"Workouts"}</div></div>
              <div className="stat-box"><div className="stat-val">{Object.keys(muscleCount).length}</div><div className="stat-lbl">{Object.keys(muscleCount).length===1?"Muscle":"Muscles"}</div></div>
              <div className="stat-box"><div className="stat-val" style={{fontSize:16,paddingTop:6}}>{topMuscle}</div><div className="stat-lbl">Top Focus</div></div>
            </div>
            {history.length===0
              ?<div className="empty-state"><span className="empty-icon">📋</span>No workouts logged yet.<br/>Head to LOG to start.</div>
              :history.map(entry=><HistoryItem key={entry.id} entry={entry} onDelete={id=>{const updated=history.filter(h=>h.id!==id);saveHistory(updated);setHistory(updated);}}/>)
            }
          </div>
        )}

        {tab==="progress"&&<ProgressTab history={history}/>}

        {tab==="ai"&&(
          <div className="section">
            <div className="section-label">AI Recommendation</div>
            <div style={{display:"flex",gap:6,marginBottom:10}}>
              {["Auto","Push","Pull","Legs"].map(f=>(
                <button key={f} onClick={()=>setFocusOverride(f==="Auto"?null:f)}
                  style={{flex:1,padding:"8px 4px",fontFamily:"IBM Plex Mono",fontSize:12,letterSpacing:1,
                    cursor:"pointer",borderRadius:6,border:"1px solid",
                    borderColor:(f==="Auto"?focusOverride===null:focusOverride===f)?"var(--accent)":"var(--border)",
                    background:(f==="Auto"?focusOverride===null:focusOverride===f)?"rgba(188,255,0,0.1)":"none",
                    color:(f==="Auto"?focusOverride===null:focusOverride===f)?"var(--accent)":"var(--muted)"}}>
                  {f==="Auto"?`AUTO (${autoFocus})`:f.toUpperCase()}
                </button>
              ))}
            </div>
            <button className="btn btn-accent" style={{width:"100%",padding:14,marginBottom:16}} onClick={()=>getAiRecommendation([],focusOverride)} disabled={aiLoading}>
              {aiLoading?"ANALYZING...":"BUILD MY NEXT WORKOUT"}
            </button>
            {aiLoading&&(
              <div className="ai-panel">
                <div className="ai-label"><div className="ai-dot"/> ANALYZING YOUR HISTORY</div>
                <div className="ai-skeleton">{[80,100,60,90,70,85].map((w,i)=><div key={i} className="skeleton-line" style={{width:`${w}%`,animationDelay:`${i*0.1}s`}}/>)}</div>
              </div>
            )}
            {aiPlan&&!aiLoading&&(
              <>
                <div className="ai-panel">
                  <div className="ai-label"><div className="ai-dot"/> PLAN READY</div>
                  <div className="plan-focus">{aiPlan.focus}</div>
                  <div style={{fontFamily:"IBM Plex Sans",fontSize:13,color:"var(--muted)",lineHeight:1.5}}>{aiPlan.rationale}</div>
                </div>

                {aiPlan.supersets?.map((ss,i)=>(
                  <div key={i} style={{marginBottom:14}}>
                    <div style={{fontFamily:"IBM Plex Mono",fontSize:12,letterSpacing:3,color:"var(--accent)",textTransform:"uppercase",marginBottom:6}}>
                      Superset {ss.pair} — A then B, no rest between
                    </div>
                    <div className="plan-exercise" style={{borderLeft:"3px solid var(--accent)",marginBottom:4}}>
                      <div className="plan-ex-header">
                        <div style={{flex:1}}>
                          <span style={{fontFamily:"Bebas Neue",fontSize:14,color:"var(--accent)",marginRight:6}}>A</span>
                          <span className="plan-ex-name">{ss.a?.name}</span>
                          <div className="plan-ex-muscle" style={{marginLeft:20}}>{ss.a?.muscle}</div>
                        </div>
                        <div style={{display:"flex",alignItems:"center",gap:6}}>
                          <PlanUnavailableFlag name={ss.a?.name}/>
                          <div className="plan-ex-detail">{ss.a?.sets}x{ss.a?.reps}{ss.a?.weight?` @ ${ss.a.weight}`:""}</div>
                        </div>
                      </div>
                      {ss.a?.tip&&<div className="plan-rationale">{ss.a.tip}</div>}
                    </div>
                    <div className="plan-exercise" style={{borderLeft:"3px solid var(--muted)",marginBottom:4}}>
                      <div className="plan-ex-header">
                        <div style={{flex:1}}>
                          <span style={{fontFamily:"Bebas Neue",fontSize:14,color:"var(--muted)",marginRight:6}}>B</span>
                          <span className="plan-ex-name">{ss.b?.name}</span>
                          <div className="plan-ex-muscle" style={{marginLeft:20}}>{ss.b?.muscle}</div>
                        </div>
                        <div style={{display:"flex",alignItems:"center",gap:6}}>
                          <PlanUnavailableFlag name={ss.b?.name}/>
                          <div className="plan-ex-detail">{ss.b?.sets}x{ss.b?.reps}{ss.b?.weight?` @ ${ss.b.weight}`:""}</div>
                        </div>
                      </div>
                      {ss.b?.tip&&<div className="plan-rationale">{ss.b.tip}</div>}
                    </div>
                    <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",letterSpacing:1,padding:"6px 10px",background:"var(--surface2)",borderRadius:4,textAlign:"center"}}>
                      ⏱ REST {ss.restSeconds||75}s after completing both exercises
                    </div>
                  </div>
                ))}

                {aiPlan.finisher?.exercises?.length>0&&(
                  <div style={{marginBottom:14}}>
                    <div style={{fontFamily:"IBM Plex Mono",fontSize:12,letterSpacing:3,color:"var(--accent2)",textTransform:"uppercase",marginBottom:6}}>
                      🔥 {aiPlan.finisher.name||"10-Min Finisher"} — spike your heart rate
                    </div>
                    {aiPlan.finisher.exercises.map((ex,i)=>(
                      <div key={i} className="plan-exercise" style={{borderLeft:"3px solid var(--accent2)",marginBottom:4}}>
                        <div className="plan-ex-header">
                          <div style={{flex:1}}><div className="plan-ex-name">{ex.name}</div><div className="plan-ex-muscle">{ex.muscle}</div></div>
                          <div style={{display:"flex",alignItems:"center",gap:6}}>
                            <PlanUnavailableFlag name={ex.name}/>
                            <div className="plan-ex-detail">{ex.duration}{ex.rest?` / ${ex.rest} rest`:""}</div>
                          </div>
                        </div>
                        {ex.tip&&<div className="plan-rationale">{ex.tip}</div>}
                      </div>
                    ))}
                  </div>
                )}

                {!aiPlan.supersets&&(aiPlan.exercises||[]).map((ex,i)=>(
                  <div key={i} className="plan-exercise">
                    <div className="plan-ex-header">
                      <div><div className="plan-ex-name">{ex.name}</div><div className="plan-ex-muscle">{ex.muscle}</div></div>
                      <div className="plan-ex-detail">{ex.sets}x{ex.reps}{ex.weight?` @ ${ex.weight}`:""}</div>
                    </div>
                    {ex.tip&&<div className="plan-rationale">{ex.tip}</div>}
                  </div>
                ))}

                {(aiPlan.supersets?.length>0||aiPlan.exercises?.length>0)&&(
                  <>
                    <button className="load-workout-btn" onClick={loadPlanIntoLog}>START THIS WORKOUT →</button>
                    <button onClick={refreshAiRecommendation} disabled={aiLoading} style={{width:"100%",padding:"10px",marginTop:8,background:"none",border:"1px solid var(--border)",borderRadius:8,color:"var(--muted)",fontFamily:"IBM Plex Mono",fontSize:12,letterSpacing:2,cursor:"pointer"}}>↺ DIFFERENT EXERCISES</button>
                  </>
                )}

                {!aiPlan.supersets&&!aiPlan.exercises?.length&&(
                  <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--danger)",padding:"12px 0"}}>No exercises returned. Try tapping BUILD MY NEXT WORKOUT again.</div>
                )}
              </>
            )}
            {aiError&&!aiLoading&&(
              <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--danger)",padding:"16px 0",textAlign:"center"}}>{aiError}</div>
            )}
            {!aiPlan&&!aiLoading&&!aiError&&(
              <div className="empty-state"><span className="empty-icon">🤖</span>Claude will analyze your history and build<br/>a superset-based workout plan tuned to your profile.</div>
            )}
          </div>
        )}
        {tab==="lvl3"&&(
          <div className="content">
            <div style={{fontFamily:"Bebas Neue",fontSize:22,letterSpacing:2,color:"var(--accent)",marginBottom:4}}>LVL3 · CIRCUITS</div>
            <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginBottom:16,lineHeight:1.5}}>Build a circuit from exercises across your videos. Continuous flow, tracked over time.</div>

            {lvl3View==="list"&&(<>
              <button className="btn btn-accent" style={{width:"100%",marginBottom:14}} onClick={startNewLvl3Session} disabled={lvl3Pool.length===0}>+ NEW CIRCUIT SESSION</button>
              {lvl3Pool.length===0&&<div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",textAlign:"center",padding:"20px",lineHeight:1.6}}>No exercises yet.<br/>Add exercises to your videos in PLAY, then start a circuit here.</div>}
              {lvl3Pool.length>0&&<div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginBottom:14}}>Pool: {lvl3Pool.length} {lvl3Pool.length===1?"exercise":"exercises"} across {new Set(lvl3Pool.map(p=>p.sourceVideoId)).size} {new Set(lvl3Pool.map(p=>p.sourceVideoId)).size===1?"video":"videos"}</div>}

              <div className="section-label">Past Sessions</div>
              {lvl3Sessions.length===0&&<div style={{textAlign:"center",padding:"20px",color:"var(--muted)",fontFamily:"IBM Plex Mono",fontSize:12}}>No sessions yet.</div>}
              {lvl3Sessions.map(s=>{
                const done=s.entries.filter(e=>e.done).length;
                const date=new Date(s.ts).toLocaleDateString("en-US",{month:"short",day:"numeric"});
                return(
                <div key={s.id} className="lvl3-session-card" onClick={()=>setLvl3ViewingSession(lvl3ViewingSession&&lvl3ViewingSession.id===s.id?null:s)}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                    <div>
                      <div style={{fontFamily:"Bebas Neue",fontSize:16,color:"var(--accent)",letterSpacing:1}}>{date}</div>
                      <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginTop:2}}>{s.entries.length} {s.entries.length===1?"exercise":"exercises"} · {done} logged</div>
                    </div>
                    <button onClick={e=>{e.stopPropagation();deleteLvl3Session(s.id);}} className="vid-card-btn danger" title="Delete">✕</button>
                  </div>
                  {lvl3ViewingSession&&lvl3ViewingSession.id===s.id&&<div className="lvl3-session-detail">
                    {s.entries.map(e=>(
                      <div key={e.id} className="lvl3-detail-row">
                        <div style={{flex:1}}>
                          <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--text)"}}>{e.name}</div>
                          <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginTop:1}}>from {e.sourceVideoName}</div>
                        </div>
                        <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:e.done?"var(--accent)":"var(--muted)"}}>
                          {e.done?`${e.weight?e.weight+"lb × ":""}${e.reps||"–"} reps`:"skipped"}
                        </div>
                      </div>
                    ))}
                  </div>}
                </div>
                );
              })}
            </>)}

            {lvl3View==="build"&&lvl3Draft&&(<>
              <div className="section-label">Building Session ({lvl3Draft.entries.length})</div>
              {lvl3Draft.entries.length===0&&<div style={{color:"var(--muted)",fontFamily:"IBM Plex Mono",fontSize:12,padding:"10px 0",fontStyle:"italic"}}>Pick exercises from the pool below.</div>}
              {lvl3Draft.entries.map((e,i)=>(
                <div key={e.id} className="lvl3-draft-row">
                  <span style={{color:"var(--muted)",fontSize:12,fontFamily:"IBM Plex Mono",marginRight:6}}>#{i+1}</span>
                  <div style={{flex:1,minWidth:0}}>
                    <div className="lvl3-draft-name">{e.name}</div>
                    <div className="lvl3-draft-src">{e.sourceVideoName}</div>
                  </div>
                  <button className="vid-card-btn" onClick={()=>moveLvl3Entry(e.id,"up")} disabled={i===0} style={{opacity:i===0?0.3:1}} title="Move up">▲</button>
                  <button className="vid-card-btn" onClick={()=>moveLvl3Entry(e.id,"down")} disabled={i===lvl3Draft.entries.length-1} style={{opacity:i===lvl3Draft.entries.length-1?0.3:1}} title="Move down">▼</button>
                  <button className="vid-card-btn danger" onClick={()=>removeFromLvl3Draft(e.id)} title="Remove">✕</button>
                </div>
              ))}
              <div style={{display:"flex",gap:6,marginTop:12,marginBottom:18}}>
                <button className="btn btn-accent" style={{flex:1}} onClick={startLvl3Workout} disabled={lvl3Draft.entries.length===0}>START WORKOUT →</button>
                <button style={{background:"none",border:"1px solid var(--border)",borderRadius:6,color:"var(--muted)",padding:"10px 16px",fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:2,cursor:"pointer"}} onClick={cancelLvl3Draft}>CANCEL</button>
              </div>
              <div className="section-label">Exercise Pool</div>
              {(()=>{
                // group pool by video
                const bySource={};
                lvl3Pool.forEach(p=>{if(!bySource[p.sourceVideoId])bySource[p.sourceVideoId]={name:p.sourceVideoName,items:[]};bySource[p.sourceVideoId].items.push(p);});
                return Object.entries(bySource).map(([sid,grp])=>(
                  <div key={sid} className="lvl3-pool-group">
                    <div className="lvl3-pool-src">{grp.name}</div>
                    {grp.items.map(item=>(
                      <button key={item.exerciseId} className="lvl3-pool-item" onClick={()=>addToLvl3Draft(item)}>
                        <span>{item.name}</span>
                        <span style={{color:"var(--accent)",fontSize:14,marginLeft:6}}>+</span>
                      </button>
                    ))}
                  </div>
                ));
              })()}
            </>)}

            {lvl3View==="workout"&&lvl3Draft&&(<>
              <div className="section-label">Workout In Progress</div>
              <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginBottom:12}}>Log each exercise as you finish it. Tap DONE to mark complete.</div>
              {lvl3Draft.entries.map((e,i)=>(
                <div key={e.id} className={"lvl3-workout-row"+(e.done?" done":"")}>
                  <div className="lvl3-workout-header">
                    <span style={{color:"var(--muted)",fontSize:12,fontFamily:"IBM Plex Mono",marginRight:8}}>#{i+1}</span>
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{fontFamily:"'IBM Plex Sans',sans-serif",fontSize:13,fontWeight:600,color:e.done?"var(--muted)":"var(--text)",textDecoration:e.done?"line-through":"none"}}>{e.name}</div>
                      <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginTop:1}}>from {e.sourceVideoName}</div>
                    </div>
                  </div>
                  <div className="lvl3-workout-inputs">
                    <input className="set-input" type="number" inputMode="decimal" placeholder="lb" value={e.weight} onChange={ev=>updateLvl3Entry(e.id,{weight:ev.target.value})} style={{maxWidth:70}} disabled={e.done}/>
                    <span className="set-label" style={{fontSize:12}}>LB</span>
                    <input className="set-input" type="number" inputMode="numeric" placeholder="reps" value={e.reps} onChange={ev=>updateLvl3Entry(e.id,{reps:ev.target.value})} style={{maxWidth:70}} disabled={e.done}/>
                    <span className="set-label" style={{fontSize:12}}>REPS</span>
                    {!e.done?(
                      <button className="btn btn-accent" style={{marginLeft:"auto",padding:"6px 12px",fontSize:12,letterSpacing:2}} onClick={()=>updateLvl3Entry(e.id,{done:true})}>DONE</button>
                    ):(
                      <button style={{marginLeft:"auto",background:"none",border:"1px solid var(--border)",borderRadius:4,color:"var(--muted)",padding:"6px 10px",fontSize:12,letterSpacing:2,cursor:"pointer",fontFamily:"'IBM Plex Mono',monospace"}} onClick={()=>updateLvl3Entry(e.id,{done:false})}>UNDO</button>
                    )}
                  </div>
                </div>
              ))}
              <div style={{display:"flex",gap:6,marginTop:14}}>
                <button className="btn btn-accent" style={{flex:1}} onClick={saveLvl3Session}>SAVE SESSION</button>
                <button style={{background:"none",border:"1px solid var(--border)",borderRadius:6,color:"var(--muted)",padding:"10px 16px",fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:2,cursor:"pointer"}} onClick={()=>setLvl3View("build")}>← BACK</button>
              </div>
            </>)}
          </div>
        )}
        {tab==="about"&&(
          <div className="content help-tab">
            <div style={{fontFamily:"Bebas Neue",fontSize:26,letterSpacing:2,color:"var(--accent)",marginBottom:4}}>ABOUT 90STRONG</div>
            <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginBottom:18,lineHeight:1.5}}>A personal gym-tracking app, honestly built and shared.</div>

            <div className="help-p">90Strong is a personal gym-tracking web app originally built for one lifter and opened up for anyone who wants to try it. There's no signup, no ads, no cloud. Everything you log stays in your browser, on your device.</div>

            <div className="help-p">It's built around a specific way of training: variety over rigid programs, honest tracking of what you actually lifted, and quick logging that doesn't get in the way mid-workout. Pick your gym type in the profile (full commercial, Planet Fitness, home, or hotel/basic) and the AI tailors its recommendations to the equipment you actually have.{profile.gymType==="planet-fitness"?" The exercise library also includes Planet Fitness-branded gear — the PF360 rig, Elevate Core machine, TRX straps, and the TRUE Stretch cage.":""}</div>

            <div className="section-label">What's Inside</div>
            <div className="help-p"><b>HELP</b> — how to use each part</div>
            <div className="help-p"><b>LOG</b> — record your workouts one exercise at a time</div>
            <div className="help-p"><b>HIST</b> — every past session</div>
            <div className="help-p"><b>GAINS</b> — progression charts per exercise</div>
            <div className="help-p"><b>AI</b> — optional AI-generated workout tuned to your gym and profile. Only visible in LVL1 and LVL2 modes. Uses your own Anthropic API key.</div>
            <div className="help-p"><b>PLAY</b> — a YouTube video library for workouts you follow along with</div>
            <div className="help-p"><b>LVL3</b> — circuit mode: build sessions by combining exercises across your videos, log as you flow through</div>

            <div className="section-label">Modes</div>
            <div className="help-p">The <b>LVL</b> button in the top header switches between three modes: <b>LVL1</b> (standard AI-driven workouts), <b>LVL2</b> (high-intensity AI-driven workouts), and <b>LVL3</b> (circuit workouts built from your video library, no AI). The nav updates to show what's relevant to the current mode.</div>

            {/* Already installed when running as the store app — the PWA install card makes no sense there. */}
            {!isNativeApp()&&(<>
            <div className="section-label">Install to Your Home Screen</div>
            <div className="help-p">90Strong installs as a real app on Android, iOS, and desktop. Works offline, launches instantly, no browser URL bar. Tap <b>+ INSTALL 90STRONG</b> below, or follow the per-browser steps if the one-tap install isn't offered.</div>
            <InstallPrompt/>
            </>)}

            <div className="section-label">★ Set Up Your Profile First</div>
            <div className="help-p" style={{background:"var(--surface)",border:"1px solid var(--accent)",borderRadius:6,padding:"10px 12px"}}>Tap the <b>👤</b> icon in the header to tell the AI about <b>you</b>: gym type, priority muscle group, dominant side, dumbbell max, bodyweight, session time budget, progression preferences, and freeform notes. All fields are optional, defaults are neutral — but the AI's plans get much better once you fill this in. <b>Do this before generating your first AI workout.</b></div>

            <div className="section-label">Getting Started (LVL1)</div>
            <div className="help-p"><b>1.</b> Tap <b>👤</b> and set up your profile (above). Takes under a minute.</div>
            <div className="help-p"><b>2.</b> Set your bodyweight in your profile (👤) or via the <b>BW</b> icon in the header. Only needed if you use assisted machines (Chin/Dip Assist) so they can calculate real load.</div>
            <div className="help-p"><b>3.</b> Add your API key via the <b>⚙</b> icon (or you'll be prompted). Get one at console.anthropic.com. It stays on your device, never displayed.</div>
            <div className="help-p"><b>4.</b> Tap <b>AI REC</b> in the nav, pick a focus (Auto / Push / Pull / Legs), and hit generate. A workout plan will appear in about 20 seconds.</div>
            <div className="help-p"><b>5.</b> Tap <b>START THIS WORKOUT</b> to load it into LOG. Do the exercises, enter weight × reps as you go, and hit <b>SAVE WORKOUT</b> when finished.</div>
            <div className="help-p"><b>6.</b> Over time, check <b>GAINS</b> to see individual exercises trending up, and <b>HISTORY</b> for past sessions.</div>
            <div className="help-p">If AI isn't your thing, skip steps 3-4 and go straight to LOG — add exercises manually and log as you go. Everything works without a key except AI REC.</div>

            <div className="section-label">A Few Things Worth Knowing</div>
            <div className="help-p">Your data lives in your browser on the device you're using, so it's a good idea to back up regularly via the <b>💾</b> Export button in the header.</div>
            <div className="help-p">The AI features use your own Anthropic API key (typically a few cents per generated plan). Everything else is free.</div>
            <div className="help-p">Tap <b>👤</b> in the header to tune the AI to <b>you</b> — priority muscle, dominant side, dumbbell max, bodyweight, session time budget, preferred progression increments, and freeform notes. All fields optional; defaults are neutral.</div>
            <div className="help-p">Videos play inline where the YouTube creator has enabled embedding — most do, occasionally one won't.</div>

            <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginTop:24,textAlign:"center",letterSpacing:1}}>Built as a personal project · Feedback welcome · Polish is ongoing</div>
          </div>
        )}
        {tab==="help"&&(
          <div className="content help-tab">
            <div style={{fontFamily:"Bebas Neue",fontSize:26,letterSpacing:2,color:"var(--accent)",marginBottom:4}}>WELCOME TO 90STRONG</div>
            <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginBottom:18,lineHeight:1.5}}>A gym-tracking app built around variety and honest progression. No coaching fluff — just log your work, watch it trend, and let the AI mix up your plans when you want a change.</div>

            <div className="section-label">Getting Started</div>
            <div className="help-p">Tap <b>LOG</b> to record a session from scratch, or <b>AI REC</b> to have Claude build one for you based on what you've done recently. Everything you log is saved on your device automatically — no account, no cloud, no sign-in.</div>
            <div className="help-p" style={{background:"var(--surface)",border:"1px solid var(--accent)",borderRadius:6,padding:"10px 12px"}}><b>★ First time? Tap the 👤 icon</b> in the header and fill in your profile — gym type, priority muscle, dominant side, dumbbell max, bodyweight. The AI uses this to tune its recommendations. Takes under a minute, and plans get noticeably better.</div>
            <div className="help-p">Also handy on first run: open <b>⚙</b> to paste an Anthropic API key (if you want AI plans — otherwise tap SKIP), and <b>BW</b> to enter your bodyweight (so assisted machines can calculate your real load).</div>

            <div className="section-label">The Main Tabs</div>
            <div className="help-p"><b>LOG</b> — where you record your workout. Pick a muscle group, pick an exercise, enter weight × reps, hit <b>SAVE WORKOUT</b> when you're done.</div>
            <div className="help-p"><b>Confirming a set.</b> Each set row has a <b>✓</b> button. Type your real weight and reps and tap ✓ to lock the row in. If you're following the AI target exactly, you can leave the row blank and tap ✓ — it fills from the AI target for THAT row only, never another. If you want to log less than the AI suggested, type your numbers first, then tap ✓.</div>
            <div className="help-p"><b>Weight progression.</b> Hit all reps → the AI adds weight next time. Miss once → it holds. Miss two sessions in a row → it drops the weight one increment so you can rebuild. Deloads are normal.</div>
            <div className="help-p"><b>Time budget.</b> Set a session time budget in your profile (👤) and the AI will size the plan to fit — fewer superset pairs and a shorter finisher when you're busy.</div>
            <div className="help-p"><b>HISTORY</b> — every past session, newest first. Tap any session to see what you did. Back up your data via the <b>💾</b> button in the header — details below.</div>
            <div className="help-p"><b>GAINS</b> — pick any exercise and see your weight, reps, or seconds trending over time. Bodyweight moves show rep trends. Timed moves show hold durations.{profile.gymType==="planet-fitness"?" Elevate Core shows level progression.":""}</div>
            <div className="help-p"><b>AI REC</b> — Claude builds a superset-based workout tuned to your gym and profile. Pick your focus (Auto / Push / Pull / Legs). Tap <b>START THIS WORKOUT</b> to load it into LOG.</div>
            <div className="help-p"><b>HELP</b> — you're here.</div>

            <div className="section-label">The AI Plans</div>
            <div className="help-p">The AI reads your recent history (last 7 sessions) and builds a plan that respects your last weights, your Push/Pull/Legs rotation, and the gym type you picked in your profile. If you hit all reps it adds weight; if you miss once it holds; if you miss two sessions in a row it drops the weight one increment so you can rebuild. If you set your gym to Planet Fitness it substitutes Smith Machines for barbells; home-gym users get dumbbell + bodyweight programming; commercial-gym users get barbell exercises when they fit.</div>
            <div className="help-p">You supply the API key — the app talks directly to Anthropic. A typical plan generation costs pennies. Your key is stored locally and never sent anywhere except Anthropic.</div>
            <div className="help-p">Once loaded, you can tap <b>⇄</b> on any exercise to swap it (machine taken?), tap <b>↑↓</b> to reorder, or add more with the button at the top of the plan.</div>

            <div className="section-label">Special Equipment</div>
            <div className="help-p"><b>TRX straps</b> log as bodyweight × reps. Progress by walking your feet forward for a harder angle.</div>
            {profile.gymType==="planet-fitness"&&(
              <>
                <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginTop:4,marginBottom:8,fontStyle:"italic"}}>The three items below are Planet Fitness-specific.</div>
                <div className="help-p"><b>PF360 rig</b> (Pushup + Climber) logs as rung × seconds. <i>Lower rung = harder.</i></div>
                <div className="help-p"><b>Elevate Core machine</b> logs as level (1–7) × seconds (Dynamic Plank) or level × reps (Scrunch). Higher level = harder.</div>
                <div className="help-p"><b>TRUE Stretch cage</b> logs as timed seconds only. Ten stretch options, plus a whole-routine entry.</div>
              </>
            )}

            <div className="section-label">Combos</div>
            <div className="help-p">A combo is a chain of movements done back-to-back with one dumbbell — e.g. Squat to Press, Man Maker. Log one weight (whatever the limiting movement allows) and one rep count (how many rounds through the full sequence). The <b>Combo</b> group in the exercise picker has 30+ built in.</div>

            <div className="section-label">Tips You'll Miss On Your First Session</div>
            <div className="help-p"><b>The 🚫 icon</b> marks a machine as unavailable at your gym — the AI stops suggesting it.</div>
            <div className="help-p"><b>Machine taken? Tap ⇄</b> on any exercise. You get the best same-muscle swaps your gym type has (same movement first, different equipment, with your last weight if you've done it). Sets you already finished stay logged; the swap is added right after.</div>
            <div className="help-p"><b>The 🚩 icon</b> flags an exercise you want emphasized. The AI weights flagged exercises more heavily in future plans.</div>
            <div className="help-p"><b>The "below last" warning</b> appears if you enter a weight lower than your last session — a safety net against under-lifting by accident.</div>
            <div className="help-p">The <b>⇄</b> swap button pre-fills the new exercise at <i>your last weight for that exercise</i>, not the weight of what you swapped out of.</div>
            <div className="help-p"><b>Superset labels</b> (A/B pairs) tell you to do the two exercises back-to-back with no rest between them — active rest comes after B.</div>

            <div className="section-label">Your Data</div>
            <div className="help-p">Everything lives in your phone's browser storage. No account exists. If you clear the site's data or uninstall, your history goes with it.</div>
            <div className="help-p"><b>Back up regularly</b> via the <b>💾</b> button in the header — <b>EXPORT</b> downloads a JSON file. Save it somewhere safe (email it to yourself, drop it in Google Drive). <b>IMPORT</b> restores it later, on any device.</div>
            <div className="help-p">The only data that ever leaves your device is what you send to Anthropic when generating an AI plan (your recent history summary). Anthropic's privacy terms apply to that.</div>

            <div className="section-label">Troubleshooting</div>
            <div className="help-p"><b>After an update, I don't see the new features.</b> Your browser cached the old version. Pull-to-refresh (mobile) or press Ctrl+Shift+R (desktop) to force a reload. If it still looks old, fully close the browser tab or home-screen app and reopen it.</div>
            <div className="help-p"><b>AI gives an error.</b> Check <b>status.anthropic.com</b>. Most errors are: invalid/missing API key, no credits, or a model retirement. The app's model can be updated if that happens.</div>
            <div className="help-p"><b>Black screen.</b> Rare, and usually a CDN loading issue on the first load. Refresh once. If it persists, try incognito mode.</div>

            <div className="section-label">FAQ</div>
            <div className="help-p"><b>Do I need an API key?</b> Only for AI plans. Everything else — logging, history, GAINS — works with no key.</div>
            <div className="help-p"><b>Can I use this at any gym?</b> Yes. Set your gym type in the <b>👤</b> profile (full commercial, Planet Fitness, home gym, or hotel/basic) and the AI tunes its recommendations to the equipment you actually have. Manual logging works for any lift regardless.</div>
            <div className="help-p"><b>Can I add my own exercises?</b> Not directly in the picker today. New exercises get added to your library when the AI names one that isn't built in — you can also add them to a video's exercise list in PLAY, which feeds the LVL3 pool.</div>
            <div className="help-p"><b>Does the AI know if I flag or ban exercises?</b> Yes. Flags increase frequency; bans remove them entirely.</div>
            <div className="help-p"><b>Can I use this offline?</b> Yes. Once you've opened the app online once, the service worker caches it so LOG and HISTORY work offline — including a cold reload. AI generation always needs internet.</div>
            <div className="help-p"><b>Is my data private?</b> Yes. It never leaves your device except the summary sent to Anthropic when you generate an AI plan.</div>

            <div className="section-label" style={{marginTop:24}}>AI Data Sharing</div>
            {aiConsentAt?(
              <>
                <div className="help-p">You accepted AI data-sharing on <b>{(()=>{try{return new Date(aiConsentAt).toLocaleDateString();}catch{return aiConsentAt;}})()}</b>. Workout history and profile are sent to Anthropic each time you tap AI REC or SCAN MACHINE.</div>
                <button onClick={handleRevokeAiConsent} style={{padding:"12px 16px",background:"none",border:"1px solid var(--danger)",borderRadius:6,color:"var(--danger)",fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:2,cursor:"pointer",minHeight:44}}>REVOKE AI CONSENT</button>
              </>
            ):(
              <div className="help-p" style={{fontStyle:"italic",color:"var(--muted)"}}>Not yet given. You'll be asked the first time you tap AI REC or SCAN MACHINE.</div>
            )}

            {/* Store build: no tip jar. Google Play's payments policy restricts in-app links to
                outside payment flows, so the native build shows only the privacy link. */}
            {isNativeApp()?(<>
            <div className="section-label" style={{marginTop:24}}>Privacy</div>
            <div className="help-p">90Strong keeps your workout data on your device.</div>
            </>):(<>
            <div className="section-label" style={{marginTop:24}}>Support · Privacy</div>
            <div className="help-p">90Strong is free, has no ads, and keeps your data on your device. If it helps you train, you can toss a tip into the jar.</div>
            {/* NOTE: swap YOUR_USERNAME below for your actual Buy Me a Coffee or Ko-fi handle before shipping to users.
                If you prefer Ko-fi: href="https://ko-fi.com/YOUR_USERNAME". If you prefer PayPal: adjust accordingly.
                Setting href="" (empty) hides the button automatically. */}
            {(() => {
              const supportUrl = "https://buymeacoffee.com/YOUR_USERNAME"; // ← change this
              if(!supportUrl||supportUrl.includes("YOUR_USERNAME"))return(
                <div className="help-p" style={{fontStyle:"italic",color:"var(--muted)"}}>Tip jar coming soon.</div>
              );
              return(
                <a href={supportUrl} target="_blank" rel="noopener noreferrer" style={{display:"inline-block",padding:"12px 20px",background:"var(--accent)",color:"#0a0a0a",borderRadius:6,fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:2,fontWeight:700,textDecoration:"none",minHeight:44,boxSizing:"border-box"}}>☕ BUY ME A COFFEE</a>
              );
            })()}
            </>)}
            <div style={{marginTop:16}}><a href="privacy.html" style={{display:"inline-block",color:"var(--accent)",fontFamily:"'IBM Plex Mono',monospace",fontSize:12,letterSpacing:1,textDecoration:"none",border:"1px solid var(--border)",borderRadius:5,padding:"12px 16px",minHeight:44,boxSizing:"border-box"}}>→ Privacy Policy</a></div>

            <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginTop:24,textAlign:"center",letterSpacing:1}}>90STRONG · built for the honest workout</div>
          </div>
        )}
        {tab==="play"&&(
          <div className="content">
            <div style={{fontFamily:"Bebas Neue",fontSize:22,letterSpacing:2,color:"var(--accent)",marginBottom:4}}>VIDEO LIBRARY</div>
            <div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginBottom:16,lineHeight:1.5}}>Saved workout videos. Tap one to play — it loops automatically and follows you across tabs so you can log while it plays.</div>

            <div className="section-label">Add a Video</div>
            <input className="input" style={{marginBottom:8}} placeholder="Paste a YouTube URL (Shorts or watch link)" value={newVideoUrl} onChange={e=>{setNewVideoUrl(e.target.value);setVideoAddError("");}}/>
            <input className="input" style={{marginBottom:8}} placeholder="Name it (e.g. 'DB combo #3')" value={newVideoName} onChange={e=>setNewVideoName(e.target.value)}/>
            <textarea className="input" style={{marginBottom:8,resize:"vertical",minHeight:60,fontFamily:"'IBM Plex Mono',monospace",fontSize:12}} placeholder="Optional: notes / exercise list (e.g. Lateral Raise, Curl to Press, Reverse Fly)" value={newVideoNotes} onChange={e=>setNewVideoNotes(e.target.value)} rows={2}/>
            <button className="btn btn-accent" style={{width:"100%",marginBottom:6}} onClick={addVideo}>ADD TO LIBRARY</button>
            {videoAddError&&<div style={{color:"var(--danger)",fontFamily:"IBM Plex Mono",fontSize:12,marginBottom:12}}>{videoAddError}</div>}

            <div className="section-label" style={{marginTop:22}}>Your Videos {videos.length>0&&`(${videos.length})`}</div>
            {videos.length>0&&<div style={{fontFamily:"IBM Plex Mono",fontSize:12,color:"var(--muted)",marginTop:-6,marginBottom:12,lineHeight:1.5}}>Tap a card to play. Reorder with ▲▼ to build a workout sequence.</div>}
            {videos.length===0&&<div style={{textAlign:"center",padding:"30px 20px",color:"var(--muted)",fontFamily:"IBM Plex Mono",fontSize:12}}>No videos saved yet. Paste a YouTube URL above to get started.</div>}
            {videos.map((v,i)=>{
              const exercises=v.exercises||[];
              const exInp=newExInputs[v.id]||"";
              return(
              <div key={v.id} className="vid-card">
                <div className="vid-card-top">
                  <div className="vid-card-thumb" style={{backgroundImage:`url(${youtubeThumb(v.videoId)})`}}></div>
                  <div className="vid-card-body" onClick={()=>playVideo(v.id)} style={{cursor:"pointer"}}>
                    <div className="vid-card-name"><span style={{color:"var(--muted)",marginRight:6,fontSize:12,fontFamily:"IBM Plex Mono"}}>#{i+1}</span>{v.name}</div>
                    <div className="vid-card-note">{activeVideoId===v.id?"● NOW PLAYING":`Tap to play · ${exercises.length} ${exercises.length===1?"exercise":"exercises"}`}</div>
                  </div>
                  <div className="vid-card-actions">
                    <button className="vid-card-btn" onClick={()=>moveVideo(v.id,"up")} disabled={i===0} style={{opacity:i===0?0.3:1,cursor:i===0?"default":"pointer"}} title="Move up">▲</button>
                    <button className="vid-card-btn" onClick={()=>moveVideo(v.id,"down")} disabled={i===videos.length-1} style={{opacity:i===videos.length-1?0.3:1,cursor:i===videos.length-1?"default":"pointer"}} title="Move down">▼</button>
                    <button className="vid-card-btn danger" onClick={()=>deleteVideo(v.id)} style={{marginLeft:6}} title="Delete">✕</button>
                  </div>
                </div>
                <div className="vid-exercises">
                  <div className="vid-exercises-label">EXERCISES</div>
                  {exercises.length===0&&<div style={{color:"var(--muted)",fontFamily:"'IBM Plex Mono',monospace",fontSize:12,fontStyle:"italic",padding:"2px 0 4px"}}>None yet — add one below</div>}
                  {exercises.map(ex=>(
                    <div key={ex.id} className="vid-ex-row">
                      <span className="vid-ex-name">{ex.name}</span>
                      <button className="vid-ex-remove" onClick={()=>removeExerciseFromVideo(v.id,ex.id)} title="Remove">✕</button>
                    </div>
                  ))}
                  <div className="vid-ex-add">
                    <input type="text" className="input" placeholder="+ Add exercise" value={exInp} onChange={e=>setNewExInputs({...newExInputs,[v.id]:e.target.value})} onKeyDown={e=>{if(e.key==="Enter")addExerciseToVideo(v.id);}} style={{fontSize:12,padding:"12px 8px",minHeight:44}}/>
                    <button className="btn btn-accent" onClick={()=>addExerciseToVideo(v.id)} disabled={!exInp.trim()} style={{padding:"12px 14px",fontSize:12,letterSpacing:2,opacity:exInp.trim()?1:0.4,minHeight:44}}>ADD</button>
                  </div>
                </div>
                <div className="vid-tips">
                  {editingTipsFor===v.id?(
                    <>
                      <textarea value={tipsDraft} onChange={e=>setTipsDraft(e.target.value)} placeholder="Tips, reminders (e.g. '3 rounds, 30s each')" rows={2} autoFocus/>
                      <div style={{display:"flex",gap:6,marginTop:6}}>
                        <button className="btn btn-accent" style={{padding:"4px 12px",fontSize:12,letterSpacing:2}} onClick={()=>saveTips(v.id)}>SAVE</button>
                        <button style={{background:"none",border:"1px solid var(--border)",borderRadius:4,color:"var(--muted)",padding:"4px 12px",fontSize:12,letterSpacing:2,cursor:"pointer",fontFamily:"'IBM Plex Mono',monospace"}} onClick={cancelEditTips}>CANCEL</button>
                      </div>
                    </>
                  ):v.tips&&v.tips.trim()?(
                    <div className="vid-tips-text" onClick={()=>startEditTips(v)} title="Tap to edit"><span style={{color:"var(--muted)"}}>TIPS: </span>{v.tips}</div>
                  ):(
                    <div className="vid-tips-empty" onClick={()=>startEditTips(v)}>+ Add tips</div>
                  )}
                </div>
              </div>
              );
            })}
          </div>
        )}
      </div>
      {activeVideo&&(
        <div className={`vid-player ${playerExpanded?"expanded":"mini"}`}>
          <div className="vid-frame-wrap" onClick={playerExpanded?undefined:()=>setPlayerExpanded(true)}>
            <iframe src={youtubeEmbedUrl(activeVideo.videoId)} allow="autoplay; encrypted-media; picture-in-picture" allowFullScreen title={activeVideo.name}></iframe>
          </div>
          {!playerExpanded&&(
            <>
              <div className="vid-info" onClick={()=>setPlayerExpanded(true)} style={{cursor:"pointer"}}>
                <div className="vid-title">{activeVideo.name}</div>
                <div className="vid-status">● LOOPING · TAP TO EXPAND</div>
              </div>
              <button className="vid-btn" onClick={()=>setPlayerExpanded(true)} title="Expand">⛶</button>
              <button className="vid-btn close" onClick={()=>{setActiveVideoId(null);setPlayerExpanded(false);}} title="Close">✕</button>
            </>
          )}
          {playerExpanded&&(
            <>
              <div className="vid-corner-btns">
                <button className="vid-corner-btn" onClick={()=>setPlayerExpanded(false)} title="Minimize">▼</button>
                <button className="vid-corner-btn close" onClick={()=>{setActiveVideoId(null);setPlayerExpanded(false);}} title="Close">✕</button>
              </div>
              <div className="vid-info">
                <div className="vid-title">{activeVideo.name}</div>
                <div className="vid-status">● LOOPING</div>
              </div>
              <div className="vid-controls">
                <button className="vid-btn primary" onClick={()=>{setPlayerExpanded(false);setTab("play");}}>← BACK TO LIBRARY</button>
                <button className="vid-btn" onClick={()=>setPlayerExpanded(false)}>MINIMIZE</button>
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}

const root=createRoot(document.getElementById("root"));
root.render(<ErrorBoundary><GymTracker/></ErrorBoundary>);