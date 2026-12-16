from datetime import datetime, timezone
from pathlib import Path
import json

files = {}

def lesson(path, overview, sections):
    files[path] = {
        "overview": overview,
        "sections": [
            {"title": title, "lineRange": [start, end], "explanation": explanation,
             **({"tourOrder": step} if step else {})}
            for start, end, title, step, explanation in sections
        ],
    }

lesson("backend/prisma/schema.prisma",
       "Skema ini memberi tahu Prisma bagaimana data Polaris Audio disimpan di PostgreSQL. Ikuti hubungan dari akun ke sesi dan track untuk melihat tempat aplikasi mencatat status pengolahan, hasil diagnosis, dan berkas keluaran. Tabel dompet, transaksi, dan pesanan mencatat bagian penagihan.",
[
    (1, 49, "Koneksi dan Nilai Status", 1,
     "Bagian `datasource` memilih PostgreSQL dan membaca alamat koneksi dari lingkungan, sedangkan `generator` menghasilkan klien Prisma untuk JavaScript. Enum membatasi kolom seperti status sesi ke pilihan yang dikenal, misalnya `UPLOADING`, `PROCESSING`, dan `REPAIRED`."),
    (51, 84, "Akun dan Identitas Google", 1,
     "`User` menyimpan alamat email unik, peran, status, dan waktu verifikasi. `AuthAccount` mengaitkan pengguna dengan identitas dari penyedia seperti Google. Gabungan penyedia dan ID akun dijadikan unik agar identitas eksternal yang sama hanya tertaut sekali."),
    (86, 112, "Saldo dan Buku Transaksi", 1,
     "`Wallet` menyimpan saldo sekarang dan membatasi satu dompet per pengguna. `TokenTransaction` menyimpan perubahan saldo sebagai angka bertanda beserta jenisnya. Kolom `referenceId` dapat dipakai untuk menelusuri perubahan saldo ke sesi atau pesanan."),
    (114, 158, "Sesi dan Berkas Track", 1,
     "`Session` mengumpulkan track, pasangan, dan pilihan perbaikan di bawah satu judul dan status. `Track` menyimpan nama, label, durasi, dan kunci objek audio di penyimpanan. Kunci sumber, hasil perbaikan, dan pratinjau punya kolom masing-masing sehingga aplikasi dapat mengambil versi yang tepat."),
    (160, 209, "Pasangan dan Hasil Diagnosis", 1,
     "`TrackPair` menghubungkan dua track dalam satu sesi dan menyimpan apakah pilihannya sudah dikonfirmasi. `DiagnosticResult` mencatat hasil pengukuran per track, seperti true peak serta tanda offset DC dan clipping. `RepairConfig` menyimpan pilihan perbaikan dalam bentuk JSON dan mencatat apakah pengaturannya sudah diterapkan."),
    (211, 235, "Pesanan Isi Ulang", 1,
     "`TokenOrder` menyimpan paket, jumlah token, harga, dan rincian pembayaran per pesanan. Pesanan baru berstatus `PENDING`, lalu aplikasi dapat menandainya sebagai dibayar, kedaluwarsa, atau gagal. Hubungan ke `User` menunjukkan pemilik pesanan."),
])

lesson("backend/src/routes/sessionRoutes.js",
       "Router ini menghubungkan URL Studio ke fungsi penangan pada SessionController. Mulai dari rute unggah untuk melihat dua cara audio masuk. Rute berikutnya membawa sesi melalui klasifikasi, diagnosis, perbaikan, dan pengunduhan.",
[
    (1, 16, "Batas Unggah Lewat Server", 3,
     "Router membuat middleware untuk menerima beberapa file dari kolom multipart `files`. Jalur ini membatasi jumlah hingga 50 berkas, ukuran per berkas hingga 250 MB, dan total hingga 500 MB. Rute unggah melalui server memasang middleware tersebut sebelum memanggil controller."),
    (18, 28, "Mulai dan Selesaikan Unggah", 3,
     "`router.use(authenticate)` membuat permintaan melewati pemeriksaan identitas sebelum sampai ke rute. Untuk unggah langsung ke penyimpanan objek, browser memakai `upload-init` untuk meminta tautan lalu memanggil `complete-upload` setelah pengiriman selesai. Rute `upload-direct` menerima berkas melalui server, sedangkan `verify-integrity` memicu pemeriksaan sesi."),
    (30, 40, "Klasifikasi dan Diagnosis", None,
     "Rute `classify` dan `pairs/ai` terhubung ke fungsi controller yang sama. Rute berikutnya memberi pengguna cara mengubah label instrumen, mengelola pasangan, dan menyelesaikan klasifikasi. Untuk diagnosis, permintaan POST memulai pekerjaan dan permintaan GET membaca hasil yang tersedia."),
    (42, 55, "Perbaikan dan Hasil Sesi", None,
     "Dua rute POST membedakan perbaikan otomatis dan perbaikan dengan pilihan kustom. Rute GET menyediakan sumber pemutaran A/B, unduhan audio, dan laporan PDF melalui fungsi controller yang berbeda. Router diekspor agar aplikasi Express dapat memasangnya di awalan URL sesi."),
])

lesson("backend/src/services/sessionService.js",
       "SessionService mengelola alur Studio dari penyiapan unggahan sampai hasil perbaikan dan pemutaran. Di tahap pekerjaan audio, layanan ini mengatur kapan Python dipanggil, bagaimana backend menyimpan hasilnya, dan apa yang diterima browser saat pekerjaan berlangsung. Prisma menyimpan data jangka panjang dan Redis membantu menyediakan informasi pekerjaan terkini.",
[
    (45, 110, "Antrean dan Pembaruan Status", 4,
     "`enqueueStudioBackgroundJob` menyambung pekerjaan ke rantai Promise sehingga tugas berjalan bergiliran dalam satu proses Node.js. Pekerjaan aktif ditandai sampai selesai atau gagal. Pembaruan progres ditulis ke Redis saat tersedia dan dikirim ke ruang Socket.IO pengguna sebagai peristiwa progres, selesai, atau gagal."),
    (112, 160, "Pemeriksaan Sebelum Menjadwalkan", 4,
     "Sebelum mulai, layanan memuat sesi beserta track dan pasangan, lalu memeriksa kepemilikan dan kelayakan pemrosesan. Sesi tanpa track atau yang sudah kedaluwarsa ditolak. Status `PROCESSING` atau catatan pekerjaan aktif menghasilkan status HTTP 409 agar pekerjaan sesi yang sama tidak dimulai bersamaan."),
    (266, 377, "Membuat Tautan Unggah Track", None,
     "`initSession` memeriksa nama, format, jumlah, dan ukuran berkas yang dilaporkan browser. Sesi dan daftar track dibuat dalam satu transaksi Prisma dengan status unggahan yang masih berjalan. Backend membuat URL PUT sementara untuk tiap kunci unik di area unggahan sementara."),
    (428, 561, "Memeriksa dan Menyimpan Unggahan", None,
     "Layanan memeriksa objek di penyimpanan dan membaca metadata audio tiap track. Setelah semua hasil pemeriksaan dikumpulkan dan batas total ukuran diperiksa, berkas yang masih sementara disalin ke lokasi `raw` dan kuncinya dicatat. Sesi kemudian diberi status `READY` dan pembuatan pratinjau dijadwalkan."),
    (1040, 1086, "Membaca Status Pekerjaan", 4,
     "Endpoint status membaca kembali data sesi setelah memeriksa hak akses. Saat catatan Redis tersedia, catatan itu dikembalikan ke browser dan dapat dilengkapi dengan sesi dari basis data. Jika catatan tidak tersedia, status sesi dari Prisma masih memberi browser gambaran keadaan pemrosesan."),
    (1091, 1212, "Menyimpan Klasifikasi Instrumen", 4,
     "Layanan menandai sesi sedang diproses dan mengirim daftar track serta kunci sumber ke Python. Hasilnya mengisi label instrumen, tingkat keyakinan, dan usulan pasangan mikrofon. Sebelum memasukkan usulan baru, layanan menghapus pasangan lama yang belum dikonfirmasi agar pasangan yang sudah dikonfirmasi dapat tetap digunakan."),
    (1391, 1531, "Menyimpan Hasil Diagnosis", 4,
     "Pekerjaan diagnosis mengirim label, informasi stereo, dan pasangan track ke mode `--diagnose-stdin`. Tiap hasil di-`upsert` berdasarkan ID track, sehingga Prisma memperbarui hasil terdahulu atau membuat catatan baru. Skor kesehatan dan perkiraan biaya disimpan pada sesi sebelum pembaruan akhir dikirim ke browser."),
    (1586, 1693, "Prasyarat dan Biaya Perbaikan", 4,
     "Mode kustom memerlukan pengaturan yang diisi pengguna. Pada perbaikan pertama, sesi harus memiliki diagnosis dan saldo yang cukup sebelum debit token dijalankan. Perbaikan otomatis yang diulang pada sesi berstatus `REPAIRED` mengembalikan hasil sebelumnya, sedangkan kegagalan menyiapkan pekerjaan pertama memicu usaha pengembalian token."),
    (1695, 1828, "Menjalankan dan Menyimpan Perbaikan", 4,
     "Worker menerima pengaturan, kunci audio asli, dan diagnosis melalui mode `--repair-stdin`. Setelah berhasil, backend mencatat kunci audio hasil dan pratinjau serta menandai sesi `REPAIRED`. Jika terjadi kegagalan, layanan mencoba mengembalikan saldo yang terpotong dan memulihkan status sesi, lalu mengirim status `FAILED`."),
    (1875, 1940, "Sumber Audio Pembanding", None,
     "Setelah memeriksa pemilik sesi, layanan menandatangani tautan GET untuk versi asli, hasil perbaikan, dan pratinjau masing-masing. Jika pratinjau belum tersedia, respons memakai tautan audio penuh pada kolom pratinjau. Browser kemudian dapat mengambil audio dari penyimpanan objek."),
])

lesson("backend/src/services/pythonWorkerClient.js",
       "Klien ini menghubungkan layanan Node.js ke worker Python yang menjalankan pekerjaan audio. Satu pemanggilan membawa mode kerja, data JSON, dan batas waktu. Klien dapat memakai daemon HTTP yang menunggu permintaan atau memulai proses Python baru untuk satu pekerjaan.",
[
    (19, 41, "Cara Memilih Mode Worker", 4,
     "`shouldUseDaemon` mendahulukan mode yang dipilih melalui konfigurasi. Alamat worker yang sudah disediakan juga mengarahkan klien ke daemon. Dalam pengujian tanpa pilihan eksplisit, klien memilih proses Python yang dijalankan untuk setiap tugas."),
    (43, 78, "Penutupan dan Kategori Kesalahan", 4,
     "Kait penutupan menghentikan daemon lokal yang dikelola ketika proses Node.js berhenti. Untuk mode proses terpisah, klien membaca pesan terakhir dari keluaran kesalahan Python. Pesan yang dikenali sebagai masalah masukan diubah menjadi `WorkerExecutionError` agar panggilan dapat mempertahankan statusnya."),
    (80, 134, "Menjalankan Satu Proses Python", 4,
     "Mode proses terpisah meneruskan data JSON lewat masukan standar dan mengumpulkan dua aliran keluaran. Setelah proses selesai dengan sukses, klien mengubah keluaran menjadi objek JavaScript. Jika waktu habis, proses dihentikan dan janji hasil diselesaikan sebagai kegagalan."),
    (136, 231, "Menyiapkan Daemon yang Sama", 4,
     "Klien bisa memakai alamat daemon yang dikonfigurasi atau menyalakan daemon lokal. Untuk daemon lokal, satu janji startup dibagikan ke permintaan yang datang bersamaan. Proses baru dianggap siap setelah mengumumkan port yang bisa dihubungi, dan rujukan lokal dibersihkan ketika proses berhenti."),
    (233, 267, "Mengirim Tugas Lewat HTTP", 4,
     "Panggilan POST ke `/run` membawa mode dan data pekerjaan sebagai JSON. Timer membatalkan permintaan yang melampaui batas waktunya. Respons kelas 4xx dikemas sebagai kesalahan pekerjaan agar pemanggil dapat membedakannya dari gangguan sistem."),
    (269, 290, "Menangani Gangguan Daemon", 4,
     "`runPythonWorker` mencoba daemon sesuai konfigurasi dan segera meneruskan kesalahan pekerjaan yang sudah dikenali. Untuk kegagalan lain dari jalur daemon, klien mencoba menjalankan Python sebagai proses terpisah. Jika sambungan daemon lokal ditolak, rujukan proses lama dibersihkan agar panggilan berikutnya dapat menyiapkan proses baru."),
])

lesson("backend/src/services/workbenchService.js",
       "WorkbenchService menyiapkan pekerjaan pemisahan stem dan pemotongan audio yang berasal dari satu rekaman. Layanan ini menghubungkan berkas pengguna, biaya token, worker Python, dan hasil yang dapat didengar atau diunduh. Hasil pemisahan terpilih juga dapat dibuat menjadi sesi Studio.",
[
    (43, 74, "Menjadwalkan dan Mengembalikan Token", 8,
     "`enqueueSeparationTask` menyambung pekerjaan Demucs satu per satu dalam proses backend. Saat sebuah pekerjaan gagal, layanan mencari catatan pengembalian sebelumnya berdasarkan referensi pekerjaan. Jika catatan belum ada, layanan dompet diminta menambahkan kembali token."),
    (84, 122, "Menyimpan Kemajuan Pekerjaan", 8,
     "Redis menyimpan data pekerjaan dengan masa berlaku, sedangkan peta dalam memori menyimpan data pekerjaan yang masih aktif. Pembacaan menggabungkan dua sumber itu supaya pembaruan progres di Redis dapat dilengkapi metadata pekerjaan aktif. Setelah pembaruan digabungkan, hasilnya dicatat kembali."),
    (240, 305, "Memvalidasi Audio yang Diunggah", 8,
     "Layanan memastikan kunci berkas berada di area penyimpanan pengguna yang meminta. Ukuran objek, format, dan durasi diperiksa sebelum audio diproses. Jenis sumber yang terdeteksi dipakai kembali ketika memilih format hasil ekspor."),
    (307, 425, "Memilih Format dan ZIP", 8,
     "Pilihan format eksplisit seperti WAV atau MP3 diterjemahkan ke parameter ekspor, sedangkan mode `auto` mempertimbangkan format sumber. Penyusun ZIP dapat membaca berkas yang sudah sesuai dari penyimpanan atau memanggil worker untuk mengonversinya ke direktori sementara. Berkas sementara dibersihkan setelah dibaca atau jika pembuatan ekspor gagal."),
    (521, 571, "Memeriksa Batas Waktu Potongan", 8,
     "Setiap potongan perlu batas waktu awal dan akhir yang valid, serta durasi minimal 0,01 detik. Efek fade memiliki bawaan 15 milidetik dan batas hingga 100 milidetik. Pemeriksaan ini membuat worker menerima daftar potongan dengan bentuk dan rentang angka yang konsisten."),
    (574, 614, "Meminta Tautan Unggah", 8,
     "Nama, jenis, dan ukuran berkas diperiksa sebelum Workbench membuat kunci sementara. URL PUT yang dikembalikan memungkinkan browser mengirim audio langsung ke penyimpanan objek. Pekerjaan audio dimulai kemudian menggunakan kunci berkas tersebut."),
    (616, 778, "Menjalankan Pemisah Stem", 8,
     "Layanan memeriksa audio dan saldo, menyimpan catatan pekerjaan, lalu memotong token sebelum pemisahan diantrekan. Worker mengembalikan stem dan pratinjau, lalu Workbench melengkapi hasil dengan tautan saat pengguna membaca status. Jika pemisahan gagal, layanan mencoba mengembalikan token dan mencatat pesan kesalahan."),
    (780, 929, "Memotong Audio Menjadi Bagian", 8,
     "Pemotong dapat memakai berkas baru, unggahan sementara, atau satu stem dari pekerjaan yang sudah selesai. Setelah biaya dipotong, worker menerima daftar rentang dan lama fade. Layanan menyimpan daftar hasil dan menandatangani tautan agar tiap bagian bisa diputar atau diunduh."),
    (1045, 1159, "Meneruskan Stem ke Studio", 8,
     "Layanan memeriksa siapa pemilik pekerjaan, pilihan stem, dan selisih durasi antartrek sebelum menyalin audio. Stem terpilih disalin ke area sesi dan diberi label instrumen, termasuk kunci pratinjau bila penyalinannya berhasil. Prisma membuat sesi dan track baru dengan status sesi `READY`."),
])

lesson("backend/tests/05_repair_uc14_uc15.test.js",
       "Berkas ini menguji API perbaikan otomatis dan kustom dari penyiapan sesi hingga hasil audio. Tes memeriksa apakah status sesi, saldo, dan buku transaksi ikut berubah sesuai hasil pekerjaan. Kasus tambahan menunjukkan apa yang harus terjadi ketika hubungan ke worker Python putus.",
[
    (20, 66, "Sinyal Uji dan Status", 9,
     "`makeWavBuffer` membuat rekaman sinus PCM 16-bit dengan parameter yang dapat diulang. Opsi `invert` membalik tanda sampel sehingga dua rekaman dapat dipakai sebagai pasangan uji polaritas. Fungsi lainnya memeriksa status berulang kali hingga pekerjaan selesai, gagal, atau melampaui batas waktu."),
    (68, 105, "Menyiapkan Pengguna Uji", 9,
     "Pengujian menyiapkan dua pengguna dan token masuk untuk membedakan pemilik sesi dari pengguna lain. Data uji dibersihkan sebelum dan setelah rangkaian tes. Dengan begitu, hasil pengujian dapat dihubungkan ke akun yang dibuat untuk skenario ini."),
    (107, 179, "Memastikan Permintaan Ditolak", 9,
     "Kasus negatif mencoba memperbaiki sesi yang tidak ada, sesi milik pengguna lain, dan sesi pengguna dengan saldo nol. Pemeriksaan terakhir mengharapkan HTTP 402. Kasus tersebut memastikan API memeriksa keberadaan sesi, kepemilikan, dan saldo sebelum memulai pekerjaan audio."),
    (181, 217, "Menyiapkan Sesi Siap Diperbaiki", 9,
     "Tes mengunggah dua WAV sinus dengan polaritas berlawanan, lalu meminta klasifikasi dan diagnosis. Keduanya dijadwalkan sebagai pekerjaan dengan respons HTTP 202. Tes menunggu sampai diagnosis selesai dan memeriksa bahwa kedua track menghasilkan data."),
    (219, 268, "Memeriksa Perbaikan Otomatis", 9,
     "Permintaan otomatis pertama harus diterima dan percobaan kedua selagi proses berjalan menghasilkan HTTP 409. Setelah selesai, tes memeriksa status sesi, skor, nama berkas FLAC perbaikan, dan kunci pratinjau. Saldo dan catatan debit diperiksa bersama untuk memastikan biaya tercatat sebesar estimasi sesi."),
    (270, 299, "Memeriksa Pilihan Perbaikan", 9,
     "Tes memilih pengaturan perbaikan untuk salah satu track dan mengirimkannya melalui rute kustom. Setelah pekerjaan selesai, sesi harus berstatus `REPAIRED`. Konfigurasi harus tercatat dalam mode `CUSTOM` dan ditandai telah diterapkan."),
    (301, 407, "Meniru Putusnya Koneksi", 9,
     "Tes membuat sesi dengan audio asli dan data diagnosis, lalu mengarahkan klien ke daemon pengganti di localhost. Setelah daemon menerima permintaan perbaikan, tes memastikan pekerjaan sedang diproses dan hanya satu debit yang tercatat, kemudian menutup sambungannya. Ini memungkinkan tes mengamati jalur pemulihan yang nyata."),
    (409, 476, "Memastikan Percobaan Ulang Aman", 9,
     "Pada pemulihan yang berhasil, tes memeriksa bahwa berkas asli byte demi byte masih sama dan hasilnya adalah FLAC 24-bit. Pada kegagalan total, tes memeriksa pengembalian token, status sesi yang pulih, dan ketiadaan berkas hasil. Percobaan berikutnya harus berhasil, sehingga total biaya bersih tetap setara dengan satu perbaikan."),
])

target_list = json.loads(Path(".ua/tmp/lesson-files-1.json").read_text())
orders = {row["filePath"]: row["tourOrder"] for row in target_list}
assert files.keys() == orders.keys(), (files.keys(), orders.keys())
section_count = 0
for path, entry in files.items():
    last = 0
    total_lines = len(Path(path).read_text().splitlines())
    sections = entry["sections"]
    assert 2 <= len(sections) <= 10, path
    section_count += len(sections)
    for section in sections:
        start, end = section["lineRange"]
        assert last < start <= end <= total_lines, (path, section["lineRange"], total_lines)
        assert section.get("tourOrder", orders[path]) == orders[path], path
        assert 2 <= len(section["title"].split()) <= 6, path
        last = end
timestamp = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
payload = {"version": 1, "generatedAt": timestamp, "files": files}
temp = Path(".ua/intermediate/code-lessons.detailed.1.next.json")
temp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
temp.replace(".ua/intermediate/code-lessons.detailed.1.json")
print(f"{len(files)} berkas, {section_count} bagian, seluruh rentang terverifikasi")
