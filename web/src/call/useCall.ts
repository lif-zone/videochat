import { computed, ref, shallowRef } from 'vue'
import { createLocalMedia } from './media'
import { createPeer, type Peer } from './peer'
import { createRoom, type Room, type RoomPeer } from './room'
import { DEFAULT_REMOTE_MEDIA, type CallEvent, type ChatMessage, type MediaState, type Phase } from './types'

export type { CallEvent, ChatMessage, EffectsStatus, MediaState, Phase, Sharing } from './types'

// 1:1 call with no server: the two pages meet in a lifnet room (room.ts) and call each other
// (peer.ts); media goes peer to peer.

const TOPIC = 'videochat/'

export function randomRoomId() {
  return String(Math.floor(100000 + Math.random() * 900000))
}

function createCall() {
  // ---- Reactive state -------------------------------------------------------------------------

  const roomId = ref(randomRoomId())
  const e2ee = ref(false)
  const inRoom = ref(false)
  const negotiating = ref(false)
  const peersConnected = ref(false)
  const dataChannelReady = ref(false)
  const messages = ref<ChatMessage[]>([])

  const remoteAudioMuted = ref(false)
  /** Local only, the remote is not notified */
  const remoteVideoHidden = ref(false)

  const remoteMedia = ref<MediaState>({ ...DEFAULT_REMOTE_MEDIA })
  const remoteSnapshot = ref<string | null>(null)
  const remoteAudioLevel = ref(0)

  const remoteStream = shallowRef<MediaStream | null>(null)

  const phase = computed<Phase>(() => {
    if (!inRoom.value) return 'idle'
    if (peersConnected.value) return 'connected'
    return negotiating.value ? 'connecting' : 'waiting'
  })
  const showRemotePlaceholder = computed(() =>
    peersConnected.value && (remoteVideoHidden.value || !remoteMedia.value.video))

  const listeners = new Set<(event: CallEvent) => void>()
  function onEvent(listener: (event: CallEvent) => void) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  function emit(event: CallEvent) {
    listeners.forEach(listener => listener(event))
  }

  // ---- Connection internals -------------------------------------------------------------------

  let room: Room | null = null
  /** The other page of the room and the call with it. */
  let link: RoomPeer | null = null
  let peer: Peer | null = null
  let nextMessageId = 1

  /** Camera, microphone, sharing and effects; we only hand it our senders. */
  const media = createLocalMedia({
    inCall: () => inRoom.value,
    videoSenders: () => [peer?.videoSender()].filter(s => !!s),
    audioSenders: () => [peer?.audioSender()].filter(s => !!s),
    sendMediaState,
    emit,
  })
  let mediaReady: Promise<void> = Promise.resolve()

  const snapshotVideo = document.createElement('video')
  snapshotVideo.muted = true
  snapshotVideo.playsInline = true

  let snapshotTimer: ReturnType<typeof setInterval> | null = null
  let audioLevelTimer: ReturnType<typeof setInterval> | null = null

  // ---- Room and peer --------------------------------------------------------------------------

  function onPeer(roomPeer: RoomPeer) {
    link = roomPeer
    peer = createPeer({
      media,
      mediaReady: () => mediaReady,
      e2ee: e2ee.value,
      offering: room!.id < roomPeer.id,
      send: roomPeer.send,
      remoteEnabled: kind => (kind === 'audio' ? !remoteAudioMuted.value : !remoteVideoHidden.value),
      onChange: () => link === roomPeer && publishPeer(),
      onConnected: () => emit({ type: 'peer-joined' }),
      onLost: () => emit({ type: 'peer-left' }),
      onChat: text => messages.value.push({ id: nextMessageId++, text, timestamp: Date.now(), isLocal: false }),
    })
  }

  function onPeerLeft(roomPeer: RoomPeer) {
    if (link !== roomPeer) return
    const wasConnected = peersConnected.value
    closePeer()
    if (wasConnected) emit({ type: 'peer-left' })
  }

  function closePeer() {
    const old = peer
    link = peer = null
    old?.close()
    publishPeer()
  }

  /** The state of the peer, for the views. */
  function publishPeer() {
    const state = peer?.state
    negotiating.value = !!state?.negotiating
    peersConnected.value = !!state?.connected
    // A new chat starts empty.
    if (state?.chatReady && !dataChannelReady.value) messages.value = []
    dataChannelReady.value = !!state?.chatReady
    remoteMedia.value = state?.remoteMedia ?? { ...DEFAULT_REMOTE_MEDIA }
    const stream = state?.stream ?? null
    if (stream !== remoteStream.value) {
      remoteStream.value = stream
      snapshotVideo.srcObject = stream
      if (stream) snapshotVideo.play().catch(() => {})
    }
    if (!state?.connected) {
      remoteSnapshot.value = null
      remoteAudioLevel.value = 0
    }
  }

  function sendMediaState() {
    if (inRoom.value) peer?.sendMediaState()
  }

  function sendMessage(text: string) {
    const trimmed = text.trim()
    if (!trimmed || !peer?.sendChat(trimmed)) return false
    messages.value.push({ id: nextMessageId++, text: trimmed, timestamp: Date.now(), isLocal: true })
    return true
  }

  function ensureChat() {
    return peer?.ensureChat()
  }

  // ---- Remote media ---------------------------------------------------------------------------

  function toggleRemoteAudio() {
    remoteAudioMuted.value = !remoteAudioMuted.value
    peer?.setRemoteEnabled('audio', !remoteAudioMuted.value)
  }

  function toggleRemoteVideo() {
    remoteVideoHidden.value = !remoteVideoHidden.value
    peer?.setRemoteEnabled('video', !remoteVideoHidden.value)
  }

  /** Keeps a tiny copy of the last non-black remote frame for the blurred "video off" backdrop. */
  function captureRemoteSnapshot() {
    if (showRemotePlaceholder.value) return
    const video = snapshotVideo
    if (video.readyState < 2 || !video.videoWidth) return
    const width = 36
    const height = Math.max(1, Math.round(width * video.videoHeight / video.videoWidth))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return
    ctx.drawImage(video, 0, 0, width, height)
    const pixels = ctx.getImageData(0, 0, width, height).data
    let luma = 0
    for (let i = 0; i < pixels.length; i += 4) {
      luma += 0.299 * pixels[i]! + 0.587 * pixels[i + 1]! + 0.114 * pixels[i + 2]!
    }
    // Disabled tracks render black; keep the last real picture instead.
    if (luma / (pixels.length / 4) < 16) return
    remoteSnapshot.value = canvas.toDataURL('image/jpeg', 0.7)
  }

  /** Remote audioLevel (0..1) drives the avatar ring; only polled while the placeholder is visible. */
  async function pollRemoteAudioLevel() {
    const current = peer
    if (!current || !showRemotePlaceholder.value || remoteAudioMuted.value) {
      remoteAudioLevel.value = 0
      return
    }
    const level = await current.audioLevel()
    if (current === peer) remoteAudioLevel.value = level
  }

  // ---- Room -----------------------------------------------------------------------------------

  function join() {
    roomId.value = roomId.value.trim()
    if (!roomId.value || inRoom.value) return
    inRoom.value = true
    mediaReady = media.start()
    room = createRoom(TOPIC + roomId.value, {
      onPeer,
      onMessage: (roomPeer, message) => link === roomPeer && peer?.handleMessage(message),
      onPeerLeft,
      onFull: () => fail('That room already has two people in it.'),
      onOffline: () => fail("Can't reach the LIF network."),
    }, 1)
    snapshotTimer = setInterval(captureRemoteSnapshot, 500)
    audioLevelTimer = setInterval(pollRemoteAudioLevel, 250)
  }

  function fail(message: string) {
    leave()
    emit({ type: 'error', message })
  }

  function leave() {
    if (!inRoom.value) return
    room?.close()
    room = null
    inRoom.value = false
    closePeer()
    media.stop()

    if (snapshotTimer) clearInterval(snapshotTimer)
    if (audioLevelTimer) clearInterval(audioLevelTimer)
    snapshotTimer = audioLevelTimer = null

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
    roomId, e2ee, inRoom, phase, peersConnected, dataChannelReady, messages,
    micOn, micLevel, cameraOn, remoteAudioMuted, remoteVideoHidden, sharing, effects, effectsStatus, mirrorLocal, cameraCount,
    remoteMedia, remoteSnapshot, remoteAudioLevel, showRemotePlaceholder,
    localStream, remoteStream,
    canShareScreen, canShareFile,
    // actions
    join, leave, toggleMic, toggleCamera, switchCamera, toggleRemoteAudio, toggleRemoteVideo,
    shareScreen, shareFile, stopSharing, setEffects, sendMessage, ensureChat, onEvent,
  }
}

export type Call = ReturnType<typeof createCall>

let instance: Call | null = null

/** The one 1:1 call of this tab; nothing connects until join(). */
export function useCall(): Call {
  instance ??= createCall()
  return instance
}