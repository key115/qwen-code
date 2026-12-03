/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: compact-generators.ts の createSkillAttachmentIfNeeded() のユニットテスト。
// 会話履歴の圧縮（compaction）で古い発言が要約に置き換わると、起動済みスキル（SKILL.md の本文）が
// モデルから見えなくなる。それを invoked_skills 添付として再注入する際の
// (1) 新しい順の並び替え、(2) 1 スキルあたり 5,000 トークン・合計 25,000 トークンの予算、
// (3) 切り詰め時の注意書き、(4) 圧縮後も履歴に残っている本文との重複排除、を検証する。
// 本番の呼び出し元は compression-v2/post-compact-finalize.ts。
//
import { describe, expect, it, vi } from 'vitest';
import { createAttachmentMessage } from '../factory.js';
import { createUserMessage } from '../../protocol/transcript/conversions.js';
import { estimateTextTokens } from '../../utils/tokenCalculation.js';
import { createSkillAttachmentIfNeeded } from './compact-generators.js';

// 【補足】予算をテスト側で文字数に換算した定数。ASCII 文字は約 4 文字で 1 トークンと見積もられる
// （estimateTextTokens の概算）ので「トークン数 × 4」が ASCII だけの本文の文字数上限になる。
// TRUNCATION_NOTICE は本文を切り詰めたときに末尾に付く注意書きで、本番コードの文字列と一致させている。
const PER_SKILL_BUDGET_CHARS = 5_000 * 4;
const TOTAL_BUDGET_CHARS = 25_000 * 4;
const TRUNCATION_NOTICE =
  '[Skill content truncated during compaction recovery. Read the skill file if full instructions are needed.]';

describe('createSkillAttachmentIfNeeded', () => {
  // 【補足】予算不足時に古いスキルから落とすため、invokedAt（呼び出し時刻）の新しい順に並ぶことを確認。
  it('sorts invoked skills by most recent invocation first', () => {
    const attachment = createSkillAttachmentIfNeeded([
      {
        name: 'older',
        path: '/skills/older/SKILL.md',
        content: 'older content',
        invokedAt: 1,
      },
      {
        name: 'newer',
        path: '/skills/newer/SKILL.md',
        content: 'newer content',
        invokedAt: 2,
      },
    ]);

    expect(attachment?.skills.map((skill) => skill.name)).toEqual([
      'newer',
      'older',
    ]);
  });

  // 【補足】1 スキルの予算を 1,000 文字超える本文が、注意書き込みでちょうど予算の長さに切り詰められること。
  // 注意書きの分も予算に含めて計算している（注意書きを足した結果が予算を超えない）点が重要。
  it('marks per-skill truncation without exceeding the budget', () => {
    const attachment = createSkillAttachmentIfNeeded([
      {
        name: 'large-skill',
        path: '/skills/large/SKILL.md',
        content: 'x'.repeat(PER_SKILL_BUDGET_CHARS + 1_000),
        invokedAt: 1,
      },
    ]);

    const content = attachment?.skills[0]?.content ?? '';
    expect(content).toHaveLength(PER_SKILL_BUDGET_CHARS);
    expect(content.endsWith(`\n\n${TRUNCATION_NOTICE}`)).toBe(true);
  });

  // 【補足】予算超過の大きいスキルを 6 個渡すと、1 個あたり 5,000 トークン × 5 個で合計予算 25,000 に達するため、
  // 5 個までしか復元されず、合計文字数も上限以内に収まることを確認。
  it('keeps restored skill content within the total budget', () => {
    const attachment = createSkillAttachmentIfNeeded(
      Array.from({ length: 6 }, (_, index) => ({
        name: `skill-${index}`,
        path: `/skills/${index}/SKILL.md`,
        content: 'x'.repeat(PER_SKILL_BUDGET_CHARS + 1_000),
        invokedAt: index,
      })),
    );

    const totalChars =
      attachment?.skills.reduce(
        (total, skill) => total + skill.content.length,
        0,
      ) ?? 0;
    expect(attachment?.skills).toHaveLength(5);
    expect(totalChars).toBeLessThanOrEqual(TOTAL_BUDGET_CHARS);
  });

  // 【補足】合計予算の詰め方を確認する具体例:
  // 1. 新しい順に recent-4〜recent-0（各 18,000 文字 ≒ 4,500 トークン）を入れると約 22,500 トークン消費。
  // 2. 次の retained-body（11,000 文字 ≒ 2,750 トークン）は残り約 2,500 トークンに入らないので飛ばされる。
  //    ただし圧縮後の履歴に本文（body）が残っているため、キャッシュは書き換えない（update は呼ばれない）。
  // 3. skipped（同じく 2,750 トークン）も入らないので飛ばされ、こちらは履歴に本文が無いため
  //    キャッシュ更新コールバック update が ('skipped', '') で呼ばれる（キャッシュを空にする）。
  // 4. それでも止まらず、より古く短い short（400 文字）は収まるので復元される。
  // つまり「1 つ入らなかったら打ち切る」のではなく、後続の小さいスキルを詰め続けることを検証している。
  it('skips a skill that cannot fit and restores an older, shorter one', () => {
    const records = [
      ['short', 400],
      ['skipped', 11_000],
      ['retained-body', 11_000],
      ...Array.from({ length: 5 }, (_, i) => [`recent-${i}`, 18_000] as const),
    ] as const;
    const invoked = records.map(([name, size], invokedAt) => ({
      name,
      path: name,
      content: name.padEnd(size, 'x'),
      invokedAt,
    }));
    const update = vi.fn();
    const retained = createUserMessage(invoked[2].content, { isMeta: true });
    const attachment = createSkillAttachmentIfNeeded(
      invoked,
      [retained],
      update,
    );
    expect(attachment?.skills.map((skill) => skill.name)).toEqual([
      'recent-4',
      'recent-3',
      'recent-2',
      'recent-1',
      'recent-0',
      'short',
    ]);
    expect(update.mock.calls).toEqual([['skipped', '']]);
  });

  // 【補足】予算ちょうどの本文はそのまま残り、1 文字でも超えると注意書き込みで切り詰められること。
  // 中国語（CJK）文字は 1 文字 1 トークン、ASCII は 4 文字 1 トークンという重み付きで数えるため、
  // 文字数ではなくトークン見積もりで予算判定していることを確認する。
  it('keeps an exact fit and includes the notice in the weighted truncation budget', () => {
    const record = { name: 'mixed', path: '/mixed', invokedAt: 1 };
    // 3,000 Chinese characters use 3,000 estimated tokens, leaving 2,000 for ASCII.
    // 中国語 3,000 文字は推定 3,000 トークンを使うので、ASCII に残るのは 2,000 トークン分（= 8,000 文字）。
    const exact = '中'.repeat(3_000) + 'a'.repeat(8_000);
    for (const content of [exact, exact + 'a']) {
      const restored = createSkillAttachmentIfNeeded([{ ...record, content }])!
        .skills[0].content;
      expect(estimateTextTokens(restored)).toBe(5_000);
      if (content === exact) {
        expect(restored).toBe(exact);
      } else {
        const suffix = `\n\n${TRUNCATION_NOTICE}`;
        expect(restored).toBe(exact.slice(0, -suffix.length) + suffix);
      }
    }
  });

  // 【補足】切り詰め位置が絵文字（UTF-16 ではサロゲートペア＝2 単位で 1 文字）の途中に来たとき、
  // 半分だけ残して文字化けさせず、絵文字ごと捨てることを確認する。
  // JavaScript の文字列長は UTF-16 単位で数える点が Java の String と同じで、ここが落とし穴になる。
  it('keeps an emoji intact when the remaining prefix budget fits only one UTF-16 unit', () => {
    const suffix = `\n\n${TRUNCATION_NOTICE}`;
    const head = 'a'.repeat(PER_SKILL_BUDGET_CHARS - suffix.length - 4);
    const attachment = createSkillAttachmentIfNeeded([
      {
        name: 'emoji',
        path: '/emoji',
        content: head + '😀'.repeat(100),
        invokedAt: 1,
      },
    ]);
    expect(attachment?.skills[0].content).toBe(head + suffix);
  });

  // 【補足】合計予算を CJK 本文でも正しく消費し、収まらない候補（'5'）を飛ばして、
  // その次の候補（'6'、ちょうど残り 1,100 トークン）を入れること。合計がちょうど 25,000 トークンになる。
  // invokedAt を -i にしているので、配列の先頭ほど新しい扱いになる。
  it('charges the total budget for Chinese bodies and continues past an oversized candidate', () => {
    const bodies = [
      ...Array<string>(4).fill('a'.repeat(PER_SKILL_BUDGET_CHARS)),
      '中'.repeat(3_900), // 3,900 tokens （3,900 トークン）
      '文'.repeat(1_170), // 1,170 tokens exceed the remaining 1,100 （1,170 トークンで残り 1,100 を超える）
      'x'.repeat(4_400), // exactly 1,100 tokens （ちょうど 1,100 トークン）
    ];
    const invoked = bodies.map((content, i) => ({
      name: String(i),
      path: String(i),
      content,
      invokedAt: -i,
    }));
    const update = vi.fn();
    const restored = createSkillAttachmentIfNeeded(invoked, [], update)!.skills;
    expect(restored.map((s) => s.name)).toEqual(['0', '1', '2', '3', '4', '6']);
    expect(
      restored.reduce((sum, s) => sum + estimateTextTokens(s.content), 0),
    ).toBe(25_000);
    expect(update.mock.calls).toEqual([['5', '']]);
  });

  // 【補足】重複排除の判定を確認する:
  // - 既存の invoked_skills 添付（reminder）と本文が完全一致すれば、名前が違っても再注入しない（null）。
  // - 本文が空なら何も復元しない。
  // - 本文が 1 文字でも違えば別物として復元する（完全一致でのみ照合）。
  // - 圧縮後の履歴にスキル起動時の本文メッセージ（body）がある場合はそちらを優先し、
  //   添付 reminder が後ろにあっても重複とは見なさず alias（'two'）を復元対象にする。
  it('matches retained attachments by exact content and gives a retained invocation body precedence', () => {
    const content = 'first paragraph\n\nsecond paragraph';
    const record = { name: 'one', path: '/one', content, invokedAt: 1 };
    const reminder = createAttachmentMessage(
      createSkillAttachmentIfNeeded([record])!,
    );
    const alias = { ...record, name: 'two', path: '/two' };
    expect(createSkillAttachmentIfNeeded([alias], [reminder])).toBeNull();
    expect(
      createSkillAttachmentIfNeeded([{ ...alias, content: '' }]),
    ).toBeNull();
    const changed = { ...alias, content: content + '!' };
    expect(
      createSkillAttachmentIfNeeded([changed], [reminder])?.skills[0].content,
    ).toBe(changed.content);

    const body = createUserMessage(
      [
        { type: 'text', text: 'first paragraph' },
        { type: 'text', text: 'second paragraph' },
      ],
      { isMeta: true },
    );
    expect(
      createSkillAttachmentIfNeeded([alias], [body, reminder])?.skills[0].name,
    ).toBe('two');
  });
});
