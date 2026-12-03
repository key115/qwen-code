/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 【補足】このファイルの役割: ./oauth-token-storage.ts の MCPOAuthTokenStorage が、OS の
// キーチェーン（keytar 経由のネイティブ資格情報ストア）へ OAuth トークンを書き込む途中で
// 「書き込みの前提（ログイン中の ID など）が無効になった」場合の競合を正しく処理するかを検証する。
// シナリオ:
//   1. 'late-token' の書き込みが keytar.setPassword の中で止まる（保留中）
//   2. その間に ID が無効化され（valid=false）、別の書き込み 'new-token' が始まる
//   3. 保留中の書き込みを再開すると、beforeWrite チェックで失敗し、書き込まれた
//      'late-token' は回収（削除）され、最終的に 'new-token' だけが残る
// 古い ID のトークンがキーチェーンに残る（別ユーザーに漏れる）のを防ぐための、セキュリティ上重要な検証。

// 【補足】keytar のバックエンドを模すインメモリの保存領域と、書き込みを一時停止させる制御用フラグ。
// root は一時ディレクトリ（設定ディレクトリの代わり）。
const backend = vi.hoisted(() => ({
  root: '',
  values: new Map<string, string>(),
  started: false,
  release: undefined as (() => void) | undefined,
}));
// 【補足】グローバル設定ディレクトリを一時ディレクトリに向ける（実ユーザーの設定を汚さない）。
vi.mock('../config/storage.js', async original => {
  const actual = await original<typeof import('../config/storage.js')>();
  return { ...actual, Storage: Object.assign(Object.create(actual.Storage), { getGlobalConfigDir: () => backend.root }) };
});
// 【補足】OS を linux 固定にし、プラットフォーム依存の分岐を揃える。
vi.mock('node:os', async original => ({ ...(await original<typeof import('node:os')>()), platform: () => 'linux' }));
// 【補足】keytar（OS キーチェーンへのネイティブバインディング）のモック。'late-token' を
// 書き込もうとしたときだけ、backend.release が呼ばれるまで待機させる。
vi.mock('keytar', () => ({ default: {
  getPassword: async (service: string, account: string) => backend.values.get(`${service}:${account}`) ?? null,
  setPassword: async (service: string, account: string, value: string) => {
    if (value.includes('late-token')) {
      backend.started = true;
      await new Promise<void>(resolve => { backend.release = resolve; });
    }
    backend.values.set(`${service}:${account}`, value);
  },
  deletePassword: async (service: string, account: string) => backend.values.delete(`${service}:${account}`),
  findCredentials: async () => [],
} }));
import { MCPOAuthTokenStorage } from './oauth-token-storage.js';
import { MCP_ENTERPRISE_SOURCE } from './mcpServerConfig.js';
import { FORCE_ENCRYPTED_FILE_ENV_VAR } from './token-storage/index.js';
import { FORCE_FILE_STORAGE_ENV_VAR, resetKeychainSelection } from '../services/keychainService.js';

// 【補足】キーチェーンの選択状態（どのバックエンドを使うかのキャッシュ）、環境変数、
// 一時ディレクトリをテストごとに片付ける。
afterEach(() => {
  resetKeychainSelection();
  vi.unstubAllEnvs();
  rmSync(backend.root, { recursive: true, force: true });
});

it('reclaims a native Keychain write revoked while pending before allowing the next writer', async () => {
  backend.root = mkdtempSync(join(tmpdir(), 'oauth-native-'));
  resetKeychainSelection();
  // 【補足】環境変数でネイティブキーチェーン経路（ファイル保存ではない方）を選ばせる設定【推測】。
  // 企業（enterprise）由来の設定を使い、サーバーごとのストレージを forServer() で取得する。
  vi.stubEnv(FORCE_ENCRYPTED_FILE_ENV_VAR, 'true');
  vi.stubEnv(FORCE_FILE_STORAGE_ENV_VAR, 'false');
  const config = { url: 'https://example.test/mcp', [MCP_ENTERPRISE_SOURCE]: 'org-user' };
  const storage = MCPOAuthTokenStorage.forServer('docs', config);
  // 【補足】valid は「書き込み時点で ID がまだ有効か」を表す。saveToken の第 7 引数 beforeWrite は
  // 書き込み直前の検証コールバックで、無効なら例外を投げて書き込みを中止させる。
  let valid = true;
  const pending = storage.saveToken('docs', { accessToken: 'late-token', tokenType: 'Bearer' }, undefined, undefined, undefined, undefined,
    () => { if (!valid) throw new Error('identity ended'); }, null).catch(error => error);
  await vi.waitFor(() => expect(backend.started).toBe(true));
  // 【補足】1 本目が保留中に ID を無効化し、2 本目の書き込みを開始してから 1 本目を再開する。
  valid = false;
  const next = storage.saveToken('docs', { accessToken: 'new-token', tokenType: 'Bearer' });
  backend.release!();
  expect(await pending).toMatchObject({ message: 'identity ended' });
  await next;
  expect((await storage.getCredentials('docs'))?.token.accessToken).toBe('new-token');
  // 【補足】キーチェーンのどこにも古いトークンが残っていないこと（回収済み）。
  expect([...backend.values.values()].join('')).not.toContain('late-token');
});
