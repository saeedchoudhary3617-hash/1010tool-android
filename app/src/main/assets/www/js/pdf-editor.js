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
        activeTool: 'hand', // 'hand' | 'text'
        isLoaded: false,
        docModel: null,
        history: null,
        defaultPageMetrics: { rawWidth: 612, rawHeight: 792, intrinsicRotation: 0, cropBox: { x: 0, y: 0, width: 612, height: 792 } },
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

        const toolHandBtn = document.getElementById('pe-tool-hand-btn');
        const toolTextBtn = document.getElementById('pe-tool-text-btn');
        const undoBtn = document.getElementById('pe-undo-btn');
        const redoBtn = document.getElementById('pe-redo-btn');
        const exportBtn = document.getElementById('pe-export-btn');

        if (toolHandBtn) {
            const onHand = state.activeTool === 'hand';
            toolHandBtn.classList.toggle('active', onHand);
            toolHandBtn.setAttribute('aria-pressed', String(onHand));
            toolHandBtn.disabled = !loaded;
        }
        if (toolTextBtn) {
            const onText = state.activeTool === 'text';
            toolTextBtn.classList.toggle('active', onText);
            toolTextBtn.setAttribute('aria-pressed', String(onText));
            toolTextBtn.disabled = !loaded;
        }
        if (undoBtn) undoBtn.disabled = !loaded || !canUndo();
        if (redoBtn) redoBtn.disabled = !loaded || !canRedo();
        if (exportBtn) exportBtn.disabled = !loaded;

        if (editHint) {
            editHint.classList.toggle('visible', loaded && isEdit);
        }
        if (editHintText) {
            editHintText.textContent = state.activeTool === 'text'
                ? `Text mode on Page ${state.currentPage} · Tap page to add text`
                : `Edit touch active on Page ${state.currentPage}`;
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
        slot.renderGen = (slot.renderGen || 0) + 1;
        slot.renderingKey = '';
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
            slot.sheetEl.classList.remove('pe-rendered', 'pe-has-error', 'pe-is-blank-page');
        }
        if (hadBitmap) {
            emitViewerEvent('page-released', { pageNum: slot.pageNum });
        }
    }

    function showPageError(slot, message) {
        if (!slot || !slot.sheetEl) return;
        slot.renderState = 'error';
        slot.renderedKey = '';
        slot.renderingKey = '';
        slot.sheetEl.classList.remove('pe-rendered', 'pe-is-blank-page');
        slot.sheetEl.classList.add('pe-has-error');
        if (slot.errorMsgEl) {
            slot.errorMsgEl.textContent = message || `Could not render page ${slot.pageNum}.`;
        }
    }

    async function detectIfPdfPageIsBlank(pdfPage) {
        if (!pdfPage) return false;
        try {
            if (typeof pdfPage.getTextContent === 'function') {
                const tc = await pdfPage.getTextContent();
                if (tc && Array.isArray(tc.items)) {
                    for (let i = 0; i < tc.items.length; i++) {
                        if (String(tc.items[i].str || '').trim().length > 0) {
                            return false;
                        }
                    }
                }
            }
            if (typeof pdfPage.getOperatorList === 'function') {
                const opList = await pdfPage.getOperatorList();
                const fnArray = opList && Array.isArray(opList.fnArray) ? opList.fnArray : [];
                if (fnArray.length === 0) return true;
                const OPS = global.pdfjsLib && global.pdfjsLib.OPS ? global.pdfjsLib.OPS : null;
                if (OPS) {
                    const paintOps = new Set([
                        OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill,
                        OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke,
                        OPS.shFill, OPS.paintJpegXObject, OPS.paintImageMaskXObject,
                        OPS.paintImageMaskXObjectGroup, OPS.paintImageXObject,
                        OPS.paintInlineImageXObject, OPS.paintInlineImageXObjectGroup,
                        OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObjectRepeat,
                        OPS.paintSolidColorImageMask, OPS.paintFormXObjectBegin,
                        OPS.showText, OPS.showSpacedText, OPS.nextLineShowText,
                        OPS.nextLineSetSpacingShowText
                    ].filter((v) => typeof v === 'number'));
                    for (let i = 0; i < fnArray.length; i++) {
                        if (paintOps.has(fnArray[i])) {
                            return false;
                        }
                    }
                    return true;
                }
                return false;
            }
        } catch (_) {
            return false;
        }
        return false;
    }

    async function renderSlot(slot, sessionId) {
        if (!slot || !state.pdfDoc || sessionId !== state.sessionId) return;
        const availW = state.lastAvailableWidth || getAvailableWidth();
        let metrics = computeSlotMetrics(slot, state.zoomPercent, availW);

        if (slot.renderState === 'rendered' && slot.renderedKey === metrics.key) {
            return;
        }
        if (slot.renderState === 'rendering' && slot.renderingKey === metrics.key && slot.activeRenderPromise) {
            await slot.activeRenderPromise;
            return;
        }

        const myGen = (slot.renderGen || 0) + 1;
        slot.renderGen = myGen;

        // Cancel any previous in-flight render on this slot and wait for its promise to finish
        if (slot.renderTask) {
            try { slot.renderTask.cancel(); } catch (_) {}
        }
        if (slot.activeRenderPromise) {
            try { await slot.activeRenderPromise; } catch (_) {}
        }
        if (myGen !== slot.renderGen || sessionId !== state.sessionId || !state.pdfDoc) {
            return;
        }

        metrics = computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth || getAvailableWidth());
        if (slot.renderState === 'rendered' && slot.renderedKey === metrics.key) {
            return;
        }

        slot.renderState = 'rendering';
        slot.renderingKey = metrics.key;
        if (slot.sheetEl) {
            slot.sheetEl.classList.remove('pe-has-error');
        }

        const workPromise = (async () => {
            try {
                const pdfPage = slot.pdfPage || await state.pdfDoc.getPage(slot.pageNum);
                if (sessionId !== state.sessionId || !state.pdfDoc) {
                    try { pdfPage.cleanup(); } catch (_) {}
                    return;
                }
                if (myGen !== slot.renderGen) {
                    return;
                }
                slot.pdfPage = pdfPage;

                // Lazily refine exact page intrinsic dimensions & CropBox/MediaBox offsets
                if (!slot.hasExactMetrics) {
                    const boxInfo = extractPageBoxInfo(pdfPage);
                    slot.rawWidth = boxInfo.cropBox.width;
                    slot.rawHeight = boxInfo.cropBox.height;
                    slot.intrinsicRotation = boxInfo.intrinsicRotation;
                    slot.cropBox = boxInfo.cropBox;
                    slot.mediaBox = boxInfo.mediaBox;
                    slot.hasExactMetrics = true;
                    if (state.docModel) {
                        state.docModel.updatePageMetrics(slot.pageNum, {
                            mediaBox: boxInfo.mediaBox,
                            cropBox: boxInfo.cropBox,
                            intrinsicRotation: boxInfo.intrinsicRotation
                        });
                    }
                    metrics = computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth || getAvailableWidth());
                    slot.renderingKey = metrics.key;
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
                const targetW = Math.max(1, Math.round(renderViewport.width));
                const targetH = Math.max(1, Math.round(renderViewport.height));

                // Render into a staging canvas if the visible canvas already holds a rendered frame,
                // preventing white flashes or blank/stale frames during rapid zoom/page changes.
                const useStaging = Boolean(slot.renderedKey && canvas.width > 0 && canvas.height > 0 && typeof document.createElement === 'function');
                const drawCanvas = useStaging ? document.createElement('canvas') : canvas;
                drawCanvas.width = targetW;
                drawCanvas.height = targetH;

                const ctx = drawCanvas.getContext('2d', { alpha: false });
                if (!ctx) {
                    throw new Error('Canvas 2D context unavailable.');
                }
                ctx.fillStyle = '#FFFFFF';
                ctx.fillRect(0, 0, drawCanvas.width, drawCanvas.height);

                const renderTask = pdfPage.render({
                    canvasContext: ctx,
                    viewport: renderViewport
                });
                slot.renderTask = renderTask;

                await renderTask.promise;

                if (sessionId !== state.sessionId || !slot.inWindow) {
                    if (!slot.inWindow) releasePageCanvas(slot);
                    return;
                }
                if (myGen !== slot.renderGen) {
                    return;
                }

                if (useStaging) {
                    canvas.width = targetW;
                    canvas.height = targetH;
                    const destCtx = canvas.getContext('2d', { alpha: false });
                    if (destCtx) {
                        destCtx.drawImage(drawCanvas, 0, 0);
                    }
                    drawCanvas.width = 0;
                    drawCanvas.height = 0;
                }

                if (!slot.blankChecked) {
                    slot.isBlankPage = await detectIfPdfPageIsBlank(pdfPage);
                    slot.blankChecked = true;
                }

                if (sessionId !== state.sessionId || myGen !== slot.renderGen || !slot.inWindow) {
                    return;
                }

                slot.renderTask = null;
                slot.cssViewport = cssViewport;
                slot.renderedKey = metrics.key;
                slot.renderingKey = '';
                slot.renderState = 'rendered';
                if (slot.sheetEl) {
                    slot.sheetEl.classList.remove('pe-has-error');
                    slot.sheetEl.classList.add('pe-rendered');
                    slot.sheetEl.classList.toggle('pe-is-blank-page', Boolean(slot.isBlankPage));
                }
                emitViewerEvent('page-rendered', {
                    pageNum: slot.pageNum,
                    scale: metrics.cssScale,
                    rotation: metrics.effectiveRotation,
                    width: metrics.cssWidth,
                    height: metrics.cssHeight,
                    isBlankPage: Boolean(slot.isBlankPage)
                });
            } catch (err) {
                slot.lastRenderError = err;
                if (myGen !== slot.renderGen) return;
                slot.renderTask = null;
                slot.renderingKey = '';
                if (err && (err.name === 'RenderingCancelledException' || String(err.message || '').includes('cancel'))) {
                    if (slot.renderState === 'rendering') {
                        slot.renderState = slot.renderedKey ? 'rendered' : 'idle';
                    }
                    return;
                }
                if (sessionId === state.sessionId && slot.inWindow) {
                    showPageError(slot, `Page ${slot.pageNum} could not be rendered cleanly.`, err);
                }
            }
        })();

        slot.activeRenderPromise = workPromise;
        try {
            await workPromise;
        } finally {
            if (slot.activeRenderPromise === workPromise) {
                slot.activeRenderPromise = null;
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
            if (slot.renderState === 'rendering' && slot.renderingKey === metrics.key) continue;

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
        } else {
            // While jump-locked to an explicit target page, ensure the target page and its +/- 1 neighbours stay in the active window
            win.renderStart = Math.min(win.renderStart, Math.max(1, state.currentPage - 1));
            win.renderEnd = Math.max(win.renderEnd, Math.min(state.pageCount, state.currentPage + 1));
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
            const alreadyRenderingTarget = slot.renderState === 'rendering' && slot.renderingKey === m.key;
            if (slot.renderedKey !== m.key && !alreadyRenderingTarget && slot.renderState !== 'error') {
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

    function extractPageBoxInfo(pdfPage) {
        const rawVp = pdfPage.getViewport({ scale: 1, rotation: 0 });
        const vb = Array.isArray(rawVp.viewBox) && rawVp.viewBox.length === 4
            ? rawVp.viewBox
            : (Array.isArray(pdfPage.view) && pdfPage.view.length === 4 ? pdfPage.view : [0, 0, rawVp.width || 612, rawVp.height || 792]);
        const vx0 = Number(vb[0]) || 0;
        const vy0 = Number(vb[1]) || 0;
        const vw = Math.max(1, (Number(vb[2]) || (vx0 + 612)) - vx0);
        const vh = Math.max(1, (Number(vb[3]) || (vy0 + 792)) - vy0);
        const cropBox = { x: vx0, y: vy0, width: vw, height: vh };
        const mediaBox = {
            x: 0,
            y: 0,
            width: Math.max(vw + Math.max(0, vx0), rawVp.width || vw),
            height: Math.max(vh + Math.max(0, vy0), rawVp.height || vh)
        };
        return {
            mediaBox,
            cropBox,
            intrinsicRotation: normalizeRotation(pdfPage.rotate || 0)
        };
    }

    function clientToPdfPoint(pageNum, clientX, clientY) {
        const slot = state.pageSlots[pageNum];
        if (!slot || !slot.sheetEl) return null;
        const rect = slot.sheetEl.getBoundingClientRect();
        const localX = clientX - rect.left;
        const localY = clientY - rect.top;
        const engine = global.PdfEditorEngine;
        const pageModel = state.docModel ? state.docModel.getPage(pageNum) : null;
        const m = slot.lastMetrics || computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth || getAvailableWidth());
        if (engine && pageModel) {
            const pt = engine.CoordinateTransform.cssToPdfPoint(pageModel, localX, localY, m.cssScale, m.effectiveRotation);
            return { x: pt.x, y: pt.y, localX, localY };
        }
        if (slot.cssViewport && typeof slot.cssViewport.convertToPdfPoint === 'function') {
            const pt = slot.cssViewport.convertToPdfPoint(localX, localY);
            return { x: pt[0], y: pt[1], localX, localY };
        }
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
        const engine = global.PdfEditorEngine;
        const pageModel = state.docModel ? state.docModel.getPage(pageNum) : null;
        const m = slot.lastMetrics || computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth || getAvailableWidth());
        if (engine && pageModel) {
            const pt = engine.CoordinateTransform.pdfToCssPoint(pageModel, pdfX, pdfY, m.cssScale, m.effectiveRotation);
            return { clientX: rect.left + pt.x, clientY: rect.top + pt.y, localX: pt.x, localY: pt.y };
        }
        if (slot.cssViewport && typeof slot.cssViewport.convertToViewportPoint === 'function') {
            const pt = slot.cssViewport.convertToViewportPoint(pdfX, pdfY);
            return { clientX: rect.left + pt[0], clientY: rect.top + pt[1], localX: pt[0], localY: pt[1] };
        }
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

    function buildPageSlots(pageCount, seedMetrics, exactBoxesByPage) {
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

            const blankBadgeEl = document.createElement('div');
            blankBadgeEl.className = 'pe-page-blank-badge';
            blankBadgeEl.setAttribute('aria-label', 'Intentionally blank page');
            blankBadgeEl.textContent = 'Intentionally blank page';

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
            sheetEl.appendChild(blankBadgeEl);
            sheetEl.appendChild(skeletonEl);
            sheetEl.appendChild(overlayEl);
            sheetEl.appendChild(errorEl);
            slotEl.appendChild(sheetEl);
            slotEl.appendChild(captionEl);
            frag.appendChild(slotEl);

            const exactBox = exactBoxesByPage && exactBoxesByPage[p] ? exactBoxesByPage[p] : null;
            const slot = {
                pageNum: p,
                rawWidth: exactBox ? exactBox.cropBox.width : seedMetrics.rawWidth,
                rawHeight: exactBox ? exactBox.cropBox.height : seedMetrics.rawHeight,
                intrinsicRotation: exactBox ? exactBox.intrinsicRotation : seedMetrics.intrinsicRotation,
                cropBox: exactBox ? exactBox.cropBox : seedMetrics.cropBox,
                mediaBox: exactBox ? exactBox.mediaBox : seedMetrics.mediaBox,
                hasExactMetrics: Boolean(exactBox) || p === 1,
                userRotation: 0,
                inWindow: false,
                renderState: 'idle',
                renderedKey: '',
                renderingKey: '',
                renderGen: 0,
                renderTask: null,
                pdfPage: null,
                cssViewport: null,
                lastMetrics: null,
                blankChecked: false,
                isBlankPage: false,
                slotEl,
                sheetEl,
                canvasEl,
                blankBadgeEl,
                overlayEl,
                errorMsgEl,
                captionEl
            };

            retryBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                slot.renderState = 'idle';
                slot.renderedKey = '';
                slot.renderingKey = '';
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
        if (state.docModel) {
            state.docModel.setPageUserRotation(slot.pageNum, slot.userRotation);
        }
        updateSlotDomSize(slot, computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth || getAvailableWidth()));

        emitViewerEvent('rotation-changed', {
            pageNum: slot.pageNum,
            userRotation: slot.userRotation,
            effectiveRotation: normalizeRotation((slot.intrinsicRotation || 0) + slot.userRotation)
        });
        haptic('click');
        scheduleVirtualUpdate();
    }

    function setActiveTool(toolId) {
        const nextTool = toolId === 'text' ? 'text' : 'hand';
        const nextMode = nextTool === 'text' ? 'edit' : 'hand';
        const toolChanged = nextTool !== state.activeTool;
        const modeChanged = nextMode !== state.interactionMode;
        state.activeTool = nextTool;
        state.interactionMode = nextMode;
        syncActivePageHighlight();
        syncToolbarUi();
        if (toolChanged || modeChanged) {
            haptic('click');
            emitViewerEvent('tool-changed', { tool: nextTool, mode: nextMode, activePage: state.currentPage });
            if (modeChanged) {
                emitViewerEvent('mode-changed', { mode: nextMode, activePage: state.currentPage });
            }
        }
    }

    function setInteractionMode(mode) {
        const next = mode === 'edit' ? 'edit' : 'hand';
        if (next === state.interactionMode) return;
        state.interactionMode = next;
        state.activeTool = next === 'edit' ? 'text' : 'hand';
        syncActivePageHighlight();
        syncToolbarUi();
        haptic('click');
        emitViewerEvent('mode-changed', { mode: next, activePage: state.currentPage });
        emitViewerEvent('tool-changed', { tool: state.activeTool, mode: next, activePage: state.currentPage });
    }

    function recordHistory(label, selectedId) {
        if (!state.history || !state.docModel) return;
        state.history.record(label || 'Edit', {
            selectedId: selectedId || null,
            annotationsByPage: state.docModel.snapshotAnnotations()
        });
        syncToolbarUi();
    }

    function canUndo() {
        return Boolean(state.history && state.history.canUndo());
    }

    function canRedo() {
        return Boolean(state.history && state.history.canRedo());
    }

    function undo() {
        if (!state.history || !state.docModel || !state.history.canUndo()) return false;
        const textMod = state.registeredModules.text;
        if (textMod && typeof textMod.commitInlineEdit === 'function' && textMod.getEditingId && textMod.getEditingId()) {
            textMod.commitInlineEdit({ keepEmpty: false });
        }
        const snap = state.history.undo();
        if (!snap) return false;
        state.docModel.restoreAnnotations(snap.annotationsByPage);
        syncToolbarUi();
        emitViewerEvent('history-restored', { action: 'undo', selectedId: snap.selectedId || null });
        haptic('click');
        return true;
    }

    function redo() {
        if (!state.history || !state.docModel || !state.history.canRedo()) return false;
        const snap = state.history.redo();
        if (!snap) return false;
        state.docModel.restoreAnnotations(snap.annotationsByPage);
        syncToolbarUi();
        emitViewerEvent('history-restored', { action: 'redo', selectedId: snap.selectedId || null });
        haptic('click');
        return true;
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
            const page1Box = extractPageBoxInfo(page1);
            const seedMetrics = {
                rawWidth: page1Box.cropBox.width,
                rawHeight: page1Box.cropBox.height,
                intrinsicRotation: page1Box.intrinsicRotation,
                cropBox: page1Box.cropBox,
                mediaBox: page1Box.mediaBox
            };

            const exactBoxesByPage = { 1: page1Box };
            if (pageCount <= 25) {
                for (let p = 2; p <= pageCount; p++) {
                    const pg = await pdfDoc.getPage(p);
                    if (mySession !== state.sessionId) {
                        try { pg.cleanup(); } catch (_) {}
                        try { page1.cleanup(); } catch (_) {}
                        try { pdfDoc.destroy(); } catch (_) {}
                        return;
                    }
                    exactBoxesByPage[p] = extractPageBoxInfo(pg);
                    try { pg.cleanup(); } catch (_) {}
                }
            }

            state.file = file;
            state.fileName = file.name || 'Document.pdf';
            state.fileSize = file.size || buf.byteLength;
            state.pdfBytes = rawBytes;
            state.pdfDoc = pdfDoc;
            state.pageCount = pageCount;
            state.currentPage = 1;
            state.zoomPercent = DEFAULT_ZOOM;
            state.interactionMode = 'hand';
            state.activeTool = 'hand';
            state.defaultPageMetrics = seedMetrics;
            state.isLoaded = true;

            if (global.PdfEditorEngine) {
                state.docModel = global.PdfEditorEngine.createDocumentModel({
                    sourceRef: `pdf_${state.sessionId}`,
                    fileName: state.fileName,
                    fileSize: state.fileSize,
                    pageCount,
                    seedMediaBox: page1Box.mediaBox,
                    seedCropBox: page1Box.cropBox,
                    seedRotation: page1Box.intrinsicRotation
                });
                for (let p = 2; p <= pageCount; p++) {
                    if (exactBoxesByPage[p]) {
                        state.docModel.updatePageMetrics(p, {
                            mediaBox: exactBoxesByPage[p].mediaBox,
                            cropBox: exactBoxesByPage[p].cropBox,
                            intrinsicRotation: exactBoxesByPage[p].intrinsicRotation
                        });
                    }
                }
                state.history = global.PdfEditorEngine.createHistoryManager(60);
                state.history.reset({
                    label: 'Open PDF',
                    selectedId: null,
                    annotationsByPage: state.docModel.snapshotAnnotations()
                });
            }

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

            buildPageSlots(pageCount, seedMetrics, exactBoxesByPage);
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
            state.docModel = null;
            state.history = null;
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
        state.docModel = null;
        state.history = null;
        state.pageCount = 0;
        state.currentPage = 1;
        state.zoomPercent = DEFAULT_ZOOM;
        state.interactionMode = 'hand';
        state.activeTool = 'hand';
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
        const exportMod = state.registeredModules.export;
        if (exportMod && typeof exportMod.isOpen === 'function' && exportMod.isOpen()) {
            exportMod.closeExport();
            return true;
        }
        const textMod = state.registeredModules.text;
        if (textMod && textMod.getSelectedId && textMod.getSelectedId()) {
            if (textMod.commitInlineEdit) textMod.commitInlineEdit();
            if (textMod.selectAnnotation) textMod.selectAnnotation(null);
            return true;
        }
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
        if (handBtn) handBtn.addEventListener('click', () => setActiveTool('hand'));
        if (editBtn) editBtn.addEventListener('click', () => setActiveTool('text'));

        const toolHandBtn = document.getElementById('pe-tool-hand-btn');
        const toolTextBtn = document.getElementById('pe-tool-text-btn');
        const undoBtn = document.getElementById('pe-undo-btn');
        const redoBtn = document.getElementById('pe-redo-btn');
        if (toolHandBtn) toolHandBtn.addEventListener('click', () => setActiveTool('hand'));
        if (toolTextBtn) toolTextBtn.addEventListener('click', () => setActiveTool('text'));
        if (undoBtn) undoBtn.addEventListener('click', undo);
        if (redoBtn) redoBtn.addEventListener('click', redo);

        // Keyboard shortcuts for Undo / Redo on desktop/external keyboards
        global.addEventListener('keydown', (e) => {
            const panel = document.getElementById('pdfeditor');
            if (!panel || !panel.classList.contains('active') || !state.isLoaded) return;
            const activeTag = document.activeElement && document.activeElement.tagName;
            if (activeTag === 'TEXTAREA' || activeTag === 'INPUT') return;
            if ((e.ctrlKey || e.metaKey) && !e.altKey) {
                const key = String(e.key || '').toLowerCase();
                if (key === 'z' && e.shiftKey) {
                    e.preventDefault();
                    redo();
                } else if (key === 'z') {
                    e.preventDefault();
                    undo();
                } else if (key === 'y') {
                    e.preventDefault();
                    redo();
                }
            }
        });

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
        if (global.PdfEditorTextTool && typeof global.PdfEditorTextTool.attach === 'function') {
            global.PdfEditorTextTool.attach(global.PdfEditorStudio);
        }
        if (global.PdfEditorExport && typeof global.PdfEditorExport.attach === 'function') {
            global.PdfEditorExport.attach(global.PdfEditorStudio);
        }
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

    function getToolModule(id) {
        return state.registeredModules[id] || null;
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

    async function renderPageNow(pageNum) {
        if (!state.isLoaded || !state.pdfDoc) return null;
        const slot = state.pageSlots[pageNum];
        if (!slot) return null;
        slot.inWindow = true;
        await renderSlot(slot, state.sessionId);
        return getPageSlotInfo(pageNum);
    }

    function getPageSlotInfo(pageNum) {
        const slot = state.pageSlots[pageNum];
        if (!slot) return null;
        const m = slot.lastMetrics || computeSlotMetrics(slot, state.zoomPercent, state.lastAvailableWidth || getAvailableWidth());
        return {
            pageNum: slot.pageNum,
            rawWidth: slot.rawWidth,
            rawHeight: slot.rawHeight,
            intrinsicRotation: slot.intrinsicRotation,
            userRotation: slot.userRotation,
            effectiveRotation: m.effectiveRotation,
            cropBox: slot.cropBox || null,
            mediaBox: slot.mediaBox || null,
            hasExactMetrics: Boolean(slot.hasExactMetrics),
            inWindow: Boolean(slot.inWindow),
            renderState: slot.renderState,
            renderedKey: slot.renderedKey,
            lastRenderError: slot.lastRenderError !== undefined
                ? String((slot.lastRenderError && (slot.lastRenderError.stack || slot.lastRenderError.message)) || slot.lastRenderError)
                : null,
            isBlankPage: Boolean(slot.isBlankPage),
            hasError: Boolean(slot.sheetEl && slot.sheetEl.classList.contains('pe-has-error')),
            canvasWidth: slot.canvasEl ? slot.canvasEl.width : 0,
            canvasHeight: slot.canvasEl ? slot.canvasEl.height : 0,
            cssWidth: m.cssWidth,
            cssHeight: m.cssHeight
        };
    }

    global.handlePdfEditorUpload = handlePdfEditorUpload;
    global.PdfEditorStudio = {
        init,
        loadFile,
        closeDocument,
        handleBack,
        goToPage,
        setCurrentPage,
        setZoom,
        rotateCurrentPage,
        setInteractionMode,
        setActiveTool,
        recordHistory,
        undo,
        redo,
        canUndo,
        canRedo,
        getDocumentModel: () => state.docModel,
        getSourceBytes: () => state.pdfBytes,
        getHistoryCounts: () => state.history ? state.history.getCounts() : { undoCount: 0, redoCount: 0, maxSteps: 60 },
        getPageOverlay,
        getPageViewport,
        getPageSlotInfo,
        renderPageNow,
        clientToPdfPoint,
        pdfToClientPoint,
        onViewerEvent,
        registerToolModule,
        getToolModule,
        getRenderedPages,
        getState: () => ({
            fileName: state.fileName,
            fileSize: state.fileSize,
            pageCount: state.pageCount,
            currentPage: state.currentPage,
            zoomPercent: state.zoomPercent,
            interactionMode: state.interactionMode,
            activeTool: state.activeTool,
            isLoaded: state.isLoaded,
            canUndo: canUndo(),
            canRedo: canRedo(),
            annotationCount: state.docModel ? state.docModel.getTotalAnnotationCount() : 0,
            renderedPages: getRenderedPages()
        }),
        _internals: {
            computeSlotMetrics,
            computeVisibleWindow,
            normalizeRotation,
            detectIfPdfPageIsBlank,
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
