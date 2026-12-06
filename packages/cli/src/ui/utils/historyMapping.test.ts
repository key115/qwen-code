/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./historyMapping.ts のテスト。会話の巻き戻し（rewind: 過去の
// ユーザー発言まで戻ってやり直す機能）では、画面の履歴（UI 履歴 HistoryItem[]）とモデルに送る
// API 履歴（Content[]）の両方を同じ地点で切り詰める必要がある。computeApiTruncationIndex() は
// 「API 履歴を何件残すか」を求め、session-rewind.ts から呼ばれる。
// 両者は 1 対 1 に並んでいない（通知・起動時コンテキスト・ツール結果・圧縮要約などが API 側にだけ
// 存在する）ため、位置ではなくプロンプト識別子（promptId / rewindId）で対応付けるのが基本方針。
// 少しでも曖昧なら -1（巻き戻し拒否）を返し、誤った地点で会話を切ってしまう事故を防ぐ。
import { describe, it, expect } from 'vitest';
import {
  computeApiTruncationIndex,
  isRetainedUserTurn,
  isRealUserTurn,
  isRewindableUserTurn,
} from './historyMapping.js';
import type { HistoryItem } from '../types.js';
import type { Content, Part } from '@google/genai';
import {
  CompressionStatus,
  markApiHistoryPrompt,
  SYSTEM_REMINDER_OPEN,
  SYSTEM_REMINDER_CLOSE,
} from '@qwen-code/qwen-code-core';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// ヘルパー
// 【補足】userContent/modelContent: API 履歴のエントリ、functionResponseContent: ツール結果
// （role は user だが人間の発言ではない）、startupEntry: 起動時に挿入される環境情報
// （<system-reminder> で囲まれる）。userItem/llmItem/compressionItem: UI 履歴の項目。
// markApiHistoryPrompt() は API エントリにプロンプト識別子を埋め込む core の関数。

function userContent(text: string): Content {
  return { role: 'user', parts: [{ text } as Part] };
}

function modelContent(text: string): Content {
  return { role: 'model', parts: [{ text } as Part] };
}

function functionResponseContent(): Content {
  return {
    role: 'user',
    parts: [
      {
        functionResponse: { name: 'tool', response: { result: 'ok' } },
      } as unknown as Part,
    ],
  };
}

function startupEntry(): Content {
  return userContent(
    `${SYSTEM_REMINDER_OPEN}\nEnvironment context...\n${SYSTEM_REMINDER_CLOSE}`,
  );
}

function userItem(
  id: number,
  text = `prompt ${id}`,
  sentToModel?: boolean,
): HistoryItem {
  return {
    type: 'user',
    id,
    text,
    ...(sentToModel === undefined ? {} : { sentToModel }),
  } as HistoryItem;
}

function llmItem(id: number): HistoryItem {
  return { type: 'gemini', id, text: `response ${id}` } as HistoryItem;
}

function compressionItem(
  id: number,
  compressionStatus = CompressionStatus.COMPRESSED,
  compressionKind: 'summarize' | 'fast' = 'summarize',
): HistoryItem {
  return {
    type: 'compression',
    id,
    compression: {
      isPending: false,
      originalTokenCount: 100,
      newTokenCount: 40,
      compressionStatus,
      compressionKind,
    },
  } as HistoryItem;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
// テスト

describe('computeApiTruncationIndex', () => {
  // 【補足】API 履歴の先頭がバックグラウンド通知（ユーザー発言に見える）でも、位置ではなく識別子で
  // 対象を見つけ、その手前の 2 件を残すこと。
  it('uses identity for the first user turn when model history starts with a notification', () => {
    const target = {
      ...userItem(3, 'target'),
      promptId: 'session########0',
    } as HistoryItem;
    const targetContent = userContent('target');
    markApiHistoryPrompt(targetContent, 'session########0');

    expect(
      computeApiTruncationIndex(
        [
          { type: 'notification', id: 1, text: 'background result' },
          llmItem(2),
          target,
        ] as HistoryItem[],
        3,
        [
          userContent('background result'),
          modelContent('background response'),
          targetContent,
        ],
      ),
    ).toBe(2);
  });

  // 【補足】UI に対応しないエントリ（unowned）が挟まっていても、位置合わせではなく識別子で解決する。
  it('uses a stable prompt identity instead of positional alignment', () => {
    const target = {
      ...userItem(3, 'target'),
      promptId: 'session########1',
    } as HistoryItem;
    const targetContent = userContent('target');
    markApiHistoryPrompt(targetContent, 'session########1');

    expect(
      computeApiTruncationIndex([userItem(1), llmItem(2), target], 3, [
        userContent('first'),
        modelContent('first response'),
        userContent('unowned entry'),
        modelContent('unowned response'),
        targetContent,
      ]),
    ).toBe(4);
  });

  // 【補足】UI 側に識別子があるのに API 側に印が無い場合、テキストが同じでも推測で合わせず -1。
  it('refuses an identified turn whose model entry is unmarked', () => {
    const target = {
      ...userItem(3, 'target'),
      promptId: 'unmarked',
    } as HistoryItem;

    expect(
      computeApiTruncationIndex([userItem(1), llmItem(2), target], 3, [
        userContent('first'),
        modelContent('first response'),
        userContent('target'),
      ]),
    ).toBe(-1);
  });

  // 【補足】API 側に同じ識別子が 2 つあると、どちらで切るべきか決められないので -1。
  it('refuses an identified turn when its identity is duplicated', () => {
    const target = {
      ...userItem(3, 'target'),
      promptId: 'duplicate',
    } as HistoryItem;
    const firstMatch = userContent('first match');
    const secondMatch = userContent('second match');
    markApiHistoryPrompt(firstMatch, 'duplicate');
    markApiHistoryPrompt(secondMatch, 'duplicate');

    expect(
      computeApiTruncationIndex([userItem(1), llmItem(2), target], 3, [
        firstMatch,
        modelContent('response'),
        secondMatch,
      ]),
    ).toBe(-1);
  });

  // 【補足】キャンセルされた続き（ツール結果）が同じ識別子を持っていても、それはユーザー発言では
  // ないので重複とみなさず、最初の発言の位置（2）で切る。
  it('resolves a turn whose cancelled continuation repeats its identity', () => {
    const target = {
      ...userItem(3, 'target'),
      promptId: 'session########1',
    } as HistoryItem;
    const targetContent = userContent('target');
    const continuation = functionResponseContent();
    markApiHistoryPrompt(targetContent, 'session########1');
    markApiHistoryPrompt(continuation, 'session########1');

    expect(
      computeApiTruncationIndex([userItem(1), llmItem(2), target], 3, [
        userContent('first'),
        modelContent('response'),
        targetContent,
        continuation,
      ]),
    ).toBe(2);
  });

  // 【補足】UI 履歴の保持領域内で同じ識別子が重複している場合も曖昧なので -1。
  it('refuses an identity duplicated only in retained UI history', () => {
    const target = {
      ...userItem(3, 'absorbed target'),
      promptId: 'duplicate',
    } as HistoryItem;
    const twin = {
      ...userItem(5, 'surviving twin'),
      promptId: 'duplicate',
    } as HistoryItem;
    const survivingContent = userContent('surviving twin');
    markApiHistoryPrompt(survivingContent, 'duplicate');

    expect(
      computeApiTruncationIndex(
        [userItem(1), llmItem(2), target, llmItem(4), twin],
        3,
        [userContent('first'), modelContent('response'), survivingContent],
      ),
    ).toBe(-1);
  });

  // 【補足】同じ識別子の片方が圧縮（要約）より前にあり、もう対応付け対象外なら、
  // 圧縮後に残った方は一意に解決できる。拒否範囲を必要以上に広げないことの確認。
  it('resolves an identified turn whose twin was absorbed by compression', () => {
    const absorbedTwin = {
      ...userItem(1, 'absorbed twin'),
      promptId: 'session########1',
    } as HistoryItem;
    const target = {
      ...userItem(4, 'post-compression'),
      promptId: 'session########1',
    } as HistoryItem;
    const targetContent = userContent('post-compression');
    markApiHistoryPrompt(targetContent, 'session########1');

    expect(
      computeApiTruncationIndex(
        [absorbedTwin, llmItem(2), compressionItem(3), target, llmItem(5)],
        4,
        [
          startupEntry(),
          userContent('<state_snapshot>summary\n\nResume the prior task...'),
          modelContent('Got it. Thanks for the additional context!'),
          targetContent,
          modelContent('response'),
        ],
      ),
    ).toBe(3);
  });

  // 【補足】識別子もレコードリンクも無い旧形式のターンは、テキストや位置が一致していても推測しない。
  it.each([1, 3])(
    'refuses unlinked legacy target %i without guessing a position',
    (targetId) => {
      const ui = [userItem(1, 'hello'), llmItem(2), userItem(3, 'world')];
      expect(
        computeApiTruncationIndex(ui, targetId, [
          userContent('hello'),
          modelContent('response'),
          userContent('world'),
        ]),
      ).toBe(-1);
      expect(computeApiTruncationIndex(ui, targetId, [])).toBe(-1);
    },
  );

  // 【補足】旧形式でも rewindId（元レコードへのリンク）があれば、起動時コンテキスト・通知・
  // ツール結果といった UI に出ないエントリを飛ばして解決できる。
  it('resolves a record-linked target past hidden entries', () => {
    const target = {
      ...userItem(3, 'target'),
      rewindId: 'legacy-record:target',
    } as HistoryItem;
    const content = userContent('target');
    markApiHistoryPrompt(content, 'legacy-record:target');
    expect(
      computeApiTruncationIndex([userItem(1), llmItem(2), target], 3, [
        startupEntry(),
        userContent('notification'),
        functionResponseContent(),
        content,
      ]),
    ).toBe(3);
  });

  // 【補足】rewindId が UI 側で重複している場合も -1。
  it('refuses a record key duplicated in the retained UI', () => {
    const first = {
      ...userItem(1),
      rewindId: 'legacy-record:duplicate',
    } as HistoryItem;
    const second = {
      ...userItem(3),
      rewindId: 'legacy-record:duplicate',
    } as HistoryItem;
    const content = userContent('target');
    markApiHistoryPrompt(content, 'legacy-record:duplicate');
    expect(
      computeApiTruncationIndex([first, llmItem(2), second], 3, [content]),
    ).toBe(-1);
  });

  // 【補足】印の無い古い圧縮スナップショット後の API 履歴では、テキストが一致しても解決しない。
  it('refuses a record-linked target in an old unmarked compression snapshot', () => {
    const target = {
      ...userItem(3, 'target'),
      rewindId: 'legacy-record:target',
    } as HistoryItem;
    const api = [
      startupEntry(),
      userContent('<state_snapshot>summary\\n\\nResume the prior task...'),
      modelContent('Got it. Thanks for the additional context!'),
      userContent('target'),
    ];
    expect(
      computeApiTruncationIndex([compressionItem(1), target], 3, api),
    ).toBe(-1);
  });

  // 【補足】UI に圧縮マーカーが無いまま API 側だけ要約された場合でも、UI のターン数を数えるのではなく
  // 識別子で位置（3）を見つけること。
  it('resolves a retained identity after marker-less compaction without counting UI turns', () => {
    const target = {
      ...userItem(1, 'target'),
      promptId: 'retained',
    } as HistoryItem;
    const content = userContent('target');
    markApiHistoryPrompt(content, 'retained');
    const api = [
      startupEntry(),
      userContent('<state_snapshot>summary\\n\\nResume the prior task...'),
      modelContent('Got it. Thanks for the additional context!'),
      content,
    ];
    expect(computeApiTruncationIndex([target], 1, api)).toBe(3);
  });

  // 【補足】圧縮マーカーが巻き戻しの境界になるかは種類で決まる:
  // 要約型（summarize、または種類不明の古い記録）で成功した圧縮は境界となり、それより前のターンは -1。
  // fast 型や NOOP（実際には圧縮されなかった）は境界にならず、通常どおり解決できる。
  it.each([
    [CompressionStatus.COMPRESSED, 'summarize', -1],
    [CompressionStatus.COMPRESSED, undefined, -1],
    [CompressionStatus.COMPRESSED, 'fast', 1],
    [CompressionStatus.NOOP, 'summarize', 1],
  ] as const)(
    'honors the %s/%s compression boundary',
    (status, kind, expected) => {
      const target = {
        ...userItem(1, 'target'),
        promptId: 'target',
      } as HistoryItem;
      const content = userContent('target');
      markApiHistoryPrompt(content, 'target');
      const marker = compressionItem(3, status);
      if (marker.type === 'compression')
        marker.compression.compressionKind = kind;
      expect(
        computeApiTruncationIndex([target, llmItem(2), marker], 1, [
          startupEntry(),
          content,
        ]),
      ).toBe(expected);
    },
  );

  // 【補足】存在しない ID や、モデルに送られなかった入力（/help など sentToModel: false）は巻き戻し先にならない。
  it('refuses unknown or local-only targets', () => {
    const ui = [userItem(1, '/help', false)];
    expect(computeApiTruncationIndex(ui, 99, [userContent('prompt')])).toBe(-1);
    expect(computeApiTruncationIndex(ui, 1, [userContent('prompt')])).toBe(-1);
  });
});

describe('isRealUserTurn', () => {
  it('returns true for normal user prompts', () => {
    expect(isRealUserTurn(userItem(1, 'hello world'))).toBe(true);
  });

  // 【補足】isRealUserTurn: モデルに送られた本物のユーザー発言かを判定する。
  // スラッシュコマンドは UI 内で処理されモデルに届かないので false。
  it('returns false for slash commands', () => {
    expect(isRealUserTurn(userItem(1, '/help'))).toBe(false);
    expect(isRealUserTurn(userItem(1, '/rewind'))).toBe(false);
    expect(isRealUserTurn(userItem(1, '/stats'))).toBe(false);
  });

  // 【補足】sentToModel が明示されていればそれを優先する（ファイルベースのカスタムコマンドはモデルに送られる）。
  it('uses explicit model-sent metadata for slash commands', () => {
    expect(isRealUserTurn(userItem(1, '/filecmd', true))).toBe(true);
    expect(isRealUserTurn(userItem(1, '/help', false))).toBe(false);
  });

  // 【補足】保存データが壊れて文字列 'true' になっていても信用せず、既定の判定（コマンド扱い）に戻す。
  it('ignores corrupted non-boolean sentToModel metadata', () => {
    const item = {
      type: 'user',
      id: 1,
      text: '/filecmd',
      sentToModel: 'true',
    } as unknown as HistoryItem;

    expect(isRealUserTurn(item)).toBe(false);
  });

  // 【補足】`/api/...` や `/Users/...` のようなパスで始まる文章はコマンドではなく普通の発言。
  it('returns true for path-like slash prompts', () => {
    expect(isRealUserTurn(userItem(1, '/api/apiFunction/接口的实现'))).toBe(
      true,
    );
    expect(isRealUserTurn(userItem(1, '/Users/name/project 帮我安装'))).toBe(
      true,
    );
  });

  it('returns false for ? commands', () => {
    expect(isRealUserTurn(userItem(1, '?help'))).toBe(false);
  });

  it('returns false for non-user items', () => {
    expect(isRealUserTurn(llmItem(1))).toBe(false);
    expect(
      isRealUserTurn({ type: 'info', id: 1, text: 'info' } as HistoryItem),
    ).toBe(false);
  });

  // 【補足】再開時に表示を抑制する設定（suppressOnRestore）があっても、ユーザー発言であることは変わらない。
  it('returns true for user items with suppressOnRestore', () => {
    const item = userItem(1, 'hello world');
    item.display = { suppressOnRestore: true };
    expect(isRealUserTurn(item)).toBe(true);
  });
});

describe('isRetainedUserTurn', () => {
  const identified = (id: number, promptId: string) =>
    ({ ...userItem(id, `prompt ${id}`), promptId }) as HistoryItem;

  // 【補足】isRetainedUserTurn: 圧縮で吸収されずに残っているターンか。巻き戻し拒否時に
  // 「圧縮済みだから」と「対応付けできないから」のどちらのメッセージを出すかの判定に使う。
  it('is true for an identified turn after the compression boundary', () => {
    expect(
      isRetainedUserTurn(
        [userItem(1), compressionItem(2), identified(3, 'session########2')],
        3,
      ),
    ).toBe(true);
  });

  it('is false for an identified turn absorbed by compression', () => {
    expect(
      isRetainedUserTurn(
        [identified(1, 'session########0'), llmItem(2), compressionItem(3)],
        1,
      ),
    ).toBe(false);
  });

  // 【補足】圧縮が無ければ旧形式のターンも「保持されている」扱い。拒否理由は「対応付けの欠如」になる。
  it('names an unlinked legacy refusal as a missing association, not compression', () => {
    expect(isRetainedUserTurn([userItem(1), llmItem(2)], 1)).toBe(true);
  });

  it('is false for an unknown target', () => {
    expect(isRetainedUserTurn([userItem(1)], 99)).toBe(false);
  });
});

describe('isRewindableUserTurn', () => {
  // 【補足】isRewindableUserTurn: 巻き戻し候補として一覧に出せるか。
  // 本物のユーザー発言で、かつ promptId か rewindId を持つ必要がある。
  it('requires a rewind identity on a real user turn', () => {
    expect(isRewindableUserTurn(userItem(1, 'hello world'))).toBe(false);
    expect(
      isRewindableUserTurn({
        ...userItem(1, 'hello world'),
        promptId: 'session########1',
      } as HistoryItem),
    ).toBe(true);
    expect(
      isRewindableUserTurn({
        ...userItem(1, 'hello world'),
        rewindId: 'legacy-record:uuid',
      } as HistoryItem),
    ).toBe(true);
  });

  it('excludes rows a rewind can never resolve', () => {
    expect(isRewindableUserTurn(userItem(1, '/help'))).toBe(false);
    expect(isRewindableUserTurn(llmItem(1))).toBe(false);
  });
});
