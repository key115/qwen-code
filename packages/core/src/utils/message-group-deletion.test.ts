/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { computeInitialTurnFromHistory } from '../services/session-turn-state.js';
import type { Content } from '@google/genai';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { SessionFileHistoryAccumulator } from '../services/session-file-history-state.js';
import { CompressionStatus } from '../core/turn.js';
import { detectTurnInterruption } from '../core/turn-interruption.js';
import { buildApiHistoryFromConversation } from '../services/session-api-history.js';
import {
  prepareTranscriptRecords,
  selectActiveGeneratedUiStateRecordUuids,
  selectActiveSideArtifactRecordUuids,
} from './transcript-records.js';
import {
  deleteTranscriptMessageGroups,
  getTranscriptMessageGroups,
  messageGroupsSnapshot,
  parseMessageGroupTranscript,
} from './message-group-deletion.js';

// 【補足】このファイルの役割: message-group-deletion.ts のテスト。
// 会話記録（トランスクリプト。ChatRecord の列）を「メッセージグループ」（ユーザーの 1 入力と、
// それに続くモデル応答・ツール呼び出し/結果・付随する system 記録のまとまり）に分け、指定グループを削除する処理を検証する。
// 呼び出し元は services/chatRecordingService.ts の getMessageGroups() / deleteMessageGroups()（UI からの
// 「この会話ターンを消す」操作）。
// 記録は uuid / parentUuid でつながる木構造（巻き戻しや分岐がある）なので、単純に行を消すと
// 履歴が壊れる。そこで多くのテストは「削除後の記録から復元したモデル入力（API 履歴）」まで確認している:
//   - buildApiHistoryFromConversation: 記録から LLM に送る履歴（Content[]）を再構築する（セッション再開時に使用）
//   - prepareTranscriptRecords: 有効な分岐（active branch）だけを取り出す
// 重要な観点:
//   1. 親子リンクの付け替え（削除された記録をまたいで残る祖先につなぎ直す）
//   2. 会話圧縮（chat_compression）チェックポイント内に保存された履歴コピーの整合
//   3. 判定が曖昧な古い形式（promptId が無い等）の記録は、誤削除を避けるため例外で拒否する
//   4. ファイル履歴スナップショット（ファイル編集の巻き戻し用）、メモリカタログ等のスナップショットの扱い
// 【補足】各テストの第 3 引数 anchor は、削除後の末尾に追加される system 記録。最後のターンを消しても
// 「どの分岐が有効か」が曖昧にならないよう、有効分岐の末端を明示する役割を持つ。

// 【補足】テスト用の ChatRecord を作るヘルパー。type が 'system' 以外なら、uuid を本文にした
// message（assistant なら role: 'model'、それ以外は 'user'）を付ける。extra で任意項目を上書きできる。
// 条件付きスプレッド `...(cond ? {...} : {})` は「条件を満たすときだけプロパティを足す」TypeScript/JS の定番の書き方。
function record(
  uuid: string,
  parentUuid: string | null,
  type: ChatRecord['type'] = 'system',
  extra: Partial<ChatRecord> = {},
): ChatRecord {
  return {
    uuid,
    parentUuid,
    type,
    sessionId: 'session',
    timestamp: '2026-10-15T00:00:00Z',
    cwd: '/project',
    version: '1',
    ...(type !== 'system'
      ? {
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: [{ text: uuid }],
          },
        }
      : {}),
    ...extra,
  };
}

// 【補足】ユーザー入力の記録。promptId は API 呼び出し用 ID（api-xxx）、daemonPromptId はデーモン側
// （Web UI 等のクライアントとの通信）で使うプロンプト ID（daemon-xxx）。削除結果では両方が別々に返る。
function user(id: string, parent: string | null): ChatRecord {
  return record(id, parent, 'user', {
    promptId: `api-${id}`,
    daemonPromptId: `daemon-${id}`,
  });
}

const anchor = record('anchor', null);

/** The system record `recordMemoryCatalogSnapshot` writes. （`recordMemoryCatalogSnapshot` が書き込む system 記録） */
// 【補足】メモリカタログ（利用可能なメモリファイル一覧）のスナップショット。message を持ち、
// partMetadata の印によりセッション復元時にモデル履歴へ再挿入される。
function snapshot(id: string, parent: string | null, text: string): ChatRecord {
  return record(id, parent, 'system', {
    subtype: 'memory_catalog_snapshot',
    message: {
      role: 'user',
      parts: [
        { text, partMetadata: { 'qwen-code:memory-catalog-snapshot': true } },
      ],
    },
  });
}

describe('message group deletion', () => {
  // 【補足】基本ケース: u1→a1→u2→a2→u3→a3 から、連続していない u1 と u3 のターンを削除する。
  // 残った u2 は親（a1）が消えたので parentUuid が null に、anchor は a2 の後ろにつながる。
  // 削除されたプロンプト ID（daemon 側・API 側）が結果として返り、復元される API 履歴が u2, a2 だけになることを確認。
  it('deletes nonconsecutive complete turns and repairs only removed edges', () => {
    const records = [
      user('u1', null),
      record('a1', 'u1', 'assistant'),
      user('u2', 'a1'),
      record('a2', 'u2', 'assistant'),
      user('u3', 'a2'),
      record('a3', 'u3', 'assistant'),
    ];
    const { records: kept, result } = deleteTranscriptMessageGroups(
      records,
      ['u1', 'u3'],
      anchor,
    );
    expect(kept.map((item) => [item.uuid, item.parentUuid])).toEqual([
      ['u2', null],
      ['a2', 'u2'],
      ['anchor', 'a2'],
    ]);
    expect(result).toEqual({
      deletedGroupIds: ['u1', 'u3'],
      deletedPromptIds: ['daemon-u1', 'daemon-u3'],
      removedApiPromptIds: ['api-u1', 'api-u3'],
    });
    expect(
      buildApiHistoryFromConversation({ messages: kept }).map(
        (content) => content.parts?.[0]?.text,
      ),
    ).toEqual(['u2', 'a2']);
  });

  // 【補足】巻き戻し（rewind）で old のターンは放棄され、new のターンが有効分岐になっている状態。
  // new を削除しても、放棄済みの old の履歴が「生き返って」有効分岐になってはいけない。
  // 有効分岐は rewind → anchor のみ（＝空の会話）となり、API 履歴も空になること。
  it('retains the active empty branch instead of reviving abandoned history', () => {
    const records = [
      user('old', null),
      record('old-reply', 'old', 'assistant'),
      record('rewind', null, 'system', {
        subtype: 'rewind',
        systemPayload: { truncatedCount: 2 },
      }),
      user('new', 'rewind'),
      record('new-reply', 'new', 'assistant'),
    ];
    const { records: kept } = deleteTranscriptMessageGroups(
      records,
      ['new'],
      anchor,
    );
    expect(kept.find((item) => item.uuid === 'old-reply')?.parentUuid).toBe(
      'old',
    );
    const active = prepareTranscriptRecords(kept).records;
    expect(active.map((item) => item.uuid)).toEqual(['rewind', 'anchor']);
    expect(
      buildApiHistoryFromConversation({ messages: active as ChatRecord[] }),
    ).toEqual([]);
  });

  // 【補足】唯一のターンを削除しても anchor だけが残り、セッションとして読み込める（グループ 0 件）こと。
  it('keeps an empty session loadable after deleting its only turn', () => {
    const { records: kept } = deleteTranscriptMessageGroups(
      [user('only', null), record('reply', 'only', 'assistant')],
      ['only'],
      anchor,
    );
    expect(kept).toEqual([anchor]);
    expect(getTranscriptMessageGroups(kept)).toEqual([]);
  });

  // 【補足】u1 を削除すると、a1 にぶら下がっていた生成 UI の状態保存（card-save）や成果物イベント
  // （session_artifact_event）が有効分岐から辿れなくなる。その場合、実装は新しいルート記録を作って付け替える。
  // 確認すること:
  //   - 新しいルートの cwd / gitBranch は anchor（サブディレクトリ）ではなく元の記録のもの（ワークスペースの帰属を保つ）
  //   - 有効分岐が [新ルート, u2, a2, anchor] になる
  //   - 生成 UI の状態と、有効だった成果物（放棄分岐の abandoned-artifact 以外）が引き続き有効と判定される
  it('preserves workspace ownership and active artifacts when saved state needs a new root', () => {
    const artifact = (id: string, parent: string | null) =>
      record(id, parent, 'system', {
        subtype: 'session_artifact_event',
        gitBranch: 'original-branch',
      });
    const records = [
      artifact('abandoned-artifact', null),
      user('abandoned', null),
      record('abandoned-reply', 'abandoned', 'assistant'),
      artifact('before-turn', null),
      user('u1', null),
      record('a1', 'u1', 'assistant'),
      artifact('after-turn', 'a1'),
      artifact('artifact-child', 'after-turn'),
      record('card-save', 'a1', 'system', { subtype: 'generated_ui_state' }),
      user('u2', 'a1'),
      record('a2', 'u2', 'assistant'),
    ];
    const { records: kept } = deleteTranscriptMessageGroups(records, ['u1'], {
      ...anchor,
      cwd: '/project/subdirectory',
      gitBranch: 'nested-branch',
    });
    const root = kept[0]!;
    const active = prepareTranscriptRecords(kept).records.map(
      ({ uuid }) => uuid,
    );
    expect(root).toMatchObject({
      cwd: '/project',
      gitBranch: 'original-branch',
    });
    expect(active).toEqual([root.uuid, 'u2', 'a2', anchor.uuid]);
    expect(selectActiveGeneratedUiStateRecordUuids(kept, active)).toEqual([
      'card-save',
    ]);
    expect(selectActiveSideArtifactRecordUuids(kept, active)).toEqual([
      'before-turn',
      'after-turn',
      'artifact-child',
    ]);
  });

  // 【補足】会話圧縮（chat_compression）記録は compressedHistory（圧縮後の履歴の全コピー）と、
  // 各要素がどのプロンプト由来かを示す promptIds、ディレクトリ情報メッセージの位置 directoryContextIndices を持つ。
  // u2 のターン（インデックス 3, 4）を削除すると、後ろの lastContext の位置は 7 → 5 にずれる。
  // その位置の付け替えが正しく行われ、復元した API 履歴が期待どおりで、ターン中断（interruption）と
  // 誤判定されないことを確認する。
  it('remaps directory context identities across a deleted checkpoint turn', () => {
    const u1 = user('u1', null);
    const a1 = record('a1', 'u1', 'assistant');
    const u2 = user('u2', 'a1');
    const a2 = record('a2', 'u2', 'assistant');
    const u3 = user('u3', 'a2');
    const a3 = record('a3', 'u3', 'assistant');
    const firstContext: Content = {
      role: 'user',
      parts: [{ text: 'Directory changed.' }],
    };
    const lastContext: Content = {
      role: 'user',
      parts: [{ text: 'Directory structure.' }],
    };
    const compression = record('compressed', 'a3', 'system', {
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          compressionStatus: CompressionStatus.COMPRESSED,
          originalTokenCount: 100,
          newTokenCount: 50,
        },
        compressedHistory: [
          u1.message!,
          a1.message!,
          firstContext,
          u2.message!,
          a2.message!,
          u3.message!,
          a3.message!,
          lastContext,
        ],
        promptIds: ['api-u1', null, null, 'api-u2', null, 'api-u3', null, null],
        directoryContextIndices: [2, 7],
      },
    });
    const { records: kept } = deleteTranscriptMessageGroups(
      [u1, a1, u2, a2, u3, a3, compression],
      ['u2'],
      anchor,
    );
    expect(
      kept.find((entry) => entry.uuid === 'compressed')?.systemPayload,
    ).toMatchObject({ directoryContextIndices: [2, 5] });
    const restored = buildApiHistoryFromConversation({ messages: kept });
    expect(JSON.stringify(restored)).toBe(
      JSON.stringify([
        u1.message,
        a1.message,
        firstContext,
        u3.message,
        a3.message,
        lastContext,
      ]),
    );
    expect(detectTurnInterruption(restored).kind).toBe('none');
  });

  // 【補足】圧縮記録の compressedHistory は [要約, 了承応答, 生の履歴コピー...] の形。
  // u1 を削除すると生のコピー（u1, a1）は取り除くが、要約文（u1 の内容を含みうる）は再生成できないので変更しない。
  // 圧縮後に追加された u3 も同時に削除し、復元される API 履歴が [要約, 了承, u2, a2] になることを確認する。
  it('preserves the summary and prunes raw copies and tools from every compression checkpoint', () => {
    const summary: Content = {
      role: 'user',
      parts: [{ text: 'unchanged summary remembers u1' }],
    };
    const ack: Content = { role: 'model', parts: [{ text: 'Acknowledged' }] };
    const u1 = user('u1', null);
    const a1 = record('a1', 'u1', 'assistant');
    const u2 = user('u2', 'a1');
    const a2 = record('a2', 'u2', 'assistant');
    const compression = record('compressed', 'a2', 'system', {
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          originalTokenCount: 100,
          newTokenCount: 20,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory: [
          summary,
          ack,
          u1.message!,
          a1.message!,
          u2.message!,
          a2.message!,
        ],
        promptIds: [null, null, 'api-u1', null, 'api-u2', null],
      },
    });
    const records = [
      u1,
      a1,
      u2,
      a2,
      compression,
      user('u3', 'compressed'),
      record('a3', 'u3', 'assistant'),
    ];
    const { records: kept } = deleteTranscriptMessageGroups(
      records,
      ['u1', 'u3'],
      anchor,
    );
    const payload = kept.find(
      (item) => item.uuid === 'compressed',
    )!.systemPayload;
    expect(payload).toEqual({
      ...compression.systemPayload,
      compressedHistory: [summary, ack, u2.message, a2.message],
      promptIds: [null, null, 'api-u2', null],
    });
    expect(
      buildApiHistoryFromConversation({ messages: kept }).map(
        (content) => content.parts?.[0]?.text,
      ),
    ).toEqual(['unchanged summary remembers u1', 'Acknowledged', 'u2', 'a2']);
  });

  // 【補足】圧縮で既に要約に置き換えられた（モデル入力には生で残っていない）ターンを削除するケース。
  // 元の記録は消えるが、モデルに送る履歴は削除前と完全に同じで、圧縮記録の中身も同一オブジェクトのまま（toBe）であること。
  it('deletes compressed-away original history without changing model input', () => {
    const compression = record('compression', 'a1', 'system', {
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          originalTokenCount: 20,
          newTokenCount: 5,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory: [
          { role: 'user', parts: [{ text: 'summary remembers u1' }] },
        ],
        summaryPrefixLength: 1,
      },
    });
    const records = [
      user('u1', null),
      record('a1', 'u1', 'assistant'),
      compression,
    ];
    const before = buildApiHistoryFromConversation({ messages: records });
    const { records: kept } = deleteTranscriptMessageGroups(
      records,
      ['u1'],
      anchor,
    );
    expect(buildApiHistoryFromConversation({ messages: kept })).toEqual(before);
    expect(kept[0]?.systemPayload).toBe(compression.systemPayload);
  });

  // 【補足】スラッシュコマンド（/model など）の入力とその結果表示（slash_command 記録）は同じグループになる。
  // ただしコマンドの「効果」を表す記録（ここでは session_model = モデル切り替え）はグループに含めず、
  // 表示を削除しても設定変更自体は残る（削除で勝手にモデルが戻るとユーザーが混乱するため）。
  it('groups slash command results and preserves their settings and compression effects', () => {
    const records = [
      user('command', null),
      record('model', 'command', 'system', {
        subtype: 'session_model',
        systemPayload: { modelId: 'new-model', authType: 'openai' },
      }),
      record('result', 'model', 'system', {
        subtype: 'slash_command',
        systemPayload: {
          phase: 'result',
          rawCommand: 'command',
          outputHistoryItems: [{ type: 'assistant', text: 'done' }],
        },
      }),
      user('next', 'result'),
    ];
    expect(getTranscriptMessageGroups(records)[0]?.recordIds).toEqual([
      'command',
      'result',
    ]);
    const { records: kept } = deleteTranscriptMessageGroups(
      records,
      ['command'],
      anchor,
    );
    expect(kept.map((item) => item.uuid)).toEqual(['model', 'next', 'anchor']);
    expect(kept[0]?.systemPayload).toEqual({
      modelId: 'new-model',
      authType: 'openai',
    });
  });

  // 【補足】turn_attempt はターン受付時に書かれるメタデータ記録。ユーザー入力より前にあっても、
  // promptId が一致するユーザー入力のグループに含められること（グループの代表 ID はユーザー入力の uuid）。
  it('joins turn admission metadata to its persisted user group', () => {
    const records = [
      record('attempt', null, 'system', {
        subtype: 'turn_attempt',
        promptId: 'api-user',
        daemonPromptId: 'daemon-user',
      }),
      user('user', 'attempt'),
      record('reply', 'user', 'assistant'),
    ];
    expect(getTranscriptMessageGroups(records)).toEqual([
      {
        id: 'user',
        promptId: 'daemon-user',
        promptIds: ['daemon-user'],
        recordIds: ['attempt', 'user', 'reply'],
      },
    ]);
  });

  // 【補足】同じ API promptId で再試行・続行した場合（daemonPromptId は別）、新しいグループにせず元のグループに含める。
  // グループ削除時には再試行分の daemonPromptId もまとめて削除結果に返す。
  it('keeps retries and continuations in their original group', () => {
    const records = [
      user('user', null),
      record('reply', 'user', 'assistant'),
      record('retry', 'reply', 'system', {
        subtype: 'turn_attempt',
        promptId: 'api-user',
        daemonPromptId: 'daemon-retry',
      }),
      record('continued-reply', 'retry', 'assistant'),
    ];
    expect(getTranscriptMessageGroups(records)).toEqual([
      {
        id: 'user',
        promptId: 'daemon-user',
        promptIds: ['daemon-user', 'daemon-retry'],
        recordIds: ['user', 'reply', 'retry', 'continued-reply'],
      },
    ]);
    const { records: kept, result } = deleteTranscriptMessageGroups(
      records,
      ['user'],
      anchor,
    );
    expect(kept).toEqual([anchor]);
    expect(result.deletedPromptIds).toEqual(['daemon-user', 'daemon-retry']);
  });

  // 【補足】ターンの途中に割り込んだ通知（notification。例: バックグラウンドタスク完了の知らせ）は
  // ユーザーのターンには属さないので残す。一方、そのターンのツール呼び出し・結果・応答はすべて削除する。
  // deliveredTurn: true の通知とそれに対する応答（background-reply）は独立したターンとして残る。
  // 削除後の有効分岐に欠落（gaps）が無いことも確認する。
  it('keeps injected notices but deletes all replies and tools of the interrupted ordinary group', () => {
    const records = [
      user('user', null),
      record('tool-call', 'user', 'assistant'),
      record('cold-notice', 'tool-call', 'user', { subtype: 'notification' }),
      record('tool-result', 'cold-notice', 'tool_result'),
      record('reply', 'tool-result', 'assistant'),
      record('delivered-notice', 'reply', 'user', {
        subtype: 'notification',
        deliveredTurn: true,
      }),
      record('background-reply', 'delivered-notice', 'assistant'),
    ];
    expect(getTranscriptMessageGroups(records)[0]?.recordIds).toEqual([
      'user',
      'tool-call',
      'tool-result',
      'reply',
    ]);
    const { records: kept } = deleteTranscriptMessageGroups(
      records,
      ['user'],
      anchor,
    );
    expect(kept.map((item) => item.uuid)).toEqual([
      'cold-notice',
      'delivered-notice',
      'background-reply',
      'anchor',
    ]);
    expect(prepareTranscriptRecords(kept).gaps).toEqual([]);
  });

  // 【補足】圧縮履歴の中に promptId が null のユーザー入力（注入された入力）があり、それがどのターンに
  // 属するか判断できない場合は、誤って他人のターンを消さないよう例外で拒否する。
  it('rejects compressed input with ambiguous injected-turn ownership', () => {
    const prompt = user('user', null);
    const compression = record('compression', 'user', 'system', {
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          originalTokenCount: 20,
          newTokenCount: 10,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory: [
          prompt.message!,
          { role: 'user', parts: [{ text: 'injected input' }] },
          { role: 'model', parts: [{ text: 'ambiguous reply' }] },
        ],
        promptIds: ['api-user', null, null],
      },
    });
    expect(() =>
      deleteTranscriptMessageGroups([prompt, compression], ['user'], anchor),
    ).toThrow('injected input ownership');
  });

  // 【補足】ファイル履歴スナップショット（file_history_snapshot。ファイル編集前のバックアップで、巻き戻しや差分表示に使う）の扱い。
  // ターン a, b, c がそれぞれファイル a.txt の v1, v2, v3 のバックアップを持つ。
  //   1. b を削除 → 巻き戻し先としての b（api-b）は消えるが、a の「変更後」の差分の終点は
  //      本来の次の版 v2 のまま保たれる（diffAfterBackups）
  //   2. さらに c を削除しても、a の差分の終点は v2 のまま変わらない
  // SessionFileHistoryAccumulator は記録列からファイル履歴の状態を再構築するクラス（セッション復元時に使う）。
  it('persists original diff endpoints without retaining deleted rewind identities', () => {
    const snapshot = (promptId: string, version: number) => ({
      promptId,
      timestamp: '2026-10-15T00:00:00Z',
      trackedFileBackups: {
        'a.txt': {
          backupFileName: `a@v${version}`,
          version,
          backupTime: '2026-10-15T00:00:00Z',
        },
      },
    });
    const history = ['a', 'b', 'c'].flatMap((id, index) => [
      user(id, [null, 'fa', 'fb'][index]!),
      record(`f${id}`, id, 'system', {
        subtype: 'file_history_snapshot',
        systemPayload: { snapshots: [snapshot(`api-${id}`, index + 1)] },
      }),
    ]);
    const deleted = deleteTranscriptMessageGroups(
      history,
      ['b'],
      anchor,
    ).records;
    const restored = new SessionFileHistoryAccumulator();
    for (const entry of deleted) restored.add(entry);
    expect(restored.finish()?.map((entry) => entry.promptId)).toEqual([
      'api-a',
      'api-c',
    ]);
    expect(restored.finish()?.[0]?.diffAfterBackups?.['a.txt']?.version).toBe(
      2,
    );
    const again = deleteTranscriptMessageGroups(deleted, ['c'], {
      ...anchor,
      uuid: 'anchor2',
    }).records;
    const restoredAgain = new SessionFileHistoryAccumulator();
    for (const entry of again) restoredAgain.add(entry);
    expect(restoredAgain.finish()?.map((entry) => entry.promptId)).toEqual([
      'api-a',
    ]);
    expect(
      restoredAgain.finish()?.[0]?.diffAfterBackups?.['a.txt']?.version,
    ).toBe(2);
  });

  // 【補足】ストリーミング応答は同じ uuid の記録が複数行（思考 thought 部分と回答部分など）に分かれて保存されることがある。
  //   - 同じ uuid の断片は同じグループとして扱い、別グループ削除時は両方とも残す
  //   - そのグループを削除するときは全断片を消す
  //   - 断片同士で parentUuid が食い違う場合は、記録が不完全（incomplete）として解析時に拒否する
  // parseMessageGroupTranscript は JSONL テキスト（1 行 1 JSON、末尾改行あり）を解析・検証する関数。
  it('accepts complete fragments and deletes every selected physical fragment', () => {
    const question = user('u', null);
    const first = record('a', 'u', 'assistant', {
      message: { role: 'model', parts: [{ text: 'thought', thought: true }] },
    });
    const second = record('a', 'u', 'assistant', {
      message: { role: 'model', parts: [{ text: 'answer' }] },
    });
    const next = user('next', 'a');
    const records = parseMessageGroupTranscript(
      [question, first, second, next]
        .map((item) => JSON.stringify(item))
        .join('\n') + '\n',
    );
    expect(
      getTranscriptMessageGroups(records).map((group) => group.id),
    ).toEqual(['u', 'next']);
    const kept = deleteTranscriptMessageGroups(
      records,
      ['next'],
      anchor,
    ).records;
    expect(kept.filter((item) => item.uuid === 'a')).toEqual([first, second]);
    const deleted = deleteTranscriptMessageGroups(
      records,
      ['u'],
      anchor,
    ).records;
    expect(deleted.map((item) => [item.uuid, item.parentUuid])).toEqual([
      ['next', null],
      ['anchor', 'next'],
    ]);
    expect(() =>
      parseMessageGroupTranscript(
        [question, first, { ...second, parentUuid: null }]
          .map((item) => JSON.stringify(item))
          .join('\n') + '\n',
      ),
    ).toThrow('incomplete');
  });

  // 【補足】異常系: 存在しないグループ ID、末尾改行が無い（書き込み途中の可能性がある）JSONL、
  // 存在しない親を指す記録、自分自身を親にする循環を拒否すること。
  // また snapshot（記録内容のハッシュ）が内容の違いで変わることも確認する。
  it('rejects unknown groups and incomplete or cyclic history', () => {
    expect(() =>
      deleteTranscriptMessageGroups([user('u1', null)], ['missing'], anchor),
    ).toThrow('existing message groups');
    expect(() =>
      parseMessageGroupTranscript(JSON.stringify(user('u1', null))),
    ).toThrow('incomplete');
    expect(() =>
      parseMessageGroupTranscript(`${JSON.stringify(user('u1', 'missing'))}\n`),
    ).toThrow('incomplete');
    expect(() =>
      parseMessageGroupTranscript(`${JSON.stringify(user('u1', 'u1'))}\n`),
    ).toThrow('incomplete');
    expect(messageGroupsSnapshot([user('a', null)])).not.toBe(
      messageGroupsSnapshot([user('b', null)]),
    );
  });

  // 【補足】snapshot は「一覧を取得してから削除要求するまでに記録が変わっていないか」の確認（楽観的排他制御）に使う。
  // バックグラウンドで自動追記される記録（UI テレメトリ、自動生成タイトル）で値が変わると、ユーザーが何もしていないのに
  // 削除が conflict で失敗してしまうため、これらは snapshot 計算から除外する。
  // 一方、手動のタイトル変更・新しいユーザー入力・圧縮・巻き戻しは会話構造に関わるので snapshot を変えること。
  it('ignores background metrics and automatic titles in snapshots while retaining conversation and control changes', () => {
    const first = user('first', null);
    const telemetry = record('metrics', 'first', 'system', {
      subtype: 'ui_telemetry',
    });
    const before = messageGroupsSnapshot([first]);
    expect(messageGroupsSnapshot([first, telemetry])).toBe(before);
    const title = record('title', 'metrics', 'system', {
      subtype: 'custom_title',
      systemPayload: { customTitle: 'Background title', titleSource: 'auto' },
    });
    expect(messageGroupsSnapshot([first, telemetry, title])).toBe(before);
    expect(
      messageGroupsSnapshot([
        first,
        {
          ...title,
          systemPayload: { customTitle: 'Renamed', titleSource: 'manual' },
        },
      ]),
    ).not.toBe(before);
    expect(
      messageGroupsSnapshot([first, telemetry, user('next', 'metrics')]),
    ).not.toBe(before);
    expect(
      messageGroupsSnapshot([
        first,
        record('compression', 'first', 'system', {
          subtype: 'chat_compression',
        }),
      ]),
    ).not.toBe(before);
    expect(
      messageGroupsSnapshot([
        first,
        record('rewind', null, 'system', { subtype: 'rewind' }),
      ]),
    ).not.toBe(before);
  });

  // 【補足】以下の一連のテストは、圧縮記録に「どの要素がどのターン由来か」の確かな情報が無いときに
  // 削除を拒否することを確認する（推測で削除すると、モデルに送る履歴から無関係な内容を消してしまう恐れがある）。
  // このテスト: promptIds が無い（JSON 履歴から復元された古い形式の）圧縮記録。summaryPrefixLength
  // （先頭の要約部分の長さ）があっても無くても、生の入力の帰属が判断できないので拒否する。
  it('rejects identity-less raw checkpoints after JSON history restoration', () => {
    const original = user('original', null);
    const compression = record('compression', 'original', 'system', {
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          originalTokenCount: 20,
          newTokenCount: 5,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory: [original.message!],
        summaryPrefixLength: 0,
      },
    });
    expect(() =>
      deleteTranscriptMessageGroups(
        [original, compression],
        ['original'],
        anchor,
      ),
    ).toThrow('no reliable raw input identities');
    delete (compression.systemPayload as { summaryPrefixLength?: number })
      .summaryPrefixLength;
    expect(() =>
      deleteTranscriptMessageGroups(
        [original, compression],
        ['original'],
        anchor,
      ),
    ).toThrow('no reliable raw input identities');
  });

  // 【補足】promptIds が一部だけ埋まっている（old 由来の要素が null）場合、old の削除は帰属不明として拒否するが、
  // 帰属が確かな fresh の削除は許可する。
  it('rejects partial identities that hide a restored raw prefix', () => {
    const old = user('old', null);
    const fresh = user('fresh', 'old');
    const compression = record('compression', 'fresh', 'system', {
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          originalTokenCount: 20,
          newTokenCount: 5,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory: [old.message!, fresh.message!],
        promptIds: [null, fresh.promptId!],
      },
    });
    expect(() =>
      deleteTranscriptMessageGroups([old, fresh, compression], ['old'], anchor),
    ).toThrow('ownership');
    expect(() =>
      deleteTranscriptMessageGroups(
        [old, fresh, compression],
        ['fresh'],
        anchor,
      ),
    ).not.toThrow();
  });

  // 【補足】削除対象ターンのツール呼び出し（call-id）が、要約部分（summaryPrefixLength の範囲）にコピーされている場合。
  // 要約部分は書き換えない方針なので、ツール呼び出しだけが残り対応する結果が消える不整合な履歴になる。そのため拒否する。
  it('rejects selected raw tools copied into the generated summary prefix', () => {
    const original = user('original', null);
    const call = record('call', 'original', 'assistant', {
      message: {
        role: 'model',
        parts: [
          { functionCall: { id: 'call-id', name: 'read_file', args: {} } },
        ],
      },
    });
    const compression = record('compression', 'call', 'system', {
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          originalTokenCount: 20,
          newTokenCount: 5,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory: [
          { role: 'user', parts: [{ text: 'summary' }] },
          call.message!,
        ],
        summaryPrefixLength: 2,
      },
    });
    expect(() =>
      deleteTranscriptMessageGroups(
        [original, call, compression],
        ['original'],
        anchor,
      ),
    ).toThrow('tool call retained');
  });

  // 【補足】表示だけのスラッシュコマンド（モデル入力に入らない）は、帰属情報の無い圧縮記録より前にあっても
  // モデル履歴に影響しないので削除してよい。
  it('allows deleting display-only commands before identity-less checkpoints', () => {
    const command = user('command', null);
    const result = record('result', 'command', 'system', {
      subtype: 'slash_command',
      systemPayload: {
        phase: 'result',
        rawCommand: 'command',
        outputHistoryItems: [],
      },
    });
    const compression = record('compression', 'result', 'system', {
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          originalTokenCount: 20,
          newTokenCount: 5,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory: [{ role: 'user', parts: [{ text: 'summary' }] }],
      },
    });
    expect(() =>
      deleteTranscriptMessageGroups(
        [command, result, compression],
        ['command'],
        anchor,
      ),
    ).not.toThrow();
  });

  // 【補足】promptId を持たない古い形式（legacy）のユーザー入力で、後ろに圧縮記録があるものは削除を拒否する。
  // 1 つ目は圧縮記録が放棄された分岐にある場合、2 つ目は有効分岐にある場合。どちらも帰属が判断できない。
  it('rejects unidentified removed ancestors of abandoned compression checkpoints', () => {
    const legacy = record('legacy', null, 'user');
    const compression = record('compression', 'legacy', 'system', {
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          originalTokenCount: 20,
          newTokenCount: 5,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory: [legacy.message!],
      },
    });
    const tail = user('tail', 'legacy');
    expect(() =>
      deleteTranscriptMessageGroups(
        [legacy, compression, tail],
        ['legacy'],
        anchor,
      ),
    ).toThrow('legacy turn');
  });

  it('rejects a legacy turn whose compression ownership is unknown', () => {
    const legacy = record('legacy', null, 'user');
    const compression = record('compression', 'legacy', 'system', {
      subtype: 'chat_compression',
      systemPayload: {
        info: {
          originalTokenCount: 20,
          newTokenCount: 5,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
        compressedHistory: [legacy.message!],
      },
    });
    expect(() =>
      deleteTranscriptMessageGroups([legacy, compression], ['legacy'], anchor),
    ).toThrow('legacy turn');
  });
  it.each(['memory_catalog_snapshot', 'permission_context_snapshot'] as const)(
    'deletes a turn together with its %s',
    (subtype) => {
      // The snapshot is written during the turn whose durable request appended
      // it to the model history. Keeping the record after the turn is gone
      // would replay it onto an earlier turn on restore.
      //
      // 日本語
      // このスナップショットは、それをモデル履歴に追加した（永続化された）リクエストのターンの最中に書き込まれる。
      // ターンを消した後もこの記録を残すと、セッション復元時に 1 つ前のターンへ再適用されてしまう。
      // 【補足】it.each で memory_catalog_snapshot と permission_context_snapshot（権限状態のスナップショット）の
      // 両方について、ターンと一緒に削除され、復元した履歴に内容（'catalog A'）が残らないことを確認する。
      // `as const` は配列を読み取り専用のリテラル型にし、subtype を string ではなく具体的な 2 値の型として扱わせる。
      const records = [
        user('u1', null),
        record('a1', 'u1', 'assistant'),
        { ...snapshot('s1', 'a1', 'catalog A'), subtype },
        user('u2', 's1'),
        record('a2', 'u2', 'assistant'),
      ];
      const groups = getTranscriptMessageGroups(records);
      expect(groups.find((group) => group.id === 'u1')!.recordIds).toContain(
        's1',
      );

      const { records: kept } = deleteTranscriptMessageGroups(
        records,
        ['u1'],
        anchor,
      );

      expect(kept.map((item) => item.uuid)).toEqual(['u2', 'a2', 'anchor']);
      expect(
        JSON.stringify(buildApiHistoryFromConversation({ messages: kept })),
      ).not.toContain('catalog A');
    },
  );

  // 【補足】スナップショットは書き込まれたターンのグループに属するので、後のターン（u2）を削除しても
  // 前のターン（u1）のスナップショット s1 は残ること。
  it('keeps an earlier turn’s catalog snapshot when a later turn is deleted', () => {
    const records = [
      user('u1', null),
      snapshot('s1', 'u1', 'catalog A'),
      record('a1', 's1', 'assistant'),
      user('u2', 'a1'),
      snapshot('s2', 'u2', 'catalog B'),
      record('a2', 's2', 'assistant'),
    ];
    const groups = getTranscriptMessageGroups(records);
    expect(groups.find((group) => group.id === 'u1')!.recordIds).toContain(
      's1',
    );
    expect(groups.find((group) => group.id === 'u2')!.recordIds).toContain(
      's2',
    );

    const { records: kept } = deleteTranscriptMessageGroups(
      records,
      ['u2'],
      anchor,
    );

    expect(kept.map((item) => item.uuid)).toEqual(['u1', 's1', 'a1', 'anchor']);
  });
});

// 【補足】promptId は「セッション ID + ######## + 連番」の形式で、再開時は記録から次の連番を計算する
// （computeInitialTurnFromHistory）。全ターンを削除してユーザー記録が無くなっても、anchor に最後の promptId を
// 引き継ぐことでカウンタ 42 が保たれ、再開後に同じ promptId が再利用されない（ID の衝突を防ぐ）ことを確認する。
it('preserves the prompt counter after deleting all groups and restarting', () => {
  const first = user('first', null);
  first.promptId = `${first.sessionId}########41`;
  const last = user('last', first.uuid);
  last.promptId = `${first.sessionId}########42`;
  const { records } = deleteTranscriptMessageGroups(
    [first, last],
    ['first', 'last'],
    {
      ...anchor,
      sessionId: first.sessionId,
      promptId: `${first.sessionId}########42`,
    },
  );
  expect(computeInitialTurnFromHistory(records, first.sessionId)).toBe(42);
  expect(records.some((record) => record.type === 'user')).toBe(false);
});
