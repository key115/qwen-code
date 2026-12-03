/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: model-request/request-scope.ts のテスト。
// request-scope.ts は、1 回のモデルリクエスト（sessionId / requestSetId / requestId の 3 つ組）ごとの
// プロセス内イベント配信路（pub/sub）を提供する。ここでは次を検証する:
//   - 単発フォーク用の Symbol マーカーの同一性と、JSON に出ないこと
//   - observation（計測記録）の購読・発行・購読解除と、スコープ（3 つ組）での振り分け
//   - 購読者の例外（同期・非同期）が他の購読者や発行側に波及しないこと
//   - progress（進捗メッセージ）を推論ストリームに合流させる mergeModelRequestProgress の挙動
//   - スコープ終了（endModelRequestScope）通知
import { describe, expect, it, vi } from 'vitest';
import {
  SINGLE_REQUEST_FORK,
  PREDICTION_FORK_REQUEST,
  mergeModelRequestProgress,
  publishModelRequestProgress,
  onModelRequestScopeEnd,
  endModelRequestScope,
  onModelRequestObservation,
  publishModelRequestObservation,
  hasModelRequestObservationListeners,
} from './request-scope.js';
import type { ModelRequestObservation } from './types.js';
import type { SystemMessage } from '../protocol/transcript/message.js';
// 【補足】テスト共通のリクエスト識別子（3 つ組）と、進捗として流す SystemMessage（キュー待ち状態）。
const identity = { sessionId: 's', requestSetId: 'set', requestId: 'r' };
const message = {
  type: 'system',
  subtype: 'model_queue_status',
  sessionId: 's',
  status: 'queued',
} as SystemMessage;
describe('model request scope side channel', () => {
  // 【補足】SINGLE_REQUEST_FORK が Symbol.for で作られたグローバル Symbol であり、旧名 PREDICTION_FORK_REQUEST と同一、
  // スプレッド構文（{ ...request }）でコピーしても残り、JSON.stringify では消える（＝外部 API に漏れない）ことを確認する。
  it('shares the single-request fork marker across exports and request copies without serializing it', () => {
    expect(SINGLE_REQUEST_FORK).toBe(
      Symbol.for('cli.prompt_suggestion.single_attempt'),
    );
    expect(PREDICTION_FORK_REQUEST).toBe(SINGLE_REQUEST_FORK);
    const request = { [PREDICTION_FORK_REQUEST]: true };
    expect({ ...request }[SINGLE_REQUEST_FORK]).toBe(true);
    expect(JSON.stringify(request)).toBe('{}');
  });

  // 【補足】observation は「最初のリクエスト ID（initial scope）」をキーに配信されることを確認する。
  // リトライで request_id が変わっても（retried-request）、購読者は初回 ID のスコープで受け取る。
  // 異なる requestId や sessionId で発行しても届かず、購読解除（off）後は届かない。
  it('routes actual attempt IDs through the fixed initial scope and unsubscribes', () => {
    const scope = { ...identity, requestId: 'initial-request' };
    const observer = vi.fn();
    const off = onModelRequestObservation(scope, observer);
    const event: ModelRequestObservation = {
      kind: 'request_started',
      request_id: 'retried-request',
      initial_request_id: scope.requestId,
      model: 'test-model',
      at_ms: 123,
      attempt: 2,
      data: { retry_count: 1 },
    };
    try {
      expect(hasModelRequestObservationListeners(scope)).toBe(true);
      publishModelRequestObservation(
        { ...scope, requestId: event.request_id },
        event,
      );
      publishModelRequestObservation(
        { ...scope, sessionId: 'other-session' },
        event,
      );
      expect(observer).not.toHaveBeenCalled();
      publishModelRequestObservation(scope, event);
      expect(observer).toHaveBeenCalledExactlyOnceWith(event);
    } finally {
      off();
    }
    expect(hasModelRequestObservationListeners(scope)).toBe(false);
    publishModelRequestObservation(scope, event);
    expect(observer).toHaveBeenCalledTimes(1);
  });

  // 【補足】同期的に throw する購読者・reject する async 購読者がいても、publish が例外を投げず、
  // 3 番目の正常な購読者には届くことを確認する（観測側のバグで推論処理が止まらないため）。
  it('isolates synchronous and asynchronous subscriber failures', async () => {
    const observer = vi.fn();
    const off = [
      onModelRequestObservation(identity, () => {
        throw new Error('observer failed');
      }),
      onModelRequestObservation(identity, async () => {
        throw new Error('async observer failed');
      }),
      onModelRequestObservation(identity, observer),
    ];
    const event: ModelRequestObservation = {
      kind: 'physical',
      request_id: 'actual',
      initial_request_id: 'r',
      model: 'test-model',
      at_ms: 1,
      data: { stage: 'physical_send' },
    };
    try {
      expect(() =>
        publishModelRequestObservation(identity, event),
      ).not.toThrow();
      expect(observer).toHaveBeenCalledExactlyOnceWith(event);
      // 【補足】マイクロタスクを 1 回進め、async 購読者の reject が未処理拒否（unhandled rejection）にならないことを確かめる。
      await Promise.resolve();
    } finally {
      off.forEach((release) => release());
    }
  });

  // 【補足】同じ関数を 2 回登録しても、それぞれの解除関数が独立して働くこと（1 回目の解除で両方消えない）。
  it('gives each registration its own unsubscribe', () => {
    const observer = vi.fn();
    const first = onModelRequestObservation(identity, observer);
    const second = onModelRequestObservation(identity, observer);
    first();
    expect(hasModelRequestObservationListeners(identity)).toBe(true);
    second();
    expect(hasModelRequestObservationListeners(identity)).toBe(false);
  });

  // 【補足】mergeModelRequestProgress の主目的の検証。推論ストリーム（source）が応答待ちでブロックしている間でも、
  // 同じスコープに発行された進捗メッセージが先に流れてくる（UI に「キュー待ち」等を表示できる）。
  // 手順: 1. source は wait が解決するまで止まる  2. 他セッション宛ての進捗は無視され、自分宛てのものが届く
  //       3. unblock 後は source の値 'answer' が届き、最後に source の return 値 7 がそのまま返る。
  it('delivers progress while the source is blocked, without changing its return value', async () => {
    let unblock!: () => void;
    const wait = new Promise<void>((done) => {
      unblock = done;
    });
    const source = (async function* () {
      await wait;
      yield 'answer';
      return 7;
    })();
    // 【補足】next() を先に呼んで待機状態にしてから、Promise.resolve() でマイクロタスクを進めて購読を確実に開始させる。
    const merged = mergeModelRequestProgress(identity, source);
    const first = merged.next();
    await Promise.resolve();
    publishModelRequestProgress({ ...identity, sessionId: 'other' }, message);
    publishModelRequestProgress(identity, message);
    expect(await first).toEqual({ done: false, value: message });
    unblock();
    expect(await merged.next()).toEqual({ done: false, value: 'answer' });
    expect(await merged.next()).toEqual({ done: true, value: 7 });
  });
  // 【補足】利用側が merged.throw() を呼ぶと、その例外が中断中の source（async generator）の yield 地点に伝わり、
  // source 側の catch で回復した値（'recovered'）と戻り値（7）がそのまま利用側に返ることを確認する。
  it('forwards a consumer throw to the suspended source and preserves its recovery result', async () => {
    const failure = new Error('consumer interrupted');
    const source = (async function* () {
      try {
        yield 'answer';
      } catch (error) {
        expect(error).toBe(failure);
        yield 'recovered';
        return 7;
      }
      return 0;
    })();
    const merged = mergeModelRequestProgress(identity, source);
    expect(await merged.next()).toEqual({ done: false, value: 'answer' });
    expect(await merged.throw(failure)).toEqual({
      done: false,
      value: 'recovered',
    });
    expect(await merged.next()).toEqual({ done: true, value: 7 });
  });

  // 【補足】onModelRequestScopeEnd で登録したリスナーが endModelRequestScope(sessionId, requestSetId) で呼ばれ、
  // 解除後は呼ばれないこと（ターン/セッション終了時の後片付け通知の確認）。
  it('notifies only the matching lifecycle listener and unsubscribes', async () => {
    const release = vi.fn(async () => {});
    const off = onModelRequestScopeEnd(release);
    await endModelRequestScope('s', 'set');
    expect(release).toHaveBeenCalledWith('s', 'set');
    off();
    await endModelRequestScope('s', 'set');
    expect(release).toHaveBeenCalledTimes(1);
  });
});
