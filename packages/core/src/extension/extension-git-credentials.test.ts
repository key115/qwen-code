/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  EXTENSION_GIT_CREDENTIAL_SELECTOR_FILENAME,
  prepareStoredGitCredential,
  removeGitCredentialSelector,
  resolveStoredGitCredential,
  writeGitCredentialSelector,
} from './extension-git-credentials.js';
import { TokenStorageType } from '../mcp/token-storage/types.js';
import { KeychainTokenStorage } from '../mcp/token-storage/keychain-token-storage.js';

// 【補足】このファイルの役割: 非公開 Git リポジトリからインストールした拡張機能の認証情報を保存・取得する
// packages/core/src/extension/extension-git-credentials.ts の単体テスト。
// 秘密（ユーザー名/トークン）は OS キーチェーンまたは暗号化ファイルに置き、拡張ディレクトリには
// 保存先を指す「セレクタ」ファイルだけを書く 2 段構成になっている。
// 本番では packages/core/src/extension/extensionManager.ts（インストール/更新）と github.ts（更新時の取得）が使う。

describe('extension Git credential storage', () => {
  let tempDir: string;

  // 【補足】vi.stubEnv で環境変数を差し替える。QWEN_HOME を一時ディレクトリに向けて実ユーザーの
  // 設定を汚さないようにし、QWEN_CODE_FORCE_FILE_STORAGE=true でキーチェーンではなく暗号化ファイルを
  // 強制する（CI 環境にキーチェーンが無くても動くように）。afterEach で元に戻す。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'extension-git-auth-'));
    vi.stubEnv('QWEN_HOME', path.join(tempDir, 'qwen-home'));
    vi.stubEnv('QWEN_CODE_FORCE_FILE_STORAGE', 'true');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】暗号化ファイルに保存した認証情報がセレクタ経由で取り出せることを検証する。
  //   - セレクタファイルにはユーザー名もトークンも平文で含まれない
  //   - セレクタの権限は 0o600（所有者のみ読み書き）
  //   - commit() 後の discard() は何もしない（確定済みの秘密を消さない）
  it('stages an encrypted-file credential and resolves it through its selector', async () => {
    const extensionDir = path.join(tempDir, 'extension');
    await fs.mkdir(extensionDir);
    const prepared = await prepareStoredGitCredential(extensionDir, {
      username: 'user',
      password: 'fine-grained-token',
    });

    const selectorPath = path.join(
      extensionDir,
      EXTENSION_GIT_CREDENTIAL_SELECTOR_FILENAME,
    );
    const selectorContent = await fs.readFile(selectorPath, 'utf8');
    expect(selectorContent).not.toContain('user');
    expect(selectorContent).not.toContain('fine-grained-token');
    // Windows has no POSIX permission bits; the credential read side does
    // not rely on the file mode.
    //
    // 日本語
    // Windows には POSIX のパーミッションビットが無い。認証情報を読む側もファイルモードには依存していない。
    if (process.platform !== 'win32') {
      expect((await fs.stat(selectorPath)).mode & 0o777).toBe(0o600);
    }
    await expect(resolveStoredGitCredential(extensionDir)).resolves.toEqual({
      credential: { username: 'user', password: 'fine-grained-token' },
      selector: prepared.selector,
    });

    prepared.commit();
    await prepared.discard();
    await expect(resolveStoredGitCredential(extensionDir)).resolves.toEqual({
      credential: { username: 'user', password: 'fine-grained-token' },
      selector: prepared.selector,
    });
  });

  // 【補足】commit() 前に discard() すると（インストール失敗時の後始末）、保存した秘密が削除され、
  // 以後の取得は extension_credential_unavailable エラーになることを確認する。
  it('deletes an uncommitted secret when preparation is discarded', async () => {
    const extensionDir = path.join(tempDir, 'extension');
    await fs.mkdir(extensionDir);
    const prepared = await prepareStoredGitCredential(extensionDir, {
      username: 'user',
      password: 'token',
    });

    await prepared.discard();

    await expect(
      resolveStoredGitCredential(extensionDir),
    ).rejects.toMatchObject({ code: 'extension_credential_unavailable' });
  });

  // 【補足】ファイル強制を解除し、KeychainTokenStorage のメソッドをプロトタイプ上でモックして
  // 「キーチェーンが利用可能」な状況を作る。その場合はキーチェーンが選ばれ、セレクタの backend にも
  // 記録され、discard() でキーチェーンから削除されることを確認する（実際の OS キーチェーンには触れない）。
  it('selects the keychain when it is available', async () => {
    vi.stubEnv('QWEN_CODE_FORCE_FILE_STORAGE', 'false');
    const isAvailable = vi
      .spyOn(KeychainTokenStorage.prototype, 'isAvailable')
      .mockResolvedValue(true);
    const setSecret = vi
      .spyOn(KeychainTokenStorage.prototype, 'setSecret')
      .mockResolvedValue();
    const deleteSecret = vi
      .spyOn(KeychainTokenStorage.prototype, 'deleteSecret')
      .mockResolvedValue();
    const extensionDir = path.join(tempDir, 'extension');
    await fs.mkdir(extensionDir);

    const prepared = await prepareStoredGitCredential(extensionDir, {
      username: 'user',
      password: 'token',
    });

    expect(prepared.storageType).toBe(TokenStorageType.KEYCHAIN);
    expect(prepared.selector.backend).toBe(TokenStorageType.KEYCHAIN);
    expect(isAvailable).toHaveBeenCalled();
    expect(setSecret).toHaveBeenCalledWith(
      prepared.selector.secretKey,
      JSON.stringify({ username: 'user', password: 'token' }),
    );
    await prepared.discard();
    expect(deleteSecret).toHaveBeenCalledWith(prepared.selector.secretKey);
  });

  // 【補足】セキュリティ上の検証: リポジトリ側が仕込んだシンボリックリンクのセレクタは読まずに拒否する。
  // removeGitCredentialSelector() でリンクを削除しても、リンク先（outside.json）は消えないこと、
  // その後に書いたセレクタがシンボリックリンクではない通常ファイルになっていることも確認する。
  it('rejects a symlinked selector and removes repository-provided selectors', async () => {
    const extensionDir = path.join(tempDir, 'extension');
    await fs.mkdir(extensionDir);
    const outside = path.join(tempDir, 'outside.json');
    await fs.writeFile(outside, '{}');
    await fs.symlink(
      outside,
      path.join(extensionDir, EXTENSION_GIT_CREDENTIAL_SELECTOR_FILENAME),
    );

    await expect(
      resolveStoredGitCredential(extensionDir),
    ).rejects.toMatchObject({ code: 'extension_credential_unavailable' });
    await removeGitCredentialSelector(extensionDir);
    await writeGitCredentialSelector(extensionDir, {
      version: 1,
      backend: TokenStorageType.ENCRYPTED_FILE,
      secretKey: '$qwen:extension-git:v1:test',
    });
    expect(await fs.lstat(outside)).toBeDefined();
    expect(
      (
        await fs.lstat(
          path.join(extensionDir, EXTENSION_GIT_CREDENTIAL_SELECTOR_FILENAME),
        )
      ).isSymbolicLink(),
    ).toBe(false);
  });
});
