const fs = require('node:fs');
const path = require('node:path');
const { parse, compileScript } = require('../../frontend/node_modules/@vue/compiler-sfc');
const inventory = require('../intermediate/scan-result.json');
const summaries = {};
const symbols = {};
const edges = [];
const paths = new Set(inventory.files.map(file => file.path));
function rows(name) {
  return fs.readFileSync(`.ua/tmp/polaris-frontend-${name}.txt`, 'utf8').trim().split('\n').map(line => line.split('|').map(value => value.trim()));
}
for (const [file, summary] of rows('summaries')) summaries[`frontend/${file}`] = summary;
summaries['frontend/src/components/audio/SessionTransportBar.vue'] = 'Menampilkan ringkasan metadata sesi seperti sample rate, kedalaman bit, serta jumlah track mono dan stereo.';
for (const [file, subject] of rows('tests')) summaries[`frontend/tests/${file}.test.mjs`] = `Menguji ${subject}.`;
for (const [key, summary] of rows('symbols')) symbols[`frontend/${key}`] = summary;
function add(source, target, type, description) {
  if (!paths.has(source) || !paths.has(target)) throw new Error(`Hubungan mengacu pada berkas di luar inventaris: ${source} → ${target}`);
  if (!edges.some(edge => edge.source === source && edge.target === target && edge.type === type)) {
    edges.push({source, target, type, ...(description ? {description} : {})});
  }
}
const semantic = [
  ['views/DashboardView.vue','backend/src/routes/sessionRoutes.js','calls','Studio memanggil API sesi untuk verifikasi, klasifikasi, diagnosis, perbaikan, dan unduhan.'],
  ['views/DashboardView.vue','backend/src/services/sessionService.js','subscribes','Studio menerima progres, keberhasilan, atau kegagalan pekerjaan melalui peristiwa Socket.IO.'],
  ['views/UploadSessionModal.vue','backend/src/routes/sessionRoutes.js','calls','Dialog membuat sesi unggah, meminta tautan, dan mengonfirmasi unggahan lewat API sesi.'],
  ['components/audio/MultitrackAuditionPanel.vue','backend/src/routes/sessionRoutes.js','calls','Panel mengambil URL audio bertanda tangan untuk versi asli dan versi hasil perbaikan.'],
  ['composables/useStemAudioPlayer.js','backend/src/routes/sessionRoutes.js','calls','Pemutar satu stem mengambil tautan sumber audio dari API sesi.'],
  ['stores/workbench.js','backend/src/routes/workbenchRoutes.js','calls','Store menjalankan pemisahan stem atau pemotongan audio dan mengambil hasilnya dari API Workbench.'],
  ['stores/auth.js','backend/src/routes/authRoutes.js','calls','Store memakai API profil akun untuk menyegarkan identitas dan saldo pengguna.'],
  ['composables/useAuthProviders.js','backend/src/routes/authRoutes.js','calls','Formulir memperoleh konfigurasi publik penyedia login dan Turnstile dari API autentikasi.'],
  ['views/LoginView.vue','backend/src/routes/authRoutes.js','calls','Halaman mengirim kredensial login dan token pemeriksaan saat fitur Turnstile aktif.'],
  ['views/RegisterView.vue','backend/src/routes/authRoutes.js','calls','Halaman mengirim pendaftaran atau meminta ulang email verifikasi.'],
  ['views/VerifyEmailView.vue','backend/src/routes/authRoutes.js','calls','Halaman menukarkan token verifikasi email dengan sesi pengguna.'],
  ['views/GoogleCallbackView.vue','backend/src/routes/authRoutes.js','calls','Halaman menukarkan kode Google melalui API autentikasi.'],
  ['components/auth/ForgotPasswordModal.vue','backend/src/routes/authRoutes.js','calls','Dialog meminta tautan reset dan mengirim kata sandi baru melalui API.'],
  ['views/BillingView.vue','backend/src/routes/walletRoutes.js','calls','Halaman mengambil rincian dompet dan menjalankan klaim token harian.'],
  ['views/BillingView.vue','backend/src/routes/paymentRoutes.js','calls','Halaman membaca daftar paket, memulai checkout, dan memeriksa status pembayaran.'],
  ['views/AdminUsersView.vue','backend/src/routes/adminUserRoutes.js','calls','Halaman mengambil daftar akun untuk pengelolaan pengguna.'],
  ['views/AdminTransactionsView.vue','backend/src/routes/adminTransactionRoutes.js','calls','Halaman mengambil daftar transaksi sesuai filter admin.'],
  ['composables/useUserSupportActions.js','backend/src/routes/adminUserRoutes.js','calls','Fungsi ini mengirim perubahan status, token, atau sesi pengguna ke API admin.'],
];
for (const [source,target,type,description] of semantic) add(`frontend/src/${source}`,target,type,description);
add('frontend/Dockerfile','frontend/src/main.js','deploys','Membangun aplikasi Vue lalu memuat hasil build ke image produksi Nginx.');
add('frontend/Dockerfile','frontend/nginx.conf','deploys','Menyalin konfigurasi Nginx ke container produksi.');
add('frontend/nginx.conf','backend/src/app.js','routes','Meneruskan permintaan API ke backend Express.');
add('frontend/nginx.conf','backend/src/server.js','routes','Meneruskan koneksi Socket.IO ke server backend.');
add('frontend/vite.config.js','frontend/src/main.js','configures','Mengatur kompilasi Vue, alias impor, dan proxy API untuk aplikasi frontend.');
add('frontend/index.html','frontend/src/main.js','depends_on','Halaman HTML memuat titik masuk Vue sebagai modul.');
const vueImports = {};
for (const source of paths) {
  if (!source.startsWith('frontend/src/') || !source.endsWith('.vue')) continue;
  const { descriptor, errors } = parse(fs.readFileSync(source, 'utf8'), {filename: source});
  if (errors.length) throw new Error(`Komponen Vue tidak dapat diproses: ${source}`);
  if (!descriptor.script && !descriptor.scriptSetup) continue;
  const script = compileScript(descriptor, {id: source});
  vueImports[source] = [];
  for (const specifier of new Set(Object.values(script.imports).map(entry=>entry.source))) {
    const relative = specifier.startsWith('.');
    if (!relative && !specifier.startsWith('@/')) continue;
    const base = relative
      ? path.posix.normalize(path.posix.join(path.posix.dirname(source), specifier))
      : `frontend/src/${specifier.slice(2)}`;
    const target = [base, `${base}.js`, `${base}.vue`, `${base}/index.js`].find(candidate=>paths.has(candidate));
    if (!target) continue;
    vueImports[source].push(target);
    if (target.endsWith('.vue') || target.includes('/stores/') || target.includes('/composables/')) {
      add(source, target, 'depends_on');
    }
  }
}
for (const [test, imported] of Object.entries(inventory.importMap)) {
  if (!test.startsWith('frontend/tests/')) continue;
  for (const source of imported) {
    if (source.startsWith('frontend/src/')) add(source, test, 'tested_by');
  }
}
const missing = [...paths].filter(p=>p.startsWith('frontend/') && !(p in summaries));
const extra = Object.keys(summaries).filter(p=>!paths.has(p));
if (missing.length || extra.length) throw new Error(JSON.stringify({missing,extra}));
fs.writeFileSync('.ua/tmp/polaris-frontend-notes.json', JSON.stringify({summaries,symbols,edges,vueImports},null,2)+'\n');
console.log(JSON.stringify({summaries:Object.keys(summaries).length,symbols:Object.keys(symbols).length,edges:edges.length,vueImports:Object.values(vueImports).flat().length}));
