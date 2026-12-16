const fs = require('node:fs');
const path = require('node:path').posix;
const { files } = require('../intermediate/scan-result.json');
const summaries = {};
const edges = [];
const paths = new Set(files.map(file => file.path));
const observed = new Set();

function link(source, target, type = 'documents', description) {
  const key = JSON.stringify([source, target, type]);
  if (source === target || !paths.has(source) || !paths.has(target) || observed.has(key)) return;
  observed.add(key);
  edges.push({source, target, type, ...(description ? {description} : {})});
}

const direct = {
  'README.md': 'Memperkenalkan kegunaan Polaris Audio, susunan komponennya, alur diagnosis multitrack, dan cara menjalankan aplikasi serta pengujian lokal.',
  'AGENTS.md': 'Merangkum panduan kerja repositori, perintah pengembangan, pembagian tugas antar komponen, serta aturan DSP, penyimpanan, dan antarmuka.',
  'DESIGN.md': 'Menetapkan tampilan antarmuka Polaris Audio, termasuk warna, tipografi, bentuk komponen, dan pola interaksi untuk Studio dan Workbench.',
  'design/DESIGN.md': 'Mencatat referensi visual Epidemic Sound, mulai dari warna dan tipografi hingga tata letak dan pola komponen.',
  'design/theme.css': 'Memetakan warna, tipografi, jarak, dan aturan visual ke token tema Tailwind.',
  'design/variables.css': 'Mendefinisikan variabel CSS untuk warna, jenis huruf, ukuran teks, dan pengaturan visual lain.',
  'design/tokens.json': 'Menyimpan token desain dalam JSON agar nilai warna, tipografi, dan jarak dapat dibaca sebagai data.',
  'anti-slop/audit-001-2026-10-18.md': 'Mencatat audit tampilan frontend, temuan menurut prioritas, serta perbaikan komponen antarmuka yang dilakukan saat audit.',
  'anti-slop/audit-002-2026-10-18.md': 'Mendalami tampilan Workspace, menilai kejelasan kontrol dan hierarki visual, lalu merangkum perbaikan dan hasil verifikasi.',
  'docs/BLACKBOX_TESTING.md': 'Menyediakan matriks pengujian fitur berdasarkan tindakan pengguna dan hasil yang diharapkan pada akun, pembayaran, Studio, dan Workbench.',
  'docs/CONTRIBUTING.md': 'Menjelaskan cara menyiapkan lingkungan pengembangan, membuat perubahan, mengikuti gaya kode, dan menjalankan pengujian sebelum berkontribusi.',
  'docs/FEATURE_BACKLOG.md': 'Mencatat gagasan pengembangan lanjutan beserta konteks dan prioritas, termasuk pemecahan rekaman menjadi beberapa aset berdasarkan bagian sunyi.',
  'docs/UI_MIGRATION_BACKLOG.md': 'Mencatat kemajuan perpindahan antarmuka ke sistem desain baru, dengan rujukan ke tampilan dan komponen yang terlibat.',
  'docs/SDD_11241056_Polaris-Audio_IPPL_B.md': 'Menjelaskan rancangan teknis Polaris Audio, termasuk lingkungan sistem, basis data, aliran data, dan interaksi antarkomponen.',
  'docs/SRS_11241056_Polaris-Audio_IPPL_B.md': 'Menjabarkan kebutuhan perangkat lunak Polaris Audio, termasuk peran pengguna dan kegiatan yang perlu didukung oleh sistem.',
  'docs/ideas/polaris-audio-mix-assistant-refinement.md': 'Mengusulkan arah pengembangan asisten mixing berdasarkan kemampuan aplikasi saat ini dan masalah yang dihadapi pengguna.',
  'docs/knowledge/architecture.md': 'Merangkum batas antara antarmuka Vue, API Express, worker Python, basis data, antrean, dan penyimpanan objek berdasarkan kode yang telah ditinjau.',
  'docs/knowledge/audio-processing.md': 'Merangkum kemampuan diagnosis dan perbaikan audio yang diamati di kode serta pertanyaan yang masih perlu dikonfirmasi.',
  'docs/knowledge/documentation-inventory.md': 'Mendaftar sumber dokumentasi dan membahas bagaimana mencocokkan isinya ketika ada perbedaan.',
  'docs/knowledge/index.md': 'Menjadi daftar isi pengetahuan proyek dengan rujukan ke catatan arsitektur, alur pengguna, pemrosesan audio, dan inventaris dokumentasi.',
  'docs/knowledge/workflows.md': 'Merangkum alur pengguna yang telah diamati di kode dan bagian yang masih perlu diperiksa.',
  'docs/diagrams/dfd_workbench_level1.dot': 'Menggambarkan aliran data Workbench antara pengguna, pengolahan audio, dan penyimpanan aset.',
  'docs/diagrams/usecase_workbench.puml': 'Memetakan tindakan pengguna di Workbench, dari pemisahan stem dan pemecahan audio hingga pengiriman dan ekspor hasil.',
  'docs/diagrams/activity/activity_uc01.mmd': 'Menggambarkan langkah pendaftaran akun lewat email atau Google, termasuk titik keputusan dan tanggapan aplikasi.',
  'docs/verification/BLACK_BOX_TEST_CASES.md': 'Mendaftar kasus uji dari sudut pandang pengguna atau pemanggil API dan hasil yang diharapkan.',
  'docs/verification/BLACK_BOX_WHITE_BOX_TEST_REPORT.md': 'Merangkum pendekatan, pelaksanaan, dan temuan pengujian dari sisi perilaku aplikasi maupun jalur internal kode.',
  'docs/verification/CODE_COVERAGE_REPORT.md': 'Mencatat hasil cakupan kode untuk frontend, backend, dan worker serta bukti dari pelaksanaan uji.',
  'docs/verification/COVERAGE_MATRIX.md': 'Mengaitkan komponen dan fitur dengan jenis verifikasi, bukti yang tersedia, dan ukuran cakupan.',
  'docs/verification/DEFECT_REPORT.md': 'Mencatat temuan yang dikonfirmasi pada produk dan infrastruktur pengujian serta tindak lanjutnya.',
  'docs/verification/E2E_TEST_SCENARIOS.md': 'Mendaftar skenario uji menyeluruh yang mengikuti alur nyata di akun, Studio, Workbench, dan panel admin.',
  'docs/verification/FINAL_QUALITY_ASSESSMENT.md': 'Menilai kualitas berdasarkan bukti pengujian, mencatat batas cakupan, dan merangkum risiko yang masih perlu dipantau.',
  'docs/verification/PROGRESS.md': 'Mencatat kemajuan verifikasi, pekerjaan yang selesai, dan bukti yang tersedia pada saat laporan ditulis.',
  'docs/verification/REGRESSION_REPORT.md': 'Mendokumentasikan hasil uji regresi, cara mengulangnya, dan kebijakan pemilihan uji setelah perubahan.',
  'docs/verification/SMOKE_AND_E2E_TEST_POLARISAUDIO_TECH.csv': 'Menyimpan matriks uji cepat dan uji menyeluruh dalam format tabel yang dapat dibuka di aplikasi spreadsheet.',
  'docs/verification/SYSTEM_UNDERSTANDING.md': 'Memetakan titik masuk, modul, layanan eksternal, dan model data sebagai dasar menyusun uji sistem.',
  'docs/verification/TEST_EXECUTION_REPORT.md': 'Mencatat hasil pelaksanaan uji serta kondisi lingkungan yang memengaruhi jalannya rangkaian pengujian.',
  'docs/verification/TEST_STRATEGY.md': 'Menjelaskan tujuan, tingkat pengujian, cakupan, dan cara menyimpan bukti verifikasi Polaris Audio.',
  'docs/verification/VALIDATED_BEHAVIOR_INVENTORY.md': 'Merangkum perilaku yang didukung oleh bukti dan mencatat temuan produk yang terkonfirmasi saat verifikasi.',
  'docs/verification/WHITE_BOX_TEST_CASES.md': 'Mendaftar kasus uji yang diturunkan dari jalur dan percabangan di dalam kode aplikasi.',
  'docs/verification/evidence/frontend-audit.json': 'Menyimpan keluaran audit dependensi frontend dalam format JSON sebagai bukti verifikasi.',
  'docs/verification/evidence/worker-coverage.json': 'Menyimpan cakupan pengujian Python per berkas dan ringkasan keseluruhan dalam format JSON.',
  'openspec/config.yaml': 'Menetapkan konfigurasi dan konteks proyek yang dipakai oleh OpenSpec.',
  'openspec/changes/archive/.gitkeep': 'Berkas penanda agar direktori arsip perubahan OpenSpec tercatat di Git.',
  'openspec/specs/.gitkeep': 'Berkas penanda agar direktori spesifikasi utama OpenSpec tercatat di Git.'
};

const planSubjects = {
  'admin-user-management': 'pengelolaan akun pengguna dan layanan bantuan dari panel admin',
  'admin-role-separation-and-token-audit-trail': 'pemisahan peran admin dan jejak audit transaksi token',
  'admin-ui-v2': 'penerapan sistem desain baru pada tampilan admin',
  'asset-splitter': 'pemecahan satu rekaman menjadi beberapa aset yang dapat dipratinjau dan diekspor',
  'audio-workbench': 'ruang kerja pemisahan stem, pemotongan audio, dan ekspor hasil'
};

const specSubjects = {
  'account-verification-and-recovery': 'verifikasi akun lewat email dan pemulihan kata sandi',
  'api-perimeter-and-rate-limiting': 'pengaturan akses API dan pembatasan permintaan',
  'async-studio-processing': 'pemrosesan audio Studio yang berlangsung di latar belakang',
  'cloudflare-turnstile-auth': 'pemeriksaan Turnstile dalam alur masuk dan pendaftaran',
  'container-build-hygiene': 'aturan kebersihan build kontainer dan pengelolaan konfigurasi',
  'direct-r2-session-upload': 'unggahan audio Studio langsung ke penyimpanan objek melalui URL bertanda tangan',
  'direct-r2-workbench-upload': 'unggahan audio Workbench langsung ke penyimpanan objek melalui URL bertanda tangan',
  'email-delivery': 'pengiriman email transaksional melalui penyedia email',
  'google-oauth-auth': 'pendaftaran dan masuk melalui Google OAuth',
  'guest-session-isolation': 'pemisahan sesi dan data antarpengguna tamu',
  'lossless-audio-storage-and-preview': 'penyimpanan hasil audio tanpa kehilangan kualitas dan mekanisme pratinjau',
  'oauth-identity-foundation': 'model identitas akun untuk penyedia OAuth',
  'payment-and-ledger-security': 'pemeriksaan pembayaran dan integritas catatan transaksi token',
  'upload-dos-and-zip-protection': 'batas ukuran unggahan dan pemeriksaan arsip ZIP sebelum diproses'
};

const changeSubjects = {
  'cloudflare-turnstile-auth': specSubjects['cloudflare-turnstile-auth'],
  'google-oauth-auth': specSubjects['google-oauth-auth'],
  'resend-email-verification-oauth-prep': 'pengiriman email melalui Resend, verifikasi akun, dan persiapan identitas OAuth',
  'security-hardening-wave1': 'penguatan build kontainer dan transaksi token',
  'direct-r2-session-upload': specSubjects['direct-r2-session-upload'],
  'optimize-audio-pipeline-and-r2-ux': 'pengolahan Studio di latar belakang, unggahan langsung, serta penyimpanan dan pratinjau audio',
  'security-hardening-wave2': 'penguatan akses API, sesi tamu, serta batas unggahan dan arsip ZIP'
};

const specTargets = {
  'account-verification-and-recovery': ['backend/src/services/emailVerificationService.js','backend/src/services/passwordResetService.js'],
  'api-perimeter-and-rate-limiting': ['backend/src/app.js','backend/src/middlewares/rateLimit.js','backend/src/config/cors.js'],
  'async-studio-processing': ['backend/src/services/sessionService.js','backend/src/services/pythonWorkerClient.js','worker/src/worker.py'],
  'cloudflare-turnstile-auth': ['backend/src/middlewares/turnstile.js','frontend/src/components/auth/TurnstileWidget.vue'],
  'container-build-hygiene': ['backend/Dockerfile','frontend/Dockerfile','.dockerignore'],
  'direct-r2-session-upload': ['backend/src/routes/sessionRoutes.js','frontend/src/views/UploadSessionModal.vue','frontend/src/utils/presignedUpload.js'],
  'direct-r2-workbench-upload': ['backend/src/routes/workbenchRoutes.js','frontend/src/stores/workbench.js','frontend/src/utils/presignedUpload.js'],
  'email-delivery': ['backend/src/services/emailDeliveryService.js'],
  'google-oauth-auth': ['backend/src/services/googleOAuthService.js','frontend/src/views/GoogleCallbackView.vue','frontend/src/components/auth/GoogleOAuthButton.vue'],
  'guest-session-isolation': ['backend/src/config/guest.js','backend/src/middlewares/auth.js','frontend/src/utils/guest.js'],
  'lossless-audio-storage-and-preview': ['worker/src/dsp/repair_engine.py','worker/src/workbench/audio_exporter.py'],
  'oauth-identity-foundation': ['backend/prisma/schema.prisma','backend/src/services/googleOAuthService.js'],
  'payment-and-ledger-security': ['backend/src/controllers/paymentController.js','backend/src/services/walletService.js'],
  'upload-dos-and-zip-protection': ['backend/src/middlewares/upload.js','backend/src/services/sessionService.js']
};

const diagramBehaviors = {
  '01': ['pendaftaran akun dan verifikasi email','backend/src/routes/authRoutes.js','frontend/src/views/RegisterView.vue'],
  '02': ['masuk ke aplikasi','backend/src/routes/authRoutes.js','frontend/src/views/LoginView.vue'],
  '03': ['pengaturan ulang kata sandi','backend/src/services/passwordResetService.js','frontend/src/components/auth/ForgotPasswordModal.vue'],
  '04': ['perubahan profil pengguna','backend/src/controllers/authController.js'],
  '05': ['perubahan kata sandi','backend/src/controllers/authController.js'],
  '06': ['pemeriksaan saldo token','backend/src/controllers/walletController.js','frontend/src/components/billing/WalletBalanceCard.vue'],
  '07': ['pembelian paket token','backend/src/controllers/paymentController.js','frontend/src/components/billing/TokenPackageSelector.vue'],
  '08': ['pemeriksaan riwayat transaksi token','backend/src/services/walletService.js','frontend/src/components/billing/TokenLedgerCard.vue'],
  '09': ['pengambilan jatah token gratis','backend/src/controllers/walletController.js'],
  '10': ['unggahan audio untuk sesi mixing','backend/src/routes/sessionRoutes.js','frontend/src/views/UploadSessionModal.vue'],
  '11': ['verifikasi integritas dan sinkronisasi sesi','backend/src/services/sessionService.js','worker/src/worker.py'],
  '12': ['peninjauan klasifikasi trek serta koreksi label dan pasangan','backend/src/services/sessionService.js','frontend/src/components/TrackClassificationCard.vue'],
  '13': ['peninjauan skor kesehatan sesi dan ringkasan masalah audio','worker/src/dsp/health_score.py','frontend/src/components/HealthScoreGauge.vue'],
  '14': ['perbaikan sesi otomatis','backend/src/services/sessionService.js','worker/src/dsp/repair_engine.py'],
  '15': ['penyesuaian parameter perbaikan audio','frontend/src/components/workspace/CustomRepairModal.vue','worker/src/dsp/repair_engine.py'],
  '16': ['perbandingan dengar audio asli dan hasil perbaikan','frontend/src/components/audio/MultitrackAuditionPanel.vue','frontend/src/composables/useMultitrackPlayer.js'],
  '17': ['pengunduhan stem hasil perbaikan','backend/src/controllers/sessionController.js','backend/src/utils/zipStream.js'],
  '18': ['pengunduhan laporan diagnosis sesi','backend/src/services/pdfReportBuilder.js'],
  '24': ['pemisahan satu rekaman menjadi empat stem berbantuan AI','frontend/src/components/workbench/StemSeparatorTab.vue','worker/src/workbench/stem_separator.py'],
  '25': ['pengiriman stem ke Studio atau Asset Splitter','frontend/src/stores/workbench.js','backend/src/services/workbenchService.js'],
  '26': ['pemecahan audio menjadi beberapa aset melalui editor visual','frontend/src/components/workbench/AssetSplitterTab.vue','worker/src/workbench/silence_trimmer.py'],
  '27': ['ekspor dan unduhan hasil Workbench dalam beberapa format','backend/src/services/workbenchService.js','worker/src/workbench/audio_exporter.py'],
  '28': ['akses aplikasi melalui sesi tamu yang terisolasi','backend/src/config/guest.js','frontend/src/utils/guest.js']
};

const evidenceStories = {
  'e2e-01-registration-live': 'pendaftaran dan verifikasi akun',
  'e2e-02-live-session': 'persiapan sesi Studio sampai hasil diagnosis',
  'e2e-03-repair-audition-download': 'perbaikan, pembandingan dengar, dan unduhan audio',
  'e2e-04-workbench-live': 'pemrosesan di Workbench dan pengiriman hasil ke Studio',
  'e2e-04-workbench-preflight': 'pemeriksaan lingkungan sebelum menjalankan uji Workbench',
  'e2e-05-asset-splitter-live': 'pemotongan audio di Asset Splitter dan ekspor hasilnya',
  'e2e-06-admin-boundary-live': 'pemeriksaan batas akses panel admin',
  'e2e-06-admin-management-live': 'pengelolaan akun oleh admin',
  'backend-coverage-API-COV-008-summary': 'cakupan kode backend dari pelaksanaan uji API-COV-008',
  'backend-coverage-run-history-summary': 'riwayat pengukuran cakupan kode backend',
  'backend-session-worker-test-development': 'pengembangan uji komunikasi backend dengan worker pemrosesan sesi',
  'backend-workbench-test-development-notes': 'pengembangan uji penyimpanan dan komunikasi worker pada Workbench',
  'blackbox-payment-webhook-live-postgres': 'pengujian API pembayaran yang dijalankan dengan PostgreSQL'
};

const coverageAssets = {
  'base.css': 'Mengatur tampilan dasar halaman laporan cakupan frontend.',
  'block-navigation.js': 'Menangani pintasan navigasi di antara bagian kode yang ditandai pada laporan cakupan.',
  'lcov.info': 'Menyimpan data cakupan frontend dalam format LCOV agar dapat dibaca oleh alat pelaporan.',
  'prettify.css': 'Mengatur gaya tampilan kode yang ditampilkan dalam laporan cakupan frontend.',
  'prettify.js': 'Menyorot sintaks kode di halaman laporan cakupan frontend.',
  'readex-pro-license.txt': 'Memuat lisensi untuk huruf Readex Pro yang ikut disertakan dalam aset laporan.',
  'sorter.js': 'Menangani pengurutan kolom di halaman ringkasan laporan cakupan.',
  'theme.js': 'Mengatur tema tampilan halaman laporan cakupan frontend.'
};

for (const {path: file} of files) {
  const own = direct[file];
  if(own) summaries[file] = own;
  if (file.startsWith('docs/verification/evidence/frontend-coverage-html/')) {
    const root = 'docs/verification/evidence/frontend-coverage-html/';
    const reportPath = file.slice(root.length);
    const sub = reportPath.replace(/^lcov-report\//, '');
    const sourceRoot = reportPath.startsWith('lcov-report/') ? root + 'lcov-report/' : root;
    if (sub === 'index.html') {
      summaries[file] = 'Menyajikan ringkasan cakupan uji frontend dan tautan ke laporan tiap bagian kode.';
      link(root + '../../CODE_COVERAGE_REPORT.md', file, 'related');
    } else if (sub.endsWith('/index.html')) {
      summaries[file] = 'Menyajikan ringkasan cakupan uji frontend untuk folder ' + sub.slice(0, -'/index.html'.length) + '.';
      link(file, sourceRoot + 'index.html', 'related');
      for (const other of paths) if (path.dirname(other) === path.dirname(file) && other.endsWith('.html') && other !== file) link(file, other, 'related');
    } else if (sub.endsWith('.html')) {
      const sourcePath = 'frontend/' + sub.slice(0, -5);
      summaries[file] = 'Menampilkan rincian cakupan uji dan penanda per baris untuk ' + path.basename(sourcePath) + '.';
      link(file, sourcePath);
    } else {
      summaries[file] = coverageAssets[sub];
      link(file, sourceRoot + 'index.html', 'related');
    }
    continue;
  }
  if (file.startsWith('docs/verification/evidence/') && file.endsWith('.md')) {
    const name = path.basename(file, '.md').replace(/-\d{8}$/, '');
    const harness = name.match(/^e2e-harness-e2e-(\d+)-live$/);
    const subject = evidenceStories[name];
    if (harness) {
      summaries[file] = 'Mencatat pelaksanaan skenario uji menyeluruh E2E-' + harness[1] + ' dengan perangkat uji yang dapat digunakan ulang.';
      link(file, 'docs/verification/E2E_TEST_SCENARIOS.md', 'related');
    } else if (subject) {
      summaries[file] = 'Mencatat bukti atau catatan pelaksanaan untuk ' + subject + '.';
      link(file, 'docs/verification/TEST_EXECUTION_REPORT.md', 'related');
      if (name.startsWith('e2e-')) link(file, 'docs/verification/E2E_TEST_SCENARIOS.md', 'related');
    }
  }
  const diagram = file.match(/^docs\/diagrams\/(activity|sequence)\/\w+_uc(\d+)\.puml$/);
  if (diagram && diagramBehaviors[diagram[2]]) {
    const [behavior, ...targets] = diagramBehaviors[diagram[2]];
    summaries[file] = (diagram[1] === 'activity' ? 'Menggambarkan langkah pengguna dan keputusan sistem untuk ' : 'Menunjukkan urutan interaksi antarkomponen ketika terjadi ') + behavior + '.';
    for (const target of targets) link(file, target);
    if (diagram[1] === 'sequence') link(file, 'docs/diagrams/activity/activity_uc' + diagram[2] + '.puml', 'related');
  }
  const plan = file.match(/^docs\/superpowers\/(plans|specs)\/\d{4}-\d{2}-\d{2}-(.+?)\.(?:md)$/);
  if (plan) {
    const project = plan[2].replace(/-design$/, '');
    if (planSubjects[project]) {
      summaries[file] = (plan[1] === 'plans' ? 'Merinci langkah implementasi dan pengujian untuk ' : 'Menjelaskan tujuan, rancangan, dan batasan untuk ') + planSubjects[project] + '.';
      if (plan[1] === 'plans') link(file, file.replace('/plans/', '/specs/').replace(/\.md$/, '-design.md'), 'related');
    }
  }
  const spec = file.match(/^openspec\/(?:changes\/archive\/[^/]+\/)?specs\/([^/]+)\/spec\.md$/);
  if (spec && specSubjects[spec[1]]) {
    summaries[file] = (file.includes('/changes/archive/') ? 'Menyimpan persyaratan perubahan yang diarsipkan untuk ' : 'Menjabarkan persyaratan dan skenario yang diharapkan untuk ') + specSubjects[spec[1]] + '.';
    for (const target of specTargets[spec[1]] || []) link(file, target);
    if (file.includes('/changes/archive/')) link(file, 'openspec/specs/' + spec[1] + '/spec.md', 'related');
  }
  const change = file.match(/^openspec\/changes\/archive\/\d{4}-\d{2}-\d{2}-([^/]+)\/(proposal\.md|design\.md|tasks\.md|\.openspec\.yaml)$/);
  if (change && changeSubjects[change[1]]) {
    const descriptions = {
      'proposal.md': 'Mengarsipkan alasan dan cakupan usulan untuk ',
      'design.md': 'Mengarsipkan keputusan rancangan dan pilihan implementasi untuk ',
      'tasks.md': 'Mengarsipkan daftar pekerjaan dan verifikasi untuk ',
      '.openspec.yaml': 'Menyimpan metadata skema OpenSpec untuk perubahan terkait '
    };
    summaries[file] = descriptions[change[2]] + changeSubjects[change[1]] + '.';
    if (change[2] !== 'proposal.md') link(file, path.join(path.dirname(file), 'proposal.md'), 'related');
  }
  if (summaries[file] && file.endsWith('.md')) {
    const markdown = fs.readFileSync(file, 'utf8');
    for (const match of markdown.matchAll(/\[[^\]\r\n]+\]\(([^\s)#]+)(?:#[^)]*)?\)/g)) {
      const href = match[1];
      if (/^(?:[a-z]+:|\/)/i.test(href)) continue;
      let decoded;
      try { decoded = decodeURIComponent(href); } catch { continue; }
      const target = path.normalize(path.join(path.dirname(file), decoded.replace(/^<|>$/g, '')));
      link(file, target, /\.(?:js|mjs|ts|vue|py|prisma|sql|puml|dot|mmd|ya?ml)$/.test(target) ? 'documents' : 'related');
    }
  }
}

const manual = {
  'README.md': ['backend/src/app.js','frontend/src/main.js','worker/src/worker.py','docker-compose.yml'],
  'AGENTS.md': ['backend/src/app.js','frontend/src/style.css','worker/src/dsp/signal_metrics.py'],
  'DESIGN.md': ['frontend/src/style.css','design/theme.css','design/variables.css','design/tokens.json'],
  'docs/BLACKBOX_TESTING.md': ['frontend/playwright.config.js','playwright.config.ts','docs/verification/BLACK_BOX_TEST_CASES.md'],
  'docs/SDD_11241056_Polaris-Audio_IPPL_B.md': ['backend/prisma/schema.prisma','docs/diagrams/dfd_workbench_level1.dot','docker-compose.yml'],
  'docs/knowledge/architecture.md': ['backend/src/app.js','frontend/src/main.js','worker/src/worker.py','docker-compose.yml'],
  'docs/knowledge/audio-processing.md': ['worker/src/dsp/signal_metrics.py','worker/src/dsp/phase_analyzer.py','worker/src/dsp/repair_engine.py','worker/src/dsp/health_score.py'],
  'docs/knowledge/workflows.md': ['frontend/src/views/DashboardView.vue','frontend/src/views/AudioWorkbenchView.vue','frontend/src/views/UploadSessionModal.vue'],
  'docs/verification/CODE_COVERAGE_REPORT.md': ['docs/verification/evidence/frontend-coverage-html/index.html','docs/verification/evidence/frontend-coverage-html/lcov-report/index.html','docs/verification/evidence/worker-coverage.json'],
  'docs/verification/SYSTEM_UNDERSTANDING.md': ['backend/src/app.js','backend/prisma/schema.prisma','frontend/src/main.js','worker/src/worker.py'],
  'docs/diagrams/dfd_workbench_level1.dot': ['backend/src/services/workbenchService.js','frontend/src/stores/workbench.js','worker/src/workbench/stem_separator.py','worker/src/workbench/audio_exporter.py'],
  'docs/diagrams/usecase_workbench.puml': ['frontend/src/views/AudioWorkbenchView.vue','backend/src/routes/workbenchRoutes.js'],
  'docs/diagrams/activity/activity_uc01.mmd': ['frontend/src/views/RegisterView.vue','backend/src/routes/authRoutes.js']
};
for (const [source, targets] of Object.entries(manual)) for (const target of targets) link(source, target);
const result = {summaries, edges};
const output = '.ua/tmp/polaris-doc-notes.json';
fs.writeFileSync(output + '.tmp', JSON.stringify(result, null, 2) + '\n');
fs.renameSync(output + '.tmp', output);
const missing = files.map(f => f.path).filter(p => (/^(?:docs|openspec|design|anti-slop)\//.test(p) || /^(?:README|DESIGN|AGENTS)\.md$/.test(p)) && !summaries[p]);
console.log(JSON.stringify({summaries:Object.keys(summaries).length, edges:edges.length, missing}));
