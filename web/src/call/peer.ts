import { fromBase64, toBase64 } from '@/e2ee'
import { createFrameCrypto } from './frameCrypto'
import { preferVp8, type LocalMedia } from './media'
import { DEFAULT_REMOTE_MEDIA, type MediaState } from './types'

// The call with one other page of the room: a peer connection for the media and a data channel
// for the chat, negotiated by messages over the room's link to that page (see room.ts).
// A 1:1 call has one of these, a group call one per participant.

const ICE_SERVERS: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }]
const DATA_CHANNEL_LABEL = 'MyApp Channel'

type PeerMessage =
  | { type: 'offer'; sdp: string; restart?: boolean }
  | { type: 'answer'; sdp: string }
  | { type: 'candidate'; candidate: RTCIceCandidateInit }
  | { type: 'encryption key'; key: string }
  | { type: 'encryption key received' }
  | { type: 'media state'; state: Partial<MediaState> }

export interface PeerHooks {
  media: LocalMedia
  /** Resolves when the camera and microphone have been asked for. */
  mediaReady: () => Promise<void>
  e2ee: boolean
  /** We make the offer; the other side decides the opposite (the smaller room id offers). */
  offering: boolean
  send: (message: object) => void
  /** Whether what we receive of this kind plays; applied to a track as it arrives. */
  remoteEnabled: (kind: 'audio' | 'video') => boolean
  /** Anything of the state below changed. */
  onChange: () => void
  onConnected: () => void
  /** The connection was up and dropped; a new one is being made. */
  onLost: () => void
  onChat: (text: string) => void
  /** A private room (private.ts): our certificate, and the fingerprint of the one the other side must have. */
  certificate?: RTCCertificate
  remoteFingerprint?: string
}

/** Whether every certificate fingerprint of a session description is this one. */
function sdpHasFingerprint(sdp: string, fingerprint: string) {
  const found = [...sdp.matchAll(/^a=fingerprint:(.*)$/gim)].map(match => match[1]!.trim().toUpperCase())
  return found.length > 0 && found.every(line => line === `SHA-256 ${fingerprint}`)
}

export function createPeer(hooks: PeerHooks) {
  const { media } = hooks
  const frameCrypto = createFrameCrypto()
  if (hooks.e2ee) frameCrypto.start()

  let pc: RTCPeerConnection | null = null
  let dataChannel: RTCDataChannel | null = null
  let pendingCandidates: RTCIceCandidateInit[] = []
  let closed = false

  /** Read by the engine after onChange(). */
  const state = {
    negotiating: false,
    connected: false,
    chatReady: false,
    remoteMedia: { ...DEFAULT_REMOTE_MEDIA } as MediaState,
    audioTrack: null as MediaStreamTrack | null,
    videoTrack: null as MediaStreamTrack | null,
    /** Everything received; a new object only when its tracks change. */
    stream: null as MediaStream | null,
  }

  if (hooks.offering) start()

  // ---- Negotiation ----------------------------------------------------------------------------

  async function start() {
    await hooks.mediaReady()
    if (closed) return
    reset()
    if (hooks.e2ee) {
      const material = await frameCrypto.generateKey()
      // Null: the call ended while the key was being derived.
      if (!material || closed) return
      // The link keeps the order, so the key reaches the peer before the offer.
      hooks.send({ type: 'encryption key', key: toBase64(material) })
    }
    const current = pc = createPeerConnection(true)
    applyE2EECodecPreferences()
    // Negotiated with the first offer: opening the chat later must not renegotiate the call.
    createChatChannel()
    try {
      const offer = await current.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true })
      if (current !== pc) return
      await current.setLocalDescription(offer)
      updateCodecMap()
      hooks.send({ type: 'offer', sdp: offer.sdp, restart: true })
    } catch (error) {
      if (current === pc) console.error('Failed to start the call:', error)
    }
  }

  function handleMessage(message: PeerMessage) {
    switch (message.type) {
      case 'offer':
        onOffer(message.sdp, !!message.restart)
        break
      case 'answer':
        onAnswer(message.sdp)
        break
      case 'candidate':
        onRemoteCandidate(message.candidate)
        break
      case 'encryption key':
        onEncryptionKey(message.key)
        break
      case 'media state':
        state.remoteMedia = {
          audio: message.state?.audio ?? DEFAULT_REMOTE_MEDIA.audio,
          video: message.state?.video ?? DEFAULT_REMOTE_MEDIA.video,
          screen: message.state?.screen ?? DEFAULT_REMOTE_MEDIA.screen,
        }
        hooks.onChange()
        break
    }
  }

  /** @param restart A new call (the first, or after the connection dropped), not a renegotiation. */
  async function onOffer(sdp: string, restart: boolean) {
    // Candidates of this offer can be here already, while our camera is still starting.
    const candidates = pendingCandidates
    if (!trusted(sdp)) return
    await hooks.mediaReady()
    if (closed) return
    if (restart && pc) {
      reset()
      pendingCandidates = candidates
    }
    const current = pc ??= createPeerConnection(false)
    try {
      await current.setRemoteDescription({ type: 'offer', sdp })
      if (current !== pc) return
      prepareVideoSender(current)
      await addPendingCandidates(current)
      applyE2EECodecPreferences()
      const answer = await current.createAnswer()
      if (current !== pc) return
      await current.setLocalDescription(answer)
      updateCodecMap()
      hooks.send({ type: 'answer', sdp: answer.sdp })
    } catch (error) {
      if (current === pc) console.error('Failed to answer the call:', error)
    }
  }

  /** The browser makes sure the other side holds the certificate its description names. */
  function trusted(sdp: string) {
    return !hooks.remoteFingerprint || sdpHasFingerprint(sdp, hooks.remoteFingerprint)
  }

  async function onAnswer(sdp: string) {
    const current = pc
    if (!current || !trusted(sdp)) return
    try {
      await current.setRemoteDescription({ type: 'answer', sdp })
      if (current !== pc) return
      await addPendingCandidates(current)
      updateCodecMap()
    } catch (error) {
      if (current === pc) console.error('Failed to apply the answer:', error)
    }
  }

  async function onRemoteCandidate(candidate: RTCIceCandidateInit) {
    // Candidates can beat the offer here, for example while our camera is still starting.
    if (!pc || !pc.remoteDescription) {
      pendingCandidates.push(candidate)
      return
    }
    await pc.addIceCandidate(candidate).catch(error => console.warn('Ignored ICE candidate:', error))
  }

  async function addPendingCandidates(current: RTCPeerConnection) {
    const candidates = pendingCandidates
    pendingCandidates = []
    for (const candidate of candidates) {
      await current.addIceCandidate(candidate).catch(error => console.warn('Ignored ICE candidate:', error))
    }
  }

  async function onEncryptionKey(key: string) {
    if (!hooks.e2ee) return
    let material: ArrayBuffer
    try {
      material = fromBase64(key)
    } catch {
      console.error('Received an invalid encryption key')
      return
    }
    await frameCrypto.setKey(material)
    hooks.send({ type: 'encryption key received' })
  }

  function sendMediaState() {
    hooks.send({ type: 'media state', state: media.mediaState() })
  }

  // ---- Peer connection ------------------------------------------------------------------------

  /** @param offering We make the offer; otherwise the remote offer brings the m-lines. */
  function createPeerConnection(offering: boolean) {
    const current = new RTCPeerConnection({ iceServers: ICE_SERVERS, certificates: hooks.certificate && [hooks.certificate] })
    state.negotiating = true
    hooks.onChange()

    for (const track of [media.micTrack(), media.outgoingVideoTrack()]) {
      if (track) current.addTrack(track, media.sendStream())
    }
    // Without a camera, still offer to send video, so one that opens later only replaces the track.
    if (offering && !media.outgoingVideoTrack()) {
      current.addTransceiver('video', { direction: 'sendrecv', streams: [media.sendStream()] })
    }

    // Events of a replaced connection must not touch the current one.
    current.onicecandidate = event => {
      if (current === pc && event.candidate) {
        hooks.send({ type: 'candidate', candidate: event.candidate.toJSON() })
      }
    }

    current.onconnectionstatechange = () => {
      if (current !== pc) return
      if (current.connectionState === 'connected') {
        const first = !state.connected
        state.connected = true
        hooks.onChange()
        sendMediaState()
        if (first) hooks.onConnected()
      } else if (current.connectionState === 'disconnected' || current.connectionState === 'failed') {
        lost()
      }
    }

    current.ontrack = event => {
      if (current !== pc) return
      const kind = event.track.kind
      if (kind !== 'video' && kind !== 'audio') return
      if (hooks.e2ee) frameCrypto.attach(event.receiver, 'decrypt', kind)
      event.track.enabled = hooks.remoteEnabled(kind)
      if (kind === 'video') state.videoTrack = event.track
      else state.audioTrack = event.track
      publishStream()
    }

    current.ondatachannel = event => {
      if (current !== pc) return
      dataChannel = event.channel
      initDataChannelEvents(event.channel)
    }

    attachCryptors(current)
    return current
  }

  /** Every sender (with a track or not yet) and receiver gets its cryptor before media flows. */
  function attachCryptors(current: RTCPeerConnection) {
    if (!hooks.e2ee) return
    current.getTransceivers().forEach(transceiver => {
      const kind = transceiver.receiver.track.kind
      if (kind !== 'video' && kind !== 'audio') return
      frameCrypto.attach(transceiver.sender, 'encrypt', kind)
      frameCrypto.attach(transceiver.receiver, 'decrypt', kind)
    })
  }

  /**
   * Answering without a camera: the offer's video m-line came in receive-only on our side; answer
   * that we send too (nothing until a camera opens), so a camera later only replaces the track.
   */
  function prepareVideoSender(current: RTCPeerConnection) {
    current.getTransceivers().forEach(transceiver => {
      // Our own addTrack() transceivers are sendrecv already.
      if (transceiver.receiver.track.kind !== 'video' || transceiver.mid === null || transceiver.direction !== 'recvonly') return
      transceiver.direction = 'sendrecv'
      transceiver.sender.setStreams?.(media.sendStream())
      // A camera that opened while the offer was being applied had no sender to go to yet.
      const track = media.outgoingVideoTrack()
      if (track && !transceiver.sender.track) {
        transceiver.sender.replaceTrack(track).catch(error => console.warn('Video track not attached:', error))
      }
    })
    attachCryptors(current)
  }

  function publishStream() {
    const tracks = [state.audioTrack, state.videoTrack].filter((t): t is MediaStreamTrack => !!t)
    state.stream = tracks.length ? new MediaStream(tracks) : null
    hooks.onChange()
  }

  /** Closes the connection; the link to the page stays. */
  function reset() {
    pendingCandidates = []
    if (dataChannel) {
      dataChannel.close()
      dataChannel = null
    }
    if (pc) {
      pc.close()
      pc = null
    }
    state.negotiating = false
    state.connected = false
    state.chatReady = false
    state.remoteMedia = { ...DEFAULT_REMOTE_MEDIA }
    state.audioTrack = state.videoTrack = null
    publishStream()
  }

  /** The connection dropped while the page is still in the room: the offering side calls again. */
  function lost() {
    const wasConnected = state.connected
    reset()
    if (wasConnected) hooks.onLost()
    if (hooks.offering) start()
  }

  /** The current video sender; source switches replace its track instead of renegotiating. */
  function videoSender() {
    const transceivers = pc?.getTransceivers().filter(t => t.receiver.track.kind === 'video') ?? []
    return (transceivers.find(t => t.sender.track) ?? transceivers.find(t => t.currentDirection !== 'recvonly'))?.sender
  }

  function audioSender() {
    return pc?.getSenders().find(s => s.track?.kind === 'audio')
  }

  // ---- E2EE -----------------------------------------------------------------------------------

  function applyE2EECodecPreferences() {
    if (!hooks.e2ee || !pc) return
    preferVp8(pc.getTransceivers())
  }

  function updateCodecMap() {
    if (!hooks.e2ee || !pc) return
    frameCrypto.updateCodecMap(pc.localDescription?.sdp, pc.remoteDescription?.sdp)
  }

  // ---- Chat -----------------------------------------------------------------------------------

  function createChatChannel() {
    dataChannel = pc!.createDataChannel(DATA_CHANNEL_LABEL)
    initDataChannelEvents(dataChannel)
  }

  function initDataChannelEvents(channel: RTCDataChannel) {
    const setReady = (ready: boolean) => {
      if (channel !== dataChannel) return
      state.chatReady = ready
      hooks.onChange()
    }
    channel.onopen = () => setReady(true)
    channel.onerror = () => setReady(false)
    channel.onclose = () => {
      if (channel !== dataChannel) return
      setReady(false)
      // The other side closed its connection; ICE takes several seconds to notice on its own.
      if (state.connected) lost()
    }
    channel.onmessage = event => hooks.onChat(String(event.data))
  }

  /** Only needed with a peer that answered our call without a data channel in its offer. */
  async function ensureChat() {
    if (dataChannel || !state.connected || !pc) return
    createChatChannel()
    const current = pc
    const offer = await current.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true })
    if (current !== pc) return
    await current.setLocalDescription(offer)
    updateCodecMap()
    hooks.send({ type: 'offer', sdp: offer.sdp })
  }

  function sendChat(text: string) {
    if (!state.chatReady || !dataChannel) return false
    dataChannel.send(text)
    return true
  }

  // ---- Remote media ---------------------------------------------------------------------------

  function setRemoteEnabled(kind: 'audio' | 'video', enabled: boolean) {
    const track = kind === 'audio' ? state.audioTrack : state.videoTrack
    if (track) track.enabled = enabled
  }

  /** Remote audioLevel (0..1), from the stats of what we receive. */
  async function audioLevel() {
    let level = 0
    const stats = await pc?.getStats().catch(() => null)
    stats?.forEach(report => {
      if (report.type === 'inbound-rtp' && report.kind === 'audio') level = report.audioLevel ?? 0
    })
    return level
  }

  function close() {
    closed = true
    reset()
    frameCrypto.stop()
  }

  return { state, handleMessage, sendMediaState, ensureChat, sendChat, setRemoteEnabled, audioLevel, videoSender, audioSender, close }
}

export type Peer = ReturnType<typeof createPeer>
