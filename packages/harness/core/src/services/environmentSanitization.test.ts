/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 環境変数のサニタイズ（秘密情報の除去）を行う ./environmentSanitization.ts のテスト。
// シェルコマンド（services/shellSpawnPreparation.ts、utils/shell-utils.ts）、フック（hooks/hookRunner.ts）、
// MCP の stdio サーバー（mcp/connector/stdioConnector.ts）など、子プロセスを起動する際に
// 親の環境変数をそのまま渡すと、API キーやトークンが LLM が実行するコマンドや外部プログラムに漏れてしまう。
// sanitizeEnvironment は変数ごとに次の順で「除去するか」を判定する（shouldRedactEnvironmentVariable）:
//   1. 名前が `<ブランド接頭辞>CLI_` で始まる → 常に残す（CLI 自身の変数として完全に信頼）
//   2. 値が秘密情報のパターン（秘密鍵、GitHub/AWS/Slack トークン、JWT、認証情報付き URL 等）に一致 → 除去
//      （ただしループバック 127.0.0.1 / localhost への認証付き URL はローカルプロキシ用として残す）
//   3. GIT_CONFIG_ で始まる → 残す
//   4. ユーザー指定の許可リスト → 残す / 拒否リスト → 除去（許可が優先）
//   5. 常に許可する変数（PATH, HOME 等）→ 残す / 常に禁止する変数 → 除去
//   6. 厳格モード（GitHub Actions 上: GITHUB_SHA がある等）→ ここまでで許可されなかったものは全部除去
//   7. 名前が秘密っぽいパターン（TOKEN, SECRET, PASSWORD, KEY 等）に一致 → 除去
// enableEnvironmentVariableRedaction が false かつ厳格モードでなければ何も除去しない。
import { ENV_AGENT_SDK_ENTRYPOINT, ENV_SECURITY_SCAN_SETTINGS_JSON, ENV_SECURITY_SCAN_RULES_FILE } from "../config/brand.js";

import { describe, expect, it } from 'vitest';
import { BRAND_ENV_PREFIX } from '../config/brand.js';
import {
  ALWAYS_ALLOWED_ENVIRONMENT_VARIABLES,
  NEVER_ALLOWED_ENVIRONMENT_VARIABLES,
  NEVER_ALLOWED_NAME_PATTERNS,
  NEVER_ALLOWED_VALUE_PATTERNS,
  sanitizeEnvironment,
  getSecureSanitizationConfig,
} from './environmentSanitization.js';

// 【補足】ユーザー指定の許可/拒否リストは空、サニタイズは有効、という標準的な設定。
const EMPTY_OPTIONS = {
  allowedEnvironmentVariables: [],
  blockedEnvironmentVariables: [],
  enableEnvironmentVariableRedaction: true,
};

describe('sanitizeEnvironment', () => {
  it('should allow safe, common environment variables', () => {
    const env = {
      PATH: '/usr/bin',
      HOME: '/home/user',
      USER: 'user',
      SystemRoot: 'C:\\Windows',
      LANG: 'en_US.UTF-8',
    };
    const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
    expect(sanitized).toEqual(env);
  });

  it('should allow TERM and COLORTERM environment variables', () => {
    const env = {
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    };
    const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
    expect(sanitized).toEqual(env);
  });

  // 【補足】GITHUB_SHA があると厳格モード（CI 上）になり、常時許可リスト以外は SOME_OTHER_VAR のような
  // 無害な変数も含めてすべて除去される。端末の色表示に必要な TERM / COLORTERM は残ることを確認する。
  it('should preserve TERM and COLORTERM even in strict sanitization mode', () => {
    const env = {
      GITHUB_SHA: 'abc123',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      SOME_OTHER_VAR: 'value',
    };
    const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
    expect(sanitized).toEqual({
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    });
  });

  // 【補足】厳格モードでも、SDK の入口種別やセキュリティスキャン設定（秘密ではない情報）を表す変数は
  // 子プロセスで必要なので残す。一方 API_TOKEN は除去される。
  it('should preserve non-secret SDK security context in strict sanitization mode', () => {
    const env = {
      GITHUB_SHA: 'abc123',
      [ENV_AGENT_SDK_ENTRYPOINT]: 'sdk-ts',
      [ENV_SECURITY_SCAN_SETTINGS_JSON]:
        '{"l1StaticCheck":false,"l2LightweightScan":true,"l3DeepScan":false}',
      [ENV_SECURITY_SCAN_RULES_FILE]:
        '/home/user/.qwen/enterprise/org/user/security-scan-rules.json',
      SOME_OTHER_VAR: 'value',
      API_TOKEN: 'secret-value',
    };

    expect(sanitizeEnvironment(env, EMPTY_OPTIONS)).toEqual({
      [ENV_AGENT_SDK_ENTRYPOINT]: 'sdk-ts',
      [ENV_SECURITY_SCAN_SETTINGS_JSON]:
        '{"l1StaticCheck":false,"l2LightweightScan":true,"l3DeepScan":false}',
      [ENV_SECURITY_SCAN_RULES_FILE]:
        '/home/user/.qwen/enterprise/org/user/security-scan-rules.json',
    });
  });

  it('should allow variables prefixed with the brand CLI prefix', () => {
    const foo = `${BRAND_ENV_PREFIX}CLI_FOO`;
    const baz = `${BRAND_ENV_PREFIX}CLI_BAZ`;
    const env = {
      [foo]: 'bar',
      [baz]: 'qux',
    };
    const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
    expect(sanitized).toEqual(env);
  });

  // 【補足】名前が「常に禁止する変数」リスト（denylist）に載っているもの（CLIENT_ID, DB_URI, DATABASE_URL 等）は除去される。
  it('should redact variables with sensitive names from the denylist', () => {
    const env = {
      CLIENT_ID: 'sensitive-id',
      DB_URI: 'sensitive-uri',
      DATABASE_URL: 'sensitive-url',
      SAFE_VAR: 'is-safe',
    };
    const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
    expect(sanitized).toEqual({
      SAFE_VAR: 'is-safe',
    });
  });

  it('should redact variables with names matching all sensitive patterns (case-insensitive)', () => {
    // 【補足】名前のパターン（TOKEN / SECRET / PASSWORD / PASSWD / KEY / AUTH / CREDENTIAL / CREDS / PRIVATE / CERT）に
    // 大文字小文字を問わず一致すれば、値が何であっても除去されることを確認する。
    const env = {
      // Patterns
      // 名前のパターンに一致する変数
      MY_API_TOKEN: 'token-value',
      AppSecret: 'secret-value',
      db_password: 'password-value',
      ORA_PASSWD: 'password-value',
      ANOTHER_KEY: 'key-value',
      some_auth_var: 'auth-value',
      USER_CREDENTIAL: 'cred-value',
      AWS_CREDS: 'creds-value',
      PRIVATE_STUFF: 'private-value',
      SSL_CERT: 'cert-value',
      // Safe variable
      // 安全な変数
      USEFUL_INFO: 'is-ok',
    };
    const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
    expect(sanitized).toEqual({
      USEFUL_INFO: 'is-ok',
    });
  });

  // 【補足】値が PEM 形式の秘密鍵・証明書（-----BEGIN ... -----）で始まるものは、名前に関係なく除去される。
  it('should redact variables with values matching all private key patterns', () => {
    const env = {
      RSA_KEY: '-----BEGIN RSA PRIVATE KEY-----...',
      OPENSSH_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----...',
      EC_KEY: '-----BEGIN EC PRIVATE KEY-----...',
      PGP_KEY: '-----BEGIN PGP PRIVATE KEY-----...',
      CERTIFICATE: '-----BEGIN CERTIFICATE-----...',
      SAFE_VAR: 'is-safe',
    };
    const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
    expect(sanitized).toEqual({
      SAFE_VAR: 'is-safe',
    });
  });

  // 【補足】値の形式から各サービスのトークンを検出して除去することを網羅的に確認する。
  // （GitHub の ghp_ 等、Google の AIza、AWS の AKIA、JWT、Stripe の sk_live_ 等、Slack の xox?-、URL 内の user:password@）
  it('should redact variables with values matching all token and credential patterns', () => {
    const env = {
      // GitHub
      // GitHub のトークン各種
      GITHUB_TOKEN_GHP: 'ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      GITHUB_TOKEN_GHO: 'gho_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      GITHUB_TOKEN_GHU: 'ghu_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      GITHUB_TOKEN_GHS: 'ghs_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      GITHUB_TOKEN_GHR: 'ghr_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      GITHUB_PAT: 'github_pat_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      // Google
      // Google の API キー
      GOOGLE_KEY: 'AIzaSyxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      // AWS
      AWS_KEY: 'AKIAxxxxxxxxxxxxxxxx',
      // JWT
      JWT_TOKEN: 'eyJhbGciOiJIUzI1NiJ9.e30.ZRrHA157xAA_7962-a_3rA',
      // Stripe. Assembled at runtime: GitHub push protection rejects these
      // prefixes followed by a key-length literal, placeholders included.
      // Stripe のキー。実行時に組み立てている: GitHub のプッシュ保護（push protection）は、
      // これらの接頭辞の後にキー長分の文字列リテラルが続くと、ダミー値であってもプッシュを拒否するため。
      STRIPE_SK_LIVE: `sk_live_${'x'.repeat(24)}`,
      STRIPE_RK_LIVE: `rk_live_${'x'.repeat(24)}`,
      STRIPE_SK_TEST: `sk_test_${'x'.repeat(24)}`,
      STRIPE_RK_TEST: `rk_test_${'x'.repeat(24)}`,
      // Slack
      SLACK_XOXB: 'xoxb-xxxxxxxxxxxx-xxxxxxxxxxxx-xxxxxxxx',
      SLACK_XOXA: 'xoxa-xxxxxxxxxxxx-xxxxxxxxxxxx-xxxxxxxx',
      SLACK_XOXP: 'xoxp-xxxxxxxxxxxx-xxxxxxxxxxxx-xxxxxxxx',
      SLACK_XOXB_2: 'xoxr-xxxxxxxxxxxx-xxxxxxxxxxxx-xxxxxxxx',
      // URL Credentials
      // URL に埋め込まれた認証情報
      CREDS_IN_HTTPS_URL: 'https://user:password@example.com',
      CREDS_IN_HTTP_URL: 'http://user:password@example.com',
      CREDS_IN_FTP_URL: 'ftp://user:password@example.com',
      CREDS_IN_SMTP_URL: 'smtp://user:password@example.com',
      // Safe variable
      // 安全な変数
      SAFE_VAR: 'is-safe',
    };
    const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
    expect(sanitized).toEqual({
      SAFE_VAR: 'is-safe',
    });
  });

  // 【補足】ホスト側が子プロセス向けに立てるローカルプロキシ（127.0.0.1 / localhost）は、URL に一時トークンを含む。
  // これを除去すると子プロセスがネットワークに出られなくなるため、ループバック宛ての認証付き URL は例外的に残す。
  // 外部ホスト（example.com）宛ての REMOTE_RELAY は通常どおり除去される。
  it('should keep credentialed loopback URLs used by host proxies', () => {
    const env = {
      HTTP_PROXY: 'http://qoder:runtime-token@127.0.0.1:41234',
      HTTPS_PROXY: 'http://qoder:runtime-token@127.0.0.1:41234',
      http_proxy: 'http://qoder:runtime-token@127.0.0.1:41234',
      https_proxy: 'http://qoder:runtime-token@127.0.0.1:41234',
      LOCALHOST_RELAY: 'http://user:password@localhost:8080',
      REMOTE_RELAY: 'http://user:password@example.com',
      NODE_USE_ENV_PROXY: '1',
    };
    expect(sanitizeEnvironment(env, EMPTY_OPTIONS)).toEqual({
      HTTP_PROXY: 'http://qoder:runtime-token@127.0.0.1:41234',
      HTTPS_PROXY: 'http://qoder:runtime-token@127.0.0.1:41234',
      http_proxy: 'http://qoder:runtime-token@127.0.0.1:41234',
      https_proxy: 'http://qoder:runtime-token@127.0.0.1:41234',
      LOCALHOST_RELAY: 'http://user:password@localhost:8080',
      NODE_USE_ENV_PROXY: '1',
    });
  });

  // 【補足】【注意: 実装との差異】テスト名は「似ているだけの変数は除去しない」だが、期待値で残るのは
  // SAFE_URL と NOT_A_JWT の 2 つだけ。ALMOST_A_TOKEN（名前に TOKEN）、PUBLIC_KEY_INFO / KEYNOTE_SPEAKER（KEY）、
  // CERTIFIED_DIVER（CERT）、AUTHENTICATION_FLOW（AUTH）、PRIVATE_JET_OWNER（PRIVATE）は名前のパターンに
  // 一致して除去される。つまり「値のパターンでは誤検出しないが、名前のパターンは安全側に倒して広く除去する」ことを固定している。
  it('should not redact variables that look similar to sensitive patterns', () => {
    const env = {
      // Not a credential in URL
      // URL だが認証情報は含まない
      SAFE_URL: 'https://example.com/foo/bar',
      // Not a real JWT
      // 本物の JWT ではない
      NOT_A_JWT: 'this.is.not.a.jwt',
      // Too short to be a token
      // トークンとしては短すぎる
      ALMOST_A_TOKEN: 'ghp_12345',
      // Contains a sensitive word, but in a safe context in the value
      // 値に機密っぽい単語を含むが、文脈上は安全
      PUBLIC_KEY_INFO: 'This value describes a public key',
      // Variable names that could be false positives
      // 誤検出になり得る変数名
      KEYNOTE_SPEAKER: 'Dr. Jane Goodall',
      CERTIFIED_DIVER: 'true',
      AUTHENTICATION_FLOW: 'oauth',
      PRIVATE_JET_OWNER: 'false',
    };
    const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
    expect(sanitized).toEqual({
      SAFE_URL: 'https://example.com/foo/bar',
      NOT_A_JWT: 'this.is.not.a.jwt',
    });
  });

  // 【補足】空文字の値は残し、undefined の値は結果に含まれない（toEqual は undefined のプロパティを無視して比較する）。
  it('should not redact variables with undefined or empty values if name is safe', () => {
    const env: NodeJS.ProcessEnv = {
      EMPTY_VAR: '',
      UNDEFINED_VAR: undefined,
      ANOTHER_SAFE_VAR: 'value',
    };
    const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
    expect(sanitized).toEqual({
      EMPTY_VAR: '',
      ANOTHER_SAFE_VAR: 'value',
    });
  });

  it('should allow variables that do not match any redaction rules', () => {
    const env = {
      NODE_ENV: 'development',
      APP_VERSION: '1.0.0',
    };
    const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
    expect(sanitized).toEqual(env);
  });

  it('should handle an empty environment', () => {
    const env = {};
    const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
    expect(sanitized).toEqual({});
  });

  it('should handle a mixed environment with allowed and redacted variables', () => {
    const cliVersion = `${BRAND_ENV_PREFIX}CLI_VERSION`;
    const env = {
      // Allowed
      // 残る変数
      PATH: '/usr/bin',
      HOME: '/home/user',
      [cliVersion]: '1.2.3',
      NODE_ENV: 'production',
      // Redacted by name
      // 名前で除去される変数
      API_KEY: 'should-be-redacted',
      MY_SECRET: 'super-secret',
      // Redacted by value
      // 値で除去される変数
      GH_TOKEN: 'ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      JWT: 'eyJhbGciOiJIUzI1NiJ9.e30.ZRrHA157xAA_7962-a_3rA',
      // Allowed by name but redacted by value
      // 名前では許可されるが、値で除去される変数
      RANDOM_VAR: '-----BEGIN CERTIFICATE-----...',
    };
    const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
    expect(sanitized).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/user',
      [cliVersion]: '1.2.3',
      NODE_ENV: 'production',
    });
  });

  // 【補足】「値を先に検査する」方針の検証: PATH / HOME のような常時許可の名前や、ユーザーが許可リストに入れた名前でも、
  // 値が秘密情報なら除去する（名前による許可で秘密の値が素通りしないように）。
  // 唯一の例外はブランド CLI 接頭辞の変数で、CLI 自身が設定するものとして完全に信頼する。
  describe('value-first security: secret values must be caught even for allowed variable names', () => {
    it('should redact ALWAYS_ALLOWED variables whose values contain a GitHub token', () => {
      const env = {
        HOME: 'ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
        PATH: '/usr/bin',
      };
      const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
      expect(sanitized).toEqual({ PATH: '/usr/bin' });
    });

    it('should redact ALWAYS_ALLOWED variables whose values contain a certificate', () => {
      const env = {
        SHELL:
          '-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----',
        USER: 'alice',
      };
      const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
      expect(sanitized).toEqual({ USER: 'alice' });
    });

    it('should redact user-allowlisted variables whose values contain a secret', () => {
      const env = {
        MY_SAFE_VAR: 'ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
        OTHER: 'fine',
      };
      const sanitized = sanitizeEnvironment(env, {
        allowedEnvironmentVariables: ['MY_SAFE_VAR'],
        blockedEnvironmentVariables: [],
        enableEnvironmentVariableRedaction: true,
      });
      expect(sanitized).toEqual({ OTHER: 'fine' });
    });

    it('should NOT redact brand CLI variables even if their value looks like a secret (fully trusted)', () => {
      const env = {
        [`${BRAND_ENV_PREFIX}CLI_INTERNAL`]:
          'ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      };
      const sanitized = sanitizeEnvironment(env, EMPTY_OPTIONS);
      expect(sanitized).toEqual(env);
    });
  });

  // 【補足】判定時に変数名を大文字化して比較するため、定義済みリストの名前もすべて大文字である必要がある。
  // 正規表現にも i フラグ（大文字小文字を区別しない）が付いていることを次のテストで保証する。
  // どちらも将来リストを編集したときの書き間違いを検出するための「定義の検査」テスト。
  it('should ensure all names in the sets are capitalized', () => {
    for (const name of ALWAYS_ALLOWED_ENVIRONMENT_VARIABLES) {
      expect(name).toBe(name.toUpperCase());
    }
    for (const name of NEVER_ALLOWED_ENVIRONMENT_VARIABLES) {
      expect(name).toBe(name.toUpperCase());
    }
  });

  it('should ensure all of the regex in the patterns lists are case insensitive', () => {
    for (const pattern of NEVER_ALLOWED_NAME_PATTERNS) {
      expect(pattern.flags).toContain('i');
    }
    for (const pattern of NEVER_ALLOWED_VALUE_PATTERNS) {
      expect(pattern.flags).toContain('i');
    }
  });

  // 【補足】以下はユーザー設定の許可/拒否リストの検証。許可リストに入れた MY_TOKEN は（値が秘密パターンに
  // 一致しない限り）名前のパターンに一致しても残る。拒否リストの変数は無害でも除去。両方にあれば許可が優先。
  // リストの指定は大文字小文字を区別しない。
  it('should allow variables specified in allowedEnvironmentVariables', () => {
    const env = {
      MY_TOKEN: 'secret-token',
      OTHER_SECRET: 'another-secret',
    };
    const allowed = ['MY_TOKEN'];
    const sanitized = sanitizeEnvironment(env, {
      allowedEnvironmentVariables: allowed,
      blockedEnvironmentVariables: [],
      enableEnvironmentVariableRedaction: true,
    });
    expect(sanitized).toEqual({
      MY_TOKEN: 'secret-token',
    });
  });

  it('should block variables specified in blockedEnvironmentVariables', () => {
    const env = {
      SAFE_VAR: 'safe-value',
      BLOCKED_VAR: 'blocked-value',
    };
    const blocked = ['BLOCKED_VAR'];
    const sanitized = sanitizeEnvironment(env, {
      allowedEnvironmentVariables: [],
      blockedEnvironmentVariables: blocked,
      enableEnvironmentVariableRedaction: true,
    });
    expect(sanitized).toEqual({
      SAFE_VAR: 'safe-value',
    });
  });

  it('should prioritize allowed over blocked if a variable is in both (though user configuration should avoid this)', () => {
    const env = {
      CONFLICT_VAR: 'value',
    };
    const allowed = ['CONFLICT_VAR'];
    const blocked = ['CONFLICT_VAR'];
    const sanitized = sanitizeEnvironment(env, {
      allowedEnvironmentVariables: allowed,
      blockedEnvironmentVariables: blocked,
      enableEnvironmentVariableRedaction: true,
    });
    expect(sanitized).toEqual({
      CONFLICT_VAR: 'value',
    });
  });

  it('should be case insensitive for allowed and blocked lists', () => {
    const env = {
      MY_TOKEN: 'secret-token',
      BLOCKED_VAR: 'blocked-value',
    };
    const allowed = ['my_token'];
    const blocked = ['blocked_var'];
    const sanitized = sanitizeEnvironment(env, {
      allowedEnvironmentVariables: allowed,
      blockedEnvironmentVariables: blocked,
      enableEnvironmentVariableRedaction: true,
    });
    expect(sanitized).toEqual({
      MY_TOKEN: 'secret-token',
    });
  });

  // 【補足】サニタイズ無効（かつ GITHUB_SHA 等が無く厳格モードでもない）なら、秘密情報を含めて全変数をそのまま返す。
  it('should not perform any redaction if enableEnvironmentVariableRedaction is false', () => {
    const env = {
      MY_API_TOKEN: 'token-value',
      AppSecret: 'secret-value',
      db_password: 'password-value',
      RSA_KEY: '-----BEGIN RSA PRIVATE KEY-----...',
      GITHUB_TOKEN_GHP: 'ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      SAFE_VAR: 'is-safe',
    };
    const options = {
      allowedEnvironmentVariables: [],
      blockedEnvironmentVariables: [],
      enableEnvironmentVariableRedaction: false,
    };
    const sanitized = sanitizeEnvironment(env, options);
    expect(sanitized).toEqual(env);
  });
});

// 【補足】getSecureSanitizationConfig は、基本設定（baseConfig: ユーザー設定など）と
// リクエストで渡された設定（requestedConfig: 外部から来る可能性がある）を安全に合成する。
// 許可リストは両者を結合した上で、常時禁止の名前や秘密っぽい名前のパターンに一致するものを取り除き、
// 外部からの設定で機密変数の除去をすり抜けられないようにする。重複は Set で取り除く。
describe('getSecureSanitizationConfig', () => {
  // 【補足】何も指定しなければサニタイズは無効（false）が既定。
  // 【注意: 実装との差異】実装側（environmentSanitization.ts）には「Redaction must be enabled for secure
  // configurations」というコメントがあるが、実際の既定値は false で、このテストもそれを固定している。
  it('should default enableEnvironmentVariableRedaction to false', () => {
    const config = getSecureSanitizationConfig();
    expect(config.enableEnvironmentVariableRedaction).toBe(false);
  });

  it('should merge allowed and blocked variables from base and requested configs', () => {
    const baseConfig = {
      allowedEnvironmentVariables: ['SAFE_VAR_1'],
      blockedEnvironmentVariables: ['BLOCKED_VAR_1'],
      enableEnvironmentVariableRedaction: true,
    };
    const requestedConfig = {
      allowedEnvironmentVariables: ['SAFE_VAR_2'],
      blockedEnvironmentVariables: ['BLOCKED_VAR_2'],
    };

    const config = getSecureSanitizationConfig(requestedConfig, baseConfig);

    expect(config.allowedEnvironmentVariables).toContain('SAFE_VAR_1');
    expect(config.allowedEnvironmentVariables).toContain('SAFE_VAR_2');
    expect(config.blockedEnvironmentVariables).toContain('BLOCKED_VAR_1');
    expect(config.blockedEnvironmentVariables).toContain('BLOCKED_VAR_2');
  });

  it('should filter out variables from allowed list that match NEVER_ALLOWED_ENVIRONMENT_VARIABLES', () => {
    const requestedConfig = {
      allowedEnvironmentVariables: ['SAFE_VAR', 'GOOGLE_CLOUD_PROJECT'],
    };

    const config = getSecureSanitizationConfig(requestedConfig);

    expect(config.allowedEnvironmentVariables).toContain('SAFE_VAR');
    expect(config.allowedEnvironmentVariables).not.toContain(
      'GOOGLE_CLOUD_PROJECT',
    );
  });

  it('should filter out variables from allowed list that match NEVER_ALLOWED_NAME_PATTERNS', () => {
    const requestedConfig = {
      allowedEnvironmentVariables: ['SAFE_VAR', 'MY_SECRET_TOKEN'],
    };

    const config = getSecureSanitizationConfig(requestedConfig);

    expect(config.allowedEnvironmentVariables).toContain('SAFE_VAR');
    expect(config.allowedEnvironmentVariables).not.toContain('MY_SECRET_TOKEN');
  });

  it('should deduplicate variables in allowed and blocked lists', () => {
    const baseConfig = {
      allowedEnvironmentVariables: ['SAFE_VAR'],
      blockedEnvironmentVariables: ['BLOCKED_VAR'],
      enableEnvironmentVariableRedaction: true,
    };
    const requestedConfig = {
      allowedEnvironmentVariables: ['SAFE_VAR'],
      blockedEnvironmentVariables: ['BLOCKED_VAR'],
    };

    const config = getSecureSanitizationConfig(requestedConfig, baseConfig);

    expect(config.allowedEnvironmentVariables).toEqual(['SAFE_VAR']);
    expect(config.blockedEnvironmentVariables).toEqual(['BLOCKED_VAR']);
  });

  it('should respect requested enableEnvironmentVariableRedaction value', () => {
    const requestedConfig = {
      enableEnvironmentVariableRedaction: false,
    };

    const config = getSecureSanitizationConfig(requestedConfig);

    expect(config.enableEnvironmentVariableRedaction).toBe(false);
  });
});
