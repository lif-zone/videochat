<script setup lang="ts">
import { computed, onBeforeUnmount, watch, watchEffect } from 'vue'
import { usePreferredDark } from '@vueuse/core'
import { AnimatePresence, motion } from 'motion-v'
import { toast } from 'vue-sonner'
import { loginFinish } from '@/call/private'
import { roomFromUrl, roomPath } from '@/call/roomName'
import type { CallEvent } from '@/call/types'
import { useCall } from '@/call/useCall'
import { useGroupCall } from '@/call/useGroupCall'
import CallView from '@/components/call/CallView.vue'
import GroupCallView from '@/components/call/GroupCallView.vue'
import LobbyView from '@/components/lobby/LobbyView.vue'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'

const call = useCall()
const group = useGroupCall()
const inCall = computed(() => call.inRoom.value || group.inRoom.value)
const preferredDark = usePreferredDark()
// The lobby follows the system; the call is always dark, like the native apps.
const dark = computed(() => inCall.value || preferredDark.value)
watchEffect(() => {
  document.documentElement.classList.toggle('dark', dark.value)
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark.value ? '#09090b' : '#ffffff')
})

function onCallEvent(event: CallEvent) {
  switch (event.type) {
    case 'peer-joined':
      toast.success(event.name ? `${event.name} joined` : 'They joined the call')
      break
    case 'peer-left':
      if (event.name) toast(`${event.name} left`)
      else toast('They left the call', { description: 'You can wait here until they come back.' })
      break
    case 'error':
      toast.error(event.message)
      break
    case 'info':
      toast(event.message)
      break
  }
}
const stopEvents = call.onEvent(onCallEvent)
const stopGroupEvents = group.onEvent(onCallEvent)

// The address is the room: /john joins "john" at once, and the root shows the entry box.
function joinFromUrl() {
  const room = roomFromUrl()
  if (group.inRoom.value && group.roomId.value === room) return
  group.leave()
  if (!room) return
  group.join(room, false)
  // /John/ is the room "john": show its own address.
  if (location.pathname !== roomPath(room)) history.replaceState(null, '', roomPath(room))
}
// Back from the wallet, after "Log in" in a private room.
loginFinish(roomFromUrl())
joinFromUrl()
// Back and forward buttons.
window.addEventListener('popstate', joinFromUrl)
watch(group.inRoom, inRoom => {
  const path = inRoom ? roomPath(group.roomId.value) : '/'
  if (location.pathname !== path) history.pushState(null, '', path)
})

onBeforeUnmount(() => {
  stopEvents()
  stopGroupEvents()
  window.removeEventListener('popstate', joinFromUrl)
})
</script>

<template>
  <TooltipProvider :delay-duration="250">
    <AnimatePresence mode="wait">
      <motion.div
        v-if="!inCall"
        key="lobby"
        :exit="{ opacity: 0, scale: 1.04, filter: 'blur(12px)' }"
        :transition="{ duration: 0.3, ease: [0.4, 0, 1, 1] }"
      >
        <LobbyView />
      </motion.div>
      <motion.div
        v-else-if="group.inRoom.value"
        key="group-call"
        :initial="{ opacity: 0 }"
        :animate="{ opacity: 1 }"
        :exit="{ opacity: 0 }"
        :transition="{ duration: 0.4 }"
      >
        <GroupCallView @copied="toast.success('Link copied')" />
      </motion.div>
      <motion.div
        v-else
        key="call"
        :initial="{ opacity: 0 }"
        :animate="{ opacity: 1 }"
        :exit="{ opacity: 0 }"
        :transition="{ duration: 0.4 }"
      >
        <CallView @copied="toast.success('Link copied')" />
      </motion.div>
    </AnimatePresence>
    <Toaster position="top-center" :theme="dark ? 'dark' : 'light'" :offset="{ top: 'max(env(safe-area-inset-top), 16px)' }" />
  </TooltipProvider>
</template>
