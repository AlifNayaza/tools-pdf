// js/tools/pdf-to-word.js - antarmuka konversi PDF -> Word (.docx)
// Mesin konversi ada di pdf-to-word-core.js. OCR (Tesseract.js) dimuat hanya bila ada halaman scan.

(function () {
    'use strict';

    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/2.10.377/pdf.worker.min.js';

    const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
    const TESSERACT_WORKER = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js';
    const TESSERACT_CORE = 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1';
    const OCR_LANGS = 'ind+eng';
    const OCR_SCALE = 2.5;          // ~180 dpi: cukup tajam untuk OCR, tetap ringan
    const SCAN_SCALE = 2.0;         // ~144 dpi untuk halaman scan yang dimasukkan sebagai gambar

    const $ = id => document.getElementById(id);
    const pdfFileInput = $('pdfFile'), dropArea = $('dropArea'), convertBtn = $('convertBtn');
    const statusP = $('status'), progressBarFill = $('progressBarFill'), progressBar = $('progressBar');
    const step2 = $('step2'), fileInfo = $('fileInfo'), progressContainer = $('progressContainer'), resultInfo = $('resultInfo');
    const downloadLink = $('downloadLink'), resetBtn = $('resetBtn'), retryBtn = $('retryBtn'), cancelBtn = $('cancelBtn');

    const MAX_FILE_SIZE = 150 * 1024 * 1024;
    const MAX_PAGES = 500;
    let originalFile = null;
    let busy = false;
    let cancelled = false;

    const tick = () => new Promise(r => setTimeout(r, 0));   // beri kesempatan browser menggambar ulang

    function formatBytes(bytes) {
        if (!bytes) return '0 Bytes';
        const k = 1024, sizes = ['Bytes', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }

    function formatDuration(sec) {
        if (sec < 60) return `${Math.max(1, Math.round(sec))} detik`;
        return `${Math.round(sec / 60)} menit`;
    }

    function notify(type, msg) {
        if (window.Toast && window.Toast[type]) window.Toast[type](msg);
        else alert(msg);
    }

    function setProgress(pct, text) {
        if (pct != null) {
            progressBarFill.style.width = pct + '%';
            progressBar.setAttribute('aria-valuenow', String(Math.round(pct)));
        }
        if (text) statusP.textContent = text;
    }

    function buttonLabel() {
        convertBtn.innerHTML = '<i class="fas fa-file-word" aria-hidden="true"></i> Konversi ke Word';
    }

    function resetUI() {
        step2.style.display = 'none';
        convertBtn.style.display = 'none';
        fileInfo.style.display = 'none';
        progressContainer.style.display = 'none';
        resultInfo.style.display = 'none';
        convertBtn.disabled = false;
        buttonLabel();
        setProgress(0);
    }

    function validate(file) {
        const errors = [];
        if (!file || !(file instanceof File)) errors.push('File tidak valid');
        else {
            if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) errors.push('File harus berformat PDF');
            if (file.size > MAX_FILE_SIZE) errors.push(`Ukuran file terlalu besar (maks ${formatBytes(MAX_FILE_SIZE)})`);
        }
        return { valid: errors.length === 0, errors };
    }

    async function processFile(file) {
        let validation = validate(file);
        if (validation.valid && window.FileValidator && window.FileValidator.validateFile) {
            try {
                const v = await window.FileValidator.validateFile(file);
                // batas ukuran validator umum (100 MB) terlalu kecil untuk buku hasil scan: pakai batas alat ini
                if (!v.valid && v.errors.every(e => /besar|size/i.test(e))) validation = { valid: true, errors: [] };
                else validation = v;
            } catch (e) { /* pakai validasi dasar */ }
        }
        if (!validation.valid) {
            notify('error', 'File tidak valid: ' + validation.errors.join(', '));
            pdfFileInput.value = '';
            return;
        }

        originalFile = file;
        resetUI();
        let displayName = file.name;
        if (window.FileValidator && window.FileValidator.sanitizeFileName) displayName = window.FileValidator.sanitizeFileName(file.name);
        $('fileName').textContent = displayName;
        $('fileSize').textContent = formatBytes(file.size);
        $('filePages').textContent = '...';
        fileInfo.style.display = 'block';
        step2.style.display = 'block';
        convertBtn.style.display = 'flex';

        try {
            const data = new Uint8Array(await file.arrayBuffer());
            const doc = await pdfjsLib.getDocument({ data, disableFontFace: true }).promise;
            $('filePages').textContent = doc.numPages;
            if (doc.numPages > MAX_PAGES) {
                notify('warning', `PDF terlalu banyak halaman (maks ${MAX_PAGES} halaman)`);
                resetUI();
                originalFile = null;
            }
            doc.destroy();
        } catch (err) {
            $('filePages').textContent = 'Tidak dapat dibaca';
            if (/password/i.test(err && err.message)) notify('error', 'PDF diproteksi password. Buka proteksinya lebih dulu.');
        }
    }

    // ---- gambar (butuh DOM/canvas) ----
    function imageToRGBA(img) {
        const w = img.width, h = img.height;
        const out = new Uint8ClampedArray(w * h * 4);
        const d = img.data;
        if (img.kind === 3 || (d.length === w * h * 4)) {            // RGBA
            out.set(d.subarray(0, out.length));
        } else if (img.kind === 2 || (d.length === w * h * 3)) {     // RGB
            for (let i = 0, j = 0; i < w * h; i++, j += 3) {
                out[i * 4] = d[j]; out[i * 4 + 1] = d[j + 1]; out[i * 4 + 2] = d[j + 2]; out[i * 4 + 3] = 255;
            }
        } else {                                                      // grayscale 1 bit
            const stride = (w + 7) >> 3;
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const bit = (d[y * stride + (x >> 3)] >> (7 - (x & 7))) & 1;
                    const v = bit ? 255 : 0, o = (y * w + x) * 4;
                    out[o] = out[o + 1] = out[o + 2] = v; out[o + 3] = 255;
                }
            }
        }
        return new ImageData(out, w, h);
    }

    function canvasBytes(canvas, type, quality) {
        return new Promise((resolve, reject) => {
            canvas.toBlob(async b => {
                if (!b) return reject(new Error('Gagal membuat gambar'));
                resolve(new Uint8Array(await b.arrayBuffer()));
            }, type, quality);
        });
    }

    function releaseCanvas(c) { if (c) { c.width = 0; c.height = 0; } }

    async function encodeImage(img) {
        let src = null, canvas = null;
        try {
            src = document.createElement('canvas');
            if (img.bitmap) {
                src.width = img.bitmap.width; src.height = img.bitmap.height;
                src.getContext('2d').drawImage(img.bitmap, 0, 0);
            } else {
                src.width = img.width; src.height = img.height;
                src.getContext('2d').putImageData(imageToRGBA(img), 0, 0);
            }
            // perkecil gambar sangat besar agar file Word tidak membengkak
            const MAX = 2000;
            canvas = src;
            const longest = Math.max(src.width, src.height);
            if (longest > MAX) {
                const f = MAX / longest;
                canvas = document.createElement('canvas');
                canvas.width = Math.round(src.width * f); canvas.height = Math.round(src.height * f);
                const cx = canvas.getContext('2d');
                cx.imageSmoothingQuality = 'high';
                cx.drawImage(src, 0, 0, canvas.width, canvas.height);
            }
            const px = canvas.getContext('2d').getImageData(0, 0, Math.min(canvas.width, 400), Math.min(canvas.height, 400)).data;
            let hasAlpha = false;
            for (let i = 3; i < px.length; i += 4 * 7) if (px[i] < 250) { hasAlpha = true; break; }
            return hasAlpha
                ? { bytes: await canvasBytes(canvas, 'image/png'), ext: 'png' }
                : { bytes: await canvasBytes(canvas, 'image/jpeg', 0.85), ext: 'jpg' };
        } catch (e) {
            console.warn('Gambar dilewati:', e);
            return null;
        } finally {
            if (canvas !== src) releaseCanvas(canvas);
            releaseCanvas(src);
        }
    }

    async function renderToCanvas(page, scale) {
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(viewport.width); canvas.height = Math.floor(viewport.height);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport }).promise;
        return canvas;
    }

    async function renderPage(page, W, H) {
        let canvas = null;
        try {
            canvas = await renderToCanvas(page, Math.min(SCAN_SCALE, 1800 / Math.max(W, H)));
            return { bytes: await canvasBytes(canvas, 'image/jpeg', 0.8), ext: 'jpg' };
        } catch (e) {
            console.warn('Halaman scan gagal dirender:', e);
            return null;
        } finally { releaseCanvas(canvas); }
    }

    // ---- OCR ----
    let ocrScheduler = null;
    let ocrInit = null;
    let ocrFailed = false;   // gagal memuat OCR sekali: jangan coba lagi di tiap halaman

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            if (document.querySelector(`script[src="${src}"]`) && window.Tesseract) return resolve();
            const s = document.createElement('script');
            s.src = src; s.async = true;
            s.onload = resolve;
            s.onerror = () => reject(new Error('Gagal memuat modul OCR. Periksa koneksi internet.'));
            document.head.appendChild(s);
        });
    }

    function workerCount() {
        const cores = navigator.hardwareConcurrency || 2;
        const mem = navigator.deviceMemory || 4;
        return cores >= 4 && mem >= 4 ? 2 : 1;
    }

    function getOcr() {
        if (!ocrInit) {
            ocrInit = (async () => {
                setProgress(null, 'Menyiapkan OCR (unduh data bahasa sekali saja)...');
                await loadScript(TESSERACT_URL);
                const scheduler = Tesseract.createScheduler();
                const n = workerCount();
                for (let i = 0; i < n; i++) {
                    const w = await Tesseract.createWorker(OCR_LANGS, 1, { workerPath: TESSERACT_WORKER, corePath: TESSERACT_CORE });
                    scheduler.addWorker(w);
                }
                ocrScheduler = scheduler;
                return scheduler;
            })();
            ocrInit.catch(err => { ocrFailed = true; console.warn('OCR tidak tersedia:', err); });
        }
        return ocrInit;
    }

    async function stopOcr() {
        const s = ocrScheduler;
        ocrScheduler = null; ocrInit = null;
        if (s) { try { await s.terminate(); } catch (e) { /* abaikan */ } }
    }

    async function ocrPage(page, W, H) {
        if (ocrFailed) return null;
        const scheduler = await getOcr();
        if (cancelled) return null;
        let canvas = null;
        try {
            const scale = Math.min(OCR_SCALE, 2400 / Math.max(W, H));
            canvas = await renderToCanvas(page, scale);
            const { data } = await scheduler.addJob('recognize', canvas, {}, { blocks: true });
            return PdfToWordCore.ocrToItems(data, 1 / scale);
        } finally { releaseCanvas(canvas); }
    }

    // ---- konversi ----
    async function convert() {
        if (!originalFile || busy) return;
        busy = true;
        cancelled = false;
        ocrFailed = false;
        const options = {
            pageBreaks: $('optPageBreaks').checked,
            removeHeaderFooter: $('optHeaderFooter').checked,
            includeImages: $('optImages').checked,
            ocr: $('optOcr').checked
        };

        convertBtn.disabled = true;
        convertBtn.innerHTML = '<i class="fas fa-spinner fa-spin" aria-hidden="true"></i> Mengonversi...';
        progressContainer.style.display = 'block';
        cancelBtn.style.display = 'flex';
        statusP.style.color = '';
        setProgress(2, 'Membaca PDF...');

        let doc = null;
        try {
            const data = new Uint8Array(await originalFile.arrayBuffer());
            doc = await pdfjsLib.getDocument({ data, disableFontFace: true }).promise;
            const n = doc.numPages;
            const raw = new Array(n);
            const hooks = {
                encodeImage: options.includeImages ? encodeImage : null,
                renderPage: options.includeImages ? renderPage : null,
                ocrPage: options.ocr ? ocrPage : null
            };

            // Halaman diproses beberapa sekaligus (sesuai jumlah worker OCR), hasil tetap urut
            let next = 1, done = 0, ocrCount = 0;
            const t0 = performance.now();
            const concurrency = options.ocr ? workerCount() : 1;
            const runner = async () => {
                while (next <= n && !cancelled) {
                    const i = next++;
                    const page = await doc.getPage(i);
                    const rp = await PdfToWordCore.collectPage(page, pdfjsLib, hooks);
                    page.cleanup();
                    raw[i - 1] = rp;
                    done++;
                    if (rp.ocr) ocrCount++;
                    const elapsed = (performance.now() - t0) / 1000;
                    const eta = done >= 3 ? ` · sisa ±${formatDuration(elapsed / done * (n - done))}` : '';
                    const what = ocrCount ? `Membaca halaman ${done} dari ${n} (OCR ${ocrCount} halaman)` : `Membaca halaman ${done} dari ${n}`;
                    setProgress(2 + (done / n) * 78, what + eta);
                    await tick();
                }
            };
            await Promise.all(Array.from({ length: Math.min(concurrency, n) }, runner));
            if (cancelled) throw new Error('Dibatalkan');

            setProgress(82, 'Menyusun paragraf, daftar, dan tabel...');
            await tick();
            const model = PdfToWordCore.buildModel(raw, options);

            setProgress(90, 'Membuat file Word...');
            await tick();
            const title = originalFile.name.replace(/\.pdf$/i, '');
            const bytes = await PdfToWordCore.buildDocx(model, JSZip, { title });
            setProgress(100, 'Selesai');

            const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
            if (downloadLink.dataset.url) URL.revokeObjectURL(downloadLink.dataset.url);
            const url = URL.createObjectURL(blob);
            downloadLink.href = url;
            downloadLink.dataset.url = url;
            downloadLink.download = title + '.docx';

            const st = model.stats;
            $('resPages').textContent = n;
            const parts = [`${st.paragraphs} paragraf`];
            if (st.tables) parts.push(`${st.tables} tabel`);
            if (st.images) parts.push(`${st.images} gambar`);
            $('resContent').textContent = parts.join(', ');
            $('resSize').textContent = formatBytes(bytes.length);

            const notes = [];
            if (ocrFailed) notes.push('Modul OCR gagal dimuat (perlu koneksi internet saat pertama kali), jadi halaman scan dimasukkan sebagai gambar.');
            if (st.ocrPages) notes.push(`${st.ocrPages} halaman hasil scan dibaca dengan OCR. Periksa ejaan, karena hasil OCR bisa keliru pada tulisan kecil, tabel, atau gambar.`);
            if (st.scannedPages) notes.push(`${st.scannedPages} halaman hasil scan dimasukkan sebagai gambar${options.ocr ? ' karena teksnya tidak terbaca' : '. Centang "Kenali teks pada halaman scan" agar teksnya bisa diedit'}.`);
            if (!st.paragraphs && !st.images) notes.push('Tidak ada teks atau gambar yang bisa diambil dari PDF ini.');
            notes.push('Warna teks, kotak teks, dan rumus tidak ikut dibawa.');
            $('resNote').textContent = notes.join(' ');

            progressContainer.style.display = 'none';
            step2.style.display = 'none';
            convertBtn.style.display = 'none';
            resultInfo.style.display = 'block';
            setTimeout(() => resultInfo.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
            notify('success', 'PDF berhasil diubah ke Word.');
        } catch (error) {
            console.error(error);
            const msg = /password/i.test(error.message) ? 'PDF diproteksi password' : error.message;
            if (cancelled) {
                setProgress(0, 'Konversi dibatalkan.');
                notify('info', 'Konversi dibatalkan.');
            } else {
                statusP.textContent = 'Error: ' + msg;
                statusP.style.color = '#d10052';
                notify('error', 'Gagal mengonversi: ' + msg);
            }
            convertBtn.disabled = false;
            convertBtn.innerHTML = '<i class="fas fa-file-word" aria-hidden="true"></i> Coba lagi';
        } finally {
            busy = false;
            cancelBtn.style.display = 'none';
            await stopOcr();
            if (doc) doc.destroy();
        }
    }

    // ---- event ----
    ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(ev => document.body.addEventListener(ev, e => { e.preventDefault(); e.stopPropagation(); }, false));
    ['dragenter', 'dragover'].forEach(ev => dropArea.addEventListener(ev, () => dropArea.classList.add('drag-over'), false));
    ['dragleave', 'drop'].forEach(ev => dropArea.addEventListener(ev, () => dropArea.classList.remove('drag-over'), false));
    dropArea.addEventListener('drop', async e => {
        const files = e.dataTransfer.files;
        if (files.length > 1) return notify('warning', 'Hanya bisa upload 1 file sekaligus');
        if (files.length) await processFile(files[0]);
    }, false);

    pdfFileInput.addEventListener('change', async e => {
        if (e.target.files.length) {
            await processFile(e.target.files[0]);
            e.target.value = '';
        }
    });

    convertBtn.addEventListener('click', convert);

    cancelBtn.addEventListener('click', () => {
        if (!busy) return;
        cancelled = true;
        setProgress(null, 'Membatalkan...');
        stopOcr();
    });

    retryBtn.addEventListener('click', () => {
        if (!originalFile) return;
        resultInfo.style.display = 'none';
        step2.style.display = 'block';
        convertBtn.style.display = 'flex';
        convertBtn.disabled = false;
        buttonLabel();
        setProgress(0);
        step2.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });

    resetBtn.addEventListener('click', () => {
        if (busy) return;
        resetUI();
        pdfFileInput.value = '';
        originalFile = null;
        window.scrollTo({ top: 0, behavior: 'smooth' });
    });
})();
