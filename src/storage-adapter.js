/**
 * Zero-Backend Cross-Device Storage Adapter (ArcLedger v2).
 *
 * Persists ledgers locally in Browser IndexedDB (`arc_ledger_v2`, object stores
 * `ledgers` and `schema_templates` with an automatic in-memory Map fallback for
 * Node/non-IDB environments) and cross-device via SillyTavern's native
 * `POST /api/files/upload` and `GET /user/files/<asciiName>` endpoints.
 */

import { fnv1aHash, generateShortUid } from './message-key.js';

export const SCHEMA_VERSION = 2;
export const IDB_NAME = 'arc_ledger_v2';
export const IDB_VERSION = 1;
export const LEDGER_STORE = 'ledgers';
export const TEMPLATE_STORE = 'schema_templates';
export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
export const MAX_THIN_REF_BYTES = 500;
export const DEFAULT_DEBOUNCE_MS = 1500;

const ASCII_FILENAME_RE = /^arcledger_[a-zA-Z0-9_-]+\.json$/;
const SAFE_DIRECT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const textEncoder = new TextEncoder();

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Defensive structural integrity check for persisted v2 ledger objects.
 * Prevents corrupted local/remote snapshots from poisoning state or overwriting good backups.
 */
export function isStructurallyValidLedger(obj) {
  if (!isPlainObject(obj)) return false;
  if (obj.schemaVersion !== undefined && obj.schemaVersion !== SCHEMA_VERSION) return false;
  const hasIdentity =
    (typeof obj.ledgerId === 'string' && obj.ledgerId.trim().length > 0) ||
    obj.schemaVersion === SCHEMA_VERSION;
  if (!hasIdentity) return false;
  if (obj.observations !== undefined && !Array.isArray(obj.observations)) return false;
  if (obj.peers !== undefined && !isPlainObject(obj.peers)) return false;
  if (obj.relations !== undefined && !Array.isArray(obj.relations)) return false;
  if (obj.threads !== undefined && !Array.isArray(obj.threads)) return false;
  if (obj.customTables !== undefined && !isPlainObject(obj.customTables)) return false;
  return true;
}

function cloneValue(value) {
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => stableStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const key of keys) {
    if (value[key] === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${stableStringify(value[key])}`);
  }
  return `{${parts.join(',')}}`;
}

function computeContentHash(ledger) {
  if (!isPlainObject(ledger)) return fnv1aHash('');
  const canonical = { ...ledger };
  delete canonical.contentHash;
  delete canonical.updatedAt;
  return fnv1aHash(stableStringify(canonical));
}

function encodeUtf8Base64(str) {
  const bytes = textEncoder.encode(String(str ?? ''));
  const chunkSize = 0x4000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function utf8ByteLength(str) {
  return textEncoder.encode(String(str ?? '')).byteLength;
}

function exceedsImportLimit(str) {
  if (str.length > MAX_IMPORT_BYTES) return true;
  if (str.length * 3 <= MAX_IMPORT_BYTES) return false;
  return utf8ByteLength(str) > MAX_IMPORT_BYTES;
}

function compactBoundChatId(chatId, maxBytes = 140) {
  const raw = String(chatId ?? '');
  if (utf8ByteLength(raw) <= maxBytes) return raw;
  return `h_${fnv1aHash(raw)}_${raw.length}`;
}

function compactLedgerId(ledgerId, maxBytes = 96) {
  const raw = String(ledgerId ?? '');
  if (utf8ByteLength(raw) <= maxBytes) return raw;
  const slug = raw
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  const hash = fnv1aHash(raw);
  return slug ? `${slug}_${hash}_${raw.length}` : `lg_${hash}_${raw.length}`;
}

/**
 * Deterministically converts an arbitrary ledgerId / chatId (including non-ASCII
 * or path-like strings) into a strict ASCII SillyTavern user filename.
 * @param {string} ledgerId
 * @returns {string}
 */
export function toAsciiLedgerFileName(ledgerId) {
  const raw = String(ledgerId ?? '');
  if (SAFE_DIRECT_ID_RE.test(raw)) {
    return `arcledger_${raw}.json`;
  }
  const slug = raw
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  const hash = fnv1aHash(raw);
  const token = slug ? `${slug}_${hash}` : `h_${hash}`;
  return `arcledger_${token}.json`;
}

function idbRequestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function createMemoryBackedStores() {
  const ledgers = new Map();
  const templates = new Map();
  return {
    async getLedger(key) {
      return ledgers.has(key) ? cloneValue(ledgers.get(key)) : undefined;
    },
    async setLedger(key, value) {
      ledgers.set(key, cloneValue(value));
    },
    async getTemplate(key) {
      return templates.has(key) ? cloneValue(templates.get(key)) : undefined;
    },
    async setTemplate(key, value) {
      templates.set(key, cloneValue(value));
    },
    async listTemplates() {
      return Array.from(templates.values(), v => cloneValue(v));
    },
  };
}

function createNativeIdbBackend() {
  const fallback = createMemoryBackedStores();
  let dbPromise = null;

  function openDatabase() {
    if (dbPromise) return dbPromise;
    if (typeof globalThis.indexedDB === 'undefined' || globalThis.indexedDB === null) {
      return Promise.resolve(null);
    }
    dbPromise = new Promise(resolve => {
      try {
        const req = globalThis.indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = event => {
          const db = event.target.result;
          if (!db.objectStoreNames.contains(LEDGER_STORE)) {
            db.createObjectStore(LEDGER_STORE);
          }
          if (!db.objectStoreNames.contains(TEMPLATE_STORE)) {
            db.createObjectStore(TEMPLATE_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return dbPromise;
  }

  async function withStore(storeName, mode, operation, fallbackOp) {
    const db = await openDatabase();
    if (!db) return fallbackOp();
    try {
      const tx = db.transaction(storeName, mode);
      const txDone = mode === 'readwrite'
        ? new Promise((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
          tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
        })
        : Promise.resolve();
      txDone.catch(() => {});
      const store = tx.objectStore(storeName);
      const result = await operation(store);
      await txDone;
      return result;
    } catch {
      return fallbackOp();
    }
  }

  return {
    getLedger(key) {
      return withStore(
        LEDGER_STORE,
        'readonly',
        store => idbRequestToPromise(store.get(key)),
        () => fallback.getLedger(key),
      );
    },
    setLedger(key, value) {
      return withStore(
        LEDGER_STORE,
        'readwrite',
        store => idbRequestToPromise(store.put(value, key)),
        () => fallback.setLedger(key, value),
      );
    },
    getTemplate(key) {
      return withStore(
        TEMPLATE_STORE,
        'readonly',
        store => idbRequestToPromise(store.get(key)),
        () => fallback.getTemplate(key),
      );
    },
    setTemplate(key, value) {
      return withStore(
        TEMPLATE_STORE,
        'readwrite',
        store => idbRequestToPromise(store.put(value, key)),
        () => fallback.setTemplate(key, value),
      );
    },
    listTemplates() {
      return withStore(
        TEMPLATE_STORE,
        'readonly',
        store => idbRequestToPromise(store.getAll()),
        () => fallback.listTemplates(),
      );
    },
  };
}

function resolveStoreBackend(customIdb) {
  if (!customIdb) {
    return createNativeIdbBackend();
  }
  const templateFallback = new Map();
  return {
    async getLedger(key) {
      return customIdb.get(key);
    },
    async setLedger(key, value) {
      return customIdb.set(key, value);
    },
    async getTemplate(key) {
      if (typeof customIdb.getTemplate === 'function') {
        return customIdb.getTemplate(key);
      }
      return templateFallback.has(key) ? cloneValue(templateFallback.get(key)) : undefined;
    },
    async setTemplate(key, value) {
      if (typeof customIdb.setTemplate === 'function') {
        return customIdb.setTemplate(key, value);
      }
      templateFallback.set(key, cloneValue(value));
    },
    async listTemplates() {
      if (typeof customIdb.listTemplates === 'function') {
        return customIdb.listTemplates();
      }
      return Array.from(templateFallback.values(), v => cloneValue(v));
    },
  };
}

function buildThinRef(ledger, fileName, boundChatId) {
  const ref = {
    schemaVersion: SCHEMA_VERSION,
    ledgerId: compactLedgerId(ledger.ledgerId),
    fileName,
    boundChatId: compactBoundChatId(boundChatId),
    lastArchivedFloor: ledger.lastArchivedFloor,
    updatedAt: ledger.updatedAt,
    contentHash: ledger.contentHash,
  };
  if (utf8ByteLength(JSON.stringify(ref)) >= MAX_THIN_REF_BYTES) {
    ref.boundChatId = `h_${fnv1aHash(String(boundChatId ?? ''))}`;
  }
  if (utf8ByteLength(JSON.stringify(ref)) >= MAX_THIN_REF_BYTES) {
    ref.ledgerId = `lg_${fnv1aHash(String(ledger.ledgerId ?? ''))}`;
  }
  return ref;
}

/**
 * Creates a zero-backend cross-device storage adapter backed by IndexedDB and
 * SillyTavern's native `/api/files/upload` + `/user/files/<name>` endpoints.
 * @param {object} [options]
 * @param {object} [options.idb]
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.getRequestHeaders]
 * @param {number} [options.debounceMs]
 */
export function createStorageAdapter({
  idb = null,
  fetchImpl = undefined,
  getRequestHeaders = null,
  debounceMs = DEFAULT_DEBOUNCE_MS,
} = {}) {
  const store = resolveStoreBackend(idb);
  const fetchFn = fetchImpl !== undefined
    ? fetchImpl
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const pendingTimers = new Map();

  function buildHeaders(extra = {}) {
    const base = typeof getRequestHeaders === 'function' ? (getRequestHeaders() || {}) : {};
    return { ...base, ...extra };
  }

  async function fetchRemoteLedger(fileName) {
    if (typeof fetchFn !== 'function') return null;
    try {
      const res = await fetchFn(`/user/files/${encodeURIComponent(fileName)}`, {
        method: 'GET',
        headers: buildHeaders(),
      });
      if (!res || !res.ok) return null;
      const rawText = await res.text();
      if (!rawText) return null;
      const parsed = JSON.parse(rawText);
      if (!isPlainObject(parsed)) return null;
      if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== SCHEMA_VERSION) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async function uploadRemoteLedger(fileName, ledger) {
    if (typeof fetchFn !== 'function') return false;
    if (!ASCII_FILENAME_RE.test(fileName)) {
      throw new Error(`Refusing non-ASCII remote filename: ${fileName}`);
    }
    const payload = {
      name: fileName,
      data: encodeUtf8Base64(JSON.stringify(ledger)),
    };
    try {
      const res = await fetchFn('/api/files/upload', {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      });
      return Boolean(res && res.ok);
    } catch {
      return false;
    }
  }

  /**
   * Resolves whether opening `ref` under `currentChatId` requires a Copy-on-Write
   * branch fork (`ledgerId` + ASCII `fileName` isolation).
   */
  function resolveBranchCopyOnWrite(ref, currentChatId) {
    const targetChatId = currentChatId ?? ref?.boundChatId ?? '';
    if (!ref || !ref.ledgerId) {
      const ledgerId = generateShortUid('lg');
      return {
        branched: false,
        ledgerId,
        fileName: toAsciiLedgerFileName(ledgerId),
        boundChatId: targetChatId,
      };
    }

    const incomingCompact = currentChatId ? compactBoundChatId(currentChatId) : '';
    const refBound = ref.boundChatId ? compactBoundChatId(ref.boundChatId) : '';
    if (refBound && incomingCompact && refBound !== incomingCompact) {
      let nextLedgerId = generateShortUid('lg');
      while (nextLedgerId === ref.ledgerId) {
        nextLedgerId = generateShortUid('lg');
      }
      return {
        branched: true,
        ledgerId: nextLedgerId,
        fileName: toAsciiLedgerFileName(nextLedgerId),
        boundChatId: currentChatId,
      };
    }

    const fileName = ref.fileName && ASCII_FILENAME_RE.test(ref.fileName)
      ? ref.fileName
      : toAsciiLedgerFileName(ref.ledgerId);
    return {
      branched: false,
      ledgerId: ref.ledgerId,
      fileName,
      boundChatId: targetChatId,
    };
  }

  /**
   * Loads a ledger from local IndexedDB and remote `/user/files/<fileName>`,
   * detecting concurrent PC <-> Mobile divergence when neither strictly dominates
   * both `updatedAt` and `lastArchivedFloor`.
   */
  async function loadLedger(ref, _currentChatId) {
    if (!isPlainObject(ref) || !ref.ledgerId) {
      return { status: 'empty', ledger: null, ref: ref ?? null };
    }
    if (ref.schemaVersion !== undefined && ref.schemaVersion !== SCHEMA_VERSION) {
      return { status: 'empty', ledger: null, ref };
    }

    const fileName = ref.fileName && ASCII_FILENAME_RE.test(ref.fileName)
      ? ref.fileName
      : toAsciiLedgerFileName(ref.ledgerId);

    const [rawLocal, rawRemote] = await Promise.all([
      store.getLedger(ref.ledgerId),
      fetchRemoteLedger(fileName),
    ]);

    const localLedger = isStructurallyValidLedger(rawLocal) ? rawLocal : null;
    const remoteLedger = isStructurallyValidLedger(rawRemote) ? rawRemote : null;

    if (!localLedger && !remoteLedger) {
      return { status: 'empty', ledger: null, ref };
    }
    if (localLedger && !remoteLedger) {
      return { status: 'ok', ledger: localLedger, localLedger, ref };
    }
    if (!localLedger && remoteLedger) {
      await store.setLedger(ref.ledgerId, remoteLedger);
      return { status: 'ok', ledger: remoteLedger, remoteLedger, ref };
    }

    const localHash = localLedger.contentHash || computeContentHash(localLedger);
    const remoteHash = remoteLedger.contentHash || computeContentHash(remoteLedger);
    if (localHash === remoteHash) {
      return { status: 'ok', ledger: localLedger, localLedger, remoteLedger, ref };
    }

    const lTime = Number(localLedger.updatedAt ?? 0);
    const rTime = Number(remoteLedger.updatedAt ?? 0);
    const lFloor = Number(localLedger.lastArchivedFloor ?? -1);
    const rFloor = Number(remoteLedger.lastArchivedFloor ?? -1);

    const localStrictlyDominates = lTime > rTime && lFloor > rFloor;
    const remoteStrictlyDominates = rTime > lTime && rFloor > lFloor;

    if (localStrictlyDominates) {
      return { status: 'ok', ledger: localLedger, localLedger, remoteLedger, ref };
    }
    if (remoteStrictlyDominates) {
      await store.setLedger(ref.ledgerId, remoteLedger);
      return { status: 'ok', ledger: remoteLedger, localLedger, remoteLedger, ref };
    }

    return {
      status: 'conflict',
      ledger: null,
      localLedger,
      remoteLedger,
      ref,
    };
  }

  /**
   * Saves the ledger to local IndexedDB immediately, writes the thin `<500B`
   * pointer to `chatMetadata.arc_ledger_ref`, and syncs UTF-8 Base64 JSON to
   * `/api/files/upload` (immediately or debounced).
   */
  async function saveLedger(ledger, { chatMetadata = null, currentChatId = undefined, immediate = false } = {}) {
    if (!isPlainObject(ledger)) {
      throw new Error('saveLedger requires a valid ledger object');
    }
    if (
      (ledger.observations !== undefined && !Array.isArray(ledger.observations)) ||
      (ledger.peers !== undefined && !isPlainObject(ledger.peers)) ||
      (ledger.relations !== undefined && !Array.isArray(ledger.relations)) ||
      (ledger.threads !== undefined && !Array.isArray(ledger.threads)) ||
      (ledger.customTables !== undefined && !isPlainObject(ledger.customTables))
    ) {
      throw new Error('saveLedger refused: ledger container structure is corrupted');
    }

    let ledgerId = compactLedgerId(ledger.ledgerId || generateShortUid('lg'));
    const existingRef = isPlainObject(chatMetadata?.arc_ledger_ref) ? chatMetadata.arc_ledger_ref : null;
    const existingBound = ledger.boundChatId || (
      existingRef && existingRef.ledgerId === ledgerId ? existingRef.boundChatId : ''
    );

    if (currentChatId && existingBound && compactBoundChatId(existingBound) !== compactBoundChatId(currentChatId)) {
      const cow = resolveBranchCopyOnWrite({ ledgerId, boundChatId: existingBound }, currentChatId);
      if (cow.branched) {
        ledgerId = compactLedgerId(cow.ledgerId);
      }
    }

    const boundChatId = currentChatId ?? existingBound ?? '';
    const fileName = toAsciiLedgerFileName(ledgerId);
    const updatedAt = typeof ledger.updatedAt === 'number' ? ledger.updatedAt : Date.now();
    const lastArchivedFloor = Number.isInteger(ledger.lastArchivedFloor) ? ledger.lastArchivedFloor : -1;

    const payload = {
      ...cloneValue(ledger),
      schemaVersion: SCHEMA_VERSION,
      ledgerId,
      boundChatId,
      lastArchivedFloor,
      updatedAt,
    };
    delete payload.contentHash;
    const contentHash = computeContentHash(payload);
    const savedLedger = { ...payload, contentHash };
    const ref = buildThinRef(savedLedger, fileName, boundChatId);

    await store.setLedger(ledgerId, savedLedger);
    if (isPlainObject(chatMetadata)) {
      chatMetadata.arc_ledger_ref = ref;
    }

    const existingTimer = pendingTimers.get(ledgerId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      pendingTimers.delete(ledgerId);
    }

    if (immediate || debounceMs <= 0) {
      await uploadRemoteLedger(fileName, savedLedger);
    } else {
      const timer = setTimeout(() => {
        pendingTimers.delete(ledgerId);
        void uploadRemoteLedger(fileName, savedLedger);
      }, debounceMs);
      pendingTimers.set(ledgerId, timer);
    }

    return ref;
  }

  /**
   * Serializes a v2 ledger into a portable JSON backup string.
   */
  function exportLedgerPack(ledger) {
    if (!isPlainObject(ledger)) {
      throw new Error('exportLedgerPack requires a valid ledger object');
    }
    if (ledger.schemaVersion !== undefined && ledger.schemaVersion !== SCHEMA_VERSION) {
      throw new Error(`Unsupported schemaVersion: expected ${SCHEMA_VERSION}`);
    }
    return JSON.stringify({
      ...ledger,
      schemaVersion: SCHEMA_VERSION,
    });
  }

  /**
   * Validates import payload size (<= 20MB), schemaVersion === 2, and required
   * top-level containers before returning the parsed ledger object.
   */
  function validateAndParseImportPack(rawJson) {
    if (typeof rawJson !== 'string') {
      throw new Error('Import pack must be a JSON string');
    }
    if (exceedsImportLimit(rawJson)) {
      throw new Error('Import pack exceeds 20 MB size limit');
    }

    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new Error('Invalid JSON in import pack');
    }

    if (!isPlainObject(parsed)) {
      throw new Error('Import pack root must be a JSON object');
    }
    if (parsed.schemaVersion !== SCHEMA_VERSION) {
      throw new Error(`Invalid schemaVersion: expected ${SCHEMA_VERSION}`);
    }
    if (typeof parsed.ledgerId !== 'string' || !parsed.ledgerId.trim()) {
      throw new Error('Invalid import pack: missing ledgerId');
    }
    if (!Array.isArray(parsed.observations)) {
      throw new Error('Invalid import pack: missing required container observations[]');
    }
    if (!isPlainObject(parsed.peers)) {
      throw new Error('Invalid import pack: missing required container peers{}');
    }
    if (!Array.isArray(parsed.relations)) {
      throw new Error('Invalid import pack: missing required container relations[]');
    }
    if (!Array.isArray(parsed.threads)) {
      throw new Error('Invalid import pack: missing required container threads[]');
    }
    if (!isPlainObject(parsed.customTables)) {
      throw new Error('Invalid import pack: missing required container customTables{}');
    }

    return parsed;
  }

  /**
   * Removes legacy M0 `chatMetadata.arcLedger` pointer/store cleanly.
   */
  function purgeLegacyM0Metadata(chatMetadata) {
    if (!isPlainObject(chatMetadata)) return false;
    if (!Object.prototype.hasOwnProperty.call(chatMetadata, 'arcLedger')) {
      return false;
    }
    delete chatMetadata.arcLedger;
    return true;
  }

  /**
   * Saves a reusable custom-table schema template into `schema_templates`.
   */
  async function saveTemplate(templateId, data) {
    if (typeof templateId !== 'string' || !templateId.trim()) {
      throw new Error('templateId must be a non-empty string');
    }
    const entry = {
      templateId,
      data: cloneValue(data),
      updatedAt: Date.now(),
    };
    await store.setTemplate(templateId, entry);
    return entry;
  }

  /**
   * Lists all saved schema templates from `schema_templates`.
   */
  async function listTemplates() {
    const items = await store.listTemplates();
    return Array.isArray(items) ? items : [];
  }

  return {
    loadLedger,
    saveLedger,
    resolveBranchCopyOnWrite,
    exportLedgerPack,
    validateAndParseImportPack,
    purgeLegacyM0Metadata,
    saveTemplate,
    listTemplates,
  };
}
