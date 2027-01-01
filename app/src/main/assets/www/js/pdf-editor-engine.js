/**
 * 1010Tool — PDF Editor Core Engine (Phase 3)
 * Page-based Document Model, Reusable PDF-Point Coordinate Transform,
 * and 60-Step Undo/Redo History Manager.
 * 100% On-Device · Zero External CDNs.
 */
(function (global) {
    'use strict';

    const DEFAULT_FONT_SIZE = 16;
    const MIN_FONT_SIZE = 8;
    const MAX_FONT_SIZE = 96;
    const MAX_HISTORY_STEPS = 60;

    const ALLOWED_FONTS = ['Helvetica', 'TimesRoman', 'Courier'];
    const ALLOWED_ALIGNS = ['left', 'center', 'right'];

    let idCounter = 1;

    function clamp(val, min, max) {
        const n = Number(val);
        if (!Number.isFinite(n)) return min;
        return Math.min(max, Math.max(min, n));
    }

    function normalizeRotation(deg) {
        const n = Number(deg) || 0;
        return ((Math.round(n / 90) * 90) % 360 + 360) % 360;
    }

    function generateAnnotationId() {
        return `ann_${Date.now().toString(36)}_${(idCounter++).toString(36)}`;
    }

    function sanitizeColor(hex) {
        if (typeof hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(hex.trim())) {
            return hex.trim().toUpperCase();
        }
        return '#171614';
    }

    function sanitizeTextStyle(style) {
        const s = style || {};
        const fontFamily = ALLOWED_FONTS.includes(s.fontFamily) ? s.fontFamily : 'Helvetica';
        const fontSize = clamp(Math.round(Number(s.fontSize) || DEFAULT_FONT_SIZE), MIN_FONT_SIZE, MAX_FONT_SIZE);
        const color = sanitizeColor(s.color || '#171614');
        const bold = Boolean(s.bold);
        const italic = Boolean(s.italic);
        const align = ALLOWED_ALIGNS.includes(s.align) ? s.align : 'left';
        return { fontFamily, fontSize, color, bold, italic, align };
    }

    function cloneBox(box, fallback) {
        const b = box || fallback || { x: 0, y: 0, width: 612, height: 792 };
        return {
            x: Number.isFinite(b.x) ? b.x : 0,
            y: Number.isFinite(b.y) ? b.y : 0,
            width: Math.max(1, Number.isFinite(b.width) ? b.width : 612),
            height: Math.max(1, Number.isFinite(b.height) ? b.height : 792)
        };
    }

    const CoordinateTransform = {
        normalizeRotation,

        getPageBox(pageModel) {
            if (!pageModel) return { x: 0, y: 0, width: 612, height: 792 };
            return cloneBox(pageModel.cropBox || pageModel.mediaBox, {
                x: 0,
                y: 0,
                width: pageModel.width || 612,
                height: pageModel.height || 792
            });
        },

        getDisplaySizePt(pageModel, rotationOverride) {
            const box = this.getPageBox(pageModel);
            const rot = normalizeRotation(
                rotationOverride !== undefined ? rotationOverride : (pageModel ? pageModel.rotation : 0)
            );
            if (rot % 180 === 90) {
                return { width: box.height, height: box.width, rotation: rot, box };
            }
            return { width: box.width, height: box.height, rotation: rot, box };
        },

        viewportPtToPdf(pageModel, vx, vy, rotationOverride) {
            const box = this.getPageBox(pageModel);
            const rot = normalizeRotation(
                rotationOverride !== undefined ? rotationOverride : (pageModel ? pageModel.rotation : 0)
            );
            const vx0 = box.x;
            const vy0 = box.y;
            const vx1 = box.x + box.width;
            const vy1 = box.y + box.height;

            if (rot === 90) return { x: vx0 + vy, y: vy0 + vx };
            if (rot === 180) return { x: vx1 - vx, y: vy0 + vy };
            if (rot === 270) return { x: vx1 - vy, y: vy1 - vx };
            return { x: vx0 + vx, y: vy1 - vy };
        },

        pdfToViewportPt(pageModel, pdfX, pdfY, rotationOverride) {
            const box = this.getPageBox(pageModel);
            const rot = normalizeRotation(
                rotationOverride !== undefined ? rotationOverride : (pageModel ? pageModel.rotation : 0)
            );
            const vx0 = box.x;
            const vy0 = box.y;
            const vx1 = box.x + box.width;
            const vy1 = box.y + box.height;

            if (rot === 90) return { x: pdfY - vy0, y: pdfX - vx0 };
            if (rot === 180) return { x: vx1 - pdfX, y: pdfY - vy0 };
            if (rot === 270) return { x: vy1 - pdfY, y: vx1 - pdfX };
            return { x: pdfX - vx0, y: vy1 - pdfY };
        },

        getAxisVectors(annRotation) {
            const rot = normalizeRotation(annRotation);
            if (rot === 90) return { ux: 0, uy: 1, vx: 1, vy: 0, pdfAngle: 90 };
            if (rot === 180) return { ux: -1, uy: 0, vx: 0, vy: 1, pdfAngle: 180 };
            if (rot === 270) return { ux: 0, uy: -1, vx: -1, vy: 0, pdfAngle: 270 };
            return { ux: 1, uy: 0, vx: 0, vy: -1, pdfAngle: 0 };
        },

        cssToPdfPoint(pageModel, localX, localY, cssScale, rotationOverride) {
            const safeScale = Math.max(0.01, Number(cssScale) || 1);
            const vx = (Number(localX) || 0) / safeScale;
            const vy = (Number(localY) || 0) / safeScale;
            return this.viewportPtToPdf(pageModel, vx, vy, rotationOverride);
        },

        pdfToCssPoint(pageModel, pdfX, pdfY, cssScale, rotationOverride) {
            const safeScale = Math.max(0.01, Number(cssScale) || 1);
            const vp = this.pdfToViewportPt(pageModel, pdfX, pdfY, rotationOverride);
            return { x: vp.x * safeScale, y: vp.y * safeScale };
        },

        annotationToCssBox(pageModel, ann, cssScale, viewRotationOverride) {
            const safeScale = Math.max(0.01, Number(cssScale) || 1);
            const viewRot = normalizeRotation(
                viewRotationOverride !== undefined ? viewRotationOverride : (pageModel ? pageModel.rotation : 0)
            );
            const annRot = normalizeRotation(ann.rotation || 0);
            const anchorVp = this.pdfToViewportPt(pageModel, ann.x, ann.y, viewRot);
            const relativeRotation = normalizeRotation(viewRot - annRot);
            return {
                left: anchorVp.x * safeScale,
                top: anchorVp.y * safeScale,
                width: Math.max(12, (Number(ann.width) || 100) * safeScale),
                height: Math.max(12, (Number(ann.height) || 24) * safeScale),
                relativeRotation,
                scale: safeScale
            };
        },

        viewportRectToAnnotationCoords(pageModel, leftPt, topPt, widthPt, heightPt, viewRotationOverride) {
            const disp = this.getDisplaySizePt(pageModel, viewRotationOverride);
            const minW = 36;
            const minH = 20;
            const safeW = clamp(widthPt, minW, Math.max(minW, disp.width));
            const safeH = clamp(heightPt, minH, Math.max(minH, disp.height));
            const clampedLeft = clamp(leftPt, 0, Math.max(0, disp.width - safeW));
            const clampedTop = clamp(topPt, 0, Math.max(0, disp.height - safeH));
            const pdfAnchor = this.viewportPtToPdf(pageModel, clampedLeft, clampedTop, disp.rotation);
            return {
                x: pdfAnchor.x,
                y: pdfAnchor.y,
                width: safeW,
                height: safeH,
                rotation: disp.rotation
            };
        },

        clampAnnotationToPage(pageModel, ann) {
            if (!pageModel || !ann) return ann;
            const annRot = normalizeRotation(ann.rotation || 0);
            const disp = this.getDisplaySizePt(pageModel, annRot);
            const vp = this.pdfToViewportPt(pageModel, ann.x, ann.y, annRot);
            const minW = 36;
            const minH = 20;
            const w = clamp(ann.width, minW, Math.max(minW, disp.width));
            const h = clamp(ann.height, minH, Math.max(minH, disp.height));
            const left = clamp(vp.x, 0, Math.max(0, disp.width - w));
            const top = clamp(vp.y, 0, Math.max(0, disp.height - h));
            const clampedPdf = this.viewportPtToPdf(pageModel, left, top, annRot);
            ann.x = clampedPdf.x;
            ann.y = clampedPdf.y;
            ann.width = w;
            ann.height = h;
            ann.rotation = annRot;
            return ann;
        }
    };

    function createAnnotation(params) {
        const p = params || {};
        return {
            id: p.id || generateAnnotationId(),
            type: p.type || 'text',
            pageNum: Math.max(1, Math.round(Number(p.pageNum) || 1)),
            x: Number.isFinite(Number(p.x)) ? Number(p.x) : 36,
            y: Number.isFinite(Number(p.y)) ? Number(p.y) : 720,
            width: Math.max(36, Number.isFinite(Number(p.width)) ? Number(p.width) : 180),
            height: Math.max(20, Number.isFinite(Number(p.height)) ? Number(p.height) : 32),
            rotation: normalizeRotation(p.rotation || 0),
            text: typeof p.text === 'string' ? p.text : '',
            style: sanitizeTextStyle(p.style)
        };
    }

    function cloneAnnotation(ann) {
        return {
            id: ann.id,
            type: ann.type,
            pageNum: ann.pageNum,
            x: ann.x,
            y: ann.y,
            width: ann.width,
            height: ann.height,
            rotation: normalizeRotation(ann.rotation || 0),
            text: ann.text,
            style: Object.assign({}, ann.style)
        };
    }

    function createDocumentModel(options) {
        const opts = options || {};
        const pageCount = Math.max(0, Math.round(Number(opts.pageCount) || 0));
        const seedBox = cloneBox(opts.seedCropBox || opts.seedMediaBox, { x: 0, y: 0, width: 612, height: 792 });
        const seedRot = normalizeRotation(opts.seedRotation || 0);
        const sourceRef = opts.sourceRef || `doc_${Date.now().toString(36)}`;

        const pages = new Array(pageCount + 1);
        for (let p = 1; p <= pageCount; p++) {
            pages[p] = {
                sourceRef,
                originalIndex: p - 1,
                pageNum: p,
                mediaBox: cloneBox(seedBox),
                cropBox: cloneBox(seedBox),
                width: seedBox.width,
                height: seedBox.height,
                intrinsicRotation: seedRot,
                userRotation: 0,
                rotation: seedRot,
                annotations: []
            };
        }

        return {
            sourceRef,
            fileName: opts.fileName || 'Document.pdf',
            fileSize: opts.fileSize || 0,
            pageCount,
            pages,

            getPage(pageNum) {
                return pages[pageNum] || null;
            },

            updatePageMetrics(pageNum, metrics) {
                const page = pages[pageNum];
                if (!page || !metrics) return;
                if (metrics.mediaBox) {
                    page.mediaBox = cloneBox(metrics.mediaBox, page.mediaBox);
                }
                if (metrics.cropBox) {
                    page.cropBox = cloneBox(metrics.cropBox, page.mediaBox);
                } else if (metrics.mediaBox) {
                    page.cropBox = cloneBox(metrics.mediaBox);
                }
                page.width = page.cropBox.width;
                page.height = page.cropBox.height;
                if (metrics.intrinsicRotation !== undefined) {
                    page.intrinsicRotation = normalizeRotation(metrics.intrinsicRotation);
                }
                if (metrics.userRotation !== undefined) {
                    page.userRotation = normalizeRotation(metrics.userRotation);
                }
                page.rotation = normalizeRotation(page.intrinsicRotation + page.userRotation);
            },

            setPageUserRotation(pageNum, userRot) {
                const page = pages[pageNum];
                if (!page) return;
                page.userRotation = normalizeRotation(userRot);
                page.rotation = normalizeRotation(page.intrinsicRotation + page.userRotation);
            },

            addAnnotation(pageNum, annData) {
                const page = pages[pageNum];
                if (!page) return null;
                const ann = createAnnotation(Object.assign({}, annData, { pageNum }));
                CoordinateTransform.clampAnnotationToPage(page, ann);
                page.annotations.push(ann);
                return ann;
            },

            findAnnotation(annId) {
                if (!annId) return null;
                for (let p = 1; p <= pageCount; p++) {
                    const page = pages[p];
                    if (!page) continue;
                    const idx = page.annotations.findIndex((a) => a.id === annId);
                    if (idx !== -1) {
                        return { page, pageNum: p, index: idx, annotation: page.annotations[idx] };
                    }
                }
                return null;
            },

            updateAnnotation(annId, patch) {
                const found = this.findAnnotation(annId);
                if (!found || !patch) return null;
                const ann = found.annotation;
                if (patch.x !== undefined && Number.isFinite(Number(patch.x))) ann.x = Number(patch.x);
                if (patch.y !== undefined && Number.isFinite(Number(patch.y))) ann.y = Number(patch.y);
                if (patch.width !== undefined && Number.isFinite(Number(patch.width))) ann.width = Math.max(36, Number(patch.width));
                if (patch.height !== undefined && Number.isFinite(Number(patch.height))) ann.height = Math.max(20, Number(patch.height));
                if (patch.rotation !== undefined) ann.rotation = normalizeRotation(patch.rotation);
                if (patch.text !== undefined) ann.text = String(patch.text);
                if (patch.style) {
                    ann.style = sanitizeTextStyle(Object.assign({}, ann.style, patch.style));
                }
                CoordinateTransform.clampAnnotationToPage(found.page, ann);
                return ann;
            },

            duplicateAnnotation(annId) {
                const found = this.findAnnotation(annId);
                if (!found) return null;
                const src = found.annotation;
                const page = found.page;
                const annRot = normalizeRotation(src.rotation || 0);
                const vp = CoordinateTransform.pdfToViewportPt(page, src.x, src.y, annRot);
                const shiftedCoords = CoordinateTransform.viewportRectToAnnotationCoords(
                    page,
                    vp.x + 16,
                    vp.y + 16,
                    src.width,
                    src.height,
                    annRot
                );
                const copy = createAnnotation({
                    type: src.type,
                    pageNum: found.pageNum,
                    x: shiftedCoords.x,
                    y: shiftedCoords.y,
                    width: shiftedCoords.width,
                    height: shiftedCoords.height,
                    rotation: annRot,
                    text: src.text,
                    style: Object.assign({}, src.style)
                });
                page.annotations.push(copy);
                return copy;
            },

            deleteAnnotation(annId) {
                const found = this.findAnnotation(annId);
                if (!found) return null;
                const removed = found.page.annotations.splice(found.index, 1)[0];
                return { pageNum: found.pageNum, annotation: removed };
            },

            getTotalAnnotationCount() {
                let total = 0;
                for (let p = 1; p <= pageCount; p++) {
                    if (pages[p]) total += pages[p].annotations.length;
                }
                return total;
            },

            snapshotAnnotations() {
                const snap = Object.create(null);
                for (let p = 1; p <= pageCount; p++) {
                    const page = pages[p];
                    snap[p] = page ? page.annotations.map(cloneAnnotation) : [];
                }
                return snap;
            },

            restoreAnnotations(snap) {
                if (!snap) return;
                for (let p = 1; p <= pageCount; p++) {
                    const page = pages[p];
                    if (!page) continue;
                    const list = Array.isArray(snap[p]) ? snap[p] : [];
                    page.annotations = list.map(cloneAnnotation);
                }
            }
        };
    }

    function createHistoryManager(maxSteps) {
        const limit = Math.max(50, Number(maxSteps) || MAX_HISTORY_STEPS);
        let undoStack = [];
        let redoStack = [];
        let currentState = null;

        function deepCopySnapshot(entry) {
            if (!entry) return null;
            const pagesCopy = Object.create(null);
            const keys = Object.keys(entry.annotationsByPage || {});
            for (let i = 0; i < keys.length; i++) {
                const k = keys[i];
                pagesCopy[k] = (entry.annotationsByPage[k] || []).map(cloneAnnotation);
            }
            return {
                label: entry.label || '',
                selectedId: entry.selectedId || null,
                annotationsByPage: pagesCopy
            };
        }

        return {
            reset(initialEntry) {
                undoStack = [];
                redoStack = [];
                currentState = deepCopySnapshot(initialEntry);
            },

            record(label, nextEntry) {
                if (currentState) {
                    undoStack.push(deepCopySnapshot(currentState));
                    if (undoStack.length > limit) {
                        undoStack.shift();
                    }
                }
                currentState = deepCopySnapshot(Object.assign({}, nextEntry, { label }));
                redoStack = [];
            },

            undo() {
                if (undoStack.length === 0) return null;
                if (currentState) {
                    redoStack.push(deepCopySnapshot(currentState));
                    if (redoStack.length > limit) {
                        redoStack.shift();
                    }
                }
                currentState = undoStack.pop();
                return deepCopySnapshot(currentState);
            },

            redo() {
                if (redoStack.length === 0) return null;
                if (currentState) {
                    undoStack.push(deepCopySnapshot(currentState));
                    if (undoStack.length > limit) {
                        undoStack.shift();
                    }
                }
                currentState = redoStack.pop();
                return deepCopySnapshot(currentState);
            },

            canUndo() {
                return undoStack.length > 0;
            },

            canRedo() {
                return redoStack.length > 0;
            },

            getCounts() {
                return {
                    undoCount: undoStack.length,
                    redoCount: redoStack.length,
                    maxSteps: limit
                };
            }
        };
    }

    global.PdfEditorEngine = {
        DEFAULT_FONT_SIZE,
        MIN_FONT_SIZE,
        MAX_FONT_SIZE,
        MAX_HISTORY_STEPS,
        ALLOWED_FONTS,
        ALLOWED_ALIGNS,
        clamp,
        normalizeRotation,
        generateAnnotationId,
        sanitizeColor,
        sanitizeTextStyle,
        createAnnotation,
        cloneAnnotation,
        CoordinateTransform,
        createDocumentModel,
        createHistoryManager
    };
})(typeof window !== 'undefined' ? window : globalThis);
