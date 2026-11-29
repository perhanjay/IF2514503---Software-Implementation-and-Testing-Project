<script setup>
import LegalDocumentLayout from '../components/LegalDocumentLayout.vue'

const sections = [
  {
    heading: '1. Informasi yang Kami Kumpulkan',
    paragraphs: [
      'Polaris Audio hanya mengumpulkan data yang dibutuhkan untuk mengoperasikan autentikasi pengguna, pemrosesan sesi audio, dan sistem kuota token:'
    ],
    bullets: [
      'Data Akun: Nama, alamat email, kata sandi terenkripsi (hash), serta identitas dasar Google OAuth (nama, email, dan ID akun Google lewat scope openid, email, dan profile) apabila Anda memilih masuk dengan Google.',
      'Berkas Audio & Metadata Sesi: Stem audio atau arsip ZIP yang Anda unggah beserta metadata teknisnya (durasi, jumlah kanal, laju sampel, hasil diagnostik DSP/AI, serta berkas hasil pemrosesan).',
      'Data Transaksi Token: Riwayat pesanan top-up, status pembayaran, dan mutasi saldo token. Detail instrumen pembayaran diproses oleh Midtrans dan tidak disimpan di server Polaris Audio.',
      'Data Teknis & Keamanan: Alamat IP dan verifikasi anti-bot (Cloudflare Turnstile serta pembatasan laju permintaan) untuk melindungi layanan dari penyalahgunaan.'
    ]
  },
  {
    heading: '2. Cara Kami Menggunakan & Menyimpan Data',
    bullets: [
      'Menjalankan diagnostik DSP, klasifikasi instrumen, perbaikan audio, pemisahan stem, serta ekspor berkas hasil dan laporan audit PDF Anda.',
      'Berkas audio disimpan secara privat di object storage (Cloudflare R2 / S3) dan hanya diakses oleh pemilik sesi melalui presigned URL berbatas waktu.',
      'Mengirim email transaksional terkait verifikasi akun dan pengaturan ulang kata sandi.',
      'Polaris Audio tidak menjual data pribadi Anda maupun menggunakan audio Anda untuk tujuan iklan.'
    ]
  },
  {
    heading: '3. Layanan Pihak Ketiga',
    paragraphs: [
      'Untuk menjalankan fitur inti aplikasi, Polaris Audio berintegrasi dengan layanan infrastruktur berikut sesuai porsinya masing-masing:'
    ],
    bullets: [
      'Google OAuth 2.0 untuk autentikasi akun opsional.',
      'Cloudflare R2 & Cloudflare Turnstile untuk penyimpanan berkas privat dan perlindungan anti-bot.',
      'Resend untuk pengiriman email verifikasi dan pemulihan kata sandi.',
      'Midtrans untuk pemrosesan pembayaran paket token.'
    ]
  },
  {
    heading: '4. Penghapusan Data & Sesi',
    paragraphs: [
      'Anda dapat menghapus sesi multitrack beserta berkas audio terkait langsung melalui Studio Dashboard kapan saja. Sesi unggahan yang tidak diselesaikan juga dibersihkan secara berkala dari penyimpanan sementara.'
    ]
  },
  {
    heading: '5. Kontak',
    paragraphs: [
      'Jika Anda memiliki pertanyaan mengenai kebijakan privasi atau permintaan penghapusan akun pada domain polarisaudio.tech, silakan hubungi tim pengelola Polaris Audio melalui alamat email resmi yang tercantum pada layar persetujuan OAuth.'
    ]
  }
]
</script>

<template>
  <LegalDocumentLayout
    badge="Dokumen Privasi"
    title="Kebijakan Privasi Polaris Audio"
    subtitle="Penjelasan ringkas mengenai data akun, berkas audio, dan informasi transaksi yang diproses saat Anda menggunakan studio web Polaris Audio."
    updated-at="2026-11-30"
    cross-link-to="/terms"
    cross-link-label="Syarat & Ketentuan"
    :sections="sections"
  />
</template>
