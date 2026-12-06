/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import './hosted-harness-session.test-helper.js';
import { describe, expect, it, vi } from 'vitest';
import type { ManagedSessionEvent } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { ManagedSessionRecordError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  attributeShellReceipts,
  settleCancelledHookTurn,
  wakeDispatchOwnsInput,
} from './hosted-harness-session.js';
import type { PendingSessionInput } from './hosted-wake-intake.js';
import { hostedHookOccurrenceId } from './hosted-hook-session.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { AUTOMATION_INPUT_SOURCE } from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-operations.js';
import { SESSION_MESSAGE_INPUT_SOURCE } from './hosted-session-message-session.js';

// 【補足】このファイルの役割: hosted-harness-session.ts が（再）エクスポートしている小さな純粋関数・
// 内部ヘルパーを、HTTP サーバーを立てずに直接呼び出して検証する単体テスト。
//   - attributeShellReceipts(): ジャーナル（イベント列）上のシェル実行受領（tool.receipt）を、
//     どのプロンプトのターンに属するかへ割り当てる（実装: hosted-harness-session/workspace-restore.ts）。
//   - wakeDispatchOwnsInput(): 保留中のウェイク入力（loop/monitor 等の自動起床入力）を
//     コントロールプレーン側の配信に任せてよいかを判定する（実装: hosted-harness-session/wake-recovery.ts）。
//   - settleCancelledHookTurn(): Hook 評価中にキャンセルされ「パーク（park: 一時停止）」したターンを、
//     コールバック未実行を証明できたときだけ cancelled で閉じる（実装: hosted-harness-session/turn-cancellation.ts）。
// セッションオブジェクトは本物を組み立てず、必要なメンバーだけを持つオブジェクトを
// `as unknown as 型` で強制キャストして渡している（Java でいうスタブを手書きするイメージ）。
// 【補足】先頭の副作用 import（test-helper.js）は共通の vi.mock 設定を読み込むためのもの。
describe('attributeShellReceipts', () => {
  // 【補足】テスト用イベントの生成ヘルパー。ManagedSessionEvent の全フィールドを埋めるのは煩雑なので、
  // 関数が読む kind と payload だけを持つオブジェクトを型キャストで ManagedSessionEvent として扱う。
  // input(): ターンの入力受理（input.accepted）イベント。source が 'monitor' や自動化だと
  // 「ウェイク所有の入力」とみなされ、フォアグラウンドのプロンプトにはならない。
  const input = (turnId: string, source = 'hosted-harness') =>
    ({
      kind: 'input.accepted',
      payload: { turnId, source },
    }) as unknown as ManagedSessionEvent;
  // 【補足】receipt(): シェルツール実行の受領（tool.receipt）イベント。
  const receipt = () =>
    ({
      kind: 'tool.receipt',
      payload: { executionCallId: 'call' },
    }) as unknown as ManagedSessionEvent;

  // 【補足】モニター通知はセッションがアイドルのときしか実行されないため、キュー待ちの通知の後ろに来た
  // 受領は、実行中のフォアグラウンドプロンプトのものと判定されるべき。通知に帰属させてしまうと、
  // 再起動後の回復処理（recoverShellReceipts）で間違ったターンに結果を書き戻してしまう。
  it('attributes a receipt behind a queued monitor notification to the foreground prompt', () => {
    const { promptId, receipts } = attributeShellReceipts([
      input('prompt'),
      input('monitor:1:notify:1', 'monitor'),
      receipt(),
    ]);
    expect(promptId).toBe('prompt');
    expect(receipts.map((item) => item.promptId)).toEqual(['prompt']);
  });

  it('attributes a receipt behind a queued automation input to the foreground prompt', () => {
    // H6: an automation input is never a parked Turn either, so a receipt
    // behind its queued input still belongs to the occupied prompt.
    //
    // 日本語
    // H6: 自動化（automation）入力もパーク（park）されたターンには決してならない。そのため、
    // キュー待ちの自動化入力の後ろに来た受領も、セッションを占有しているプロンプトに属する。
    const { promptId, receipts } = attributeShellReceipts([
      input('prompt'),
      input('arun_1:input', AUTOMATION_INPUT_SOURCE),
      receipt(),
    ]);
    expect(promptId).toBe('prompt');
    expect(receipts.map((item) => item.promptId)).toEqual(['prompt']);
  });

  // 【補足】ターンが決着（turn.settled）した後の受領はどのプロンプトにも割り当てない。
  // 1 つ目の受領は 'prompt' に帰属し、2 つ目は捨てられる（receipts は 1 件だけ）。
  // また未決着のターンが無いので promptId（回復対象のパーク中ターン）は null になる。
  it('attributes a receipt behind a settled turn to no prompt at all', () => {
    const { promptId, receipts } = attributeShellReceipts([
      input('prompt'),
      receipt(),
      {
        kind: 'turn.settled',
        payload: { turnId: 'prompt' },
      } as unknown as ManagedSessionEvent,
      receipt(),
    ]);
    expect(promptId).toBeNull();
    expect(receipts.map((item) => item.promptId)).toEqual(['prompt']);
  });
});

// 【補足】wakeDispatchOwnsInput() は「コントロールプレーンがこのウェイク入力を期限時刻に配信してくれる
// （= このプロセスはローカルタイマーを持たずに休止してよい）」かを返す。true になる条件は全て満たすとき:
//   1. ウェイク系の入力（loop 等）である
//   2. 停止済みランのメッセージではない
//   3. notBefore（実行可能になる時刻）が設定されていて、まだ未来である
//   4. まだ一度も試行されていない（projected に同じ daemonPromptId が無い）
// 呼び出し元: hosted-harness-session/session-suspension.ts。判定を誤ると、入力が二重に実行されたり
// 誰も実行しないまま放置されたりする。
describe('wakeDispatchOwnsInput', () => {
  const NOW = 1_000_000;
  // 【補足】既定値は「未来（NOW+1）に予定された、未試行の loop ウェイク入力」。
  // 各テストは overrides で 1 項目だけ変えて、条件を 1 つずつ崩していく。
  const input = (
    overrides: Partial<PendingSessionInput> = {},
  ): PendingSessionInput => ({
    inputId: 'loop:wakeup',
    turnId: 'loop:wakeup',
    source: 'loop',
    sequence: 1,
    contentRef: undefined,
    notBefore: NOW + 1,
    ...overrides,
  });

  // 【補足】別のターン（another-turn）の試行履歴は無関係なので、この入力は未試行のまま扱われ true。
  it('owns a deferred, unattempted wake input', () => {
    expect(
      wakeDispatchOwnsInput(
        {},
        input(),
        [{ daemonPromptId: 'another-turn' }],
        NOW,
      ),
    ).toBe(true);
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。各行は
  // [説明, session, 入力, projected] で、どれも条件 1〜4 のいずれかを満たさないため false
  // （= 常駐セッション側の通常の実行・回復手順に任せる）になることを確認する。
  // テスト名の %s には各行の先頭の説明文字列が埋め込まれる。
  it.each<
    [
      string,
      { messagesStopped?: boolean },
      PendingSessionInput,
      Array<{ daemonPromptId?: string }>,
    ]
  >([
    ['a non-wake input', {}, input({ source: 'hosted-harness' }), []],
    [
      "a stopped run's message",
      { messagesStopped: true },
      input({ source: SESSION_MESSAGE_INPUT_SOURCE }),
      [],
    ],
    ['an immediate input', {}, input({ notBefore: null }), []],
    ['an input due now', {}, input({ notBefore: NOW }), []],
    ['an attempted input', {}, input(), [{ daemonPromptId: 'loop:wakeup' }]],
  ])('leaves %s to the resident Session', (_, session, pending, projected) => {
    expect(wakeDispatchOwnsInput(session, pending, projected, NOW)).toBe(false);
  });
});

describe('settleCancelledHookTurn', () => {
  // A parked pre-tool turn: the prompt's assistant message committed its
  // tool call, then a PreToolUse evaluation fence parked the turn.
  //
  // 日本語
  // ツール実行前でパークしたターン: プロンプトのアシスタントメッセージがツール呼び出し（tool call）を
  // コミットした後、PreToolUse Hook の評価フェンス（fence: 評価が終わるまで先へ進ませない関門）で
  // ターンがパークした状態。
  // 【補足】このスタブの構成:
  //   - blocked: true … セッションがリカバリーブロック中（settleCancelledHookTurn の処理対象になる前提条件）
  //   - events … 'prompt' の入力受理（seq 5）と、モデル出力がコミット済み（output_committed）の試行（seq 6）
  //   - harnessRunAuthorization … チェックポイントが model_output_committed（モデル出力後 = pre-tool 側）
  //   - sink.project … write_file を呼ぶ functionCall（id: call-0）を含むアシスタントメッセージ
  //   - records / read … 引数で差し替えられる Hook 実行レコードと、リソース読み取りのモック
  const preToolParkedSession = (
    records: unknown[],
    read: (ref: unknown) => Promise<Buffer>,
  ) => {
    const events = [
      {
        kind: 'input.accepted',
        sequence: 5,
        payload: { turnId: 'prompt', source: 'hosted-harness' },
      } as unknown as ManagedSessionEvent,
      {
        kind: 'model.attempt',
        sequence: 6,
        payload: { attemptId: 'attempt-1', state: 'output_committed' },
      } as unknown as ManagedSessionEvent,
    ];
    return {
      blocked: true,
      hooks: { hasPendingOperations: false },
      managed: {
        authority: {
          committedSequence: 6,
          sessionHeader: { sessionKey: { sessionId: 's' } },
          eventsInSequenceRange: () => events,
          extensionRecordsInDomain: () => records,
          domainRecord: () => undefined,
          harnessRunAuthorization: async () => ({
            status: 'runnable',
            checkpoint: { continuation: { phase: 'model_output_committed' } },
          }),
        },
        resources: { read },
        sink: {
          project: async () => [
            {
              daemonPromptId: 'prompt',
              type: 'assistant',
              uuid: 'u-assistant',
              model: 'test-model',
              message: {
                parts: [
                  {
                    functionCall: {
                      id: 'call-0',
                      name: 'write_file',
                      args: {},
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    } as unknown as Parameters<typeof settleCancelledHookTurn>[0];
  };

  // 【補足】決着済み（settled）の PreToolUse Hook 実行レコードを作るヘルパー。
  // occurrenceId は「どのターンのどのツール呼び出しに対する Hook か」を表す ID
  // （hostedHookOccurrenceId(イベント名, 'プロンプトID:呼び出しID') で生成）。
  // resultRef/inputRef/planRef は永続化リソースへの参照で、本文は resources.read() で読む。
  // テストではこの read のモックを差し替えて、結果やリソース欠落をシミュレートする。
  const settledPreToolRecord = (occurrenceId: string, resourceId: string) => {
    const resultRef = {
      resourceId,
      kind: 'managed-hook-result',
      schemaVersion: 1,
      byteLength: 2,
      digest: 'b'.repeat(64),
    };
    const record = {
      hookExecutionId: occurrenceId,
      occurrenceId,
      runtimeSessionId: 'runtime-1',
      registrationId: 'registration-1',
      eventName: HookEventName.PreToolUse,
      ordinal: 1,
      hookId: 'hook-1',
      planRef: {
        ...resultRef,
        resourceId: `${resourceId}-plan`,
        kind: 'managed-hook-plan',
      },
      inputRef: {
        ...resultRef,
        resourceId: `${resourceId}-input`,
        kind: 'managed-hook-input',
      },
      resultRef,
      onceKey: null,
      cancelRequested: false,
      run: {
        state: 'settled',
        reason: null,
        definition: {
          definitionId: 'catalog',
          definitionRevision: 1,
          definitionDigest: 'a'.repeat(64),
        },
        executionCallId: null,
        effectId: occurrenceId,
        dispatchId: null,
        deliveryId: null,
        execution: 'settled',
        runtime: null,
        delivery: null,
      },
    };
    return { record, resultRef };
  };

  it('does not read a settled PreToolUse result from an unrelated earlier occurrence', async () => {
    const { record, resultRef } = settledPreToolRecord(
      hostedHookOccurrenceId(HookEventName.PreToolUse, 'earlier-prompt:call-9'),
      'r-unrelated',
    );
    const read = vi.fn(async () => Buffer.from('{}'));
    const session = preToolParkedSession([{ record }], read);
    await settleCancelledHookTurn(session);
    // The in-memory occurrence filter runs ahead of any durable read, so a
    // record that cannot match this turn never pays a resources.read —
    // pre-filter this read fired once per historical record per pass.
    //
    // 日本語
    // メモリ上の occurrence フィルターが永続ストアの読み取りより先に走るので、このターンと一致し得ない
    // レコードが resources.read のコストを払うことはない。フィルター導入前は、この読み取りが
    // 1 回のパスごとに過去レコード 1 件につき 1 回発生していた。
    // 【補足】レコードは 'earlier-prompt:call-9'（別のターン）向けなので無関係。性能（不要な I/O）の回帰を防ぐ検証。
    expect(read).not.toHaveBeenCalledWith(resultRef);
    expect(read).not.toHaveBeenCalled();
    // The unrelated record is no fence: the parked turn stays parked.
    // （無関係なレコードはフェンスではないので、パーク中のターンはパークしたまま。）
    expect(session.blocked).toBe(true);
  });

  // 【補足】結果リソースが消えていて読めない（ManagedSessionRecordError）場合、例外で処理全体を
  // 失敗させず「フェンスではない」と扱って安全側（ブロック維持）に倒すことを検証する。
  it('treats an unreadable settled PreToolUse result as no fence', async () => {
    const { record } = settledPreToolRecord(
      hostedHookOccurrenceId(HookEventName.PreToolUse, 'prompt:call-0'),
      'r-gone',
    );
    const read = vi.fn(async () => {
      throw new ManagedSessionRecordError('resource gone');
    });
    const session = preToolParkedSession([{ record }], read);
    // One missing result resource on any historical record must not reject
    // the pass — the open route has no arm for that throw.
    //
    // 日本語
    // 過去レコードのどれか 1 つの結果リソースが欠けているだけで、このパスを reject（失敗）させては
    // ならない。セッションを開くルート（open route）にはその例外を処理する分岐が無いため。
    await expect(settleCancelledHookTurn(session)).resolves.toBeUndefined();
    expect(session.blocked).toBe(true);
  });

  // 【補足】結果には notStarted（ランタイムが「コールバックは開始されていない」と証明した印）があるが、
  // 「どのターン・どのツールの Hook か」を示す入力リソースが読めないケース。帰属を証明できないので
  // 一致扱いにせず、ブロックを維持することを確認する。
  it('treats an unreadable settled PreToolUse input as no fence', async () => {
    const { record, resultRef } = settledPreToolRecord(
      hostedHookOccurrenceId(HookEventName.PreToolUse, 'prompt:call-0'),
      'r-input',
    );
    const read = vi.fn(async (ref: unknown) => {
      if ((ref as { resourceId?: string }).resourceId === resultRef.resourceId)
        return Buffer.from(
          '{"outcome":"timeout","duration":0,"notStarted":true}',
        );
      throw new ManagedSessionRecordError('resource gone');
    });
    const session = preToolParkedSession([{ record }], read);
    // The result read proves the fence, then the input read that would
    // attribute it to the parked turn fails: the record must be skipped,
    // never rejecting the pass and never counting as a match.
    //
    // 日本語
    // 結果の読み取りでフェンスであることは証明できたが、その後のパーク中ターンへ帰属させるための
    // 入力の読み取りが失敗する。このレコードはスキップしなければならず、パスを reject させることも、
    // 一致として数えることもしてはならない。
    await expect(settleCancelledHookTurn(session)).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: 'r-input-input' }),
    );
    expect(session.blocked).toBe(true);
  });

  // 【補足】ここから 3 つのテストは「本当にコールバックが実行された」受領では turn を cancelled で
  // 閉じないことを検証する。Hook が実際に走っていた（副作用があり得る）のにキャンセル扱いにすると、
  // 実行済みの作業を「無かったこと」にしてしまうため。判定の決め手は結果 JSON の notStarted マーカー。
  // write（sink への turn_result 書き込み）が呼ばれず、blocked が true のままであることで確認する。
  it('does not settle a turn on a genuine callback-phase timeout receipt', async () => {
    const { record, resultRef } = settledPreToolRecord(
      hostedHookOccurrenceId(HookEventName.PreToolUse, 'prompt:call-0'),
      'r-real',
    );
    const read = vi.fn(async (ref: unknown) => {
      if ((ref as { resourceId?: string }).resourceId === resultRef.resourceId)
        // A callback that ran and timed out at its own deadline carries no
        // notStarted marker; only the Runtime's proven non-execution
        // receipts carry it.
        // （実行されて自身の期限でタイムアウトしたコールバックには notStarted マーカーが無い。
        //   マーカーを持つのは、ランタイムが「実行していない」と証明した受領だけ。）
        return Buffer.from(
          '{"outcome":"timeout","duration":5000,"error":"Managed hook execution failed."}',
        );
      // 【補足】結果以外（＝入力リソース）の読み取りでは、このターン（prompt / call-0）向けの Hook 入力を返す。
      return Buffer.from(
        '{"prompt_id":"prompt","tool_use_id":"call-0","tool_name":"write_file"}',
      );
    });
    const session = preToolParkedSession([{ record }], read);
    const write = vi.fn();
    // 【補足】スタブの sink に write を後付けして、turn_result が書かれたかを観察する。
    (session.managed.sink as unknown as { write: typeof write }).write = write;
    await settleCancelledHookTurn(session);
    // The receipt proves the callback ran: nothing is certified cancelled,
    // so no turn_result is written and the recovery barrier stays latched.
    // （受領がコールバックの実行を証明しているので、キャンセル済みと認定できるものは無い。
    //   よって turn_result は書かれず、リカバリーの関門（barrier）は掛かったままになる。）
    expect(write).not.toHaveBeenCalled();
    expect(session.blocked).toBe(true);
  });

  // 【補足】state が cancelled のレコードでも、結果に notStarted が無ければ「実行後にキャンセルされた」
  // とみなし、ターンを閉じないことを確認する。
  it('does not settle a turn on a genuine callback-phase cancelled receipt', async () => {
    const { record, resultRef } = settledPreToolRecord(
      hostedHookOccurrenceId(HookEventName.PreToolUse, 'prompt:call-0'),
      'r-ran',
    );
    const cancelledRecord = {
      ...record,
      run: { ...record.run, state: 'cancelled' },
    };
    const read = vi.fn(async (ref: unknown) => {
      if ((ref as { resourceId?: string }).resourceId === resultRef.resourceId)
        // A callback cancelled after it ran carries no notStarted marker;
        // only the Runtime's proven non-execution receipts carry it.
        // （実行後にキャンセルされたコールバックには notStarted マーカーが無い。
        //   マーカーを持つのは、ランタイムが「実行していない」と証明した受領だけ。）
        return Buffer.from(
          '{"outcome":"cancelled","duration":3000,"error":"Hook execution cancelled."}',
        );
      return Buffer.from(
        '{"prompt_id":"prompt","tool_use_id":"call-0","tool_name":"write_file"}',
      );
    });
    const session = preToolParkedSession([{ record: cancelledRecord }], read);
    const write = vi.fn();
    (session.managed.sink as unknown as { write: typeof write }).write = write;
    await settleCancelledHookTurn(session);
    // The receipt proves the callback ran: nothing is certified cancelled,
    // so no turn_result is written and the recovery barrier stays latched.
    // （受領がコールバックの実行を証明しているので、キャンセル済みと認定できるものは無く、
    //   turn_result は書かれず、リカバリーの関門は掛かったまま。）
    expect(write).not.toHaveBeenCalled();
    expect(session.blocked).toBe(true);
  });

  // 【補足】duration: 0 のように「一見すると未実行の再発行（republish）受領と同じ形」でも、
  // notStarted マーカーが無ければ実行済みとして扱うことを確認する境界ケース。
  // duration で判定する実装に退行すると、このテストが失敗する。
  it('does not settle a turn on a cancelled receipt whose callback ran inside its own millisecond', async () => {
    const { record, resultRef } = settledPreToolRecord(
      hostedHookOccurrenceId(HookEventName.PreToolUse, 'prompt:call-0'),
      'r-fast',
    );
    const cancelledRecord = {
      ...record,
      run: { ...record.run, state: 'cancelled' },
    };
    const read = vi.fn(async (ref: unknown) => {
      if ((ref as { resourceId?: string }).resourceId === resultRef.resourceId)
        // A callback dispatched and cancelled inside its own starting
        // millisecond publishes the republish's exact shape minus the
        // marker: millisecond wall clock cannot tell the two apart, so the
        // missing marker is the only thing keeping this certified as real
        // work.
        // （開始したのと同じミリ秒の中でディスパッチされキャンセルされたコールバックは、マーカーが
        //   無いことを除けば再発行受領とまったく同じ形を公開する。ミリ秒精度の壁時計では両者を区別
        //   できないので、マーカーが無いことだけが、これを実際の作業として認定する根拠になる。）
        return Buffer.from(
          '{"outcome":"cancelled","duration":0,"error":"Managed hook execution failed."}',
        );
      return Buffer.from(
        '{"prompt_id":"prompt","tool_use_id":"call-0","tool_name":"write_file"}',
      );
    });
    const session = preToolParkedSession([{ record: cancelledRecord }], read);
    const write = vi.fn();
    (session.managed.sink as unknown as { write: typeof write }).write = write;
    await settleCancelledHookTurn(session);
    // No marker, no fence: nothing is certified cancelled, so no
    // turn_result is written and the recovery barrier stays latched.
    // （マーカーが無ければフェンスではない。キャンセル済みと認定できるものは無く、
    //   turn_result は書かれず、リカバリーの関門は掛かったまま。）
    expect(write).not.toHaveBeenCalled();
    expect(session.blocked).toBe(true);
  });

  // 【補足】モデル呼び出し前（pre-model）側のケース。InstructionsLoaded Hook（指示ファイル読み込み時の
  // Hook）のレコードが未実行（notStarted）でも、その入力リソースが読めずパーク中ターンへの帰属を
  // 証明できないなら、例外にせずフェンスでないとみなしてブロックを維持することを検証する。
  it('treats an unreadable InstructionsLoaded input of the parked turn as no fence', async () => {
    const hookExecutionId = 'hook-instructions';
    const resultRef = {
      resourceId: 'r-result',
      kind: 'managed-hook-result',
      schemaVersion: 1,
      byteLength: 2,
      digest: 'b'.repeat(64),
    };
    const record = {
      hookExecutionId,
      occurrenceId: hostedHookOccurrenceId(
        HookEventName.InstructionsLoaded,
        `prompt:native:${'c'.repeat(64)}:0`,
      ),
      runtimeSessionId: 'runtime-1',
      registrationId: 'registration-1',
      eventName: HookEventName.InstructionsLoaded,
      ordinal: 1,
      hookId: 'hook-1',
      planRef: {
        ...resultRef,
        resourceId: 'r-plan',
        kind: 'managed-hook-plan',
      },
      inputRef: {
        ...resultRef,
        resourceId: 'r-input',
        kind: 'managed-hook-input',
      },
      resultRef,
      onceKey: null,
      cancelRequested: false,
      run: {
        state: 'settled',
        reason: null,
        definition: {
          definitionId: 'catalog',
          definitionRevision: 1,
          definitionDigest: 'a'.repeat(64),
        },
        executionCallId: null,
        effectId: hookExecutionId,
        dispatchId: null,
        deliveryId: null,
        execution: 'settled',
        runtime: null,
        delivery: null,
      },
    };
    const events = [
      {
        kind: 'input.accepted',
        sequence: 5,
        payload: { turnId: 'prompt', source: 'hosted-harness' },
      } as unknown as ManagedSessionEvent,
      // The record's creation commit inside the parked turn: what admits a
      // republished InstructionsLoaded fence, which can never carry
      // cancelRequested, ahead of any durable read.
      //
      // 日本語
      // パーク中ターンの中で、このレコードが作成されたコミット。cancelRequested を決して持てない
      // 再発行済みの InstructionsLoaded フェンスを、永続ストアを読む前に候補として受け入れる根拠になる。
      {
        kind: 'domain.committed',
        sequence: 6,
        payload: { domain: 'hook_execution', operationId: hookExecutionId },
      } as unknown as ManagedSessionEvent,
    ];
    const read = vi.fn(async (ref: unknown) => {
      if ((ref as { resourceId?: string }).resourceId === 'r-result')
        return Buffer.from(
          '{"outcome":"timeout","duration":0,"notStarted":true}',
        );
      throw new ManagedSessionRecordError('resource gone');
    });
    const session = {
      blocked: true,
      hooks: { hasPendingOperations: false },
      managed: {
        authority: {
          committedSequence: 6,
          sessionHeader: { sessionKey: { sessionId: 's' } },
          eventsInSequenceRange: () => events,
          extensionRecordsInDomain: () => [{ record }],
        },
        resources: { read },
        sink: { project: async () => [] },
      },
    } as unknown as Parameters<typeof settleCancelledHookTurn>[0];
    await expect(settleCancelledHookTurn(session)).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: 'r-input' }),
    );
    expect(session.blocked).toBe(true);
  });

  // 【補足】ここから 2 つは中断シグナル（AbortSignal）の検証。turn.ts は期限付きの
  // AbortController を渡して settleCancelledHookTurn を呼ぶので、既に abort 済みのシグナルなら
  // スキャンを途中で打ち切って abort の reason をそのまま reject すること、そして finally で
  // 排他フラグ hooksBusy が必ず false に戻ること（戻らないと以後の Hook 処理が永久に止まる）を確認する。
  it('aborts the pre-model scan when the reconcile signal fires', async () => {
    const reason = new Error('The Hook reconciliation deadline expired.');
    const aborted = new AbortController();
    aborted.abort(reason);
    const session = {
      blocked: true,
      hooks: { hasPendingOperations: false },
      managed: {
        authority: {
          committedSequence: 5,
          sessionHeader: { sessionKey: { sessionId: 's' } },
          eventsInSequenceRange: () => [
            {
              kind: 'input.accepted',
              sequence: 5,
              payload: { turnId: 'prompt', source: 'hosted-harness' },
            } as unknown as ManagedSessionEvent,
          ],
          // The record body is never parsed: the abort lands first.
          // （レコード本体は解析されない。先に abort が効くため。空オブジェクトでも問題にならない。）
          extensionRecordsInDomain: () => [{ record: {} }],
        },
        resources: { read: async () => Buffer.from('{}') },
        sink: { project: async () => [] },
      },
    } as unknown as Parameters<typeof settleCancelledHookTurn>[0];
    await expect(settleCancelledHookTurn(session, aborted.signal)).rejects.toBe(
      reason,
    );
    expect(session.hooksBusy).toBe(false);
  });

  it('aborts the pre-tool scan when the reconcile signal fires', async () => {
    const reason = new Error('The prompting client disconnected.');
    const aborted = new AbortController();
    aborted.abort(reason);
    const { record } = settledPreToolRecord(
      hostedHookOccurrenceId(HookEventName.PreToolUse, 'earlier-prompt:call-9'),
      'r-unrelated',
    );
    const read = vi.fn(async () => Buffer.from('{}'));
    const session = preToolParkedSession([{ record }], read);
    await expect(settleCancelledHookTurn(session, aborted.signal)).rejects.toBe(
      reason,
    );
    expect(session.hooksBusy).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  // 【補足】settleCancelledHookTurn は「未決着のターンがちょうど 1 件」のときだけ処理を進める。
  // キュー待ちのモニター通知（まだ一度も実行されていない）を未決着ターンとして数えてしまうと
  // 2 件になって早期 return し、Hook 実行レコードのスキャン（extensionRecordsInDomain('hook_execution')）
  // まで到達しない。スキャンが呼ばれたことで、通知が数から除外されたことを間接的に確かめている。
  it('does not count a queued monitor notification toward the parked turn', async () => {
    const events = [
      {
        kind: 'input.accepted',
        sequence: 5,
        payload: { turnId: 'prompt', source: 'hosted-harness' },
      } as unknown as ManagedSessionEvent,
      {
        kind: 'input.accepted',
        sequence: 7,
        payload: { turnId: 'monitor:1:notify:1', source: 'monitor' },
      } as unknown as ManagedSessionEvent,
    ];
    const extensionRecordsInDomain = vi.fn(() => []);
    const session = {
      blocked: true,
      hooks: { hasPendingOperations: false },
      managed: {
        authority: {
          committedSequence: 7,
          sessionHeader: { sessionKey: { sessionId: 's' } },
          eventsInSequenceRange: () => events,
          extensionRecordsInDomain,
        },
        resources: { read: async () => Buffer.from('{}') },
        sink: { project: async () => [] },
      },
    } as unknown as Parameters<typeof settleCancelledHookTurn>[0];
    await settleCancelledHookTurn(session);
    // The monitor input is never its own parked Turn, so the sole pending
    // turn is the prompt itself and the Hook execution scan actually ran
    // — with the notification counted, the early none-of-one exit would
    // leave this hook turn wedged forever.
    //
    // 日本語
    // モニター入力はそれ自体がパークしたターンになることはないので、唯一の保留ターンはプロンプト自身であり、
    // Hook 実行のスキャンが実際に走った。もし通知も数えていたら「1 件中 0 件（none-of-one）」の早期終了で、
    // この Hook ターンは永久に詰まった（wedged）ままになっていた。
    expect(extensionRecordsInDomain).toHaveBeenCalledWith('hook_execution');
  });

  it('does not count a queued automation input toward the parked turn', async () => {
    const events = [
      {
        kind: 'input.accepted',
        sequence: 5,
        payload: { turnId: 'prompt', source: 'hosted-harness' },
      } as unknown as ManagedSessionEvent,
      {
        kind: 'input.accepted',
        sequence: 7,
        payload: { turnId: 'arun_1:input', source: AUTOMATION_INPUT_SOURCE },
      } as unknown as ManagedSessionEvent,
    ];
    const extensionRecordsInDomain = vi.fn(() => []);
    const session = {
      blocked: true,
      hooks: { hasPendingOperations: false },
      managed: {
        authority: {
          committedSequence: 7,
          sessionHeader: { sessionKey: { sessionId: 's' } },
          eventsInSequenceRange: () => events,
          extensionRecordsInDomain,
        },
        resources: { read: async () => Buffer.from('{}') },
        sink: { project: async () => [] },
      },
    } as unknown as Parameters<typeof settleCancelledHookTurn>[0];
    await settleCancelledHookTurn(session);
    // Same arithmetic as the monitor notification: the queued automation
    // input is nobody's parked turn, so the prompt is the sole pending one.
    // （モニター通知と同じ計算: キュー待ちの自動化入力は誰のパークターンでもないので、
    //   プロンプトが唯一の保留ターンになる。）
    expect(extensionRecordsInDomain).toHaveBeenCalledWith('hook_execution');
  });

  it('settles a monitor wake that already started and parks', async () => {
    // A wake that started — the projection holds its records — and then
    // parked are its own settled owner: the cancelled settle must act.
    //
    // 日本語
    // 開始済みで（投影 projection にそのレコードがある）その後パークしたウェイクは、それ自身が決着の
    // 持ち主になる。よって cancelled での決着処理はこれを対象にしなければならない。
    // 【補足】sink.project が daemonPromptId 'monitor:1:notify:1' を返す＝試行済みであることを表している。
    const events = [
      {
        kind: 'input.accepted',
        sequence: 7,
        payload: { turnId: 'monitor:1:notify:1', source: 'monitor' },
      } as unknown as ManagedSessionEvent,
    ];
    const extensionRecordsInDomain = vi.fn(() => []);
    const session = {
      blocked: true,
      hooks: { hasPendingOperations: false },
      managed: {
        authority: {
          committedSequence: 8,
          sessionHeader: { sessionKey: { sessionId: 's' } },
          eventsInSequenceRange: () => events,
          extensionRecordsInDomain,
        },
        resources: { read: async () => Buffer.from('{}') },
        sink: {
          project: async () => [{ daemonPromptId: 'monitor:1:notify:1' }],
        },
      },
    } as unknown as Parameters<typeof settleCancelledHookTurn>[0];
    await settleCancelledHookTurn(session);
    // Once the wake ran, its turn parks exactly like a prompt's: the
    // cancelled settle must own it, or the Session stays blocked and every
    // later prompt answers hosted_turn_recovery_required.
    //
    // 日本語
    // ウェイクが一度実行されると、そのターンはプロンプトとまったく同じようにパークする。cancelled の決着処理が
    // それを引き受けなければ、セッションはブロックされたままになり、以後のすべてのプロンプトが
    // hosted_turn_recovery_required（ターン回復が必要）で応答されてしまう。
    expect(extensionRecordsInDomain).toHaveBeenCalledWith('hook_execution');
  });
});
