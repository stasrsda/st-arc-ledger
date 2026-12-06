import test from 'node:test';
import assert from 'node:assert/strict';
import { computeFingerprint, fnv1aHash } from '../src/message-key.js';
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
  deleteCustomTableSchema,
  upsertCustomTableRow,
} from '../src/ledger-store.js';

test('latest floor is never eligible; deletion auto-truncates with one-shot undo and preserves global locks & schemas', () => {
  assert.equal(getEligibleArchiveFloor(0), -1);
  assert.equal(getEligibleArchiveFloor(1), -1);
  assert.equal(getEligibleArchiveFloor(2), 0);
  assert.equal(getEligibleArchiveFloor(5), 3);

  const ledger = createEmptyLedger({ ledgerId: 'lg_1', boundChatId: 'c1' });
  assert.equal(ledger.schemaVersion, 2);
  assert.equal(ledger.staticPrefixSnapshot, null);
  assert.deepEqual(ledger.embeddingIndex, {});

  upsertCustomTableSchema(ledger, {
    tableId: 'tbl_bag',
    name: '物品',
    primaryKey: 'item',
    columns: [{ key: 'item', label: '物品' }, { key: 'owner', label: '持有者' }],
  });
  upsertCustomTableRow(ledger, 'tbl_bag', { item: '祖传玉佩', owner: 'user' }, { sourceFloor: null, fromUser: true });

  applyObserverDelta(ledger, 2, {
    observations: [{ id: 'obs_2', frame: 'present', fact: '客栈相遇', knownBy: ['user', 'p_su'], priority: 'high' }],
    customTableOps: [{ tableId: 'tbl_bag', op: 'upsert', row: { item: '破折扇', owner: 'p_su' } }],
  }, { floorFingerprint: { len: 10, hash: 'a2' }, swipeId: 0 });

  applyObserverDelta(ledger, 4, {
    observations: [{ id: 'obs_4', frame: 'present', fact: '被删楼层事件', knownBy: ['user'], priority: 'normal' }],
    customTableOps: [{ tableId: 'tbl_bag', op: 'upsert', row: { item: '幽灵钥匙', owner: 'user' } }],
  }, { floorFingerprint: { len: 10, hash: 'a4' }, swipeId: 0 });

  // Floor-bound hand-edited lock MUST still be dropped when the floor itself is deleted
  ledger.observations.find(o => o.id === 'obs_4').userLocked = true;
  ledger.staticPrefixSnapshot = { text: 'cached', checkpointFloor: 4 };

  // Chat shrank to 4 messages (indices 0..3 -> eligible max 2; floors >= 3 dropped)
  const sync = syncWaterlineWithChat(ledger, [
    { floor: 0, text: 'f0' },
    { floor: 1, text: 'f1' },
    { floor: 2, text: 'f2' },
    { floor: 3, text: 'f3' },
  ]);
  assert.equal(sync.truncated, true);
  assert.equal(sync.truncatedFrom, 3);
  assert.equal(ledger.staticPrefixSnapshot, null);
  assert.equal(ledger.observations.some(o => o.id === 'obs_4'), false);
  assert.equal(ledger.observations.some(o => o.id === 'obs_2'), true);
  assert.equal(ledger.customTables.tbl_bag.rows.some(r => r.item === '幽灵钥匙'), false);
  assert.equal(ledger.customTables.tbl_bag.rows.some(r => r.item === '祖传玉佩'), true);
  assert.ok(ledger.customTables.tbl_bag.schema);

  // One-shot undo restores deleted records once and clears buffer
  assert.equal(restoreLastDeleteUndo(ledger), true);
  assert.equal(ledger.observations.some(o => o.id === 'obs_4'), true);
  assert.equal(ledger.customTables.tbl_bag.rows.some(r => r.item === '幽灵钥匙'), true);
  assert.equal(restoreLastDeleteUndo(ledger), false);
});

test('in-place truncateFromFloor(refill) preserves field-level P0 locks unless resetLocked:true and skips locked fields on Observer', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_2', boundChatId: 'c2' });
  applyObserverDelta(ledger, 3, {
    peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'recurring', summary: '冷面剑客' }],
  }, { floorFingerprint: { len: 5, hash: 'h3' }, swipeId: 0 });

  ledger.staticPrefixSnapshot = { text: 'frozen', checkpointFloor: 3 };
  const locked = setEntityFieldLock(ledger, 'peer', 'p_su', 'tier', 'core', { locked: true, sourceFloor: null });
  assert.equal(locked, true);
  assert.equal(ledger.staticPrefixSnapshot, null);

  // Observer tries to overwrite locked tier while updating unlocked currentLocationId
  applyObserverDelta(ledger, 4, {
    peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'transient', currentLocationId: 'loc_inn' }],
  }, { floorFingerprint: { len: 5, hash: 'h4' }, swipeId: 0 });
  assert.equal(ledger.peers.p_su.tier, 'core');
  assert.equal(ledger.peers.p_su.currentLocationId, 'loc_inn');

  // Refill with resetLocked: false keeps field-level lock
  ledger.staticPrefixSnapshot = { text: 'frozen2', checkpointFloor: 4 };
  truncateFromFloor(ledger, 4, { mode: 'refill', resetLocked: false });
  assert.equal(ledger.staticPrefixSnapshot, null);
  assert.equal(ledger.peers.p_su.tier, 'core');
  assert.ok(ledger.peers.p_su.lockedFields.includes('tier'));

  // Re-apply floor 4 then refill with resetLocked: true clears locks on entities touched at >= 4
  applyObserverDelta(ledger, 4, {
    peerSignals: [{ id: 'p_su', name: '苏清寒', currentLocationId: 'loc_gate' }],
  }, { floorFingerprint: { len: 5, hash: 'h4b' }, swipeId: 0 });
  truncateFromFloor(ledger, 4, { mode: 'refill', resetLocked: true });
  assert.equal(ledger.peers.p_su.lockedFields.includes('tier'), false);
});

test('NPC lifecycle: auto-promotion, dormancy & wake-up, alias merge redirecting knownBy, threads, sceneState and duplicate relations', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_3', boundChatId: 'c3' });
  applyObserverDelta(ledger, 1, {
    peerSignals: [{ id: 'p_mask', name: '斗笠女剑客', tier: 'transient' }],
    observations: [{ id: 'obs_1', frame: 'present', fact: '雨夜相助', knownBy: ['user', 'p_mask'], priority: 'normal' }],
    threads: [{ id: 'th_1', type: 'plot_mystery', title: '真实身份', involvedPeers: ['p_mask'], knownBy: ['user', 'p_mask'], status: 'resolved', resolvedFloor: 1 }],
    worldUpdates: { sceneState: { location: '荒庙', presentPeers: ['p_mask'] } },
  }, { floorFingerprint: { len: 8, hash: 'h1' }, swipeId: 0 });
  assert.equal(ledger.peers.p_mask.tier, 'transient');

  // Second interaction promotes transient -> recurring
  applyObserverDelta(ledger, 2, {
    peerSignals: [{ id: 'p_mask', name: '斗笠女剑客' }],
  }, { floorFingerprint: { len: 8, hash: 'h2' }, swipeId: 0 });
  assert.equal(ledger.peers.p_mask.tier, 'recurring');

  // Alias merge into p_su redirects knownBy, involvedPeers, presentPeers & merges duplicate relations
  applyObserverDelta(ledger, 3, {
    peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'core' }],
    relations: [
      { fromId: 'p_mask', toId: 'user', surfaceAttitude: '戒备', openKnots: [{ id: 'k_mask', desc: '怀疑跟踪', status: 'resolved', resolvedFloor: 3 }] },
      { fromId: 'p_su', toId: 'user', innerAttitude: '外冷内热' },
    ],
  }, { floorFingerprint: { len: 8, hash: 'h3' }, swipeId: 0 });

  const m = mergePeerAliases(ledger, 'p_mask', 'p_su');
  assert.equal(m.merged, true);
  assert.ok(m.redirectedCount >= 3);
  assert.equal(ledger.peers.p_mask.status, 'merged');
  assert.equal(ledger.peers.p_mask.mergedInto, 'p_su');
  assert.ok(ledger.peers.p_su.aliases.includes('斗笠女剑客'));
  assert.ok(ledger.observations[0].knownBy.includes('p_su'));
  assert.equal(ledger.observations[0].knownBy.includes('p_mask'), false);
  assert.ok(ledger.threads[0].involvedPeers.includes('p_su'));
  assert.ok(ledger.worldState.sceneState.presentPeers.includes('p_su'));
  // Duplicate (p_su -> user) edges merged cleanly into a single edge
  const suToUser = ledger.relations.filter(r => r.fromId === 'p_su' && r.toId === 'user');
  assert.equal(suToUser.length, 1);
  assert.equal(suToUser[0].surfaceAttitude, '戒备');
  assert.equal(suToUser[0].innerAttitude, '外冷内热');

  // Dormancy after > 40 floors inactive with no open knots or active threads, invalidates staticPrefixSnapshot
  ledger.staticPrefixSnapshot = { text: 'pre-reflect', checkpointFloor: 3 };
  const refRes = applyReflectorUpdate(ledger, { relationUpdates: [] }, { currentFloor: 50 });
  assert.equal(refRes.applied, true);
  assert.equal(ledger.staticPrefixSnapshot, null);
  assert.ok(refRes.dormantPeers.includes('p_su'));
  assert.equal(ledger.peers.p_su.status, 'dormant');

  // Automatic wake-up on next mention/signal
  applyObserverDelta(ledger, 51, {
    peerSignals: [{ id: 'p_su', name: '苏清寒' }],
  }, { floorFingerprint: { len: 8, hash: 'h51' }, swipeId: 0 });
  assert.equal(ledger.peers.p_su.status, 'active');
});

test('directed peer_A -> peer_B relations preserve asymmetry and openKnots inertia', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_rel', boundChatId: 'crel' });
  applyObserverDelta(ledger, 1, {
    peerSignals: [
      { id: 'p_a', name: '甲', tier: 'recurring' },
      { id: 'p_b', name: '乙', tier: 'recurring' },
    ],
    relations: [
      {
        fromId: 'p_a',
        toId: 'p_b',
        surfaceAttitude: '客气',
        innerAttitude: '暗恨对方夺位',
        openKnots: [{ id: 'k1', desc: '夺位之仇', intensity: 'high', status: 'open' }],
      },
      {
        fromId: 'p_b',
        toId: 'p_a',
        surfaceAttitude: '信赖',
        innerAttitude: '视作心腹',
      },
    ],
  }, { floorFingerprint: { len: 10, hash: 'r1' } });

  assert.equal(ledger.relations.length, 2);
  const aToB = ledger.relations.find(r => r.fromId === 'p_a' && r.toId === 'p_b');
  const bToA = ledger.relations.find(r => r.fromId === 'p_b' && r.toId === 'p_a');
  assert.equal(aToB.innerAttitude, '暗恨对方夺位');
  assert.equal(bToA.innerAttitude, '视作心腹');

  // Reflector sends update with empty openKnots — open knot k1 MUST NOT be silently dropped
  applyReflectorUpdate(ledger, {
    relationUpdates: [
      { fromId: 'p_a', toId: 'p_b', surfaceAttitude: '依旧客气', openKnots: [] },
    ],
  }, { currentFloor: 50 });

  assert.equal(aToB.openKnots.length, 1);
  assert.equal(aToB.openKnots[0].status, 'open');
  // Because p_a and p_b share an open knot, neither should go dormant even at floor 50
  assert.equal(ledger.peers.p_a.status, 'active');
  assert.equal(ledger.peers.p_b.status, 'active');

  // Explicit resolution closes the knot
  applyReflectorUpdate(ledger, {
    relationUpdates: [
      { fromId: 'p_a', toId: 'p_b', openKnots: [{ id: 'k1', status: 'resolved', resolvedFloor: 51 }] },
    ],
  }, { currentFloor: 51 });
  assert.equal(aToB.openKnots[0].status, 'resolved');
});

test('Review Focus #2 & Ruling 2: rejects stale sessionToken and detects dirty old-floor edits without auto-truncating', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_4', boundChatId: 'c4' });
  ledger.sessionToken = 'tok_live';

  const rejectedObs = applyObserverDelta(
    ledger,
    1,
    { observations: [{ id: 'o1', frame: 'present', fact: '串线' }] },
    { expectedSessionToken: 'tok_old' },
  );
  assert.equal(rejectedObs.applied, false);

  const rejectedRef = applyReflectorUpdate(
    ledger,
    { relationUpdates: [] },
    { currentFloor: 2, expectedSessionToken: 'tok_old' },
  );
  assert.equal(rejectedRef.applied, false);

  // Test both { len, hash } fingerprint and computeFingerprint() fingerprint
  const text0 = '开场第一楼原文本内容完全不变';
  applyObserverDelta(
    ledger,
    0,
    { observations: [{ id: 'o0', frame: 'present', fact: '零楼' }] },
    { floorFingerprint: computeFingerprint(text0), expectedSessionToken: 'tok_live' },
  );
  applyObserverDelta(
    ledger,
    1,
    { observations: [{ id: 'o1', frame: 'present', fact: '正常' }] },
    { floorFingerprint: { len: 12, hash: 'orig' }, expectedSessionToken: 'tok_live' },
  );

  const sync = syncWaterlineWithChat(ledger, [
    { floor: 0, text: text0 },
    { floor: 1, text: '改了一个字的新文本内容' },
    { floor: 2, text: '最新楼占位' },
  ]);
  assert.equal(sync.truncated, false);
  assert.deepEqual(sync.dirtyFloors, [1]);

  // Editing floor 0 (which used computeFingerprint) should also be detected
  const sync2 = syncWaterlineWithChat(ledger, [
    { floor: 0, text: '开场第一楼被玩家大幅修改了内容' },
    { floor: 1, text: '改了一个字的新文本内容' },
    { floor: 2, text: '最新楼占位' },
  ]);
  assert.equal(sync2.truncated, false);
  assert.deepEqual(sync2.dirtyFloors, [0, 1]);

  // Exact matching { len, hash } fingerprint is NOT dirty
  const text1Exact = '精确匹配测试文本';
  applyObserverDelta(
    ledger,
    1,
    { observations: [{ id: 'o1', frame: 'present', fact: '更新' }] },
    { floorFingerprint: { len: text1Exact.length, hash: fnv1aHash(text1Exact) }, expectedSessionToken: 'tok_live' },
  );
  const sync3 = syncWaterlineWithChat(ledger, [
    { floor: 0, text: text0 },
    { floor: 1, text: text1Exact },
    { floor: 2, text: '最新楼占位' },
  ]);
  assert.deepEqual(sync3.dirtyFloors, []);
});

test('non-present (dream/flashback/hypothetical/ooc) observation NEVER mutates worldState or customTables', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_5', boundChatId: 'c5' });
  upsertCustomTableSchema(ledger, {
    tableId: 'tbl_status',
    name: '状态表',
    primaryKey: 'name',
    columns: [{ key: 'name', label: '角色' }, { key: 'state', label: '状态' }],
  });
  upsertCustomTableRow(ledger, 'tbl_status', { name: '客栈', state: '完好' }, { sourceFloor: 0 });
  applyObserverDelta(ledger, 0, {
    observations: [{ id: 'o0', frame: 'present', fact: '客栈安稳', knownBy: ['user'] }],
    worldUpdates: { sceneState: { location: '青竹客栈', presentPeers: ['user'] } },
  }, { floorFingerprint: computeFingerprint('客栈安稳') });

  // Dream observation tries to burn down the inn and mutate worldState + customTables
  applyObserverDelta(ledger, 1, {
    observations: [{ id: 'o1', frame: 'dream', visibility: 'inner_only', fact: '梦里把客栈烧成了废墟', knownBy: ['user'] }],
    worldUpdates: {
      sceneState: { location: '烧毁废墟' },
      locations: [{ id: 'loc_ruin', name: '烧毁废墟' }],
    },
    customTableOps: [
      { tableId: 'tbl_status', op: 'upsert', row: { name: '客栈', state: '已烧毁' } },
    ],
  }, { floorFingerprint: computeFingerprint('梦里把客栈烧成了废墟') });

  // Observation itself is recorded with frame: 'dream'
  const dreamObs = ledger.observations.find(o => o.id === 'o1');
  assert.ok(dreamObs);
  assert.equal(dreamObs.frame, 'dream');
  // worldState and customTables remain completely untouched
  assert.equal(ledger.worldState.sceneState.location, '青竹客栈');
  assert.equal(ledger.worldState.locations.length, 0);
  assert.equal(ledger.customTables.tbl_status.rows.find(r => r.name === '客栈').state, '完好');

  // deleteCustomTableSchema removes schema and invalidates staticPrefixSnapshot
  ledger.staticPrefixSnapshot = { text: 'snap', checkpointFloor: 1 };
  assert.equal(deleteCustomTableSchema(ledger, 'tbl_status'), true);
  assert.equal(ledger.staticPrefixSnapshot, null);
  assert.equal(ledger.customTables.tbl_status, undefined);
});

test('P0 field locks protect relations, items & customTableRows while allowing unlocked fields and sub-items to evolve', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_6', boundChatId: 'c6' });
  upsertCustomTableSchema(ledger, {
    tableId: 'tbl_cult',
    name: '修为',
    primaryKey: 'name',
    columns: [{ key: 'name', label: '角' }, { key: 'realm', label: '境界' }, { key: 'note', label: '备注' }],
  });

  applyObserverDelta(ledger, 1, {
    peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'recurring' }],
    relations: [{ id: 'rel_su_u', fromId: 'p_su', toId: 'user', surfaceAttitude: '疏离', innerAttitude: '试探' }],
    worldUpdates: { items: [{ id: 'itm_pin', name: '青玉簪', owner: 'p_su', origin: '师门旧物' }] },
    customTableOps: [{ tableId: 'tbl_cult', op: 'upsert', row: { name: '苏清寒', realm: '金丹', note: '初入' } }],
  }, { floorFingerprint: { len: 6, text: 'floor1' } });

  // Lock specific fields across living entities
  assert.equal(setEntityFieldLock(ledger, 'relation', 'rel_su_u', 'surfaceAttitude', '冷若冰霜', { locked: true }), true);
  assert.equal(setEntityFieldLock(ledger, 'item', 'itm_pin', 'owner', 'user', { locked: true }), true);
  assert.equal(setEntityFieldLock(ledger, 'customTableRow', 'tbl_cult::苏清寒', 'realm', '元婴', { locked: true }), true);
  assert.equal(setEntityFieldLock(ledger, 'peer', 'p_su', 'status', 'active', { locked: true }), true);

  // Observer updates both locked and unlocked fields plus appends new sub-items
  applyObserverDelta(ledger, 2, {
    peerSignals: [{ id: 'p_su', name: '苏清寒', epistemicNotes: ['察觉user隐瞒伤势'] }],
    relations: [{
      fromId: 'p_su',
      toId: 'user',
      surfaceAttitude: '热情洋溢',
      innerAttitude: '暗自担心',
      openKnots: [{ id: 'k_new', desc: '怀疑对方逞强', intensity: 'high', status: 'open' }],
      sharedHabits: [{ id: 'h_tea', cue: '递茶换左手', behavior: '皱眉盯手腕' }],
    }],
    worldUpdates: { items: [{ id: 'itm_pin', owner: 'p_villain', secrets: '刻有密纹' }] },
    customTableOps: [{ tableId: 'tbl_cult', op: 'upsert', row: { name: '苏清寒', realm: '炼气', note: '闭关巩固' } }],
  }, { floorFingerprint: { len: 6, text: 'floor2' } });

  const rel = ledger.relations.find(r => r.id === 'rel_su_u');
  assert.equal(rel.surfaceAttitude, '冷若冰霜');
  assert.equal(rel.innerAttitude, '暗自担心');
  assert.equal(rel.openKnots.length, 1);
  assert.equal(rel.sharedHabits.length, 1);
  assert.equal(ledger.peers.p_su.epistemicNotes.length, 1);

  const pin = ledger.worldState.items.find(i => i.id === 'itm_pin');
  assert.equal(pin.owner, 'user');
  assert.equal(pin.secrets, '刻有密纹');

  const row = ledger.customTables.tbl_cult.rows.find(r => r.name === '苏清寒');
  assert.equal(row.realm, '元婴');
  assert.equal(row.note, '闭关巩固');

  // Locked 'status' prevents dormancy even past dormancyThreshold with no open knots
  applyReflectorUpdate(ledger, {
    relationUpdates: [{ fromId: 'p_su', toId: 'user', openKnots: [{ id: 'k_new', status: 'resolved', resolvedFloor: 10 }] }],
  }, { currentFloor: 60, dormancyThreshold: 20 });
  assert.equal(ledger.peers.p_su.status, 'active');

  // Ruling 2 { len, text } fingerprint check
  const sync = syncWaterlineWithChat(ledger, [
    { floor: 0, text: 'f0' },
    { floor: 1, text: 'floor1' },
    { floor: 2, text: 'floor2_edited' },
    { floor: 3, text: 'latest' },
  ]);
  assert.equal(sync.truncated, false);
  assert.deepEqual(sync.dirtyFloors, [2]);
});

test('Reflector creates Epochs archiving observations without deletion and promotes recurring -> core on sustained tension', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_7', boundChatId: 'c7' });
  applyObserverDelta(ledger, 1, {
    peerSignals: [{ id: 'p_lin', name: '林掌柜', tier: 'recurring' }],
    observations: [{ id: 'o1', frame: 'present', fact: '初探账房', knownBy: ['user', 'p_lin'] }],
    relations: [{ fromId: 'p_lin', toId: 'user', openKnots: [{ id: 'k1', desc: '欠债未清', intensity: 'high', status: 'open' }] }],
  }, { floorFingerprint: computeFingerprint('floor 1') });

  applyObserverDelta(ledger, 2, {
    peerSignals: [{ id: 'p_lin', name: '林掌柜' }],
    observations: [{ id: 'o2', frame: 'present', fact: '暗中报信', knownBy: ['user', 'p_lin'] }],
    relations: [{ fromId: 'p_lin', toId: 'user', openKnots: [{ id: 'k2', desc: '隐瞒账本真相', intensity: 'medium', status: 'open' }] }],
  }, { floorFingerprint: computeFingerprint('floor 2') });

  // Two open knots trigger recurring -> core promotion during Reflector/Observer
  assert.equal(ledger.peers.p_lin.tier, 'core');

  const ref = applyReflectorUpdate(ledger, {
    epoch: {
      title: '客栈风云卷',
      startFloor: 1,
      endFloor: 2,
      summary: '围绕账本与旧债的博弈',
      foldedObservationIds: ['o1', 'o2'],
    },
  }, { currentFloor: 3 });

  assert.equal(ref.applied, true);
  assert.ok(ref.createdEpochId);
  assert.equal(ledger.epochs.length, 1);
  // Observations are archived, never deleted
  assert.equal(ledger.observations.length, 2);
  assert.equal(ledger.observations.every(o => o.archived === true && o.epochId === ref.createdEpochId), true);

  // Truncating from floor 2 drops the epoch spanning 1..2 and unarchives surviving floor-1 observation
  truncateFromFloor(ledger, 2, { mode: 'delete' });
  assert.equal(ledger.epochs.length, 0);
  assert.equal(ledger.observations.length, 1);
  assert.equal(ledger.observations[0].id, 'o1');
  assert.equal(ledger.observations[0].archived, false);
});

test('Review Round 1 #1: sceneState preserves global P0 field locks on delete and prunes floor-bound fieldLockFloors across all entity types', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_r1_1', boundChatId: 'cr1_1' });
  upsertCustomTableSchema(ledger, {
    tableId: 'tbl_inv',
    name: '行囊',
    primaryKey: 'item',
    columns: [{ key: 'item', label: '物品' }, { key: 'qty', label: '数量' }],
  });

  applyObserverDelta(ledger, 1, {
    peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'recurring' }],
    threads: [{ id: 'th_1', title: '密信', involvedPeers: ['p_su'], knownBy: ['user', 'p_su'] }],
    relations: [{ id: 'rel_su', fromId: 'p_su', toId: 'user', surfaceAttitude: '冷淡' }],
    worldUpdates: {
      sceneState: { location: '青竹客栈', atmosphere: '宁静' },
      locations: [{ id: 'loc_1', name: '青竹客栈', status: '安稳' }],
    },
    customTableOps: [{ tableId: 'tbl_inv', op: 'upsert', row: { item: '银两', qty: '10' } }],
  }, { floorFingerprint: computeFingerprint('f1') });

  // Global P0 lock on sceneState.location (sourceFloor: null) + floor-bound locks at floor 4 across entity types
  setEntityFieldLock(ledger, 'sceneState', null, 'location', '永久禁地', { locked: true, sourceFloor: null });
  setEntityFieldLock(ledger, 'sceneState', null, 'atmosphere', '血雨腥风', { locked: true, sourceFloor: 4 });
  setEntityFieldLock(ledger, 'thread', 'th_1', 'title', '被删楼层锁标题', { locked: true, sourceFloor: 4 });
  setEntityFieldLock(ledger, 'relation', 'rel_su', 'surfaceAttitude', '被删楼层态度', { locked: true, sourceFloor: 4 });
  setEntityFieldLock(ledger, 'location', 'loc_1', 'status', '被删楼层状态', { locked: true, sourceFloor: 4 });
  setEntityFieldLock(ledger, 'customTableRow', 'tbl_inv::银两', 'qty', '999', { locked: true, sourceFloor: 4 });

  // Observer updates unlocked sceneState field at floor 4 (setting sceneState.sourceFloor = 4)
  applyObserverDelta(ledger, 4, {
    worldUpdates: { sceneState: { ongoingActivity: '对峙' } },
  }, { floorFingerprint: computeFingerprint('f4') });
  assert.equal(ledger.worldState.sceneState.location, '永久禁地');
  assert.equal(ledger.worldState.sceneState.ongoingActivity, '对峙');

  // Delete floor >= 3: global sceneState.location lock MUST survive, while floor-bound locks >= 3 are pruned across all types
  truncateFromFloor(ledger, 3, { mode: 'delete' });

  assert.equal(ledger.worldState.sceneState.location, '永久禁地');
  assert.ok(ledger.worldState.sceneState.lockedFields.includes('location'));
  assert.equal(ledger.worldState.sceneState.ongoingActivity, '');
  assert.equal(ledger.worldState.sceneState.atmosphere, '');
  assert.equal(ledger.worldState.sceneState.lockedFields.includes('atmosphere'), false);

  assert.equal(ledger.threads[0].lockedFields.includes('title'), false);
  assert.equal(ledger.relations[0].lockedFields.includes('surfaceAttitude'), false);
  assert.equal(ledger.worldState.locations[0].lockedFields.includes('status'), false);
  assert.equal(ledger.customTables.tbl_inv.rows[0].lockedFields.includes('qty'), false);
});

test('Review Round 1 #2 & #3: Observer customTable delete respects lockedFields and refill resetLocked clears updatedFloor>=cutoff row locks', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_r1_23', boundChatId: 'cr1_23' });
  upsertCustomTableSchema(ledger, {
    tableId: 'tbl_gear',
    name: '装备',
    primaryKey: 'name',
    columns: [{ key: 'name', label: '名' }, { key: 'state', label: '态' }],
  });

  // Row created on floor 1, then field-locked (not userLocked)
  applyObserverDelta(ledger, 1, {
    customTableOps: [{ tableId: 'tbl_gear', op: 'upsert', row: { name: '青锋剑', state: '完好' } }],
  }, { floorFingerprint: computeFingerprint('f1') });
  setEntityFieldLock(ledger, 'customTableRow', 'tbl_gear::青锋剑', 'state', '神兵', { locked: true, sourceFloor: null });

  // Observer tries to delete field-locked row on floor 4 -> MUST be blocked
  applyObserverDelta(ledger, 4, {
    customTableOps: [
      { tableId: 'tbl_gear', op: 'upsert', row: { name: '青锋剑', owner: 'user' } },
      { tableId: 'tbl_gear', op: 'delete', primaryKeyValue: '青锋剑' },
    ],
  }, { floorFingerprint: computeFingerprint('f4') });
  const row = ledger.customTables.tbl_gear.rows.find(r => r.name === '青锋剑');
  assert.ok(row, 'field-locked row must not be deleted by Observer');
  assert.equal(row.state, '神兵');
  assert.equal(row.updatedFloor, 4);

  // Refill from floor 4 with resetLocked:true MUST clear locks on row created at floor 1 but modified at updatedFloor 4
  truncateFromFloor(ledger, 4, { mode: 'refill', resetLocked: true });
  const rowAfter = ledger.customTables.tbl_gear.rows.find(r => r.name === '青锋剑');
  assert.ok(rowAfter);
  assert.deepEqual(rowAfter.lockedFields, []);
});

test('Review Round 1 #4: truncating past openKnot.resolvedFloor reopens non-locked resolved knots', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_r1_4', boundChatId: 'cr1_4' });
  applyObserverDelta(ledger, 1, {
    peerSignals: [{ id: 'p_su', name: '苏清寒', tier: 'core' }],
    relations: [{
      fromId: 'p_su',
      toId: 'user',
      openKnots: [
        { id: 'k_open', desc: '旧伤心结', sinceFloor: 1, status: 'open' },
        { id: 'k_locked', desc: '手锁已解心结', sinceFloor: 1, status: 'open', userLocked: true },
      ],
    }],
  }, { floorFingerprint: computeFingerprint('f1') });

  // Floor 5 resolves k_open; manually mark k_locked resolved at floor 5 too
  applyReflectorUpdate(ledger, {
    relationUpdates: [{
      fromId: 'p_su',
      toId: 'user',
      openKnots: [{ id: 'k_open', status: 'resolved', resolvedFloor: 5 }],
    }],
  }, { currentFloor: 5 });
  const rel = ledger.relations[0];
  rel.openKnots.find(k => k.id === 'k_locked').status = 'resolved';
  rel.openKnots.find(k => k.id === 'k_locked').resolvedFloor = 5;

  // Refill (resetLocked: false) from floor 4: k_open reopens, userLocked k_locked stays resolved
  truncateFromFloor(ledger, 4, { mode: 'refill', resetLocked: false });
  assert.equal(rel.openKnots.find(k => k.id === 'k_open').status, 'open');
  assert.equal(rel.openKnots.find(k => k.id === 'k_open').resolvedFloor, undefined);
  assert.equal(rel.openKnots.find(k => k.id === 'k_locked').status, 'resolved');

  // Re-resolve k_open at floor 5, then delete floor 4 -> both reopen on delete
  rel.openKnots.find(k => k.id === 'k_open').status = 'resolved';
  rel.openKnots.find(k => k.id === 'k_open').resolvedFloor = 5;
  truncateFromFloor(ledger, 4, { mode: 'delete' });
  assert.equal(rel.openKnots.find(k => k.id === 'k_open').status, 'open');
  assert.equal(rel.openKnots.find(k => k.id === 'k_open').resolvedFloor, undefined);
  assert.equal(rel.openKnots.find(k => k.id === 'k_locked').status, 'open');
});

test('Review Round 1 #5: Observation re-upsert preserves field-level P0 locks and locked field values', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_r1_5', boundChatId: 'cr1_5' });
  applyObserverDelta(ledger, 2, {
    observations: [{ id: 'obs_2', frame: 'present', fact: '初版事实', priority: 'normal', knownBy: ['user', 'p_su'] }],
  }, { floorFingerprint: computeFingerprint('f2') });

  setEntityFieldLock(ledger, 'observation', 'obs_2', 'fact', '玩家锁定真相', { locked: true, sourceFloor: null });

  // Observer re-upserts obs_2 trying to overwrite locked fact while updating unlocked priority
  applyObserverDelta(ledger, 2, {
    observations: [{ id: 'obs_2', frame: 'present', fact: 'AI企图覆盖', priority: 'high', knownBy: ['user', 'p_su'] }],
  }, { floorFingerprint: computeFingerprint('f2') });

  const obs = ledger.observations.find(o => o.id === 'obs_2');
  assert.equal(obs.fact, '玩家锁定真相');
  assert.equal(obs.priority, 'high');
  assert.ok(obs.lockedFields.includes('fact'));
  assert.equal(obs.fieldLockFloors.fact, null);
});

test('getEligibleArchiveFloor & syncWaterlineWithChat respect skipLatestFloor option', () => {
  assert.equal(getEligibleArchiveFloor(5), 3);
  assert.equal(getEligibleArchiveFloor(5, { skipLatestFloor: true }), 3);
  assert.equal(getEligibleArchiveFloor(5, { skipLatestFloor: false }), 4);
  assert.equal(getEligibleArchiveFloor(1, { skipLatestFloor: true }), -1);
  assert.equal(getEligibleArchiveFloor(1, { skipLatestFloor: false }), 0);

  const ledger = createEmptyLedger({ ledgerId: 'lg_skip_latest', boundChatId: 'c_skip' });
  const rows = [
    { floor: 0, text: '零楼' },
    { floor: 1, text: '一楼' },
    { floor: 2, text: '二楼（最新楼）' },
  ];

  const withSkip = syncWaterlineWithChat(ledger, rows, { skipLatestFloor: true });
  assert.deepEqual(withSkip.pendingFloors, [0, 1]);

  const withoutSkip = syncWaterlineWithChat(ledger, rows, { skipLatestFloor: false });
  assert.deepEqual(withoutSkip.pendingFloors, [0, 1, 2]);
});

test('applyObserverDelta normalizes thread status aliases (active -> open) and plain-string openKnots', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_norm_tk', boundChatId: 'c_norm_tk' });
  applyObserverDelta(ledger, 2, {
    threads: [
      { id: 'th_act', title: '八月十五保婚之约', status: 'active' },
      { id: 'th_done', title: '旧债已清', status: 'completed' },
    ],
    relations: [
      {
        fromId: 'peer_su',
        toId: 'user',
        label: '母子',
        openKnots: ['药库倒塌欠银', '周氏上门逼退婚约'],
      },
    ],
  }, { floorFingerprint: computeFingerprint('floor 2') });

  assert.equal(ledger.threads.find(t => t.id === 'th_act').status, 'open');
  assert.equal(ledger.threads.find(t => t.id === 'th_done').status, 'resolved');
  const rel = ledger.relations.find(r => r.fromId === 'peer_su' && r.toId === 'user');
  assert.equal(rel.openKnots.length, 2);
  assert.equal(rel.openKnots[0].desc, '药库倒塌欠银');
  assert.equal(rel.openKnots[0].status, 'open');
});

test('applyObserverDelta resolves peerSignals.peerId alias and never creates nameless phantom peer_ entries', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_no_phantom', boundChatId: 'c_no_phantom' });
  applyObserverDelta(ledger, 0, {
    peerSignals: [
      { id: 'peer_su_wantang', name: '苏晚棠', tier: 'core' },
    ],
  }, { floorFingerprint: computeFingerprint('floor 0') });

  applyObserverDelta(ledger, 1, {
    peerSignals: [
      { peerId: 'peer_su_wantang', currentMindset: '担心药铺亏空' },
      { tier: 'core' }, // nameless & id-less -> must be ignored
      { id: 'user', name: '主角' }, // user -> must not create peer
    ],
  }, { floorFingerprint: computeFingerprint('floor 1') });

  assert.deepEqual(Object.keys(ledger.peers), ['peer_su_wantang']);
  assert.equal(ledger.peers.peer_su_wantang.currentMindset, '担心药铺亏空');
});

test('relation attitudeHistory auto-records previous attitudes on change and prunes on truncateFromFloor', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_att_hist', boundChatId: 'c_att_hist' });
  applyObserverDelta(ledger, 0, {
    peerSignals: [{ id: 'peer_su', name: '苏晚月', tier: 'core' }],
    relations: [{ fromId: 'peer_su', toId: 'user', label: '姨甥', surfaceAttitude: '冷淡挑剔', innerAttitude: '担忧成器' }],
  }, { floorFingerprint: computeFingerprint('f0') });

  applyObserverDelta(ledger, 4, {
    relations: [{ fromId: 'peer_su', toId: 'user', surfaceAttitude: '嘴硬心软', innerAttitude: '暗自认可其谋划', emotionalArc: '冷淡挑剔 → 暗自认可' }],
  }, { floorFingerprint: computeFingerprint('f4') });

  applyObserverDelta(ledger, 10, {
    relations: [{ fromId: 'peer_su', toId: 'user', surfaceAttitude: '直率配合', innerAttitude: '视为主心骨' }],
  }, { floorFingerprint: computeFingerprint('f10') });

  const rel = ledger.relations.find(r => r.fromId === 'peer_su' && r.toId === 'user');
  assert.equal(rel.attitudeHistory.length, 2);
  assert.equal(rel.attitudeHistory[0].floor, 0);
  assert.equal(rel.attitudeHistory[0].surfaceAttitude, '冷淡挑剔');
  assert.equal(rel.attitudeHistory[1].floor, 4);
  assert.equal(rel.attitudeHistory[1].innerAttitude, '暗自认可其谋划');

  truncateFromFloor(ledger, 4, { mode: 'delete' });
  assert.equal(rel.attitudeHistory.length, 1);
  assert.equal(rel.attitudeHistory[0].floor, 0);
});

test('truncateFromFloor rolls back floor-level field mutations on global custom table rows', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_tbl_rollback', boundChatId: 'c_tbl_rb' });
  upsertCustomTableSchema(ledger, {
    tableId: 'tbl_appearance',
    name: '外貌演化表',
    primaryKey: 'peer_id',
    columns: [
      { key: 'peer_id', label: '人物标识' },
      { key: 'name', label: '姓名' },
      { key: 'appearance_changes', label: '变化记录' },
    ],
  });

  // Global initial row (sourceFloor: null)
  upsertCustomTableRow(ledger, 'tbl_appearance', {
    peer_id: 'peer_lin',
    name: '林知夏',
    appearance_changes: '初始状态',
  }, { sourceFloor: null, fromUser: false });

  // Floor 2 mutation
  upsertCustomTableRow(ledger, 'tbl_appearance', {
    peer_id: 'peer_lin',
    appearance_changes: '2楼：淋雨受寒面色苍白',
  }, { sourceFloor: 2, fromUser: false });

  // Floor 5 mutation
  upsertCustomTableRow(ledger, 'tbl_appearance', {
    peer_id: 'peer_lin',
    appearance_changes: '5楼：伤愈气色转红润',
  }, { sourceFloor: 5, fromUser: false });

  const row = ledger.customTables.tbl_appearance.rows[0];
  assert.equal(row.appearance_changes, '5楼：伤愈气色转红润');

  // Truncate from floor 5 -> rolls back to floor 2 state
  truncateFromFloor(ledger, 5, { mode: 'refill' });
  assert.equal(row.appearance_changes, '2楼：淋雨受寒面色苍白');

  // Truncate from floor 0 -> rolls back to initial global baseline while keeping the row
  truncateFromFloor(ledger, 0, { mode: 'refill' });
  assert.equal(ledger.customTables.tbl_appearance.rows.length, 1);
  assert.equal(row.appearance_changes, '初始状态');
});






