/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MANAGED_PR_WATCH_LIMITS,
  PR_EVENT_INPUT_SOURCE,
  PR_WATCH_TRANSITIONS,
  decodePrWatchInputEnvelope,
  encodePrWatchInputEnvelope,
  isPrWatchTransition,
  prWatchBindingId,
  prWatchInputId,
  prWatchInputText,
  type PrWatchEventIdentity,
  type PrWatchInputEnvelope,
} from './managed-pr-watch-operations.js';

// 【補足】このファイルの役割: managed-pr-watch-operations.ts（GitHub PR 監視 = PR watch の純粋な構築処理）の単体テスト。
// PR の遷移（CI 失敗・マージ競合・HEAD 変更）からセッションへの入力を作る際の
// - 冪等な入力 ID（prWatchInputId）とバインディング ID（prWatchBindingId）の導出
// - 入力封筒（envelope）の符号化/復号と上限チェック
// - モデル向けプロンプト文字列（prWatchInputText）の生成とエスケープ
// を検証する。後半は Java 制御面（managed-agent-server）と同じフィクスチャを読む「言語間パリティ」テストで、
// TS と Java の導出結果・エラーメッセージがバイト単位で一致することを保証する。
// 本番では packages/cli/src/serve/hosted-pr-watch-session.ts などから使われる。

// 【補足】テストの基準となる PR イベント識別情報（テナント・チャネル・リポジトリ・PR 番号・遷移・HEAD・エピソード）。
const identity: PrWatchEventIdentity = {
  tenantId: 'tenant-1',
  channelInstanceId: 'gh-1',
  owner: 'Owner',
  repo: 'Repo',
  prNumber: 7,
  transition: 'ci_failure',
  headSha: 'abc123',
  episode: 1,
};

// 【補足】実装と同じ導出式（各要素を NUL 文字 \u0000 で連結して SHA-256 の 16 進文字列）をテスト側で再計算するヘルパー。
function sha256(parts: ReadonlyArray<string | number>): string {
  return createHash('sha256')
    .update(parts.map(String).join('\u0000'), 'utf8')
    .digest('hex');
}

describe('prWatchInputId', () => {
  // 【補足】入力 ID が「'prw-' + NUL 連結 SHA-256 + ':input'」という文書化された形式で導出されること。
  it('derives the documented NUL-joined sha256 identity', () => {
    expect(prWatchInputId(identity)).toBe(
      `prw-${sha256([
        'tenant-1',
        'gh-1',
        'Owner',
        'Repo',
        7,
        'ci_failure',
        'abc123',
        1,
      ])}:input`,
    );
  });

  // 【補足】同じイベントの再配信（redelivery）は同じ ID になり（重複排除できる）、
  // 遷移・HEAD・PR 番号が違えば別 ID になることを検証する。
  it('is deterministic for a redelivery and distinct across transitions/heads', () => {
    expect(prWatchInputId(identity)).toBe(prWatchInputId({ ...identity }));
    expect(prWatchInputId({ ...identity, transition: 'head_change' })).not.toBe(
      prWatchInputId(identity),
    );
    expect(prWatchInputId({ ...identity, headSha: 'def456' })).not.toBe(
      prWatchInputId(identity),
    );
    expect(prWatchInputId({ ...identity, prNumber: 8 })).not.toBe(
      prWatchInputId(identity),
    );
  });

  // 【補足】正当な再発はエピソード番号で区別し、同じエピソードの再送は同一 ID として扱うことを検証する。
  it('distinguishes a legitimate recurrence by episode, replays the same one', () => {
    // Same head + transition, new episode (dirty→clean→dirty, or A→B→A) is a
    // new occurrence; the same episode redelivered derives the same id.
    //
    // 日本語
    // HEAD と遷移が同じでもエピソードが新しければ（dirty→clean→dirty や A→B→A のように
    // 状態が一巡して再発した場合）新しい発生として扱い、同じエピソードの再配信は同じ ID になる。
    expect(prWatchInputId({ ...identity, episode: 2 })).not.toBe(
      prWatchInputId(identity),
    );
    expect(prWatchInputId({ ...identity, episode: 2 })).toBe(
      prWatchInputId({ ...identity, episode: 2 }),
    );
  });

  // 【補足】空文字・NUL 文字を含む要素・0 以下の番号は拒否されること。
  // NUL は連結の区切りに使うため、要素に含まれると別の組み合わせと ID が衝突しうる。
  it('refuses an empty or NUL-bearing identity part', () => {
    expect(() => prWatchInputId({ ...identity, owner: '' })).toThrow();
    expect(() => prWatchInputId({ ...identity, repo: 'a\u0000b' })).toThrow();
    expect(() => prWatchInputId({ ...identity, prNumber: 0 })).toThrow();
    expect(() => prWatchInputId({ ...identity, episode: 0 })).toThrow();
  });
});

describe('prWatchBindingId', () => {
  // 【補足】バインディング ID（PR とセッションの紐付け）は PR 単位で安定し、遷移や HEAD に依存しないこと。
  it('is stable per PR and independent of transition/head', () => {
    const params = {
      tenantId: 'tenant-1',
      channelInstanceId: 'gh-1',
      owner: 'Owner',
      repo: 'Repo',
      prNumber: 7,
    };
    expect(prWatchBindingId(params)).toBe(
      `prb-${sha256(['tenant-1', 'gh-1', 'Owner', 'Repo', 7])}`,
    );
    expect(prWatchBindingId(params)).toBe(prWatchBindingId({ ...params }));
    expect(prWatchBindingId({ ...params, prNumber: 8 })).not.toBe(
      prWatchBindingId(params),
    );
  });
});

describe('isPrWatchTransition', () => {
  // 【補足】初期スライス（slice 1）の遷移（ci_failure / merge_conflict / head_change）だけを受け付け、
  // state_change・未知の文字列・文字列以外は拒否する型ガード（type guard）であることを検証する。
  it('accepts the slice-1 set and refuses state_change/unknown', () => {
    for (const transition of PR_WATCH_TRANSITIONS) {
      expect(isPrWatchTransition(transition)).toBe(true);
    }
    expect(isPrWatchTransition('state_change')).toBe(false);
    expect(isPrWatchTransition('bogus')).toBe(false);
    expect(isPrWatchTransition(42)).toBe(false);
  });
});

describe('pr-watch input envelope', () => {
  const envelope: PrWatchInputEnvelope = {
    owner: 'Owner',
    repo: 'Repo',
    prNumber: 7,
    transition: 'merge_conflict',
    headSha: 'abc123',
    evidence: 'mergeable_state=dirty',
    text: 'The PR became conflicted.',
  };

  // 【補足】封筒を符号化（JSON バイト列化）して復号すると元と同じ値に戻ること。
  it('round-trips through encode/decode', () => {
    expect(
      decodePrWatchInputEnvelope(encodePrWatchInputEnvelope(envelope)),
    ).toEqual(envelope);
  });

  // 【補足】未知の遷移、空のテキスト、文字数上限を超える根拠（evidence）を符号化時に拒否すること。
  // `as never` は型チェックを通すためだけのキャスト（不正値を意図的に渡す）。
  it('refuses an unknown transition, empty text, and over-bound evidence', () => {
    expect(() =>
      encodePrWatchInputEnvelope({
        ...envelope,
        transition: 'state_change' as never,
      }),
    ).toThrow();
    expect(() =>
      encodePrWatchInputEnvelope({ ...envelope, text: '' }),
    ).toThrow();
    expect(() =>
      encodePrWatchInputEnvelope({
        ...envelope,
        evidence: 'x'.repeat(MANAGED_PR_WATCH_LIMITS.maxEvidenceChars + 1),
      }),
    ).toThrow();
  });

  // 【補足】文字数ではなく、符号化後の封筒のバイト数で上限超過（byte_limit）を検出できることを検証する。
  it('refuses an over-bound envelope byte length', () => {
    // Under the character bound but escape-heavy: each control char expands to
    // a six-byte \uXXXX escape in the JSON envelope, overflowing the byte bound.
    //
    // 日本語
    // 文字数上限内だがエスケープが多いケース: 制御文字は JSON 封筒内で 6 バイトの \uXXXX
    // エスケープに展開されるため、バイト数上限を超える。
    expect(() =>
      encodePrWatchInputEnvelope({
        ...envelope,
        text: '\u0001'.repeat(MANAGED_PR_WATCH_LIMITS.maxTextChars),
      }),
    ).toThrow(/byte_limit/);
  });

  // 【補足】壊れた JSON の復号は例外になること。
  it('refuses malformed JSON on decode', () => {
    expect(() => decodePrWatchInputEnvelope(Buffer.from('{broken'))).toThrow();
  });
});

describe('prWatchInputText', () => {
  // 【補足】モデルに渡すプロンプトが <pr-watch-event> などの XML 風タグで構造化され、
  // 外部（GitHub）由来の信頼できない根拠文字列は XML エスケープされることを検証する。
  // エスケープしないと、根拠にタグを仕込んでプロンプトの構造を偽装する（プロンプトインジェクション）余地が生まれる。
  it('renders the private prompt with untrusted evidence escaped', () => {
    const text = prWatchInputText({
      owner: 'Owner',
      repo: 'Repo',
      prNumber: 7,
      transition: 'ci_failure',
      headSha: 'abc123',
      evidence: '<check>&"name"',
      text: 'CI went red.',
    });
    expect(text).toContain('<pr-watch-event>');
    expect(text).toContain('<pr>Owner/Repo#7</pr>');
    expect(text).toContain('<transition>ci_failure</transition>');
    expect(text).toContain('&lt;check&gt;&amp;&quot;name&quot;');
    expect(text).toContain('CI went red.');
    expect(text).not.toContain('<check>');
  });

  // 【補足】入力のソース種別定数が 'pr_event' であること（Java 側やライフサイクル判定と一致させる値）。
  it('exposes the pr_event source constant', () => {
    expect(PR_EVENT_INPUT_SOURCE).toBe('pr_event');
  });
});

// Two-directional parity: the Java parity test reads this same fixture, so a
// change to the TS derivation/limits/refusals here turns the Java side red and
// vice versa. The fixture is no longer a hand-maintained one-way Java copy.
//
// 日本語
// 双方向のパリティ（一致性）検証: Java 側のパリティテストも同じフィクスチャを読むため、
// ここで TS の導出・上限・拒否を変えると Java 側が失敗し、その逆も同様になる。
// このフィクスチャはもはや手作業で保守する一方向の Java 用コピーではない。
// 【補足】フィクスチャは packages/managed-agent-server/verification/src/test/resources/pr-watch/ にある。
describe('cross-language parity fixture (TS side)', () => {
  const fixture = JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL(
          '../../../managed-agent-server/verification/src/test/resources/pr-watch/managed-pr-watch-v1.fixtures.json',
          import.meta.url,
        ),
      ),
      'utf8',
    ),
  ) as {
    source: string;
    transitions: string[];
    limits: {
      maxTextChars: number;
      maxEnvelopeBytes: number;
      maxEvidenceChars: number;
    };
    cases: Array<{
      id: string;
      identity: PrWatchEventIdentity;
      inputId: string;
      bindingId: string;
    }>;
    refusals: Array<{
      id: string;
      identity: Record<string, unknown>;
      message: string;
    }>;
    wrappedTextRefusals: Array<{
      id: string;
      rawTextChars: number;
      wrappedChars: number;
      wrappedBytes: number;
      message: string;
    }>;
    texts: Array<{
      envelope: PrWatchInputEnvelope;
      expected: string;
    }>;
  };

  // 【補足】ソース種別・遷移の集合・封筒の上限値が Java と同じであることを固定する。
  it('pins the source, transition set, and envelope limits', () => {
    expect(fixture.source).toBe(PR_EVENT_INPUT_SOURCE);
    expect(fixture.transitions).toEqual([...PR_WATCH_TRANSITIONS]);
    expect(fixture.limits).toEqual({
      maxTextChars: MANAGED_PR_WATCH_LIMITS.maxTextChars,
      maxEnvelopeBytes: MANAGED_PR_WATCH_LIMITS.maxEnvelopeBytes,
      maxEvidenceChars: MANAGED_PR_WATCH_LIMITS.maxEvidenceChars,
    });
  });

  // 【補足】フィクスチャの全ケースで入力 ID・バインディング ID が完全一致すること。
  // `[c.id, 値]` の配列で比較するのは、失敗時にどのケースか分かるようにするため。
  it('derives every fixture inputId/bindingId byte-for-byte', () => {
    for (const c of fixture.cases) {
      expect([c.id, prWatchInputId(c.identity)]).toEqual([c.id, c.inputId]);
      expect([c.id, prWatchBindingId(c.identity)]).toEqual([c.id, c.bindingId]);
    }
  });

  // 【補足】不正な識別情報を Java と全く同じエラーメッセージで拒否すること。
  // identity に transition があれば入力 ID、無ければバインディング ID の導出で検査する。
  it('refuses every fixture invalid identity with the same message', () => {
    for (const r of fixture.refusals) {
      const identity = r.identity as unknown as PrWatchEventIdentity;
      const derive =
        'transition' in r.identity
          ? () => prWatchInputId(identity)
          : () => prWatchBindingId(identity);
      // Exact equality (not toThrow's substring match), mirroring the Java
      // hasMessage assertion, so a message drift on either side is caught.
      //
      // 日本語
      // toThrow の部分一致ではなく完全一致で比較する。Java の hasMessage アサーションと揃え、
      // どちらか一方のメッセージがずれたら検出できるようにするため。
      let error: unknown;
      try {
        derive();
      } catch (e) {
        error = e;
      }
      expect([r.id, error instanceof Error]).toEqual([r.id, true]);
      expect([r.id, (error as Error).message]).toEqual([r.id, r.message]);
    }
  });

  // 【補足】プロンプト文字列の生成結果が Java 側の期待値とバイト単位で一致すること。
  it('wraps every fixture prompt byte-for-byte', () => {
    for (const t of fixture.texts) {
      expect(prWatchInputText(t.envelope)).toBe(t.expected);
    }
  });

  // 【補足】ラップ後のプロンプトはバイト数ではなく文字数の上限で拒否されることを検証する（詳細は下のコメント）。
  it('refuses a wrapped prompt by the character bound, not the byte bound', () => {
    // A request at the raw wire maximum is still an accepted request, and the
    // wrapper's header pushes the wrapped prompt past the character bound. The
    // envelope stays far under the byte bound, so the character guard is the
    // only thing that refuses it — and it must, or a committed envelope would
    // be one the Java ingress refuses.
    //
    // 日本語
    // 生テキストが通信上の最大長ちょうどのリクエストは受理されるが、ラッパーのヘッダーが付くと
    // 包んだプロンプトは文字数上限を超える。封筒はバイト数上限を大きく下回るので、拒否できるのは
    // 文字数チェックだけであり、必ず拒否しなければならない。さもないと Java の受付側（ingress）が
    // 拒否する封筒をコミットしてしまう。
    const base: PrWatchInputEnvelope = {
      owner: 'Owner',
      repo: 'Repo',
      prNumber: 7,
      transition: 'merge_conflict',
      headSha: 'abc123',
      evidence: 'mergeable_state=dirty',
      text: '',
    };
    for (const r of fixture.wrappedTextRefusals) {
      expect([r.id, r.rawTextChars]).toEqual([
        r.id,
        MANAGED_PR_WATCH_LIMITS.maxTextChars,
      ]);
      const text = prWatchInputText({
        ...base,
        text: 'x'.repeat(r.rawTextChars),
      });
      expect([r.id, text.length, Buffer.byteLength(text, 'utf8')]).toEqual([
        r.id,
        r.wrappedChars,
        r.wrappedBytes,
      ]);
      expect(r.wrappedChars).toBeGreaterThan(
        MANAGED_PR_WATCH_LIMITS.maxTextChars,
      );
      expect(r.wrappedBytes).toBeLessThan(
        MANAGED_PR_WATCH_LIMITS.maxEnvelopeBytes,
      );
      // Exact equality, mirroring the refusal loop above: a message drift
      // would make the Harness and the Java ingress disagree on the reason.
      // 上の拒否ループと同じく完全一致で比較する。メッセージがずれると Harness と Java の受付側で拒否理由が食い違うため。
      let error: unknown;
      try {
        encodePrWatchInputEnvelope({ ...base, text });
      } catch (e) {
        error = e;
      }
      expect([r.id, error instanceof Error]).toEqual([r.id, true]);
      expect([r.id, (error as Error).message]).toEqual([r.id, r.message]);
    }
  });
});
