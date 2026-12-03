/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Renderer tests for `peer_mention`.
 * （`peer_mention` 添付のレンダラー（API 向けテキスト生成）のテスト）
 *
 * 【補足】このファイルの役割: normalize.ts の normalizeAttachmentForAPI() が
 * PeerMentionAttachment（models/agent-attachments.ts）を LLM に渡す
 * <system-reminder> テキストへ変換した結果を検証する。メンションが
 * 1 件に解決できた（status: 'resolved'）場合は「SendMessage ツールで送れる宛先」を案内し、
 * 同名候補が複数ある（status: 'ask'）場合は「どれか人間に確認せよ」と指示する文面になる。
 * 文面は LLM の行動（勝手にメッセージを送らない等）を直接左右するため、重要な語句を固定している。
 */

import { describe, expect, it } from 'vitest';
import { PeerMentionAttachment } from './types.js';

const { normalizeAttachmentForAPI } = await import('./normalize.js');

// 【補足】既定値（'reviewer' に解決済み・候補 1 件）の PeerMentionAttachment を作り、
// overrides で一部のフィールドだけ差し替えてレンダリングし、テキストを取り出すヘルパー。
// `Partial<ReturnType<PeerMentionAttachment['toTranscript']>>` は
// 「toTranscript() の戻り値型のフィールドをすべて省略可能にした型」（TS のユーティリティ型）。
// メッセージが 1 件で、先頭ブロックが text 型であることもここで併せて確認している。
// （throw の中国語メッセージは「標準の peer mention リマインダーテキストを出力すべき」の意。）
function render(
  overrides: Partial<ReturnType<PeerMentionAttachment['toTranscript']>> = {},
): string {
  const messages = normalizeAttachmentForAPI(
    new PeerMentionAttachment({
      type: 'peer_mention',
      mention: 'reviewer',
      status: 'resolved',
      candidates: [{ label: 'reviewer', detail: '' }],
      total: 1,
      ...overrides,
    }),
  );
  expect(messages).toHaveLength(1);
  const content = messages[0]?.content;
  const block = content && typeof content !== 'string' ? content[0] : undefined;
  if (block?.type !== 'text') {
    throw new Error('应输出标准 peer mention 提醒文本');
  }
  return block.text;
}

describe('normalizeAttachmentForAPI: peer_mention', () => {
  // 【補足】解決済みの場合: 宛先ラベル・使うツール名（SendMessage）・呼び出し例が含まれ、
  // かつ「ユーザーが頼んでいない限り送るな」という禁止文言があること。
  // LLM がメンションを見ただけで勝手に他セッションへ送信するのを防ぐ。
  it('[AC6] names the label and the tool, and forbids an unasked send', () => {
    const text = render();
    expect(text).toContain('"reviewer"');
    expect(text).toContain('SendMessage');
    expect(text).toContain('to: "reviewer"');
    expect(text).toContain(
      "Do not message it unless the user's message actually asks you to",
    );
  });

  // 【補足】ユーザーが打った短い名前（@peer-cli-4）ではなく、解決後の一意なラベル
  // （peer-cli-4-f9）を宛先 to: に使うこと。入力トークンは説明用に残るだけ。
  it('[AC6] addresses the label, not the token the user typed', () => {
    const text = render({
      mention: 'peer-cli-4',
      candidates: [{ label: 'peer-cli-4-f9', detail: '' }],
    });
    expect(text).toContain('to: "peer-cli-4-f9"');
    expect(text).toContain('@peer-cli-4');
  });

  // 【補足】曖昧な場合（status: 'ask'）: 候補を 1 行ずつ詳細付きで列挙し、
  // 「どれのことかユーザーに聞け」「名前は自己申告で未検証」と注意する文面になること。
  // 候補が全件表示されている（total == 候補数）ので「showing N」の表記は出ない。
  it('[AC7] lists candidates and demands confirmation', () => {
    const text = render({
      status: 'ask',
      mention: 'peer-cli-4',
      candidates: [
        {
          label: 'peer-cli-4-f9',
          detail: 'interactive, idle, cwd /home/dev/a',
        },
        {
          label: 'peer-cli-4-94',
          detail: 'interactive, busy, cwd /home/dev/b',
        },
      ],
      total: 2,
    });
    // One line per option, each carrying what tells it from its namesake —
    // two bare labels are not a question anyone can answer.
    // 日本語
    // 選択肢は 1 行に 1 つ、同名の相手と区別できる情報を添えて並べる。
    // ラベルが 2 つ並んでいるだけでは、誰も答えられない質問になってしまう。
    expect(text).toContain(
      '- "peer-cli-4-f9" (interactive, idle, cwd /home/dev/a)',
    );
    expect(text).toContain(
      '- "peer-cli-4-94" (interactive, busy, cwd /home/dev/b)',
    );
    expect(text).toContain('Ask the user which one they meant');
    expect(text).toContain('self-chosen and unverified');
    expect(text).not.toContain('showing');
  });

  // 【補足】detail が空文字なら括弧書き「(...)」を付けず、ラベルだけを並べること。
  it('omits the parenthetical when there is no detail to give', () => {
    const text = render({
      status: 'ask',
      mention: 'twin',
      candidates: [
        { label: 'twin-a', detail: '' },
        { label: 'twin-b', detail: '' },
      ],
      total: 2,
    });
    expect(text).toContain('- "twin-a"\n- "twin-b"');
  });

  // 【補足】一致した総数（total: 5）が表示件数（3 件）より多い場合、
  // 「5 件該当、うち 3 件を表示」と省略があることを明示すること。
  it('[AC7] reports the overflow when more matched than are listed', () => {
    const text = render({
      status: 'ask',
      mention: 'peer-cli-4',
      candidates: [
        { label: 'a', detail: '' },
        { label: 'b', detail: '' },
        { label: 'c', detail: '' },
      ],
      total: 5,
    });
    expect(text).toContain('5 sessions answer to that name; showing 3');
  });

  it('[AC14] renders inside a system reminder that the payload cannot close', () => {
    // 【補足】テキストが <system-reminder> で包まれ、閉じタグがちょうど 1 回だけ現れることを確認する。
    // 閉じタグが余分にあると、ユーザー由来の文字列がリマインダーの外へ「脱出」して
    // 指示として解釈される（プロンプトインジェクション）恐れがあるため。
    // Both fields are vetted upstream, so nothing here can carry a closing tag;
    // this pins that the reminder wrapper is what the text lands in.
    // 日本語
    // 両フィールドは上流で検査済みなので、ここに閉じタグが紛れ込むことはない。
    // このテストは、テキストの格納先がリマインダーのラッパーであることを固定するもの。
    const text = render();
    expect(text).toContain('<system-reminder>');
    expect(text).toContain('</system-reminder>');
    expect(text.match(/<\/system-reminder>/g)).toHaveLength(1);
  });
});
