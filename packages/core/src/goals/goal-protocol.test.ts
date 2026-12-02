/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  GOAL_CHECKPOINT_REQUEST_TOO_LARGE_REASON,
  GOAL_EVIDENCE_CATALOG_EXHAUSTED_REASON,
  goalLimitKindForReason,
  isGoalLimitKind,
  GOAL_PAUSE_REASON_COMMAND,
  GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED,
  GOAL_PAUSE_REASON_MANAGED_SESSION_BLOCKED,
  GOAL_PAUSE_REASON_MAX_CHARACTERS,
  GOAL_PAUSE_REASON_NO_PROGRESS,
  GOAL_PAUSE_REASON_SESSION_TOKEN_LIMIT,
  GOAL_PAUSE_REASON_SESSION_DISPOSED,
  GOAL_PAUSE_REASON_STOP_HOOK_CAP,
  GOAL_PAUSE_REASON_USER_INTERRUPT,
  goalActiveTimeBudgetReason,
  goalPauseReasonForFailure,
  goalPauseReasonForHeadlessFailure,
  goalPauseReasonForRunBudget,
  goalTokenBudgetReason,
  goalTurnBudgetReason,
  validateGoalPauseReason,
} from './goal-protocol.js';

// 【補足】このファイルの役割: packages/core/src/goals/goal-protocol.ts の「理由（reason）文字列」関連の単体テスト。
// ゴールが一時停止・上限到達したときに保存/表示される理由文の生成関数（ビルダー）と検証関数を対象とする:
//   - 一時停止理由: 共通定数、上限文字数（GOAL_PAUSE_REASON_MAX_CHARACTERS）での切り詰めと検証の一致、空文字の拒否、
//     ヘッドレス（非対話）実行向けの文にスラッシュコマンドを含めないこと
//   - 旧形式の証拠上限理由: 説明文だけのレコードから上限の種類（limitKind）を逆引きできること
//   - 予算（トークン数・ターン数・稼働時間）の上限理由: 単数/複数形と時間の単位の整形
// 理由文はデーモンや ACP の制御経路でも同じ検証関数で受け付けるため、生成側と検証側の食い違いを防ぐ目的がある。

// 【補足】文字列のコードポイント数を数えるヘルパー。スプレッド構文 `[...value]` は文字列をコードポイント単位で
// 分割するため、絵文字のようなサロゲートペア（UTF-16 で 2 単位）も 1 文字として数えられる（value.length は UTF-16 単位数）。
const codePoints = (value: string) => [...value].length;

describe('goal pause reasons', () => {
  // The builders truncate to the bound and the validator rejects above it.
  // Nothing else in the tree exercises both sides, so an off-by-one on either
  // would let an in-tree host write a reason the daemon and ACP control routes
  // reject -- the two paths would disagree on what a legal reason is.
  //
  // 日本語
  // ビルダーは上限まで切り詰め、検証処理は上限を超えるものを拒否します。
  // 両方の処理を確認するのはここだけです。どちらかで1文字ずれると、
  // リポジトリ内のホストが書いた理由をデーモンと ACP の制御経路が拒否し、
  // 有効な理由について2つの処理が食い違います。
  // 【補足】共有定数として定義された一時停止理由がすべて検証を通る（null＝エラーなし）こと。
  it('accepts every shared constant', () => {
    for (const reason of [
      GOAL_PAUSE_REASON_USER_INTERRUPT,
      GOAL_PAUSE_REASON_COMMAND,
      GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED,
      GOAL_PAUSE_REASON_SESSION_TOKEN_LIMIT,
      GOAL_PAUSE_REASON_STOP_HOOK_CAP,
      GOAL_PAUSE_REASON_SESSION_DISPOSED,
      GOAL_PAUSE_REASON_MANAGED_SESSION_BLOCKED,
      GOAL_PAUSE_REASON_NO_PROGRESS,
    ]) {
      expect(validateGoalPauseReason(reason)).toBeNull();
    }
  });

  // 【補足】境界値テスト: ちょうど上限文字数は許可、1 文字超過で所定のエラーメッセージを返すこと。
  it('accepts exactly the bound and rejects one code point past it', () => {
    expect(
      validateGoalPauseReason('x'.repeat(GOAL_PAUSE_REASON_MAX_CHARACTERS)),
    ).toBeNull();
    expect(
      validateGoalPauseReason('x'.repeat(GOAL_PAUSE_REASON_MAX_CHARACTERS + 1)),
    ).toBe(
      `Goal pause reason exceeds ${GOAL_PAUSE_REASON_MAX_CHARACTERS} characters`,
    );
  });

  it('measures the bound in code points, not UTF-16 units', () => {
    // 500 astral code points are 1000 UTF-16 units. A length-only check would
    // refuse a reason the truncator just produced.
    //
    // 日本語
    // 基本多言語面の外の500コードポイントは、UTF-16 の1000コード単位になります。
    // 長さだけで確認すると、切り詰め処理が生成した理由を拒否します。
    const emoji = '\u{1F600}'.repeat(GOAL_PAUSE_REASON_MAX_CHARACTERS);
    expect(emoji.length).toBe(GOAL_PAUSE_REASON_MAX_CHARACTERS * 2);
    expect(codePoints(emoji)).toBe(GOAL_PAUSE_REASON_MAX_CHARACTERS);
    expect(validateGoalPauseReason(emoji)).toBeNull();
  });

  // 【補足】空文字や空白だけの理由は拒否されること。
  it('rejects an empty or blank reason', () => {
    expect(validateGoalPauseReason('')).toBe(
      'Goal pause reason must not be empty',
    );
    expect(validateGoalPauseReason('   ')).toBe(
      'Goal pause reason must not be empty',
    );
  });

  // 【補足】詳細（エラー内容など）が 5,000 文字あっても、各ビルダーはちょうど上限文字数に切り詰め、検証を通る理由文を作ること。
  it('builds reasons the validator accepts, however long the detail', () => {
    for (const built of [
      goalPauseReasonForFailure('x'.repeat(5_000)),
      goalPauseReasonForHeadlessFailure('x'.repeat(5_000)),
      goalPauseReasonForRunBudget('x'.repeat(5_000)),
    ]) {
      expect(codePoints(built)).toBe(GOAL_PAUSE_REASON_MAX_CHARACTERS);
      expect(validateGoalPauseReason(built)).toBeNull();
    }
  });

  // 【補足】詳細が空白だけなら、詳細を含まない定型文にフォールバックすること（対話モード向けは /goal resume を案内する）。
  it('falls back to a detail-free sentence when given none', () => {
    expect(goalPauseReasonForFailure('   ')).toBe(
      'The Goal turn could not finish. Run /goal resume to continue.',
    );
    expect(goalPauseReasonForRunBudget('   ')).toBe(
      'The headless run stopped at a budget. Resume the Goal in a later run.',
    );
    expect(goalPauseReasonForHeadlessFailure('   ')).toBe(
      'The headless run stopped before the Goal turn finished. Resume the Goal in a later run.',
    );
  });

  it('keeps the headless register free of slash commands', () => {
    // A headless process has already exited by the time a user reads these,
    // so none of them may point at a slash command.
    //
    // 日本語
    // ユーザーがこれらを読む時点でヘッドレスプロセスはすでに終了しているため、
    // どの表示にもスラッシュコマンドを案内してはいけません。
    for (const reason of [
      GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED,
      GOAL_PAUSE_REASON_NO_PROGRESS,
      goalPauseReasonForRunBudget('wall-time'),
      goalPauseReasonForHeadlessFailure('the model stream broke'),
    ]) {
      expect(reason).not.toContain('/goal resume');
      expect(reason).not.toContain('/goal ');
    }
    expect(
      goalPauseReasonForHeadlessFailure('the model stream broke'),
    ).toContain('the model stream broke');
  });

  // 【補足】実行予算による停止理由には、どの予算（wall-time＝経過時間、tool-calls＝ツール呼び出し数）に達したかを含めること。
  it('names the budget that tripped', () => {
    expect(goalPauseReasonForRunBudget('wall-time')).toContain('wall-time');
    expect(goalPauseReasonForRunBudget('tool-calls')).toContain('tool-calls');
  });
});

// 【補足】旧形式レコードとの互換性: 証拠カタログ枯渇やチェックポイント要求過大で止まったレコードを、
// 理由の説明文だけから上限の種類（'evidence_catalog' / 'checkpoint_request'）に逆引きできること。
describe('legacy evidence limit reasons', () => {
  it('recognises a record an earlier build stopped by its reason alone', () => {
    // Records written before `limitKind` existed carry only the prose, and
    // resume still has to give them a fresh evidence window.
    //
    // 日本語
    // `limitKind` が導入される前に書いたレコードには説明文だけが含まれます。
    // 再開時には、それらにも新しい証拠ウィンドウを用意する必要があります。
    expect(goalLimitKindForReason(GOAL_EVIDENCE_CATALOG_EXHAUSTED_REASON)).toBe(
      'evidence_catalog',
    );
    expect(
      goalLimitKindForReason(GOAL_CHECKPOINT_REQUEST_TOO_LARGE_REASON),
    ).toBe('checkpoint_request');
    expect(goalLimitKindForReason('anything else')).toBeUndefined();
  });

  // 【補足】isGoalLimitKind は型ガード（値が GoalLimitKind 型かを判定し、true なら型を絞り込む関数）。
  // 旧来の 2 種類が引き続き有効な種類として認識されること。
  it('keeps the legacy limit kinds valid', () => {
    expect(isGoalLimitKind('evidence_catalog')).toBe(true);
    expect(isGoalLimitKind('checkpoint_request')).toBe(true);
  });
});

// 【補足】ゴールの予算（トークン数・ターン数・稼働時間）に達したときの理由文の整形。
// 単数/複数形の切り替えと、1 分未満は秒（四捨五入し最小 1 秒。500ms は 1 秒）、それ以上は分で表すことを確認する。
describe('Goal cadence budget reasons', () => {
  it('formats singular and plural token budgets', () => {
    expect(goalTokenBudgetReason(1)).toContain('(1 token)');
    expect(goalTokenBudgetReason(2)).toContain('(2 tokens)');
  });

  it('formats singular and plural turn budgets', () => {
    expect(goalTurnBudgetReason(1)).toContain('(1 turn)');
    expect(goalTurnBudgetReason(2)).toContain('(2 turns)');
  });

  it('reports sub-minute time budgets in seconds', () => {
    expect(goalActiveTimeBudgetReason(500)).toContain('(1 second)');
    expect(goalActiveTimeBudgetReason(30_000)).toContain('(30 seconds)');
    expect(goalActiveTimeBudgetReason(60_000)).toContain('(1 minute)');
    expect(goalActiveTimeBudgetReason(120_000)).toContain('(2 minutes)');
  });
});
