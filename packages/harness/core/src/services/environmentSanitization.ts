/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェルコマンドやフックなどの子プロセスに渡す環境変数から、
// API キー・トークン・パスワードなどの秘密情報を取り除く（redaction）。
// LLM が実行するコマンドは `env` などで環境変数を出力でき、その結果が会話（= LLM プロバイダー）に
// 送られてしまうため、秘密情報が漏れないようにする目的がある。
// 主な呼び出し元: ./shellSpawnPreparation.ts（シェルツールの子プロセス起動準備）、
// ../hooks/hookRunner.ts（フックコマンドの環境変数構築）。
// 判定は「変数名」と「値」の両方で行う（詳細は shouldRedactEnvironmentVariable()）。

import {
  BRAND_ENV_PREFIX,
  BRAND_FIXED_ENV_PREFIX,
  ENV_AGENT_SDK_ENTRYPOINT,
  ENV_SECURITY_SCAN_RULES_FILE,
  ENV_SECURITY_SCAN_SETTINGS_JSON,
} from '../config/brand.js';

// 【補足】サニタイズ設定。
// - allowedEnvironmentVariables: 名前で明示的に通す変数（ただし値が秘密情報っぽければ除去される）
// - blockedEnvironmentVariables: 名前で明示的に除去する変数
// - enableEnvironmentVariableRedaction: false なら（CI 環境以外では）何も除去しない
export type EnvironmentSanitizationConfig = {
  allowedEnvironmentVariables: string[];
  blockedEnvironmentVariables: string[];
  enableEnvironmentVariableRedaction: boolean;
};

// 【補足】環境変数を受け取り、除去対象を取り除いた「新しい」オブジェクトを返す（元の process.env は変更しない）。
// GitHub Actions 上（GITHUB_SHA がある、または SURFACE=Github）では「厳格モード」になり、
// 設定に関係なく、許可リストに無い変数はすべて除去する（公開リポジトリの CI で秘密が漏れるのを防ぐ）。
// 比較のため許可/拒否リストは大文字に正規化した Set にしている。
export function sanitizeEnvironment(
  processEnv: NodeJS.ProcessEnv,
  config: EnvironmentSanitizationConfig,
): NodeJS.ProcessEnv {
  const isStrictSanitization =
    !!processEnv['GITHUB_SHA'] || processEnv['SURFACE'] === 'Github';

  if (!config.enableEnvironmentVariableRedaction && !isStrictSanitization) {
    return { ...processEnv };
  }

  const results: NodeJS.ProcessEnv = {};

  const allowedSet = new Set(
    (config.allowedEnvironmentVariables || []).map((k) => k.toUpperCase()),
  );
  const blockedSet = new Set(
    (config.blockedEnvironmentVariables || []).map((k) => k.toUpperCase()),
  );

  for (const key in processEnv) {
    const value = processEnv[key];

    if (
      !shouldRedactEnvironmentVariable(
        key,
        value,
        allowedSet,
        blockedSet,
        isStrictSanitization,
      )
    ) {
      results[key] = value;
    }
  }

  return results;
}

// 【補足】常に通す変数（シェルやコマンドが正常に動くために必要な、秘密を含まない変数）。
// 厳格モードでもこれらは残る。ReadonlySet は TS の読み取り専用 Set 型（add 等が型エラーになる）。
export const ALWAYS_ALLOWED_ENVIRONMENT_VARIABLES: ReadonlySet<string> =
  new Set([
    // Cross-platform
    // 全プラットフォーム共通
    'PATH',
    // Bash's per-command PATH additions are data, not inline shell source.
    // Bash でコマンドごとに追加する PATH の情報。シェルのソースコードとして埋め込むのではなく、データとして渡すための変数
    `__${BRAND_FIXED_ENV_PREFIX}BASH_PATH_PREFIX`,
    // Windows specific
    // Windows でのみ必要になる変数
    'SYSTEMROOT',
    'COMSPEC',
    'PATHEXT',
    'WINDIR',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'SYSTEMDRIVE',
    // Unix/Linux/macOS specific
    // Unix 系（Linux や macOS）でのみ必要になる変数
    'HOME',
    'LANG',
    'SHELL',
    'TMPDIR',
    'USER',
    'LOGNAME',
    // Terminal capability variables (needed by editors like vim/emacs and
    // interactive commands like top)
    // 端末の機能を表す変数（vim/emacs のようなエディタや top のような対話型コマンドに必要）
    'TERM',
    'COLORTERM',
    // Non-secret SDK session context required by built-in code security.
    // 組み込みのコードセキュリティ機能が必要とする、秘密を含まない SDK セッション情報
    ENV_AGENT_SDK_ENTRYPOINT,
    ENV_SECURITY_SCAN_RULES_FILE,
    ENV_SECURITY_SCAN_SETTINGS_JSON,
    // GitHub Action-related variables
    // GitHub Actions 関連の変数（厳格モードでも、ワークフロー内のコマンドが使えるように残す）
    'ADDITIONAL_CONTEXT',
    'AVAILABLE_LABELS',
    'BRANCH_NAME',
    'DESCRIPTION',
    'EVENT_NAME',
    'GITHUB_ENV',
    'IS_PULL_REQUEST',
    'ISSUES_TO_TRIAGE',
    'ISSUE_BODY',
    'ISSUE_NUMBER',
    'ISSUE_TITLE',
    'PULL_REQUEST_NUMBER',
    'REPOSITORY',
    'TITLE',
    'TRIGGERING_ACTOR',
  ]);

// 【補足】名前だけで必ず除去する変数（接続文字列やクラウドのアカウント識別子など）。
// 設定の許可リストに書かれても getSecureSanitizationConfig() で取り除かれる。
// 【注意】sanitizeEnvironment() 単体では、ユーザーの allowedSet がこの判定より先に評価される。
export const NEVER_ALLOWED_ENVIRONMENT_VARIABLES: ReadonlySet<string> = new Set(
  [
    'CLIENT_ID',
    'DB_URI',
    'CONNECTION_STRING',
    'AWS_DEFAULT_REGION',
    'AZURE_CLIENT_ID',
    'AZURE_TENANT_ID',
    'SLACK_WEBHOOK_URL',
    'TWILIO_ACCOUNT_SID',
    'DATABASE_URL',
    'GOOGLE_CLOUD_PROJECT',
    'GOOGLE_CLOUD_ACCOUNT',
    'FIREBASE_PROJECT_ID',
  ],
);

// 【補足】変数名にこれらの単語を含むものは秘密とみなして除去する（例: OPENAI_API_KEY, GH_TOKEN）。
// `as const` は配列を読み取り専用のタプル型として扱わせる TS の指定。
export const NEVER_ALLOWED_NAME_PATTERNS = [
  /TOKEN/i,
  /SECRET/i,
  /PASSWORD/i,
  /PASSWD/i,
  /KEY/i,
  /AUTH/i,
  /CREDENTIAL/i,
  /CREDS/i,
  /PRIVATE/i,
  /CERT/i,
] as const;

/**
 * Credentials in a URL. A loopback host is exempt: that credential
 * authenticates a relay the host itself started on this machine, not a
 * remote service secret.
 *
 * 日本語
 * URL 中の資格情報（`scheme://user:pass@host` 形式）。ただしループバック（自マシン）のホストは除外する:
 * その資格情報は、ホスト自身がこのマシン上で起動した中継サーバー（relay）の認証用であり、
 * リモートサービスの秘密ではないため。
 * 【補足】キャプチャグループ 2（`(\[[^\]]+\]|[^/\s:]+)`）がホスト部分で、IPv6 の `[::1]` 形式も拾う。
 * `{1,1024}` の上限は、長大な入力で正規表現が極端に遅くなる（ReDoS）のを避けるためと思われる【推測】。
 */
export const CREDENTIALED_URL_VALUE_PATTERN =
  /(https?|ftp|smtp):\/\/[^:\s]{1,1024}:[^@\s]{1,1024}@(\[[^\]]+\]|[^/\s:]+)/i;

// 【補足】値の中身で判定する秘密情報パターン。変数名が無害でも、値がこれらに一致すれば除去する
// （例: MY_VAR=ghp_xxxx のように名前から分からないトークン）。
export const NEVER_ALLOWED_VALUE_PATTERNS = [
  /-----BEGIN (RSA|OPENSSH|EC|PGP) PRIVATE KEY-----/i,
  /-----BEGIN CERTIFICATE-----/i,
  CREDENTIALED_URL_VALUE_PATTERN,
  // GitHub tokens (classic, fine-grained, OAuth, etc.)
  // GitHub のトークン（classic、fine-grained、OAuth など）
  /(ghp|gho|ghu|ghs|ghr|github_pat)_[a-zA-Z0-9_]{36,}/i,
  // Google API keys
  // Google の API キー
  /AIzaSy[a-zA-Z0-9_\\-]{33}/i,
  // Amazon AWS Access Key ID
  // AWS のアクセスキー ID
  /AKIA[A-Z0-9]{16}/i,
  // Generic OAuth/JWT tokens
  // 一般的な OAuth/JWT トークン（`eyJ` は Base64 化した `{"` の先頭。header.payload.signature の 3 部構成）
  /eyJ[a-zA-Z0-9_-]{0,10240}\.[a-zA-Z0-9_-]{0,10240}\.[a-zA-Z0-9_-]{0,10240}/i,
  // Stripe API keys
  // Stripe の API キー
  /(s|r)k_(live|test)_[0-9a-zA-Z]{24}/i,
  // Slack tokens (bot, user, etc.)
  // Slack のトークン（bot 用、user 用など）
  /xox[abpr]-[a-zA-Z0-9-]+/i,
] as const;

/** Whether a credentialed URL points at this machine rather than a remote one. （資格情報付き URL がリモートではなく自マシンを指しているか） */
// 【補足】localhost / *.localhost / ::1 / 127.x.x.x を自マシンとみなす。
// 呼び出し時の value は大文字化済みなので、ホスト部分は toLowerCase() で戻してから比較している。
function isLoopbackCredentialedUrl(value: string): boolean {
  const match = CREDENTIALED_URL_VALUE_PATTERN.exec(value);
  if (!match) return false;
  const host = (match[2] ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    /^127\./.test(host)
  );
}

// 【補足】1 つの環境変数を除去すべきか（true = 除去）を判定する。評価順が重要:
// 1. ブランドの CLI 用変数（<PREFIX>CLI_*）→ 常に残す（CLI 自身の動作に必要）
// 2. 値が秘密情報パターンに一致（自マシン向け URL は除く）→ 除去（許可リストより優先）
// 3. GIT_CONFIG_* → 残す（git の設定を子プロセスに引き継ぐため）
// 4. ユーザー許可リスト → 残す / ユーザー拒否リスト → 除去
// 5. ALWAYS_ALLOWED → 残す / NEVER_ALLOWED → 除去
// 6. 厳格モード（GitHub Actions）→ ここまでで残ると決まらなかったものは全部除去
// 7. 名前が秘密っぽいパターンに一致 → 除去、それ以外は残す
function shouldRedactEnvironmentVariable(
  key: string,
  value: string | undefined,
  allowedSet?: Set<string>,
  blockedSet?: Set<string>,
  isStrictSanitization = false,
): boolean {
  key = key.toUpperCase();
  value = value?.toUpperCase();

  if (key.startsWith(`${BRAND_ENV_PREFIX}CLI_`)) {
    return false;
  }

  if (value) {
    for (const pattern of NEVER_ALLOWED_VALUE_PATTERNS) {
      if (
        pattern === CREDENTIALED_URL_VALUE_PATTERN &&
        isLoopbackCredentialedUrl(value)
      ) {
        continue;
      }
      if (pattern.test(value)) {
        return true;
      }
    }
  }

  if (key.startsWith('GIT_CONFIG_')) {
    return false;
  }

  if (allowedSet?.has(key)) {
    return false;
  }
  if (blockedSet?.has(key)) {
    return true;
  }

  if (ALWAYS_ALLOWED_ENVIRONMENT_VARIABLES.has(key)) {
    return false;
  }

  if (NEVER_ALLOWED_ENVIRONMENT_VARIABLES.has(key)) {
    return true;
  }

  if (isStrictSanitization) {
    return true;
  }

  for (const pattern of NEVER_ALLOWED_NAME_PATTERNS) {
    if (pattern.test(key)) {
      return true;
    }
  }

  return false;
}

/**
 * Merges a partial sanitization config with secure defaults and validates it.
 * This ensures that sensitive environment variables cannot be bypassed by
 * request-provided configurations.
 *
 * 日本語
 * 部分的なサニタイズ設定を安全な既定値とマージし、検証する。
 * これにより、リクエスト側から渡された設定によって機微な環境変数の保護が回避されることを防ぐ。
 *
 * 【補足】処理内容:
 * - 許可リスト = base + requested を連結し、NEVER_ALLOWED の名前や秘密っぽい名前のものを除外
 * - 拒否リスト = base + requested を連結（拒否は増やす分には安全なのでそのまま）
 * - どちらも Set で重複を除く
 * 呼び出し元: ./shellSpawnPreparation.ts。
 */
export function getSecureSanitizationConfig(
  requestedConfig: Partial<EnvironmentSanitizationConfig> = {},
  baseConfig?: EnvironmentSanitizationConfig,
): EnvironmentSanitizationConfig {
  const allowed = [
    ...(baseConfig?.allowedEnvironmentVariables ?? []),
    ...(requestedConfig.allowedEnvironmentVariables ?? []),
  ].filter((key) => {
    const upperKey = key.toUpperCase();
    // Never allow variables that are explicitly forbidden by name
    // 名前で明示的に禁止されている変数は決して許可しない
    if (NEVER_ALLOWED_ENVIRONMENT_VARIABLES.has(upperKey)) {
      return false;
    }
    // Never allow variables that match sensitive name patterns
    // 機微な名前パターンに一致する変数は決して許可しない
    for (const pattern of NEVER_ALLOWED_NAME_PATTERNS) {
      if (pattern.test(upperKey)) {
        return false;
      }
    }
    return true;
  });

  const blocked = [
    ...(baseConfig?.blockedEnvironmentVariables ?? []),
    ...(requestedConfig.blockedEnvironmentVariables ?? []),
  ];

  return {
    allowedEnvironmentVariables: [...new Set(allowed)],
    blockedEnvironmentVariables: [...new Set(blocked)],
    // Redaction must be enabled for secure configurations
    // 安全な設定のためには除去（redaction）を有効にしなければならない
    // 【注意: 実装との差異】コメントは「必ず有効」と読めるが、実装は requested → base の順で値を採用し、
    // どちらも未指定なら false（無効）になる。強制的に true にしているわけではない
    // （ただし GitHub Actions 上では sanitizeEnvironment() 側の厳格モードで除去は行われる）。
    enableEnvironmentVariableRedaction:
      requestedConfig.enableEnvironmentVariableRedaction ??
      baseConfig?.enableEnvironmentVariableRedaction ??
      false,
  };
}
