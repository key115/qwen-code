/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import type { ChatRecord } from '../services/chatRecordingService.js';
import type { ConversationRecord } from '../services/sessionService.js';
import {
  buildSessionRecoveryPlan,
  buildSessionRecoveryPlanFromApiHistory,
} from './session-recovery.js';
import { fnCall, modelText, userText } from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: session-recovery.ts（保存済みセッション再開時の「中断検出と補修計画」）の
// ユニットテスト。会話履歴の末尾の形から、clean（正常終了）/ interrupted_prompt（ユーザー入力が未応答）/
// interrupted_turn（ツール実行中に中断）/ degraded_history（履歴欠落）のどれかに分類し、
// 再開時に送り直す内容（continuation）と API に送れる形へ補修した履歴（apiHistory）が正しいかを検証する。
// 本体は packages/cli/src/ui/hooks/useResumeCommand.ts、packages/cli/src/acp-integration/session/Session.ts 等から呼ばれ、
// 結果は Web Shell / TUI の「前回中断しました。続行しますか」バナーや Retry/Continue ボタンの表示に使われる。
// 後半は、バックグラウンドタスク完了通知（<task-notification>）が履歴末尾に残っている場合の誤判定防止を検証する。

// 【補足】全レコード共通のタイムスタンプ（時刻は判定に影響しないので固定値）。
const TIMESTAMP = '2026-07-11T00:00:00.000Z';

/** A record at `index`, parented on the one before it; type follows role. （`index` 番目のレコードを作る。親は 1 つ前のレコードで、type は role に従う。） */
function record(index: number, message: Content): ChatRecord {
  return {
    uuid: `m-${index}`,
    parentUuid: index === 0 ? null : `m-${index - 1}`,
    sessionId: 'session-1',
    timestamp: TIMESTAMP,
    type: message.role === 'model' ? 'assistant' : 'user',
    cwd: '/tmp/project',
    version: 'test',
    message,
  };
}

// 【補足】レコード列を保存済み会話（ConversationRecord）の形に包むヘルパー。
function conversationFromRecords(messages: ChatRecord[]): ConversationRecord {
  return {
    sessionId: 'session-1',
    projectHash: 'project-1',
    startTime: TIMESTAMP,
    lastUpdated: TIMESTAMP,
    messages,
  };
}

// 【補足】Content の配列から、親子リンクが連続した会話を作るヘルパー。
const conversation = (messages: Content[]) =>
  conversationFromRecords(messages.map((message, i) => record(i, message)));

// 【補足】固定のセッション ID で再開計画を作るヘルパー。
const planFor = (conversation: ConversationRecord) =>
  buildSessionRecoveryPlan({ sessionId: 'session-1', conversation });

/** The envelope the background registries emit as a notification's modelText. （バックグラウンドタスクのレジストリが、通知の modelText として出力する包み（envelope）。） */
function taskNotification(summary: string): string {
  return (
    '<task-notification>' +
    '<task-id>agent-1</task-id>' +
    '<status>completed</status>' +
    `<summary>${summary}</summary>` +
    '</task-notification>'
  );
}

/**
 * A record shaped like `ChatRecordingService.createNotificationRecord` output:
 * user-role, `subtype: 'notification'`, `provenance: 'system'`, envelope as its
 * only part. Neither the subtype nor the provenance can ride along on
 * `Content`, so the api history projection holds a plain `role: 'user'` entry
 * that role alone cannot tell apart from a real prompt — the projection
 * therefore reports the stamp separately as `trailingSystemNotifications`.
 *
 * 日本語
 * `ChatRecordingService.createNotificationRecord` の出力と同じ形のレコード:
 * user ロール、`subtype: 'notification'`、`provenance: 'system'` で、包み（envelope）が唯一のパーツ。
 * subtype も provenance も `Content` には載せられないので、API 履歴への射影では普通の `role: 'user'`
 * エントリになり、ロールだけでは本物のプロンプトと区別できない。そのため射影はこの印を
 * `trailingSystemNotifications`（末尾に連続するシステム通知の件数）として別途報告する。
 */
function notificationRecord(index: number, summary: string): ChatRecord {
  return {
    ...record(index, userText(taskNotification(summary))),
    subtype: 'notification',
    provenance: 'system',
    systemPayload: { displayText: 'Background task completed.' },
  };
}

describe('buildSessionRecoveryPlan', () => {
  // 【補足】ユーザー入力 → モデルのテキスト応答で終わっていれば clean。継続不要で補修も無い。
  it('returns clean for a completed model text tail', () => {
    const plan = planFor(conversation([userText('hello'), modelText('done')]));

    expect(plan.kind).toBe('clean');
    expect(plan.canContinue).toBe(false);
    expect(plan.repairs).toEqual([]);
  });

  // 【補足】末尾がユーザー入力（モデル未応答）なら interrupted_prompt と判定し、
  // その入力パーツを再送する（mode: 'retry_user_parts'）計画になること。
  // `toMatchObject` は期待値に書いたプロパティだけを部分一致で比較する。
  it('detects an interrupted prompt before applying provider-safe repair', () => {
    const plan = planFor(
      conversation([modelText('ready'), userText('do the thing')]),
    );

    expect(plan.kind).toBe('interrupted_prompt');
    expect(plan.continuation).toMatchObject({
      mode: 'retry_user_parts',
      parts: [{ text: 'do the thing' }],
    });
  });

  // 【補足】末尾がツール呼び出し（結果が無い＝dangling）なら interrupted_turn と判定し、
  // 1. 合成したツール結果（functionResponse）を continuation として送る計画になる
  // 2. 補修内容 repairs に synthesized_tool_result が記録される
  // 3. originalApiHistory（補修前）の末尾は model のまま、apiHistory（補修後）の末尾には合成結果の user が追加される
  // ことを確認する。tool_use に対応する tool_result が無い履歴はプロバイダーが API エラーで拒否するため補修が必要。
  it('detects dangling tool calls from original history and repairs apiHistory', () => {
    const plan = planFor(
      conversation([
        userText('read file'),
        {
          role: 'model',
          parts: [fnCall('read_file', { path: 'a.txt' }, 'call-1')],
        },
      ]),
    );

    expect(plan.kind).toBe('interrupted_turn');
    expect(plan.continuation).toMatchObject({
      mode: 'tool_result_parts',
      parts: [
        {
          functionResponse: {
            id: 'call-1',
            name: 'read_file',
          },
        },
      ],
    });
    expect(plan.repairs).toEqual([
      {
        type: 'synthesized_tool_result',
        callId: 'call-1',
        name: 'read_file',
      },
    ]);
    expect(plan.originalApiHistory.at(-1)?.role).toBe('model');
    expect(plan.apiHistory.at(-1)?.role).toBe('user');
    expect(plan.apiHistory.at(-1)?.parts?.[0]?.functionResponse?.id).toBe(
      'call-1',
    );
  });

  // 【補足】buildSessionRecoveryPlanFromApiHistory()（ACP・非対話 CLI 用の入口）に渡した履歴配列が
  // 補修で書き換えられないこと。structuredClone() で深いコピーを取っておき、呼び出し後に比較している。
  it('leaves a caller-supplied history unmutated while repairing its own copy', () => {
    const apiHistory: Content[] = [
      userText('read file'),
      {
        role: 'model',
        parts: [fnCall('read_file', { path: 'a.txt' }, 'call-1')],
      },
    ];
    const supplied = structuredClone(apiHistory);

    const plan = buildSessionRecoveryPlanFromApiHistory({
      sessionId: 'session-1',
      apiHistory,
    });

    expect(plan.kind).toBe('interrupted_turn');
    // The repair must land on the plan's own copy: a builder that mutated the
    // argument would corrupt the live chat history the caller passed in.
    //
    // 日本語
    // 補修は計画自身が持つ複製に対して行わなければならない。引数を書き換える実装だと、
    // 呼び出し元が渡した稼働中のチャット履歴を壊してしまう。
    expect(apiHistory).toEqual(supplied);
    expect(plan.originalApiHistory.at(-1)?.role).toBe('model');
    expect(plan.apiHistory.at(-1)?.role).toBe('user');
  });

  // 【補足】親レコードが見つからない欠落（historyGaps）がある場合は degraded_history と判定し、
  // 自動継続も継続も不可・ユーザー確認が必要とし、repairs に history_gap を記録すること。
  // 履歴が欠けた状態で勝手に続行すると、文脈を失ったまま誤った作業をする恐れがあるため。
  it('marks sessions with history gaps as degraded and disables continuation', () => {
    const plan = buildSessionRecoveryPlan({
      sessionId: 'session-1',
      conversation: conversation([userText('hello')]),
      historyGaps: [{ childUuid: 'm-1', missingParentUuid: 'missing' }],
    });

    expect(plan.kind).toBe('degraded_history');
    expect(plan.canContinue).toBe(false);
    expect(plan.canAutoContinue).toBe(false);
    expect(plan.requiresUserConfirmation).toBe(true);
    expect(plan.repairs).toContainEqual({
      type: 'history_gap',
      childUuid: 'm-1',
      missingParentUuid: 'missing',
    });
  });
});

/**
 * A recorded-but-unanswered `<task-notification>` tail is not an interrupted
 * turn. The daemon persists every background notification before its automatic
 * turn runs, and a notification whose turn never ran leaves a `role: 'user'`
 * projection tail that nothing ever answers — which used to classify as
 * `interrupted_prompt` with `canContinue: true`, pinning the Web Shell recovery
 * banner on a session whose last real turn ended with `end_turn`.
 *
 * 日本語
 * 記録されたが応答されていない `<task-notification>` が末尾にあっても、それは中断されたターンではない。
 * デーモンはすべてのバックグラウンド通知を、それに対する自動ターンを実行する前に永続化する。
 * そのため自動ターンが実行されなかった通知は、何も応答しない `role: 'user'` の末尾を射影に残す。
 * 以前はこれが `canContinue: true` の `interrupted_prompt` に分類され、最後の本当のターンが
 * `end_turn` で正常終了したセッションに、Web Shell の再開バナーが出たままになっていた。
 */
describe('buildSessionRecoveryPlan with unanswered notifications', () => {
  // 【補足】可変長引数（`...records`、Java の可変長引数 `ChatRecord... records` に相当）でレコードを受け取り計画を作る。
  const planForRecords = (...records: ChatRecord[]) =>
    planFor(conversationFromRecords(records));

  // 【補足】正常終了したターンの後ろに未応答の通知が 2 件続いても clean（再開バナーを出さない）こと。
  it('reports clean for a completed turn followed by unanswered notifications', () => {
    const plan = planForRecords(
      record(0, userText('run the agent in the background')),
      record(1, modelText('all done')),
      notificationRecord(2, 'Agent "explore" completed.'),
      notificationRecord(3, 'Agent "build" completed.'),
    );

    expect(plan.kind).toBe('clean');
    expect(plan.canContinue).toBe(false);
    expect(plan.continuation).toBeUndefined();
  });

  // 【補足】逆方向の確認: 通知の後ろに本物のユーザー入力が未応答で残っていれば、interrupted_prompt と判定すること。
  it('still recovers a genuinely interrupted prompt sitting after a notification', () => {
    const plan = planForRecords(
      notificationRecord(0, 'Agent "explore" completed.'),
      record(1, userText('do the thing')),
    );

    // Reverse guard: trimming the notification tail must not blind detection to
    // a real orphaned prompt that follows it. `toEqual`, not `toContainEqual`:
    // the continuation re-submits the whole trailing user run the Retry send
    // path strips, so the leading notification belongs in `parts` too.
    //
    // 日本語
    // 逆方向のガード: 末尾の通知を取り除く処理が、その後ろにある本物の孤立したプロンプトの検出を
    // 妨げてはならない。`toContainEqual` ではなく `toEqual` を使う理由: continuation は、Retry の送信経路が
    // 取り除く末尾の user エントリの連続全体を再送するので、先頭の通知も `parts` に含まれるべきだから。
    expect(plan.kind).toBe('interrupted_prompt');
    expect(plan.canContinue).toBe(true);
    expect(plan.continuation?.mode).toBe('retry_user_parts');
    expect(plan.continuation?.parts).toEqual([
      { text: taskNotification('Agent "explore" completed.') },
      { text: 'do the thing' },
    ]);
  });

  // 【補足】結果の無いツール呼び出しの後ろに通知があっても、interrupted_turn のまま（ツール結果を合成して再開）であること。
  it('keeps a dangling tool call interrupted when a notification follows it', () => {
    const plan = planForRecords(
      record(0, userText('read file')),
      record(1, {
        role: 'model',
        parts: [{ functionCall: { id: 'call-1', name: 'read_file' } }],
      }),
      notificationRecord(2, 'Agent "explore" completed.'),
    );

    expect(plan.kind).toBe('interrupted_turn');
    expect(plan.canContinue).toBe(true);
    expect(plan.continuation).toMatchObject({
      mode: 'tool_result_parts',
      parts: [{ functionResponse: { id: 'call-1', name: 'read_file' } }],
    });
  });

  it('keeps a REAL prompt whose whole text is a bare envelope interrupted', () => {
    // Shape-identical to `notificationRecord` (user-role, one enveloped part)
    // but stamped `provenance: 'real_user'`: a prompt the user actually typed.
    // Before the projection reported provenance, the trim ate it, the previous
    // model turn became the tail, and the plan certified `clean` for a session
    // that died with an unanswered prompt: no banner, no Retry, and the next
    // send popped it out of live history.
    //
    // 日本語
    // `notificationRecord` と形はまったく同じ（user ロールで、包みのパーツが 1 つ）だが、
    // `provenance: 'real_user'` の印が付いている＝ユーザーが実際に入力したプロンプト。
    // 射影が provenance を報告するようになる前は、末尾の除去処理がこれを食べてしまい、前のモデルのターンが末尾になって、
    // 未応答のプロンプトで止まったセッションを `clean` と認定していた。その結果バナーも Retry も出ず、
    // 次の送信でこのプロンプトが稼働中の履歴から押し出されていた。
    const plan = planForRecords(
      record(0, userText('earlier prompt')),
      record(1, modelText('earlier answer')),
      {
        ...record(2, userText(taskNotification('Agent "explore" completed.'))),
        provenance: 'real_user',
      },
    );

    expect(plan.kind).toBe('interrupted_prompt');
    expect(plan.canContinue).toBe(true);
    expect(plan.continuation?.mode).toBe('retry_user_parts');
    expect(plan.continuation?.parts).toEqual([
      { text: taskNotification('Agent "explore" completed.') },
    ]);
  });

  it('recovers a DELIVERED notification turn that failed with no reminders (#12042 shape A)', () => {
    // The transcript a failed live notification turn leaves behind: the
    // daemon's cold pre-send record (`recordNotificationStrict`, no
    // `deliveredTurn` stamp) followed by the turn entry `client.ts` records
    // when the turn is actually sent (`deliveredTurn: true`). With no plan
    // mode, output style or active todo chain the entry is a single bare
    // envelope — shape-identical to the cold record, and only the
    // `deliveredTurn` stamp says the turn ran and errored, which is the
    // textbook `interrupted_prompt`. Trimming it as if it were cold
    // certifies `clean`, offers no Continue, and the background agent's
    // terminal result never reaches the model.
    //
    // 日本語
    // 通知に対する実際のターンが失敗したときに残るトランスクリプト: デーモンが送信前に記録する
    // 「コールド」なレコード（`recordNotificationStrict`、`deliveredTurn` の印なし）の後に、
    // ターンが実際に送信されたときに `client.ts` が記録するターンのエントリ（`deliveredTurn: true`）が続く。
    // プランモード・出力スタイル・進行中の TODO が無ければ、このエントリは包みが 1 つだけの形になり、
    // コールドなレコードと形が同じになる。ターンが実行されてエラーになったことを示すのは `deliveredTurn` の
    // 印だけで、これは典型的な `interrupted_prompt` である。コールドなものとして取り除いてしまうと `clean` と
    // 認定され、Continue が出ず、バックグラウンドエージェントの最終結果がモデルに届かない。
    const plan = buildSessionRecoveryPlan({
      sessionId: 'session-1',
      conversation: conversationFromRecords([
        record(0, userText('run the agent in the background')),
        record(1, modelText('started')),
        notificationRecord(2, 'Agent "explore" completed.'),
        {
          ...notificationRecord(3, 'Agent "explore" completed.'),
          deliveredTurn: true,
        },
      ]),
    });

    expect(plan.kind).toBe('interrupted_prompt');
    expect(plan.canContinue).toBe(true);
    expect(plan.continuation?.mode).toBe('retry_user_parts');
    // The Retry send path strips the WHOLE trailing user run, so the
    // continuation carries both entries — the cold copy and the delivered
    // turn entry — exactly like the leading-notification case above.
    //
    // 日本語
    // Retry の送信経路は末尾の user エントリの連続「全体」を取り除くので、continuation には
    // コールドなコピーと送信済みターンのエントリの両方が入る（上の「先頭に通知がある」ケースと同じ）。
    expect(plan.continuation?.parts).toEqual([
      { text: taskNotification('Agent "explore" completed.') },
      { text: taskNotification('Agent "explore" completed.') },
    ]);
  });

  it('recovers a delivered notification turn whose entry carries a reminder', () => {
    // The no-regression half of shape A: with a reminder part the shape
    // predicate never matched, so this classified correctly even before the
    // `deliveredTurn` stamp existed. The stamp must not change that.
    //
    // 日本語
    // 形 A の「退行していないこと」の確認側: リマインダーのパーツがあると形の判定条件に一致しないので、
    // `deliveredTurn` の印が導入される前から正しく分類されていた。印の導入でそれが変わってはならない。
    const plan = buildSessionRecoveryPlan({
      sessionId: 'session-1',
      conversation: conversationFromRecords([
        record(0, userText('run the agent in the background')),
        record(1, modelText('started')),
        {
          ...notificationRecord(2, 'Agent "explore" completed.'),
          deliveredTurn: true,
          message: {
            role: 'user',
            parts: [
              {
                text: '<system-reminder>Plan mode is active.</system-reminder>',
              },
              { text: taskNotification('Agent "explore" completed.') },
            ],
          },
        },
      ]),
    });

    expect(plan.kind).toBe('interrupted_prompt');
    expect(plan.canContinue).toBe(true);
    expect(plan.continuation?.parts).toEqual([
      { text: '<system-reminder>Plan mode is active.</system-reminder>' },
      { text: taskNotification('Agent "explore" completed.') },
    ]);
  });

  it('stays clean when the delivered notification turn was answered', () => {
    // The `deliveredTurn` stamp must not manufacture an interruption: the
    // turn ran and the model answered, so the tail is the model entry.
    //
    // 日本語
    // `deliveredTurn` の印が中断をでっち上げてはならない: ターンは実行されモデルが応答したので、
    // 末尾はモデルのエントリである。
    const plan = buildSessionRecoveryPlan({
      sessionId: 'session-1',
      conversation: conversationFromRecords([
        record(0, userText('run the agent in the background')),
        {
          ...notificationRecord(1, 'Agent "explore" completed.'),
          deliveredTurn: true,
        },
        record(2, modelText('acknowledged')),
      ]),
    });

    expect(plan.kind).toBe('clean');
    expect(plan.canContinue).toBe(false);
  });

  it('honours a caller-supplied trailingSystemNotifications in both directions', () => {
    // Pins the thread-through itself: the same apiHistory, opposite verdicts,
    // decided only by the count the caller passes.
    //
    // 日本語
    // 引数の受け渡しそのものを固定する: 同じ apiHistory でも、呼び出し元が渡す件数だけで正反対の判定になる。
    // 【補足】件数 0 なら末尾の通知を本物のプロンプトとみなして interrupted_prompt、1 なら未応答の通知として
    // 取り除き clean（通知文 visibleNotice も無し）になる。
    const apiHistory: Content[] = [
      modelText('earlier answer'),
      userText(taskNotification('Agent done.')),
    ];
    const planWith = (trailingSystemNotifications: number) =>
      buildSessionRecoveryPlanFromApiHistory({
        sessionId: 'session-1',
        apiHistory,
        trailingSystemNotifications,
      });

    expect(planWith(0).kind).toBe('interrupted_prompt');

    const cold = planWith(1);
    expect(cold.kind).toBe('clean');
    expect(cold.canContinue).toBe(false);
    expect(cold.visibleNotice).toBeUndefined();
  });
});
