# PDF & Image Tools Suite

Aplikasi web statis modern (Neo-Brutalist design) untuk mengelola dokumen PDF dan file gambar langsung di browser secara gratis, cepat, dan aman tanpa perlu mengunggah file ke server luar.

---

## 🚀 Cara Running / Menjalankan Proyek

Aplikasi ini menggunakan **Clean Routing** (misalnya `/pdf-compressor`, `/image-to-pdf`), sehingga disarankan dijalankan menggunakan **Web Server lokal** agar navigasi dan eksekusi skrip berjalan sempurna.

### Metode 1: Menggunakan Node.js (`npx serve` atau `npx http-server`) — *Direkomendasikan*

1. Pastikan Anda sudah menginstal Node.js di komputer.
2. Buka terminal/PowerShell di direktori proyek ini.
3. Jalankan perintah berikut:
   ```bash
   npx serve .
   ```
   *atau*
   ```bash
   npx http-server -p 3000
   ```
4. Buka browser dan akses alamat yang ditampilkan (contoh: `http://localhost:3000`).

---

### Metode 2: Menggunakan Python (Tanpa Install Node.js)

Jika komputer Anda memiliki Python:

```bash
python -m http.server 8000
```
Buka browser lalu akses `http://localhost:8000`.

---

### Metode 3: Live Server (VS Code Extension)

1. Buka folder proyek di **VS Code**.
2. Install ekstensi **Live Server** (oleh Ritwick Dey).
3. Klik kanan pada `index.html` -> Pilih **Open with Live Server**.

---

### Metode 4: Netlify CLI (Testing Lokal)

Jika ingin menguji konfigurasi Netlify secara lokal:
```bash
npx netlify-cli dev
```

---

## 🌐 Cara Deploy ke Netlify

Anda dapat mempublikasikan website ini ke **Netlify** secara gratis dengan 3 cara mudah berikut:

### 🌟 Opsi A: Menggunakan Netlify CLI (Paling Cepat & Langsung dari Terminal)

1. Buka terminal/PowerShell di folder proyek ini (`Tools PDF`).
2. Pastikan Anda sudah login ke akun Netlify:
   ```bash
   npx netlify login
   ```
   *(Browser akan terbuka untuk konfirmasi otorisasi login).*
3. Untuk melakukan deploy langsung ke **Production (Live)**:
   ```bash
   npx netlify deploy --prod --dir .
   ```
4. Jika ditanya:
   - *Create & configure a new site* -> Pilih **Yes** atau pilih site yang sudah ada.
   - *Publish directory* -> Ketik `.` (titik) lalu tekan **Enter**.
5. Selesai! URL website live Anda (misal: `https://pdf-image-tools.netlify.app`) akan langsung diberikan di terminal.

---

### 🚀 Opsi B: Menggunakan GitHub / GitLab (Otomatis / CI-CD)

Jika proyek Anda terhubung ke repository Git (GitHub/GitLab):

1. Unggah kode proyek ini ke repository GitHub Anda (`git push origin main`).
2. Buka dashboard [Netlify](https://app.netlify.com/) dan login.
3. Klik tombol **"Add new site"** -> Pilih **"Import an existing project"**.
4. Pilih penyedia Git Anda (**GitHub**).
5. Pilih repository proyek Anda.
6. Pada bagian **Build settings**:
   - **Build command**: *(kosongkan saja)*
   - **Publish directory**: `.` *(atau biarkan kosong)*
7. Klik **"Deploy site"**. Netlify akan otomatis mendeploy dan setiap kali Anda melakukan `git push`, website akan otomatis ter-update!

---

### 📦 Opsi C: Drag & Drop ke Netlify Drop (Tanpa Perintah / Tanpa Git)

1. Buka browser dan kunjungi [Netlify Drop](https://app.netlify.com/drop).
2. Login ke akun Netlify Anda.
3. Seret (*drag & drop*) seluruh folder proyek `Tools PDF` langsung ke area upload di halaman browser tersebut.
4. Tunggu beberapa detik hingga proses selesai dan website Anda langsung siap diakses!

---

## 🛠️ Fitur Utama (13 alat)

Semua alat memakai alur yang sama: **pilih file → atur → unduh**. File bisa dipilih, ditarik ke halaman, atau ditempel dengan Ctrl+V.

1. **Kompres PDF**: mengecilkan gambar di dalam PDF (Ringan, Seimbang, Maksimal). Teks tetap berupa teks.
2. **Gabung PDF**: menyatukan beberapa PDF, urutan diatur dengan seret atau tombol naik/turun.
3. **Pisah PDF**: mengambil halaman lewat klik gambar halaman atau mengetik rentang. Hasil satu PDF, per rentang, atau per halaman.
4. **Putar PDF**: memutar halaman satu per satu atau semuanya.
5. **PDF ke Word**: `.docx` yang bisa diedit (judul, paragraf, daftar, tabel bergaris dengan gabungan sel dan warna latar, warna teks, garis bawah, gambar), termasuk OCR untuk hasil scan.
6. **PDF ke Gambar**: JPG atau PNG, 96/150/300 DPI.
7. **PDF ke Gambar Panjang**: semua halaman disambung; dokumen sangat panjang dibagi otomatis menjadi beberapa gambar.
8. **PDF ke Teks**: teks per paragraf ke `.txt` atau Markdown.
9. **Gambar ke PDF**: A4, F4, Letter, atau mengikuti ukuran gambar. Arah foto dari HP dibetulkan otomatis.
10. **Tulisan & HTML ke PDF**: editor seperti Word atau kode HTML. Hasilnya PDF berisi teks asli, atau "Persis tampilan" untuk desain rumit.
11. **Kompres Gambar**: banyak gambar sekaligus, dengan pembanding sebelum dan sesudah.
12. **Ubah Ukuran Gambar**: piksel, persen, atau ukuran siap pakai (pas foto, media sosial).
13. **Konversi Format Gambar**: ke JPG, PNG, atau WEBP, termasuk dari SVG.

---

## 📁 Struktur Proyek

```
Tools PDF/
├── index.html              # Beranda: daftar alat, pencarian, kategori
├── <nama-alat>/index.html  # Satu folder per alat (13 folder)
├── css/
│   ├── style.css           # Warna dasar, beranda, navbar, footer
│   └── tool.css            # Semua halaman alat
├── js/
│   ├── shared/
│   │   ├── kit.js          # Alur bersama: pilih file, langkah, proses, batal, hasil, unduh
│   │   ├── navbar.js       # Navbar dan mode gelap
│   │   ├── tool-ui.js      # Tautan alat terkait
│   │   ├── canvas-animation.js, pwa.js, security.js, toast.js
│   └── tools/              # Satu skrip per alat, ditambah pdf-to-word-core.js
├── sw.js                   # Service worker (naikkan VERSION setiap ada perubahan)
├── manifest.json, icon.svg # PWA
└── netlify.toml            # Header dan redirect Netlify
```

---

## 🔐 Keamanan & Privasi

- Semua file diproses di browser pengguna (`pdf-lib`, `pdf.js`, `tesseract.js`, `pdfmake`, Canvas). Tidak ada file yang diunggah.
- Kode HTML dari pengguna ditampilkan di iframe tertutup (sandbox), jadi skrip di dalamnya tidak dijalankan.

---

## 📄 Lisensi

Bebas digunakan untuk penggunaan personal maupun komersial.