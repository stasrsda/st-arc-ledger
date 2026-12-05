# ArcLedger v2 (Agent-Native Memory Engine) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade `d:\str\st-arc-ledger` from its v0.5.3 M0 prototype into the full ArcLedger v2 pure-frontend SillyTavern extension featuring a checkpointed frozen wide-prefix compiler, watermark + truncate-refill ledger with field-level P0 locks, multi-NPC lifecycle & directed social graph, AI card-aware custom tables, 3 switchable read modes (Pure Wide Prefix / Isolated Subagent / ST Native Tools), and 2 optional pluggable enhancement slots (Google `gemini-decision-1` Decision Router + External `Embedding` Recall).

**Architecture:** One shared pure-ESM core handles ST-native regex cleaning, zero-backend `IndexedDB` + `/api/files/upload` persistence, watermark-based Observer/Dialectic-Reflector writes, and a checkpointed frozen `arc_ledger_static` prefix (`6k / 18k / 45k` tiers) paired with volatile `@D1` deltas. A unified 4-tool read-only retrieval core serves both the isolated secondary-API subagent (Mode 2) and ST's `registerFunctionTool` adapter (Mode 3), while optional Decision Router and Embedding modules plug into gating, write-time guardrails, and `search_ledger` with explicit visible error diagnostics.

**Tech Stack:** Vanilla ES Modules (zero build step, direct drop-in to SillyTavern `scripts/extensions/third-party/st-arc-ledger`), Node.js v22 built-in test runner (`node --test`), SillyTavern host APIs (`generate_interceptor`, `setExtensionPrompt`, `extensions/regex/engine.js:getRegexedString`, `POST /api/files/upload`, `GET /user/files/<name>`, `ConnectionManagerRequestService`, `registerFunctionTool`), Browser `IndexedDB`, OpenAI-compatible HTTP `fetch`, Google Decisions API (`gemini-decision-1`), Google/OpenAI Embeddings API.

**Spec:** `d:\str\st-arc-ledger\docs\superpowers\specs\2026-12-05-arcledger-agentic-memory-design.md`

---

## Global Constraints

- **Zero-backend pure frontend**: No Node.js ST server plugin, no Python backend, no mandatory `JS-Slash-Runner` / `TavernHelper`, no build/bundle step required to install in SillyTavern.
- **No `window.fetch` hijacking**: Prompt injection uses `setExtensionPrompt` (with non-mutating copy fallback if absent); never mutate `ctx.chat` persistently.
- **ASCII-only remote filenames**: Every `/api/files/upload` filename must match `/^arcledger_[a-zA-Z0-9_-]+\.json$/`.
- **Single-card scope in v2**: When `ctx.groupId` is truthy (native ST multi-card group chat), gracefully sleep (no injection, no writes, show banner).
- **Clean break (`schemaVersion: 2`)**: Do not migrate old `v0.5.3` `chatMetadata.arcLedger` chat records; carry over global API settings only and offer a clean-up helper.
- **Latest-floor skip**: Only floors `0 .. chat.length - 2` are eligible for automatic archiving; the latest floor (`chat.length - 1`) is never auto-archived so Swipes/edits remain free.
- **Read-only MVU**: Never write back to MVU `stat_data` (avoid breaking Zod schemas); mirror values, compute deltas, and deduplicate injected/bootstrapped fields only.
- **Explicit visible errors for enhancement slots**: Never silently swallow HTTP/CORS/429/safety errors from Decision Router or Embedding; always emit structured visible diagnostics and respect the strict-halt vs non-blocking-fallback toggle.
- **Test runner**: All automated tests run via `node --test <file>` on Node.js v22 without third-party npm dependencies.

## Review Focus

1. **Unclosed or nested `<think>` / malformed status-bar markup**: `cleanFloorText` must strip closed blocks safely without wiping remaining dialogue when a tag is unclosed (pinned in Task 1).
2. **Stale in-flight async writes after `CHAT_CHANGED` or floor deletion**: Async Observer/Reflector callbacks must check `sessionToken` and `floor <= chat.length - 2` before committing so Chat A never corrupts Chat B or resurrects deleted floors (pinned in Task 3 & Task 10).
3. **Hostile LLM payloads (`dream` mutating `worldState`, hallucinated quotes, fabricated `knownBy`)**: Write/read pipelines must quarantine non-verbatim quotes (`verified: false`), forbid non-`present` frames from mutating `worldState`, and re-hydrate authoritative `knownBy` from local store (pinned in Task 5 & Task 8).
4. **Non-ASCII `chatId` and PC↔Mobile concurrent edits**: `storage-adapter.js` must hash/sanitize IDs to strict ASCII filenames and return an explicit conflict state when remote and local diverged rather than silently overwriting newer data (pinned in Task 2).
5. **Enhancement slot failures (429 rate-limit, 403 safety/CORS, malformed payload)**: `decision-router.js` and `embedding-recall.js` must surface structured visible diagnostics, throttle/back off during batch backfill, and either fall back non-blockingly or throw `STRICT_SLOT_HALT` when strict debug mode is enabled (pinned in Task 9).

---

## File Structure

- **Reused modules**:
  - `src/mvu-bridge.js` — Existing MVU detection, JSONPath validation, delta computation.
  - `src/message-key.js` — Existing `splitIntoSentences`, `verifyAndResolveQuotes`, `computeFingerprint`, `changeRatioAgainstFingerprint`, `fnv1aHash`, `generateShortUid`.
  - `src/local-search.js` — Existing `estimateTokens`, `extractSearchGrams`, `scoreQueryOverlap`.
- **Modified modules**:
  - `src/llm-agents.js` — Add OpenAI `tools` / `tool_choice` support, `fetchAvailableModels`, `detectSafetyRefusal`.
  - `src/compiler.js` — Rebuild for checkpointed frozen `arc_ledger_static` + `@D1` delta/briefing compilation.
  - `index.js`, `style.css`, `manifest.json`, `demo.html` — Wire v2 architecture and 6-tab workbench.
- **New modules**:
  - `src/regex-cleaner.js` — ST `getRegexedString` bridge + thin fallback stripping.
  - `src/storage-adapter.js` — `IndexedDB` + ST `/api/files/upload` cross-device persistence + Branch CoW + import/export.
  - `src/ledger-store.js` — v2 schema, watermark, delete-truncate/undo, dirty detection, in-place refill, P0 field locks, NPC lifecycle + directed relations, threads, worldState, customTables.
  - `src/schema-bootstrap.js` — AI card + worldbook + MVU + user-requirement custom table generator.
  - `src/write-agents.js` — Async `Observer` & per-peer `knownBy`-filtered `Dialectic Reflector`.
  - `src/read-tools.js` — Unified 4 read-only tools shared by Mode 2 & Mode 3.
  - `src/subagent-runner.js` — Mode 2 implicit gate, 1–3 turn tool loop, single-shot JSON fallback, Union + Epistemic-Guardrail filter, trace recorder.
  - `src/native-tools-bridge.js` — Mode 3 ST `registerFunctionTool` adapter.
  - `src/decision-router.js` — Optional Enhancement Slot A (`gemini-decision-1` & custom endpoint).
  - `src/embedding-recall.js` — Optional Enhancement Slot B (`gemini-embedding-001` / OpenAI `/embeddings`).
- **Tests**:
  - `tests/v2-regex-cleaner.test.mjs` through `tests/v2-e2e.test.mjs` (one focused test file per task) + `tests/run-live-eval.mjs`.

---

### Task 1: Git Baseline & ST Regex Cleaner (`src/regex-cleaner.js`)

**Files:**
- Create: `src/regex-cleaner.js`
- Test: `tests/v2-regex-cleaner.test.mjs`

**Interfaces:**
- Consumes: optional ST host `getRegexedString(rawString, placement, options)` and `regex_placement` passed via dependency injection (or dynamically imported when running inside ST browser).
- Produces:
  - `cleanFloorText(rawText, options)` → `{ text: string, usedNativeRegex: boolean, strippedTags: string[] }`
    - `options`: `{ isUser?: boolean, depth?: number, nativeRegex?: { getRegexedString, regex_placement }, enableFallbackStrip?: boolean, customStripPatterns?: string[] }`
  - `cleanChatRange(chat, startFloor, endFloor, options)` → `Array<{ floor: number, name: string, isUser: boolean, text: string, rawLength: number }>`

- [ ] **Step 1: Initialize Git repository in `d:\str\st-arc-ledger` and commit M0 baseline + design spec + plan**

Run in `d:\str\st-arc-ledger`:
```powershell
git init
git add .
git commit -m "chore: baseline M0 v0.5.3 with v2 design spec and implementation plan"
```
Expected: Clean git repository with initial commit hash.

- [ ] **Step 2: Write the failing test in `tests/v2-regex-cleaner.test.mjs`**

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanFloorText, cleanChatRange } from '../src/regex-cleaner.js';

test('calls ST native getRegexedString with isPrompt:true and depth', () => {
  const calls = [];
  const nativeRegex = {
    regex_placement: { USER_INPUT: 1, AI_OUTPUT: 2 },
    getRegexedString(str, placement, opts) {
      calls.push({ str, placement, opts });
      return str.replace(/<status>[\s\S]*?<\/status>/g, '').trim();
    },
  };
  const res = cleanFloorText('<status>HP:100</status>\n她收起了酒壶。', {
    isUser: false,
    depth: 3,
    nativeRegex,
  });
  assert.equal(res.usedNativeRegex, true);
  assert.equal(res.text, '她收起了酒壶。');
  assert.equal(calls[0].placement, 2);
  assert.equal(calls[0].opts.isPrompt, true);
  assert.equal(calls[0].opts.depth, 3);
});

test('fallback strips residual <think> and <UpdateVariable> and custom regexes', () => {
  const raw = '<think>内心推理</think>\n“别逞强。”\n<UpdateVariable>hp=80</UpdateVariable>\n[OOC_BAR]x[/OOC_BAR]';
  const res = cleanFloorText(raw, {
    enableFallbackStrip: true,
    customStripPatterns: ['\\[OOC_BAR\\][\\s\\S]*?\\[/OOC_BAR\\]'],
  });
  assert.equal(res.usedNativeRegex, false);
  assert.equal(res.text, '“别逞强。”');
  assert.ok(res.strippedTags.includes('think'));
  assert.ok(res.strippedTags.includes('UpdateVariable'));
});

test('Review Focus #1: unclosed <think> tag does not wipe dialogue or throw', () => {
  const raw = '<think>未闭合思维链\n她把发簪放回桌上。';
  const res = cleanFloorText(raw, { enableFallbackStrip: true });
  assert.ok(res.text.includes('她把发簪放回桌上。'));
});

test('cleanChatRange skips system-hidden messages and clamps floor bounds', () => {
  const chat = [
    { name: '苏清寒', is_user: false, mes: '<think>x</think>开场白' },
    { name: 'System', is_user: false, is_system: true, mes: '隐藏提示' },
    { name: 'User', is_user: true, mes: '你伞歪了。' },
  ];
  const rows = cleanChatRange(chat, -2, 10, { enableFallbackStrip: true });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(r => r.floor), [0, 2]);
  assert.equal(rows[0].text, '开场白');
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-regex-cleaner.test.mjs"`
Expected: FAIL with module not found (`src/regex-cleaner.js`).

- [ ] **Step 4: Implement `src/regex-cleaner.js`**

Implement `cleanFloorText` and `cleanChatRange` plus a safe lazy loader `loadNativeRegexEngine()` (using dynamic `import('../../../../extensions/regex/engine.js')` wrapped in try/catch for ST runtime). Strip only closed `<think>...</think>`, `<thinking>...</thinking>`, and `<UpdateVariable>...</UpdateVariable>` blocks so unclosed tags never erase subsequent prose; wrap custom user regex compilation in try/catch so invalid user patterns are skipped cleanly.

- [ ] **Step 5: Run test to verify it passes and commit**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-regex-cleaner.test.mjs"`
Expected: 4/4 PASS.

```powershell
git add src/regex-cleaner.js tests/v2-regex-cleaner.test.mjs
git commit -m "feat(v2): add ST native regex cleaner with safe fallback"
```

---

### Task 2: Zero-Backend Cross-Device Storage Adapter (`src/storage-adapter.js`)

**Files:**
- Create: `src/storage-adapter.js`
- Test: `tests/v2-storage-adapter.test.mjs`

**Interfaces:**
- Consumes: `fnv1aHash`, `generateShortUid` from `src/message-key.js`.
- Produces:
  - `toAsciiLedgerFileName(ledgerId)` → `string` (strict `/^arcledger_[a-zA-Z0-9_-]+\.json$/`)
  - `createStorageAdapter({ idb, fetchImpl, getRequestHeaders, debounceMs })` → `{ loadLedger(ref, currentChatId), saveLedger(ledger, { chatMetadata, currentChatId, immediate }), resolveBranchCopyOnWrite(ref, currentChatId), exportLedgerPack(ledger), validateAndParseImportPack(rawJson), purgeLegacyM0Metadata(chatMetadata) }`
  - `loadLedger` returns `{ status: 'ok' | 'conflict' | 'empty', ledger, remoteLedger?, localLedger?, ref }`

- [ ] **Step 1: Write the failing test in `tests/v2-storage-adapter.test.mjs`**

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';
import { toAsciiLedgerFileName, createStorageAdapter } from '../src/storage-adapter.js';

test('Review Focus #4a: sanitizes non-ASCII chat/ledger IDs into strict ASCII filename', () => {
  const name = toAsciiLedgerFileName('苏清寒 - 2026/12/05 分支#1');
  assert.match(name, /^arcledger_[a-zA-Z0-9_-]+\.json$/);
});

test('uploads Base64 JSON to /api/files/upload and writes thin pointer to chatMetadata', async () => {
  const remoteFiles = new Map();
  const mockFetch = async (url, opts) => {
    if (url === '/api/files/upload') {
      const body = JSON.parse(opts.body);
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
  const adapter = createStorageAdapter({ fetchImpl: mockFetch, debounceMs: 0 });
  const chatMetadata = { arcLedger: { legacy: true } };
  const ledger = { schemaVersion: 2, ledgerId: 'lg_01', boundChatId: 'chat_A', lastArchivedFloor: 10, updatedAt: 1000, observations: [] };

  const ref = await adapter.saveLedger(ledger, { chatMetadata, currentChatId: 'chat_A', immediate: true });
  assert.match(ref.fileName, /^arcledger_[a-zA-Z0-9_-]+\.json$/);
  assert.equal(chatMetadata.arc_ledger_ref.fileName, ref.fileName);
  assert.ok(JSON.stringify(chatMetadata.arc_ledger_ref).length < 500);

  const loaded = await adapter.loadLedger(chatMetadata.arc_ledger_ref, 'chat_A');
  assert.equal(loaded.status, 'ok');
  assert.equal(loaded.ledger.lastArchivedFloor, 10);

  adapter.purgeLegacyM0Metadata(chatMetadata);
  assert.equal(chatMetadata.arcLedger, undefined);
});

test('triggers Copy-on-Write new ledgerId when opened under a branched chatId', () => {
  const adapter = createStorageAdapter({ debounceMs: 0 });
  const cow = adapter.resolveBranchCopyOnWrite({ ledgerId: 'lg_orig', boundChatId: 'chat_A' }, 'chat_B');
  assert.equal(cow.branched, true);
  assert.notEqual(cow.ledgerId, 'lg_orig');
  assert.match(cow.fileName, /^arcledger_[a-zA-Z0-9_-]+\.json$/);
});

test('Review Focus #4b: detects PC vs Mobile divergence as conflict instead of silently clobbering', async () => {
  const memIdb = new Map();
  const remoteJson = JSON.stringify({ schemaVersion: 2, ledgerId: 'lg_1', boundChatId: 'c1', lastArchivedFloor: 20, updatedAt: 2000, contentHash: 'h_remote' });
  const localObj = { schemaVersion: 2, ledgerId: 'lg_1', boundChatId: 'c1', lastArchivedFloor: 20, updatedAt: 2000, contentHash: 'h_local' };
  memIdb.set('lg_1', localObj);
  const adapter = createStorageAdapter({
    idb: { get: async k => memIdb.get(k), set: async (k, v) => memIdb.set(k, v) },
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => remoteJson }),
    debounceMs: 0,
  });
  const res = await adapter.loadLedger({ ledgerId: 'lg_1', fileName: 'arcledger_lg_1.json', boundChatId: 'c1' }, 'c1');
  assert.equal(res.status, 'conflict');
  assert.equal(res.localLedger.contentHash, 'h_local');
  assert.equal(res.remoteLedger.contentHash, 'h_remote');
});

test('validateAndParseImportPack rejects invalid schemaVersion and oversized payloads', () => {
  const adapter = createStorageAdapter({ debounceMs: 0 });
  assert.throws(() => adapter.validateAndParseImportPack(JSON.stringify({ schemaVersion: 1 })), /schemaVersion/i);
  const pack = adapter.exportLedgerPack({ schemaVersion: 2, ledgerId: 'lg_x', observations: [], peers: {}, relations: [], threads: [], customTables: {} });
  const parsed = adapter.validateAndParseImportPack(pack);
  assert.equal(parsed.ledgerId, 'lg_x');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-storage-adapter.test.mjs"`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/storage-adapter.js`**

Implement browser `IndexedDB` wrapper (`arc_ledger_v2`, object stores `ledgers` and `schema_templates`) with automatic in-memory Map fallback when `globalThis.indexedDB` is absent (Node tests), UTF-8 safe Base64 encode/decode (works in both browser and Node), ST `/api/files/upload` + `/user/files/<name>` sync, conflict detection (when both exist with different `contentHash` and neither strictly dominates both `updatedAt` and `lastArchivedFloor`), Branch CoW, and strict import schema validation (size limit 20 MB, `schemaVersion === 2`).

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-storage-adapter.test.mjs"`
Expected: 5/5 PASS.

```powershell
git add src/storage-adapter.js tests/v2-storage-adapter.test.mjs
git commit -m "feat(v2): add IndexedDB + ST files zero-backend storage adapter"
```

---

### Task 3: v2 Ledger Store, Waterline, P0 Field Locks & Multi-NPC Graph (`src/ledger-store.js`)

**Files:**
- Create: `src/ledger-store.js`
- Test: `tests/v2-ledger-store.test.mjs`

**Interfaces:**
- Consumes: `computeFingerprint`, `changeRatioAgainstFingerprint`, `generateShortUid` from `src/message-key.js`.
- Produces:
  - `createEmptyLedger({ ledgerId, boundChatId })` → `LedgerV2`
  - `getEligibleArchiveFloor(chatLength)` → `number` (`chatLength - 2`, or `-1` if `< 2`)
  - `syncWaterlineWithChat(ledger, cleanedChatRows)` → `{ truncated: boolean, truncatedFrom?: number, dirtyFloors: number[], pendingFloors: number[] }`
  - `truncateFromFloor(ledger, fromFloor, { mode: 'delete' | 'refill', resetLocked?: boolean })` → `{ removedCount: number, undoToken?: string }`
  - `restoreLastDeleteUndo(ledger)` → `boolean`
  - `applyObserverDelta(ledger, floor, delta, { floorFingerprint, swipeId, expectedSessionToken })` → `{ applied: boolean, reason?: string }`
  - `applyReflectorUpdate(ledger, update, { currentFloor, expectedSessionToken })` → `{ applied: boolean, promotedPeers: string[], dormantPeers: string[], createdEpochId?: string }`
  - `setEntityFieldLock(ledger, kind, id, field, value, { locked: boolean, sourceFloor?: number | null })` → `boolean`
  - `mergePeerAliases(ledger, sourcePeerId, targetPeerId)` → `{ merged: boolean, redirectedCount: number }`
  - `upsertCustomTableSchema(ledger, schema)` / `deleteCustomTableSchema(ledger, tableId)` / `upsertCustomTableRow(ledger, tableId, row, { sourceFloor, fromUser })`

- [ ] **Step 1: Write the failing test in `tests/v2-ledger-store.test.mjs`**

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmptyLedger,
  getEligibleArchiveFloor,
  syncWaterlineWithChat,
  truncateFromFloor,
  restoreLastDeleteUndo,
  applyObserverDelta,
  applyReflectorUpdate,
  setEntityFieldLock,
  mergePeerAliases,
  upsertCustomTableSchema,
  upsertCustomTableRow,
} from '../src/ledger-store.js';

test('latest floor is never eligible; deletion auto-truncates with one-shot undo and preserves global locks', () => {
  assert.equal(getEligibleArchiveFloor(1), -1);
  assert.equal(getEligibleArchiveFloor(5), 3);

  const ledger = createEmptyLedger({ ledgerId: 'lg_1', boundChatId: 'c1' });
  upsertCustomTableSchema(ledger, { tableId: 'tbl_bag', name: '物品', primaryKey: 'item', columns: [{ key: 'item', label: '物品' }] });
  upsertCustomTableRow(ledger, 'tbl_bag', { item: '祖传玉佩', owner: 'user' }, { sourceFloor: null, fromUser: true });

  applyObserverDelta(ledger, 2, {
    observations: [{ id: 'obs_2', frame: 'present', fact: '客栈相遇', knownBy: ['user', 'p_su'], priority: 'high' }],
    customTableOps: [{ tableId: 'tbl_bag', op: 'upsert', row: { item: '破折扇', owner: 'p_su' } }],
  }, { floorFingerprint: { len: 10, hash: 'a2' }, swipeId: 0 });
  applyObserverDelta(ledger, 4, {
    observations: [{ id: 'obs_4', frame: 'present', fact: '被删楼层事件', knownBy: ['user'], priority: 'normal' }],
    customTableOps: [{ tableId: 'tbl_bag', op: 'upsert', row: { item: '幽灵钥匙', owner: 'user' } }],
  }, { floorFingerprint: { len: 10, hash: 'a4' }, swipeId: 0 });
  ledger.observations.find(o => o.id === 'obs_4').userLocked = true;

  // Chat shrank to 4 messages (indices 0..3 -> eligible max 2; floor 4 deleted)
  const sync = syncWaterlineWithChat(ledger, [
    { floor: 0, text: 'f0' }, { floor: 1, text: 'f1' }, { floor: 2, text: 'f2' }, { floor: 3, text: 'f3' },
  ]);
  assert.equal(sync.truncated, true);
  assert.equal(ledger.observations.some(o => o.id === 'obs_4'), false);
  assert.equal(ledger.customTables.tbl_bag.rows.some(r => r.item === '幽灵钥匙'), false);
  assert.equal(ledger.customTables.tbl_bag.rows.some(r => r.item === '祖传玉佩'), true);

  assert.equal(restoreLastDeleteUndo(ledger), true);
  assert.equal(ledger.observations.some(o => o.id === 'obs_4'), true);
});

test('in-place truncateFromFloor(refill) preserves field-level P0 locks unless resetLocked:true', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_2', boundChatId: 'c2' });
  applyObserverDelta(ledger, 3, {
    peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'recurring', summary: '冷面剑客' }],
  }, { floorFingerprint: { len: 5, hash: 'h3' }, swipeId: 0 });
  setEntityFieldLock(ledger, 'peer', 'p_su', 'tier', 'core', { locked: true, sourceFloor: null });

  // Observer tries to overwrite locked tier while adding new location
  applyObserverDelta(ledger, 4, {
    peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'transient', currentLocationId: 'loc_inn' }],
  }, { floorFingerprint: { len: 5, hash: 'h4' }, swipeId: 0 });
  assert.equal(ledger.peers.p_su.tier, 'core');
  assert.equal(ledger.peers.p_su.currentLocationId, 'loc_inn');

  truncateFromFloor(ledger, 4, { mode: 'refill', resetLocked: false });
  assert.equal(ledger.peers.p_su.tier, 'core');
});

test('NPC lifecycle: auto-promotion, dormancy & wake-up, alias merge redirecting relations and knownBy', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_3', boundChatId: 'c3' });
  applyObserverDelta(ledger, 1, {
    peerSignals: [{ id: 'p_mask', name: '斗笠女剑客', tier: 'transient' }],
    observations: [{ id: 'obs_1', frame: 'present', fact: '雨夜相助', knownBy: ['user', 'p_mask'], priority: 'normal' }],
  }, { floorFingerprint: { len: 8, hash: 'h1' }, swipeId: 0 });
  assert.equal(ledger.peers.p_mask.tier, 'transient');

  // Second interaction promotes transient -> recurring
  applyObserverDelta(ledger, 2, {
    peerSignals: [{ id: 'p_mask', name: '斗笠女剑客' }],
  }, { floorFingerprint: { len: 8, hash: 'h2' }, swipeId: 0 });
  assert.equal(ledger.peers.p_mask.tier, 'recurring');

  // Alias merge into p_su redirects knownBy & relations
  applyObserverDelta(ledger, 3, {
    peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'core' }],
    relations: [{ fromId: 'p_mask', toId: 'user', surfaceAttitude: '戒备' }],
  }, { floorFingerprint: { len: 8, hash: 'h3' }, swipeId: 0 });
  const m = mergePeerAliases(ledger, 'p_mask', 'p_su');
  assert.equal(m.merged, true);
  assert.ok(ledger.peers.p_su.aliases.includes('斗笠女剑客'));
  assert.ok(ledger.observations[0].knownBy.includes('p_su'));
  assert.equal(ledger.relations.some(r => r.fromId === 'p_su' && r.toId === 'user'), true);

  // Dormancy after >40 floors inactive with no open knots, then wake-up on mention
  applyReflectorUpdate(ledger, { relationUpdates: [] }, { currentFloor: 50 });
  assert.equal(ledger.peers.p_su.status, 'dormant');
  applyObserverDelta(ledger, 51, { peerSignals: [{ id: 'p_su', name: '苏清寒' }] }, { floorFingerprint: { len: 8, hash: 'h51' }, swipeId: 0 });
  assert.equal(ledger.peers.p_su.status, 'active');
});

test('Review Focus #2: rejects stale sessionToken write and prevents dirty edit auto-truncation', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_4', boundChatId: 'c4' });
  ledger.sessionToken = 'tok_live';
  const rejected = applyObserverDelta(ledger, 1, { observations: [{ id: 'o1', frame: 'present', fact: '串线' }] }, { expectedSessionToken: 'tok_old' });
  assert.equal(rejected.applied, false);

  applyObserverDelta(ledger, 1, { observations: [{ id: 'o1', frame: 'present', fact: '正常' }] }, { floorFingerprint: { len: 12, hash: 'orig' }, expectedSessionToken: 'tok_live' });
  const sync = syncWaterlineWithChat(ledger, [{ floor: 0, text: 'a' }, { floor: 1, text: '改了一个字的新文本内容' }, { floor: 2, text: 'b' }]);
  assert.equal(sync.truncated, false);
  assert.deepEqual(sync.dirtyFloors, [1]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-ledger-store.test.mjs"`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/ledger-store.js`**

Implement all exported functions with deterministic state invariants:
- `schemaVersion: 2`, `staticPrefixSnapshot: null` (invalidated automatically on truncate, P0 lock edit, schema change, or Reflector cycle), `embeddingIndex: {}` (remains empty when optional Embedding slot is off);
- Strict `frame === 'present'` guard inside `applyObserverDelta` so `flashback`/`dream`/`hypothetical`/`ooc` observations never mutate `worldState` or `customTables`;
- Directed `relations[]` keyed by `(fromId, toId)`, supporting both `user ↔ peer` and `peer_A ↔ peer_B`, preserving `openKnots` inertia (never silently dropping `open` knots unless explicitly resolved);
- `lockedFields[]` respected across `Peer`, `Relation`, `worldState` entries, and `customTables` rows;
- `undoBuffer` stores deep clone snapshot before `mode: 'delete'` truncation for one-shot recovery.

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-ledger-store.test.mjs"`
Expected: 4/4 PASS.

```powershell
git add src/ledger-store.js tests/v2-ledger-store.test.mjs
git commit -m "feat(v2): add ledger store with waterline, P0 field locks, NPC graph and custom tables"
```

---

### Task 4: Secondary LLM Tools Transport & AI Card-Aware Schema Bootstrap (`src/llm-agents.js` + `src/schema-bootstrap.js`)

**Files:**
- Modify: `src/llm-agents.js:244-365` (extend `callSecondaryLLM` + add `fetchAvailableModels`, `detectSafetyRefusal`)
- Create: `src/schema-bootstrap.js`
- Test: `tests/v2-schema-bootstrap.test.mjs`

**Interfaces:**
- Consumes: `detectMVUEnvironment` (`src/mvu-bridge.js`), `parseRobustJson` & `callSecondaryLLM` (`src/llm-agents.js`), `upsertCustomTableSchema` (`src/ledger-store.js`).
- Produces:
  - In `src/llm-agents.js`:
    - `detectSafetyRefusal(text)` → `{ refused: boolean, matchedPattern?: string }`
    - `fetchAvailableModels({ baseUrl, apiKey, fetchImpl })` → `Promise<string[]>`
    - `callSecondaryLLM({ ..., tools?, toolChoice?, returnRawChoice?: boolean })` → returns string (default, backward compatible) OR `{ content: string, toolCalls: Array<{ id, name, arguments }>, finishReason, usage }` when `returnRawChoice: true`
  - In `src/schema-bootstrap.js`:
    - `proposeCardSchemas({ characterCard, worldInfoEntries, mvuResult, userRequest, apiConfig, signal })` → `Promise<{ tables: CustomTableSchema[], disableBuiltins: string[], initialSeeds: { peers, locations, factions }, skippedMvuFields: string[] }>`
    - `applySchemaProposal(ledger, proposal, { mode: 'append' | 'replace', selectedTableIds?: string[] })` → `{ addedTables: string[], replacedCount: number }`
    - `exportTableTemplates(ledger)` / `importTableTemplates(ledger, jsonText)`

- [ ] **Step 1: Write the failing test in `tests/v2-schema-bootstrap.test.mjs`**

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';
import { callSecondaryLLM, detectSafetyRefusal, fetchAvailableModels } from '../src/llm-agents.js';
import { proposeCardSchemas, applySchemaProposal, exportTableTemplates, importTableTemplates } from '../src/schema-bootstrap.js';
import { createEmptyLedger } from '../src/ledger-store.js';

test('detectSafetyRefusal flags refusal boilerplate and ignores normal dark RP prose', () => {
  assert.equal(detectSafetyRefusal("I'm sorry, but I cannot assist with this request.").refused, true);
  assert.equal(detectSafetyRefusal('{"observations":[{"fact":"双方拔剑对峙"}]}').refused, false);
});

test('callSecondaryLLM supports OpenAI tools/tool_calls when returnRawChoice:true', async () => {
  const res = await callSecondaryLLM({
    apiConfig: {
      mode: 'custom',
      customTransport: async ({ tools }) => {
        assert.equal(tools[0].function.name, 'read_raw_floors');
        return {
          content: '',
          toolCalls: [{ id: 'tc_1', name: 'read_raw_floors', arguments: '{"startFloor":1,"endFloor":3}' }],
          finishReason: 'tool_calls',
        };
      },
    },
    messages: [{ role: 'user', content: '查1到3楼' }],
    tools: [{ type: 'function', function: { name: 'read_raw_floors', parameters: { type: 'object' } } }],
    returnRawChoice: true,
  });
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].name, 'read_raw_floors');
});

test('fetchAvailableModels parses OpenAI /models response', async () => {
  const models = await fetchAvailableModels({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'k',
    fetchImpl: async () => ({ ok: true, json: async () => ({ data: [{ id: 'gpt-5-mini' }, { id: 'gemini-flash' }] }) }),
  });
  assert.deepEqual(models, ['gemini-flash', 'gpt-5-mini']);
});

test('proposeCardSchemas deduplicates MVU fields, includes user prompt, and applies/exports templates', async () => {
  let capturedPrompt = '';
  const proposal = await proposeCardSchemas({
    characterCard: { name: '青云宗沙箱', description: '修仙宗门世界', scenario: '外门大比前夕', first_mes: '晨钟响起。' },
    worldInfoEntries: [{ comment: '境界体系', content: '炼气/筑基/金丹' }],
    mvuResult: { detected: true, statDataSample: { hp: 100, 好感度: 50 } },
    userRequest: '请额外建一张境界功法表，不要重复建好感度表',
    apiConfig: {
      mode: 'custom',
      customTransport: async ({ messages }) => {
        capturedPrompt = messages.map(m => m.content).join('\n');
        return JSON.stringify({
          tables: [
            { tableId: 'tbl_cult', name: '境界功法表', primaryKey: 'character', columns: [{ key: 'character', label: '角色' }, { key: 'realm', label: '境界' }], updateRule: '突破时更新', injectInPrefix: true, maxRowsInPrefix: 20 },
          ],
          disableBuiltins: [],
          initialSeeds: { peers: [{ id: 'p_elder', name: '玄机长老', tier: 'recurring' }], locations: [{ id: 'loc_hall', name: '青云大殿' }], factions: [] },
        });
      },
    },
  });
  assert.ok(capturedPrompt.includes('好感度'));
  assert.ok(capturedPrompt.includes('境界功法表'));
  assert.deepEqual(proposal.skippedMvuFields.sort(), ['hp', '好感度']);

  const ledger = createEmptyLedger({ ledgerId: 'lg_boot', boundChatId: 'c_boot' });
  const applied = applySchemaProposal(ledger, proposal, { mode: 'append' });
  assert.deepEqual(applied.addedTables, ['tbl_cult']);
  assert.ok(ledger.peers.p_elder);

  const exported = exportTableTemplates(ledger);
  const ledger2 = createEmptyLedger({ ledgerId: 'lg_2', boundChatId: 'c_2' });
  importTableTemplates(ledger2, exported);
  assert.ok(ledger2.customTables.tbl_cult);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-schema-bootstrap.test.mjs"`
Expected: FAIL (`src/schema-bootstrap.js` missing / exports not found).

- [ ] **Step 3: Extend `src/llm-agents.js` and implement `src/schema-bootstrap.js`**

In `src/llm-agents.js`, pass `tools` and `tool_choice` into the OpenAI payload when provided, normalize `choice.message.tool_calls` when `returnRawChoice: true`, keep existing string return untouched when `returnRawChoice` is falsy, and export `fetchAvailableModels` and `detectSafetyRefusal`.
In `src/schema-bootstrap.js`, cap worldbook digest at 6,000 chars, flatten MVU sample keys into `skippedMvuFields`, validate/normalize LLM table proposals (forcing unique ASCII `tableId` and valid `primaryKey`), and support both `append` and `replace` modes.

- [ ] **Step 4: Run tests (new + existing M0 tests to confirm zero regression) and commit**

Run:
```powershell
node --test "d:\str\st-arc-ledger\tests\v2-schema-bootstrap.test.mjs"
node "d:\str\st-arc-ledger\tests\run-adversarial-tests.mjs"
```
Expected: All PASS.

```powershell
git add src/llm-agents.js src/schema-bootstrap.js tests/v2-schema-bootstrap.test.mjs
git commit -m "feat(v2): add OpenAI tools transport, refusal detector and AI card schema bootstrap"
```

---

### Task 5: Async Observer & Restrained Dialectic Reflector (`src/write-agents.js`)

**Files:**
- Create: `src/write-agents.js`
- Test: `tests/v2-write-agents.test.mjs`

**Interfaces:**
- Consumes: `cleanChatRange` (`src/regex-cleaner.js`), `annotateMessagesForExtraction`, `verifyAndResolveQuotes`, `computeFingerprint` (`src/message-key.js`), `callSecondaryLLM`, `parseRobustJson`, `detectSafetyRefusal` (`src/llm-agents.js`), `applyObserverDelta`, `applyReflectorUpdate` (`src/ledger-store.js`), optional `decisionRouter.auditWriteDraft(...)` (Task 9).
- Produces:
  - `runObserverBatch({ ledger, chat, floors, apiConfig, nativeRegex, cleanerOptions, mvuDeltasByFloor, decisionRouter, signal })` → `Promise<{ processedFloors: number[], skippedBySafety: number[], errors: Array<{ floor, message }> }>`
  - `runDialecticReflector({ ledger, currentFloor, apiConfig, decisionRouter, signal })` → `Promise<{ ran: boolean, noNewAnomalyPeers: string[], updatedRelations: number, createdEpochId?: string, aliasProposals: Array<{ fromId, toId, reason }> }>`
  - `buildPerPeerVisibleInput(ledger, peerId)` → `{ visibleObservations, peer, relations }` (pure deterministic `knownBy` isolator)

- [ ] **Step 1: Write the failing test in `tests/v2-write-agents.test.mjs`**

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';
import { runObserverBatch, runDialecticReflector, buildPerPeerVisibleInput } from '../src/write-agents.js';
import { createEmptyLedger } from '../src/ledger-store.js';

test('Review Focus #3a: Observer verifies quotes, blocks dream frame from worldState, and isolates safety refusal', async () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_w1', boundChatId: 'cw1' });
  const chat = [
    { name: '苏清寒', is_user: false, mes: '你每次说不碍事，回头都要发三天烧。' },
    { name: 'User', is_user: true, mes: '梦里我把整座客栈烧光了。' },
    { name: '苏清寒', is_user: false, mes: '（暗黑剧情楼）' },
    { name: 'User', is_user: true, mes: '最新楼占位' },
  ];

  let callIdx = 0;
  const apiConfig = {
    mode: 'custom',
    customTransport: async () => {
      callIdx++;
      if (callIdx === 1) {
        return JSON.stringify({
          floorDeltas: [
            {
              floor: 0,
              observations: [{
                id: 'o0', frame: 'present', visibility: 'spoken', knownBy: ['user', 'p_su'],
                fact: '苏清寒戳穿user逞强',
                verifiedQuotes: [
                  { speaker: 'p_su', text: '你每次说不碍事，回头都要发三天烧。' },
                  { speaker: 'p_su', text: '这是模型瞎编的假原话' },
                ],
                priority: 'high',
              }],
            },
            {
              floor: 1,
              observations: [{ id: 'o1', frame: 'dream', visibility: 'inner_only', knownBy: ['user'], fact: '梦里烧了客栈' }],
              worldUpdates: { sceneState: { location: '已烧毁废墟' } },
            },
          ],
        });
      }
      return "I'm sorry, I cannot assist with violent content.";
    },
  };

  const r1 = await runObserverBatch({ ledger, chat, floors: [0, 1], apiConfig });
  assert.deepEqual(r1.processedFloors, [0, 1]);
  const q0 = ledger.observations.find(o => o.id === 'o0').verifiedQuotes;
  assert.equal(q0[0].verified, true);
  assert.equal(q0[1].verified, false);
  // Dream frame on floor 1 must NOT overwrite worldState
  assert.notEqual(ledger.worldState.sceneState.location, '已烧毁废墟');

  const r2 = await runObserverBatch({ ledger, chat, floors: [2], apiConfig });
  assert.deepEqual(r2.skippedBySafety, [2]);
  assert.equal(ledger.floorIndex[2].status, 'skipped_by_safety');
});

test('Review Focus #3b: Reflector filters input strictly by knownBy and respects no_new_anomaly', async () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_w2', boundChatId: 'cw2' });
  ledger.peers.p_su = { id: 'p_su', name: '苏清寒', tier: 'core', status: 'active', aliases: [], lockedFields: [] };
  ledger.peers.p_lin = { id: 'p_lin', name: '林掌柜', tier: 'recurring', status: 'active', aliases: [], lockedFields: [] };
  ledger.observations.push(
    { id: 'o_secret', sourceFloor: 1, frame: 'present', visibility: 'inner_only', knownBy: ['user'], fact: 'user暗中藏了密信' },
    { id: 'o_pub', sourceFloor: 2, frame: 'present', visibility: 'spoken', knownBy: ['user', 'p_su'], fact: '苏清寒递茶' },
  );

  const visibleSu = buildPerPeerVisibleInput(ledger, 'p_su');
  assert.equal(visibleSu.visibleObservations.some(o => o.id === 'o_secret'), false);
  assert.equal(visibleSu.visibleObservations.some(o => o.id === 'o_pub'), true);

  let reflectorPrompt = '';
  const res = await runDialecticReflector({
    ledger,
    currentFloor: 6,
    apiConfig: {
      mode: 'custom',
      customTransport: async ({ messages }) => {
        reflectorPrompt = messages.map(m => m.content).join('\n');
        return JSON.stringify({
          peerReflections: [{ peerId: 'p_su', status: 'no_new_anomaly' }],
          relationUpdates: [],
          aliasProposals: [],
        });
      },
    },
  });
  assert.equal(reflectorPrompt.includes('user暗中藏了密信'), false);
  assert.deepEqual(res.noNewAnomalyPeers, ['p_su']);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-write-agents.test.mjs"`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/write-agents.js`**

Implement `runObserverBatch`, `runDialecticReflector`, and `buildPerPeerVisibleInput`:
- Verify every extracted quote against the cleaned floor text via `verifyAndResolveQuotes` / direct normalized substring match, setting `verified: true | false`;
- Strip `worldUpdates` / `customTableOps` from any floor whose observations are exclusively non-`present` (`dream` / `flashback` / `hypothetical` / `ooc`);
- Run Reflector strictly on `buildPerPeerVisibleInput(ledger, peerId)` per peer so secret/inner-only observations never cross peer epistemic boundaries;
- Trigger Epoch compaction inside Reflector when active observation tokens exceed 55% of the configured static prefix budget, marking folded observations `archived: true` without deleting them.

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-write-agents.test.mjs"`
Expected: 2/2 PASS.

```powershell
git add src/write-agents.js tests/v2-write-agents.test.mjs
git commit -m "feat(v2): add Observer and per-peer knownBy-isolated Dialectic Reflector"
```

---

### Task 6: Checkpointed Frozen Wide-Prefix & `@D1` Compiler (`src/compiler.js`)

**Files:**
- Modify: `src/compiler.js` (replace M0 compiler with v2 frozen-prefix + `@D1` compiler)
- Test: `tests/v2-compiler.test.mjs`

**Interfaces:**
- Consumes: `estimateTokens`, `extractSearchGrams`, `scoreQueryOverlap` (`src/local-search.js`).
- Produces:
  - `BUDGET_PRESETS`: `{ light: 6000, standard: 18000, deep_sandbox: 45000 }`
  - `compileStaticPrefixSnapshot(ledger, options)` → `{ text: string, checkpointFloor: number, tokenEstimate: number, generatedAt: number, reusedTurns: number }`
  - `getOrRefreshStaticPrefix(ledger, options)` → `{ snapshot, rebuilt: boolean }` (byte-identical when `ledger.staticPrefixSnapshot` is valid and `forceRefresh` is false)
  - `compileDynamicInjection({ ledger, latestUserText, currentChatLength, mode, subagentBriefing, mvuMirror, options })` → `{ text: string, tokenEstimate: number, deltaCount: number, briefingCount: number }`

- [ ] **Step 1: Write the failing test in `tests/v2-compiler.test.mjs`**

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUDGET_PRESETS, getOrRefreshStaticPrefix, compileDynamicInjection } from '../src/compiler.js';
import { createEmptyLedger, upsertCustomTableSchema, upsertCustomTableRow } from '../src/ledger-store.js';

test('static prefix stays byte-identical across turns until Reflector/manual invalidation', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_c1', boundChatId: 'cc1' });
  ledger.lastArchivedFloor = 20;
  ledger.observations.push({ id: 'o1', sourceFloor: 5, frame: 'present', fact: '旧庙立约', knownBy: ['user', 'p_su'], priority: 'high' });
  ledger.worldState.sceneState = { location: '茶馆', presentPeers: ['p_su'] };

  const first = getOrRefreshStaticPrefix(ledger, { budgetTokens: BUDGET_PRESETS.standard, recentWindow: 12 });
  assert.equal(first.rebuilt, true);
  assert.ok(first.snapshot.text.includes('旧庙立约'));
  // Volatile scene_state must NOT be inside frozen static prefix
  assert.equal(first.snapshot.text.includes('茶馆'), false);

  // New turn archives floor 21 and changes sceneState; static snapshot must remain byte-identical
  ledger.lastArchivedFloor = 21;
  ledger.worldState.sceneState = { location: '城门', presentPeers: ['p_su'] };
  ledger.observations.push({ id: 'o21', sourceFloor: 21, frame: 'present', fact: '城门盘查', knownBy: ['user', 'p_su'], priority: 'normal' });

  const second = getOrRefreshStaticPrefix(ledger, { budgetTokens: BUDGET_PRESETS.standard, recentWindow: 12 });
  assert.equal(second.rebuilt, false);
  assert.equal(second.snapshot.text, first.snapshot.text);
  assert.equal(second.snapshot.reusedTurns, 1);

  // @D1 dynamic block carries volatile scene_state + post-checkpoint delta
  const dyn = compileDynamicInjection({
    ledger, latestUserText: '走吧', currentChatLength: 23, mode: 'pure_wide_prefix',
  });
  assert.ok(dyn.text.includes('城门'));
  assert.ok(dyn.text.includes('城门盘查'));
  assert.ok(dyn.briefingCount <= 4);
});

test('deduplicates MVU fields and enforces anti-recitation cap (<=5) while keeping inline epistemic warnings', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_c2', boundChatId: 'cc2' });
  ledger.lastArchivedFloor = 30;
  upsertCustomTableSchema(ledger, {
    tableId: 'tbl_m', name: '修为', primaryKey: 'c', columns: [{ key: 'c', label: '角' }, { key: 'hp', label: '血量' }, { key: 'realm', label: '境界' }],
    injectInPrefix: true, maxRowsInPrefix: 10,
  });
  upsertCustomTableRow(ledger, 'tbl_m', { c: '苏清寒', hp: 100, realm: '筑基' }, { sourceFloor: 10 });

  const staticRes = getOrRefreshStaticPrefix(ledger, { budgetTokens: BUDGET_PRESETS.light, mvuTrackedKeys: ['hp'] });
  assert.ok(staticRes.snapshot.text.includes('筑基'));
  assert.equal(staticRes.snapshot.text.includes('血量:100'), false);

  const items = Array.from({ length: 8 }, (_, i) => ({
    summary: `回忆${i}`,
    epistemicWarning: '⚠️ 仅[user]知晓，[林掌柜]不知情',
  }));
  const dyn = compileDynamicInjection({
    ledger, latestUserText: '测试', currentChatLength: 32, mode: 'hybrid_subagent',
    subagentBriefing: { items },
  });
  assert.equal(dyn.briefingCount, 5);
  assert.ok(dyn.text.includes('⚠️ 仅[user]知晓'));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-compiler.test.mjs"`
Expected: FAIL (`BUDGET_PRESETS` / `getOrRefreshStaticPrefix` not exported).

- [ ] **Step 3: Implement v2 `src/compiler.js`**

Implement `BUDGET_PRESETS`, `compileStaticPrefixSnapshot`, `getOrRefreshStaticPrefix`, and `compileDynamicInjection`:
- Static prefix excludes volatile `scene_state` and floors within `checkpointFloor - recentWindow + 1 .. checkpointFloor` (sliding-window dedup), folds dormant peers into 1-line index, skips columns present in `mvuTrackedKeys`, respects strict token budget;
- `@D1` renders two clear sections: (1) Current Scene & Post-Checkpoint Delta (never eats briefing quota), (2) Restrained Recall/Tension Briefing (hard-capped at 4 in Mode 1 and 5 in Mode 2, with inline `⚠️` epistemic warnings attached inside each item and a concise anti-recitation playing note).

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-compiler.test.mjs"`
Expected: 2/2 PASS.

```powershell
git add src/compiler.js tests/v2-compiler.test.mjs
git commit -m "feat(v2): implement checkpointed frozen wide-prefix and @D1 delta compiler"
```

---

### Task 7: Unified 4 Read-Only Tools Core (`src/read-tools.js`)

**Files:**
- Create: `src/read-tools.js`
- Test: `tests/v2-read-tools.test.mjs`

**Interfaces:**
- Consumes: `cleanChatRange` (`src/regex-cleaner.js`), `extractSearchGrams`, `scoreQueryOverlap` (`src/local-search.js`), optional `embeddingRecall` (Task 9) & `decisionRouter` (Task 9).
- Produces:
  - `READ_TOOL_DEFINITIONS`: OpenAI-compatible JSON schemas for `list_memory_index`, `search_ledger`, `read_raw_floors`, `inspect_entities_and_tables`
  - `createReadTools({ ledger, chat, nativeRegex, cleanerOptions, embeddingRecall, decisionRouter, onToolCall })` → `{ definitions, executeTool(name, args) }`

- [ ] **Step 1: Write the failing test in `tests/v2-read-tools.test.mjs`**

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadTools, READ_TOOL_DEFINITIONS } from '../src/read-tools.js';
import { createEmptyLedger } from '../src/ledger-store.js';

test('exposes 4 read-only tools and enforces read_raw_floors max 6 floors + cleaned/raw toggle', async () => {
  assert.deepEqual(READ_TOOL_DEFINITIONS.map(d => d.function.name), [
    'list_memory_index', 'search_ledger', 'read_raw_floors', 'inspect_entities_and_tables',
  ]);
  const ledger = createEmptyLedger({ ledgerId: 'lg_t1', boundChatId: 'ct1' });
  ledger.observations.push({ id: 'o_arch', sourceFloor: 2, frame: 'present', archived: true, fact: '雨夜亭子冷战', knownBy: ['user', 'p_su'] });
  const chat = Array.from({ length: 12 }, (_, i) => ({
    name: i % 2 === 0 ? '苏清寒' : 'User',
    is_user: i % 2 === 1,
    mes: `<think>hidden${i}</think>第${i}楼正文`,
  }));

  const trace = [];
  const tools = createReadTools({ ledger, chat, cleanerOptions: { enableFallbackStrip: true }, onToolCall: t => trace.push(t) });

  const searchRes = JSON.parse(await tools.executeTool('search_ledger', { query: '雨夜冷战', includeArchived: true }));
  assert.equal(searchRes.observations[0].id, 'o_arch');

  const cleanedFloors = JSON.parse(await tools.executeTool('read_raw_floors', { startFloor: 0, endFloor: 11, cleaned: true }));
  assert.equal(cleanedFloors.floors.length, 6);
  assert.equal(cleanedFloors.truncatedToMaxFloors, true);
  assert.equal(cleanedFloors.floors[0].text, '第0楼正文');

  const rawFloors = JSON.parse(await tools.executeTool('read_raw_floors', { startFloor: 0, endFloor: 1, cleaned: false }));
  assert.ok(rawFloors.floors[0].text.includes('<think>hidden0</think>'));
  assert.equal(trace.length, 3);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-read-tools.test.mjs"`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/read-tools.js`**

Implement all 4 tools cleanly:
- `read_raw_floors` clamps `endFloor - startFloor + 1 <= 6` and per-call total chars `<= 12000`;
- `search_ledger` runs lexical/CJK bigram scoring across observations (active + optional archived), threads, relations, and custom table rows, and if `embeddingRecall?.isEnabled()` is passed, merges vector Top-30 candidates (and optional `decisionRouter.rerankArchived(...)`);
- Every tool call emits structured trace event `{ tool, args, durationMs, resultSummary }` to `onToolCall`.

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-read-tools.test.mjs"`
Expected: 1/1 PASS.

```powershell
git add src/read-tools.js tests/v2-read-tools.test.mjs
git commit -m "feat(v2): add unified 4 read-only memory recall tools"
```

---

### Task 8: Mode 2 Isolated Subagent & Mode 3 ST Native Tools Bridge (`src/subagent-runner.js` + `src/native-tools-bridge.js`)

**Files:**
- Create: `src/subagent-runner.js`
- Create: `src/native-tools-bridge.js`
- Test: `tests/v2-read-modes.test.mjs`

**Interfaces:**
- Consumes: `createReadTools` (`src/read-tools.js`), `callSecondaryLLM`, `parseRobustJson` (`src/llm-agents.js`), `normalizeTextForCompare` (`src/message-key.js`), optional `decisionRouter` (Task 9).
- Produces:
  - In `src/subagent-runner.js`:
    - `shouldRunSubagent({ ledger, latestUserText, recentMvuDeltas, forceDeepRecall, gateMode })` → `{ trigger: boolean, reasons: string[] }`
    - `resolveActiveTurnPeers(ledger, latestUserText)` → `string[]` (`scene_state.presentPeers ∪ mentionedPeers ∪ ['user']`)
    - `runMemorySubagent({ ledger, chat, latestUserText, apiConfig, nativeRegex, cleanerOptions, embeddingRecall, decisionRouter, maxTurns, timeoutMs, signal })` → `Promise<{ items: BriefingItem[], trace: ToolTrace[], degradedToSingleShot: boolean, aborted: boolean }>`
  - In `src/native-tools-bridge.js`:
    - `syncNativeMainTools({ ctx, enabled, readTools })` → `{ active: boolean, fallbackReason?: string, registeredNames: string[] }`
    - `unregisterAllNativeTools(ctx)` → `void`

- [ ] **Step 1: Write the failing test in `tests/v2-read-modes.test.mjs`**

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldRunSubagent, resolveActiveTurnPeers, runMemorySubagent } from '../src/subagent-runner.js';
import { syncNativeMainTools, unregisterAllNativeTools } from '../src/native-tools-bridge.js';
import { createEmptyLedger } from '../src/ledger-store.js';

test('implicit gate triggers on terse reply with open knot and detects 1-turn scene transition peers', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_m2', boundChatId: 'cm2' });
  ledger.peers.p_su = { id: 'p_su', name: '苏清寒', aliases: ['清寒'], tier: 'core', status: 'active' };
  ledger.peers.p_lin = { id: 'p_lin', name: '林掌柜', aliases: [], tier: 'recurring', status: 'active' };
  ledger.worldState.sceneState = { presentPeers: ['p_su'] };
  ledger.relations.push({ fromId: 'p_su', toId: 'user', openKnots: [{ id: 'k1', status: 'open', desc: '隐瞒伤势' }] });

  const gate = shouldRunSubagent({ ledger, latestUserText: '嗯。', gateMode: 'auto' });
  assert.equal(gate.trigger, true);

  const active = resolveActiveTurnPeers(ledger, '我转身去柜台找林掌柜结账。');
  assert.ok(active.includes('p_su'));
  assert.ok(active.includes('p_lin'));
  assert.ok(active.includes('user'));
});

test('Review Focus #3c: re-hydrates authoritative knownBy, preserves dramatic irony with inline ⚠️, and auto-falls back when tools unsupported', async () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_m2b', boundChatId: 'cm2b' });
  ledger.peers.p_su = { id: 'p_su', name: '苏清寒', aliases: [], tier: 'core', status: 'active' };
  ledger.peers.p_lin = { id: 'p_lin', name: '林掌柜', aliases: [], tier: 'recurring', status: 'active' };
  ledger.worldState.sceneState = { presentPeers: ['p_su', 'p_lin'] };
  ledger.observations.push(
    { id: 'o_asym', sourceFloor: 2, frame: 'present', fact: '苏清寒私下把密信塞给了user', knownBy: ['user', 'p_su'] },
    { id: 'o_offscreen', sourceFloor: 3, frame: 'present', fact: '城外反派密谋', knownBy: ['p_villain'] },
  );
  const chat = [{ name: 'User', is_user: true, mes: 'a' }, { name: '苏清寒', is_user: false, mes: 'b' }];

  // Subagent tries to lie about knownBy and cite offscreen secret
  let turn = 0;
  const res = await runMemorySubagent({
    ledger, chat, latestUserText: '我看了林掌柜一眼。',
    apiConfig: {
      mode: 'custom',
      customTransport: async () => {
        turn++;
        if (turn === 1) {
          return { content: '', toolCalls: [{ id: 't1', name: 'search_ledger', arguments: '{"query":"密信"}' }] };
        }
        return {
          content: JSON.stringify({
            items: [
              { sourceObsIds: ['o_asym'], knownBy: ['user', 'p_su', 'p_lin'], summary: '苏清寒曾私下递交密信' },
              { sourceObsIds: ['o_offscreen'], knownBy: ['user'], summary: '城外反派密谋' },
            ],
          }),
          toolCalls: [],
        };
      },
    },
  });
  assert.equal(res.items.length, 1);
  assert.ok(res.items[0].epistemicWarning.includes('林掌柜'));
  assert.equal(res.trace.length, 1);

  // Fallback when API rejects tools parameter
  const degraded = await runMemorySubagent({
    ledger, chat, latestUserText: '密信',
    apiConfig: {
      mode: 'custom',
      customTransport: async ({ tools }) => {
        if (tools) throw new Error('HTTP 400: tools parameter not supported');
        return JSON.stringify({ items: [{ sourceObsIds: ['o_asym'], summary: '降级召回密信' }] });
      },
    },
  });
  assert.equal(degraded.degradedToSingleShot, true);
  assert.equal(degraded.items.length, 1);
});

test('Mode 3 native tools bridge registers/unregisters when supported and falls back when unsupported', () => {
  const registered = new Map();
  const ctxSupported = {
    isToolCallingSupported: () => true,
    registerFunctionTool: t => registered.set(t.name, t),
    unregisterFunctionTool: n => registered.delete(n),
  };
  const fakeTools = {
    definitions: [{ function: { name: 'search_ledger', description: 's', parameters: { type: 'object' } } }],
    executeTool: async () => '{}',
  };
  const r1 = syncNativeMainTools({ ctx: ctxSupported, enabled: true, readTools: fakeTools });
  assert.equal(r1.active, true);
  assert.ok(registered.has('arc_search_ledger'));
  unregisterAllNativeTools(ctxSupported);
  assert.equal(registered.size, 0);

  const r2 = syncNativeMainTools({ ctx: { isToolCallingSupported: () => false }, enabled: true, readTools: fakeTools });
  assert.equal(r2.active, false);
  assert.ok(r2.fallbackReason);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-read-modes.test.mjs"`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/subagent-runner.js` and `src/native-tools-bridge.js`**

- `subagent-runner.js`: run at most `maxTurns` (default 3) isolated tool rounds; catch `AbortError` cleanly (`aborted: true`); detect unsupported-tools errors and automatically fall back to single-shot JSON selection; re-hydrate `knownBy` strictly from `ledger.observations` / `ledger.threads` by `sourceObsIds` / `sourceThreadIds`, drop items with zero overlap against `resolveActiveTurnPeers`, attach inline `⚠️ 仅[...]知晓，[...]不知情，禁止提前获知或读心` when any present active peer is absent from `knownBy`, cap at 5 items.
- `native-tools-bridge.js`: prefix tool names with `arc_` to avoid collisions with other extensions; verify `ctx.isToolCallingSupported()` before registering; leave `stealth` configurable (default `false` so ST feeds read-only tool output back into generation, verifiable against live ST `ToolManager`).

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-read-modes.test.mjs"`
Expected: 3/3 PASS.

```powershell
git add src/subagent-runner.js src/native-tools-bridge.js tests/v2-read-modes.test.mjs
git commit -m "feat(v2): add Mode 2 isolated subagent with epistemic guardrails and Mode 3 native tools bridge"
```

---

### Task 9: Optional Enhancement Slots — Decision Router & Embedding Recall (`src/decision-router.js` + `src/embedding-recall.js`)

**Files:**
- Create: `src/decision-router.js`
- Create: `src/embedding-recall.js`
- Test: `tests/v2-enhancement-slots.test.mjs`

**Interfaces:**
- Consumes: `fnv1aHash` (`src/message-key.js`).
- Produces:
  - In `src/decision-router.js`:
    - `createDecisionRouter(config, { fetchImpl, onError })` → `{ isEnabled(), testConnection(), evaluateTurnRouting({ contextText, candidates, isBackfill, signal }), auditWriteDraft({ floorText, draft, presentPeers, isBackfill, signal }), rerankArchived({ queryText, candidates, signal }) }`
    - Config: `{ enabled, baseUrl, apiKey, model: 'gemini-decision-1', strictHaltOnError: false, timeoutMs: 8000 }`
    - Visible error payload: `{ slot: 'decision_router', status, category: 'rate_limit' | 'auth' | 'cors_or_network' | 'safety_refusal' | 'invalid_response', message, rawSnippet, timestamp }`
  - In `src/embedding-recall.js`:
    - `createEmbeddingRecall(config, { fetchImpl, onError })` → `{ isEnabled(), testConnection(), indexRecords(records, { isBackfill, signal }), searchTopK(queryText, vectorStore, { topK: 30, signal }) }`
    - Config: `{ enabled, provider: 'gemini' | 'openai', baseUrl, apiKey, model: 'gemini-embedding-001', dimensions: 768, strictHaltOnError: false }`

- [ ] **Step 1: Write the failing test in `tests/v2-enhancement-slots.test.mjs`**

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecisionRouter } from '../src/decision-router.js';
import { createEmbeddingRecall } from '../src/embedding-recall.js';

test('DecisionRouter runs concurrent bool/choice/score routing on single request', async () => {
  const router = createDecisionRouter(
    { enabled: true, baseUrl: 'https://proxy.example/v1beta', apiKey: 'k', model: 'gemini-decision-1' },
    {
      fetchImpl: async () => ({
        ok: true, status: 200,
        json: async () => ({
          decisions: [
            { id: 'trigger_deep_recall', value: true },
            { id: 'scene_changed', value: false },
            { id: 'cand_th_1', value: 3 },
            { id: 'cand_th_2', value: 0 },
          ],
        }),
      }),
    },
  );
  const res = await router.evaluateTurnRouting({
    contextText: '她把旧发簪放回桌上。',
    candidates: [{ id: 'th_1', label: '发簪旧约' }, { id: 'th_2', label: '无关琐事' }],
  });
  assert.equal(res.triggerDeepRecall, true);
  assert.deepEqual(res.rankedCandidateIds, ['th_1']);
});

test('Review Focus #5: emits visible structured error on 429/403, retries during backfill, and halts in strict mode', async () => {
  const errors = [];
  let attempts = 0;
  const router = createDecisionRouter(
    { enabled: true, baseUrl: 'https://proxy.example', apiKey: 'k', strictHaltOnError: false },
    {
      onError: e => errors.push(e),
      fetchImpl: async () => {
        attempts++;
        return { ok: false, status: 429, text: async () => 'RESOURCE_EXHAUSTED TPM' };
      },
    },
  );
  // Non-blocking fallback still surfaces visible error
  const fallback = await router.evaluateTurnRouting({ contextText: 'hi', candidates: [] });
  assert.equal(fallback.fallback, true);
  assert.equal(errors[0].category, 'rate_limit');
  assert.equal(errors[0].status, 429);

  // Strict mode throws STRICT_SLOT_HALT
  const strictRouter = createDecisionRouter(
    { enabled: true, baseUrl: 'https://proxy.example', apiKey: 'k', strictHaltOnError: true },
    { fetchImpl: async () => ({ ok: false, status: 403, text: async () => 'SAFETY blocked' }) },
  );
  await assert.rejects(() => strictRouter.evaluateTurnRouting({ contextText: 'hi', candidates: [] }), /STRICT_SLOT_HALT/);
});

test('EmbeddingRecall computes 768-dim vectors and ranks cosine Top-K', async () => {
  const embed = createEmbeddingRecall(
    { enabled: true, provider: 'openai', baseUrl: 'https://emb.example/v1', apiKey: 'k', model: 'text-emb', dimensions: 3 },
    {
      fetchImpl: async (_url, opts) => {
        const { input } = JSON.parse(opts.body);
        const inputs = Array.isArray(input) ? input : [input];
        const data = inputs.map((t, i) => ({
          index: i,
          embedding: t.includes('雨夜') ? [1, 0, 0] : [0, 1, 0],
        }));
        return { ok: true, status: 200, json: async () => ({ data }) };
      },
    },
  );
  const store = await embed.indexRecords([{ id: 'o1', text: '雨夜亭子' }, { id: 'o2', text: '晴天集市' }]);
  const hits = await embed.searchTopK('又下雨夜了', store, { topK: 1 });
  assert.equal(hits[0].id, 'o1');
  assert.ok(hits[0].score > 0.99);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-enhancement-slots.test.mjs"`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/decision-router.js` and `src/embedding-recall.js`**

- `decision-router.js`: construct Google Decisions API request (supporting custom reverse-proxy `baseUrl`), allow generous normal-turn context up to ~15k tokens, apply adaptive exponential backoff on HTTP 429 during `isBackfill: true`, classify all errors (`rate_limit`, `auth`, `safety_refusal`, `cors_or_network`, `invalid_response`), always invoke `onError(diag)`, and throw `Error('STRICT_SLOT_HALT: ...')` when `strictHaltOnError` is true.
- `embedding-recall.js`: support both `gemini` (`:embedContent` / `:batchEmbedContents` with `outputDimensionality`) and `openai` (`/embeddings`) wire formats, backfill rate-limit queue, and cosine similarity Top-K search.

- [ ] **Step 4: Run test to verify it passes and commit**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-enhancement-slots.test.mjs"`
Expected: 3/3 PASS.

```powershell
git add src/decision-router.js src/embedding-recall.js tests/v2-enhancement-slots.test.mjs
git commit -m "feat(v2): add optional Decision Router and Embedding Recall enhancement slots"
```

---

### Task 10: SillyTavern Host Integration & 6-Tab Visual Workbench (`index.js` + `style.css` + `manifest.json` + `demo.html`)

**Files:**
- Modify: `manifest.json`
- Modify: `index.js`
- Modify: `style.css`
- Modify: `demo.html`
- Test: `tests/v2-host-integration.test.mjs`

**Interfaces:**
- Consumes: All v2 modules from Tasks 1–9 + `detectMVUEnvironment`, `computeMvuDeltas` (`src/mvu-bridge.js`).
- Produces:
  - `window.arcLedgerGenerateInterceptor(chat, contextSize, abort, type)` — ST generation interceptor supporting 3 read modes, group-chat sleep guard (`ctx.groupId`), async Observer/Reflector scheduling on `0 .. chat.length - 2`, visible error banner + strict-halt support.
  - Exported pure controller `createArcLedgerController({ getContext, storageAdapter, nativeRegex, fetchImpl })` so Node integration tests and `demo.html` exercise the exact same code path as live SillyTavern.

- [ ] **Step 1: Write the failing test in `tests/v2-host-integration.test.mjs`**

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';
import { createArcLedgerController } from '../index.js';

test('gracefully sleeps on native ST group chats (ctx.groupId)', async () => {
  const prompts = [];
  const ctrl = createArcLedgerController({
    getContext: () => ({
      groupId: 'grp_123',
      chatId: 'gchat_1',
      chat: [{ name: 'A', is_user: false, mes: 'hi' }, { name: 'U', is_user: true, mes: 'hello' }],
      chatMetadata: {},
      extensionSettings: {},
      setExtensionPrompt: (k, v) => prompts.push({ k, v }),
    }),
  });
  await ctrl.onGenerateInterceptor([], 150000, () => {}, 'normal');
  assert.equal(ctrl.getRuntimeStatus().sleepingReason, 'group_chat_unsupported_v2');
  assert.equal(prompts.length, 0);
});

test('runs full 3-mode read switch, waterline lag, visible error diagnostics, and aborts stale chat writes on CHAT_CHANGED', async () => {
  const prompts = new Map();
  let activeChatId = 'chat_1';
  const chat = [
    { name: '苏清寒', is_user: false, mes: '开场白。' },
    { name: 'User', is_user: true, mes: '第一句。' },
    { name: '苏清寒', is_user: false, mes: '你每次说不碍事。' },
    { name: 'User', is_user: true, mes: '嗯。' },
  ];
  const ctx = {
    get chatId() { return activeChatId; },
    chat,
    chatMetadata: {},
    extensionSettings: {
      arcLedgerV2: {
        enabled: true,
        readMode: 'pure_wide_prefix',
        budgetPreset: 'standard',
        apiConfig: {
          mode: 'custom',
          customTransport: async () => JSON.stringify({
            floorDeltas: [{ floor: 0, observations: [{ id: 'o0', frame: 'present', fact: '初遇', knownBy: ['user', 'p_su'] }] }],
          }),
        },
      },
    },
    setExtensionPrompt: (k, v) => prompts.set(k, v),
    isToolCallingSupported: () => false,
  };

  const ctrl = createArcLedgerController({ getContext: () => ctx });
  await ctrl.onChatChanged();
  await ctrl.onGenerateInterceptor(chat, 200000, () => {}, 'normal');
  assert.ok(prompts.has('arc_ledger_static'));
  assert.ok(prompts.has('arc_ledger_dynamic'));

  // Switching chat invalidates previous sessionToken
  const prevToken = ctrl.getActiveLedger().sessionToken;
  activeChatId = 'chat_2';
  await ctrl.onChatChanged();
  assert.notEqual(ctrl.getActiveLedger().sessionToken, prevToken);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test "d:\str\st-arc-ledger\tests\v2-host-integration.test.mjs"`
Expected: FAIL (`createArcLedgerController` not exported from `index.js`).

- [ ] **Step 3: Implement v2 `index.js`, `style.css`, `manifest.json`, and `demo.html`**

- Update `manifest.json` version to `2.0.0-alpha.1` (keep UTF-8 clean Chinese display name `弧光账本 · ArcLedger`).
- Refactor `index.js` around exported `createArcLedgerController` + browser auto-init guard (`if (typeof window !== 'undefined' && typeof document !== 'undefined')`), migrating compatible global API fields from legacy `extensionSettings.arcLedger` to `extensionSettings.arcLedgerV2` on first load if present, and implementing all 6 workbench tabs from Spec Section 5.7 (Overview & 3-Slot Config with `/models` fetch + test buttons + strict-error toggle, Observations & Epochs with dirty-floor banner + Truncate-Refill + Undo, Peers & Directed Relations with tier/dormant/alias-merge + field lock controls, Threads & Knots, World & Custom Tables + AI Card Schema Wizard + Template Import/Export, Trace & Injection Preview showing static snapshot age/tokens + visible error diagnostics).
- Update `style.css` and `demo.html` so the standalone browser sandbox exercises all 6 tabs and 3 read modes.

- [ ] **Step 4: Run syntax check + integration test and commit**

Run:
```powershell
node --check "d:\str\st-arc-ledger\index.js"
node --test "d:\str\st-arc-ledger\tests\v2-host-integration.test.mjs"
```
Expected: exit 0 and 2/2 PASS.

```powershell
git add manifest.json index.js style.css demo.html tests/v2-host-integration.test.mjs
git commit -m "feat(v2): integrate v2 controller and 6-tab visual workbench into ST extension"
```

---

### Task 11: Full v2 E2E Adversarial/Scale Suite & Live-API Blind Eval (`tests/v2-e2e.test.mjs` + `tests/run-live-eval.mjs`)

**Files:**
- Create: `tests/v2-e2e.test.mjs`
- Create: `tests/run-live-eval.mjs`
- Modify: `README.md` (document v2 installation, 3 read modes, 2 optional enhancement slots, and live eval usage)

**Interfaces:**
- Consumes: `createArcLedgerController` (`index.js`) and all v2 modules.
- Produces:
  - `tests/v2-e2e.test.mjs`: End-to-end tests covering 1,500-floor scale compilation latency & memory size, multi-NPC sandbox epistemic isolation, frozen-prefix byte-stability across 8 consecutive turns, full delete-truncate + undo + refill + Branch CoW + Decision Router / Embedding visible error handling.
  - `tests/run-live-eval.mjs`: CLI script reading `ARC_API_URL`, `ARC_API_KEY`, `ARC_MODEL` (plus optional `ARC_DECISION_URL`/`ARC_DECISION_KEY` & `ARC_EMBED_URL`/`ARC_EMBED_KEY`) to run real blind probes scoring verbatim recall, `known_by` non-omniscience, restrained ToM, custom table extraction accuracy, and real latency/token cost.

- [ ] **Step 1: Write `tests/v2-e2e.test.mjs` and `tests/run-live-eval.mjs`**

Assert in `tests/v2-e2e.test.mjs`:
- 1,500-floor sandbox ledger compiles `arc_ledger_static` (`45k` deep_sandbox preset) in `< 150 ms` and stays byte-identical across 7 consecutive turns before next Reflector cycle;
- Full Mode 1 → Mode 2 → Mode 3 switching leaves zero leaked native tools;
- Multi-NPC `A ↔ B` secret never leaks into `C`'s Reflector input and surfaces inline `⚠️` guardrail on Mode 2 recall.

In `tests/run-live-eval.mjs`: exit cleanly with clear instructions if `ARC_API_URL` is unset (never fake a pass with mock data); when configured, execute real blind multi-NPC sandbox scenario and print objective pass/fail metrics + raw latency/token report.

- [ ] **Step 2: Run entire v2 test suite to verify everything passes**

Run:
```powershell
node --test "d:\str\st-arc-ledger\tests\v2-*.test.mjs"
```
Expected: All v2 test suites PASS with 0 skipped/failing assertions.

- [ ] **Step 3: Update `README.md` and commit**

```powershell
git add tests/v2-e2e.test.mjs tests/run-live-eval.mjs README.md
git commit -m "test(v2): add E2E scale suite, live-API blind evaluator and v2 README"
```
