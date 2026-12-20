<script setup lang="ts">
import { computed } from 'vue'

const route = useRoute()
const campaignsActive = computed(() => route.path === '/finops/campaigns' || route.path.startsWith('/finops/campaigns/'))
const opportunitiesActive = computed(
  () => route.path === '/finops' || route.path.startsWith('/finops/projects/') || route.path.startsWith('/finops/people/'),
)
</script>

<template>
  <div class="min-h-screen flex flex-col bg-paper">
    <a
      href="#finops-main"
      class="sr-only print:hidden focus:not-sr-only focus:absolute focus:z-50 focus:top-2 focus:left-2 focus:px-4 focus:py-2 focus:rounded-md focus:bg-brand-harmony focus:text-white focus:font-semibold"
    >Skip to content</a>

    <NavAppHeader />

    <div class="flex flex-col lg:flex-row flex-1 w-full">
      <aside class="lg:w-60 shrink-0 border-b lg:border-b-0 lg:border-r border-calm-2 bg-paper print:hidden">
        <nav aria-label="FinOps" class="text-sm px-3 py-3 lg:py-4" data-testid="finops-sidebar">
          <p class="hidden lg:block px-3 mb-1 text-[10.5px] font-bold uppercase tracking-[1.2px] text-carbon-3">FinOps</p>
          <ul class="list-none m-0 p-0 flex lg:flex-col gap-0.5">
            <li>
              <NuxtLink
                to="/finops"
                :aria-current="opportunitiesActive ? 'page' : undefined"
                data-testid="finops-nav-opportunities"
                class="flex items-center gap-2.5 px-3 py-1.5 rounded-lg text-carbon-2 no-underline transition-colors hover:bg-calm-1 hover:text-carbon focus-visible:outline-2 focus-visible:outline-brand-harmony focus-visible:outline-offset-1"
                :class="opportunitiesActive ? 'bg-brand-harmony/10 text-brand-harmony font-semibold hover:bg-brand-harmony/10 hover:text-brand-harmony' : ''"
              >
                Opportunities
              </NuxtLink>
            </li>
            <li>
              <NuxtLink
                to="/finops/campaigns"
                :aria-current="campaignsActive ? 'page' : undefined"
                data-testid="finops-nav-campaigns"
                class="flex items-center gap-2.5 px-3 py-1.5 rounded-lg text-carbon-2 no-underline transition-colors hover:bg-calm-1 hover:text-carbon focus-visible:outline-2 focus-visible:outline-brand-harmony focus-visible:outline-offset-1"
                :class="campaignsActive ? 'bg-brand-harmony/10 text-brand-harmony font-semibold hover:bg-brand-harmony/10 hover:text-brand-harmony' : ''"
              >
                Campaigns
              </NuxtLink>
            </li>
          </ul>
        </nav>
      </aside>

      <main id="finops-main" class="flex-1 min-w-0">
        <slot />
      </main>
    </div>

    <NavAppFooter class="print:hidden" />
  </div>
</template>
