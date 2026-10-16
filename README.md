# Absensi Goodwood Publishing — server + database (Railway)

Isi folder:
- `server.js` — server Node.js (Express) yang menyimpan semua data ke PostgreSQL
- `public/index.html` — halaman absensi (tampilan sama, tapi data disimpan di server)
- `package.json`, `railway.json` — konfigurasi untuk Railway

## Deploy ke Railway (Terminal Mac)

```bash
cd ~/Downloads/absensi-goodwood
railway init                      # buat project baru, mis. "Absensi Goodwood"
railway add --database postgres   # tambah database PostgreSQL
railway add --service web --variables 'DATABASE_URL=${{Postgres.DATABASE_URL}}'
railway up --service web          # unggah & jalankan server
railway domain --service web      # buat alamat https://....up.railway.app
```

Opsional, kata sandi kantor (semua orang diminta sandi ini sebelum halaman terbuka):

```bash
railway variables --service web --set 'APP_PASSWORD=sandiKantorAnda'
```

Update setelah mengubah berkas: `railway up --service web`

## Setelah online
1. Buka alamatnya, pilih Masuk Admin, buat PIN admin (berlaku untuk semua perangkat).
2. 15 karyawan sudah otomatis terdaftar. Untuk memindahkan data lama dari berkas HTML:
   di berkas lama buka Pengaturan, Unduh cadangan; lalu di versi online Pengaturan, Pulihkan.
3. Lupa PIN admin: `railway connect Postgres`, lalu jalankan `DELETE FROM meta WHERE k='admin_pin';`
