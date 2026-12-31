'use strict';

// Mobile Safari ignores viewport zoom limits. Prevent page-level pinch,
// gesture, and double-tap zoom while preserving one-finger scrolling and
// normal interactive controls.
const INTERACTIVE_SELECTOR = 'a, button, input, select, textarea, label, summary, [role="button"], [role="tab"]';

document.addEventListener('gesturestart', (event) => event.preventDefault(), { passive: false });
document.addEventListener('gesturechange', (event) => event.preventDefault(), { passive: false });
document.addEventListener('gestureend', (event) => event.preventDefault(), { passive: false });

document.addEventListener('touchstart', (event) => {
  if ((event.touches && event.touches.length > 1) || (typeof event.scale === 'number' && event.scale !== 1)) {
    event.preventDefault();
  }
}, { passive: false });

document.addEventListener('touchmove', (event) => {
  if ((event.touches && event.touches.length > 1) || (typeof event.scale === 'number' && event.scale !== 1)) {
    event.preventDefault();
  }
}, { passive: false });

let lastTouchEnd = 0;
document.addEventListener('touchend', (event) => {
  const now = Date.now();
  const target = event.target;
  const isInteractive = target && typeof target.closest === 'function' && target.closest(INTERACTIVE_SELECTOR);
  if (now - lastTouchEnd <= 300 && !isInteractive) {
    event.preventDefault();
  }
  lastTouchEnd = now;
}, { passive: false });

document.addEventListener('wheel', (event) => {
  if (event.ctrlKey || event.metaKey) event.preventDefault();
}, { passive: false });

document.addEventListener('dblclick', (event) => {
  const target = event.target;
  if (target && typeof target.closest === 'function' && target.closest('input, textarea')) return;
  event.preventDefault();
});

window.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && (
    event.key === '+' || event.key === '-' || event.key === '=' ||
    event.key === '0' || event.code === 'NumpadAdd' || event.code === 'NumpadSubtract'
  )) {
    event.preventDefault();
  }
}, { passive: false });
