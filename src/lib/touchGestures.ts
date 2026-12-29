import { useEffect, useState } from 'react'

export type StudyGesture =
  | 'tap'
  | 'swipe-left'
  | 'swipe-right'
  | 'two-finger-tap'

export type TouchAxisLock = 'undecided' | 'horizontal' | 'vertical'

export interface TouchVelocitySample {
  x: number
  t: number
}

export interface GestureDragProgress {
  dx: number
  thresholdMet: boolean
}

export const EDGE_DEADZONE_PX = 14
export const SWIPE_LOCK_SLOP_PX = 8
export const SWIPE_DIRECTION_RATIO = 1.1
export const SWIPE_FEEDBACK_START_PX = 8
export const SWIPE_FLICK_MIN_DISTANCE_PX = 18
export const SWIPE_FLICK_MIN_VELOCITY = 0.15
export const SWIPE_THRESHOLD_PX = 30
export const RECENT_VELOCITY_WINDOW_MS = 80
export const TAP_MAX_DISTANCE_PX = 14
export const TAP_MAX_DURATION_MS = 350
export const TWO_FINGER_MAX_DISTANCE_PX = 24
export const TWO_FINGER_MAX_DURATION_MS = 400

const MAX_VELOCITY_SAMPLES = 4
const TAKEOFF_JUMP_PX = 4
const TAKEOFF_FRAME_MS = 16

export const INTERACTIVE_TARGET_SELECTOR = [
  'button',
  'a',
  'audio',
  'video',
  'input',
  'textarea',
  'select',
  'details',
  'summary',
  '[role="button"]',
  '.kioku-sound-btn',
  '[data-kioku-sound]',
  '[contenteditable="true"]',
  '[contenteditable=""]',
].join(', ')

const EDITABLE_TARGET_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""]'

/**
 * Returns true for touch-primary devices (coarse pointer such as phones and
 * Android/iOS tablets regardless of landscape width) or narrow viewports (< 768px).
 */
export function isTouchPrimaryDevice(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return (
    window.matchMedia('(pointer: coarse)').matches ||
    window.matchMedia('(max-width: 767px)').matches
  )
}

/**
 * Returns true on any device with touch input capability (used for the default
 * ON state of the persisted Touch Gestures preference).
 */
export function isTouchCapableDevice(): boolean {
  if (typeof window === 'undefined') return false
  const hasCoarsePointer =
    typeof window.matchMedia === 'function' &&
    (window.matchMedia('(pointer: coarse)').matches ||
      window.matchMedia('(any-pointer: coarse)').matches)
  const hasTouchPoints =
    typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0
  return hasCoarsePointer || hasTouchPoints || isTouchPrimaryDevice()
}

/**
 * React hook that reactively tracks whether the current viewport/input is
 * touch-primary (`pointer: coarse` or `< 768px`).
 */
export function useIsTouchPrimary(): boolean {
  const [isTouchPrimary, setIsTouchPrimary] = useState<boolean>(() =>
    isTouchPrimaryDevice(),
  )

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return
    }
    const coarseMq = window.matchMedia('(pointer: coarse)')
    const narrowMq = window.matchMedia('(max-width: 767px)')

    const update = () => {
      setIsTouchPrimary(coarseMq.matches || narrowMq.matches)
    }

    update()
    coarseMq.addEventListener('change', update)
    narrowMq.addEventListener('change', update)

    return () => {
      coarseMq.removeEventListener('change', update)
      narrowMq.removeEventListener('change', update)
    }
  }, [])

  return isTouchPrimary
}

export function isInteractiveTouchTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest(INTERACTIVE_TARGET_SELECTOR)) return true
  const label = target.closest('label')
  if (label instanceof HTMLLabelElement && label.control) return true
  return false
}

export function isEditableTouchTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(target.closest(EDITABLE_TARGET_SELECTOR))
}

export function isEditableActiveElement(): boolean {
  if (typeof document === 'undefined') return false
  return isEditableTouchTarget(document.activeElement)
}

export function hasActiveTextSelection(): boolean {
  if (typeof window === 'undefined') return false
  const text = window.getSelection()?.toString() ?? ''
  return text.trim().length > 0
}

/**
 * Records a rolling `(x, t)` sample during `touchmove`, preserving at most the
 * latest 3-4 samples within the recent 80ms window. If a thumb rested silently
 * and then jumped `>= 4px` on a single move, stamps the takeoff position one
 * frame earlier so idle rest time never dilutes flick velocity.
 */
export function pushRecentTouchSample(
  samples: TouchVelocitySample[],
  x: number,
  t: number,
): void {
  const prev = samples.length > 0 ? samples[samples.length - 1] : null
  if (
    prev &&
    t - prev.t > RECENT_VELOCITY_WINDOW_MS &&
    Math.abs(x - prev.x) >= TAKEOFF_JUMP_PX
  ) {
    samples.push({ x: prev.x, t: Math.max(prev.t, t - TAKEOFF_FRAME_MS) })
  }

  samples.push({ x, t })

  while (
    samples.length > MAX_VELOCITY_SAMPLES ||
    (samples.length > 2 && t - samples[0].t > RECENT_VELOCITY_WINDOW_MS)
  ) {
    samples.shift()
  }
}

/**
 * Computes signed horizontal velocity (px/ms) across the recent 80ms window.
 * Positive = moving right, negative = moving left.
 */
export function computeRecentVelocityX(
  samples: readonly TouchVelocitySample[],
  endX: number,
  endT: number,
): number {
  if (samples.length === 0) return 0

  let anchor: TouchVelocitySample | null = null
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i]
    if (endT - s.t <= RECENT_VELOCITY_WINDOW_MS) {
      anchor = s
      break
    }
  }

  if (!anchor) return 0
  return (endX - anchor.x) / Math.max(endT - anchor.t, 1)
}

/**
 * Resolves the 3-state axis lock once movement exceeds `SWIPE_LOCK_SLOP_PX` (8px):
 * - `|dx| > |dy| * 1.1` -> `'horizontal'`
 * - `|dy| >= |dx|` -> `'vertical'`
 * - Otherwise stays `'undecided'` until a subsequent move breaks the tie.
 */
export function resolveAxisLock(
  current: TouchAxisLock,
  dx: number,
  dy: number,
): TouchAxisLock {
  if (current !== 'undecided') return current
  const absX = Math.abs(dx)
  const absY = Math.abs(dy)
  if (Math.hypot(dx, dy) <= SWIPE_LOCK_SLOP_PX) return 'undecided'
  if (absX > absY * SWIPE_DIRECTION_RATIO) return 'horizontal'
  if (absY >= absX) return 'vertical'
  return 'undecided'
}

/**
 * Returns true when a Back-side horizontal gesture satisfies either:
 * - Small quick flick: `|dx| >= 18px` AND recent directional velocity `>= 0.15 px/ms`, OR
 * - Short deliberate drag: `|dx| >= 30px`,
 * while locked `'horizontal'` (or never locked `'vertical'` with `|dx| > |dy| * 1.1`).
 */
export function isHorizontalSwipeTriggered(
  dx: number,
  dy: number,
  recentVelocityX: number,
  axisLock: TouchAxisLock,
): boolean {
  if (axisLock === 'vertical') return false
  const absX = Math.abs(dx)
  const absY = Math.abs(dy)
  if (axisLock !== 'horizontal' && absX <= absY * SWIPE_DIRECTION_RATIO) {
    return false
  }
  if (absX >= SWIPE_THRESHOLD_PX) return true
  const directionalVelocity = dx >= 0 ? recentVelocityX : -recentVelocityX
  return (
    absX >= SWIPE_FLICK_MIN_DISTANCE_PX &&
    directionalVelocity >= SWIPE_FLICK_MIN_VELOCITY
  )
}

/**
 * Computes responsive horizontal card displacement during a swipe, starting
 * immediately as soon as horizontal locks (`SWIPE_FEEDBACK_START_PX = 8px`).
 */
export function computeVisualDragOffset(dx: number): number {
  const abs = Math.abs(dx)
  if (abs < SWIPE_FEEDBACK_START_PX) return 0
  const clamped = Math.min(abs * 0.55, 52)
  return dx < 0 ? -clamped : clamped
}

/**
 * Builds the lightweight inline gesture listener injected into study card iframes.
 * Mirrors the outer native touch listener with identical 3-state axis locking,
 * non-passive `touchmove` (`preventDefault` on horizontal lock), rolling 80ms
 * recent velocity, `touchcancel` swipe recovery, and instant drag feedback.
 */
export function buildIframeGestureScript(side: 'front' | 'back'): string {
  const serializedSide = JSON.stringify(side)
  const serializedInteractive = JSON.stringify(INTERACTIVE_TARGET_SELECTOR)
  const serializedEditable = JSON.stringify(EDITABLE_TARGET_SELECTOR)

  return `
  (function () {
    var SIDE = ${serializedSide};
    var INTERACTIVE_SELECTOR = ${serializedInteractive};
    var EDITABLE_SELECTOR = ${serializedEditable};
    var SWIPE_THRESHOLD = ${SWIPE_THRESHOLD_PX};
    var SWIPE_FLICK_MIN_DIST = ${SWIPE_FLICK_MIN_DISTANCE_PX};
    var SWIPE_FLICK_MIN_VEL = ${SWIPE_FLICK_MIN_VELOCITY};
    var SWIPE_RATIO = ${SWIPE_DIRECTION_RATIO};
    var LOCK_SLOP = ${SWIPE_LOCK_SLOP_PX};
    var FEEDBACK_START = ${SWIPE_FEEDBACK_START_PX};
    var VEL_WINDOW_MS = ${RECENT_VELOCITY_WINDOW_MS};
    var MAX_SAMPLES = ${MAX_VELOCITY_SAMPLES};
    var TAKEOFF_JUMP = ${TAKEOFF_JUMP_PX};
    var TAKEOFF_FRAME_MS = ${TAKEOFF_FRAME_MS};
    var TAP_MAX_DIST = ${TAP_MAX_DISTANCE_PX};
    var TAP_MAX_MS = ${TAP_MAX_DURATION_MS};
    var TWO_FINGER_MAX_DIST = ${TWO_FINGER_MAX_DISTANCE_PX};
    var TWO_FINGER_MAX_MS = ${TWO_FINGER_MAX_DURATION_MS};

    var gesturesEnabled = true;
    var leftDeadzonePx = ${EDGE_DEADZONE_PX};
    var rightDeadzonePx = ${EDGE_DEADZONE_PX};

    var single = null;
    var twoFinger = null;
    var dragActive = false;

    function getElement(target) {
      if (!target) return null;
      if (target.nodeType === 1) return target;
      return target.parentElement || null;
    }

    function isInteractive(target) {
      var el = getElement(target);
      if (!el || typeof el.closest !== 'function') return false;
      if (el.closest(INTERACTIVE_SELECTOR)) return true;
      var lbl = el.closest('label');
      if (lbl && lbl.control) return true;
      return false;
    }

    function isEditable(target) {
      var el = getElement(target);
      if (!el || typeof el.closest !== 'function') return false;
      return Boolean(el.closest(EDITABLE_SELECTOR));
    }

    function hasSelection() {
      try {
        var sel = window.getSelection ? window.getSelection() : null;
        return Boolean(sel && String(sel.toString() || '').trim().length > 0);
      } catch (_err) {
        return false;
      }
    }

    function pushSample(samples, x, t) {
      var prev = samples.length > 0 ? samples[samples.length - 1] : null;
      if (prev && t - prev.t > VEL_WINDOW_MS && Math.abs(x - prev.x) >= TAKEOFF_JUMP) {
        samples.push({ x: prev.x, t: Math.max(prev.t, t - TAKEOFF_FRAME_MS) });
      }
      samples.push({ x: x, t: t });
      while (
        samples.length > MAX_SAMPLES ||
        (samples.length > 2 && t - samples[0].t > VEL_WINDOW_MS)
      ) {
        samples.shift();
      }
    }

    function computeRecentVx(samples, endX, endT) {
      if (!samples || samples.length === 0) return 0;
      var anchor = null;
      for (var i = 0; i < samples.length; i += 1) {
        if (endT - samples[i].t <= VEL_WINDOW_MS) {
          anchor = samples[i];
          break;
        }
      }
      if (!anchor) return 0;
      return (endX - anchor.x) / Math.max(endT - anchor.t, 1);
    }

    function isSwipeTriggered(dx, dy, vx, axisLock) {
      if (axisLock === 'vertical') return false;
      var absX = Math.abs(dx);
      var absY = Math.abs(dy);
      if (axisLock !== 'horizontal' && absX <= absY * SWIPE_RATIO) return false;
      if (absX >= SWIPE_THRESHOLD) return true;
      var dirVel = dx >= 0 ? vx : -vx;
      return absX >= SWIPE_FLICK_MIN_DIST && dirVel >= SWIPE_FLICK_MIN_VEL;
    }

    function postGesture(gesture, startX) {
      if (!window.parent) return;
      var msg = {
        type: 'kioku:gesture',
        gesture: gesture,
        frameId: FRAME_ID
      };
      if (typeof startX === 'number') {
        msg.startX = startX;
      }
      window.parent.postMessage(msg, '*');
    }

    function postDrag(phase, dx, thresholdMet) {
      if (!window.parent) return;
      window.parent.postMessage({
        type: 'kioku:gesture-drag',
        frameId: FRAME_ID,
        phase: phase,
        dx: dx,
        thresholdMet: Boolean(thresholdMet)
      }, '*');
    }

    function endDragIfActive() {
      if (dragActive) {
        dragActive = false;
        postDrag('end', 0, false);
      }
    }

    window.addEventListener('message', function (event) {
      var data = event.data;
      if (!data || data.type !== 'kioku-gesture-config') return;
      if (typeof data.enabled === 'boolean') {
        gesturesEnabled = data.enabled;
        if (!gesturesEnabled) {
          single = null;
          twoFinger = null;
          endDragIfActive();
        }
      }
      if (typeof data.leftDeadzonePx === 'number' && isFinite(data.leftDeadzonePx)) {
        leftDeadzonePx = Math.max(0, data.leftDeadzonePx);
      }
      if (typeof data.rightDeadzonePx === 'number' && isFinite(data.rightDeadzonePx)) {
        rightDeadzonePx = Math.max(0, data.rightDeadzonePx);
      }
    });

    document.addEventListener('touchstart', function (event) {
      if (!gesturesEnabled) {
        single = null;
        twoFinger = null;
        endDragIfActive();
        return;
      }

      var count = event.touches.length;

      if (count === 1) {
        var t = event.touches[0];
        var now = Date.now();
        var width = window.innerWidth || document.documentElement.clientWidth || 0;
        var inDeadzone =
          t.clientX < leftDeadzonePx ||
          (width > 0 && t.clientX > width - rightDeadzonePx);

        single = {
          id: t.identifier,
          startX: t.clientX,
          startY: t.clientY,
          lastX: t.clientX,
          lastY: t.clientY,
          startTime: now,
          samples: [{ x: t.clientX, t: now }],
          interactive: isInteractive(event.target),
          editable: isEditable(event.target),
          editableFocusedAtStart: isEditable(document.activeElement),
          hadSelectionAtStart: hasSelection(),
          inDeadzone: inDeadzone,
          axisLock: 'undecided',
          maxDist: 0
        };
        twoFinger = null;
        endDragIfActive();
        return;
      }

      if (count === 2) {
        var firstTime = single ? single.startTime : Date.now();
        var movedBeforeSecond = Boolean(single && single.maxDist > TWO_FINGER_MAX_DIST);
        var editableInvolved =
          (single && (single.editable || single.editableFocusedAtStart)) ||
          isEditable(event.target) ||
          isEditable(document.activeElement);
        var selectionInvolved =
          (single && single.hadSelectionAtStart) || hasSelection();
        var prevSingle = single;

        single = null;
        endDragIfActive();

        if (twoFinger && twoFinger.invalid) return;

        var starts = Object.create(null);
        for (var i = 0; i < event.touches.length; i += 1) {
          var pt = event.touches[i];
          if (prevSingle && pt.identifier === prevSingle.id) {
            starts[pt.identifier] = { x: prevSingle.startX, y: prevSingle.startY };
          } else {
            starts[pt.identifier] = { x: pt.clientX, y: pt.clientY };
          }
        }

        twoFinger = {
          startTime: firstTime,
          starts: starts,
          maxTouches: 2,
          invalid: movedBeforeSecond || editableInvolved || selectionInvolved
        };
        return;
      }

      // 3+ fingers: invalidate all gestures
      single = null;
      endDragIfActive();
      twoFinger = {
        startTime: Date.now(),
        starts: Object.create(null),
        maxTouches: count,
        invalid: true
      };
    }, { passive: true });

    document.addEventListener('touchmove', function (event) {
      if (!gesturesEnabled) return;

      if (twoFinger) {
        if (!twoFinger.invalid) {
          for (var i = 0; i < event.touches.length; i += 1) {
            var pt = event.touches[i];
            var orig = twoFinger.starts[pt.identifier];
            if (orig) {
              var distTwo = Math.hypot(pt.clientX - orig.x, pt.clientY - orig.y);
              if (distTwo > TWO_FINGER_MAX_DIST) {
                twoFinger.invalid = true;
                break;
              }
            }
          }
        }
        return;
      }

      if (!single || event.touches.length !== 1) return;
      var t = event.touches[0];
      if (t.identifier !== single.id) return;

      var now = Date.now();
      var dx = t.clientX - single.startX;
      var dy = t.clientY - single.startY;
      var absX = Math.abs(dx);
      var absY = Math.abs(dy);
      var dist = Math.hypot(dx, dy);

      single.lastX = t.clientX;
      single.lastY = t.clientY;
      if (dist > single.maxDist) {
        single.maxDist = dist;
      }
      pushSample(single.samples, t.clientX, now);

      if (SIDE !== 'back') return;
      if (single.inDeadzone || single.interactive || single.hadSelectionAtStart) return;

      if (single.axisLock === 'undecided' && dist > LOCK_SLOP) {
        if (absX > absY * SWIPE_RATIO) {
          single.axisLock = 'horizontal';
        } else if (absY >= absX) {
          single.axisLock = 'vertical';
        }
      }

      if (single.axisLock === 'horizontal') {
        if (hasSelection()) {
          single.axisLock = 'vertical';
          endDragIfActive();
          return;
        }
        if (event.cancelable) {
          event.preventDefault();
        }
        if (absX >= FEEDBACK_START) {
          dragActive = true;
          var vx = computeRecentVx(single.samples, t.clientX, now);
          var thresholdMet = isSwipeTriggered(dx, dy, vx, 'horizontal');
          postDrag('move', dx, thresholdMet);
        } else if (dragActive) {
          endDragIfActive();
        }
      }
    }, { passive: false });

    document.addEventListener('touchend', function (event) {
      if (!gesturesEnabled) {
        single = null;
        twoFinger = null;
        endDragIfActive();
        return;
      }

      if (twoFinger) {
        if (!twoFinger.invalid) {
          for (var i = 0; i < event.changedTouches.length; i += 1) {
            var ct = event.changedTouches[i];
            var orig = twoFinger.starts[ct.identifier];
            if (orig) {
              var distTwo = Math.hypot(ct.clientX - orig.x, ct.clientY - orig.y);
              if (distTwo > TWO_FINGER_MAX_DIST) {
                twoFinger.invalid = true;
              }
            }
          }
        }
        if (event.touches.length === 0) {
          var elapsedTwo = Date.now() - twoFinger.startTime;
          var isValidTwoFinger =
            !twoFinger.invalid &&
            twoFinger.maxTouches === 2 &&
            elapsedTwo <= TWO_FINGER_MAX_MS &&
            !hasSelection();
          twoFinger = null;
          if (isValidTwoFinger) {
            postGesture('two-finger-tap');
          }
        }
        return;
      }

      if (!single) {
        endDragIfActive();
        return;
      }

      var ended = null;
      for (var j = 0; j < event.changedTouches.length; j += 1) {
        if (event.changedTouches[j].identifier === single.id) {
          ended = event.changedTouches[j];
          break;
        }
      }

      var state = single;
      single = null;
      endDragIfActive();

      if (!ended) return;

      var endT = Date.now();
      var dx = ended.clientX - state.startX;
      var dy = ended.clientY - state.startY;
      var duration = endT - state.startTime;

      if (state.hadSelectionAtStart || hasSelection()) {
        return;
      }

      // Back side: responsive small flick or short deliberate drag
      if (SIDE === 'back') {
        var vx = computeRecentVx(state.samples, ended.clientX, endT);
        if (
          !state.inDeadzone &&
          !state.interactive &&
          isSwipeTriggered(dx, dy, vx, state.axisLock)
        ) {
          postGesture(dx > 0 ? 'swipe-right' : 'swipe-left', state.startX);
        }
        return;
      }

      // Front side: forgiving single-tap to reveal answer (no double-tap delay)
      if (
        !state.interactive &&
        !state.editableFocusedAtStart &&
        state.maxDist <= TAP_MAX_DIST &&
        Math.hypot(dx, dy) <= TAP_MAX_DIST &&
        duration <= TAP_MAX_MS
      ) {
        postGesture('tap');
      }
    }, { passive: true });

    document.addEventListener('touchcancel', function () {
      var state = single;
      single = null;
      twoFinger = null;
      endDragIfActive();

      if (
        !gesturesEnabled ||
        !state ||
        SIDE !== 'back' ||
        state.axisLock !== 'horizontal' ||
        state.inDeadzone ||
        state.interactive ||
        state.hadSelectionAtStart ||
        hasSelection()
      ) {
        return;
      }

      var now = Date.now();
      var dx = state.lastX - state.startX;
      var dy = state.lastY - state.startY;
      var vx = computeRecentVx(state.samples, state.lastX, now);
      if (isSwipeTriggered(dx, dy, vx, 'horizontal')) {
        postGesture(dx > 0 ? 'swipe-right' : 'swipe-left', state.startX);
      }
    }, { passive: true });
  })();`
}
