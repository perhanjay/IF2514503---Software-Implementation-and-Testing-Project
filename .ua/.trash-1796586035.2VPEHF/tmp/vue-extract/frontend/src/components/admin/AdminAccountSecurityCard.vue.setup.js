
import { computed } from 'vue'
import { ShieldAlert, Ban, CheckCircle2, LogOut, RotateCw } from 'lucide-vue-next'
import { getStatusBadgeMeta } from '../../utils/adminFormatters'

const props = defineProps({
  status: { type: String, required: true },
  statusReason: { type: String, default: '' },
  isSelf: { type: Boolean, default: false },
  statusLoading: { type: Boolean, default: false },
  revokeLoading: { type: Boolean, default: false }
})

const emit = defineEmits(['request-suspend', 'reactivate', 'request-revoke'])

const statusMeta = computed(() => getStatusBadgeMeta(props.status))
