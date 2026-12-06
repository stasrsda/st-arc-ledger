import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyLedger,
  applyObserverDelta,
  upsertCustomTableSchema,
  upsertCustomTableRow,
} from '../src/ledger-store.js';
import { computeFingerprint } from '../src/message-key.js';
import {
  ARC_WORLDBOOK_PREFIX,
  isManagedDynamicWorldbook,
  buildDynamicWorldbookName,
  buildDynamicWorldbookData,
  syncDynamicWorldbookToHost,
} from '../src/worldbook-sync.js';

test('buildDynamicWorldbookData generates constant world evolution entry and epistemically-isolated peer entries with full history', () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_wb_test', boundChatId: 'chat_1' });

  upsertCustomTableSchema(ledger, {
    tableId: 'tbl_appearance',
    name: '人物外貌与体态演化表',
    primaryKey: 'peer_id',
    columns: [
      { key: 'peer_id', label: '人物标识' },
      { key: 'name', label: '姓名' },
      { key: 'appearance_changes', label: '体态变化记录' },
    ],
  });
  upsertCustomTableRow(ledger, 'tbl_appearance', {
    peer_id: 'peer_lin',
    name: '林知夏',
    appearance_changes: '初始状态',
  }, { sourceFloor: null, fromUser: false });
  upsertCustomTableRow(ledger, 'tbl_appearance', {
    peer_id: 'peer_lin',
    appearance_changes: '第5楼：换戴主角赠的碧玉簪',
  }, { sourceFloor: 5, fromUser: false });

  applyObserverDelta(ledger, 2, {
    peerSignals: [
      { id: 'peer_lin', name: '林知夏', aliases: ['知夏', '夏夏'], tier: 'core', currentMindset: '惦记婚约' },
      { id: 'peer_su', name: '苏晚棠', tier: 'core', currentMindset: '操持药铺' },
    ],
    relations: [
      { fromId: 'peer_lin', toId: 'user', label: '未婚夫妻', surfaceAttitude: '羞怯', innerAttitude: '信赖' },
    ],
    observations: [
      { id: 'obs_lin_2', frame: 'present', fact: '林知夏送来新米与桂花糕', knownBy: ['user', 'peer_lin'] },
      { id: 'obs_su_secret', frame: 'present', fact: '苏晚棠私下典当了嫁妆玉佩', knownBy: ['peer_su'] },
    ],
    worldUpdates: {
      locations: [{ id: 'loc_shop', name: '和济堂', status: '药库刚修缮完毕' }],
    },
    threads: [
      { id: 'th_1', title: '八月十五保婚之约', detail: '需筹集二百两银子', involvedPeers: ['user', 'peer_lin'], knownBy: ['user', 'peer_lin'] },
    ],
  }, { floorFingerprint: computeFingerprint('f2') });

  applyObserverDelta(ledger, 6, {
    relations: [
      { fromId: 'peer_lin', toId: 'user', surfaceAttitude: '大方护短', innerAttitude: '坚定相守' },
    ],
  }, { floorFingerprint: computeFingerprint('f6') });

  const built = buildDynamicWorldbookData(ledger, { userName: '白景昭' });
  assert.equal(built.entryCount, 3); // 1 world + 2 peers
  assert.equal(built.peerEntryCount, 2);

  const worldEntry = built.entries['0'];
  assert.equal(worldEntry.constant, true);
  assert.equal(worldEntry.position, 4);
  assert.match(worldEntry.content, /和济堂/);
  assert.match(worldEntry.content, /八月十五保婚之约/);

  const linEntry = Object.values(built.entries).find(e => e.comment.includes('林知夏'));
  assert.ok(linEntry);
  assert.equal(linEntry.constant, false);
  assert.deepEqual(linEntry.key, ['林知夏', '知夏', '夏夏']);
  // Contains current table value + historical _fieldBackups + attitudeHistory + personal memory
  assert.match(linEntry.content, /换戴主角赠的碧玉簪/);
  assert.match(linEntry.content, /#5楼前 \[体态变化记录\] 曾为：初始状态/);
  assert.match(linEntry.content, /历史态度演变/);
  assert.match(linEntry.content, /林知夏送来新米与桂花糕/);
  // Epistemic isolation: must NOT leak peer_su's private secret
  assert.doesNotMatch(linEntry.content, /典当了嫁妆玉佩/);
});

test('syncDynamicWorldbookToHost saves via ctx.saveWorldInfo and preserves user-bound custom chat worldbook', async () => {
  const ledger = createEmptyLedger({ ledgerId: 'lg_sync_1', boundChatId: 'chat_sync_1' });
  let savedName = '';
  let savedData = null;
  let listUpdated = false;
  let metaSaved = false;

  const ctx = {
    chatId: 'chat_sync_1',
    chatMetadata: {},
    saveWorldInfo: async (name, data) => {
      savedName = name;
      savedData = data;
    },
    saveMetadata: async () => {
      metaSaved = true;
    },
    updateWorldInfoList: async () => {
      listUpdated = true;
    },
  };

  const res1 = await syncDynamicWorldbookToHost({ ctx, ledger, charName: '残明余烬1.9', userName: '白景昭' });
  assert.equal(res1.synced, true);
  assert.equal(res1.bound, true);
  assert.ok(isManagedDynamicWorldbook(savedName));
  assert.ok(savedName.startsWith(ARC_WORLDBOOK_PREFIX));
  assert.equal(ctx.chatMetadata.world_info, savedName);
  assert.ok(savedData?.entries?.['0']);
  assert.equal(metaSaved, true);
  assert.equal(listUpdated, true);

  // If user manually bound another non-ArcLedger worldbook, do not overwrite it
  ctx.chatMetadata.world_info = '用户自建世界书';
  const res2 = await syncDynamicWorldbookToHost({ ctx, ledger, charName: '残明余烬1.9', userName: '白景昭' });
  assert.equal(res2.synced, true);
  assert.equal(res2.bound, false);
  assert.equal(ctx.chatMetadata.world_info, '用户自建世界书');
  assert.equal(buildDynamicWorldbookName({ charName: 'a/b', ledgerId: 'lg_1' }), `${ARC_WORLDBOOK_PREFIX}a_b_lg_1`);
});
