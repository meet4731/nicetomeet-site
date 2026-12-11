/* The service worker for nicetomeet.dev: after one visit online, the whole site opens with no connection.

   How each kind of request is answered:
   - the page itself (/)             network first; the saved copy only if the network fails
   - /assets/* (hashed, immutable)   saved copy first; fetched and saved if missing
   - other files on this site        saved copy at once, refreshed in the background for next time
   - Google Fonts                    the stylesheet like "other files"; the font files like /assets/*
   - everything else                 left alone (not handled, never saved)

   On install the worker reads precache.json, the list of built files that vite.config.ts writes, and saves
   every file in it, so rooms that were never opened work offline too. On activate it deletes saved files that
   are no longer in that list.

   The build also appends a "// build <id>" line to the copy of this file that gets published. That changed
   byte is what makes a browser install the worker again after a publish, so do not remove that step.

   To switch all of this off on the live site, publish a sw.js that only unregisters itself:
     self.addEventListener('install', () => self.skipWaiting())
     self.addEventListener('activate', (e) => e.waitUntil(self.registration.unregister()))
*/

const SITE = 'nicetomeet-site-v1'
const FONTS = 'nicetomeet-fonts-v1'
const META = 'nicetomeet-meta-v1'

const SCOPE = self.registration.scope
const SCOPE_PATH = new URL(SCOPE).pathname
const PAGE = SCOPE
const FONT_SHEETS = 'https://fonts.googleapis.com'
const FONT_FILES = 'https://fonts.gstatic.com'

// Only whole, successful answers from this site are ever saved.
const good = (response) => Boolean(response) && response.ok && response.type === 'basic' && !response.redirected
const isAsset = (path) => path.startsWith('assets/')
// Saved copies are matched by address alone: these are static files, so a Vary header on them means nothing here.
const ANY = { ignoreVary: true }

async function readMeta(key) {
  try {
    const hit = await (await caches.open(META)).match(SCOPE + '__meta/' + key)
    return hit ? await hit.json() : null
  } catch {
    return null
  }
}

async function writeMeta(key, value) {
  const cache = await caches.open(META)
  await cache.put(SCOPE + '__meta/' + key, new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } }))
}

// Runs `task` over `items`, a few at a time.
async function inBatches(items, size, task) {
  let next = 0
  const run = async () => {
    while (next < items.length) await task(items[next++])
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, run))
}

/* ---------- install: save everything in precache.json ---------- */

async function precache() {
  const answer = await fetch(SCOPE + 'precache.json', { cache: 'no-store' })
  if (!answer.ok) throw new Error('precache.json: ' + answer.status)
  const list = await answer.json()
  if (!list || typeof list.files !== 'object' || !('index.html' in list.files)) throw new Error('precache.json: unexpected shape')

  const cache = await caches.open(SITE)
  // `held` records which revision of each file the cache already has, so a new publish only downloads what changed.
  const held = (await readMeta('held')) ?? {}
  const paths = Object.keys(list.files)

  const save = async (path) => {
    const url = path === 'index.html' ? PAGE : SCOPE + path
    const revision = list.files[path]
    if (held[path] === revision && (await cache.match(url, ANY))) return
    // Hashed files never change, so the browser's own cache may answer. Everything else is checked with the server.
    const response = await fetch(url, { cache: isAsset(path) ? 'default' : 'no-cache' })
    if (!good(response)) throw new Error(path + ': ' + response.status)
    await cache.put(url, response)
    held[path] = revision
  }

  try {
    // The page and its code must all arrive, or this install is abandoned and the site carries on as before.
    await inBatches(paths.filter((path) => path === 'index.html' || isAsset(path)), 6, save)
    // Pictures and the CV: one failure must not cost the rest. A missed file is saved later, when it is first asked for.
    await inBatches(paths.filter((path) => path !== 'index.html' && !isAsset(path)), 4, (path) => save(path).catch(() => save(path)).catch(() => {}))
  } finally {
    await writeMeta('held', held).catch(() => {})
  }

  await precacheFonts(Array.isArray(list.fonts) ? list.fonts : []).catch(() => {})
  await writeMeta('list', list)
}

// The font files a Google Fonts stylesheet names for ordinary Latin text (it also lists Cyrillic, Vietnamese and so on,
// which the site does not use; any of those a page does ask for is saved when it is fetched).
function latinFontFiles(css) {
  const files = []
  for (const block of css.match(/@font-face\s*{[^}]*}/g) ?? []) {
    const range = /unicode-range:\s*([^;}]+)/i.exec(block)
    if (range && !/U\+0000-00FF/i.test(range[1])) continue
    const source = /url\(\s*["']?(https:\/\/fonts\.gstatic\.com\/[^"')\s]+)/i.exec(block)
    if (source) files.push(source[1])
  }
  return files
}

async function precacheFonts(sheets) {
  const cache = await caches.open(FONTS)
  for (const sheet of sheets) {
    try {
      const href = new URL(sheet).href
      if (!href.startsWith(FONT_SHEETS + '/')) continue
      const response = await fetch(href, { mode: 'cors', credentials: 'omit' })
      if (!response.ok) continue
      const css = await response.clone().text()
      await cache.put(href, response)
      await inBatches(latinFontFiles(css), 4, async (file) => {
        if (await cache.match(file, ANY)) return
        const font = await fetch(file, { mode: 'cors', credentials: 'omit' })
        if (font.ok) await cache.put(file, font)
      })
    } catch {
      // Fonts are a nicety: the site falls back to system type without them.
    }
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()))
})

/* ---------- activate: drop what the new list no longer names ---------- */

async function tidy() {
  const names = await caches.keys()
  await Promise.all(names.filter((name) => name.startsWith('nicetomeet-') && ![SITE, FONTS, META].includes(name)).map((name) => caches.delete(name)))

  const list = await readMeta('list')
  // Without a list there is no telling what is stale, so nothing is deleted.
  if (list && typeof list.files === 'object') {
    const keep = new Set(Object.keys(list.files).map((path) => (path === 'index.html' ? PAGE : SCOPE + path)))
    const cache = await caches.open(SITE)
    for (const request of await cache.keys()) if (!keep.has(request.url)) await cache.delete(request)
    const held = (await readMeta('held')) ?? {}
    for (const path of Object.keys(held)) if (!(path in list.files)) delete held[path]
    await writeMeta('held', held)
  }

  // Font files that no saved stylesheet mentions any more (Google has moved to a newer version of the font).
  const fonts = await caches.open(FONTS)
  const requests = await fonts.keys()
  const sheets = []
  for (const request of requests) {
    if (!request.url.startsWith(FONT_SHEETS + '/')) continue
    const hit = await fonts.match(request, ANY)
    if (hit) sheets.push(await hit.text())
  }
  if (sheets.length) {
    for (const request of requests) {
      if (request.url.startsWith(FONT_FILES + '/') && !sheets.some((css) => css.includes(request.url))) await fonts.delete(request)
    }
  }
}

self.addEventListener('activate', (event) => {
  event.waitUntil(tidy().catch(() => {}).then(() => self.clients.claim()))
})

/* ---------- fetch ---------- */

// The page: the network's answer whenever there is one, so a new publish shows at once.
async function pageFirstFromNetwork(event) {
  const cache = await caches.open(SITE)
  try {
    const response = await fetch(event.request)
    if (good(response)) {
      event.waitUntil(cache.put(PAGE, response.clone()).catch(() => {}))
      return response
    }
    if (response.status >= 500) return (await cache.match(PAGE, ANY)) ?? response
    return response
  } catch (error) {
    const saved = await cache.match(PAGE, ANY)
    if (saved) return saved
    throw error
  }
}

// Hashed files: a name never points at different contents, so the saved copy is always right.
async function savedFirst(event) {
  const cache = await caches.open(SITE)
  const saved = await cache.match(event.request.url, ANY)
  if (saved) return saved
  const response = await fetch(event.request)
  if (good(response)) event.waitUntil(cache.put(event.request.url, response.clone()).catch(() => {}))
  return response
}

// Pictures and the CV: answer from the saved copy, and fetch a fresh one for next time.
async function savedThenRefreshed(event) {
  const url = event.request.url
  const cache = await caches.open(SITE)
  const saved = await cache.match(url, ANY)
  if (!saved) {
    const response = await fetch(event.request)
    if (good(response)) event.waitUntil(cache.put(url, response.clone()).catch(() => {}))
    return response
  }
  // 'no-cache' asks the server whether the file changed, so an old copy in the browser's cache cannot overwrite a newer one here.
  event.waitUntil(fetch(url, { cache: 'no-cache' }).then((response) => (good(response) ? cache.put(url, response) : undefined)).catch(() => {}))
  return saved
}

async function fontSheet(event) {
  const url = event.request.url
  const cache = await caches.open(FONTS)
  const saved = await cache.match(url, ANY)
  // The page asks for this stylesheet without CORS; asking with it gives an answer whose status can be read before saving.
  const fresh = fetch(url, { mode: 'cors', credentials: 'omit' }).then((response) => {
    if (response.ok) return cache.put(url, response.clone()).catch(() => {}).then(() => response)
    return response
  })
  if (!saved) return fresh
  event.waitUntil(fresh.catch(() => {}))
  return saved
}

async function fontFile(event) {
  const cache = await caches.open(FONTS)
  const saved = await cache.match(event.request.url, ANY)
  if (saved) return saved
  const response = await fetch(event.request)
  if (response.ok && response.type === 'cors') event.waitUntil(cache.put(event.request.url, response.clone()).catch(() => {}))
  return response
}

function handlerFor(request) {
  if (request.method !== 'GET' || request.headers.has('range')) return null
  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') return null
  const url = new URL(request.url)

  if (url.origin === FONT_SHEETS) return fontSheet
  if (url.origin === FONT_FILES) return fontFile
  if (url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE_PATH)) return null

  const path = url.pathname.slice(SCOPE_PATH.length)
  if (path === 'sw.js' || path === 'precache.json') return null
  if (path === '' || path === 'index.html') return request.mode === 'navigate' ? pageFirstFromNetwork : null
  if (isAsset(path)) return savedFirst
  return savedThenRefreshed
}

self.addEventListener('fetch', (event) => {
  const handler = handlerFor(event.request)
  if (!handler) return
  event.respondWith(
    handler(event).catch((error) => {
      // If the worker's own logic stumbled, the plain network answer is still better than none. Offline, that fails too.
      if (typeof navigator !== 'undefined' && navigator.onLine === false) throw error
      return fetch(event.request)
    }),
  )
})

// build c6f036399b1efe1c
