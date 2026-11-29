<script setup>
import LegalDocumentLayout from '../components/LegalDocumentLayout.vue'

const sections = [
  {
    heading: '1. Ruang Lingkup Layanan',
    paragraphs: [
      'Polaris Audio adalah aplikasi web untuk persiapan multitrack mixing, audit diagnostik sinyal audio (DSP), perbaikan otomatis/kustom, pemisahan stem, dan pemotongan aset audio. Dengan mengakses atau menggunakan polarisaudio.tech, Anda menyetujui syarat berikut.'
    ]
  },
  {
    heading: '2. Akun Pengguna & Sesi Tamu',
    bullets: [
      'Pengguna bertanggung jawab menjaga kerahasiaan kredensial login serta aktivitas di dalam akunnya.',
      'Sesi Tamu Instan (Studio Instan) disediakan sebagai lingkungan uji coba terisolasi dengan kuota demo terbatas dan tidak mendukung klaim kuota harian maupun transaksi permanen.'
    ]
  },
  {
    heading: '3. Hak Kepemilikan Audio & Batas Teknis',
    bullets: [
      'Anda tetap memegang hak kepemilikan penuh atas seluruh berkas audio yang diunggah serta hasil pemrosesannya.',
      'Anda menjamin bahwa berkas yang diunggah tidak melanggar hak cipta pihak ketiga, hukum yang berlaku, atau disalahgunakan untuk mengganggu infrastruktur layanan.',
      'Unggahan sesi multitrack mengikuti batas teknis studio saat ini (maksimal 50 berkas, 250 MB per berkas, dan 500 MB per sesi).'
    ]
  },
  {
    heading: '4. Token & Pembayaran',
    bullets: [
      'Pemrosesan audio tertentu (perbaikan sesi, pemisahan stem AI, pemotongan aset, dan laporan audit PDF) memerlukan Token Polaris sesuai tarif yang ditampilkan sebelum eksekusi.',
      'Apabila terjadi kegagalan sistem saat pemrosesan berlangsung setelah pemotongan saldo, sistem akan mengembalikan token secara otomatis (auto-refund) ke saldo akun Anda.'
    ]
  },
  {
    heading: '5. Ketersediaan Layanan',
    paragraphs: [
      'Polaris Audio disediakan sebagaimana adanya (as-is) dalam tahap pengembangan dan rilis awal. Kami berhak memperbarui fitur, batas teknis, atau ketentuan layanan ini sewaktu-waktu untuk menjaga keandalan sistem.'
    ]
  }
]
</script>

<template>
  <LegalDocumentLayout
    badge="Ketentuan Layanan"
    title="Syarat & Ketentuan Polaris Audio"
    subtitle="Aturan penggunaan akun, hak kepemilikan berkas audio, batas teknis unggahan, dan pemakaian Token Polaris di platform polarisaudio.tech."
    updated-at="2026-11-30"
    cross-link-to="/privacy"
    cross-link-label="Kebijakan Privasi"
    :sections="sections"
  />
</template>
