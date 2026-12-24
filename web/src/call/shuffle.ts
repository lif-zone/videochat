import type { RoomPeer } from './room'

// The room "shuffle": everyone in it is linked (room.ts), but a page talks to one other page at a
// time. Two free pages pair up for a 1-on-1 call; next() drops the partner and pairs again.
// Of two free pages the one with the smaller id asks, so two pages never ask each other at once.

export const SHUFFLE_ROOM = 'shuffle'

/** How often a free page looks for a partner; each round waits 0.5 to 1.5 of it. */
const ASK_MS = 1000
const ASK_TIMEOUT_MS = 5000
/** A page that said no, or did not answer, is not asked again for this long. */
const RETRY_MS = 2000
/** The partner we left with next(), or that left us, is not paired with again for this long. */
const SKIP_MS = 10000

type ShuffleMessage =
  | { type: 'shuffle state'; free: boolean }
  | { type: 'shuffle ask' }
  | { type: 'shuffle yes' }
  | { type: 'shuffle no' }
  | { type: 'shuffle bye' }

export interface ShuffleHooks {
  /** Our id in the room. */
  id: string
  /** Start the call with this page. */
  connect: (peer: RoomPeer) => void
  /** End the call with it; it stays in the room. */
  disconnect: (peer: RoomPeer) => void
}

interface Other { peer: RoomPeer; free: boolean; skipUntil: number }

export function createShuffle(hooks: ShuffleHooks) {
  const others = new Map<string, Other>()
  let partner: RoomPeer | null = null
  /** The page we asked, until it answers. */
  let asking: RoomPeer | null = null
  let askTimer: ReturnType<typeof setTimeout> | undefined
  let scanTimer: ReturnType<typeof setTimeout> | undefined
  let closed = false

  scan()

  function send(peer: RoomPeer, message: ShuffleMessage) {
    peer.send(message)
  }

  function skip(peer: RoomPeer, ms: number) {
    const other = others.get(peer.id)
    if (other) other.skipUntil = Date.now() + ms
  }

  /** A free page asks a random free one with a larger id. */
  function scan() {
    if (closed) return
    scanTimer = setTimeout(scan, ASK_MS * (0.5 + Math.random()))
    if (partner || asking) return
    const now = Date.now()
    const free = [...others.values()].filter(o => o.free && o.peer.id > hooks.id && o.skipUntil < now)
    const other = free[Math.floor(Math.random() * free.length)]
    if (!other) return
    const peer = asking = other.peer
    send(peer, { type: 'shuffle ask' })
    askTimer = setTimeout(() => asking === peer && stopAsking(), ASK_TIMEOUT_MS)
  }

  function stopAsking() {
    if (asking) skip(asking, RETRY_MS)
    asking = null
    clearTimeout(askTimer)
  }

  function pair(peer: RoomPeer) {
    partner = peer
    hooks.connect(peer)
    sendState()
  }

  function unpair() {
    const peer = partner
    if (!peer) return
    partner = null
    skip(peer, SKIP_MS)
    hooks.disconnect(peer)
    sendState()
  }

  function sendState() {
    others.forEach(other => send(other.peer, { type: 'shuffle state', free: !partner }))
  }

  function onPeer(peer: RoomPeer) {
    others.set(peer.id, { peer, free: false, skipUntil: 0 })
    send(peer, { type: 'shuffle state', free: !partner })
  }

  function onPeerLeft(peer: RoomPeer) {
    if (asking === peer) stopAsking()
    if (partner === peer) unpair()
    others.delete(peer.id)
  }

  /** @returns false when the message is not one of ours. */
  function onMessage(peer: RoomPeer, message: ShuffleMessage) {
    const other = others.get(peer.id)
    switch (message?.type) {
      case 'shuffle state':
        if (other) other.free = !!message.free
        break
      case 'shuffle ask':
        if (partner || asking || !other || other.skipUntil > Date.now()) {
          send(peer, { type: 'shuffle no' })
          break
        }
        send(peer, { type: 'shuffle yes' })
        pair(peer)
        break
      case 'shuffle yes':
        // Too late: we stopped waiting for it.
        if (asking !== peer) {
          send(peer, { type: 'shuffle bye' })
          break
        }
        asking = null
        clearTimeout(askTimer)
        pair(peer)
        break
      case 'shuffle no':
        if (asking === peer) stopAsking()
        break
      case 'shuffle bye':
        if (partner === peer) unpair()
        break
      default:
        return false
    }
    return true
  }

  /** Leaves the partner and waits for another one. */
  function next() {
    if (!partner) return
    send(partner, { type: 'shuffle bye' })
    unpair()
  }

  function close() {
    closed = true
    clearTimeout(scanTimer)
    clearTimeout(askTimer)
  }

  return { onPeer, onPeerLeft, onMessage, next, close }
}

export type Shuffle = ReturnType<typeof createShuffle>
