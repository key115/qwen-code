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
  resolveRepositoryRoot,
  validateEndpoint,
  validateStaticPath,
} from './config.js';
import {
  ConfigurationError,
  parseDeleteDialect,
  parseDeleteInstanceConfig,
} from './schemas.js';
import type { DeleteRuntimeConfiguration } from './types.js';

// 【補足】このファイルの役割: 削除サーバー（delete-main.ts）用の設定を読み込み、検証する。
// 手順は write-config.ts とほぼ同じ:
//   1. QWEN_EXTERNAL_CONTEXT_MEM0_DELETE_CONFIG から v5 インスタンスファイルを読み込み・検証
//   2. 削除ダイアレクトを読み込み・検証
//   3. endpoint・basePath・record.pathPrefix を検証（scope が 1 つ以上あることは JSON Schema の minProperties: 1 で検証済み）
//   4. repositoryRoot を正規化し、プロセスの cwd がその配下にあることを確認
//   5. すべて通ってから資格情報（読み取りと削除の両方ができるもの）を環境変数から読む
// options.env / options.cwd はテスト用の差し替え口。
export async function loadDeleteRuntimeConfiguration(
  options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<DeleteRuntimeConfiguration> {
  const env = options.env ?? process.env;
  const configPath = readRequiredEnvironment(
    env,
    'QWEN_EXTERNAL_CONTEXT_MEM0_DELETE_CONFIG',
  );
  if (!isAbsolute(configPath)) {
    throw new ConfigurationError(
      'Mem0 extension delete configuration path must be absolute.',
    );
  }
  const instance = parseDeleteInstanceConfig(
    await readConfigFile(configPath, 'instance'),
  );
  if (!isAbsolute(instance.dialectPath)) {
    throw new ConfigurationError(
      'Mem0 extension dialect path must be absolute.',
    );
  }
  const dialect = parseDeleteDialect(
    await readConfigFile(instance.dialectPath, 'dialect'),
  );
  validateEndpoint(instance);
  validateStaticPath(instance.endpoint.basePath, true);
  validateStaticPath(dialect.record.pathPrefix, false);
  const repositoryRoot = await resolveRepositoryRoot(instance.repositoryRoot);
  if (
    !(await isWithinRepository(repositoryRoot, options.cwd ?? process.cwd()))
  ) {
    throw new ConfigurationError(
      'Mem0 extension deletion server is outside its repository.',
    );
  }
  return {
    instance: { ...instance, repositoryRoot },
    dialect,
    credential: readRequiredEnvironment(env, instance.credentialEnv),
  };
}
