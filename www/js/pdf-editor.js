/**
 * 1010Tool — PDF Editor Studio Foundation (v2.8.0)
 * 100% On-Device · Reuses Bundled pdf.js & pdf-lib · Zero External CDNs
 */
(function (global) {
    'use strict';

    const state = {
        initialized: false,
        file: null,
        fileName: '',
        fileSize: 0,
        pdfBytes: null,
        pageCount: 0,
        currentPage: 1,
        isLoaded: false,
        registeredModules: Object.create(null)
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

    async function inspectPdfLocally(arrayBuffer) {
        // 1) Try bundled pdf.js first
        if (typeof global.pdfjsLib !== 'undefined') {
            try {
                if (global.pdfjsLib.GlobalWorkerOptions && !global.pdfjsLib.GlobalWorkerOptions.workerSrc) {
                    global.pdfjsLib.GlobalWorkerOptions.workerSrc = 'libs/pdf.worker.min.js';
                }
                const loadingTask = global.pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)) });
                const pdfDoc = await loadingTask.promise;
                const count = pdfDoc.numPages || 0;
                try { await pdfDoc.destroy(); } catch (_) {}
                if (count > 0) {
                    return { pageCount: count, engine: 'pdf.js' };
                }
            } catch (_) {
                // Fall through to bundled pdf-lib
            }
        }

        // 2) Fallback to bundled pdf-lib
        if (typeof global.PDFLib !== 'undefined') {
            const doc = await global.PDFLib.PDFDocument.load(arrayBuffer.slice(0), { ignoreEncryption: true });
            return { pageCount: doc.getPageCount(), engine: 'pdf-lib' };
        }

        throw new Error('Bundled PDF engines are unavailable.');
    }

    function syncWorkspaceUi() {
        const uploadView = document.getElementById('pe-upload-view');
        const shellView = document.getElementById('pe-workspace-shell');
        const closeBtn = document.getElementById('pe-close-doc-btn');
        const docNameEl = document.getElementById('pe-doc-name');
        const docMetaEl = document.getElementById('pe-doc-meta');
        const pageBadgeEl = document.getElementById('pe-stage-page-badge');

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
            if (pageBadgeEl) {
                pageBadgeEl.textContent = `Page ${state.currentPage} / ${state.pageCount}`;
            }
        }
    }

    async function loadFile(file) {
        if (!file) return;
        if (!isPdfFile(file)) {
            setStatusBanner('Please choose a valid .pdf file.', 'error');
            sound('error');
            return;
        }

        setStatusBanner('Opening PDF locally on your device...', 'info');
        try {
            const buf = await file.arrayBuffer();
            const info = await inspectPdfLocally(buf);

            state.file = file;
            state.fileName = file.name || 'Document.pdf';
            state.fileSize = file.size || buf.byteLength;
            state.pdfBytes = new Uint8Array(buf);
            state.pageCount = info.pageCount;
            state.currentPage = 1;
            state.isLoaded = true;

            if (typeof global.files === 'object' && global.files !== null) {
                global.files.pdfeditor = file;
            }

            setStatusBanner('', '');
            syncWorkspaceUi();
            haptic('success');
            sound('success');
        } catch (err) {
            state.isLoaded = false;
            state.pdfBytes = null;
            setStatusBanner(
                'Could not open this PDF. It may be corrupted or password-locked.',
                'error'
            );
            sound('error');
        }
    }

    function closeDocument() {
        state.file = null;
        state.fileName = '';
        state.fileSize = 0;
        state.pdfBytes = null;
        state.pageCount = 0;
        state.currentPage = 1;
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

    global.handlePdfEditorUpload = handlePdfEditorUpload;
    global.PdfEditorStudio = {
        init,
        loadFile,
        closeDocument,
        handleBack,
        registerToolModule,
        getState: () => ({
            fileName: state.fileName,
            fileSize: state.fileSize,
            pageCount: state.pageCount,
            currentPage: state.currentPage,
            isLoaded: state.isLoaded
        })
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})(typeof window !== 'undefined' ? window : globalThis);
