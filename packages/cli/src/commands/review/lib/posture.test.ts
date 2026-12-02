/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The plan-time posture prediction (#10104) must stay INSIDE the compose-time
// resolution: every case below that predicts `critical` is one
// `floorResolvesCritical` resolves `critical` for, and the conservative
// misses (a streak one short of the bar) predict nothing.
// 計画時の投稿方針の予測（#10104）は、投稿内容の作成時に確定する範囲を超えてはならない。
// 以下で critical を予測するケースはすべて floorResolvesCritical が critical を返す。
// 連続回数が基準に 1 回足りない場合などは、控えめに何も予測しない。

import { describe, it, expect } from 'vitest';
import {
  CRITICAL_FLOOR_ROUND,
  FLAT_STREAK_TO_ENGAGE,
  resolveCriticalPosture,
} from './posture.js';

describe('resolveCriticalPosture', () => {
  it('resolves the round arm from the side file alone', () => {
    expect(
      resolveCriticalPosture({
        sideLedger: { round: CRITICAL_FLOOR_ROUND - 1 },
      }),
    ).toBe('round');
  });

  it('stays off one round before the schedule with no streak', () => {
    expect(
      resolveCriticalPosture({
        sideLedger: { round: CRITICAL_FLOOR_ROUND - 2 },
      }),
    ).toBeNull();
  });

  it('resolves the flat-trend arm off a latched streak', () => {
    // Round 4 with flatRounds 2: compose's latch holds engagement on the
    // recorded streak alone, so the prediction may follow it.
    // 第 4 ラウンドで flatRounds が 2 の場合。
    // 投稿内容を作る際も記録済みの連続回数だけで基準を維持するので、それに従って予測できる。
    expect(
      resolveCriticalPosture({
        sideLedger: { round: 4, flatRounds: FLAT_STREAK_TO_ENGAGE },
      }),
    ).toBe('flat-trend');
  });

  it('does not predict a streak one measurement short of the bar', () => {
    // Compose MAY advance it this round — the prediction must not outrun it.
    // このラウンドで投稿内容を作る時点には進む可能性があるが、予測で先取りしてはならない。
    expect(
      resolveCriticalPosture({
        sideLedger: { round: 4, flatRounds: FLAT_STREAK_TO_ENGAGE - 1 },
      }),
    ).toBeNull();
  });

  it('clamps a planted streak to the honest maximum, as compose does', () => {
    // At round 3 no honest run carries more than 1, so a planted 5 must not
    // engage the posture a round ahead of the earliest honest engagement.
    // 第 3 ラウンドで実際に記録できる連続回数は最大 1。
    // 5 と書かれていても、正規の最短時点より 1 ラウンド早く方針を切り替えてはならない。
    expect(
      resolveCriticalPosture({ sideLedger: { round: 3, flatRounds: 5 } }),
    ).toBeNull();
  });

  it('follows the recorded explicit floor in both directions', () => {
    expect(
      resolveCriticalPosture({ recordedFloor: 'critical', sideLedger: null }),
    ).toBe('explicit');
    // An explicit `suggestion` turns the posture off even where the round
    // schedule would have resolved it.
    // suggestion の明示指定は、通常ならラウンド数で切り替わる場合もこの方針を解除する。
    expect(
      resolveCriticalPosture({
        recordedFloor: 'suggestion',
        sideLedger: { round: 20 },
      }),
    ).toBeNull();
  });

  it('reads every doubt state as no posture', () => {
    expect(resolveCriticalPosture({ sideLedger: null })).toBeNull();
    expect(resolveCriticalPosture({ sideLedger: 'garbled' })).toBeNull();
    expect(resolveCriticalPosture({ sideLedger: {} })).toBeNull();
    expect(
      resolveCriticalPosture({ sideLedger: { round: 0, flatRounds: 9 } }),
    ).toBeNull();
    expect(resolveCriticalPosture({ sideLedger: { round: '7' } })).toBeNull();
  });

  it('refuses a counter this account cannot attribute (#10136 round 23)', () => {
    // The round counter is a shared id space, and the side file records
    // where its number came from. A foreign winner's round, or one an
    // anonymous walk adopted because it could not ask whose it was, buys
    // less review WORK now — so neither counter arm reads it.
    // ラウンド番号は複数アカウントで共有され、補助ファイルには番号の出所を記録する。
    // 他のアカウントが得た番号や、誰の番号か確認できず匿名の探索が採用した番号を基にレビュー作業量まで減らさないよう、カウンターを使う 2 つの分岐ではこれらを採用しない。
    for (const provenance of [
      { foreign: true },
      { anonymousAdoption: true },
      { foreign: true, anonymousAdoption: true },
      // The counter-advance adopts only the counter (#10136 R24-1).
      // カウンターだけを進める場合、引き継ぐのはその値だけ（#10136 R24-1）。
      { roundAdoptedAnonymously: true },
    ]) {
      expect(
        resolveCriticalPosture({ sideLedger: { round: 9, ...provenance } }),
      ).toBeNull();
      expect(
        resolveCriticalPosture({
          sideLedger: { round: 4, flatRounds: 2, ...provenance },
        }),
      ).toBeNull();
    }
    // The counter-advance's whole shape: this account's own list, written
    // `foreign: false` with no list-adoption flag — only the counter's
    // provenance marks it (#10136 R24-1).
    // カウンターだけを進めたときの全体像。
    // 指摘一覧はこのアカウント自身のもので foreign: false として書き、一覧を引き継いだことを示すフラグはない。
    // 区別できるのはカウンターの出所だけ（#10136 R24-1）。
    const advanced = {
      v: 1,
      round: 8,
      findings: [{ id: 'R3-1', sev: 'S', file: 'own.ts', title: 'own' }],
      reviewId: 200,
      foreign: false,
      merged: false,
    };
    expect(
      resolveCriticalPosture({
        sideLedger: { ...advanced, roundAdoptedAnonymously: true },
      }),
    ).toBeNull();
    expect(resolveCriticalPosture({ sideLedger: advanced })).toBe('round');
    // The controls: the same numbers from this account's own rounds engage,
    // and the operator's OWN recorded floor is unconditioned — it reads the
    // CLI-written invocation record, never this file.
    // 対照ケース。
    // 同じ数値でもこのアカウント自身のラウンドなら有効。
    // 利用者が指定した下限は、補助ファイルでなく CLI が書いた起動記録を読むので、こうした条件を課さない。
    expect(resolveCriticalPosture({ sideLedger: { round: 9 } })).toBe('round');
    expect(
      resolveCriticalPosture({ sideLedger: { round: 4, flatRounds: 2 } }),
    ).toBe('flat-trend');
    expect(
      resolveCriticalPosture({
        recordedFloor: 'critical',
        sideLedger: { round: 9, foreign: true, anonymousAdoption: true },
      }),
    ).toBe('explicit');
  });
});
