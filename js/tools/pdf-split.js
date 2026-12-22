// js/tools/pdf-split.js - ambil atau pisahkan halaman PDF
(function () {
    'use strict';
    const { $, el } = Kit;
    const grid = $('pageGrid'), rangeInput = $('rangeInput'), runBtn = $('runBtn'), hint = $('rangeHint');
    let file = null, doc = null, thumbs = null, total = 0;
    let sel = { groups: [], pages: [], error: null };

    const flow = Kit.flow({
        kind: 'pdf',
        async onFiles([f]) {
            const d = await Kit.openPdf(f, { editable: true });
            clear();
            file = f; doc = d; total = d.numPages;
            flow.fileBar(f.name, `${total} halaman · ${Kit.formatBytes(f.size)}`);
            buildGrid();
            rangeInput.value = '';
            fromText();
            flow.setStage('setup');
        },
        onReset: clear
    });

    function clear() {
        if (thumbs) thumbs.stop();
        if (doc) doc.destroy();
        thumbs = doc = file = null;
        grid.replaceChildren();
    }

    function buildGrid() {
        thumbs = Kit.lazyThumbs(doc, 170);
        const frag = document.createDocumentFragment();
        for (let i = 1; i <= total; i++) {
            frag.append(el('button', { type: 'button', class: 'thumb', 'data-n': i, 'aria-pressed': 'false', 'aria-label': `Halaman ${i}` },
                thumbs.box(i), el('span', { class: 'thumb-no' }, String(i))));
        }
        grid.replaceChildren(frag);
    }

    // Satu sumber kebenaran: teks rentang. Klik halaman menulis ulang teksnya.
    function fromText() {
        sel = Kit.parseRanges(rangeInput.value, total);
        const on = new Set(sel.pages);
        grid.querySelectorAll('.thumb').forEach(t => t.setAttribute('aria-pressed', String(on.has(+t.dataset.n))));
        update();
    }
    function setPages(pages) { rangeInput.value = Kit.toRanges(pages); fromText(); }

    grid.addEventListener('click', e => {
        const t = e.target.closest('.thumb');
        if (!t) return;
        const s = new Set(sel.pages), n = +t.dataset.n;
        if (s.has(n)) s.delete(n); else s.add(n);
        setPages([...s]);
    });
    rangeInput.addEventListener('input', fromText);
    document.querySelectorAll('[data-pick]').forEach(b => b.addEventListener('click', () => {
        const all = Array.from({ length: total }, (_, i) => i + 1);
        setPages({ all, none: [], odd: all.filter(n => n % 2), even: all.filter(n => n % 2 === 0) }[b.dataset.pick]);
    }));
    Kit.onRadio('mode', update);

    function update() {
        const mode = Kit.radio('mode'), n = sel.pages.length;
        rangeInput.setAttribute('aria-invalid', String(!!sel.error));
        hint.classList.toggle('field-error', !!sel.error);
        hint.textContent = sel.error || (n ? `${n} dari ${total} halaman dipilih.` : 'Klik halaman di bawah, atau tulis nomornya. Contoh: 1-5, 8, 11-13');
        runBtn.disabled = !n || !!sel.error;
        const count = mode === 'one' ? 1 : mode === 'each' ? new Set(sel.pages).size : sel.groups.length;
        runBtn.lastElementChild.textContent = !n || sel.error ? 'Pilih halaman dulu' : `Ambil ${n} halaman menjadi ${count} PDF`;
    }

    runBtn.addEventListener('click', () => flow.run('Membaca PDF...', async ctx => {
        const mode = Kit.radio('mode'), base = Kit.baseName(file.name);
        const uniq = [...new Set(sel.pages)];
        const parts = mode === 'one' ? [uniq] : mode === 'each' ? uniq.map(p => [p]) : sel.groups;
        const pad = String(total).length;
        const num = n => String(n).padStart(pad, '0');
        const src = await PDFLib.PDFDocument.load(await file.arrayBuffer());
        const files = [];
        for (let i = 0; i < parts.length; i++) {
            const pages = parts[i];
            ctx.progress(5 + (i / parts.length) * 90, `Membuat file ${i + 1} dari ${parts.length}...`);
            await ctx.tick();
            const out = await PDFLib.PDFDocument.create();
            (await out.copyPages(src, pages.map(p => p - 1))).forEach(p => out.addPage(p));
            const range = pages.length === 1 ? num(pages[0]) : `${num(pages[0])}-${num(pages[pages.length - 1])}`;
            const name = mode === 'one' ? `${base} (halaman ${Kit.toRanges(pages).slice(0, 40)}).pdf` : `${base} - ${range}.pdf`;
            files.push({ blob: new Blob([await out.save()], { type: 'application/pdf' }), name });
        }
        flow.result({
            title: 'Halaman sudah dipisahkan',
            lead: files.length === 1 ? `${uniq.length} halaman dalam satu PDF baru. File asli tidak berubah.` : `${files.length} PDF terpisah. File asli tidak berubah.`,
            stats: [['Halaman diambil', `${uniq.length} dari ${total}`], ['File dibuat', String(files.length)], ['Total ukuran', Kit.formatBytes(files.reduce((n, f) => n + f.blob.size, 0))]],
            files, zipName: `${base} (terpisah).zip`,
            label: files.length === 1 ? 'Unduh PDF' : null,
            restart: 'Pisahkan PDF lain'
        });
    }));
})();
