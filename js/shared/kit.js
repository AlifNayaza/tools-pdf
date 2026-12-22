// js/shared/kit.js - kerangka bersama semua halaman alat.
// Satu alur untuk semua: pilih file -> atur -> proses -> hasil.
// Halaman alat cukup memanggil Kit.flow({...}) dan mengisi bagian yang khusus.

(function () {
    'use strict';

    const PDFJS = '2.10.377';
    if (window.pdfjsLib) {
        pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS}/pdf.worker.min.js`;
    }

    const MB = 1024 * 1024;
    const $ = id => document.getElementById(id);

    /* ------------------------------ utilitas ------------------------------ */

    function el(tag, attrs, ...children) {
        const n = document.createElement(tag);
        Object.entries(attrs || {}).forEach(([k, v]) => {
            if (v == null || v === false) return;
            if (k === 'class') n.className = v;
            else if (k === 'html') n.innerHTML = v;          // hanya untuk markup tetap, bukan nama file
            else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
            else n.setAttribute(k, v === true ? '' : v);
        });
        children.flat().forEach(c => { if (c != null && c !== false) n.append(c); });
        return n;
    }
    const icon = name => el('i', { class: 'fas ' + name, 'aria-hidden': 'true' });

    function formatBytes(bytes) {
        if (!bytes) return '0 B';
        const u = ['B', 'KB', 'MB', 'GB'];
        const i = Math.min(u.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
        const v = bytes / Math.pow(1024, i);
        return v.toLocaleString('id-ID', { maximumFractionDigits: v < 10 && i > 0 ? 2 : (i > 1 ? 1 : 0) }) + ' ' + u[i];
    }
    const formatNumber = n => Number(n).toLocaleString('id-ID');

    function formatDuration(sec) {
        return sec < 60 ? `${Math.max(1, Math.round(sec))} detik` : `${Math.round(sec / 60)} menit`;
    }

    /** Nama file tanpa ekstensi, aman dipakai untuk unduhan. */
    function baseName(name) {
        return String(name).replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').trim() || 'dokumen';
    }

    /** Hindari nama kembar di dalam ZIP: foto.jpg, foto (2).jpg, ... */
    function uniqueNames(files) {
        const used = new Set();
        files.forEach(f => {
            const m = /^(.*?)(\.[^.]+)?$/.exec(f.name);
            let name = f.name, n = 2;
            while (used.has(name.toLowerCase())) name = `${m[1]} (${n++})${m[2] || ''}`;
            used.add(name.toLowerCase());
            f.name = name;
        });
        return files;
    }

    function toast(type, msg) { if (window.Toast && window.Toast[type]) window.Toast[type](msg); }

    // Jeda singkat agar layar sempat digambar ulang. MessageChannel tidak diperlambat saat tab di latar belakang.
    const channel = new MessageChannel();
    const waiting = [];
    channel.port1.onmessage = () => { const r = waiting.shift(); if (r) r(); };
    const tick = () => new Promise(r => { waiting.push(r); channel.port2.postMessage(0); });

    function download(blob, name) {
        const url = URL.createObjectURL(blob);
        const a = el('a', { href: url, download: name });
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    }

    async function zip(files, onProgress) {
        const z = new JSZip();
        files.forEach(f => z.file(f.name, f.blob));
        // PDF/JPG/PNG sudah terkompres: simpan apa adanya supaya cepat
        return z.generateAsync({ type: 'blob', compression: 'STORE' }, m => onProgress && onProgress(m.percent));
    }

    /* -------------------------------- PDF --------------------------------- */

    class UserError extends Error {}
    class Cancelled extends Error {}

    function explain(err) {
        if (err instanceof UserError) return err.message;
        const m = String((err && err.message) || err);
        const n = (err && err.name) || '';
        if (/password/i.test(n + m)) return 'PDF ini dikunci dengan password. Buka kuncinya dulu, lalu coba lagi.';
        if (/encrypt/i.test(n + m)) return 'PDF ini diproteksi dari pengeditan, jadi tidak bisa diproses.';
        if (/InvalidPDF|No PDF header|Failed to parse|Invalid PDF/i.test(n + m)) return 'File PDF rusak atau bukan PDF yang sah.';
        if (/memory|allocation|array buffer/i.test(m)) return 'Memori browser tidak cukup. Coba file yang lebih kecil atau kualitas yang lebih rendah.';
        if (/fetch|network|load/i.test(m) && !navigator.onLine) return 'Perlu koneksi internet untuk memuat modul pertama kali.';
        return m;
    }

    /** Buka PDF dengan PDF.js. editable: tolak PDF terenkripsi karena pdf-lib tidak bisa mengubahnya. */
    async function openPdf(file, opts) {
        const data = new Uint8Array(await file.arrayBuffer());
        const doc = await pdfjsLib.getDocument({
            data,
            cMapUrl: `https://unpkg.com/pdfjs-dist@${PDFJS}/cmaps/`,
            cMapPacked: true
        }).promise;
        if (opts && opts.editable && await doc.getPermissions()) {
            doc.destroy();
            throw new UserError('PDF ini diproteksi dari pengeditan, jadi tidak bisa diproses.');
        }
        return doc;
    }

    /** Render satu halaman ke kanvas baru. intent "print" tidak berhenti saat tab di latar belakang. */
    async function renderPage(page, scale) {
        const vp = page.getViewport({ scale });
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.floor(vp.width));
        c.height = Math.max(1, Math.floor(vp.height));
        const ctx = c.getContext('2d', { alpha: false });
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, c.width, c.height);
        await page.render({ canvasContext: ctx, viewport: vp, intent: 'print' }).promise;
        return c;
    }

    /** Miniatur halaman yang baru digambar saat terlihat, supaya PDF ratusan halaman tetap ringan. */
    function lazyThumbs(doc, size) {
        const queue = [];
        let running = false, stopped = false;
        const pump = async () => {
            if (running) return;
            running = true;
            while (queue.length && !stopped) {
                const { box, num } = queue.shift();
                try {
                    const page = await doc.getPage(num);
                    const vp = page.getViewport({ scale: 1 });
                    const c = await renderPage(page, (size * Math.min(2, window.devicePixelRatio || 1)) / Math.max(vp.width, vp.height));
                    c.setAttribute('aria-hidden', 'true');
                    if (!stopped) box.replaceChildren(c);
                    box.dispatchEvent(new CustomEvent('thumb', { bubbles: true }));
                } catch (e) {
                    box.replaceChildren(icon('fa-file-pdf'));
                }
                await tick();
            }
            running = false;
        };
        const io = new IntersectionObserver(entries => {
            entries.forEach(en => {
                if (!en.isIntersecting) return;
                io.unobserve(en.target);
                queue.push({ box: en.target, num: Number(en.target.dataset.page) });
            });
            pump();
        }, { rootMargin: '300px' });
        return {
            box(num) {
                const b = el('div', { class: 'thumb-img', 'data-page': num }, icon('fa-spinner fa-spin'));
                io.observe(b);
                return b;
            },
            stop() { stopped = true; io.disconnect(); }
        };
    }

    /** "1-5, 8, 11-" -> grup halaman. Mengembalikan { groups, pages, error }. */
    function parseRanges(text, max) {
        const groups = [];
        const parts = String(text).replace(/\s*[-–]\s*/g, '-').split(/[,;\s]+/).filter(Boolean);
        for (const p of parts) {
            const m = /^(\d+)?(-)?(\d+)?$/.exec(p);
            if (!m || (!m[1] && !m[3])) return { groups: [], pages: [], error: `"${p}" bukan nomor halaman yang benar. Contoh: 1-5, 8, 11-13` };
            let a = m[1] ? +m[1] : 1;
            let b = m[2] ? (m[3] ? +m[3] : max) : a;
            if (a > b) [a, b] = [b, a];
            if (a < 1 || b > max) return { groups: [], pages: [], error: `Halaman ${a < 1 ? a : b} tidak ada. PDF ini punya ${max} halaman.` };
            groups.push(Array.from({ length: b - a + 1 }, (_, i) => a + i));
        }
        return { groups, pages: [].concat(...groups), error: null };
    }

    /** [1,2,3,8] -> "1-3, 8" */
    function toRanges(pages) {
        const s = pages.slice().sort((a, b) => a - b), out = [];
        for (let i = 0; i < s.length; i++) {
            let j = i;
            while (s[j + 1] === s[j] + 1) j++;
            out.push(i === j ? String(s[i]) : `${s[i]}-${s[j]}`);
            i = j;
        }
        return out.join(', ');
    }

    /* ------------------------------- gambar ------------------------------- */

    function loadImage(file) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => {
                // SVG tanpa ukuran: beri ukuran wajar
                img.w = img.naturalWidth || 1024;
                img.h = img.naturalHeight || 1024;
                img.release = () => URL.revokeObjectURL(url);
                resolve(img);
            };
            img.onerror = () => { URL.revokeObjectURL(url); reject(new UserError(`"${file.name}" tidak bisa dibuka sebagai gambar.`)); };
            img.src = url;
        });
    }

    function canvas(w, h, fill) {
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w));
        c.height = Math.max(1, Math.round(h));
        if (fill) { const x = c.getContext('2d'); x.fillStyle = fill; x.fillRect(0, 0, c.width, c.height); }
        return c;
    }

    /** Gambar potongan sumber ke kanvas tujuan, diperkecil bertahap supaya tetap tajam. */
    function draw(target, src, s, d) {
        const ctx = target.getContext('2d');
        let cur = src, box = { ...s };
        while (box.w / 2 > d.w && box.h / 2 > d.h) {
            const half = canvas(box.w / 2, box.h / 2);
            const hx = half.getContext('2d');
            hx.imageSmoothingQuality = 'high';
            hx.drawImage(cur, box.x, box.y, box.w, box.h, 0, 0, half.width, half.height);
            cur = half;
            box = { x: 0, y: 0, w: half.width, h: half.height };
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(cur, box.x, box.y, box.w, box.h, d.x, d.y, d.w, d.h);
        return target;
    }

    function toBlob(c, type, quality) {
        return new Promise((resolve, reject) => c.toBlob(
            b => b ? resolve(b) : reject(new UserError('Gambar terlalu besar untuk browser ini. Coba ukuran yang lebih kecil.')), type, quality));
    }

    function hasAlpha(c) {
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        for (let i = 3; i < d.length; i += 4) if (d[i] < 250) return true;
        return false;
    }

    async function copyImage(blob) {
        try {
            let png = blob;
            if (blob.type !== 'image/png') {
                const img = await loadImage(blob);
                const c = canvas(img.w, img.h);
                c.getContext('2d').drawImage(img, 0, 0);
                img.release();
                png = await toBlob(c, 'image/png');
            }
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
            toast('success', 'Gambar disalin. Tempel dengan Ctrl+V.');
        } catch (e) {
            toast('warning', 'Browser ini tidak mengizinkan menyalin gambar. Gunakan tombol Unduh.');
        }
    }

    /* ---------------------------- urutkan daftar --------------------------- */

    /** Seret lewat pegangan (.drag-handle), bisa mouse maupun sentuh. onOrder menerima urutan data-id baru. */
    function sortable(list, onOrder) {
        list.addEventListener('pointerdown', e => {
            const handle = e.target.closest('.drag-handle');
            const row = handle && handle.closest('[data-id]');
            if (!row || e.button > 0) return;
            e.preventDefault();
            row.classList.add('dragging');
            const move = ev => {
                const over = document.elementFromPoint(ev.clientX, ev.clientY);
                const t = over && over.closest('[data-id]');
                if (ev.clientY < 110) window.scrollBy(0, -14);
                else if (ev.clientY > window.innerHeight - 90) window.scrollBy(0, 14);
                if (!t || t === row || t.parentNode !== list) return;
                const rows = [...list.children];
                if (rows.indexOf(row) < rows.indexOf(t)) t.after(row); else t.before(row);
            };
            const up = () => {
                document.removeEventListener('pointermove', move);
                document.removeEventListener('pointerup', up);
                document.removeEventListener('pointercancel', up);
                row.classList.remove('dragging');
                onOrder([...list.children].map(r => r.dataset.id));
            };
            document.addEventListener('pointermove', move);
            document.addEventListener('pointerup', up);
            document.addEventListener('pointercancel', up);
        });
    }

    /** Pindahkan item array sebanyak delta posisi. */
    function moveItem(arr, index, delta) {
        const to = index + delta;
        if (to < 0 || to >= arr.length) return false;
        arr.splice(to, 0, arr.splice(index, 1)[0]);
        return true;
    }

    /* -------------------------------- alur --------------------------------- */

    const KINDS = {
        pdf: { ext: ['pdf'], label: 'PDF', icon: 'fa-file-pdf' },
        image: { ext: ['jpg', 'jpeg', 'png', 'webp'], label: 'JPG, PNG, atau WEBP', icon: 'fa-image' },
        imageSvg: { ext: ['jpg', 'jpeg', 'png', 'webp', 'svg', 'gif', 'bmp', 'avif'], label: 'gambar', icon: 'fa-image' }
    };

    function flow(cfg) {
        const kind = KINDS[cfg.kind] || null;
        const maxSize = (cfg.maxMB || 100) * MB;
        const stages = { upload: $('stageUpload'), setup: $('stageSetup'), work: $('stageWork'), result: $('stageResult') };
        const input = $('fileInput'), drop = $('dropArea'), bar = $('fileBar'), alertBox = $('stageAlert');
        const statusText = $('workStatus'), fill = $('workFill'), meter = $('workMeter'), cancelBtn = $('workCancel');
        let stage = 'upload', busy = false;

        /* --- pindah tahap --- */
        function setStage(name, opts) {
            stage = name;
            document.body.dataset.stage = name;
            Object.entries(stages).forEach(([k, s]) => { if (s) s.hidden = k !== name; });
            if (bar) bar.hidden = name === 'upload' || !bar.childElementCount;
            const order = ['upload', 'setup', 'result'];
            const at = order.indexOf(name === 'work' ? 'setup' : name);
            document.querySelectorAll('.stepper li').forEach(li => {
                const i = order.indexOf(li.dataset.stage);
                li.classList.toggle('done', i < at);
                if (i === at) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
            });
            if (name !== 'setup') showAlert(null);
            if (!(opts && opts.keepScroll)) {
                const top = document.querySelector('.stepper').getBoundingClientRect().top;
                if (top < 80 || top > window.innerHeight * 0.6) window.scrollBy({ top: top - 96, behavior: 'smooth' });
            }
            if (name === 'result') { const h = stages.result.querySelector('h2'); if (h) h.focus({ preventScroll: true }); }
        }

        function showAlert(type, msg) {
            if (!alertBox) return;
            alertBox.hidden = !type;
            alertBox.className = 'alert alert-' + (type || 'info');
            alertBox.replaceChildren(...(type ? [icon(type === 'error' ? 'fa-circle-exclamation' : 'fa-circle-info'), typeof msg === 'string' ? el('p', {}, msg) : msg] : []));
        }

        function fail(err) {
            const msg = explain(err);
            if (!(err instanceof UserError)) console.warn(err);
            showAlert('error', msg);
        }

        /* --- menerima file --- */
        function check(file) {
            const ext = (/\.([^.]+)$/.exec(file.name) || [])[1];
            const okExt = ext && kind.ext.includes(ext.toLowerCase());
            const okMime = cfg.kind === 'pdf' ? file.type === 'application/pdf' : kind.ext.some(e => file.type === 'image/' + e.replace('jpg', 'jpeg'));
            if (!okExt && !okMime) return `"${file.name}" bukan ${kind.label}.`;
            if (!file.size) return `"${file.name}" kosong.`;
            if (file.size > maxSize) return `"${file.name}" terlalu besar (${formatBytes(file.size)}). Maksimal ${formatBytes(maxSize)}.`;
            return null;
        }

        async function receive(list) {
            if (busy || stage === 'work') return;
            let files = Array.from(list);
            if (!files.length) return;
            const bad = [];
            files = files.filter(f => { const e = check(f); if (e) bad.push(e); return !e; });
            if (!cfg.multiple && files.length > 1) {
                toast('info', 'Alat ini memproses satu file. File pertama yang dipakai.');
                files = files.slice(0, 1);
            }
            showAlert(bad.length ? 'error' : null, bad.join(' '));
            if (!files.length) return;
            busy = true;
            drop.classList.add('loading');
            try {
                await cfg.onFiles(files);
                if (stage === 'upload' && !cfg.noSetup) setStage('setup');
                if (bad.length) showAlert('error', bad.join(' '));
            } catch (err) {
                fail(err);
            } finally {
                busy = false;
                drop.classList.remove('loading');
            }
        }

        if (input) {
            input.addEventListener('change', () => { const f = Array.from(input.files); input.value = ''; receive(f); });
            let depth = 0;
            const hasFiles = e => e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
            window.addEventListener('dragenter', e => { if (hasFiles(e)) { depth++; document.body.classList.add('dropping'); } });
            window.addEventListener('dragleave', e => { if (hasFiles(e) && --depth <= 0) { depth = 0; document.body.classList.remove('dropping'); } });
            window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
            window.addEventListener('drop', e => {
                if (!hasFiles(e)) return;
                e.preventDefault();
                depth = 0;
                document.body.classList.remove('dropping');
                if (stage === 'result') reset();
                receive(e.dataTransfer.files);
            });
            window.addEventListener('paste', e => {
                const t = e.target;
                if (t && (t.isContentEditable || /^(INPUT|TEXTAREA)$/.test(t.tagName))) return;
                const files = e.clipboardData ? Array.from(e.clipboardData.files) : [];
                if (!files.length) return;
                if (stage === 'result') reset();
                receive(files);
            });
        }

        const pick = () => input.click();

        /** Baris ringkas file terpilih + tombol ganti. */
        function fileBar(name, meta) {
            bar.replaceChildren(
                el('span', { class: 'file-bar-icon' }, icon(kind.icon)),
                el('span', { class: 'file-bar-text' }, el('strong', { title: name }, name), el('span', {}, meta)),
                el('button', { type: 'button', class: 'btn btn-sm', onclick: pick }, icon('fa-arrows-rotate'), 'Ganti file')
            );
            bar.hidden = stage === 'upload';
        }

        /* --- memproses --- */
        function progress(pct, text) {
            if (pct != null) {
                fill.style.width = pct + '%';
                meter.setAttribute('aria-valuenow', Math.round(pct));
            }
            if (text) statusText.textContent = text;
        }
        async function run(text, fn, onCancel) {
            if (busy) return;
            busy = true;
            const from = stage;
            // penanda batal milik proses ini saja, supaya sisa proses lama tidak mengganggu proses baru
            let cancelled = false, abort;
            const aborted = new Promise((_, no) => { abort = no; });
            const ctx = {
                progress: (pct, msg) => { if (!cancelled) progress(pct, msg); },
                async tick() { await tick(); if (cancelled) throw new Cancelled(); }
            };
            cancelBtn.onclick = () => { cancelled = true; if (onCancel) onCancel(); abort(new Cancelled()); };
            progress(0, text);
            setStage('work');
            try {
                await ctx.tick();
                await Promise.race([fn(ctx), aborted]);      // batal langsung terasa, tidak menunggu langkah berat selesai
            } catch (err) {
                busy = false;
                setStage(from === 'result' ? 'setup' : from);
                if (err instanceof Cancelled) toast('info', 'Proses dibatalkan.');
                else fail(err);
            } finally {
                busy = false;
            }
        }

        /* --- hasil --- */
        // r: { title, lead, stats:[[label, nilai, 'good'?]], note, body, files:[{blob,name}], zipName, label, extra:[node], again }
        function result(r) {
            const files = r.files ? uniqueNames(r.files) : [];
            const box = stages.result;
            const actions = el('div', { class: 'result-actions' });
            if (files.length === 1) {
                actions.append(el('button', { type: 'button', class: 'btn btn-go btn-lg', id: 'downloadBtn', onclick: () => download(files[0].blob, files[0].name) },
                    icon('fa-download'), r.label || 'Unduh', el('span', { class: 'btn-meta' }, formatBytes(files[0].blob.size))));
            } else if (files.length > 1) {
                const total = files.reduce((n, f) => n + f.blob.size, 0);
                const b = el('button', { type: 'button', class: 'btn btn-go btn-lg', id: 'downloadBtn' },
                    icon('fa-file-zipper'), r.label || `Unduh semua (${files.length} file, ZIP)`, el('span', { class: 'btn-meta' }, formatBytes(total)));
                b.addEventListener('click', async () => {
                    b.disabled = true;
                    try { download(await zip(files), r.zipName); } catch (e) { toast('error', explain(e)); }
                    b.disabled = false;
                });
                actions.append(b);
            }
            (r.extra || []).forEach(n => actions.append(n));

            box.replaceChildren(
                el('div', { class: 'result-head' },
                    el('span', { class: 'result-check' }, icon(r.icon || 'fa-check')),
                    el('div', {}, el('h2', { tabindex: '-1' }, r.title), r.lead ? el('p', {}, r.lead) : null)),
                r.stats ? el('dl', { class: 'stats' }, r.stats.map(([k, v, good]) => el('div', { class: good ? 'stat stat-' + good : 'stat' }, el('dt', {}, k), el('dd', {}, v)))) : '',
                actions,
                files.length === 1 ? el('p', { class: 'result-file' }, files[0].name) : '',
                r.note ? el('div', { class: 'alert alert-info' }, icon('fa-circle-info'), typeof r.note === 'string' ? el('p', {}, r.note) : r.note) : '',
                r.body || '',
                el('div', { class: 'result-again' },
                    r.again === false ? null : el('button', { type: 'button', class: 'btn', onclick: () => setStage('setup') }, icon(r.againIcon || 'fa-sliders'), r.again || 'Ubah pengaturan'),
                    el('button', { type: 'button', class: 'btn', id: 'restartBtn', onclick: reset }, icon('fa-plus'), r.restart || 'Proses file lain'))
            );
            setStage('result');
        }

        function reset() {
            if (stage === 'work') return;
            if (cfg.onReset) cfg.onReset();
            if (bar) bar.replaceChildren();
            setStage(cfg.start || 'upload');
        }

        setStage(cfg.start || 'upload', { keepScroll: true });
        return { setStage, showAlert, fileBar, run, result, reset, pick, fail, receive, get stage() { return stage; } };
    }

    /** Nilai radio terpilih, dan pemantau perubahan. */
    const radio = name => { const r = document.querySelector(`input[name="${name}"]:checked`); return r && r.value; };
    const onRadio = (name, fn) => document.querySelectorAll(`input[name="${name}"]`).forEach(r => r.addEventListener('change', () => fn(r.value)));

    window.Kit = {
        $, el, icon, formatBytes, formatNumber, formatDuration, baseName, uniqueNames, toast, tick, download, zip,
        UserError, explain, openPdf, renderPage, lazyThumbs, parseRanges, toRanges,
        loadImage, canvas, draw, toBlob, hasAlpha, copyImage, sortable, moveItem, flow, radio, onRadio
    };
})();
