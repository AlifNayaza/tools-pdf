// js/tools/pdf-to-word.js - antarmuka konversi PDF -> Word (.docx)
// Mesin konversi ada di pdf-to-word-core.js. OCR (Tesseract.js) dimuat hanya bila ada halaman scan.

(function () {
    'use strict';
    const { $ } = Kit;

    const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
    const TESSERACT_WORKER = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js';
    const TESSERACT_CORE = 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1';
    const OCR_LANGS = 'ind+eng';
    const OCR_SCALE = 2.5;          // ~180 dpi: cukup tajam untuk OCR, tetap ringan
    const SCAN_SCALE = 2.0;         // ~144 dpi untuk halaman scan yang dimasukkan sebagai gambar

    let file = null, scanGuess = false;
    let stopped = false;            // dibatalkan pengguna
    let hooksImages = true;         // sertakan bagan/gambar dari halaman scan
    let setNote = () => {};

    const flow = Kit.flow({
        kind: 'pdf', maxMB: 200,
        async onFiles([f]) {
            const doc = await Kit.openPdf(f);
            // intip beberapa halaman: teks asli atau hasil scan?
            const probe = [...new Set([1, Math.ceil(doc.numPages / 2), doc.numPages])];
            let chars = 0;
            for (const n of probe) (await (await doc.getPage(n)).getTextContent()).items.forEach(i => { chars += i.str.trim().length; });
            scanGuess = chars < 15 * probe.length;
            file = f;
            flow.fileBar(f.name, `${doc.numPages} halaman · ${Kit.formatBytes(f.size)}`);
            $('ocrRow').hidden = !scanGuess;
            $('kindHint').textContent = scanGuess
                ? `PDF ini tampaknya hasil scan. Teksnya akan dibaca dari gambar (OCR), kira-kira ${Kit.formatDuration(doc.numPages * 4)} untuk ${doc.numPages} halaman.`
                : 'PDF ini berisi teks asli, jadi hasilnya bisa langsung diedit di Word.';
            doc.destroy();
        },
        onReset() { file = null; }
    });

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

    async function renderPage(page, W, H) {
        let canvas = null;
        try {
            canvas = await Kit.renderPage(page, Math.min(SCAN_SCALE, 1800 / Math.max(W, H)));
            return { bytes: await canvasBytes(canvas, 'image/jpeg', 0.8), ext: 'jpg' };
        } catch (e) {
            console.warn('Halaman scan gagal dirender:', e);
            return null;
        } finally { releaseCanvas(canvas); }
    }

    // ---- OCR ----
    // Kumpulan worker Tesseract (mode segmentasi otomatis) + satu worker mode "blok tunggal"
    // yang dipakai ulang bila hasil mode otomatis buruk (mis. daftar isi bertitik-titik).
    let ocrPool = null;      // { workers: [...], free: [...], waiters: [...], single: Promise<worker>|null }
    let ocrInit = null;
    let ocrFailed = false;   // gagal memuat OCR sekali: jangan coba lagi di tiap halaman

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            if (window.Tesseract) return resolve();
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

    function newWorker(psm) {
        return Tesseract.createWorker(OCR_LANGS, 1, { workerPath: TESSERACT_WORKER, corePath: TESSERACT_CORE })
            .then(async w => { if (psm) await w.setParameters({ tessedit_pageseg_mode: psm }); return w; });
    }

    function getOcr() {
        if (!ocrInit) {
            ocrInit = (async () => {
                setNote('Menyiapkan pembaca teks (unduhan ±10 MB, hanya sekali)...');
                await loadScript(TESSERACT_URL);
                const n = workerCount();
                const workers = [];
                for (let i = 0; i < n; i++) workers.push(await newWorker(null));
                ocrPool = { workers, free: workers.slice(), waiters: [], single: null };
                return ocrPool;
            })();
            ocrInit.catch(err => { ocrFailed = true; console.warn('OCR tidak tersedia:', err); });
        }
        return ocrInit;
    }

    function acquire(pool) {
        if (pool.free.length) return Promise.resolve(pool.free.pop());
        return new Promise(res => pool.waiters.push(res));
    }
    function release(pool, w) {
        if (pool.closed) return;
        const next = pool.waiters.shift();
        if (next) next(w); else pool.free.push(w);
    }

    async function stopOcr() {
        const pool = ocrPool;
        ocrPool = null; ocrInit = null;
        if (!pool) return;
        pool.closed = true;
        pool.waiters.splice(0).forEach(res => res(null));   // halaman yang menunggu worker berhenti menunggu
        const all = pool.workers.slice();
        if (pool.single) { try { all.push(await pool.single); } catch (e) { /* abaikan */ } }
        await Promise.all(all.map(w => w.terminate().catch(() => {})));
    }

    function wordBoxes(data) {
        const boxes = [];
        (data.blocks || []).forEach(b => (b.paragraphs || []).forEach(p => (p.lines || []).forEach(l => (l.words || []).forEach(w => boxes.push(w.bbox)))));
        return boxes;
    }

    function cropCanvas(src, r) {
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(r.x1 - r.x0)); c.height = Math.max(1, Math.round(r.y1 - r.y0));
        c.getContext('2d').drawImage(src, r.x0, r.y0, c.width, c.height, 0, 0, c.width, c.height);
        return c;
    }

    async function ocrPage(page, W, H) {
        if (ocrFailed) return null;
        const pool = await getOcr();
        if (stopped || !pool) return null;
        let canvas = null;
        const worker = await acquire(pool);
        if (!worker || pool.closed) return null;
        try {
            const scale = Math.min(OCR_SCALE, 2400 / Math.max(W, H));
            canvas = await Kit.renderPage(page, scale);
            const k = 1 / scale;
            let { data } = await worker.recognize(canvas, {}, { blocks: true });

            // hasil buruk (banyak baris pendek / titik-titik daftar isi): coba mode blok tunggal
            const q = PdfToWordCore.ocrQuality(data);
            if (q.needsRetry && !stopped) {
                if (!pool.single) pool.single = newWorker('6');
                const single = await pool.single;
                const d2 = (await single.recognize(canvas, {}, { blocks: true })).data;
                if (PdfToWordCore.ocrQuality(d2).good >= q.good * 0.9) data = d2;
            }

            // bagan/gambar dan kotak judul dari piksel halaman
            const ctx = canvas.getContext('2d');
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
            const gray = new Uint8Array(canvas.width * canvas.height);
            for (let i = 0, j = 0; i < gray.length; i++, j += 4) gray[i] = (img[j] * 77 + img[j + 1] * 150 + img[j + 2] * 29) >> 8;
            const found = PdfToWordCore.findFigureRegions(gray, canvas.width, canvas.height, wordBoxes(data));
            const ch = canvas.height;
            const regions = found.filter(r => r.kind === 'figure' && !(r.y1 < ch * 0.12 || r.y0 > ch * 0.9));
            const banners = found.filter(r => r.kind === 'banner');

            // teks di dalam kotak judul dibaca ulang khusus area kotak
            const boxBlocks = [];
            for (const bn of banners) {
                const ins = 4;
                const rect = { left: bn.x0 + ins, top: bn.y0 + ins, width: bn.x1 - bn.x0 - 2 * ins, height: bn.y1 - bn.y0 - 2 * ins };
                if (rect.width < 20 || rect.height < 10) continue;
                const d = (await worker.recognize(canvas, { rectangle: rect }, { blocks: true })).data;
                boxBlocks.push(...(d.blocks || []));
            }

            const inside = (it, list) => list.some(r => {
                const cx = (it.x + it.w / 2) / k, cy = (it.y - it.size * 0.3) / k;
                return cx >= r.x0 && cx <= r.x1 && cy >= r.y0 && cy <= r.y1;
            });
            const boxedItems = PdfToWordCore.ocrToItems({ blocks: boxBlocks }, k, { boxed: true, normalizeSizes: false });
            let items = PdfToWordCore.ocrToItems(data, k)
                .filter(it => !(boxedItems.length && inside(it, banners)))
                .filter(it => !inside(it, regions))
                .concat(boxedItems);

            const figures = [];
            if (hooksImages) {
                for (const r of regions) {
                    const pad = 6;
                    const b = { x0: Math.max(0, r.x0 - pad), y0: Math.max(0, r.y0 - pad), x1: Math.min(canvas.width, r.x1 + pad), y1: Math.min(ch, r.y1 + pad) };
                    const crop = cropCanvas(canvas, b);
                    try {
                        figures.push({
                            box: { x: b.x0 * k, y: b.y0 * k, w: (b.x1 - b.x0) * k, h: (b.y1 - b.y0) * k },
                            enc: { bytes: await canvasBytes(crop, 'image/jpeg', 0.88), ext: 'jpg' }
                        });
                    } finally { releaseCanvas(crop); }
                }
            }
            return { items, figures };
        } finally {
            release(pool, worker);
            releaseCanvas(canvas);
        }
    }

    // ---- konversi ----
    $('runBtn').addEventListener('click', () => {
        stopped = false;
        ocrFailed = false;
        flow.run('Membaca PDF...', convert, () => { stopped = true; stopOcr(); }).finally(stopOcr);
    });

    async function convert(ctx) {
        const options = {
            pageBreaks: $('optPageBreaks').checked,
            removeHeaderFooter: $('optHeaderFooter').checked,
            includeImages: $('optImages').checked,
            ocr: $('optOcr').checked
        };
        hooksImages = options.includeImages;
        setNote = t => ctx.progress(null, t);
        const doc = await Kit.openPdf(file);
        const n = doc.numPages, raw = new Array(n);
        // halaman scan selalu dirender sebagai cadangan, supaya hasil Word tidak pernah kosong
        const hooks = {
            encodeImage: options.includeImages ? encodeImage : null,
            renderPage,
            ocrPage: options.ocr ? ocrPage : null
        };
        try {
            // Halaman diproses beberapa sekaligus (sesuai jumlah worker OCR), hasil tetap urut
            let next = 1, done = 0, ocrCount = 0;
            const t0 = performance.now();
            const runner = async () => {
                while (next <= n) {
                    const i = next++;
                    const page = await doc.getPage(i);
                    const rp = await PdfToWordCore.collectPage(page, pdfjsLib, hooks);
                    page.cleanup();
                    raw[i - 1] = rp;
                    done++;
                    if (rp.ocr) ocrCount++;
                    const left = (performance.now() - t0) / 1000 / done * (n - done);
                    ctx.progress((done / n) * 84, `Halaman ${done} dari ${n}` + (ocrCount ? ', membaca teks dari gambar' : '') + (done >= 3 && left > 5 ? `. Sisa kira-kira ${Kit.formatDuration(left)}.` : '...'));
                    await ctx.tick();
                }
            };
            await Promise.all(Array.from({ length: Math.min(options.ocr ? workerCount() : 1, n) }, runner));
        } finally { doc.destroy(); }

        ctx.progress(88, 'Menyusun paragraf, daftar, dan tabel...');
        await ctx.tick();
        const model = PdfToWordCore.buildModel(raw, { ...options, includeImages: true });
        ctx.progress(94, 'Membuat file Word...');
        await ctx.tick();
        const title = Kit.baseName(file.name);
        const bytes = await PdfToWordCore.buildDocx(model, JSZip, { title });
        const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });

        const st = model.stats, notes = [];
        if (ocrFailed) notes.push('Pembaca teks gagal dimuat (perlu internet saat pertama kali), jadi halaman scan dimasukkan sebagai gambar.');
        if (st.ocrPages) notes.push(`${st.ocrPages} halaman dibaca dari gambar. Periksa ejaannya, terutama tulisan kecil, angka, dan tabel.`);
        if (st.scannedPages && !ocrFailed) notes.push(`${st.scannedPages} halaman dimasukkan sebagai gambar karena ${options.ocr ? 'tidak ada teks yang terbaca' : 'pembacaan teks dimatikan'}.`);
        notes.push('Rumus dan grafik vektor tidak ikut. Buka hasilnya di Word untuk memeriksa tata letak.');

        flow.result({
            title: 'Dokumen Word sudah jadi',
            lead: st.paragraphs ? 'Teksnya bisa langsung diedit di Word, Google Docs, atau WPS.' : 'Halaman dimasukkan sebagai gambar.',
            stats: [['Halaman', String(n)], ['Paragraf', Kit.formatNumber(st.paragraphs)], ['Tabel', String(st.tables)], ['Gambar', String(st.images)]],
            files: [{ blob, name: `${title}.docx` }],
            label: 'Unduh file Word',
            note: notes.join(' '),
            restart: 'Ubah PDF lain'
        });
    }
})();
