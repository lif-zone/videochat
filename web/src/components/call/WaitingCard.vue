<script setup lang="ts">
import { roomLink } from '@/call/roomName'
import { computed } from 'vue'
import { useClipboard } from '@vueuse/core'
import { Check, Copy, Lock } from '@lucide/vue'
import type { PrivateView } from '@/call/private'
import type { Phase } from '@/call/useCall'

const props = defineProps<{
  roomId: string
  phase: Phase
  e2ee: boolean
  group?: boolean
  /** The room "shuffle": waiting for a free person, not for a guest. */
  shuffle?: boolean
  /** A room that has an owner. */
  private?: PrivateView | null
  /** Offer to make the room private. */
  canMakePrivate?: boolean
}>()

const emit = defineEmits<{ copied: []; makePrivate: []; login: [] }>()

/** In a private room, not let in yet. */
const locked = computed(() => !!props.private && !props.private.admitted)

const { copy, copied } = useClipboard({ copiedDuring: 1800, legacy: true })
const title = computed(() => props.phase === 'connecting' ? 'Connecting'
  : props.shuffle ? 'Looking for someone to talk to'
  : !locked.value ? 'Waiting for someone to join'
  : props.private!.ownerHere ? 'Waiting for the owner to let you in'
  : 'Waiting for the owner of the room')

async function copyRoomId() {
  await copy(roomLink(props.roomId))
  emit('copied')
}
</script>

<template>
  <div class="glass w-full max-w-sm rounded-[1.75rem] p-5 text-white shadow-2xl shadow-black/40">
    <div class="flex items-center gap-2 text-sm text-white/75">
      <span>{{ title }}</span>
      <span class="flex gap-0.5" aria-hidden="true">
        <span v-for="i in 3" :key="i" class="size-1 animate-dot rounded-full bg-current" :style="{ animationDelay: `${i * 0.16}s` }" />
      </span>
    </div>

    <div class="mt-3 flex items-center justify-between gap-3">
      <div>
        <p class="text-xs font-medium tracking-wide text-white/50 uppercase">Room</p>
        <p class="font-mono text-3xl font-semibold break-all">{{ props.roomId }}</p>
      </div>
      <button
        type="button"
        class="relative inline-flex h-11 items-center gap-2 overflow-hidden rounded-full bg-white px-4 text-sm font-semibold text-zinc-900 transition-[scale,background-color] duration-300 ease-bounce hover:bg-white/90 active:scale-95"
        @click="copyRoomId"
      >
        <Transition
          mode="out-in"
          enter-active-class="transition duration-300 ease-bounce"
          leave-active-class="transition duration-100"
          enter-from-class="scale-50 opacity-0"
          leave-to-class="scale-50 opacity-0"
        >
          <Check v-if="copied" class="size-4 text-emerald-600" />
          <Copy v-else class="size-4" />
        </Transition>
        {{ copied ? 'Copied' : 'Copy link' }}
      </button>
    </div>

    <p class="mt-3 text-sm text-white/60">
      {{ locked
        ? 'This is a private room. Only its owner can let you in.'
        : props.private
        ? 'This is your private room. People who open the link wait until you let them in.'
        : props.shuffle
        ? 'You talk to one random person at a time. Press Next for another one.'
        : props.group
        ? 'Send the link to the people you want to talk to.'
        : 'Open the app on another device and join the same room.' }}
    </p>
    <button
      v-if="locked || props.canMakePrivate"
      type="button"
      class="mt-3 inline-flex h-9 items-center gap-1.5 rounded-full bg-white/10 px-3 text-sm font-medium text-white transition-colors hover:bg-white/20"
      @click="locked ? emit('login') : emit('makePrivate')"
    >
      <Lock class="size-3.5" /> {{ locked ? 'I am the owner: log in' : 'Private room' }}
    </button>
    <p v-if="props.e2ee" class="mt-2 flex items-center gap-1.5 text-xs text-emerald-300">
      <Lock class="size-3.5" /> End-to-end encryption is on. {{ props.group ? 'Everyone' : 'The other person' }} must turn it on too.
    </p>
  </div>
</template>
