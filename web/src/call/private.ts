import { lifnet } from 'lif-kernel/lifnet'
import { domain_name_valid } from 'lif-wallet/domain_name.js'
import { login_verify, wallet_request, wallet_response, type LoginResult } from 'lif-wallet/login.js'
import { fromBase64, toBase64 } from '@/e2ee'
import type { RoomPeer } from './room'
import { SHUFFLE_ROOM } from './shuffle'

// A private room: a room whose name is a registered LIF name (the key dns/<room> of the LIF KV).
// The address that holds the name is the owner. Everyone else waits until the owner lets them in.
//
// There is no server to keep a guest out, so each page keeps the rule itself:
// - The owner logs in with the wallet (lif-wallet/login.js): the wallet signs a text that names a
//   key of this page. The page signs with that key, so the wallet is asked once per login.
// - Every page has one WebRTC certificate. The owner signs its fingerprint and the fingerprints of
//   the pages it let in. A page calls only pages of that list, and the browser makes sure that the
//   other side of a call holds the certificate. A page that copies the owner's messages gets no call.

const WALLET_URL: string = import.meta.env?.VITE_WALLET_URL ?? 'https://wallet.pub.site/'
const KV_TOPIC = 'lifcoin/lif_kv'
const LOGIN_DAYS = 90
const DAY_MS = 24 * 60 * 60 * 1000
const OWNER_STORE = 'videochat.owner.'
const LOGIN_STORE = 'videochat.login.'
const KEY_ALG = { name: 'ECDSA', namedCurve: 'P-256' }
const SIGN_ALG = { name: 'ECDSA', hash: 'SHA-256' }

const utf8 = (text: string) => new TextEncoder().encode(text)

// ---- The owner of a room ----------------------------------------------------------------------

/** Whether the room's name can be registered: "shuffle" is ours, and a LIF name has no "_". */
export function canBePrivate(room: string) {
  return room !== SHUFFLE_ROOM && domain_name_valid(room)
}

/** What the name's own website shows: the name is taken for the room, with no website. */
const PARKED = { message: 'parked domain' }

/** Where the name of the room is registered. */
export function registerUrl(room: string) {
  const webapp = encodeURIComponent(JSON.stringify(PARKED))
  return `${WALLET_URL}get_domain?domain=${room}&webapp=${webapp}`
}

/** The address that holds the room's name; '' when nobody does; undefined when no answer came. */
async function ownerFetch(room: string): Promise<string | undefined> {
  const { ret, error } = await lifnet.call(KV_TOPIC, { key: `dns/${room}` })
  if (error) return
  const kv = JSON.parse(ret.result.body)
  return kv.not_found ? '' : kv.addr
}

/**
 * The owner address of a room, '' for a public room. The answer of the last visit is used at once
 * and checked in the background: onChange() when it is not true any more.
 */
export async function roomOwner(room: string, onChange: () => void) {
  if (!canBePrivate(room)) return ''
  const cached = localStorage.getItem(OWNER_STORE + room)
  const fresh = ownerFetch(room).then(owner => {
    if (owner !== undefined) localStorage.setItem(OWNER_STORE + room, owner)
    return owner
  })
  if (cached === null) return (await fresh) ?? ''
  fresh.then(owner => owner !== undefined && owner !== cached && onChange())
  return cached
}

// ---- Login ------------------------------------------------------------------------------------

interface StoredLogin { priv: JsonWebKey; pub: string; result?: LoginResult }

function loginStored(room: string): StoredLogin | null {
  return JSON.parse(localStorage.getItem(LOGIN_STORE + room) ?? 'null')
}

/** Goes to the wallet to log in as the owner of the room; the wallet returns to this address. */
export async function loginStart(room: string) {
  const pair = await crypto.subtle.generateKey(KEY_ALG, true, ['sign', 'verify'])
  const stored: StoredLogin = {
    priv: await crypto.subtle.exportKey('jwk', pair.privateKey),
    pub: toBase64(await crypto.subtle.exportKey('raw', pair.publicKey)),
  }
  localStorage.setItem(LOGIN_STORE + room, JSON.stringify(stored))
  wallet_request({
    method: 'login',
    params: {
      name: room,
      text: `Open the private room ${room}.`,
      key: stored.pub,
      expires: new Date(Date.now() + LOGIN_DAYS * DAY_MS).toISOString(),
    },
    wallet_url: WALLET_URL,
  })
}

/** Once, when the page loads: keeps the answer of the wallet to loginStart(). */
export function loginFinish(room: string) {
  const answer = wallet_response()
  const stored = loginStored(room)
  if (answer?.method !== 'login' || !answer.result || !stored) return
  localStorage.setItem(LOGIN_STORE + room, JSON.stringify({ ...stored, result: answer.result }))
}

/** Our login to the room, if the wallet signed it with the owner's address. */
async function loginGet(room: string, owner: string) {
  const stored = loginStored(room)
  if (stored?.result?.address !== owner) return null
  if (login_verify(stored.result, { origin: location.origin, name: room, key: stored.pub }).error) return null
  return {
    result: stored.result,
    pub: stored.pub,
    key: await crypto.subtle.importKey('jwk', stored.priv, KEY_ALG, false, ['sign']),
  }
}

// ---- The room ---------------------------------------------------------------------------------

/** What an owner signs with the key of its page: its certificate and the ones it let in. */
interface OwnerState {
  /** Counts up, so an older statement does not replace a newer one. */
  n: number
  fingerprint: string
  admitted: string[]
}

type PrivateMessage =
  /** From every page: its certificate. */
  | { type: 'private knock'; fingerprint: string }
  /** From an owner: its login, and its statement (JSON of OwnerState) signed with the page key. */
  | { type: 'private owner'; login: LoginResult; key: string; state: string; signature: string }
  /** "I am allowed to call you": a call starts when both sides said so. */
  | { type: 'private ready' }

export interface PrivateHooks {
  room: string
  /** The address that holds the room's name. */
  owner: string
  /** Start the call with this page, which must hold this certificate. */
  connect: (peer: RoomPeer, fingerprint: string) => void
  disconnect: (peer: RoomPeer) => void
  onChange: () => void
}

/** For the screen. */
export interface PrivateView {
  /** We are logged in as the owner. */
  owner: boolean
  /** We can talk: the owner, or let in by one. */
  admitted: boolean
  ownerHere: boolean
  /** Owner only: the room ids of the pages that wait to be let in. */
  waiting: string[]
}

interface Other {
  peer: RoomPeer
  /** The certificate it says it has. */
  fingerprint?: string
  /** Its checked statement, when it is an owner. */
  owner?: OwnerState
  /** It said it is allowed to call us, and we said so to it. */
  ready: boolean
  sentReady: boolean
  connected: boolean
}

export async function createPrivate(hooks: PrivateHooks) {
  const certificate = await RTCPeerConnection.generateCertificate(KEY_ALG)
  const fingerprint = certificate.getFingerprints().find(f => f.algorithm === 'sha-256')!.value!.toUpperCase()
  const login = await loginGet(hooks.room, hooks.owner)
  const others = new Map<string, Other>()
  /** Owner only: the certificates we let in. */
  const admitted = new Set<string>()
  let statements = 0

  /** Owner only: tells these pages who is in. */
  async function sendOwner(to: Other[]) {
    if (!login) return
    const state: OwnerState = { n: ++statements, fingerprint, admitted: [...admitted] }
    const text = JSON.stringify(state)
    const signature = toBase64(await crypto.subtle.sign(SIGN_ALG, login.key, utf8(text)))
    const message: PrivateMessage = { type: 'private owner', login: login.result, key: login.pub, state: text, signature }
    to.forEach(other => other.peer.send(message))
  }

  /** The statement of an owner message, if the owner's address logged this page key in and the key signed it. */
  async function ownerCheck(message: Extract<PrivateMessage, { type: 'private owner' }>): Promise<OwnerState | null> {
    try {
      if (message.login.address !== hooks.owner) return null
      if (login_verify(message.login, { origin: location.origin, name: hooks.room, key: message.key }).error) return null
      const key = await crypto.subtle.importKey('raw', fromBase64(message.key), KEY_ALG, false, ['verify'])
      const signed = await crypto.subtle.verify(SIGN_ALG, key, fromBase64(message.signature), utf8(message.state))
      return signed ? JSON.parse(message.state) : null
    } catch {
      return null
    }
  }

  const owners = () => [...others.values()].filter(other => other.owner)
  /** The owners that let us in. */
  const hosts = () => owners().filter(other => other.owner!.admitted.includes(fingerprint))

  /** The certificates of the pages we talk to. */
  function trusted() {
    const set = new Set<string>(login ? admitted : hosts().flatMap(other => other.owner!.admitted))
    for (const other of login ? owners() : hosts()) set.add(other.owner!.fingerprint)
    return set
  }

  function sync() {
    const set = trusted()
    for (const other of others.values()) {
      const theirs = other.owner?.fingerprint ?? other.fingerprint
      if (!theirs || !set.has(theirs)) continue
      if (!other.sentReady) {
        other.sentReady = true
        other.peer.send({ type: 'private ready' } satisfies PrivateMessage)
      }
      if (other.ready && !other.connected) {
        other.connected = true
        hooks.connect(other.peer, theirs)
      }
    }
    hooks.onChange()
  }

  function view(): PrivateView {
    return {
      owner: !!login,
      admitted: !!login || hosts().length > 0,
      ownerHere: !!login || owners().length > 0,
      waiting: !login ? [] : [...others.values()]
        .filter(other => other.fingerprint && !other.owner && !admitted.has(other.fingerprint))
        .map(other => other.peer.id),
    }
  }

  function onPeer(peer: RoomPeer) {
    const other: Other = { peer, ready: false, sentReady: false, connected: false }
    others.set(peer.id, other)
    peer.send({ type: 'private knock', fingerprint } satisfies PrivateMessage)
    sendOwner([other])
  }

  function onPeerLeft(peer: RoomPeer) {
    const other = others.get(peer.id)
    if (!other) return
    others.delete(peer.id)
    if (other.connected) hooks.disconnect(peer)
    if (other.fingerprint && admitted.delete(other.fingerprint)) sendOwner([...others.values()])
    sync()
  }

  /** @returns false if the message is not ours (it belongs to the call). */
  function onMessage(peer: RoomPeer, message: PrivateMessage) {
    const other = others.get(peer.id)
    if (!other || typeof message?.type !== 'string' || !message.type.startsWith('private ')) return false
    switch (message.type) {
      case 'private knock':
        other.fingerprint = String(message.fingerprint).toUpperCase()
        sync()
        break
      case 'private owner':
        ownerCheck(message).then(state => {
          if (!state || others.get(peer.id) !== other || (other.owner && other.owner.n >= state.n)) return
          other.owner = state
          sync()
        })
        break
      case 'private ready':
        other.ready = true
        sync()
        break
    }
    return true
  }

  /** Owner: lets a waiting page in. */
  async function admit(id: string) {
    const theirs = others.get(id)?.fingerprint
    if (!login || !theirs) return
    admitted.add(theirs)
    await sendOwner([...others.values()])
    sync()
  }

  return { certificate, view, onPeer, onPeerLeft, onMessage, admit }
}

export type Private = Awaited<ReturnType<typeof createPrivate>>
