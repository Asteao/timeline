    // Which timeline to load. The URL names it: a clean path such
    // as /starship-flight-15 loads timelines/starship-flight-15.json,
    // and / (no path) loads the default. A ?timeline=<id> parameter
    // overrides the path. The paths are root-relative so they work
    // from any URL depth (the _redirects file serves this app at
    // every path), and so a branch preview loads its own copy of
    // the timeline instead of the one on the live site.
    // window.location is absent in the test harnesses, which load
    // their data through a stubbed fetch, so default there.
    const DEFAULT_TIMELINE_ID = 'martin-2026-in-builds';
    const timelineIdFromUrl = () => {
      const loc = window.location;
      if (!loc) {
        return DEFAULT_TIMELINE_ID;
      }
      const param = new URLSearchParams(loc.search || '').get('timeline');
      if (param) {
        return param;
      }
      const path = (loc.pathname || '').replace(/^\/+|\/+$/g, '');
      return path || DEFAULT_TIMELINE_ID;
    };
    const timelineUrlFor = (id) => `/timelines/${id}.json`;

    let timeline = null;

    async function fetchTimeline(url) {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Failed to fetch timeline: ${response.status}`);
      }

      const data = await response.json();

      if (data.schema_version !== 1 || !Array.isArray(data.events)) {
        throw new Error('Not a timeline file (expected schema_version 1 and an events array).');
      }

      return data;
    }

    const track = document.querySelector('.timeline-track');
    const minimapTrack = document.querySelector('.minimap-track');
    const minimapViewport = document.querySelector('.minimap-viewport');

    // The maximized event's detail panel, filled in when an event is
    // maximized. The panel itself lives in index.html; its fields
    // are built here once, so maximizeEvent only has to fill them.
    // Guarded: the test harnesses load this script without the
    // page's markup, so the panel is absent there and this is
    // skipped — maximizeEvent is never called in those harnesses.
    const detailPanel = document.querySelector('.event-detail');
    const detailClose = document.createElement('button');
    detailClose.className = 'event-detail-close';
    detailClose.type = 'button';
    detailClose.setAttribute('aria-label', 'Close event details');
    detailClose.textContent = '×';
    const detailTitle = document.createElement('div');
    detailTitle.className = 'event-detail-title';
    const detailTimestamp = document.createElement('div');
    detailTimestamp.className = 'event-detail-timestamp';
    const detailDescription = document.createElement('div');
    detailDescription.className = 'event-detail-description';
    if (detailPanel) {
      detailPanel.appendChild(detailClose);
      detailPanel.appendChild(detailTitle);
      detailPanel.appendChild(detailTimestamp);
      detailPanel.appendChild(detailDescription);
      detailClose.addEventListener('click', () => closeMaximized());
    }

    // The event currently shown maximized, or null. Declared here so
    // it exists before any handler below can close the panel.
    let maximizedEvent = null;

    // Zoom runs on a 0-127 scale, step 0 showing the whole timeline
    // (1x) and step 127 the maximum. The scale is geometric: each
    // unit multiplies the zoom by the same ratio, so it feels even
    // across the whole range. Positions on the scale are continuous,
    // not just whole steps, so zooming is smooth; the quick methods
    // still jump 16 units at a time. The maximum is set from the
    // data when the timeline loads (see computeMaxZoom); until then
    // it is the old 128x, which is also the floor, so a sparse
    // timeline never loses range it used to have.
    const ZOOM_STEPS = 128;
    const ZOOM_JUMP = 16;
    let maxZoom = 128;
    let zoomStep = 0;
    let zoom = 1;

    function zoomForStep(step) {
      return Math.pow(maxZoom, step / (ZOOM_STEPS - 1));
    }

    function formatZoom(value) {
      return `${value >= 100 ? Math.round(value) : value.toFixed(1)}x`;
    }

    // Events and the fraction along the track their label anchors to:
    // a dot's position, or a bar's midpoint. Declared here, before
    // syncZoomUI runs at load, because syncZoomUI now re-lays out
    // the labels; declaring it next to drawEvents meant the load-time
    // call hit the variable before it existed and the whole script
    // died before the timeline loaded.
    let labelTargets = [];

    // Time-scale ticks: short dashes across the timeline marking the
    // boundaries of time units, sized by unit so the scale reads at a
    // glance — seconds are the shortest, then minutes, hours, days,
    // and on up to millennia: 4px for seconds, growing 1px per level
    // to 12px for millennia. The 1px steps mean adjacent units are
    // barely distinguishable by length; the size cue is now just the
    // gradient from the shortest to the longest unit. The units are
    // the data structure's own precision list (see data-structure.md). Which units appear
    // depends on the zoom: a unit is shown only when its ticks are at
    // least MIN_TICK_SPACING px apart, so zooming in reveals finer
    // units and zooming out hides them before they merge into a solid
    // line. Ticks are drawn only for the visible range, re-placed on
    // zoom, scroll and resize — drawing them for the whole timeline
    // at second precision would be tens of thousands of elements.
    // The `ms` for month and above is a nominal duration, used only
    // for the spacing check; the boundaries themselves follow the
    // calendar (1st of the month, Jan 1), see tickBoundaries.
    const TICK_UNITS = [
      { name: 'second', ms: 1000, size: 4 },
      { name: 'minute', ms: 60 * 1000, size: 5 },
      { name: 'hour', ms: 3600 * 1000, size: 6 },
      { name: 'day', ms: 86400 * 1000, size: 7 },
      { name: 'month', ms: 30.44 * 86400 * 1000, size: 8 },
      { name: 'year', ms: 365.25 * 86400 * 1000, size: 9 },
      { name: 'decade', ms: 10 * 365.25 * 86400 * 1000, size: 10 },
      { name: 'century', ms: 100 * 365.25 * 86400 * 1000, size: 11 },
      { name: 'millennium', ms: 1000 * 365.25 * 86400 * 1000, size: 12 },
    ];
    const MIN_TICK_SPACING = 8;

    // The timeline's time range in ms, set when the events are drawn.
    let timelineStartMs = 0;
    let timelineEndMs = 0;

    // The container holding the tick elements, created once the
    // events are drawn (after the dots and bars, so it paints above
    // them). updateTicks fills it.
    let ticksContainer = null;

    // The lanes the on-screen labels ended up in, as intervals
    // along the track in px. layoutLabels fills this in; the
    // off-screen labels copy it so they do not overlap an
    // on-screen label in the lane they take. It holds on-screen
    // labels only: the off-screen placements go in a throwaway
    // copy, or their intervals would pile up here on every scroll
    // and eventually crowd the edge labels out entirely.
    let placedLanes = [[], []];

    // The gap kept between neighbouring labels in a lane.
    const LABEL_GAP = 4;

    function syncZoomUI() {
      console.log('Zoom:', formatZoom(zoom));
      layoutLabels();
    }

    // Zoom to a step, keeping the timeline point under `anchor`
    // (client coordinates) in the same place on screen. Without an
    // anchor the viewport centre is used, so wheel, keyboard and
    // double-click zoom into the middle. The point's fraction along
    // the track is measured before the zoom and the page is scrolled
    // afterwards so that same fraction sits under the anchor again.
    // window.scrollTo clamps at the ends, so an anchor outside the
    // track (e.g. over the end padding) drifts slightly instead of
    // scrolling past the end.
    function setZoomStep(newStep, anchor = { x: window.innerWidth / 2, y: window.innerHeight / 2 }) {
      const clamped = Math.min(ZOOM_STEPS - 1, Math.max(0, newStep));
      if (clamped === zoomStep) {
        return;
      }

      const rect = track.getBoundingClientRect();
      const fx = rect.width ? (anchor.x - rect.left) / rect.width : 0.5;
      const fy = rect.height ? (anchor.y - rect.top) / rect.height : 0.5;

      zoomStep = clamped;
      zoom = zoomForStep(zoomStep);
      track.style.setProperty('--zoom', zoom);
      syncZoomUI();

      const newRect = track.getBoundingClientRect();
      const newScrollX = rect.left + window.scrollX - anchor.x + fx * newRect.width;
      const newScrollY = rect.top + window.scrollY - anchor.y + fy * newRect.height;
      window.scrollTo(newScrollX, newScrollY);
    }

    // The quick methods move 16 steps at a time, about 3x at the
    // Starship range, so eight presses still cross the whole range.
    function zoomIn(anchor) {
      setZoomStep(zoomStep + ZOOM_JUMP, anchor);
    }

    function zoomOut(anchor) {
      setZoomStep(zoomStep - ZOOM_JUMP, anchor);
    }

    // The maximum zoom is set from the data: far enough that the two
    // closest event boundaries (starts and ends) sit 100px apart, so
    // the densest cluster can be pulled apart far enough to read.
    // Coincident boundaries (zero gap) can never be separated by
    // zooming, so they are ignored. The old 128x is the floor.
    function computeMaxZoom(events) {
      const times = [];
      for (const event of events) {
        times.push(Date.parse(event.start.at));
        if (event.end) {
          times.push(Date.parse(event.end.at));
        }
      }
      times.sort((a, b) => a - b);
      let minGap = Infinity;
      for (let i = 1; i < times.length; i++) {
        const gap = times[i] - times[i - 1];
        if (gap > 0 && gap < minGap) {
          minGap = gap;
        }
      }
      const range = times[times.length - 1] - times[0];
      if (!Number.isFinite(minGap) || range <= 0) {
        return;
      }
      const landscape = window.matchMedia('(orientation: landscape)').matches;
      const trackLength = landscape ? track.offsetWidth : track.offsetHeight;
      const needed = 100 / ((minGap / range) * trackLength);
      maxZoom = Math.max(128, needed);
      zoom = zoomForStep(zoomStep);
      track.style.setProperty('--zoom', zoom);
      console.log('Max zoom:', formatZoom(maxZoom), `(closest events ${minGap / 1000}s apart)`);
      syncZoomUI();
    }

    // Scroll up to zoom in, scroll down to zoom out.
    // A mostly-horizontal swipe is panning, so it is left alone.
    // Wheel events arrive in small increments on a trackpad, so they
    // are accumulated until they add up to one jump (16 steps).
    let wheelAccum = 0;
    window.addEventListener('wheel', (event) => {
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        return;
      }
      event.preventDefault();
      wheelAccum += event.deltaY;
      const anchor = { x: event.clientX, y: event.clientY };
      if (wheelAccum <= -100) {
        zoomIn(anchor);
        wheelAccum = 0;
      } else if (wheelAccum >= 100) {
        zoomOut(anchor);
        wheelAccum = 0;
      }
    }, { passive: false });

    // Keyboard: + / - to zoom by a jump, 0 to reset, Esc to close
    // the maximized event's panel.
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        closeMaximized();
      } else if (event.key === '+' || event.key === '=') {
        zoomIn();
      } else if (event.key === '-' || event.key === '_') {
        zoomOut();
      } else if (event.key === '0') {
        setZoomStep(0);
      }
    });

    // Double-click the timeline to zoom in by a jump,
    // Shift+double-click to zoom out.
    track.addEventListener('dblclick', (event) => {
      const anchor = { x: event.clientX, y: event.clientY };
      if (event.shiftKey) {
        zoomOut(anchor);
      } else {
        zoomIn(anchor);
      }
    });

    // Clicking the empty track (not an event) closes the maximized
    // event's panel. Clicks on a dot, bar or label bubble up here
    // too, but their target is the event element, not the track,
    // so they maximize instead of closing.
    track.addEventListener('click', (event) => {
      if (event.target === track) {
        closeMaximized();
      }
    });

    // Pinch to zoom on touch screens. Two fingers on the page zoom
    // the timeline, anchored at the midpoint between them, with the
    // zoom following the ratio of the finger distance to the distance
    // when the second finger landed — so spreading the fingers apart
    // zooms in and bringing them together zooms out, smoothly and
    // continuously. A single finger is left alone:
    // the body's touch-action (pan-x in landscape, pan-y in
    // portrait) lets the browser keep single-finger panning, and
    // hands the two-finger gesture to the page as pointer events
    // instead of zooming the page itself. Touches starting on the
    // minimap are the minimap's own and are ignored here.
    const pinchPointers = new Map();
    let pinchStartDistance = 0;
    let pinchStartZoom = 1;
    let pinchStartFrac = 0;
    let pinchEndTime = 0;

    function pinchDistance() {
      const [a, b] = [...pinchPointers.values()];
      return Math.hypot(a.x - b.x, a.y - b.y);
    }

    function pinchMidpoint() {
      const [a, b] = [...pinchPointers.values()];
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }

    // The timeline fraction under a client point, clamped to the
    // timeline itself (a finger over the end padding is outside it).
    function fracUnderPoint(x, y) {
      const rect = track.getBoundingClientRect();
      const landscape = window.matchMedia('(orientation: landscape)').matches;
      const frac = landscape ? (x - rect.left) / rect.width : (y - rect.top) / rect.height;
      return Math.min(1, Math.max(0, frac));
    }

    // Zoom to `newZoom` and scroll so the timeline fraction that
    // was under the pinch's starting midpoint stays under the
    // midpoint as it moves. Anchoring on that fixed fraction (rather
    // than re-measuring under the midpoint on every move) means the
    // content under the fingers never drifts, however the two
    // fingers take turns moving.
    function pinchZoomTo(newZoom, midpoint) {
      const step = Math.log(newZoom) / Math.log(zoomForStep(1));
      setZoomStep(step);
      const landscape = window.matchMedia('(orientation: landscape)').matches;
      const rect = track.getBoundingClientRect();
      const trackLength = landscape ? rect.width : rect.height;
      const mid = pinchStartFrac * trackLength;
      if (landscape) {
        window.scrollTo(rect.left + window.scrollX + mid - midpoint.x, window.scrollY);
      } else {
        window.scrollTo(window.scrollX, rect.top + window.scrollY + mid - midpoint.y);
      }
    }

    window.addEventListener('pointerdown', (event) => {
      if (event.pointerType !== 'touch') {
        return;
      }
      if (event.target.closest?.('.minimap')) {
        return;
      }
      pinchPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pinchPointers.size === 2) {
        pinchStartDistance = pinchDistance();
        pinchStartZoom = zoom;
        const mid = pinchMidpoint();
        pinchStartFrac = fracUnderPoint(mid.x, mid.y);
      }
    });

    window.addEventListener('pointermove', (event) => {
      if (!pinchPointers.has(event.pointerId)) {
        return;
      }
      pinchPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pinchPointers.size === 2 && pinchStartDistance > 0) {
        const newZoom = Math.min(maxZoom, Math.max(1, pinchStartZoom * pinchDistance() / pinchStartDistance));
        pinchZoomTo(newZoom, pinchMidpoint());
      }
    });

    function endPinchPointer(event) {
      if (!pinchPointers.has(event.pointerId)) {
        return;
      }
      const wasPinching = pinchPointers.size === 2;
      pinchPointers.delete(event.pointerId);
      if (wasPinching) {
        pinchStartDistance = 0;
        // A pinch ending on a bar or label must not fire that
        // element's click, which would maximize the event and undo
        // the pinch. Clicks for a short while after a pinch are
        // swallowed below.
        pinchEndTime = Date.now();
      }
    }

    window.addEventListener('pointerup', endPinchPointer);
    window.addEventListener('pointercancel', endPinchPointer);

    window.addEventListener('click', (event) => {
      if (Date.now() - pinchEndTime < 350) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, true);

    // Minimap navigation: clicking the minimap jumps the main view
    // so the clicked point is centred, keeping the current zoom,
    // and dragging keeps the point under the pointer centred, so
    // the minimap works like a scrubber. At 1x the whole timeline
    // is already in view, so there is nowhere to go and a click
    // does nothing. Pointer capture keeps the drag alive if the
    // pointer leaves the strip mid-drag.
    function minimapFractionFromEvent(event) {
      const rect = minimapTrack.getBoundingClientRect();
      const landscape = window.matchMedia('(orientation: landscape)').matches;
      const frac = landscape ? (event.clientX - rect.left) / rect.width : (event.clientY - rect.top) / rect.height;
      return Math.min(1, Math.max(0, frac));
    }

    function centreViewOnFraction(frac) {
      const landscape = window.matchMedia('(orientation: landscape)').matches;
      const rect = track.getBoundingClientRect();
      const trackLength = landscape ? rect.width : rect.height;
      const point = frac * trackLength;
      if (landscape) {
        window.scrollTo(rect.left + window.scrollX + point - window.innerWidth / 2, window.scrollY);
      } else {
        window.scrollTo(window.scrollX, rect.top + window.scrollY + point - window.innerHeight / 2);
      }
    }

    // Maximize an event: snap it to the centre of the page and show
    // all its details in a panel there — the full description and
    // its sources, which the small labels never show. The timeline
    // is pushed to the bottom of the page in landscape (the right
    // side in portrait) by the `maximized` class on the body (see
    // styles.css), and the on-track labels are hidden while the
    // panel is up. Clicking another event switches to it.
    function maximizeEvent(event, frac) {
      maximizedEvent = event;
      detailTitle.textContent = event.title;
      const startText = formatTimePoint(event.start);
      detailTimestamp.textContent = event.end
        ? `${startText} – ${formatTimePoint(event.end)}`
        : startText;
      detailDescription.textContent = event.description || '';
      detailDescription.style.display = event.description ? '' : 'none';
      // Sources are rebuilt each time: the old block is removed and
      // a fresh one appended, so a second event never inherits the
      // first one's links. A source without a URL (a book, an
      // offline reference) is plain text, not a link.
      const oldSources = detailPanel.querySelectorAll('.event-detail-sources')[0];
      if (oldSources) {
        oldSources.remove();
      }
      if (event.sources && event.sources.length) {
        const sources = document.createElement('div');
        sources.className = 'event-detail-sources';
        for (const source of event.sources) {
          const el = document.createElement(source.url ? 'a' : 'span');
          el.textContent = source.label;
          if (source.url) {
            el.href = source.url;
            el.target = '_blank';
            el.rel = 'noopener';
          }
          sources.appendChild(el);
        }
        detailPanel.appendChild(sources);
      }
      document.body.classList.add('maximized');
      centreViewOnFraction(frac);
      // Re-lay out the labels: while maximized they go into a
      // single lane (above the line in landscape, left of it in
      // portrait), so the previews stay on one side of the timeline.
      layoutLabels();
    }

    function closeMaximized() {
      if (!maximizedEvent) {
        return;
      }
      maximizedEvent = null;
      document.body.classList.remove('maximized');
      // Back to two lanes now the panel is gone.
      layoutLabels();
    }

    let minimapDragging = false;
    minimapTrack.addEventListener('pointerdown', (event) => {
      minimapDragging = true;
      minimapTrack.setPointerCapture(event.pointerId);
      minimapTrack.style.cursor = 'grabbing';
      centreViewOnFraction(minimapFractionFromEvent(event));
    });
    minimapTrack.addEventListener('pointermove', (event) => {
      if (!minimapDragging) {
        return;
      }
      centreViewOnFraction(minimapFractionFromEvent(event));
    });
    const endMinimapDrag = () => {
      minimapDragging = false;
      minimapTrack.style.cursor = '';
    };
    minimapTrack.addEventListener('pointerup', endMinimapDrag);
    minimapTrack.addEventListener('pointercancel', endMinimapDrag);

    track.style.setProperty('--zoom', zoom);
    syncZoomUI();

    function drawEvents(events) {
      const starts = events.map((event) => Date.parse(event.start.at));
      const ends = events.map((event) => (event.end ? Date.parse(event.end.at) : null));
      const start = Math.min(...starts);
      const end = Math.max(...starts, ...ends.filter((time) => time !== null));
      timelineStartMs = start;
      timelineEndMs = end;
      const position = (time) => (end === start ? 50 : ((time - start) / (end - start)) * 100);
      labelTargets = [];

      // Bars first, so dots render on top of them. The bars are
      // appended longest first, so a short bar is never hidden
      // underneath a longer one it overlaps: the booster flight bar
      // sits inside the ship flight bar's span, and used to disappear
      // under it, which also made its label look detached from the
      // visible blue. Labels keep file order below, so this does not
      // change which labels win a lane.
      const bars = [];
      events.forEach((event, index) => {
        if (!event.end) {
          return;
        }
        const bar = document.createElement('div');
        bar.className = 'event-bar';
        bar.setAttribute('aria-hidden', 'true');
        bar.style.setProperty('--pos', `${position(starts[index])}%`);
        bar.style.setProperty('--end-pos', `${position(ends[index])}%`);
        if (event.style && event.style.color) {
          bar.style.background = event.style.color;
        }
        // Clicking a bar maximizes the event: it snaps to the
        // centre of the page and its details expand in a panel.
        bar.addEventListener('click', () => maximizeEvent(event, (position(starts[index]) + position(ends[index])) / 200));
        bars.push({ bar, span: ends[index] - starts[index] });
        labelTargets.push({ event, frac: (position(starts[index]) + position(ends[index])) / 2, startFrac: position(starts[index]) / 100, endFrac: position(ends[index]) / 100 });
      });
      bars.sort((a, b) => b.span - a.span).forEach(({ bar }) => track.appendChild(bar));

      events.forEach((event, index) => {
        if (event.end) {
          return;
        }
        const dot = document.createElement('div');
        dot.className = 'event-dot';
        dot.setAttribute('aria-hidden', 'true');
        dot.style.setProperty('--pos', `${position(starts[index])}%`);
        if (event.style && event.style.color) {
          dot.style.background = event.style.color;
        }
        // Clicking a dot maximizes the event, as clicking a bar does.
        dot.addEventListener('click', () => maximizeEvent(event, position(starts[index]) / 100));
        track.appendChild(dot);
        labelTargets.push({ event, frac: position(starts[index]) });
      });
    }

    // Minimap: a second copy of the timeline without labels, fixed
    // to the top of the page (left in portrait). Same dots and bars,
    // with their colours, at the same time positions — only smaller
    // (8px instead of 12px) and with no click handlers: it is
    // display-only. Bars are appended longest first, as in
    // drawEvents, so a short bar is never hidden under a longer one.
    function drawMinimap(events) {
      const starts = events.map((event) => Date.parse(event.start.at));
      const ends = events.map((event) => (event.end ? Date.parse(event.end.at) : null));
      const start = Math.min(...starts);
      const end = Math.max(...starts, ...ends.filter((time) => time !== null));
      const position = (time) => (end === start ? 50 : ((time - start) / (end - start)) * 100);

      const bars = [];
      events.forEach((event, index) => {
        if (!event.end) {
          return;
        }
        const bar = document.createElement('div');
        bar.className = 'minimap-bar';
        bar.setAttribute('aria-hidden', 'true');
        bar.style.setProperty('--pos', `${position(starts[index])}%`);
        bar.style.setProperty('--end-pos', `${position(ends[index])}%`);
        if (event.style && event.style.color) {
          bar.style.background = event.style.color;
        }
        bars.push({ bar, span: ends[index] - starts[index] });
      });
      bars.sort((a, b) => b.span - a.span).forEach(({ bar }) => minimapTrack.appendChild(bar));

      events.forEach((event, index) => {
        if (event.end) {
          return;
        }
        const dot = document.createElement('div');
        dot.className = 'minimap-dot';
        dot.setAttribute('aria-hidden', 'true');
        dot.style.setProperty('--pos', `${position(starts[index])}%`);
        if (event.style && event.style.color) {
          dot.style.background = event.style.color;
        }
        minimapTrack.appendChild(dot);
      });
    }

    // The box on the minimap highlighting the part of the timeline
    // currently in view: the visible fraction range, mapped onto the
    // minimap track (which always shows the whole timeline). When
    // the whole timeline is in view the box would cover the entire
    // minimap, so there is nothing to highlight: hide it. Re-run
    // whenever the view changes — zoom and resize via layoutLabels,
    // scrolling via the scroll listener below.
    function updateMinimapViewport() {
      const [visStart, visEnd] = visibleFracRange();
      if (visStart <= 0 && visEnd >= 1) {
        minimapViewport.style.display = 'none';
        return;
      }
      minimapViewport.style.display = '';
      const landscape = window.matchMedia('(orientation: landscape)').matches;
      if (landscape) {
        minimapViewport.style.left = `${visStart * 100}%`;
        minimapViewport.style.width = `${(visEnd - visStart) * 100}%`;
      } else {
        minimapViewport.style.top = `${visStart * 100}%`;
        minimapViewport.style.height = `${(visEnd - visStart) * 100}%`;
      }
    }

    // A UTC date built with setUTCFullYear, so years 0-99 and
    // negative years are set as given instead of as 1900s.
    function utcDate(year, month, day) {
      const d = new Date(0);
      d.setUTCFullYear(year, month, day);
      d.setUTCHours(0, 0, 0, 0);
      return d;
    }

    // The boundaries of a time unit inside [fromMs, toMs]: seconds
    // at :00, minutes at :00, hours on the hour, days at midnight
    // UTC, months on the 1st, years on Jan 1, decades/centuries/
    // millennia on Jan 1 of the year starting the period. Fixed
    // units align to multiples of their duration since the epoch;
    // calendar units are walked month by month / year by year.
    function tickBoundaries(unitName, fromMs, toMs) {
      const out = [];
      if (unitName === 'second' || unitName === 'minute' || unitName === 'hour' || unitName === 'day') {
        const unit = TICK_UNITS.find((u) => u.name === unitName);
        let t = Math.ceil(fromMs / unit.ms) * unit.ms;
        for (; t <= toMs; t += unit.ms) {
          out.push(t);
        }
        return out;
      }
      const startDate = new Date(fromMs);
      const year = startDate.getUTCFullYear();
      const month = startDate.getUTCMonth();
      if (unitName === 'month') {
        // First day of this month, or next month if already past it.
        let d = utcDate(year, month, 1);
        if (d.getTime() < fromMs) {
          d = utcDate(year, month + 1, 1);
        }
        for (; d.getTime() <= toMs; d = utcDate(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)) {
          out.push(d.getTime());
        }
        return out;
      }
      // year / decade / century / millennium: Jan 1 of the period's
      // first year.
      const span = unitName === 'year' ? 1 : unitName === 'decade' ? 10 : unitName === 'century' ? 100 : 1000;
      let firstYear = Math.floor(year / span) * span;
      let d = utcDate(firstYear, 0, 1);
      if (d.getTime() < fromMs) {
        d = utcDate(firstYear + span, 0, 1);
      }
      for (; d.getTime() <= toMs; d = utcDate(d.getUTCFullYear() + span, 0, 1)) {
        out.push(d.getTime());
      }
      return out;
    }

    // Fill the tick container with dashes for the visible range.
    // Re-run whenever the view changes — zoom and resize via
    // layoutLabels, scrolling via the scroll listener below.
    function updateTicks() {
      if (!ticksContainer || timelineEndMs <= timelineStartMs) {
        return;
      }
      ticksContainer.querySelectorAll('.timeline-tick').forEach((tick) => tick.remove());
      const [visStart, visEnd] = visibleFracRange();
      const landscape = window.matchMedia('(orientation: landscape)').matches;
      const viewport = landscape ? window.innerWidth : window.innerHeight;
      const rangeMs = timelineEndMs - timelineStartMs;
      const visStartMs = timelineStartMs + visStart * rangeMs;
      const visEndMs = timelineStartMs + visEnd * rangeMs;
      const visSpanMs = visEndMs - visStartMs;
      if (visSpanMs <= 0) {
        return;
      }
      const pxPerMs = viewport / visSpanMs;
      for (const unit of TICK_UNITS) {
        if (unit.ms * pxPerMs < MIN_TICK_SPACING) {
          continue;
        }
        // One extra tick beyond each edge, so scrolling a little
        // does not immediately show a gap before the next
        // re-placement.
        const boundaries = tickBoundaries(unit.name, visStartMs - unit.ms, visEndMs + unit.ms);
        for (const time of boundaries) {
          const frac = (time - timelineStartMs) / rangeMs;
          if (frac < 0 || frac > 1) {
            continue;
          }
          const tick = document.createElement('div');
          tick.className = 'timeline-tick';
          tick.setAttribute('aria-hidden', 'true');
          tick.style.setProperty('--pos', `${frac * 100}%`);
          tick.style.setProperty('--tick-size', `${unit.size}px`);
          ticksContainer.appendChild(tick);
        }
      }
    }

    // The finest time unit that is resolvable at the current zoom:
    // the finest unit whose ticks would be at least MIN_TICK_SPACING
    // px apart, the same rule updateTicks uses to decide which units
    // to draw. Labels use it to decide how specific their timestamp
    // is (see formatTimestamp). It depends on the zoom and the
    // viewport, not on scroll, so it only changes when the zoom or
    // the window size changes.
    function finestVisibleUnitName() {
      if (timelineEndMs <= timelineStartMs) {
        return 'millennium';
      }
      const [visStart, visEnd] = visibleFracRange();
      const landscape = window.matchMedia('(orientation: landscape)').matches;
      const viewport = landscape ? window.innerWidth : window.innerHeight;
      const rangeMs = timelineEndMs - timelineStartMs;
      const visSpanMs = (visEnd - visStart) * rangeMs;
      if (visSpanMs <= 0) {
        return 'millennium';
      }
      const pxPerMs = viewport / visSpanMs;
      for (const unit of TICK_UNITS) {
        if (unit.ms * pxPerMs >= MIN_TICK_SPACING) {
          return unit.name;
        }
      }
      return 'millennium';
    }

    const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    function ordinal(n) {
      const suffix = (n % 100 >= 11 && n % 100 <= 13) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th');
      return `${n}${suffix}`;
    }

    // The timestamp for one time point (an event's start or end):
    // how specific it is depends on the point's own precision and
    // on how far in you are zoomed. The finest unit shown is the
    // coarser of the two — a day-precision point never shows a time,
    // and a second-precision point only shows seconds once you are
    // zoomed in far enough for second ticks to resolve. So at 1x a
    // day-precision point reads "Nov 12" and a second-precision
    // point reads "Nov 13, 22:47"; zoom in and the second one gains
    // its seconds. The year is added to the date when the timeline
    // spans more than one calendar year, so a timestamp is never
    // ambiguous.
    function formatTimePoint(timePoint) {
      const date = new Date(Date.parse(timePoint.at));
      const year = date.getUTCFullYear();
      const month = date.getUTCMonth();
      const day = date.getUTCDate();
      const hour = date.getUTCHours();
      const minute = date.getUTCMinutes();
      const second = date.getUTCSeconds();
      // TICK_UNITS is ordered finest to coarsest, so its index is
      // the precision rank; an unknown precision is treated as day.
      let precisionIndex = TICK_UNITS.findIndex((u) => u.name === timePoint.precision);
      if (precisionIndex === -1) {
        precisionIndex = TICK_UNITS.findIndex((u) => u.name === 'day');
      }
      const zoomIndex = TICK_UNITS.findIndex((u) => u.name === finestVisibleUnitName());
      // The coarser of the two caps the specificity.
      const displayIndex = Math.max(precisionIndex, zoomIndex);
      const pad = (n) => String(n).padStart(2, '0');
      // BCE years are astronomical (year 0 is 1 BCE); show them as
      // e.g. "44 BCE".
      const yearLabel = year <= 0 ? `${1 - year} BCE` : `${year}`;
      // The year is part of the date when the timeline spans more
      // than one calendar year.
      const multiYear = new Date(timelineStartMs).getUTCFullYear() !== new Date(timelineEndMs).getUTCFullYear();
      let datePart;
      if (precisionIndex <= 3) {
        // second, minute, hour, day: month and day.
        datePart = `${MONTH_NAMES[month]} ${day}${multiYear ? `, ${yearLabel}` : ''}`;
      } else if (precisionIndex === 4) {
        // month: month and year.
        datePart = `${MONTH_NAMES[month]} ${yearLabel}`;
      } else if (precisionIndex === 5) {
        // year.
        datePart = yearLabel;
      } else if (precisionIndex === 6) {
        // decade: e.g. "2020s".
        datePart = year > 0 ? `${Math.floor(year / 10) * 10}s` : yearLabel;
      } else if (precisionIndex === 7) {
        // century: e.g. "21st century".
        datePart = year > 0 ? `${ordinal(Math.floor((year - 1) / 100) + 1)} century` : yearLabel;
      } else {
        // millennium: e.g. "3rd millennium".
        datePart = year > 0 ? `${ordinal(Math.floor((year - 1) / 1000) + 1)} millennium` : yearLabel;
      }
      let timePart = '';
      if (displayIndex === 0) {
        timePart = `, ${pad(hour)}:${pad(minute)}:${pad(second)}`;
      } else if (displayIndex === 1 || displayIndex === 2) {
        timePart = `, ${pad(hour)}:${pad(minute)}`;
      }
      return datePart + timePart;
    }

    // The timestamp for a label: the event's start time. Only the
    // start time is shown; a duration event's length is already
    // visible as its bar. The maximized panel shows the end too.
    function formatTimestamp(event) {
      return formatTimePoint(event.start);
    }

    // Labels: one small box per event, title plus the first few words
    // of its description, floating above or below the line. There is
    // only room for some of them, so each label is placed greedily in
    // time order into the first of two lanes (above, then below) where
    // it fits without overlapping a label already there; the rest are
    // suppressed. While an event is maximized there is only one lane
    // (above the line in landscape, left of it in portrait), so the
    // previews stay on one side of the timeline. Placement depends
    // on pixel widths, so it is redone whenever the zoom or the
    // window size changes.
    // One label box for an event: title plus the first few words
    // of its description, with a border in the event's colour.
    // Events without a colour keep the default grey border.
    function makeLabel(event) {
      const label = document.createElement('div');
      label.className = 'event-label';
      label.setAttribute('aria-hidden', 'true');
      const title = document.createElement('div');
      title.className = 'event-label-title';
      title.textContent = event.title;
      label.appendChild(title);
      const timestamp = document.createElement('div');
      timestamp.className = 'event-timestamp';
      timestamp.textContent = formatTimestamp(event);
      label.appendChild(timestamp);
      if (event.description) {
        const words = event.description.split(/\s+/);
        const excerpt = document.createElement('div');
        excerpt.className = 'event-label-excerpt';
        excerpt.textContent = words.slice(0, 8).join(' ') + (words.length > 8 ? '…' : '');
        label.appendChild(excerpt);
      }
      if (event.style && event.style.color) {
        label.style.borderColor = event.style.color;
      }
      return label;
    }

    function layoutLabels() {
      track.querySelectorAll('.event-label').forEach((label) => label.remove());
      if (!labelTargets.length) {
        return;
      }
      const landscape = window.matchMedia('(orientation: landscape)').matches;
      const trackLength = landscape ? track.offsetWidth : track.offsetHeight;
      // One lane while an event is maximized (above the line in
      // landscape, left of it in portrait), two lanes otherwise.
      const lanes = Array.from({ length: maximizedEvent ? 1 : 2 }, () => []);

      labelTargets.forEach(({ event, frac }) => {
        const label = makeLabel(event);
        label.style.setProperty('--pos', `${frac}%`);
        track.appendChild(label);
        // Every label is clickable and maximizes its event, as its
        // dot or bar does. (Labels take pointer events; see
        // .event-label in styles.css.)
        label.addEventListener('click', () => maximizeEvent(event, frac / 100));
        const size = landscape ? label.offsetWidth : label.offsetHeight;
        const centre = (frac / 100) * trackLength;
        // Remember the position and along-track size for
        // updateOnscreenLabelVisibility: a hidden label measures 0,
        // so the scroll-time fit check reads these instead.
        label._frac = frac / 100;
        label._alongSize = size;
        const interval = [centre - size / 2 - LABEL_GAP, centre + size / 2 + LABEL_GAP];
        const lane = lanes.findIndex((placed) => placed.every(([from, to]) => interval[1] <= from || interval[0] >= to));
        if (lane === -1) {
          label.remove();
          return;
        }
        lanes[lane].push(interval);
        label.classList.add(lane === 0 ? 'label-above' : 'label-below');
      });
      placedLanes = lanes;
      updateOffscreenLabels();
      updateMinimapViewport();
      updateTicks();
      updateOnscreenLabelVisibility();
    }

    // On-screen labels are centred on their event, so one whose
    // event sits near a viewport edge extends past the edge and is
    // cut off — the portrait version of the landscape bug where
    // labels near the left or right edge were cut off. Hide such a
    // label instead: it reappears as soon as its event moves far
    // enough from the edge, and the off-screen label takes over
    // once the event leaves the viewport. The fit check reads the
    // position and size stored at placement time, because a hidden
    // label measures 0. Runs on scroll as well as on layout, since
    // scrolling moves the viewport relative to the track.
    function updateOnscreenLabelVisibility() {
      if (!labelTargets.length) {
        return;
      }
      const landscape = window.matchMedia('(orientation: landscape)').matches;
      const rect = track.getBoundingClientRect();
      const trackLength = landscape ? rect.width : rect.height;
      if (!trackLength) {
        return;
      }
      const scroll = landscape ? window.scrollX : window.scrollY;
      const viewport = landscape ? window.innerWidth : window.innerHeight;
      const trackStart = (landscape ? rect.left : rect.top) + scroll;
      // Viewport edges in track px; negative / past the end when the
      // viewport extends into the end padding past the track.
      const viewTopPx = scroll - trackStart;
      const viewBottomPx = scroll + viewport - trackStart;
      const edgeGap = 8;
      track.querySelectorAll('.event-label').forEach((label) => {
        // Off-screen labels are pinned to fit by placeOffscreenLabel.
        if (label.classList.contains('offscreen-label')) {
          return;
        }
        if (label._frac === undefined || label._alongSize === undefined) {
          return;
        }
        const centre = label._frac * trackLength;
        const fits = centre - label._alongSize / 2 >= viewTopPx + edgeGap
          && centre + label._alongSize / 2 <= viewBottomPx - edgeGap;
        label.style.display = fits ? '' : 'none';
      });
    }

    // The fraction of the timeline currently on screen, clamped
    // to the timeline itself (the end padding shows no events).
    function visibleFracRange() {
      const landscape = window.matchMedia('(orientation: landscape)').matches;
      const rect = track.getBoundingClientRect();
      const trackLength = landscape ? rect.width : rect.height;
      if (!trackLength) {
        return [0, 1];
      }
      const scroll = landscape ? window.scrollX : window.scrollY;
      const viewport = landscape ? window.innerWidth : window.innerHeight;
      const trackStart = (landscape ? rect.left : rect.top) + scroll;
      const start = Math.min(1, Math.max(0, (scroll - trackStart) / trackLength));
      const end = Math.min(1, Math.max(0, (scroll + viewport - trackStart) / trackLength));
      return [start, end];
    }

    // Labels for the closest events off screen: at most one pinned
    // at each edge of the viewport, so a zoomed-in stretch of empty
    // timeline still shows what lies beyond it in each direction.
    // An off-screen label is an ordinary label box for the event,
    // with a chevron pointing at the edge its event lies beyond; it
    // takes the first lane where it fits without overlapping an
    // on-screen label, and is suppressed if neither lane has room.
    // Clicking it zooms out just enough that the events already on
    // screen stay in view and this event comes into view too.
    function updateOffscreenLabels() {
      track.querySelectorAll('.offscreen-label').forEach((label) => label.remove());
      if (!labelTargets.length) {
        return;
      }
      const [visStart, visEnd] = visibleFracRange();
      let before = null;
      let after = null;
      for (const target of labelTargets) {
        const frac = target.frac / 100;
        if (frac < visStart && (!before || frac > before.frac / 100)) {
          before = target;
        } else if (frac > visEnd && (!after || frac < after.frac / 100)) {
          after = target;
        }
      }
      // A fresh copy of the on-screen lanes for this placement
      // round, so the two edge labels do not overlap each other
      // but their intervals are forgotten afterwards.
      const lanes = placedLanes.map((lane) => [...lane]);
      placeOffscreenLabel(before, -1, lanes);
      placeOffscreenLabel(after, 1, lanes);
    }

    function placeOffscreenLabel(target, direction, lanes) {
      if (!target) {
        return;
      }
      const landscape = window.matchMedia('(orientation: landscape)').matches;
      const rect = track.getBoundingClientRect();
      const trackLength = landscape ? rect.width : rect.height;
      if (!trackLength) {
        return;
      }
      const scroll = landscape ? window.scrollX : window.scrollY;
      const viewport = landscape ? window.innerWidth : window.innerHeight;
      const trackStart = (landscape ? rect.left : rect.top) + scroll;
      const label = makeLabel(target.event);
      label.classList.add('offscreen-label', direction < 0 ? 'offscreen-before' : 'offscreen-after');
      // Clicking it maximizes the event, as an on-screen label does.
      label.addEventListener('click', () => maximizeEvent(target.event, target.frac / 100));
      track.appendChild(label);
      // Position it at the viewport edge: measure its size first,
      // then set --pos so its outer edge sits a small gap inside
      // the viewport.
      const size = landscape ? label.offsetWidth : label.offsetHeight;
      const edgeGap = 8;
      const edgePx = direction < 0
        ? scroll + edgeGap + size / 2
        : scroll + viewport - edgeGap - size / 2;
      const centre = edgePx - trackStart;
      label.style.setProperty('--pos', `${(centre / trackLength) * 100}%`);
      const interval = [centre - size / 2 - LABEL_GAP, centre + size / 2 + LABEL_GAP];
      const lane = lanes.findIndex((placed) => placed.every(([from, to]) => interval[1] <= from || interval[0] >= to));
      if (lane === -1) {
        label.remove();
        return;
      }
      lanes[lane].push(interval);
      label.classList.add(lane === 0 ? 'label-above' : 'label-below');
    }

    window.addEventListener('resize', () => layoutLabels());

    // Scrolling moves the viewport along the timeline, so the
    // closest off-screen events change; re-place their labels as
    // the user scrolls. Only the off-screen labels move — the
    // on-screen ones are positioned along the track, so their
    // layout is unaffected.
    let offscreenRaf = 0;
    window.addEventListener('scroll', () => {
      if (offscreenRaf) {
        return;
      }
      offscreenRaf = requestAnimationFrame(() => {
        offscreenRaf = 0;
        updateOffscreenLabels();
        updateOnscreenLabelVisibility();
        updateMinimapViewport();
        updateTicks();
      });
    }, { passive: true });

    console.log('Loading timeline…');

    const timelineId = timelineIdFromUrl();
    fetchTimeline(timelineUrlFor(timelineId))
      .catch((error) => {
        // An unknown id (a bad link, or a timeline that was removed)
        // falls back to the default instead of showing nothing.
        if (timelineId !== DEFAULT_TIMELINE_ID) {
          console.warn(`No timeline "${timelineId}" (${error.message}); loading the default instead.`);
          return fetchTimeline(timelineUrlFor(DEFAULT_TIMELINE_ID));
        }
        throw error;
      })
      .then((data) => {
        timeline = data;
        console.log('Loaded timeline:', data.title, `(${data.events.length} events)`);
        drawEvents(data.events);
        // The tick container, created after the dots and bars so it
        // paints above them (labels, appended later, paint above it).
        ticksContainer = document.createElement('div');
        ticksContainer.className = 'timeline-ticks';
        ticksContainer.setAttribute('aria-hidden', 'true');
        track.appendChild(ticksContainer);
        drawMinimap(data.events);
        computeMaxZoom(data.events);
        layoutLabels();
      })
      .catch((error) => {
        console.error('Could not load timeline:', error);
      });
