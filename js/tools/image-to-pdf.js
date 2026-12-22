// js/tools/image-to-pdf.js - susun gambar menjadi PDF
(function () {
    'use strict';
    const { $, el, icon } = Kit;
    const list = $('fileList'), runBtn = $('runBtn');
    // ukuran kertas dalam poin (1 pt = 1/72 inci)
    const PAPER = { a4: [595.28, 841.89], f4: [609.45, 935.43], letter: [612, 792] };
    const MARGIN = { none: 0, small: 20, normal: 42 };
    let items = [], uid = 0;

    const flow = Kit.flow({
        kind: 'image', multiple: true, maxMB: 50,
        async onFiles(files) {
            const problems = [];
            for (const file of files) {
                try {
                    const img = await Kit.loadImage(file);
                    const k = Math.min(1, 320 / Math.max(img.w, img.h));
                    const thumb = Kit.draw(Kit.canvas(img.w * k, img.h * k), img, { x: 0, y: 0, w: img.w, h: img.h }, { x: 0, y: 0, w: img.w * k, h: img.h * k });
                    img.release();
                    items.push({ id: String(++uid), file, w: img.w, h: img.h, thumb });
                } catch (e) { problems.push(Kit.explain(e)); }
            }
            if (!items.length) throw new Kit.UserError(problems.join(' '));
            render();
            if (problems.length) setTimeout(() => flow.showAlert('error', problems.join(' ')));
        },
        onReset() { items = []; render(); }
    });

    function render() {
        list.replaceChildren(...items.map((it, i) => el('li', { class: 'thumb', 'data-id': it.id },
            el('span', { class: 'thumb-img drag-handle', title: 'Seret untuk mengubah urutan' }, it.thumb),
            el('span', { class: 'thumb-no' }, String(i + 1)),
            el('span', { class: 'thumb-name', title: it.file.name }, it.file.name),
            el('span', { class: 'thumb-actions' },
                el('button', { type: 'button', class: 'btn btn-icon', 'aria-label': `Majukan ${it.file.name}`, disabled: i === 0, onclick: () => shift(i, -1) }, icon('fa-arrow-left')),
                el('button', { type: 'button', class: 'btn btn-icon btn-danger', 'aria-label': `Hapus ${it.file.name}`, onclick: () => remove(i) }, icon('fa-trash')),
                el('button', { type: 'button', class: 'btn btn-icon', 'aria-label': `Mundurkan ${it.file.name}`, disabled: i === items.length - 1, onclick: () => shift(i, 1) }, icon('fa-arrow-right'))))));
        $('summary').textContent = `${items.length} gambar, ${Kit.formatBytes(items.reduce((n, i) => n + i.file.size, 0))}. Satu gambar menjadi satu halaman, sesuai urutan nomor.`;
        runBtn.lastElementChild.textContent = `Buat PDF ${items.length} halaman`;
    }
    function shift(i, d) { if (Kit.moveItem(items, i, d)) render(); }
    function remove(i) { items.splice(i, 1); if (items.length) render(); else flow.reset(); }

    Kit.sortable(list, ids => { items = ids.map(id => items.find(it => it.id === id)); render(); });
    $('addBtn').addEventListener('click', flow.pick);
    $('sortBtn').addEventListener('click', () => {
        items.sort((a, b) => a.file.name.localeCompare(b.file.name, 'id', { numeric: true }));
        render();
    });
    // orientasi dan tepi hanya berarti bila memakai ukuran kertas
    const syncPaper = () => { $('paperOptions').hidden = Kit.radio('paper') === 'fit'; };
    Kit.onRadio('paper', syncPaper);
    syncPaper();

    /** Orientasi EXIF JPEG (1 = normal). Foto HP sering tersimpan miring dengan penanda ini. */
    function exifOrientation(buf) {
        const v = new DataView(buf);
        if (v.byteLength < 4 || v.getUint16(0) !== 0xFFD8) return 1;
        let p = 2;
        while (p + 4 < v.byteLength) {
            const mark = v.getUint16(p), len = v.getUint16(p + 2);
            if (mark === 0xFFE1 && v.getUint32(p + 4) === 0x45786966) {
                const t = p + 10, le = v.getUint16(t) === 0x4949;
                const dir = t + v.getUint32(t + 4, le), n = v.getUint16(dir, le);
                for (let i = 0; i < n; i++) if (v.getUint16(dir + 2 + i * 12, le) === 0x0112) return v.getUint16(dir + 10 + i * 12, le);
                return 1;
            }
            if ((mark & 0xFF00) !== 0xFF00 || mark === 0xFFDA) break;
            p += 2 + len;
        }
        return 1;
    }

    async function reencode(pdf, file) {
        const img = await Kit.loadImage(file);           // browser sudah menerapkan arah EXIF
        const c = Kit.canvas(img.w, img.h, '#ffffff');
        c.getContext('2d').drawImage(img, 0, 0, img.w, img.h);
        img.release();
        const blob = await Kit.toBlob(c, 'image/jpeg', 0.93);
        c.width = c.height = 0;
        return pdf.embedJpg(await blob.arrayBuffer());
    }

    /** Sisipkan file asli bila bisa (tanpa kehilangan kualitas), selain itu lewat kanvas. */
    async function embed(pdf, file) {
        const buf = await file.arrayBuffer();
        const head = new Uint8Array(buf, 0, 4);
        try {
            if (head[0] === 0xFF && head[1] === 0xD8) {
                let o = 1;
                try { o = exifOrientation(buf); } catch (e) { /* EXIF rusak: anggap normal */ }
                if (o <= 1) return await pdf.embedJpg(buf);
            } else if (head[0] === 0x89 && head[1] === 0x50) return await pdf.embedPng(buf);
        } catch (e) { console.warn('Sisip langsung gagal, dikodekan ulang:', e); }
        return reencode(pdf, file);
    }

    runBtn.addEventListener('click', () => flow.run('Menyiapkan...', async ctx => {
        const paper = Kit.radio('paper'), orient = Kit.radio('orient'), margin = MARGIN[Kit.radio('margin')];
        const pdf = await PDFLib.PDFDocument.create();
        for (let i = 0; i < items.length; i++) {
            ctx.progress((i / items.length) * 90, `Menyusun gambar ${i + 1} dari ${items.length}...`);
            await ctx.tick();
            const img = await embed(pdf, items[i].file);
            let W, H, m = 0;
            if (paper === 'fit') {
                // 96 piksel = 1 inci, dibatasi supaya halaman tidak sebesar poster
                const k = Math.min(0.75, 1400 / Math.max(img.width, img.height));
                W = img.width * k; H = img.height * k;
            } else {
                [W, H] = PAPER[paper];
                if (orient === 'landscape' || (orient === 'auto' && img.width > img.height)) [W, H] = [H, W];
                m = margin;
            }
            const k = Math.min((W - 2 * m) / img.width, (H - 2 * m) / img.height);
            const w = img.width * k, h = img.height * k;
            pdf.addPage([W, H]).drawImage(img, { x: (W - w) / 2, y: (H - h) / 2, width: w, height: h });
        }
        ctx.progress(94, 'Menyimpan PDF...');
        await ctx.tick();
        const blob = new Blob([await pdf.save()], { type: 'application/pdf' });
        flow.result({
            title: 'PDF sudah jadi',
            lead: `${items.length} gambar tersusun menjadi satu dokumen.`,
            stats: [['Halaman', String(items.length)], ['Kertas', { fit: 'Mengikuti gambar', a4: 'A4', f4: 'F4 (Folio)', letter: 'Letter' }[paper]], ['Ukuran', Kit.formatBytes(blob.size)]],
            files: [{ blob, name: items.length === 1 ? `${Kit.baseName(items[0].file.name)}.pdf` : `${Kit.baseName(items[0].file.name)} (${items.length} gambar).pdf` }],
            label: 'Unduh PDF',
            restart: 'Buat PDF lain'
        });
    }));
})();
