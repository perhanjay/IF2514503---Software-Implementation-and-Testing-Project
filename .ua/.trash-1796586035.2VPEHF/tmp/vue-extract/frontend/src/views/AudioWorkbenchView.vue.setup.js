
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { useRoute } from 'vue-router'
import axios from 'axios'
import { AlertTriangle, ArrowRight, X } from 'lucide-vue-next'
import AppNavbar from '../components/AppNavbar.vue'
import StemSeparatorTab from '../components/workbench/StemSeparatorTab.vue'
import AssetSplitterTab from '../components/workbench/AssetSplitterTab.vue'
import { useAuthStore } from '../stores/auth'
import { useWorkbenchStore } from '../stores/workbench'

const route = useRoute()
const authStore = useAuthStore()
const workbenchStore = useWorkbenchStore()

const separatorTabRef = ref(null)
const splitterTabRef = ref(null)
const errorBannerRef = ref(null)

watch(
  () => workbenchStore.error,
  async (newErr) => {
    if (newErr) {
      await nextTick()
      errorBannerRef.value?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
    }
  }
)

const folderTabs = [
  {
    id: 'separator',
    num: '01',
    label: 'AI Stem Separator',
    glassBg: 'rgba(32, 175, 255, 0.86)'
  },
  {
    id: 'splitter',
    num: '02',
    label: 'Asset Splitter',
    glassBg: 'rgba(255, 218, 64, 0.90)'
  }
]

const activeTabMeta = computed(() => {
  return folderTabs.find((t) => t.id === workbenchStore.activeTab) || folderTabs[0]
})

function selectTab(tabId) {
  if (tabId === workbenchStore.activeTab) return
  separatorTabRef.value?.stopPlayback?.()
  splitterTabRef.value?.stopPlayback?.()
  workbenchStore.setActiveTab(tabId)
}

function handleTabKeyDown(e, currentId) {
  const currentIdx = folderTabs.findIndex((t) => t.id === currentId)
  if (currentIdx === -1) return

  let targetIdx = null
  if (e.key === 'ArrowRight') {
    targetIdx = (currentIdx + 1) % folderTabs.length
  } else if (e.key === 'ArrowLeft') {
    targetIdx = (currentIdx - 1 + folderTabs.length) % folderTabs.length
  } else if (e.key === 'Home') {
    targetIdx = 0
  } else if (e.key === 'End') {
    targetIdx = folderTabs.length - 1
  }

  if (targetIdx === null) return
  e.preventDefault()
  const nextTab = folderTabs[targetIdx]
  selectTab(nextTab.id)
  const el = document.getElementById(`workbench-tab-${nextTab.id}`)
  if (el) el.focus()
}

onMounted(async () => {
  if (route.query.tab === 'separator' || route.query.tab === 'splitter') {
    workbenchStore.setActiveTab(route.query.tab)
  }
  if (authStore.isAuthenticated) {
    await authStore.fetchMe()
  }
  if (!authStore.isAuthenticated) {
    try {
      const res = await axios.post('/api/v1/auth/guest-session')
      authStore.setAuth(res.data.user, res.data.token, res.data.wallet.balance)
    } catch (err) {
      console.warn('Guest initialization failed', err)
    }
  }
  if (workbenchStore.isJobRunning && workbenchStore.job?.jobId) {
    workbenchStore.pollJob(workbenchStore.job.jobId)
  }
})

onUnmounted(() => {
  separatorTabRef.value?.stopPlayback?.()
  splitterTabRef.value?.stopPlayback?.()
  workbenchStore.stopPolling()
})
