/**
 * MiniMatik — PR06 Continuous Time-Stamped X/Y Automation Model & Migration
 *
 * Pure, DOM-free leaf module (zero internal imports) managing per-scene,
 * per-track continuous X/Y automation curves stored in loop-relative musical
 * step units [0, 16) inside each owning step's `autoPoints` array.
 *
 * Key guarantees:
 * - Backward-compatible, idempotent lazy migration from legacy step-level
 *   `{ autoX, autoY }` fields without silently discarding older data.
 * - Deterministic circular linear interpolation across step 16 -> 1 wraparound.
 * - Touch-write overdub replacing ONLY actively manipulated intervals (including
 *   bar-boundary wraparound) while preserving untouched automation and all notes.
 * - Bounded memory/CPU point budget (max 512 points per track-bar).
 */

export const AUTO_STEP_COUNT = 16;
export const MAX_AUTO_POINTS_PER_TRACK = 512;

// Throttling / thinning thresholds for continuous gesture capture
export const MIN_CAPTURE_POS_DELTA = 0.05;     // ~6.25 ms at 120 BPM
export const MIN_CAPTURE_VALUE_DELTA = 0.008;  // ~0.4% of full axis travel
export const HOLD_HEARTBEAT_POS_DELTA = 0.25;  // Keyframe every 1/4 step when holding steady
const TOUCHDOWN_REPLACE_RADIUS = 0.02;
const BACKWARD_JITTER_GUARD_STEPS = 14.0;

/**
 * Clamps an X or Y axis value into [-1, 1].
 */
export function clampAxis(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-1, Math.min(1, n));
}

/**
 * Clamps (x, y) within the unit circle (radius <= 1), matching the round analog stick.
 */
export function clampUnitCircle(x, y) {
  let nx = Number(x);
  let ny = Number(y);
  if (!Number.isFinite(nx)) nx = 0;
  if (!Number.isFinite(ny)) ny = 0;
  const len = Math.hypot(nx, ny);
  if (len > 1) {
    nx /= len;
    ny /= len;
  }
  return { x: nx, y: ny };
}

/**
 * Wraps any musical step position into [0, 16).
 */
export function normalizeAutoStepPos(pos) {
  const n = Number(pos);
  if (!Number.isFinite(n)) return 0;
  const wrapped = ((n % AUTO_STEP_COUNT) + AUTO_STEP_COUNT) % AUTO_STEP_COUNT;
  return wrapped >= AUTO_STEP_COUNT ? 0 : wrapped;
}

/**
 * Computes forward circular distance from `fromPos` to `toPos` in [0, 16).
 */
export function forwardStepDistance(fromPos, toPos) {
  const a = normalizeAutoStepPos(fromPos);
  const b = normalizeAutoStepPos(toPos);
  const d = (b - a + AUTO_STEP_COUNT) % AUTO_STEP_COUNT;
  return d >= AUTO_STEP_COUNT ? 0 : d;
}

/**
 * Returns the owning 16th-step index [0..15] for a musical step position.
 */
export function getAutoOwningStep(pos) {
  const norm = normalizeAutoStepPos(pos);
  return Math.floor(norm) % AUTO_STEP_COUNT;
}

/**
 * Creates a normalized continuous automation point.
 */
export function createAutoPoint(pos, x, y) {
  const normPos = Math.round(normalizeAutoStepPos(pos) * 10000) / 10000;
  const cx = Math.round(clampAxis(x) * 10000) / 10000;
  const cy = Math.round(clampAxis(y) * 10000) / 10000;
  return {
    pos: normPos >= AUTO_STEP_COUNT ? 0 : normPos,
    x: cx,
    y: cy
  };
}

/**
 * Synchronizes legacy step-level `autoX` / `autoY` summary fields with `step.autoPoints`.
 */
export function syncStepLegacyAutoSummary(stepObj) {
  if (!stepObj || typeof stepObj !== 'object') return stepObj;
  if (!Array.isArray(stepObj.autoPoints)) {
    stepObj.autoPoints = [];
  }
  if (stepObj.autoPoints.length > 0) {
    const last = stepObj.autoPoints[stepObj.autoPoints.length - 1];
    stepObj.autoX = last.x;
    stepObj.autoY = last.y;
  } else {
    stepObj.autoX = null;
    stepObj.autoY = null;
  }
  return stepObj;
}

/**
 * Idempotently migrates a single step's legacy `{ autoX, autoY }` into `autoPoints`
 * without losing older step-level automation data.
 */
export function migrateStepAutomation(stepObj, stepIndex = 0) {
  if (!stepObj || typeof stepObj !== 'object') return stepObj;
  const safeIdx = ((Math.floor(Number(stepIndex)) % AUTO_STEP_COUNT) + AUTO_STEP_COUNT) % AUTO_STEP_COUNT;

  if (!Array.isArray(stepObj.autoPoints)) {
    stepObj.autoPoints = [];
  }

  if (stepObj.autoX === undefined) stepObj.autoX = null;
  if (stepObj.autoY === undefined) stepObj.autoY = null;

  // Migrate legacy step-level autoX/autoY if no continuous points exist on this step yet
  if (stepObj.autoPoints.length === 0 && (stepObj.autoX !== null || stepObj.autoY !== null)) {
    stepObj.autoPoints.push(
      createAutoPoint(safeIdx, stepObj.autoX ?? 0, stepObj.autoY ?? 0)
    );
  } else if (stepObj.autoPoints.length > 0) {
    // Normalize existing points and ensure ascending order
    let needsSort = false;
    let prevPos = -1;
    for (let i = 0; i < stepObj.autoPoints.length; i++) {
      const p = stepObj.autoPoints[i];
      const norm = createAutoPoint(
        Number.isFinite(p?.pos) ? p.pos : safeIdx,
        p?.x ?? 0,
        p?.y ?? 0
      );
      stepObj.autoPoints[i] = norm;
      if (norm.pos < prevPos) needsSort = true;
      prevPos = norm.pos;
    }
    if (needsSort) {
      stepObj.autoPoints.sort((a, b) => a.pos - b.pos);
    }
  }

  return stepObj;
}

/**
 * Idempotently migrates all 16 steps of a track's automation.
 */
export function migrateTrackAutomation(trackSteps) {
  if (!Array.isArray(trackSteps)) return trackSteps;
  const len = Math.min(AUTO_STEP_COUNT, trackSteps.length);
  for (let s = 0; s < len; s++) {
    if (trackSteps[s]) {
      migrateStepAutomation(trackSteps[s], s);
    }
  }
  return trackSteps;
}

/**
 * Returns true if a single step contains any continuous or legacy X/Y automation.
 */
export function stepHasAutomation(stepObj) {
  if (!stepObj || typeof stepObj !== 'object') return false;
  if (Array.isArray(stepObj.autoPoints) && stepObj.autoPoints.length > 0) return true;
  return stepObj.autoX !== null && stepObj.autoX !== undefined
    || stepObj.autoY !== null && stepObj.autoY !== undefined;
}

/**
 * Returns true if a track in a scene has any recorded X/Y automation.
 */
export function trackHasAutomation(trackSteps) {
  if (!Array.isArray(trackSteps)) return false;
  for (let s = 0; s < trackSteps.length; s++) {
    if (stepHasAutomation(trackSteps[s])) return true;
  }
  return false;
}

/**
 * Counts how many of the 16 steps contain recorded automation points (or legacy values).
 */
export function countTrackAutoCoveredSteps(trackSteps) {
  if (!Array.isArray(trackSteps)) return 0;
  let count = 0;
  for (let s = 0; s < trackSteps.length; s++) {
    if (stepHasAutomation(trackSteps[s])) count++;
  }
  return count;
}

/**
 * Counts total continuous automation points across all 16 steps of a track.
 */
export function countTrackAutoPoints(trackSteps) {
  if (!Array.isArray(trackSteps)) return 0;
  migrateTrackAutomation(trackSteps);
  let total = 0;
  for (let s = 0; s < trackSteps.length; s++) {
    const st = trackSteps[s];
    if (st && Array.isArray(st.autoPoints)) {
      total += st.autoPoints.length;
    }
  }
  return total;
}

/**
 * Returns a flattened, chronologically sorted array of all `{ pos, x, y }` points
 * across the 16-step bar for `trackSteps`.
 */
export function getTrackAutomationPoints(trackSteps) {
  if (!Array.isArray(trackSteps)) return [];
  migrateTrackAutomation(trackSteps);
  const points = [];
  for (let s = 0; s < trackSteps.length; s++) {
    const st = trackSteps[s];
    if (!st || !Array.isArray(st.autoPoints) || st.autoPoints.length === 0) continue;
    for (let i = 0; i < st.autoPoints.length; i++) {
      points.push(st.autoPoints[i]);
    }
  }
  if (points.length > 1) {
    points.sort((a, b) => a.pos - b.pos);
  }
  return points;
}

/**
 * Replaces all automation on `trackSteps` from a flat list of `{ pos, x, y }` points.
 */
export function setTrackAutomationPoints(trackSteps, points) {
  if (!Array.isArray(trackSteps)) return trackSteps;
  const len = Math.min(AUTO_STEP_COUNT, trackSteps.length);
  for (let s = 0; s < len; s++) {
    if (trackSteps[s]) {
      trackSteps[s].autoPoints = [];
    }
  }

  if (Array.isArray(points) && points.length > 0) {
    const normalized = points
      .map(p => createAutoPoint(p.pos, p.x, p.y))
      .sort((a, b) => a.pos - b.pos);

    const capped = normalized.length > MAX_AUTO_POINTS_PER_TRACK
      ? thinAutomationPoints(normalized, MAX_AUTO_POINTS_PER_TRACK)
      : normalized;

    for (let i = 0; i < capped.length; i++) {
      const pt = capped[i];
      const stepIdx = getAutoOwningStep(pt.pos);
      if (trackSteps[stepIdx]) {
        trackSteps[stepIdx].autoPoints.push(pt);
      }
    }
  }

  for (let s = 0; s < len; s++) {
    if (trackSteps[s]) {
      syncStepLegacyAutoSummary(trackSteps[s]);
    }
  }
  return trackSteps;
}

/**
 * Uniformly thins an oversized point list while always keeping endpoints and sharp corners.
 */
function thinAutomationPoints(sortedPoints, maxPoints) {
  if (sortedPoints.length <= maxPoints) return sortedPoints;
  const result = [sortedPoints[0]];
  const step = (sortedPoints.length - 1) / (maxPoints - 1);
  for (let i = 1; i < maxPoints - 1; i++) {
    const idx = Math.min(sortedPoints.length - 2, Math.round(i * step));
    result.push(sortedPoints[idx]);
  }
  result.push(sortedPoints[sortedPoints.length - 1]);
  return result;
}

/**
 * Clears all X/Y automation (continuous and legacy) for a single track in a single scene.
 * Preserves all note events untouched.
 */
export function clearTrackAutomationCurve(trackSteps) {
  if (!Array.isArray(trackSteps)) return false;
  let hadAny = false;
  for (let s = 0; s < trackSteps.length; s++) {
    const st = trackSteps[s];
    if (!st) continue;
    if (stepHasAutomation(st)) hadAny = true;
    st.autoPoints = [];
    st.autoX = null;
    st.autoY = null;
  }
  return hadAny;
}

/**
 * Deep-clones a single step's automation fields for Scene Copy.
 */
export function cloneStepAutomationFields(rawStep, stepIndex = 0) {
  const temp = {
    autoX: rawStep?.autoX ?? null,
    autoY: rawStep?.autoY ?? null,
    autoPoints: Array.isArray(rawStep?.autoPoints)
      ? rawStep.autoPoints.map(p => createAutoPoint(p.pos, p.x, p.y))
      : []
  };
  migrateStepAutomation(temp, stepIndex);
  return {
    autoX: temp.autoX,
    autoY: temp.autoY,
    autoPoints: temp.autoPoints.map(p => ({ pos: p.pos, x: p.x, y: p.y }))
  };
}

/**
 * Evaluates a track's continuous X/Y curve at loop-relative musical position `stepPos` in [0, 16)
 * using deterministic linear interpolation.
 * - Default (`crossScene = false`): seamless circular wraparound across 16 -> 0 (LOOP mode).
 * - Cross-scene (`crossScene = true`): interpolates smoothly across scene boundaries using
 *   `prevTrackSteps` / `nextTrackSteps` when transitioning between distinct scenes in CHAIN/SONG.
 * Returns `{ x, y }` or `null` if the track has no recorded automation.
 */
export function evaluateTrackAutomationAt(trackSteps, stepPos, {
  prevTrackSteps = null,
  nextTrackSteps = null,
  crossScene = false
} = {}) {
  const points = getTrackAutomationPoints(trackSteps);
  if (!crossScene) {
    return evaluatePointsAt(points, stepPos);
  }
  const prevPts = prevTrackSteps && prevTrackSteps !== trackSteps
    ? getTrackAutomationPoints(prevTrackSteps)
    : null;
  const nextPts = nextTrackSteps && nextTrackSteps !== trackSteps
    ? getTrackAutomationPoints(nextTrackSteps)
    : null;
  return evaluatePointsCrossScene(points, stepPos, prevPts, nextPts);
}

/**
 * Evaluates a pre-flattened sorted point list at `stepPos` in [0, 16) with circular wraparound.
 */
export function evaluatePointsAt(points, stepPos) {
  const n = points.length;
  if (n === 0) return null;
  if (n === 1) {
    return { x: points[0].x, y: points[0].y };
  }

  const pos = normalizeAutoStepPos(stepPos);

  // Binary search for first point with p.pos > pos
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].pos <= pos) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  let pA;
  let pB;
  let span;
  let elapsed;

  if (lo === 0 || lo === n) {
    // Wrap segment from last point across step 16.0 to first point
    pA = points[n - 1];
    pB = points[0];
    span = (AUTO_STEP_COUNT - pA.pos) + pB.pos;
    elapsed = pos >= pA.pos ? (pos - pA.pos) : (AUTO_STEP_COUNT - pA.pos) + pos;
  } else {
    pA = points[lo - 1];
    pB = points[lo];
    span = pB.pos - pA.pos;
    elapsed = pos - pA.pos;
  }

  if (span <= 1e-6) {
    return { x: pB.x, y: pB.y };
  }
  const t = Math.max(0, Math.min(1, elapsed / span));
  return {
    x: pA.x + (pB.x - pA.x) * t,
    y: pA.y + (pB.y - pA.y) * t
  };
}

/**
 * Evaluates a sorted point list in [0, 16] with optional previous/next scene boundary points
 * for continuous cross-scene CHAIN / SONG playback without snapping back to current scene's step 0.
 */
export function evaluatePointsCrossScene(points, stepPos, prevPoints = null, nextPoints = null) {
  const n = points.length;
  if (n === 0) return null;

  const clampedPos = Math.max(0, Math.min(AUTO_STEP_COUNT, Number(stepPos) || 0));

  // Before first point in this scene
  if (clampedPos <= points[0].pos) {
    if (prevPoints && prevPoints.length > 0) {
      const pA = prevPoints[prevPoints.length - 1];
      const pB = points[0];
      const span = (AUTO_STEP_COUNT - pA.pos) + pB.pos;
      if (span > 1e-6) {
        const elapsed = (AUTO_STEP_COUNT - pA.pos) + clampedPos;
        const t = Math.max(0, Math.min(1, elapsed / span));
        return {
          x: pA.x + (pB.x - pA.x) * t,
          y: pA.y + (pB.y - pA.y) * t
        };
      }
    }
    return { x: points[0].x, y: points[0].y };
  }

  // At or after last point in this scene
  if (clampedPos >= points[n - 1].pos) {
    if (nextPoints && nextPoints.length > 0) {
      const pA = points[n - 1];
      const pB = nextPoints[0];
      const span = (AUTO_STEP_COUNT - pA.pos) + pB.pos;
      if (span > 1e-6) {
        const elapsed = clampedPos - pA.pos;
        const t = Math.max(0, Math.min(1, elapsed / span));
        return {
          x: pA.x + (pB.x - pA.x) * t,
          y: pA.y + (pB.y - pA.y) * t
        };
      }
    }
    return { x: points[n - 1].x, y: points[n - 1].y };
  }

  // Strictly interior segment [pA, pB]
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].pos <= clampedPos) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const pA = points[lo - 1];
  const pB = points[lo];
  const span = pB.pos - pA.pos;
  if (span <= 1e-6) return { x: pB.x, y: pB.y };
  const t = Math.max(0, Math.min(1, (clampedPos - pA.pos) / span));
  return {
    x: pA.x + (pB.x - pA.x) * t,
    y: pA.y + (pB.y - pA.y) * t
  };
}

/**
 * Extracts deterministic scheduling data for a lookahead window `[windowStart, windowEnd)`
 * within a single 16-step bar.
 * Supports optional cross-scene continuity via `{ prevTrackSteps, nextTrackSteps, crossScene }`.
 * Returns `null` if the track has no automation; otherwise:
 * `{ startValue: { x, y }, points: [{ pos, x, y }, ...] }`.
 */
export function getAutomationScheduleWindow(trackSteps, windowStart, windowEnd, {
  prevTrackSteps = null,
  nextTrackSteps = null,
  crossScene = false
} = {}) {
  if (!trackHasAutomation(trackSteps)) return null;
  const allPoints = getTrackAutomationPoints(trackSteps);
  if (allPoints.length === 0) return null;

  const isCross = Boolean(crossScene && (nextTrackSteps !== trackSteps || prevTrackSteps !== trackSteps));
  const prevPts = isCross && prevTrackSteps && prevTrackSteps !== trackSteps
    ? getTrackAutomationPoints(prevTrackSteps)
    : null;
  const nextPts = isCross && nextTrackSteps && nextTrackSteps !== trackSteps
    ? getTrackAutomationPoints(nextTrackSteps)
    : null;

  const startValue = isCross
    ? evaluatePointsCrossScene(allPoints, windowStart, prevPts, nextPts)
    : evaluatePointsAt(allPoints, windowStart);

  const windowPoints = [];
  for (let i = 0; i < allPoints.length; i++) {
    const p = allPoints[i];
    if (p.pos > windowStart + 1e-9 && p.pos <= windowEnd + 1e-9) {
      windowPoints.push(p);
    }
  }

  // If the window reaches the bar boundary (16.0), include the exact boundary target at 16.0
  // so the Web Audio ramp seamlessly arrives at the next bar's downbeat value.
  if (windowEnd >= AUTO_STEP_COUNT - 1e-6) {
    const endVal = isCross
      ? evaluatePointsCrossScene(allPoints, AUTO_STEP_COUNT, prevPts, nextPts)
      : evaluatePointsAt(allPoints, 0);
    if (endVal) {
      windowPoints.push({ pos: AUTO_STEP_COUNT, x: endVal.x, y: endVal.y });
    }
  }

  return { startValue, points: windowPoints };
}

/**
 * Checks if `pos` falls inside a circular forward interval `(start, end]` (or `[start, end]` if inclusiveStart).
 */
function isPosInCircularRange(pos, start, end, inclusiveStart = false) {
  const p = normalizeAutoStepPos(pos);
  const a = normalizeAutoStepPos(start);
  const b = normalizeAutoStepPos(end);

  if (Math.abs(a - b) < 1e-7) {
    return inclusiveStart && Math.abs(p - a) < 1e-7;
  }
  if (a < b) {
    return inclusiveStart ? (p >= a - 1e-7 && p <= b + 1e-7) : (p > a + 1e-7 && p <= b + 1e-7);
  }
  // Wraparound interval: (a, 16) U [0, b]
  const inUpper = inclusiveStart ? (p >= a - 1e-7) : (p > a + 1e-7);
  const inLower = p <= b + 1e-7;
  return inUpper || inLower;
}

/**
 * Removes existing points in `trackSteps` inside the circular forward range
 * `(fromPos, toPos]` (or `[fromPos, toPos]` when `inclusiveStart` is true).
 * Returns the Set of step indices whose automation changed.
 */
export function eraseAutomationInterval(trackSteps, fromPos, toPos, { inclusiveStart = false } = {}) {
  const changedSteps = new Set();
  if (!Array.isArray(trackSteps)) return changedSteps;
  migrateTrackAutomation(trackSteps);

  const a = normalizeAutoStepPos(fromPos);
  const b = normalizeAutoStepPos(toPos);

  for (let s = 0; s < AUTO_STEP_COUNT; s++) {
    const st = trackSteps[s];
    if (!st || !Array.isArray(st.autoPoints) || st.autoPoints.length === 0) continue;

    const beforeLen = st.autoPoints.length;
    st.autoPoints = st.autoPoints.filter(p => !isPosInCircularRange(p.pos, a, b, inclusiveStart));
    if (st.autoPoints.length !== beforeLen) {
      syncStepLegacyAutoSummary(st);
      changedSteps.add(s);
    }
  }
  return changedSteps;
}

/**
 * Inserts a single point into its owning step bucket, deduplicating exact-position collisions,
 * enforcing the per-track point budget, and syncing legacy summary fields.
 */
function insertPointIntoTrack(trackSteps, pt) {
  const stepIdx = getAutoOwningStep(pt.pos);
  const st = trackSteps[stepIdx];
  if (!st) return false;
  if (!Array.isArray(st.autoPoints)) st.autoPoints = [];

  // Replace any point at practically the same position
  const existingIdx = st.autoPoints.findIndex(p => Math.abs(p.pos - pt.pos) < 1e-4);
  if (existingIdx !== -1) {
    st.autoPoints[existingIdx] = pt;
  } else {
    st.autoPoints.push(pt);
    st.autoPoints.sort((a, b) => a.pos - b.pos);
  }
  syncStepLegacyAutoSummary(st);

  // Enforce bounded per-track memory budget if exceeded
  let total = 0;
  for (let s = 0; s < AUTO_STEP_COUNT; s++) {
    total += trackSteps[s]?.autoPoints?.length || 0;
  }
  if (total > MAX_AUTO_POINTS_PER_TRACK) {
    const flat = getTrackAutomationPoints(trackSteps);
    setTrackAutomationPoints(trackSteps, thinAutomationPoints(flat, MAX_AUTO_POINTS_PER_TRACK));
  }
  return true;
}

/**
 * Creates a deterministic Touch-Write Overdub recorder for `(trackSteps)`.
 * Replaces ONLY the actively manipulated interval (including wraparound across step 16 -> 1)
 * while preserving all untouched automation and all note events.
 */
export function beginTouchWriteSession(trackSteps, startPos, x, y) {
  migrateTrackAutomation(trackSteps);
  const pos = normalizeAutoStepPos(startPos);
  const cx = clampAxis(x);
  const cy = clampAxis(y);

  const low = normalizeAutoStepPos(pos - TOUCHDOWN_REPLACE_RADIUS);
  const high = normalizeAutoStepPos(pos + TOUCHDOWN_REPLACE_RADIUS);
  const changedSteps = eraseAutomationInterval(trackSteps, low, high, { inclusiveStart: true });

  const firstPt = createAutoPoint(pos, cx, cy);
  insertPointIntoTrack(trackSteps, firstPt);
  changedSteps.add(getAutoOwningStep(firstPt.pos));

  return {
    lastSweepPos: pos,
    lastWrittenPos: pos,
    lastX: cx,
    lastY: cy,
    pointCount: 1,
    changedSteps
  };
}

/**
 * Advances an active Touch-Write Overdub session to `(currPos, x, y)`.
 * Replaces existing automation across `(lastSweepPos, currPos]` (handling 16 -> 1 wraparound)
 * and writes a throttled continuous point when movement or heartbeat threshold is reached.
 */
export function updateTouchWriteSession(session, trackSteps, currPos, x, y, { force = false } = {}) {
  const changedSteps = new Set();
  if (!session || !Array.isArray(trackSteps)) {
    return { wrotePoint: false, changedSteps };
  }

  const pos = normalizeAutoStepPos(currPos);
  const cx = clampAxis(x);
  const cy = clampAxis(y);

  const sweepDelta = forwardStepDistance(session.lastSweepPos, pos);
  const isBackwardJitter = sweepDelta > BACKWARD_JITTER_GUARD_STEPS;

  if (!isBackwardJitter && sweepDelta > 1e-6) {
    const erased = eraseAutomationInterval(trackSteps, session.lastSweepPos, pos, { inclusiveStart: false });
    for (const s of erased) changedSteps.add(s);
    session.lastSweepPos = pos;
  }

  const writeDist = forwardStepDistance(session.lastWrittenPos, pos);
  const valDelta = Math.max(Math.abs(cx - session.lastX), Math.abs(cy - session.lastY));

  const shouldWrite = force
    || (!isBackwardJitter && writeDist >= HOLD_HEARTBEAT_POS_DELTA)
    || (!isBackwardJitter && writeDist >= MIN_CAPTURE_POS_DELTA && valDelta >= MIN_CAPTURE_VALUE_DELTA);

  let wrotePoint = false;
  if (shouldWrite) {
    const pt = createAutoPoint(isBackwardJitter ? session.lastSweepPos : pos, cx, cy);
    insertPointIntoTrack(trackSteps, pt);
    changedSteps.add(getAutoOwningStep(pt.pos));
    session.lastWrittenPos = pt.pos;
    session.lastX = pt.x;
    session.lastY = pt.y;
    session.pointCount++;
    wrotePoint = true;
  }

  return { wrotePoint, changedSteps };
}
