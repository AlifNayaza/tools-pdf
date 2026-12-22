// js/tools/html-to-pdf.js - tulis dokumen atau tempel HTML, simpan sebagai PDF
(function () {
    'use strict';
    const { $, el } = Kit;
    const editor = $('editor'), code = $('code'), frame = $('codePreview'), runBtn = $('runBtn');
    const PDFMAKE = 'https://cdnjs.cloudflare.com/ajax/libs/pdfmake/0.2.12/';
    const LIBS = {
        pdfmake: [PDFMAKE + 'pdfmake.min.js', PDFMAKE + 'vfs_fonts.min.js', 'https://unpkg.com/html-to-pdfmake@2.5.13/browser.js'],
        canvas: ['https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js', 'https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js']
    };
    const PAPER = { a4: [595.28, 841.89], f4: [609.45, 935.43], letter: [612, 792] };
    const MARGIN = { small: 28, normal: 57, wide: 85 };
    // gaya dasar dokumen, dipakai di pratinjau dan hasil "persis tampilan"
    const DOC_CSS = `body{margin:0;font:15px/1.6 Arial,"Segoe UI",sans-serif;color:#111;background:#fff;overflow-wrap:anywhere}
h1{font-size:28px;line-height:1.25;margin:0 0 14px}h2{font-size:21px;line-height:1.3;margin:22px 0 10px}h3{font-size:17px;margin:18px 0 8px}
p{margin:0 0 12px}ul,ol{margin:0 0 12px;padding-left:28px}li{margin:3px 0}img{max-width:100%;height:auto}
table{border-collapse:collapse;width:100%;margin:0 0 14px}td,th{border:1px solid #999;padding:6px 9px;text-align:left;vertical-align:top}th{background:#eee}
blockquote{margin:0 0 12px;padding-left:14px;border-left:4px solid #bbb;color:#444}hr{border:0;border-top:1px solid #bbb;margin:18px 0}pre{white-space:pre-wrap;font:13px/1.5 Consolas,monospace}`;
    const SAMPLE = `<h1>Laporan Kegiatan</h1><p>Tulis paragraf pembuka di sini. Anda bisa menebalkan <b>kata penting</b>, membuat daftar, dan menyisipkan tabel.</p>
<h2>Hasil</h2><ul><li>Peserta hadir sesuai target</li><li>Materi tersampaikan lengkap</li></ul>
<h2>Anggaran</h2><table><tr><th>Keperluan</th><th>Biaya</th></tr><tr><td>Konsumsi</td><td>Rp1.500.000</td></tr><tr><td>Tempat</td><td>Rp2.000.000</td></tr></table><p><br></p>`;
    let mode = 'write';

    const flow = Kit.flow({ start: 'setup', onReset() { editor.innerHTML = ''; code.value = ''; setMode('write'); update(); } });

    /** Buang skrip dan atribut berbahaya; gaya tetap dipertahankan. */
    function clean(html) {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        doc.querySelectorAll('script,iframe,object,embed,link,meta,base,noscript').forEach(n => n.remove());
        doc.querySelectorAll('*').forEach(n => [...n.attributes].forEach(a => {
            if (/^on/i.test(a.name) || (/^(href|src|xlink:href|action|formaction)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) n.removeAttribute(a.name);
        }));
        const css = [...doc.querySelectorAll('style')].map(s => { s.remove(); return s.textContent; }).join('\n');
        return { html: doc.body.innerHTML, css };
    }
    const source = () => clean(mode === 'write' ? editor.innerHTML : code.value);
    const isEmpty = s => { const d = new DOMParser().parseFromString(s.html, 'text/html'); return !d.body.textContent.trim() && !d.querySelector('img,table,hr,svg'); };

    /* ---------- editor ---------- */
    function setMode(m) {
        if (m === mode) return;
        if (m === 'code') code.value = editor.innerHTML.replace(/(<\/(?:p|h[1-6]|li|ul|ol|table|tr|blockquote|div)>)(?!\n)/g, '$1\n').trim();
        else {
            const s = clean(code.value);
            editor.innerHTML = s.html;
            if (s.css.trim()) Kit.toast('info', 'Gaya <style> hanya dipakai di mode Kode HTML.');
        }
        mode = m;
        $('writePane').hidden = m !== 'write';
        $('codePane').hidden = m !== 'code';
        document.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === m)));
        update();
    }
    document.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));

    const page = s => `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${DOC_CSS}</style><style>${s.css}</style></head><body>${s.html}</body></html>`;

    let timer;
    function update() {
        const s = source(), empty = isEmpty(s);
        runBtn.disabled = empty;
        runBtn.lastElementChild.textContent = empty ? 'Tulis sesuatu dulu' : 'Buat PDF';
        editor.classList.toggle('is-empty', mode === 'write' && empty);
        if (mode === 'code') { clearTimeout(timer); timer = setTimeout(() => { frame.srcdoc = page(s).replace('<body', '<body style="padding:20px"'); }, 250); }
    }
    editor.addEventListener('input', update);
    code.addEventListener('input', update);
    editor.addEventListener('paste', e => {
        // tempelan dari Word/web dibersihkan dulu; gambar tempelan ikut disisipkan
        const img = [...e.clipboardData.files].find(f => /^image\//.test(f.type));
        const html = e.clipboardData.getData('text/html');
        if (html) { e.preventDefault(); document.execCommand('insertHTML', false, clean(html).html); }
        else if (img) { e.preventDefault(); insertImage(img); }
    });

    const cmd = (c, v) => { editor.focus(); document.execCommand(c, false, v); update(); syncBar(); };
    $('toolbar').addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); });   // pilihan teks jangan hilang
    $('toolbar').addEventListener('click', e => {
        const b = e.target.closest('button');
        if (!b) return;
        if (b.dataset.cmd) cmd(b.dataset.cmd);
        else if (b.id === 'insTable') cmd('insertHTML', '<table><tr><th>Kolom 1</th><th>Kolom 2</th><th>Kolom 3</th></tr>' + '<tr><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>'.repeat(2) + '</table><p><br></p>');
        else if (b.id === 'insImage') $('imageInput').click();
    });
    $('blockStyle').addEventListener('change', e => cmd('formatBlock', e.target.value));
    function syncBar() {
        document.querySelectorAll('#toolbar [data-cmd]').forEach(b => {
            let on = false;
            try { on = document.queryCommandState(b.dataset.cmd); } catch (e) { /* perintah tanpa status */ }
            b.setAttribute('aria-pressed', String(on));
        });
        const v = (document.queryCommandValue('formatBlock') || 'p').toLowerCase();
        $('blockStyle').value = ['h1', 'h2', 'h3'].includes(v) ? v : 'p';
    }
    document.addEventListener('selectionchange', () => { if (editor.contains(document.getSelection().anchorNode)) syncBar(); });

    async function insertImage(file) {
        try {
            const img = await Kit.loadImage(file), k = Math.min(1, 1600 / Math.max(img.w, img.h));
            const c = Kit.draw(Kit.canvas(img.w * k, img.h * k), img, { x: 0, y: 0, w: img.w, h: img.h }, { x: 0, y: 0, w: img.w * k, h: img.h * k });
            img.release();
            cmd('insertHTML', `<img src="${file.type === 'image/png' ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.9)}" alt=""><p><br></p>`);
        } catch (e) { Kit.toast('error', Kit.explain(e)); }
    }
    $('imageInput').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) insertImage(f); });
    $('openHtml').addEventListener('click', () => $('htmlInput').click());
    $('htmlInput').addEventListener('change', async e => {
        const f = e.target.files[0];
        e.target.value = '';
        if (!f) return;
        const text = await f.text();
        setMode('code');
        code.value = text;
        update();
    });
    $('sampleBtn').addEventListener('click', () => {
        if (!isEmpty(source()) && !confirm('Ganti isi yang sekarang dengan contoh?')) return;
        if (mode === 'write') editor.innerHTML = SAMPLE; else code.value = SAMPLE;
        update();
    });

    /* ---------- pustaka dimuat saat dibutuhkan ---------- */
    const loaded = {};
    const loadScript = src => loaded[src] || (loaded[src] = new Promise((ok, no) => {
        const s = el('script', { src, onload: ok, onerror: () => { delete loaded[src]; no(new Kit.UserError('Modul PDF gagal dimuat. Periksa koneksi internet lalu coba lagi.')); } });
        document.head.append(s);
    }));
    const load = async key => { for (const s of LIBS[key]) await loadScript(s); };

    /** Muat HTML ke iframe terpisah supaya gaya situs ini tidak ikut memengaruhi dokumen. */
    async function sandbox(s, width) {
        const f = el('iframe', { sandbox: 'allow-same-origin', 'aria-hidden': 'true', tabindex: '-1', style: `position:fixed;left:-10000px;top:0;width:${width}px;height:1000px;border:0` });
        const ready = new Promise(r => { f.onload = r; });
        f.srcdoc = page(s);
        document.body.append(f);
        await ready;
        const doc = f.contentDocument;
        let lost = 0;
        await Promise.all([...doc.images].map(async im => {
            if (/^data:/.test(im.src)) { try { await im.decode(); } catch (e) { im.remove(); lost++; } return; }
            try {                                   // gambar web harus disalin agar bisa masuk ke PDF
                const b = await (await fetch(im.src)).blob();
                im.src = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(b); });
                await im.decode();
            } catch (e) { im.remove(); lost++; }
        }));
        return { f, doc, lost };
    }

    /** Tabel selebar halaman seperti di editor. Kolom pendek (No, tanda centang) tetap sempit. */
    function fillTables(node) {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(fillTables); return; }
        if (node.table && node.table.body && node.table.body[0]) {
            const textOf = c => c == null ? '' : typeof c !== 'object' ? String(c) : Array.isArray(c) ? c.map(textOf).join('') : textOf(c.text || c.stack || c.ul || c.ol || (c.image || c.table ? 'xxxxxx' : ''));
            const widths = node.table.body[0].map((_, i) => Math.max(...node.table.body.map(r => textOf(r[i]).trim().length)) <= 4 ? 'auto' : '*');
            node.table.widths = widths.includes('*') ? widths : widths.map(() => '*');
            node.table.body.forEach(fillTables);
        }
        ['stack', 'ul', 'ol', 'columns'].forEach(k => fillTables(node[k]));
    }

    /** PDF berisi teks asli: tajam, bisa dicari, ukuran kecil. */
    async function asText(doc, W, H, m, numbers) {
        await load('pdfmake');
        const maxW = (W - 2 * m) / 0.75;
        doc.querySelectorAll('img').forEach(im => {
            im.setAttribute('width', Math.round(Math.min(im.width || im.naturalWidth || maxW, maxW)));
            im.removeAttribute('height');
            im.style.width = im.style.height = '';
        });
        const content = htmlToPdfmake(doc.body.innerHTML, {
            window, tableAutoSize: true,
            defaultStyles: {
                h1: { fontSize: 21, bold: true, marginBottom: 10 }, h2: { fontSize: 16, bold: true, marginTop: 12, marginBottom: 7 }, h3: { fontSize: 13, bold: true, marginTop: 9, marginBottom: 5 },
                p: { margin: [0, 0, 0, 9] }, ul: { marginBottom: 9, marginLeft: 4 }, ol: { marginBottom: 9, marginLeft: 4 }, li: { marginLeft: 2, marginBottom: 2 },
                table: { marginBottom: 11 }, th: { bold: true, fillColor: '#eeeeee' }, a: { color: '#0b57d0', decoration: 'underline' }
            }
        });
        fillTables(content);
        return new Promise((ok, no) => {
            try {
                pdfMake.createPdf({
                    content, pageSize: { width: W, height: H }, pageMargins: m,
                    defaultStyle: { fontSize: 11, lineHeight: 1.3, color: '#111111' },
                    footer: numbers ? (n, t) => ({ text: `${n} / ${t}`, alignment: 'center', fontSize: 9, color: '#666666', margin: [0, m / 2 - 6, 0, 0] }) : undefined
                }).getBlob(ok);
            } catch (e) { no(e); }
        });
    }

    /** PDF bergambar: persis seperti pratinjau, termasuk CSS rumit dan emoji. */
    async function asPicture(ctx, doc, W, H, m, numbers) {
        await load('canvas');
        const width = Math.round((W - 2 * m) / 0.75), pageH = Math.floor((H - 2 * m) / 0.75);
        const body = doc.body, total = Math.ceil(Math.max(body.scrollHeight, body.getBoundingClientRect().height));
        // jangan memotong halaman di tengah baris teks, gambar, atau baris tabel
        const boxes = [];
        const walk = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
        const range = doc.createRange();
        while (walk.nextNode()) { range.selectNodeContents(walk.currentNode); for (const r of range.getClientRects()) if (r.height) boxes.push([r.top, r.bottom]); }
        doc.querySelectorAll('img,tr,svg').forEach(n => { const r = n.getBoundingClientRect(); boxes.push([r.top, r.bottom]); });
        const pages = [];
        for (let y = 0; y < total - 2;) {
            let cut = Math.min(total, y + pageH), again = cut < total;
            while (again) {
                again = false;
                for (const [t, b] of boxes) if (t < cut - 0.5 && b > cut + 0.5 && b - t < pageH && t > y + 20) { cut = Math.floor(t); again = true; }
            }
            pages.push([y, cut - y]);
            y = cut;
        }
        const pdf = await PDFLib.PDFDocument.create();
        const font = numbers ? await pdf.embedFont(PDFLib.StandardFonts.Helvetica) : null;
        for (let i = 0; i < pages.length; i++) {
            ctx.progress(20 + (i / pages.length) * 70, `Menggambar halaman ${i + 1} dari ${pages.length}...`);
            await ctx.tick();
            const [y, h] = pages[i];
            const c = await html2canvas(body, { scale: 2.5, x: 0, y, width, height: h, windowWidth: width, windowHeight: 1000, backgroundColor: '#ffffff', logging: false, useCORS: true });
            const jpg = await pdf.embedJpg(await (await Kit.toBlob(c, 'image/jpeg', 0.94)).arrayBuffer());
            const p = pdf.addPage([W, H]);
            p.drawImage(jpg, { x: m, y: H - m - h * 0.75, width: width * 0.75, height: h * 0.75 });
            if (font) { const t = `${i + 1} / ${pages.length}`; p.drawText(t, { x: (W - font.widthOfTextAtSize(t, 9)) / 2, y: m / 2 - 4, size: 9, font, color: PDFLib.rgb(0.4, 0.4, 0.4) }); }
        }
        return new Blob([await pdf.save()], { type: 'application/pdf' });
    }

    runBtn.addEventListener('click', () => flow.run('Menyiapkan dokumen...', async ctx => {
        const s = source();
        let [W, H] = PAPER[$('paperSelect').value];
        if ($('orientSelect').value === 'landscape') [W, H] = [H, W];
        const m = MARGIN[$('marginSelect').value], numbers = $('pageNumbers').checked;
        ctx.progress(10);
        const box = await sandbox(s, Math.round((W - 2 * m) / 0.75));
        try {
            await ctx.tick();
            let how = Kit.radio('style');
            // huruf dokumen hanya mencakup Latin, Yunani, dan Kiril; aksara lain dan emoji harus digambar
            const other = /[^\u0000-\u024F\u0370-\u052F\u1E00-\u1EFF\u2000-\u206F\u20A0-\u20BF\u2122\u00A0]/.test(box.doc.body.textContent);
            const switched = how === 'text' && other;
            if (switched) how = 'picture';
            ctx.progress(20, 'Menyusun halaman...');
            await ctx.tick();
            const blob = how === 'text' ? await asText(box.doc, W, H, m, numbers) : await asPicture(ctx, box.doc, W, H, m, numbers);
            const pages = await countPages(blob);
            const head = box.doc.querySelector('h1,h2');
            const name = Kit.baseName(((head && head.textContent.trim()) || 'dokumen').slice(0, 60) + '.x');
            const notes = [];
            if (switched) notes.push('Dokumen ini memakai emoji atau aksara khusus, jadi dibuat dengan cara "Persis tampilan" agar semua huruf muncul.');
            if (box.lost) notes.push(`${box.lost} gambar dari internet tidak bisa diambil karena dibatasi situs asalnya. Unduh gambarnya, lalu sisipkan lewat tombol gambar.`);
            flow.result({
                title: 'PDF sudah jadi',
                lead: how === 'text' ? 'Teks di dalamnya tajam, bisa dicari, dan bisa disalin.' : 'Tampilannya sama persis dengan pratinjau.',
                stats: [['Halaman', String(pages)], ['Kertas', $('paperSelect').selectedOptions[0].textContent], ['Ukuran', Kit.formatBytes(blob.size)]],
                files: [{ blob, name: `${name}.pdf` }],
                label: 'Unduh PDF',
                note: notes.join(' ') || null,
                body: el('iframe', { class: 'pdf-view', src: URL.createObjectURL(blob), title: 'Pratinjau PDF' }),
                again: 'Kembali mengedit', againIcon: 'fa-pen', restart: 'Buat dokumen baru'
            });
        } finally { box.f.remove(); }
    }));

    async function countPages(blob) {
        const t = new TextDecoder('latin1').decode(await blob.arrayBuffer());
        const m = [...t.matchAll(/\/Count (\d+)/g)].map(x => +x[1]);
        if (m.length) return Math.max(...m);
        await load('canvas');
        return (await PDFLib.PDFDocument.load(await blob.arrayBuffer())).getPageCount();
    }

    update();
})();
