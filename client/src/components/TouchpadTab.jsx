import { useState, useRef, useEffect } from 'react';
import { socket as defaultSocket } from '../socket';

const MOVE_THROTTLE_MS = 35; // ~28Hz max mouse movement emission rate to prevent mobile socket flooding

/**
 * Unified Remote & Touchpad Hub (WCAG AAA Compliant)
 * Combines:
 * 1. Interactive Touchpad Surface (touch-action: none, 35ms volatile throttle, Tap-to-Click, Double-Tap, 2-finger scroll, Mouse drag)
 * 2. Embedded Sensitivity Slider in the Touchpad Header
 * 3. Left Click & Right Click buttons directly below the surface
 * 4. Compact Remote Control Panel (Volume, Media Playback, YouTube & System Shortcuts)
 * Side-by-side on wide screens (lg:grid-cols-12), stacked tightly on mobile without long scrolling.
 */
export default function TouchpadTab({ socket = defaultSocket }) {
  const [sensitivity, setSensitivity] = useState(1.8);
  const sensitivityRef = useRef(1.8);
  const [scrollSpeed, setScrollSpeed] = useState(2);
  const scrollSpeedRef = useRef(2);
  const [isInteracting, setIsInteracting] = useState(false);
  const [gestureFeedback, setGestureFeedback] = useState('');
  const [isBigCursor, setIsBigCursor] = useState(false);

  // 35ms (~28Hz) motion accumulator refs
  const pendingDeltaRef = useRef({ dx: 0, dy: 0 });
  const moveThrottleTimerRef = useRef(null);
  const lastMoveEmitTimeRef = useRef(0);

  // Continuous hold scroll refs
  const scrollIntervalRef = useRef(null);
  const scrollTimeoutRef = useRef(null);
  const feedbackTimerRef = useRef(null);

  // Single & Double Tap tracking refs
  const touchStartRef = useRef({ x: 0, y: 0, time: 0 });
  const lastTouchRef = useRef({ x: 0, y: 0 });
  const hasMovedRef = useRef(false);
  const lastTapTimeRef = useRef(0);
  const singleTapTimerRef = useRef(null);

  // Two-finger scroll tracking refs
  const lastTwoFingerYRef = useRef(0);
  const isTwoFingerRef = useRef(false);

  // Desktop mouse drag fallback refs
  const isPointerDownRef = useRef(false);
  const pointerStartRef = useRef({ x: 0, y: 0, time: 0 });
  const pointerMovedRef = useRef(false);
  const lastPointerPosRef = useRef({ x: 0, y: 0 });

  useEffect(() => {
    sensitivityRef.current = sensitivity;
  }, [sensitivity]);

  useEffect(() => {
    scrollSpeedRef.current = scrollSpeed;
  }, [scrollSpeed]);

  useEffect(() => {
    const handleBigCursorStatus = (data) => {
      if (typeof data?.enabled === 'boolean') {
        setIsBigCursor(data.enabled);
      }
    };
    const handleRemoteFeedback = (data) => {
      if (data?.success && data?.message) {
        showFeedback(`✓ ${data.message}`);
      } else if (data?.error) {
        showFeedback(`✕ ${data.error}`);
      }
    };

    socket.on('big_cursor_status', handleBigCursorStatus);
    socket.on('remote_feedback', handleRemoteFeedback);

    return () => {
      socket.off('big_cursor_status', handleBigCursorStatus);
      socket.off('remote_feedback', handleRemoteFeedback);
      if (moveThrottleTimerRef.current) clearTimeout(moveThrottleTimerRef.current);
      if (singleTapTimerRef.current) clearTimeout(singleTapTimerRef.current);
      if (scrollTimeoutRef.current) clearTimeout(scrollTimeoutRef.current);
      if (scrollIntervalRef.current) clearInterval(scrollIntervalRef.current);
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    };
  }, [socket]);

  const showFeedback = (text) => {
    setGestureFeedback(text);
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => setGestureFeedback(''), 1400);
  };

  const triggerScroll = (dy) => {
    socket.emit('touchpad_scroll', { dy, speedMultiplier: scrollSpeedRef.current });
    showFeedback(dy < 0 ? '▲ تمرير لأعلى' : '▼ تمرير لأسفل');
  };

  const startContinuousScroll = (dy) => {
    stopContinuousScroll();
    triggerScroll(dy);
    scrollTimeoutRef.current = setTimeout(() => {
      scrollIntervalRef.current = setInterval(() => {
        socket.emit('touchpad_scroll', { dy: dy * 0.75, speedMultiplier: scrollSpeedRef.current });
      }, 70);
    }, 200);
  };

  const stopContinuousScroll = () => {
    if (scrollTimeoutRef.current) clearTimeout(scrollTimeoutRef.current);
    if (scrollIntervalRef.current) clearInterval(scrollIntervalRef.current);
    scrollTimeoutRef.current = null;
    scrollIntervalRef.current = null;
  };

  // Flush accumulated deltas at most once every 35ms (~28Hz) using socket.volatile.emit
  const flushPendingMove = () => {
    const { dx, dy } = pendingDeltaRef.current;
    if (dx !== 0 || dy !== 0) {
      pendingDeltaRef.current = { dx: 0, dy: 0 };
      lastMoveEmitTimeRef.current = performance.now();
      socket.volatile.emit('touchpad_move', { dx, dy });
    }
  };

  const scheduleFlush = () => {
    const now = performance.now();
    const elapsed = now - lastMoveEmitTimeRef.current;

    if (elapsed >= MOVE_THROTTLE_MS) {
      if (moveThrottleTimerRef.current) {
        clearTimeout(moveThrottleTimerRef.current);
        moveThrottleTimerRef.current = null;
      }
      flushPendingMove();
      return;
    }

    if (!moveThrottleTimerRef.current) {
      moveThrottleTimerRef.current = setTimeout(() => {
        moveThrottleTimerRef.current = null;
        flushPendingMove();
      }, MOVE_THROTTLE_MS - elapsed);
    }
  };

  // --- TOUCH EVENTS (Mobile & Touchscreens: 1-finger move/tap + 2-finger scroll) ---
  const handleTouchStart = (e) => {
    setIsInteracting(true);
    socket.emit('touchpad_start');
    const touches = e.touches;

    if (touches.length === 1) {
      isTwoFingerRef.current = false;
      const t = touches[0];
      touchStartRef.current = { x: t.clientX, y: t.clientY, time: Date.now() };
      lastTouchRef.current = { x: t.clientX, y: t.clientY };
      hasMovedRef.current = false;
    } else if (touches.length === 2) {
      isTwoFingerRef.current = true;
      hasMovedRef.current = true;
      lastTwoFingerYRef.current = (touches[0].clientY + touches[1].clientY) / 2;
    }
  };

  const handleTouchMove = (e) => {
    const touches = e.touches;

    if (touches.length === 1 && !isTwoFingerRef.current) {
      const t = touches[0];
      const rawDx = t.clientX - lastTouchRef.current.x;
      const rawDy = t.clientY - lastTouchRef.current.y;

      const distFromStart = Math.hypot(
        t.clientX - touchStartRef.current.x,
        t.clientY - touchStartRef.current.y
      );
      if (distFromStart > 6) {
        hasMovedRef.current = true;
      }

      const stepDist = Math.hypot(rawDx, rawDy);
      const accel = stepDist > 12 ? 1.8 : 1.0;

      pendingDeltaRef.current.dx += rawDx * sensitivityRef.current * accel;
      pendingDeltaRef.current.dy += rawDy * sensitivityRef.current * accel;

      scheduleFlush();
      lastTouchRef.current = { x: t.clientX, y: t.clientY };
    } else if (touches.length === 2) {
      isTwoFingerRef.current = true;
      hasMovedRef.current = true;
      const midY = (touches[0].clientY + touches[1].clientY) / 2;
      const dy = (lastTwoFingerYRef.current - midY) * 2.2;

      if (Math.abs(dy) > 1.5) {
        socket.emit('touchpad_scroll', { dy, speedMultiplier: scrollSpeedRef.current });
        lastTwoFingerYRef.current = midY;
        showFeedback('↕️ تمرير بإصبعين');
      }
    }
  };

  const handleTouchCancel = () => {
    setIsInteracting(false);
    isTwoFingerRef.current = false;
    hasMovedRef.current = false;
    if (singleTapTimerRef.current) {
      clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = null;
    }
  };

  const handleTouchEnd = (e) => {
    if (e.touches.length === 0) {
      setIsInteracting(false);

      const duration = Date.now() - touchStartRef.current.time;
      if (!hasMovedRef.current && !isTwoFingerRef.current && duration < 280) {
        const now = Date.now();
        if (now - lastTapTimeRef.current < 300) {
          if (singleTapTimerRef.current) {
            clearTimeout(singleTapTimerRef.current);
            singleTapTimerRef.current = null;
          }
          lastTapTimeRef.current = 0;
          socket.emit('mouse_double_click');
          showFeedback('✌️ دبل كليك');
        } else {
          lastTapTimeRef.current = now;
          singleTapTimerRef.current = setTimeout(() => {
            socket.emit('touchpad_click', { button: 'left' });
            showFeedback('👆 كليك شمال');
          }, 220);
        }
      }

      isTwoFingerRef.current = false;
    }
  };

  // --- DESKTOP MOUSE DRAG FALLBACK ---
  const handlePointerDown = (e) => {
    if (e.pointerType === 'touch') return;
    e.currentTarget.setPointerCapture(e.pointerId);
    socket.emit('touchpad_start');
    isPointerDownRef.current = true;
    pointerMovedRef.current = false;
    pointerStartRef.current = { x: e.clientX, y: e.clientY, time: Date.now() };
    lastPointerPosRef.current = { x: e.clientX, y: e.clientY };
    setIsInteracting(true);
  };

  const handlePointerMove = (e) => {
    if (e.pointerType === 'touch' || !isPointerDownRef.current) return;
    const rawDx = e.clientX - lastPointerPosRef.current.x;
    const rawDy = e.clientY - lastPointerPosRef.current.y;

    if (
      Math.hypot(
        e.clientX - pointerStartRef.current.x,
        e.clientY - pointerStartRef.current.y
      ) > 5
    ) {
      pointerMovedRef.current = true;
    }

    const stepDist = Math.hypot(rawDx, rawDy);
    const accel = stepDist > 12 ? 1.8 : 1.0;

    pendingDeltaRef.current.dx += rawDx * sensitivityRef.current * accel;
    pendingDeltaRef.current.dy += rawDy * sensitivityRef.current * accel;

    scheduleFlush();
    lastPointerPosRef.current = { x: e.clientX, y: e.clientY };
  };

  const handlePointerUp = (e) => {
    if (e.pointerType === 'touch') return;
    const wasTap = !pointerMovedRef.current && Date.now() - pointerStartRef.current.time < 260;
    isPointerDownRef.current = false;
    setIsInteracting(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
    if (wasTap) {
      socket.emit('touchpad_click', { button: 'left' });
      showFeedback('👆 كليك شمال');
    }
  };

  // --- ACTIONS ---
  const triggerClick = (button) => {
    socket.emit('touchpad_click', { button });
    showFeedback(button === 'left' ? '👆 كليك شمال' : '👉 كليك يمين');
  };

  const triggerMedia = (action, label) => {
    socket.emit('remote_media', { action });
    if (label) showFeedback(label);
  };

  const triggerYoutube = (action, label) => {
    socket.emit('youtube_control', { action });
    if (label) showFeedback(label);
  };

  const triggerSystem = (action, label) => {
    socket.emit('system_control', { action });
    if (label) showFeedback(label);
  };

  const handleCloseTab = () => {
    socket.emit('close_tab');
    showFeedback('✕ إغلاق التاب');
  };

  return (
    <section
      className="w-full rounded-2xl bg-zinc-900 border-2 border-zinc-700 p-3 sm:p-5 flex flex-col gap-3 sm:gap-4 select-none"
      aria-label="Unified Remote and Touchpad Hub"
    >
      {/* UNIFIED CARD GRID: Side-by-side on wide screens, tightly stacked on mobile */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 sm:gap-5 items-stretch">
        {/* ============================================================ */}
        {/* LEFT / TOP: INTERACTIVE TOUCHPAD + EMBEDDED SENSITIVITY      */}
        {/* ============================================================ */}
        <div className="lg:col-span-7 flex flex-col gap-2.5 sm:gap-3">
          {/* Touchpad Header with Embedded Sensitivity Slider & Big Cursor */}
          <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 sm:p-3 rounded-xl bg-zinc-950 border border-zinc-800">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-xl sm:text-2xl" aria-hidden="true">
                🖱️
              </span>
              <h2 className="text-base sm:text-xl font-bold text-zinc-50 truncate">
                التاتش باد الذكي
              </h2>
              {gestureFeedback && (
                <span
                  className="px-2 py-0.5 rounded bg-teal-950 border border-teal-400 text-teal-300 font-bold text-xs sm:text-sm truncate"
                  role="status"
                >
                  {gestureFeedback}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2 w-full sm:w-auto justify-between sm:justify-end">
              {/* Embedded Sensitivity Slider */}
              <div className="flex items-center gap-2 bg-zinc-900 px-2.5 py-1.5 rounded-lg border border-zinc-700 flex-1 sm:flex-initial">
                <label
                  htmlFor="unified-tp-sens"
                  className="text-xs sm:text-sm font-bold text-zinc-200 whitespace-nowrap"
                >
                  الحساسية:
                </label>
                <input
                  id="unified-tp-sens"
                  type="range"
                  min="0.5"
                  max="4.0"
                  step="0.5"
                  value={sensitivity}
                  onChange={(e) => setSensitivity(parseFloat(e.target.value))}
                  className="w-20 sm:w-24 accent-teal-500 cursor-pointer"
                  aria-label="حساسية حركة الماوس"
                />
                <span className="font-mono text-xs sm:text-sm font-bold text-teal-300 min-w-[3ch] text-center">
                  {sensitivity.toFixed(1)}x
                </span>
              </div>

              {/* Big Cursor Toggle */}
              <button
                type="button"
                onClick={() => socket.emit('toggle_big_cursor', { enable: !isBigCursor })}
                className={`min-h-11 px-2.5 py-1.5 rounded-lg font-bold text-xs sm:text-sm border-2 flex items-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150 ${
                  isBigCursor
                    ? 'bg-amber-600 text-white border-amber-300'
                    : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-100 border-zinc-600'
                }`}
                aria-pressed={isBigCursor}
                aria-label="تبديل الماوس الكبير"
                title="ماوس كبير 96px"
              >
                <span aria-hidden="true">🔍</span>
                <span className="hidden sm:inline">{isBigCursor ? '96px' : 'كبير'}</span>
              </button>
            </div>
          </div>

          {/* Interactive Touchpad Surface (touch-action: none) */}
          <div
            role="application"
            aria-label="مساحة التاتش باد لتحريك الماوس والنقر"
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            onTouchCancel={handleTouchCancel}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            style={{ touchAction: 'none' }}
            className={`touch-none flex-1 min-h-[210px] sm:min-h-[270px] lg:min-h-[340px] w-full rounded-xl border-2 flex flex-col items-center justify-center gap-2 p-4 text-center cursor-crosshair transition-colors duration-150 ${
              isInteracting
                ? 'bg-zinc-950 border-teal-400'
                : 'bg-zinc-950 border-zinc-700 hover:border-zinc-500'
            }`}
          >
            <span className="text-3xl sm:text-4xl pointer-events-none" aria-hidden="true">
              {isInteracting ? '🎯' : '👆'}
            </span>
            <p className="text-base sm:text-lg font-bold text-zinc-100 pointer-events-none">
              {isInteracting ? 'جاري تحريك المؤشر...' : 'اسحب إصبعك هنا لتحريك الماوس'}
            </p>
            <p className="text-xs sm:text-sm text-zinc-300 pointer-events-none">
              نقرة خفيفة = كليك شمال • نقرتين = دبل كليك • إصبعين = سكرول
            </p>
          </div>

          {/* Left Click & Right Click Directly Below Touchpad */}
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => triggerClick('left')}
              className="min-h-14 px-4 py-3 rounded-xl bg-teal-600 hover:bg-teal-500 active:bg-teal-700 text-white font-bold text-base sm:text-lg border-2 border-teal-300 flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 focus-visible:ring-offset-2 focus-visible:ring-offset-zinc-950 transition-colors duration-150"
              aria-label="كليك شمال Left Click"
            >
              <span aria-hidden="true">👆</span>
              <span>كليك شمال (Left)</span>
            </button>

            <button
              type="button"
              onClick={() => triggerClick('right')}
              className="min-h-14 px-4 py-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 active:bg-zinc-600 text-zinc-50 font-bold text-base sm:text-lg border-2 border-zinc-600 flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 focus-visible:ring-offset-2 focus-visible:ring-offset-zinc-950 transition-colors duration-150"
              aria-label="كليك يمين Right Click"
            >
              <span aria-hidden="true">👉</span>
              <span>كليك يمين (Right)</span>
            </button>
          </div>

          {/* Compact Scroll & Close Tab Strip */}
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              onPointerDown={() => startContinuousScroll(-40)}
              onPointerUp={stopContinuousScroll}
              onPointerLeave={stopContinuousScroll}
              onPointerCancel={stopContinuousScroll}
              className="min-h-14 px-2 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 active:bg-zinc-600 text-zinc-100 font-bold text-sm sm:text-base border-2 border-zinc-600 flex items-center justify-center gap-1.5 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="تمرير لأعلى Scroll Up"
            >
              <span aria-hidden="true">▲</span>
              <span>أعلى</span>
            </button>

            <button
              type="button"
              onPointerDown={() => startContinuousScroll(40)}
              onPointerUp={stopContinuousScroll}
              onPointerLeave={stopContinuousScroll}
              onPointerCancel={stopContinuousScroll}
              className="min-h-14 px-2 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 active:bg-zinc-600 text-zinc-100 font-bold text-sm sm:text-base border-2 border-zinc-600 flex items-center justify-center gap-1.5 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="تمرير لأسفل Scroll Down"
            >
              <span aria-hidden="true">▼</span>
              <span>أسفل</span>
            </button>

            <button
              type="button"
              onClick={handleCloseTab}
              className="min-h-14 px-2 py-2 rounded-xl bg-red-600 hover:bg-red-500 active:bg-red-700 text-white font-bold text-sm sm:text-base border-2 border-red-300 flex items-center justify-center gap-1.5 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="قفل التاب Close Tab"
            >
              <span aria-hidden="true">✕</span>
              <span>قفل التاب</span>
            </button>
          </div>
        </div>

        {/* ============================================================ */}
        {/* RIGHT / BOTTOM: UNIFIED REMOTE CONTROL PANEL                 */}
        {/* ============================================================ */}
        <div
          className="lg:col-span-5 flex flex-col gap-2.5 sm:gap-3 p-3 sm:p-4 rounded-xl bg-zinc-950 border-2 border-zinc-800 justify-between"
          aria-label="أزرار الريموت السريعة"
        >
          <div className="flex items-center justify-between border-b border-zinc-800 pb-2">
            <h3 className="text-base sm:text-lg font-bold text-zinc-50 flex items-center gap-2">
              <span aria-hidden="true">📱</span>
              <span>الريموت السريع</span>
            </h3>
            {/* Scroll speed quick toggle */}
            <div className="flex items-center gap-1" aria-label="سرعة السكرول">
              {[1, 2, 4].map((spd) => (
                <button
                  key={spd}
                  type="button"
                  onClick={() => setScrollSpeed(spd)}
                  className={`px-2 py-1 rounded text-xs font-mono font-bold border transition-colors ${
                    scrollSpeed === spd
                      ? 'bg-teal-600 text-white border-teal-300'
                      : 'bg-zinc-900 text-zinc-300 border-zinc-700 hover:bg-zinc-800'
                  }`}
                >
                  {spd}x
                </button>
              ))}
            </div>
          </div>

          {/* 1. Volume Controls */}
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => triggerMedia('volume_down', '🔉 خفض الصوت')}
              className="min-h-14 px-2 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 active:bg-zinc-600 text-zinc-50 font-bold text-sm sm:text-base border-2 border-zinc-600 flex items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="خفض الصوت Volume Down"
            >
              <span aria-hidden="true">🔉</span>
              <span>خفض</span>
            </button>

            <button
              type="button"
              onClick={() => triggerMedia('mute', '🔇 كتم الصوت')}
              className="min-h-14 px-2 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 active:bg-zinc-600 text-amber-300 font-bold text-sm sm:text-base border-2 border-zinc-600 flex items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="كتم الصوت Mute"
            >
              <span aria-hidden="true">🔇</span>
              <span>كتم</span>
            </button>

            <button
              type="button"
              onClick={() => triggerMedia('volume_up', '🔊 رفع الصوت')}
              className="min-h-14 px-2 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 active:bg-zinc-600 text-zinc-50 font-bold text-sm sm:text-base border-2 border-zinc-600 flex items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="رفع الصوت Volume Up"
            >
              <span aria-hidden="true">🔊</span>
              <span>رفع</span>
            </button>
          </div>

          {/* 2. Media Playback: Prev / Play-Pause / Next */}
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => triggerMedia('previous', '⏮️ السابق')}
              className="min-h-14 px-2 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 active:bg-zinc-600 text-zinc-100 font-bold text-sm sm:text-base border-2 border-zinc-600 flex items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="السابق Previous"
            >
              <span aria-hidden="true">⏮️</span>
              <span>السابق</span>
            </button>

            <button
              type="button"
              onClick={() => triggerMedia('play_pause', '⏯️ تشغيل / إيقاف')}
              className="min-h-14 px-2 py-2 rounded-xl bg-teal-600 hover:bg-teal-500 active:bg-teal-700 text-white font-bold text-sm sm:text-base border-2 border-teal-300 flex items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="تشغيل أو إيقاف Play Pause"
            >
              <span aria-hidden="true">⏯️</span>
              <span>تشغيل</span>
            </button>

            <button
              type="button"
              onClick={() => triggerMedia('next', '⏭️ التالي')}
              className="min-h-14 px-2 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 active:bg-zinc-600 text-zinc-100 font-bold text-sm sm:text-base border-2 border-zinc-600 flex items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="التالي Next"
            >
              <span aria-hidden="true">⏭️</span>
              <span>التالي</span>
            </button>
          </div>

          {/* 3. YouTube Quick Controls: Skip Ad + Fullscreen + Seek */}
          <button
            type="button"
            onClick={() => triggerYoutube('skip_ad', '⏭️ تخطي الإعلان')}
            className="w-full min-h-14 px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-500 active:bg-amber-700 text-white font-bold text-base sm:text-lg border-2 border-amber-300 flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
            aria-label="تخطي إعلان يوتيوب Skip Ad"
          >
            <span aria-hidden="true">⏭️</span>
            <span>تخطي الإعلان (Skip Ad)</span>
          </button>

          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => triggerYoutube('rewind', '⏪ -10 ثوانٍ')}
              className="min-h-14 px-2 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 active:bg-zinc-600 text-zinc-100 font-bold text-sm border-2 border-zinc-600 flex items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="تأخير 10 ثوانٍ"
            >
              <span aria-hidden="true">⏪</span>
              <span>-10ث</span>
            </button>

            <button
              type="button"
              onClick={() => triggerYoutube('fullscreen', '⛶ ملء الشاشة')}
              className="min-h-14 px-2 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 active:bg-zinc-600 text-zinc-50 font-bold text-sm border-2 border-zinc-600 flex items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="ملء الشاشة Fullscreen"
            >
              <span aria-hidden="true">⛶</span>
              <span>شاشة</span>
            </button>

            <button
              type="button"
              onClick={() => triggerYoutube('forward', '⏩ +10 ثوانٍ')}
              className="min-h-14 px-2 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 active:bg-zinc-600 text-zinc-100 font-bold text-sm border-2 border-zinc-600 flex items-center justify-center gap-1 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="تقديم 10 ثوانٍ"
            >
              <span aria-hidden="true">⏩</span>
              <span>+10ث</span>
            </button>
          </div>

          {/* 4. System Navigation & Shortcuts */}
          <div className="grid grid-cols-4 gap-2">
            <button
              type="button"
              onClick={() => triggerSystem('browser_back', '⬅️ رجوع')}
              className="min-h-14 px-1.5 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 active:bg-zinc-700 text-zinc-200 font-bold text-xs sm:text-sm border-2 border-zinc-700 flex flex-col items-center justify-center gap-0.5 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="رجوع Browser Back"
            >
              <span aria-hidden="true">⬅️</span>
              <span>رجوع</span>
            </button>

            <button
              type="button"
              onClick={() => triggerSystem('switch_window', '🔄 تبديل نافذة')}
              className="min-h-14 px-1.5 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 active:bg-zinc-700 text-zinc-200 font-bold text-xs sm:text-sm border-2 border-zinc-700 flex flex-col items-center justify-center gap-0.5 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="تبديل النافذة Alt Tab"
            >
              <span aria-hidden="true">🔄</span>
              <span>نوافذ</span>
            </button>

            <button
              type="button"
              onClick={() => triggerSystem('backspace', '⌫ مسح')}
              className="min-h-14 px-1.5 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 active:bg-zinc-700 text-zinc-200 font-bold text-xs sm:text-sm border-2 border-zinc-700 flex flex-col items-center justify-center gap-0.5 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="مسح Backspace"
            >
              <span aria-hidden="true">⌫</span>
              <span>مسح</span>
            </button>

            <button
              type="button"
              onClick={() => triggerSystem('enter', '↵ Enter')}
              className="min-h-14 px-1.5 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 active:bg-zinc-700 text-teal-300 font-bold text-xs sm:text-sm border-2 border-zinc-700 flex flex-col items-center justify-center gap-0.5 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-amber-400 transition-colors duration-150"
              aria-label="إدخال Enter"
            >
              <span aria-hidden="true">↵</span>
              <span>Enter</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
