// js/tools/image-format-converter.js - ubah format gambar, bisa banyak sekaligus
(function () {
    'use strict';
    const { $, el, icon } = Kit;
    const runBtn = $('runBtn'), quality = $('quality');
    const NAMES = { jpg: 'JPG', png: 'PNG', webp: 'WEBP' };
    const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
    let files = [];

    const flow = Kit.flow({
        kind: 'imageSvg', multiple: true, maxMB: 50,
        async onFiles(list) {
            (await Kit.loadImage(list[0])).release();
            files = list;
            const total = Kit.formatBytes(files.reduce((n, f) => n + f.size, 0));
            flow.fileBar(files.length === 1 ? files[0].name : `${files.length} gambar`, files.length === 1 ? total : `${total} · ${files.map(f => f.name).join(', ')}`);
            update();
            flow.setStage('setup');
        },
        onReset() { files = []; }
    });

    const isSvg = f => /svg/.test(f.type) || /\.svg$/i.test(f.name);

    function update() {
        const f = Kit.radio('format');
        $('qualityField').hidden = f === 'png';       // PNG selalu tanpa kehilangan kualitas
        $('qualityValue').textContent = quality.value + '%';
        $('formatHint').textContent = {
            jpg: 'Bagian transparan akan menjadi putih, karena JPG tidak mendukung transparansi.',
            png: 'Kualitas penuh dan transparansi tetap ada. Ukuran file untuk foto bisa jauh lebih besar.',
            webp: 'Ukuran kecil dan transparansi tetap ada. Didukung semua browser modern.'
        }[f];
        runBtn.lastElementChild.textContent = `Ubah ${files.length > 1 ? files.length + ' gambar ' : ''}ke ${NAMES[f]}`;
    }
    Kit.onRadio('format', update);
    quality.addEventListener('input', update);

    runBtn.addEventListener('click', () => flow.run('Menyiapkan...', async ctx => {
        const f = Kit.radio('format'), out = [], bad = [];
        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            ctx.progress((i / files.length) * 100, `Mengubah ${i + 1} dari ${files.length}: ${file.name}`);
            await ctx.tick();
            try {
                const img = await Kit.loadImage(file);
                // SVG bisa diperbesar tanpa buram: hasilkan minimal 1600 piksel
                const k = isSvg(file) ? Math.max(1, 1600 / Math.max(img.w, img.h)) : 1;
                const c = Kit.canvas(img.w * k, img.h * k, f === 'jpg' ? '#ffffff' : null);
                c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
                img.release();
                const blob = await Kit.toBlob(c, MIME[f], quality.value / 100);
                if (blob.type !== MIME[f]) throw new Kit.UserError(`Browser ini belum bisa membuat ${NAMES[f]}. Pilih JPG atau PNG.`);
                out.push({ blob, name: `${Kit.baseName(file.name)}.${f}`, from: file, w: c.width, h: c.height });
                c.width = c.height = 0;
            } catch (e) { bad.push(Kit.explain(e)); }
        }
        if (!out.length) throw new Kit.UserError([...new Set(bad)].join(' '));
        flow.result({
            title: out.length === 1 ? `Gambar sudah jadi ${NAMES[f]}` : `${out.length} gambar sudah jadi ${NAMES[f]}`,
            stats: [['Ukuran awal', Kit.formatBytes(out.reduce((n, o) => n + o.from.size, 0))], [`Ukuran ${NAMES[f]}`, Kit.formatBytes(out.reduce((n, o) => n + o.blob.size, 0))]],
            files: out, zipName: `gambar (${NAMES[f]}).zip`,
            label: out.length === 1 ? 'Unduh gambar' : null,
            note: bad.join(' ') || null,
            body: el('div', { class: 'thumb-grid thumb-grid-scroll' }, out.map(o => el('button', { type: 'button', class: 'thumb', 'aria-label': `Unduh ${o.name}`, onclick: () => Kit.download(o.blob, o.name) },
                el('span', { class: 'thumb-img checker' }, el('img', { src: URL.createObjectURL(o.blob), alt: '', loading: 'lazy' })),
                el('span', { class: 'thumb-name' }, o.name),
                el('span', { class: 'thumb-meta' }, icon('fa-download'), `${o.w} × ${o.h} · ${Kit.formatBytes(o.blob.size)}`)))),
            restart: 'Ubah gambar lain'
        });
    }));
})();
