/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: logRedaction.ts の redactLogCredentials()（ログ行に含まれる
// トークン・API キー・パスワード・URL 埋め込みの資格情報を `<redacted>` に置き換える関数）を
// 検証するテスト。子プロセスの stderr やデーモンの診断ログに秘密情報が残るのを防ぐ、
// セキュリティ上重要な処理である。
// - 各 it は「伏せるべき形式が伏せられる」ことと、「短すぎる値など誤検知しやすい文字列は
//   伏せない（ログの可読性を保つ）」ことの両面を確認している。
// - 末尾の describe では、spawnChannel.ts の createStderrForwarder()（子プロセス stderr の行単位
//   転送）が実際に redactLogCredentials() を通していることを結合的に確認する。
// 【補足】テスト内のトークン文字列（'sk-' + 'a'.repeat(20) など）は本物ではなく、形式だけを
// 満たすダミー値。リポジトリに本物らしい秘密情報を書かないよう、実行時に組み立てている。
import { describe, expect, it, vi } from 'vitest';
import { redactLogCredentials } from './logRedaction.js';
import { createStderrForwarder } from './spawnChannel.js';

// 【補足】伏せ字の文字列（logRedaction.ts の REDACTED と同じ値）。
const R = '<redacted>';

describe('redactLogCredentials', () => {
  // ── Bearer tokens ──────────────────────────────────────────────────
  // 日本語訳: Bearer トークン（`Authorization: Bearer ...` 形式。ヘッダー名ごと伏せる場合と、トークン部分だけ伏せる場合がある）

  it('redacts Bearer tokens', () => {
    expect(
      redactLogCredentials('Authorization: Bearer eyJhbGciOi.xyz.abc'),
    ).toBe(`Authorization: ${R}`);
  });

  // 【補足】"Authorization:" が無い場合は "Bearer " を残してトークンだけを伏せる（上のテストでは
  // Authorization ヘッダー用のパターンが先に効き、ヘッダー値全体が伏せられる）。
  it('redacts bare Bearer (no "Authorization:" prefix)', () => {
    expect(redactLogCredentials('header Bearer t-abc123_def.456')).toBe(
      `header Bearer ${R}`,
    );
  });

  it('is case-insensitive for Bearer', () => {
    expect(redactLogCredentials('bearer TOKEN123')).toBe(`bearer ${R}`);
  });

  it('redacts Bearer tokens with +/= characters (RFC 6750)', () => {
    expect(redactLogCredentials('Bearer abc+/def==')).toBe(`Bearer ${R}`);
  });

  // ── QQBot tokens ──────────────────────────────────────────────────
  // 日本語訳: QQBot トークン（QQ ボットは "Bearer" の代わりに "QQBot" 接頭辞を使う）

  it('redacts QQBot tokens', () => {
    expect(redactLogCredentials('token: QQBot abcdef123456')).toBe(
      `token: QQBot ${R}`,
    );
  });

  // ── Authorization header catch-all ────────────────────────────────
  // 日本語訳: Authorization ヘッダーの包括的な処理（Basic/Digest など Bearer 以外の方式も伏せる）

  it('redacts Authorization with Basic scheme', () => {
    expect(redactLogCredentials('Authorization: Basic dXNlcjpwYXNz')).toBe(
      `Authorization: ${R}`,
    );
  });

  it('redacts Authorization with Digest scheme', () => {
    expect(redactLogCredentials('Authorization: Digest username="user"')).toBe(
      `Authorization: ${R}`,
    );
  });

  // ── DingTalk access token header ──────────────────────────────────
  // 日本語訳: DingTalk（钉钉）のアクセストークンヘッダー

  it('redacts DingTalk access token header', () => {
    expect(
      redactLogCredentials('x-acs-dingtalk-access-token: abc123def456'),
    ).toBe(`x-acs-dingtalk-access-token: ${R}`);
  });

  // ── API key prefixes ──────────────────────────────────────────────
  // 日本語訳: API キーの接頭辞（sk-、ghp_、glpat-、xoxb- など、サービス固有の書式で検出する）

  it('redacts sk- keys with ≥20 chars', () => {
    const key = 'sk-' + 'a'.repeat(20);
    expect(redactLogCredentials(`key=${key}`)).toBe(`key=sk-${R}`);
  });

  // 【補足】'sk-test' のような短い文字列は本物のキーではない可能性が高く、伏せると通常のログが
  // 読みにくくなるため、そのまま残すことを確認する（誤検知の防止）。
  it('does NOT redact short sk- strings', () => {
    expect(redactLogCredentials('sk-test')).toBe('sk-test');
    expect(redactLogCredentials('sk-abc')).toBe('sk-abc');
  });

  it('redacts GitHub personal access tokens', () => {
    const token = 'ghp_' + 'A'.repeat(36);
    expect(redactLogCredentials(`GITHUB_TOKEN=${token}`)).toContain(R);
  });

  it('redacts GitLab personal access tokens', () => {
    const token = 'glpat-' + 'x'.repeat(20);
    expect(redactLogCredentials(token)).toBe(R);
  });

  it('redacts Slack bot tokens', () => {
    const token = 'xoxb-' + '1'.repeat(20);
    expect(redactLogCredentials(token)).toBe(R);
  });

  it('redacts Slack user access tokens', () => {
    const token = 'xoxp-' + '1'.repeat(20);
    expect(redactLogCredentials(token)).toBe(R);
  });

  it('redacts real-format Slack tokens with hyphens', () => {
    const token = 'xoxb-fake-' + 'a'.repeat(30);
    expect(redactLogCredentials(token)).toBe(R);
  });

  it('does NOT redact short ghp_ strings', () => {
    expect(redactLogCredentials('ghp_short')).toBe('ghp_short');
  });

  // 【補足】OpenAI のプロジェクトキー（sk-proj-）や Anthropic のキー（sk-ant-）のように途中に
  // ハイフンを含む形式でも、接頭辞 'sk-' を残して全体が伏せられることを確認する。
  it('redacts sk- keys with hyphens (sk-proj-, sk-ant-)', () => {
    const key = 'sk-proj-' + 'a'.repeat(20);
    expect(redactLogCredentials(key)).toBe(`sk-${R}`);
  });

  it('redacts github_pat_ fine-grained PATs', () => {
    const token = 'github_pat_' + 'A'.repeat(40);
    expect(redactLogCredentials(token)).toBe(R);
  });

  it('redacts AWS STS temporary credentials (ASIA prefix)', () => {
    expect(redactLogCredentials('ASIAIOSFODNN7EXAMPLE')).toBe(R);
  });

  // ── AWS access key IDs ────────────────────────────────────────────
  // 日本語訳: AWS のアクセスキー ID（AKIA で始まる 20 文字）

  it('redacts AWS access key IDs', () => {
    expect(redactLogCredentials('AKIAIOSFODNN7EXAMPLE')).toBe(R);
  });

  // ── Key=value secret assignments ──────────────────────────────────
  // 日本語訳: key=value 形式の秘密情報の代入（token=、password= など。値が十分長い場合のみ）

  it('redacts token= assignments with ≥10 char values', () => {
    expect(redactLogCredentials('token=abcdef1234567890')).toBe(`token=${R}`);
  });

  it('redacts API_KEY: assignments', () => {
    expect(redactLogCredentials('api_key: sk-longenoughvalue123')).toBe(
      `api_key: ${R}`,
    );
  });

  it('redacts password= assignments', () => {
    expect(redactLogCredentials('password=mysecretpassword123')).toBe(
      `password=${R}`,
    );
  });

  it('redacts secret= assignments', () => {
    expect(redactLogCredentials('secret=verylongsecretvalue')).toBe(
      `secret=${R}`,
    );
  });

  it('does NOT redact short token values', () => {
    expect(redactLogCredentials('token=abc')).toBe('token=abc');
  });

  // 【補足】キー名に SECRET / TOKEN / KEY などを含む複合名（環境変数風の名前）でも検出されることを確認する。
  it('redacts compound key names like AWS_SECRET_ACCESS_KEY', () => {
    expect(
      redactLogCredentials(
        'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCY',
      ),
    ).toBe(`AWS_SECRET_ACCESS_KEY=${R}`);
  });

  it('redacts QWEN_DAEMON_TOKEN assignments', () => {
    expect(
      redactLogCredentials('QWEN_DAEMON_TOKEN=some-long-token-value-here'),
    ).toBe(`QWEN_DAEMON_TOKEN=${R}`);
  });

  it('redacts client_secret assignments', () => {
    expect(redactLogCredentials('client_secret: abcdef1234567890xxxx')).toBe(
      `client_secret: ${R}`,
    );
  });

  // ── JSON-quoted secret fields ───────────────────────────────────
  // 日本語訳: JSON の引用符付き秘密フィールド（"token":"..." など）

  it('redacts JSON "token":"..." fields', () => {
    const line = '{"token":"abcdef1234567890xxxx","event":"login"}';
    const result = redactLogCredentials(line);
    expect(result).not.toContain('abcdef1234567890xxxx');
    expect(result).toContain(`"token":"${R}"`);
    expect(result).toContain('"event":"login"');
  });

  it('redacts JSON "client_secret":"..." fields', () => {
    const line = '{"client_secret":"my-very-secret-value-1234"}';
    const result = redactLogCredentials(line);
    expect(result).not.toContain('my-very-secret-value-1234');
  });

  it('does NOT redact short JSON values', () => {
    expect(redactLogCredentials('{"token":"short"}')).toBe('{"token":"short"}');
  });

  // ── URL-embedded credentials ──────────────────────────────────────
  // 日本語訳: URL に埋め込まれた資格情報（https://user:pass@host の userinfo 部分）

  it('redacts URL credentials', () => {
    expect(
      redactLogCredentials('proxy: https://user:pass@proxy.local:8080'),
    ).toBe(`proxy: https://${R}@proxy.local:8080`);
  });

  // 【補足】`a:b@c:d@host` のように @ が複数あっても、最後の @ までの userinfo 全体を伏せることを
  // 確認する（途中で切ると資格情報の一部が残るため）。
  it('redacts multiple userinfo segments', () => {
    expect(redactLogCredentials('http://a:b@c:d@host/path')).toBe(
      `http://${R}@host/path`,
    );
  });

  // ── Mixed patterns ────────────────────────────────────────────────
  // 日本語訳: 複数パターンの混在

  it('redacts multiple credentials on one line', () => {
    const line =
      'Authorization: Bearer eyJtoken calling https://user:pass@api.example.com/v1';
    const result = redactLogCredentials(line);
    expect(result).not.toContain('eyJtoken');
    expect(result).not.toContain('user:pass');
    expect(result).toContain(R);
  });

  // ── Edge cases ────────────────────────────────────────────────────
  // 日本語訳: 境界ケース（空文字、該当なし、非 ASCII、非常に長い行）

  it('returns empty string unchanged', () => {
    expect(redactLogCredentials('')).toBe('');
  });

  it('returns non-matching line unchanged', () => {
    const line = '[2025-01-01T00:00:00Z] [INFO] Server started on port 4170';
    expect(redactLogCredentials(line)).toBe(line);
  });

  it('preserves non-ASCII content', () => {
    const line = '[INFO] 连接成功 Bearer abc123.xyz.def';
    const result = redactLogCredentials(line);
    expect(result).toContain('连接成功');
    expect(result).toContain(`Bearer ${R}`);
  });

  // 【補足】10 万文字の行でも例外にならないことを確認する。正規表現の破滅的バックトラック
  // （catastrophic backtracking）による極端な遅延が無いことの簡易チェックでもある。
  it('handles very long lines without error', () => {
    const longLine = 'x'.repeat(100_000);
    expect(() => redactLogCredentials(longLine)).not.toThrow();
  });
});

describe('createStderrForwarder redaction integration', () => {
  // 【補足】改行で終わらない最後の行は onData() の時点ではバッファに残り（captured は 0 件）、
  // ストリーム終了時の onEnd() でまとめて出力される。その「最後のフラッシュ」経路でも伏せ字処理が
  // 行われることを確認する。process.stderr.write はスパイで握りつぶし、テスト出力を汚さない。
  it('redacts credentials flushed via onEnd (partial line without newline)', () => {
    const captured: Array<{ line: string; level?: string }> = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const forwarder = createStderrForwarder({
      prefix: '[p] ',
      onDiagnosticLine: (l, lvl) => captured.push({ line: l, level: lvl }),
    });
    forwarder.onData('Bearer secrettoken123');
    expect(captured).toHaveLength(0);
    forwarder.onEnd();
    expect(captured).toHaveLength(1);
    expect(captured[0]!.line).not.toContain('secrettoken123');
    expect(captured[0]!.line).toContain('<redacted>');
    stderrSpy.mockRestore();
  });
});
