// js/tools/pdf-to-long-image.js - sambung semua halaman PDF menjadi gambar vertikal
(function () {
    'use strict';
    const { $, el, icon } = Kit;
    const runBtn = $('runBtn');
    // Banyak aplikasi (termasuk browser) menolak gambar yang lebih tinggi dari ini, jadi hasil dibagi otomatis
    const MAX_H = 30000, MAX_AREA = 60e6;
    let file = null, doc = null, sizes = [];

    const flow = Kit.flow({
        kind: 'pdf',
        async onFiles([f]) {
            const d = await Kit.openPdf(f);
            clear();
            file = f; doc = d; sizes = [];
            for (let i = 1; i <= d.numPages; i++) {
                const v = (await d.getPage(i)).getViewport({ scale: 1 });
                sizes.push({ w: v.width, h: v.height });
            }
            flow.fileBar(f.name, `${d.numPages} halaman · ${Kit.formatBytes(f.size)}`);
            update();
            flow.setStage('setup');
        },
        onReset: clear
    });

    function clear() { if (doc) doc.destroy(); doc = file = null; }

    /** Bagi halaman menjadi beberapa gambar yang masih aman dibuka. */
    function plan() {
        const width = +Kit.radio('width'), gap = +Kit.radio('gap');
        const maxH = Math.min(MAX_H, Math.floor(MAX_AREA / width));
        const parts = [];
        let cur = null;
        sizes.forEach((s, i) => {
            const h = Math.min(maxH, Math.round(s.h * width / s.w));
            if (!cur || cur.h + gap + h > maxH) parts.push(cur = { pages: [], h: 0 });
            if (cur.pages.length) cur.h += gap;
            cur.pages.push({ n: i + 1, y: cur.h, h });
            cur.h += h;
        });
        return { width, parts };
    }

    function update() {
        if (!doc) return;
        const { width, parts } = plan();
        $('planHint').textContent = parts.length === 1
            ? `Hasil: 1 gambar, ${Kit.formatNumber(width)} × ${Kit.formatNumber(parts[0].h)} piksel.`
            : `Hasil: ${parts.length} gambar berurutan. PDF ini terlalu panjang untuk satu gambar yang bisa dibuka di semua aplikasi.`;
        runBtn.lastElementChild.textContent = parts.length === 1 ? 'Buat gambar panjang' : `Buat ${parts.length} gambar panjang`;
    }
    ['width', 'gap', 'format'].forEach(n => Kit.onRadio(n, update));

    runBtn.addEventListener('click', () => flow.run('Menyiapkan...', async ctx => {
        const png = Kit.radio('format') === 'png';
        const { width, parts } = plan();
        const base = Kit.baseName(file.name), files = [], views = [];
        let done = 0;
        for (let p = 0; p < parts.length; p++) {
            const part = parts[p];
            const master = Kit.canvas(width, part.h, '#ffffff');
            const mctx = master.getContext('2d');
            for (const pg of part.pages) {
                ctx.progress((done / sizes.length) * 95, `Menyusun halaman ${pg.n} dari ${sizes.length}...`);
                await ctx.tick();
                const page = await doc.getPage(pg.n);
                const c = await Kit.renderPage(page, width / sizes[pg.n - 1].w);
                mctx.drawImage(c, 0, pg.y, width, pg.h);
                c.width = c.height = 0;
                page.cleanup();
                done++;
            }
            ctx.progress((done / sizes.length) * 95, 'Menyimpan gambar...');
            await ctx.tick();
            const blob = await Kit.toBlob(master, png ? 'image/png' : 'image/jpeg', 0.9);
            master.width = master.height = 0;
            const f = { blob, name: `${base} (panjang${parts.length > 1 ? ' ' + (p + 1) : ''}).${png ? 'png' : 'jpg'}` };
            files.push(f);
            const first = part.pages[0].n, last = part.pages[part.pages.length - 1].n;
            views.push(el('figure', { class: 'long-view' },
                el('figcaption', {}, el('strong', {}, parts.length > 1 ? `Gambar ${p + 1}: halaman ${first}-${last}` : 'Pratinjau'),
                    el('span', {}, `${Kit.formatNumber(width)} × ${Kit.formatNumber(part.h)} piksel · ${Kit.formatBytes(blob.size)}`),
                    parts.length > 1 ? el('button', { type: 'button', class: 'btn btn-sm', onclick: () => Kit.download(f.blob, f.name) }, icon('fa-download'), 'Unduh') : null),
                el('div', { class: 'long-scroll', tabindex: '0', role: 'group', 'aria-label': 'Gulir untuk melihat seluruh gambar' },
                    el('img', { src: URL.createObjectURL(blob), alt: `Halaman ${first} sampai ${last} disambung vertikal`, loading: 'lazy' }))));
        }
        flow.result({
            title: files.length === 1 ? 'Gambar panjang sudah jadi' : `${files.length} gambar panjang sudah jadi`,
            lead: `${sizes.length} halaman disambung dari atas ke bawah.`,
            stats: [['Halaman', String(sizes.length)], ['Lebar', `${Kit.formatNumber(width)} px`], ['Total ukuran', Kit.formatBytes(files.reduce((n, f) => n + f.blob.size, 0))]],
            files, zipName: `${base} (panjang).zip`,
            label: files.length === 1 ? 'Unduh gambar panjang' : null,
            body: el('div', {}, views),
            restart: 'Sambung PDF lain'
        });
    }));
})();
