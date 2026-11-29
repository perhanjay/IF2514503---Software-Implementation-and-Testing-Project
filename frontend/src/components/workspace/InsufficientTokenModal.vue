<script setup>
import { onMounted, onUnmounted } from 'vue'
import { Coins, ArrowRight, UserPlus, X } from 'lucide-vue-next'

const props = defineProps({
  open: {
    type: Boolean,
    default: false
  },
  message: {
    type: String,
    default: ''
  },
  balance: {
    type: Number,
    default: 0
  },
  isGuest: {
    type: Boolean,
    default: false
  }
})

const emit = defineEmits(['close', 'go-billing', 'go-register'])

function handleKeyDown(e) {
  if (e.key === 'Escape' && props.open) {
    emit('close')
  }
}

onMounted(() => window.addEventListener('keydown', handleKeyDown))
onUnmounted(() => window.removeEventListener('keydown', handleKeyDown))
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#111111]/55 backdrop-blur-xs animate-fade-in"
      @click.self="emit('close')"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="insufficient-token-title"
        class="retro-glass-panel max-w-md w-full p-6 space-y-4 font-sans"
      >
        <div class="flex items-start justify-between gap-4">
          <div class="space-y-1.5">
            <span class="stamp-serrated inline-block px-3 py-1 bg-[#ffda40] text-[#111111] text-[10px] font-bold uppercase tracking-wider">
              Saldo Token Habis
            </span>
            <h3 id="insufficient-token-title" class="text-lg font-editorial font-bold text-[#111111] tracking-tight pt-1">
              Token Polaris Tidak Mencukupi
            </h3>
          </div>
          <button
            type="button"
            @click="emit('close')"
            aria-label="Tutup dialog token"
            class="btn-keycap btn-keycap-mini btn-keycap-white w-8 h-8 shrink-0"
          >
            <X class="w-4 h-4 text-[#111111]" :stroke-width="2" />
          </button>
        </div>

        <div class="retro-telemetry-plate p-4 space-y-2.5 text-xs text-[#111111] leading-relaxed">
          <p class="font-medium">
            {{ message || 'Saldo token Anda tidak mencukupi untuk menjalankan pemrosesan DSP ini.' }}
          </p>
          <div class="flex items-center justify-between pt-2 border-t border-[#111111]/10">
            <span class="text-[#60605e] font-medium">Saldo token saat ini</span>
            <span class="inline-flex items-center gap-1.5 font-telemetry font-bold text-[#111111]">
              <Coins class="w-3.5 h-3.5 text-[#111111]" :stroke-width="2" />
              <span>{{ balance }} Token</span>
            </span>
          </div>
        </div>

        <p class="text-xs text-[#60605e] leading-relaxed">
          <template v-if="isGuest">
            Sesi Studio Instan memiliki kuota demo terbatas. Daftar akun gratis untuk menyimpan proyek serta mengklaim atau membeli token tambahan.
          </template>
          <template v-else>
            Klaim bonus token harian gratis atau isi ulang paket token di halaman Billing untuk melanjutkan proses ini.
          </template>
        </p>

        <div class="flex flex-wrap items-center justify-end gap-2.5 pt-2">
          <button
            type="button"
            @click="emit('close')"
            class="btn-keycap btn-keycap-sm btn-keycap-white px-4 py-2 text-xs"
          >
            Tutup
          </button>

          <button
            v-if="isGuest"
            type="button"
            @click="emit('go-register')"
            class="btn-keycap btn-keycap-sm btn-keycap-blue px-4 py-2 text-xs"
          >
            <UserPlus class="w-3.5 h-3.5" :stroke-width="2" />
            <span>Daftar Akun Gratis</span>
          </button>

          <button
            v-else
            type="button"
            @click="emit('go-billing')"
            class="btn-keycap btn-keycap-sm btn-keycap-yellow px-4 py-2 text-xs"
          >
            <span>Top Up / Klaim Token</span>
            <ArrowRight class="w-3.5 h-3.5" :stroke-width="2.2" />
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>
