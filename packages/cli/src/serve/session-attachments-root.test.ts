/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-attachments-root.ts（qwen serve がセッション添付ファイルを
// 保存するルートディレクトリの決定ロジック）の単体テスト。
// - 環境変数 QWEN_SERVE_SESSION_ATTACHMENTS_ROOT が未設定/空/空白のみなら既定の場所を使うこと
// - 設定時は `<設定パス>/<プロジェクトハッシュ>/attachments` を root、既定の場所を fallback にすること
// - `~` 展開・相対パス解決・ワークスペースごとのハッシュ分離
// を検証する。テスト対象は packages/cli/src/serve/server.ts と run-qwen-serve.ts から呼ばれる。
// 実ファイルは作らず、パス文字列の計算結果だけを比較する純粋なテスト。

import { tmpdir, homedir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SESSION_ATTACHMENTS_ROOT_ENV,
  defaultSessionAttachmentsRoot,
  resolveConfiguredSessionAttachmentsRoot,
  sessionAttachmentsRoots,
} from './session-attachments-root.js';

// 【補足】テスト開始前の環境変数の値を退避しておき、afterEach で元に戻す。
// process.env はプロセス全体で共有されるため、戻さないと他のテストファイルに影響が漏れる。
// beforeEach では毎回削除して「未設定」状態から各テストを始める。
const originalEnvValue = process.env[SESSION_ATTACHMENTS_ROOT_ENV];

beforeEach(() => {
  delete process.env[SESSION_ATTACHMENTS_ROOT_ENV];
});

afterEach(() => {
  if (originalEnvValue === undefined) {
    delete process.env[SESSION_ATTACHMENTS_ROOT_ENV];
  } else {
    process.env[SESSION_ATTACHMENTS_ROOT_ENV] = originalEnvValue;
  }
});

describe('session attachment root resolution', () => {
  const workspace = path.join(tmpdir(), 'qwen-attachments-workspace');
  const runtimeBaseDir = path.join(tmpdir(), 'qwen-runtime');
  const configuredRoot = path.join(tmpdir(), 'qwen-configured-attachments');
  const defaultRoot = defaultSessionAttachmentsRoot(workspace, runtimeBaseDir);
  // 【補足】既定ルートは `<runtimeBaseDir>/tmp/<hash>/attachments` なので、その親ディレクトリ名が
  // ワークスペースのプロジェクトハッシュになる。期待値の組み立てに使う。
  const projectHash = path.basename(path.dirname(defaultRoot));

  // 【補足】環境変数が未設定なら fallback を持たず、既定ルートだけを返すことを確認する。

  it('defaults to the runtime temp dir under the workspace hash when unset', () => {
    expect(sessionAttachmentsRoots(workspace, runtimeBaseDir)).toEqual({
      root: defaultRoot,
    });
  });

  it('pins the default root to the legacy runtime temp layout', () => {
    // The fallback only works while the default root equals the pre-env
    // layout; assert it from the raw segments, not via the resolver.
    //
    // 日本語
    // fallback（旧来の保存先からの読み出し）が機能するのは、既定ルートが環境変数導入前の
    // レイアウトと一致している間だけ。リゾルバー経由ではなく生のパス要素から組み立てて検証する。
    // 【補足】実装側のパス計算が変わると旧データが見つからなくなるため、レイアウトを固定（pin）する回帰テスト。
    expect(defaultRoot).toBe(
      path.join(runtimeBaseDir, 'tmp', projectHash, 'attachments'),
    );
  });

  // 【補足】空文字列・空白のみの値は「未設定」とみなされること（trim 後に falsy 判定）を確認する。
  it('treats an empty env value as unset', () => {
    process.env[SESSION_ATTACHMENTS_ROOT_ENV] = '';
    expect(sessionAttachmentsRoots(workspace, runtimeBaseDir)).toEqual({
      root: defaultRoot,
    });
  });

  it('treats a whitespace-only env value as unset', () => {
    process.env[SESSION_ATTACHMENTS_ROOT_ENV] = '   ';
    expect(sessionAttachmentsRoots(workspace, runtimeBaseDir)).toEqual({
      root: defaultRoot,
    });
  });

  // 【補足】前後の空白が除去されたうえで設定ルートとして使われ、fallback に既定ルートが入ることを確認する。
  it('trims surrounding whitespace from a configured root', () => {
    process.env[SESSION_ATTACHMENTS_ROOT_ENV] = `  ${configuredRoot}  `;
    expect(sessionAttachmentsRoots(workspace, runtimeBaseDir)).toEqual({
      root: path.join(configuredRoot, projectHash, 'attachments'),
      fallback: defaultRoot,
    });
  });

  it('uses an absolute configured root and falls back to the default', () => {
    process.env[SESSION_ATTACHMENTS_ROOT_ENV] = configuredRoot;
    expect(sessionAttachmentsRoots(workspace, runtimeBaseDir)).toEqual({
      root: path.join(configuredRoot, projectHash, 'attachments'),
      fallback: defaultRoot,
    });
  });

  // 【補足】シェルを経由しない設定値でも `~/...` と `~` 単体がホームディレクトリに展開されることを確認する。
  it('expands a leading tilde to the home directory', () => {
    process.env[SESSION_ATTACHMENTS_ROOT_ENV] = '~/attachments';
    expect(sessionAttachmentsRoots(workspace, runtimeBaseDir)).toEqual({
      root: path.join(homedir(), 'attachments', projectHash, 'attachments'),
      fallback: defaultRoot,
    });
  });

  it('resolves a bare tilde to the home directory itself', () => {
    process.env[SESSION_ATTACHMENTS_ROOT_ENV] = '~';
    expect(sessionAttachmentsRoots(workspace, runtimeBaseDir)).toEqual({
      root: path.join(homedir(), projectHash, 'attachments'),
      fallback: defaultRoot,
    });
  });

  // 【補足】相対パスはワークスペースではなく process.cwd()（デーモンの起動ディレクトリ）基準で解決される。
  it('resolves relative paths against the process cwd', () => {
    process.env[SESSION_ATTACHMENTS_ROOT_ENV] = 'relative/attachments';
    expect(sessionAttachmentsRoots(workspace, runtimeBaseDir)).toEqual({
      root: path.resolve(
        process.cwd(),
        'relative/attachments',
        projectHash,
        'attachments',
      ),
      fallback: defaultRoot,
    });
  });

  // 【補足】同じ設定ルートを共有しても、ワークスペースごとに異なるハッシュのサブディレクトリになり
  // 添付ファイルが混ざらないことを確認する。
  it('keeps the workspace hash segment separate per workspace', () => {
    const otherWorkspace = path.join(
      tmpdir(),
      'qwen-attachments-other-workspace',
    );
    const otherHash = path.basename(
      path.dirname(
        defaultSessionAttachmentsRoot(otherWorkspace, runtimeBaseDir),
      ),
    );
    process.env[SESSION_ATTACHMENTS_ROOT_ENV] = configuredRoot;
    expect(sessionAttachmentsRoots(otherWorkspace, runtimeBaseDir).root).toBe(
      path.join(configuredRoot, otherHash, 'attachments'),
    );
    expect(
      sessionAttachmentsRoots(otherWorkspace, runtimeBaseDir).root,
    ).not.toBe(sessionAttachmentsRoots(workspace, runtimeBaseDir).root);
  });

  // 【補足】以下 2 件は resolveConfiguredSessionAttachmentsRoot() を単体で呼び出し、
  // `~` 展開と絶対パスの素通しを直接検証する。
  it('expands a bare tilde in the standalone resolver', () => {
    expect(resolveConfiguredSessionAttachmentsRoot('~')).toBe(
      path.resolve(homedir()),
    );
  });

  it('keeps an absolute path unchanged in the standalone resolver', () => {
    expect(resolveConfiguredSessionAttachmentsRoot(configuredRoot)).toBe(
      configuredRoot,
    );
  });
});
