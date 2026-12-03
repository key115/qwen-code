/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { inspectConversationBranches } from './conversation-branches.js';
import { buildOrderedUuidChain } from './conversation-chain.js';
import {
  content,
  fnCall,
  modelText,
  userText,
} from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: conversation-branches.ts の inspectConversationBranches の単体テスト。
// セッションログ（ChatRecord の列）は parentUuid で親を指すツリー構造で、/rewind（巻き戻し）や
// 分岐で複数の「枝（branch）」を持つ。この関数は各枝の葉（leaf）・分岐点・rewind との関係・
// 最初/最後のユーザー発言などを要約し、欠落した親・循環・矛盾する親を診断（diagnostics）として返す。
// テストでは次の観点を検証している:
// 1. 通常の分岐・入れ子の分岐で、葉と最も近い分岐点が正しく求まるか
// 2. タイトル設定などの「中立な」system レコードが末尾に付いても葉として数えないか（collapse）
// 3. rewind の前後の枝を正しく分類（ordinary / rewind-sibling / rewind-descendant / mixed-rewind）するか
// 4. 壊れたデータ（親欠落・循環・重複 uuid）を診断として報告し、落ちないか
// 5. 要約テキストから合成プロンプト・思考（thought）・ツール引数を除外し、長文を切り詰めるか
// 関連: ./conversation-chain.ts の buildOrderedUuidChain（1 本の枝を一直線に復元する処理）とも整合を確認する。

// 【補足】テスト用の ChatRecord を作るヘルパー。overrides（Partial<ChatRecord> = 全プロパティ省略可能な型）
// で任意の項目を上書きできる。timestamp は uuid の文字数から機械的に作っているだけで意味はない。
function record(
  uuid: string,
  parentUuid: string | null,
  overrides: Partial<ChatRecord> = {},
): ChatRecord {
  return {
    uuid,
    parentUuid,
    sessionId: 'session',
    timestamp: `2026-01-01T00:00:${uuid.length.toString().padStart(2, '0')}.000Z`,
    type: 'user',
    message: { role: 'user', parts: [{ text: uuid }] },
    cwd: '/workspace',
    version: '0.0.0',
    ...overrides,
  };
}

/** A user record whose single text part is `text`. （テキスト part を 1 つだけ持つユーザーレコード。） */
function user(uuid: string, parentUuid: string | null, text: string) {
  return record(uuid, parentUuid, { message: userText(text) });
}

function assistant(
  uuid: string,
  parentUuid: string | null,
  text = uuid,
): ChatRecord {
  return record(uuid, parentUuid, {
    type: 'assistant',
    message: modelText(text),
  });
}

// 【補足】system レコード（タイトル設定・rewind・圧縮など）を作るヘルパー。
// NonNullable<ChatRecord['subtype']> は「ChatRecord の subtype プロパティの型から null/undefined を除いた型」
// を表す TypeScript の型演算（インデックスアクセス型 + ユーティリティ型）。
function system(
  uuid: string,
  parentUuid: string | null,
  subtype: NonNullable<ChatRecord['subtype']>,
): ChatRecord {
  return record(uuid, parentUuid, {
    type: 'system',
    subtype,
    message: undefined,
  });
}

// 【補足】以下はアサーションを短く書くためのヘルパー:
// - leafUuids: 解析結果の各枝の葉 uuid を順に並べる
// - chainTo: 指定した葉から buildOrderedUuidChain で枝を復元する（gap 検出あり）
// - branchWithLeaf: 指定した葉を持つ枝の要約を取り出す
const leafUuids = (records: ChatRecord[]) =>
  inspectConversationBranches(records).branches.map(
    (branch) => branch.leafUuid,
  );

const chainTo = (records: ChatRecord[], leafUuid: string) =>
  buildOrderedUuidChain(records, { leafUuid, detectGaps: true });

const branchWithLeaf = (records: ChatRecord[], leafUuid: string) =>
  inspectConversationBranches(records).branches.find(
    (branch) => branch.leafUuid === leafUuid,
  );

describe('inspectConversationBranches', () => {
  it('returns no branches or diagnostics for an empty transcript', () => {
    expect(inspectConversationBranches([])).toEqual({
      branches: [],
      diagnostics: [],
    });
  });

  // 【補足】shared-answer から left/right の 2 枝に分かれる基本形。分岐点（branchPointUuid）、
  // 分類 'ordinary'、分岐後の最初のユーザー発言、最後のアシスタント発言、種類別レコード数を確認する。
  it('identifies ordinary sibling branches and summarizes their divergence', () => {
    const records = [
      user('root-user', null, 'shared request'),
      assistant('shared-answer', 'root-user', 'shared answer'),
      user('left-user', 'shared-answer', 'take the left path'),
      assistant('left-leaf', 'left-user', 'left result'),
      user('right-user', 'shared-answer', 'take the right path'),
      assistant('right-leaf', 'right-user', 'right result'),
    ];

    const analysis = inspectConversationBranches(records);

    expect(analysis.diagnostics).toEqual([]);
    expect(analysis.branches.map((branch) => branch.leafUuid)).toEqual([
      'left-leaf',
      'right-leaf',
    ]);
    expect(analysis.branches[0]).toMatchObject({
      branchPointUuid: 'shared-answer',
      classification: 'ordinary',
      firstUserTextAfterBranchPoint: 'take the left path',
      lastUserText: 'take the left path',
      lastAssistantText: 'left result',
      recordCounts: { user: 2, assistant: 2, toolResult: 0, system: 0 },
    });
    expect(analysis.branches[1]).toMatchObject({
      branchPointUuid: 'shared-answer',
      firstUserTextAfterBranchPoint: 'take the right path',
      lastAssistantText: 'right result',
    });
  });

  it('summarizes a single linear branch without a branch point', () => {
    const records = [
      user('root-user', null, 'only request'),
      assistant('only-answer', 'root-user', 'only answer'),
    ];

    expect(inspectConversationBranches(records).branches).toEqual([
      expect.objectContaining({
        leafUuid: 'only-answer',
        branchPointUuid: null,
        firstUserTextAfterBranchPoint: 'only request',
      }),
    ]);
  });

  // 【補足】モデルに送ったユーザーメッセージは @file 展開やフック由来の文脈タグで膨らんでいることがある。
  // 要約には systemPayload.displayText（ユーザーが実際に入力した表示用テキスト）を使うことを確認する。
  it('summarizes user records from clean display metadata', () => {
    const records = [
      record('root-user', null, {
        message: content(
          'user',
          { text: 'expanded model prompt' },
          {
            text: [
              '<qwen:user-prompt-submit-context>',
              'hook-only context',
              '</qwen:user-prompt-submit-context>',
            ].join('\n'),
          },
        ),
        systemPayload: {
          displayText: 'raw @file prompt',
          hookContext: 'hook-only context',
        },
      }),
      assistant('only-answer', 'root-user', 'only answer'),
    ];

    expect(inspectConversationBranches(records).branches[0]).toMatchObject({
      firstUserTextAfterBranchPoint: 'raw @file prompt',
      lastUserText: 'raw @file prompt',
    });
  });

  it('counts tool results in a branch chain', () => {
    const records = [
      record('root-user', null),
      assistant('tool-call', 'root-user'),
      record('tool-result', 'tool-call', { type: 'tool_result' }),
    ];

    expect(inspectConversationBranches(records).branches[0]).toMatchObject({
      recordCounts: { user: 1, assistant: 1, toolResult: 1, system: 0 },
    });
  });

  // 【補足】root で分岐し、さらに nested-root で再分岐する入れ子構造。各葉の分岐点は
  // 「最も近い（葉に近い）分岐点」になることを確認する。
  it('uses the nearest branch point for nested forks', () => {
    const records = [
      record('root', null),
      assistant('outer-leaf', 'root'),
      record('nested-root', 'root'),
      assistant('nested-left', 'nested-root'),
      assistant('nested-right', 'nested-root'),
    ];

    const analysis = inspectConversationBranches(records);
    expect(
      analysis.branches.map((branch) => [
        branch.leafUuid,
        branch.branchPointUuid,
      ]),
    ).toEqual([
      ['outer-leaf', 'root'],
      ['nested-left', 'nested-root'],
      ['nested-right', 'nested-root'],
    ]);
  });

  // 【補足】タイトル・成果物イベント・ターン結果などの中立な system レコードが同じ会話レコードの子として
  // 複数ぶら下がっていても、それらは葉として数えず、親の会話レコード 1 つに畳み込む（重複排除）ことを確認する。
  // これがないと、タイトル変更のたびに偽の「枝」が増えてしまう。
  it('collapses and deduplicates neutral terminal metadata', () => {
    const records = [
      record('conversation-leaf', null),
      system('title', 'conversation-leaf', 'custom_title'),
      system('artifact-event', 'conversation-leaf', 'session_artifact_event'),
      system(
        'artifact-snapshot',
        'conversation-leaf',
        'session_artifact_snapshot',
      ),
      system('turn-result', 'conversation-leaf', 'turn_result'),
      system('turn-attempt', 'conversation-leaf', 'turn_attempt'),
      system(
        'sources-snapshot',
        'conversation-leaf',
        'session_sources_snapshot',
      ),
    ];

    expect(leafUuids(records)).toEqual(['conversation-leaf']);
  });

  // 【補足】中立な system レコードしかない（会話の祖先がない）枝は、枝としても診断としても報告しない。
  it('drops neutral-only branches without a conversation ancestor', () => {
    const subtypes = [
      'custom_title',
      'session_artifact_event',
      'session_artifact_snapshot',
      'session_sources_snapshot',
      'turn_result',
      'turn_attempt',
    ] as const;

    for (const subtype of subtypes) {
      const records = [system('metadata-root', null, subtype)];
      expect(inspectConversationBranches(records)).toEqual({
        branches: [],
        diagnostics: [],
      });
    }
  });

  // 【補足】畳み込んだ中立レコードのうち最後のものの timestamp を、枝の更新日時（updatedAt）として使う。
  // `records[0]!` の `!` は非 null アサーション（配列要素が undefined でないとコンパイラに伝える）。
  it('uses the last collapsed physical leaf timestamp as updatedAt', () => {
    const records = [
      record('conversation-leaf', null),
      system('title', 'conversation-leaf', 'custom_title'),
      system('artifact', 'conversation-leaf', 'session_artifact_event'),
    ];
    records[0]!.timestamp = '2026-01-01T00:00:01.000Z';
    records[1]!.timestamp = '2026-01-01T00:00:02.000Z';
    records[2]!.timestamp = '2026-01-01T00:00:03.000Z';

    expect(inspectConversationBranches(records).branches[0]).toMatchObject({
      leafUuid: 'conversation-leaf',
      updatedAt: '2026-01-01T00:00:03.000Z',
    });
  });

  // 【補足】root に中立レコードが付いていても、root の下に本物の子孫（real-leaf）があれば
  // root 自体は葉ではない。畳み込みで root を葉と誤判定しないことを確認する。
  it('removes a collapsed ancestor when a real descendant leaf exists', () => {
    const records = [
      record('root', null),
      system('title', 'root', 'custom_title'),
      system('artifact', 'root', 'session_artifact_event'),
      assistant('real-leaf', 'root'),
    ];

    expect(leafUuids(records)).toEqual(['real-leaf']);
  });

  // 【補足】中立レコードが連鎖（title-1 → title-2）していても畳み込む一方、会話内容に影響する
  // system レコード（履歴圧縮・スラッシュコマンド・帰属情報・ファイル履歴スナップショット）は葉として残す。
  it('collapses a neutral chain but preserves significant system terminals', () => {
    const records = [
      record('root', null),
      system('title-1', 'root', 'custom_title'),
      system('title-2', 'title-1', 'custom_title'),
      system('compression', 'root', 'chat_compression'),
      system('slash', 'root', 'slash_command'),
      system('attribution', 'root', 'attribution_snapshot'),
      system('file-history', 'root', 'file_history_snapshot'),
    ];

    expect(leafUuids(records)).toEqual([
      'compression',
      'slash',
      'attribution',
      'file-history',
    ]);
  });

  // 【補足】shared から旧い枝（old-*）と、rewind レコードを経由した新しい枝（new-*）がある構造。
  // 旧い枝は 'rewind-sibling'（兄弟に rewind がある＝巻き戻しで捨てられた側）、
  // 新しい枝は 'rewind-descendant'（経路上に rewind を含む）と分類され、どちらも枝として残ることを確認する。
  it('classifies rewind descendants and siblings without discarding either', () => {
    const records = [
      record('shared', null),
      record('old-user', 'shared'),
      assistant('old-leaf', 'old-user'),
      system('rewind', 'shared', 'rewind'),
      record('new-user', 'rewind'),
      assistant('new-leaf', 'new-user'),
    ];

    expect(branchWithLeaf(records, 'old-leaf')).toMatchObject({
      classification: 'rewind-sibling',
      containsRewindUuids: [],
      siblingRewindUuids: ['rewind'],
    });
    expect(branchWithLeaf(records, 'new-leaf')).toMatchObject({
      classification: 'rewind-descendant',
      containsRewindUuids: ['rewind'],
      siblingRewindUuids: [],
    });
  });

  // 【補足】経路上に rewind を含み、かつ別の分岐に兄弟 rewind もある枝は 'mixed-rewind' になる。
  it('reports mixed rewind relationships across nested forks', () => {
    const records = [
      record('root', null),
      system('first-rewind', 'root', 'rewind'),
      assistant('first-leaf', 'first-rewind'),
      record('other-path', 'root'),
      system('second-rewind', 'other-path', 'rewind'),
      assistant('mixed-leaf', 'second-rewind'),
    ];

    expect(branchWithLeaf(records, 'mixed-leaf')).toMatchObject({
      classification: 'mixed-rewind',
      containsRewindUuids: ['second-rewind'],
      siblingRewindUuids: ['first-rewind'],
    });
  });

  // 【補足】別の根（別の木）にある rewind は無関係なので、兄弟扱いせず 'ordinary' のままにする。
  it('does not classify a rewind from another root as a sibling', () => {
    const records = [
      record('first-root', null),
      assistant('first-leaf', 'first-root'),
      record('second-root', null),
      system('unrelated-rewind', 'second-root', 'rewind'),
      assistant('second-leaf', 'unrelated-rewind'),
    ];

    expect(branchWithLeaf(records, 'first-leaf')).toMatchObject({
      classification: 'ordinary',
      containsRewindUuids: [],
      siblingRewindUuids: [],
    });
  });

  // 【補足】壊れたデータの診断:
  // - 'missing-parent': 親 uuid が存在しない（orphan）
  // - 'parent-cycle': 親を辿ると循環する（cycle-a ⇄ cycle-b）。循環内のノードは葉にならない
  // - 'conflicting-parent': 同じ uuid のレコードが異なる親を持つ（duplicate）
  // 併せて、欠落親を持つ枝は buildOrderedUuidChain でも同じ gap として報告されることを確認する。
  it('detects missing parents, cycles, and conflicting duplicate parents', () => {
    const records = [
      record('orphan', 'missing'),
      record('cycle-a', 'cycle-b'),
      record('cycle-b', 'cycle-a'),
      record('duplicate', null),
      record('other-root', null),
      record('duplicate', 'other-root'),
    ];

    const analysis = inspectConversationBranches(records);

    expect(analysis.branches.map((branch) => branch.leafUuid)).toEqual([
      'orphan',
      'duplicate',
      'other-root',
    ]);
    expect(analysis.diagnostics).toEqual([
      {
        kind: 'missing-parent',
        childUuid: 'orphan',
        missingParentUuid: 'missing',
      },
      {
        kind: 'conflicting-parent',
        uuid: 'duplicate',
        parentUuids: [null, 'other-root'],
      },
      { kind: 'parent-cycle', uuids: ['cycle-a', 'cycle-b'] },
    ]);
    expect(chainTo(records, 'orphan')).toEqual({
      uuids: ['orphan'],
      gaps: [{ childUuid: 'orphan', missingParentUuid: 'missing' }],
    });
  });

  // 【補足】同じ uuid で user と assistant のレコードが重複した場合、最初のレコードを採用し、
  // 役割を混ぜて二重に数えたり要約したりしないことを確認する。
  it('does not mix roles when duplicate UUID records have different types', () => {
    const records = [
      user('duplicate', null, 'user text'),
      assistant('duplicate', null, 'assistant text'),
    ];

    const [branch] = inspectConversationBranches(records).branches;
    expect(branch).toMatchObject({
      lastUserText: 'user text',
      recordCounts: { user: 1, assistant: 0, toolResult: 0, system: 0 },
    });
    expect(branch?.lastAssistantText).toBeUndefined();
  });

  // 【補足】要約テキストの選別ルール:
  // - 通知・cron・ターン途中メッセージ・外部入力（externalInputKind）の user レコードは、ユーザー発言として扱わない
  //   （ただしレコード数 user: 5 には含まれる）
  // - アシスタントの思考（thought: true）は要約に含めない
  // - 関数呼び出し（fnCall）の引数は要約に含めない（秘匿情報が混ざりうるため）
  // - 発言の前後空白・改行は正規化し、200 文字を超えると '...' で切り詰める
  it('filters synthetic prompts and thoughts and truncates summary text', () => {
    const longText = 'x'.repeat(220);
    const records = [
      user('real-user', null, '  real\n request  '),
      record('notification', 'real-user', {
        subtype: 'notification',
        message: { role: 'user', parts: [{ text: 'synthetic prompt' }] },
      }),
      record('cron', 'notification', {
        subtype: 'cron',
        message: { role: 'user', parts: [{ text: 'cron prompt' }] },
      }),
      record('mid-turn', 'cron', {
        subtype: 'mid_turn_user_message',
        message: { role: 'user', parts: [{ text: 'mid-turn prompt' }] },
      }),
      record('external-notification', 'mid-turn', {
        externalInputKind: 'notification',
        message: userText('background agent notification'),
      }),
      record('visible-assistant', 'external-notification', {
        type: 'assistant',
        message: content(
          'model',
          { text: 'hidden', thought: true },
          { text: longText },
        ),
      }),
      record('tool-call', 'visible-assistant', {
        type: 'assistant',
        message: content(
          'model',
          fnCall('dangerous-looking-tool', {
            secret: 'must not enter the summary',
          }),
        ),
      }),
    ];

    const [branch] = inspectConversationBranches(records).branches;
    expect(branch).toMatchObject({
      firstUserTextAfterBranchPoint: 'real request',
      lastUserText: 'real request',
      recordCounts: { user: 5, assistant: 2, toolResult: 0, system: 0 },
    });
    expect(branch?.lastAssistantText).toBe(`${'x'.repeat(200)}...`);
  });

  // 【補足】枝の並び順は timestamp ではなくファイル上の物理的な順序で決まる（時計ずれに影響されない）。
  // 次のテストでは、畳み込み後の葉の位置（後から書かれた中立レコードの位置）で順序が決まることも確認する。
  it('uses physical leaf order even when timestamps are out of order', () => {
    const records = [
      record('root', null),
      assistant('first-leaf', 'root', 'first'),
      assistant('second-leaf', 'root', 'second'),
    ];
    records[1]!.timestamp = '2099-01-01T00:00:00.000Z';
    records[2]!.timestamp = '2000-01-01T00:00:00.000Z';

    expect(leafUuids(records)).toEqual(['first-leaf', 'second-leaf']);
  });

  it('uses collapsed physical leaf order instead of ancestor order', () => {
    const records = [
      record('first-root', null),
      record('second-root', null),
      system('second-title', 'second-root', 'custom_title'),
      system('first-title', 'first-root', 'custom_title'),
    ];

    expect(leafUuids(records)).toEqual(['second-root', 'first-root']);
  });

  // 【補足】実際に起きた障害（incident）のレコード構造を匿名化して再現したもの。
  // 単純に「子を持たないレコード」を数えると末端は 3 つ（old-title-tail / new-answer / artifact-side-tail）だが、
  // 中立レコードを畳み込むと意味のある枝は old-answer と new-answer の 2 本になることを確認する。
  it('normalizes the sanitized incident topology from three raw terminals to two branches', () => {
    const records = [
      record('shared', null),
      record('old-user', 'shared'),
      assistant('old-answer', 'old-user'),
      system('old-title-tail', 'old-answer', 'custom_title'),
      system('rewind', 'shared', 'rewind'),
      record('new-user', 'rewind'),
      assistant('new-answer', 'new-user'),
      system('artifact-side-tail', 'shared', 'session_artifact_event'),
    ];

    const rawTerminals = records.filter(
      (candidate) =>
        !records.some((record) => record.parentUuid === candidate.uuid),
    );

    expect(rawTerminals.map((record) => record.uuid)).toEqual([
      'old-title-tail',
      'new-answer',
      'artifact-side-tail',
    ]);
    expect(leafUuids(records)).toEqual(['old-answer', 'new-answer']);
  });

  // 【補足】この関数が返した葉 uuid を、既存の復元処理 buildOrderedUuidChain の leafUuid に渡すと
  // gap なしで正しく枝が復元できる（2 つの API の互換性）ことを確認する。
  it('returns leaves accepted by the existing explicit reconstruction path', () => {
    const records = [
      record('root', null),
      record('left', 'root'),
      assistant('left-leaf', 'left'),
      record('right', 'root'),
      assistant('right-leaf', 'right'),
    ];

    const chains = leafUuids(records).map((leafUuid) =>
      chainTo(records, leafUuid),
    );

    expect(chains).toEqual([
      { uuids: ['root', 'left', 'left-leaf'], gaps: [] },
      { uuids: ['root', 'right', 'right-leaf'], gaps: [] },
    ]);
  });
});
