/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントのツール実行（シェルコマンド等）をコンテナ（docker / podman）内で
// 行うための実行環境ファクトリーを、環境変数 QWEN_AGENT_EXECUTION_BACKEND から組み立てる。
// - packages/cli/src/config/config.ts で agentExecutionBackend() と agentExecutionFactory() の結果が
//   core の Config パラメーター（agentExecutionBackend / executionEnvironmentFactory）に渡される。
// - 実際のコンテナ操作は packages/core/src/services/container-execution-environment.ts が担う。
// セキュリティ上、この設定は `.env` や settings.json などのファイル由来の値では有効にできない
// （リポジトリに置いたファイルで実行方法を変えられないようにするため）。
import type { ExecutionEnvironmentFactory } from '@qwen-code/qwen-code-core/services/execution-environment.js';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';
import { join } from 'node:path';
import { isFileSourcedEnvKey } from './environment.js';
import { getPackageJson } from '../utils/package.js';
import { CUSTOM_SANDBOX_IMAGE_ENV_VAR } from '../utils/processUtils.js';
import { containerTrustedDirectories } from '../utils/container-installation.js';
import {
  CONTAINER_HOME,
  containerEnv,
  trustedProcessEnv,
} from '../utils/container-policy.js';

// 【補足】コンテナ実行を有効にする環境変数名。値は 'docker' または 'podman'（大文字小文字・前後空白は無視）。
export const AGENT_EXECUTION_BACKEND_ENV = 'QWEN_AGENT_EXECUTION_BACKEND';

// 【補足】環境変数を読み、使うコンテナランタイムを返す。未設定なら undefined。
// ファイル由来（fileSourced が true）の値や、docker/podman 以外の値は設定ミスとして例外にする。
// 戻り値型 `'docker' | 'podman' | undefined` は文字列リテラル型のユニオンで、Java の enum に近い役割を持つ。
function agentExecutionRuntime(
  env: NodeJS.ProcessEnv,
  fileSourced: (key: string) => boolean,
): 'docker' | 'podman' | undefined {
  const runtime = env[AGENT_EXECUTION_BACKEND_ENV]?.trim().toLowerCase();
  if (!runtime) return undefined;
  if (fileSourced(AGENT_EXECUTION_BACKEND_ENV)) {
    throw new Error(
      `${AGENT_EXECUTION_BACKEND_ENV} cannot be loaded from an environment file. Export it in the launch environment instead.`,
    );
  }
  if (runtime !== 'docker' && runtime !== 'podman') {
    throw new Error(`${AGENT_EXECUTION_BACKEND_ENV} must be docker or podman.`);
  }
  return runtime;
}

// 【補足】Config に渡すバックエンド種別。ランタイムが設定されていれば 'container'、なければ undefined。
// 引数の既定値（`= process.env` など）はテストで差し替えるためのもの。
export function agentExecutionBackend(
  env: NodeJS.ProcessEnv = process.env,
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
): 'container' | undefined {
  return agentExecutionRuntime(env, fileSourced) ? 'container' : undefined;
}

// 【補足】コンテナ実行環境を生成する非同期ファクトリー関数を返す。コンテナ実行を使わない場合は undefined。
// 環境変数の読み取りや検証はここで即座に行い、イメージ解決やコンテナ作成など重い処理は
// 返した関数が呼ばれたとき（config と AbortSignal を受け取ったとき）まで遅延する。
export function agentExecutionFactory(
  env: NodeJS.ProcessEnv = process.env,
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
): ExecutionEnvironmentFactory | undefined {
  // Sandbox and daemon handoffs do not preserve environment provenance.
  //
  // 日本語
  // サンドボックスやデーモンへ処理を引き渡すと、環境変数の由来を保持できない。
  if (
    process.platform === 'win32' ||
    env['SANDBOX'] ||
    env['QWEN_CODE_SERVE'] === '1'
  )
    return undefined;
  // 【補足】Windows、サンドボックス内（SANDBOX あり）、デーモン（QWEN_CODE_SERVE=1）では無効にする。
  // 以下では、docker/podman コマンド自体を起動するときの環境（runtimeEnv）から、ファイル由来の環境変数を
  // trustedProcessEnv() で取り除く（リポジトリの .env が DOCKER_HOST 等で接続先デーモンを変えられないようにするため）。
  // イメージ指定も同様に、ファイル由来の値は pick() で無視する。
  const runtime = agentExecutionRuntime(env, fileSourced);
  if (!runtime) return undefined;
  const clientEnv = trustedProcessEnv(env, fileSourced);
  const pick = (key: string) =>
    fileSourced(key) ? undefined : env[key]?.trim();
  const imageOverride =
    pick(CUSTOM_SANDBOX_IMAGE_ENV_VAR) || pick('QWEN_SANDBOX_IMAGE');
  // 【補足】返す関数の処理: コンテナ実装を動的 import で読み込み（使わない場合のロードを避ける）、
  // イメージを「環境変数の上書き → package.json の config.sandboxImageUri」の順で決め、
  // CLI バンドルのディレクトリと信頼済みディレクトリをコンテナに見せる設定で実行環境を作る。
  return async (config, signal) => {
    const { ContainerExecutionEnvironment } = await import(
      '@qwen-code/qwen-code-core/services/container-execution-environment.js'
    );
    const packageJson = await getPackageJson();
    const image = imageOverride || packageJson?.config?.sandboxImageUri;
    if (!image) throw new Error('No container execution image is configured.');
    const bundleDirectory = resolveBundleDir(import.meta.url);
    const trustedDirectories = await containerTrustedDirectories(
      bundleDirectory,
      signal,
    );
    return ContainerExecutionEnvironment.create(
      config,
      {
        runtime,
        image,
        bundleDirectory,
        trustedDirectories,
        runtimeEnv: clientEnv,
        containerHome: CONTAINER_HOME,
        environment: containerEnv(join(CONTAINER_HOME, '.npm-cache')),
      },
      signal,
    );
  };
}
