// A room is an address: /john is the room "john". Anyone who opens the address is in the room.

/** Room names are a-z 0-9 _ -: upper case becomes lower case, anything else is dropped. */
export function roomName(text: string) {
  return text.toLowerCase().replace(/[^a-z0-9_-]/g, '')
}

/** The room of the page's address; empty at the root. */
export function roomFromUrl() {
  return roomName(decodeURIComponent(location.pathname.split('/')[1] ?? ''))
}

export function roomPath(room: string) {
  return `/${room}`
}

/** What to send to someone to bring them into the room. */
export function roomLink(room: string) {
  return location.origin + roomPath(room)
}
