import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  loadNativeRegexEngine,
  cleanFloorText,
  cleanChatRange,
} from '../src/regex-cleaner.js';

describe('regex-cleaner', () => {
  it('loadNativeRegexEngine returns null safely when ST regex engine is unavailable', async () => {
    const engine = await loadNativeRegexEngine();
    assert.equal(engine, null);
  });

  it('calls ST native getRegexedString with placement and { isPrompt: true, depth }', () => {
    const calls = [];
    const regex_placement = { USER_INPUT: 1, AI_OUTPUT: 2 };
    const nativeRegex = {
      regex_placement,
      getRegexedString(rawString, placement, opts) {
        calls.push({ rawString, placement, opts });
        return rawString.replace(/\[OOC:[^\]]*\]/g, '').trim();
      },
    };

    const aiRes = cleanFloorText('她推开门。[OOC: 跳过]', {
      isUser: false,
      depth: 3,
      nativeRegex,
    });
    assert.equal(aiRes.usedNativeRegex, true);
    assert.equal(aiRes.text, '她推开门。');
    assert.deepEqual(calls[0], {
      rawString: '她推开门。[OOC: 跳过]',
      placement: regex_placement.AI_OUTPUT,
      opts: { isPrompt: true, depth: 3 },
    });

    const userRes = cleanFloorText('我跟了上去。[OOC: note]', {
      isUser: true,
      depth: 1,
      nativeRegex,
    });
    assert.equal(userRes.usedNativeRegex, true);
    assert.equal(userRes.text, '我跟了上去。');
    assert.deepEqual(calls[1], {
      rawString: '我跟了上去。[OOC: note]',
      placement: regex_placement.USER_INPUT,
      opts: { isPrompt: true, depth: 1 },
    });
  });

  it('fallback strips closed <think>, <thinking>, <UpdateVariable>, and custom patterns and records strippedTags', () => {
    const raw = [
      '<think>内部分析1</think>',
      '<thinking attr="a">内部分析2</thinking>',
      '<UpdateVariable><hp>90</hp></UpdateVariable>',
      '<status>HP: 90</status>',
      '[ooc: ignore me]',
      '她抬头看向窗外。',
      '<think>内部分析3</think>',
    ].join('\n');

    const res = cleanFloorText(raw, {
      customStripPatterns: ['<status>[\\s\\S]*?</status>', '/\\[OOC:[^\\]]*\\]/i'],
    });

    assert.equal(res.usedNativeRegex, false);
    assert.equal(res.text, '她抬头看向窗外。');
    assert.ok(res.strippedTags.includes('think'));
    assert.ok(res.strippedTags.includes('thinking'));
    assert.ok(res.strippedTags.includes('UpdateVariable'));
    assert.ok(res.strippedTags.includes('status'));
    assert.ok(res.strippedTags.includes('custom'));
    // Deduplicated tag names
    assert.equal(res.strippedTags.filter(t => t === 'think').length, 1);
  });

  it('respects enableFallbackStrip: false', () => {
    const raw = '<think>保留思维链</think>正文';
    const res = cleanFloorText(raw, { enableFallbackStrip: false });
    assert.equal(res.text, raw);
    assert.deepEqual(res.strippedTags, []);
  });

  it('Review Focus #1: unclosed <think> or malformed HTML never wipes subsequent dialogue or throws', () => {
    const unclosedThink = '<think>未闭合思维链\n她把发簪放回桌上。';
    const res1 = cleanFloorText(unclosedThink);
    assert.ok(res1.text.includes('她把发簪放回桌上。'));

    const malformedHtml = '<div class="status-panel"><span>HP: 80\n她把发簪放回桌上。';
    const res2 = cleanFloorText(malformedHtml);
    assert.ok(res2.text.includes('她把发簪放回桌上。'));

    const res3 = cleanFloorText('<think>ok</think>她把发簪放回桌上。', {
      customStripPatterns: ['[invalid-regex(', '/unterminated', '<status>[\\s\\S]*?</status>'],
    });
    assert.equal(res3.text, '她把发簪放回桌上。');
    assert.deepEqual(res3.strippedTags, ['think']);
  });

  it('falls back safely if native getRegexedString throws', () => {
    const nativeRegex = {
      regex_placement: { USER_INPUT: 1, AI_OUTPUT: 2 },
      getRegexedString() {
        throw new Error('native engine error');
      },
    };
    const res = cleanFloorText('<think>secret</think>正文内容', { nativeRegex });
    assert.equal(res.usedNativeRegex, false);
    assert.equal(res.text, '正文内容');
    assert.deepEqual(res.strippedTags, ['think']);
  });

  it('cleanChatRange skips is_system === true, clamps bounds, and returns expected floor objects', () => {
    const calls = [];
    const regex_placement = { USER_INPUT: 1, AI_OUTPUT: 2 };
    const nativeRegex = {
      regex_placement,
      getRegexedString(rawString, placement, opts) {
        calls.push({ placement, depth: opts.depth });
        return rawString;
      },
    };

    const chat = [
      { name: 'System', is_user: false, is_system: true, mes: '系统提示不应出现' },
      { name: '林月', is_user: false, is_system: false, mes: '<think>思考</think>月光照在廊下。' },
      { name: 'Narrator', is_user: false, is_system: true, mes: '旁白系统消息' },
      { name: '玩家', is_user: true, mes: '我走上前去。' },
    ];

    const out = cleanChatRange(chat, -5, 99, { nativeRegex });
    assert.equal(out.length, 2);

    assert.deepEqual(out[0], {
      floor: 1,
      name: '林月',
      isUser: false,
      text: '月光照在廊下。',
      rawLength: chat[1].mes.length,
    });
    assert.deepEqual(out[1], {
      floor: 3,
      name: '玩家',
      isUser: true,
      text: '我走上前去。',
      rawLength: chat[3].mes.length,
    });

    // Depth for floor 1 in 4-item chat (max index 3) is 2; floor 3 is 0
    assert.deepEqual(calls, [
      { placement: regex_placement.AI_OUTPUT, depth: 2 },
      { placement: regex_placement.USER_INPUT, depth: 0 },
    ]);

    assert.deepEqual(cleanChatRange([], 0, 10), []);
    assert.deepEqual(cleanChatRange(chat, 3, 1), []);
  });
});
