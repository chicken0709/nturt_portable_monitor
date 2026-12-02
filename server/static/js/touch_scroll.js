// Drag-to-scroll for the Raspberry Pi touchscreen.
//
// The Pi desktop (labwc) runs with touchscreen mouse emulation on, so that the
// desktop icons and other apps respond to taps. Chromium therefore sees a finger
// drag as a mouse drag, which selects text instead of scrolling. This script
// turns mouse drags into scrolling, with a little momentum, while taps still
// click normally.
(() => {
    const DRAG_THRESHOLD_PX = 8;
    const FRICTION = 0.92;           // momentum decay per frame
    const MIN_VELOCITY = 0.05;       // px per ms; below this momentum stops

    // Elements that handle mouse drags themselves keep their normal behaviour.
    const EXCLUDED = [
        'input', 'textarea', 'select', 'option', '[contenteditable]',
        '.leaflet-container', '.xterm', '#timelineSlider',
        '[data-no-drag-scroll]',
    ].join(',');

    let start = null;                // { x, y, lastX, lastY, lastT, vx, vy }
    let dragging = false;
    let suppressClick = false;
    let momentumFrame = 0;

    function canScroll(el, axis, delta) {
        if (el === document.scrollingElement) {
            return axis === 'x'
                ? (delta < 0 ? el.scrollLeft > 0 : el.scrollLeft + window.innerWidth < el.scrollWidth - 1)
                : (delta < 0 ? el.scrollTop > 0 : el.scrollTop + window.innerHeight < el.scrollHeight - 1);
        }
        const style = getComputedStyle(el);
        const overflow = axis === 'x' ? style.overflowX : style.overflowY;
        if (overflow !== 'auto' && overflow !== 'scroll') return false;
        return axis === 'x'
            ? (delta < 0 ? el.scrollLeft > 0 : el.scrollLeft + el.clientWidth < el.scrollWidth - 1)
            : (delta < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1);
    }

    function scrollTarget(node, axis, delta) {
        for (let el = node; el && el.nodeType === 1; el = el.parentElement) {
            if (el === document.body || el === document.documentElement) break;
            if (canScroll(el, axis, delta)) return el;
        }
        const root = document.scrollingElement || document.documentElement;
        return canScroll(root, axis, delta) ? root : null;
    }

    // Content moves with the finger, so scroll opposite to the pointer motion.
    function scrollBy(node, dx, dy) {
        let moved = false;
        if (dx) {
            const el = scrollTarget(node, 'x', -dx);
            if (el) { el.scrollLeft -= dx; moved = true; }
        }
        if (dy) {
            const el = scrollTarget(node, 'y', -dy);
            if (el) { el.scrollTop -= dy; moved = true; }
        }
        return moved;
    }

    function stopMomentum() {
        if (momentumFrame) cancelAnimationFrame(momentumFrame);
        momentumFrame = 0;
    }

    function startMomentum(node, vx, vy) {
        let last = performance.now();
        const step = (now) => {
            const dt = Math.min(now - last, 50);
            last = now;
            vx *= FRICTION;
            vy *= FRICTION;
            if ((Math.abs(vx) < MIN_VELOCITY && Math.abs(vy) < MIN_VELOCITY) ||
                !scrollBy(node, vx * dt, vy * dt)) {
                momentumFrame = 0;
                return;
            }
            momentumFrame = requestAnimationFrame(step);
        };
        momentumFrame = requestAnimationFrame(step);
    }

    document.addEventListener('pointerdown', (e) => {
        stopMomentum();
        if (e.pointerType !== 'mouse' || e.button !== 0) return;
        if (e.target.closest && e.target.closest(EXCLUDED)) return;
        start = {
            target: e.target, x: e.clientX, y: e.clientY,
            lastX: e.clientX, lastY: e.clientY, lastT: e.timeStamp, vx: 0, vy: 0,
        };
        dragging = false;
    }, true);

    window.addEventListener('pointermove', (e) => {
        if (!start) return;
        if (!(e.buttons & 1)) { start = null; return; }
        if (!dragging) {
            if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < DRAG_THRESHOLD_PX) return;
            dragging = true;
            window.getSelection()?.removeAllRanges();
        }
        const dx = e.clientX - start.lastX;
        const dy = e.clientY - start.lastY;
        const dt = Math.max(e.timeStamp - start.lastT, 1);
        // Smooth the velocity so one jittery sample doesn't decide the fling.
        start.vx = 0.8 * (dx / dt) + 0.2 * start.vx;
        start.vy = 0.8 * (dy / dt) + 0.2 * start.vy;
        start.lastX = e.clientX;
        start.lastY = e.clientY;
        start.lastT = e.timeStamp;
        scrollBy(start.target, dx, dy);
        e.preventDefault();
    }, { capture: true, passive: false });

    window.addEventListener('pointerup', (e) => {
        if (!start) return;
        if (dragging) {
            suppressClick = true;
            setTimeout(() => { suppressClick = false; }, 0);
            // Fling only if the finger was still moving when it lifted.
            if (e.timeStamp - start.lastT < 80) startMomentum(start.target, start.vx, start.vy);
        }
        start = null;
        dragging = false;
    }, true);

    window.addEventListener('pointercancel', () => { start = null; dragging = false; }, true);

    // A drag must not also click the button it started on.
    window.addEventListener('click', (e) => {
        if (!suppressClick) return;
        suppressClick = false;
        e.preventDefault();
        e.stopPropagation();
    }, true);

    // Stop a drag from selecting text or dragging images and links.
    document.addEventListener('selectstart', (e) => { if (start) e.preventDefault(); }, true);
    document.addEventListener('dragstart', (e) => {
        if (start && !(e.target.closest && e.target.closest(EXCLUDED))) e.preventDefault();
    }, true);
})();
