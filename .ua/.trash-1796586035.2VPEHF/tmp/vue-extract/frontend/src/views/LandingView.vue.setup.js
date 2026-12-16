
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import axios from 'axios'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Zap,
  Mic,
  Activity,
  ShieldCheck,
  Play,
  Coins,
  UserPlus,
  ChevronLeft,
  ChevronRight,
  Layers,
  Scissors
} from 'lucide-vue-next'
import AppNavbar from '../components/AppNavbar.vue'
import { useAuthStore } from '../stores/auth'
import { useWorkbenchStore } from '../stores/workbench'

const router = useRouter()
const authStore = useAuthStore()
const workbenchStore = useWorkbenchStore()

const isLaunching = ref(false)

const faqs = ref([
  {
    q: 'Bagaimana Polaris Audio mendeteksi fasa terbalik dan comb filtering?',
    a: 'Engine kami menggunakan algoritma korelasi silang (cross-correlation) berbasis DSP deterministik yang mengukur koefisien korelasi stereo dari -1.0 hingga +1.0. Jika ditemukan pembatalan fasa atau polaritas 180° terbalik antar pasangan mikrofon (seperti Snare Top & Snare Bottom), sistem menyelaraskan waktu mikrofon hingga skala sub-sampel tanpa merusak transient.'
  },
  {
    q: 'Apakah proses perbaikan audio bersifat destruktif terhadap file asli?',
    a: 'Sama sekali tidak. Polaris Audio mengadopsi prinsip non-destructive processing secara mutlak. File master stem asli Anda tetap tersimpan utuh di storage S3, sementara hasil perbaikan disimpan sebagai file terpisah dengan prefiks FIXED_.'
  },
  {
    q: 'Apa itu standar True-Peak ITU-R BS.1770-4 yang diterapkan?',
    a: 'Standar ITU-R BS.1770-4 menggunakan oversampling minimal 4x untuk mengidentifikasi inter-sample clipping (ISP) yang tidak terdeteksi oleh peak meter konvensional. Kami memastikan headroom staging target stabil di -3.0 dBFS Peak untuk mencegah distorsi inter-sample pada konversi digital-ke-analog (DAC).'
  },
  {
    q: 'Apa perbedaan AI Stem Separator dan Asset Splitter di Audio Workbench?',
    a: 'AI Stem Separator memisahkan satu berkas lagu stereo mixdown menjadi empat stem terisolasi secara otomatis: Vocals, Drums, Bass, dan Other. Sementara Asset Splitter mendeteksi segmen aktif berdasar ambang hening pada satu berkas audio atau stem, lalu memotongnya menjadi banyak aset rapi lengkap dengan micro-fade anti-klik dan ekspor ZIP.'
  },
  {
    q: 'Bagaimana sistem token dan top-up kuota bekerja?',
    a: 'Setiap perbaikan stem multitrack maupun pemisahan AI membutuhkan konsumsi token sesuai kompleksitas pemrosesan. Anda dapat menambah token kapan saja melalui integrasi Midtrans otomatis dengan metode pembayaran QRIS, Virtual Account, maupun Kartu Kredit.'
  }
])

const activeFaq = ref(0) // Open first FAQ by default

const heroKeys = [
  {
    id: 'd',
    label: 'D',
    transformClass: '-rotate-12 translate-y-3 hover:-translate-y-0.5',
    baseStops: ['#ffffff', '#e4e8ef', '#cbd5e1'],
    topStops: ['#ffffff', '#f4f6fa'],
    stroke: '#ffffff',
    strokeOpacity: '0.95',
    textColor: '#111111'
  },
  {
    id: 's',
    label: 'S',
    transformClass: 'rotate-6 -translate-y-2 z-10 hover:-translate-y-4',
    baseStops: ['#ffea80', '#ffda40', '#eab308'],
    topStops: ['#fff099', '#ffda40'],
    stroke: '#ffffff',
    strokeOpacity: '0.75',
    textColor: '#111111'
  },
  {
    id: 'p',
    label: 'P',
    transformClass: '-rotate-6 translate-y-1 z-10 hover:-translate-y-1',
    baseStops: ['#7cd4ff', '#20afff', '#0284c7'],
    topStops: ['#94dcff', '#20afff'],
    stroke: '#ffffff',
    strokeOpacity: '0.75',
    textColor: '#111111'
  },
  {
    id: 'wave',
    isWaveform: true,
    transformClass: 'rotate-12 translate-y-3 hover:-translate-y-0.5',
    baseStops: ['#ffc2e2', '#ff82c2', '#ec4899'],
    topStops: ['#ffd4eb', '#ff82c2'],
    stroke: '#ffffff',
    strokeOpacity: '0.75',
    textColor: '#111111'
  }
]

const featureStamps = [
  { id: 'phase', label: 'Deteksi Fasa 180°', glassBg: 'rgba(255, 218, 64, 0.82)', icon: Zap },
  { id: 'mic', label: 'Mic Pairing AI', glassBg: 'rgba(90, 211, 99, 0.78)', icon: Mic },
  { id: 'separator', label: 'AI Stem Separator', glassBg: 'rgba(32, 175, 255, 0.78)', icon: Layers },
  { id: 'splitter', label: 'Asset Splitter', glassBg: 'rgba(255, 130, 194, 0.80)', icon: Scissors },
  { id: 'comb', label: 'Zero Comb Filtering', glassBg: 'rgba(255, 130, 194, 0.80)', icon: Activity },
  { id: 's3', label: 'Non-Destructive S3', glassBg: 'rgba(255, 218, 64, 0.82)', icon: ShieldCheck }
]

const activeModuleIndex = ref(0)

const diagnosticModules = [
  {
    id: 'phase',
    num: '01',
    layout: 'text-left',
    shortLabel: 'Deteksi Fasa',
    title: 'Deteksi Fasa & Comb Filtering',
    description:
      'Memindai korelasi stereo dari -1.0 hingga +1.0 serta menyelaraskan waktu mikrofon berpasangan dalam skala sub-milidetik untuk mencegah vokal dan bass terdengar tipis.',
    hex: '#20afff',
    glassBg: 'rgba(32, 175, 255, 0.74)',
    ctaLabel: 'Uji Modul di Studio',
    previewTag: 'Correlation +0.94',
    previewMetrics: [
      { label: 'Delta Delay', value: '+1.8 ms' },
      { label: 'Polarity', value: 'Aligned (0°)' }
    ],
    previewCaption: 'Snare Top & Bottom sinkron < 1 sample'
  },
  {
    id: 'fake-stereo',
    num: '02',
    layout: 'centered',
    shortLabel: 'Fake Stereo',
    title: 'Pembersihan Fake Stereo',
    description:
      'Mengidentifikasi manipulasi Haas effect artifisial dan mikrodifusi yang merusak kompatibilitas mono. Kembalikan ke format mono sejati tanpa degradasi frekuensi.',
    hex: '#ffda40',
    glassBg: 'rgba(255, 218, 64, 0.80)',
    ctaLabel: 'Uji Modul di Studio',
    previewTag: 'Haas Leak Detected',
    previewMetrics: [
      { label: 'L/R Drift', value: '14.2 ms' },
      { label: 'Mono Output', value: '100% Safe' },
      { label: 'Phase Cancel', value: '0.0%' }
    ],
    previewCaption: 'Collapsed ke True Mono tanpa comb cancellation'
  },
  {
    id: 'true-peak',
    num: '03',
    layout: 'visual-left',
    shortLabel: 'True-Peak Guard',
    title: 'True-Peak & DC Offset Guard',
    description:
      'Kalkulasi 4x oversampling untuk menangkal inter-sample peaks (ISP), memotong rumble subsonik di bawah 25Hz (Butterworth), dan menstabilkan headroom DAW.',
    hex: '#5ad363',
    glassBg: 'rgba(90, 211, 99, 0.74)',
    ctaLabel: 'Uji Modul di Studio',
    previewTag: '4x Oversampling',
    previewMetrics: [
      { label: 'Peak Target', value: '-3.0 dBFS' },
      { label: 'HPF Cutoff', value: '25 Hz' }
    ],
    previewCaption: 'DC Offset 0.00% • Siap untuk mixing'
  },
  {
    id: 'stem-separator',
    num: '04',
    layout: 'text-left',
    shortLabel: 'AI Stem Separator',
    title: 'AI Stem Separator (4-Stem)',
    description:
      'Ekstrak lagu stereo mixdown menjadi empat stem terisolasi: Vocals, Drums, Bass, dan Other. Dengarkan pratinjau tersinkronisasi per stem lalu kirim langsung ke Studio Workspace atau Asset Splitter.',
    hex: '#ff82c2',
    glassBg: 'rgba(255, 130, 194, 0.78)',
    workbenchTab: 'separator',
    ctaLabel: 'Buka Stem Separator',
    previewTag: '4-Stem AI',
    previewMetrics: [
      { label: 'Output Stem', value: 'Vocals · Drums · Bass · Other' },
      { label: 'Ekspor Audio', value: 'WAV / FLAC / ZIP' }
    ],
    previewCaption: 'Isolasi 4 stem dengan pratinjau Solo/Mute real-time'
  },
  {
    id: 'asset-splitter',
    num: '05',
    layout: 'visual-left',
    shortLabel: 'Asset Splitter',
    title: 'Asset Splitter Multi-Region',
    description:
      'Deteksi segmen aktif otomatis berdasarkan ambang hening, atur titik potong langsung di kanvas waveform interaktif, terapkan micro-fade anti-klik, dan ekspor serentak sebagai arsip ZIP.',
    hex: '#ff7849',
    glassBg: 'rgba(255, 120, 73, 0.78)',
    workbenchTab: 'splitter',
    ctaLabel: 'Buka Asset Splitter',
    previewTag: 'Auto-Slice + Fade',
    previewMetrics: [
      { label: 'Micro-Fade', value: '5–30 ms Anti-Klik' },
      { label: 'Ekspor Batch', value: 'ZIP Archive' }
    ],
    previewCaption: 'Deteksi segmen aktif otomatis & pemangkasan presisi'
  }
]

const currentModule = computed(() => diagnosticModules[activeModuleIndex.value])

function selectModule(index) {
  activeModuleIndex.value = index
}

function handleFolderTabKeyDown(e, index) {
  if (e.key === 'ArrowRight') {
    e.preventDefault()
    selectModule((index + 1) % diagnosticModules.length)
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault()
    selectModule((index - 1 + diagnosticModules.length) % diagnosticModules.length)
  }
}

const currentFaq = computed(() => faqs.value[activeFaq.value] || faqs.value[0])

function prevFaq() {
  activeFaq.value = (activeFaq.value - 1 + faqs.value.length) % faqs.value.length
}

function nextFaq() {
  activeFaq.value = (activeFaq.value + 1) % faqs.value.length
}

function selectFaq(index) {
  activeFaq.value = index
}

// Interactive 3D Cylindrical Carousel for Section 4
const posterCards = [
  { id: 'standar', tag: 'ITU-R BS.1770-4', title: '[ Standar Audio ]', footer: 'Polaris Audio' },
  { id: 'spektrum', tag: '48 kHz · 4x ISP', title: 'Audit Spektrum Deterministik', footer: 'Zero Coloration' },
  { id: 'precision', tag: '32-Bit FP', title: 'Proses 32-Bit FP', footer: '/03' },
  { id: 'ceiling', tag: '-3.0 dBFS', title: 'Terverifikasi Matematis', footer: 'DC Offset 0.00%' },
  { id: 'archive', tag: 'Non-Destructive', title: 'Arsip S3 Utuh', footer: 'FIXED_ Prefix' },
  { id: 'workbench', tag: 'Audio Workbench', title: 'Stem AI & Splitter', footer: '4-Stem · Multi-Region' }
]

const activePosterIndex = ref(0)
const isPosterDragging = ref(false)
const posterDragStartX = ref(0)
const posterDragDeltaX = ref(0)
const viewportWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1280)

function handleViewportResize() {
  viewportWidth.value = window.innerWidth
}

function prevPoster() {
  activePosterIndex.value = (activePosterIndex.value - 1 + posterCards.length) % posterCards.length
}

function nextPoster() {
  activePosterIndex.value = (activePosterIndex.value + 1) % posterCards.length
}

function selectPoster(index) {
  if (Math.abs(posterDragDeltaX.value) > 6) return
  activePosterIndex.value = index
}

function onPosterPointerDown(e) {
  isPosterDragging.value = true
  posterDragStartX.value = e.clientX
  posterDragDeltaX.value = 0
}

function onPosterPointerMove(e) {
  if (!isPosterDragging.value) return
  posterDragDeltaX.value = Math.max(-240, Math.min(240, e.clientX - posterDragStartX.value))
}

function onPosterPointerUp() {
  if (!isPosterDragging.value) return
  const delta = posterDragDeltaX.value
  isPosterDragging.value = false
  posterDragDeltaX.value = 0
  if (delta < -45) {
    nextPoster()
  } else if (delta > 45) {
    prevPoster()
  }
}

function getPosterCardStyle(idx) {
  const total = posterCards.length
  let offset = (idx - activePosterIndex.value + total) % total
  if (offset > total / 2) offset -= total

  const dragShift = isPosterDragging.value ? posterDragDeltaX.value / 240 : 0
  const continuous = offset + dragShift
  const angleDeg = continuous * 34
  const rad = (angleDeg * Math.PI) / 180

  const radiusX = viewportWidth.value < 640 ? 215 : viewportWidth.value < 1024 ? 335 : 435
  const tx = Math.sin(rad) * radiusX
  const tz = (Math.cos(rad) - 1) * 260
  const rotY = -angleDeg * 0.72
  const absPos = Math.abs(continuous)
  const scale = Math.max(0.72, 1 - absPos * 0.1)
  const zIndex = 50 - Math.round(absPos * 15)
  const opacity = Math.max(0.55, 1 - absPos * 0.18)
  const brightness = Math.max(0.72, 1 - absPos * 0.13)

  return {
    transform: `translate3d(${tx.toFixed(1)}px, 0, ${tz.toFixed(1)}px) rotateY(${rotY.toFixed(1)}deg) scale(${scale.toFixed(3)})`,
    zIndex,
    opacity,
    filter: `brightness(${brightness.toFixed(2)})`,
    transition: isPosterDragging.value
      ? 'none'
      : 'transform 460ms cubic-bezier(0.22, 1, 0.36, 1), opacity 320ms ease, filter 320ms ease'
  }
}

async function launchStudioInstantly() {
  isLaunching.value = true
  try {
    if (!authStore.isAuthenticated) {
      const res = await axios.post('/api/v1/auth/guest-session')
      authStore.setAuth(res.data.user, res.data.token, res.data.wallet.balance)
    }
    router.push('/dashboard')
  } catch (err) {
    console.error('Failed to launch guest session', err)
    router.push('/dashboard')
  } finally {
    isLaunching.value = false
  }
}

async function launchWorkbenchInstantly(tab = 'separator') {
  isLaunching.value = true
  try {
    workbenchStore.setActiveTab(tab)
    if (!authStore.isAuthenticated) {
      const res = await axios.post('/api/v1/auth/guest-session')
      authStore.setAuth(res.data.user, res.data.token, res.data.wallet.balance)
    }
    router.push({ path: '/workbench', query: { tab } })
  } catch (err) {
    console.error('Failed to launch audio workbench', err)
    router.push({ path: '/workbench', query: { tab } })
  } finally {
    isLaunching.value = false
  }
}

function launchModuleTarget(mod) {
  if (mod?.workbenchTab) {
    launchWorkbenchInstantly(mod.workbenchTab)
  } else {
    launchStudioInstantly()
  }
}

function scrollToSection(id) {
  document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' })
}

function scrollToFeatures() {
  scrollToSection('studio-features')
}

function scrollToTop() {
  window.scrollTo({ top: 0, behavior: 'smooth' })
}

onMounted(async () => {
  window.addEventListener('resize', handleViewportResize)
  if (authStore.isAuthenticated) {
    await authStore.fetchMe()
  }
})

onUnmounted(() => {
  window.removeEventListener('resize', handleViewportResize)
})
