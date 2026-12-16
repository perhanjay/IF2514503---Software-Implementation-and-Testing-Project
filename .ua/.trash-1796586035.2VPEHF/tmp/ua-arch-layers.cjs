const fs = require('node:fs');
const { fileNodes } = JSON.parse(fs.readFileSync('.ua/tmp/ua-arch-input.json','utf8'));
const {fileStats} = JSON.parse(fs.readFileSync('.ua/tmp/ua-arch-results.json','utf8'));

const definitions = [
  ['antarmuka', 'Antarmuka Web', 'Vue, Pinia, dan Web Audio mengatur halaman, keadaan aplikasi, unggahan, serta pemutaran dan perbandingan audio di browser.'],
  ['api', 'API dan Akses', 'Express dan Socket.IO menerima permintaan, memeriksa identitas serta hak akses, lalu meneruskan tindakan ke layanan.'],
  ['layanan', 'Layanan Aplikasi', 'Logika sesi dan Workbench mengatur urutan pemrosesan, sedangkan layanan akun, pembayaran, dan dompet menjaga data serta transaksi pengguna.'],
  ['pengolahan-audio', 'Pengolahan Audio Python', 'Worker Python mengklasifikasikan instrumen, mengukur kondisi sinyal, dan mengerjakan perbaikan, pemisahan, pemotongan, serta ekspor audio.'],
  ['penyimpanan', 'Basis Data dan Penyimpanan', 'Prisma dan migrasi SQL menetapkan skema PostgreSQL, sementara konfigurasi Redis dan S3 menghubungkan aplikasi ke status pekerjaan dan berkas audio.'],
  ['infrastruktur', 'Infrastruktur dan Konfigurasi', 'Docker, Nginx, dan konfigurasi proyek menyatukan proses build, layanan lokal, dan penerapan Polaris Audio.'],
  ['pengujian', 'Pengujian dan Data Uji', 'Skenario API, browser, dan Python memeriksa perilaku aplikasi, termasuk pemrosesan audio dengan contoh stem terkalibrasi.'],
  ['bukti-verifikasi', 'Bukti Verifikasi', 'Matriks, skrip, dan laporan verifikasi mencatat apa yang diperiksa dan hasil pengujian fitur Polaris Audio.'],
  ['dokumentasi', 'Dokumentasi dan Spesifikasi', 'Panduan, kebutuhan perangkat lunak, desain, diagram, dan OpenSpec menjelaskan fitur serta keputusan proyek.'],
];
const layers = new Map(definitions.map(([key,name,description])=>[key,{id:`layer:${key}`,name,description,nodeIds:[]}]));
const infraTypes = new Set(['service','pipeline','resource']);
const storageConfig = new Set(['backend/src/config/prisma.js','backend/src/config/redis.js','backend/src/config/s3.js']);
const projectDocs = new Set(['AGENTS.md','README.md','DESIGN.md','frontend/README.md']);
const kTestRoot = /^(?:tests\/|sample-stems\/|(?:backend|frontend|worker)\/tests\/|frontend\/scripts\/e2e\/)/;
const kTestConfig = /^(?:playwright\.config\.ts|worker\/(?:pytest\.ini|requirements-dev\.txt)|scripts\/generate_sample_stems\.py|backend\/scripts\/verify_redis_auth_live\.mjs)$/;
function findLayer({type,filePath:path}) {
  if (path.startsWith('docs/verification/')) return 'bukti-verifikasi';
  if (kTestRoot.test(path) || kTestConfig.test(path)) return 'pengujian';
  if (path.startsWith('backend/prisma/') || storageConfig.has(path)) return 'penyimpanan';
  if (infraTypes.has(type) || path === 'scripts/deploy-vps.sh' || path === 'frontend/nginx.conf') return 'infrastruktur';
  if (path.startsWith('worker/src/') || path === 'worker/requirements.txt') return 'pengolahan-audio';
  if (/^backend\/src\/(?:app\.js|server\.js|routes\/|controllers\/|middlewares\/|config\/cors\.js|config\/jwt\.js|utils\/(?:clientIp|socketEmitter)\.js)/.test(path)) return 'api';
  if (path.startsWith('backend/src/')) return 'layanan';
  if (/^(?:frontend\/src\/|frontend\/index\.html$|design\/(?!DESIGN\.md$))/.test(path)) return 'antarmuka';
  if (/^(?:docs\/|openspec\/|anti-slop\/)/.test(path) || projectDocs.has(path) || path === 'design/DESIGN.md') return 'dokumentasi';
  if (type === 'config' || path === 'frontend/vite.config.js') return 'infrastruktur';
  throw new Error(`Berkas belum ditempatkan: ${path} (${type})`);
}
for (const node of fileNodes) {
  layers.get(findLayer(node)).nodeIds.push(node.id);
}
const output = [...layers.values()];
const assigned = output.flatMap(layer=>layer.nodeIds);
if (output.some(layer=>!layer.nodeIds.length) || assigned.length !== fileStats.totalFileNodes || assigned.length !== new Set(assigned).size) throw new Error('Pembagian lapisan tidak konsisten');
fs.writeFileSync('.ua/intermediate/layers.json', JSON.stringify(output,null,2)+'\n');
console.log(output.map(({name,nodeIds})=>`${name}: ${nodeIds.length}`).join('\n'));
