import { computed, readonly, ref, shallowRef } from 'vue'
import { createLocalMedia } from './media'
import { createPeer, type Peer } from './peer'
import { createPrivate, loginStart, roomOwner, type Private, type PrivateView } from './private'
import { createRoom, type Room, type RoomPeer } from './room'
import { createShuffle, SHUFFLE_ROOM, type Shuffle } from './shuffle'
import { type CallEvent, type ChatMessage, type MediaState, type Phase } from './types'

// Group call with no server, as a mesh: the pages meet in a lifnet room (room.ts) and every page
// calls every other one (peer.ts), so each sends its media once per participant.
// In the room "shuffle" a page calls only its partner of the moment (shuffle.ts), and in a room
// that has an owner only the pages the owner let in (private.ts).

const TOPIC = 'videochat/group/'
export const CLIENT_NAME = 'Web'
const SPEAKER_POLL_MS = 300
/** audioLevel (0..1) above which someone counts as speaking */
const SPEAKER_THRESHOLD = 0.03
/** The highlight stays this long after the speaker goes quiet, so it does not flicker between words. */
const SPEAKER_HOLD_MS = 1200

export interface Participant {
  id: string
  name: string
  /** name + short id, since several devices can share a name */
  label: string
  state: MediaState
  /** Everything received from this participant; null until the first track arrives. */
  stream: MediaStream | null
  hasVideo: boolean
}

export function participantLabel(id: string, name: string) {
  return `${name || 'Guest'} · ${id.slice(0, 4)}`
}

function createGroupCall() {
  // ---- Reactive state -------------------------------------------------------------------------

  const roomId = ref('')
  const e2ee = ref(false)
  const inRoom = ref(false)
  const joined = ref(false)
  const participantId = ref('')
  const messages = ref<ChatMessage[]>([])

  /** Local only and for everyone at once, like the 1:1 options. */
  const remoteAudioMuted = ref(false)
  const remoteVideoHidden = ref(false)

  /** Everyone else, in join order. Replaced on every change; streams must not be made reactive. */
  const participants = shallowRef<Participant[]>([])
  const audioLevels = shallowRef<Record<string, number>>({})
  const activeSpeakerId = ref<string | null>(null)
  /** How the others see this device; empty outside a call. */
  const selfLabel = computed(() => (participantId.value ? participantLabel(participantId.value, CLIENT_NAME) : ''))

  const shuffling = computed(() => inRoom.value && roomId.value === SHUFFLE_ROOM)
  /** Set in a room that has an owner. */
  const privateRoom = shallowRef<PrivateView | null>(null)
  /** Alone in a room that nobody owns. */
  const canMakePrivate = computed(() =>
    joined.value && !privateRoom.value && !participants.value.length && !shuffling.value)

  const phase = computed<Phase>(() => {
    if (!inRoom.value) return 'idle'
    if (!joined.value) return 'connecting'
    return participants.value.length ? 'connected' : 'waiting'
  })

  const listeners = new Set<(event: CallEvent) => void>()
  function onEvent(listener: (event: CallEvent) => void) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  function emit(event: CallEvent) {
    listeners.forEach(listener => listener(event))
  }

  // ---- Internals ------------------------------------------------------------------------------

  let room: Room | null = null
  /** Only in the room "shuffle". */
  let shuffle: Shuffle | null = null
  /** Only in a room that has an owner. */
  let priv: Private | null = null
  /** What the room told us before we knew whether it has an owner. */
  let held: (() => void)[] | null = null
  /** Bumped by leave(); async work started for an earlier call checks it before touching state. */
  let session = 0
  /** Everyone else, in join order, by room id. */
  const peers = new Map<string, Peer>()
  let nextMessageId = 1

  const media = createLocalMedia({
    inCall: () => inRoom.value,
    videoSenders: () => [...peers.values()].map(peer => peer.videoSender()).filter(s => !!s),
    audioSenders: () => [...peers.values()].map(peer => peer.audioSender()).filter(s => !!s),
    sendMediaState,
    emit,
  })
  let mediaReady: Promise<void> = Promise.resolve()

  let speakerTimer: ReturnType<typeof setInterval> | null = null
  let speakerSince = 0

  // ---- Room and peers -------------------------------------------------------------------------

  function sendMediaState() {
    if (joined.value) peers.forEach(peer => peer.sendMediaState())
  }

  /** Starts the call with a page of the room. */
  function connectPeer(roomPeer: RoomPeer, remoteFingerprint?: string) {
    const { id } = roomPeer
    const name = participantLabel(id, CLIENT_NAME)
    const isCurrent = () => peers.get(id) === peer
    const peer: Peer = createPeer({
      media,
      mediaReady: () => mediaReady,
      e2ee: e2ee.value,
      offering: room!.id < id,
      send: roomPeer.send,
      remoteEnabled: kind => (kind === 'audio' ? !remoteAudioMuted.value : !remoteVideoHidden.value),
      onChange: () => isCurrent() && publishParticipants(),
      // Listed since it entered the room; a dropped connection is made again by the peer itself.
      onConnected: () => {},
      onLost: () => {},
      onChat: text => messages.value.push({ id: nextMessageId++, text, timestamp: Date.now(), isLocal: false, name }),
      certificate: priv?.certificate,
      remoteFingerprint,
    })
    peers.set(id, peer)
    publishParticipants()
    emit({ type: 'peer-joined', name })
  }

  function disconnectPeer({ id }: RoomPeer) {
    const peer = peers.get(id)
    if (!peer) return
    peers.delete(id)
    peer.close()
    publishParticipants()
    emit({ type: 'peer-left', name: participantLabel(id, CLIENT_NAME) })
    // Shuffle: the chat was with that person only.
    if (shuffle) messages.value = []
  }

  /** Runs what the room tells us, in order, once we know whether the room has an owner. */
  function whenKnown(event: () => void) {
    if (held) held.push(event)
    else event()
  }

  function onPeer(roomPeer: RoomPeer) {
    whenKnown(() => {
      const special = shuffle ?? priv
      if (special) special.onPeer(roomPeer)
      else connectPeer(roomPeer)
    })
  }

  function onPeerLeft(roomPeer: RoomPeer) {
    whenKnown(() => {
      const special = shuffle ?? priv
      if (special) special.onPeerLeft(roomPeer)
      else disconnectPeer(roomPeer)
    })
  }

  function onMessage(roomPeer: RoomPeer, message: any) {
    whenKnown(() => {
      if (!(shuffle ?? priv)?.onMessage(roomPeer, message)) peers.get(roomPeer.id)?.handleMessage(message)
    })
  }

  /** Asks whether the room has an owner; if so, only the pages the owner lets in are called. */
  async function findOwner() {
    const current = session
    held = []
    const owner = await roomOwner(roomId.value, () => current === session && location.reload())
    const created = owner
      ? await createPrivate({
          room: roomId.value,
          owner,
          connect: connectPeer,
          disconnect: disconnectPeer,
          onChange: () => current === session && priv && (privateRoom.value = priv.view()),
        })
      : null
    if (current !== session) return
    priv = created
    privateRoom.value = created?.view() ?? null
    const events = held
    held = null
    events.forEach(event => event())
  }

  /** Owner of the room: lets a waiting page in. */
  function admit(id: string) {
    priv?.admit(id)
  }

  /** Goes to the wallet to log in as the owner of the room. */
  function login() {
    loginStart(roomId.value)
  }

  /** Shuffle: leaves the person we talk to and waits for another one. */
  function next() {
    shuffle?.next()
  }

  /** Rebuilds the participant list; a participant's stream object only changes with its tracks. */
  function publishParticipants() {
    const list: Participant[] = []
    peers.forEach((peer, id) => {
      list.push({
        id,
        name: CLIENT_NAME,
        label: participantLabel(id, CLIENT_NAME),
        state: peer.state.remoteMedia,
        stream: peer.state.stream,
        hasVideo: !!peer.state.videoTrack,
      })
    })
    participants.value = list
    if (activeSpeakerId.value && !peers.has(activeSpeakerId.value)) activeSpeakerId.value = null
  }

  // ---- Active speaker -------------------------------------------------------------------------

  async function pollAudioLevels() {
    const current = session
    const levels: Record<string, number> = {}
    await Promise.all([...peers].map(async ([id, peer]) => {
      if (peer.state.audioTrack) levels[id] = await peer.audioLevel()
    }))
    if (current !== session) return
    audioLevels.value = levels

    let loudest: string | null = null
    let max = SPEAKER_THRESHOLD
    for (const [id, level] of Object.entries(levels)) {
      if (level > max && peers.get(id)?.state.remoteMedia.audio !== false) {
        loudest = id
        max = level
      }
    }
    const now = performance.now()
    if (loudest) {
      activeSpeakerId.value = loudest
      speakerSince = now
    } else if (activeSpeakerId.value && now - speakerSince > SPEAKER_HOLD_MS) {
      activeSpeakerId.value = null
    }
  }

  // ---- Chat and remote media ------------------------------------------------------------------

  /** To everyone, on the data channel of each call. */
  function sendMessage(text: string) {
    const trimmed = text.trim()
    if (!joined.value || !trimmed) return false
    peers.forEach(peer => peer.sendChat(trimmed))
    messages.value.push({ id: nextMessageId++, text: trimmed, timestamp: Date.now(), isLocal: true })
    return true
  }

  function toggleRemoteAudio() {
    remoteAudioMuted.value = !remoteAudioMuted.value
    peers.forEach(peer => peer.setRemoteEnabled('audio', !remoteAudioMuted.value))
  }

  function toggleRemoteVideo() {
    remoteVideoHidden.value = !remoteVideoHidden.value
    peers.forEach(peer => peer.setRemoteEnabled('video', !remoteVideoHidden.value))
  }

  // ---- Room -----------------------------------------------------------------------------------

  function join(roomName: string, withE2ee: boolean) {
    if (inRoom.value || !roomName.trim()) return
    roomId.value = roomName.trim()
    e2ee.value = withE2ee
    inRoom.value = true
    mediaReady = media.start()
    room = createRoom(TOPIC + roomId.value, {
      onPeer,
      onMessage,
      onPeerLeft,
      onFull: () => {},
      onOffline: () => {
        leave()
        emit({ type: 'error', message: "Can't reach the LIF network." })
      },
    })
    participantId.value = room.id
    if (roomId.value === SHUFFLE_ROOM) shuffle = createShuffle({ id: room.id, connect: connectPeer, disconnect: disconnectPeer })
    else findOwner()
    joined.value = true
    speakerTimer = setInterval(pollAudioLevels, SPEAKER_POLL_MS)
  }

  function leave() {
    if (!inRoom.value) return
    session++
    shuffle?.close()
    shuffle = null
    priv = null
    held = null
    privateRoom.value = null
    room?.close()
    room = null

    inRoom.value = false
    joined.value = false
    participantId.value = ''
    const old = [...peers.values()]
    peers.clear()
    old.forEach(peer => peer.close())
    publishParticipants()
    audioLevels.value = {}
    activeSpeakerId.value = null

    media.stop()
    if (speakerTimer) clearInterval(speakerTimer)
    speakerTimer = null

    messages.value = []
    remoteAudioMuted.value = false
    remoteVideoHidden.value = false
  }

  const {
    micOn, cameraOn, sharing, effects, effectsStatus, mirrorLocal, cameraCount, micLevel, localStream, canShareScreen, canShareFile,
    toggleMic, toggleCamera, switchCamera, shareScreen, shareFile, stopSharing, setEffects,
  } = media

  return {
    // state
    roomId: readonly(roomId), e2ee: readonly(e2ee), inRoom: readonly(inRoom), joined: readonly(joined),
    participantId: readonly(participantId), selfLabel, phase, shuffling, privateRoom, canMakePrivate, messages,
    participants, audioLevels, activeSpeakerId: readonly(activeSpeakerId),
    micOn, micLevel, cameraOn, remoteAudioMuted, remoteVideoHidden, sharing, effects, effectsStatus, mirrorLocal, cameraCount,
    localStream, canShareScreen, canShareFile,
    // actions
    join, leave, next, admit, login, toggleMic, toggleCamera, switchCamera, toggleRemoteAudio, toggleRemoteVideo,
    shareScreen, shareFile, stopSharing, setEffects, sendMessage, onEvent,
  }
}

export type GroupCall = ReturnType<typeof createGroupCall>

let instance: GroupCall | null = null

/** The group call of this tab; nothing connects until join(). */
export function useGroupCall(): GroupCall {
  instance ??= createGroupCall()
  return instance
}
