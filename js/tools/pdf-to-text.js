// js/tools/pdf-to-text.js - ambil teks PDF, tersusun per paragraf
// Susunan paragraf, daftar, dan tabel memakai mesin yang sama dengan PDF ke Word.
(function () {
    'use strict';
    const { el, icon } = Kit;
    let file = null, raw = [], view = 'txt', pageMarks = true, cleanHF = false;

    const flow = Kit.flow({
        kind: 'pdf', noSetup: true,
        async onFiles([f]) {
            const doc = await Kit.openPdf(f);
            file = f;
            setTimeout(() => read(doc));      // langsung diproses: tidak ada yang perlu diatur dulu
        }
    });

    const read = doc => flow.run('Membaca teks...', async ctx => {
        try {
            raw = [];
            for (let i = 1; i <= doc.numPages; i++) {
                ctx.progress((i / doc.numPages) * 95, `Membaca halaman ${i} dari ${doc.numPages}...`);
                await ctx.tick();
                const page = await doc.getPage(i);
                raw.push(await PdfToWordCore.collectPage(page, pdfjsLib, {}));
                page.cleanup();
            }
        } finally { doc.destroy(); }
        show();
    });

    const plain = b => b.runs.map(r => r.text).join('').replace(/[ \u00a0]+/g, ' ').trim();

    function mdRuns(runs, heading) {
        return runs.map(r => {
            const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(r.text);
            if (!m[2]) return r.text;
            let t = m[2].replace(/([*_`\[\]<>])/g, '\\$1');
            if (r.link) t = `[${t}](${r.link})`;
            if (!heading && r.bold) t = `**${t}**`;
            if (r.italic) t = `*${t}*`;
            return m[1] + t + m[3];
        }).join('').replace(/\*\*(\s*)\*\*/g, '$1').trim();
    }

    /** Model dokumen -> teks biasa atau Markdown. */
    function build(md) {
        // buildModel mengubah data masukan, jadi beri salinan
        const copy = raw.map(r => ({ ...r, items: r.items.map(i => ({ ...i })), images: [] }));
        const model = PdfToWordCore.buildModel(copy, { pageBreaks: true, removeHeaderFooter: cleanHF, includeImages: false });
        const out = [];
        model.pages.forEach((p, i) => {
            if (pageMarks && model.pages.length > 1) out.push(md ? `${i ? '---\n\n' : ''}<!-- Halaman ${i + 1} -->` : `===== Halaman ${i + 1} =====`);
            let prevList = false;
            // kotak berisi teks (satu sel) dibaca sebagai paragraf biasa, bukan tabel
            const blocks = [].concat(...p.blocks.map(b => b.grid && b.cells.length === 1 ? b.cells[0].blocks : [b]));
            blocks.forEach(b => {
                if (b.type === 'table') {
                    const rows = b.rows.map(r => r.map(c => c.runs.map(x => x.text).join('').replace(/\s+/g, ' ').trim()));
                    out.push(md
                        ? [rows[0], rows[0].map(() => '---'), ...rows.slice(1)].map(r => `| ${r.map(c => c.replace(/\|/g, '\\|')).join(' | ')} |`).join('\n')
                        : rows.map(r => r.join('\t')).join('\n'));
                    prevList = false;
                    return;
                }
                if (b.type !== 'para') return;
                let t = md ? mdRuns(b.runs, b.heading) : plain(b);
                if (!t) return;
                if (md && b.heading) t = '#'.repeat(b.headLevel || 2) + ' ' + t;
                if (b.list) t = (b.list.kind === 'bullet' ? '- ' : (md && b.list.kind === 'decimal' ? `${b.list.num}. ` : `${b.list.marker} `)) + t;
                // butir daftar yang berurutan tidak dipisah baris kosong
                if (b.list && prevList) out[out.length - 1] += '\n' + t; else out.push(t);
                prevList = !!b.list;
            });
        });
        return out.join('\n\n').trim() + '\n';
    }

    function show() {
        const chars = raw.reduce((n, r) => n + r.charCount, 0);
        const empty = raw.filter(r => r.charCount < 15).length;
        const base = Kit.baseName(file.name);

        if (chars < 15) {
            flow.result({
                icon: 'fa-image', title: 'PDF ini tidak berisi teks',
                lead: 'Halamannya berupa gambar hasil scan atau foto, jadi tidak ada teks yang bisa diambil langsung.',
                body: el('div', { class: 'result-actions' }, el('a', { class: 'btn btn-go btn-lg', href: '/pdf-to-word' }, icon('fa-file-word'), 'Buka PDF ke Word (bisa baca hasil scan)')),
                again: false, restart: 'Coba PDF lain'
            });
            return;
        }

        const area = el('textarea', { class: 'text-output', readonly: true, rows: '18', 'aria-label': 'Teks hasil', spellcheck: 'false' });
        const dl = el('button', { type: 'button', class: 'btn btn-go btn-lg', id: 'downloadBtn' });
        let text = '';
        const refresh = () => {
            text = build(view === 'md');
            area.value = text;
            dl.replaceChildren(icon('fa-download'), `Unduh .${view}`);
            tabs.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === view)));
        };
        const tab = (v, label) => el('button', { type: 'button', 'data-v': v, onclick: () => { view = v; refresh(); } }, label);
        const tabs = el('div', { class: 'tabs', role: 'group', 'aria-label': 'Bentuk hasil' }, tab('txt', 'Teks biasa'), tab('md', 'Markdown'));
        const check = (label, on, set) => {
            const c = el('input', { type: 'checkbox', checked: on });
            c.addEventListener('change', () => { set(c.checked); refresh(); });
            return el('label', { class: 'check-inline' }, c, label);
        };
        dl.addEventListener('click', () => Kit.download(new Blob([text], { type: 'text/plain;charset=utf-8' }), `${base}.${view}`));
        const copy = el('button', { type: 'button', class: 'btn btn-lg' }, icon('fa-copy'), 'Salin teks');
        copy.addEventListener('click', async () => {
            try { await navigator.clipboard.writeText(text); } catch (e) { area.select(); document.execCommand('copy'); }
            copy.replaceChildren(icon('fa-check'), 'Tersalin');
            setTimeout(() => copy.replaceChildren(icon('fa-copy'), 'Salin teks'), 2000);
        });
        refresh();

        const words = raw.reduce((n, r) => n + r.items.map(i => i.str).join(' ').split(/\s+/).filter(Boolean).length, 0);
        flow.result({
            title: 'Teks sudah diambil',
            lead: 'Salin langsung, atau unduh sebagai file.',
            stats: [['Halaman', String(raw.length)], ['Kata', Kit.formatNumber(words)], ['Karakter', Kit.formatNumber(chars)]],
            extra: [dl, copy],
            note: empty ? el('p', {}, `${empty} halaman tidak punya teks (kemungkinan hasil scan). Untuk membacanya, gunakan `, el('a', { href: '/pdf-to-word' }, 'PDF ke Word'), '.') : null,
            body: el('div', { class: 'text-panel' },
                el('div', { class: 'text-tools' }, tabs,
                    raw.length > 1 ? check('Tandai batas halaman', pageMarks, v => { pageMarks = v; }) : null,
                    raw.length > 1 ? check('Buang header, footer, nomor halaman', cleanHF, v => { cleanHF = v; }) : null),
                area),
            again: false, restart: 'Ambil teks PDF lain'
        });
    }
})();
