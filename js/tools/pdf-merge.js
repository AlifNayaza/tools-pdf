// js/tools/pdf-merge.js - gabung beberapa PDF sesuai urutan daftar
(function () {
    'use strict';
    const { $, el, icon } = Kit;
    const list = $('fileList'), runBtn = $('runBtn');
    let items = [], uid = 0;

    const flow = Kit.flow({
        kind: 'pdf', multiple: true, maxMB: 200,
        async onFiles(files) {
            const problems = [];
            for (const file of files) {
                try {
                    const doc = await Kit.openPdf(file, { editable: true });
                    const page = await doc.getPage(1);
                    const vp = page.getViewport({ scale: 1 });
                    const thumb = await Kit.renderPage(page, 140 / Math.max(vp.width, vp.height));
                    items.push({ id: String(++uid), file, pages: doc.numPages, thumb });
                    doc.destroy();
                } catch (e) {
                    problems.push(`"${file.name}": ${Kit.explain(e)}`);
                }
            }
            if (!items.length) throw new Kit.UserError(problems.join(' '));
            render();
            if (problems.length) setTimeout(() => flow.showAlert('error', problems.join(' ')));
        },
        onReset() { items = []; render(); }
    });

    function render() {
        list.replaceChildren(...items.map((it, i) => el('li', { class: 'file-row', 'data-id': it.id },
            el('span', { class: 'drag-handle', title: 'Seret untuk mengubah urutan', 'aria-hidden': 'true' }, icon('fa-grip-vertical')),
            el('span', { class: 'file-row-no' }, String(i + 1)),
            el('span', { class: 'file-row-thumb' }, it.thumb),
            el('span', { class: 'file-row-text' }, el('strong', { title: it.file.name }, it.file.name), el('span', {}, `${it.pages} halaman · ${Kit.formatBytes(it.file.size)}`)),
            el('span', { class: 'file-row-actions' },
                el('button', { type: 'button', class: 'btn btn-icon', 'aria-label': `Naikkan ${it.file.name}`, disabled: i === 0, onclick: () => shift(i, -1) }, icon('fa-arrow-up')),
                el('button', { type: 'button', class: 'btn btn-icon', 'aria-label': `Turunkan ${it.file.name}`, disabled: i === items.length - 1, onclick: () => shift(i, 1) }, icon('fa-arrow-down')),
                el('button', { type: 'button', class: 'btn btn-icon btn-danger', 'aria-label': `Hapus ${it.file.name}`, onclick: () => remove(i) }, icon('fa-trash'))))));
        const pages = items.reduce((n, it) => n + it.pages, 0);
        $('summary').textContent = items.length < 2
            ? 'Tambahkan minimal satu PDF lagi untuk digabung.'
            : `${items.length} PDF, total ${pages} halaman. Urutan dari atas ke bawah.`;
        runBtn.disabled = items.length < 2;
        runBtn.lastElementChild.textContent = items.length < 2 ? 'Gabungkan PDF' : `Gabungkan ${items.length} PDF`;
    }

    function shift(i, d) { if (Kit.moveItem(items, i, d)) render(); }
    function remove(i) { items.splice(i, 1); if (items.length) render(); else flow.reset(); }

    Kit.sortable(list, ids => { items = ids.map(id => items.find(it => it.id === id)); render(); });
    $('addBtn').addEventListener('click', flow.pick);
    $('sortBtn').addEventListener('click', () => {
        items.sort((a, b) => a.file.name.localeCompare(b.file.name, 'id', { numeric: true }));
        render();
    });

    runBtn.addEventListener('click', () => flow.run('Menyiapkan...', async ctx => {
        const out = await PDFLib.PDFDocument.create();
        for (let i = 0; i < items.length; i++) {
            ctx.progress((i / items.length) * 90, `Menggabungkan ${i + 1} dari ${items.length}: ${items[i].file.name}`);
            await ctx.tick();
            const src = await PDFLib.PDFDocument.load(await items[i].file.arrayBuffer());
            (await out.copyPages(src, src.getPageIndices())).forEach(p => out.addPage(p));
        }
        ctx.progress(94, 'Menyimpan PDF...');
        await ctx.tick();
        const blob = new Blob([await out.save()], { type: 'application/pdf' });
        flow.result({
            title: 'PDF sudah digabung',
            lead: `${items.length} file menjadi satu dokumen.`,
            stats: [['File digabung', String(items.length)], ['Total halaman', String(out.getPageCount())], ['Ukuran', Kit.formatBytes(blob.size)]],
            files: [{ blob, name: `${Kit.baseName(items[0].file.name)} (gabungan).pdf` }],
            label: 'Unduh PDF gabungan',
            restart: 'Gabung PDF lain'
        });
    }));
})();
