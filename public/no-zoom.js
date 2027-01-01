'use strict';

(function () {
  // Mobile Safari and some tablet browsers ignore viewport zoom limits. Lock
  // page-level pinch, gesture, double-tap, wheel, and keyboard zoom while
  // keeping normal scrolling and interactive controls responsive.
  var INTERACTIVE_SELECTOR = 'a, button, input, select, textarea, label, summary, [role="button"], [role="tab"]';
  var FORM_FIELD_SELECTOR = 'input, select, textarea';
  var LOCKED_VIEWPORT = 'width=device-width, initial-scale=1.0, maximum-scale=1.0, minimum-scale=1.0, user-scalable=no, viewport-fit=cover';
  var ZOOM_KEYS = new Set(['+', '-', '=', '_', '0']);
  var ZOOM_CODES = new Set(['Equal', 'Minus', 'Digit0', 'NumpadAdd', 'NumpadSubtract', 'Numpad0']);

  var touchStartX = 0;
  var touchStartY = 0;
  var touchMoved = false;
  var lastTouchEnd = 0;
  var lastTouchX = 0;
  var lastTouchY = 0;
  var lastReset = 0;
  var resetTimer = null;

  function isPinchEvent(event) {
    return (event.touches && event.touches.length > 1) ||
      (typeof event.scale === 'number' && event.scale !== 1);
  }

  function preventGesture(event) {
    event.preventDefault();
  }

  document.addEventListener('gesturestart', preventGesture, { passive: false, capture: true });
  document.addEventListener('gesturechange', preventGesture, { passive: false, capture: true });
  document.addEventListener('gestureend', preventGesture, { passive: false, capture: true });

  document.addEventListener('touchstart', function (event) {
    if (isPinchEvent(event)) {
      event.preventDefault();
      touchMoved = true;
      lastTouchEnd = 0;
      return;
    }
    if (event.touches && event.touches.length === 1) {
      touchStartX = event.touches[0].clientX;
      touchStartY = event.touches[0].clientY;
      touchMoved = false;
    }
  }, { passive: false, capture: true });

  document.addEventListener('touchmove', function (event) {
    if (isPinchEvent(event)) {
      event.preventDefault();
      touchMoved = true;
      lastTouchEnd = 0;
      return;
    }
    if (event.touches && event.touches.length === 1 && !touchMoved) {
      var dx = event.touches[0].clientX - touchStartX;
      var dy = event.touches[0].clientY - touchStartY;
      if (Math.hypot(dx, dy) > 12) {
        touchMoved = true;
      }
    }
  }, { passive: false, capture: true });

  document.addEventListener('touchcancel', function () {
    touchMoved = true;
    lastTouchEnd = 0;
  }, { passive: true, capture: true });

  document.addEventListener('touchend', function (event) {
    if (event.touches && event.touches.length > 0) return;
    if (touchMoved) {
      lastTouchEnd = 0;
      return;
    }
    var touch = event.changedTouches && event.changedTouches[0];
    if (!touch) return;
    var now = Date.now();
    var target = event.target;
    var isInteractive = target && typeof target.closest === 'function' && target.closest(INTERACTIVE_SELECTOR);
    var closeTap = Math.hypot(touch.clientX - lastTouchX, touch.clientY - lastTouchY) < 40;
    if (now - lastTouchEnd <= 350 && closeTap && !isInteractive) {
      event.preventDefault();
      lastTouchEnd = 0;
      return;
    }
    lastTouchEnd = now;
    lastTouchX = touch.clientX;
    lastTouchY = touch.clientY;
  }, { passive: false, capture: true });

  window.addEventListener('wheel', function (event) {
    if (event.ctrlKey || event.metaKey) event.preventDefault();
  }, { passive: false, capture: true });

  document.addEventListener('dblclick', function (event) {
    var target = event.target;
    if (target && typeof target.closest === 'function' && target.closest('input, textarea, [contenteditable]')) return;
    event.preventDefault();
  }, { capture: true });

  window.addEventListener('keydown', function (event) {
    if ((event.ctrlKey || event.metaKey) && (ZOOM_KEYS.has(event.key) || ZOOM_CODES.has(event.code))) {
      event.preventDefault();
    }
  }, { passive: false, capture: true });

  function resetViewportScale() {
    var now = Date.now();
    if (!window.visualViewport || window.visualViewport.scale <= 1.01) return;
    if (now - lastReset < 400) return;
    var meta = document.querySelector('meta[name="viewport"]');
    if (!meta) return;
    lastReset = now;
    var locked = meta.getAttribute('content') || LOCKED_VIEWPORT;
    var temp = locked.replace(/maximum-scale=[^,\s]+/, 'maximum-scale=1.5');
    if (temp === locked) temp = LOCKED_VIEWPORT.replace('maximum-scale=1.0', 'maximum-scale=1.5');
    meta.setAttribute('content', temp);
    requestAnimationFrame(function () {
      meta.setAttribute('content', LOCKED_VIEWPORT);
    });
  }

  function scheduleViewportReset(delayMs) {
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(function () {
      resetTimer = null;
      resetViewportScale();
    }, delayMs);
  }

  document.addEventListener('focusout', function () {
    setTimeout(function () {
      var active = document.activeElement;
      if (active && typeof active.matches === 'function' && active.matches(FORM_FIELD_SELECTOR)) return;
      scheduleViewportReset(0);
    }, 120);
  }, { capture: true });

  window.addEventListener('orientationchange', function () {
    scheduleViewportReset(200);
  });
})();
