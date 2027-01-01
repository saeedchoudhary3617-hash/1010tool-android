/**
 * 1010Tool — PDF Editor On-Device Export & Font Engine (Phase 3)
 * Uses bundled pdf-lib + bundled fontkit + bundled local Noto Sans Devanagari (Regular & Bold).
 * Preserves pages, applies saved rotations, handles CropBox/MediaBox offsets,
 * splits mixed Hindi/English text into font runs, and presents a compact Export Bottom Sheet.
 * 100% On-Device · Zero External CDNs · Never Uploads PDFs.
 */
(function (global) {
    'use strict';

    const DEVANAGARI_FONT_PATHS = {
        regular: 'fonts/noto_sans_devanagari_regular.ttf',
        bold: 'fonts/noto_sans_devanagari_bold.ttf'
    };

    const DEVANAGARI_RE = /[\u0900-\u097F\uA8E0-\uA8FF]/;
    const DEVANAGARI_CHAR_RE = /[\u0900-\u097F\uA8E0-\uA8FF\u200C\u200D]/;
    const NEUTRAL_JOIN_RE = /[\s0-9.,:;!?'"()\-–—/%+]/;

    // Safe replacements for common non-WinAnsi Latin punctuation if drawn with Base-14 StandardFonts
    const WINANSI_FALLBACK_MAP = {
        '\u2018': "'",
        '\u2019': "'",
        '\u201C': '"',
        '\u201D': '"',
        '\u2013': '-',
        '\u2014': '-',
        '\u2026': '...',
        '\u00A0': ' ',
        '\u2022': '*'
    };

    const fontByteCache = {
        regular: null,
        bold: null
    };

    let customFontLoader = null;

    const exportUiState = {
        initialized: false,
        studio: null,
        isOpen: false,
        isExporting: false,
        lastBlobUrl: null,
        lastBytes: null,
        lastFileName: ''
    };

    function formatSize(bytes) {
        if (typeof global.formatBytes === 'function') {
            return global.formatBytes(bytes);
        }
        if (!bytes) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB'];
        const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
        return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
    }

    function containsDevanagari(text) {
        return DEVANAGARI_RE.test(String(text || ''));
    }

    function buildExportFileName(originalName) {
        const clean = String(originalName || 'document.pdf').trim();
        const base = clean.replace(/\.pdf$/i, '') || 'document';
        return `${base}-edited.pdf`;
    }

    function hexToRgbFraction(hex) {
        const clean = String(hex || '#171614').replace('#', '');
        if (!/^[0-9a-fA-F]{6}$/.test(clean)) return { r: 0.09, g: 0.086, b: 0.078 };
        return {
            r: parseInt(clean.slice(0, 2), 16) / 255,
            g: parseInt(clean.slice(2, 4), 16) / 255,
            b: parseInt(clean.slice(4, 6), 16) / 255
        };
    }

    /**
     * Split a single line into contiguous Devanagari vs Latin script runs
     * so Hindi uses Noto Sans Devanagari and English keeps Helvetica/Times/Courier.
     */
    function splitTextIntoScriptRuns(line) {
        const str = String(line || '');
        if (!str) return [];
        if (!containsDevanagari(str)) {
            return [{ text: str, script: 'latin' }];
        }

        const chars = Array.from(str);
        const runs = [];
        let curScript = null;
        let buf = '';

        for (let i = 0; i < chars.length; i++) {
            const ch = chars[i];
            let script;
            if (DEVANAGARI_CHAR_RE.test(ch)) {
                script = 'devanagari';
            } else if (NEUTRAL_JOIN_RE.test(ch)) {
                // Keep punctuation/spaces with Devanagari if surrounded by Devanagari, else current or latin
                if (curScript === 'devanagari') {
                    // Peek ahead to next non-neutral char
                    let nextDev = false;
                    for (let j = i + 1; j < chars.length; j++) {
                        if (DEVANAGARI_CHAR_RE.test(chars[j])) { nextDev = true; break; }
                        if (!NEUTRAL_JOIN_RE.test(chars[j])) break;
                    }
                    script = nextDev ? 'devanagari' : 'latin';
                } else {
                    script = curScript || 'latin';
                }
            } else {
                script = 'latin';
            }

            if (curScript === null) {
                curScript = script;
                buf = ch;
            } else if (script === curScript) {
                buf += ch;
            } else {
                runs.push({ text: buf, script: curScript });
                curScript = script;
                buf = ch;
            }
        }
        if (buf) {
            runs.push({ text: buf, script: curScript || 'latin' });
        }
        return runs;
    }

    function pickStandardFontKey(style) {
        const fam = style.fontFamily || 'Helvetica';
        const b = Boolean(style.bold);
        const it = Boolean(style.italic);

        if (fam === 'TimesRoman') {
            if (b && it) return 'TimesRomanBoldItalic';
            if (b) return 'TimesRomanBold';
            if (it) return 'TimesRomanItalic';
            return 'TimesRoman';
        }
        if (fam === 'Courier') {
            if (b && it) return 'CourierBoldOblique';
            if (b) return 'CourierBold';
            if (it) return 'CourierOblique';
            return 'Courier';
        }
        if (b && it) return 'HelveticaBoldOblique';
        if (b) return 'HelveticaBold';
        if (it) return 'HelveticaOblique';
        return 'Helvetica';
    }

    async function loadBundledDevanagariBytes(weight) {
        const key = weight === 'bold' ? 'bold' : 'regular';
        if (fontByteCache[key]) return fontByteCache[key];

        if (typeof customFontLoader === 'function') {
            const bytes = await customFontLoader(key, DEVANAGARI_FONT_PATHS[key]);
            if (bytes && bytes.byteLength > 1000) {
                fontByteCache[key] = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
                return fontByteCache[key];
            }
        }

        const path = DEVANAGARI_FONT_PATHS[key];
        const res = await fetch(path);
        if (!res || !res.ok) {
            throw new Error(`Bundled Hindi font (${key}) failed to load.`);
        }
        const ab = await res.arrayBuffer();
        if (!ab || ab.byteLength < 1000) {
            throw new Error(`Bundled Hindi font (${key}) is invalid.`);
        }
        fontByteCache[key] = new Uint8Array(ab);
        return fontByteCache[key];
    }

    /**
     * Safely sanitize a text run for a specific pdf-lib font so unsupported characters
     * never throw encoding errors during export. Devanagari runs are NEVER silently stripped.
     */
    function prepareSafeRunText(font, rawText, isDevanagariRun, fontSize) {
        let text = String(rawText || '').replace(/\r/g, '');
        if (!text) return '';

        // First test full run directly
        try {
            font.widthOfTextAtSize(text, fontSize);
            return text;
        } catch (_) {
            if (isDevanagariRun) {
                // For Devanagari embedded font, remove only unprintable control chars
                const cleaned = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
                font.widthOfTextAtSize(cleaned, fontSize);
                return cleaned;
            }
        }

        // Map known smart punctuation for WinAnsi StandardFonts, then verify char-by-char
        let mapped = '';
        const chars = Array.from(text);
        for (let i = 0; i < chars.length; i++) {
            const ch = chars[i];
            const candidate = WINANSI_FALLBACK_MAP[ch] || ch;
            try {
                font.widthOfTextAtSize(candidate, fontSize);
                mapped += candidate;
            } catch (_) {
                // Unsupported symbol for Base-14 WinAnsi: replace cleanly with space rather than crashing
                mapped += ' ';
            }
        }
        return mapped;
    }

    function measureLineRuns(runs, fontSize) {
        let total = 0;
        for (let i = 0; i < runs.length; i++) {
            total += runs[i].width;
        }
        return total;
    }

    /**
     * Wrap multiline annotation text cleanly to fit `maxWidthPt` while preserving script runs.
     */
    function layoutAnnotationLines(rawText, style, maxWidthPt, resolveFontForScript) {
        const paragraphs = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
        const fontSize = Math.max(8, Number(style.fontSize) || 16);
        const safeMaxW = Math.max(fontSize * 1.5, Number(maxWidthPt) || 180);
        const laidOutLines = [];

        const buildMeasuredRuns = (lineStr) => {
            const rawRuns = splitTextIntoScriptRuns(lineStr);
            const out = [];
            for (let i = 0; i < rawRuns.length; i++) {
                const rr = rawRuns[i];
                const isDev = rr.script === 'devanagari';
                const font = resolveFontForScript(rr.script, style);
                const safeText = prepareSafeRunText(font, rr.text, isDev, fontSize);
                if (!safeText) continue;
                let w = 0;
                try {
                    w = font.widthOfTextAtSize(safeText, fontSize);
                } catch (_) {
                    w = safeText.length * fontSize * 0.5;
                }
                out.push({ text: safeText, script: rr.script, font, width: w });
            }
            return out;
        };

        for (let p = 0; p < paragraphs.length; p++) {
            const para = paragraphs[p];
            if (!para) {
                laidOutLines.push({ runs: [], width: 0 });
                continue;
            }

            const wholeRuns = buildMeasuredRuns(para);
            const wholeW = measureLineRuns(wholeRuns, fontSize);
            if (wholeW <= safeMaxW) {
                laidOutLines.push({ runs: wholeRuns, width: wholeW });
                continue;
            }

            // Word-level wrapping preserving spaces
            const tokens = para.split(/(\s+)/).filter(Boolean);
            let currentLineStr = '';
            for (let t = 0; t < tokens.length; t++) {
                const tok = tokens[t];
                const candidate = currentLineStr ? (currentLineStr + tok) : tok.replace(/^\s+/, '');
                const candRuns = buildMeasuredRuns(candidate);
                const candW = measureLineRuns(candRuns, fontSize);

                if (candW <= safeMaxW || !currentLineStr) {
                    currentLineStr = candidate;
                } else {
                    const committed = buildMeasuredRuns(currentLineStr.replace(/\s+$/, ''));
                    laidOutLines.push({ runs: committed, width: measureLineRuns(committed, fontSize) });
                    currentLineStr = tok.replace(/^\s+/, '');
                }
            }
            if (currentLineStr) {
                const tailRuns = buildMeasuredRuns(currentLineStr.replace(/\s+$/, ''));
                laidOutLines.push({ runs: tailRuns, width: measureLineRuns(tailRuns, fontSize) });
            }
        }

        return laidOutLines;
    }

    /**
     * Core on-device PDF export pipeline using bundled pdf-lib + fontkit + local Noto Sans Devanagari.
     */
    async function exportDocumentBytes(options) {
        const opts = options || {};
        const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
        const sourceBytes = opts.sourceBytes;
        const docModel = opts.docModel;
        const engine = global.PdfEditorEngine;

        if (!sourceBytes || !docModel || !engine) {
            throw new Error('No PDF document is currently loaded for export.');
        }
        if (typeof global.PDFLib === 'undefined') {
            throw new Error('Bundled pdf-lib engine is unavailable.');
        }

        const { PDFDocument, StandardFonts, rgb, degrees } = global.PDFLib;

        onProgress(12, 'Loading original PDF locally...');
        const pdfDoc = await PDFDocument.load(sourceBytes.slice(0), { ignoreEncryption: true });

        // Scan annotations to discover which fonts (including Devanagari regular/bold) are required
        let needsDevRegular = false;
        let needsDevBold = false;
        const neededStandardFonts = new Set();

        for (let p = 1; p <= docModel.pageCount; p++) {
            const pm = docModel.getPage(p);
            if (!pm || !pm.annotations) continue;
            for (let i = 0; i < pm.annotations.length; i++) {
                const ann = pm.annotations[i];
                if (ann.type !== 'text' || !ann.text) continue;
                const runs = splitTextIntoScriptRuns(ann.text);
                for (let r = 0; r < runs.length; r++) {
                    if (runs[r].script === 'devanagari') {
                        if (ann.style && ann.style.bold) needsDevBold = true;
                        else needsDevRegular = true;
                    } else {
                        neededStandardFonts.add(pickStandardFontKey(ann.style || {}));
                    }
                }
            }
        }

        onProgress(32, 'Embedding required local fonts...');
        const embeddedStandard = Object.create(null);
        for (const stdKey of neededStandardFonts) {
            const fontEnum = StandardFonts[stdKey] || StandardFonts.Helvetica;
            embeddedStandard[stdKey] = await pdfDoc.embedFont(fontEnum);
        }

        let embeddedDevReg = null;
        let embeddedDevBold = null;
        if (needsDevRegular || needsDevBold) {
            if (typeof global.fontkit === 'undefined') {
                throw new Error('Hindi Devanagari font engine (fontkit) is unavailable locally. Your document was not modified.');
            }
            pdfDoc.registerFontkit(global.fontkit);
            try {
                if (needsDevRegular) {
                    const regBytes = await loadBundledDevanagariBytes('regular');
                    embeddedDevReg = await pdfDoc.embedFont(regBytes, { subset: true });
                }
                if (needsDevBold) {
                    const boldBytes = await loadBundledDevanagariBytes('bold');
                    embeddedDevBold = await pdfDoc.embedFont(boldBytes, { subset: true });
                }
            } catch (fontErr) {
                throw new Error(
                    'Could not load the bundled Hindi (Noto Sans Devanagari) font required for Hindi text. Please retry or check offline assets.'
                );
            }
        }

        const resolveFontForScript = (script, style) => {
            if (script === 'devanagari') {
                if (style && style.bold && embeddedDevBold) return embeddedDevBold;
                return embeddedDevReg || embeddedDevBold;
            }
            const stdKey = pickStandardFontKey(style || {});
            return embeddedStandard[stdKey] || embeddedStandard.Helvetica;
        };

        const pdfPages = pdfDoc.getPages();
        const totalPages = Math.min(pdfPages.length, docModel.pageCount);

        onProgress(55, 'Applying rotations & text annotations...');
        for (let p = 1; p <= totalPages; p++) {
            const pageModel = docModel.getPage(p);
            const pdfPage = pdfPages[pageModel.originalIndex];
            if (!pageModel || !pdfPage) continue;

            // Confirmed Phase 1 decision: Save per-page viewer rotation in exported PDF
            const finalRotation = engine.normalizeRotation(pageModel.rotation);
            if (typeof pdfPage.setRotation === 'function') {
                pdfPage.setRotation(degrees(finalRotation));
            }

            const anns = pageModel.annotations || [];
            for (let i = 0; i < anns.length; i++) {
                const ann = anns[i];
                if (ann.type !== 'text' || !ann.text || !ann.text.trim()) continue;

                const style = engine.sanitizeTextStyle(ann.style);
                const fontSize = style.fontSize;
                const lineHeight = fontSize * 1.25;
                const colorFrac = hexToRgbFraction(style.color);
                const pdfColor = rgb(colorFrac.r, colorFrac.g, colorFrac.b);

                const padX = 2;
                const innerW = Math.max(12, (ann.width || 120) - padX * 2);
                const lines = layoutAnnotationLines(ann.text, style, innerW, resolveFontForScript);
                const vec = engine.CoordinateTransform.getAxisVectors(ann.rotation || 0);

                // First baseline sits ~0.88 * fontSize below top edge of box
                for (let li = 0; li < lines.length; li++) {
                    const line = lines[li];
                    if (!line.runs || line.runs.length === 0) continue;

                    const baselineDown = (fontSize * 0.92) + (li * lineHeight);
                    let startAcross = padX;
                    if (style.align === 'center') {
                        startAcross = padX + Math.max(0, (innerW - line.width) / 2);
                    } else if (style.align === 'right') {
                        startAcross = padX + Math.max(0, innerW - line.width);
                    }

                    let cursorAcross = startAcross;
                    for (let ri = 0; ri < line.runs.length; ri++) {
                        const run = line.runs[ri];
                        if (!run.text || !run.font) continue;

                        const drawX = ann.x + (cursorAcross * vec.ux) + (baselineDown * vec.vx);
                        const drawY = ann.y + (cursorAcross * vec.uy) + (baselineDown * vec.vy);

                        pdfPage.drawText(run.text, {
                            x: drawX,
                            y: drawY,
                            size: fontSize,
                            font: run.font,
                            color: pdfColor,
                            rotate: degrees(vec.pdfAngle)
                        });
                        cursorAcross += run.width;
                    }
                }
            }

            if (totalPages > 4 && p % 5 === 0) {
                const pct = 55 + Math.round((p / totalPages) * 28);
                onProgress(pct, `Applying annotations (page ${p} / ${totalPages})...`);
            }
        }

        onProgress(88, 'Saving edited PDF on your device...');
        const savedBytes = await pdfDoc.save({ useObjectStreams: false });
        onProgress(100, 'Ready to download or share');

        return {
            bytes: savedBytes instanceof Uint8Array ? savedBytes : new Uint8Array(savedBytes),
            fileName: buildExportFileName(docModel.fileName),
            size: savedBytes.byteLength
        };
    }

    function revokeLastBlob() {
        if (exportUiState.lastBlobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
            try { URL.revokeObjectURL(exportUiState.lastBlobUrl); } catch (_) {}
        }
        exportUiState.lastBlobUrl = null;
    }

    function setModalProgress(percent, text) {
        const fill = document.getElementById('pe-export-prog-fill');
        const label = document.getElementById('pe-export-prog-label');
        if (fill) fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
        if (label) label.textContent = text || '';
    }

    function ensureBackdropMountedOnBody() {
        const backdrop = document.getElementById('pe-export-backdrop');
        if (backdrop && document.body && backdrop.parentNode !== document.body) {
            try {
                document.body.appendChild(backdrop);
            } catch (_) {}
        }
        return backdrop;
    }

    function openExportSheet() {
        const backdrop = ensureBackdropMountedOnBody();
        if (backdrop) {
            backdrop.classList.add('open');
            backdrop.setAttribute('aria-hidden', 'false');
        }
        exportUiState.isOpen = true;
    }

    function closeExportSheet() {
        const backdrop = document.getElementById('pe-export-backdrop');
        if (backdrop) {
            backdrop.classList.remove('open');
            backdrop.setAttribute('aria-hidden', 'true');
        }
        exportUiState.isOpen = false;
    }

    function triggerDownload(options) {
        const opts = (options && typeof options === 'object' && !(options instanceof Event)) ? options : {};
        const noteEl = document.getElementById('pe-export-share-note');
        const errBox = document.getElementById('pe-export-error-box');

        if (!exportUiState.lastBytes || !exportUiState.lastBytes.byteLength || !exportUiState.lastFileName) {
            if (errBox) {
                errBox.textContent = 'No exported PDF is ready to download yet.';
                errBox.style.display = 'block';
            }
            if (noteEl && !opts.silentNote) noteEl.textContent = '';
            return false;
        }

        try {
            revokeLastBlob();
            if (typeof Blob !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
                throw new Error('Browser file download API is unavailable.');
            }
            const blob = new Blob([exportUiState.lastBytes], { type: 'application/pdf' });
            const url = URL.createObjectURL(blob);
            if (!url || typeof url !== 'string') {
                throw new Error('Could not create local download URL.');
            }
            exportUiState.lastBlobUrl = url;

            const a = document.createElement('a');
            if (!a || typeof a.click !== 'function') {
                throw new Error('Download link trigger is unavailable.');
            }
            a.href = url;
            a.download = exportUiState.lastFileName;
            a.style.display = 'none';
            if (document.body) {
                document.body.appendChild(a);
            }
            a.click();
            setTimeout(() => {
                try { a.remove(); } catch (_) {}
            }, 250);

            if (errBox) {
                errBox.style.display = 'none';
                errBox.textContent = '';
            }
            if (noteEl && !opts.silentNote) {
                noteEl.textContent = 'Downloaded edited PDF to your device.';
            }
            return true;
        } catch (dlErr) {
            if (noteEl && !opts.silentNote) noteEl.textContent = '';
            if (errBox) {
                errBox.textContent = (dlErr && dlErr.message)
                    ? dlErr.message
                    : 'Could not download PDF on this device.';
                errBox.style.display = 'block';
            }
            return false;
        }
    }

    async function triggerShareOrFallback() {
        const noteEl = document.getElementById('pe-export-share-note');
        const errBox = document.getElementById('pe-export-error-box');

        if (!exportUiState.lastBytes || !exportUiState.lastBytes.byteLength || !exportUiState.lastFileName) {
            if (errBox) {
                errBox.textContent = 'No exported PDF is ready to share yet.';
                errBox.style.display = 'block';
            }
            if (noteEl) noteEl.textContent = '';
            return { ok: false, mode: 'none' };
        }

        let shareAttempted = false;
        try {
            if (
                typeof File === 'function' &&
                typeof navigator !== 'undefined' &&
                typeof navigator.share === 'function'
            ) {
                const pdfFile = new File([exportUiState.lastBytes], exportUiState.lastFileName, {
                    type: 'application/pdf'
                });
                const canShareFiles = typeof navigator.canShare === 'function'
                    ? Boolean(navigator.canShare({ files: [pdfFile] }))
                    : true;
                if (canShareFiles) {
                    shareAttempted = true;
                    await navigator.share({
                        title: exportUiState.lastFileName,
                        files: [pdfFile]
                    });
                    if (errBox) {
                        errBox.style.display = 'none';
                        errBox.textContent = '';
                    }
                    if (noteEl) noteEl.textContent = 'Shared via your device share sheet.';
                    return { ok: true, mode: 'share' };
                }
            }
        } catch (err) {
            if (err && err.name === 'AbortError') {
                if (noteEl) noteEl.textContent = 'Share cancelled.';
                return { ok: false, mode: 'cancelled' };
            }
        }

        // Fallback to download when navigator.share is unavailable or rejected with a non-abort error
        const dlSucceeded = triggerDownload({ silentNote: true });
        if (dlSucceeded) {
            if (noteEl) {
                noteEl.textContent = shareAttempted
                    ? 'Direct sharing could not complete — downloaded to your device instead.'
                    : 'Direct file sharing is unavailable here — downloaded to your device instead.';
            }
            return { ok: true, mode: 'fallback-download' };
        }

        if (noteEl) noteEl.textContent = '';
        return { ok: false, mode: 'failed' };
    }

    async function runInteractiveExport() {
        if (!exportUiState.studio || exportUiState.isExporting) return;
        const st = exportUiState.studio.getState();
        if (!st.isLoaded) return;

        // Commit any active inline text edit before exporting
        const textMod = exportUiState.studio.getToolModule('text');
        if (textMod && typeof textMod.commitInlineEdit === 'function') {
            textMod.commitInlineEdit();
        }

        exportUiState.isExporting = true;
        revokeLastBlob();
        exportUiState.lastBytes = null;

        const progBox = document.getElementById('pe-export-progress-box');
        const resultBox = document.getElementById('pe-export-result-box');
        const errBox = document.getElementById('pe-export-error-box');
        const shareNote = document.getElementById('pe-export-share-note');
        const nameEl = document.getElementById('pe-export-filename');
        const metaEl = document.getElementById('pe-export-filesize');

        if (progBox) progBox.style.display = 'flex';
        if (resultBox) resultBox.style.display = 'none';
        if (errBox) { errBox.style.display = 'none'; errBox.textContent = ''; }
        if (shareNote) shareNote.textContent = '';

        setModalProgress(6, 'Preparing export on your device...');
        openExportSheet();

        // Yield one frame so the modal and progress bar paint cleanly before heavy PDF work
        await new Promise((r) => setTimeout(r, 24));

        try {
            const res = await exportDocumentBytes({
                sourceBytes: exportUiState.studio.getSourceBytes(),
                docModel: exportUiState.studio.getDocumentModel(),
                onProgress: (pct, msg) => setModalProgress(pct, msg)
            });

            exportUiState.lastBytes = res.bytes;
            exportUiState.lastFileName = res.fileName;

            if (nameEl) nameEl.textContent = res.fileName;
            if (metaEl) metaEl.textContent = `${formatSize(res.size)} · 100% On-Device`;
            if (progBox) progBox.style.display = 'none';
            if (resultBox) resultBox.style.display = 'flex';

            if (typeof global.triggerHaptic === 'function') global.triggerHaptic('success');
            if (typeof global.playSound === 'function') global.playSound('success');
        } catch (err) {
            if (progBox) progBox.style.display = 'none';
            if (errBox) {
                errBox.textContent = (err && err.message)
                    ? err.message
                    : 'Could not export this PDF. Your current document is safe and unchanged.';
                errBox.style.display = 'block';
            }
            if (typeof global.playSound === 'function') global.playSound('error');
        } finally {
            exportUiState.isExporting = false;
        }
    }

    function attach(studio) {
        if (exportUiState.initialized || !studio) return;
        exportUiState.initialized = true;
        exportUiState.studio = studio;

        const exportBtn = document.getElementById('pe-export-btn');
        const closeBtn = document.getElementById('pe-export-close-btn');
        const backdrop = ensureBackdropMountedOnBody();
        const dlBtn = document.getElementById('pe-export-download-btn');
        const shareBtn = document.getElementById('pe-export-share-btn');

        if (exportBtn) exportBtn.addEventListener('click', runInteractiveExport);
        if (closeBtn) closeBtn.addEventListener('click', closeExportSheet);
        if (backdrop) {
            backdrop.addEventListener('click', (e) => {
                if (e.target === backdrop && !exportUiState.isExporting) {
                    closeExportSheet();
                }
            });
        }
        if (dlBtn) dlBtn.addEventListener('click', () => triggerDownload());
        if (shareBtn) shareBtn.addEventListener('click', () => triggerShareOrFallback());

        studio.onViewerEvent((evt) => {
            if (evt && evt.type === 'document-closed') {
                closeExportSheet();
                revokeLastBlob();
                exportUiState.lastBytes = null;
                exportUiState.lastFileName = '';
            }
        });

        studio.registerToolModule('export', {
            openExport: runInteractiveExport,
            closeExport: closeExportSheet,
            isOpen: () => exportUiState.isOpen,
            triggerDownload,
            triggerShareOrFallback,
            exportDocumentBytes
        });
    }

    global.PdfEditorExport = {
        attach,
        exportDocumentBytes,
        triggerDownload,
        triggerShareOrFallback,
        containsDevanagari,
        splitTextIntoScriptRuns,
        buildExportFileName,
        setCustomFontLoader: (fn) => { customFontLoader = fn; },
        clearFontCache: () => { fontByteCache.regular = null; fontByteCache.bold = null; }
    };
})(typeof window !== 'undefined' ? window : globalThis);
