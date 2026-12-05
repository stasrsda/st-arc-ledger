import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  toAsciiLedgerFileName,
  createStorageAdapter,
} from '../src/storage-adapter.js';

const ASCII_FILENAME_RE = /^arcledger_[a-zA-Z0-9_-]+\.json$/;

describe('storage-adapter', () => {
  it('Review Focus #4a: sanitizes non-ASCII chat/ledger IDs into deterministic strict ASCII filename', () => {
    const raw = '苏清寒 - 2026/12/05 分支#1';
    const name1 = toAsciiLedgerFileName(raw);
    const name2 = toAsciiLedgerFileName(raw);

    assert.match(name1, ASCII_FILENAME_RE);
    assert.equal(name1, name2);

    const pureNonAscii = toAsciiLedgerFileName('纯中文分支名');
    assert.match(pureNonAscii, ASCII_FILENAME_RE);

    const traversal = toAsciiLedgerFileName('../../etc/passwd');
    assert.match(traversal, ASCII_FILENAME_RE);
    assert.equal(traversal.includes('..'), false);
    assert.equal(traversal.includes('/'), false);

    assert.equal(toAsciiLedgerFileName('lg_01'), 'arcledger_lg_01.json');
  });

  it('uploads UTF-8 Base64 JSON to /api/files/upload, writes <500B pointer, loads it, and purges legacy M0 metadata', async () => {
    const remoteFiles = new Map();
    const seenHeaders = [];
    const mockFetch = async (url, opts = {}) => {
      seenHeaders.push({ url, headers: opts.headers });
      if (url === '/api/files/upload') {
        assert.equal(opts.method, 'POST');
        const body = JSON.parse(opts.body);
        assert.match(body.name, ASCII_FILENAME_RE);
        remoteFiles.set(body.name, body.data);
        return { ok: true, status: 200, text: async () => '{}' };
      }
      if (url.startsWith('/user/files/')) {
        const key = url.slice('/user/files/'.length);
        if (!remoteFiles.has(key)) return { ok: false, status: 404, text: async () => '' };
        const raw = Buffer.from(remoteFiles.get(key), 'base64').toString('utf8');
        return { ok: true, status: 200, text: async () => raw };
      }
      throw new Error(`unexpected url ${url}`);
    };

    const adapter = createStorageAdapter({
      fetchImpl: mockFetch,
      getRequestHeaders: () => ({ 'X-CSRF-Token': 'tok_123' }),
      debounceMs: 0,
    });

    const chatMetadata = { arcLedger: { legacy: true } };
    const ledger = {
      schemaVersion: 2,
      ledgerId: 'lg_01',
      boundChatId: 'chat_A',
      lastArchivedFloor: 10,
      updatedAt: 1000,
      observations: [{ id: 'obs_1', fact: '苏清寒递来热茶🍵' }],
      peers: {},
      relations: [],
      threads: [],
      customTables: {},
    };

    const ref = await adapter.saveLedger(ledger, {
      chatMetadata,
      currentChatId: 'chat_A',
      immediate: true,
    });

    assert.match(ref.fileName, ASCII_FILENAME_RE);
    assert.equal(ref.schemaVersion, 2);
    assert.equal(chatMetadata.arc_ledger_ref.fileName, ref.fileName);
    assert.equal(chatMetadata.arc_ledger_ref.boundChatId, 'chat_A');
    assert.ok(Buffer.byteLength(JSON.stringify(chatMetadata.arc_ledger_ref), 'utf8') < 500);
    assert.equal(seenHeaders[0].headers['X-CSRF-Token'], 'tok_123');

    // Legacy M0 metadata is ignored and can be purged cleanly
    assert.equal(adapter.purgeLegacyM0Metadata(chatMetadata), true);
    assert.equal(chatMetadata.arcLedger, undefined);
    assert.equal(adapter.purgeLegacyM0Metadata(chatMetadata), false);

    // Load back from local + remote (identical contentHash -> ok)
    const loaded = await adapter.loadLedger(chatMetadata.arc_ledger_ref, 'chat_A');
    assert.equal(loaded.status, 'ok');
    assert.equal(loaded.ledger.lastArchivedFloor, 10);
    assert.equal(loaded.ledger.observations[0].fact, '苏清寒递来热茶🍵');

    // Fresh adapter (empty local IDB) warms cache from remote UTF-8 Base64 file
    const freshAdapter = createStorageAdapter({
      fetchImpl: mockFetch,
      debounceMs: 0,
    });
    const loadedRemoteOnly = await freshAdapter.loadLedger(chatMetadata.arc_ledger_ref, 'chat_A');
    assert.equal(loadedRemoteOnly.status, 'ok');
    assert.equal(loadedRemoteOnly.ledger.observations[0].fact, '苏清寒递来热茶🍵');
  });

  it('triggers Copy-on-Write new ledgerId and ASCII fileName when opened under a branched chatId', () => {
    const adapter = createStorageAdapter({ debounceMs: 0 });
    const same = adapter.resolveBranchCopyOnWrite(
      { ledgerId: 'lg_orig', fileName: 'arcledger_lg_orig.json', boundChatId: 'chat_A' },
      'chat_A',
    );
    assert.equal(same.branched, false);
    assert.equal(same.ledgerId, 'lg_orig');
    assert.equal(same.fileName, 'arcledger_lg_orig.json');
    assert.equal(same.boundChatId, 'chat_A');

    const cow = adapter.resolveBranchCopyOnWrite(
      { ledgerId: 'lg_orig', fileName: 'arcledger_lg_orig.json', boundChatId: 'chat_A' },
      'chat_B',
    );
    assert.equal(cow.branched, true);
    assert.notEqual(cow.ledgerId, 'lg_orig');
    assert.match(cow.fileName, ASCII_FILENAME_RE);
    assert.equal(cow.boundChatId, 'chat_B');
  });

  it('saveLedger enforces <500B pointer on long non-ASCII chatId and forks on branched currentChatId', async () => {
    const remoteFiles = new Map();
    const adapter = createStorageAdapter({
      fetchImpl: async (url, opts) => {
        if (url === '/api/files/upload') {
          const body = JSON.parse(opts.body);
          remoteFiles.set(body.name, body.data);
          return { ok: true, status: 200, text: async () => '{}' };
        }
        return { ok: false, status: 404, text: async () => '' };
      },
      debounceMs: 0,
    });

    const longChatId = '长分支名称_'.repeat(60);
    const chatMetadata = {};
    const origLedger = {
      schemaVersion: 2,
      ledgerId: 'lg_base',
      boundChatId: longChatId,
      lastArchivedFloor: 4,
      updatedAt: 500,
      observations: [],
      peers: {},
      relations: [],
      threads: [],
      customTables: {},
    };

    const ref1 = await adapter.saveLedger(origLedger, {
      chatMetadata,
      currentChatId: longChatId,
      immediate: true,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(ref1), 'utf8') < 500);
    assert.equal(adapter.resolveBranchCopyOnWrite(ref1, longChatId).branched, false);

    // Saving under a new branch chatId automatically isolates into a new ledgerId
    const ref2 = await adapter.saveLedger(origLedger, {
      chatMetadata,
      currentChatId: `${longChatId}_branch2`,
      immediate: true,
    });
    assert.notEqual(ref2.ledgerId, ref1.ledgerId);
    assert.notEqual(ref2.fileName, ref1.fileName);
    assert.ok(remoteFiles.has(ref1.fileName));
    assert.ok(remoteFiles.has(ref2.fileName));
  });

  it('Review Focus #4b: detects PC vs Mobile divergence as conflict unless one strictly dominates both updatedAt and lastArchivedFloor', async () => {
    const memIdb = new Map();
    const remoteLedger = {
      schemaVersion: 2,
      ledgerId: 'lg_1',
      boundChatId: 'c1',
      lastArchivedFloor: 20,
      updatedAt: 2000,
      contentHash: 'h_remote',
    };
    const localObj = {
      schemaVersion: 2,
      ledgerId: 'lg_1',
      boundChatId: 'c1',
      lastArchivedFloor: 20,
      updatedAt: 2000,
      contentHash: 'h_local',
    };
    memIdb.set('lg_1', localObj);

    let currentRemote = remoteLedger;
    const adapter = createStorageAdapter({
      idb: { get: async k => memIdb.get(k), set: async (k, v) => memIdb.set(k, v) },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(currentRemote),
      }),
      debounceMs: 0,
    });

    const conflictRes = await adapter.loadLedger(
      { ledgerId: 'lg_1', fileName: 'arcledger_lg_1.json', boundChatId: 'c1' },
      'c1',
    );
    assert.equal(conflictRes.status, 'conflict');
    assert.equal(conflictRes.ledger, null);
    assert.equal(conflictRes.localLedger.contentHash, 'h_local');
    assert.equal(conflictRes.remoteLedger.contentHash, 'h_remote');

    // Crossed dominance (remote newer updatedAt, local higher floor) -> still conflict
    currentRemote = { ...remoteLedger, updatedAt: 3000, lastArchivedFloor: 18 };
    const crossedRes = await adapter.loadLedger(
      { ledgerId: 'lg_1', fileName: 'arcledger_lg_1.json', boundChatId: 'c1' },
      'c1',
    );
    assert.equal(crossedRes.status, 'conflict');

    // Strict dominance on both updatedAt AND lastArchivedFloor -> resolves to dominant version
    currentRemote = { ...remoteLedger, updatedAt: 3000, lastArchivedFloor: 25 };
    const dominatedRes = await adapter.loadLedger(
      { ledgerId: 'lg_1', fileName: 'arcledger_lg_1.json', boundChatId: 'c1' },
      'c1',
    );
    assert.equal(dominatedRes.status, 'ok');
    assert.equal(dominatedRes.ledger.contentHash, 'h_remote');
    assert.equal(memIdb.get('lg_1').contentHash, 'h_remote');
  });

  it('loadLedger returns empty when ref is missing or neither local nor remote exists', async () => {
    const adapter = createStorageAdapter({
      fetchImpl: async () => ({ ok: false, status: 404, text: async () => '' }),
      debounceMs: 0,
    });
    const empty1 = await adapter.loadLedger(null, 'c1');
    assert.equal(empty1.status, 'empty');
    assert.equal(empty1.ledger, null);

    const empty2 = await adapter.loadLedger({ ledgerId: 'missing', boundChatId: 'c1' }, 'c1');
    assert.equal(empty2.status, 'empty');
    assert.equal(empty2.ledger, null);
  });

  it('validateAndParseImportPack rejects schemaVersion !== 2, missing containers, and >20MB payloads, and round-trips exportLedgerPack', () => {
    const adapter = createStorageAdapter({ debounceMs: 0 });

    assert.throws(() => adapter.validateAndParseImportPack(JSON.stringify({ schemaVersion: 1 })), /schemaVersion/i);

    assert.throws(
      () => adapter.validateAndParseImportPack(JSON.stringify({ schemaVersion: 2, ledgerId: 'lg_bad', observations: [] })),
      /peers|container/i,
    );

    const oversized = 'x'.repeat(20 * 1024 * 1024 + 1);
    assert.throws(() => adapter.validateAndParseImportPack(oversized), /20\s*MB|size|limit/i);

    const validLedger = {
      schemaVersion: 2,
      ledgerId: 'lg_x',
      observations: [{ id: 'o1', fact: '测试中文导入导出' }],
      peers: { p1: { name: '林月' } },
      relations: [],
      threads: [],
      customTables: { inventory: { rows: [] } },
    };
    const pack = adapter.exportLedgerPack(validLedger);
    const parsed = adapter.validateAndParseImportPack(pack);
    assert.equal(parsed.ledgerId, 'lg_x');
    assert.equal(parsed.observations[0].fact, '测试中文导入导出');
    assert.equal(parsed.peers.p1.name, '林月');
  });

  it('saveTemplate and listTemplates store and retrieve schema templates', async () => {
    const adapter = createStorageAdapter({ debounceMs: 0 });
    await adapter.saveTemplate('tpl_wuxia', {
      name: '武侠江湖',
      columns: ['内功', '门派', '声望'],
    });
    await adapter.saveTemplate('tpl_modern', {
      name: '现代都市',
      columns: ['职业', '存款'],
    });

    const list = await adapter.listTemplates();
    assert.equal(list.length, 2);
    const byId = Object.fromEntries(list.map(item => [item.templateId, item.data]));
    assert.equal(byId.tpl_wuxia.name, '武侠江湖');
    assert.deepEqual(byId.tpl_modern.columns, ['职业', '存款']);
  });

  it('enforces <500 UTF-8 bytes on arc_ledger_ref for 200-char CJK chatId and long custom ledgerId', async () => {
    const remoteFiles = new Map();
    const adapter = createStorageAdapter({
      fetchImpl: async (url, opts) => {
        if (url === '/api/files/upload') {
          const body = JSON.parse(opts.body);
          remoteFiles.set(body.name, body.data);
          return { ok: true, status: 200, text: async () => '{}' };
        }
        if (url.startsWith('/user/files/')) {
          const key = url.slice('/user/files/'.length);
          if (!remoteFiles.has(key)) return { ok: false, status: 404, text: async () => '' };
          return {
            ok: true,
            status: 200,
            text: async () => Buffer.from(remoteFiles.get(key), 'base64').toString('utf8'),
          };
        }
        throw new Error(`unexpected url ${url}`);
      },
      debounceMs: 0,
    });

    // 200 CJK chars (200 UTF-16 code units, 600 UTF-8 bytes)
    const cjkChatId = '长'.repeat(200);
    const chatMetaA = {};
    const refA = await adapter.saveLedger(
      {
        schemaVersion: 2,
        ledgerId: 'lg_cjk_test',
        boundChatId: cjkChatId,
        lastArchivedFloor: 3,
        updatedAt: 1000,
        observations: [],
        peers: {},
        relations: [],
        threads: [],
        customTables: {},
      },
      { chatMetadata: chatMetaA, currentChatId: cjkChatId, immediate: true },
    );
    assert.ok(Buffer.byteLength(JSON.stringify(chatMetaA.arc_ledger_ref), 'utf8') < 500);
    assert.equal(adapter.resolveBranchCopyOnWrite(refA, cjkChatId).branched, false);

    // Long custom ledgerId + 200-char CJK chatId combined
    const longLedgerId = 'custom_ledger_'.repeat(25);
    const chatMetaB = {};
    const refB = await adapter.saveLedger(
      {
        schemaVersion: 2,
        ledgerId: longLedgerId,
        boundChatId: cjkChatId,
        lastArchivedFloor: 8,
        updatedAt: 2000,
        observations: [{ id: 'obs_1', fact: '边界测试' }],
        peers: {},
        relations: [],
        threads: [],
        customTables: {},
      },
      { chatMetadata: chatMetaB, currentChatId: cjkChatId, immediate: true },
    );
    assert.ok(Buffer.byteLength(JSON.stringify(chatMetaB.arc_ledger_ref), 'utf8') < 500);
    assert.match(refB.fileName, ASCII_FILENAME_RE);

    const loaded = await adapter.loadLedger(chatMetaB.arc_ledger_ref, cjkChatId);
    assert.equal(loaded.status, 'ok');
    assert.equal(loaded.ledger.observations[0].fact, '边界测试');
  });

  it('registers IndexedDB tx.oncomplete before store.put executes so writes never miss completion', async () => {
    const stores = {
      ledgers: new Map(),
      schema_templates: new Map(),
    };
    const listenerEvents = [];
    const prevIndexedDB = globalThis.indexedDB;

    globalThis.indexedDB = {
      open() {
        const openReq = {};
        const db = {
          objectStoreNames: { contains: () => true },
          transaction(storeName, mode) {
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore() {
                return {
                  put(value, key) {
                    const req = {};
                    listenerEvents.push({
                      op: 'put',
                      mode,
                      storeName,
                      hasOnCompleteAtPut: typeof tx.oncomplete === 'function',
                    });
                    stores[storeName].set(key, value);
                    queueMicrotask(() => {
                      req.result = key;
                      req.onsuccess?.();
                      // Immediately fire tx.oncomplete in the same turn
                      tx.oncomplete?.();
                    });
                    return req;
                  },
                  get(key) {
                    const req = {};
                    queueMicrotask(() => {
                      req.result = stores[storeName].get(key);
                      req.onsuccess?.();
                    });
                    return req;
                  },
                  getAll() {
                    const req = {};
                    queueMicrotask(() => {
                      req.result = Array.from(stores[storeName].values());
                      req.onsuccess?.();
                    });
                    return req;
                  },
                };
              },
            };
            return tx;
          },
        };
        queueMicrotask(() => {
          openReq.result = db;
          openReq.onsuccess?.();
        });
        return openReq;
      },
    };

    try {
      const adapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });
      const ref = await adapter.saveLedger(
        {
          schemaVersion: 2,
          ledgerId: 'lg_idb_tx',
          boundChatId: 'chat_idb',
          lastArchivedFloor: 1,
          updatedAt: 100,
          observations: [],
          peers: {},
          relations: [],
          threads: [],
          customTables: {},
        },
        { currentChatId: 'chat_idb', immediate: true },
      );
      await adapter.saveTemplate('tpl_idb', { name: 'IDB模板' });

      assert.equal(ref.ledgerId, 'lg_idb_tx');
      assert.equal(listenerEvents.length, 2);
      assert.equal(listenerEvents[0].hasOnCompleteAtPut, true);
      assert.equal(listenerEvents[1].hasOnCompleteAtPut, true);

      const loaded = await adapter.loadLedger(ref, 'chat_idb');
      assert.equal(loaded.status, 'ok');
      assert.equal(loaded.ledger.ledgerId, 'lg_idb_tx');

      const templates = await adapter.listTemplates();
      assert.equal(templates.length, 1);
      assert.equal(templates[0].data.name, 'IDB模板');
    } finally {
      if (prevIndexedDB === undefined) {
        delete globalThis.indexedDB;
      } else {
        globalThis.indexedDB = prevIndexedDB;
      }
    }
  });

  it('prevents unhandledRejection when IndexedDB operation rejects before tx.onerror and falls back cleanly', async () => {
    const prevIndexedDB = globalThis.indexedDB;
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    globalThis.indexedDB = {
      open() {
        const openReq = {};
        const db = {
          objectStoreNames: { contains: () => true },
          transaction() {
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              error: new Error('tx aborted after put failure'),
              objectStore() {
                return {
                  put() {
                    const req = { error: new Error('put failed') };
                    queueMicrotask(() => {
                      req.onerror?.();
                      setTimeout(() => {
                        tx.onerror?.();
                      }, 0);
                    });
                    return req;
                  },
                  get() {
                    const req = { error: new Error('idb read unavailable') };
                    queueMicrotask(() => req.onerror?.());
                    return req;
                  },
                };
              },
            };
            return tx;
          },
        };
        queueMicrotask(() => {
          openReq.result = db;
          openReq.onsuccess?.();
        });
        return openReq;
      },
    };

    try {
      const adapter = createStorageAdapter({ fetchImpl: null, debounceMs: 0 });
      const ref = await adapter.saveLedger(
        {
          schemaVersion: 2,
          ledgerId: 'lg_fallback',
          boundChatId: 'chat_fb',
          lastArchivedFloor: 2,
          updatedAt: 300,
          observations: [{ id: 'o1', fact: '内存兜底保存成功' }],
          peers: {},
          relations: [],
          threads: [],
          customTables: {},
        },
        { currentChatId: 'chat_fb', immediate: true },
      );

      // Wait a macrotask tick so delayed tx.onerror fires
      await new Promise(resolve => setTimeout(resolve, 20));

      assert.equal(unhandled.length, 0);
      const loaded = await adapter.loadLedger(ref, 'chat_fb');
      assert.equal(loaded.status, 'ok');
      assert.equal(loaded.ledger.observations[0].fact, '内存兜底保存成功');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      if (prevIndexedDB === undefined) {
        delete globalThis.indexedDB;
      } else {
        globalThis.indexedDB = prevIndexedDB;
      }
    }
  });
});
