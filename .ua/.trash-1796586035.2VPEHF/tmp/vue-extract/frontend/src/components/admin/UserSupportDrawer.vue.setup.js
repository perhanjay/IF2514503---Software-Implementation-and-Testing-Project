
import { ref, computed, watch, onUnmounted } from 'vue'
import { X, AlertTriangle, CheckCircle2, RotateCw } from 'lucide-vue-next'
import { useAuthStore } from '../../stores/auth'
import { useDialogFocus } from '../../composables/useDialogFocus'
import { useUserSupportActions } from '../../composables/useUserSupportActions'
import AdminUserOverviewCard from './AdminUserOverviewCard.vue'
import AdminTokenAdjustmentForm from './AdminTokenAdjustmentForm.vue'
import AdminUserLedgerSection from './AdminUserLedgerSection.vue'
import AdminAccountSecurityCard from './AdminAccountSecurityCard.vue'
import AdminSecurityConfirmModals from './AdminSecurityConfirmModals.vue'

const props = defineProps({
  userId: { type: String, default: null },
  isOpen: { type: Boolean, default: false }
})
const emit = defineEmits(['close', 'user-updated'])
const authStore = useAuthStore()

const showSuspendModal = ref(false)
const showRevokeModal = ref(false)
const suspendReason = ref('')
const drawerRef = ref(null)

const {
  userData, loading, fetchError, notice, modalError,
  statusLoading, tokenLoading, revokeLoading, adjustmentFormRef,
  fetchUserDetail, confirmSuspend, reactivateAccount, adjustTokens,
  confirmRevokeSessions, invalidateRequests
} = useUserSupportActions(props, emit, {
  onSuspendSuccess: () => setSuspendModal(false),
  onRevokeSuccess: () => setRevokeModal(false)
})

const isSelf = computed(() => !!authStore.user?.id && authStore.user.id === userData.value?.id)
const isMutating = computed(() => statusLoading.value || revokeLoading.value || tokenLoading.value)

useDialogFocus(() => props.isOpen, drawerRef)

function closeModals() {
  showSuspendModal.value = false
  showRevokeModal.value = false
  modalError.value = ''
}

function setSuspendModal(open) {
  if (open && (isSelf.value || isMutating.value)) return
  modalError.value = ''
  if (open) suspendReason.value = ''
  showSuspendModal.value = open
}

function setRevokeModal(open) {
  if (open && isMutating.value) return
  modalError.value = ''
  showRevokeModal.value = open
}

function handleConfirmSuspend() {
  if (isSelf.value) return
  return confirmSuspend(suspendReason.value)
}

function requestClose() {
  if (!isMutating.value) emit('close')
}

function handleKeyDown(e) {
  if (e.key !== 'Escape') return
  if (showSuspendModal.value) { if (!statusLoading.value) setSuspendModal(false) }
  else if (showRevokeModal.value) { if (!revokeLoading.value) setRevokeModal(false) }
  else if (props.isOpen && !isMutating.value) emit('close')
}

function resetDrawerState() {
  window.removeEventListener('keydown', handleKeyDown)
  closeModals()
  invalidateRequests({ clearData: true })
}

watch(() => [props.isOpen, props.userId], ([open, id], [prevOpen, prevId] = [false, null]) => {
  if (!open) { if (prevOpen) resetDrawerState(); return }
  if (!prevOpen) window.addEventListener('keydown', handleKeyDown)
  if (!id) { invalidateRequests(); userData.value = null; return }
  if (!prevOpen || id !== prevId) {
    if (id !== prevId) { closeModals(); userData.value = null }
    fetchUserDetail()
  }
})

onUnmounted(() => window.removeEventListener('keydown', handleKeyDown))
