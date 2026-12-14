/**
 * RESPALDO DEL ALMACÉN EN LA BÓVEDA DEL USUARIO, por partes y a la vista.
 *
 * Hasta 0.10.0 esto movía el almacén ENTERO en un mensaje (`exportThreads`/`importThreads`),
 * y el proxio corta los mensajes en 1 MB: pasado ese tamaño la sincronización dejaba de
 * caber, el error se tragaba en un `catch` vacío y el almacén seguía «solo en este
 * navegador» sin que nadie lo supiera. Ahora:
 *
 *   · Lee y escribe SIEMPRE en el navegador: responde al instante y sin conexión.
 *   · Lo que escribes sube a la bóveda por detrás, en tandas de menos de 1 MB. Si no
 *     sube, queda `pending` y se reintenta.
 *   · Para ponerse al día compara una huella por hilo y solo trabaja los que difieren:
 *     primero el índice (id y ts), después solo las entradas que faltan en cada lado.
 *   · Los borrados dejan lápida (`store/core.js`), así no vuelven desde otro aparato.
 *   · El estado se ve (`status`): al día, sincronizando, apagado y por qué, o el error.
 *
 * Nada de lo que viaja va en claro: `identity.vaultStore` lo cifra con la clave de contenido
 * del perfil, y sin esa clave falla (`no-content-key`) en vez de mandarlo a la vista.
 */
import { byteLength, PAGE_BYTES } from '../store/core.js'

/**
 * Tope de una tanda, de subida y de bajada. Al bajar se lo decimos a la bóveda (`maxBytes`): una
 * que todavía arma páginas de 400 KB rechazaba su propia respuesta («reply too big»).
 */
const PUSH_BYTES = PAGE_BYTES
/** Tope de la lista de ids de una petición de entradas. */
const REF_BYTES = 150_000
/** Una entrada sola más grande que esto no cabe por el proxio, ni sola (ver `PUSH_BYTES`). */
const MAX_ENTRY_BYTES = PUSH_BYTES
const FLUSH_DELAY_MS = 1500
/** Hilos de la identidad en el almacén de la bóveda: no son de ninguna app (ver `_reconcile`). */
const IDENTITY_PREFIX = 'identity.'
/**
 * HILOS SOLO DE ESTE APARATO (dueño, 2026-11-04): lo que empieza por `local.` se queda en el
 * navegador y no va a la bóveda, ni de subida ni de bajada. Es para lo que no vale un respaldo
 * y cambia mucho: dónde quedó tu personaje en un juego, un cursor, un borrador de segundos.
 * Cada escritura de un hilo normal sale a la bóveda; con la posición de gridgame eso era una
 * sincronización tras cada paso.
 */
export const LOCAL_PREFIX = 'local.'
export const isLocalThread = (k) => typeof k === 'string' && k.startsWith(LOCAL_PREFIX)
const RESYNC_EVERY_MS = 5 * 60_000
const VISIBLE_GAP_MS = 60_000
const RETRY_MS = [15_000, 60_000, 5 * 60_000]
// DESPERTAR A LA NUBE (dueño, 2026-10-28): cada despertar cuesta, y el messenger la despertaba
// con cada mensaje. Lo normal va sin despertar: si la bóveda duerme, lo recibe al despertar. Se
// despierta solo si este aparato lleva más de un día sin respaldar, o con el botón de sincronizar.
const WAKE_AFTER_MS = 24 * 60 * 60_000
const OK_KEY = 'dotrino-store.vault-ok'

function codeError (code, message) {
  return Object.assign(new Error(message), { code })
}

const emptyDirty = () => ({ ids: new Map(), tombIds: new Map(), tombKeys: new Set(), clearOpens: false })

function dirtyCount (d) {
  let n = d.tombKeys.size + (d.clearOpens ? 1 : 0)
  for (const set of d.ids.values()) n += set.size
  for (const set of d.tombIds.values()) n += set.size
  return n
}

function addTo (map, k, id) {
  if (!map.has(k)) map.set(k, new Set())
  map.get(k).add(String(id))
}

function mergeDirty (into, from) {
  for (const [k, set] of from.ids) for (const id of set) addTo(into.ids, k, id)
  for (const [k, set] of from.tombIds) for (const id of set) addTo(into.tombIds, k, id)
  for (const k of from.tombKeys) into.tombKeys.add(k)
  into.clearOpens = into.clearOpens || from.clearOpens
}

const toObject = (map) => Object.fromEntries([...map].map(([k, set]) => [k, [...set]]))
const nonEmpty = (obj) => Object.keys(obj).length > 0

/**
 * Qué hay que mover de un hilo, mirando solo los índices de los dos lados.
 * `max`: el tope por hilo del navegador. Si el hilo ya está lleno, no se baja lo que el
 * recorte tiraría en cuanto llegara (volvería a faltar y se bajaría otra vez, siempre).
 */
export function planThread (local, remote, max, recent = null) {
  const L = local || { items: [], tombs: [] }
  const R = remote || { items: [], tombs: [] }
  const lItems = new Map(L.items.map(([id, ts]) => [String(id), ts]))
  const rItems = new Map(R.items.map(([id, ts]) => [String(id), ts]))
  const lTombs = new Map(L.tombs.map(([id, ts]) => [String(id), ts]))
  const rTombs = new Map(R.tombs.map((row) => [String(row[0]), row]))
  const plan = { pushIds: [], pushTombs: [], pullIds: [], pullTombs: [] }

  for (const [id, ts] of lTombs) {
    const r = rItems.get(id)
    if (r !== undefined && r <= ts) plan.pushTombs.push(id)
  }
  for (const [id, row] of rTombs) {
    const l = lItems.get(id)
    if (l !== undefined && l <= row[1]) plan.pullTombs.push([id, row[1], row[2]])
  }
  for (const [id, ts] of lItems) {
    const rt = rTombs.get(id)
    if (rt && ts <= rt[1]) continue
    const r = rItems.get(id)
    if (r === undefined || ts > r) plan.pushIds.push(id)
  }
  const full = lItems.size >= max
  let oldest = Infinity
  if (full) for (const ts of lItems.values()) if (ts < oldest) oldest = ts
  // Con `recent`, de lo que falta solo se baja lo que está entre las `recent` más nuevas de la
  // bóveda; lo más viejo, a pedido (`loadOlder`). Lo que ya está aquí sí se pone al día.
  const window = recent == null ? null
    : new Set([...rItems].sort((a, b) => b[1] - a[1]).slice(0, recent).map(([id]) => id))
  for (const [id, ts] of rItems) {
    const lt = lTombs.get(id)
    if (lt !== undefined && ts <= lt) continue
    const l = lItems.get(id)
    if (l !== undefined ? ts > l : !(full && ts < oldest) && (!window || window.has(id))) plan.pullIds.push(id)
  }
  return plan
}

/** Parte entradas y lápidas en tandas de `maxBytes`. Lo que no cabe ni solo va aparte, en `tooLarge`. */
export function batches (threads = {}, tombs = {}, maxBytes = PUSH_BYTES) {
  const out = []
  const tooLarge = []
  let cur = null
  let bytes = 0
  const add = (kind, k, item) => {
    const size = byteLength(item) + 1
    if (size > MAX_ENTRY_BYTES) { tooLarge.push({ threadKey: k, id: String(item.id), bytes: size }); return }
    if (!cur || bytes + size > maxBytes) { cur = { threads: {}, tombs: {} }; out.push(cur); bytes = 0 }
    if (!cur[kind][k]) cur[kind][k] = []
    cur[kind][k].push(item)
    bytes += size
  }
  for (const [k, list] of Object.entries(tombs)) for (const row of list) add('tombs', k, row)
  // Lo más nuevo sube primero: si la subida se corta, lo reciente ya está a salvo.
  const rows = []
  for (const [k, list] of Object.entries(threads)) for (const e of list) rows.push([k, e])
  rows.sort((a, b) => (Number(b[1]?.ts) || 0) - (Number(a[1]?.ts) || 0))
  for (const [k, e] of rows) add('threads', k, e)
  return { batches: out, tooLarge }
}

/**
 * Parte una lista de `[threadKey, id]` en pedidos `{ threadKey: ids }` de `maxBytes` de ids como
 * mucho, SIN CAMBIAR SU ORDEN: quien la arma decide qué va primero.
 * @param {Array<[string, string]>} rows
 */
export function chunkRefs (rows, maxBytes) {
  const out = []
  /** @type {Record<string, string[]> | null} */
  let cur = null
  let bytes = 0
  for (const [k, id] of rows) {
    const size = byteLength(id) + 4
    if (!cur || bytes + size > maxBytes) { cur = {}; out.push(cur); bytes = 0 }
    let list = cur[k]
    if (!list) { list = cur[k] = []; bytes += byteLength(k) }
    list.push(id)
    bytes += size
  }
  return out
}

/**
 * LO MÁS NUEVO PRIMERO (dueño, 2026-12-05: un perfil viejo se quedó «sincronizando» con la
 * bóveda; «debería hacerse de forma lazy desde el más nuevo al más viejo»). Las entradas que
 * faltan, de todos los hilos juntos, ordenadas de la más reciente a la más vieja.
 * @param {Record<string, string[]>} refs  ids por hilo
 * @param {Record<string, { items: Array<[string, number]> }>} indexes  de donde sale el ts de cada id
 * @returns {Array<[string, string]>}
 */
export function newestFirst (refs, indexes) {
  /** @type {Array<{ k: string, id: string, ts: number }>} */
  const rows = []
  for (const [k, ids] of Object.entries(refs)) {
    const ts = new Map((indexes[k]?.items || []).map(([id, t]) => [String(id), Number(t) || 0]))
    for (const id of ids) rows.push({ k, id: String(id), ts: ts.get(String(id)) ?? 0 })
  }
  rows.sort((a, b) => b.ts - a.ts)
  return rows.map((r) => /** @type {[string, string]} */ ([r.k, r.id]))
}

export class VaultSync {
  /**
   * @param {{
   *   call: (method: string, params?: object) => Promise<any>,
   *   identity: any,
   *   emit: (status: object, extra?: object) => void,
   *   recent?: (threadKey: string) => number | null
   * }} o  `call` pide a la página del almacén; `identity` es @dotrino/identity (vaultStatus, vaultStore)
   */
  constructor ({ call, identity, emit, recent = () => null }) {
    this._call = call
    this._identity = identity
    this._emit = emit
    this._recent = recent
    this._status = { state: 'off', reason: 'starting', error: null, lastSyncAt: null, pending: 0, tooLarge: [] }
    this._dirty = emptyDirty()
    this._marks = new Map()
    this._queue = Promise.resolve()
    this._reconcileQueued = false
    this._flushQueued = false
    this._retry = 0
    this._started = false
    this._lastAttempt = 0
  }

  /** Cuándo respaldó este aparato por última vez (persistente: sobrevive a recargar). */
  _okAt () {
    try { return Number(globalThis.localStorage?.getItem(`${OK_KEY}.${this._profileId || ''}`)) || 0 } catch (_) { return 0 }
  }

  _markOk () {
    try { globalThis.localStorage?.setItem(`${OK_KEY}.${this._profileId || ''}`, String(Date.now())) } catch (_) {}
  }

  /** Sin respaldo desde hace más de un día (o nunca): toca despertarla. */
  _overdue () { return Date.now() - this._okAt() > WAKE_AFTER_MS }

  get status () { return { ...this._status, error: this._status.error && { ...this._status.error }, tooLarge: [...this._status.tooLarge] } }

  _set (patch, extra) {
    this._status = { ...this._status, ...patch }
    this._emit(this.status, extra)
  }

  _setPending () {
    const pending = dirtyCount(this._dirty)
    if (pending !== this._status.pending) this._set({ pending })
  }

  /** Mira si hay bóveda y, si la hay, se pone al día. No lanza: el resultado queda en `status`. */
  async start () {
    this._set({ state: 'syncing', reason: null, error: null })
    try {
      if (typeof this._identity.vaultStatus !== 'function' || typeof this._identity.vaultStore !== 'function') {
        throw codeError('identity-without-vault', 'the identity passed to the store cannot talk to a vault')
      }
      const st = await this._identity.vaultStatus()
      if (!st?.paired) { this.stop('not-paired'); return this.status }
      this._profileId = (await this._identity.currentProfile?.().catch(() => null))?.id || null
    } catch (e) {
      this._set({ state: 'error', error: { code: e?.code || null, reason: e?.reason || null, message: e?.message || String(e) } })
      this._scheduleRetry(() => this.start())
      return this.status
    }
    this._started = true
    this._listen()
    return this.run()
  }

  /** Deja de sincronizar (se soltó la bóveda, o te echaron). Lo pendiente ya no tiene adónde ir. */
  stop (reason) {
    this._started = false
    this._unlisten()
    clearTimeout(this._flushTimer)
    clearTimeout(this._retryTimer)
    this._dirty = emptyDirty()
    this._marks.clear()
    this._set({ state: 'off', reason, error: null, pending: 0 })
  }

  _listen () {
    if (this._listening || typeof document === 'undefined') return
    this._listening = true
    this._onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - this._lastAttempt >= VISIBLE_GAP_MS) this.run()
    }
    document.addEventListener('visibilitychange', this._onVisible)
    this._interval = setInterval(() => {
      if (document.visibilityState === 'visible') this.run()
    }, RESYNC_EVERY_MS)
  }

  _unlisten () {
    if (!this._listening) return
    this._listening = false
    document.removeEventListener('visibilitychange', this._onVisible)
    clearInterval(this._interval)
  }

  _scheduleRetry (fn = () => this.run()) {
    clearTimeout(this._retryTimer)
    const wait = RETRY_MS[Math.min(this._retry, RETRY_MS.length - 1)]
    this._retry++
    this._retryTimer = setTimeout(fn, wait)
  }

  /** Olvida qué hilos se dieron por conciliados (p. ej. cambió el tope por hilo). */
  resetMarks () { this._marks.clear() }

  /** Anota lo que se acaba de escribir en el navegador, para subirlo. */
  noteWrite (method, params, result) {
    if (!this._started) return
    const d = this._dirty
    const before = dirtyCount(d)
    if (method === 'appendMessage') { if (!isLocalThread(params.threadKey)) addTo(d.ids, params.threadKey, result.id) }
    else if (method === 'importThreads') {
      for (const [k, list] of Object.entries(params.threads || {})) {
        if (isLocalThread(k)) continue
        for (const e of list || []) if (e && e.id != null) addTo(d.ids, k, e.id)
      }
    } else if (method === 'removeMessage') { if (!isLocalThread(params.threadKey)) addTo(d.tombIds, params.threadKey, params.id) }
    else if (method === 'removeThread') { if (!isLocalThread(params.threadKey)) d.tombKeys.add(params.threadKey) }
    else if (method === 'clearAll') { for (const k of result.keys || []) if (!isLocalThread(k)) d.tombKeys.add(k) }
    else if (method === 'clearOpens') d.clearOpens = true
    else return
    // Solo hilos locales: no hay nada que mandar, y no se programa ninguna sincronización.
    if (dirtyCount(d) === before) return
    this._setPending()
    clearTimeout(this._flushTimer)
    this._flushTimer = setTimeout(() => this._queueFlush(), FLUSH_DELAY_MS)
  }

  /**
   * Ponerse al día con la bóveda. Nunca lanza: devuelve el `status` en que quedó.
   * `wake`: despertarla si duerme (el botón de sincronizar). Sin él, solo si toca (`_overdue`).
   */
  run ({ wake = false } = {}) {
    if (!this._started) return Promise.resolve(this.status)
    if (wake) this._wakeAsked = true
    if (!this._reconcileQueued) {
      this._reconcileQueued = true
      this._queue = this._queue.then(async () => {
        this._reconcileQueued = false
        this._lastAttempt = Date.now()
        clearTimeout(this._retryTimer)
        this._wake = this._wakeAsked || this._overdue()
        this._wakeAsked = false
        this._set({ state: 'syncing', error: null, tooLarge: [] })
        try {
          const changed = await this._reconcile()
          this._retry = 0
          this._markOk()
          this._set({ state: 'synced', reason: null, error: null, lastSyncAt: Date.now() }, { changed })
        } catch (e) {
          this._fail(e)
        }
      })
    }
    return this._queue.then(() => this.status)
  }

  /**
   * Las `limit` entradas siguientes más viejas de un hilo, desde la bóveda: las que faltan aquí y
   * son anteriores a la más vieja de este aparato, de la más nueva a la más vieja. Va en la
   * misma cola que la sincronización. Lanza si la bóveda no contesta (el error es el suyo).
   * @param {string} key
   * @param {number} limit
   * @returns {Promise<{ loaded: number, more: boolean }>}
   */
  loadOlder (key, limit) {
    if (!this._started) return Promise.reject(codeError('vault-off', `the vault backup is off (${this._status.reason})`))
    const job = this._queue.then(async () => {
      // Lo pidió quien usa la app (scroll arriba): si la bóveda duerme, se la despierta.
      this._wake = true
      const local = (await this._call('getThreadIndexes', { keys: [key] })).indexes?.[key] || { items: [], tombs: [] }
      const have = new Set(local.items.map(([id]) => String(id)))
      const gone = new Set(local.tombs.map(([id]) => String(id)))
      let oldest = Infinity
      for (const [, ts] of local.items) if (ts < oldest) oldest = ts
      /** @type {Array<[string, number]>} */
      const rows = []
      let cursor = null
      do {
        const page = await this._vault('getThreadIndexes', { keys: [key], cursor, maxBytes: PAGE_BYTES })
        for (const row of page.indexes?.[key]?.items || []) rows.push(row)
        cursor = page.next
      } while (cursor)
      const older = rows
        .filter(([id, ts]) => !have.has(String(id)) && !gone.has(String(id)) && ts < oldest)
        .sort((a, b) => b[1] - a[1])
      const take = older.slice(0, Math.max(0, limit))
      let loaded = 0
      for (const chunk of chunkRefs(take.map(([id]) => [key, String(id)]), REF_BYTES)) {
        let refs = chunk
        while (refs) {
          const page = await this._pull(refs)
          const r = await this._call('importThreads', { threads: page.threads, owners: page.owners, mode: 'merge' })
          loaded += (page.threads?.[key] || []).length
          if (r.changed.length) this._set({}, { changed: r.changed })
          refs = page.rest
        }
      }
      return { loaded, more: older.length > take.length }
    })
    // La cola sigue aunque esto falle: el error es de quien lo pidió.
    this._queue = job.then(() => {}, () => {})
    return job
  }

  _queueFlush () {
    if (!this._started || this._flushQueued || this._reconcileQueued) return
    this._flushQueued = true
    this._queue = this._queue.then(async () => {
      this._flushQueued = false
      this._wake = this._overdue()
      try {
        await this._flush()
        this._markOk()
        if (this._status.state === 'error' || this._status.state === 'waiting') this.run()   // lo que falló antes no era solo esto
        else this._set({ state: 'synced', reason: null, lastSyncAt: Date.now() })
      } catch (e) {
        this._fail(e)
      }
    })
  }

  _fail (e) {
    // DORMIDA NO ES UN ERROR: se mandó sin despertarla y no contestó. Lo recibe al despertar, y
    // aquí queda pendiente hasta que conteste o toque despertarla.
    if (e?.code === 'vault-no-reply' && !this._wake) {
      this._set({ state: 'waiting', reason: 'vault-asleep', error: null })
      this._scheduleRetry()
      return
    }
    // El error queda en el estado, que es lo que enseña la app: no se traga, se enseña.
    console.warn('[dotrino-store] vault sync failed:', e)
    this._set({ state: 'error', error: { code: e?.code || null, reason: e?.reason || null, message: e?.message || String(e) } })
    this._scheduleRetry()
  }

  async _vault (method, args) {
    try {
      return await this._identity.vaultStore(method, args, { wake: !!this._wake })
    } catch (e) {
      if (e?.code === 'store-unknown-method') throw codeError('vault-outdated', `the vault does not know "${method}": it has to be updated`)
      throw e
    }
  }

  /**
   * Una tanda de entradas de la bóveda. La que no cabe ni sola se anota en `tooLarge` y se sigue:
   * cada entrada va por su cuenta.
   */
  async _pull (refs) {
    const page = await this._vault('getEntries', { refs, maxBytes: PAGE_BYTES })
    if (page.tooLarge?.length) this._set({ tooLarge: [...this._status.tooLarge, ...page.tooLarge] })
    return page
  }

  async _push (threads, tombs, mode, owners = {}) {
    const { batches: list, tooLarge } = batches(threads, tombs, PUSH_BYTES)
    for (const batch of list) {
      // De qué app es cada hilo, para el tope de la bóveda (cede primero la que más ocupa).
      const own = Object.fromEntries(Object.keys(batch.threads).filter((k) => Object.hasOwn(owners, k)).map((k) => [k, owners[k]]))
      await this._vault('importThreads', { threads: batch.threads, tombs: batch.tombs, owners: own, mode })
    }
    return tooLarge
  }

  /** Sube lo escrito desde la última vez. Si falla, vuelve a quedar pendiente entero. */
  async _flush () {
    const d = this._dirty
    if (dirtyCount(d) === 0) return
    this._dirty = emptyDirty()
    try {
      const local = await this._call('getEntries', { refs: toObject(d.ids), tombRefs: toObject(d.tombIds), tombKeys: [...d.tombKeys] })
      const tooLarge = await this._push(local.threads, local.tombs, 'upsert', local.owners || {})
      if (d.clearOpens) await this._vault('clearOpens', {})
      if (tooLarge.length) this._set({ tooLarge: [...this._status.tooLarge, ...tooLarge] })
    } catch (e) {
      mergeDirty(this._dirty, d)
      throw e
    } finally {
      this._setPending()
    }
  }

  async _reconcile () {
    await this._flush()
    // EL SUELO DE LA BÓVEDA (dueño, 2026-10-28): lo que borró por su tope de 25 MB sale de ella y
    // nada más. Aquí se queda, y la huella local se calcula sin ello para no volver a subirlo.
    const { digests: remote, floors } = await this._vault('getBackupState', {})
    this._floors = floors || {}
    const local = await this._call('getThreadDigests', { floors: this._floors })
    const keys = []
    for (const k of new Set([...Object.keys(local), ...Object.keys(remote)])) {
      // Los hilos `identity.*` son de la IDENTIDAD (su libro de contactos, `identity.peers`),
      // no de las apps: los concilia ella, y aquí ni se bajan ni se suben.
      if (k.startsWith(IDENTITY_PREFIX)) continue
      // Los `local.*` no salen del aparato (y si la bóveda tuviera uno, no se baja).
      if (isLocalThread(k)) continue
      const pair = `${local[k]?.digest || ''}|${remote[k]?.digest || ''}`
      if (local[k]?.digest === remote[k]?.digest) { this._marks.delete(k); continue }
      if (this._marks.get(k) === pair) continue
      keys.push(k)
    }
    const changed = keys.length ? await this._reconcileThreads(keys) : []
    const opens = await this._vault('mergeOpens', { opens: await this._call('getOpens') })
    await this._call('mergeOpens', { opens })
    return changed
  }

  async _reconcileThreads (keys) {
    const local = await this._call('getThreadIndexes', { keys })
    const floors = this._floors || {}
    for (const [k, idx] of Object.entries(local.indexes || {})) {
      if (Object.hasOwn(floors, k)) idx.items = idx.items.filter(([, ts]) => ts > floors[k])
    }
    /** @type {Record<string, { items: Array<[string, number]>, tombs: any[] }>} */
    const remote = {}
    let cursor = null
    do {
      const page = await this._vault('getThreadIndexes', { keys, cursor, maxBytes: PAGE_BYTES })
      for (const [k, idx] of Object.entries(page.indexes)) {
        if (!remote[k]) remote[k] = { items: [], tombs: [] }
        for (const row of idx.items) remote[k].items.push(row)
        for (const row of idx.tombs) remote[k].tombs.push(row)
      }
      cursor = page.next
    } while (cursor)

    const push = { refs: {}, tombRefs: {} }
    const pull = { refs: {}, tombs: {} }
    for (const k of keys) {
      const plan = planThread(local.indexes[k], remote[k], local.max, this._recent(k))
      if (plan.pushIds.length) push.refs[k] = plan.pushIds
      if (plan.pushTombs.length) push.tombRefs[k] = plan.pushTombs
      if (plan.pullIds.length) pull.refs[k] = plan.pullIds
      if (plan.pullTombs.length) pull.tombs[k] = plan.pullTombs
    }

    // Primero SUBIR: si el navegador recorta al bajar, lo que solo estaba aquí ya está a salvo.
    if (nonEmpty(push.refs) || nonEmpty(push.tombRefs)) {
      const out = await this._call('getEntries', { refs: push.refs, tombRefs: push.tombRefs })
      const tooLarge = await this._push(out.threads, out.tombs, 'merge', out.owners || {})
      if (tooLarge.length) this._set({ tooLarge: [...this._status.tooLarge, ...tooLarge] })
    }

    const changed = new Set()
    if (nonEmpty(pull.tombs)) {
      const r = await this._call('importThreads', { threads: {}, tombs: pull.tombs, mode: 'merge' })
      for (const k of r.changed) changed.add(k)
    }
    // BAJAR DE LO MÁS NUEVO A LO MÁS VIEJO, Y QUE SE VEA MIENTRAS: un perfil viejo puede deber
    // miles de entradas. Antes se bajaba hilo por hilo, en cualquier orden, y la app no se
    // enteraba de nada hasta el final (y de nada si fallaba a mitad): parecía colgado. Ahora
    // cada tanda avisa de lo que cambió, lo reciente llega primero, y entre tanda y tanda sube
    // lo que se escriba mientras (si no, lo nuevo esperaría a que acabe lo viejo).
    for (const chunk of chunkRefs(newestFirst(pull.refs, remote), REF_BYTES)) {
      let refs = chunk
      while (refs) {
        const page = await this._pull(refs)
        const r = await this._call('importThreads', { threads: page.threads, owners: page.owners, mode: 'merge' })
        for (const k of r.changed) changed.add(k)
        if (r.changed.length) this._set({ state: 'syncing' }, { changed: r.changed })
        refs = page.rest
      }
      await this._flush()
    }

    // Lo que siga distinto después de esto se explica por un recorte (un lado tiene más
    // de lo que el otro guarda): se anota para no repetir el trabajo mientras ninguno cambie.
    const [l2, r2] = await Promise.all([this._call('getThreadDigests', { keys, floors }), this._vault('getThreadDigests', { keys })])
    for (const k of keys) {
      if (l2[k]?.digest === r2[k]?.digest) this._marks.delete(k)
      else this._marks.set(k, `${l2[k]?.digest || ''}|${r2[k]?.digest || ''}`)
    }
    return [...changed]
  }
}
