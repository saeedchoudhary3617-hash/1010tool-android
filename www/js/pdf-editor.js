/**
 * 1010Tool — PDF Editor Studio & Rendering Engine
 * 100% On-Device · Bundled pdf.js & pdf-lib · Zero External CDNs
 * Features: Virtualized Canvas Viewer (visible +/- 1), Memory Cleanup,
 * Fit-to-Width & 50%-400% Pinch Zoom, Independent Per-Page Rotation,
 * Synced Annotation Overlays, Hand/Edit Touch Isolation.
 */
(function (global) {
    'use strict';

    const MIN_ZOOM = 50;
    const MAX_ZOOM = 400;
    const DEFAULT_ZOOM = 100; // 100% === Fit to Width
    const ZOOM_STEPS = [50, 75, 100, 125, 150, 200, 250, 300, 350, 400];
    const MAX_CANVAS_EDGE = 2048;
    const MAX_CANVAS_PIXELS = 3400000;
    const MAX_CONCURRENT_RENDERS = 2;

    const state = {
        initialized: false,
        sessionId: 0,
        file: null,
        fileName: '',
        fileSize: 0,
        pdfBytes: null,
        pdfDoc: null,
        pageCount: 0,
        currentPage: 1,
        zoomPercent: DEFAULT_ZOOM,
        interactionMode: 'hand', // 'hand' | 'edit'
        isLoaded: false,
        defaultPageMetrics: { rawWidth: 612, rawHeight: 792, intrinsicRotation: 0 },
        pageSlots: [], // 1-indexed array of page slot descriptors
        activeRenders: 0,
        renderQueue: [],
        virtualRafId: 0,
        jumpLockUntil: 0,
        intersectionObserver: null,
        resizeObserver: null,
        lastAvailableWidth: 0,
        pinch: {
            active: false,
            startDist: 0,
            startZoom: DEFAULT_ZOOM,
            previewZoom: DEFAULT_ZOOM,
            midRelX: 0,
            midRelY: 0,
            contentX: 0,
            contentY: 0
        },
        registeredModules: Object.create(null),
        eventListeners: new Set()
    };

    function clamp(val, min, max) {
        return Math.min(max, Math.max(min, val));
    }

    function normalizeRotation(deg) {
        const n = Number(deg) || 0;
        return ((n % 360) + 360) % 360;
    }

    function formatSize(bytes) {
        if (typeof global.formatBytes === 'function') {
            return global.formatBytes(bytes);
        }
        if (!bytes) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB'];
        const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
        return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
    }

    function haptic(type) {
        if (typeof global.triggerHaptic === 'function') {
            global.triggerHaptic(type);
        }
    }

    function sound(type) {
        if (typeof global.playSound === 'function') {
            global.playSound(type);
        }
    }

    function emitViewerEvent(type, detail) {
        const payload = Object.assign({ type }, detail || {});
        state.eventListeners.forEach((fn) => {
            try { fn(payload); } catch (_) {}
        });
    }

    function setStatusBanner(msg, kind) {
        const el = document.getElementById('pe-status');
        if (!el) return;
        el.textContent = msg || '';
        el.className = 'pe-inline-msg' + (kind ? ' pe-msg-' + kind : '');
        el.style.display = msg ? 'block' : 'none';
    }

    function isPdfFile(file) {
        if (!file) return false;
        const name = String(file.name || '').toLowerCase();
        const type = String(file.type || '').toLowerCase();
        return type === 'application/pdf' || name.endsWith('.pdf');
    }

    function getViewerScrollEl() {
        return document.getElementById('pe-viewer-scroll');
    }

    function getPagesContainerEl() {
        return document.getElementById('pe-pages-container');
    }

    function getAvailableWidth() {
        const scrollEl = getViewerScrollEl();
        if (!scrollEl) return 320;
        const pad = scrollEl.clientWidth <= 420 ? 16 : 24;
        return Math.max(220, (scrollEl.clientWidth || 340) - pad);
    }

    function computeSlotMetrics(slot, zoomPercent, availableWidth, dprOverride) {
        const effRot = normalizeRotation((slot.intrinsicRotation || 0) + (slot.userRotation || 0));
        const swap = effRot % 180 === 90;
        const rawW = Math.max(1, slot.rawWidth || 612);
        const rawH = Math.max(1, slot.rawHeight || 792);
        const rotW = swap ? rawH : rawW;
        const rotH = swap ? rawW : rawH;

        const availW = Math.max(200, availableWidth || getAvailableWidth());
        const clampedZoom = clamp(zoomPercent || DEFAULT_ZOOM, MIN_ZOOM, MAX_ZOOM);
        const fitScale = availW / rotW;
        const cssScale = fitScale * (clampedZoom / 100);
        const cssWidth = Math.max(1, Math.round(rotW * cssScale));
        const cssHeight = Math.max(1, Math.round(rotH * cssScale));

        const baseDpr = typeof dprOverride === 'number'
            ? dprOverride
            : Math.min(global.devicePixelRatio || 1, 2.5);
        const rawPxW = cssWidth * baseDpr;
        const rawPxH = cssHeight * baseDpr;
        const edgeCap = Math.min(1, MAX_CANVAS_EDGE / Math.max(1, rawPxW, rawPxH));
        const areaCap = Math.min(1, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, rawPxW * rawPxH)));
        const effectiveDpr = Math.max(0.5, baseDpr * Math.min(edgeCap, areaCap));
        const renderScale = cssScale * effectiveDpr;
        const pixelWidth = Math.max(1, Math.round(rotW * renderScale));
        const pixelHeight = Math.max(1, Math.round(rotH * renderScale));

        return {
            effectiveRotation: effRot,
            rotW,
            rotH,
            fitScale,
            cssScale,
            cssWidth,
            cssHeight,
            effectiveDpr,
            renderScale,
            pixelWidth,
            pixelHeight,
            key: `${clampedZoom}|${effRot}|${cssWidth}x${cssHeight}|${pixelWidth}x${pixelHeight}`
        };
    }

    function computeVisibleWindow(slotBoxes, viewTop, viewBottom, pageCount, fallbackPage) {
        if (!pageCount || pageCount <= 0) {
            return { firstVisible: 0, lastVisible: 0, activePage: 1, renderStart: 0, renderEnd: 0 };
        }
        let firstVisible = 0;
        let lastVisible = 0;
        let bestPage = clamp(fallbackPage || 1, 1, pageCount);
        let bestOverlap = -1;
        const viewCenter = (viewTop + viewBottom) / 2;
        let bestCenterDist = Infinity;

        for (let i = 0; i < slotBoxes.length; i++) {
            const box = slotBoxes[i];
            if (!box) continue;
            const top = box.top;
            const bottom = box.bottom;
            const overlap = Math.min(bottom, viewBottom) - Math.max(top, viewTop);
            if (overlap > 0) {
                if (!firstVisible) firstVisible = box.pageNum;
                lastVisible = box.pageNum;
                const centerDist = Math.abs((top + bottom) / 2 - viewCenter);
                if (overlap > bestOverlap + 1 || (Math.abs(overlap - bestOverlap) <= 1 && centerDist < bestCenterDist)) {
                    bestOverlap = overlap;
                    bestCenterDist = centerDist;
                    bestPage = box.pageNum;
                }
            }
        }

        if (!firstVisible) {
            firstVisible = bestPage;
            lastVisible = bestPage;
        }

        const renderStart = Math.max(1, firstVisible - 1);
        const renderEnd = Math.min(pageCount, lastVisible + 1);
        return { firstVisible, lastVisible, activePage: bestPage, renderStart, renderEnd };
    }

    function updateSlotDomSize(slot, metrics) {
        if (!slot || !slot.sheetEl) return;
        const m = metrics || computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth || getAvailableWidth());
        slot.lastMetrics = m;
        slot.sheetEl.style.width = m.cssWidth + 'px';
        slot.sheetEl.style.height = m.cssHeight + 'px';
        if (slot.overlayEl) {
            slot.overlayEl.dataset.rotation = String(m.effectiveRotation);
            slot.overlayEl.dataset.userRotation = String(slot.userRotation || 0);
            slot.overlayEl.dataset.scale = m.cssScale.toFixed(4);
            slot.overlayEl.dataset.width = String(m.cssWidth);
            slot.overlayEl.dataset.height = String(m.cssHeight);
        }
        if (slot.captionEl) {
            const rotSuffix = slot.userRotation ? ` · ${slot.userRotation}°` : '';
            slot.captionEl.textContent = `Page ${slot.pageNum} of ${state.pageCount}${rotSuffix}`;
        }
    }

    function updateAllSlotSizes() {
        const availW = getAvailableWidth();
        state.lastAvailableWidth = availW;
        for (let p = 1; p <= state.pageCount; p++) {
            const slot = state.pageSlots[p];
            if (slot) {
                updateSlotDomSize(slot, computeSlotMetrics(slot, state.zoomPercent, availW));
            }
        }
    }

    function syncToolbarUi(overrideZoomDisplay) {
        const prevBtn = document.getElementById('pe-prev-page-btn');
        const nextBtn = document.getElementById('pe-next-page-btn');
        const pageInput = document.getElementById('pe-page-input');
        const pageTotal = document.getElementById('pe-page-total');
        const zoomOutBtn = document.getElementById('pe-zoom-out-btn');
        const zoomInBtn = document.getElementById('pe-zoom-in-btn');
        const zoomFitBtn = document.getElementById('pe-zoom-fit-btn');
        const rotLeftBtn = document.getElementById('pe-rotate-left-btn');
        const rotRightBtn = document.getElementById('pe-rotate-right-btn');
        const handBtn = document.getElementById('pe-mode-hand-btn');
        const editBtn = document.getElementById('pe-mode-edit-btn');
        const editHint = document.getElementById('pe-edit-mode-hint');
        const editHintText = document.getElementById('pe-edit-mode-text');

        const loaded = state.isLoaded && state.pageCount > 0;
        const zoomDisplay = typeof overrideZoomDisplay === 'number' ? overrideZoomDisplay : state.zoomPercent;

        if (prevBtn) prevBtn.disabled = !loaded || state.currentPage <= 1;
        if (nextBtn) nextBtn.disabled = !loaded || state.currentPage >= state.pageCount;
        if (pageTotal) pageTotal.textContent = String(state.pageCount || 1);
        if (pageInput && document.activeElement !== pageInput) {
            pageInput.value = String(state.currentPage || 1);
        }
        if (zoomOutBtn) zoomOutBtn.disabled = !loaded || state.zoomPercent <= MIN_ZOOM;
        if (zoomInBtn) zoomInBtn.disabled = !loaded || state.zoomPercent >= MAX_ZOOM;
        if (zoomFitBtn) {
            zoomFitBtn.disabled = !loaded;
            zoomFitBtn.textContent = zoomDisplay === DEFAULT_ZOOM ? 'Fit · 100%' : `${zoomDisplay}%`;
        }
        if (rotLeftBtn) rotLeftBtn.disabled = !loaded;
        if (rotRightBtn) rotRightBtn.disabled = !loaded;

        const isEdit = state.interactionMode === 'edit';
        if (handBtn) {
            handBtn.classList.toggle('active', !isEdit);
            handBtn.setAttribute('aria-pressed', String(!isEdit));
        }
        if (editBtn) {
            editBtn.classList.toggle('active', isEdit);
            editBtn.setAttribute('aria-pressed', String(isEdit));
        }
        if (editHint) {
            editHint.classList.toggle('visible', loaded && isEdit);
        }
        if (editHintText) {
            editHintText.textContent = `Edit touch active on Page ${state.currentPage}`;
        }
    }

    function syncActivePageHighlight() {
        const isEdit = state.interactionMode === 'edit';
        for (let p = 1; p <= state.pageCount; p++) {
            const slot = state.pageSlots[p];
            if (!slot) continue;
            const isActive = p === state.currentPage;
            if (slot.slotEl) {
                slot.slotEl.classList.toggle('pe-active-page', isActive);
            }
            if (slot.sheetEl) {
                // Strictly apply .pe-editing-active (touch-action: none) ONLY on the active editing page area
                slot.sheetEl.classList.toggle('pe-editing-active', isActive && isEdit);
            }
        }
    }

    function setCurrentPage(pageNum, emit) {
        const next = clamp(Math.round(pageNum || 1), 1, Math.max(1, state.pageCount));
        const changed = next !== state.currentPage;
        state.currentPage = next;
        syncActivePageHighlight();
        syncToolbarUi();
        if (changed && emit !== false) {
            emitViewerEvent('page-changed', { pageNum: next, pageCount: state.pageCount });
        }
    }

    function syncWorkspaceUi() {
        const uploadView = document.getElementById('pe-upload-view');
        const shellView = document.getElementById('pe-workspace-shell');
        const closeBtn = document.getElementById('pe-close-doc-btn');
        const docNameEl = document.getElementById('pe-doc-name');
        const docMetaEl = document.getElementById('pe-doc-meta');

        if (uploadView) uploadView.style.display = state.isLoaded ? 'none' : 'block';
        if (shellView) shellView.style.display = state.isLoaded ? 'flex' : 'none';
        if (closeBtn) closeBtn.style.display = state.isLoaded ? 'inline-flex' : 'none';

        if (state.isLoaded) {
            if (docNameEl) {
                docNameEl.textContent = state.fileName || 'Untitled.pdf';
                docNameEl.title = state.fileName || 'Untitled.pdf';
            }
            const pageWord = state.pageCount === 1 ? 'page' : 'pages';
            if (docMetaEl) {
                docMetaEl.textContent = `${state.pageCount} ${pageWord} · ${formatSize(state.fileSize)} · On-device`;
            }
        }
        syncToolbarUi();
    }

    function releasePageCanvas(slot) {
        if (!slot) return;
        if (slot.renderTask) {
            try { slot.renderTask.cancel(); } catch (_) {}
            slot.renderTask = null;
        }
        const hadBitmap = Boolean(slot.canvasEl && (slot.canvasEl.width > 0 || slot.canvasEl.height > 0));
        if (slot.canvasEl && hadBitmap) {
            try {
                const ctx = slot.canvasEl.getContext('2d');
                if (ctx) ctx.clearRect(0, 0, slot.canvasEl.width, slot.canvasEl.height);
            } catch (_) {}
            slot.canvasEl.width = 0;
            slot.canvasEl.height = 0;
        }
        if (slot.pdfPage) {
            try { slot.pdfPage.cleanup(); } catch (_) {}
            slot.pdfPage = null;
        }
        slot.cssViewport = null;
        slot.renderedKey = '';
        slot.renderState = 'idle';
        if (slot.sheetEl) {
            slot.sheetEl.classList.remove('pe-rendered', 'pe-has-error');
        }
        if (hadBitmap) {
            emitViewerEvent('page-released', { pageNum: slot.pageNum });
        }
    }

    function showPageError(slot, message) {
        if (!slot || !slot.sheetEl) return;
        slot.renderState = 'error';
        slot.renderedKey = '';
        slot.sheetEl.classList.remove('pe-rendered');
        slot.sheetEl.classList.add('pe-has-error');
        if (slot.errorMsgEl) {
            slot.errorMsgEl.textContent = message || `Could not render page ${slot.pageNum}.`;
        }
    }

    async function renderSlot(slot, sessionId) {
        if (!slot || !state.pdfDoc || sessionId !== state.sessionId) return;
        const availW = state.lastAvailableWidth || getAvailableWidth();
        let metrics = computeSlotMetrics(slot, state.zoomPercent, availW);

        if (slot.renderState === 'rendered' && slot.renderedKey === metrics.key) {
            return;
        }

        // Cancel any previous in-flight render on this slot
        if (slot.renderTask) {
            try { slot.renderTask.cancel(); } catch (_) {}
            slot.renderTask = null;
        }

        slot.renderState = 'rendering';
        if (slot.sheetEl) {
            slot.sheetEl.classList.remove('pe-has-error');
        }

        try {
            const pdfPage = slot.pdfPage || await state.pdfDoc.getPage(slot.pageNum);
            if (sessionId !== state.sessionId || !state.pdfDoc) {
                try { pdfPage.cleanup(); } catch (_) {}
                return;
            }
            slot.pdfPage = pdfPage;

            // Lazily refine exact page intrinsic dimensions if different from page 1 seed
            if (!slot.hasExactMetrics) {
                const rawVp = pdfPage.getViewport({ scale: 1, rotation: 0 });
                slot.rawWidth = Math.max(1, rawVp.width || 612);
                slot.rawHeight = Math.max(1, rawVp.height || 792);
                slot.intrinsicRotation = normalizeRotation(pdfPage.rotate || 0);
                slot.hasExactMetrics = true;
                metrics = computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth || getAvailableWidth());
                updateSlotDomSize(slot, metrics);
            }

            // Abort if scrolled out of window while awaiting getPage
            if (!slot.inWindow) {
                releasePageCanvas(slot);
                return;
            }

            const cssViewport = pdfPage.getViewport({
                scale: metrics.cssScale,
                rotation: metrics.effectiveRotation
            });
            const renderViewport = pdfPage.getViewport({
                scale: metrics.renderScale,
                rotation: metrics.effectiveRotation
            });

            const canvas = slot.canvasEl;
            if (!canvas) return;
            canvas.width = Math.max(1, Math.round(renderViewport.width));
            canvas.height = Math.max(1, Math.round(renderViewport.height));

            const ctx = canvas.getContext('2d', { alpha: false });
            if (!ctx) {
                throw new Error('Canvas 2D context unavailable.');
            }
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, canvas.width, canvas.height);

            const renderTask = pdfPage.render({
                canvasContext: ctx,
                viewport: renderViewport
            });
            slot.renderTask = renderTask;

            await renderTask.promise;

            if (sessionId !== state.sessionId || !slot.inWindow) {
                releasePageCanvas(slot);
                return;
            }

            slot.renderTask = null;
            slot.cssViewport = cssViewport;
            slot.renderedKey = metrics.key;
            slot.renderState = 'rendered';
            if (slot.sheetEl) {
                slot.sheetEl.classList.remove('pe-has-error');
                slot.sheetEl.classList.add('pe-rendered');
            }
            emitViewerEvent('page-rendered', {
                pageNum: slot.pageNum,
                scale: metrics.cssScale,
                rotation: metrics.effectiveRotation,
                width: metrics.cssWidth,
                height: metrics.cssHeight
            });
        } catch (err) {
            slot.renderTask = null;
            if (err && (err.name === 'RenderingCancelledException' || String(err.message || '').includes('cancel'))) {
                if (slot.renderState === 'rendering') {
                    slot.renderState = 'idle';
                }
                return;
            }
            if (sessionId === state.sessionId && slot.inWindow) {
                showPageError(slot, `Page ${slot.pageNum} could not be rendered cleanly.`);
            }
        }
    }

    function pumpRenderQueue() {
        while (state.activeRenders < MAX_CONCURRENT_RENDERS && state.renderQueue.length > 0) {
            const nextPage = state.renderQueue.shift();
            const slot = state.pageSlots[nextPage];
            if (!slot || !slot.inWindow) continue;
            const metrics = computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth || getAvailableWidth());
            if (slot.renderState === 'rendered' && slot.renderedKey === metrics.key) continue;
            if (slot.renderState === 'rendering') continue;

            const sessionId = state.sessionId;
            state.activeRenders++;
            renderSlot(slot, sessionId).finally(() => {
                state.activeRenders = Math.max(0, state.activeRenders - 1);
                pumpRenderQueue();
            });
        }
    }

    function enqueueRender(pageNum) {
        if (!state.renderQueue.includes(pageNum)) {
            state.renderQueue.push(pageNum);
        }
    }

    function enforceVirtualWindow() {
        if (!state.isLoaded || !state.pdfDoc || state.pageCount <= 0) return;
        const scrollEl = getViewerScrollEl();
        if (!scrollEl) return;

        const viewTop = scrollEl.scrollTop;
        const viewHeight = scrollEl.clientHeight || 480;
        const viewBottom = viewTop + viewHeight;

        const boxes = [];
        for (let p = 1; p <= state.pageCount; p++) {
            const slot = state.pageSlots[p];
            if (!slot || !slot.slotEl) continue;
            const top = slot.slotEl.offsetTop;
            const height = slot.slotEl.offsetHeight || (slot.lastMetrics ? slot.lastMetrics.cssHeight : 400);
            boxes.push({ pageNum: p, top, bottom: top + height });
        }

        const win = computeVisibleWindow(boxes, viewTop, viewBottom, state.pageCount, state.currentPage);

        // Update currentPage from scroll unless locked right after an explicit jump
        if (Date.now() > state.jumpLockUntil) {
            setCurrentPage(win.activePage, true);
        }

        // 1) Release distant pages outside [renderStart, renderEnd] FIRST to control memory
        for (let p = 1; p <= state.pageCount; p++) {
            const slot = state.pageSlots[p];
            if (!slot) continue;
            const inWin = p >= win.renderStart && p <= win.renderEnd;
            slot.inWindow = inWin;
            if (!inWin) {
                releasePageCanvas(slot);
            }
        }

        // 2) Prioritize active page, then other visible pages, then immediate +/- 1 neighbours
        state.renderQueue = [];
        const ordered = [];
        const addIfInWin = (p) => {
            if (p >= win.renderStart && p <= win.renderEnd && !ordered.includes(p)) {
                ordered.push(p);
            }
        };
        addIfInWin(state.currentPage);
        for (let p = win.firstVisible; p <= win.lastVisible; p++) addIfInWin(p);
        addIfInWin(win.renderStart);
        addIfInWin(win.renderEnd);

        const availW = state.lastAvailableWidth || getAvailableWidth();
        for (let i = 0; i < ordered.length; i++) {
            const p = ordered[i];
            const slot = state.pageSlots[p];
            if (!slot) continue;
            const m = computeSlotMetrics(slot, state.zoomPercent, availW);
            if (slot.renderedKey !== m.key && slot.renderState !== 'rendering' && slot.renderState !== 'error') {
                enqueueRender(p);
            }
        }
        pumpRenderQueue();
    }

    function scheduleVirtualUpdate() {
        if (state.virtualRafId) return;
        const raf = typeof global.requestAnimationFrame === 'function'
            ? global.requestAnimationFrame
            : (cb) => setTimeout(cb, 16);
        state.virtualRafId = raf(() => {
            state.virtualRafId = 0;
            enforceVirtualWindow();
        });
    }

    function clientToPdfPoint(pageNum, clientX, clientY) {
        const slot = state.pageSlots[pageNum];
        if (!slot || !slot.sheetEl) return null;
        const rect = slot.sheetEl.getBoundingClientRect();
        const localX = clientX - rect.left;
        const localY = clientY - rect.top;
        if (slot.cssViewport && typeof slot.cssViewport.convertToPdfPoint === 'function') {
            const pt = slot.cssViewport.convertToPdfPoint(localX, localY);
            return { x: pt[0], y: pt[1], localX, localY };
        }
        const m = slot.lastMetrics || computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth || getAvailableWidth());
        return {
            x: localX / m.cssScale,
            y: (m.cssHeight - localY) / m.cssScale,
            localX,
            localY
        };
    }

    function pdfToClientPoint(pageNum, pdfX, pdfY) {
        const slot = state.pageSlots[pageNum];
        if (!slot || !slot.sheetEl) return null;
        const rect = slot.sheetEl.getBoundingClientRect();
        if (slot.cssViewport && typeof slot.cssViewport.convertToViewportPoint === 'function') {
            const pt = slot.cssViewport.convertToViewportPoint(pdfX, pdfY);
            return { clientX: rect.left + pt[0], clientY: rect.top + pt[1], localX: pt[0], localY: pt[1] };
        }
        const m = slot.lastMetrics || computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth || getAvailableWidth());
        const localX = pdfX * m.cssScale;
        const localY = m.cssHeight - (pdfY * m.cssScale);
        return { clientX: rect.left + localX, clientY: rect.top + localY, localX, localY };
    }

    function attachOverlayEvents(slot) {
        const overlay = slot.overlayEl;
        if (!overlay) return;

        const forwardPointer = (eventName, e) => {
            if (state.interactionMode !== 'edit' || state.currentPage !== slot.pageNum) return;
            if (e.isPrimary === false) return;
            const rect = slot.sheetEl.getBoundingClientRect();
            const localX = e.clientX - rect.left;
            const localY = e.clientY - rect.top;
            emitViewerEvent(eventName, {
                pageNum: slot.pageNum,
                clientX: e.clientX,
                clientY: e.clientY,
                localX,
                localY,
                pdfPoint: clientToPdfPoint(slot.pageNum, e.clientX, e.clientY),
                pointerId: e.pointerId,
                pointerType: e.pointerType,
                originalEvent: e
            });
        };

        overlay.addEventListener('pointerdown', (e) => forwardPointer('edit-pointer-down', e));
        overlay.addEventListener('pointermove', (e) => forwardPointer('edit-pointer-move', e));
        overlay.addEventListener('pointerup', (e) => forwardPointer('edit-pointer-up', e));
        overlay.addEventListener('pointercancel', (e) => forwardPointer('edit-pointer-cancel', e));
    }

    function buildPageSlots(pageCount, seedMetrics) {
        const container = getPagesContainerEl();
        if (!container) return;
        container.textContent = '';
        state.pageSlots = new Array(pageCount + 1);
        state.lastAvailableWidth = getAvailableWidth();

        const frag = document.createDocumentFragment();
        for (let p = 1; p <= pageCount; p++) {
            const slotEl = document.createElement('div');
            slotEl.className = 'pe-page-slot';
            slotEl.dataset.page = String(p);

            const sheetEl = document.createElement('div');
            sheetEl.className = 'pe-page-sheet';
            sheetEl.dataset.page = String(p);

            const canvasEl = document.createElement('canvas');
            canvasEl.className = 'pe-page-canvas';
            canvasEl.setAttribute('aria-label', `PDF page ${p}`);

            const overlayEl = document.createElement('div');
            overlayEl.className = 'pe-annotation-layer';
            overlayEl.dataset.page = String(p);
            overlayEl.setAttribute('aria-label', `Page ${p} annotation layer`);

            const skeletonEl = document.createElement('div');
            skeletonEl.className = 'pe-page-skeleton';
            skeletonEl.textContent = `Rendering page ${p}...`;

            const errorEl = document.createElement('div');
            errorEl.className = 'pe-page-error';
            const errorMsgEl = document.createElement('div');
            errorMsgEl.className = 'pe-page-error-msg';
            errorMsgEl.textContent = `Could not render page ${p}.`;
            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'pe-page-retry-btn';
            retryBtn.textContent = 'Retry Page';
            retryBtn.setAttribute('aria-label', `Retry rendering page ${p}`);
            errorEl.appendChild(errorMsgEl);
            errorEl.appendChild(retryBtn);

            const captionEl = document.createElement('div');
            captionEl.className = 'pe-page-caption';
            captionEl.textContent = `Page ${p} of ${pageCount}`;

            sheetEl.appendChild(canvasEl);
            sheetEl.appendChild(skeletonEl);
            sheetEl.appendChild(overlayEl);
            sheetEl.appendChild(errorEl);
            slotEl.appendChild(sheetEl);
            slotEl.appendChild(captionEl);
            frag.appendChild(slotEl);

            const slot = {
                pageNum: p,
                rawWidth: seedMetrics.rawWidth,
                rawHeight: seedMetrics.rawHeight,
                intrinsicRotation: seedMetrics.intrinsicRotation,
                hasExactMetrics: p === 1,
                userRotation: 0,
                inWindow: false,
                renderState: 'idle',
                renderedKey: '',
                renderTask: null,
                pdfPage: null,
                cssViewport: null,
                lastMetrics: null,
                slotEl,
                sheetEl,
                canvasEl,
                overlayEl,
                errorMsgEl,
                captionEl
            };

            retryBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                slot.renderState = 'idle';
                slot.renderedKey = '';
                slot.sheetEl.classList.remove('pe-has-error');
                enqueueRender(slot.pageNum);
                pumpRenderQueue();
            });

            // Tapping an inactive page slot activates it (especially helpful in Edit mode)
            slotEl.addEventListener('click', () => {
                if (state.currentPage !== slot.pageNum) {
                    setCurrentPage(slot.pageNum, true);
                }
            });

            attachOverlayEvents(slot);
            updateSlotDomSize(slot, computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth));
            state.pageSlots[p] = slot;
        }

        container.appendChild(frag);
        setupIntersectionObserver();
        syncActivePageHighlight();
    }

    function teardownObservers() {
        if (state.intersectionObserver) {
            try { state.intersectionObserver.disconnect(); } catch (_) {}
            state.intersectionObserver = null;
        }
    }

    function setupIntersectionObserver() {
        teardownObservers();
        const scrollEl = getViewerScrollEl();
        if (!scrollEl || typeof global.IntersectionObserver !== 'function') return;

        state.intersectionObserver = new global.IntersectionObserver(() => {
            scheduleVirtualUpdate();
        }, {
            root: scrollEl,
            rootMargin: '40px 0px',
            threshold: [0, 0.25, 0.6]
        });

        for (let p = 1; p <= state.pageCount; p++) {
            const slot = state.pageSlots[p];
            if (slot && slot.slotEl) {
                state.intersectionObserver.observe(slot.slotEl);
            }
        }
    }

    function teardownDocument() {
        state.sessionId++;
        if (state.virtualRafId && typeof global.cancelAnimationFrame === 'function') {
            global.cancelAnimationFrame(state.virtualRafId);
            state.virtualRafId = 0;
        }
        teardownObservers();
        state.renderQueue = [];
        state.activeRenders = 0;

        for (let p = 1; p < state.pageSlots.length; p++) {
            if (state.pageSlots[p]) {
                releasePageCanvas(state.pageSlots[p]);
            }
        }
        state.pageSlots = [];

        const container = getPagesContainerEl();
        if (container) {
            container.style.transform = '';
            container.style.transformOrigin = '';
            container.textContent = '';
        }

        if (state.pdfDoc) {
            const oldDoc = state.pdfDoc;
            state.pdfDoc = null;
            try { oldDoc.destroy(); } catch (_) {}
        }
    }

    function goToPage(pageNum, options) {
        if (!state.isLoaded || state.pageCount <= 0) return;
        const opts = options || {};
        const target = clamp(Math.round(Number(pageNum) || 1), 1, state.pageCount);
        const slot = state.pageSlots[target];
        const scrollEl = getViewerScrollEl();

        state.jumpLockUntil = Date.now() + 360;
        setCurrentPage(target, true);

        if (slot && slot.slotEl && scrollEl) {
            const targetTop = Math.max(0, slot.slotEl.offsetTop - 8);
            if (typeof scrollEl.scrollTo === 'function') {
                scrollEl.scrollTo({
                    top: targetTop,
                    behavior: opts.smooth ? 'smooth' : 'auto'
                });
            } else {
                scrollEl.scrollTop = targetTop;
            }
        }
        scheduleVirtualUpdate();
    }

    function setZoom(nextZoomPercent, options) {
        if (!state.isLoaded || state.pageCount <= 0) return;
        const opts = options || {};
        const clamped = clamp(Math.round(Number(nextZoomPercent) || DEFAULT_ZOOM), MIN_ZOOM, MAX_ZOOM);
        const oldZoom = state.zoomPercent;
        const scrollEl = getViewerScrollEl();

        // Capture scroll anchor before resizing
        let ratio = clamped / Math.max(1, oldZoom);
        let targetScrollLeft = scrollEl ? scrollEl.scrollLeft : 0;
        let targetScrollTop = scrollEl ? scrollEl.scrollTop : 0;

        if (scrollEl) {
            if (opts.anchor) {
                const pinchRatio = clamped / Math.max(1, opts.anchor.oldZoom || oldZoom);
                targetScrollLeft = Math.max(0, opts.anchor.contentX * pinchRatio - opts.anchor.relX);
                targetScrollTop = Math.max(0, opts.anchor.contentY * pinchRatio - opts.anchor.relY);
            } else {
                const centerX = scrollEl.scrollLeft + scrollEl.clientWidth / 2;
                const centerY = scrollEl.scrollTop + scrollEl.clientHeight / 2;
                targetScrollLeft = Math.max(0, centerX * ratio - scrollEl.clientWidth / 2);
                targetScrollTop = Math.max(0, centerY * ratio - scrollEl.clientHeight / 2);
            }
        }

        state.zoomPercent = clamped;
        updateAllSlotSizes();

        if (scrollEl) {
            scrollEl.scrollLeft = targetScrollLeft;
            scrollEl.scrollTop = targetScrollTop;
        }

        syncToolbarUi();
        if (clamped !== oldZoom) {
            emitViewerEvent('zoom-changed', { zoomPercent: clamped });
        }
        scheduleVirtualUpdate();
    }

    function stepZoom(direction) {
        const cur = state.zoomPercent;
        if (direction > 0) {
            const next = ZOOM_STEPS.find((z) => z > cur);
            setZoom(next !== undefined ? next : MAX_ZOOM);
        } else {
            let prev = MIN_ZOOM;
            for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
                if (ZOOM_STEPS[i] < cur) {
                    prev = ZOOM_STEPS[i];
                    break;
                }
            }
            setZoom(prev);
        }
        haptic('click');
    }

    function rotateCurrentPage(deltaDeg) {
        if (!state.isLoaded || state.pageCount <= 0) return;
        const slot = state.pageSlots[state.currentPage];
        if (!slot) return;

        slot.userRotation = normalizeRotation(slot.userRotation + deltaDeg);
        slot.renderedKey = '';
        slot.renderState = 'idle';
        updateSlotDomSize(slot, computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth || getAvailableWidth()));

        emitViewerEvent('rotation-changed', {
            pageNum: slot.pageNum,
            userRotation: slot.userRotation,
            effectiveRotation: normalizeRotation((slot.intrinsicRotation || 0) + slot.userRotation)
        });
        haptic('click');
        scheduleVirtualUpdate();
    }

    function setInteractionMode(mode) {
        const next = mode === 'edit' ? 'edit' : 'hand';
        if (next === state.interactionMode) return;
        state.interactionMode = next;
        syncActivePageHighlight();
        syncToolbarUi();
        haptic('click');
        emitViewerEvent('mode-changed', { mode: next, activePage: state.currentPage });
    }

    function friendlyOpenError(err) {
        const name = err && err.name ? String(err.name) : '';
        const msg = err && err.message ? String(err.message).toLowerCase() : '';
        if (name === 'PasswordException' || msg.includes('password') || msg.includes('encrypted')) {
            return 'This PDF is password-protected. Please unlock it first with the Unlock PDF tool.';
        }
        if (name === 'InvalidPDFException' || name === 'MissingPDFException' || msg.includes('invalid pdf')) {
            return 'Could not render this PDF. The file appears corrupted or is not a valid PDF.';
        }
        return 'Could not open this PDF for viewing. Please try another file.';
    }

    async function loadFile(file) {
        if (!file) return;
        if (!isPdfFile(file)) {
            setStatusBanner('Please choose a valid .pdf file.', 'error');
            sound('error');
            return;
        }
        if (typeof global.pdfjsLib === 'undefined') {
            setStatusBanner('The local PDF rendering engine is unavailable.', 'error');
            sound('error');
            return;
        }

        setStatusBanner('Opening PDF locally on your device...', 'info');
        teardownDocument();
        const mySession = state.sessionId;

        try {
            const buf = await file.arrayBuffer();
            if (mySession !== state.sessionId) return;

            if (global.pdfjsLib.GlobalWorkerOptions && !global.pdfjsLib.GlobalWorkerOptions.workerSrc) {
                global.pdfjsLib.GlobalWorkerOptions.workerSrc = 'libs/pdf.worker.min.js';
            }

            const rawBytes = new Uint8Array(buf);
            // Pass a cloned buffer to pdf.js so transferring to worker never detaches state.pdfBytes
            const loadingTask = global.pdfjsLib.getDocument({ data: new Uint8Array(buf.slice(0)) });
            const pdfDoc = await loadingTask.promise;
            if (mySession !== state.sessionId) {
                try { pdfDoc.destroy(); } catch (_) {}
                return;
            }

            const pageCount = pdfDoc.numPages || 0;
            if (pageCount <= 0) {
                try { pdfDoc.destroy(); } catch (_) {}
                throw new Error('This PDF contains no renderable pages.');
            }

            // Measure page 1 once to seed accurate placeholder ratios for all pages (fast even on 100+ page PDFs)
            const page1 = await pdfDoc.getPage(1);
            if (mySession !== state.sessionId) {
                try { page1.cleanup(); } catch (_) {}
                try { pdfDoc.destroy(); } catch (_) {}
                return;
            }
            const rawVp1 = page1.getViewport({ scale: 1, rotation: 0 });
            const seedMetrics = {
                rawWidth: Math.max(1, rawVp1.width || 612),
                rawHeight: Math.max(1, rawVp1.height || 792),
                intrinsicRotation: normalizeRotation(page1.rotate || 0)
            };

            state.file = file;
            state.fileName = file.name || 'Document.pdf';
            state.fileSize = file.size || buf.byteLength;
            state.pdfBytes = rawBytes;
            state.pdfDoc = pdfDoc;
            state.pageCount = pageCount;
            state.currentPage = 1;
            state.zoomPercent = DEFAULT_ZOOM;
            state.interactionMode = 'hand';
            state.defaultPageMetrics = seedMetrics;
            state.isLoaded = true;

            if (typeof global.files === 'object' && global.files !== null) {
                global.files.pdfeditor = file;
            }

            setStatusBanner('', '');
            syncWorkspaceUi();

            const scrollEl = getViewerScrollEl();
            if (scrollEl) {
                scrollEl.scrollTop = 0;
                scrollEl.scrollLeft = 0;
            }

            buildPageSlots(pageCount, seedMetrics);
            // Reuse already-fetched page 1 handle immediately
            if (state.pageSlots[1]) {
                state.pageSlots[1].pdfPage = page1;
            } else {
                try { page1.cleanup(); } catch (_) {}
            }

            // Recompute Fit-to-Width once layout paints and render initial visible +/- 1 window
            enforceVirtualWindow();
            scheduleVirtualUpdate();

            emitViewerEvent('document-loaded', {
                fileName: state.fileName,
                fileSize: state.fileSize,
                pageCount: state.pageCount
            });
            haptic('success');
            sound('success');
        } catch (err) {
            if (mySession !== state.sessionId) return;
            teardownDocument();
            state.isLoaded = false;
            state.pdfBytes = null;
            state.pageCount = 0;
            syncWorkspaceUi();
            setStatusBanner(friendlyOpenError(err), 'error');
            sound('error');
        }
    }

    function closeDocument() {
        teardownDocument();
        state.file = null;
        state.fileName = '';
        state.fileSize = 0;
        state.pdfBytes = null;
        state.pageCount = 0;
        state.currentPage = 1;
        state.zoomPercent = DEFAULT_ZOOM;
        state.interactionMode = 'hand';
        state.isLoaded = false;

        if (typeof global.files === 'object' && global.files !== null) {
            global.files.pdfeditor = null;
        }

        const primaryInput = document.getElementById('pdfeditor-input');
        const swapInput = document.getElementById('pe-change-input');
        if (primaryInput) primaryInput.value = '';
        if (swapInput) swapInput.value = '';

        setStatusBanner('', '');
        syncWorkspaceUi();
        emitViewerEvent('document-closed', {});
        haptic('click');
    }

    function handleBack() {
        const panel = document.getElementById('pdfeditor');
        if (!panel || !panel.classList.contains('active')) return false;
        if (state.isLoaded) {
            closeDocument();
            return true;
        }
        return false;
    }

    function touchDistance(t0, t1) {
        const dx = t1.clientX - t0.clientX;
        const dy = t1.clientY - t0.clientY;
        return Math.hypot(dx, dy);
    }

    function bindViewerInteractions() {
        const prevBtn = document.getElementById('pe-prev-page-btn');
        const nextBtn = document.getElementById('pe-next-page-btn');
        const pageInput = document.getElementById('pe-page-input');
        const zoomOutBtn = document.getElementById('pe-zoom-out-btn');
        const zoomInBtn = document.getElementById('pe-zoom-in-btn');
        const zoomFitBtn = document.getElementById('pe-zoom-fit-btn');
        const rotLeftBtn = document.getElementById('pe-rotate-left-btn');
        const rotRightBtn = document.getElementById('pe-rotate-right-btn');
        const handBtn = document.getElementById('pe-mode-hand-btn');
        const editBtn = document.getElementById('pe-mode-edit-btn');
        const scrollEl = getViewerScrollEl();
        const containerEl = getPagesContainerEl();

        if (prevBtn) {
            prevBtn.addEventListener('click', () => {
                if (state.currentPage > 1) {
                    goToPage(state.currentPage - 1, { smooth: true });
                    haptic('click');
                }
            });
        }
        if (nextBtn) {
            nextBtn.addEventListener('click', () => {
                if (state.currentPage < state.pageCount) {
                    goToPage(state.currentPage + 1, { smooth: true });
                    haptic('click');
                }
            });
        }

        const commitPageInput = () => {
            if (!pageInput) return;
            const raw = String(pageInput.value || '').trim();
            const parsed = parseInt(raw, 10);
            if (!Number.isFinite(parsed) || parsed < 1) {
                pageInput.value = String(state.currentPage || 1);
                return;
            }
            const clamped = clamp(parsed, 1, Math.max(1, state.pageCount));
            pageInput.value = String(clamped);
            goToPage(clamped, { smooth: true });
            haptic('click');
        };

        if (pageInput) {
            pageInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    commitPageInput();
                    pageInput.blur();
                }
            });
            pageInput.addEventListener('blur', commitPageInput);
            pageInput.addEventListener('focus', () => {
                try { pageInput.select(); } catch (_) {}
            });
        }

        if (zoomOutBtn) zoomOutBtn.addEventListener('click', () => stepZoom(-1));
        if (zoomInBtn) zoomInBtn.addEventListener('click', () => stepZoom(1));
        if (zoomFitBtn) {
            zoomFitBtn.addEventListener('click', () => {
                setZoom(DEFAULT_ZOOM);
                haptic('click');
            });
        }

        if (rotLeftBtn) rotLeftBtn.addEventListener('click', () => rotateCurrentPage(-90));
        if (rotRightBtn) rotRightBtn.addEventListener('click', () => rotateCurrentPage(90));
        if (handBtn) handBtn.addEventListener('click', () => setInteractionMode('hand'));
        if (editBtn) editBtn.addEventListener('click', () => setInteractionMode('edit'));

        if (scrollEl) {
            scrollEl.addEventListener('scroll', () => {
                if (!state.pinch.active) {
                    scheduleVirtualUpdate();
                }
            }, { passive: true });

            // Desktop Ctrl/Meta + Wheel zoom (50% - 400%)
            scrollEl.addEventListener('wheel', (e) => {
                if (!state.isLoaded || (!e.ctrlKey && !e.metaKey)) return;
                e.preventDefault();
                const delta = e.deltaY < 0 ? 15 : -15;
                setZoom(state.zoomPercent + delta);
            }, { passive: false });

            // Two-finger Pinch-to-Zoom (50% - 400%) with smooth CSS preview + crisp post-pinch re-render
            scrollEl.addEventListener('touchstart', (e) => {
                if (!state.isLoaded || e.touches.length !== 2) return;
                // In Edit mode, keep finger gestures on the active editing page area dedicated to editing
                if (state.interactionMode === 'edit' && e.target && e.target.closest && e.target.closest('.pe-editing-active .pe-annotation-layer')) {
                    return;
                }
                const dist = touchDistance(e.touches[0], e.touches[1]);
                if (dist < 10) return;

                const rect = scrollEl.getBoundingClientRect();
                const midRelX = (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect.left;
                const midRelY = (e.touches[0].clientY + e.touches[1].clientY) / 2 - rect.top;

                state.pinch.active = true;
                state.pinch.startDist = dist;
                state.pinch.startZoom = state.zoomPercent;
                state.pinch.previewZoom = state.zoomPercent;
                state.pinch.midRelX = midRelX;
                state.pinch.midRelY = midRelY;
                state.pinch.contentX = scrollEl.scrollLeft + midRelX;
                state.pinch.contentY = scrollEl.scrollTop + midRelY;
            }, { passive: true });

            scrollEl.addEventListener('touchmove', (e) => {
                if (!state.pinch.active || e.touches.length !== 2) return;
                e.preventDefault();
                const dist = touchDistance(e.touches[0], e.touches[1]);
                const ratio = dist / Math.max(1, state.pinch.startDist);
                const nextZoom = clamp(Math.round(state.pinch.startZoom * ratio), MIN_ZOOM, MAX_ZOOM);
                state.pinch.previewZoom = nextZoom;

                if (containerEl) {
                    const cssScale = nextZoom / Math.max(1, state.pinch.startZoom);
                    containerEl.style.transformOrigin = `${state.pinch.contentX}px ${state.pinch.contentY}px`;
                    containerEl.style.transform = `scale(${cssScale})`;
                }
                syncToolbarUi(nextZoom);
            }, { passive: false });

            const finishPinch = (e) => {
                if (!state.pinch.active) return;
                if (e.touches && e.touches.length >= 2) return;
                const finalZoom = state.pinch.previewZoom;
                const anchor = {
                    contentX: state.pinch.contentX,
                    contentY: state.pinch.contentY,
                    relX: state.pinch.midRelX,
                    relY: state.pinch.midRelY,
                    oldZoom: state.pinch.startZoom
                };
                state.pinch.active = false;
                if (containerEl) {
                    containerEl.style.transform = '';
                    containerEl.style.transformOrigin = '';
                }
                setZoom(finalZoom, { anchor });
            };

            scrollEl.addEventListener('touchend', finishPinch, { passive: true });
            scrollEl.addEventListener('touchcancel', finishPinch, { passive: true });

            // Adapt Fit-to-Width cleanly on phone rotation / container resize
            const handleResize = () => {
                if (!state.isLoaded || state.pageCount <= 0) return;
                const nextAvailW = getAvailableWidth();
                if (Math.abs(nextAvailW - state.lastAvailableWidth) >= 4) {
                    updateAllSlotSizes();
                    scheduleVirtualUpdate();
                }
            };

            if (typeof global.ResizeObserver === 'function') {
                state.resizeObserver = new global.ResizeObserver(handleResize);
                state.resizeObserver.observe(scrollEl);
            } else {
                global.addEventListener('resize', handleResize);
            }
        }
    }

    function init() {
        if (state.initialized) return;
        const root = document.getElementById('pdfeditor');
        if (!root) return;
        state.initialized = true;

        const primaryInput = document.getElementById('pdfeditor-input');
        if (primaryInput) {
            primaryInput.addEventListener('change', (e) => {
                const f = e.target.files && e.target.files[0];
                if (f) loadFile(f);
            });
        }

        const swapInput = document.getElementById('pe-change-input');
        if (swapInput) {
            swapInput.addEventListener('change', (e) => {
                const f = e.target.files && e.target.files[0];
                if (f) loadFile(f);
            });
        }

        const closeBtn = document.getElementById('pe-close-doc-btn');
        if (closeBtn) {
            closeBtn.addEventListener('click', closeDocument);
        }

        bindViewerInteractions();
        syncWorkspaceUi();
    }

    function handlePdfEditorUpload(input) {
        init();
        if (!input || !input.files || !input.files.length) return;
        loadFile(input.files[0]);
    }

    function registerToolModule(id, api) {
        if (!id || !api) return;
        state.registeredModules[id] = api;
    }

    function onViewerEvent(listener) {
        if (typeof listener !== 'function') return () => {};
        state.eventListeners.add(listener);
        return () => state.eventListeners.delete(listener);
    }

    function getPageOverlay(pageNum) {
        const slot = state.pageSlots[pageNum];
        return slot ? slot.overlayEl : null;
    }

    function getPageViewport(pageNum) {
        const slot = state.pageSlots[pageNum];
        if (!slot) return null;
        const m = slot.lastMetrics || computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth || getAvailableWidth());
        return {
            cssViewport: slot.cssViewport,
            scale: m.cssScale,
            rotation: m.effectiveRotation,
            userRotation: slot.userRotation,
            width: m.cssWidth,
            height: m.cssHeight
        };
    }

    function getRenderedPages() {
        const out = [];
        for (let p = 1; p <= state.pageCount; p++) {
            const slot = state.pageSlots[p];
            if (slot && slot.canvasEl && slot.canvasEl.width > 0 && slot.canvasEl.height > 0) {
                out.push(p);
            }
        }
        return out;
    }

    global.handlePdfEditorUpload = handlePdfEditorUpload;
    global.PdfEditorStudio = {
        init,
        loadFile,
        closeDocument,
        handleBack,
        goToPage,
        setZoom,
        rotateCurrentPage,
        setInteractionMode,
        getPageOverlay,
        getPageViewport,
        clientToPdfPoint,
        pdfToClientPoint,
        onViewerEvent,
        registerToolModule,
        getRenderedPages,
        getState: () => ({
            fileName: state.fileName,
            fileSize: state.fileSize,
            pageCount: state.pageCount,
            currentPage: state.currentPage,
            zoomPercent: state.zoomPercent,
            interactionMode: state.interactionMode,
            isLoaded: state.isLoaded,
            renderedPages: getRenderedPages()
        }),
        _internals: {
            computeSlotMetrics,
            computeVisibleWindow,
            normalizeRotation,
            MIN_ZOOM,
            MAX_ZOOM,
            MAX_CANVAS_EDGE,
            MAX_CANVAS_PIXELS
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})(typeof window !== 'undefined' ? window : globalThis);
