// js/tools/pdf-rotate.js - putar halaman PDF secara permanen
(function () {
    'use strict';
    const { $, el, icon } = Kit;
    const grid = $('pageGrid'), runBtn = $('runBtn');
    let file = null, doc = null, thumbs = null, angles = [];

    const flow = Kit.flow({
        kind: 'pdf',
        async onFiles([f]) {
            const d = await Kit.openPdf(f, { editable: true });
            clear();
            file = f; doc = d;
            angles = new Array(d.numPages).fill(0);
            flow.fileBar(f.name, `${d.numPages} halaman · ${Kit.formatBytes(f.size)}`);
            thumbs = Kit.lazyThumbs(doc, 170);
            grid.replaceChildren(...angles.map((_, i) => el('div', { class: 'thumb thumb-rotate', 'data-i': i },
                thumbs.box(i + 1),
                el('span', { class: 'thumb-no' }, String(i + 1)),
                el('span', { class: 'thumb-actions' },
                    el('button', { type: 'button', class: 'btn btn-icon', 'data-turn': -90, 'aria-label': `Putar halaman ${i + 1} ke kiri` }, icon('fa-rotate-left')),
                    el('button', { type: 'button', class: 'btn btn-icon', 'data-turn': 90, 'aria-label': `Putar halaman ${i + 1} ke kanan` }, icon('fa-rotate-right'))))));
            update();
            flow.setStage('setup');
        },
        onReset: clear
    });

    function clear() {
        if (thumbs) thumbs.stop();
        if (doc) doc.destroy();
        thumbs = doc = file = null;
        angles = [];
        grid.replaceChildren();
    }

    // Sudut disimpan tanpa dibatasi 0-359 agar animasi selalu berputar ke arah yang benar
    function turn(i, delta) {
        angles[i] += delta;
        grid.children[i].querySelector('.thumb-img').style.transform = `rotate(${angles[i]}deg)`;
    }
    const net = a => ((a % 360) + 360) % 360;

    function update() {
        const n = angles.filter(net).length;
        [...grid.children].forEach((c, i) => c.classList.toggle('changed', !!net(angles[i])));
        runBtn.disabled = !n;
        runBtn.lastElementChild.textContent = n ? `Simpan ${n} halaman yang diputar` : 'Putar halaman dulu';
        $('resetTurn').disabled = !n;
    }

    grid.addEventListener('click', e => {
        const b = e.target.closest('[data-turn]');
        if (!b) return;
        turn(+b.closest('.thumb').dataset.i, +b.dataset.turn);
        update();
    });
    document.querySelectorAll('[data-all]').forEach(b => b.addEventListener('click', () => {
        angles.forEach((_, i) => turn(i, +b.dataset.all));
        update();
    }));
    $('resetTurn').addEventListener('click', () => { angles.forEach((a, i) => turn(i, -a)); update(); });

    runBtn.addEventListener('click', () => flow.run('Membaca PDF...', async ctx => {
        const pdf = await PDFLib.PDFDocument.load(await file.arrayBuffer());
        ctx.progress(50, 'Memutar halaman...');
        await ctx.tick();
        let n = 0;
        pdf.getPages().forEach((p, i) => {
            const a = net(angles[i]);
            if (a) { p.setRotation(PDFLib.degrees(net(p.getRotation().angle + a))); n++; }
        });
        ctx.progress(75, 'Menyimpan PDF...');
        await ctx.tick();
        const blob = new Blob([await pdf.save()], { type: 'application/pdf' });
        flow.result({
            title: 'Halaman sudah diputar',
            lead: 'Arah halaman tersimpan permanen, jadi tampil benar di semua aplikasi.',
            stats: [['Halaman diputar', `${n} dari ${angles.length}`], ['Ukuran', Kit.formatBytes(blob.size)]],
            files: [{ blob, name: `${Kit.baseName(file.name)} (diputar).pdf` }],
            label: 'Unduh PDF',
            restart: 'Putar PDF lain'
        });
    }));
})();
