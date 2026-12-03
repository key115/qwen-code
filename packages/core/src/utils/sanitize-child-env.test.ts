/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  INTERNAL_SECRET_ENV_VARS,
  isInternalSecretEnvVar,
  sanitizeChildEnv,
} from './sanitize-child-env.js';

// 【補足】このファイルの役割: sanitize-child-env.ts の単体テスト。
// sanitizeChildEnv は子プロセス（シェルツール、サンドボックス、外部エージェントなど）へ渡す環境変数から
// Qwen 内部の秘密値（デーモン/サーバーのトークン、ACP の内部ケイパビリティなど）だけを取り除く関数。
// 主な利用箇所: packages/core/src/sandbox/runtime-shell.ts、packages/core/src/sandbox/sandbox-execution.ts、
// packages/cli/src/external-agents/acp-subagent-executor.ts など。
// これが漏れると、LLM が実行したシェルコマンドから内部トークンを読み出せてしまう（セキュリティ上の問題）。
// 一方で GH_TOKEN などユーザー自身の認証情報は git/gh コマンドに必要なので、削除してはいけない点も検証する。

describe('sanitizeChildEnv', () => {
  it('removes Qwen-internal secrets', () => {
    const result = sanitizeChildEnv({
      QWEN_SERVER_TOKEN: 'super-secret',
      QWEN_DAEMON_TOKEN: 'also-secret',
      QWEN_CODE_PRIVATE_ACP_CAPABILITY: 'private-capability',
      QWEN_MANAGED_RUNTIME_BROKER_TOKEN: 'broker-secret',
      PATH: '/usr/bin',
    });
    expect(result['QWEN_SERVER_TOKEN']).toBeUndefined();
    expect(result['QWEN_DAEMON_TOKEN']).toBeUndefined();
    expect(result['QWEN_CODE_PRIVATE_ACP_CAPABILITY']).toBeUndefined();
    expect(result['QWEN_MANAGED_RUNTIME_BROKER_TOKEN']).toBeUndefined();
  });

  it('preserves benign vars and third-party credentials that shell workflows need', () => {
    const result = sanitizeChildEnv({
      QWEN_SERVER_TOKEN: 'super-secret',
      PATH: '/usr/bin',
      GH_TOKEN: 'gh-abc',
      GITHUB_TOKEN: 'gh-def',
      AWS_ACCESS_KEY_ID: 'aws-key',
      NPM_TOKEN: 'npm-tok',
      HOME: '/home/user',
    });
    expect(result['PATH']).toBe('/usr/bin');
    expect(result['GH_TOKEN']).toBe('gh-abc');
    expect(result['GITHUB_TOKEN']).toBe('gh-def');
    expect(result['AWS_ACCESS_KEY_ID']).toBe('aws-key');
    expect(result['NPM_TOKEN']).toBe('npm-tok');
    expect(result['HOME']).toBe('/home/user');
  });

  // 【補足】process.env を直接書き換えると本体プロセス側の設定が壊れるため、入力は変更せずコピーを返すことを確認する。
  it('does not mutate the input environment', () => {
    const source: NodeJS.ProcessEnv = {
      QWEN_SERVER_TOKEN: 'super-secret',
      PATH: '/usr/bin',
    };
    sanitizeChildEnv(source);
    expect(source['QWEN_SERVER_TOKEN']).toBe('super-secret');
  });

  it('returns a fresh object each call', () => {
    const source: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    const a = sanitizeChildEnv(source);
    const b = sanitizeChildEnv(source);
    expect(a).not.toBe(source);
    expect(a).not.toBe(b);
  });

  it('is a no-op for an env without internal secrets', () => {
    const result = sanitizeChildEnv({ PATH: '/usr/bin', GH_TOKEN: 'x' });
    expect(result).toEqual({ PATH: '/usr/bin', GH_TOKEN: 'x' });
  });

  it('keeps the denylist scoped to internal secrets only', () => {
    // Guardrail: this list must not grow to include third-party credentials,
    // which the shell tool legitimately inherits (see #6601 discussion).
    //
    // 日本語
    // 安全策（guardrail）: このリストにサードパーティの認証情報を加えてはならない。
    // シェルツールはそれらを正当に引き継ぐ必要がある（#6601 の議論を参照）。
    // 【補足】削除対象リストの中身を固定値で検証することで、誰かが安易に項目を追加したら
    // このテストが落ちてレビューで気付けるようにしている。
    expect([...INTERNAL_SECRET_ENV_VARS].sort()).toEqual([
      'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
      'QWEN_CODE_PRIVATE_ACP_CAPABILITY',
      'QWEN_DAEMON_TOKEN',
      'QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
      'QWEN_SERVER_TOKEN',
    ]);
  });

  it('removes internal secrets regardless of key casing', () => {
    // process.env is case-insensitive on Windows, so a lower- or mixed-case
    // key reads the same value there; the copy must not keep it either.
    //
    // 日本語
    // Windows では process.env のキーが大文字小文字を区別しないため、小文字や大小混在のキーでも同じ値が読める。
    // そのため、コピー側にもそれらを残してはならない。
    const result = sanitizeChildEnv({
      qwen_server_token: 'super-secret',
      Qwen_Daemon_Token: 'also-secret',
      QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN: 'guard',
      PATH: '/usr/bin',
    });
    expect(result).toEqual({ PATH: '/usr/bin' });
  });

  // 【補足】JavaScript では `{ __proto__: x }` と書くとプロトタイプの設定になってしまうが、
  // 計算プロパティ名 `['__proto__']` で書くと通常の自前プロパティになる。
  // 実装がコピー時に `result[key] = value` のような代入を使うとプロトタイプ汚染（prototype pollution）や
  // 値の消失が起きるため、`__proto__` という名前の環境変数も普通の変数として保持されることを確認する。
  it('keeps an own __proto__ variable like any other (computed key, not a prototype literal)', () => {
    const result = sanitizeChildEnv({
      ['__proto__']: 'keep',
      QWEN_SERVER_TOKEN: 'super-secret',
      PATH: '/usr/bin',
    });
    expect(Object.prototype.hasOwnProperty.call(result, '__proto__')).toBe(
      true,
    );
    expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toBe(
      'keep',
    );
    expect(result['QWEN_SERVER_TOKEN']).toBeUndefined();
  });
});

// 【補足】isInternalSecretEnvVar は「この変数名は内部秘密値か」を判定する述語関数。
// 大文字小文字を無視して一致し、QWEN_HOME のような単なる設定値や他社の API キーは対象外であることを確認する。
describe('isInternalSecretEnvVar', () => {
  it('matches every denylisted name in any casing', () => {
    for (const name of INTERNAL_SECRET_ENV_VARS) {
      expect(isInternalSecretEnvVar(name)).toBe(true);
      expect(isInternalSecretEnvVar(name.toLowerCase())).toBe(true);
    }
  });

  it('does not match benign or third-party variables', () => {
    for (const name of [
      'PATH',
      'HOME',
      'GH_TOKEN',
      'QWEN_HOME',
      'OPENAI_API_KEY',
    ]) {
      expect(isInternalSecretEnvVar(name)).toBe(false);
    }
  });
});
