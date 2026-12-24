import { lifnet, rg_id_get } from 'lif-kernel/lifnet'

// A room over lifnet, in place of a signaling server: every page of the room listens on the
// room's topic and connects to every other page of it. A link carries the signaling messages
// between two pages; the media itself goes peer to peer.

const SCAN_MS = 3000
const ONLINE_TIMEOUT_MS = 10000

/** Another page of the room. */
export interface RoomPeer {
  /** Its lifnet id; differs on every page load. */
  readonly id: string
  send: (message: object) => void
}

export interface RoomHooks {
  onPeer: (peer: RoomPeer) => void
  onMessage: (peer: RoomPeer, message: any) => void
  onPeerLeft: (peer: RoomPeer) => void
  /** The room already has maxPeers other pages in it. */
  onFull: () => void
  /** lifnet can't be reached. */
  onOffline: () => void
}

interface Link extends RoomPeer {
  sock: any
  /** The messages of earlyOf for its sock; null once onPeer() was called for the link. */
  early: any[] | null
}

export function createRoom(topic: string, hooks: RoomHooks, maxPeers = Infinity) {
  const id: string = rg_id_get()
  const links = new Map<string, Link>()
  /** Pages we told that the room is full. */
  const turnedAway = new Set<string>()
  /** Per sock: the messages that came before onPeer() was called for its link. */
  const earlyOf = new WeakMap<object, any[]>()
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const listener = lifnet.listen(topic, ({ sock }: { sock: any }) => {
    sockInit(sock)
    return {}
  })
  start()

  async function start() {
    const online = await lifnet.online({ timeout: ONLINE_TIMEOUT_MS })
    if (closed) return
    if (online?.error) {
      hooks.onOffline()
      return
    }
    scan()
  }

  /** Connects to the pages we have no link to yet. Runs all the time: pages join later, and a link can drop. */
  async function scan() {
    try {
      while (!closed && (await connectNext()));
    } catch (error) {
      console.error('room: scan failed', error)
    }
    if (!closed) timer = setTimeout(scan, SCAN_MS)
  }

  /**
   * Of two pages, the one with the smaller id connects (and then makes the offer, see peer.ts), so
   * they never connect to each other at the same moment.
   */
  async function connectNext() {
    const { sock, rg, error } = await lifnet.connect(topic, {}, {
      rg_block: (rg: { id: string }) => rg.id <= id || links.has(rg.id) || turnedAway.has(rg.id),
      sock_init: sockInit,
    })
    if (error) return false
    const full = links.size >= maxPeers
    const answer = closed ? null : await sock.call('hello', { id, full })
    if (closed || full || answer?.id !== rg.id || links.has(rg.id)) {
      sock.close()
      if (full) turnedAway.add(rg.id)
      else if (!closed && answer?.error === 'full') hooks.onFull()
      return !closed && full
    }
    linkReady(linkAdd(sock, rg.id))
    return true
  }

  function sockInit(sock: any) {
    // Messages can come before the link of the sock is there: the other page sends as soon as it
    // has answered our hello, and that can get here together with the answer.
    const early: any[] = []
    earlyOf.set(sock, early)
    sock.method('hello', (hello: { id?: string; full?: boolean }) => {
      const peerId = String(hello?.id ?? '')
      if (closed || !peerId || peerId === id || links.has(peerId)) return { error: 'closed' }
      if (hello.full) {
        // After the answer, since onFull() closes the room.
        setTimeout(() => !closed && hooks.onFull(), 0)
        return { error: 'full' }
      }
      if (links.size >= maxPeers) return { error: 'full' }
      const link = linkAdd(sock, peerId)
      // After the answer to hello is on its way: the other page has no link before it gets the
      // answer, so a message that onPeer() sends now would reach it before its link is there.
      setTimeout(() => linkReady(link), 0)
      return { id }
    })
    sock.method('message', (message: any) => {
      const link = [...links.values()].find(l => l.sock === sock)
      if (!link || link.early) early.push(message)
      else hooks.onMessage(link, message)
    })
  }

  function linkAdd(sock: any, peerId: string) {
    const link: Link = { id: peerId, sock, early: earlyOf.get(sock) ?? [], send: message => sock.notify('message', message) }
    links.set(peerId, link)
    sock.on('close', () => {
      if (links.get(peerId) !== link) return
      links.delete(peerId)
      if (!closed) hooks.onPeerLeft(link)
    })
    return link
  }

  /** Tells the engine about the link, then gives it the messages that came before that. */
  function linkReady(link: Link) {
    if (closed || links.get(link.id) !== link || !link.early) return
    const early = link.early
    link.early = null
    hooks.onPeer(link)
    early.forEach(message => hooks.onMessage(link, message))
  }

  function close() {
    closed = true
    clearTimeout(timer)
    listener?.close()
    links.forEach(link => link.sock.close())
    links.clear()
  }

  return { id, close }
}

export type Room = ReturnType<typeof createRoom>
