import { useEffect, useState } from 'react'

export type StudyGesture =
  | 'tap'
  | 'swipe-left'
  | 'swipe-right'
  | 'two-finger-tap'

export interface GestureDragProgress {
  dx: number
  thresholdMet: boolean
}

export const EDGE_DEADZONE_PX = 18
export const SWIPE_THRESHOLD_PX = 45
export const SWIPE_FLICK_MIN_DISTANCE_PX = 28
export const SWIPE_FLICK_MIN_VELOCITY = 0.3
export const SWIPE_DIRECTION_RATIO = 1.2
export const SWIPE_LOCK_SLOP_PX = 10
export const SWIPE_FEEDBACK_START_PX = 15
export const TAP_MAX_DISTANCE_PX = 12
export const TAP_MAX_DURATION_MS = 350
export const TWO_FINGER_MAX_DISTANCE_PX = 24
export const TWO_FINGER_MAX_DURATION_MS = 400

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
 * Returns true when a completed horizontal gesture satisfies either a quick
 * flick (`|dx| >= 28px` and `velocity >= 0.30 px/ms`) or a deliberate drag
 * (`|dx| >= 45px`), while remaining horizontally dominant (`|dx| > |dy| * 1.2`).
 */
export function isHorizontalSwipeTriggered(
  dx: number,
  dy: number,
  elapsedMs: number,
): boolean {
  const absX = Math.abs(dx)
  const absY = Math.abs(dy)
  if (absX <= absY * SWIPE_DIRECTION_RATIO) return false
  if (absX >= SWIPE_THRESHOLD_PX) return true
  const velocity = absX / Math.max(elapsedMs, 1)
  return (
    absX >= SWIPE_FLICK_MIN_DISTANCE_PX &&
    velocity >= SWIPE_FLICK_MIN_VELOCITY
  )
}

/**
 * Computes damped horizontal card displacement during a swipe, starting early
 * at `SWIPE_FEEDBACK_START_PX` (~15px) for immediate tactile confirmation.
 */
export function computeVisualDragOffset(dx: number): number {
  const abs = Math.abs(dx)
  if (abs < SWIPE_FEEDBACK_START_PX) return 0
  const clamped = Math.min(abs * 0.48, 52)
  return dx < 0 ? -clamped : clamped
}

/**
 * Builds the lightweight inline gesture listener injected into study card iframes.
 * Uses the exact same constants as the outer React container and posts:
 *   - `{ type: 'kioku:gesture', gesture: 'tap' | 'swipe-left' | 'swipe-right' | 'two-finger-tap', frameId, startX? }`
 *   - `{ type: 'kioku:gesture-drag', frameId, phase: 'move' | 'end', dx, thresholdMet }`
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
        var width = window.innerWidth || document.documentElement.clientWidth || 0;
        var inDeadzone =
          t.clientX < leftDeadzonePx ||
          (width > 0 && t.clientX > width - rightDeadzonePx);

        single = {
          id: t.identifier,
          startX: t.clientX,
          startY: t.clientY,
          startTime: Date.now(),
          interactive: isInteractive(event.target),
          editable: isEditable(event.target),
          editableFocusedAtStart: isEditable(document.activeElement),
          hadSelectionAtStart: hasSelection(),
          inDeadzone: inDeadzone,
          axisLock: null,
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
              var dist = Math.hypot(pt.clientX - orig.x, pt.clientY - orig.y);
              if (dist > TWO_FINGER_MAX_DIST) {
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

      var dx = t.clientX - single.startX;
      var dy = t.clientY - single.startY;
      var absX = Math.abs(dx);
      var absY = Math.abs(dy);
      var dist = Math.hypot(dx, dy);
      if (dist > single.maxDist) {
        single.maxDist = dist;
      }

      if (SIDE !== 'back') return;
      if (single.inDeadzone || single.interactive || single.hadSelectionAtStart) return;

      if (single.axisLock === null && (absX >= LOCK_SLOP || absY >= LOCK_SLOP)) {
        if (absX > absY * SWIPE_RATIO) {
          single.axisLock = 'horizontal';
        } else {
          single.axisLock = 'vertical';
        }
      }

      if (single.axisLock === 'horizontal') {
        if (hasSelection()) {
          single.axisLock = 'vertical';
          endDragIfActive();
          return;
        }
        if (absX >= FEEDBACK_START) {
          dragActive = true;
          var thresholdMet = absX >= SWIPE_THRESHOLD && absX > absY * SWIPE_RATIO;
          postDrag('move', dx, thresholdMet);
        } else if (dragActive) {
          endDragIfActive();
        }
      }
    }, { passive: true });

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
              var dist = Math.hypot(ct.clientX - orig.x, ct.clientY - orig.y);
              if (dist > TWO_FINGER_MAX_DIST) {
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

      var dx = ended.clientX - state.startX;
      var dy = ended.clientY - state.startY;
      var absX = Math.abs(dx);
      var absY = Math.abs(dy);
      var duration = Date.now() - state.startTime;

      if (state.hadSelectionAtStart || hasSelection()) {
        return;
      }

      // Back side: horizontal swipe or quick flick (no vertical swipes)
      if (SIDE === 'back') {
        var velocity = absX / Math.max(duration, 1);
        var isQuickFlick =
          absX >= SWIPE_FLICK_MIN_DIST && velocity >= SWIPE_FLICK_MIN_VEL;
        var isDeliberateDrag = absX >= SWIPE_THRESHOLD;
        if (
          !state.inDeadzone &&
          !state.interactive &&
          state.axisLock !== 'vertical' &&
          absX > absY * SWIPE_RATIO &&
          (isQuickFlick || isDeliberateDrag)
        ) {
          postGesture(dx > 0 ? 'swipe-right' : 'swipe-left', state.startX);
        }
        return;
      }

      // Front side: single-tap to reveal answer (no double-tap delay)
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
      single = null;
      twoFinger = null;
      endDragIfActive();
    }, { passive: true });
  })();`
}
