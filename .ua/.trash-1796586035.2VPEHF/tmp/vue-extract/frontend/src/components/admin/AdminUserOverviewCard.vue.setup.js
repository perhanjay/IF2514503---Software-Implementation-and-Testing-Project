
import { computed } from 'vue'
import { Shield, CheckCircle2, Ban, Coins } from 'lucide-vue-next'
import {
  formatNumberId,
  getRoleBadgeMeta,
  getStatusBadgeMeta
} from '../../utils/adminFormatters'

const props = defineProps({
  user: {
    type: Object,
    required: true
  }
})

const roleMeta = computed(() => getRoleBadgeMeta(props.user?.role))
const statusMeta = computed(() => getStatusBadgeMeta(props.user?.status))
const balance = computed(() => props.user?.wallet?.balance ?? 0)
const stats = computed(() => ({
  total: props.user?.sessionStats?.total ?? 0,
  successful: props.user?.sessionStats?.successful ?? 0,
  failed: props.user?.sessionStats?.failed ?? 0
}))
