/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import {
  buildSyntheticToolResponseParts,
  detectTurnInterruption,
  effectiveHistoryEnd,
  TURN_INTERRUPTION_HISTORY_TAIL_COUNT,
} from './turn-interruption.js';
import { formatAgentMessageModelText } from '../agents/session-agents/envelope.js';
import { composePostCompactHistory } from '../services/postCompactAttachments.js';

// 【補足】このファイルの役割: turn-interruption.ts のユニットテスト。保存済みのチャット履歴（Content[]）の末尾だけを見て、
// 前回のターンが途中で止まったかを判定する detectTurnInterruption() の分類
//   none（正常）/ interrupted_prompt（末尾の user 入力が未応答）/ interrupted_turn（末尾のツール呼び出しに結果が無い）
// と、末尾の「返信不要なエントリ」（バックグラウンド通知 <task-notification>・エージェントのメッセージ）を除いた
// 実質的な終端を返す effectiveHistoryEnd()、中断したツール呼び出しへの合成エラー結果 buildSyntheticToolResponseParts() を検証する。
// 本体は session-recovery.ts（セッション再開計画）や llm-chat.ts から呼ばれる。誤って「中断」と判定すると不要な再開バナーが出続け、
// 逆に「正常」と誤判定すると未応答のプロンプトやバックグラウンド結果が黙って失われるため、両方向のケースを網羅している。

// 【補足】<system-reminder> で包んだテキストパーツを作るヘルパー（ハーネスが毎ターン付け足す注意書きを模したもの）。
const reminder = (text: string) => ({
  text: `<system-reminder>\n${text}\n</system-reminder>`,
});

describe('detectTurnInterruption', () => {
  // 【補足】履歴圧縮（compaction）直後の履歴に未完了のツール呼び出しが残っている場合を検証する。
  // composePostCompactHistory() は要約や添付（attachments = プランモード等の文脈）を user エントリとして付けるが、
  // それらをユーザー入力と誤認せず、
  // 1. 結果の無い呼び出し 'pending' があれば interrupted_turn
  // 2. その結果が届き、completedToolCallIds で完了済みと示されていれば none
  // 3. さらに後ろに新しい入力があれば、その入力だけを interrupted_prompt として再送対象にする
  // ことを添付の有無の両方で確認する。
  it.each([false, true])(
    'recovers pending compressed calls without treating context as a prompt (attachments: %s)',
    async (attachments) => {
      const call = {
        functionCall: { id: 'pending', name: 'read_file', args: {} },
      };
      const history = await composePostCompactHistory(
        [{ role: 'model', parts: [call] }],
        'Summary.',
        { maxFiles: 0, planModeActive: attachments },
      );
      expect(detectTurnInterruption(history)).toEqual({
        kind: 'interrupted_turn',
        danglingCalls: [{ callId: 'pending', name: 'read_file' }],
      });
      const response: Content = {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'pending',
              name: 'read_file',
              response: {},
            },
          },
        ],
      };
      expect(
        detectTurnInterruption([...history, response], ['pending']),
      ).toEqual({ kind: 'none' });
      const input: Content = {
        role: 'user',
        parts: [{ text: 'Next failed input.' }],
      };
      expect(
        detectTurnInterruption([...history, response, input], ['pending']),
      ).toEqual({ kind: 'interrupted_prompt', parts: input.parts });
    },
  );

  // 【補足】完了済みツール ID（completedToolCallIds）で示された「ツール境界」より後ろだけを回復対象にすること。
  // - 境界のツール結果だけなら none
  // - 境界の後ろに入力があれば、その入力だけを interrupted_prompt にする
  // - 境界 ID が一致しない（'missing'）場合や、境界の後ろに同じ結果がもう一度ある場合も入力は interrupted_prompt
  // - 境界の後ろに結果の無いツール呼び出しがあれば interrupted_turn
  it('recovers only input after a recorded tool boundary', () => {
    const result: Content = {
      role: 'user',
      parts: [
        {
          functionResponse: { id: 'ended', name: 'update_goal', response: {} },
        },
      ],
    };
    expect(detectTurnInterruption([result], ['ended'])).toEqual({
      kind: 'none',
    });
    const input: Content = { role: 'user', parts: [{ text: 'next request' }] };
    expect(detectTurnInterruption([result, input], ['ended'])).toEqual({
      kind: 'interrupted_prompt',
      parts: input.parts,
    });
    expect(detectTurnInterruption([result, input], ['missing']).kind).toBe(
      'interrupted_prompt',
    );
    expect(
      detectTurnInterruption([result, input, result], ['ended']).kind,
    ).toBe('interrupted_prompt');
    expect(
      detectTurnInterruption(
        [
          result,
          {
            role: 'model',
            parts: [{ functionCall: { id: 'pending', name: 'read_file' } }],
          },
        ],
        ['ended'],
      ),
    ).toEqual({
      kind: 'interrupted_turn',
      danglingCalls: [{ callId: 'pending', name: 'read_file' }],
    });
  });
  // 【補足】呼び出し側が判定のためにコピーする履歴末尾の件数の上限（50）を固定する。
  it('uses a bounded history tail count for continuation detection callers', () => {
    expect(TURN_INTERRUPTION_HISTORY_TAIL_COUNT).toBe(50);
  });

  // 【補足】以下は基本ケース: 空の履歴、モデルのテキスト応答で終わる履歴は none。
  it('returns none for empty history', () => {
    expect(detectTurnInterruption([])).toEqual({ kind: 'none' });
  });

  it('returns none when the last turn is a clean model text response', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'hi there' }] },
    ];
    expect(detectTurnInterruption(history)).toEqual({ kind: 'none' });
  });

  // 【補足】末尾の user エントリが system-reminder だけ（例: MCP ツール追加の通知）ならユーザー入力ではないので none。
  it('returns none for a pure system-reminder user tail', () => {
    const history: Content[] = [
      { role: 'model', parts: [{ text: 'done' }] },
      { role: 'user', parts: [reminder('mcp tool added')] },
    ];
    expect(detectTurnInterruption(history)).toEqual({ kind: 'none' });
  });

  // 【補足】末尾が通常のユーザー入力なら interrupted_prompt で、そのパーツが再送対象になること。
  it('classifies a trailing user prompt as interrupted_prompt', () => {
    const history: Content[] = [
      { role: 'model', parts: [{ text: 'earlier answer' }] },
      { role: 'user', parts: [{ text: 'do the thing' }] },
    ];
    const result = detectTurnInterruption(history);
    expect(result).toEqual({
      kind: 'interrupted_prompt',
      parts: [{ text: 'do the thing' }],
    });
  });

  it('preserves per-turn reminder parts verbatim in the re-submission', () => {
    // The Retry send path does not re-inject per-turn reminders, so the
    // captured entry must keep them — the resumed request has to be
    // complete and belongs to the same logical turn.
    //
    // 日本語
    // Retry の送信経路はターンごとのリマインダーを付け直さないので、取り出したエントリはそれらを保持していなければならない。
    // 再開するリクエストは完全な形である必要があり、論理的には同じターンに属するから。
    const history: Content[] = [
      {
        role: 'user',
        parts: [reminder('plan mode is on'), { text: 'real prompt' }],
      },
    ];
    const result = detectTurnInterruption(history);
    expect(result).toEqual({
      kind: 'interrupted_prompt',
      parts: [reminder('plan mode is on'), { text: 'real prompt' }],
    });
  });

  // 【補足】ツール結果（functionResponse）を送った直後に止まった場合も、モデルの応答が無いので
  // interrupted_prompt としてツール結果を再送すること。
  it('classifies a trailing tool_result submission as interrupted_prompt', () => {
    const frPart = {
      functionResponse: {
        id: 'call-1',
        name: 'read_file',
        response: { output: 'contents' },
      },
    };
    const history: Content[] = [
      {
        role: 'model',
        parts: [{ functionCall: { id: 'call-1', name: 'read_file' } }],
      },
      { role: 'user', parts: [frPart] },
    ];
    const result = detectTurnInterruption(history);
    expect(result).toEqual({ kind: 'interrupted_prompt', parts: [frPart] });
  });

  // 【補足】末尾に連続する user エントリをすべて集め、functionResponse を先頭に並べること。
  // プロバイダーは「ツール呼び出しの直後のメッセージはツール結果から始まる」ことを要求するため、順序を整える【推測】。
  it('captures all consecutive trailing user entries with functionResponses first', () => {
    const history: Content[] = [
      { role: 'model', parts: [{ text: 'waiting on tool result' }] },
      { role: 'user', parts: [{ text: 'IDE context' }] },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-1',
              name: 'read_file',
              response: { output: 'contents' },
            },
          },
        ],
      },
    ];

    const result = detectTurnInterruption(history);

    expect(result).toEqual({
      kind: 'interrupted_prompt',
      parts: [
        {
          functionResponse: {
            id: 'call-1',
            name: 'read_file',
            response: { output: 'contents' },
          },
        },
        { text: 'IDE context' },
      ],
    });
  });

  // 【補足】返すパーツは複製であり、書き換えても元の履歴に影響しないこと（参照の共有＝エイリアスをしない）。
  it('returns cloned parts that do not alias the history entry', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'original' }] },
    ];
    const result = detectTurnInterruption(history);
    if (result.kind !== 'interrupted_prompt') {
      throw new Error(`expected interrupted_prompt, got ${result.kind}`);
    }
    result.parts[0]!.text = 'mutated';
    expect(history[0]!.parts![0]!.text).toBe('original');
  });

  // 【補足】末尾のモデル応答に結果の無いツール呼び出しが複数あれば、すべてを danglingCalls として返すこと。
  it('classifies a dangling functionCall tail as interrupted_turn', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'run the tool' }] },
      {
        role: 'model',
        parts: [
          { text: 'running…' },
          { functionCall: { id: 'call-1', name: 'shell' } },
          { functionCall: { id: 'call-2', name: 'read_file' } },
        ],
      },
    ];
    expect(detectTurnInterruption(history)).toEqual({
      kind: 'interrupted_turn',
      danglingCalls: [
        { callId: 'call-1', name: 'shell' },
        { callId: 'call-2', name: 'read_file' },
      ],
    });
  });

  // 【補足】ID の無いツール呼び出しは、API 上で結果と対応付けられないので中断として扱わないこと。
  it('ignores functionCalls without an id (unpairable on the wire)', () => {
    const history: Content[] = [
      {
        role: 'model',
        parts: [{ functionCall: { name: 'shell' } }],
      },
    ];
    expect(detectTurnInterruption(history)).toEqual({ kind: 'none' });
  });

  // 【補足】名前の無いツール呼び出しは 'unknown' という名前で中断扱いにすること。
  it('falls back to "unknown" for a dangling call without a name', () => {
    const history: Content[] = [
      { role: 'model', parts: [{ functionCall: { id: 'call-9' } }] },
    ];
    expect(detectTurnInterruption(history)).toEqual({
      kind: 'interrupted_turn',
      danglingCalls: [{ callId: 'call-9', name: 'unknown' }],
    });
  });

  it('ignores earlier dangling calls when the final entry is clean', () => {
    // The mid-history dangling call is covered by the defensive repair
    // passes in the send path, not by continue detection.
    //
    // 日本語
    // 履歴の途中にある結果の無いツール呼び出しは、継続の検出ではなく、送信経路の防御的な補修処理が扱う。
    const history: Content[] = [
      {
        role: 'model',
        parts: [{ functionCall: { id: 'old-call', name: 'shell' } }],
      },
      { role: 'user', parts: [{ text: 'never mind' }] },
      { role: 'model', parts: [{ text: 'ok' }] },
    ];
    expect(detectTurnInterruption(history)).toEqual({ kind: 'none' });
  });

  // 【補足】パーツが空の user エントリは再送する内容が無いので none。
  it('returns none for a user tail with no parts', () => {
    const history: Content[] = [{ role: 'user', parts: [] }];
    expect(detectTurnInterruption(history)).toEqual({ kind: 'none' });
  });
});

// 【補足】バックグラウンドタスク完了通知（<task-notification>）が末尾にある場合の判定。
// 通知は user ロールで履歴に入るが、応答されないまま残ることが正常にあり得るため、形だけで判断すると
// 「未応答のユーザー入力」と誤認してしまう。どこまでを通知として取り除くかの境界条件を検証する。
describe('detectTurnInterruption with background notifications', () => {
  // 【補足】通知の包み（envelope）を 1 パーツとして作るヘルパー。
  const notification = (summary: string) => ({
    text:
      `<task-notification><task-id>agent-1</task-id>` +
      `<status>completed</status><summary>${summary}</summary>` +
      `</task-notification>`,
  });

  // 【補足】正常に終わったターンの後ろに未応答の通知だけが続く場合は none。
  it('returns none when an unanswered notification is the whole tail', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'run it in the background' }] },
      { role: 'model', parts: [{ text: 'done' }] },
      { role: 'user', parts: [notification('Agent "explore" completed.')] },
      { role: 'user', parts: [notification('Agent "build" completed.')] },
    ];
    expect(detectTurnInterruption(history)).toEqual({ kind: 'none' });
  });

  // 【補足】履歴が通知だけの場合も none。
  it('returns none for a history that is only notifications', () => {
    const history: Content[] = [
      { role: 'user', parts: [notification('Agent "explore" completed.')] },
    ];
    expect(detectTurnInterruption(history)).toEqual({ kind: 'none' });
  });

  it('re-submits the orphaned prompt together with the notification after it', () => {
    // The Retry send path (`stripOrphanedUserEntriesFromHistory`) pops the
    // ENTIRE trailing user run, notification entries included — its only
    // break-guard is `isSystemReminderContent`, which is false for an
    // envelope. Detection must therefore re-submit exactly that run: trimming
    // the notification out of `parts` while the strip still pops it drops the
    // recorded-but-undelivered payload from live history for good, because
    // `persistedBackgroundNotificationTaskIds` is primed from the transcript
    // itself and the queue never re-delivers it.
    //
    // 日本語
    // Retry の送信経路（`stripOrphanedUserEntriesFromHistory`）は、通知エントリも含めて末尾に連続する
    // user エントリを「すべて」取り除く。止める条件は `isSystemReminderContent` だけで、通知の包みに対しては false になる。
    // したがって検出側はちょうどその連続を再送しなければならない。取り除き処理が通知を取り除くのに `parts` から
    // 通知を外してしまうと、記録済みだが未配送のペイロードが稼働中の履歴から永久に失われる。
    // `persistedBackgroundNotificationTaskIds` はトランスクリプト自体から初期化されるので、キューが再配送することもないからだ。
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'do the thing' }] },
      { role: 'user', parts: [notification('Agent "explore" completed.')] },
    ];
    expect(detectTurnInterruption(history)).toEqual({
      kind: 'interrupted_prompt',
      parts: [
        { text: 'do the thing' },
        notification('Agent "explore" completed.'),
      ],
    });
  });

  it('keeps a delivered notification turn entry (reminders + envelope) interrupted', () => {
    // An automatic notification turn that was admitted, ran, then failed
    // mid-stream pushes no model entry (`willPersistToHistory` is false), so
    // its `[...systemReminders, ...notificationParts]` user entry is the
    // history tail with nothing in flight to guard it. That is the textbook
    // `interrupted_prompt`, and the queue item is already gone — trimming the
    // entry would certify `clean` and leave the turn with no re-drive at all.
    // Only the single-part cold projection (a recorded notification whose turn
    // never ran) is structural, so the reminder allowance must not apply.
    //
    // 日本語
    // 受け付けられて実行され、ストリーム途中で失敗した自動の通知ターンは、モデルのエントリを追加しない
    // （`willPersistToHistory` が false）。そのため `[...systemReminders, ...notificationParts]` の user エントリが、
    // 実行中の処理による保護も無いまま履歴の末尾になる。これは典型的な `interrupted_prompt` であり、キューの項目も
    // すでに消えている。このエントリを取り除くと `clean` と認定され、ターンを再実行する手段がまったく無くなる。
    // 構造的（取り除いてよい）なのはパーツが 1 つだけのコールドな射影（記録されたがターンが実行されなかった通知）だけなので、
    // リマインダーを含むものを許容する扱いをここに適用してはならない。
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'earlier prompt' }] },
      { role: 'model', parts: [{ text: 'earlier answer' }] },
      {
        role: 'user',
        parts: [reminder('plan mode is active'), notification('Agent done.')],
      },
    ];
    expect(detectTurnInterruption(history)).toEqual({
      kind: 'interrupted_prompt',
      parts: [reminder('plan mode is active'), notification('Agent done.')],
    });
  });

  it('keeps a user entry that quotes an envelope inside its text', () => {
    // The anchoring axis: `isWrappedIn` requires the envelope to START the
    // text. A real prompt that quotes a notification inside its own text is
    // user input, and trimming it would report `clean` for a session that
    // died with an unanswered prompt — silent loss, worse than a spurious
    // banner. One part, so the `every` quantifier cannot carry the assertion.
    //
    // 日本語
    // 位置の固定（アンカー）の観点: `isWrappedIn` は包みがテキストの「先頭から」始まることを要求する。
    // 自分のテキストの中で通知を引用している本物のプロンプトはユーザー入力であり、それを取り除くと、
    // 未応答のプロンプトで止まったセッションを `clean` と報告してしまう — 黙って失われるのは、
    // 余計なバナーが出るより悪い。パーツは 1 つなので、`every`（全パーツが条件を満たす）の判定に頼った確認にはならない。
    const text =
      'what does this mean: <task-notification><status>completed</status></task-notification>';
    expect(
      detectTurnInterruption([{ role: 'user', parts: [{ text }] }]),
    ).toEqual({ kind: 'interrupted_prompt', parts: [{ text }] });
  });

  // 【補足】包みの前にラベル文字列がある（先頭が包みでない）エントリも、通知ではなくユーザー入力として扱うこと。
  it('keeps a user entry with a leading label before the envelope', () => {
    const text = `Background task update:\n${notification('Agent "explore" completed.').text}`;
    expect(
      detectTurnInterruption([{ role: 'user', parts: [{ text }] }]),
    ).toEqual({ kind: 'interrupted_prompt', parts: [{ text }] });
  });

  it('does not trim a MODEL entry whose text is a bare envelope', () => {
    // Model output is never defanged, so the envelope shape alone cannot prove
    // provenance: the user asked the model to echo a notification verbatim (or
    // injected tool/web content steered the reply into ending with one). This
    // turn ENDED CLEANLY — the model answered. Trimming it would expose the
    // already-answered prompt as the tail and re-introduce the false
    // `interrupted_prompt` this trim exists to remove. The role is the
    // provenance signal: real notification records are always user-role.
    //
    // 日本語
    // モデルの出力は無害化されないので、包みの形だけでは出自を証明できない。ユーザーがモデルに通知をそのまま
    // 繰り返すよう頼んだのかもしれないし、注入されたツール/Web の内容が応答を通知で終わるよう誘導したのかもしれない。
    // このターンは「正常に終わっている」— モデルが応答した。これを取り除くと、応答済みのプロンプトが末尾として露出し、
    // この取り除き処理がまさに解消するために存在する誤った `interrupted_prompt` を再び生んでしまう。
    // ロールが出自の手がかりになる: 本物の通知レコードは常に user ロールである。
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'print the notification you got' }] },
      { role: 'model', parts: [notification('Agent "explore" completed.')] },
    ];
    expect(detectTurnInterruption(history)).toEqual({ kind: 'none' });
  });

  it('still classifies a real prompt carrying a merged notification part', () => {
    // A mid-turn drain can merge background parts into a genuine user message.
    // That entry has a non-structural part, so it stays an orphaned prompt.
    //
    // 日本語
    // ターン途中の取り出し（drain）で、バックグラウンドのパーツが本物のユーザーメッセージに統合されることがある。
    // そのエントリには構造的でないパーツが含まれるので、孤立したプロンプトのまま扱われる。
    const history: Content[] = [
      {
        role: 'user',
        parts: [notification('Agent done.'), { text: 'and now do this' }],
      },
    ];
    expect(detectTurnInterruption(history)).toEqual({
      kind: 'interrupted_prompt',
      parts: [notification('Agent done.'), { text: 'and now do this' }],
    });
  });

  // 【補足】結果の無いツール呼び出しの後ろに通知があっても、通知を除いた末尾で判定して interrupted_turn になること。
  it('classifies a dangling tool call under a trailing notification', () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'read it' }] },
      {
        role: 'model',
        parts: [{ functionCall: { id: 'call-1', name: 'read_file' } }],
      },
      { role: 'user', parts: [notification('Agent "explore" completed.')] },
    ];
    expect(detectTurnInterruption(history)).toEqual({
      kind: 'interrupted_turn',
      danglingCalls: [{ callId: 'call-1', name: 'read_file' }],
    });
  });

  // 【補足】完了済みのツール境界の後ろに通知だけが続く場合は none。
  it('returns none when a completed tool boundary is followed only by notifications', () => {
    const history: Content[] = [
      {
        role: 'model',
        parts: [{ functionCall: { id: 'ended', name: 'shell' } }],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'ended', name: 'shell', response: {} } },
        ],
      },
      { role: 'user', parts: [notification('Agent "explore" completed.')] },
    ];
    expect(detectTurnInterruption(history, ['ended'])).toEqual({
      kind: 'none',
    });
  });
});

// 【補足】記録側（ChatRecordingService）が知っている正確な出自情報（trailingSystemNotifications = 末尾に連続する
// 本物のシステム通知の件数）を第 3 引数・effectiveHistoryEnd() の第 2 引数で渡した場合の判定。
// 形だけでは見分けられない「通知の包みだけを入力した本物のプロンプト」を正しく扱えることを検証する。
describe('detectTurnInterruption with authoritative notification provenance', () => {
  const notification = (summary: string) => ({
    text:
      `<task-notification><task-id>agent-1</task-id>` +
      `<status>completed</status><summary>${summary}</summary>` +
      `</task-notification>`,
  });

  // A real prompt whose ENTIRE text is a bare envelope satisfies every clause
  // of the shape predicate: user-role, one part, wrapped in the envelope. Only
  // the recorder's `provenance` can tell it from a cold notification record.
  //
  // 日本語
  // テキスト「全体」が包みだけの本物のプロンプトは、形の判定条件（user ロール・パーツ 1 つ・包みで囲まれている）を
  // すべて満たす。コールドな通知レコードと区別できるのは、記録側の `provenance` だけである。
  const envelopeTailHistory = (): Content[] => [
    { role: 'user', parts: [{ text: 'earlier prompt' }] },
    { role: 'model', parts: [{ text: 'earlier answer' }] },
    { role: 'user', parts: [notification('Agent "explore" completed.')] },
  ];

  // 【補足】件数 0 を渡す＝末尾は本物のユーザー入力なので、終端は 3（取り除かない）で interrupted_prompt になること。
  it('keeps a real user prompt that is a bare envelope interrupted', () => {
    const history = envelopeTailHistory();
    // `trailingSystemNotifications: 0` is what the projection reports when the
    // tail record was stamped `provenance: 'real_user'`.
    //
    // 日本語
    // 末尾のレコードに `provenance: 'real_user'` の印が付いているとき、射影は `trailingSystemNotifications: 0` を報告する。
    expect(effectiveHistoryEnd(history, 0)).toBe(3);
    expect(detectTurnInterruption(history, undefined, 0)).toEqual({
      kind: 'interrupted_prompt',
      parts: [notification('Agent "explore" completed.')],
    });
  });

  // 【補足】件数 1 を渡す＝末尾は本物の通知なので、終端は 2（通知を取り除く）で none になること。
  it('still trims a genuine cold notification when provenance confirms it', () => {
    const history = envelopeTailHistory();
    expect(effectiveHistoryEnd(history, 1)).toBe(2);
    expect(detectTurnInterruption(history, undefined, 1)).toEqual({
      kind: 'none',
    });
  });

  it('leaves the shape-only contract untouched for one-argument callers', () => {
    // `tailHoldsAnyFunctionCall` (packages/cli/src/serve/prompt-terminal-ledger.ts)
    // calls `effectiveHistoryEnd(apiHistory)` with no provenance; it must keep
    // getting exactly the trim it gets today.
    //
    // 日本語
    // `tailHoldsAnyFunctionCall`（packages/cli/src/serve/prompt-terminal-ledger.ts）は出自情報なしで
    // `effectiveHistoryEnd(apiHistory)` を呼ぶ。その呼び出しは、現在とまったく同じ取り除きを受け続けなければならない。
    // 【補足】つまり引数を省略または undefined にした場合は、従来どおり形だけで判定する。
    const history = envelopeTailHistory();
    expect(effectiveHistoryEnd(history)).toBe(2);
    expect(effectiveHistoryEnd(history, undefined)).toBe(2);
    expect(detectTurnInterruption(history)).toEqual({ kind: 'none' });
  });

  it('stops the trim at the first entry provenance does not cover', () => {
    // Two envelope-shaped tail entries, only the LAST one authoritative: the
    // real prompt underneath must survive even though its shape matches.
    //
    // 日本語
    // 包みの形をした末尾エントリが 2 つあり、出自情報で裏付けられているのは「最後の」1 つだけ。
    // その下にある本物のプロンプトは、形が一致していても残らなければならない。
    const history: Content[] = [
      { role: 'model', parts: [{ text: 'earlier answer' }] },
      { role: 'user', parts: [notification('Agent "explore" completed.')] },
      { role: 'user', parts: [notification('Agent "build" completed.')] },
    ];
    expect(effectiveHistoryEnd(history, 1)).toBe(2);
    expect(detectTurnInterruption(history, undefined, 1)).toEqual({
      kind: 'interrupted_prompt',
      parts: [
        notification('Agent "explore" completed.'),
        notification('Agent "build" completed.'),
      ],
    });
  });

  it('never trims further than the shape predicate would', () => {
    // A provenance count larger than the envelope-shaped run must not eat a
    // plain model tail: the signal narrows the trim, it never widens it.
    //
    // 日本語
    // 出自情報の件数が包みの形をした連続より大きくても、普通のモデルの末尾を食べてはならない。
    // この情報は取り除く範囲を狭めるだけで、決して広げない。
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'do the thing' }] },
      { role: 'model', parts: [{ text: 'done' }] },
    ];
    expect(effectiveHistoryEnd(history, 2)).toBe(2);
    expect(detectTurnInterruption(history, undefined, 2)).toEqual({
      kind: 'none',
    });
  });
});

// 【補足】他のエージェント（セッションエージェント）から届いたメッセージ（formatAgentMessageModelText で作る包み）が
// 末尾にある場合。これも返信を求めない記録なので、未完了のターンとはみなさない。
describe('detectTurnInterruption with session agent records', () => {
  const agentEntry: Content = {
    role: 'user',
    parts: [
      {
        text: formatAgentMessageModelText({
          displayText: 'done',
          author: { agentId: 'agent-1', name: 'claude-B' },
          runId: 'run-1',
          status: 'completed',
        }),
      },
    ],
  };
  const answered: Content[] = [
    { role: 'user', parts: [{ text: 'hi' }] },
    { role: 'model', parts: [{ text: 'hello' }] },
  ];

  // 【補足】判定は none、実質的な終端はエージェントメッセージを除いた 2 になること。
  it('does not treat a trailing agent message as an unfinished turn', () => {
    expect(detectTurnInterruption([...answered, agentEntry])).toEqual({
      kind: 'none',
    });
    expect(effectiveHistoryEnd([...answered, agentEntry])).toBe(2);
  });
});

describe('buildSyntheticToolResponseParts', () => {
  // 【補足】中断したツール呼び出し 1 件ごとに、同じ ID・名前で response.error に理由を入れた functionResponse を作ること。
  // llm-chat.ts の孤立 tool_use 補修と同じ形にすることで、再開時にプロバイダーへ送っても API エラーにならない。
  it('builds one error functionResponse per dangling call, matching repair shape', () => {
    const parts = buildSyntheticToolResponseParts(
      [
        { callId: 'call-1', name: 'shell' },
        { callId: 'call-2', name: 'read_file' },
      ],
      'interrupted',
    );
    expect(parts).toEqual([
      {
        functionResponse: {
          id: 'call-1',
          name: 'shell',
          response: { error: 'interrupted' },
        },
      },
      {
        functionResponse: {
          id: 'call-2',
          name: 'read_file',
          response: { error: 'interrupted' },
        },
      },
    ]);
  });
});
