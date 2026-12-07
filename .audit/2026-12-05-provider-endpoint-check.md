# Pemeriksaan Endpoint Provider Aktif

Tanggal: 2026-12-05

## Target: `https://bansos.gratis/v1`

### Uji terautentikasi sintetis

- Provider ID: `bansos`; model uji: `claude-fable-5.2` (model pertama yang terdaftar).
- Mengirim satu POST ke `/chat/completions` dengan API key tersimpan dan prompt sintetis `Reply with exactly: PROBE_OK`.
- Tidak ada system prompt, riwayat sesi, file, konteks repo, atau tool yang dikirim. Body meminta `max_tokens: 24`, `stream: false`; redirect dimatikan; timeout 20 detik.
- Respons: HTTP 200 JSON dari Cloudflare, tanpa redirect; field model `claude-fable-5.2`, finish reason `stop`, tanpa tool call atau error; teks balasan tepat `PROBE_OK`.
- Usage yang dilaporkan: 4,889 prompt tokens, 68 completion tokens, 4,875 cached prompt tokens, 11 cache-write tokens, 56 reasoning tokens. Payload literal yang dikirim hanya berisi satu pesan singkat dan tidak ada system/tool context.
- **Anomali untuk ditindaklanjuti:** jumlah prompt token dan cache-read token tampak sangat besar dibanding payload literal. Ini bisa berasal dari accounting/cache/internal prefix provider atau implementasi usage yang berbeda; belum cukup bukti untuk menyimpulkan bahwa request ditambah data tersembunyi, dipakai melatih model, atau dieksfiltrasi. Ulangi setelah cache provider berganti/expired, atau minta provider menjelaskan arti metriknya sebelum menarik kesimpulan.

### Uji anonim sebelumnya

- GET `/v1/models`: HTTP 401 JSON, autentikasi diperlukan.
- Ini konsisten dengan endpoint API yang meminta autentikasi, tetapi tidak membuktikan reputasi/keamanan layanan.

## Target lain yang diperiksa anonim sebelumnya

- `developer.amd.com.cn/v1/models` dan `/models`: HTTP 200 HTML halaman AMD AI Developer Program, bukan daftar model JSON. Base URL tampaknya bukan endpoint API model yang benar.
- `ciprouter.com/v1/models`: HTTP 401 JSON autentikasi diperlukan.
- `api.aqualibrya.my.id/v1/models`: HTTP 401 JSON autentikasi diperlukan.

## Batas pengujian

- Untuk target `bansos.gratis`, satu prompt sintetis terkirim bersama API key tersimpan. Tidak ada prompt pengguna atau data lokal yang dikirim.
- Tidak menguji akses provider ke file, fungsi/tool invocation, retensi data, atau penggunaan data untuk training. Uji satu prompt tidak dapat membuktikan atau menyingkirkan perilaku semacam itu.
- Tidak mengulang prompt; tidak menguji model terdaftar lainnya.
- API key dan token tidak dicetak atau dicatat.
