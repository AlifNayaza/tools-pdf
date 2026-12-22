// js/tools/pdf-to-images.js - ubah halaman PDF menjadi JPG/PNG
(function () {
    'use strict';
    const { $, el, icon } = Kit;
    const runBtn = $('runBtn'), pagesInput = $('pagesInput'), hint = $('pagesHint');
    const MAX_SIDE = 16000, MAX_AREA = 120e6;     // batas aman kanvas browser
    let file = null, doc = null, first = null, sel = null;

    const flow = Kit.flow({
        kind: 'pdf',
        async onFiles([f]) {
            const d = await Kit.openPdf(f);
            clear();
            file = f; doc = d;
            first = (await d.getPage(1)).getViewport({ scale: 1 });
            pagesInput.value = '';
            flow.fileBar(f.name, `${d.numPages} halaman · ${Kit.formatBytes(f.size)}`);
            update();
            flow.setStage('setup');
        },
        onReset: clear
    });

    function clear() { if (doc) doc.destroy(); doc = file = null; }

    const scaleFor = (vp, dpi) => Math.min(dpi / 72, MAX_SIDE / Math.max(vp.width, vp.height), Math.sqrt(MAX_AREA / (vp.width * vp.height)));

    function update() {
        if (!doc) return;
        const text = pagesInput.value.trim();
        sel = text ? Kit.parseRanges(text, doc.numPages) : { pages: Array.from({ length: doc.numPages }, (_, i) => i + 1), error: null };
        sel.pages = [...new Set(sel.pages)];
        const s = scaleFor(first, +Kit.radio('dpi'));
        hint.classList.toggle('field-error', !!sel.error);
        hint.textContent = sel.error || (text ? `${sel.pages.length} halaman dipilih.` : `Kosongkan untuk semua ${doc.numPages} halaman. Contoh: 1-3, 7`);
        $('sizeHint').textContent = `Halaman 1 akan berukuran ${Kit.formatNumber(Math.floor(first.width * s))} × ${Kit.formatNumber(Math.floor(first.height * s))} piksel.`;
        const fmt = Kit.radio('format') === 'png' ? 'PNG' : 'JPG';
        runBtn.disabled = !!sel.error || !sel.pages.length;
        runBtn.lastElementChild.textContent = sel.error ? 'Periksa nomor halaman' : `Ubah ${sel.pages.length} halaman ke ${fmt}`;
    }
    pagesInput.addEventListener('input', update);
    Kit.onRadio('dpi', update);
    Kit.onRadio('format', update);

    runBtn.addEventListener('click', () => flow.run('Menyiapkan...', async ctx => {
        const png = Kit.radio('format') === 'png', dpi = +Kit.radio('dpi');
        const base = Kit.baseName(file.name), pad = String(doc.numPages).length;
        const files = [], cards = [];
        for (let i = 0; i < sel.pages.length; i++) {
            const n = sel.pages[i];
            ctx.progress((i / sel.pages.length) * 100, `Mengubah halaman ${n} (${i + 1} dari ${sel.pages.length})...`);
            await ctx.tick();
            const page = await doc.getPage(n);
            const c = await Kit.renderPage(page, scaleFor(page.getViewport({ scale: 1 }), dpi));
            const blob = await Kit.toBlob(c, png ? 'image/png' : 'image/jpeg', 0.92);
            const f = { blob, name: `${base} - ${String(n).padStart(pad, '0')}.${png ? 'png' : 'jpg'}` };
            files.push(f);
            // pratinjau kecil, bukan gambar penuh, supaya halaman hasil tetap ringan
            const k = 240 / Math.max(c.width, c.height);
            const mini = Kit.draw(Kit.canvas(c.width * k, c.height * k), c, { x: 0, y: 0, w: c.width, h: c.height }, { x: 0, y: 0, w: c.width * k, h: c.height * k });
            cards.push(el('button', { type: 'button', class: 'thumb', 'aria-label': `Unduh halaman ${n}`, onclick: () => Kit.download(f.blob, f.name) },
                el('span', { class: 'thumb-img' }, mini),
                el('span', { class: 'thumb-no' }, String(n)),
                el('span', { class: 'thumb-meta' }, icon('fa-download'), Kit.formatBytes(blob.size))));
            c.width = c.height = 0;
            page.cleanup();
        }
        flow.result({
            title: files.length === 1 ? 'Gambar sudah jadi' : `${files.length} gambar sudah jadi`,
            lead: 'Unduh semuanya sekaligus, atau klik satu gambar di bawah untuk mengunduh halaman itu saja.',
            stats: [['Format', png ? 'PNG' : 'JPG'], ['Resolusi', `${dpi} DPI`], ['Total ukuran', Kit.formatBytes(files.reduce((n, f) => n + f.blob.size, 0))]],
            files, zipName: `${base} (gambar).zip`,
            label: files.length === 1 ? 'Unduh gambar' : null,
            body: el('div', { class: 'thumb-grid thumb-grid-scroll' }, cards),
            restart: 'Ubah PDF lain'
        });
    }));
})();
