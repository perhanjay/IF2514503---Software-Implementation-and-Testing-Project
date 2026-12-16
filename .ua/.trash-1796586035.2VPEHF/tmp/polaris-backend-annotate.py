import json
from pathlib import Path

with open('.ua/intermediate/scan-result.json') as file:
    scan = json.load(file)
inventory = {item['path'] for item in scan['files']}
backend = {path for path in inventory if path.startswith('backend/')}
summaries = {}
symbols = {}
edges = []

def add_summaries(prefix, lines):
    for row in lines.strip().splitlines():
        name, summary = row.strip().split('|', 1)
        full_path = prefix + name
        assert full_path in backend, full_path
        summaries[full_path] = summary

add_summaries('backend/', """
Dockerfile|Membangun kontainer backend yang memuat aplikasi Node.js, Prisma, dan lingkungan Python untuk memproses audio.
package.json|Menentukan perintah menjalankan Express, pengujian Node.js, dan dependensi backend.
prisma/schema.prisma|Mendefinisikan struktur PostgreSQL untuk pengguna, akun OAuth, dompet dan riwayat token, sesi audio, track, pasangan mikrofon, diagnostik, serta perbaikan.
prisma/seed.js|Mengisi basis data dengan data awal untuk pengembangan melalui Prisma.
prisma/migrations/migration_lock.toml|Menyimpan PostgreSQL sebagai penyedia basis data yang digunakan oleh riwayat migrasi Prisma.
prisma/migrations/20261013094257_init_polaris_schema/migration.sql|Membuat tabel awal untuk akun, dompet, transaksi token, sesi, track, diagnostik, dan konfigurasi perbaikan.
prisma/migrations/20261013105428_add_token_orders/migration.sql|Menambahkan tabel pesanan isi ulang token beserta status pembayaran dan hubungannya dengan pengguna.
prisma/migrations/20261111104953_add_user_status_and_reason/migration.sql|Menambahkan status aktif atau ditangguhkan dan tempat menyimpan alasan penangguhan akun.
prisma/migrations/20261129103736_add_email_verification_and_oauth_foundation/migration.sql|Menambahkan tanggal verifikasi email, memungkinkan akun tanpa kata sandi lokal, dan membuat tabel penghubung akun OAuth.
prisma/migrations/20261130065546_add_track_preview_keys/migration.sql|Menambahkan kunci penyimpanan pratinjau audio mentah dan hasil perbaikan ke tabel track.
scripts/verify_redis_auth_live.mjs|Memverifikasi alur autentikasi yang memakai Redis pada lingkungan yang sedang berjalan.
src/app.js|Menyiapkan aplikasi Express, memasang rute API, dan menyediakan pemeriksaan kesehatan serta penanganan kesalahan terpusat.
src/server.js|Menjalankan server HTTP dan Socket.IO, memeriksa identitas koneksi, serta menjadwalkan pembersihan unggahan yang ditinggalkan.
""")
add_summaries('backend/src/config/', """
cors.js|Menyusun daftar origin yang diizinkan agar situs studio dapat mengakses API dan Socket.IO dari browser.
guest.js|Membuat dan mengenali alamat email internal untuk akun tamu.
jwt.js|Membaca kunci penandatanganan JWT yang dipakai saat membuat atau memeriksa token masuk.
midtrans.js|Mengonfigurasi klien Snap dan Core API Midtrans, serta daftar paket token yang dijual.
pricing.js|Mendefinisikan biaya token untuk tindakan berbayar seperti perbaikan audio dan pemisahan stem.
prisma.js|Menyediakan satu klien Prisma yang dipakai layanan untuk membaca dan menulis data PostgreSQL.
redis.js|Membuat koneksi Redis dan menyediakan pemeriksaan kesiapan koneksi untuk layanan backend.
s3.js|Menyiapkan akses ke bucket S3 yang kompatibel dengan MinIO untuk menyimpan berkas dan menandatangani tautan yang dapat diakses browser.
""")
add_summaries('backend/src/controllers/', """
adminTransactionController.js|Menyajikan riwayat transaksi token lintas pengguna kepada admin, termasuk pencarian, filter, dan paginasi.
adminUserController.js|Menangani daftar akun, perubahan peran dan status, penyesuaian token, serta pencabutan sesi pengguna oleh admin.
authController.js|Menerima permintaan pendaftaran, masuk, sesi tamu, verifikasi email, pemulihan kata sandi, dan autentikasi Google.
paymentController.js|Membuat pesanan isi ulang melalui Midtrans dan menyelaraskan status pembayaran dengan saldo token.
sessionController.js|Menerjemahkan permintaan Studio menjadi panggilan SessionService untuk unggahan, analisis, perbaikan, pemutaran A/B, unduhan, dan laporan.
walletController.js|Mengembalikan saldo dan riwayat token, serta menangani permintaan klaim token harian.
workbenchController.js|Mengubah permintaan pemisahan atau pemotongan audio menjadi pekerjaan WorkbenchService dan menyajikan hasilnya untuk diunduh.
""")
add_summaries('backend/src/middlewares/', """
auth.js|Memvalidasi JWT dan status akun, lalu menerapkan batas akses berdasarkan peran.
rateLimit.js|Membatasi frekuensi permintaan API dengan penyimpanan Redis dan cadangan dalam memori untuk kondisi tertentu.
turnstile.js|Memeriksa bukti Turnstile untuk tindakan autentikasi yang dipasangi verifikasi antispam.
upload.js|Menerima unggahan multipart ke disk sementara, menerapkan batas ukuran dan jumlah, serta membersihkan berkas sementara.
""")
add_summaries('backend/src/routes/', """
adminTransactionRoutes.js|Mengarahkan permintaan riwayat transaksi ke controller admin dan mewajibkan peran admin.
adminUserRoutes.js|Memasang rute admin untuk mencari, meninjau, dan mengelola akun pengguna.
authRoutes.js|Memasang rute autentikasi dan memadukan validasi bot serta batas permintaan sesuai jenis tindakan.
paymentRoutes.js|Memasang rute paket token, checkout, status pesanan, dan notifikasi pembayaran dari Midtrans.
sessionRoutes.js|Memetakan URL Studio ke tindakan sesi dan mengatur autentikasi, peran, serta penerimaan unggahan multipart.
walletRoutes.js|Memasang rute dompet untuk membaca saldo dan riwayat serta mengklaim token harian.
workbenchRoutes.js|Memasang rute pemisah stem, pemotong audio, ekspor, dan pemindahan hasil ke sesi Studio.
""")
add_summaries('backend/src/services/', """
emailDeliveryService.js|Menyusun dan mengirim email verifikasi serta pemulihan kata sandi melalui Resend. Mode penangkapan email tersedia untuk pengujian.
emailVerificationService.js|Menyimpan pendaftaran yang menunggu verifikasi dan mengatur penerbitan, penggantian, serta pemakaian token verifikasi.
googleOAuthService.js|Menyiapkan alur masuk dengan Google, memvalidasi hasilnya, dan menghubungkan profil Google dengan akun lokal.
loginRateLimiter.js|Menghitung kegagalan masuk dan membatasi percobaan ulang berdasarkan identitas yang digunakan dalam pemeriksaan.
passwordResetService.js|Membuat token pemulihan sekali pakai dan mengatur jeda pengiriman email pemulihan.
pdfReportBuilder.js|Menggambar laporan audit sesi dalam format PDF, mencakup skor kesehatan, diagnostik per track, dan rekomendasi.
pythonWorkerClient.js|Menghubungkan Node.js dengan worker pengolahan audio Python melalui daemon HTTP atau proses yang dijalankan per pekerjaan.
sessionService.js|Mengelola sesi Studio dari unggahan hingga unduhan. Layanan ini memanggil worker Python untuk klasifikasi, diagnostik, dan perbaikan, lalu menyimpan hasil untuk Studio.
tokenRevocationService.js|Mencatat kapan token pengguna dicabut agar token yang diterbitkan sebelumnya tidak bisa dipakai lagi.
turnstileService.js|Menyediakan konfigurasi publik Turnstile dan memvalidasi token melalui layanan Cloudflare.
verifiedUserService.js|Membuat akun terverifikasi, dompet, dan kredit awal dalam satu transaksi basis data.
walletService.js|Menjaga saldo dan buku transaksi token tetap sinkron saat saldo ditambah, dikurangi, atau diklaim.
workbenchService.js|Mengurus pemisahan stem dan pemotongan audio, mulai dari unggahan dan penjadwalan hingga ekspor atau pembuatan sesi Studio.
""")
add_summaries('backend/src/utils/', """
clientIp.js|Menormalkan alamat jaringan dan menentukan alamat klien yang dipakai untuk pembatasan permintaan dan Turnstile.
concurrency.js|Menjalankan beberapa operasi asinkron sekaligus dengan batas jumlah pekerjaan yang aktif.
s3AudioMeta.js|Membaca bagian awal berkas dari penyimpanan S3 untuk memeriksa format dan metadata audio.
socketEmitter.js|Meneruskan peristiwa backend ke ruang Socket.IO milik pengguna yang bersangkutan.
zipStream.js|Merakit arsip ZIP dari sumber audio yang dapat dialirkan dan meneruskannya ke respons unduhan.
""")
test_subjects = {
  '01_auth': 'pendaftaran, masuk, profil akun, dan sesi tamu',
  '02_wallet': 'saldo virtual, klaim harian, dan pembayaran Midtrans',
  '03_ingestion': 'unggahan multitrack dan pemeriksaan keselarasan audio',
  '04_integration_uc12_uc13': 'alur klasifikasi instrumen dan diagnostik DSP melalui API',
  '05_repair_uc14_uc15': 'perbaikan DSP otomatis dan pengaturan perbaikan per track',
  '06_audition_player_uc16': 'pengambilan sumber audio asli dan hasil perbaikan untuk pemutar A/B',
  '07_security_idor_paket1': 'pembatasan akses ke sumber daya milik akun lain',
  '08_input_validation_anti500_paket2': 'penolakan masukan yang tidak valid dengan status HTTP yang sesuai',
  '09_business_logic_lifecycle_paket3': 'prasyarat tindakan, transisi status, dan penanganan pengulangan permintaan',
  '10_admin_role_segregation': 'pemisahan peran admin dan hak baca sesi',
  '10_features_paket4': 'perilaku fitur tambahan dan respons API terkait',
  '11_admin_transactions_api': 'daftar transaksi token global untuk admin',
  '11_ui_reactivity_paket5': 'data dan respons API yang mendukung pembaruan status antarmuka',
  '12_admin_user_management': 'manajemen akun oleh admin dan pembatasan aksesnya',
  '13_audio_workbench': 'pemisahan stem, pemotongan audio, ekspor, dan pemindahan hasil ke sesi',
  '14_email_delivery_and_verification': 'pengiriman email dan verifikasi pendaftaran',
  '14_whitebox_security_services': 'cabang layanan pembatasan masuk, pemulihan, dan pencabutan token',
  '15_whitebox_auth_middleware': 'pemeriksaan JWT, peran, dan status akun',
  '16_whitebox_wallet_controller': 'validasi serta respons controller dompet',
  '17_whitebox_payment_controller': 'checkout, notifikasi pembayaran, dan pemeriksaan status pesanan',
  '18_whitebox_wallet_service': 'operasi saldo token dan penanganan kegagalannya',
  '19_whitebox_admin_transaction_controller': 'filter, paginasi, dan respons daftar transaksi admin',
  '20_whitebox_admin_user_controller': 'perubahan akun serta penyesuaian token oleh admin',
  '21_whitebox_session_controller': 'validasi input dan respons controller sesi',
  '22_whitebox_redis_auth_services': 'operasi Redis untuk pembatasan percobaan masuk, pemulihan, dan pencabutan token',
  '23_whitebox_auth_controller': 'cabang alur controller autentikasi dan akun',
  '24_whitebox_session_service_exports': 'sumber audio, laporan, dan unduhan hasil dari layanan sesi',
  '25_whitebox_session_service_mutations': 'perubahan judul, label track, pasangan track, dan status sesi',
  '26_whitebox_session_upload_direct': 'jalur unggahan sesi melalui server',
  '27_whitebox_session_service_lifecycle': 'siklus sesi, pekerjaan pengolahan, dan perbaikan',
  '28_wallet_transaction_integrity': 'rollback transaksi dan perubahan saldo saat permintaan berjalan bersamaan',
  '29_whitebox_pdf_report_builder': 'penyusunan dan tata letak laporan diagnostik PDF',
  '30_whitebox_workbench_validation': 'validasi unggahan audio dan parameter Workbench',
  '31_auth_transaction_integrity': 'keutuhan transaksi pendaftaran dan token awal di PostgreSQL',
  '32_google_oauth': 'verifikasi alur Google OAuth dan pertukaran kode masuk sekali pakai',
  '33_cloudflare_turnstile': 'konfigurasi Turnstile, pemeriksaan tindakan, dan respons saat layanan terganggu',
  '34_security_wave2_perimeter': 'CORS, autentikasi Socket.IO, header HTTP, dan penanganan kesalahan produksi',
  '35_perf_worker_daemon_and_zip_stream': 'pembatasan konkurensi, aliran ZIP, dan klien daemon Python',
  '36_whitebox_python_worker_client': 'peluncuran, komunikasi, dan kegagalan worker Python',
  '37_whitebox_session_staging': 'unggahan langsung ke penyimpanan sementara dan percobaan ulang',
  '38_whitebox_workbench_recovery': 'pemulihan catatan Workbench ketika status pekerjaan berubah atau hilang',
  '39_whitebox_session_job_recovery': 'pengambilan berkala dan pemulihan status pekerjaan Studio',
  '40_whitebox_session_io_edges': 'kasus batas unggahan sesi dan akses berkas masukan maupun keluaran',
  '41_whitebox_workbench_lifecycle_edges': 'kasus batas siklus pekerjaan Workbench, ekspor, dan akses hasil',
  '42_whitebox_storage_and_email_delivery': 'konfigurasi bucket penyimpanan serta pengiriman email',
  '43_whitebox_email_verification_redis': 'penyimpanan verifikasi email pada Redis',
  '44_whitebox_workbench_remaining': 'cabang lain layanan Workbench pada operasi audio dan penyimpanan',
  '45_whitebox_session_remaining': 'cabang lain layanan sesi, termasuk masukan arsip dan penanganan status',
  '46_whitebox_google_oauth_remaining': 'validasi dan penyimpanan akun di kasus batas Google OAuth',
  '47_whitebox_auth_controller_remaining': 'validasi, pemulihan, dan aturan bawaan pada controller autentikasi',
  '48_whitebox_rate_limit_remaining': 'penyimpanan dan pemulihan pembatas permintaan berbasis Redis dan memori',
  '50_whitebox_app_health': 'endpoint kesehatan Express dan status layanan pendukung',
  '51_whitebox_workbench_controller': 'nilai bawaan, validasi, dan ekspor dari controller Workbench',
  '52_whitebox_workbench_edge_branches': 'cabang kasus batas pada pemrosesan audio Workbench',
  '53_whitebox_session_edge_branches': 'cabang kasus batas saat membaca dan mengolah audio sesi',
  '54_whitebox_upload_edges': 'batas jumlah dan ukuran berkas pada middleware unggahan ke disk',
  '55_whitebox_midtrans_turnstile_configuration': 'perilaku Midtrans dan Turnstile ketika konfigurasinya belum lengkap',
  '57_whitebox_session_metadata_bounds': 'validasi metadata track dan finalisasi ulang setelah berkas diganti',
  '59_whitebox_server_startup': 'server saat dinyalakan dan pemeriksaan koneksi Socket.IO',
  '60_whitebox_password_reset_edges': 'kesiapan Redis dan jeda permintaan pada pemulihan kata sandi',
  '61_whitebox_server_test_mode': 'pencegahan startup HTTP saat kode berjalan di dalam pengujian',
  '62_whitebox_client_ip': 'normalisasi dan validasi alamat IPv4 serta IPv6',
  '63_whitebox_cors_configuration': 'normalisasi dan deduplikasi origin yang diizinkan',
  '64_whitebox_redis_configuration': 'konfigurasi koneksi Redis dan pembukaan koneksi sesuai kebutuhan',
  '65_whitebox_zip_stream': 'pengarsipan sumber biner, penanganan sumber kosong, dan aliran ZIP',
  '66_whitebox_auth_routes_boundaries': 'pembatasan akses ke kotak keluar email untuk pengujian',
  '67_whitebox_email_runtime_modes': 'pemilihan mode pengiriman email dan verifikasi saat pengujian',
  '68_whitebox_login_rate_limiter_runtime': 'isolasi pencatat percobaan masuk pada lingkungan pengujian',
  '70_whitebox_token_revocation_runtime': 'isolasi pencabutan token pada lingkungan pengujian',
  '71_whitebox_concurrency_defaults': 'nilai bawaan dan perilaku kasus kosong untuk eksekusi paralel',
  '72_whitebox_guest_email_boundaries': 'normalisasi dan pengenalan email yang dikhususkan bagi tamu',
  '73_whitebox_socket_emitter': 'pengiriman peristiwa ke ruang pengguna dan penanganan gangguan Socket.IO',
  '74_whitebox_server_storage_ready': 'penjadwalan pembersihan unggahan setelah penyimpanan siap',
  '75_whitebox_workbench_audio_metadata': 'pemeriksaan metadata audio tahap unggahan dari respons parsial S3',
  '76_blackbox_auth_boundaries': 'status HTTP untuk input, sesi, dan kasus batas autentikasi dari sudut pandang klien',
  '77_blackbox_session_boundaries': 'kasus batas unggahan serta akses dan tindakan sesi melalui API',
  '78_blackbox_workbench_boundaries': 'kasus batas unggahan, pekerjaan, dan pemrosesan Workbench melalui API',
  '79_blackbox_billing_admin_boundaries': 'otorisasi dan validasi pada API penagihan serta administrasi',
}
for stem, subject in test_subjects.items():
    add_summaries('backend/tests/', f'{stem}.test.js|Menguji {subject}.')
add_summaries('backend/tests/', """
helpers/testDb.js|Menyediakan bantuan basis data untuk menyiapkan atau membersihkan keadaan pengujian backend.
""")

def add_symbols(path, lines):
    for row in lines.strip().splitlines():
        name, summary = row.strip().split('|', 1)
        symbols['backend/' + path + ':' + name] = summary

add_symbols('src/services/sessionService.js', """
SessionService|Mengelola status dan isi sesi Studio, serta menjembatani API, penyimpanan audio, basis data, dan pengolahan audio.
initSession|Membuat sesi dan daftar track di basis data, lalu menyiapkan URL unggahan sementara untuk browser.
completeUpload|Memeriksa seluruh audio yang diunggah dan memindahkan berkas yang valid ke lokasi penyimpanan sesi.
uploadDirect|Menerima berkas audio dan arsip melalui server, membaca metadata, serta menyimpannya sebagai track sesi.
verifySession|Memeriksa kesesuaian metadata antartrek sebelum sesi diteruskan ke pengolahan berikutnya.
getUserSessions|Mengambil daftar sesi beserta informasi ringkas untuk pengguna yang meminta.
getSessionDetails|Mengambil detail sesi dan track setelah memeriksa izin akses.
updateSessionTitle|Mengubah judul sesi milik pengguna.
deleteSession|Menghapus sesi dan membersihkan berkas yang terkait di penyimpanan.
cleanupAbandonedUploads|Menemukan sesi unggahan lama yang ditinggalkan dan membersihkan berkas sementaranya.
getSessionJobStatus|Mengembalikan perkembangan klasifikasi, analisis, atau perbaikan beserta status sesi terkini.
classifySession|Menjadwalkan klasifikasi instrumen dan deteksi pasangan mikrofon, lalu menyimpan hasil usulan ke basis data.
updateTrackLabel|Menyimpan label instrumen yang dikoreksi pengguna pada track tertentu.
createTrackPair|Membuat hubungan antardua track yang dipilih sebagai satu pasangan.
deleteTrackPair|Menghapus pasangan track yang sudah dibuat.
finalizeClassification|Menyelesaikan tahap peninjauan klasifikasi dan menyiapkan sesi untuk diagnostik.
diagnoseSession|Meminta worker mengukur kondisi sinyal dan menyimpan diagnostik serta skor kesehatan sesi.
getSessionDiagnostics|Mengembalikan hasil diagnostik dan skor kesehatan yang tersimpan.
repairSession|Memeriksa biaya dan pilihan perbaikan, menjalankan worker DSP, serta menyimpan hasil audio secara terpisah dari sumber.
generateRawPreviews|Membuat pratinjau audio asli agar playback tidak selalu mengambil berkas sumber penuh.
scheduleRawPreviewGeneration|Memulai pembuatan pratinjau audio di latar belakang.
getSessionAudioSources|Menandatangani tautan sumber audio untuk membandingkan versi asli dan versi perbaikan di browser.
downloadSessionRepairedZip|Mengemas stem hasil perbaikan dalam ZIP yang dapat dialirkan ke browser.
generateSessionReportPdf|Menggabungkan data sesi dan hasil diagnostik menjadi laporan PDF.
saveStudioJobState|Menyimpan status pekerjaan agar bisa diambil kembali melalui API.
emitAndSaveStudioProgress|Mencatat kemajuan pekerjaan dan mengirim pembaruan melalui Socket.IO.
enqueueStudioBackgroundJob|Mencatat pekerjaan aktif dalam proses backend dan menjalankannya di latar belakang.
validateSessionForAsyncJob|Memeriksa akses dan status sesi sebelum memulai pekerjaan yang berjalan di latar belakang.
""")
add_symbols('src/services/workbenchService.js', """
WorkbenchService|Menjalankan pekerjaan pemisahan stem, pemotongan, dan ekspor audio melalui worker Python.
enqueueSeparationTask|Menjadwalkan tugas pemisahan berat satu per satu dalam antrean proses backend.
initUpload|Memeriksa permintaan unggah dan menghasilkan tautan sementara untuk menyimpan berkas Workbench ke S3.
startSeparation|Memvalidasi audio, membuat catatan pekerjaan dan biaya token, lalu menjadwalkan pemisahan stem.
getJobStatus|Mengambil status pemisahan milik pengguna dan menambahkan tautan hasil saat pekerjaan selesai.
splitAudio|Memeriksa pilihan potongan dan meminta worker menghasilkan segmen audio tersebut.
downloadSplitZip|Mengemas semua hasil potongan ke satu arsip ZIP.
downloadJobZip|Mengemas stem hasil pemisahan ke satu arsip ZIP.
downloadJobStem|Menyiapkan satu stem hasil pemisahan untuk diunduh.
exportStorageObject|Menyiapkan berkas audio dari penyimpanan dan mengubah format jika diminta.
sendJobToSession|Menyalin stem terpilih ke penyimpanan sesi dan membuat data sesi Studio dari hasil pemisahan.
readJobRecord|Menggabungkan status pekerjaan dari proses aktif dan catatan Redis saat tersedia.
saveJobRecord|Menyimpan data pekerjaan ke Redis dengan waktu kedaluwarsa.
mergeJobUpdate|Menyatukan kemajuan atau perubahan pekerjaan dengan catatan yang sudah ada.
autoRefundWorkbenchTokens|Menerbitkan pengembalian token untuk pekerjaan yang gagal setelah memeriksa apakah pengembalian sudah tercatat.
validateStagedS3Audio|Memeriksa berkas Workbench yang sudah diunggah ke S3 sebelum diproses.
buildStreamingOrBufferedAudioZip|Menyusun arsip ZIP audio dalam bentuk aliran atau buffer sesuai pemanggilnya.
parseSplitRegions|Membaca dan memvalidasi batas awal serta akhir tiap potongan audio.
""")
add_symbols('src/services/pythonWorkerClient.js', """
WorkerExecutionError|Menyimpan keterangan dan status kesalahan dari pekerjaan Python agar backend dapat meneruskannya dengan tepat.
spawnPythonWorker|Menjalankan satu proses Python dengan pesan JSON lewat masukan standar dan mengumpulkan hasilnya.
ensureManagedDaemon|Menyiapkan dan memakai kembali daemon Python yang dikelola oleh proses backend.
callDaemonEndpoint|Mengirim mode kerja dan data JSON ke daemon Python, lalu membaca hasilnya.
runPythonWorker|Menjalankan tugas melalui daemon atau subprocess berdasarkan konfigurasi dan kondisi koneksi.
""")
add_symbols('src/services/walletService.js', """
WalletService|Menjaga saldo dan catatan transaksi token konsisten melalui transaksi Prisma.
getWalletDetails|Membaca saldo dan riwayat transaksi dompet pengguna.
_creditInTransaction|Menambah saldo dan menulis catatan terkait dalam transaksi basis data yang sama.
creditToken|Menambah saldo token dan menyimpan alasan serta referensi transaksi.
debitToken|Memeriksa saldo lalu mengurangi token dan mencatat transaksi secara atomik.
ensureSufficientBalance|Memastikan saldo mencukupi biaya tindakan sebelum pengolahan dimulai.
debitWithBalanceCheck|Menerapkan pemeriksaan saldo bersama pemotongan biaya tindakan.
claimDailyTokens|Memeriksa kelayakan klaim dan mencatat token harian pengguna.
""")
add_symbols('src/controllers/authController.js', """
AuthController|Menangani permintaan masuk, pendaftaran, sesi tamu, verifikasi, dan pemulihan akun.
register|Memeriksa data calon pengguna dan memulai pendaftaran yang menunggu verifikasi.
verifyEmail|Memakai token verifikasi untuk menyelesaikan pendaftaran dan mengaktifkan akun.
resendVerification|Mengganti token verifikasi dan mengirim kembali email sesuai batas pengiriman.
login|Memeriksa kredensial dan kondisi akun sebelum menerbitkan token masuk.
guestSession|Membuat sesi untuk pengguna yang mencoba studio sebagai tamu.
forgotPassword|Memulai permintaan email pemulihan kata sandi.
resetPassword|Menukar token pemulihan yang valid dengan pembaruan kata sandi.
googleInit|Memulai proses masuk melalui Google.
googleCallback|Menerima jawaban Google dan menyiapkan hasil autentikasi untuk frontend.
googleExchange|Menukar kode sementara dengan sesi aplikasi.
signAuthToken|Menerbitkan JWT yang membawa identitas dan peran akun.
""")
add_symbols('src/controllers/paymentController.js', """
PaymentController|Menjembatani pembelian token melalui Midtrans dan pencatatan saldo aplikasi.
checkout|Membuat pesanan token dan memulai checkout Midtrans.
handleWebhook|Memeriksa notifikasi Midtrans dan menerapkan perubahan status pembayaran yang sah.
getOrderStatus|Menampilkan status pesanan milik pengguna dan menyelaraskannya jika masih tertunda.
applyMidtransTransactionStatus|Menyelaraskan status pesanan dan memberi kredit token saat pembayaran berhasil.
""")
add_symbols('src/services/verifiedUserService.js', """
createVerifiedUserWithWelcomeGrant|Membuat akun, dompet, dan catatan token awal sebagai satu transaksi Prisma.
""")
add_symbols('src/utils/s3AudioMeta.js', """
readMetadataFromS3Command|Mengambil bagian awal objek S3 yang cukup untuk membaca metadata audio.
parseS3AudioMetadata|Menafsirkan metadata dan memeriksa apakah wadah audio termasuk format yang diterima.
""")
add_symbols('src/utils/zipStream.js', """
createStreamingZip|Menyusun aliran ZIP dan membaca sumber setiap entri saat diperlukan.
pipeZipStreamToResponse|Meneruskan arsip yang sedang dibuat ke respons HTTP unduhan.
""")
add_symbols('src/services/emailVerificationService.js', """
EmailVerificationService|Mengelola pendaftaran yang belum dikonfirmasi dan token verifikasi sekali pakai.
createPendingSignup|Menyimpan data pendaftaran yang menunggu konfirmasi alamat email.
rotateVerificationToken|Menerbitkan token pengganti setelah aturan jeda dipenuhi.
consumeVerificationToken|Memeriksa token yang diterima dan mengambil data pendaftaran untuk penyelesaian akun.
""")
add_symbols('src/services/googleOAuthService.js', """
GoogleOAuthService|Mengelola hubungan antara proses autentikasi Google dan akun lokal Polaris Audio.
createAuthorizationUrl|Membuat alamat untuk mengarahkan pengguna ke halaman persetujuan Google.
verifyCallbackAndExtractProfile|Memvalidasi respons Google dan mengambil profil yang telah dikonfirmasi.
resolveOrProvisionGoogleUser|Mencari atau membuat akun lokal lalu mengaitkannya dengan identitas Google.
consumeExchangeCode|Mengambil dan menghabiskan kode sementara satu kali setelah autentikasi berhasil.
""")
add_symbols('src/middlewares/auth.js', """
authenticate|Memeriksa token masuk dan status pengguna sebelum mengizinkan permintaan diteruskan.
requireAdmin|Memastikan permintaan memiliki peran admin.
requireAudioEngineer|Memastikan permintaan memiliki peran yang dapat mengoperasikan Studio.
""")
add_symbols('src/server.js', """
authenticateSocket|Memeriksa identitas koneksi Socket.IO sebelum mengizinkan langganan pembaruan.
""")
add_symbols('src/services/pdfReportBuilder.js', """
buildAuditReportPdf|Merakit halaman ringkasan, diagnostik track, dan rekomendasi menjadi laporan PDF.
""")
add_symbols('prisma/schema.prisma', """
User|Menyimpan profil, peran, status, dan waktu verifikasi akun.
AuthAccount|Menghubungkan akun pengguna dengan identitas dari penyedia OAuth.
Wallet|Menyimpan saldo token saat ini milik satu pengguna.
TokenTransaction|Mencatat setiap perpindahan saldo beserta jenis, keterangan, dan referensinya.
Session|Menyimpan proyek kerja Studio, status pemrosesan, dan skor kesehatan campuran.
Track|Menyimpan metadata stem dan kunci berkas asli, perbaikan, serta pratinjau di penyimpanan objek.
TrackPair|Mewakili hubungan dua track dalam sesi, misalnya dua rekaman mikrofon dari sumber yang sama.
DiagnosticResult|Menyimpan hasil pengukuran DSP dan temuan untuk satu track.
RepairConfig|Mencatat mode serta pengaturan perbaikan yang telah dipilih pada satu sesi.
TokenOrder|Menyimpan pesanan paket token dan status pembayarannya.
""")

def add_edges(lines):
    for row in lines.strip().splitlines():
        source, typ, target, description = row.strip().split('|', 3)
        assert source in inventory, source
        assert target in inventory, target
        edges.append(dict(source=source, target=target, type=typ, description=description))

add_edges("""
backend/Dockerfile|deploys|backend/src/server.js|Kontainer menjalankan server Node.js yang menerima permintaan API dan koneksi Socket.IO.
backend/Dockerfile|deploys|worker/src/worker.py|Kontainer menyertakan kode Python untuk tugas pengolahan audio.
backend/package.json|configures|backend/src/server.js|Skrip backend menentukan titik masuk server.
backend/prisma/schema.prisma|defines_schema|backend/src/services/sessionService.js|Model sesi, track, pasangan, diagnostik, dan konfigurasi menjadi penyimpanan hasil Studio.
backend/prisma/schema.prisma|defines_schema|backend/src/services/walletService.js|Model dompet dan transaksi menjaga riwayat perubahan saldo pengguna.
backend/prisma/schema.prisma|defines_schema|backend/src/controllers/paymentController.js|Pesanan Midtrans disimpan sebagai TokenOrder.
backend/prisma/schema.prisma|defines_schema|backend/src/services/googleOAuthService.js|Model AuthAccount menghubungkan identitas Google dan akun pengguna lokal.
backend/src/server.js|serves|backend/src/app.js|Server HTTP memakai aplikasi Express untuk menangani permintaan.
backend/src/server.js|calls|backend/src/services/sessionService.js|Server menjadwalkan pembersihan unggahan sesi yang ditinggalkan.
backend/src/routes/sessionRoutes.js|routes|backend/src/controllers/sessionController.js|Rute Studio meneruskan langkah sesi ke controller.
backend/src/routes/workbenchRoutes.js|routes|backend/src/controllers/workbenchController.js|Rute Workbench memilih operasi pemisahan, pemotongan, ekspor, atau pemindahan hasil.
backend/src/routes/authRoutes.js|routes|backend/src/controllers/authController.js|Rute autentikasi memilih tindakan masuk, pendaftaran, pemulihan, atau verifikasi.
backend/src/routes/paymentRoutes.js|routes|backend/src/controllers/paymentController.js|Rute pembayaran menangani pembelian token dan notifikasi dari penyedia pembayaran.
backend/src/routes/walletRoutes.js|routes|backend/src/controllers/walletController.js|Rute dompet memberikan akses ke saldo dan klaim token harian.
backend/src/routes/adminUserRoutes.js|routes|backend/src/controllers/adminUserController.js|Rute khusus admin menyediakan pengelolaan pengguna.
backend/src/routes/adminTransactionRoutes.js|routes|backend/src/controllers/adminTransactionController.js|Rute admin menyajikan riwayat transaksi antarpengguna.
backend/src/controllers/sessionController.js|calls|backend/src/services/sessionService.js|Controller meneruskan operasi sesi setelah mengambil dan memvalidasi parameter permintaan.
backend/src/controllers/workbenchController.js|calls|backend/src/services/workbenchService.js|Controller menyerahkan pengolahan Workbench ke layanan pekerjaan.
backend/src/services/sessionService.js|calls|backend/src/services/pythonWorkerClient.js|Permintaan klasifikasi, diagnostik, dan perbaikan diproses oleh Python.
backend/src/services/workbenchService.js|calls|backend/src/services/pythonWorkerClient.js|Pemisahan stem, pemotongan, dan perubahan format dikerjakan oleh Python.
backend/src/services/pythonWorkerClient.js|calls|worker/src/worker.py|Node.js menjalankan worker Python sebagai daemon atau subprocess dan bertukar pesan JSON.
backend/src/services/pythonWorkerClient.js|depends_on|worker/src/daemon.py|Daemon Python menyediakan HTTP lokal untuk menerima tugas.
backend/src/services/sessionService.js|writes_to|backend/src/config/redis.js|Status pekerjaan Studio disimpan di Redis agar dapat dibaca kembali.
backend/src/services/workbenchService.js|writes_to|backend/src/config/redis.js|Manifest dan kemajuan Workbench disimpan di Redis.
backend/src/services/sessionService.js|writes_to|backend/src/config/prisma.js|Prisma menyimpan metadata sesi, track, status, dan hasil diagnostik ke PostgreSQL.
backend/src/services/workbenchService.js|writes_to|backend/src/config/prisma.js|Prisma menyimpan sesi dan track yang dibuat dari hasil pemisahan.
backend/src/services/sessionService.js|writes_to|backend/src/config/s3.js|S3 menyimpan berkas asli, pratinjau, dan audio yang sudah diperbaiki.
backend/src/services/workbenchService.js|reads_from|backend/src/config/s3.js|Workbench membaca audio yang diunggah dan hasil pemrosesan dari penyimpanan objek.
backend/src/services/workbenchService.js|writes_to|backend/src/config/s3.js|Workbench menyiapkan lokasi penyimpanan dan menyalin stem yang akan dimasukkan ke sesi.
backend/src/services/sessionService.js|publishes|backend/src/utils/socketEmitter.js|Perkembangan pekerjaan dikirim ke ruang Socket.IO pengguna.
backend/src/services/sessionService.js|calls|backend/src/services/walletService.js|Perbaikan memakai saldo token dan memanfaatkan operasi debit atau pengembalian.
backend/src/services/workbenchService.js|calls|backend/src/services/walletService.js|Pemisahan stem memotong biaya token dan dapat mengembalikannya saat pekerjaan gagal.
backend/src/services/sessionService.js|calls|backend/src/services/pdfReportBuilder.js|Laporan sesi dibuat dari ringkasan diagnostik yang tersimpan.
backend/src/services/sessionService.js|calls|backend/src/utils/s3AudioMeta.js|Metadata diperiksa dari berkas S3 sebelum unggahan langsung diselesaikan.
backend/src/services/workbenchService.js|calls|backend/src/utils/s3AudioMeta.js|Workbench memeriksa metadata unggahan sebelum jadwal pengolahan dimulai.
backend/src/controllers/authController.js|calls|backend/src/services/emailVerificationService.js|Pendaftaran membuat catatan tertunda hingga alamat email dikonfirmasi.
backend/src/controllers/authController.js|calls|backend/src/services/googleOAuthService.js|Masuk melalui Google memakai proses otorisasi dan pengaitan akun.
backend/src/controllers/authController.js|calls|backend/src/services/verifiedUserService.js|Pendaftaran yang dikonfirmasi membuat pengguna beserta dompet dan token awal.
backend/src/services/verifiedUserService.js|writes_to|backend/src/config/prisma.js|Prisma membuat pengguna, dompet, dan kredit awal dalam satu transaksi.
backend/src/services/walletService.js|writes_to|backend/src/config/prisma.js|Prisma memperbarui saldo dan riwayat token dalam transaksi basis data.
""")
for test_path in sorted(path for path in backend if path.endswith('.test.js')):
    for source in scan['importMap'].get(test_path, []):
        if source.startswith('backend/src/'):
            edges.append({'source': source, 'target': test_path, 'type': 'tested_by'})

assert set(summaries) == backend, sorted(backend - set(summaries))
temp = Path('.ua/tmp/polaris-backend-notes.next.json')
temp.write_text(json.dumps(dict(summaries=summaries, symbols=symbols, edges=edges), ensure_ascii=False, indent=2) + '\n')
temp.replace('.ua/tmp/polaris-backend-notes.json')
print(f'{len(summaries)} berkas, {len(symbols)} simbol, {len(edges)} relasi')
