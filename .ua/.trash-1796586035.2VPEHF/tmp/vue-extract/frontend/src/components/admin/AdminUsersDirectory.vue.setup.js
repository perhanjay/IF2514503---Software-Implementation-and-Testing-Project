
import { AlertTriangle, Ban, CheckCircle2, ChevronLeft, ChevronRight, RotateCw, SearchX, Shield } from 'lucide-vue-next'
import { formatDateId, formatNumberId, getRoleBadgeMeta, getStatusBadgeMeta } from '../../utils/adminFormatters'

defineProps({
  users: { type: Array, default: () => [] },
  loading: { type: Boolean, default: false },
  error: { type: String, default: '' },
  pagination: { type: Object, default: () => ({ page: 1, limit: 20, total: 0, totalPages: 1 }) },
  currentPage: { type: Number, default: 1 },
  hasActiveFilters: { type: Boolean, default: false }
})

const emit = defineEmits(['manage-user', 'page-change', 'retry', 'clear-filters'])
const PILL_CLS = 'inline-flex items-center gap-1 rounded-full border-[1.5px] border-[#111111] shadow-[1px_1.5px_0_#111111] px-2.5 py-0.5 text-[10px] font-bold leading-none'
