/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { PRIVATE_ACP_CAPABILITY_ENV } from './invocation-context.js';

/**
 * Env vars that carry Qwen-internal credentials or private parent
 * capabilities. These must never be inherited by a child process the agent
 * launches on the user's behalf — shell commands, the monitor tool, or a stdio
 * MCP server — because no legitimate user command needs them and leaking them
 * to arbitrary agent-run commands is a credential-exposure gap (issue #6601).
 *
 * `QWEN_SERVER_TOKEN` is the serve-daemon bearer token, `QWEN_DAEMON_TOKEN`
 * is the channel-daemon worker token, `QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN`
 * is the daemon-local external-tool guard credential (never handed to the
 * ACP child: the daemon holds it for its loopback guard client and every
 * spawn path explicitly scrubs it), `QWEN_CODE_PRIVATE_ACP_CAPABILITY`
 * authenticates the daemon-spawned ACP child, and
 * `QWEN_MANAGED_RUNTIME_BROKER_TOKEN` is the Hosted Harness's Runtime Broker
 * credential. Their direct consumers already scrub them from `process.env`
 * after reading them.
 *
 * The same list gates `$VAR` substitution in settings, extension and hook
 * configuration (`isInternalSecretEnvVar`): those files can come from a
 * repository, and a substituted value is baked into a hook command, URL or
 * header before any child-env sanitization applies.
 *
 * This denylist is intentionally NARROW: it strips only Qwen-internal secrets,
 * NOT third-party credentials such as `GH_TOKEN`, `AWS_*`, or `NPM_TOKEN`.
 * Real shell workflows legitimately depend on inheriting those (`gh`, the AWS
 * CLI, `npm publish`, …), so stripping them here would break user commands.
 * Broader third-party-credential stripping stays scoped to the sandbox / MCP
 * infrastructure paths where it already lives.
 *
 * 日本語
 * Qwen 内部の認証情報や、親プロセスの非公開の権限（capability）を運ぶ環境変数。エージェントがユーザーの
 * 代わりに起動する子プロセス — シェルコマンド、monitor ツール、stdio の MCP サーバー — には決して
 * 継承させてはならない。正当なユーザーコマンドがこれらを必要とすることは無く、エージェントが実行する
 * 任意のコマンドに漏らすのは認証情報の露出という欠陥になるからである（issue #6601）。
 *
 * `QWEN_SERVER_TOKEN` は serve デーモンのベアラートークン、`QWEN_DAEMON_TOKEN` はチャネルデーモンの
 * ワーカートークン、`QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN` はデーモンローカルの外部ツールガード用の
 * 認証情報（ACP の子プロセスには決して渡さない: デーモンがループバックのガードクライアントのために
 * 保持し、すべての起動経路で明示的に除去する）、`QWEN_CODE_PRIVATE_ACP_CAPABILITY` はデーモンが
 * 起動した ACP の子プロセスを認証するもの、`QWEN_MANAGED_RUNTIME_BROKER_TOKEN` は Hosted Harness の
 * Runtime Broker の認証情報である。これらを直接使う側は、読み取った後にすでに `process.env` から除去している。
 *
 * 同じリストは、設定・拡張機能・フックの設定における `$VAR` 置換も制限する（`isInternalSecretEnvVar`）:
 * それらのファイルはリポジトリから来ることがあり、置換された値は、子プロセスの環境変数の浄化が
 * 適用される前に、フックのコマンド・URL・ヘッダーに埋め込まれてしまうからである。
 *
 * この拒否リストは意図的に「狭く」している: 除去するのは Qwen 内部の秘密情報だけで、`GH_TOKEN`、
 * `AWS_*`、`NPM_TOKEN` のようなサードパーティの認証情報は除去しない。実際のシェルのワークフローは
 * 正当にそれらの継承に依存している（`gh`、AWS CLI、`npm publish` など）ので、ここで除去すると
 * ユーザーのコマンドが壊れてしまう。より広範なサードパーティ認証情報の除去は、すでにそれが存在する
 * サンドボックス / MCP の基盤の経路に限定したままにしている。
 *
 * 【補足】このファイルの役割: 子プロセスへ渡す環境変数から Qwen 内部の秘密情報を取り除く。
 * 主な呼び出し元: packages/core/src/services/shellExecutionService.ts（シェルコマンド）、
 * packages/core/src/tools/monitor.ts、packages/core/src/tools/mcp-client.ts（stdio MCP サーバー）、
 * packages/core/src/hooks/envInterpolator.ts（isInternalSecretEnvVar による $VAR 置換の制限）。
 */
export const INTERNAL_SECRET_ENV_VARS: readonly string[] = [
  'QWEN_SERVER_TOKEN',
  'QWEN_DAEMON_TOKEN',
  'QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN',
  'QWEN_MANAGED_RUNTIME_BROKER_TOKEN',
  PRIVATE_ACP_CAPABILITY_ENV,
];

// 【補足】大文字に正規化した名前の Set（大文字小文字を無視した高速な照合用）。
const INTERNAL_SECRET_ENV_VAR_NAMES = new Set(
  INTERNAL_SECRET_ENV_VARS.map((name) => name.toUpperCase()),
);

/**
 * Whether `name` refers to a Qwen-internal secret. The comparison is
 * case-insensitive because `process.env` is case-insensitive on Windows, so
 * `qwen_server_token` reads the same value as `QWEN_SERVER_TOKEN` there.
 *
 * 日本語
 * `name` が Qwen 内部の秘密情報を指すかどうか。Windows では `process.env` が大文字小文字を区別しないため、
 * 比較も大文字小文字を区別しない。Windows では `qwen_server_token` は `QWEN_SERVER_TOKEN` と同じ値を読む。
 */
export function isInternalSecretEnvVar(name: string): boolean {
  return INTERNAL_SECRET_ENV_VAR_NAMES.has(name.toUpperCase());
}

/**
 * Return a shallow copy of `env` with Qwen-internal secrets removed, so it is
 * safe to pass to a child process spawned on the user's behalf. Does not
 * mutate the input.
 *
 * 日本語
 * `env` から Qwen 内部の秘密情報を取り除いた浅いコピーを返し、ユーザーの代わりに起動する子プロセスへ
 * 安全に渡せるようにする。入力は変更しない。
 *
 * @param env The source environment (defaults to `process.env`). （元の環境変数（既定は `process.env`））
 */
export function sanitizeChildEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  // Spread + delete rather than rebuilding by assignment: assignment routes
  // an own `__proto__` key through the prototype setter and drops it, while
  // spread copies it as a plain own property like every other variable.
  //
  // 日本語
  // 代入で作り直すのではなく、スプレッドしてから delete する: 代入だと自身のキー `__proto__` が
  // プロトタイプの setter を経由してしまい失われるが、スプレッドなら他の変数と同じく普通の自身の
  // プロパティとしてコピーされる。
  const sanitized: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(sanitized)) {
    if (isInternalSecretEnvVar(key)) {
      delete sanitized[key];
    }
  }
  return sanitized;
}
