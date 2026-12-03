/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import os from 'node:os';
import {
  ENV_NONSECRET_VARS,
  ENV_PROXY_VARS,
  ENV_SECRET_VARS,
  buildEnvStatusFromEnv,
  buildEnvStatusFromProcess,
  readProxyVar,
  snapshotProcessEnv,
} from './env-snapshot.js';

// 【補足】このファイルの役割: env-snapshot.ts（`qwen serve` デーモンの実行環境を
// `/workspace/env` ステータス API 用のセル配列にまとめるモジュール）の単体テスト。
// 特にセキュリティ面の約束を重点的に検証している:
// - API キーなど秘密の環境変数は「存在するか（present）」だけを返し、値は絶対に返さない。
// - プロキシ URL の user:pass（認証情報）は取り除き、host:port だけを返す。
// - ホワイトリストにない環境変数は列挙しない。
// テストは process.env を直接書き換えるため、beforeEach/afterEach で関係する変数を
// 退避・復元し、テスト間や実行環境（CI の HTTPS_PROXY 等）の影響を受けないようにしている。

// 【補足】テスト中に削除・設定する可能性のある環境変数の一覧。小文字のプロキシ変数
// （http_proxy 等）も対象にしている。スプレッド構文 `...` で配列を連結している。
const TRACKED_ENV = [
  ...ENV_SECRET_VARS,
  ...ENV_NONSECRET_VARS,
  ...ENV_PROXY_VARS,
  ...ENV_PROXY_VARS.map((n) => n.toLowerCase()),
  'SANDBOX',
  'SEATBELT_PROFILE',
];

// 【補足】各テスト前の環境変数の値を保存しておく退避領域（Record は Java の Map<String, String> に近い）。
let prevEnv: Record<string, string | undefined>;

// 【補足】各テストの前に対象変数を退避してから削除し、「何も設定されていない」状態から始める。

beforeEach(() => {
  prevEnv = {};
  for (const k of TRACKED_ENV) {
    prevEnv[k] = process.env[k];
    delete process.env[k];
  }
});

// 【補足】各テストの後に元の値へ戻す。元々未設定だったものは delete で消す
// （process.env[k] = undefined とすると文字列 "undefined" が入ってしまうため）。
afterEach(() => {
  for (const k of TRACKED_ENV) {
    if (prevEnv[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = prevEnv[k];
    }
  }
});

describe('buildEnvStatusFromProcess', () => {
  // 【補足】snapshotProcessEnv() が process.env の「独立したコピー」を返すことを検証する。
  // コピーを書き換えても process.env に影響せず、逆に process.env を後から変えても
  // コピーは変わらない（参照共有していない）ことを双方向で確認している。
  it('snapshots process.env into an independent copy', () => {
    const key = 'QWEN_TEST_ENV_SNAPSHOT_COPY';
    const previous = process.env[key];
    delete process.env[key];

    try {
      const snapshot = snapshotProcessEnv();
      snapshot[key] = 'mutated';
      expect(process.env[key]).toBeUndefined();

      process.env[key] = 'from-process';
      expect(snapshot[key]).toBe('mutated');
    } finally {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    }
  });

  // 【補足】buildEnvStatusFromEnv() に環境変数オブジェクトを注入（引数で渡す）すれば、
  // process.env を読まずにセルを作れることを検証する。ランタイムごとに別の環境変数を
  // 持つ場合（daemon-status-provider.ts から呼ばれる経路）のための仕組み。
  // プロキシの user:pass が除去され host:port のみになることも併せて確認している。
  it('can build a snapshot from an injected runtime env without reading process.env', () => {
    const status = buildEnvStatusFromEnv('/ws', false, {
      DASHSCOPE_API_KEY: 'sk-runtime',
      HTTPS_PROXY: 'http://user:pass@runtime-proxy.local:8080',
    });

    const key = status.cells.find(
      (c) => c.kind === 'env_var' && c.name === 'DASHSCOPE_API_KEY',
    );
    expect(key).toMatchObject({ present: true, status: 'ok' });
    const proxy = status.cells.find(
      (c) => c.kind === 'proxy' && c.name === 'HTTPS_PROXY',
    );
    expect(proxy!.value).toBe('runtime-proxy.local:8080');
    expect(process.env['DASHSCOPE_API_KEY']).toBeUndefined();
  });

  // 【補足】runtime セルが実際に動いているランタイム（Node または Bun）のバージョンを返すことを検証する。
  it('emits a runtime cell whose value matches the actual runtime version', () => {
    const status = buildEnvStatusFromProcess('/ws', false);
    const runtime = status.cells.find((c) => c.kind === 'runtime');
    expect(runtime).toBeDefined();
    expect(['node', 'bun', 'unknown']).toContain(runtime!.name);
    // `detectRuntime` keys on `process.versions['bun']`, so on Bun the
    // cell carries Bun's version, not Node's compat shim version.
    // `detectRuntime` は `process.versions['bun']` で判定するので、Bun 上ではセルには
    // Node 互換層（compat shim）のバージョンではなく Bun 自身のバージョンが入る。
    const expected =
      runtime!.name === 'bun'
        ? (process.versions['bun'] ?? process.versions.node)
        : process.versions.node;
    expect(runtime!.value).toBe(expected);
    expect(runtime!.status).toBe('ok');
  });

  // 【補足】Bun 上で動いている場合の分岐を、本物の Bun を使わずに検証する。
  it('reports Bun version (not Node compat shim) when running under Bun', () => {
    // `process.versions.bun` is undefined under Node; setting it makes
    // `detectRuntime()` (which keys on `process.versions['bun']`) return
    // `'bun'`, exercising the Bun branch of the runtime-version selector
    // without needing a real Bun process.
    //
    // 日本語
    // Node 上では `process.versions.bun` は undefined。これを設定すると
    // `detectRuntime()`（`process.versions['bun']` で判定する）が `'bun'` を返すので、
    // 本物の Bun プロセスなしでランタイムバージョン選択の Bun 側の分岐を動かせる。
    // 【補足】finally で元に戻し、他のテストに影響を残さない。
    const versions = process.versions as Record<string, string | undefined>;
    const prev = versions['bun'];
    versions['bun'] = '1.2.42';
    try {
      const status = buildEnvStatusFromProcess('/ws', false);
      const runtime = status.cells.find((c) => c.kind === 'runtime');
      expect(runtime!.name).toBe('bun');
      expect(runtime!.value).toBe('1.2.42');
      expect(runtime!.value).not.toBe(process.versions.node);
    } finally {
      if (prev === undefined) delete versions['bun'];
      else versions['bun'] = prev;
    }
  });

  // 【補足】platform セルに OS 名・CPU アーキテクチャ・カーネルリリースが入ることを検証する。
  it('emits platform and arch on the platform cell', () => {
    const status = buildEnvStatusFromProcess('/ws', true);
    const platform = status.cells.find((c) => c.kind === 'platform');
    expect(platform!.name).toBe(process.platform);
    expect(platform!.value).toBe(`${process.arch} (${os.release()})`);
  });

  // 【補足】SANDBOX 環境変数（サンドボックス実行の種別。例: docker）が未設定なら disabled で
  // value フィールド自体を持たず、設定されていれば ok と値を返すことを検証する。
  it('marks SANDBOX disabled when unset and ok with the profile name when set', () => {
    let status = buildEnvStatusFromProcess('/ws', false);
    let cell = status.cells.find(
      (c) => c.kind === 'sandbox' && c.name === 'SANDBOX',
    );
    expect(cell!.status).toBe('disabled');
    expect(cell!.present).toBe(false);
    expect('value' in cell!).toBe(false);

    process.env['SANDBOX'] = 'docker';
    status = buildEnvStatusFromProcess('/ws', false);
    cell = status.cells.find(
      (c) => c.kind === 'sandbox' && c.name === 'SANDBOX',
    );
    expect(cell!.status).toBe('ok');
    expect(cell!.present).toBe(true);
    expect(cell!.value).toBe('docker');
  });

  // 【補足】プロキシ URL に含まれる認証情報（user:pass）を除去し、host:port だけを
  // 返すことを検証する。ステータス API の応答は Web UI 等に表示されるため、パスワード漏洩を防ぐ。
  it('redacts user:pass from proxy URLs and surfaces only the host:port', () => {
    process.env['HTTPS_PROXY'] = 'http://alice:secret@proxy.internal:1080';
    const status = buildEnvStatusFromProcess('/ws', false);
    const cell = status.cells.find(
      (c) => c.kind === 'proxy' && c.name === 'HTTPS_PROXY',
    );
    expect(cell!.present).toBe(true);
    expect(cell!.value).toBe('proxy.internal:1080');
    expect(cell!.value).not.toContain('alice');
    expect(cell!.value).not.toContain('secret');
  });

  // 【補足】スキーム（http://）なしで `user:pass@host:port` だけ書かれた値でも、
  // 認証情報を漏らさず host:port に縮約することを検証する（`<redacted>` という置換文字も残さない）。
  it('reduces authority-only proxy values (no scheme) to host:port without leaking userinfo', () => {
    process.env['HTTPS_PROXY'] = 'alice:secret@proxy.internal:1080';
    const status = buildEnvStatusFromProcess('/ws', false);
    const cell = status.cells.find(
      (c) => c.kind === 'proxy' && c.name === 'HTTPS_PROXY',
    );
    expect(cell!.value).toBe('proxy.internal:1080');
    expect(cell!.value).not.toContain('alice');
    expect(cell!.value).not.toContain('secret');
    expect(cell!.value).not.toContain('@');
    expect(cell!.value).not.toContain('<redacted>');
  });

  // 【補足】URL として解析できない壊れた値でも、生の文字列をそのまま返さず、
  // 認証情報らしき部分を除去した値にフォールバックすることを検証する（安全側に倒す）。
  it('falls back to a scrubbed authority for unparseable proxy values rather than the raw input', () => {
    process.env['HTTP_PROXY'] = 'garbage://[not a valid url]:::abc';
    const status = buildEnvStatusFromProcess('/ws', false);
    const cell = status.cells.find(
      (c) => c.kind === 'proxy' && c.name === 'HTTP_PROXY',
    );
    expect(cell!.present).toBe(true);
    // Whatever the value is, it must NOT contain credential-shaped userinfo
    // and must NOT be the original raw string verbatim.
    // 値が何であれ、認証情報の形をした userinfo（xxx:yyy@）を含んではならず、
    // 元の生文字列そのままであってもならない。
    expect(cell!.value).not.toMatch(/[^@/?#]*:[^@/?#]+@/);
  });

  // 【補足】大文字の HTTP_PROXY が未設定なら、小文字の http_proxy を読むことを検証する
  // （Unix 系ツールでは小文字の慣習も広く使われているため）。
  it('reads lowercase proxy env vars when uppercase is unset', () => {
    process.env['http_proxy'] = 'http://proxy.local:3128';
    const status = buildEnvStatusFromProcess('/ws', false);
    const cell = status.cells.find(
      (c) => c.kind === 'proxy' && c.name === 'HTTP_PROXY',
    );
    expect(cell!.present).toBe(true);
    expect(cell!.value).toBe('proxy.local:3128');
  });

  it('readProxyVar uses ?? not || so an explicit empty string disables fallthrough', () => {
    // Docker/K8s entrypoints commonly set `HTTPS_PROXY=""` to override an
    // inherited proxy. With `||` the empty string would be treated as
    // falsy and `readProxyVar` would fall through to the lowercase
    // variant; with `??` it preserves the empty string.
    //
    // Tested via `readProxyVar` directly (not `buildEnvStatusFromProcess`)
    // because Windows' `process.env` is case-INSENSITIVE — setting
    // `HTTPS_PROXY=""` then `https_proxy=...` ends up writing the same
    // key twice, so we couldn't distinguish `||` from `??` through the
    // process-env path on Windows. Passing a plain JS object here keeps
    // the keys distinct on every platform.
    //
    // 日本語
    // Docker/K8s のエントリポイントでは、継承したプロキシを打ち消すために
    // `HTTPS_PROXY=""` を設定することがよくある。`||` を使うと空文字列は falsy 扱いになり、
    // `readProxyVar` は小文字版にフォールスルーしてしまう。`??`（null 合体演算子:
    // null/undefined のときだけ右辺を使う）なら空文字列が保持される。
    //
    // `buildEnvStatusFromProcess` ではなく `readProxyVar` を直接テストしているのは、
    // Windows の `process.env` がキーの大文字・小文字を区別しないため。
    // `HTTPS_PROXY=""` の後に `https_proxy=...` を設定すると同じキーを 2 回書くことになり、
    // Windows では process.env 経由で `||` と `??` の違いを区別できない。
    // ここで素の JS オブジェクトを渡せば、どのプラットフォームでもキーが別々に保たれる。
    const explicitlyDisabled = readProxyVar(
      { HTTPS_PROXY: '', https_proxy: 'http://proxy.parent:3128' },
      'HTTPS_PROXY',
    );
    expect(explicitlyDisabled).toBe('');

    // Sanity check — when the uppercase variant is absent (not just empty),
    // the lowercase fallback IS taken.
    // 念のための確認 — 大文字版が（空ではなく）存在しない場合は、小文字版へのフォールバックが行われる。
    const lowercaseFallback = readProxyVar(
      { https_proxy: 'http://proxy.parent:3128' },
      'HTTPS_PROXY',
    );
    expect(lowercaseFallback).toBe('http://proxy.parent:3128');
  });

  // 【補足】NO_PROXY（プロキシを経由しないホストのカンマ区切りリスト）は URL ではないので、
  // URL 解析をせずにそのまま返すことを検証する。
  it('passes NO_PROXY through redaction without URL parsing', () => {
    process.env['NO_PROXY'] = 'localhost,127.0.0.1,internal.local';
    const status = buildEnvStatusFromProcess('/ws', false);
    const cell = status.cells.find(
      (c) => c.kind === 'proxy' && c.name === 'NO_PROXY',
    );
    expect(cell!.present).toBe(true);
    expect(cell!.value).toBe('localhost,127.0.0.1,internal.local');
  });

  // 【補足】最重要のセキュリティ検証: env_var セル（API キー・ベース URL 等）は
  // 「存在するか」だけを返し、value フィールドを一切持たないこと。
  // `'value' in cell` はオブジェクトにそのプロパティが存在するかを調べる JS の演算子。
  it('emits env_var cells presence-only — never includes a value field', () => {
    process.env['OPENAI_API_KEY'] = 'sk-do-not-leak-1234567890';
    process.env['ANTHROPIC_BASE_URL'] = 'https://api.anthropic.com';
    const status = buildEnvStatusFromProcess('/ws', false);
    for (const cell of status.cells) {
      if (cell.kind !== 'env_var') continue;
      expect('value' in cell).toBe(false);
    }
    const apiKey = status.cells.find(
      (c) => c.kind === 'env_var' && c.name === 'OPENAI_API_KEY',
    );
    expect(apiKey!.present).toBe(true);
    expect(apiKey!.status).toBe('ok');
    const baseUrl = status.cells.find(
      (c) => c.kind === 'env_var' && c.name === 'ANTHROPIC_BASE_URL',
    );
    expect(baseUrl!.present).toBe(true);
  });

  // 【補足】ホワイトリストにない環境変数は、設定されていても名前すら列挙しないことを検証する。
  it('does not enumerate non-whitelisted secrets even when set', () => {
    process.env['SOME_OTHER_SECRET_KEY'] = 'leak-me';
    const status = buildEnvStatusFromProcess('/ws', false);
    expect(
      status.cells.some(
        (c) => c.name === 'SOME_OTHER_SECRET_KEY' || c.value === 'leak-me',
      ),
    ).toBe(false);
  });

  // 【補足】エンベロープ（レスポンス全体）の共通フィールド（ワークスペースのパス、
  // ACP チャネルの生存状態、initialized、スキーマバージョン v）が正しく設定されることを検証する。
  it('preserves workspaceCwd / acpChannelLive / initialized=true on the envelope', () => {
    const live = buildEnvStatusFromProcess('/abs/ws', true);
    expect(live.workspaceCwd).toBe('/abs/ws');
    expect(live.acpChannelLive).toBe(true);
    expect(live.initialized).toBe(true);
    expect(live.v).toBe(1);

    const idle = buildEnvStatusFromProcess('/abs/ws', false);
    expect(idle.acpChannelLive).toBe(false);
    expect(idle.initialized).toBe(true);
  });
});
