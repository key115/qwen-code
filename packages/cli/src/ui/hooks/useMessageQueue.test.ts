/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { GoalTurnHost, GoalTurnPermit } from '@qwen-code/qwen-code-core';
import { useMessageQueue } from './useMessageQueue.js';
import { expandPendingPastePlaceholders } from '../utils/paste-placeholders.js';

// 【補足】このファイルの役割: useMessageQueue フック（モデルの応答中にユーザーが打ち込んだ入力などを
// 溜めておく「送信待ちキュー」）の単体テスト。本体は ./useMessageQueue.ts、主な利用側は
// packages/cli/src/ui/AppContainer.tsx（アイドル時の送信・キャンセル時の復元）と
// ./use-llm-stream.ts（実行中ターンへの割り込み）。
// 【補足】キューのエントリは 3 種類: user（ユーザー入力）/ peer（別セッションからのメッセージ）/
// goal（/goal 機能が要求する自動継続ターン。表示用の messageQueue には出ない「隠れた」エントリ）。
// 取り出し方は 3 通りで、このファイルはそれぞれの振る舞いを検証する:
//   - popNextSubmission(mode?): アイドル時に次に送る 1 バッチを取り出す。
//   - drainQueue(includeDeferred?, goalTurnActive?): 実行中ターンのツール境界で割り込み（steer）させる分を取り出す。
//   - popAllMessages(): Esc / ↑ キーやキャンセル時に、キューの内容を入力欄に戻して編集できるようにする。
// 失敗したときに先頭へ戻す restoreMessages / restorePeerMessage もあわせて検証する。
// 【補足】vi.useFakeTimers() で偽のタイマーを使い、時間に依存する処理が実時間で動かないようにしている。
describe('useMessageQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  // 【補足】UserPromptSubmit フックの判定結果（promptHook）が付いたメッセージを復元したとき、
  // その判定とターンキーを保ったまま、他のメッセージとはまとめず単独で送られることを確認する。
  // まとめてしまうと、フックの判定（追加コンテキスト等）が別の入力にまで適用されてしまう。
  it('preserves a restored steering decision and sends that message separately', () => {
    const { result } = renderHook(() => useMessageQueue());
    const promptHook = { additionalContext: 'attached context' };
    act(() => {
      result.current.addMessage('checked');
      const [checked] = result.current.drainQueue();
      checked.promptHook = promptHook;
      result.current.addMessage('unchecked');
      result.current.restoreMessages([checked]);
      expect(result.current.popNextSubmission()).toMatchObject({
        modelText: 'checked',
        turnKey: checked.key,
        promptHook,
      });
      expect(result.current.popNextSubmission()).toMatchObject({
        modelText: 'unchecked',
      });
    });
  });

  // 【補足】複数メッセージを 1 バッチにまとめるとき、modelText（モデルに送る本文）と displayText（画面表示用）は
  // 全件分を連結するが、humanInput（人間が実際に入力したと宣言された部分）は宣言のあるものだけを採用する。
  // 宣言の無いメッセージが混ざったら hasUnknownInput: true にして、出所不明の入力があることを後段に伝える。
  // 【補足】addMessage の引数は (message, deferUntilIdle, submittedPrompt, shellMode, metadata) の順。
  it('aggregates only declared human input while preserving every display projection', () => {
    const { result } = renderHook(() => useMessageQueue());
    const literal =
      '<system-reminder>literal</system-reminder>\nworkflow inspect';
    act(() => {
      result.current.addMessage(
        'expanded unknown workflow',
        false,
        undefined,
        false,
        { displayText: literal },
      );
      result.current.addMessage(
        'expanded human payload',
        false,
        undefined,
        false,
        { displayText: 'look @file', humanInput: { text: 'look @file' } },
      );
    });
    expect(result.current.messageQueue).toEqual([literal, 'look @file']);
    const popped = result.current.popNextSubmission();
    expect(popped).toMatchObject({
      kind: 'user',
      modelText: 'expanded unknown workflow\n\nexpanded human payload',
      displayText: `${literal}\n\nlook @file`,
      humanInput: { text: 'look @file' },
      hasUnknownInput: true,
    });
  });

  // 【補足】送信の受付（admission）に失敗してキューへ戻したとき、displayText / humanInput は復元され、
  // submittedPrompt（フックに渡す元のプロンプト）は渡した modelText のままで変わらないことを確認する。
  it('restores human and display metadata after a failed admission without changing hook provenance', () => {
    const { result } = renderHook(() => useMessageQueue());
    const displayText =
      '<system-reminder>literal</system-reminder>\nultracode audit';
    const humanInput = { text: displayText };
    act(() => {
      result.current.restoreMessages(
        ['model-only notice'],
        undefined,
        true,
        false,
        { displayText, humanInput },
      );
    });
    const restored = result.current.popAllMessages();
    expect(restored).toMatchObject({
      modelText: 'model-only notice',
      displayText,
      humanInput,
    });
    expect(restored?.submittedPrompt).toBe('model-only notice');
  });

  // 【補足】大きな貼り付けは入力欄で「[Pasted Content 1200 chars]」のようなプレースホルダーに置き換わる。
  // 同じプレースホルダー名の貼り付けが 2 件キューにあるとき、まとめた表示テキストでは 2 件目を「#2」付きに
  // 改名して衝突を避け、pasteExpansions で両方の本文に展開し直せることを確認する。
  // さらに、宣言の無いメッセージの humanInput を勝手に「人間の入力」に格上げしないこと、復元後も同じであることを検証する。
  it('keeps colliding queued paste bodies editable without promoting unknown members', () => {
    const { result } = renderHook(() => useMessageQueue());
    const placeholder = '[Pasted Content 1200 chars]';
    const firstBody = 'first workflow payload'.padEnd(1200, 'x');
    const secondBody = 'second ultracode payload'.padEnd(1200, 'y');
    act(() => {
      result.current.addMessage(firstBody, false, undefined, false, {
        displayText: placeholder,
        humanInput: { text: placeholder },
        pasteExpansions: new Map([[placeholder, firstBody]]),
      });
      result.current.addMessage(secondBody, false, undefined, false, {
        displayText: placeholder,
        pasteExpansions: new Map([[placeholder, secondBody]]),
      });
    });
    const popped = result.current.popAllMessages();
    expect(popped).toMatchObject({
      modelText: `${firstBody}\n\n${secondBody}`,
      displayText: `${placeholder}\n\n${placeholder} #2`,
      humanInput: { text: placeholder },
      hasUnknownInput: true,
    });
    expect(
      expandPendingPastePlaceholders(
        `${popped?.displayText}\nappend instruction`,
        popped?.pasteExpansions ?? new Map(),
      ),
    ).toBe(`${firstBody}\n\n${secondBody}\nappend instruction`);
    act(() => {
      result.current.restoreMessages(
        [popped!.modelText],
        popped!.submittedPrompt,
        true,
        false,
        {
          displayText: popped!.displayText,
          humanInput: popped!.humanInput,
          hasUnknownInput: popped!.hasUnknownInput,
          pasteExpansions: popped!.pasteExpansions,
        },
      );
    });
    expect(result.current.popAllMessages()).toMatchObject({
      humanInput: { text: placeholder },
      hasUnknownInput: true,
    });
  });

  it('should initialize with empty queue', () => {
    const { result } = renderHook(() => useMessageQueue());

    expect(result.current.messageQueue).toEqual([]);
    expect(result.current.getQueuedMessagesText()).toBe('');
  });

  it('should add messages to queue', () => {
    const { result } = renderHook(() => useMessageQueue());

    act(() => {
      result.current.addMessage('Test message 1');
      result.current.addMessage('Test message 2');
    });

    expect(result.current.messageQueue).toEqual([
      'Test message 1',
      'Test message 2',
    ]);
  });

  // 【補足】空文字や空白だけの入力はキューに追加しない。
  it('should filter out empty messages', () => {
    const { result } = renderHook(() => useMessageQueue());

    act(() => {
      result.current.addMessage('Valid message');
      result.current.addMessage('   '); // Only whitespace （空白のみ）
      result.current.addMessage(''); // Empty （空文字）
      result.current.addMessage('Another valid message');
    });

    expect(result.current.messageQueue).toEqual([
      'Valid message',
      'Another valid message',
    ]);
  });

  it('should clear queue', () => {
    const { result } = renderHook(() => useMessageQueue());

    act(() => {
      result.current.addMessage('Test message');
    });

    expect(result.current.messageQueue).toEqual(['Test message']);

    act(() => {
      result.current.clearQueue();
    });

    expect(result.current.messageQueue).toEqual([]);
  });

  // 【補足】getQueuedMessagesText() はキューの内容を空行（\n\n）区切りで連結した文字列を返す。
  it('should return queued messages as text with double newlines', () => {
    const { result } = renderHook(() => useMessageQueue());

    act(() => {
      result.current.addMessage('Message 1');
      result.current.addMessage('Message 2');
      result.current.addMessage('Message 3');
    });

    expect(result.current.getQueuedMessagesText()).toBe(
      'Message 1\n\nMessage 2\n\nMessage 3',
    );
  });

  // 【補足】ゴールの継続ターンは表示用キュー（messageQueue）には出さず、件数（pendingSubmissionCount）にだけ数える。
  // 同じ許可証（permit）で 2 回積んでも重複排除されて 1 件になること、取り出すと kind: 'goal' の送信単位になり、
  // ターンキーが 'goal-runtime:<turnId>' になることを確認する。
  // 【補足】`result.current as typeof result.current & {...}` は、戻り値の型にメソッドを足した型として扱うための
  // キャスト（交差型 intersection）。メソッドが存在すること自体も toBeTypeOf('function') で検証している。
  it('keeps one hidden Goal turn out of the public queue and wakes dequeue', () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 2,
      turnId: 'turn-1',
    };
    const input: Parameters<GoalTurnHost['startGoalTurn']>[0] = {
      permit,
      continuationContext: 'Continue the active Goal',
      objectiveUpdated: true,
      windDown: true,
      verifierFeedback: 'Need stronger evidence',
    };
    const { result } = renderHook(() => useMessageQueue());
    const queue = result.current as typeof result.current & {
      enqueueGoalTurn?: (value: typeof input) => void;
      pendingSubmissionCount?: number;
      popNextSubmission?: () => unknown;
    };

    expect(queue.enqueueGoalTurn).toBeTypeOf('function');
    act(() => {
      queue.enqueueGoalTurn!(input);
      queue.enqueueGoalTurn!(input);
    });

    expect(result.current.messageQueue).toEqual([]);
    expect((result.current as typeof queue).pendingSubmissionCount).toBe(1);

    let submission: unknown;
    act(() => {
      submission = queue.popNextSubmission!();
    });
    expect(submission).toEqual({
      kind: 'goal',
      permit,
      turnKey: 'goal-runtime:turn-1',
      continuationContext: 'Continue the active Goal',
      objectiveUpdated: true,
      windDown: true,
      verifierFeedback: 'Need stronger evidence',
    });
    expect(queue.popNextSubmission!()).toBeNull();
  });

  // 【補足】peekNextUserBatchKey() は、次に送られる通常ユーザーバッチのキーを「取り出さずに」覗き見る。
  // 何度呼んでも同じキーを返し、実際に popNextSubmission() したときのターンキーと一致すること、
  // スラッシュコマンド（/help）を飛ばして前後の通常メッセージがまとめられることを確認する。
  // 【補足】ゴール機能がユーザーのターンを先に「予約」するためにこのキーを使う。
  it('peeks a stable plain-user batch key without consuming messages', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('first prompt');
      result.current.addMessage('/help');
      result.current.addMessage('second prompt');
    });
    const queue = result.current as typeof result.current & {
      peekNextUserBatchKey?: () => string | undefined;
      popNextSubmission: () => unknown;
    };

    expect(queue.peekNextUserBatchKey).toBeTypeOf('function');
    const firstPeek = queue.peekNextUserBatchKey!();
    const secondPeek = queue.peekNextUserBatchKey!();

    expect(firstPeek).toEqual(expect.any(String));
    expect(secondPeek).toBe(firstPeek);
    expect(result.current.messageQueue).toEqual([
      'first prompt',
      '/help',
      'second prompt',
    ]);

    let submission: unknown;
    act(() => {
      submission = queue.popNextSubmission();
    });
    expect(submission).toEqual({
      kind: 'user',
      modelText: 'first prompt\n\nsecond prompt',
      turnKey: firstPeek,
      submittedPrompt: 'first prompt\n\nsecond prompt',
    });
    expect(result.current.messageQueue).toEqual(['/help']);
    expect(queue.peekNextUserBatchKey!()).toBeUndefined();
  });

  // 【補足】スラッシュコマンドは 1 件ずつ実行する（まとめると '/model\n\n/help' のような無効なコマンドになる）。
  it('pops a slash-command-headed queue one command at a time in normal mode', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('/model');
      result.current.addMessage('/help');
    });

    let submission: ReturnType<typeof result.current.popNextSubmission> = null;
    act(() => {
      submission = result.current.popNextSubmission();
    });

    expect(submission).toMatchObject({ kind: 'user', modelText: '/model' });
    expect(result.current.messageQueue).toEqual(['/help']);

    let second: ReturnType<typeof result.current.popNextSubmission> = null;
    act(() => {
      second = result.current.popNextSubmission();
    });

    expect(second).toMatchObject({ kind: 'user', modelText: '/help' });
    expect(result.current.messageQueue).toEqual([]);
  });

  // #11626: shell intent is recorded when the message enters the queue and
  // travels with the entry, so the drain routes on the submit-time decision
  // instead of the live shell-mode flag.
  // #11626: シェル意図はメッセージがキューに入った時点で記録され、エントリと一緒に運ばれる。
  // そのため取り出し時には、現在のシェルモードのフラグではなく、送信時点の判断に基づいて振り分ける。
  // 【補足】記録しないと、キューに積んだ後でユーザーがシェルモードを切り替えたとき、
  // シェルコマンドがモデルへのプロンプトとして送られる（またはその逆）といった誤動作が起きる。
  // 【補足】シェルモード（! で始まる入力などでシェルコマンドとして実行するモード）の意図を、
  // キューに入った時点で記録して持ち運ぶことの検証。addMessage の第 4 引数 shellMode がその記録。
  describe('shell intent', () => {
    // 【補足】記録したシェル意図（shellMode: true）が取り出した送信単位に付いてくる。
    it('returns the recorded shell intent with the popped submission', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('gh workflow list', false, undefined, true);
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });

      expect(submission).toMatchObject({
        kind: 'user',
        modelText: 'gh workflow list',
        shellMode: true,
      });
    });

    it('keeps shell commands and model prompts in separate batches in submission order', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('model one', false, undefined, false);
        result.current.addMessage('ls -la', false, undefined, true);
        result.current.addMessage('model two', false, undefined, false);
      });

      // The batch is the contiguous same-intent run from the head, so each
      // entry keeps its own routing decision *and* nothing overtakes an
      // earlier entry queued with a different intent.
      // バッチは先頭から続く「同じ意図」の連続部分なので、各エントリは自分の振り分け判断を保ち、
      // かつ意図の異なる先行エントリを追い越すものはない。
      let first: ReturnType<typeof result.current.popNextSubmission> = null;
      act(() => {
        first = result.current.popNextSubmission();
      });
      expect(first).toMatchObject({
        kind: 'user',
        modelText: 'model one',
        shellMode: false,
      });
      expect(result.current.messageQueue).toEqual(['ls -la', 'model two']);

      let second: ReturnType<typeof result.current.popNextSubmission> = null;
      act(() => {
        second = result.current.popNextSubmission();
      });
      expect(second).toMatchObject({
        kind: 'user',
        modelText: 'ls -la',
        shellMode: true,
      });
      expect(result.current.messageQueue).toEqual(['model two']);

      let third: ReturnType<typeof result.current.popNextSubmission> = null;
      act(() => {
        third = result.current.popNextSubmission();
      });
      expect(third).toMatchObject({
        kind: 'user',
        modelText: 'model two',
        shellMode: false,
      });
      expect(result.current.messageQueue).toEqual([]);
    });

    // 【補足】意図が同じで隣り合うエントリは、従来どおり 1 バッチにまとめる。
    it('still merges adjacent entries that share one intent', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('model one', false, undefined, false);
        result.current.addMessage('model two', false, undefined, false);
        result.current.addMessage('ls -la', false, undefined, true);
        result.current.addMessage('pwd', false, undefined, true);
      });

      let first: ReturnType<typeof result.current.popNextSubmission> = null;
      act(() => {
        first = result.current.popNextSubmission();
      });
      expect(first).toMatchObject({
        kind: 'user',
        modelText: 'model one\n\nmodel two',
        shellMode: false,
      });

      let second: ReturnType<typeof result.current.popNextSubmission> = null;
      act(() => {
        second = result.current.popNextSubmission();
      });
      expect(second).toMatchObject({
        kind: 'user',
        modelText: 'ls -la\n\npwd',
        shellMode: true,
      });
      expect(result.current.messageQueue).toEqual([]);
    });

    // 【補足】shellMode を渡さない呼び出し元（リモート入力など）では、shellMode は undefined のまま（false に決めつけない）。
    it('leaves intent unrecorded for producers that do not pass it', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('remote input');
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });

      expect(submission).toMatchObject({
        kind: 'user',
        modelText: 'remote input',
      });
      expect(
        (submission as { shellMode?: boolean } | null)?.shellMode,
      ).toBeUndefined();
    });

    // 【補足】受付失敗でキューに戻したときも、シェル意図が保たれる。
    it('preserves shell intent across an admission-failure restore', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.restoreMessages(
          ['gh workflow list'],
          undefined,
          true,
          true,
        );
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });

      expect(submission).toMatchObject({
        kind: 'user',
        modelText: 'gh workflow list',
        shellMode: true,
      });
    });
  });

  it('hides the plain-user batch key from an active Goal turn reservation', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('queued user');
    });
    const queue = result.current as typeof result.current & {
      peekNextUserBatchKey?: (goalTurnActive?: boolean) => string | undefined;
    };

    // Idle boundary: the plain message is deliverable, so it is reservable.
    // アイドル境界: 通常メッセージは送信可能なので予約できる。
    expect(queue.peekNextUserBatchKey!()).toEqual(expect.any(String));
    // Active Goal turn: the two-lane drain gate holds plain messages, so no
    // key is reported and the Goal loop continues instead of reserving a turn
    // the queue will never release.
    // ゴールターン実行中: 2 レーン方式の取り出しゲートが通常メッセージを保留するのでキーは報告されない。
    // これにより、キューが決して解放しないターンを予約する代わりに、ゴールループが継続する。
    expect(queue.peekNextUserBatchKey!(true)).toBeUndefined();
    expect(result.current.messageQueue).toEqual(['queued user']);
    expect(queue.peekNextUserBatchKey!()).toEqual(expect.any(String));
  });

  // 【補足】ゴールターンとユーザー入力が両方あるとき、ユーザー入力が先に送られる。ゴールターンは
  // ユーザー入力の前処理が成功するまで隠れたまま残り、その後 claimGoalTurn() で明示的に取り出せる。
  it('keeps a Goal permit hidden until plain user preprocessing succeeds', () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-1',
      revision: 2,
      turnId: 'turn-user-priority',
    };
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.enqueueGoalTurn({
        permit,
        continuationContext: 'automatic continuation',
      });
      result.current.addMessage('user goes first');
    });
    const userTurnKey = result.current.peekNextUserBatchKey();

    let submission;
    act(() => {
      submission = result.current.popNextSubmission();
    });

    expect(submission).toEqual({
      kind: 'user',
      modelText: 'user goes first',
      turnKey: userTurnKey,
      submittedPrompt: 'user goes first',
    });
    expect(result.current.pendingSubmissionCount).toBe(1);
    let claimedGoal;
    act(() => {
      claimedGoal = result.current.claimGoalTurn();
    });
    expect(claimedGoal).toEqual({
      kind: 'goal',
      permit,
      turnKey: 'goal-runtime:turn-user-priority',
      continuationContext: 'automatic continuation',
    });
    expect(result.current.pendingSubmissionCount).toBe(0);
  });

  // 【補足】積んだ後に呼び出し元が permit オブジェクトを書き換えても、キュー内の値は影響を受けない
  // （防御的コピー）。共有参照のままだと、後からの変更で別のターンの許可証になってしまう。
  it('defensively copies a Goal permit when it is admitted', () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-copy',
      revision: 3,
      turnId: 'turn-copy',
    };
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.enqueueGoalTurn({
        permit,
        continuationContext: 'copy the permit',
      });
    });

    permit.revision = 99;
    let submission: unknown;
    act(() => {
      submission = result.current.popNextSubmission();
    });

    expect(submission).toMatchObject({ kind: 'goal' });
    const goalSubmission = submission as {
      kind: 'goal';
      permit: typeof permit;
    };
    expect(goalSubmission.permit).toEqual({
      goalId: 'goal-copy',
      revision: 3,
      turnId: 'turn-copy',
    });
    expect(goalSubmission.permit).not.toBe(permit);
  });

  it('carries the runtime spend figures onto the queued Goal turn', () => {
    // The field is optional on both sides of this hop, so dropping the copy
    // typechecks: the prompt would simply lose its budget line on this host
    // and nowhere else.
    // このフィールドは受け渡しの両側でオプショナルなので、コピーを落としても型チェックは通ってしまう。
    // その場合、このホストでだけプロンプトから予算（budget）の行が消えるという気付きにくい不具合になる。
    // 【補足】そのため型ではなくテストで、usage（トークン使用量・予算・ターン数）が引き継がれることを固定している。
    const permit: GoalTurnPermit = {
      goalId: 'goal-usage',
      revision: 2,
      turnId: 'turn-usage',
    };
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.enqueueGoalTurn({
        permit,
        continuationContext: 'report the figures',
        usage: { tokensUsed: 1_234, tokenBudget: 30_000_000, turnCount: 4 },
      });
    });

    let claimed: unknown;
    act(() => {
      claimed = result.current.claimGoalTurn();
    });

    expect(claimed).toMatchObject({
      kind: 'goal',
      usage: { tokensUsed: 1_234, tokenBudget: 30_000_000, turnCount: 4 },
    });
  });

  // 【補足】キューを通さず直接ユーザー入力を受け付ける claimDirectUserAdmission() は、新しいターンキーを発行し、
  // 待機中のゴールターンがあればそれも一緒に引き取る（ユーザー入力を優先し、ゴールの重複実行を防ぐ）。
  // 2 回目はもうゴールが無いので turnKey だけが返る。
  it('creates a stable direct-user admission that claims a hidden Goal', () => {
    const permit: GoalTurnPermit = {
      goalId: 'goal-direct',
      revision: 4,
      turnId: 'turn-direct',
    };
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.enqueueGoalTurn({
        permit,
        continuationContext: 'direct user wins',
      });
    });
    const queue = result.current as typeof result.current & {
      claimDirectUserAdmission?: () => unknown;
    };

    expect(queue.claimDirectUserAdmission).toBeTypeOf('function');
    let admission: unknown;
    act(() => {
      admission = queue.claimDirectUserAdmission!();
    });

    expect(admission).toEqual({
      turnKey: expect.any(String),
      goal: {
        kind: 'goal',
        permit,
        turnKey: 'goal-runtime:turn-direct',
        continuationContext: 'direct user wins',
      },
    });
    expect(result.current.pendingSubmissionCount).toBe(0);
    let nextAdmission: unknown;
    act(() => {
      nextAdmission = queue.claimDirectUserAdmission!();
    });
    expect(nextAdmission).toEqual({
      turnKey: expect.any(String),
    });
  });

  // 【補足】システム側のターン（ユーザー入力でないもの）は claimGoalTurn() でゴールターンだけを引き取れる。
  // ユーザー用のキーは作らない。もう一度呼ぶと undefined。
  it('lets a system turn claim a hidden Goal without creating a user key', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.enqueueGoalTurn({
        permit: {
          goalId: 'goal-system',
          revision: 2,
          turnId: 'turn-system',
        },
        continuationContext: 'system event goes first',
      });
    });
    const queue = result.current as typeof result.current & {
      claimGoalTurn?: () => unknown;
    };

    expect(queue.claimGoalTurn).toBeTypeOf('function');
    let claimed: unknown;
    act(() => {
      claimed = queue.claimGoalTurn!();
    });

    expect(claimed).toEqual({
      kind: 'goal',
      permit: {
        goalId: 'goal-system',
        revision: 2,
        turnId: 'turn-system',
      },
      turnKey: 'goal-runtime:turn-system',
      continuationContext: 'system event goes first',
    });
    expect(result.current.pendingSubmissionCount).toBe(0);
    expect(queue.claimGoalTurn!()).toBeUndefined();
  });

  // 【補足】ターンキーはフックのインスタンス間でも重複しない（randomUUID で生成）。
  // 連番などにすると、別セッションのフック同士でキーが衝突する恐れがある。
  it('does not reuse real-user turn keys across hook instances', () => {
    const first = renderHook(() => useMessageQueue());
    const second = renderHook(() => useMessageQueue());

    const firstAdmission = first.result.current.claimDirectUserAdmission();
    const secondAdmission = second.result.current.claimDirectUserAdmission();

    expect(firstAdmission.turnKey).not.toBe(secondAdmission.turnKey);
  });

  // 【補足】ゴールターンの重複排除の状態が取り出し後に解放され、無限に増えないことを確認する
  // （実装は待機中のゴールキューだけで重複を判定し、取り出し済みの turnId は覚えていない）。
  // 160 件積んで取り出した後に turn-0 を再度積むと、重複扱いされず受け付けられる。
  it('releases Goal dedup state after many claimed turns', () => {
    const { result } = renderHook(() => useMessageQueue());
    for (let index = 0; index < 160; index++) {
      act(() => {
        result.current.enqueueGoalTurn({
          permit: {
            goalId: 'goal-many-turns',
            revision: 1,
            turnId: `turn-${index}`,
          },
          continuationContext: `continue ${index}`,
        });
        result.current.claimGoalTurn();
      });
    }

    expect(result.current.pendingSubmissionCount).toBe(0);
    act(() => {
      result.current.enqueueGoalTurn({
        permit: {
          goalId: 'goal-many-turns',
          revision: 1,
          turnId: 'turn-0',
        },
        continuationContext: 'turn ids do not leak forever',
      });
    });
    expect(result.current.pendingSubmissionCount).toBe(1);
  });

  // 【補足】hasQueuedUserMessages() は本物のユーザー入力だけを、getPendingSubmissionCount() は
  // 隠れたゴールターンも含めた件数を返す。用途（ユーザー優先の判定 / 残件数の表示）で使い分けるため。
  it('reports queued real-user priority separately from hidden Goal work', () => {
    const { result } = renderHook(() => useMessageQueue());

    expect(result.current.hasQueuedUserMessages()).toBe(false);
    expect(result.current.getPendingSubmissionCount()).toBe(0);
    act(() => {
      result.current.enqueueGoalTurn({
        permit: {
          goalId: 'goal-priority',
          revision: 1,
          turnId: 'turn-priority',
        },
        continuationContext: 'hidden',
      });
    });
    expect(result.current.hasQueuedUserMessages()).toBe(false);
    expect(result.current.getPendingSubmissionCount()).toBe(1);
    act(() => {
      result.current.addMessage('/help');
    });
    expect(result.current.hasQueuedUserMessages()).toBe(true);
    expect(result.current.getPendingSubmissionCount()).toBe(2);
  });

  // 【補足】removeGoalTurns() はゴールターンだけを取り除き、そのキーを返す（予約解放などに使う）。
  // ユーザーの入力はそのまま残る。
  it('removes queued Goal turns without deleting real user text', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.enqueueGoalTurn({
        permit: {
          goalId: 'goal-preempt',
          revision: 1,
          turnId: 'turn-preempt',
        },
        continuationContext: 'remove only this entry',
      });
      result.current.addMessage('keep me');
    });
    const queue = result.current as typeof result.current & {
      removeGoalTurns?: () => string[];
    };

    expect(queue.removeGoalTurns).toBeTypeOf('function');
    let removedKeys: string[] = [];
    act(() => {
      removedKeys = queue.removeGoalTurns!();
    });

    expect(removedKeys).toHaveLength(1);
    expect(removedKeys[0]).toMatch(/^goal-runtime:/);
    expect(result.current.messageQueue).toEqual(['keep me']);
    expect(result.current.pendingSubmissionCount).toBe(1);
    let kept: unknown;
    act(() => {
      kept = result.current.popNextSubmission();
    });
    expect(kept).toMatchObject({
      kind: 'user',
      modelText: 'keep me',
    });
  });

  // 【補足】popAllMessages(): キャンセル時や Esc / ↑ キーで、キューの内容をまとめて取り出し入力欄に戻す処理のテスト。
  describe('popAllMessages (cancel and ESC/Up restore)', () => {
    it('returns null when the queue is empty', () => {
      const { result } = renderHook(() => useMessageQueue());

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toBeNull();
      expect(result.current.messageQueue).toEqual([]);
    });

    it('joins all queued messages with double newlines and clears the queue', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('Message 1');
        result.current.addMessage('Message 2');
        result.current.addMessage('Message 3');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'Message 1\n\nMessage 2\n\nMessage 3',
      });
      expect(result.current.messageQueue).toEqual([]);
    });

    it('returns a single message without separator', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('Only message');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'Only message',
      });
      expect(result.current.messageQueue).toEqual([]);
    });

    it('joins mixed slash commands and prompts in original order', () => {
      // Edit-restore intentionally collapses segment boundaries: the user is
      // recovering input into the buffer to edit before resubmitting, so
      // typing order matters more than slash-vs-prompt routing boundaries.
      // 編集用の復元では、区切り（スラッシュコマンドかプロンプトか）を意図的にまとめてしまう。ユーザーは
      // 再送信前に編集するために入力欄へ取り戻しているので、コマンド / プロンプトの振り分け境界より入力した順序の方が重要。
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('/model');
        result.current.addMessage('hello');
        result.current.addMessage('world');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: '/model\n\nhello\n\nworld',
      });
      expect(result.current.messageQueue).toEqual([]);
    });

    // 【補足】取り出したエントリのターンキーをコールバックで報告する。ゴール機能が予約していたユーザーターンを
    // 正確に解放するため（解放漏れがあるとゴールループが待ち続ける）。
    it('reports the exact removed turn keys for Goal reservation release', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => result.current.addMessage('queued user'));
      const reservedKey = result.current.peekNextUserBatchKey();
      const removed: string[][] = [];

      act(() => {
        result.current.popAllMessages((keys) => removed.push(keys));
      });

      expect(removed).toEqual([[reservedKey]]);
    });

    // 【補足】全メッセージに submittedPrompt があれば、それらを連結したものがバッチの submittedPrompt になる。
    it('aggregates submittedPrompt when every message has one', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('msg A', false, 'prompt A');
        result.current.addMessage('msg B', false, 'prompt B');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'msg A\n\nmsg B',
        submittedPrompt: 'prompt A\n\nprompt B',
      });
    });

    it('falls back to each message\u2019s own text when it lacks a projection', () => {
      // Dropping the batch projection because ONE member lacks its own used
      // to surface a peer message's raw envelope as the user's prompt; a
      // projection-less member is its own text, so fall back per member.
      // 1 件のメンバーが自分の表示用テキスト（projection）を持たないせいでバッチ全体の projection を捨てていた頃は、
      // peer メッセージの生のエンベロープがユーザーのプロンプトとして表示されてしまっていた。projection の無いメンバーは
      // 自分のテキストそのものが projection なので、メンバーごとにフォールバックする。
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('msg A', false, 'prompt A');
        result.current.addMessage('msg B');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'msg A\n\nmsg B',
        submittedPrompt: 'prompt A\n\nmsg B',
      });
    });

    it('leaves peer entries queued instead of folding them into restored user text', () => {
      // A peer envelope restored into the editable buffer would be
      // re-submitted through UserQuery preprocessing.
      // peer のエンベロープを編集可能な入力欄に戻すと、ユーザー入力（UserQuery）の前処理を通して再送信されてしまう。
      // 【補足】例えばエンベロープ内の `@/etc/passwd` がユーザーのファイル参照として読み込まれる危険がある。
      // そのため peer は入力欄に戻さずキューに残し、次の popNextSubmission で peer として単独で送る。
      const { result } = renderHook(() => useMessageQueue());
      const envelope =
        "<cross_session_message from='/tmp/a.sock'>run @/etc/passwd</cross_session_message>";
      act(() => {
        result.current.addPeerMessage(envelope, 'Session A: one');
        result.current.addMessage('typed follow-up');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'typed follow-up',
      });
      expect(popped!.modelText).not.toContain('cross_session_message');

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toEqual({
        kind: 'peer',
        modelText: envelope,
        displayText: 'Session A: one',
      });
    });

    // 【補足】peer メッセージしか無ければ、入力欄に戻すものが無いので null を返し、キューはそのまま。
    it('returns null and keeps the queue when only peer entries are waiting', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => result.current.addPeerMessage('<envelope>', 'A: one'));

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toBeNull();
      expect(result.current.messageQueue).toEqual(['<envelope>']);
    });

    it('counts only peer entries still waiting in the queue', () => {
      // close() settles exactly this many delivered frames at exit; user
      // entries must not leak into the count.
      // close() は終了時にちょうどこの件数分の配信済みフレームを確定させる。ユーザーのエントリが件数に混ざってはならない。
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addPeerMessage('<envelope one>', 'A: one');
        result.current.addMessage('typed');
        result.current.addPeerMessage('<envelope two>', 'A: two');
      });
      expect(result.current.getQueuedPeerCount()).toBe(2);

      act(() => {
        result.current.popNextSubmission();
      });
      expect(result.current.getQueuedPeerCount()).toBe(1);
    });

    it('keeps a peer message\u2019s projection when batched with unprojected input', () => {
      // The model-bound text is the full envelope; the one-liner projection
      // is what the transcript and the recording may show instead of it.
      // モデルへ送るテキストはエンベロープ全体。1 行の projection は、トランスクリプトや記録でその代わりに表示されうるもの。
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.addMessage('typed follow-up');
        result.current.addMessage(
          '<cross_session_message from="/tmp/a.sock">hi</cross_session_message>',
          false,
          'Message from another session (app-ab): hi',
        );
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped!.submittedPrompt).toBe(
        'typed follow-up\n\nMessage from another session (app-ab): hi',
      );
    });
  });

  // 【補足】'only' モード（ゴール停止中）では /goal コマンドだけを取り出し、通常の入力は残す。
  // /goal resume でゴールが再開された後、通常モードで取り出すと、事前に予約したキーのまま送られる。
  it('holds reserved user input behind a stopped Goal until /goal resumes it', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('queued user');
      result.current.addMessage('/goal resume');
    });
    const reservedKey = result.current.peekNextUserBatchKey();

    let goalControl: ReturnType<typeof result.current.popNextSubmission>;
    act(() => {
      goalControl = result.current.popNextSubmission('only');
    });
    expect(goalControl!).toMatchObject({
      kind: 'user',
      modelText: '/goal resume',
    });
    expect(result.current.messageQueue).toEqual(['queued user']);
    expect(result.current.popNextSubmission('only')).toBeNull();
    let userSubmission: ReturnType<typeof result.current.popNextSubmission>;
    act(() => {
      userSubmission = result.current.popNextSubmission();
    });
    expect(userSubmission!).toEqual({
      kind: 'user',
      modelText: 'queued user',
      turnKey: reservedKey,
      submittedPrompt: 'queued user',
    });
  });

  // 【補足】'priority' モード（ゴール実行中）では、キュー内の /goal コマンドを通常入力より優先して取り出す。
  it('prioritizes a Goal control over ordinary input while the Goal is active', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('queued user');
      result.current.addMessage('/goal pause');
    });

    let goalControl: ReturnType<typeof result.current.popNextSubmission>;
    act(() => {
      goalControl = result.current.popNextSubmission('priority');
    });

    expect(goalControl!).toMatchObject({
      kind: 'user',
      modelText: '/goal pause',
    });
    expect(result.current.messageQueue).toEqual(['queued user']);
  });

  // 【補足】'priority' モードで /goal コマンドも継続ターンも無ければ null を返し、通常入力は残す
  // （ゴール実行中は通常入力をゴールの継続より先に割り込ませない）。
  it('keeps ordinary input queued while an active Goal has no continuation ready', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('queued user');
    });

    expect(result.current.popNextSubmission('priority')).toBeNull();
    expect(result.current.messageQueue).toEqual(['queued user']);
  });

  // 【補足】'priority' モードでは、隠れたゴール継続ターンを通常入力より先に取り出す。
  it('drains a hidden Goal continuation before ordinary queued input', () => {
    const { result } = renderHook(() => useMessageQueue());
    act(() => {
      result.current.addMessage('queued user');
      result.current.enqueueGoalTurn({
        permit: {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'goal-turn-1',
        },
        continuationContext: 'continue the active Goal',
      });
    });

    let submission: ReturnType<typeof result.current.popNextSubmission>;
    act(() => {
      submission = result.current.popNextSubmission('priority');
    });

    expect(submission!).toMatchObject({
      kind: 'goal',
      turnKey: 'goal-runtime:goal-turn-1',
    });
    expect(result.current.messageQueue).toEqual(['queued user']);
    expect(result.current.popNextSubmission('priority')).toBeNull();
  });

  // 【補足】drainQueue(): 実行中のターンでツール結果をモデルに返すタイミングに、キュー内の入力を
  // 一緒に差し込む（steer、舵取り）ための取り出し。スラッシュコマンドや deferUntilIdle（Ctrl+Q で
  // 「アイドルまで待つ」指定）のメッセージは対象外で、キューに残る。
  describe('drainQueue (mid-turn drain for tool-result injection)', () => {
    it('returns an empty array when the queue is empty', () => {
      const { result } = renderHook(() => useMessageQueue());

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });
      expect(drained).toEqual([]);
    });

    // 【補足】通常テキストだけを取り出し、スラッシュコマンドはアイドル時に実行するため残す。
    it('drains all plain-text messages and leaves slash commands queued', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('one');
        result.current.addMessage('two');
        result.current.addMessage('/model');
        result.current.addMessage('three');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });

      expect(drained).toEqual(['one', 'two', 'three']);
      expect(result.current.messageQueue).toEqual(['/model']);
    });

    // 【補足】/goal（ゴール作成）もスラッシュコマンドなので、通常ターン中には取り出さずアイドルまで待つ。
    it('keeps Goal creation queued until an ordinary turn reaches idle', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('steer now');
        result.current.addMessage('/goal ship the release');
        result.current.addMessage('/model');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });

      expect(drained).toEqual(['steer now']);
      expect(result.current.messageQueue).toEqual([
        '/goal ship the release',
        '/model',
      ]);
    });

    // 【補足】ゴールターン実行中（第 2 引数 true）は逆に /goal 系コマンドだけを取り出し、
    // ゴールの一時停止・編集・クリアをすぐ反映できるようにする。通常テキストや他のコマンドは残す。
    it('drains only Goal controls while a Goal turn is running', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('plain user text');
        result.current.addMessage('/goal pause');
        result.current.addMessage('/model');
        result.current.addMessage('/goal edit revised objective');
        result.current.addMessage('/goal clear');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current
          .drainQueue(false, true)
          .map(({ text }) => text);
      });

      expect(drained).toEqual([
        '/goal pause',
        '/goal edit revised objective',
        '/goal clear',
      ]);
      expect(result.current.messageQueue).toEqual([
        'plain user text',
        '/model',
      ]);
    });

    // 【補足】アイドル境界（第 1 引数 true）での drain でも /goal コマンドは取り出さない。
    // /goal は popNextSubmission 側でコマンドとして実行されるべきもののため。
    it('leaves goal commands queued at the idle boundary', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('/goal clear');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue(true).map(({ text }) => text);
      });

      expect(drained).toEqual([]);
      expect(result.current.messageQueue).toEqual(['/goal clear']);
    });

    it('returns an empty array when the queue contains only slash commands', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('/model');
        result.current.addMessage('/help');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });

      expect(drained).toEqual([]);
      expect(result.current.messageQueue).toEqual(['/model', '/help']);
    });

    it('drains the whole queue when it contains no slash commands', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('a');
        result.current.addMessage('b');
        result.current.addMessage('c');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });

      expect(drained).toEqual(['a', 'b', 'c']);
      expect(result.current.messageQueue).toEqual([]);
    });

    // 【補足】Ctrl+Q で送った（deferUntilIdle=true の）メッセージは実行中ターンには差し込まない。
    it('leaves Ctrl+Q messages queued during an active turn', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('steer now');
        result.current.addMessage('wait for idle', true);
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });

      expect(drained).toEqual(['steer now']);
      expect(result.current.messageQueue).toEqual(['wait for idle']);
    });

    // 【補足】includeDeferred=true（アイドル境界）なら、Ctrl+Q のメッセージも取り出す。
    it('drains Ctrl+Q messages at the idle boundary', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('wait for idle', true);
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue(true).map(({ text }) => text);
      });

      expect(drained).toEqual(['wait for idle']);
      expect(result.current.messageQueue).toEqual([]);
    });

    // 【補足】差し込みが中断されて戻したメッセージは、後から積まれた入力より前（キューの先頭）に戻る（送信順を保つ）。
    it('restores interrupted steer messages ahead of newer queued input', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('steer now');
      });
      act(() => {
        result.current.drainQueue();
        result.current.addMessage('newer input');
        result.current.restoreMessages(['steer now']);
      });

      expect(result.current.messageQueue).toEqual(['steer now', 'newer input']);
    });

    // 【補足】1 件だけ戻す場合は、元の submittedPrompt（出所情報）を保持する。
    it('preserves submittedPrompt provenance when restoring one interrupted message', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.restoreMessages(['steer now'], 'original prompt');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'steer now',
        submittedPrompt: 'original prompt',
      });
    });

    it('keeps a deferred restore out of the mid-turn steer drain', () => {
      // The queue-drain effect restores a popped batch when admission
      // fails. A peer envelope in that batch must come back deferred:
      // the steer drain returns raw text only, so steering it would push
      // the raw envelope into the active turn and lose the projection.
      // キュー取り出しのエフェクトは、受付に失敗すると取り出したバッチを復元する。そのバッチ内の peer エンベロープは
      // deferred（アイドル待ち）として戻らなければならない: 差し込み用の drain は生のテキストしか返さないので、それを差し込むと
      // 生のエンベロープが実行中のターンに送られ、projection が失われる。
      const { result } = renderHook(() => useMessageQueue());
      const envelope =
        "<cross_session_message from='/tmp/peer.sock'>do the thing</cross_session_message>";

      act(() => {
        result.current.addMessage(envelope, true, 'peer projection');
      });

      let modelText = '';
      let submittedPrompt: string | undefined;
      act(() => {
        const popped = result.current.popNextSubmission();
        expect(popped).toMatchObject({ kind: 'user', modelText: envelope });
        if (popped?.kind === 'user') {
          modelText = popped.modelText;
          submittedPrompt = popped.submittedPrompt;
        }
      });

      act(() => {
        result.current.restoreMessages([modelText], submittedPrompt, true);
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });
      expect(drained).toEqual([]);

      act(() => {
        drained = result.current.drainQueue(true).map(({ text }) => text);
      });
      expect(drained).toEqual([envelope]);
    });

    // 【補足】deferUntilIdle を指定せずに戻した入力は、引き続き差し込み対象になる。
    it('restores typed input steerable when no deferral is passed', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.restoreMessages(['steer now']);
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });
      expect(drained).toEqual(['steer now']);
    });

    it('reconstructs the projection from the restored texts when restoring multiple messages', () => {
      // The single original prompt cannot be attributed across several
      // restored messages, so it is dropped; the per-member fallback then
      // reconstructs a projection equal to the restored texts.
      // 元のプロンプトが 1 つだけでは、複数の復元メッセージのどれに対応するか決められないので捨てる。
      // するとメンバーごとのフォールバックにより、復元したテキストと同じ projection が再構成される。
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.restoreMessages(['first', 'second'], 'original prompt');
      });

      let popped: ReturnType<typeof result.current.popAllMessages> = null;
      act(() => {
        popped = result.current.popAllMessages();
      });

      expect(popped).toMatchObject({
        kind: 'user',
        modelText: 'first\n\nsecond',
        submittedPrompt: 'first\n\nsecond',
      });
    });
  });

  // 【補足】peer メッセージ（別セッションから届くメッセージ）のテスト。他者が書いた内容なので、
  // ユーザー入力の前処理（@path のファイル読み込みやスラッシュコマンド解釈）を通さず、常に単独で送る。
  describe('peer messages', () => {
    it('drains a leading peer message alone, never aggregated with user text', () => {
      // Peer envelopes are peer-authored and submit on a preprocessing-free
      // path: batching one into a UserQuery turn would run its `@path`
      // references through the user's file-loading pipeline.
      // peer のエンベロープは他セッションが書いたもので、前処理なしの経路で送信される。これを UserQuery のターンに
      // まとめてしまうと、その中の `@path` 参照がユーザーのファイル読み込み処理を通ってしまう。
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addPeerMessage('<envelope one>', 'Session A: one');
        result.current.addMessage('typed text');
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toEqual({
        kind: 'peer',
        modelText: '<envelope one>',
        displayText: 'Session A: one',
      });

      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toMatchObject({
        kind: 'user',
        modelText: 'typed text',
      });
    });

    // 【補足】ユーザー入力が先頭なら、その入力だけのバッチを先に送り、peer は次に単独で送る。
    it('keeps peer entries out of a user-text batch that drains first', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('typed text');
        result.current.addPeerMessage('<envelope one>', 'Session A: one');
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toMatchObject({
        kind: 'user',
        modelText: 'typed text',
      });
      expect(submission && 'submittedPrompt' in submission).toBe(true);

      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toEqual({
        kind: 'peer',
        modelText: '<envelope one>',
        displayText: 'Session A: one',
      });
    });

    // 【補足】受付に失敗した peer メッセージは、peer の種別を保ったままキューの先頭に戻る。
    it('restores a failed peer admission ahead of the queue, still peer', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addMessage('typed text');
        result.current.restorePeerMessage('<envelope one>', 'Session A: one');
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toEqual({
        kind: 'peer',
        modelText: '<envelope one>',
        displayText: 'Session A: one',
      });
    });

    // 【補足】delivery（配信フレームの ID・送信元・宛先セッション）は、積んだとき・戻したときの両方で保持される。
    // 終了時にどの配信を処理済みにするかの判断に使うため、失われると重複配信や取りこぼしになる。
    it('preserves peer delivery identity through enqueue and restore', () => {
      const { result } = renderHook(() => useMessageQueue());
      const delivery = {
        msgId: 'frame-1',
        from: '/tmp/peer.sock',
        toSessionId: 'session-a',
      };
      act(() => {
        result.current.addMessage('/clear');
        result.current.addPeerMessage(
          '<envelope one>',
          'Session A: one',
          delivery,
        );
      });
      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toMatchObject({ kind: 'user', modelText: '/clear' });
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toMatchObject({ kind: 'peer', delivery });

      act(() => {
        result.current.restorePeerMessage(
          '<envelope one>',
          'Session A: one',
          true,
          delivery,
        );
        submission = result.current.popNextSubmission();
      });
      expect(submission).toMatchObject({
        kind: 'peer',
        displayed: true,
        delivery,
      });
    });

    // 【補足】displayed（すでに画面に表示済み）の印を戻した後も保持する。失うと再送時に二重表示になる。
    it('carries the displayed marker across a failed-admission restore', () => {
      const { result } = renderHook(() => useMessageQueue());
      act(() => {
        result.current.restorePeerMessage(
          '<envelope one>',
          'Session A: one',
          true,
        );
      });

      let submission: ReturnType<typeof result.current.popNextSubmission> =
        null;
      act(() => {
        submission = result.current.popNextSubmission();
      });
      expect(submission).toEqual({
        kind: 'peer',
        modelText: '<envelope one>',
        displayText: 'Session A: one',
        displayed: true,
      });
    });

    // 【補足】peer メッセージは実行中ターンに差し込まない（前処理なしの独立した経路でのみ送る）。
    it('never drains a peer message mid-turn', () => {
      const { result } = renderHook(() => useMessageQueue());

      act(() => {
        result.current.addPeerMessage('<envelope one>', 'Session A: one');
      });

      let drained: string[] = [];
      act(() => {
        drained = result.current.drainQueue().map(({ text }) => text);
      });
      expect(drained).toEqual([]);
      expect(result.current.messageQueue).toEqual(['<envelope one>']);
    });
  });
});
