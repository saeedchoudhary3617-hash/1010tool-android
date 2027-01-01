/**
 * 1010Tool — PDF Editor Text Tool & Overlay Interaction Module (Phase 3)
 * Inline Multiline Editor, Drag-to-Move, 44px Resize Handles, Contextual Floating Bar,
 * and Sticky Bottom Property Dock (Helvetica / Times / Courier + Noto Sans Devanagari).
 * 100% On-Device · Zero External CDNs.
 */
(function (global) {
    'use strict';

    const CSS_FONT_STACKS = {
        Helvetica: 'Helvetica, Arial, "Noto Sans Devanagari", sans-serif',
        TimesRoman: '"Times New Roman", Times, Georgia, "Noto Sans Devanagari", serif',
        Courier: '"Courier New", Courier, "JetBrains Mono", "Noto Sans Devanagari", monospace'
    };

    const PRESET_COLORS = ['#171614', '#B91C1C', '#1D4ED8', '#15803D'];

    const INITIAL_DEFAULT_STYLE = Object.freeze({
        fontFamily: 'Helvetica',
        fontSize: 16,
        color: '#171614',
        bold: false,
        italic: false,
        align: 'left'
    });

    const textState = {
        initialized: false,
        studio: null,
        selectedId: null,
        editingId: null,
        isNewDraft: false,
        editStartText: '',
        defaultStyle: Object.assign({}, INITIAL_DEFAULT_STYLE),
        drag: null,
        lastTapTime: 0,
        lastTapId: null,
        keyboardOpen: false,
        keyboardOffsetPx: 0,
        savedScrollState: null
    };

    function getEngine() {
        return global.PdfEditorEngine || null;
    }

    function haptic(type) {
        if (typeof global.triggerHaptic === 'function') {
            global.triggerHaptic(type);
        }
    }

    function getDocModel() {
        return textState.studio ? textState.studio.getDocumentModel() : null;
    }

    function getViewerScrollEl() {
        return document.getElementById('pe-viewer-scroll');
    }

    function getSelectedRecord() {
        const doc = getDocModel();
        if (!doc || !textState.selectedId) return null;
        return doc.findAnnotation(textState.selectedId);
    }

    function getActiveStyle() {
        const rec = getSelectedRecord();
        return rec ? rec.annotation.style : textState.defaultStyle;
    }

    function computeKeyboardOverlapPx() {
        const vv = global.visualViewport;
        if (!vv) return 0;
        const layoutH = global.innerHeight || (document.documentElement ? document.documentElement.clientHeight : 0) || 0;
        return Math.max(0, Math.round(layoutH - (vv.height + (vv.offsetTop || 0))));
    }

    function syncWorkspacePaddingForDock() {
        const scrollEl = getViewerScrollEl();
        const dock = document.getElementById('pe-text-dock');
        if (!scrollEl || !dock) return;

        const isVisible = dock.classList.contains('visible');
        if (!isVisible) {
            dock.classList.remove('pe-dock-keyboard-active');
            dock.style.removeProperty('--pe-kb-offset');
            scrollEl.style.paddingBottom = '';
            return;
        }

        if (textState.keyboardOpen && textState.editingId) {
            const kbOverlap = computeKeyboardOverlapPx();
            textState.keyboardOffsetPx = kbOverlap;
            dock.classList.add('pe-dock-keyboard-active');
            dock.style.setProperty('--pe-kb-offset', `${kbOverlap}px`);
            const dockH = dock.offsetHeight || 96;
            scrollEl.style.paddingBottom = `${dockH + kbOverlap + 28}px`;
        } else {
            dock.classList.remove('pe-dock-keyboard-active');
            dock.style.removeProperty('--pe-kb-offset');
            // In normal non-keyboard state, dock sits in flex column below scrollEl, so no permanent overlay occurs
            scrollEl.style.paddingBottom = '20px';
        }
    }

    function scrollActiveAnnotationIntoView(pageNum, annId) {
        const scrollEl = getViewerScrollEl();
        const dock = document.getElementById('pe-text-dock');
        const doc = getDocModel();
        const engine = getEngine();
        if (!scrollEl || !doc || !engine || !textState.studio) return;

        const pageModel = doc.getPage(pageNum);
        const vp = textState.studio.getPageViewport(pageNum);
        const rec = doc.findAnnotation(annId);
        if (!pageModel || !vp || !rec) return;

        const box = engine.CoordinateTransform.annotationToCssBox(pageModel, rec.annotation, vp.scale, vp.rotation);
        const overlay = textState.studio.getPageOverlay(pageNum);
        const slotEl = overlay && overlay.closest ? overlay.closest('.pe-page-slot') : null;
        const slotTop = slotEl ? (slotEl.offsetTop || 0) : 0;

        const dockH = (dock && dock.offsetHeight) ? dock.offsetHeight : 96;
        const viewH = scrollEl.clientHeight || 420;
        const unobstructedH = Math.max(120, viewH - (textState.keyboardOpen ? (dockH + textState.keyboardOffsetPx) : 0));

        const annTopInScroll = slotTop + box.top;
        const annBottomInScroll = annTopInScroll + box.height;
        const curTop = scrollEl.scrollTop;
        const visibleTop = curTop + 16;
        const visibleBottom = curTop + unobstructedH - 20;

        if (annTopInScroll < visibleTop || annBottomInScroll > visibleBottom) {
            const targetTop = Math.max(0, Math.round(annTopInScroll - Math.max(36, (unobstructedH - box.height) * 0.32)));
            scrollEl.scrollTop = targetTop;
        }
    }

    function enterKeyboardWorkspace(pageNum, annId) {
        const scrollEl = getViewerScrollEl();
        if (!textState.savedScrollState && scrollEl) {
            textState.savedScrollState = {
                scrollTop: scrollEl.scrollTop,
                scrollLeft: scrollEl.scrollLeft,
                windowScrollY: global.scrollY || 0
            };
        }
        textState.keyboardOpen = true;
        syncWorkspacePaddingForDock();
        scrollActiveAnnotationIntoView(pageNum, annId);
    }

    function exitKeyboardWorkspace(restoreScroll) {
        const wasOpen = textState.keyboardOpen || Boolean(textState.savedScrollState);
        textState.keyboardOpen = false;
        textState.keyboardOffsetPx = 0;
        const saved = textState.savedScrollState;
        textState.savedScrollState = null;

        syncWorkspacePaddingForDock();

        if (restoreScroll !== false && wasOpen && saved) {
            const scrollEl = getViewerScrollEl();
            if (scrollEl) {
                scrollEl.scrollTop = saved.scrollTop;
                scrollEl.scrollLeft = saved.scrollLeft;
            }
            if (typeof global.scrollTo === 'function' && typeof saved.windowScrollY === 'number') {
                try { global.scrollTo(0, saved.windowScrollY); } catch (_) {}
            }
        }
    }

    function syncDockUi() {
        const dock = document.getElementById('pe-text-dock');
        if (!dock || !textState.studio) return;

        const st = textState.studio.getState();
        const showDock = Boolean(st.isLoaded && (st.activeTool === 'text' || textState.selectedId));
        dock.classList.toggle('visible', showDock);

        const dockDoneBtn = document.getElementById('pe-dock-done-btn');
        if (dockDoneBtn) {
            dockDoneBtn.style.display = textState.editingId ? 'inline-flex' : 'none';
        }

        syncWorkspacePaddingForDock();
        if (!showDock) return;

        const style = getActiveStyle();

        const fontSelect = document.getElementById('pe-font-family');
        if (fontSelect) fontSelect.value = style.fontFamily;

        const sizeVal = document.getElementById('pe-font-size-val');
        const sizeRange = document.getElementById('pe-font-size-range');
        if (sizeVal) sizeVal.textContent = `${style.fontSize} pt`;
        if (sizeRange) sizeRange.value = String(style.fontSize);

        const boldBtn = document.getElementById('pe-style-bold-btn');
        const italicBtn = document.getElementById('pe-style-italic-btn');
        if (boldBtn) {
            boldBtn.classList.toggle('active', Boolean(style.bold));
            boldBtn.setAttribute('aria-pressed', String(Boolean(style.bold)));
        }
        if (italicBtn) {
            italicBtn.classList.toggle('active', Boolean(style.italic));
            italicBtn.setAttribute('aria-pressed', String(Boolean(style.italic)));
        }

        ['left', 'center', 'right'].forEach((al) => {
            const btn = document.getElementById(`pe-align-${al}-btn`);
            if (btn) {
                const isOn = style.align === al;
                btn.classList.toggle('active', isOn);
                btn.setAttribute('aria-pressed', String(isOn));
            }
        });

        const swatches = dock.querySelectorAll('.pe-color-swatch');
        swatches.forEach((btn) => {
            const c = String(btn.dataset.color || '').toUpperCase();
            const isMatch = c === String(style.color || '').toUpperCase();
            btn.classList.toggle('active', isMatch);
            btn.setAttribute('aria-pressed', String(isMatch));
        });

        const customPicker = document.getElementById('pe-color-custom');
        if (customPicker && customPicker.value.toUpperCase() !== style.color.toUpperCase()) {
            customPicker.value = style.color;
        }
        const customWrap = document.getElementById('pe-color-custom-wrap');
        if (customWrap) {
            const isCustom = !PRESET_COLORS.includes(style.color.toUpperCase());
            customWrap.classList.toggle('active', isCustom);
        }
    }

    function applyTextStyleCss(el, style, scale) {
        const fontPx = Math.max(6, (Number(style.fontSize) || 16) * Math.max(0.05, scale));
        el.style.fontFamily = CSS_FONT_STACKS[style.fontFamily] || CSS_FONT_STACKS.Helvetica;
        el.style.fontSize = `${fontPx.toFixed(2)}px`;
        el.style.color = style.color || '#171614';
        el.style.fontWeight = style.bold ? '700' : '400';
        el.style.fontStyle = style.italic ? 'italic' : 'normal';
        el.style.textAlign = style.align || 'left';
        el.style.lineHeight = '1.25';
    }

    function commitInlineEdit(options) {
        const opts = options || {};
        if (!textState.editingId) {
            if (textState.keyboardOpen || textState.savedScrollState) {
                exitKeyboardWorkspace(opts.restoreScroll !== false);
            }
            return;
        }

        const editingId = textState.editingId;
        const wasNewDraft = textState.isNewDraft;
        const startText = textState.editStartText;
        textState.editingId = null;
        textState.isNewDraft = false;
        textState.editStartText = '';

        exitKeyboardWorkspace(opts.restoreScroll !== false);

        const doc = getDocModel();
        if (!doc) return;
        const rec = doc.findAnnotation(editingId);
        if (!rec) return;

        const trimmed = String(rec.annotation.text || '').trim();
        if (wasNewDraft && trimmed.length === 0 && !opts.keepEmpty) {
            doc.deleteAnnotation(editingId);
            if (textState.selectedId === editingId) {
                textState.selectedId = null;
            }
            renderPageAnnotations(rec.pageNum);
            syncDockUi();
            return;
        }

        if (wasNewDraft) {
            textState.studio.recordHistory('Add text', textState.selectedId);
        } else if (rec.annotation.text !== startText) {
            textState.studio.recordHistory('Edit text', textState.selectedId);
        }

        renderPageAnnotations(rec.pageNum);
        syncDockUi();
    }

    function selectAnnotation(annId, options) {
        const opts = options || {};
        if (textState.editingId && textState.editingId !== annId) {
            commitInlineEdit();
        }
        const prevRec = getSelectedRecord();
        textState.selectedId = annId || null;
        const nextRec = getSelectedRecord();

        if (nextRec) {
            textState.defaultStyle = Object.assign({}, nextRec.annotation.style);
            if (textState.studio && textState.studio.getState().currentPage !== nextRec.pageNum) {
                textState.studio.setCurrentPage(nextRec.pageNum);
            }
        }
        if (prevRec) renderPageAnnotations(prevRec.pageNum);
        if (nextRec && (!prevRec || prevRec.pageNum !== nextRec.pageNum)) {
            renderPageAnnotations(nextRec.pageNum);
        }
        if (!opts.skipDockSync) syncDockUi();
    }

    function startInlineEditing(annId, isNewDraft) {
        const doc = getDocModel();
        if (!doc) return;
        const rec = doc.findAnnotation(annId);
        if (!rec) return;

        if (textState.editingId && textState.editingId !== annId) {
            commitInlineEdit({ restoreScroll: false });
        }

        textState.selectedId = annId;
        textState.editingId = annId;
        textState.isNewDraft = Boolean(isNewDraft);
        textState.editStartText = rec.annotation.text || '';
        textState.defaultStyle = Object.assign({}, rec.annotation.style);

        enterKeyboardWorkspace(rec.pageNum, annId);
        renderPageAnnotations(rec.pageNum);
        syncDockUi();

        const overlay = textState.studio.getPageOverlay(rec.pageNum);
        if (!overlay) return;
        const textarea = overlay.querySelector(`textarea[data-ann-id="${annId}"]`);
        if (textarea) {
            try {
                textarea.focus({ preventScroll: true });
                textarea.setSelectionRange(textarea.value.length, textarea.value.length);
            } catch (_) {
                try { textarea.focus(); } catch (__) {}
            }
        }
    }

    function createTextAtViewportClick(pageNum, localX, localY) {
        const engine = getEngine();
        const doc = getDocModel();
        if (!engine || !doc || !textState.studio) return null;

        const pageModel = doc.getPage(pageNum);
        const vp = textState.studio.getPageViewport(pageNum);
        if (!pageModel || !vp) return null;

        if (textState.editingId) {
            commitInlineEdit();
        }

        const scale = Math.max(0.05, vp.scale || 1);
        const disp = engine.CoordinateTransform.getDisplaySizePt(pageModel, vp.rotation);
        const fontSize = textState.defaultStyle.fontSize || 16;
        const defaultW = Math.min(200, Math.max(80, disp.width - 24));
        const defaultH = Math.max(Math.round(fontSize * 1.65), 32);

        const tapLeftPt = localX / scale;
        const tapTopPt = Math.max(0, (localY / scale) - fontSize * 0.55);

        const coords = engine.CoordinateTransform.viewportRectToAnnotationCoords(
            pageModel,
            tapLeftPt,
            tapTopPt,
            defaultW,
            defaultH,
            vp.rotation
        );

        const ann = doc.addAnnotation(pageNum, {
            type: 'text',
            x: coords.x,
            y: coords.y,
            width: coords.width,
            height: coords.height,
            rotation: coords.rotation,
            text: '',
            style: Object.assign({}, textState.defaultStyle)
        });

        if (ann) {
            haptic('click');
            startInlineEditing(ann.id, true);
        }
        return ann;
    }

    function updateSelectedStyle(patch, historyLabel) {
        const engine = getEngine();
        if (!engine) return;
        textState.defaultStyle = engine.sanitizeTextStyle(Object.assign({}, textState.defaultStyle, patch));

        const rec = getSelectedRecord();
        if (rec) {
            const doc = getDocModel();
            const ann = doc.updateAnnotation(rec.annotation.id, { style: patch });
            // Ensure minimum height fits larger font sizes cleanly
            if (ann && patch.fontSize !== undefined) {
                const minNeededH = Math.ceil(ann.style.fontSize * 1.45);
                if (ann.height < minNeededH) {
                    doc.updateAnnotation(ann.id, { height: minNeededH });
                }
            }
            if (!textState.isNewDraft || textState.editingId !== rec.annotation.id) {
                textState.studio.recordHistory(historyLabel || 'Update text style', rec.annotation.id);
            }
            renderPageAnnotations(rec.pageNum);
        }
        syncDockUi();
    }

    function duplicateSelectedAnnotation() {
        const rec = getSelectedRecord();
        const doc = getDocModel();
        if (!rec || !doc || !textState.studio) return null;

        if (textState.editingId) commitInlineEdit();
        const copy = doc.duplicateAnnotation(rec.annotation.id);
        if (!copy) return null;

        textState.selectedId = copy.id;
        textState.studio.recordHistory('Duplicate annotation', copy.id);
        renderPageAnnotations(rec.pageNum);
        syncDockUi();
        haptic('click');
        return copy;
    }

    function deleteSelectedAnnotation() {
        const rec = getSelectedRecord();
        const doc = getDocModel();
        if (!rec || !doc || !textState.studio) return false;

        if (textState.editingId === rec.annotation.id) {
            textState.editingId = null;
            textState.isNewDraft = false;
        }
        const removed = doc.deleteAnnotation(rec.annotation.id);
        if (!removed) return false;

        textState.selectedId = null;
        textState.studio.recordHistory('Delete annotation', null);
        renderPageAnnotations(removed.pageNum);
        syncDockUi();
        haptic('click');
        return true;
    }

    function startDragOperation(kind, ann, pageNum, e, handleDir) {
        const engine = getEngine();
        const doc = getDocModel();
        if (!engine || !doc || !textState.studio) return;

        const pageModel = doc.getPage(pageNum);
        const vp = textState.studio.getPageViewport(pageNum);
        if (!pageModel || !vp) return;

        e.stopPropagation();
        if (e.cancelable) e.preventDefault();

        const annRot = engine.normalizeRotation(ann.rotation || 0);
        const startVp = engine.CoordinateTransform.pdfToViewportPt(pageModel, ann.x, ann.y, annRot);

        textState.drag = {
            kind, // 'move' | 'resize'
            handleDir: handleDir || 'se',
            annId: ann.id,
            pageNum,
            pointerId: e.pointerId,
            startClientX: e.clientX,
            startClientY: e.clientY,
            startLeftPt: startVp.x,
            startTopPt: startVp.y,
            startWidthPt: ann.width,
            startHeightPt: ann.height,
            annRot,
            viewRot: vp.rotation,
            scale: Math.max(0.05, vp.scale || 1),
            moved: false
        };

        try {
            if (e.currentTarget && typeof e.currentTarget.setPointerCapture === 'function') {
                e.currentTarget.setPointerCapture(e.pointerId);
            }
        } catch (_) {}
    }

    function handlePointerMoveGlobal(e) {
        const drag = textState.drag;
        if (!drag || (drag.pointerId !== undefined && e.pointerId !== drag.pointerId)) return;

        const engine = getEngine();
        const doc = getDocModel();
        if (!engine || !doc) return;
        const pageModel = doc.getPage(drag.pageNum);
        if (!pageModel) return;

        const dxCss = e.clientX - drag.startClientX;
        const dyCss = e.clientY - drag.startClientY;
        if (Math.hypot(dxCss, dyCss) < 2) return;
        drag.moved = true;

        // Convert screen CSS delta into the annotation's own rotated orientation axes
        const relRot = engine.normalizeRotation(drag.viewRot - drag.annRot);
        let dxPt = dxCss / drag.scale;
        let dyPt = dyCss / drag.scale;
        if (relRot === 90) {
            const tx = dyPt;
            dyPt = -dxPt;
            dxPt = tx;
        } else if (relRot === 180) {
            dxPt = -dxPt;
            dyPt = -dyPt;
        } else if (relRot === 270) {
            const tx = -dyPt;
            dyPt = dxPt;
            dxPt = tx;
        }

        const disp = engine.CoordinateTransform.getDisplaySizePt(pageModel, drag.annRot);
        if (drag.kind === 'move') {
            const nextLeft = engine.clamp(drag.startLeftPt + dxPt, 0, Math.max(0, disp.width - drag.startWidthPt));
            const nextTop = engine.clamp(drag.startTopPt + dyPt, 0, Math.max(0, disp.height - drag.startHeightPt));
            const pdfPt = engine.CoordinateTransform.viewportPtToPdf(pageModel, nextLeft, nextTop, drag.annRot);
            doc.updateAnnotation(drag.annId, { x: pdfPt.x, y: pdfPt.y });
        } else if (drag.kind === 'resize') {
            const maxW = Math.max(48, disp.width - drag.startLeftPt);
            const maxH = Math.max(24, disp.height - drag.startTopPt);
            const nextW = engine.clamp(drag.startWidthPt + dxPt, 48, maxW);
            const nextH = drag.handleDir === 'e'
                ? drag.startHeightPt
                : engine.clamp(drag.startHeightPt + dyPt, 24, maxH);
            doc.updateAnnotation(drag.annId, { width: nextW, height: nextH });
        }

        renderPageAnnotations(drag.pageNum);
    }

    function handlePointerUpGlobal(e) {
        const drag = textState.drag;
        if (!drag) return;
        if (drag.pointerId !== undefined && e && e.pointerId !== undefined && e.pointerId !== drag.pointerId) return;

        textState.drag = null;
        if (drag.moved && textState.studio) {
            const label = drag.kind === 'move' ? 'Move text' : 'Resize text';
            textState.studio.recordHistory(label, drag.annId);
            haptic('click');
        }
    }

    function clampFloatingBarPosition(bar, box, pageWidthCss, pageHeightCss, estimatedBarWidth) {
        const barW = Math.max(68, Number(estimatedBarWidth) || 168);
        const safePageW = Math.max(barW + 12, Number(pageWidthCss) || 320);
        const safePageH = Math.max(120, Number(pageHeightCss) || 400);

        // Vertical clamping: prevent top clipping against .pe-page-sheet overflow:hidden
        if (box.top < 54) {
            if ((box.top + box.height + 54) <= safePageH) {
                bar.classList.add('pe-float-below');
            } else {
                bar.classList.add('pe-float-inside-top');
            }
        }

        // Horizontal clamping: ensure bar's left and right edges stay inside [4, safePageW - 4]
        if (!box.relativeRotation) {
            const minSheetLeft = 4;
            const maxSheetLeft = Math.max(minSheetLeft, safePageW - barW - 4);
            const targetSheetLeft = Math.min(maxSheetLeft, Math.max(minSheetLeft, box.left));
            const relLeft = targetSheetLeft - box.left;
            bar.style.left = `${relLeft.toFixed(2)}px`;
        } else {
            bar.style.left = '0px';
        }
    }

    function buildFloatingBar(ann, box, pageWidthCss, pageHeightCss) {
        const bar = document.createElement('div');
        bar.className = 'pe-ann-floating-bar';
        bar.setAttribute('role', 'toolbar');
        bar.setAttribute('aria-label', 'Selected text actions');

        clampFloatingBarPosition(bar, box, pageWidthCss, pageHeightCss, 172);

        const mkBtn = (label, aria, cls, onTap) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'pe-float-btn' + (cls ? ' ' + cls : '');
            b.textContent = label;
            b.setAttribute('aria-label', aria);
            b.addEventListener('pointerdown', (ev) => ev.stopPropagation());
            b.addEventListener('click', (ev) => {
                ev.stopPropagation();
                onTap();
            });
            return b;
        };

        bar.appendChild(mkBtn('Edit', 'Edit text content', '', () => startInlineEditing(ann.id, false)));
        bar.appendChild(mkBtn('Copy', 'Duplicate text annotation', '', () => duplicateSelectedAnnotation()));
        bar.appendChild(mkBtn('Del', 'Delete text annotation', 'pe-float-danger', () => deleteSelectedAnnotation()));
        return bar;
    }

    function renderPageAnnotations(pageNum) {
        const engine = getEngine();
        const doc = getDocModel();
        if (!engine || !doc || !textState.studio) return;

        const overlay = textState.studio.getPageOverlay(pageNum);
        const pageModel = doc.getPage(pageNum);
        const vp = textState.studio.getPageViewport(pageNum);
        if (!overlay || !pageModel || !vp) return;

        overlay.textContent = '';
        const anns = pageModel.annotations || [];
        if (anns.length === 0) return;

        const st = textState.studio.getState();
        const isTextTool = st.activeTool === 'text';

        for (let i = 0; i < anns.length; i++) {
            const ann = anns[i];
            if (ann.type !== 'text') continue;

            const box = engine.CoordinateTransform.annotationToCssBox(pageModel, ann, vp.scale, vp.rotation);
            const isSelected = ann.id === textState.selectedId;
            const isEditing = ann.id === textState.editingId;

            const el = document.createElement('div');
            el.className = 'pe-text-ann'
                + (isSelected ? ' pe-ann-selected' : '')
                + (isEditing ? ' pe-ann-editing' : '');
            el.dataset.annId = ann.id;
            el.dataset.page = String(pageNum);
            el.style.left = `${box.left.toFixed(2)}px`;
            el.style.top = `${box.top.toFixed(2)}px`;
            el.style.width = `${box.width.toFixed(2)}px`;
            el.style.minHeight = `${box.height.toFixed(2)}px`;
            if (box.relativeRotation) {
                el.style.transformOrigin = '0 0';
                el.style.transform = `rotate(${box.relativeRotation}deg)`;
            }

            if (isEditing) {
                const ta = document.createElement('textarea');
                ta.className = 'pe-text-editor-input';
                ta.dataset.annId = ann.id;
                ta.value = ann.text || '';
                ta.placeholder = 'Type text (English / हिंदी)...';
                ta.setAttribute('aria-label', 'Edit PDF text annotation');
                ta.rows = Math.max(1, (ann.text || '').split('\n').length);
                applyTextStyleCss(ta, ann.style, box.scale);

                ta.addEventListener('pointerdown', (ev) => ev.stopPropagation());
                ta.addEventListener('click', (ev) => ev.stopPropagation());
                ta.addEventListener('focus', () => {
                    enterKeyboardWorkspace(pageNum, ann.id);
                    syncDockUi();
                });
                ta.addEventListener('input', () => {
                    doc.updateAnnotation(ann.id, { text: ta.value });
                    // Auto-expand annotation height in PDF points to fit multiline text
                    const neededCssH = Math.max(ta.scrollHeight + 8, box.height);
                    const neededPtH = neededCssH / Math.max(0.05, box.scale);
                    if (neededPtH > ann.height + 1) {
                        doc.updateAnnotation(ann.id, { height: neededPtH });
                        el.style.minHeight = `${Math.round(ann.height * box.scale)}px`;
                    }
                    scrollActiveAnnotationIntoView(pageNum, ann.id);
                });
                ta.addEventListener('blur', (ev) => {
                    // Keep editing open if user tapped a formatting control inside the sticky bottom dock
                    const nextTarget = ev.relatedTarget;
                    const dock = document.getElementById('pe-text-dock');
                    if (nextTarget && dock && dock.contains(nextTarget)) {
                        const isDoneTap = nextTarget.id === 'pe-dock-done-btn';
                        if (!isDoneTap) {
                            return;
                        }
                    }
                    commitInlineEdit();
                });
                el.appendChild(ta);

                // Done button inside editing state for quick mobile confirm (clamped inside page sheet)
                const doneBar = document.createElement('div');
                doneBar.className = 'pe-ann-floating-bar';
                clampFloatingBarPosition(doneBar, box, vp.width, vp.height, 76);
                const doneBtn = document.createElement('button');
                doneBtn.type = 'button';
                doneBtn.className = 'pe-float-btn pe-float-primary';
                doneBtn.textContent = 'Done';
                doneBtn.setAttribute('aria-label', 'Finish editing text');
                doneBtn.addEventListener('pointerdown', (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                });
                doneBtn.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    commitInlineEdit();
                });
                doneBar.appendChild(doneBtn);
                el.appendChild(doneBar);
            } else {
                const body = document.createElement('div');
                body.className = 'pe-text-ann-body';
                applyTextStyleCss(body, ann.style, box.scale);
                body.textContent = ann.text || 'Tap Edit to type';
                if (!ann.text) body.classList.add('pe-text-placeholder');
                el.appendChild(body);

                // Tap to select (and double-tap to edit), or drag when already selected
                el.addEventListener('pointerdown', (ev) => {
                    if (!isTextTool && !isSelected) {
                        // Allow selecting an existing text box even in Hand mode with a clean tap
                        ev.stopPropagation();
                        textState.studio.setActiveTool('text');
                        selectAnnotation(ann.id);
                        return;
                    }
                    ev.stopPropagation();
                    const now = Date.now();
                    if (textState.lastTapId === ann.id && (now - textState.lastTapTime) < 340) {
                        textState.lastTapTime = 0;
                        textState.lastTapId = null;
                        startInlineEditing(ann.id, false);
                        return;
                    }
                    textState.lastTapTime = now;
                    textState.lastTapId = ann.id;

                    if (!isSelected) {
                        selectAnnotation(ann.id);
                    }
                    startDragOperation('move', ann, pageNum, ev);
                });

                if (isSelected) {
                    // Right-edge width resize handle (44px touch target)
                    const handleE = document.createElement('button');
                    handleE.type = 'button';
                    handleE.className = 'pe-resize-handle pe-handle-e';
                    handleE.setAttribute('aria-label', 'Resize text width');
                    handleE.addEventListener('pointerdown', (ev) => startDragOperation('resize', ann, pageNum, ev, 'e'));
                    el.appendChild(handleE);

                    // Bottom-right corner resize handle (44px touch target)
                    const handleSE = document.createElement('button');
                    handleSE.type = 'button';
                    handleSE.className = 'pe-resize-handle pe-handle-se';
                    handleSE.setAttribute('aria-label', 'Resize text box');
                    handleSE.addEventListener('pointerdown', (ev) => startDragOperation('resize', ann, pageNum, ev, 'se'));
                    el.appendChild(handleSE);

                    el.appendChild(buildFloatingBar(ann, box, vp.width, vp.height));
                }
            }

            overlay.appendChild(el);
        }
    }

    function renderAllVisibleOverlays() {
        const doc = getDocModel();
        if (!doc) return;
        for (let p = 1; p <= doc.pageCount; p++) {
            renderPageAnnotations(p);
        }
    }

    function bindDockEvents() {
        const fontSelect = document.getElementById('pe-font-family');
        if (fontSelect) {
            fontSelect.addEventListener('change', () => {
                updateSelectedStyle({ fontFamily: fontSelect.value }, 'Change font');
            });
        }

        const sizeMinus = document.getElementById('pe-font-size-minus');
        const sizePlus = document.getElementById('pe-font-size-plus');
        const sizeRange = document.getElementById('pe-font-size-range');
        if (sizeMinus) {
            sizeMinus.addEventListener('click', () => {
                const cur = getActiveStyle().fontSize;
                updateSelectedStyle({ fontSize: Math.max(8, cur - 2) }, 'Change font size');
                haptic('click');
            });
        }
        if (sizePlus) {
            sizePlus.addEventListener('click', () => {
                const cur = getActiveStyle().fontSize;
                updateSelectedStyle({ fontSize: Math.min(96, cur + 2) }, 'Change font size');
                haptic('click');
            });
        }
        if (sizeRange) {
            sizeRange.addEventListener('input', () => {
                const nextSize = parseInt(sizeRange.value, 10) || 16;
                const valEl = document.getElementById('pe-font-size-val');
                if (valEl) valEl.textContent = `${nextSize} pt`;
                const rec = getSelectedRecord();
                if (rec) {
                    getDocModel().updateAnnotation(rec.annotation.id, { style: { fontSize: nextSize } });
                    renderPageAnnotations(rec.pageNum);
                } else {
                    textState.defaultStyle.fontSize = nextSize;
                }
            });
            sizeRange.addEventListener('change', () => {
                const nextSize = parseInt(sizeRange.value, 10) || 16;
                updateSelectedStyle({ fontSize: nextSize }, 'Change font size');
            });
        }

        const dock = document.getElementById('pe-text-dock');
        if (dock) {
            dock.querySelectorAll('.pe-color-swatch').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const color = btn.dataset.color || '#171614';
                    updateSelectedStyle({ color }, 'Change colour');
                    haptic('click');
                });
            });
        }

        const customPicker = document.getElementById('pe-color-custom');
        if (customPicker) {
            customPicker.addEventListener('input', () => {
                updateSelectedStyle({ color: customPicker.value }, 'Change colour');
            });
        }

        const boldBtn = document.getElementById('pe-style-bold-btn');
        if (boldBtn) {
            boldBtn.addEventListener('click', () => {
                updateSelectedStyle({ bold: !getActiveStyle().bold }, 'Toggle bold');
                haptic('click');
            });
        }
        const italicBtn = document.getElementById('pe-style-italic-btn');
        if (italicBtn) {
            italicBtn.addEventListener('click', () => {
                updateSelectedStyle({ italic: !getActiveStyle().italic }, 'Toggle italic');
                haptic('click');
            });
        }

        ['left', 'center', 'right'].forEach((al) => {
            const btn = document.getElementById(`pe-align-${al}-btn`);
            if (btn) {
                btn.addEventListener('click', () => {
                    updateSelectedStyle({ align: al }, 'Change alignment');
                    haptic('click');
                });
            }
        });

        const dockDoneBtn = document.getElementById('pe-dock-done-btn');
        if (dockDoneBtn) {
            dockDoneBtn.addEventListener('pointerdown', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
            });
            dockDoneBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                commitInlineEdit();
                haptic('click');
            });
        }
    }

    function handleVisualViewportChange() {
        if (!textState.editingId) return;
        const rec = getSelectedRecord();
        syncWorkspacePaddingForDock();
        if (rec) {
            scrollActiveAnnotationIntoView(rec.pageNum, rec.annotation.id);
        }
    }

    function attach(studio) {
        if (textState.initialized || !studio) return;
        textState.initialized = true;
        textState.studio = studio;

        bindDockEvents();
        global.addEventListener('pointermove', handlePointerMoveGlobal);
        global.addEventListener('pointerup', handlePointerUpGlobal);
        global.addEventListener('pointercancel', handlePointerUpGlobal);
        if (global.visualViewport && typeof global.visualViewport.addEventListener === 'function') {
            global.visualViewport.addEventListener('resize', handleVisualViewportChange);
            global.visualViewport.addEventListener('scroll', handleVisualViewportChange);
        }

        studio.onViewerEvent((evt) => {
            if (!evt) return;
            if (evt.type === 'document-loaded' || evt.type === 'document-closed') {
                exitKeyboardWorkspace(false);
                textState.selectedId = null;
                textState.editingId = null;
                textState.isNewDraft = false;
                textState.drag = null;
                textState.defaultStyle = Object.assign({}, INITIAL_DEFAULT_STYLE);
                syncDockUi();
                if (evt.type === 'document-loaded') renderAllVisibleOverlays();
            } else if (evt.type === 'page-rendered') {
                renderPageAnnotations(evt.pageNum);
            } else if (evt.type === 'zoom-changed' || evt.type === 'rotation-changed' || evt.type === 'history-restored') {
                if (evt.type === 'history-restored') {
                    exitKeyboardWorkspace(false);
                    textState.editingId = null;
                    textState.isNewDraft = false;
                    textState.selectedId = evt.selectedId || null;
                }
                renderAllVisibleOverlays();
                syncDockUi();
            } else if (evt.type === 'tool-changed' || evt.type === 'mode-changed') {
                if (evt.tool === 'hand' || evt.mode === 'hand') {
                    if (textState.editingId) commitInlineEdit();
                    if (textState.selectedId) selectAnnotation(null);
                }
                syncDockUi();
            } else if (evt.type === 'edit-pointer-down') {
                const st = studio.getState();
                if (st.activeTool !== 'text') return;
                // Only create a new text box when tapping empty space on the overlay (not an existing annotation)
                const target = evt.originalEvent && evt.originalEvent.target;
                if (target && target.closest && target.closest('.pe-text-ann')) return;

                if (textState.editingId) {
                    commitInlineEdit();
                    return;
                }
                if (textState.selectedId) {
                    selectAnnotation(null);
                    return;
                }
                createTextAtViewportClick(evt.pageNum, evt.localX, evt.localY);
            }
        });

        studio.registerToolModule('text', {
            selectAnnotation,
            startInlineEditing,
            commitInlineEdit,
            createTextAtViewportClick,
            updateSelectedStyle,
            duplicateSelectedAnnotation,
            deleteSelectedAnnotation,
            renderPageAnnotations,
            renderAllVisibleOverlays,
            enterKeyboardWorkspace,
            exitKeyboardWorkspace,
            getSelectedId: () => textState.selectedId,
            getEditingId: () => textState.editingId,
            isKeyboardOpen: () => textState.keyboardOpen,
            getSavedScrollState: () => textState.savedScrollState ? Object.assign({}, textState.savedScrollState) : null,
            getDefaultStyle: () => Object.assign({}, textState.defaultStyle)
        });

        syncDockUi();
    }

    global.PdfEditorTextTool = {
        attach,
        CSS_FONT_STACKS,
        PRESET_COLORS,
        INITIAL_DEFAULT_STYLE
    };
})(typeof window !== 'undefined' ? window : globalThis);
