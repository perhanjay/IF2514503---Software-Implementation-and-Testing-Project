<script setup>
import { ArrowLeft, ArrowRight } from 'lucide-vue-next'

defineProps({
  badge: {
    type: String,
    required: true
  },
  title: {
    type: String,
    required: true
  },
  subtitle: {
    type: String,
    required: true
  },
  updatedAt: {
    type: String,
    required: true
  },
  crossLinkTo: {
    type: String,
    required: true
  },
  crossLinkLabel: {
    type: String,
    required: true
  },
  sections: {
    type: Array,
    required: true
  }
})
</script>

<template>
  <div class="min-h-screen notebook-paper relative overflow-x-clip text-[#111111] px-4 py-8 sm:p-8 font-sans selection:bg-[#ff82c2] selection:text-[#111111]">
    <div aria-hidden="true" class="pointer-events-none fixed -top-24 -left-24 w-[420px] h-[420px] rounded-full bg-[#20afff]/12 blur-[110px]"></div>
    <div aria-hidden="true" class="pointer-events-none fixed top-[35%] -right-28 w-[420px] h-[420px] rounded-full bg-[#ffda40]/14 blur-[120px]"></div>

    <div class="relative z-10 max-w-3xl mx-auto space-y-6">
      <nav aria-label="Navigasi Halaman Legal" class="flex flex-wrap items-center justify-between gap-2.5">
        <router-link to="/" class="btn-keycap btn-keycap-mini btn-keycap-white px-3 py-1.5 text-xs">
          <ArrowLeft class="w-3.5 h-3.5" :stroke-width="2.2" />
          <span>Kembali ke Beranda</span>
        </router-link>

        <div class="flex flex-wrap items-center gap-2">
          <router-link :to="crossLinkTo" class="btn-keycap btn-keycap-mini btn-keycap-white px-3 py-1.5 text-xs">
            <span>{{ crossLinkLabel }}</span>
          </router-link>
          <router-link to="/dashboard" class="btn-keycap btn-keycap-mini btn-keycap-yellow px-3 py-1.5 text-xs">
            <span>Studio Instan</span>
            <ArrowRight class="w-3.5 h-3.5" :stroke-width="2.2" />
          </router-link>
        </div>
      </nav>

      <main class="rounded-[18px] border-2 border-[#111111] bg-white/95 backdrop-blur-md shadow-[3px_4px_0_#111111] p-6 sm:p-10 space-y-8">
        <header class="space-y-3 border-b border-[#111111]/12 pb-6">
          <span class="stamp-serrated inline-block px-3 py-0.5 text-[10px] bg-[#ffda40] text-[#111111] font-bold uppercase tracking-wider">
            {{ badge }}
          </span>
          <h1 class="font-editorial text-2xl sm:text-4xl font-bold text-[#111111] tracking-[-0.025em]">
            {{ title }}
          </h1>
          <p class="text-sm text-[#60605e] leading-relaxed">
            {{ subtitle }}
          </p>
          <p class="text-xs font-telemetry text-[#60605e]">
            Pembaruan terakhir: {{ updatedAt }}
          </p>
        </header>

        <div class="space-y-6">
          <section v-for="section in sections" :key="section.heading" class="space-y-2.5">
            <h2 class="font-editorial text-lg font-bold text-[#111111]">
              {{ section.heading }}
            </h2>
            <p
              v-for="(paragraph, idx) in (section.paragraphs || [])"
              :key="`p-${idx}`"
              class="text-sm text-[#2d2d2b] leading-relaxed"
            >
              {{ paragraph }}
            </p>
            <ul
              v-if="section.bullets?.length"
              class="list-disc pl-5 space-y-1.5 text-sm text-[#2d2d2b] leading-relaxed"
            >
              <li v-for="(item, idx) in section.bullets" :key="`b-${idx}`">
                {{ item }}
              </li>
            </ul>
          </section>
        </div>
      </main>
    </div>
  </div>
</template>
