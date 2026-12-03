/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { scanForSecrets } from './secret-scanner.js';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';

// 【補足】このファイルの役割: ./secret-scanner.ts の scanForSecrets()（テキスト中の API キー・トークン・
// 秘密鍵などを正規表現ルールで検出する関数）の単体テスト。
// scanForSecrets は ./team-memory-secret-guard.ts から呼ばれ、チームメモリ（リポジトリにコミットされ
// 共同作業者と共有されるメモリ）へのシークレット書き込みを write_file / edit ツールでブロックするのに使われる。
// 検証の観点: (1) 各ルールが正しく発火するか、(2) 誤検出しないか、(3) 正規表現の
// 破滅的バックトラック（ReDoS）が起きないか、(4) 結果にシークレットの値そのものを含めないか。

describe('scanForSecrets', () => {
  // 【補足】シークレットを含まない普通の文章では空配列（一致なし）になることを確認する。
  it('returns no matches for clean content', () => {
    expect(
      scanForSecrets('Integration tests must hit a real database, not mocks.'),
    ).toEqual([]);
  });

  // One canonical sample per rule family — guards against a mis-transcribed
  // quantifier silently disabling a rule.
  //
  // 日本語
  // ルール系列ごとに代表的なサンプルを 1 つずつ用意する。量指定子（quantifier）の書き写し
  // ミスでルールが気付かれないまま無効化されるのを防ぐためのガード。
  // 【補足】it.each はテーブル駆動テスト（JUnit の @ParameterizedTest に相当）。各行 [ruleId, sample] が
  // 1 テストになり、'%s' にルール ID が埋め込まれる。`${'a'.repeat(16)}` は桁数を満たすダミー本文の生成。
  it.each([
    ['aws-access-token', 'AKIAIOSFODNN7EXAMPLE'],
    ['alibaba-cloud-access-key', `LTAI${'a'.repeat(16)}`],
    ['gcp-api-key', `AIza${'a'.repeat(35)}`],
    ['gcp-oauth-client-secret', `GOCSPX-${'a'.repeat(24)}`],
    ['digitalocean-pat', `dop_v1_${'a'.repeat(64)}`],
    ['anthropic-api-key', `sk-ant-api03-${'a'.repeat(30)}`],
    ['openai-api-key', `sk-proj-${'a'.repeat(48)}`],
    ['huggingface-access-token', `hf_a1${'b'.repeat(32)}`],
    ['github-pat', `ghp_${'a'.repeat(36)}`],
    ['github-fine-grained-pat', `github_pat_${'a'.repeat(82)}`],
    ['github-app-token', `ghu_${'a'.repeat(36)}`],
    ['github-oauth', `gho_${'a'.repeat(36)}`],
    ['gitlab-pat', `glpat-${'a'.repeat(20)}`],
    ['slack-bot-token', `xoxb-${'1'.repeat(12)}-${'1'.repeat(12)}abcd`],
    ['slack-app-token', 'xapp-1-ABC123-1234567890-abcdef'],
    ['sendgrid-api-token', `SG.${'a'.repeat(22)}.${'b'.repeat(43)}`],
    ['npm-access-token', `npm_${'a'.repeat(36)}`],
    ['stripe-access-token', `sk_live_${'a'.repeat(24)}`],
  ])('detects %s', (ruleId, sample) => {
    const matches = scanForSecrets(`token = ${sample}`);
    expect(matches.map((m) => m.ruleId)).toContain(ruleId);
  });

  // 【補足】OpenAI キーの現行形式（プロジェクトキー sk-proj-、サービスアカウントキー sk-svcacct-、
  // "T3BlbkFJ" マーカーを含む旧形式）をすべて検出できることを確認する。
  it('detects all current OpenAI key formats', () => {
    for (const sample of [
      `sk-proj-${'a'.repeat(48)}`,
      `sk-svcacct-${'a'.repeat(48)}`,
      `sk-${'a'.repeat(20)}T3BlbkFJ${'b'.repeat(20)}`,
      // Legacy T3BlbkFJ keys are base64url, so the body can contain `_`.
      // （旧形式の T3BlbkFJ キーは base64url なので、本文に `_` が含まれうる。）
      `sk-${'a'.repeat(18)}_x_T3BlbkFJ${'b'.repeat(18)}_y`,
    ]) {
      expect(scanForSecrets(sample).map((m) => m.ruleId)).toContain(
        'openai-api-key',
      );
    }
  });

  // 【補足】シークレットの直後に句読点や括弧が続いても検出できること（境界判定が厳しすぎないこと）を確認する。
  it('detects a secret followed by punctuation delimiters', () => {
    const key = `sk-ant-api03-${'a'.repeat(30)}`;
    for (const delim of ['.', ',', ')', '}']) {
      expect(
        scanForSecrets(`key=${key}${delim}`).map((m) => m.ruleId),
      ).toContain('anthropic-api-key');
    }
  });

  it('detects an AWS access key whose suffix contains digits 0/1/8/9', () => {
    // Suffix is base62; the retired base32 [A-Z2-7] class missed 0/1/8/9.
    // （接尾部は base62。廃止した base32 の文字クラス [A-Z2-7] では 0/1/8/9 を取りこぼしていた。）
    // 【補足】過去の不具合の回帰テスト（regression test）。
    expect(
      scanForSecrets(`AKIA0918ABCDEFGH9012`).map((m) => m.ruleId),
    ).toContain('aws-access-token');
  });

  it('detects a HuggingFace token containing digits', () => {
    expect(
      scanForSecrets(`hf_${'a1b2'.repeat(9)}`).map((m) => m.ruleId),
    ).toContain('huggingface-access-token');
  });

  // 【補足】PEM 形式の秘密鍵ブロック（BEGIN〜END PRIVATE KEY）を検出できることを確認する。
  it('detects a PEM private key block', () => {
    const pem = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(120)}\n-----END PRIVATE KEY-----`;
    expect(scanForSecrets(pem).map((m) => m.ruleId)).toContain('private-key');
  });

  // 【補足】END を伴わない BEGIN マーカーが大量に並んでも誤検出せず、かつ処理が完了する
  // （正規表現が暴走しない）ことを確認する。
  it('handles many unmatched private-key markers without a match', () => {
    const payload = Array.from(
      { length: 4000 },
      () => '-----BEGIN PRIVATE KEY-----',
    ).join('\n');
    expect(scanForSecrets(payload)).toEqual([]);
  });

  it('does not catastrophically backtrack on a long sk- non-match (ReDoS)', () => {
    // `a-a-a-…`: every char is in the openai key class but the longest
    // alphanumeric run is 1, so neither the legacy `sk-…{48}` alt nor the
    // T3BlbkFJ alt can match (no marker). Unbounded {20,} quantifiers around
    // the absent T3BlbkFJ literal would backtrack O(n^2); the {20,512} bound
    // keeps this near-instant.
    //
    // 日本語
    // `a-a-a-…` という入力: どの文字も OpenAI キーの文字クラスに含まれるが、英数字の連続は最長 1 文字なので、
    // 旧形式 `sk-…{48}` の選択肢も T3BlbkFJ の選択肢（マーカーが無い）も一致しない。存在しない T3BlbkFJ
    // リテラルの前後に上限なしの {20,} 量指定子があると O(n^2) のバックトラックが起きるが、
    // {20,512} の上限を付けることでほぼ即座に終わる。
    // 【補足】expectWithinLatencyBudget（../test-utils/latency-budget.ts）は経過時間が予算（1000ms）内か検証する。
    // poolMultiplier: 20 は共有 CI 環境では予算を 20 倍に緩めて、それでも二乗時間の退行は検出できるようにする指定。
    const payload = `sk-${'a-'.repeat(50_000)}`;
    const start = performance.now();
    expect(scanForSecrets(payload)).toEqual([]);
    expectWithinLatencyBudget(performance.now() - start, 1000, {
      poolMultiplier: 20,
    });
  });

  // 【補足】戻り値が { ruleId, label } のみで、シークレットの値を含まないことを確認する。
  // 結果がログやエラーメッセージに出ても秘密が漏れないための重要なセキュリティ上の性質。
  it('never returns the matched secret value, only rule id and label', () => {
    const secret = `ghp_${'b'.repeat(36)}`;
    const [match] = scanForSecrets(secret);
    expect(Object.keys(match).sort()).toEqual(['label', 'ruleId']);
    expect(JSON.stringify(match)).not.toContain(secret);
  });

  // 【補足】ユーザー向けメッセージに使うラベルが、ルール ID から人が読める表記（略語の大文字化・
  // プロバイダー名の展開）に変換されていることを確認する。
  it('reports readable labels (acronyms and providers expanded)', () => {
    expect(scanForSecrets(`ghp_${'c'.repeat(36)}`)[0].label).toBe('GitHub PAT');
    expect(scanForSecrets('AKIAIOSFODNN7EXAMPLE')[0].label).toBe(
      'AWS Access Token',
    );
    expect(scanForSecrets(`LTAI${'a'.repeat(16)}`)[0].label).toBe(
      'Alibaba Cloud Access Key',
    );
  });

  it('does not match a token one char short of the minimum length', () => {
    // 35-char body is just under the github-pat {36} floor.
    // （35 文字の本文は github-pat の下限 {36} にちょうど 1 文字足りない。）
    // 【補足】境界値テスト。末尾の空白は「後続文字で一致が延びない」ことを保証するため。
    expect(scanForSecrets(`ghp_${'a'.repeat(35)} `)).toEqual([]);
  });
});
