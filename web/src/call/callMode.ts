import { ref } from 'vue'

/** Both go peer to peer through a lifnet room; group is a mesh, everyone calls everyone. */
export type CallMode = 'p2p' | 'group'

/** Not saved: every visit starts in the default 1:1 mode. */
export const callMode = ref<CallMode>('p2p')
