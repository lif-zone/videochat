<script setup lang="ts">
import { computed } from 'vue'
import { canBePrivate, registerUrl } from '@/call/private'
import { roomLink } from '@/call/roomName'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'

// How to make the room private: its name is registered on LIF, in the wallet.

const open = defineModel<boolean>('open', { required: true })

const props = defineProps<{ room: string }>()

const link = computed(() => roomLink(props.room).replace(/^https?:\/\//, ''))
const valid = computed(() => canBePrivate(props.room))
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="dark gap-4 border-white/10 sm:max-w-sm">
      <DialogHeader class="pr-10">
        <DialogTitle>Private room</DialogTitle>
        <DialogDescription class="break-words">
          <template v-if="valid">
            You can make <b class="text-white">{{ link }}</b> privately yours. People who open the link then wait until you let them in.
          </template>
          <template v-else>
            <b class="text-white">{{ props.room }}</b> cannot be a private room: a private name has only letters, digits and "-" between them. Open a room with such a name.
          </template>
        </DialogDescription>
      </DialogHeader>
      <template v-if="valid">
        <p class="text-sm text-white/60">
          You get it by registering the name <b class="text-white">{{ props.room }}</b> on LIF, in the wallet. The name is then also your web domain.
        </p>
        <p class="text-sm text-white/60">After registering, open this room again and log in as its owner.</p>
        <DialogFooter>
          <a
            :href="registerUrl(props.room)"
            target="_blank"
            rel="noopener"
            class="inline-flex h-10 items-center justify-center rounded-full bg-white px-5 text-sm font-semibold text-zinc-900 transition-colors hover:bg-white/90"
            @click="open = false"
          >
            Get this name
          </a>
        </DialogFooter>
      </template>
    </DialogContent>
  </Dialog>
</template>
