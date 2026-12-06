/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: UI 履歴（HistoryItem[]）を調べるユーティリティ（./historyUtils.ts）のテスト。
// 主な用途は「キャンセル時の自動復元」: 送信直後に ESC で中断し、モデルがまだ意味のある出力
// （本文・ツール実行）を出していなければ、そのプロンプトを履歴から消して入力欄に戻す
// （AppContainer.tsx / hooks/use-llm-stream.ts）。そのための「意味のない（synthetic: 合成）項目」の判定や、
// ↑キーでの履歴呼び出し用テキスト収集、思考表示のグループ化、<system-reminder> の除去も検証する。
import { describe, it, expect } from 'vitest';
import type { HistoryItem } from '../types.js';
import { ToolCallStatus } from '../types.js';
import {
  buildThoughtHeadIdMap,
  findLastUserItemIndex,
  isSyntheticHistoryItem,
  itemsAfterAreOnlySynthetic,
  realUserPromptTexts,
  stripLeadingSystemReminders,
} from './historyUtils.js';

// 【補足】HistoryItem を手短に作るヘルパー。テストに必要なフィールドだけ指定し、型チェックは
// `as HistoryItem` で緩めている（ユニオン型の全フィールドを毎回書かずに済ませるため）。
const mk = (
  overrides: Partial<HistoryItem> & { type: HistoryItem['type'] },
  id = 1,
): HistoryItem => ({ id, ...(overrides as object) }) as HistoryItem;

// 【補足】isSyntheticHistoryItem: 情報・エラー・リトライ表示・思考などは「意味のない」項目（true）、
// アシスタントの本文・ツール実行・通常のユーザー発言・Goal の状態カードは意味のある項目（false）。
describe('isSyntheticHistoryItem', () => {
  it('treats info/error/warning/success/retry/vision_notice/notification/summary/thought as synthetic', () => {
    for (const type of [
      'info',
      'error',
      'warning',
      'success',
      'retry_countdown',
      'vision_notice',
      'notification',
      'tool_use_summary',
      'gemini_thought',
      'gemini_thought_content',
    ] as const) {
      expect(isSyntheticHistoryItem(mk({ type, text: 'x' } as never))).toBe(
        true,
      );
    }
  });

  it('treats assistant text and tool runs as meaningful', () => {
    expect(isSyntheticHistoryItem(mk({ type: 'gemini', text: 'hi' }))).toBe(
      false,
    );
    expect(
      isSyntheticHistoryItem(mk({ type: 'gemini_content', text: 'hi' })),
    ).toBe(false);
    expect(
      isSyntheticHistoryItem(
        mk({
          type: 'tool_group',
          tools: [
            {
              callId: 'a',
              name: 'X',
              description: '',
              status: ToolCallStatus.Executing,
              resultDisplay: undefined,
              confirmationDetails: undefined,
            },
          ],
        } as never),
      ),
    ).toBe(false);
  });

  it('treats regular user items as meaningful', () => {
    expect(isSyntheticHistoryItem(mk({ type: 'user', text: 'hello' }))).toBe(
      false,
    );
    expect(
      isSyntheticHistoryItem(
        mk({ type: 'user', text: 'hi', sentToModel: true }),
      ),
    ).toBe(false);
  });

  // 【補足】ステア（steer: 応答中に追加で送る誘導メッセージ。sentToModel: false で記録される）は
  // 独立した発言ではないので synthetic 扱い。
  it('treats steer items (sentToModel === false) as synthetic', () => {
    expect(
      isSyntheticHistoryItem(
        mk({ type: 'user', text: 'steer', sentToModel: false }),
      ),
    ).toBe(true);
  });

  it('treats v2 goal lifecycle cards as meaningful history', () => {
    expect(
      isSyntheticHistoryItem(
        mk({
          type: 'goal_state',
          snapshot: {
            v: 2,
            activity: 'idle',
            goal: null,
          },
        }),
      ),
    ).toBe(false);
  });
});

// 【補足】itemsAfterAreOnlySynthetic(history, i): i より後ろが synthetic だけなら true。
// true のときだけプロンプトを巻き戻して入力欄に戻してよい（既に本文やツール結果を見せた後なら残す）。
describe('itemsAfterAreOnlySynthetic', () => {
  it('returns true on an empty trailing slice', () => {
    const h: HistoryItem[] = [mk({ type: 'user', text: 'foo' })];
    expect(itemsAfterAreOnlySynthetic(h, 0)).toBe(true);
  });

  it('returns true when only INFO follows the user message', () => {
    const h: HistoryItem[] = [
      mk({ type: 'user', text: 'foo' }, 1),
      mk({ type: 'info', text: 'Request cancelled.' }, 2),
    ];
    expect(itemsAfterAreOnlySynthetic(h, 0)).toBe(true);
  });

  it('returns false when assistant content followed', () => {
    const h: HistoryItem[] = [
      mk({ type: 'user', text: 'foo' }, 1),
      mk({ type: 'gemini_content', text: 'hello' }, 2),
      mk({ type: 'info', text: 'Request cancelled.' }, 3),
    ];
    expect(itemsAfterAreOnlySynthetic(h, 0)).toBe(false);
  });

  // 【補足】思考だけが出た段階での中断は「まだ何も答えていない」とみなす（claude-code と同じ挙動）。
  it('treats gemini_thought / gemini_thought_content trailing items as synthetic (matches claude-code)', () => {
    const h: HistoryItem[] = [
      mk({ type: 'user', text: 'foo' }, 1),
      mk({ type: 'gemini_thought', text: '...' }, 2),
      mk({ type: 'gemini_thought_content', text: 'thinking...' }, 3),
      mk({ type: 'info', text: 'Request cancelled.' }, 4),
    ];
    expect(itemsAfterAreOnlySynthetic(h, 0)).toBe(true);
  });

  it('returns false when a tool ran', () => {
    const h: HistoryItem[] = [
      mk({ type: 'user', text: 'foo' }, 1),
      mk(
        {
          type: 'tool_group',
          tools: [
            {
              callId: 'a',
              name: 'X',
              description: '',
              status: ToolCallStatus.Success,
              resultDisplay: undefined,
              confirmationDetails: undefined,
            },
          ],
        } as never,
        2,
      ),
    ];
    expect(itemsAfterAreOnlySynthetic(h, 0)).toBe(false);
  });

  it('treats a trailing steer (sentToModel false) as synthetic, enabling full rewind', () => {
    const h: HistoryItem[] = [
      mk({ type: 'user', text: 'real prompt' }, 1),
      mk({ type: 'user', text: 'steer msg', sentToModel: false }, 2),
      mk({ type: 'info', text: 'Request cancelled.' }, 3),
    ];
    expect(itemsAfterAreOnlySynthetic(h, 0)).toBe(true);
  });
});

// 【補足】buildThoughtHeadIdMap: 思考の先頭（gemini_thought）とその続き（gemini_thought_content）を
// すべて先頭の id に対応付ける。画面で先頭をクリックしたときにグループ全体を開閉するために使う。
describe('buildThoughtHeadIdMap', () => {
  it('returns empty map when no gemini_thought items exist', () => {
    const h: HistoryItem[] = [
      mk({ type: 'user', text: 'hi' }, 1),
      mk({ type: 'gemini_content', text: 'hello' }, 2),
    ];
    expect(buildThoughtHeadIdMap(h).size).toBe(0);
  });

  it('maps a lone thought head to its own id', () => {
    const thought = mk({ type: 'gemini_thought', text: 'thinking...' }, 1);
    const h: HistoryItem[] = [
      thought,
      mk({ type: 'gemini_content', text: 'answer' }, 2),
    ];
    const map = buildThoughtHeadIdMap(h);
    expect(map.get(thought)).toBe(1);
    expect(map.size).toBe(1);
  });

  it('maps consecutive continuations to the preceding head id', () => {
    const head = mk({ type: 'gemini_thought', text: 'header' }, 1);
    const c1 = mk({ type: 'gemini_thought_content', text: 'part1' }, 2);
    const c2 = mk({ type: 'gemini_thought_content', text: 'part2' }, 3);
    const h: HistoryItem[] = [
      head,
      c1,
      c2,
      mk({ type: 'gemini_content', text: 'answer' }, 4),
    ];
    const map = buildThoughtHeadIdMap(h);
    expect(map.get(head)).toBe(1);
    expect(map.get(c1)).toBe(1);
    expect(map.get(c2)).toBe(1);
  });

  // 【補足】続きの連続が途切れたら（間に回答が挟まったら）グループは終わり、次の先頭から新グループになる。
  it('stops grouping at the first non-continuation item', () => {
    const head1 = mk({ type: 'gemini_thought', text: 't1' }, 1);
    const c1 = mk({ type: 'gemini_thought_content', text: 'c1' }, 2);
    const head2 = mk({ type: 'gemini_thought', text: 't2' }, 4);
    const c2 = mk({ type: 'gemini_thought_content', text: 'c2' }, 5);
    const h: HistoryItem[] = [
      head1,
      c1,
      mk({ type: 'gemini_content', text: 'answer' }, 3),
      head2,
      c2,
    ];
    const map = buildThoughtHeadIdMap(h);
    expect(map.get(head1)).toBe(1);
    expect(map.get(c1)).toBe(1);
    expect(map.get(head2)).toBe(4);
    expect(map.get(c2)).toBe(4);
  });
});

// 【補足】findLastUserItemIndex: 最後の本物のユーザー発言の位置。ステア（sentToModel: false）は飛ばす。
describe('findLastUserItemIndex', () => {
  it('returns -1 when no user item exists', () => {
    expect(
      findLastUserItemIndex([mk({ type: 'info', text: 'x' })] as HistoryItem[]),
    ).toBe(-1);
  });

  it('returns the latest user item index', () => {
    const h: HistoryItem[] = [
      mk({ type: 'user', text: 'first' }, 1),
      mk({ type: 'gemini_content', text: 'reply' }, 2),
      mk({ type: 'user', text: 'second' }, 3),
      mk({ type: 'info', text: 'Request cancelled.' }, 4),
    ];
    expect(findLastUserItemIndex(h)).toBe(2);
  });

  it('skips user items with sentToModel false', () => {
    const h: HistoryItem[] = [
      mk({ type: 'user', text: 'real' }, 1),
      mk({ type: 'user', text: 'steer', sentToModel: false }, 2),
    ];
    expect(findLastUserItemIndex(h)).toBe(0);
  });
});

// 【補足】realUserPromptTexts: ↑キーで呼び出す過去プロンプトの一覧（古い順）。ステアや空文字は除外。
describe('realUserPromptTexts', () => {
  it('returns texts of real user prompts oldest-first', () => {
    const h: HistoryItem[] = [
      mk({ type: 'user', text: 'first' }, 1),
      mk({ type: 'gemini_content', text: 'reply' }, 2),
      mk({ type: 'user', text: 'second' }, 3),
    ];
    expect(realUserPromptTexts(h)).toEqual(['first', 'second']);
  });

  it('excludes steer messages with sentToModel false', () => {
    const h: HistoryItem[] = [
      mk({ type: 'user', text: 'real' }, 1),
      mk({ type: 'user', text: 'steer', sentToModel: false }, 2),
    ];
    expect(realUserPromptTexts(h)).toEqual(['real']);
  });

  it('excludes empty and whitespace-only prompts', () => {
    const h: HistoryItem[] = [
      mk({ type: 'user', text: '' }, 1),
      mk({ type: 'user', text: '   ' }, 2),
      mk({ type: 'user', text: 'valid' }, 3),
    ];
    expect(realUserPromptTexts(h)).toEqual(['valid']);
  });

  // 【補足】長い貼り付けは画面上 '[Pasted Content 1200 chars]' のような置き換え表示になるが、
  // 呼び出し時は recallText に保存された全文を返す。recallText の無い古い記録はプレースホルダーのまま。
  // また元の履歴配列（text）を書き換えないことも確認する。
  it('recalls full paste text while preserving literal legacy placeholders', () => {
    const placeholder = '[Pasted Content 1200 chars]';
    const first = 'PASTE_ALPHA '.padEnd(1200, 'a');
    const second = 'PASTE_BETA '.padEnd(1200, 'b');
    const h: HistoryItem[] = [
      mk({ type: 'user', text: placeholder, recallText: first }, 1),
      mk({ type: 'user', text: placeholder, recallText: second }, 2),
      mk({ type: 'user', text: placeholder }, 3),
    ];
    expect(realUserPromptTexts(h)).toEqual([first, second, placeholder]);
    expect(h.map((item) => item.text)).toEqual([
      placeholder,
      placeholder,
      placeholder,
    ]);
  });
});

// 【補足】stripLeadingSystemReminders: TUI がプロンプト先頭に付ける <system-reminder>…</system-reminder>
// （エージェント復旧などのお知らせ）を、表示・呼び出し用に取り除く。モデルにはそのまま送られる。
// 先頭に連続する「完全な」囲みだけを除き、ユーザーが打った文章は一切変えないのが要点。
describe('stripLeadingSystemReminders', () => {
  const envelope = (body: string) =>
    `<system-reminder>\n${body}\n</system-reminder>`;

  it('drops one leading envelope and keeps the typed text verbatim', () => {
    expect(
      stripLeadingSystemReminders(
        `${envelope('1 background agent was restored from this session.')}\n\nreview the diff`,
      ),
    ).toBe('review the diff');
  });

  it('drops a stack of leading envelopes', () => {
    expect(
      stripLeadingSystemReminders(
        `${envelope('A')}\n\n${envelope('B')}\n\nfix the parser`,
      ),
    ).toBe('fix the parser');
  });

  it('leaves text without a leading envelope unchanged', () => {
    expect(stripLeadingSystemReminders('review the diff')).toBe(
      'review the diff',
    );
    expect(
      stripLeadingSystemReminders(`keep this ${envelope('mid')} as typed`),
    ).toBe(`keep this ${envelope('mid')} as typed`);
  });

  // 【補足】ユーザー自身がタグ名を含む文章を書いた場合（改行で囲まれた正式な形でない）は除去しない。
  it('does not swallow text that only looks like an envelope', () => {
    const typed =
      '<system-reminder> please fix the parser that handles </system-reminder> tags';
    expect(stripLeadingSystemReminders(typed)).toBe(typed);
  });

  // 【補足】囲みしか無いプロンプトは、空文字にすると表示が消えてしまうので元の文字列を返す。
  it('keeps the raw text when the prompt is only envelopes', () => {
    const only = envelope('nothing else');
    expect(stripLeadingSystemReminders(only)).toBe(only);
  });
});
