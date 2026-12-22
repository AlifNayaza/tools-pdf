// js/tools/pdf-compressor.js - perkecil PDF tanpa merasterisasi halaman
(function () {
    'use strict';
    const { $ } = Kit;
    const runBtn = $('runBtn');
    let file = null;

    const flow = Kit.flow({
        kind: 'pdf', maxMB: 200,
        async onFiles([f]) {
            const doc = await Kit.openPdf(f, { editable: true });
            file = f;
            flow.fileBar(f.name, `${doc.numPages} halaman · ${Kit.formatBytes(f.size)}`);
            doc.destroy();
        },
        onReset() { file = null; }
    });

    // ============================================================
    // KOMPRESI STRUKTURAL
    // Teks, font, dan vektor TIDAK di-rasterisasi (tetap tajam).
    // Hanya gambar di dalam PDF yang di-downscale ke DPI target
    // (tidak pernah di-upscale) lalu di-encode ulang sebagai JPEG.
    // ============================================================

    const MIN_IMAGE_BYTES = 8 * 1024;       // gambar lebih kecil dari ini dilewati
    const MIN_FLATE_BYTES = 40 * 1024;      // gambar Flate (lossless) hanya dikonversi bila cukup besar

    // Tingkat kompresi. "maksimal" = pilihan 3: gambar diperkecil ~15% + kualitas JPEG diturunkan
    // (tidak pernah lebih tinggi dari kualitas JPEG aslinya, supaya file tidak malah membesar).
    const LEVELS = {
        ringan:   { label: 'Ringan',   dpi: 220, jpegQuality: 0.85, flateQuality: 0.85, relScale: 1 },
        seimbang: { label: 'Seimbang', dpi: 150, jpegQuality: 0.72, flateQuality: 0.8,  relScale: 1 },
        maksimal: { label: 'Maksimal', dpi: 110, jpegQuality: 0.5,  flateQuality: 0.7,  relScale: 0.85 }
    };

    function getSettings(level) {
        return LEVELS[level] || LEVELS.seimbang;
    }

    // Perkirakan kualitas JPEG (0..1) dari tabel kuantisasi luma pertama (skala IJG)
    const STD_LUMA_SUM = [
        16,11,10,16,24,40,51,61, 12,12,14,19,26,58,60,55, 14,13,16,24,40,57,69,56, 14,17,22,29,51,87,80,62,
        18,22,37,56,68,109,103,77, 24,35,55,64,81,104,113,92, 49,64,78,87,103,121,120,101, 72,92,95,98,112,100,103,99
    ].reduce((a, b) => a + b, 0);

    function estimateJpegQuality(bytes) {
        try {
            let i = 2;
            while (i + 4 < bytes.length) {
                if (bytes[i] !== 0xFF) { i++; continue; }
                const marker = bytes[i + 1];
                if (marker === 0xDA) break; // mulai data gambar
                const len = (bytes[i + 2] << 8) | bytes[i + 3];
                if (marker === 0xDB) {
                    let p = i + 4;
                    const end = i + 2 + len;
                    while (p < end) {
                        const precision = bytes[p] >> 4, id = bytes[p] & 15;
                        p++;
                        if (precision !== 0) return 1;   // 16-bit: abaikan
                        if (id === 0) {
                            let sum = 0;
                            for (let k = 0; k < 64; k++) sum += bytes[p + k];
                            const scale = sum * 100 / STD_LUMA_SUM;
                            const q = scale <= 100 ? (200 - scale) / 2 : 5000 / scale;
                            return Math.min(1, Math.max(0.05, q / 100));
                        }
                        p += 64;
                    }
                }
                i += 2 + len;
            }
        } catch (e) { /* abaikan */ }
        return 1;
    }

    function nameOf(obj) {
        return obj instanceof PDFLib.PDFName ? obj.decodeText() : null;
    }

    function getFilters(dict) {
        const f = dict.lookup(PDFLib.PDFName.of('Filter'));
        if (!f) return [];
        if (f instanceof PDFLib.PDFName) return [nameOf(f)];
        if (f instanceof PDFLib.PDFArray) {
            return f.asArray().map(x => nameOf(dict.context.lookup(x)));
        }
        return [null];
    }

    // Jumlah komponen warna: 1 (gray), 3 (rgb), 4 (cmyk) atau 0 (tidak didukung, mis. Indexed/Separation)
    function getComponents(dict) {
        const ctx = dict.context;
        const cs = dict.lookup(PDFLib.PDFName.of('ColorSpace'));
        if (cs instanceof PDFLib.PDFName) {
            const n = nameOf(cs);
            if (n === 'DeviceGray' || n === 'CalGray') return 1;
            if (n === 'DeviceRGB' || n === 'CalRGB') return 3;
            if (n === 'DeviceCMYK') return 4;
            return 0;
        }
        if (cs instanceof PDFLib.PDFArray && cs.size() >= 2) {
            const kind = nameOf(ctx.lookup(cs.get(0)));
            if (kind === 'ICCBased') {
                const prof = ctx.lookup(cs.get(1));
                const n = prof && prof.dict ? prof.dict.lookup(PDFLib.PDFName.of('N')) : null;
                return n && typeof n.asNumber === 'function' ? n.asNumber() : 0;
            }
            if (kind === 'CalGray') return 1;
            if (kind === 'CalRGB') return 3;
        }
        return 0;
    }

    function numberOf(dict, key) {
        const v = dict.lookup(PDFLib.PDFName.of(key));
        return v && typeof v.asNumber === 'function' ? v.asNumber() : null;
    }

    async function inflate(bytes) {
        const ds = new DecompressionStream('deflate');
        const stream = new Blob([bytes]).stream().pipeThrough(ds);
        return new Uint8Array(await new Response(stream).arrayBuffer());
    }

    // Balikkan filter PNG predictor (Predictor >= 10)
    function unpredictPng(data, columns, colors) {
        const bpp = colors;                   // 8 bit per komponen
        const rowBytes = columns * colors;
        const rows = Math.floor(data.length / (rowBytes + 1));
        const out = new Uint8Array(rows * rowBytes);
        for (let y = 0; y < rows; y++) {
            const ft = data[y * (rowBytes + 1)];
            const src = y * (rowBytes + 1) + 1;
            const dst = y * rowBytes;
            const prev = dst - rowBytes;
            for (let x = 0; x < rowBytes; x++) {
                const raw = data[src + x];
                const a = x >= bpp ? out[dst + x - bpp] : 0;
                const b = y > 0 ? out[prev + x] : 0;
                const c = (x >= bpp && y > 0) ? out[prev + x - bpp] : 0;
                let v;
                switch (ft) {
                    case 0: v = raw; break;
                    case 1: v = raw + a; break;
                    case 2: v = raw + b; break;
                    case 3: v = raw + ((a + b) >> 1); break;
                    case 4: {
                        const p = a + b - c;
                        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
                        v = raw + (pa <= pb && pa <= pc ? a : (pb <= pc ? b : c));
                        break;
                    }
                    default: v = raw;
                }
                out[dst + x] = v & 255;
            }
        }
        return out;
    }

    // Bytes JPEG/Flate -> sumber gambar yang bisa digambar ke canvas
    async function loadSource(stream, dict, filters, comps, width, height) {
        if (filters[0] === 'DCTDecode') {
            const blob = new Blob([stream.contents], { type: 'image/jpeg' });
            let bmp;
            try { bmp = await createImageBitmap(blob, { imageOrientation: 'none' }); }
            catch (e) { bmp = await createImageBitmap(blob); }
            return { source: bmp, w: bmp.width, h: bmp.height };
        }

        // FlateDecode (lossless) -> piksel mentah
        let raw = await inflate(stream.contents);
        const parms = dict.lookup(PDFLib.PDFName.of('DecodeParms'));
        const parmDict = parms instanceof PDFLib.PDFDict ? parms : null;
        const predictor = parmDict ? (numberOf(parmDict, 'Predictor') || 1) : 1;
        if (predictor >= 10) {
            const columns = numberOf(parmDict, 'Columns') || width;
            const colors = numberOf(parmDict, 'Colors') || comps;
            raw = unpredictPng(raw, columns, colors);
        } else if (predictor !== 1) {
            return null; // TIFF predictor tidak didukung
        }
        if (raw.length < width * height * comps) return null;

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        const img = ctx.createImageData(width, height);
        const d = img.data;
        const n = width * height;
        if (comps === 3) {
            for (let i = 0, s = 0, o = 0; i < n; i++, s += 3, o += 4) {
                d[o] = raw[s]; d[o + 1] = raw[s + 1]; d[o + 2] = raw[s + 2]; d[o + 3] = 255;
            }
        } else {
            for (let i = 0, o = 0; i < n; i++, o += 4) {
                const g = raw[i];
                d[o] = g; d[o + 1] = g; d[o + 2] = g; d[o + 3] = 255;
            }
        }
        ctx.putImageData(img, 0, 0);
        return { source: canvas, w: width, h: height };
    }

    // Downscale bertahap (halving) agar hasil tajam dan tidak aliasing
    function resample(source, w, h, tw, th) {
        let cur = source, cw = w, ch = h;
        while (cw / 2 >= tw && ch / 2 >= th) {
            const nw = Math.max(1, Math.round(cw / 2)), nh = Math.max(1, Math.round(ch / 2));
            const c = document.createElement('canvas');
            c.width = nw; c.height = nh;
            const x = c.getContext('2d');
            x.imageSmoothingEnabled = true;
            x.imageSmoothingQuality = 'high';
            x.drawImage(cur, 0, 0, nw, nh);
            cur = c; cw = nw; ch = nh;
        }
        const out = document.createElement('canvas');
        out.width = tw; out.height = th;
        const ox = out.getContext('2d');
        ox.fillStyle = '#fff';
        ox.fillRect(0, 0, tw, th);
        ox.imageSmoothingEnabled = true;
        ox.imageSmoothingQuality = 'high';
        ox.drawImage(cur, 0, 0, tw, th);
        return out;
    }

    function canvasToJpeg(canvas, q) {
        return new Promise((resolve, reject) => {
            canvas.toBlob(async (b) => {
                if (!b) return reject(new Error('Gagal encode JPEG'));
                resolve(new Uint8Array(await b.arrayBuffer()));
            }, 'image/jpeg', q);
        });
    }

    // Peta: ref gambar -> ukuran sisi terpanjang halaman terbesar yang memakainya (dalam pt)
    function mapImagePageSizes(pdfDoc) {
        const { PDFName, PDFDict, PDFRef } = PDFLib;
        const map = new Map();
        let docMax = 0;
        for (const page of pdfDoc.getPages()) {
            const { width, height } = page.getSize();
            const longSide = Math.max(width, height);
            docMax = Math.max(docMax, longSide);
            const res = page.node.Resources();
            const xo = res ? res.lookupMaybe(PDFName.of('XObject'), PDFDict) : undefined;
            if (!xo) continue;
            for (const [, val] of xo.entries()) {
                if (val instanceof PDFRef) {
                    const k = val.toString();
                    map.set(k, Math.max(map.get(k) || 0, longSide));
                }
            }
        }
        return { map, docMax: docMax || 842 };
    }

    async function optimizeImages(pdfDoc, level, onProgress, onTick) {
        const { PDFName, PDFRawStream, PDFNumber } = PDFLib;
        const settings = getSettings(level);
        const { map: pageSizes, docMax } = mapImagePageSizes(pdfDoc);
        const ctx = pdfDoc.context;

        const targets = [];
        for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
            if (!(obj instanceof PDFRawStream)) continue;
            const d = obj.dict;
            if (nameOf(d.lookup(PDFName.of('Subtype'))) !== 'Image') continue;
            targets.push([ref, obj]);
        }

        let optimized = 0;
        for (let i = 0; i < targets.length; i++) {
            const [ref, stream] = targets[i];
            onProgress(i + 1, targets.length);
            await onTick();   // beri browser kesempatan memperbarui layar, dan berhenti bila dibatalkan
            try {
                const dict = stream.dict;
                const filters = getFilters(dict);
                if (filters.length !== 1 || (filters[0] !== 'DCTDecode' && filters[0] !== 'FlateDecode')) continue;
                if (dict.lookup(PDFName.of('ImageMask')) === PDFLib.PDFBool.True) continue;
                if (dict.has(PDFName.of('Decode')) || dict.has(PDFName.of('Mask'))) continue;

                const isJpeg = filters[0] === 'DCTDecode';
                const origSize = stream.contents.length;
                if (origSize < (isJpeg ? MIN_IMAGE_BYTES : MIN_FLATE_BYTES)) continue;

                const comps = getComponents(dict);
                if (comps !== 1 && comps !== 3) continue; // CMYK / Indexed / dll dilewati
                const width = numberOf(dict, 'Width');
                const height = numberOf(dict, 'Height');
                const bpc = numberOf(dict, 'BitsPerComponent') || 8;
                if (!width || !height || bpc !== 8) continue;

                // Resolusi target: jangan melebihi DPI target pada halaman tempat gambar dipakai
                const pageLong = pageSizes.get(ref.toString()) || docMax;
                const maxPx = Math.max(64, Math.round(pageLong * settings.dpi / 72));
                const longSide = Math.max(width, height);
                const ratio = Math.min(longSide > maxPx ? maxPx / longSide : 1, settings.relScale);
                const tw = Math.max(1, Math.round(width * ratio));
                const th = Math.max(1, Math.round(height * ratio));

                const src = await loadSource(stream, dict, filters, comps, width, height);
                if (!src) continue;

                let canvas;
                if (ratio < 1 || !isJpeg) {
                    canvas = resample(src.source, src.w, src.h, tw, th);
                } else {
                    canvas = document.createElement('canvas');
                    canvas.width = src.w; canvas.height = src.h;
                    canvas.getContext('2d').drawImage(src.source, 0, 0);
                }
                if (src.source.close) src.source.close();

                // Gambar lossless (screenshot/diagram) dijaga kualitasnya lebih tinggi
                const q = isJpeg
                    ? Math.min(settings.jpegQuality, Math.max(0.15, estimateJpegQuality(stream.contents)))
                    : settings.flateQuality;
                const jpeg = await canvasToJpeg(canvas, q);

                // Ganti hanya jika benar-benar lebih kecil
                const limit = ratio < 1 ? 0.95 : (isJpeg ? 0.85 : 0.7);
                if (jpeg.length >= origSize * limit) continue;

                const newDict = ctx.obj({
                    Type: 'XObject',
                    Subtype: 'Image',
                    Width: canvas.width,
                    Height: canvas.height,
                    ColorSpace: 'DeviceRGB',
                    BitsPerComponent: 8,
                    Filter: 'DCTDecode'
                });
                // pertahankan transparansi (SMask) dan Interpolate bila ada
                const smask = dict.get(PDFName.of('SMask'));
                if (smask) newDict.set(PDFName.of('SMask'), smask);
                const interp = dict.get(PDFName.of('Interpolate'));
                if (interp) newDict.set(PDFName.of('Interpolate'), interp);

                ctx.assign(ref, PDFRawStream.of(newDict, jpeg));
                optimized++;
            } catch (e) {
                console.warn('Gambar dilewati:', e);
            }
        }
        return { optimized, total: targets.length };
    }

    const NEXT = { ringan: 'seimbang', seimbang: 'maksimal' };

    runBtn.addEventListener('click', () => flow.run('Membaca PDF...', async ctx => {
        const level = Kit.radio('level');
        const pdf = await PDFLib.PDFDocument.load(await file.arrayBuffer(), { updateMetadata: false });
        const st = await optimizeImages(pdf, level,
            (n, total) => ctx.progress(5 + (n / total) * 85, `Mengecilkan gambar ${n} dari ${total}...`), ctx.tick);
        ctx.progress(94, 'Menyimpan PDF...');
        await ctx.tick();
        const bytes = await pdf.save({ useObjectStreams: true, addDefaultPage: false });
        const saved = 1 - bytes.length / file.size;
        const better = saved > 0.005;
        const next = NEXT[level] && LEVELS[NEXT[level]];

        let note = null;
        if (st.total === 0) note = 'PDF ini tidak punya gambar yang bisa dikecilkan, hanya teks dan garis. Tingkat lain akan memberi hasil yang sama.';
        else if (saved < 0.05 && next) note = `Gambar di PDF ini sudah cukup kecil untuk tingkat ${LEVELS[level].label}. Klik "Ubah pengaturan" lalu coba tingkat ${next.label}.`;
        else if (saved < 0.05) note = 'Gambar di PDF ini sudah terkompres sangat kuat. Mengecilkan lebih jauh akan membuatnya buram.';
        if (next && st.total) document.querySelector(`input[name="level"][value="${saved < 0.05 ? NEXT[level] : level}"]`).checked = true;

        flow.result({
            title: better ? `PDF jadi ${Math.round(saved * 100)}% lebih kecil` : 'PDF ini sudah optimal',
            lead: better ? 'Teks tetap tajam dan bisa dicari.' : 'Tidak ada yang bisa dikecilkan tanpa merusak kualitas. File asli dikembalikan apa adanya.',
            icon: better ? 'fa-check' : 'fa-circle-info',
            stats: [['Ukuran awal', Kit.formatBytes(file.size)], ['Ukuran baru', Kit.formatBytes(better ? bytes.length : file.size), better ? 'good' : ''], ['Gambar dikecilkan', `${st.optimized} dari ${st.total}`]],
            files: [better
                ? { blob: new Blob([bytes], { type: 'application/pdf' }), name: `${Kit.baseName(file.name)} (kompres).pdf` }
                : { blob: file, name: file.name }],
            label: better ? 'Unduh PDF' : 'Unduh file asli',
            note, restart: 'Kompres PDF lain'
        });
    }));
})();
