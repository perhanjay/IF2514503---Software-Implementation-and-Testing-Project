# Deploy Polaris Audio dari GitHub

Workflow [Deploy Polaris Audio](../.github/workflows/deploy-vps.yml) berjalan saat ada push ke `main`. Environment GitHub `production` hanya mengizinkan branch `main`. Workflow memakai SSH sebagai user `deploy` pada VPS. Kunci SSH Actions hanya dapat memanggil entrypoint deploy Polaris. [Aturan environment GitHub](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments) · [Opsi kunci OpenSSH](https://man.openbsd.org/sshd#AUTHORIZED_KEYS_FILE_FORMAT)

VPS mengambil commit dari `origin/main`, menyiapkan build frontend dan dependency backend serta worker di direktori release, lalu menjalankan migrasi Prisma dan mengganti versi aktif. Deployment dianggap berhasil setelah API sehat dan Nginx menyajikan build baru. Dua deployment berjalan bergantian. Jika job lama baru mulai setelah `main` berubah, commit lama dilewati.

## Pemasangan sekali di VPS

1. Buat key SSH Ed25519 khusus Actions. Isi variable `VPS_HOST` di environment `production` dengan alamat SSH VPS dan `VPS_SSH_PORT` jika portnya berbeda dari 22. Isi secret `VPS_SSH_PRIVATE_KEY` dengan private key dan `VPS_KNOWN_HOSTS` dengan entri host key VPS yang sudah diverifikasi. Untuk port nonstandar, gunakan bentuk `[host]:port` di entri tersebut. [Verifikasi host key di OpenSSH](https://man.openbsd.org/ssh_config#StrictHostKeyChecking)
2. Salin ketiga script di bawah dan public key ke satu direktori di VPS.
   - [install-vps-auto-deploy.sh](../scripts/install-vps-auto-deploy.sh)
   - [deploy-vps.sh](../scripts/deploy-vps.sh)
   - [vps-release-control.sh](../scripts/vps-release-control.sh)
3. Dari direktori itu, jalankan installer. Gunakan nama file public key yang disalin ke VPS.

   ```bash
   sudo bash install-vps-auto-deploy.sh actions_ed25519.pub
   ```

4. Sebagai user `deploy`, cek instalasi. Pengecekan membaca status layanan aktif dan akses Git tanpa deploy.

   ```bash
   SSH_ORIGINAL_COMMAND=check /usr/local/bin/polaris-deploy --github-actions
   ```

Installer memasang entrypoint di luar checkout aplikasi dan memberi izin sudo hanya untuk kontrol layanan dan operasi release Polaris. Jalankan installer kembali saat script deploy atau release control diperbarui.

## Push pertama

Sertakan workflow dan script deploy di commit yang ditujukan untuk produksi. Jika masih bekerja di `master` dan ingin membuat `main` dari commit yang sedang aktif, jalankan perintah berikut setelah commit siap.

```bash
git push origin HEAD:main
```

Hasil deploy muncul di tab **Actions**. Jika pergantian versi gagal, script mencoba mengembalikan versi aplikasi dan worker sebelumnya. Migrasi database yang sudah diterapkan perlu ditangani terpisah.
