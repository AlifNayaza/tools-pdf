// js/tools/image-compressor.js - perkecil ukuran file gambar
(function () {
    'use strict';
    const { $, el, icon } = Kit;
    const runBtn = $('runBtn');
    // colors: jumlah warna palet PNG (0 = penuh). side: batas sisi terpanjang.
    const LEVELS = {
        ringan: { label: 'Ringan', q: 0.86, colors: 256, side: 0 },
        seimbang: { label: 'Seimbang', q: 0.74, colors: 200, side: 0 },
        maksimal: { label: 'Maksimal', q: 0.58, colors: 96, side: 1920 }
    };
    let files = [];

    const flow = Kit.flow({
        kind: 'image', multiple: true, maxMB: 50,
        async onFiles(list) {
            const first = await Kit.loadImage(list[0]);
            files = list;
            const total = Kit.formatBytes(files.reduce((n, f) => n + f.size, 0));
            flow.fileBar(files.length === 1 ? files[0].name : `${files.length} gambar`,
                files.length === 1 ? `${first.w} × ${first.h} piksel · ${total}` : `${total} · ${files.map(f => f.name).join(', ')}`);
            first.release();
            runBtn.lastElementChild.textContent = files.length === 1 ? 'Kompres gambar' : `Kompres ${files.length} gambar`;
            flow.setStage('setup');
        },
        onReset() { files = []; }
    });

    async function compress(file, lv, format) {
        const img = await Kit.loadImage(file);
        const k = lv.side ? Math.min(1, lv.side / Math.max(img.w, img.h)) : 1;
        const w = Math.round(img.w * k), h = Math.round(img.h * k);
        const c = Kit.draw(Kit.canvas(w, h), img, { x: 0, y: 0, w: img.w, h: img.h }, { x: 0, y: 0, w, h });
        img.release();
        const src = file.type === 'image/png' ? 'png' : file.type === 'image/webp' ? 'webp' : 'jpg';
        const out = format === 'same' ? src : format;
        let blob;
        if (out === 'png') {
            const px = c.getContext('2d').getImageData(0, 0, w, h).data;
            blob = new Blob([UPNG.encode([px.buffer], w, h, lv.colors)], { type: 'image/png' });
        } else if (out === 'jpg') {
            const flat = Kit.canvas(w, h, '#ffffff');      // JPG tidak punya transparansi
            flat.getContext('2d').drawImage(c, 0, 0);
            blob = await Kit.toBlob(flat, 'image/jpeg', lv.q);
        } else {
            blob = await Kit.toBlob(c, 'image/webp', lv.q);
        }
        // tidak pernah memberi file yang lebih besar dari aslinya
        if (blob.size >= file.size * 0.98 && out === src) return { file, blob: file, name: file.name, w: img.w, h: img.h, kept: true };
        return { file, blob, name: `${Kit.baseName(file.name)} (kompres).${out}`, w, h };
    }

    /** Pembanding geser: asli di kiri, hasil di kanan. */
    function compare(r) {
        const range = el('input', { type: 'range', min: '0', max: '100', value: '50', 'aria-label': 'Geser untuk membandingkan gambar asli dan hasil' });
        const box = el('div', { class: 'compare', style: `aspect-ratio:${r.w}/${r.h}` },
            el('img', { src: URL.createObjectURL(r.blob), alt: 'Hasil kompresi' }),
            el('img', { src: URL.createObjectURL(r.file), alt: 'Gambar asli', class: 'compare-top' }),
            el('span', { class: 'compare-tag' }, 'Asli'), el('span', { class: 'compare-tag compare-tag-right' }, 'Hasil'),
            el('span', { class: 'compare-line', 'aria-hidden': 'true' }), range);
        range.addEventListener('input', () => box.style.setProperty('--at', range.value + '%'));
        return box;
    }

    runBtn.addEventListener('click', () => flow.run('Menyiapkan...', async ctx => {
        const key = Kit.radio('level'), lv = LEVELS[key], format = Kit.radio('format');
        const done = [], bad = [];
        for (let i = 0; i < files.length; i++) {
            ctx.progress((i / files.length) * 100, files.length === 1 ? 'Mengompres gambar...' : `Mengompres ${i + 1} dari ${files.length}: ${files[i].name}`);
            await ctx.tick();
            await new Promise(r => setTimeout(r, 30));     // biarkan progress tampil sebelum kerja berat PNG
            try { done.push(await compress(files[i], lv, format)); } catch (e) { bad.push(Kit.explain(e)); }
        }
        if (!done.length) throw new Kit.UserError(bad.join(' '));
        const before = done.reduce((n, r) => n + r.file.size, 0), after = done.reduce((n, r) => n + r.blob.size, 0);
        const saved = 1 - after / before, kept = done.filter(r => r.kept).length;
        const notes = [...bad];
        if (saved < 0.02) notes.push(key === 'maksimal' ? 'Gambar ini sudah terkompres kuat. Coba format WEBP untuk hasil lebih kecil.' : 'Gambar ini sudah cukup kecil untuk tingkat ini. Klik "Ubah pengaturan" dan coba tingkat Maksimal.');
        else if (kept) notes.push(`${kept} gambar sudah optimal, jadi file aslinya dipertahankan.`);
        flow.result({
            title: saved >= 0.02 ? `Gambar jadi ${Math.round(saved * 100)}% lebih kecil` : saved < 0 ? 'Format baru lebih besar dari aslinya' : 'Gambar ini sudah optimal',
            lead: done.length === 1 ? `${done[0].w} × ${done[0].h} piksel, tingkat ${lv.label}.` : `${done.length} gambar, tingkat ${lv.label}.`,
            icon: saved >= 0.02 ? 'fa-check' : 'fa-circle-info',
            stats: [['Ukuran awal', Kit.formatBytes(before)], ['Ukuran baru', Kit.formatBytes(after), saved >= 0.02 ? 'good' : '']],
            files: done.map(r => ({ blob: r.blob, name: r.name })), zipName: 'gambar (kompres).zip',
            label: done.length === 1 ? 'Unduh gambar' : null,
            extra: done.length === 1 ? [el('button', { type: 'button', class: 'btn btn-lg', onclick: () => Kit.copyImage(done[0].blob) }, icon('fa-copy'), 'Salin gambar')] : null,
            note: notes.join(' ') || null,
            body: done.length === 1
                ? (done[0].kept ? null : el('div', {}, el('h3', { class: 'section-title' }, 'Bandingkan kualitasnya'), compare(done[0])))
                : el('ul', { class: 'file-list' }, done.map(r => el('li', { class: 'file-row' },
                    el('span', { class: 'file-row-thumb' }, el('img', { src: URL.createObjectURL(r.blob), alt: '' })),
                    el('span', { class: 'file-row-text' }, el('strong', { title: r.name }, r.name),
                        el('span', {}, `${Kit.formatBytes(r.file.size)} menjadi ${Kit.formatBytes(r.blob.size)}${r.kept ? ' (sudah optimal)' : ''}`)),
                    el('span', { class: 'file-row-actions' }, el('button', { type: 'button', class: 'btn btn-icon', 'aria-label': `Unduh ${r.name}`, onclick: () => Kit.download(r.blob, r.name) }, icon('fa-download')))))),
            restart: 'Kompres gambar lain'
        });
    }));
})();
