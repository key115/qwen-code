/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SkillError, TrustGateError } from '@qwen-code/qwen-code-core';
import { describe, expect, it } from 'vitest';
import {
  BridgeChannelClosedError,
  BridgeTimeoutError,
  MissingCliEntryError,
  SessionRestoreTimeoutError,
  SERVE_ERROR_KINDS,
  mapDomainErrorToErrorKind,
} from './status.js';

// 【補足】このファイルの役割: packages/acp-bridge/src/status.ts のうち、エラー分類まわりの単体テスト。
// - SERVE_ERROR_KINDS: daemon（qwen serve）の診断セルに載せる構造化エラー種別（errorKind）の閉じた一覧。
// - BridgeTimeoutError / BridgeChannelClosedError / MissingCliEntryError: ブリッジ所有の型付きエラー。
// - mapDomainErrorToErrorKind(): 任意の例外を ServeErrorKind に写像する関数。本番では
//   packages/cli/src/serve/daemon-status-provider.ts や packages/cli/src/serve/routes/sse-events.ts から呼ばれ、
//   その結果がステータス API / SSE イベントの errorKind としてクライアント（SDK・Web Shell）に届く。
// エラー種別やメッセージ文言はクライアントとの契約なので、意図しない変更をテストで検出する。

describe('SERVE_ERROR_KINDS', () => {
  // 【補足】一覧の内容と「順序」を固定するテスト。新しい種別は末尾に追加する運用なので、
  // 途中への挿入や並べ替え・削除が起きたら失敗して気付けるようにしている。
  it('exposes the roadmap-defined error kinds in stable order', () => {
    // PR 13 introduced the closed taxonomy with seven preflight/env
    // kinds; PR 14 added `'budget_exhausted'` for MCP guardrail
    // refusals (see #4175 PR 14); PR 16 added `'stat_failed'` for
    // non-ENOENT stat failures on workspace memory discovery (see
    // #4175 PR 16). Issue #4514 T2.8 added three runtime-mutation
    // error kinds; T2.9 appended prompt_deadline_exceeded and
    // writer_idle_timeout. Future additions append to this list.
    //
    // 日本語
    // PR 13 で preflight/環境系の 7 種別からなる閉じた分類が導入された。PR 14 で MCP のガードレール
    // （予算超過による拒否）用に `'budget_exhausted'` を追加（#4175 PR 14 参照）。PR 16 でワークスペースの
    // メモリ探索における ENOENT 以外の stat 失敗用に `'stat_failed'` を追加（#4175 PR 16 参照）。
    // Issue #4514 T2.8 でランタイム変更系のエラー種別を 3 つ追加し、T2.9 で prompt_deadline_exceeded と
    // writer_idle_timeout を末尾に追加した。今後の追加もこの一覧の末尾に足していく。
    expect(SERVE_ERROR_KINDS).toEqual([
      'missing_binary',
      'blocked_egress',
      'auth_env_error',
      'init_timeout',
      'restore_timeout',
      'protocol_error',
      'missing_file',
      'parse_error',
      'stat_failed',
      'budget_exhausted',
      'mcp_budget_would_exceed',
      'mcp_server_spawn_failed',
      'invalid_config',
      'prompt_deadline_exceeded',
      'writer_idle_timeout',
    ]);
  });

  // 【補足】T2.8 で追加した 3 種別が含まれることを個別に確認する（順序非依存の補強テスト）。
  it('exposes T2.8 error kinds in SERVE_ERROR_KINDS', () => {
    expect(SERVE_ERROR_KINDS).toContain('mcp_budget_would_exceed');
    expect(SERVE_ERROR_KINDS).toContain('mcp_server_spawn_failed');
    expect(SERVE_ERROR_KINDS).toContain('invalid_config');
  });
});

describe('BridgeTimeoutError', () => {
  // 【補足】型付きエラー化した後も、従来のメッセージ書式（ログやテストが依存）を保ち、
  // label（どの処理のタイムアウトか）と timeoutMs を構造化フィールドとして公開することを確認する。
  // toBeInstanceOf(Error) は Java の `instanceof Error` 相当のチェック。
  it('preserves the legacy message format and exposes label/timeoutMs', () => {
    const err = new BridgeTimeoutError('init', 250);
    expect(err.name).toBe('BridgeTimeoutError');
    expect(err.message).toBe('AcpSessionBridge init timed out after 250ms');
    expect(err.label).toBe('init');
    expect(err.timeoutMs).toBe(250);
    expect(err).toBeInstanceOf(Error);
  });
});

describe('BridgeChannelClosedError', () => {
  // 【補足】コンストラクタに渡した context が「agent channel closed <context>」という従来の文言に
  // 埋め込まれること、context フィールドでも取り出せることを、3 種類の発生箇所の文言で確認する。
  it('preserves the legacy "agent channel closed …" wording per context', () => {
    const sessionErr = new BridgeChannelClosedError(
      'mid-request (session abc-123)',
    );
    expect(sessionErr.name).toBe('BridgeChannelClosedError');
    expect(sessionErr.message).toBe(
      'agent channel closed mid-request (session abc-123)',
    );
    expect(sessionErr.context).toBe('mid-request (session abc-123)');
    expect(sessionErr).toBeInstanceOf(Error);

    expect(
      new BridgeChannelClosedError('mid-request (workspace status)').message,
    ).toBe('agent channel closed mid-request (workspace status)');
    expect(new BridgeChannelClosedError('during session/load').message).toBe(
      'agent channel closed during session/load',
    );
  });
});

describe('MissingCliEntryError', () => {
  // 【補足】CLI のエントリーパスが特定できないとき、運用者が対処できる案内（環境変数 QWEN_CLI_ENTRY の設定）を
  // メッセージに含むことを確認する。
  it('exposes the operator-actionable remediation message verbatim', () => {
    const err = new MissingCliEntryError();
    expect(err.name).toBe('MissingCliEntryError');
    expect(err.message).toContain('Cannot determine CLI entry path');
    expect(err.message).toContain('QWEN_CLI_ENTRY');
    expect(err).toBeInstanceOf(Error);
  });
});

// 【補足】mapDomainErrorToErrorKind() の分類規則を網羅的に確認する。判定はおおむね次の順:
// 1. ブリッジ所有のエラー（instanceof）: SessionRestoreTimeoutError → BridgeTimeoutError → 他
// 2. SkillError（instanceof または .name）: code により parse_error / missing_file
// 3. SyntaxError → parse_error
// 4. TrustGateError / モデル設定系エラー（.name で照合）→ auth_env_error
// 5. fs エラー code（ENOENT/EACCES/EPERM）→ missing_file
// どれにも当たらなければ undefined（誤った分類を付けない）。
describe('mapDomainErrorToErrorKind', () => {
  it('classifies BridgeTimeoutError as init_timeout', () => {
    expect(mapDomainErrorToErrorKind(new BridgeTimeoutError('init', 100))).toBe(
      'init_timeout',
    );
  });

  // 【補足】SessionRestoreTimeoutError は BridgeTimeoutError のサブクラスなので、親より先に判定しないと
  // init_timeout に誤分類される。判定順序の回帰テスト。
  it('classifies restore timeout before its BridgeTimeoutError parent', () => {
    expect(
      mapDomainErrorToErrorKind(
        new SessionRestoreTimeoutError('session-1', 'load', 60_000),
      ),
    ).toBe('restore_timeout');
  });

  it('classifies SkillError(PARSE_ERROR / INVALID_CONFIG / INVALID_NAME) as parse_error', () => {
    expect(
      mapDomainErrorToErrorKind(new SkillError('bad yaml', 'PARSE_ERROR')),
    ).toBe('parse_error');
    expect(
      mapDomainErrorToErrorKind(new SkillError('bad meta', 'INVALID_CONFIG')),
    ).toBe('parse_error');
    expect(
      mapDomainErrorToErrorKind(new SkillError('bad name', 'INVALID_NAME')),
    ).toBe('parse_error');
  });

  it('classifies SkillError(FILE_ERROR / NOT_FOUND) as missing_file', () => {
    expect(
      mapDomainErrorToErrorKind(new SkillError('cannot read', 'FILE_ERROR')),
    ).toBe('missing_file');
    expect(
      mapDomainErrorToErrorKind(new SkillError('absent', 'NOT_FOUND')),
    ).toBe('missing_file');
  });

  // 【補足】Node.js の fs エラーは Error に code プロパティ（'ENOENT' 等）を持つ。Object.assign で
  // 同じ形のエラーを作り、ファイル不在・権限不足をすべて missing_file に分類することを確認する。
  it('classifies fs ENOENT/EACCES/EPERM as missing_file', () => {
    for (const code of ['ENOENT', 'EACCES', 'EPERM']) {
      const err = Object.assign(new Error('fs op failed'), { code });
      expect(mapDomainErrorToErrorKind(err)).toBe('missing_file');
    }
  });

  it('classifies SyntaxError as parse_error', () => {
    expect(mapDomainErrorToErrorKind(new SyntaxError('bad json'))).toBe(
      'parse_error',
    );
  });

  it('classifies TrustGateError as auth_env_error (recognized via .name across package boundaries)', () => {
    const err = new TrustGateError('untrusted folder rejects YOLO');
    expect(mapDomainErrorToErrorKind(err)).toBe('auth_env_error');
    // Synthesize the same class by name alone — verifies the matcher works
    // even when a bundled-twice instance breaks `instanceof` symmetry.
    // 名前だけで同じクラスを模造する — 二重にバンドルされたインスタンスで `instanceof` の
    // 対称性が崩れる場合でも、照合が機能することを確認する。
    const synthetic = Object.assign(new Error('synthetic'), {
      name: 'TrustGateError',
    });
    expect(mapDomainErrorToErrorKind(synthetic)).toBe('auth_env_error');
  });

  it('classifies SkillError via .name fallback when instanceof breaks across package boundaries (#4298 follow-up)', () => {
    // Wenshao review fold-in (#4298 thread r3262781757): the same
    // cross-package bundling concern that drives the TrustGateError
    // `.name` matcher applies to `SkillError`. Synthesize a foreign
    // copy of the class (carrying the right `.name` + `.code` but
    // failing `instanceof SkillError`) and assert classification still
    // works.
    //
    // 日本語
    // Wenshao のレビュー指摘の取り込み（#4298 スレッド r3262781757）: TrustGateError を `.name` で照合する
    // 理由になったパッケージ間バンドルの問題は `SkillError` にも当てはまる。クラスの別コピー
    // （正しい `.name` と `.code` を持つが `instanceof SkillError` は失敗する）を模造し、それでも分類が
    // 機能することを確認する。
    const parseSynthetic = Object.assign(new Error('foreign-bundled'), {
      name: 'SkillError',
      code: 'PARSE_ERROR',
    });
    expect(mapDomainErrorToErrorKind(parseSynthetic)).toBe('parse_error');

    const fileSynthetic = Object.assign(new Error('foreign-bundled'), {
      name: 'SkillError',
      code: 'FILE_ERROR',
    });
    expect(mapDomainErrorToErrorKind(fileSynthetic)).toBe('missing_file');

    // Unknown skill code on a cross-bundle SkillError still degrades
    // to undefined rather than a misleading category — same behavior
    // as the genuine `instanceof` path.
    // 別バンドル由来の SkillError で未知の code の場合も、誤解を招く分類ではなく undefined に
    // 落ちる — 本物の `instanceof` 経路と同じ振る舞い。
    const unknownSynthetic = Object.assign(new Error('foreign-bundled'), {
      name: 'SkillError',
      code: 'NOT_A_REAL_CODE',
    });
    expect(mapDomainErrorToErrorKind(unknownSynthetic)).toBeUndefined();
  });

  // 【補足】モデル設定エラー（API キー・モデル ID・Base URL の欠落など）は core の公開面から export されて
  // いないため、.name だけを設定した素の Error で模造し、すべて auth_env_error になることを確認する。
  it('classifies ModelConfigError subclasses (recognized via .name) as auth_env_error', () => {
    for (const name of [
      'StrictMissingCredentialsError',
      'StrictMissingModelIdError',
      'MissingApiKeyError',
      'MissingModelError',
      'MissingBaseUrlError',
      'MissingAnthropicBaseUrlEnvError',
    ]) {
      const err = new Error(`fake ${name} payload`);
      err.name = name;
      expect(mapDomainErrorToErrorKind(err)).toBe('auth_env_error');
    }
  });

  it('classifies BridgeChannelClosedError as protocol_error', () => {
    expect(
      mapDomainErrorToErrorKind(
        new BridgeChannelClosedError('mid-request (session abc)'),
      ),
    ).toBe('protocol_error');
    expect(
      mapDomainErrorToErrorKind(
        new BridgeChannelClosedError('mid-request (workspace status)'),
      ),
    ).toBe('protocol_error');
    expect(
      mapDomainErrorToErrorKind(
        new BridgeChannelClosedError('during session/load'),
      ),
    ).toBe('protocol_error');
  });

  it('classifies MissingCliEntryError as missing_binary', () => {
    expect(mapDomainErrorToErrorKind(new MissingCliEntryError())).toBe(
      'missing_binary',
    );
  });

  it('does NOT classify foreign errors that merely contain bridge phrases', () => {
    // Regression for #4299: the previous regex-based fallback would
    // misclassify any unrelated `Error` whose `.message` happened to
    // contain "agent channel closed" or "Cannot determine CLI entry
    // path" (e.g. a wrapping error or a user-authored message in an
    // unrelated module). Typed-error recognition closes that hole.
    //
    // 日本語
    // #4299 の回帰テスト: 以前の正規表現ベースのフォールバックは、`.message` にたまたま
    // "agent channel closed" や "Cannot determine CLI entry path" を含む無関係な `Error`
    // （ラップしたエラーや、無関係なモジュールでユーザーが書いたメッセージなど）を誤分類していた。
    // 型付きエラーでの判別によりその穴を塞いだ。
    expect(
      mapDomainErrorToErrorKind(
        new Error('wrapped: agent channel closed mid-request'),
      ),
    ).toBe(undefined);
    expect(
      mapDomainErrorToErrorKind(
        new Error('Cannot determine CLI entry path for some other reason'),
      ),
    ).toBe(undefined);
  });

  // 【補足】throw された値は Error とは限らない（TypeScript の catch 句の値は unknown）。文字列・null・
  // undefined・code を持つだけのプレーンオブジェクトでも例外を投げず undefined を返すことを確認する。
  it('returns undefined for unrelated or non-Error values', () => {
    expect(mapDomainErrorToErrorKind(new Error('something else'))).toBe(
      undefined,
    );
    expect(mapDomainErrorToErrorKind('plain string')).toBe(undefined);
    expect(mapDomainErrorToErrorKind(null)).toBe(undefined);
    expect(mapDomainErrorToErrorKind(undefined)).toBe(undefined);
    expect(mapDomainErrorToErrorKind({ code: 'ENOTFOUND' })).toBe(undefined);
  });
});
