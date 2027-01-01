<p align="center">
  <img src="docs/assets/icon.png" alt="Heimdall Icon" width="128" />
</p>

<h1 align="center">Heimdall</h1>

<p align="center">
  🌐 <a href="README.md">English</a> · <strong>Bahasa Indonesia</strong>
</p>

<p align="center">
  <a href="https://github.com/agungdunggio/heimdall/actions/workflows/ci.yml"><img src="https://github.com/agungdunggio/heimdall/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/agungdunggio/heimdall/releases"><img src="https://img.shields.io/github/v/release/agungdunggio/heimdall" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white" alt="Node" />
  <img src="https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
</p>

Bot moderasi grup WhatsApp berbasis **Baileys v7** dan **SQLite (`@libsql/client` + Drizzle ORM)**.  
Heimdall otomatis menghapus media **sekali lihat (View Once)**, **video note PTV**, dan **audio/stiker prank** — serta mendukung **polling pengeluaran komunitas (Community Kick-Poll)** untuk video/audio biasa yang bermasalah — dengan pengamanan ketat: semua DM di-drop, whitelist grup `@g.us`, imunitas admin/owner, mode audit/dry-run, dan batas laju hapus per grup.

---

## Arsitektur Sistem

![Arsitektur Sistem Heimdall](docs/assets/architecture.svg)

## Fitur Utama

- **Whitelist Grup Ketat & Drop Semua DM (`I1`)**: Semua pesan pribadi (`@s.whatsapp.net`, `@lid`), `status@broadcast`, newsletter, dan grup `@g.us` di luar whitelist langsung diabaikan.
- **Imunitas Admin, Owner & Bot Sendiri (`I2`)**: Tidak pernah menghapus atau mencatat strike untuk bot sendiri, owner grup, admin/superadmin, maupun `exemptSenders`. Bersifat *fail-closed* (lewati hapus) jika metadata admin gagal diambil.
- **Rate-Limit, Non-Rekursi & Konsistensi Strike (`I3`)**: Batas hapus per grup per menit (`REVOKE_RATE_LIMIT_PER_MIN`), pelindung non-rekursi (`botRevokedIds` & `protocolMessage`), dan transaksi SQLite idempoten sehingga strike hanya bertambah saat pesan benar-benar terhapus.
- **Deteksi View Once & Stanza Linked Device (`I4`)**: Mendeteksi `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, `ptvMessage`, flag `viewOnce` internal, serta stanza mentah `CB:message` `<unavailable type="*view_once*"/>` dengan deduplikasi FIFO terbatas (`I5`).
- **Moderasi Polling Komunitas (Community Kick-Poll)**: Anggota grup dapat membalas (reply) video/audio biasa (bukan GIF, bukan View Once) sambil menyebut `@Heimdall` (**2 pelapor berbeda** atau **1 admin/owner grup**) untuk membuka polling WhatsApp asli selama **3 menit** (`Keluarkan` / `Pertahankan`). Pengeluaran membutuhkan **minimal 5 suara valid** dan **`Keluarkan > Pertahankan`** (seri = pertahankan), melakukan cek ulang metadata admin terbaru (`I2`), opsional menghapus video pelanggaran, memulihkan timer aktif lewat SQLite saat restart, dan menghapus secret polling setelah selesai.
- **Mode Audit Payload Aman (`I4`, `I6`)**: Memeriksa struktur stiker/video/audio (`audioMessage`, MIME type, durasi, wrapper chain, top-level keys) tanpa mencatat atau menyimpan teks pesan, caption, atau file media pribadi.
- **Kontrol Jarak Jauh via Note-to-Self**: Kendalikan bot lewat chat **Note-to-Self** dengan `!guard status`, `!guard groups`, `!guard pause [group]`, `!guard resume [group]`, `!guard dryrun <group> <on|off>`, `!guard audit <on|off>`, dan `!guard help`.
- **Notifikasi Telegram Opsional**: Mengirim alert moderasi tersanitasi ke WhatsApp Note-to-Self dan Telegram bot opsional dengan redaksi token (`I6`).

---

## Dokumentasi

| Dokumen | Deskripsi |
| :--- | :--- |
| [Arsitektur Sistem](docs/architecture.md) | Alur komponen, sequence diagram, penegakan invarian, dan ERD SQLite |
| [Panduan Konfigurasi](docs/configuration.md) | Referensi `.env`, skema `config/groups.json`, aturan moderasi, dan Telegram |
| [Operasional & Deployment](docs/operations.md) | Pairing QR, perintah `!guard`, alur audit stiker, Docker Compose, dan VPS 24/7 |
| [Invarian Keamanan](docs/INVARIANTS.md) | Definisi invarian domain & keamanan (`I1`–`I6`) |

---

## Mulai Cepat

1. Pastikan **Node.js >= 22** dan **pnpm 10** terpasang.
2. Instal dependensi:
   ```bash
   pnpm install
   ```
3. Salin template konfigurasi lokal *(sudah di-gitignore — jangan pernah commit file asli)*:
   ```bash
   cp .env.example .env
   cp config/groups.example.json config/groups.json
   ```
4. Isi JID grup `@g.us` di `config/groups.json`. Biarkan `dryRun: true` dan `AUDIT_MODE=true` dulu untuk memverifikasi deteksi dengan aman.
5. Jalankan Heimdall dan scan QR lewat **WhatsApp → Linked Devices**:
   ```bash
   pnpm dev
   ```
   Kirim `!guard status` di **Note-to-Self** untuk memastikan bot aktif.

---

## Menjalankan 24/7 dengan Docker

Hentikan `pnpm dev` lokal terlebih dahulu agar tidak ada dua proses yang memakai `./data/auth` bersamaan:

```bash
docker compose up -d --build
docker compose logs -f
```

Lihat [docs/operations.md](docs/operations.md) untuk catatan deployment di Oracle Cloud Always Free, GCP `e2-micro`, Armbian STB / Termux, serta peringatan mengenai IP VPN yang berotasi.

---

## Perintah Verifikasi

```bash
pnpm type-check   # Cek TypeScript
pnpm test         # Jalankan unit & security test Vitest
pnpm build        # Kompilasi ke dist/
```

---

## Verifikasi Formal

State machine keamanan hapus pesan diperiksa dengan model **TLA+ / TLC** terbatas di bawah `.agents/skills/`:

- `AdminImmunity.tla` — memverifikasi `I2` (imunitas admin/owner/bot sendiri, *fail-closed* saat metadata gagal diambil).
- `RevokeSafety.tla` — memverifikasi `I3` (batas laju hapus per grup, non-rekursi, dan `struck ⊆ deleted`).

Transisi *Community Kick-Poll* saat ini diverifikasi melalui unit & integration test Vitest (bukan spesifikasi TLA+ terpisah).

---

## Tata Kelola

- [AGENTS.md](AGENTS.md) — Alur kerja (`Issue → Branch → PR`), review, verifikasi formal, dan rilis.
- [CONTRIBUTING.md](CONTRIBUTING.md) — Panduan kontributor.
- [SECURITY.md](SECURITY.md) — Perlindungan data sensitif dan pelaporan kerentanan.
- [LICENSE](LICENSE) — Lisensi MIT.

---

## Penafian

Ditujukan untuk moderasi grup WhatsApp yang sah di mana akun bot memiliki izin admin grup dan anggota mengetahui aturan grup. Gunakan IP yang stabil (hindari IP VPN/proxy yang berotasi) dan tinjau Ketentuan Layanan WhatsApp sebelum menjalankan bot Linked Device secara terus-menerus.
