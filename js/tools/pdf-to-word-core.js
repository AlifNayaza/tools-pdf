// js/tools/pdf-to-word-core.js
// Mesin konversi PDF -> DOCX yang berjalan penuh di browser (tanpa server).
//
// Alur:  collectPage()  : baca teks, font, gambar, dan tautan dari satu halaman PDF.js
//        buildModel()   : susun baris -> paragraf, judul, daftar, tabel, gambar (model dokumen)
//        buildDocx()    : tulis model ke file .docx (OOXML) memakai JSZip
//
// Modul ini sengaja tidak menyentuh DOM, kecuali lewat "hooks" yang diberikan pemanggil
// (encodeImage, renderPage), sehingga bisa diuji di Node.

(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.PdfToWordCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    /* ------------------------------------------------------------------ */
    /* Utilitas kecil                                                      */
    /* ------------------------------------------------------------------ */

    const LINE_FACTOR = 1.15;   // tinggi baris single Word untuk Times New Roman / Arial
    // tinggi baris single beberapa font lain berbeda; dipakai agar jarak antarbaris di Word sama dengan PDF
    const FONT_LINE = { 'calibri': 1.22, 'cambria': 1.17, 'tahoma': 1.207, 'verdana': 1.215, 'segoe ui': 1.33, 'georgia': 1.136, 'courier new': 1.133 };
    const lineFactor = family => FONT_LINE[String(family || '').toLowerCase()] || LINE_FACTOR;
    const DESCENT = 0.216;      // jarak garis dasar huruf ke bawah baris, relatif terhadap ukuran font
    const luma = hex => (0.299 * parseInt(hex.slice(0, 2), 16) + 0.587 * parseInt(hex.slice(2, 4), 16) + 0.114 * parseInt(hex.slice(4, 6), 16)) / 255;
    const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
    const round1 = v => Math.round(v * 10) / 10;
    const twips = pt => Math.round(pt * 20);
    const emu = pt => Math.round(pt * 12700);

    const LIGATURES = { 'ﬀ': 'ff', 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };
    // Bullet dari font Symbol/Wingdings muncul sebagai karakter area pribadi
    const PRIVATE_BULLETS = { '': '•', '': '▪', '': '➢', '': '❖', '': '✓', '': '○', '': '–' };

    function cleanText(s) {
        let out = '';
        for (const ch of s) {
            if (LIGATURES[ch]) out += LIGATURES[ch];
            else if (PRIVATE_BULLETS[ch]) out += PRIVATE_BULLETS[ch];
            else if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/.test(ch)) continue;
            else out += ch;
        }
        return out.replace(/ /g, ' ');
    }

    function esc(s) {
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    /** Nama font PDF (mis. "BCDEEE+TimesNewRomanPS-BoldMT") -> nama font Word ("Times New Roman"). */
    function normalizeFontName(name, family) {
        let n = String(name || '');
        n = n.replace(/^[A-Z]{6}\+/, '');
        n = n.replace(/(PS)?MT$/i, '');
        n = n.replace(/[,\-_ ]*(Bold|Italic|Oblique|Regular|Semibold|SemiBold|Demi|Black|Light|Medium|BoldItalic|BoldOblique|It|Bd)+$/i, '');
        n = n.replace(/[,\-_ ]*(Bold|Italic|Oblique)+$/i, '');
        n = n.replace(/PS$/i, '');
        n = n.replace(/[,\-_]+$/, '');
        n = n.replace(/([a-z])([A-Z])/g, '$1 $2');
        n = n.replace(/\s+/g, ' ').trim();
        const generic = /^(g_d\d|f\d+$|font|undefined|Type3)/i.test(n) || n.length < 3;
        if (!n || generic) {
            const fam = String(family || '').toLowerCase();
            if (fam.includes('mono') || fam.includes('courier')) return 'Courier New';
            if (fam.includes('sans')) return 'Arial';
            return 'Times New Roman';
        }
        const map = {
            'Times New Roman': 'Times New Roman', 'TimesNewRoman': 'Times New Roman', 'Times': 'Times New Roman',
            'Arial': 'Arial', 'Helvetica': 'Arial', 'Courier New': 'Courier New', 'Courier': 'Courier New',
            'Symbol': 'Symbol', 'Cambria Math': 'Cambria Math', 'Calibri': 'Calibri', 'Cambria': 'Cambria'
        };
        // Font bebas yang tidak ada di Windows/Word: pakai padanan yang lebar hurufnya paling dekat
        const key = n.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (/^(liberationmono|dejavusansmono|notosansmono|nimbusmono|cousine|freemono|cmtt|lmmono)/.test(key)) return 'Courier New';
        if (/^dejavusans/.test(key)) return 'Verdana';
        if (/^dejavuserif/.test(key)) return 'Georgia';
        if (/^(liberationsans|nimbussan|arimo|freesans|texgyreheros)/.test(key)) return 'Arial';
        if (/^(liberationserif|nimbusrom|tinos|freeserif|texgyretermes|stix|cm(r|mi|sy|ex|bx|ti|sl|csc)\d|lmroman|sf(rm|bx|ti)\d)/.test(key)) return 'Times New Roman';
        if (key === 'carlito') return 'Calibri';
        if (key === 'caladea') return 'Cambria';
        for (const k of Object.keys(map)) if (n.toLowerCase() === k.toLowerCase()) return map[k];
        return n;
    }

    /** Margin kiri = x terkecil yang dipakai cukup banyak baris (bukan hasil indentasi daftar). */
    function robustLeft(xs, fallback) {
        if (!xs.length) return fallback;
        const m = new Map();
        xs.forEach(x => { const k = Math.round(x / 3) * 3; m.set(k, (m.get(k) || 0) + 1); });
        const need = Math.max(2, Math.ceil(xs.length * 0.1));
        const keys = Array.from(m.keys()).sort((a, b) => a - b);
        for (const k of keys) if (m.get(k) >= need) return k;
        return Math.min(...xs);
    }

    function median(arr) {
        if (!arr.length) return 0;
        const a = arr.slice().sort((x, y) => x - y);
        return a[Math.floor(a.length / 2)];
    }

    /** Nilai yang paling sering muncul (dengan pembulatan ke `bin`), diurutkan berdasar bobot. */
    function modeOf(values, bin, weights) {
        const m = new Map();
        values.forEach((v, i) => {
            const k = Math.round(v / bin) * bin;
            m.set(k, (m.get(k) || 0) + (weights ? weights[i] : 1));
        });
        let best = null, bw = -1;
        m.forEach((w, k) => { if (w > bw) { bw = w; best = k; } });
        return best;
    }

    /* ------------------------------------------------------------------ */
    /* 1. Ambil data mentah satu halaman dari PDF.js                       */
    /* ------------------------------------------------------------------ */

    /**
     * Baca semua goresan vektor pada halaman: garis datar/tegak, bidang berwarna, dan posisi+warna setiap teks.
     * Koordinat hasil memakai koordinat halaman (y ke bawah).
     */
    function readVectors(opList, viewport, pdfjsLib) {
        const Util = pdfjsLib.Util, OPS = pdfjsLib.OPS;
        const h = [], v = [], fills = [], shows = [];
        const hex = a => a && a.length >= 3 ? Array.from(a).slice(0, 3).map(n => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0')).join('').toUpperCase() : null;
        let st = { ctm: [1, 0, 0, 1, 0, 0], fill: '000000', stroke: '000000', lw: 1, font: 0, cs: 0, ws: 0, hs: 1, rise: 0, lead: 0, clip: null, fa: 1, sa: 1 };
        // warna transparan dicampur dengan putih kertas
        const mix = (c, a) => !c || a >= 0.995 ? c : hex([0, 2, 4].map(i => 255 - (255 - parseInt(c.slice(i, i + 2), 16)) * a));
        const stack = [];
        let tm = [1, 0, 0, 1, 0, 0], tx = 0, ty = 0, lx = 0, ly = 0;
        let clipNext = false;
        let path = [], sub = 0, full = Util.transform(viewport.transform, st.ctm);
        const setCtm = m => { st.ctm = m; full = Util.transform(viewport.transform, m); };
        const pop = () => { if (stack.length) { st = stack.pop(); full = Util.transform(viewport.transform, st.ctm); } };
        const pt = (x, y) => [full[0] * x + full[2] * y + full[4], full[1] * x + full[3] * y + full[5]];
        const addLine = (a, b, t, c) => {
            const dx = Math.abs(b[0] - a[0]), dy = Math.abs(b[1] - a[1]), lim = Math.max(0.8, t * 0.5);
            t = Math.max(0.25, t);
            if (dy <= lim && dx >= 2 && dx > dy) h.push({ x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0]), y: (a[1] + b[1]) / 2, t, c });
            else if (dx <= lim && dy >= 2) v.push({ y0: Math.min(a[1], b[1]), y1: Math.max(a[1], b[1]), x: (a[0] + b[0]) / 2, t, c });
        };
        const applyClip = () => {
            if (!clipNext) return;
            clipNext = false;
            if (!path.length) return;
            const xs = [].concat(...path.map(s => [s.a[0], s.b[0]])), ys = [].concat(...path.map(s => [s.a[1], s.b[1]]));
            const c = st.clip || [-1e6, -1e6, 1e6, 1e6];
            st.clip = [Math.max(c[0], Math.min(...xs)), Math.max(c[1], Math.min(...ys)), Math.min(c[2], Math.max(...xs)), Math.min(c[3], Math.max(...ys))];
        };
        const addFill = (x0, y0, x1, y1, c) => {
            if (st.clip) { x0 = Math.max(x0, st.clip[0]); y0 = Math.max(y0, st.clip[1]); x1 = Math.min(x1, st.clip[2]); y1 = Math.min(y1, st.clip[3]); }
            if (x1 <= x0 || y1 <= y0) return;
            const w = x1 - x0, hh = y1 - y0;
            if (hh <= 2.6 && w >= 2 && w > hh) h.push({ x0, x1, y: (y0 + y1) / 2, t: Math.max(0.25, hh), c });
            else if (w <= 2.6 && hh >= 2) v.push({ y0, y1, x: (x0 + x1) / 2, t: Math.max(0.25, w), c });
            else if (w >= 6 && hh >= 5) fills.push({ x0, y0, x1, y1, c });
        };
        const paint = (doFill, doStroke, close) => {
            const sc = Math.hypot(st.ctm[0], st.ctm[1]) || 1;
            const bySub = new Map();
            path.forEach(s => { if (!bySub.has(s.sub)) bySub.set(s.sub, []); bySub.get(s.sub).push(s); });
            bySub.forEach(list => {
                const curved = list.some(s => s.curve);
                const xs = [], ys = [];
                list.forEach(s => { xs.push(s.a[0], s.b[0]); ys.push(s.a[1], s.b[1]); });
                const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
                const isRect = list[0].rect;
                if (doFill) {
                    const straight = s => !s.curve && (Math.abs(s.a[0] - s.b[0]) < 0.8 || Math.abs(s.a[1] - s.b[1]) < 0.8);
                    // persegi, termasuk yang sudutnya membulat
                    const axis = isRect || (!curved ? list.every(straight)
                        : list.reduce((n, s) => n + (straight(s) ? Math.abs(s.a[0] - s.b[0]) + Math.abs(s.a[1] - s.b[1]) : 0), 0) >= (x1 - x0 + y1 - y0) * 1.2);
                    if (axis && st.fa > 0.02) addFill(x0, y0, x1, y1, mix(st.fill, st.fa));
                }
                if (doStroke && st.sa > 0.02) {
                    const t = st.lw * sc, ink = mix(st.stroke, st.sa);
                    if (isRect) {
                        addLine([x0, y0], [x1, y0], t, ink); addLine([x0, y1], [x1, y1], t, ink);
                        addLine([x0, y0], [x0, y1], t, ink); addLine([x1, y0], [x1, y1], t, ink);
                    } else {
                        list.forEach(s => { if (!s.curve) addLine(s.a, s.b, t, ink); });
                        if (close && list.length > 1) addLine(list[list.length - 1].b, list[0].a, t, ink);
                    }
                }
            });
            applyClip();
            path = [];
        };
        for (let i = 0; i < opList.fnArray.length; i++) {
            const fn = opList.fnArray[i], args = opList.argsArray[i];
            switch (fn) {
                case OPS.save: stack.push(Object.assign({}, st)); break;
                case OPS.restore: pop(); break;
                case OPS.transform: setCtm(Util.transform(st.ctm, args)); break;
                case OPS.paintFormXObjectBegin: stack.push(Object.assign({}, st)); if (args && args[0]) setCtm(Util.transform(st.ctm, args[0])); break;
                case OPS.paintFormXObjectEnd: pop(); break;
                case OPS.setLineWidth: st.lw = args[0]; break;
                case OPS.setGState: (args[0] || []).forEach(([k, val]) => { if (k === 'ca') st.fa = val; else if (k === 'CA') st.sa = val; }); break;
                case OPS.setFillRGBColor: st.fill = hex(args); break;
                case OPS.setStrokeRGBColor: st.stroke = hex(args); break;
                case OPS.setFillColorN: st.fill = null; break;
                case OPS.setStrokeColorN: st.stroke = null; break;
                case OPS.constructPath: {
                    const ops = args[0], co = args[1];
                    let k = 0, c = [0, 0], start = c;
                    for (const op of ops) {
                        if (op === OPS.moveTo) { c = start = pt(co[k++], co[k++]); sub++; }
                        else if (op === OPS.lineTo) { const n = pt(co[k++], co[k++]); path.push({ sub, a: c, b: n }); c = n; }
                        else if (op === OPS.rectangle) {
                            const x = co[k++], y = co[k++], w = co[k++], hh = co[k++];
                            path.push({ sub: ++sub, rect: true, a: pt(x, y), b: pt(x + w, y + hh) });
                            c = start = pt(x, y); sub++;
                        } else if (op === OPS.curveTo || op === OPS.curveTo2 || op === OPS.curveTo3) {
                            k += op === OPS.curveTo ? 6 : 4;
                            const n = pt(co[k - 2], co[k - 1]); path.push({ sub, a: c, b: n, curve: true }); c = n;
                        } else if (op === OPS.closePath) { path.push({ sub, a: c, b: start }); c = start; }
                    }
                    break;
                }
                case OPS.stroke: paint(false, true); break;
                case OPS.closeStroke: paint(false, true, true); break;
                case OPS.fill: case OPS.eoFill: paint(true, false); break;
                case OPS.fillStroke: case OPS.eoFillStroke: paint(true, true); break;
                case OPS.closeFillStroke: case OPS.closeEOFillStroke: paint(true, true, true); break;
                case OPS.clip: case OPS.eoClip: clipNext = true; break;
                case OPS.endPath: applyClip(); path = []; break;
                // teks: hanya posisi awal-akhir dan warnanya
                case OPS.beginText: tm = [1, 0, 0, 1, 0, 0]; tx = ty = lx = ly = 0; break;
                case OPS.setFont: st.fontId = args[0]; st.font = args[1]; break;
                case OPS.setCharSpacing: st.cs = args[0]; break;
                case OPS.setWordSpacing: st.ws = args[0]; break;
                case OPS.setHScale: st.hs = args[0] / 100; break;
                case OPS.setTextRise: st.rise = args[0]; break;
                case OPS.setLeading: st.lead = -args[0]; break;
                case OPS.setTextMatrix: tm = args.length === 1 ? args[0] : args; tx = ty = lx = ly = 0; break;
                case OPS.moveText: tx = lx += args[0]; ty = ly += args[1]; break;
                case OPS.setLeadingMoveText: st.lead = args[1]; tx = lx += args[0]; ty = ly += args[1]; break;
                case OPS.nextLine: tx = lx; ty = ly += st.lead; break;
                case OPS.showText: {
                    let adv = 0;
                    for (const g of args[0] || []) {
                        if (typeof g === 'number') adv -= g * st.font / 1000;
                        else if (g) adv += (g.width || 0) * st.font / 1000 + (g.isSpace ? st.ws : 0) + st.cs;
                    }
                    const at = x => pt(tm[0] * x + tm[2] * (ty + st.rise) + tm[4], tm[1] * x + tm[3] * (ty + st.rise) + tm[5]);
                    const a = at(tx); tx += adv * st.hs; const b = at(tx);
                    shows.push({ x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0]), y: a[1], c: mix(st.fill, st.fa), font: st.fontId });
                    break;
                }
                default:
            }
        }
        return { h, v, fills, shows };
    }

    /** Pasangkan goresan teks (warna dan font asli) ke potongan teks berdasarkan posisinya. */
    function matchShownText(items, shows, apply) {
        const rows = new Map();
        shows.forEach(s => {
            const k = Math.round(s.y);
            if (!rows.has(k)) rows.set(k, []);
            rows.get(k).push(s);
        });
        items.forEach(it => {
            if (it.blank) return;
            let best = null, bo = 0;
            for (let k = Math.round(it.y) - 1; k <= Math.round(it.y) + 1; k++) (rows.get(k) || []).forEach(s => {
                const o = Math.min(s.x1, it.x1) - Math.max(s.x0, it.x);
                if (o > bo) { bo = o; best = s; }
            });
            if (best) apply(it, best);
        });
    }

    /** Satukan potongan garis yang segaris dan bersambung (Word menggambar garis tabel per sel). */
    function mergeSegments(segs, pos, a, b) {
        if (segs.length > 20000) return [];
        const out = [];
        const sorted = segs.slice().sort((p, q) => p[pos] - q[pos]);
        for (let i = 0; i < sorted.length;) {
            let j = i + 1;
            while (j < sorted.length && sorted[j][pos] - sorted[j - 1][pos] <= 0.6 && sorted[j][pos] - sorted[i][pos] <= 1.6) j++;
            let cur = null;
            sorted.slice(i, j).sort((p, q) => p[a] - q[a]).forEach(s => {
                if (cur && s[a] <= cur[b] + 3) {
                    if (s[b] - s[a] > cur.longest) { cur.longest = s[b] - s[a]; cur.c = s.c; }
                    cur[b] = Math.max(cur[b], s[b]); cur.t = Math.max(cur.t, s.t);
                } else { cur = Object.assign({ longest: s[b] - s[a] }, s); out.push(cur); }
            });
            i = j;
        }
        return out.filter(s => s[b] - s[a] >= 4);
    }

    /** Garis tipis tepat di bawah tulisan, selebar tulisannya = garis bawah (bukan garis pemisah). */
    function markUnderlines(items, segs, vsegs) {
        const used = new Set();
        const text = items.filter(it => !it.blank);
        segs.forEach(r => {
            if (r.t > 2.4) return;
            // sisi bawah kotak kecil (mis. jawaban berbingkai), bukan garis bawah
            if (vsegs.some(v => (Math.abs(v.x - r.x0) < 1.5 || Math.abs(v.x - r.x1) < 1.5) && Math.abs(v.y1 - r.y) < 1.5)) return;
            const hit = text.filter(it => r.y >= it.y - it.size * 0.02 && r.y <= it.y + it.size * 0.3 &&
                Math.min(r.x1, it.x1) - Math.max(r.x0, it.x) >= it.w * 0.6);
            if (!hit.length) return;
            const x0 = Math.min(...hit.map(it => it.x)), x1 = Math.max(...hit.map(it => it.x1));
            if (r.x0 < x0 - 5 || r.x1 > x1 + 5) return;
            hit.forEach(it => { it.underline = true; });
            used.add(r);
        });
        return used;
    }

    /**
     * Susun kisi tabel dari garis-garis yang saling bersentuhan. Setiap sel tahu kolom, baris, gabungan sel,
     * garis tepi, dan warna latarnya, jadi isi sel tidak perlu ditebak dari posisi teks.
     */
    function detectGrids(hs, vs, fills, W, H) {
        const used = new Set(), grids = [];
        if (!hs.length || !vs.length || hs.length * vs.length > 4e6) return { grids, used };
        const parent = hs.concat(vs).map((_, i) => i);
        const find = i => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
        const T = 2.5;
        hs.forEach((h, i) => vs.forEach((v, j) => {
            if (v.x >= h.x0 - T && v.x <= h.x1 + T && h.y >= v.y0 - T && h.y <= v.y1 + T) parent[find(i)] = find(hs.length + j);
        }));
        const comps = new Map();
        hs.concat(vs).forEach((s, i) => {
            const r = find(i);
            if (!comps.has(r)) comps.set(r, { h: [], v: [] });
            comps.get(r)[i < hs.length ? 'h' : 'v'].push(s);
        });
        const cluster = vals => {
            const out = [];
            vals.sort((a, b) => a - b).forEach(x => {
                const c = out[out.length - 1];
                if (c && x - c[0] <= 4) c.push(x); else out.push([x]);
            });
            return out.map(c => c.reduce((a, b) => a + b, 0) / c.length);
        };
        comps.forEach(cp => {
            if (cp.h.length < 2 || !cp.v.length) return;
            const xs = cluster(cp.v.map(v => v.x)), ys = cluster(cp.h.map(h => h.y));
            // tabel tanpa garis tepi luar: pakai ujung garis datar/tegak sebagai tepi
            const hx0 = Math.min(...cp.h.map(h => h.x0)), hx1 = Math.max(...cp.h.map(h => h.x1));
            const vy0 = Math.min(...cp.v.map(v => v.y0)), vy1 = Math.max(...cp.v.map(v => v.y1));
            if (hx0 < xs[0] - 8) xs.unshift(hx0);
            if (hx1 > xs[xs.length - 1] + 8) xs.push(hx1);
            if (vy0 < ys[0] - 8) ys.unshift(vy0);
            if (vy1 > ys[ys.length - 1] + 8) ys.push(vy1);
            const C = xs.length - 1, R = ys.length - 1;
            if (C < 1 || R < 1 || C * R > 6000 || C > 60) return;
            const x0 = xs[0], x1 = xs[C], y0 = ys[0], y1 = ys[R];
            if (x1 - x0 < 40 || y1 - y0 < 11) return;
            if (C * R <= 2 && (y1 - y0 > H * 0.88)) return;     // bingkai halaman, bukan tabel

            const cover = (list, pos, at, a, b, lo, hi) => {
                let sum = 0, best = null, bl = 0;
                list.forEach(s => {
                    if (Math.abs(s[pos] - at) > 4) return;
                    const o = Math.min(s[b], hi) - Math.max(s[a], lo);
                    if (o > 0) { sum += o; if (o > bl) { bl = o; best = s; } }
                });
                return sum >= (hi - lo) * 0.55 ? { t: best.t, c: best.c || '000000' } : null;
            };
            const vb = [], hb = [];
            for (let r = 0; r < R; r++) { vb.push([]); for (let c = 0; c <= C; c++) vb[r].push(cover(cp.v, 'x', xs[c], 'y0', 'y1', ys[r], ys[r + 1])); }
            for (let r = 0; r <= R; r++) { hb.push([]); for (let c = 0; c < C; c++) hb[r].push(cover(cp.h, 'y', ys[r], 'x0', 'x1', xs[c], xs[c + 1])); }

            const owner = Array.from({ length: R }, () => new Array(C).fill(null));
            const cells = [];
            for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) {
                if (owner[r][c]) continue;
                let cs = 1, rs = 1;
                while (c + cs < C && !owner[r][c + cs] && !vb[r][c + cs]) cs++;
                const canGrow = rr => {
                    for (let k = c; k < c + cs; k++) if (owner[rr][k] || hb[rr][k] || (k > c && vb[rr][k])) return false;
                    return true;
                };
                while (r + rs < R && canGrow(r + rs)) rs++;
                const cell = {
                    r, c, rs, cs, x0: xs[c], x1: xs[c + cs], y0: ys[r], y1: ys[r + rs], shade: null,
                    bd: { top: hb[r][c], bottom: hb[r + rs][c], left: vb[r][c], right: vb[r][c + cs] }
                };
                // latar sel sering digambar per potongan: jumlahkan luasnya per warna, yang terakhir menang
                const area = (cell.x1 - cell.x0) * (cell.y1 - cell.y0), sums = new Map();
                fills.forEach(f => {
                    const w = Math.min(f.x1, cell.x1) - Math.max(f.x0, cell.x0), hh = Math.min(f.y1, cell.y1) - Math.max(f.y0, cell.y0);
                    if (w <= 0 || hh <= 0 || (f.x1 - f.x0 > W * 0.95 && f.y1 - f.y0 > H * 0.8)) return;
                    const sum = (sums.get(f.c) || 0) + w * hh;
                    sums.set(f.c, sum);
                    if (sum >= area * 0.55) cell.shade = f.c && f.c !== 'FFFFFF' ? f.c : null;
                });
                for (let i = r; i < r + rs; i++) for (let k = c; k < c + cs; k++) owner[i][k] = cell;
                cells.push(cell);
            }
            grids.push({ x0, x1, y0, y1, xs, ys, cells, owner, segs: cp.h.concat(cp.v) });
        });
        // kotak di dalam kotak: pakai tabelnya, bukan bingkai luarnya; kotak kecil di dalam sel diabaikan
        const inside = (a, b) => a !== b && a.x0 >= b.x0 - 1 && a.x1 <= b.x1 + 1 && a.y0 >= b.y0 - 1 && a.y1 <= b.y1 + 1;
        const outer = grids.filter(g => !(g.cells.length <= 2 && grids.some(o => o.cells.length > 2 && inside(o, g))));
        const keep = outer.filter(g => !outer.some(o => inside(g, o)));
        keep.forEach(g => { g.segs.forEach(s => used.add(s)); delete g.segs; });
        keep.push(...colorBoxes(fills, keep, W, H));
        return { grids: keep, used };
    }

    /** Kotak berwarna tanpa garis (judul berlatar, catatan, blok kode) = tabel satu sel dengan warna latar. */
    function colorBoxes(fills, grids, W, H) {
        const hit = (a, b, m) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > m && Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > m;
        const cand = fills.filter(f => f.c && luma(f.c) < 0.985 && f.x1 - f.x0 >= 60 && f.y1 - f.y0 >= 11 && f.y1 - f.y0 < H * 0.6 && !(f.x1 - f.x0 > W * 0.95 && f.y1 - f.y0 > H * 0.3))
            .filter(f => !grids.some(g => hit(f, g, 1)))
            .sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0));
        const out = [];
        if (cand.length > 300) return out;
        cand.forEach(f => { if (!out.some(o => hit(f, o, 1))) out.push(f); });
        // berdampingan atau bertumpuk banyak = tabel tanpa garis; biarkan deteksi kolom yang menanganinya
        const beside = f => out.some(o => o !== f && Math.min(o.y1, f.y1) - Math.max(o.y0, f.y0) > 3);
        const touching = f => out.filter(o => o !== f && Math.abs(o.x0 - f.x0) < 2 && Math.abs(o.x1 - f.x1) < 2 && (Math.abs(o.y0 - f.y1) < 1.5 || Math.abs(o.y1 - f.y0) < 1.5)).length;
        return out.filter(f => !beside(f) && touching(f) < 2).map(f => {
            const cell = { r: 0, c: 0, rs: 1, cs: 1, x0: f.x0, x1: f.x1, y0: f.y0, y1: f.y1, shade: f.c, bd: { top: null, bottom: null, left: null, right: null } };
            return { color: true, x0: f.x0, x1: f.x1, y0: f.y0, y1: f.y1, xs: [f.x0, f.x1], ys: [f.y0, f.y1], cells: [cell], owner: [[cell]] };
        });
    }

    /** Ambil objek gambar yang sudah didekode PDF.js; tunggu sebentar bila belum siap. */
    function getImageObj(page, im) {
        if (im.inline) return Promise.resolve(im.inline);
        return new Promise(resolve => {
            let done = false;
            const finish = v => { if (!done) { done = true; resolve(v); } };
            try {
                // gambar yang dipakai di beberapa halaman (logo, stempel) disimpan terpisah
                const store = /^g_/.test(im.id) ? page.commonObjs : page.objs;
                if (store.has(im.id)) return finish(store.get(im.id));
                store.get(im.id, finish);
            } catch (e) { return finish(null); }
            setTimeout(() => finish(null), 4000);
        });
    }

    async function collectPage(page, pdfjsLib, hooks) {
        hooks = hooks || {};
        const viewport = page.getViewport({ scale: 1 });
        const W = viewport.width, H = viewport.height;
        const Util = pdfjsLib.Util, OPS = pdfjsLib.OPS;

        const tc = await page.getTextContent({ normalizeWhitespace: false });
        let opList = null;
        try { opList = await page.getOperatorList(); } catch (e) { /* lanjut tanpa gambar/font */ }

        // Font dimuat terpisah dari teksnya. Tanpa ditunggu, nama, tebal, dan miring hilang di halaman-halaman awal.
        const fontIds = new Set(Object.keys(tc.styles || {}));
        if (opList) opList.fnArray.forEach((fn, i) => { if (fn === OPS.setFont) fontIds.add(opList.argsArray[i][0]); });
        await Promise.all(Array.from(fontIds).filter(n => /^g_/.test(n)).map(name => new Promise(resolve => {
            const timer = setTimeout(resolve, 3000);
            const done = () => { clearTimeout(timer); resolve(); };
            try { if (opList && !page.commonObjs.has(name)) page.commonObjs.get(name, done); else done(); } catch (e) { done(); }
        })));

        // Info font (nama asli, tebal, miring)
        const fontCache = {};
        function fontInfo(fontName) {
            if (fontCache[fontName]) return fontCache[fontName];
            let name = '', bold = false, italic = false;
            try {
                if (page.commonObjs.has(fontName)) {
                    const f = page.commonObjs.get(fontName);
                    name = f.name || f.fallbackName || '';
                    bold = !!f.bold; italic = !!f.italic;
                }
            } catch (e) { /* font belum termuat */ }
            const style = tc.styles && tc.styles[fontName] ? tc.styles[fontName] : {};
            if (/bold|black|heavy|semibold|demi/i.test(name)) bold = true;
            if (/italic|oblique/i.test(name)) italic = true;
            return (fontCache[fontName] = {
                known: !!name,
                family: normalizeFontName(name, style.fontFamily),
                bold, italic
            });
        }

        const items = [];
        for (const it of tc.items) {
            if (typeof it.str !== 'string' || it.str === '') continue;
            const m = Util.transform(viewport.transform, it.transform);
            const size = Math.hypot(m[0], m[1]);
            if (size < 1) continue;
            // teks vertikal/miring tajam tidak dipetakan ke aliran paragraf
            if (Math.abs(m[1]) > Math.abs(m[0]) * 0.5) continue;
            const fi = fontInfo(it.fontName);
            let w = Math.abs(it.width) || 0, x = m[4], str = cleanText(it.str);
            // simbol yang sudah menjadi karakter biasa tidak ada di font Symbol/Wingdings
            if (/symbol|wingdings|webdings/i.test(fi.family) && !/[\uE000-\uF8FF]/.test(str)) fi.family = 'Arial';
            const base = { fontId: it.fontName, y: m[5], size, family: fi.family, bold: fi.bold, italic: fi.italic, link: null };
            if (!str.trim()) { items.push(Object.assign(base, { str: ' ', x, w, x1: x + w, blank: true })); continue; }
            // Spasi di tepi dicatat sebagai penanda supaya x dan x1 tepat di tepi huruf (penting untuk kolom dan margin)
            const lead = /^\s*/.exec(str)[0].length, trail = /\s*$/.exec(str)[0].length;
            if (lead || trail) {
                const cut = n => Math.min(n * size * 0.25, w * 0.4);
                const l = cut(lead), t = cut(trail);
                x += l; w -= l + t; str = str.trim();
            }
            // PDF.js menambah spasi semu pada teks rata kiri-kanan
            if (!/courier|consol|mono/i.test(fi.family)) str = str.replace(/(\S) {2,3}(?=\S)/g, '$1 ');
            // PDF.js mengurai '…' menjadi '...'; kembalikan bila lebarnya memang selebar elipsis
            const dots = (str.match(/\.{6,}/g) || []).join('').length;
            if (dots && (w - (str.length - dots) * size * 0.42) / (dots * size) > 0.29) {
                str = str.replace(/\.{6,}/g, d => '…'.repeat(Math.floor(d.length / 3)) + '.'.repeat(d.length % 3));
            }
            items.push(Object.assign(base, { str, x, w, x1: x + w, spB: lead > 0, spA: trail > 0 }));
        }

        // Tautan
        const links = [];
        try {
            const anns = await page.getAnnotations();
            for (const a of anns) {
                if (a.subtype === 'Link' && a.url && a.rect) {
                    const r = viewport.convertToViewportRectangle(a.rect);
                    links.push({
                        x0: Math.min(r[0], r[2]), x1: Math.max(r[0], r[2]),
                        y0: Math.min(r[1], r[3]), y1: Math.max(r[1], r[3]), url: a.url
                    });
                }
            }
        } catch (e) { /* abaikan */ }
        for (const it of items) {
            const cx = it.x + it.w / 2, cy = it.y - it.size * 0.3;
            const l = links.find(k => cx >= k.x0 && cx <= k.x1 && cy >= k.y0 && cy <= k.y1);
            if (l) it.link = l.url;
        }

        // Gambar (dengan posisi dari CTM). Posisi selalu dihitung (dipakai untuk deteksi halaman scan);
        // data gambar langsung dienkode per halaman agar memori tidak menumpuk pada PDF ratusan halaman.
        const images = [];
        let imageArea = 0;
        if (opList) {
            let ctm = [1, 0, 0, 1, 0, 0];
            const stack = [];
            for (let i = 0; i < opList.fnArray.length; i++) {
                const fn = opList.fnArray[i], args = opList.argsArray[i];
                if (fn === OPS.save) stack.push(ctm.slice());
                else if (fn === OPS.restore) { if (stack.length) ctm = stack.pop(); }
                else if (fn === OPS.transform) ctm = Util.transform(ctm, args);
                else if (fn === OPS.paintFormXObjectBegin) { stack.push(ctm.slice()); if (args && args[0]) ctm = Util.transform(ctm, args[0]); }
                else if (fn === OPS.paintFormXObjectEnd) { if (stack.length) ctm = stack.pop(); }
                else if (fn === OPS.paintImageXObject || fn === OPS.paintJpegXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageXObjectRepeat) {
                    const full = Util.transform(viewport.transform, ctm);
                    const xs = [], ys = [];
                    [[0, 0], [1, 0], [0, 1], [1, 1]].forEach(([u, v]) => {
                        xs.push(full[0] * u + full[2] * v + full[4]);
                        ys.push(full[1] * u + full[3] * v + full[5]);
                    });
                    const box = {
                        x: Math.min(...xs), y: Math.min(...ys),
                        w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys)
                    };
                    if (box.w < 12 || box.h < 12) continue;
                    // gambar yang diputar: simpan ukuran asli dan sudutnya
                    const deg = Math.atan2(full[1], full[0]) * 180 / Math.PI, w0 = Math.hypot(full[0], full[1]), h0 = Math.hypot(full[2], full[3]);
                    if (Math.abs(deg) > 0.7 && full[0] * full[3] - full[1] * full[2] < 0) box.rot = { deg, w: w0, h: h0 };
                    imageArea += Math.min(box.w, W) * Math.min(box.h, H);
                    images.push({ box, id: fn === OPS.paintInlineImageXObject ? null : args[0], inline: fn === OPS.paintInlineImageXObject ? args[0] : null });
                }
            }
        }
        // Garis, bidang warna, garis bawah, dan warna teks
        const vec = opList ? readVectors(opList, viewport, pdfjsLib) : { h: [], v: [], fills: [], shows: [] };
        matchShownText(items, vec.shows, (it, s) => {
            if (s.c && !/^0[0-9A-F]0[0-9A-F]0[0-9A-F]$/.test(s.c)) it.color = s.c;
            // Font standar yang tidak ditanam di PDF hanya bernama "Times"/"Helvetica" di data teks; tebal dan miringnya ada di sini
            const fi = s.font && s.font !== it.fontId ? fontInfo(s.font) : null;
            if (fi && fi.known) { it.family = /symbol|wingdings|webdings/i.test(fi.family) ? 'Arial' : fi.family; it.bold = fi.bold; it.italic = fi.italic; }
        });
        // garis putih hanya berarti di atas bidang berwarna (pemisah sel), selebihnya tidak terlihat
        const tinted = vec.fills.filter(f => f.c && luma(f.c) < 0.96);
        const seen = (s, x, y) => !s.c || luma(s.c) < 0.96 || tinted.some(f => x > f.x0 - 2 && x < f.x1 + 2 && y > f.y0 - 2 && y < f.y1 + 2);
        const hseg = mergeSegments(vec.h.filter(s => seen(s, (s.x0 + s.x1) / 2, s.y)), 'y', 'x0', 'x1');
        const vseg = mergeSegments(vec.v.filter(s => seen(s, s.x, (s.y0 + s.y1) / 2)), 'x', 'y0', 'y1');
        const found = detectGrids(hseg, vseg, vec.fills, W, H);
        const grids = found.grids;
        const underlines = markUnderlines(items, hseg.filter(r => !found.used.has(r)), vseg);
        const visible = r => !r.c || luma(r.c) < 0.93;
        const hrules = hseg.filter(r => !found.used.has(r) && !underlines.has(r) && r.x1 - r.x0 >= 30 && visible(r));
        const vrules = vseg.filter(r => !found.used.has(r) && r.y1 - r.y0 >= 14 && visible(r));

        let charCount = items.reduce((n, it) => n + it.str.trim().length, 0);
        const imageCoverage = imageArea / (W * H);
        // tanpa teks tapi ada yang digambar: hasil scan, atau teks yang sudah diubah menjadi kurva/vektor
        const drawn = !!opList && opList.fnArray.length > 40;
        let scanned = charCount < 15 && (imageCoverage > 0.4 || drawn);
        let scanImage = null, ocr = false, ocrFigures = [];

        if (scanned && hooks.ocrPage) {
            // Halaman scan: kenali teks (OCR) lalu perlakukan seperti halaman teks biasa
            try {
                const res = await hooks.ocrPage(page, W, H);
                const ocrItems = Array.isArray(res) ? res : (res && res.items) || [];
                if (res && res.figures) ocrFigures = res.figures;
                if (ocrItems && ocrItems.length) {
                    items.push(...ocrItems);
                    charCount = items.reduce((n, it) => n + it.str.trim().length, 0);
                    ocr = true;
                    scanned = charCount < 15;
                }
            } catch (e) { /* OCR gagal: jatuh ke gambar halaman */ }
        }

        if (scanned && hooks.renderPage) {
            // satu gambar besar menutupi halaman: pakai gambar asli, jika tidak render halaman
            const big = images.filter(im => im.box.w * im.box.h > W * H * 0.85).sort((a, c) => c.box.w * c.box.h - a.box.w * a.box.h)[0];
            if (big && hooks.encodeImage) {
                const obj = await getImageObj(page, big);
                if (obj) scanImage = await hooks.encodeImage(obj);
            }
            if (!scanImage) scanImage = await hooks.renderPage(page, W, H);
        }

        // Gambar biasa (bukan halaman scan, bukan latar penuh di bawah teks hasil OCR)
        const outImages = [];
        if (!scanned && hooks.encodeImage) {
            for (const im of images) {
                const area = im.box.w * im.box.h;
                if (area > W * H * 0.8 && charCount > 40) continue;   // latar belakang / gambar scan di balik teks OCR
                const obj = await getImageObj(page, im);
                if (!obj) continue;
                const enc = await hooks.encodeImage(obj);
                if (enc) outImages.push({ box: im.box, enc });
            }
        }

        // bagan/foto yang ditemukan pada halaman scan ikut sebagai gambar
        if (!scanned && ocrFigures.length) ocrFigures.forEach(f => { if (f && f.enc) outImages.push(f); });

        return { W, H, items, images: outImages, hrules, vrules, grids, charCount, scanned, scanImage, ocr, imageCoverage };
    }

    /** Huruf kapital nyasar khas OCR di akhir/awal kata. */
    function fixOcrCase(t) {
        if (t.length > 1 && /[\/-]/.test(t)) return t.split(/([\/-])/).map(p => (p === '/' || p === '-' ? p : fixOcrCase(p))).join('');
        let m = /^([A-Z][a-z]{2,})([A-Z])([.,;:]?)$/.exec(t);
        if (m) return m[1] + m[2].toLowerCase() + m[3];
        m = /^([A-Z])([A-Z])([a-z]{2,})([.,;:]?)$/.exec(t);
        if (m) return m[1] + m[2].toLowerCase() + m[3] + m[4];
        return t;
    }

    /**
     * Ubah hasil Tesseract (opsi blocks: true) menjadi item teks yang sama bentuknya dengan item PDF.js.
     * k = faktor piksel gambar -> poin halaman.
     */
    function ocrToItems(data, k, opts) {
        opts = opts || {};
        const minConf = opts.minConfidence != null ? opts.minConfidence : 35;
        const family = opts.family || 'Arial';
        const items = [];
        (data && data.blocks || []).forEach(block => (block.paragraphs || []).forEach(par => (par.lines || []).forEach(line => {
            // garis tepi kotak/tabel sering terbaca sebagai "|" atau "[": buang
            const allWords = (line.words || []).filter(w => w.text && w.text.trim() && !/^[|\[\]{}_]+$/.test(w.text.trim()));
            const okConf = w => w.confidence == null || w.confidence >= minConf;
            // titik-titik daftar isi membuat kata itu berkeyakinan rendah: deteksi sebelum disaring
            let leaderIdx = allWords.findIndex(w => /\.{3,}|…{2,}/.test(w.text));
            if (leaderIdx < 0 && allWords.length >= 4) {
                const last = allWords.length - 1;
                if (/^\d{1,4}\W*$/.test(allWords[last].text) || /\d{1,3}$/.test(allWords[last].text)) {
                    let j = last - 1;
                    while (j >= 1 && allWords[j].confidence != null && allWords[j].confidence < 55) j--;
                    if (last - j - 1 >= 2) leaderIdx = j + 1;
                }
            }
            const words = leaderIdx >= 0
                ? allWords.slice(0, leaderIdx).filter(okConf).concat(allWords.slice(leaderIdx))
                : allWords.filter(okConf);
            if (!words.length) return;
            // derau: baris berisi satu karakter saja (mis. logo terbaca "D")
            if (words.map(w => w.text).join('').replace(/[^A-Za-z0-9]/g, '').length <= 1) return;
            const lb = line.bbox;
            const ra = line.rowAttributes || {};
            const rowH = ra.row_height || (lb.y1 - lb.y0);
            // tinggi baris Tesseract (ascender + x-height + descender) kira-kira 0,92x ukuran font (dikalibrasi dari teks 12 pt)
            let sizeRaw = rowH * k / 0.92;
            // Font asli tidak diketahui dan Word memakai Arial: jangan sampai baris jadi lebih lebar dari aslinya
            // (rata-rata lebar huruf Arial untuk teks campuran ~0,5 em), agar halaman tidak meluap.
            const lineChars = words.reduce((n, w) => n + w.text.length, 0) + words.length - 1;
            if (lineChars >= 30) {
                const lineW = (words[words.length - 1].bbox.x1 - words[0].bbox.x0) * k;
                sizeRaw = Math.min(sizeRaw, lineW / (lineChars * 0.5));
            }
            const size = clamp(Math.round(sizeRaw * 2) / 2, 5, 60);
            const bl = line.baseline;
            const baseAt = x => {
                if (bl && bl.has_baseline !== false && bl.x1 !== bl.x0) return bl.y0 + (bl.y1 - bl.y0) * (x - bl.x0) / (bl.x1 - bl.x0);
                return lb.y1 - (ra.descenders || rowH * 0.2);
            };
            // Baris daftar isi: "Judul ........ 12" (titik-titik sering terbaca sebagai huruf acak)
            let use = words, pageNum = null;
            const li = leaderIdx >= 0 ? (allWords.length === words.length ? leaderIdx : words.indexOf(allWords[leaderIdx])) : -1;
            if (li >= 0) {
                const head = words.slice(0, li);
                const cut = /\.{3,}|…{2,}/.test(words[li].text) ? words[li].text.split(/\.{3,}|…{2,}/)[0] : '';
                if (cut.replace(/[.\s]/g, '')) head.push(Object.assign({}, words[li], { text: cut, bbox: words[li].bbox }));
                const last = words[words.length - 1];
                const m = /(\d{1,4})\D*$/.exec(last.text);
                if (words.length - 1 > li && m) pageNum = { w: last, num: m[1] };
                else if (words.length - 1 === li && /(\d{1,4})$/.test(words[li].text)) pageNum = { w: words[li], num: /(\d{1,4})$/.exec(words[li].text)[1] };
                use = head;
            }
            use.forEach(w => {
                const cx = (w.bbox.x0 + w.bbox.x1) / 2;
                const x = w.bbox.x0 * k, wd = (w.bbox.x1 - w.bbox.x0) * k;
                items.push({
                    str: fixOcrCase(cleanText(w.text)), x, y: baseAt(cx) * k, w: wd, x1: x + wd, size,
                    family, bold: !!w.is_bold, italic: !!w.is_italic, link: null
                });
            });
            if (li >= 0 && use.length) {
                const pw = pageNum ? pageNum.w : words[words.length - 1];
                const cx = (pw.bbox.x0 + pw.bbox.x1) / 2;
                items.push({
                    str: pageNum ? pageNum.num : '', x: pw.bbox.x0 * k, y: baseAt(cx) * k, w: (pw.bbox.x1 - pw.bbox.x0) * k,
                    x1: pw.bbox.x1 * k, size, family, bold: false, italic: false, link: null, tocNum: true
                });
            }
        })));
        // Ukuran huruf hasil OCR bervariasi tipis per baris: samakan ke ukuran teks isi halaman,
        // agar paragraf tidak terpecah dan tampilannya seragam. Judul yang jauh lebih besar tetap.
        if (opts.normalizeSizes !== false && items.length) {
            const wts = new Map();
            items.forEach(it => wts.set(it.size, (wts.get(it.size) || 0) + it.str.length));
            let mode = items[0].size, best = -1;
            wts.forEach((wv, sz) => { if (wv > best) { best = wv; mode = sz; } });
            items.forEach(it => { if (it.size >= mode * 0.72 && it.size <= mode * 1.28) it.size = mode; });
        }
        if (opts.boxed) items.forEach(it => { it.boxed = true; it.bold = true; });
        return items;
    }

    /** Ringkasan kualitas hasil Tesseract, untuk memilih mode segmentasi terbaik. */
    function ocrQuality(data) {
        let good = 0, lines = 0, shortLines = 0, leaders = 0;
        (data && data.blocks || []).forEach(b => (b.paragraphs || []).forEach(p => (p.lines || []).forEach(l => {
            const t = (l.words || []).map(w => w.text).join(' ').trim();
            if (!t) return;
            lines++;
            if (t.replace(/[^A-Za-z0-9]/g, '').length <= 3) shortLines++;
            if (/\.{4,}/.test(t)) leaders++;
            (l.words || []).forEach(w => { if (/^[A-Za-zÀ-ÿ]{3,}[.,;:]?$/.test(w.text) && (w.confidence == null || w.confidence >= 60)) good++; });
        })));
        return { good, lines, shortLines, leaders, needsRetry: lines > 4 && (shortLines / lines > 0.25 || leaders >= 3) };
    }

    /**
     * Cari wilayah grafik (bagan, diagram, foto, logo) pada halaman hasil render.
     * gray: luminance per piksel (Uint8Array/Uint8ClampedArray, w*h).
     * wordBoxes: kotak kata hasil OCR {x0,y0,x1,y1} di koordinat piksel yang sama.
     * Hasil: [{x0,y0,x1,y1}] dalam piksel. Wilayah yang padat teks (tabel) tidak dikembalikan.
     */
    function findFigureRegions(gray, w, h, wordBoxes, opts) {
        opts = opts || {};
        const cell = Math.max(4, Math.round(w / 160));
        const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell);
        const ink = new Uint16Array(gw * gh);
        for (let y = 0; y < h; y++) {
            const row = y * w, cy = ((y / cell) | 0) * gw;
            for (let x = 0; x < w; x++) if (gray[row + x] < 150) ink[cy + ((x / cell) | 0)]++;
        }
        // sel yang tertutup kata (diperlebar 1 sel) bukan grafik
        const text = new Uint8Array(gw * gh);
        wordBoxes.forEach(b => {
            const x0 = Math.max(0, ((b.x0 / cell) | 0) - 1), x1 = Math.min(gw - 1, ((b.x1 / cell) | 0) + 1);
            const y0 = Math.max(0, ((b.y0 / cell) | 0) - 1), y1 = Math.min(gh - 1, ((b.y1 / cell) | 0) + 1);
            for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) text[y * gw + x] = 1;
        });
        const minInk = Math.max(2, cell * cell * 0.03);
        const g = new Uint8Array(gw * gh);
        for (let i = 0; i < g.length; i++) if (!text[i] && ink[i] >= minInk) g[i] = 1;
        // perlebar 2 sel agar garis & kotak bagan menyatu
        const R = 2, gd = new Uint8Array(gw * gh);
        for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
            if (!g[y * gw + x]) continue;
            for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
                const yy = y + dy, xx = x + dx;
                if (yy >= 0 && yy < gh && xx >= 0 && xx < gw) gd[yy * gw + xx] = 1;
            }
        }
        // komponen terhubung
        const label = new Int32Array(gw * gh).fill(-1);
        const comps = [];
        const stack = [];
        for (let i = 0; i < gd.length; i++) {
            if (!gd[i] || label[i] >= 0) continue;
            const c = { x0: gw, y0: gh, x1: 0, y1: 0, n: 0 };
            label[i] = comps.length; stack.push(i);
            while (stack.length) {
                const k = stack.pop();
                const x = k % gw, y = (k / gw) | 0;
                if (g[k]) {
                    // batas wilayah diambil dari sel tinta asli, bukan hasil pelebaran
                    c.n++;
                    if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x;
                    if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
                }
                const nb = [k - 1, k + 1, k - gw, k + gw];
                for (const q of nb) {
                    if (q < 0 || q >= gd.length) continue;
                    if ((q === k - 1 && x === 0) || (q === k + 1 && x === gw - 1)) continue;
                    if (gd[q] && label[q] < 0) { label[q] = comps.length; stack.push(q); }
                }
            }
            comps.push(c);
        }
        const out = [];
        comps.forEach(c => {
            const bw = (c.x1 - c.x0 + 1) * cell, bh = (c.y1 - c.y0 + 1) * cell;
            if (bw < w * 0.08 || c.n < 25) return;                            // garis pendek / noda kecil
            const box = { x0: Math.max(0, c.x0 * cell), y0: Math.max(0, c.y0 * cell), x1: Math.min(w, (c.x1 + 1) * cell), y1: Math.min(h, (c.y1 + 1) * cell) };
            if (bh < h * 0.055) {
                // kotak judul tipis: teks di dalamnya sering terlewat OCR halaman penuh -> baca ulang terpisah
                if (bh >= h * 0.018 && bw >= w * 0.25 && box.y0 > h * 0.12 && box.y1 < h * 0.88) {
                    const inside = wordBoxes.filter(b => b.x0 >= box.x0 - 4 && b.x1 <= box.x1 + 4 && b.y0 >= box.y0 - 4 && b.y1 <= box.y1 + 4).length;
                    if (inside < 6) out.push(Object.assign(box, { kind: 'banner' }));
                }
                return;
            }
            // kepadatan teks di dalam wilayah: tabel bergaris padat teks, bagan tidak
            let wordArea = 0, words = 0;
            wordBoxes.forEach(b => {
                const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
                if (cx >= box.x0 && cx <= box.x1 && cy >= box.y0 && cy <= box.y1) { wordArea += (b.x1 - b.x0) * (b.y1 - b.y0); words++; }
            });
            const ratio = wordArea / ((box.x1 - box.x0) * (box.y1 - box.y0));
            if (words >= 12 && ratio > 0.16) return;                              // tabel atau blok teks berbingkai
            box.kind = 'figure';
            out.push(box);
        });
        // gabungkan wilayah yang saling menempel
        let merged = true;
        while (merged) {
            merged = false;
            for (let i = 0; i < out.length && !merged; i++) for (let j = i + 1; j < out.length && !merged; j++) {
                const a = out[i], b = out[j], m = cell * 3;
                if (a.kind === b.kind && a.x0 - m < b.x1 && b.x0 - m < a.x1 && a.y0 - m < b.y1 && b.y0 - m < a.y1) {
                    out[i] = { kind: a.kind, x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
                    out.splice(j, 1); merged = true;
                }
            }
        }
        return out;
    }

    /* ------------------------------------------------------------------ */
    /* 2. Baris, segmen, paragraf, tabel                                   */
    /* ------------------------------------------------------------------ */

    function styleKey(r) { return [r.family, r.size, r.bold ? 1 : 0, r.italic ? 1 : 0, r.underline ? 1 : 0, r.vert || '', r.color || '', r.link || ''].join('|'); }

    function pushRun(runs, text, it) {
        if (!text) return;
        const last = runs[runs.length - 1];
        const r = { text, family: it.family, size: round1(it.vert ? it.hostSize : it.size), bold: it.bold, italic: it.italic, underline: !!it.underline, vert: it.vert || null, color: it.color || null, link: it.link || null };
        if (last && styleKey(last) === styleKey(r)) last.text += text;
        else runs.push(r);
    }

    /** Pangkat dan indeks (m², H₂O, nomor catatan kaki) ditempelkan ke baris induknya, bukan menjadi baris sendiri. */
    function raiseSmallText(lines) {
        const big = L => Math.max(...L.items.filter(i => !i.blank).map(i => i.size), 0);
        for (let i = 0; i < lines.length; i++) {
            const S = lines[i], s = big(S);
            if (!s) continue;
            const own = S.items.filter(i => !i.blank);
            // dalam baris yang sama
            own.forEach(it => {
                if (it.size > s * 0.8) return;
                const host = own.find(o => o.size > it.size * 1.2 && (Math.abs(o.x1 - it.x) < o.size * 0.4 || Math.abs(o.x - it.x1) < o.size * 0.4));
                if (!host || Math.abs(host.y - it.y) < host.size * 0.08) return;
                it.vert = it.y < host.y ? 'superscript' : 'subscript'; it.hostSize = host.size;
            });
            for (const L of [lines[i + 1], lines[i - 1]]) {
                if (!L || L === S || big(L) * 0.8 < s) continue;
                const hosts = own.map(it => L.items.find(o => !o.blank && o.size * 0.8 >= it.size && (Math.abs(it.x - o.x1) < o.size * 0.4 || Math.abs(o.x - it.x1) < o.size * 0.4) && o.y - it.y < o.size * 0.62 && it.y - o.y < o.size * 0.4));
                if (hosts.some(h => !h)) continue;
                own.forEach((it, k) => { it.vert = it.y < hosts[k].y ? 'superscript' : 'subscript'; it.hostSize = hosts[k].size; });
                own.forEach(it => { it.y0 = it.y; it.y = L.y; L.items.push(it); });
                lines.splice(i, 1); i--;
                break;
            }
        }
    }

    /** Celah tegak antara dua kolom teks. Pada jurnal celahnya sempit, sehingga dua kolom bisa terbaca sebagai satu baris. */
    function findGutter(items) {
        const text = items.filter(i => !i.blank);
        if (text.length < 60) return null;
        const lo = Math.min(...text.map(i => i.x)), hi = Math.max(...text.map(i => i.x1)), w = hi - lo;
        const rows = new Map();
        text.forEach(i => { const k = Math.round(i.y / 3); if (!rows.has(k)) rows.set(k, []); rows.get(k).push(i); });
        const list = Array.from(rows.values());
        let best = null;
        for (let g = lo + w * 0.4; g <= lo + w * 0.6; g += 1) {
            // baris kiri dan kanan tidak selalu sejajar, jadi dihitung terpisah
            let left = 0, right = 0, cross = 0, l = lo, n = hi;
            list.forEach(r => {
                if (r.some(i => i.x < g - 2 && i.x1 > g + 2)) { cross++; return; }
                const a = Math.max(...r.filter(i => i.x1 <= g + 2).map(i => i.x1)), b = Math.min(...r.filter(i => i.x >= g - 2).map(i => i.x));
                if (g - a < w * 0.06) { left++; l = Math.max(l, a); }
                if (b - g < w * 0.06) { right++; n = Math.min(n, b); }
            });
            const both = Math.min(left, right);
            if (both >= 12 && both > cross * 1.5 && n - l >= 7 && (!best || both - cross > best.score)) best = { g: (l + n) / 2, score: both - cross };
        }
        return best ? best.g : null;
    }

    function buildLines(items, ocr) {
        const gutter = ocr ? null : findGutter(items);
        const sorted = items.slice().sort((a, b) => a.y - b.y || a.x - b.x);
        const lines = [];
        for (const it of sorted) {
            let line = null;
            for (let k = lines.length - 1; k >= Math.max(0, lines.length - 3); k--) {
                const L = lines[k];
                const tol = Math.max(L.size, it.size) * 0.32;
                if (Math.abs(L.y - it.y) <= tol) { line = L; break; }
            }
            if (!line) { line = { y: it.y, size: it.size, items: [] }; lines.push(line); }
            line.items.push(it);
        }
        if (!ocr) raiseSmallText(lines);

        for (const L of lines) {
            // y rata-rata (bobot panjang teks), ukuran dominan
            let sy = 0, sw = 0;
            const bySize = new Map();
            for (const it of L.items) {
                const w = Math.max(1, it.str.length);
                sy += it.y * w; sw += w;
                const k = Math.round(it.size * 2) / 2;
                bySize.set(k, (bySize.get(k) || 0) + w);
            }
            L.y = sy / sw;
            let best = 0, bw = -1;
            bySize.forEach((w, k) => { if (w > bw) { bw = w; best = k; } });
            L.size = best;
            L.items.sort((a, b) => a.x - b.x);
            L.segs = buildSegments(L, gutter);
            if (!L.segs.length) { L.empty = true; L.text = ''; continue; }
            L.segs = mergeLetterSpaced(L.segs, L.size);
            L.leader = L.items.some(it => it.tocNum);
            L.boxed = L.items.some(it => it.boxed);
            L.x0 = L.segs[0].x0;
            L.x1 = L.segs[L.segs.length - 1].x1;
            L.maxGap = 0;
            for (let i = 1; i < L.segs.length; i++) L.maxGap = Math.max(L.maxGap, L.segs[i].x0 - L.segs[i - 1].x1);
            L.text = L.segs.map(s => s.text).join('\t');
        }
        const out = lines.filter(L => !L.empty && L.text.trim().length > 0).sort((a, b) => a.y - b.y);
        out.gutter = gutter;
        return out;
    }

    /** Judul berspasi huruf ("B A B   I I") terpecah jadi banyak segmen 1 huruf: satukan kembali. */
    function mergeLetterSpaced(segs, size) {
        if (segs.length < 4) return segs;
        const short = segs.filter(sg => sg.text.replace(/\s/g, '').length <= 2).length;
        if (short < segs.length * 0.6) return segs;
        const gaps = [];
        for (let i = 1; i < segs.length; i++) gaps.push(segs[i].x0 - segs[i - 1].x1);
        const med = median(gaps);
        const merged = { x0: segs[0].x0, x1: segs[segs.length - 1].x1, runs: [], text: '' };
        segs.forEach((sg, i) => {
            if (i > 0 && gaps[i - 1] > Math.max(med * 1.8, size * 0.9)) {
                merged.runs.push(Object.assign({}, sg.runs[0], { text: ' ' }));
            }
            sg.runs.forEach(r => {
                const last = merged.runs[merged.runs.length - 1];
                if (last && styleKey(last) === styleKey(r)) last.text += r.text; else merged.runs.push(Object.assign({}, r));
            });
        });
        merged.text = merged.runs.map(r => r.text).join('');
        return [merged];
    }

    function buildSegments(L, gutter) {
        const segs = [];
        let seg = null, prev = null, blank = false;
        for (const it of L.items) {
            if (it.blank) { blank = true; continue; }
            if (seg && prev) {
                const sz = Math.max(prev.size, it.size);
                const gap = it.x - prev.x1;
                // duplikat tumpang tindih (efek tebal buatan)
                if (it.str === prev.str && Math.abs(it.x - prev.x) < sz * 0.15 && Math.abs(it.y - prev.y) < sz * 0.2) continue;
                if (gap > sz * 2.0 || (gutter && gap >= 6 && prev.x1 <= gutter + 3 && it.x >= gutter - 3)) {
                    segs.push(seg); seg = null;
                } else if ((gap > sz * 0.14 || ((blank || prev.spA || it.spB) && gap > sz * 0.09)) && !/\s$/.test(seg.text) && !/^\s/.test(it.str)) {
                    pushRun(seg.runs, ' ', prev);
                    seg.text += ' ';
                }
            }
            blank = false;
            if (!seg) seg = { x0: it.x, x1: it.x1, runs: [], text: '' };
            pushRun(seg.runs, it.str, it);
            seg.text += it.str;
            seg.x1 = Math.max(seg.x1, it.x1);
            prev = it;
        }
        if (seg) segs.push(seg);
        // pangkas spasi di tepi segmen
        for (const s of segs) {
            while (s.runs.length && /^\s+$/.test(s.runs[0].text)) s.runs.shift();
            if (s.runs.length) s.runs[0].text = s.runs[0].text.replace(/^\s+/, '');
            while (s.runs.length && /^\s+$/.test(s.runs[s.runs.length - 1].text)) s.runs.pop();
            if (s.runs.length) s.runs[s.runs.length - 1].text = s.runs[s.runs.length - 1].text.replace(/\s+$/, '');
            s.text = s.runs.map(r => r.text).join('');
        }
        return segs.filter(s => s.runs.length);
    }

    // ---- tabel ----
    function detectTables(lines, ctx) {
        const tables = [];
        const used = new Array(lines.length).fill(false);
        let i = 0;
        while (i < lines.length) {
            if (lines[i].table || lines[i].segs.length < 2 || lines[i].leader) { i++; continue; }
            // perluas ke bawah: baris multi-segmen, atau baris 1 segmen yang rapat (lanjutan sel)
            let j = i;
            while (j + 1 < lines.length) {
                const cur = lines[j], nx = lines[j + 1];
                const gapY = nx.y - cur.y;
                if (gapY > Math.max(cur.size, nx.size) * 3.4) break;
                if (nx.leader || nx.table) break;
                if (nx.segs.length >= 2) { j++; continue; }
                if (gapY <= nx.size * 1.45 && nx.x0 > ctx.leftMargin - 2 && nx.x1 < cur.x1 + 2) { j++; continue; }
                break;
            }
            const region = lines.slice(i, j + 1);
            const multi = region.filter(l => l.segs.length >= 2);
            if (multi.length < 2) { i++; continue; }

            // kolom = celah kosong yang dihormati semua baris (berlaku juga untuk kolom rata tengah/kanan)
            const gapCols = ctx.ocr ? null : columnsByGaps(region, multi);
            if (gapCols) {
                tables.push({ from: i, to: j, anchors: gapCols.map(c => c.x0), tol: 4, cols: gapCols });
                for (let k = i; k <= j; k++) used[k] = true;
                i = j + 1;
                continue;
            }

            // cadangan: klaster posisi x0 segmen
            const xs = [];
            multi.forEach(l => l.segs.forEach(s => xs.push(s.x0)));
            xs.sort((a, b) => a - b);
            const tol = Math.max(7, multi[0].size * 0.9);
            const clusters = [];
            xs.forEach(x => {
                const c = clusters[clusters.length - 1];
                if (c && x - c.max <= tol) { c.items.push(x); c.max = x; }
                else clusters.push({ items: [x], max: x });
            });
            const anchors = clusters
                .filter(c => c.items.length >= Math.min(2, multi.length))
                .map(c => median(c.items));
            if (anchors.length < 2) { i++; continue; }

            // Pastikan sebagian besar baris multi-segmen cocok dengan jangkar (bukan teks acak)
            const fit = multi.filter(l => l.segs.every(s => anchors.some(a => Math.abs(a - s.x0) <= tol * 1.6))).length;
            if (fit < multi.length * 0.7) { i++; continue; }

            tables.push({ from: i, to: j, anchors, tol });
            for (let k = i; k <= j; k++) used[k] = true;
            i = j + 1;
        }
        return { tables, used };
    }

    function columnsByGaps(region, multi) {
        const spans = [].concat(...region.map(l => l.segs.map(s => [s.x0, s.x1]))).sort((a, b) => a[0] - b[0]);
        const cols = [];
        spans.forEach(([a, b]) => {
            const c = cols[cols.length - 1];
            if (c && a < c.x1 + 5) c.x1 = Math.max(c.x1, b); else cols.push({ x0: a, x1: b });
        });
        if (cols.length < 2) return null;
        const count = cols.map(c => multi.filter(l => l.segs.some(s => s.x0 >= c.x0 - 1 && s.x1 <= c.x1 + 1)).length);
        return count.every(n => n >= Math.max(2, multi.length * 0.3)) ? cols : null;
    }

    function colIndex(anchors, x, tol) {
        let best = 0, bd = Infinity;
        anchors.forEach((a, idx) => { const d = Math.abs(a - x); if (d < bd) { bd = d; best = idx; } });
        // segmen yang mulai jauh di kanan anjangkar terdekat tetap masuk kolom di kirinya
        for (let k = anchors.length - 1; k >= 0; k--) if (x >= anchors[k] - tol) { return k; }
        return best;
    }

    function buildTable(region, tbl, ctx) {
        const { anchors, tol } = tbl;
        const rows = [];
        const cols = tbl.cols || null;
        let prevY = null, prevSize = 0;
        const rules = (ctx.hrules || []).filter(r => r.y >= region[0].y - region[0].size * 1.5 && r.y <= region[region.length - 1].y + region[0].size);
        const between = rules.filter(r => region.some((l, k) => k > 0 && r.y > region[k - 1].y - 1 && r.y < l.y - l.size * 0.5)).length;
        const ruled = rules.length >= 2 && between >= (region.length - 1) * 0.4;       // hanya garis kepala/kaki tabel: baris ditentukan dari teksnya
        for (const l of region) {
            const ruleBetween = prevY !== null && rules.some(r => r.y > prevY - 1 && r.y < l.y - l.size * 0.5);
            const cells = new Array(anchors.length).fill(null);
            l.segs.forEach(s => {
                const c = cols ? Math.max(0, cols.findIndex(k => (s.x0 + s.x1) / 2 <= k.x1 + 1)) : colIndex(anchors, s.x0, tol);
                cells[c] = cells[c] ? { runs: cells[c].runs.concat([{ text: ' ', family: s.runs[0].family, size: s.runs[0].size, bold: false, italic: false, link: null }], s.runs), x0: cells[c].x0, x1: s.x1 } : { runs: s.runs.slice(), x0: s.x0, x1: s.x1 };
            });
            const last = rows[rows.length - 1];
            const full = !ctx.ocr && cells[0] && cells.filter(Boolean).length > 1 && last && last.cells[0].length;
            const startNew = prevY === null || ruleBetween || (!(ctx.ocr ? rules.length >= 2 : ruled) && ((l.y - prevY) > Math.max(prevSize, l.size) * 1.28 || full));
            if (startNew || !rows.length) {
                rows.push({ cells: cells.map(c => c ? [c] : []), y: l.y, y0: l.y, size: l.size });
            } else {
                const row = rows[rows.length - 1];
                cells.forEach((c, k) => { if (c) row.cells[k].push(c); });
                row.y = l.y;
            }
            prevY = l.y; prevSize = l.size;
        }
        // gabung potongan sel menjadi paragraf per sel (baris yang membungkus digabung dengan spasi)
        const bounds = cols ? cols.map((c, k) => [k ? (cols[k - 1].x1 + c.x0) / 2 : c.x0 - 6, k < cols.length - 1 ? (c.x1 + cols[k + 1].x0) / 2 : c.x1 + 6]) : null;
        const outRows = rows.map(r => r.cells.map((parts, k) => {
            if (!parts.length) return { runs: [] };
            const runs = [];
            parts.forEach((p, idx) => {
                if (idx > 0 && runs.length) {
                    const last = runs[runs.length - 1];
                    if (!/\s$/.test(last.text)) last.text += ' ';
                }
                p.runs.forEach(r => {
                    const last = runs[runs.length - 1];
                    if (last && styleKey(last) === styleKey(r)) last.text += r.text; else runs.push(Object.assign({}, r));
                });
            });
            return { runs, col: k, spans: parts.map(p => [p.x0, p.x1]) };
        }));
        if (cols) alignColumns(outRows, cols);

        // lebar kolom
        let right = 0;
        region.forEach(l => { right = Math.max(right, l.x1); });
        // kolom terakhir diberi ruang sampai margin kanan supaya teksnya tidak turun baris
        const lastW = a => Math.max(36, right - a + 10, ctx.ocr ? 0 : Math.min(ctx.rightMargin - a + 4, right - a + 60));
        const widths = bounds ? bounds.map(b => b[1] - b[0])
            : anchors.map((a, k) => (k < anchors.length - 1 ? anchors[k + 1] - a : lastW(a)));
        if (bounds && outRows.every(r => !r[r.length - 1].runs.length || r[r.length - 1].align === 'left')) widths[widths.length - 1] = lastW(cols[cols.length - 1].x0) + cols[cols.length - 1].x0 - bounds[bounds.length - 1][0] - 2;
        const heights = ctx.ocr ? null : rows.map((r, k) => k < rows.length - 1 ? rows[k + 1].y0 - r.y0 : 0);
        const textLen = [];
        outRows.forEach(r => r.forEach(c => textLen.push(c.runs.map(x => x.text).join('').length)));
        const avgLen = textLen.length ? textLen.reduce((a, b) => a + b, 0) / textLen.length : 0;

        return {
            type: 'table', top: region[0].y - region[0].size,
            rowY: rows.map(r => ({ y0: r.y0, y: r.y, size: r.size })),
            left: bounds ? bounds[0][0] : anchors[0] - (ctx.ocr ? 0 : 4), widths, heights, rows: outRows,
            pads: bounds ? cols.map((c, k) => [Math.max(0, c.x0 - bounds[k][0]), Math.max(0, bounds[k][1] - c.x1)]) : null,
            bottom: region[region.length - 1].y,
            right: right,
            borders: null,
            avgLen
        };
    }

    /** Perataan tiap kolom tabel tanpa garis: sisi (kiri/tengah/kanan) yang paling seragam di semua baris. */
    function alignColumns(rows, cols) {
        cols.forEach((c, k) => {
            const cells = rows.map(r => r[k]).filter(x => x.spans);
            const spread = f => { const v = [].concat(...cells.map(x => x.spans.map(f))); return Math.max(...v) - Math.min(...v); };
            const l = spread(s => s[0]), r = spread(s => s[1]), m = spread(s => (s[0] + s[1]) / 2);
            // tidak seragam (mis. sub-butir a, b, c yang menjorok): rata kiri dengan posisi masing-masing
            const align = l <= 3 ? 'left' : r <= 3 ? 'right' : m <= 3 ? 'center' : 'left';
            cells.forEach(x => { x.align = align; if (align === 'left') x.shift = Math.min(...x.spans.map(s => s[0])) - c.x0; });
        });
    }

    // ---- tabel bergaris ----

    /** Potongan teks yang melintasi garis tegak dipecah di spasi terdekat, supaya masuk ke sel masing-masing. */
    function splitAtColumns(it, xs) {
        const cuts = xs.filter(x => x > it.x + 3 && x < it.x1 - 3);
        if (!cuts.length || !/\s/.test(it.str)) return [it];
        const cw = it.w / it.str.length, parts = [];
        let from = 0;
        cuts.forEach(x => {
            const at = Math.round((x - it.x) / cw);
            let best = -1;
            for (let k = from + 1; k < it.str.length - 1; k++) if (it.str[k] === ' ' && (best < 0 || Math.abs(k - at) < Math.abs(best - at))) best = k;
            if (best > 0 && Math.abs(best - at) <= 6) { parts.push([from, best]); from = best + 1; }
        });
        parts.push([from, it.str.length]);
        return parts.map(([a, b]) => {
            const raw = it.str.slice(a, b), str = raw.trim();
            const x = it.x + (a + raw.search(/\S|$/)) * cw;
            return Object.assign({}, it, { str, x, w: str.length * cw, x1: x + str.length * cw });
        }).filter(p => p.str);
    }

    /** Pindahkan teks yang berada di dalam kisi ke selnya. Mengembalikan null bila kisi itu bukan tabel (mis. grafik). */
    function takeGrid(grid, items) {
        const inBox = it => {
            const cx = (it.x + it.x1) / 2, cy = it.y - it.size * 0.3;
            return cx > grid.x0 - 1 && cx < grid.x1 + 1 && cy > grid.y0 && cy < grid.y1;
        };
        const mine = items.filter(inBox);
        // label berlatar di tengah kalimat bukan kotak tersendiri
        if (grid.color && items.some(it => !it.blank && !inBox(it) && it.y - it.size * 0.3 > grid.y0 && it.y - it.size * 0.3 < grid.y1)) return null;
        const parts = [].concat(...mine.map(it => it.blank ? [it] : splitAtColumns(it, grid.xs)));
        const buckets = new Map();
        let crossing = 0, n = 0;
        parts.forEach(it => {
            const cx = clamp((it.x + it.x1) / 2, grid.x0 + 0.1, grid.x1 - 0.1), cy = it.y - it.size * 0.3;
            let c = 0, r = 0;
            while (c < grid.xs.length - 2 && cx >= grid.xs[c + 1]) c++;
            while (r < grid.ys.length - 2 && cy >= grid.ys[r + 1]) r++;
            const cell = grid.owner[r][c];
            if (!it.blank) { n++; if (it.x < cell.x0 - 4 || it.x1 > cell.x1 + 4) crossing++; }
            if (!buckets.has(cell)) buckets.set(cell, []);
            buckets.get(cell).push(it);
        });
        const filled = grid.cells.filter(c => (buckets.get(c) || []).some(it => !it.blank)).length;
        const total = grid.cells.length;
        if (!n || crossing > Math.max(1, n * 0.2)) return null;
        if (total > 1 && filled < 2) return null;
        if (total === 1 && grid.y1 - grid.y0 > 150 && n < 12) return null;        // bidang grafik
        if (total > 12 && filled < total * 0.1) return null;

        const cells = grid.cells.map(c => Object.assign({}, c, { lines: buildLines(buckets.get(c) || []) }));
        // jarak teks ke garis tepi sel, dipakai sebagai margin sel di Word
        let padL = 14, padR = 14;
        cells.forEach(c => c.lines.forEach(L => { padL = Math.min(padL, L.x0 - c.x0); padR = Math.min(padR, c.x1 - L.x1); }));
        padL = clamp(padL, 0, 14); padR = clamp(Math.min(padR, padL), 0, 14);
        const taken = new Set(mine);
        return {
            taken,
            table: {
                type: 'table', grid: true, top: grid.y0, bottom: grid.y1, left: grid.x0, right: grid.x1,
                xs: grid.xs, ys: grid.ys, cells, padL, padR
            }
        };
    }

    /** Isi sel menjadi paragraf, lengkap dengan perataan datar dan tegaknya. */
    function layoutCells(t, ctx) {
        t.cells.forEach(c => {
            const left = c.x0 + t.padL, right = c.x1 - t.padR;
            const cctx = Object.assign({}, ctx, { cell: true, box: t.cells.length === 1, linePitch: 0, leftMargin: left, rightMargin: right, colWidth: Math.max(8, right - left), tables: null });
            const bg = c.shade ? luma(c.shade) : 1;
            c.lines.forEach(L => L.segs.forEach(s => s.runs.forEach(r => { if (r.color && Math.abs(luma(r.color) - bg) < 0.12) r.color = null; })));
            c.blocks = buildParagraphs(c.lines, cctx);
            c.vAlign = 'top';
            if (!c.blocks.length) return;
            const first = c.blocks[0], last = c.blocks[c.blocks.length - 1];
            const topGap = first.y + first.size * DESCENT - firstLine(first) - c.y0;
            const botGap = c.y1 - last.lastY - last.size * DESCENT;
            let start = c.y0;
            if (topGap > first.size * 0.9 && Math.abs(topGap - botGap) <= Math.max(3, (c.y1 - c.y0) * 0.08)) { c.vAlign = 'center'; start = null; }
            else if (topGap > 8 && botGap < 4) { c.vAlign = 'bottom'; start = null; }
            // sel yang pas-pasan: tinggi baris dikunci supaya baris tabel tidak membesar
            const need = c.blocks.reduce((n, b) => n + lineHeight(b) * b.lines, 0), room = c.y1 - c.y0 - 0.4 - (c.bd.top ? c.bd.top.t : 0);
            if (need > room && need < room * 1.6) c.blocks.forEach(b => { b.exactLine = lineHeight(b) * room / need; });
            // teks satu baris yang hampir selebar sel tidak boleh turun baris karena beda pembulatan
            const oneLine = c.blocks.every(b => b.lines === 1 && !b.tabs), slack = Math.min(...c.blocks.map(b => (right - left) - (b.x1 - b.x0)));
            const wide = Math.max(...c.lines.map(L => L.x1 - L.x0));
            if (oneLine ? slack < 4 : right - left - wide < 2) {
                const cut = pad => Math.max(0, pad - (oneLine ? pad : 1.5));
                c.tight = { left: c.blocks.every(b => b.align === 'center') ? cut(t.padL) : null, right: cut(t.padR) };
            }
            flowSpacing(c.blocks, start);
        });
    }

    /** Isi tabel bergaris sebagai baris x kolom sederhana (dipakai PDF ke Teks). */
    function gridRows(t) {
        const rows = Array.from({ length: t.ys.length - 1 }, () => Array.from({ length: t.xs.length - 1 }, () => ({ runs: [] })));
        t.cells.forEach(c => {
            const runs = rows[c.r][c.c].runs;
            c.blocks.forEach((b, i) => { if (i && b.runs.length) runs.push(Object.assign({}, b.runs[0], { text: ' ' })); runs.push(...b.runs); });
        });
        return rows;
    }

    /** Tinggi satu baris paragraf di Word (pt). */
    function lineHeight(b) { return b.exactLine || (b.lineMult || 1) * b.size * lineFactor(b.runs[0] && b.runs[0].family); }

    function firstLine(b) { return b.exactLine || Math.min(lineHeight(b), b.size * lineFactor(b.runs[0] && b.runs[0].family)); }

    /**
     * Hitung jarak sebelum tiap blok dari posisi aslinya di halaman, sambil mengikuti posisi yang akan dihasilkan Word.
     * `y` = posisi mulai (null: blok pertama tanpa jarak).
     */
    function flowSpacing(blocks, y) {
        blocks.forEach(b => {
            if (b.float) return;
            let top, height;
            if (b.type === 'para') {
                const lh = lineHeight(b);
                // kelebihan spasi baris (1,5 dst.) ditaruh Word di bawah huruf, bukan di atasnya
                top = b.y + b.size * DESCENT - firstLine(b); height = lh * b.lines;
            } else if (b.type === 'table') {
                top = b.top; height = b.grid ? b.bottom - b.top : b.bottom - b.top + 8;
            } else { top = b.top; height = b.box.h + 3; }
            let gap = y === null ? 0 : clamp(top - y, 0, 500);
            if (gap < 0.8) gap = 0;
            b.spaceBefore = gap;
            y = (y === null ? top : y + gap) + height;
        });
        return y;
    }

    // ---- daftar (list) ----
    const BULLET_CHARS = '•●○◦▪■□▫–—-*·➢❖✓➤►▸';

    function detectListMarker(line) {
        const first = line.segs[0];
        if (!first || !first.runs.length) return null;
        const t = first.text;
        let m = new RegExp('^([' + BULLET_CHARS.replace(/[-\]\\^]/g, '\\$&') + '])(\\s+|$)').exec(t);
        if (m) {
            if (m[1] === '-' && t.length > 1 && t[1] !== ' ') return null;
            return { kind: 'bullet', marker: m[1], suffix: '', len: m[0].length };
        }
        m = /^(\(?)(\d{1,3})([.)])\s+(?!\d)/.exec(t);
        if (m) return { kind: 'decimal', marker: m[0].trim(), num: parseInt(m[2], 10), suffix: m[3], paren: m[1] === '(', len: m[0].length };
        m = /^(\(?)([a-z])([.)])\s+/.exec(t);
        if (m) return { kind: 'lowerLetter', marker: m[0].trim(), num: m[2].charCodeAt(0) - 96, suffix: m[3], paren: m[1] === '(', len: m[0].length };
        m = /^(\(?)([A-Z])([.)])\s+/.exec(t);
        if (m) return { kind: 'upperLetter', marker: m[0].trim(), num: m[2].charCodeAt(0) - 64, suffix: m[3], paren: m[1] === '(', len: m[0].length };
        m = /^(\(?)([ivxl]{1,5})([.)])\s+/.exec(t);
        if (m && romanToInt(m[2])) return { kind: 'lowerRoman', marker: m[0].trim(), num: romanToInt(m[2]), suffix: m[3], paren: m[1] === '(', len: m[0].length };
        return null;
    }

    function romanToInt(s) {
        const map = { i: 1, v: 5, x: 10, l: 50 };
        let n = 0;
        s = s.toLowerCase();
        for (let i = 0; i < s.length; i++) {
            const v = map[s[i]]; const nx = map[s[i + 1]];
            if (!v) return 0;
            n += nx && nx > v ? -v : v;
        }
        return n;
    }

    function stripMarker(line, len) {
        const segs = line.segs.map(s => ({ x0: s.x0, x1: s.x1, runs: s.runs.map(r => Object.assign({}, r)) }));
        let left = len;
        const first = segs[0];
        while (left > 0 && first.runs.length) {
            const r = first.runs[0];
            if (r.text.length <= left) { left -= r.text.length; first.runs.shift(); }
            else { r.text = r.text.slice(left); left = 0; }
        }
        if (first.runs.length) first.runs[0].text = first.runs[0].text.replace(/^\s+/, '');
        if (!first.runs.length) segs.shift();
        return segs;
    }

    // ---- paragraf ----
    function lineRuns(line, joiner) {
        const runs = [];
        if (line.leader) {
            // gabung semua segmen teks, lalu satu tab ke nomor halaman
            const segs = line.segs.slice();
            const numSeg = /^\d{1,4}$/.test(segs[segs.length - 1].text.trim()) ? segs.pop() : null;
            segs.forEach((s, idx) => s.runs.forEach((r, ri) => {
                const last = runs[runs.length - 1];
                const t = (idx > 0 && ri === 0 ? ' ' : '') + r.text;
                if (last && styleKey(last) === styleKey(r)) last.text += t; else runs.push(Object.assign({}, r, { text: t }));
            }));
            const base = runs.length ? runs[runs.length - 1] : { family: 'Arial', size: line.size };
            runs.push(Object.assign({}, base, { text: '\t' + (numSeg ? numSeg.text.trim() : ''), bold: false, italic: false, link: null }));
            return runs;
        }
        line.segs.forEach((s, idx) => {
            if (idx > 0) runs.push({ text: '\t', family: s.runs[0].family, size: s.runs[0].size, bold: false, italic: false, link: null });
            s.runs.forEach(r => {
                const last = runs[runs.length - 1];
                if (last && styleKey(last) === styleKey(r)) last.text += r.text; else runs.push(Object.assign({}, r));
            });
        });
        return runs;
    }

    function appendRuns(target, runs) {
        // spasi antar baris; sambung kata yang terpotong tanda hubung
        const lastRun = target[target.length - 1];
        if (lastRun) {
            const first = runs[0];
            if (/[A-Za-zÀ-ɏ]-$/.test(lastRun.text) && first && /^[a-zß-ɏ]/.test(first.text)) {
                lastRun.text = lastRun.text.slice(0, -1);
            } else if (!/\s$/.test(lastRun.text) && !(first && /^\s/.test(first.text))) {
                lastRun.text += ' ';
            }
        }
        runs.forEach(r => {
            const last = target[target.length - 1];
            if (last && styleKey(last) === styleKey(r)) last.text += r.text; else target.push(Object.assign({}, r));
        });
    }

    function runsText(runs) { return runs.map(r => r.text).join(''); }

    function isBoldLine(line) {
        const runs = [].concat(...line.segs.map(s => s.runs)).filter(r => r.text.trim());
        return runs.length > 0 && runs.every(r => r.bold);
    }

    function buildParagraphs(lines, ctx) {
        const blocks = [];
        let cur = null;
        let prevBlockLastY = null, prevBlockPitch = 0;

        function flush() {
            if (!cur) return;
            finalizeParagraph(cur, ctx);
            blocks.push(cur);
            prevBlockLastY = cur.lastY;
            prevBlockPitch = cur.pitch || cur.size * LINE_FACTOR;
            cur = null;
        }

        for (let i = 0; i < lines.length; i++) {
            const L = lines[i];
            const headCandidate = isHeadingLine(L, ctx);
            const list = headCandidate || (ctx.cell && ctx.colWidth < 150) ? null : detectListMarker(L);
            // teks di beberapa kolom pada satu baris (mis. blok tanda tangan): baris berdiri sendiri, kolom dijaga dengan tab
            const tabbed = !ctx.ocr && !list && !L.leader && L.segs.length > 1 && L.maxGap > L.size * 3;
            const isHead = !list && headCandidate;

            let continues = false;
            if (cur && ctx.cell) continues = !list && !tabbed && !cur.tabbed && continuesInCell(cur, L, ctx);
            else if (cur && !list && !tabbed && !cur.tabbed && !L.leader && !cur.leader && !L.boxed && !cur.boxed) {
                const gapY = L.y - cur.lastY;
                const typical = ctx.linePitch && ctx.linePitch < L.size * 2.6 ? ctx.linePitch * 1.25 : 0;
                const limit = cur.pitch ? Math.max(cur.pitch * 1.3, L.size * 1.55) : Math.max(L.size * 1.75, typical);
                const sameSize = Math.abs(L.size - cur.size) <= 1;
                const leftRef = cur.list ? cur.list.textX : cur.contLeft;
                let alignedLeft = Math.abs(L.x0 - leftRef) <= Math.max(8, L.size * 0.8);
                // lanjutan butir daftar: baris menjorok di kanan penanda (posisi teks penanda kadang tidak terukur, mis. hasil OCR)
                if (cur.list && !alignedLeft && cur.lines === 1 && L.x0 > cur.list.markerX + 3 && L.x0 <= cur.list.markerX + L.size * 4) alignedLeft = true;
                // baris sebelumnya pendek -> paragraf berakhir
                const prevShort = cur.lastX1 < ctx.rightMargin - Math.max(ctx.colWidth * 0.22, L.size * 3);
                const kindOK = !endsHere(cur, L, ctx) && (cur.heading ? (isHead && L.size === cur.size) : !isHead);
                if (gapY <= limit && sameSize && (cur.lines === 1 ? (alignedLeft || Math.abs(L.x0 - cur.firstX0) <= 8 || (cur.firstX0 > L.x0 && L.x0 >= ctx.leftMargin - 4))
                    : alignedLeft) && !prevShort && kindOK) {
                    continues = true;
                }
                // judul panjang multi-baris
                if (cur.heading && isHead && Math.abs(L.size - cur.size) <= 0.6 && gapY <= L.size * 1.6) continues = true;
                if (cur.heading && isHead && !ctx.ocr && nextHeading(cur, L, ctx)) continues = false;
            }

            if (continues) {
                const gapY = L.y - cur.lastY;
                if (cur.lines === 1) {
                    cur.pitch = gapY; cur.contLeft = L.x0;
                    if (cur.list && L.x0 > cur.list.textX + 2) cur.list.textX = L.x0;
                }
                appendRuns(cur.runs, lineRuns(L));
                cur.lastY = L.y; cur.lastX1 = L.x1; cur.lines++; cur.rights.push(L.x1); cur.lefts.push(L.x0);
                continue;
            }

            flush();

            const gapBefore = prevBlockLastY === null ? 0 : L.y - prevBlockLastY;
            let runs, firstX0 = L.x0;
            const block = {
                type: 'para', top: L.y - L.size, y: L.y, lastY: L.y, size: L.size, lines: 1, pitch: 0,
                firstX0, contLeft: L.x0, lastX1: L.x1, rights: [L.x1], lefts: [L.x0],
                heading: false, list: null, gapBefore, prevPitch: prevBlockPitch
            };
            if (list) {
                const segs = stripMarker(L, list.len);
                const textX = segs.length ? segs[0].x0 : L.x0 + L.size * 1.2;
                const fake = { segs };
                runs = lineRuns(fake);
                block.list = { kind: list.kind, num: list.num, suffix: list.suffix, paren: list.paren, markerX: L.x0, textX: Math.max(textX, L.x0 + L.size * 0.8), marker: list.marker };
                block.contLeft = block.list.textX;
                if (!ctx.ocr && segs.length > 1) { block.tabs = segs.slice(1).map(s => s.x0 - ctx.leftMargin); block.tabbed = true; }
            } else {
                runs = lineRuns(L);
                if (isHead) block.heading = true;
            }
            if (!list && !L.leader && !ctx.ocr && L.segs.length > 1) block.tabs = L.segs.slice(1).map(s => s.x0 - ctx.leftMargin);
            if (tabbed) block.tabbed = true;
            if (L.leader) block.leader = true;
            if (L.boxed) { block.boxed = true; block.keepNext = true; }
            block.runs = runs.length ? runs : [{ text: '', family: ctx.bodyFamily, size: L.size, bold: false, italic: false, link: null }];
            block.x0 = L.x0;
            block.x1 = L.x1;
            cur = block;
        }
        flush();
        return blocks;
    }

    const firstWordWidth = L => { const s = L.segs[0]; return /^\S*/.exec(s.text)[0].length / Math.max(1, s.text.length) * (s.x1 - s.x0); };

    /** Dua judul yang berurutan ("2. METODE" lalu "2.1 Teknik ...") bukan satu judul yang turun baris. */
    function nextHeading(cur, L, ctx) {
        if (/^(\d{1,2}(\.\d{1,2})*\.?|[A-Z]\.|BAB|Bab)\s/.test(L.text)) return true;
        const centered = Math.abs((L.x0 + L.x1) - (cur.lefts[cur.lefts.length - 1] + cur.lastX1)) < 8 && Math.abs(L.x0 - cur.contLeft) > 4;
        return !centered && cur.lastX1 + L.size * 0.25 + firstWordWidth(L) < ctx.rightMargin - ctx.colWidth * 0.15;
    }

    /** Kalimat selesai, padahal kata berikutnya masih muat di baris itu: berarti paragraf memang diakhiri di situ. */
    function endsHere(cur, L, ctx) {
        if (ctx.ocr) return false;
        const text = runsText(cur.runs);
        if (/[.…_]{6,}\s*\)?$/.test(text) || /^\(?\s*[.…_]{6,}/.test(L.text)) return true;      // garis isian
        return /[.:;!?]["”)]?$/.test(text) && /^[A-Z0-9"“(]/.test(L.text) &&
            cur.lastX1 + L.size * 0.25 + firstWordWidth(L) < ctx.rightMargin - ctx.colWidth * 0.04;
    }

    /** Di dalam sel: baris berikutnya menyambung hanya bila kata pertamanya memang tidak muat di baris sebelumnya. */
    function continuesInCell(cur, L, ctx) {
        if (Math.abs(L.size - cur.size) > 1) return false;
        if (ctx.box && /courier|consol|mono/i.test(L.segs[0].runs[0].family)) return false;      // blok kode: baris dipertahankan
        if (L.y - cur.lastY > (cur.pitch ? cur.pitch * 1.25 : L.size * 1.9)) return false;
        const px0 = cur.lefts[cur.lefts.length - 1], px1 = cur.lastX1;
        const sameLeft = Math.abs(L.x0 - px0) <= 3 || Math.abs(L.x0 - cur.contLeft) <= 3;
        const sameCenter = Math.abs((L.x0 + L.x1) - (px0 + px1)) <= 6;
        const sameRight = Math.abs(L.x1 - px1) <= 2;
        const hanging = cur.lines === 1 && L.x0 > px0 && L.x0 - px0 <= L.size * 3;
        if (!sameLeft && !sameCenter && !sameRight && !hanging) return false;
        const word = firstWordWidth(L);
        const room = sameLeft || hanging ? ctx.rightMargin - px0 : ctx.colWidth;
        return (px1 - px0) + L.size * 0.25 + word > room - 1.5;
    }

    function isHeadingLine(L, ctx) {
        if (ctx.cell) return false;
        const text = L.text.trim();
        if (!text) return false;
        if (L.size >= ctx.bodySize * 1.2 && text.length < 160) return true;
        if (isBoldLine(L) && L.size >= ctx.bodySize * 0.95 && text.length < 90 && L.x1 < ctx.rightMargin - ctx.colWidth * 0.12
            && !/[,;]$/.test(text)) return true;
        return false;
    }

    function finalizeParagraph(b, ctx) {
        const width = ctx.pageW;
        const colL = ctx.leftMargin, colR = ctx.rightMargin;
        const left = b.list ? b.list.textX : Math.min(...b.lefts);
        const right = Math.max(...b.rights);
        const centerX = (b.x0 + right) / 2;
        const pageCenter = (colL + colR) / 2;

        let align = 'left';
        const indentFromLeft = b.x0 - colL;
        if (ctx.cell && !b.list) {
            const off = b.lefts.map((l, i) => (l - colL) - (colR - b.rights[i]));
            const spread = Math.max(...b.lefts) - Math.min(...b.lefts);
            if (b.tabs) align = 'left';
            else if (off.every(d => Math.abs(d) <= Math.max(5, ctx.colWidth * 0.04)) && (b.lines > 1 ? spread > 2 : indentFromLeft > 3)) align = 'center';
            else if (b.rights.every(r => Math.abs(r - colR) <= 2.5) && indentFromLeft > 5 && (b.lines === 1 || spread > 2)) align = 'right';
            else if (b.lines >= 3 && b.rights.slice(0, -1).every(r => Math.abs(r - colR) <= 2.2)) align = 'both';
        } else if (b.tabbed) align = 'left';
        else if (!ctx.ocr && !b.list && b.lines > 1 && Math.max(...b.lefts) - Math.min(...b.lefts) > 6 &&
            b.lefts.every((l, i) => Math.abs((l + b.rights[i]) / 2 - pageCenter) < 5)) align = 'center';
        else if (!b.list && b.lines <= 6 && Math.abs(centerX - pageCenter) < ctx.colWidth * 0.04 && indentFromLeft > ctx.colWidth * 0.06 && right < colR - ctx.colWidth * 0.06) align = 'center';
        else if (!b.list && b.lines <= 3 && Math.abs(right - colR) < ctx.colWidth * 0.025 && indentFromLeft > ctx.colWidth * 0.25) align = 'right';
        else if (b.lines >= 3 && !b.list) {
            // rata kiri-kanan: baris tengah berakhir di sisi kanan yang sama
            const mids = b.rights.slice(0, -1);
            const maxR = Math.max(...mids);
            const even = mids.every(r => Math.abs(r - maxR) <= 2.2);
            if (even && Math.abs(maxR - colR) < ctx.colWidth * 0.06) align = 'both';
            else if (even && !ctx.ocr && b.lines >= 4 && maxR > pageCenter) align = 'both';
            // paragraf yang lebih sempit dari halaman (mis. abstrak)
            if (align === 'both' && !ctx.ocr && colR - maxR > 3) b.indentRight = colR - maxR;
        } else if (b.lines === 2 && !b.list && !ctx.ocr && Math.abs(b.rights[0] - colR) <= 1) align = 'both';
        b.align = align;

        // indentasi
        b.indentLeft = 0; b.firstLine = 0; b.hanging = 0;
        if (b.list) {
            const markerIndent = Math.max(0, b.list.markerX - colL);
            const minHang = b.list.kind === 'bullet' ? 14 : Math.min(40, (b.list.marker || '').length * b.size * 0.55 + 6);
            b.hanging = Math.max(minHang, b.list.textX - b.list.markerX);
            b.indentLeft = markerIndent + b.hanging;
        } else if (align === 'left' || align === 'both') {
            const contL = b.lines > 1 ? Math.min(...b.lefts.slice(1)) : b.x0;
            b.indentLeft = Math.max(0, contL - colL);
            if (b.indentLeft < 3) b.indentLeft = 0;
            const first = b.x0 - contL;
            if (b.lines > 1 && Math.abs(first) > 6) {
                if (first > 0) b.firstLine = first; else b.hanging = -first;
            }
        } else if (align === 'right' || align === 'center') {
            b.indentLeft = 0;
        }

        // spasi
        const pitch = b.pitch || 0;
        b.lineMult = pitch ? clamp(Math.round(pitch / (b.size * lineFactor(b.runs[0] && b.runs[0].family)) * 50) / 50, 0.85, 2.6) : 1;
        if (ctx.ocr) {
            // Hasil OCR: font asli tidak diketahui, jadi pakai tinggi baris persis seperti di halaman asli
            const typical = ctx.linePitch && ctx.linePitch > b.size * 1.05 && ctx.linePitch < b.size * 2.6 ? ctx.linePitch : b.size * 1.2;
            b.exactLine = Math.max(b.size * 1.1, pitch || typical);
        }
        const prevAdvance = b.prevPitch || (ctx.ocr && ctx.linePitch ? ctx.linePitch : b.size * LINE_FACTOR);
        b.spaceBefore = b.gapBefore ? clamp(b.gapBefore - prevAdvance, 0, 72) : 0;
        if (b.exactLine) b.spaceBefore = b.gapBefore ? clamp(b.gapBefore - b.exactLine, 0, 72) : 0;
        if (b.spaceBefore < 1.5) b.spaceBefore = 0;
        if (b.heading) b.keepNext = true;
    }

    /* ------------------------------------------------------------------ */
    /* 3. Model dokumen                                                    */
    /* ------------------------------------------------------------------ */

    /** Ubah sekumpulan baris menjadi blok (tabel + paragraf). */
    function linesToBlocks(lines, ctx, stats) {
        const blocks = [];
        const { tables, used } = detectTables(lines, ctx);
        const tableAt = new Map();
        tables.forEach(t => tableAt.set(t.from, t));
        let buffer = [];
        const flushBuf = () => {
            if (buffer.length) { blocks.push(...buildParagraphs(buffer, ctx)); buffer = []; }
        };
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].table) {
                flushBuf();
                layoutCells(lines[i].table, ctx);
                lines[i].table.rows = gridRows(lines[i].table);
                blocks.push(lines[i].table);
                stats.tables++;
            } else if (tableAt.has(i)) {
                flushBuf();
                const t = tableAt.get(i);
                const tb = buildTable(lines.slice(t.from, t.to + 1), t, ctx);
                tb.docLeft = (ctx.pageLeft != null ? ctx.pageLeft : ctx.leftMargin) + (tb.left - ctx.leftMargin);
                blocks.push(tb);
                stats.tables++;
                i = t.to;
            } else if (!used[i]) buffer.push(lines[i]);
        }
        flushBuf();
        return blocks;
    }

    /**
     * Deteksi tata letak 2 kolom teks. Hasil: daftar grup berurutan sesuai urutan baca
     * (baris selebar halaman, lalu kolom kiri, lalu kolom kanan, dst).
     * Halaman satu kolom (atau tabel) mengembalikan satu grup saja.
     */
    function splitColumns(lines, ctx) {
        const single = [{ kind: 'flow', lines, ctx }];
        const long = lines.filter(l => l.text.length >= 15);
        if (long.length < 12) return single;

        const bins = new Map();
        long.forEach(l => l.segs.forEach(sg => {
            if (sg.text.length >= 10) { const k = Math.round(sg.x0 / 4) * 4; bins.set(k, (bins.get(k) || 0) + 1); }
        }));
        const anchors = Array.from(bins.entries()).filter(e => e[1] >= 5).map(e => e[0]).sort((a, b) => a - b);
        if (anchors.length < 2 && !ctx.gutter) return single;
        const second = ctx.gutter ? ctx.gutter + 7 : anchors.find(a => a > ctx.leftMargin + ctx.colWidth * 0.3 && a < ctx.leftMargin + ctx.colWidth * 0.72);
        if (second == null) return single;
        const g = second - 7;

        const crosses = l => l.segs.some(sg => sg.x0 < g - 3 && sg.x1 > g + 3);
        const crossing = lines.filter(crosses).length;
        if (crossing > lines.length * 0.25) return single;

        let nl = 0, nr = 0, lenSum = 0, lenN = 0;
        lines.forEach(l => { if (!l.table && !crosses(l)) l.segs.forEach(sg => {
            if (sg.x1 <= g + 3) { nl++; lenSum += sg.text.length; lenN++; }
            else if (sg.x0 >= g) { nr++; lenSum += sg.text.length; lenN++; }
        }); });
        if (nl < 5 || nr < 5 || lenSum / Math.max(1, lenN) < 28) return single;   // pendek-pendek = tabel, bukan kolom

        const mk = (l, segs) => ({
            y: l.y, size: l.size, segs, x0: segs[0].x0, x1: segs[segs.length - 1].x1,
            text: segs.map(x => x.text).join('\t'), table: l.table, maxGap: segs.length > 1 ? l.maxGap : 0
        });
        const groups = [];
        let run = [];
        const flushRun = () => {
            if (!run.length) return;
            const L = [], R = [];
            run.forEach(l => {
                const ls = l.segs.filter(sg => sg.x1 <= g + 3), rs = l.segs.filter(sg => sg.x0 >= g);
                if (ls.length) L.push(mk(l, ls));
                if (rs.length) R.push(mk(l, rs));
            });
            if (L.length) groups.push({ kind: 'col', lines: L });
            if (R.length) groups.push({ kind: 'col', lines: R });
            run = [];
        };
        for (const l of lines) {
            if (crosses(l)) {
                flushRun();
                const last = groups[groups.length - 1];
                if (last && last.kind === 'flow') last.lines.push(l); else groups.push({ kind: 'flow', lines: [l] });
            } else run.push(l);
        }
        flushRun();

        groups.forEach(gr => {
            if (gr.kind === 'flow') { gr.ctx = ctx; return; }
            const xs0 = gr.lines.map(l => l.x0), xs1 = gr.lines.map(l => l.x1);
            const left = robustLeft(xs0, Math.min(...xs0));
            const right = Math.max(...xs1);
            gr.ctx = Object.assign({}, ctx, { leftMargin: left, rightMargin: right, colWidth: Math.max(50, right - left), pageLeft: ctx.leftMargin });
        });
        gr_xRange(groups);
        return groups;
    }

    function gr_xRange(groups) {
        groups.forEach(gr => {
            gr.x0 = Math.min(...gr.lines.map(l => l.x0));
            gr.x1 = Math.max(...gr.lines.map(l => l.x1));
            gr.y0 = Math.min(...gr.lines.map(l => l.y));
            gr.y1 = Math.max(...gr.lines.map(l => l.table ? l.table.bottom : l.y));
        });
    }

    function normalizeHF(text) { return text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim(); }

    function buildModel(rawPages, options) {
        options = Object.assign({ pageBreaks: true, removeHeaderFooter: true, includeImages: true }, options || {});
        const stats = { paragraphs: 0, headings: 0, lists: 0, tables: 0, images: 0, scannedPages: 0 };

        // Halaman OCR: samakan ukuran teks isi ke ukuran yang paling umum di seluruh dokumen
        const ocrPagesRaw = rawPages.filter(rp => rp.ocr);
        if (ocrPagesRaw.length >= 2) {
            const wts = new Map();
            ocrPagesRaw.forEach(rp => rp.items.forEach(it => { if (!it.boxed && !it.tocNum) wts.set(it.size, (wts.get(it.size) || 0) + it.str.length); }));
            let gmode = 0, best = -1;
            wts.forEach((wv, sz) => { if (wv > best) { best = wv; gmode = sz; } });
            if (gmode) ocrPagesRaw.forEach(rp => rp.items.forEach(it => { if (it.size >= gmode * 0.75 && it.size <= gmode * 1.3) it.size = gmode; }));
        }

        // tabel bergaris diambil lebih dulu, sisanya menjadi baris teks biasa
        const pageTables = rawPages.map(rp => {
            rp.flowItems = rp.items;
            if (rp.ocr || rp.scanned || !rp.grids) return [];
            const out = [];
            rp.grids.forEach(g => {
                const res = takeGrid(g, rp.flowItems);
                if (!res) return;
                rp.flowItems = rp.flowItems.filter(it => !res.taken.has(it));
                out.push(res.table);
            });
            return out;
        });
        // tulisan sangat terang di luar tabel (aslinya di atas bidang berwarna) tidak akan terbaca di kertas putih
        rawPages.forEach(rp => rp.flowItems.forEach(it => { if (it.color && luma(it.color) > 0.75) it.color = null; }));

        // baris per halaman
        const pageLines = rawPages.map(rp => { const ls = buildLines(rp.flowItems, rp.ocr); rp.gutter = ls.gutter; return ls; });

        // header / footer berulang + nomor halaman
        if (options.removeHeaderFooter && rawPages.length > 1) {
            const TOP = rawPages.length <= 3 ? 0.075 : 0.12, BOT = 0.9;
            // halaman scan: kop surat/buku biasanya lebih tinggi, pakai pita atas yang lebih lebar
            const inBand = (L, H, pi) => L.y < H * (rawPages[pi] && rawPages[pi].ocr ? 0.19 : TOP) || L.y > H * BOT;
            const looseKey = t => t.toLowerCase().replace(/[^a-z]/g, '').slice(0, 14);
            // Judul besar ("Bab 1. ...", "Bab 2. ...") bukan header. Hanya dibuang kalau tulisannya persis sama di banyak halaman.
            const lineSizes = [], lineWts = [];
            pageLines.forEach(lines => lines.forEach(L => { lineSizes.push(L.size); lineWts.push(L.text.length); }));
            const base = lineSizes.length ? modeOf(lineSizes, 0.5, lineWts) : 11;
            const isTitle = (L, pi) => !rawPages[pi].ocr && L.size >= base * 1.25;
            const exactKey = L => 'E:' + L.text.trim();
            const counts = new Map();
            pageLines.forEach((lines, pi) => {
                const seen = new Set();
                lines.forEach(L => {
                    if (!inBand(L, rawPages[pi].H, pi)) return;
                    [normalizeHF(L.text), 'L:' + looseKey(L.text), exactKey(L)].forEach(k => {
                        if (k.length > 3 && !seen.has(k)) { seen.add(k); counts.set(k, (counts.get(k) || 0) + 1); }
                    });
                });
            });
            const need = Math.max(Math.min(3, rawPages.length), Math.ceil(rawPages.length * 0.3));
            // teks di bawah tabel pertama atau di atas tabel terakhir adalah isi halaman
            const amongTables = (L, pi) => pageTables[pi].some(t => L.y < rawPages[pi].H / 2 ? t.top < L.y : t.bottom > L.y);
            pageLines.forEach((lines, pi) => {
                const H = rawPages[pi].H;
                pageLines[pi] = lines.filter(L => {
                    // sisa derau OCR (mis. logo terbaca "D") di mana pun di halaman
                    if (rawPages[pi].ocr && L.text.replace(/[^A-Za-z0-9]/g, '').length <= 1) return false;
                    if (!inBand(L, H, pi) || amongTables(L, pi)) return true;
                    if (rawPages[pi].ocr && L.text.replace(/[^A-Za-z0-9]/g, '').length <= 2) return false;
                    const k = normalizeHF(L.text);
                    if (/^(halaman|hal\.?|page|h\.)?\s*:?\s*#\s*(\/|dari|of)?\s*#?$/.test(k)) return false;
                    if (/^[-–—\s]*#[-–—\s]*$/.test(k)) return false;
                    if (L.y > H * BOT && /^[ivxl]{1,6}$/i.test(L.text.trim())) return false;
                    if (isTitle(L, pi)) return (counts.get(exactKey(L)) || 0) < need;
                    const lk = 'L:' + looseKey(L.text);
                    return (counts.get(k) || 0) < need && (lk.length <= 5 || (counts.get(lk) || 0) < need);
                });
            });
        }

        // kop/kaki halaman berbentuk tabel yang berulang
        if (options.removeHeaderFooter && rawPages.length > 2) {
            const key = t => normalizeHF(t.cells.map(c => c.lines.map(L => L.text).join(' ')).join('|'));
            const cnt = new Map();
            const band = (t, pi) => t.bottom < rawPages[pi].H * 0.2 || t.top > rawPages[pi].H * 0.88;
            pageTables.forEach((ts, pi) => new Set(ts.filter(t => band(t, pi)).map(key)).forEach(k => cnt.set(k, (cnt.get(k) || 0) + 1)));
            const needT = Math.max(3, Math.ceil(rawPages.length * 0.3));
            pageTables.forEach((ts, pi) => { pageTables[pi] = ts.filter(t => !band(t, pi) || cnt.get(key(t)) < needT); });
        }

        // Gambar yang muncul di posisi & ukuran sama pada banyak halaman = logo/kop header-footer
        if (options.removeHeaderFooter && rawPages.length > 2) {
            const sig = im => [Math.round(im.box.y / 12), Math.round(im.box.h / 12), Math.round((im.box.x + im.box.w) / 40)].join(',');
            const cnt = new Map();
            rawPages.forEach(rp => {
                const seen = new Set();
                (rp.images || []).forEach(im => { const k = sig(im); if (!seen.has(k)) { seen.add(k); cnt.set(k, (cnt.get(k) || 0) + 1); } });
            });
            const needImg = Math.max(3, Math.ceil(rawPages.length * 0.3));
            rawPages.forEach(rp => { if (rp.images) rp.images = rp.images.filter(im => (cnt.get(sig(im)) || 0) < needImg); });
        }

        // statistik global
        const sizes = [], sizeWeights = [], lefts = [], rights = [];
        const leftW = [], rightW = [];
        pageLines.forEach(lines => lines.forEach(L => {
            sizes.push(L.size); sizeWeights.push(L.text.length);
            if (L.text.length >= 25) { lefts.push(L.x0); rights.push(L.x1); leftW.push(L.text.length); rightW.push(L.text.length); }
        }));
        pageTables.forEach(ts => ts.forEach(t => t.cells.forEach(c => c.lines.forEach(L => { sizes.push(L.size); sizeWeights.push(L.text.length); }))));
        const bodySize = sizes.length ? modeOf(sizes, 0.5, sizeWeights) : 11;
        const famWeights = new Map();
        rawPages.forEach(rp => rp.items.forEach(it => famWeights.set(it.family, (famWeights.get(it.family) || 0) + it.str.length)));
        let bodyFamily = 'Times New Roman', bf = -1;
        famWeights.forEach((w, f) => { if (w > bf) { bf = w; bodyFamily = f; } });

        const allLefts = [];
        pageLines.forEach(lines => lines.forEach(L => { if (L.text.length >= 12) allLefts.push(L.x0); }));
        const docLeft = robustLeft(allLefts, null);
        const docRight = rights.length ? modeOf(rights, 3, rightW) : null;

        // ukuran judul -> level
        const headSizes = Array.from(new Set(sizes.filter(s => s >= bodySize * 1.2).map(s => Math.round(s)))).sort((a, b) => b - a);

        // Halaman dengan baris pendek saja tidak menunjukkan margin kanan yang sebenarnya; pinjam dari halaman lain
        const pageRightOf = pageLines.map((lines, pi) => Math.max(0, ...lines.filter(L => L.text.length >= 25).map(L => L.x1), ...pageTables[pi].map(t => t.right - 6)));
        const usualRight = pi => {
            const same = pageRightOf.filter((r, k) => r && !rawPages[k].ocr && Math.abs(rawPages[k].W - rawPages[pi].W) < 2).sort((a, b) => a - b);
            return same.length ? same[Math.min(same.length - 1, Math.floor(same.length * 0.8))] : 0;
        };

        const pagesOut = [];
        let listCounter = 0;
        let prevList = null;

        rawPages.forEach((rp, pi) => {
            const lines = pageLines[pi];
            const W = rp.W, H = rp.H;
            const pageLefts = lines.filter(L => L.text.length >= 12).map(L => L.x0);
            const pageRights = lines.filter(L => L.text.length >= 25).map(L => L.x1);
            const tables = pageTables[pi];
            const tabLeft = tables.length ? Math.min(...tables.map(t => t.left)) : null, tabRight = tables.length ? Math.max(...tables.map(t => t.right)) : null;
            const leftMargin = robustLeft(pageLefts, docLeft || tabLeft || W * 0.1);
            let rightMargin = pageRights.length >= 4
                ? Math.max(...pageRights.filter(r => r > leftMargin + 50))
                : Math.max(docRight || tabRight || W * 0.9, ...pageRights);
            if (!rp.ocr) {
                rightMargin = Math.max(rightMargin, pageRightOf[pi]);
                const usual = usualRight(pi);
                if (usual > rightMargin && usual - rightMargin < W * 0.2) rightMargin = usual;
                rightMargin = Math.min(rightMargin, W - 6);
            }
            const pitches = [];
            for (let i = 1; i < lines.length; i++) {
                const g = lines[i].y - lines[i - 1].y;
                if (Math.abs(lines[i].size - lines[i - 1].size) <= 1 && g > lines[i].size * 0.9 && g < lines[i].size * 2.6) pitches.push(g);
            }
            const linePitch = pitches.length >= 3 ? modeOf(pitches, 0.5) : 0;
            const ctx = {
                ocr: !!rp.ocr, gutter: rp.gutter,
                linePitch,
                hrules: rp.hrules || [], vrules: rp.vrules || [],
                pageW: W, pageH: H, bodySize, bodyFamily,
                leftMargin: leftMargin || W * 0.1, rightMargin: rightMargin || W * 0.9,
                colWidth: Math.max(50, (rightMargin || W * 0.9) - (leftMargin || W * 0.1))
            };

            const scanned = !!rp.scanned && options.includeImages !== false;
            if (rp.ocr) stats.ocrPages = (stats.ocrPages || 0) + 1;
            const blocks = [];

            if (scanned) {
                stats.scannedPages++;
                blocks.push({ type: 'scanpage', top: 0, rp });
            } else {
                tables.forEach(t => {
                    lines.push({ table: t, y: t.top + 0.1, size: 0, x0: t.left, x1: t.right, text: '', maxGap: 0, segs: [{ x0: t.left, x1: t.right, runs: [], text: '' }] });
                });
                lines.sort((a, b) => a.y - b.y);
                const groups = splitColumns(lines, ctx);
                if (groups.length > 1) stats.columnPages = (stats.columnPages || 0) + 1;
                groups.forEach(gr => { gr.blocks = linesToBlocks(gr.lines, gr.ctx, stats); });

                if (options.includeImages !== false) {
                    if (groups.length === 1 && !groups[0].lines.length) groups[0].y0 = groups[0].y1 = 0;
                    rp.images.forEach(im => {
                        const area = im.box.w * im.box.h;
                        // latar belakang penuh halaman di bawah teks: lewati
                        if (area > W * H * 0.8 && rp.charCount > 40) return;
                        const blk = { type: 'image', top: im.box.y, y: im.box.y + im.box.h, box: im.box, enc: im.enc, rp };
                        const cx = im.box.x + im.box.w / 2, cy = im.box.y + im.box.h / 2;
                        let target = groups.length === 1 ? groups[0] : null;
                        if (!target) {
                            const cands = groups.filter(gr => gr.kind === 'col' && cx >= gr.x0 - 10 && cx <= gr.x1 + 10 && cy >= gr.y0 - 60 && cy <= gr.y1 + 60);
                            target = cands[0] || groups.filter(gr => gr.kind === 'flow').sort((a, b) => Math.abs((a.y0 + a.y1) / 2 - cy) - Math.abs((b.y0 + b.y1) / 2 - cy))[0] || groups[0];
                        }
                        // gambar di samping teks/tabel/gambar lain: letakkan persis di posisinya, tidak ikut aliran teks
                        if (groups.length === 1 && !rp.ocr) {
                            const over = (y0, y1) => Math.min(y1, im.box.y + im.box.h) - Math.max(y0, im.box.y);
                            const besideText = lines.some(l => !l.table && over(l.y - l.size * 0.75, l.y) > l.size * 0.4);
                            const besideTable = tables.some(t => over(t.top, t.bottom) > 4);
                            const besideImage = rp.images.some(o => o !== im && !(o.box.w * o.box.h > W * H * 0.8) && over(o.box.y, o.box.y + o.box.h) > Math.min(o.box.h, im.box.h) * 0.3);
                            if (besideText || besideTable || besideImage || im.box.rot) {
                                blk.float = true;
                                blk.behind = lines.some(l => !l.table && over(l.y - l.size * 0.75, l.y) > 0 && l.segs.some(s => s.x0 < im.box.x + im.box.w && s.x1 > im.box.x));
                            }
                        }
                        target.blocks.push(blk);
                    });
                }
                groups.forEach(gr => gr.blocks.sort((a, b) => a.top - b.top));
                blocks.push(...[].concat(...groups.map(gr => gr.blocks)));
                blocks.columns = groups.length > 1;

                // judul -> level; daftar -> nomor
                blocks.forEach(b => {
                    if (b.type !== 'para') return;
                    if (b.heading) {
                        const sr = Math.round(b.size);
                        const idx = headSizes.indexOf(sr);
                        b.headLevel = idx < 0 ? (b.size > bodySize * 1.05 ? 2 : 3) : Math.min(idx + 1, 3);
                        stats.headings++;
                    }
                });


                // bingkai tabel dari garis vektor (cadangan: teks pendek = tabel berbingkai)
                const hr = rp.hrules || [], vr = rp.vrules || [];
                blocks.forEach(b => {
                    if (b.type !== 'table' || b.grid) return;
                    const inside = hr.filter(r => r.y >= b.top - 6 && r.y <= b.bottom + 10 && (Math.min(r.x1, b.right + 10) - Math.max(r.x0, b.left - 10)) >= (b.right - b.left) * 0.5);
                    const inV = vr.filter(r => r.x >= b.left - 10 && r.x <= b.right + 10 && r.y1 >= b.top - 6 && r.y0 <= b.bottom + 10);
                    if (rp.ocr) b.borders = b.avgLen < 70;
                    else if (inV.length >= 2) b.borders = true;
                    else {
                        b.borders = false;
                        b.rowRules = b.rowY.map((r, k) => {
                            const from = k ? b.rowY[k - 1].y - 1 : b.top - 6;
                            return inside.find(h => h.y >= from && h.y < r.y0 - r.size * 0.4) || null;
                        });
                        const end = b.rowY[b.rowY.length - 1];
                        b.endRule = inside.find(h => h.y >= end.y - 1) || null;
                    }
                    b.usedRules = inside;
                });

                // garis pemisah antar paragraf -> border paragraf
                const tableRules = new Set();
                blocks.forEach(b => { if (b.type === 'table' && b.usedRules) b.usedRules.forEach(r => tableRules.add(r)); });
                hr.forEach(r => {
                    if (tableRules.has(r)) return;
                    if (r.x1 - r.x0 < ctx.colWidth * 0.45 || r.x0 > ctx.leftMargin + ctx.colWidth * 0.3) return;
                    for (const b of blocks) {
                        if (b.type !== 'para') continue;
                        if (r.y >= b.lastY - 1 && r.y <= b.lastY + b.size * 1.2 + 3 && !b.borderBottom) { b.borderBottom = Math.max(4, Math.min(24, Math.round(r.t * 8))); return; }
                    }
                    for (const b of blocks) {
                        if (b.type !== 'para') continue;
                        if (r.y <= b.top + 2 && r.y >= b.top - b.size * 0.9 - 3 && !b.borderTop) { b.borderTop = Math.max(4, Math.min(24, Math.round(r.t * 8))); return; }
                    }
                });
            }

            // nomor daftar (termasuk daftar di dalam sel tabel)
            [].concat(...blocks.map(b => b.grid ? [b].concat(...b.cells.map(c => c.blocks || [])) : [b])).forEach(b => {
                if (b.type === 'para' && b.list) {
                    const key = b.list.kind + b.list.suffix + (b.list.paren ? 'p' : '');
                    const contiguous = prevList && prevList.key === key && prevList.page === pi &&
                        (b.list.kind === 'bullet' || b.list.num === prevList.num + 1 || b.list.num === prevList.num);
                    if (!contiguous) { listCounter++; prevList = { key, num: b.list.num, id: listCounter, start: b.list.num, page: pi }; }
                    else prevList.num = b.list.num;
                    b.list.id = prevList.id; b.list.start = prevList.start;
                    stats.lists++;
                } else if (b.type === 'para') {
                    prevList = null;
                } else if (b.type !== 'para') prevList = null;
                if (b.type === 'para') stats.paragraphs++;
            });

            // margin halaman
            const tops = blocks.filter(b => b.type === 'para' || b.type === 'table' || b.type === 'image').map(b => b.top);
            const bottoms = lines.map(L => L.table ? L.table.bottom : L.y);
            if (!rp.ocr) blocks.forEach(b => { if (b.type === 'image' && !b.float) bottoms.push(Math.min(H, b.box.y + b.box.h)); });
            const margins = {
                left: clamp(ctx.leftMargin, 28, 180),
                right: clamp(W - ctx.rightMargin - (rp.ocr ? 0 : 1), 28, 180),
                top: clamp(tops.length ? Math.min(...tops) : 54, rp.ocr ? 28 : 6, 120),
                bottom: clamp((bottoms.length ? H - Math.max(...bottoms) - 4 : 54) * (rp.ocr || !options.pageBreaks ? 0.55 : 0.3), rp.ocr ? 28 : 14, 90)
            };
            if (scanned) { margins.left = margins.right = margins.top = margins.bottom = 18; }
            pagesOut.push({ W, H, blocks, margins, ctx, scanned, exact: !scanned && !rp.ocr && !blocks.columns });
        });

        // Margin seragam untuk halaman berukuran sama (mengurangi section break yang tidak perlu)
        const groupsBySize = new Map();
        pagesOut.forEach(pg => {
            if (pg.scanned) return;
            const k = Math.round(pg.W) + 'x' + Math.round(pg.H);
            if (!groupsBySize.has(k)) groupsBySize.set(k, []);
            groupsBySize.get(k).push(pg);
        });
        groupsBySize.forEach(list => {
            if (list.length < 2) return;
            ['left', 'right', 'top', 'bottom'].forEach(side => {
                const vals = list.map(pg => pg.margins[side]);
                // atas/bawah: ambil yang terkecil agar tidak ada halaman yang isinya terdorong ke halaman berikutnya
                const med = (side === 'top' || side === 'bottom') && list.every(pg => pg.exact) ? Math.min(...vals) : median(vals);
                list.forEach(pg => {
                    // sisi kiri/kanan: pakai median, kecuali halaman ini jelas berbeda (> 36 pt)
                    if (Math.abs(pg.margins[side] - med) <= 36 || side === 'top' || side === 'bottom') pg.margins[side] = med;
                });
            });
        });

        // Posisi tegak dan indentasi mengikuti halaman asli (halaman satu kolom yang teksnya bukan hasil OCR)
        pagesOut.forEach((pg, pi) => {
            if (!pg.exact) return;
            const follow = pi > 0 && !options.pageBreaks;
            const end = flowSpacing(pg.blocks, follow ? null : pg.margins.top);
            // halaman yang penuh sampai bawah: sisihkan ruang dari jarak antarblok agar satu baris lebih tidak membuat halaman baru
            const over = options.pageBreaks ? end - (pg.H - pg.margins.bottom - 14) : 0;
            const gaps = pg.blocks.filter(b => b.spaceBefore > 4), sum = gaps.reduce((n, b) => n + b.spaceBefore - 3, 0);
            if (over > 0 && sum > 0) gaps.forEach(b => { b.spaceBefore -= (b.spaceBefore - 3) * Math.min(0.6, over / sum); });
            const shift = pg.ctx.leftMargin - pg.margins.left;
            if (Math.abs(shift) > 1.5) pg.blocks.forEach(b => {
                if (b.type === 'para' && (b.align === 'left' || b.align === 'both')) { b.indentLeft += shift; if (b.tabs) b.tabs = b.tabs.map(x => x + shift); }
            });
        });

        return { pages: pagesOut, bodySize, bodyFamily, options, stats };
    }

    /* ------------------------------------------------------------------ */
    /* 4. Tulis DOCX                                                       */
    /* ------------------------------------------------------------------ */

    function rPrXml(r, opts) {
        opts = opts || {};
        let x = r.link ? '<w:rStyle w:val="Hyperlink"/>' : '';
        const fam = r.family || 'Times New Roman';
        x += `<w:rFonts w:ascii="${esc(fam)}" w:hAnsi="${esc(fam)}" w:cs="${esc(fam)}" w:eastAsia="${esc(fam)}"/>`;
        if (r.bold || opts.bold) x += '<w:b/><w:bCs/>';
        if (r.italic) x += '<w:i/><w:iCs/>';
        if (r.color) x += `<w:color w:val="${r.color}"/>`;
        // Word hanya mengenal kelipatan setengah pt; condong ke bawah supaya baris tidak melebar
        const hp = Math.max(2, Math.round(r.size * 2 - 0.2));
        x += `<w:sz w:val="${hp}"/><w:szCs w:val="${hp}"/>`;
        if (r.underline) x += '<w:u w:val="single"/>';
        if (r.vert) x += `<w:vertAlign w:val="${r.vert}"/>`;
        return `<w:rPr>${x}</w:rPr>`;
    }

    function textRunXml(r, ctx) {
        const parts = String(r.text).split('\t');
        let inner = '';
        parts.forEach((p, i) => {
            if (i > 0) inner += '<w:tab/>';
            if (p) inner += `<w:t xml:space="preserve">${esc(p)}</w:t>`;
        });
        if (!inner) return '';
        const run = `<w:r>${rPrXml(r)}${inner}</w:r>`;
        if (r.link) {
            const id = ctx.linkId(r.link);
            return `<w:hyperlink r:id="${id}" w:history="1">${run}</w:hyperlink>`;
        }
        return run;
    }

    function numFormat(kind) { return { decimal: 'decimal', lowerLetter: 'lowerLetter', upperLetter: 'upperLetter', lowerRoman: 'lowerRoman', upperRoman: 'upperRoman' }[kind] || 'decimal'; }

    function paraXml(b, ctx, extra) {
        extra = extra || {};
        let ppr = '';
        if (b.heading && b.headLevel) ppr += `<w:pStyle w:val="Heading${b.headLevel}"/>`;
        if (b.keepNext) ppr += '<w:keepNext/>';
        if (extra.pageBreakBefore) ppr += '<w:pageBreakBefore/>';
        if (b.list) {
            const numId = ctx.numberingFor(b.list);
            ppr += `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr>`;
        }
        if (b.boxed) {
            ppr += '<w:pBdr>' + ['top', 'left', 'bottom', 'right'].map(sd => `<w:${sd} w:val="single" w:sz="6" w:space="2" w:color="000000"/>`).join('') + '</w:pBdr>';
        } else if (b.borderTop || b.borderBottom) {
            ppr += '<w:pBdr>' +
                (b.borderTop ? `<w:top w:val="single" w:sz="${b.borderTop}" w:space="4" w:color="000000"/>` : '') +
                (b.borderBottom ? `<w:bottom w:val="single" w:sz="${b.borderBottom}" w:space="4" w:color="000000"/>` : '') +
                '</w:pBdr>';
        }
        if (b.leader && extra.textW) {
            ppr += `<w:tabs><w:tab w:val="right" w:leader="dot" w:pos="${twips(extra.textW - 2)}"/></w:tabs>`;
        } else if (b.tabs) {
            ppr += '<w:tabs>' + b.tabs.map(x => `<w:tab w:val="left" w:pos="${twips(x)}"/>`).join('') + '</w:tabs>';
        }
        const before = twips(b.spaceBefore || 0);
        if (b.exactLine) {
            ppr += `<w:spacing w:before="${before}" w:after="0" w:line="${twips(b.exactLine)}" w:lineRule="exact"/>`;
        } else {
            const line = Math.round((b.lineMult || 1) * 240);
            ppr += `<w:spacing w:before="${before}" w:after="0" w:line="${line}" w:lineRule="auto"/>`;
        }
        const ind = [];
        if (b.indentLeft || b.hanging || b.firstLine || b.indentRight) {
            ind.push(`w:left="${twips(b.indentLeft)}"`);
            if (b.hanging) ind.push(`w:hanging="${twips(b.hanging)}"`);
            else if (b.firstLine) ind.push(`w:firstLine="${twips(b.firstLine)}"`);
            if (b.indentRight) ind.push(`w:right="${twips(b.indentRight)}"`);
            ppr += `<w:ind ${ind.join(' ')}/>`;
        }
        const jc = { left: null, center: 'center', right: 'right', both: 'both' }[b.align];
        if (jc) ppr += `<w:jc w:val="${jc}"/>`;
        if (extra.sectPr) ppr += extra.sectPr;
        const runs = (b.runs || []).map(r => textRunXml(r, ctx)).join('');
        return `<w:p><w:pPr>${ppr}</w:pPr>${extra.floats || ''}${runs}</w:p>`;
    }

    /** Tabel bergaris: lebar kolom, tinggi baris, gabungan sel, garis, dan warna latar sama seperti di PDF. */
    function gridTableXml(t, ctx, pageMargins) {
        const R = t.ys.length - 1, C = t.xs.length - 1;
        const w = (a, b) => twips(t.xs[b] - t.xs[a]);
        const owner = Array.from({ length: R }, () => new Array(C));
        t.cells.forEach(c => { for (let r = c.r; r < c.r + c.rs; r++) for (let k = c.c; k < c.c + c.cs; k++) owner[r][k] = c; });
        const side = (name, b) => b ? `<w:${name} w:val="single" w:sz="${clamp(Math.round(b.t * 8), 2, 36)}" w:space="0" w:color="${b.c}"/>` : `<w:${name} w:val="nil"/>`;
        let x = `<w:tbl><w:tblPr><w:tblW w:w="${w(0, C)}" w:type="dxa"/><w:tblInd w:w="${twips(t.left - pageMargins.left)}" w:type="dxa"/><w:tblLayout w:type="fixed"/>` +
            `<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="${twips(t.padL)}" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="${twips(t.padR)}" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>`;
        for (let c = 0; c < C; c++) x += `<w:gridCol w:w="${w(c, c + 1)}"/>`;
        x += '</w:tblGrid>';
        for (let r = 0; r < R; r++) {
            // Word menambahkan tebal garis di luar tinggi baris
            const line = Math.max(0, ...owner[r].map(c => Math.max(c.r === r && c.bd.top ? c.bd.top.t : 0, c.r + c.rs - 1 === r && c.bd.bottom ? c.bd.bottom.t : 0)));
            const rowH = Math.max(1, t.ys[r + 1] - t.ys[r] - line);
            x += `<w:tr><w:trPr>${rowH < 200 ? '<w:cantSplit/>' : ''}<w:trHeight w:val="${twips(rowH)}" w:hRule="atLeast"/></w:trPr>`;
            for (let c = 0; c < C;) {
                const cell = owner[r][c], start = cell.r === r;
                let pr = `<w:tcW w:w="${w(cell.c, cell.c + cell.cs)}" w:type="dxa"/>`;
                if (cell.cs > 1) pr += `<w:gridSpan w:val="${cell.cs}"/>`;
                if (cell.rs > 1) pr += start ? '<w:vMerge w:val="restart"/>' : '<w:vMerge/>';
                pr += '<w:tcBorders>' + side('top', start ? cell.bd.top : null) + side('left', cell.bd.left) +
                    side('bottom', r === cell.r + cell.rs - 1 ? cell.bd.bottom : null) + side('right', cell.bd.right) + '</w:tcBorders>';
                if (cell.shade) pr += `<w:shd w:val="clear" w:color="auto" w:fill="${cell.shade}"/>`;
                if (cell.tight) pr += `<w:tcMar>${cell.tight.left !== null ? `<w:left w:w="${twips(cell.tight.left)}" w:type="dxa"/>` : ''}<w:right w:w="${twips(cell.tight.right)}" w:type="dxa"/></w:tcMar>`;
                if (cell.vAlign && cell.vAlign !== 'top') pr += `<w:vAlign w:val="${cell.vAlign}"/>`;
                const paras = start && cell.blocks && cell.blocks.length
                    ? cell.blocks.map(b => paraXml(b, ctx)).join('')
                    : `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="${twips(clamp(rowH - 1.5, 1, 12))}" w:lineRule="exact"/></w:pPr></w:p>`;
                x += `<w:tc><w:tcPr>${pr}</w:tcPr>${paras}</w:tc>`;
                c = cell.c + cell.cs;
            }
            x += '</w:tr>';
        }
        return x + '</w:tbl>';
    }

    function tableXml(t, ctx, pageMargins, pageW) {
        if (t.grid) return gridTableXml(t, ctx, pageMargins);
        const textW = pageW - pageMargins.left - pageMargins.right + (t.heights ? 12 : 0);
        const mar = t.pads ? 2 : 4;
        let widths = t.widths.slice();
        let total = widths.reduce((a, b) => a + b, 0);
        const maxW = textW - ((t.docLeft != null ? t.docLeft : t.left) - pageMargins.left);
        if (total > maxW && maxW > 50) { const f = maxW / total; widths = widths.map(w => w * f); total = maxW; }
        const ind = Math.max(t.heights ? -20 : 0, (t.docLeft != null ? t.docLeft : t.left) - pageMargins.left);
        const bd = t.borders
            ? ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(s => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="808080"/>`).join('')
            : ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(s => `<w:${s} w:val="nil"/>`).join('');
        let x = `<w:tbl><w:tblPr><w:tblW w:w="${twips(total)}" w:type="dxa"/><w:tblInd w:w="${twips(ind)}" w:type="dxa"/>` +
            `<w:tblBorders>${bd}</w:tblBorders><w:tblLayout w:type="fixed"/>` +
            `<w:tblCellMar><w:top w:w="30" w:type="dxa"/><w:left w:w="${twips(mar)}" w:type="dxa"/><w:bottom w:w="30" w:type="dxa"/><w:right w:w="${twips(mar)}" w:type="dxa"/></w:tblCellMar></w:tblPr>`;
        x += '<w:tblGrid>' + widths.map(w => `<w:gridCol w:w="${twips(w)}"/>`).join('') + '</w:tblGrid>';
        t.rows.forEach((row, ri) => {
            const h = t.heights && t.heights[ri] > 0 ? `<w:trHeight w:val="${twips(t.heights[ri])}" w:hRule="atLeast"/>` : '';
            x += `<w:tr><w:trPr><w:cantSplit/>${h}</w:trPr>`;
            row.forEach((cell, k) => {
                const runs = (cell.runs || []);
                // geser teks ke posisi kolom aslinya di dalam sel
                const pd = t.pads ? t.pads[k] : [0, 0];
                const il = cell.align === 'left' ? pd[0] - mar + (cell.shift || 0) : cell.align === 'center' ? pd[0] - pd[1] : 0;
                const ir = cell.align === 'right' ? pd[1] - mar : cell.align === 'center' ? pd[1] - pd[0] : 0;
                const ind = il > 0.5 || ir > 0.5 ? `<w:ind w:left="${twips(Math.max(0, il))}" w:right="${twips(Math.max(0, ir))}"/>` : '';
                const para = `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>${ind}${cell.align && cell.align !== 'left' ? `<w:jc w:val="${cell.align}"/>` : ''}</w:pPr>${runs.map(r => textRunXml(r, ctx)).join('')}</w:p>`;
                const edge = (name, h) => h ? `<w:${name} w:val="single" w:sz="${clamp(Math.round(h.t * 8), 2, 24)}" w:space="0" w:color="${h.c || '000000'}"/>` : '';
                const rl = t.rowRules ? edge('top', t.rowRules[ri]) + edge('bottom', ri === t.rows.length - 1 ? t.endRule : t.rowRules[ri + 1]) : '';
                x += `<w:tc><w:tcPr><w:tcW w:w="${twips(widths[k])}" w:type="dxa"/>${rl ? `<w:tcBorders>${rl}</w:tcBorders>` : ''}</w:tcPr>${para}</w:tc>`;
            });
            x += '</w:tr>';
        });
        x += '</w:tbl>';
        return x;
    }

    /** pos = null: gambar sebaris; pos = {x, y, behind}: gambar pada posisi tetap di halaman. */
    function drawingXml(img, ctx, pos) {
        const id = ctx.nextDocPrId();
        const rid = ctx.mediaRel(img);
        const cx = emu(img.wPt), cy = emu(img.hPt);
        const open = pos
            ? `<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${251658240 + id}" behindDoc="${pos.behind ? 1 : 0}" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>` +
              `<wp:positionH relativeFrom="page"><wp:posOffset>${emu(pos.x)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${emu(pos.y)}</wp:posOffset></wp:positionV>` +
              `<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>`
            : `<wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/>`;
        return `<w:r><w:drawing>${open}` +
            `<wp:docPr id="${id}" name="Gambar ${id}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr>` +
            `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
            `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="Gambar ${id}"/><pic:cNvPicPr/></pic:nvPicPr>` +
            `<pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
            `<pic:spPr><a:xfrm${pos && pos.deg ? ` rot="${Math.round(((pos.deg % 360) + 360) % 360 * 60000)}"` : ''}><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>` +
            `</a:graphicData></a:graphic></wp:${pos ? 'anchor' : 'inline'}></w:drawing></w:r>`;
    }

    function imageXml(img, ctx, align, place) {
        const jc = align && align !== 'left' ? `<w:jc w:val="${align}"/>` : '';
        const sp = place ? twips(place.before) : 60;
        const ind = place ? `<w:ind w:left="${twips(place.left)}" w:right="${twips(place.right)}"/>` : '';
        return `<w:p><w:pPr><w:spacing w:before="${sp}" w:after="${place ? 0 : 60}" w:line="240" w:lineRule="auto"/>${ind}${jc}</w:pPr>${drawingXml(img, ctx, null)}</w:p>`;
    }

    function sectPrXml(page, last) {
        const m = page.margins;
        return `<w:sectPr>${last ? '' : '<w:type w:val="nextPage"/>'}<w:pgSz w:w="${twips(page.W)}" w:h="${twips(page.H)}"${page.W > page.H ? ' w:orient="landscape"' : ''}/>` +
            `<w:pgMar w:top="${twips(m.top)}" w:right="${twips(m.right)}" w:bottom="${twips(m.bottom)}" w:left="${twips(m.left)}" w:header="${twips(18)}" w:footer="${twips(18)}" w:gutter="0"/></w:sectPr>`;
    }

    async function buildDocx(model, JSZip, hooks) {
        hooks = hooks || {};
        const zip = new JSZip();
        const rels = [];                 // relasi dokumen
        let relCounter = 10;
        const linkMap = new Map();
        const media = [];                // {name, bytes, ext}
        const numDefs = new Map();       // key -> abstractNum idx
        const numInst = new Map();       // list id -> numId
        const abstract = [];
        const nums = [];
        let docPr = 0;

        const ctxBase = {
            bodySize: model.bodySize,
            linkId(url) {
                if (!linkMap.has(url)) {
                    const id = 'rId' + (++relCounter);
                    linkMap.set(url, id);
                    rels.push(`<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${esc(url)}" TargetMode="External"/>`);
                }
                return linkMap.get(url);
            },
            nextDocPrId() { return ++docPr; },
            mediaRel(img) {
                if (!img._rid) {
                    const id = 'rId' + (++relCounter);
                    const name = `image${media.length + 1}.${img.ext}`;
                    media.push({ name, bytes: img.bytes });
                    rels.push(`<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${name}"/>`);
                    img._rid = id;
                }
                return img._rid;
            },
            numberingFor(list) {
                if (list.kind === 'bullet') {
                    if (!numDefs.has('bullet')) {
                        numDefs.set('bullet', abstract.length);
                        abstract.push(`<w:abstractNum w:abstractNumId="${abstract.length}"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/></w:rPr></w:lvl></w:abstractNum>`);
                    }
                    const k = 'b';
                    if (!numInst.has(k)) { nums.push(`<w:num w:numId="${nums.length + 1}"><w:abstractNumId w:val="${numDefs.get('bullet')}"/></w:num>`); numInst.set(k, nums.length); }
                    return numInst.get(k);
                }
                const fk = list.kind + '|' + list.suffix + '|' + (list.paren ? 1 : 0);
                if (!numDefs.has(fk)) {
                    numDefs.set(fk, abstract.length);
                    const text = (list.paren ? '(' : '') + '%1' + list.suffix;
                    abstract.push(`<w:abstractNum w:abstractNumId="${abstract.length}"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${numFormat(list.kind)}"/><w:lvlText w:val="${esc(text)}"/><w:lvlJc w:val="left"/></w:lvl></w:abstractNum>`);
                }
                const ik = 'n' + list.id;
                if (!numInst.has(ik)) {
                    nums.push(`<w:num w:numId="${nums.length + 1}"><w:abstractNumId w:val="${numDefs.get(fk)}"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="${Math.max(1, list.start || 1)}"/></w:lvlOverride></w:num>`);
                    numInst.set(ik, nums.length);
                }
                return numInst.get(ik);
            }
        };

        // kelompokkan halaman berurutan dengan ukuran/margin serupa menjadi satu bagian (section)
        const sameSection = (a, b) => Math.abs(a.W - b.W) < 2 && Math.abs(a.H - b.H) < 2 && a.scanned === b.scanned &&
            Math.abs(a.margins.left - b.margins.left) < 6 && Math.abs(a.margins.top - b.margins.top) < 8;

        let body = '';
        const pages = model.pages;
        for (let pi = 0; pi < pages.length; pi++) {
            const page = pages[pi];
            const first = pi === 0 || !sameSection(pages[pi - 1], page);
            const pageBreak = !first && model.options.pageBreaks;
            let pendingBreak = pageBreak;
            const textW = page.W - page.margins.left - page.margins.right;

            const emitBreakParagraph = () => {
                body += '<w:p><w:pPr><w:pageBreakBefore/><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr></w:p>';
                pendingBreak = false;
            };

            const spacer = h => `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="${twips(Math.max(1, h))}" w:lineRule="exact"/></w:pPr></w:p>`;
            let floats = '', prevTable = false;
            for (const b of page.blocks) {
                const afterTable = prevTable;
                prevTable = false;
                if (b.type === 'image' && b.float) {
                    if (b.enc) {
                        const rot = b.box.rot, fw = rot ? rot.w : b.box.w, fh = rot ? rot.h : b.box.h;
                        floats += drawingXml({ bytes: b.enc.bytes, ext: b.enc.ext, wPt: fw, hPt: fh }, ctxBase, {
                            x: b.box.x + (b.box.w - fw) / 2, y: b.box.y + (b.box.h - fh) / 2, behind: b.behind, deg: rot ? rot.deg : 0
                        });
                        model.stats.images++;
                    }
                    prevTable = afterTable;
                } else if (b.type === 'para') {
                    if (b.runs.length === 1 && !b.runs[0].text.trim()) continue;
                    body += paraXml(b, ctxBase, { pageBreakBefore: pendingBreak, textW, floats });
                    pendingBreak = false; floats = '';
                } else if (b.type === 'table') {
                    if (pendingBreak) emitBreakParagraph();
                    if (page.exact && (b.spaceBefore >= 1 || afterTable)) body += spacer(b.spaceBefore || 0);
                    body += tableXml(b, ctxBase, page.margins, page.W);
                    if (b.grid) prevTable = true;
                    else body += '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="120" w:lineRule="exact"/></w:pPr></w:p>';
                } else if (b.type === 'image') {
                    const enc = b.enc;
                    if (!enc) continue;
                    let w = b.box.w, h = b.box.h;
                    if (page.exact) {
                        // ukuran dan posisi asli, walau melewati margin teks (mis. gambar kop surat)
                        if (pendingBreak) emitBreakParagraph();
                        body += imageXml({ bytes: enc.bytes, ext: enc.ext, wPt: w, hPt: h }, ctxBase, 'left', {
                            before: b.spaceBefore || 0, left: b.box.x - page.margins.left, right: Math.min(0, page.W - page.margins.right - b.box.x - w)
                        });
                        model.stats.images++;
                        continue;
                    }
                    if (w > textW) { h = h * textW / w; w = textW; }
                    const cx = b.box.x + b.box.w / 2;
                    const align = Math.abs(cx - page.W / 2) < page.W * 0.04 ? 'center' : (b.box.x > page.W * 0.55 ? 'right' : 'left');
                    if (pendingBreak) {
                        // gambar sebagai blok pertama: pakai paragraf kosong bertanda page break
                        emitBreakParagraph();
                    }
                    body += imageXml({ bytes: enc.bytes, ext: enc.ext, wPt: w, hPt: h }, ctxBase, align);
                    model.stats.images++;
                } else if (b.type === 'scanpage') {
                    const enc = b.rp.scanImage;
                    if (!enc) continue;
                    const maxW = page.W - 36, maxH = page.H - 36 - 8;
                    const f = Math.min(maxW / page.W, maxH / page.H);
                    if (pendingBreak) emitBreakParagraph();
                    body += imageXml({ bytes: enc.bytes, ext: enc.ext, wPt: page.W * f, hPt: page.H * f }, ctxBase, 'center');
                    model.stats.images++;
                }
            }

            if (floats) {
                body += `<w:p><w:pPr>${pendingBreak ? '<w:pageBreakBefore/>' : ''}<w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr>${floats}</w:p>`;
                pendingBreak = false;
            } else if (prevTable) body += spacer(1);     // Word butuh paragraf setelah tabel

            // akhir bagian: paragraf kosong pembawa sectPr bila halaman berikutnya berbeda
            const next = pages[pi + 1];
            if (next && !sameSection(page, next)) {
                body += `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>${sectPrXml(page, false)}</w:pPr></w:p>`;
            }
        }
        const lastPage = pages[pages.length - 1] || { W: 595, H: 842, margins: { top: 56, right: 56, bottom: 56, left: 56 } };
        if (!body) body = '<w:p/>';
        body += sectPrXml(lastPage, true);

        const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
            'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"';
        const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NS}><w:body>${body}</w:body></w:document>`;

        const bodyHp = Math.max(2, Math.round(model.bodySize * 2));
        const fam = esc(model.bodyFamily);
        const headStyle = (n, mult) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="${n - 1}"/></w:pPr></w:style>`;
        const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
            `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${fam}" w:hAnsi="${fam}" w:cs="${fam}" w:eastAsia="${fam}"/><w:sz w:val="${bodyHp}"/><w:szCs w:val="${bodyHp}"/><w:lang w:val="id-ID" w:eastAsia="id-ID" w:bidi="ar-SA"/></w:rPr></w:rPrDefault>` +
            `<w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
            `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
            headStyle(1) + headStyle(2) + headStyle(3) +
            `<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:uiPriority w:val="99"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>` +
            `<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>` +
            `</w:styles>`;

        // Font yang tidak umum: beri tahu Word padanannya supaya tidak jatuh ke font berkait
        const common = /^(times new roman|arial|calibri|cambria|courier new|verdana|georgia|tahoma|segoe ui|symbol|consolas|cambria math|garamond|trebuchet ms|aptos|book antiqua|bookman old style|century.*|comic sans ms|impact|arial .*)$/i;
        const rare = Array.from(new Set((documentXml.match(/w:ascii="[^"]+"/g) || []).map(x => x.slice(9, -1)))).filter(f => !common.test(f));
        const fontTableXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:fonts xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` + rare.map(f => {
            const serif = /(^|[^s])serif|roman|times|garamond|playfair|merriweather|lora|baskerville|palatino|minion|slab/i.test(f.replace(/sans.?serif/i, ''));
            return `<w:font w:name="${f}"><w:altName w:val="${serif ? 'Times New Roman' : 'Arial'}"/><w:family w:val="${serif ? 'roman' : 'swiss'}"/><w:pitch w:val="variable"/></w:font>`;
        }).join('') + '</w:fonts>';

        const numberingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${abstract.join('')}${nums.join('')}</w:numbering>`;
        const settingsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:zoom w:percent="100"/><w:defaultTabStop w:val="720"/><w:characterSpacingControl w:val="doNotCompress"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`;

        const exts = new Set(media.map(m => m.name.split('.').pop()));
        const ctypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
            `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
            (exts.has('png') ? '<Default Extension="png" ContentType="image/png"/>' : '') +
            (exts.has('jpg') ? '<Default Extension="jpg" ContentType="image/jpeg"/>' : '') +
            `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
            `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
            `<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>` +
            `<Override PartName="/word/fontTable.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml"/>` +
            `<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>` +
            `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
            `<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`;

        const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
            `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
            `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
            `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`;

        const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
            `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
            `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>` +
            `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>` +
            `<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/fontTable" Target="fontTable.xml"/>` +
            rels.join('') + `</Relationships>`;

        const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
        const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(hooks.title || 'Dokumen')}</dc:title><dc:creator>PDF &amp; Image Tools</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`;
        const app = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>PDF &amp; Image Tools</Application></Properties>`;

        zip.file('[Content_Types].xml', ctypes);
        zip.file('_rels/.rels', rootRels);
        zip.file('word/document.xml', documentXml);
        zip.file('word/styles.xml', stylesXml);
        zip.file('word/numbering.xml', numberingXml);
        zip.file('word/settings.xml', settingsXml);
        zip.file('word/fontTable.xml', fontTableXml);
        zip.file('word/_rels/document.xml.rels', docRels);
        zip.file('docProps/core.xml', core);
        zip.file('docProps/app.xml', app);
        media.forEach(m => zip.file('word/media/' + m.name, m.bytes));

        return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
    }

    return { collectPage, buildModel, buildDocx, buildLines, detectTables, ocrToItems, ocrQuality, findFigureRegions, normalizeFontName, detectListMarker };
});
