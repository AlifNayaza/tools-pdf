// js/tools/image-resizer.js - ubah ukuran gambar dengan pratinjau langsung
(function () {
    'use strict';
    const { $, el, icon } = Kit;
    const wIn = $('widthInput'), hIn = $('heightInput'), lock = $('lockRatio'), runBtn = $('runBtn');
    const MAX = 10000;
    let file = null, img = null;

    const flow = Kit.flow({
        kind: 'image', maxMB: 50,
        async onFiles([f]) {
            const next = await Kit.loadImage(f);
            if (img) img.release();
            img = next; file = f;
            flow.fileBar(f.name, `${img.w} × ${img.h} piksel · ${Kit.formatBytes(f.size)}`);
            lock.checked = true;
            set(img.w, img.h);
            flow.setStage('setup');
        },
        onReset() { if (img) img.release(); img = file = null; }
    });

    const val = i => Math.round(Number(i.value));
    const valid = n => n >= 1 && n <= MAX;

    function set(w, h, chip) {
        wIn.value = Math.max(1, Math.round(w));
        hIn.value = Math.max(1, Math.round(h));
        document.querySelectorAll('[data-size],[data-percent]').forEach(b => b.setAttribute('aria-pressed', String(b === chip)));
        update();
    }

    wIn.addEventListener('input', () => { if (lock.checked && val(wIn)) hIn.value = Math.max(1, Math.round(val(wIn) * img.h / img.w)); typed(); });
    hIn.addEventListener('input', () => { if (lock.checked && val(hIn)) wIn.value = Math.max(1, Math.round(val(hIn) * img.w / img.h)); typed(); });
    lock.addEventListener('change', () => { if (lock.checked) set(val(wIn) || img.w, (val(wIn) || img.w) * img.h / img.w); else update(); });
    function typed() { document.querySelectorAll('[data-size],[data-percent]').forEach(b => b.setAttribute('aria-pressed', 'false')); update(); }

    document.querySelectorAll('[data-percent]').forEach(b => b.addEventListener('click', () => {
        lock.checked = true;
        set(img.w * b.dataset.percent / 100, img.h * b.dataset.percent / 100, b);
    }));
    document.querySelectorAll('[data-size]').forEach(b => b.addEventListener('click', () => {
        const [w, h] = b.dataset.size.split('x').map(Number);
        lock.checked = false;            // ukuran jadi punya rasio sendiri
        set(w, h, b);
    }));
    ['fit', 'format'].forEach(n => Kit.onRadio(n, update));
    $('formatSelect').addEventListener('change', update);

    /** Hitung area sumber (s) dan tujuan (d) sesuai cara penyesuaian. */
    function layout(w, h, mode) {
        const full = { x: 0, y: 0, w: img.w, h: img.h };
        if (mode === 'stretch') return { s: full, d: { x: 0, y: 0, w, h } };
        if (mode === 'pad') {
            const k = Math.min(w / img.w, h / img.h), dw = img.w * k, dh = img.h * k;
            return { s: full, d: { x: (w - dw) / 2, y: (h - dh) / 2, w: dw, h: dh } };
        }
        const k = Math.max(w / img.w, h / img.h), sw = w / k, sh = h / k;
        return { s: { x: (img.w - sw) / 2, y: (img.h - sh) / 2, w: sw, h: sh }, d: { x: 0, y: 0, w, h } };
    }

    const outType = () => {
        const f = $('formatSelect').value;
        return f !== 'same' ? f : ['image/png', 'image/webp'].includes(file.type) ? file.type : 'image/jpeg';
    };

    function paint(w, h, scale) {
        const opaque = outType() === 'image/jpeg' || Kit.radio('fit') === 'pad';
        const c = Kit.canvas(w * scale, h * scale, opaque ? '#ffffff' : null);
        const { s, d } = layout(w, h, Kit.radio('fit'));
        return Kit.draw(c, img, s, { x: d.x * scale, y: d.y * scale, w: d.w * scale, h: d.h * scale });
    }

    let timer;
    function update() {
        if (!img) return;
        const w = val(wIn), h = val(hIn), ok = valid(w) && valid(h);
        const sameRatio = ok && Math.abs(w / h - img.w / img.h) < 0.01 * (img.w / img.h);
        $('fitField').hidden = !ok || sameRatio;
        const hint = $('sizeHint');
        hint.classList.toggle('field-error', !ok);
        hint.textContent = !ok ? `Isi lebar dan tinggi antara 1 dan ${Kit.formatNumber(MAX)} piksel.`
            : (w > img.w * 1.05 || h > img.h * 1.05) ? 'Lebih besar dari aslinya: gambar bisa terlihat agak buram.' : 'Gambar akan tetap tajam.';
        runBtn.disabled = !ok;
        runBtn.lastElementChild.textContent = ok ? `Ubah ke ${w} × ${h} piksel` : 'Periksa ukurannya';
        clearTimeout(timer);
        if (ok) timer = setTimeout(() => {
            const c = paint(w, h, Math.min(1, 640 / Math.max(w, h)));
            $('preview').replaceChildren(c);
            $('previewCaption').textContent = `Pratinjau hasil, ${w} × ${h} piksel`;
        }, 60);
    }

    runBtn.addEventListener('click', () => flow.run('Mengubah ukuran...', async ctx => {
        const w = val(wIn), h = val(hIn), type = outType();
        ctx.progress(40);
        await ctx.tick();
        const blob = await Kit.toBlob(paint(w, h, 1), type, 0.93);
        const ext = { 'image/png': 'png', 'image/webp': 'webp', 'image/jpeg': 'jpg' }[blob.type] || 'png';
        flow.result({
            title: 'Ukuran gambar sudah diubah',
            stats: [['Ukuran awal', `${img.w} × ${img.h}`], ['Ukuran baru', `${w} × ${h}`], ['File', Kit.formatBytes(blob.size)]],
            files: [{ blob, name: `${Kit.baseName(file.name)} (${w}x${h}).${ext}` }],
            label: 'Unduh gambar',
            extra: [el('button', { type: 'button', class: 'btn btn-lg', onclick: () => Kit.copyImage(blob) }, icon('fa-copy'), 'Salin gambar')],
            body: el('div', { class: 'preview' }, el('img', { src: URL.createObjectURL(blob), alt: `Hasil ${w} × ${h} piksel` })),
            restart: 'Ubah gambar lain'
        });
    }));
})();
