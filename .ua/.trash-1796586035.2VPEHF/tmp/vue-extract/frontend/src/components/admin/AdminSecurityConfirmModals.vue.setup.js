
import { computed, ref } from 'vue'
import { AlertTriangle, Ban, LogOut, RotateCw, X } from 'lucide-vue-next'
import { useDialogFocus } from '../../composables/useDialogFocus'

const props = defineProps({
  showSuspend: { type: Boolean, default: false },
  showRevoke: { type: Boolean, default: false },
  userName: { type: String, default: '' },
  suspendReason: { type: String, default: '' },
  statusLoading: { type: Boolean, default: false },
  revokeLoading: { type: Boolean, default: false },
  modalError: { type: String, default: '' }
})

const emit = defineEmits([
  'update:showSuspend',
  'update:showRevoke',
  'update:suspendReason',
  'confirm-suspend',
  'confirm-revoke'
])

const activeDialogRef = ref(null)

const activeDialog = computed(() => {
  const target = props.userName || 'pengguna'
  const list = [
    {
      key: 'suspend',
      visible: props.showSuspend,
      titleId: 'suspend-user-modal-title',
      badge: 'Penangguhan Akun',
      title: `Tangguhkan akun ${target}?`,
      impact: 'Seluruh sesi aktif dicabut dan pengguna tidak dapat masuk atau memproses audio hingga diaktifkan kembali.',
      icon: Ban,
      loading: props.statusLoading,
      closeLabel: 'Tutup modal penangguhan',
      confirmLabel: props.statusLoading ? 'Memproses...' : 'Ya, Tangguhkan',
      closeEvent: 'update:showSuspend',
      confirmEvent: 'confirm-suspend',
      hasReason: true
    },
    {
      key: 'revoke',
      visible: props.showRevoke,
      titleId: 'revoke-sessions-modal-title',
      badge: 'Keamanan Sesi',
      title: `Cabut semua sesi ${target}?`,
      impact: 'Semua token autentikasi aktif akan dibatalkan sehingga pengguna langsung keluar dari seluruh perangkat.',
      icon: LogOut,
      loading: props.revokeLoading,
      closeLabel: 'Tutup modal cabut sesi',
      confirmLabel: props.revokeLoading ? 'Mencabut...' : 'Cabut Semua Sesi',
      closeEvent: 'update:showRevoke',
      confirmEvent: 'confirm-revoke',
      hasReason: false
    }
  ]
  return list.find((dialog) => dialog.visible) || null
})

const isModalOpen = computed(() => Boolean(activeDialog.value))
useDialogFocus(isModalOpen, activeDialogRef)
