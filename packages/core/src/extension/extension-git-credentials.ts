/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteJSON } from '../utils/atomicFileWrite.js';
import { FileTokenStorage } from '../mcp/token-storage/file-token-storage.js';
import { HybridTokenStorage } from '../mcp/token-storage/hybrid-token-storage.js';
import { KeychainTokenStorage } from '../mcp/token-storage/keychain-token-storage.js';
import {
  TokenStorageType,
  type SecretStorage,
} from '../mcp/token-storage/types.js';

// 【補足】このファイルの役割: 非公開 Git リポジトリからインストールした拡張機能の認証情報
// （ユーザー名/パスワードやトークン）を安全に保存・取得・削除する。
// 認証情報そのものは OS のキーチェーン（keychain）または暗号化ファイルに保存し、拡張機能ディレクトリには
// 「どのバックエンドのどのキーに保存したか」だけを書いたセレクタ（selector）ファイルを置く 2 段構成。
// 保存基盤は MCP の OAuth トークン保存と共通（packages/core/src/mcp/token-storage/）。
// 呼び出し元: packages/core/src/extension/extensionManager.ts（インストール/更新/アンインストール時）、
// packages/core/src/extension/github.ts（更新時に保存済み認証情報を読む）。

// 【補足】セレクタファイル名、キーチェーン上のサービス名、シークレットのキーの接頭辞（v1 は形式のバージョン）。
export const EXTENSION_GIT_CREDENTIAL_SELECTOR_FILENAME =
  '.qwen-extension-git-credentials.json';

const GIT_CREDENTIAL_SERVICE_NAME = 'Qwen Code Extension Git Credentials';
const GIT_CREDENTIAL_KEY_PREFIX = '$qwen:extension-git:v1:';

// 【補足】'stored' は保存して以後の更新でも使う、'one_time' はこのインストール操作でのみ使い保存しない。
export type ExtensionCredentialPersistence = 'stored' | 'one_time';

export interface GitCredential {
  username: string;
  password: string;
}

export interface ExtensionGitCredential extends GitCredential {
  persistence: ExtensionCredentialPersistence;
}

// 【補足】拡張機能ディレクトリに JSON で保存されるセレクタの中身。秘密そのものは含まない。
// backend は保存先（'keychain' または 'encrypted_file'）、secretKey は保存時に使ったキー。
export interface ExtensionGitCredentialSelector {
  version: 1;
  backend: TokenStorageType;
  secretKey: string;
}

export interface ResolvedStoredGitCredential {
  credential: GitCredential;
  selector: ExtensionGitCredentialSelector;
}

// 【補足】保存を「準備」した状態のハンドル。インストールが成功したら commit()、失敗したら discard() で
// 保存済みシークレットを削除する（2 段階コミットの簡易版）。
export interface PreparedStoredGitCredential {
  storageType: TokenStorageType;
  selector: ExtensionGitCredentialSelector;
  commit(): void;
  discard(): Promise<void>;
}

// 【補足】保存済み認証情報が読めない（セレクタが無い/壊れている、シークレットが消えている等）ことを表すエラー。
// 原因の詳細は cause に入れ、メッセージは固定にして秘密やパスを漏らさない【推測】。
// 呼び出し側は code プロパティでこの種別を判別できる。
export class ExtensionCredentialUnavailableError extends Error {
  readonly code = 'extension_credential_unavailable';

  constructor(
    message = 'Stored extension Git credentials are unavailable.',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ExtensionCredentialUnavailableError';
  }
}

const selectorPath = (extensionDir: string): string =>
  path.join(extensionDir, EXTENSION_GIT_CREDENTIAL_SELECTOR_FILENAME);

// 【補足】セレクタに記録されたバックエンドに対応するストレージを直接生成する。
// 保存時は HybridTokenStorage（キーチェーンが使えればそれ、だめなら暗号化ファイル）に任せるが、
// 読み出し・削除は保存時に実際に使われたバックエンドを確実に使うためにこちらを使う。
function createSelectedStorage(backend: TokenStorageType): SecretStorage {
  return backend === TokenStorageType.KEYCHAIN
    ? new KeychainTokenStorage(GIT_CREDENTIAL_SERVICE_NAME)
    : new FileTokenStorage(GIT_CREDENTIAL_SERVICE_NAME);
}

// 【補足】セレクタ JSON を検証する。version が 1、backend が既知の値、secretKey が所定の接頭辞で始まること。
// 接頭辞チェックにより、改ざんされたセレクタで同じストレージ内の無関係なシークレット
// （例: MCP の OAuth トークン）を読ませることを防ぐ【推測】。
// `'version' in value` は in 演算子による型の絞り込み（narrowing）。
function parseSelector(content: string): ExtensionGitCredentialSelector {
  const value: unknown = JSON.parse(content);
  if (
    !value ||
    typeof value !== 'object' ||
    !('version' in value) ||
    value.version !== 1 ||
    !('backend' in value) ||
    !Object.values(TokenStorageType).includes(
      value.backend as TokenStorageType,
    ) ||
    !('secretKey' in value) ||
    typeof value.secretKey !== 'string' ||
    !value.secretKey.startsWith(GIT_CREDENTIAL_KEY_PREFIX)
  ) {
    throw new Error('Stored extension Git credential selector is invalid.');
  }
  return value as ExtensionGitCredentialSelector;
}

// 【補足】セレクタファイルを読む。lstat で確認し、通常ファイルでない・シンボリックリンク・4096 バイト超なら拒否
// （拡張機能ディレクトリの中身は信頼できないので、リンク経由で別ファイルを読ませない）。
// どんな失敗も ExtensionCredentialUnavailableError に包んで投げる。
async function readSelector(
  extensionDir: string,
): Promise<ExtensionGitCredentialSelector> {
  try {
    const target = selectorPath(extensionDir);
    const stats = await fs.lstat(target);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > 4096) {
      throw new Error('Stored extension Git credential selector is invalid.');
    }
    return parseSelector(await fs.readFile(target, 'utf8'));
  } catch (error) {
    if (error instanceof ExtensionCredentialUnavailableError) throw error;
    throw new ExtensionCredentialUnavailableError(undefined, { cause: error });
  }
}

function parseCredential(content: string): GitCredential {
  const value: unknown = JSON.parse(content);
  if (
    !value ||
    typeof value !== 'object' ||
    !('username' in value) ||
    typeof value.username !== 'string' ||
    !('password' in value) ||
    typeof value.password !== 'string'
  ) {
    throw new Error('Stored extension Git credential is invalid.');
  }
  return { username: value.username, password: value.password };
}

// 【補足】拡張機能ディレクトリのセレクタから保存済み認証情報を取り出す（更新時の git 認証に使う）。
// 呼び出し元: extensionManager.ts、github.ts。失敗時は ExtensionCredentialUnavailableError。
export async function resolveStoredGitCredential(
  extensionDir: string,
): Promise<ResolvedStoredGitCredential> {
  try {
    const selector = await readSelector(extensionDir);
    const storage = createSelectedStorage(selector.backend);
    const content = await storage.getSecret(selector.secretKey);
    if (content === null) throw new Error('Stored secret is missing.');
    return { credential: parseCredential(content), selector };
  } catch (error) {
    if (error instanceof ExtensionCredentialUnavailableError) throw error;
    throw new ExtensionCredentialUnavailableError(undefined, { cause: error });
  }
}

export async function removeGitCredentialSelector(
  extensionDir: string,
): Promise<void> {
  await fs.rm(selectorPath(extensionDir), { force: true });
}

// 【補足】セレクタを原子的に書き込む（一時ファイル→リネーム）。権限は 0o600（所有者のみ読み書き）を強制し、
// 書き込み先がシンボリックリンクならたどらない（noFollow）。
export async function writeGitCredentialSelector(
  extensionDir: string,
  selector: ExtensionGitCredentialSelector,
): Promise<void> {
  await atomicWriteJSON(selectorPath(extensionDir), selector, {
    mode: 0o600,
    forceMode: true,
    noFollow: true,
  });
}

// 【補足】新しい認証情報を保存する準備をする（extensionManager.ts のインストール/更新処理から呼ばれる）。
//   1. ランダム UUID 付きのキーでシークレットを保存（HybridTokenStorage が保存先を自動選択）。
//   2. 実際に使われたバックエンドとキーをセレクタとして extensionDir に書く。
//      書き込みに失敗したら保存したシークレットを消して例外を投げ直す（孤立した秘密を残さない）。
//   3. commit()/discard() を持つハンドルを返す。discard() は commit 前に 1 回だけシークレットを削除する。
//      セレクタファイル自体は削除しない（ステージングディレクトリごと破棄される想定【推測】）。
export async function prepareStoredGitCredential(
  extensionDir: string,
  credential: GitCredential,
): Promise<PreparedStoredGitCredential> {
  const storage = new HybridTokenStorage(GIT_CREDENTIAL_SERVICE_NAME);
  const secretKey = `${GIT_CREDENTIAL_KEY_PREFIX}${randomUUID()}`;
  await storage.setSecret(secretKey, JSON.stringify(credential));
  const selector: ExtensionGitCredentialSelector = {
    version: 1,
    backend: await storage.getStorageType(),
    secretKey,
  };
  try {
    await writeGitCredentialSelector(extensionDir, selector);
  } catch (error) {
    await storage.deleteSecret(secretKey).catch(() => undefined);
    throw error;
  }
  let committed = false;
  let discarded = false;
  return {
    storageType: selector.backend,
    selector,
    commit: () => {
      committed = true;
    },
    discard: async () => {
      if (committed || discarded) return;
      const selectedStorage = createSelectedStorage(selector.backend);
      await selectedStorage.deleteSecret(secretKey);
      discarded = true;
    },
  };
}

// 【補足】アンインストール等で認証情報を削除するための関数を返す。
// セレクタは今のうちに読んでおき（ディレクトリ削除前に読む必要がある）、実際のシークレット削除は
// 返されたクロージャを後で呼んだときに行う。呼び出し元: extensionManager.ts。
export async function prepareStoredGitCredentialDeletion(
  extensionDir: string,
): Promise<() => Promise<void>> {
  const selector = await readSelector(extensionDir);
  return async () => {
    const storage = createSelectedStorage(selector.backend);
    await storage.deleteSecret(selector.secretKey);
  };
}
