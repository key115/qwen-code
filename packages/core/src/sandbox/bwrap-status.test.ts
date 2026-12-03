/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: bwrap-status.ts の parseBwrapStatus() と sandboxStatusError() のテスト。
// bwrap（Bubblewrap: Linux の名前空間を使った軽量サンドボックス）は --json-status-fd で
// 「子プロセスの PID（child-pid）」「終了コード（exit-code）」を 1 行 1 JSON で書き出す。
// その文字列（wire）とリレーが観測した終了コードから、コマンドが確かに実行・終了したか（confirmed）、
// 未実行と言い切れるか（payloadExitObserved: false）、不明か を正しく判定できるかを検証する。
// 判定結果は sandbox-execution.ts で「一時ディレクトリを消してよいか」「エラーメッセージ」「自動リトライ可否」に影響する。
import { describe, expect, it } from 'vitest';
import { parseBwrapStatus, sandboxStatusError } from './bwrap-status.js';

describe('bwrap execution receipts', () => {
  // 【補足】入力ブリッジ（stdin 中継）の準備失敗記録 + 終了コード 125 なら、bwrap 起動前に失敗＝未実行と確定できる。
  // 一方、何も書かれずに 125 で終わった場合は原因が分からないので「不明」（payloadExitObserved なし）のまま。
  it('accepts explicit bridge setup failure but keeps silent failures unknown', () => {
    expect(parseBwrapStatus('{"state":"stdio-setup-failed"}\n', 125)).toEqual({
      state: 'unconfirmed',
      payloadExitObserved: false,
    });
    expect(parseBwrapStatus('', 125)).toEqual({ state: 'unconfirmed' });
  });

  // 【補足】'stdio-failed' は stdin の中継がコマンド起動「後」に失敗したことを示す。コマンドは既に動いていた
  // 可能性があるため、「未実行（false）」と判定してはいけない（不明のまま）ことを確認する。
  it.each([
    '{"state":"stdio-failed"}\n',
    '{"child-pid":120}\n{"state":"stdio-failed"}\n',
  ])('does not attest no-exec from a post-exec input failure: %s', (wire) => {
    expect(parseBwrapStatus(wire, 125)).toEqual({ state: 'unconfirmed' });
  });

  // 【補足】exit-code 記録がある＝コマンドは実行されて終了した証拠。その後に入力中継が失敗しても、
  // 「実行された」という事実（payloadExitObserved: true）は失わずに保持する。
  it('retains observed payload execution when input accounting fails later', () => {
    expect(
      parseBwrapStatus(
        '{"child-pid":120}\n{"exit-code":0}\n{"state":"stdio-failed"}\n',
        125,
      ),
    ).toEqual({ state: 'unconfirmed', payloadExitObserved: true });
  });
  // 【補足】sandboxStatusError() が状態ごとに適切なエラーを返すかの確認。
  // - unconfirmed（不明・実行済みの可能性あり）→「実行されたかもしれないので自動リトライしないで」というエラー
  // - unconfirmed + payloadExitObserved: false →「実行されなかった（セットアップ失敗）」という対処しやすいエラー
  // - interrupted → エラー
  // - confirmed（終了コードが 0 以外でも）・running → エラーなし（非 0 終了はコマンド自身の結果であり、サンドボックスの失敗ではない）
  it('turns uncertain and interrupted completion into errors, preserving confirmed nonzero exits', () => {
    expect(sandboxStatusError({ state: 'unconfirmed' })?.message).toContain(
      'may have run; do not automatically retry',
    );
    // A receipt that positively attests the payload never exec'd gets the
    // actionable setup-failure message instead (PR #12067 review N4).
    //
    // 日本語
    // 実行対象が exec されなかったことを明示的に証明する記録では、
    // 対処方法の分かるセットアップ失敗のメッセージを表示します（PR #12067 のレビュー N4）。
    expect(
      sandboxStatusError({ state: 'unconfirmed', payloadExitObserved: false })
        ?.message,
    ).toContain('did not run');
    expect(
      sandboxStatusError({ state: 'unconfirmed', payloadExitObserved: true })
        ?.message,
    ).toContain('may have run');
    expect(sandboxStatusError({ state: 'interrupted' })).toBeInstanceOf(Error);
    expect(
      sandboxStatusError({ state: 'confirmed', exitCode: 0 }),
    ).toBeUndefined();
    expect(
      sandboxStatusError({ state: 'confirmed', exitCode: 42 }),
    ).toBeUndefined();
    expect(sandboxStatusError({ state: 'running' })).toBeUndefined();
  });
  // 【補足】child-pid 行と exit-code 行のちょうど 2 行がそろい、exit-code がリレーの観測値と一致すれば confirmed。
  // JSON の空白の有無（"{ \"child-pid\": 120 }" のような書式）にも左右されないことも確認している。
  it.each([0, 1, 42, 255])(
    'confirms successful exec even when the payload exits %s',
    (code) => {
      expect(
        parseBwrapStatus(
          `{ "child-pid": 120, "pid-namespace": 456 }\n{ "exit-code": ${code} }\n`,
          code,
        ),
      ).toEqual({ state: 'confirmed', exitCode: code });
    },
  );
  // payloadExitObserved is a three-way attestation and the test must
  // discriminate all three: true = the wire carries a well-formed bwrap
  // exit-code record (payload ran; retain), false = positively attested
  // no-exec (safe to clean up), undefined/absent = unknown (oversized or
  // partial wire — must never be collapsed into "did not run", PR #12067
  // review round 2).
  //
  // 日本語
  // payloadExitObserved は3通りの状態を示すため、テストでも
  // すべて区別します。true は正しい形式の bwrap の終了コード記録がある場合
  // （実行済みなので保持）、false は exec されなかったと確認した場合
  // （片付け可能）、undefined またはフィールドなしは不明
  // （データが過大、または不完全）です。不明を「実行していない」にまとめてはいけません
  // （PR #12067 の第2回レビュー）。
  it.each([
    ['', undefined],
    ['{ "child-pid": 120 }\n', false],
    ['{ "exit-code": 0 }\n', true],
    ['{ "child-pid": 120 }\n{ "exit-code": 0 }', undefined],
    ['{ "child-pid": 120 }\n{ "exit-code": 42 }\n', true],
    ['{ "child-pid": 120 }\n{ "exit-code": 0 }\n{ "exit-code": 0 }\n', true],
    ['null\nnull\n', false],
    ['[]\n[]\n', false],
    ['x'.repeat(16385), undefined],
  ])(
    'does not infer execution from missing, truncated or conflicting evidence: %s',
    (wire, payloadExitObserved) => {
      // 【補足】status.state === 'unconfirmed' の判定で判別可能なユニオン型（discriminated union）が絞り込まれ、
      // payloadExitObserved プロパティに型安全にアクセスできる（Java の instanceof によるダウンキャストに近い）。
      const status = parseBwrapStatus(wire, 0);
      expect(status.state).toBe('unconfirmed');
      const observed =
        status.state === 'unconfirmed' ? status.payloadExitObserved : undefined;
      // Strict identity: an absent field must stay absent, not coerce to
      // false — the finalizer and the caller-facing message treat those
      // two differently.
      //
      // 日本語
      // 値の有無を厳密に確認します。存在しないフィールドはそのままにし、
      // false に変換しません。終了処理と呼び出し元へのメッセージが、
      // この2つを区別するためです。
      expect(observed).toBe(payloadExitObserved);
      expect('payloadExitObserved' in status).toBe(
        payloadExitObserved !== undefined,
      );
    },
  );
});
