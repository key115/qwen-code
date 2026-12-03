/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能（Skill / サブエージェント / MCP / プラグイン）の実行計測（features）に載せる
// 「どの実行でも共通の属性」（イベント ID・時刻・セッション ID・CLI バージョン・OS・ロケール・呼び出し元の面など）を収集する。
// 呼び出し元: ./extension-feature-builder.ts の captureExtensionExecution()。
// 値の多くは環境変数（process.env）から読む。キー名は ../config/brand.js でブランドごとに定義されている。

import type { Config } from '../config/config.js';
import { ENV_AGENT_SDK_ENTRYPOINT, ENV_CLIENT_VERSION, ENV_PARENT_SURFACE, ENV_CLI_PARENT_SURFACE, ENV_JB_IDE, ENV_REMOTE_WORKER, BRAND_FIXED_ENV_PREFIX, getClientMetadata } from '../config/brand.js';
import { getVersion } from '../utils/version.js';
import {
  COMMON_EXTENSION_KEYS,
  type ExtensionFeatures,
} from './extension-features.js';

// 【補足】共通属性を集めて返す。戻り値は Partial<ExtensionFeatures>（全プロパティが省略可能になった型）で、
// 呼び出し側で拡張種別ごとの属性とマージされ、normalizeExtensionFeatures() で型チェック・整形される。
export async function captureExtensionCommonFeatures(
  config: Config,
  eventId: string,
  eventTs: string,
): Promise<Partial<ExtensionFeatures>> {
  // 查版本号需要 await，先保存当前身份和环境，避免等待期间归属发生变化。
  // （訳）バージョン番号の取得には await が必要なので、先に現在の身元情報と環境を保存しておき、待機中に帰属が変わらないようにする。
  // 【補足】truthy は環境変数が '1' / 'true' / 'yes' / 'on'（大文字小文字・前後空白無視）なら true を返す小さなヘルパー。
  // 続く parentSurface は「CLI がどこから起動されたか」の判定で、優先順位は次のとおり:
  //   1. 明示指定の環境変数（ENV_PARENT_SURFACE 等）が既知の値ならそれを採用
  //   2. JetBrains IDE の環境変数があれば 'jb_plugin'
  //   3. リモートワーカー／リモートコントローラーなら 'mobile_rc'
  //   4. CI 系の環境変数（GitHub Actions, GitLab CI, Jenkins 等）があれば 'ci'
  //   5. どれでもなければ 'direct_cli'（ユーザーが直接ターミナルで起動）
  const truthy = (name: string) => ['1', 'true', 'yes', 'on'].includes(process.env[name]?.trim().toLowerCase() ?? '');
  const rawParent = process.env[ENV_PARENT_SURFACE] ?? process.env[ENV_CLI_PARENT_SURFACE];
  const parentSurface = ['jb_plugin', 'mobile_rc', 'direct_cli', 'ci', 'unknown'].includes(rawParent ?? '')
    ? rawParent
    : process.env[ENV_JB_IDE]?.trim()
      ? 'jb_plugin'
      : truthy(ENV_REMOTE_WORKER) || truthy(`${BRAND_FIXED_ENV_PREFIX}REMOTE_CONTROLLER`)
        ? 'mobile_rc'
        : ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'TF_BUILD'].some(truthy) || process.env['JENKINS_URL']?.trim() || process.env['TEAMCITY_VERSION']?.trim()
          ? 'ci'
          : 'direct_cli';
  // 【補足】getTimezoneOffset() は「UTC − ローカル時刻」を分で返す（日本なら -540）。符号を反転して UTC からのずれ（+540）にする。
  const offset = -new Date().getTimezoneOffset();
  const fields: Partial<ExtensionFeatures> = {
    sessionId: config.getSessionId(),
    agentSdkEntrypoint: process.env[ENV_AGENT_SDK_ENTRYPOINT]?.trim() ?? '',
    agentSdkVersion: process.env[`${BRAND_FIXED_ENV_PREFIX}AGENT_SDK_VERSION`]?.trim() ?? '',
    agentSdkLanguage: process.env[`${BRAND_FIXED_ENV_PREFIX}AGENT_SDK_LANGUAGE`]?.trim() ?? '',
    parentSurface,
    os: process.platform === 'win32' ? 'windows' : ['darwin', 'linux', 'android'].includes(process.platform) ? process.platform : 'unknown',
    locale: process.env['LC_ALL'] ?? process.env['LC_MESSAGES'] ?? process.env['LANG'] ?? process.env['LANGUAGE'],
    tzOffsetMin: Number.isFinite(offset) ? offset : '',
  };
  // 【補足】COMMON_EXTENSION_KEYS の全キーを必ず含むオブジェクトを作る（値がなければ空文字 ''）。
  // userId や principalId などここで集めていないキーも '' で埋まり、送信データの列（スキーマ）が揃う。
  const common = Object.fromEntries(COMMON_EXTENSION_KEYS.map((key) => [key, fields[key] ?? '']));
  return {
    ...common,
    eventId,
    eventTs,
    product: getClientMetadata().business_product,
    productVersion: process.env[ENV_CLIENT_VERSION] ?? '',
    cliVersion: await getVersion(),
  };
}
