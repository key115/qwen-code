/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isAbsolute } from 'node:path';
import {
  isWithinRepository,
  readConfigFile,
  readRequiredEnvironment,
  requireScopeValue,
  resolveRepositoryRoot,
  validateEndpoint,
  validateStaticPath,
} from './config.js';
import {
  ConfigurationError,
  parseWriteDialect,
  parseWriteInstanceConfig,
} from './schemas.js';
import type { WriteRuntimeConfiguration } from './types.js';

// 【補足】このファイルの役割: 書き込みサーバー（write-main.ts）用の設定を読み込み、検証する。
// 検索用（config.ts）の部品（ファイル読み込み・URL/パス/scope 検証・リポジトリ判定）を再利用している。
// 手順:
//   1. QWEN_EXTERNAL_CONTEXT_MEM0_WRITE_CONFIG から v4 インスタンスファイルの絶対パスを得て読み込み・検証
//   2. 書き込みダイアレクトを読み込み・検証
//   3. endpoint・basePath・create.path・scope の整合性を検証
//   4. repositoryRoot を正規化し、プロセスの cwd がその配下にあることを確認
//      （別ワークスペースの設定で誤って書き込まないため。ただし認可境界ではない）
//   5. すべて通ってから資格情報を環境変数から読む
// options.env / options.cwd はテスト用の差し替え口。
export async function loadWriteRuntimeConfiguration(
  options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<WriteRuntimeConfiguration> {
  const env = options.env ?? process.env;
  const configPath = readRequiredEnvironment(
    env,
    'QWEN_EXTERNAL_CONTEXT_MEM0_WRITE_CONFIG',
  );
  if (!isAbsolute(configPath)) {
    throw new ConfigurationError(
      'Mem0 extension write configuration path must be absolute.',
    );
  }
  const instance = parseWriteInstanceConfig(
    await readConfigFile(configPath, 'instance'),
  );
  if (!isAbsolute(instance.dialectPath)) {
    throw new ConfigurationError(
      'Mem0 extension dialect path must be absolute.',
    );
  }
  const dialect = parseWriteDialect(
    await readConfigFile(instance.dialectPath, 'dialect'),
  );
  validateEndpoint(instance);
  validateStaticPath(instance.endpoint.basePath, true);
  validateStaticPath(dialect.create.path, false);
  requireScopeValue(instance.scope.userId, dialect.create.userIdLocation);
  requireScopeValue(instance.scope.agentId, dialect.create.agentIdLocation);
  requireScopeValue(instance.scope.appId, dialect.create.appIdLocation);
  const repositoryRoot = await resolveRepositoryRoot(instance.repositoryRoot);
  if (
    !(await isWithinRepository(repositoryRoot, options.cwd ?? process.cwd()))
  ) {
    throw new ConfigurationError(
      'Mem0 extension writer is outside its repository.',
    );
  }
  return {
    instance: { ...instance, repositoryRoot },
    dialect,
    credential: readRequiredEnvironment(env, instance.credentialEnv),
  };
}
