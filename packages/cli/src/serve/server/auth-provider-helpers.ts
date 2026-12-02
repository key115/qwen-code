/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolveVoiceTransport } from '../../services/voice-model.js';

import * as net from 'node:net';
import { ALL_PROVIDERS, shouldShowStep } from '@qwen-code/qwen-code-core';
import type {
  ServeAuthProviderCatalog,
  ServeAuthProviderDescriptor,
  ServeAuthProviderInstallRequest,
} from '../types.js';

// 【補足】このファイルの役割: Web UI 等の「モデルプロバイダー設定」機能向けヘルパー群。
//   - buildAuthProviderCatalog(): core の ALL_PROVIDERS から、UI に出すプロバイダー一覧（カタログ）を作る
//   - parseAuthProviderInstallRequest(): プロバイダー登録リクエスト（API キー・baseUrl 等）の検証
//   - isBlockedAuthProviderHost(): baseUrl が localhost / プライベート IP 等の内部宛先かを判定する
//     SSRF（Server-Side Request Forgery: サーバーを踏み台に内部ネットワークへアクセスさせる攻撃）対策
// 呼び出し元: packages/cli/src/serve/routes/workspace-auth.ts（GET /workspace/auth/providers、
// POST /workspace/auth/provider）、packages/cli/src/serve/routes/workspace-extensions.ts（URL 検証）。

// 【補足】プロバイダー設定ウィザードの全ステップ（表示順）。プロバイダーごとに不要なものは
// shouldShowStep() で除外される。型 `ServeAuthProviderDescriptor['steps']` はインデックスアクセス型で、
// 別の型のプロパティ型を参照する（Java には無い書き方）。
const AUTH_PROVIDER_STEPS: ServeAuthProviderDescriptor['steps'] = [
  'protocol',
  'wireApi',
  'baseUrl',
  'apiKey',
  'models',
  'advancedConfig',
];

// 【補足】core のプロバイダー定義 1 件を、API 応答用の記述子（descriptor）に変換する。
// `(typeof ALL_PROVIDERS)[number]` は「ALL_PROVIDERS 配列の要素の型」を取り出す型演算。
// 値が定義されているフィールドだけを条件付きスプレッドで載せ、undefined のキーを JSON に出さない。
// 配列はコピー（`[...x]`）して、共有定義を外部から書き換えられないようにしている。
function buildAuthProviderDescriptor(
  provider: (typeof ALL_PROVIDERS)[number],
): ServeAuthProviderDescriptor {
  const steps = AUTH_PROVIDER_STEPS.filter((step) =>
    shouldShowStep(provider, step),
  );
  return {
    id: provider.id,
    label: provider.label,
    description: provider.description,
    ...(provider.uiGroup ? { uiGroup: provider.uiGroup } : {}),
    protocol: provider.protocol,
    ...(provider.protocolOptions
      ? { protocolOptions: [...provider.protocolOptions] }
      : {}),
    ...(provider.baseUrl !== undefined ? { baseUrl: provider.baseUrl } : {}),
    ...(typeof provider.envKey === 'string' ? { envKey: provider.envKey } : {}),
    ...(provider.models
      ? {
          models: provider.models.map((model) => ({
            id: model.id,
            ...(model.contextWindowSize !== undefined
              ? { contextWindowSize: model.contextWindowSize }
              : {}),
            ...(model.enableThinking !== undefined
              ? { enableThinking: model.enableThinking }
              : {}),
            ...(model.modalities ? { modalities: model.modalities } : {}),
            ...(model.description ? { description: model.description } : {}),
          })),
        }
      : {}),
    ...(provider.modelsEditable !== undefined
      ? { modelsEditable: provider.modelsEditable }
      : {}),
    ...(provider.apiKeyPlaceholder
      ? { apiKeyPlaceholder: provider.apiKeyPlaceholder }
      : {}),
    ...(typeof provider.documentationUrl === 'string'
      ? { documentationUrl: provider.documentationUrl }
      : {}),
    ...(provider.showAdvancedConfig !== undefined
      ? { showAdvancedConfig: provider.showAdvancedConfig }
      : {}),
    ...(provider.uiLabels ? { uiLabels: provider.uiLabels } : {}),
    steps,
  };
}

// 【補足】プロバイダーカタログ全体を作る。v はレスポンス形式のバージョン。groups は UI での
// グループ表示（QwenCloud / Alibaba ModelStudio / サードパーティ / カスタム）で、各プロバイダーの
// uiGroup に一致する ID を集めて providerIds にする。label/description は UI 表示用の英語文字列。
export function buildAuthProviderCatalog(
  workspaceCwd: string,
): ServeAuthProviderCatalog {
  const providers = ALL_PROVIDERS.map(buildAuthProviderDescriptor);
  const providerIdsByGroup = (group: string) =>
    providers
      .filter((provider) => provider.uiGroup === group)
      .map((provider) => provider.id);
  return {
    v: 1,
    workspaceCwd,
    providers,
    groups: [
      {
        id: 'qwencloud',
        label: 'QwenCloud',
        description:
          'Official recommended setup: Token Plan or Standard API Key',
        providerIds: providerIdsByGroup('qwencloud'),
      },
      {
        id: 'alibaba',
        label: 'Alibaba ModelStudio',
        description:
          'Official recommended setup: Coding Plan, Token Plan, or Standard API Key',
        providerIds: providerIdsByGroup('alibaba'),
      },
      {
        id: 'third-party',
        label: 'Third-party Providers',
        description: 'Choose a built-in provider and connect with an API key',
        providerIds: providerIdsByGroup('third-party'),
      },
      {
        id: 'custom',
        label: 'Custom Provider',
        description:
          'Manually connect a local server, proxy, or unsupported provider',
        providerIds: providerIdsByGroup('custom'),
      },
    ],
  };
}

// 【補足】文字列配列を正規化する: 非文字列は捨て、前後空白を除去、空文字を除外、重複除去（Set）。
// 結果が空なら undefined（「指定なし」扱い）。
function parseStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result = value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0);
  return result.length > 0 ? [...new Set(result)] : undefined;
}

// 【補足】1 以上 max 以下の整数だけを受け付け、それ以外は undefined にする（無視する）。
function parsePositiveBoundedInteger(
  value: unknown,
  max: number,
): number | undefined {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > max
  ) {
    return undefined;
  }
  return value;
}

// 【補足】IPv4 射影 IPv6 アドレス（`::ffff:7f00:1` など）の後半 16 進 2 グループを、
// ドット区切りの IPv4（例 `127.0.0.1`）に変換する。形式が違えば undefined。
// 例: `7f00:1` → hi=0x7f00, lo=0x0001 → `127.0.0.1`。
function parseIPv4MappedHexSuffix(suffix: string): string | undefined {
  const hexParts = suffix.split(':');
  if (hexParts.length !== 2) return undefined;

  const [hiRaw, loRaw] = hexParts;
  if (!/^[0-9a-f]{1,4}$/i.test(hiRaw) || !/^[0-9a-f]{1,4}$/i.test(loRaw)) {
    return undefined;
  }

  const hi = Number.parseInt(hiRaw, 16);
  const lo = Number.parseInt(loRaw, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

// 【補足】IPv6 アドレスの先頭 16 ビット（hextet）を数値で返す（リンクローカル等の範囲判定用）。
// `::1` のように先頭が省略形の場合は空文字になるので undefined。
function parseIPv6FirstHextet(host: string): number | undefined {
  const first = host.split(':', 1)[0];
  if (!first || !/^[0-9a-f]{1,4}$/i.test(first)) return undefined;
  return Number.parseInt(first, 16);
}

// 【補足】旧来の IPv4 表記の 1 要素をパースする。`0x` 始まりは 16 進、`0` 始まりは 8 進、
// それ以外は 10 進（inet_aton の解釈と同じ）。max を超える値や不正な文字は undefined。
function parseLegacyIPv4Part(value: string, max: number): number | undefined {
  let parsed: number;
  if (/^0x[0-9a-f]+$/i.test(value)) {
    parsed = Number.parseInt(value.slice(2), 16);
  } else if (/^0[0-7]+$/.test(value)) {
    parsed = Number.parseInt(value, 8);
  } else if (/^[0-9]+$/.test(value)) {
    parsed = Number.parseInt(value, 10);
  } else {
    return undefined;
  }
  return parsed <= max ? parsed : undefined;
}

// Match URL parsers that still accept inet_aton-style IPv4 aliases, so blocked
// host checks also catch SSH sources such as git@0177.1:owner/repo.git.
// inet_aton 形式の IPv4 別名表記をいまだに受け付ける URL パーサーに合わせる。これにより、
// ブロック対象ホストの判定が git@0177.1:owner/repo.git のような SSH ソースも捕捉できる。
// 【補足】例: `0177.1` → 8 進 0177=127、最後の要素 1 が残り 3 バイト → `127.0.0.1`。
// `2130706433`（1 要素）→ `127.0.0.1`。正規化した文字列を返し、判定は呼び出し側で行う。
function parseLegacyIPv4Host(host: string): string | undefined {
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4 || parts.some((part) => !part)) {
    return undefined;
  }

  // In legacy one-, two-, and three-part IPv4 forms, the final part carries the
  // remaining bytes rather than a single octet.
  // 旧来の 1・2・3 要素形式の IPv4 では、最後の要素は 1 オクテットではなく残りのバイトすべてを表す。
  const maxLastPart = [0xffffffff, 0xffffff, 0xffff, 0xff][parts.length - 1];
  if (maxLastPart === undefined) return undefined;

  const parsed = parts.map((part, index) =>
    parseLegacyIPv4Part(part, index === parts.length - 1 ? maxLastPart : 0xff),
  );
  if (parsed.some((part) => part === undefined)) return undefined;

  const values = parsed as number[];
  const numeric =
    values.length === 1
      ? values[0]
      : values.length === 2
        ? values[0] * 0x1000000 + values[1]
        : values.length === 3
          ? values[0] * 0x1000000 + values[1] * 0x10000 + values[2]
          : values[0] * 0x1000000 +
            values[1] * 0x10000 +
            values[2] * 0x100 +
            values[3];

  return [
    Math.floor(numeric / 0x1000000) & 0xff,
    Math.floor(numeric / 0x10000) & 0xff,
    Math.floor(numeric / 0x100) & 0xff,
    numeric & 0xff,
  ].join('.');
}

// 【補足】ホスト名が内部宛先（SSRF の標的になりうる）なら true。判定対象:
//   - localhost / *.localhost（末尾のドット `localhost.` も除去して判定）
//   - IPv4: 0.0.0.0/8、10/8、127/8（ループバック）、100.64/10（CGNAT）、169.254/16（リンクローカル。
//     クラウドのメタデータ API 169.254.169.254 を含む）、172.16/12、192.168/16
//   - IPv6: `::`、`::1`、fe80::/10（リンクローカル）、fc00::/7（ユニークローカル）、
//     IPv4 射影アドレス `::ffff:x.x.x.x` は中の IPv4 で再判定（解釈できない形は安全側で true）
// 8 進・16 進などの旧 IPv4 表記は parseLegacyIPv4Host() で正規化してから判定する。
// DNS 名（example.com 等）は解決しないので、名前解決後に内部 IP を指すケースはここでは防げない【推測】。
export function isBlockedAuthProviderHost(hostname: string): boolean {
  const stripped = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  const host = stripped.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;

  const bareHost =
    host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const blocklistHost = parseLegacyIPv4Host(bareHost) ?? bareHost;
  const ipVersion = net.isIP(blocklistHost);
  if (ipVersion === 4) {
    const parts = blocklistHost.split('.').map((part) => Number(part));
    const [a, b] = parts;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b !== undefined && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b !== undefined && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }

  if (ipVersion === 6) {
    if (blocklistHost === '::' || blocklistHost === '::1') return true;
    const firstHextet = parseIPv6FirstHextet(blocklistHost);
    if (
      firstHextet !== undefined &&
      ((firstHextet >= 0xfe80 && firstHextet <= 0xfebf) ||
        (firstHextet & 0xfe00) === 0xfc00)
    ) {
      return true;
    }
    if (blocklistHost.startsWith('::ffff:')) {
      const suffix = blocklistHost.slice('::ffff:'.length);
      if (net.isIP(suffix) === 4) {
        return isBlockedAuthProviderHost(suffix);
      }
      const mappedIPv4 = parseIPv4MappedHexSuffix(suffix);
      return mappedIPv4 ? isBlockedAuthProviderHost(mappedIPv4) : true;
    }
  }

  return false;
}

// 【補足】baseUrl の検証。戻り値は 3 状態:
//   undefined = 未指定（空文字含む）、null = 不正、string = 正規化済み URL（末尾 `/` を除去）
// 不正とみなす条件: 文字列でない、URL として解釈不能、http/https 以外、URL にユーザー名/パスワード
// を含む（認証情報の埋め込み）、allowPrivateBaseUrl でないのに内部宛先ホスト。
function parseAuthProviderBaseUrl(
  value: unknown,
  allowPrivateBaseUrl: boolean,
): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (!allowPrivateBaseUrl && isBlockedAuthProviderHost(parsed.hostname)) {
    return null;
  }
  return parsed.toString().replace(/\/$/, '');
}

// 【補足】判別可能ユニオン（discriminated union）。ok が true なら value、false なら code/error を持つ。
// 呼び出し側は `if (!parsed.ok)` で分岐すると TypeScript が型を絞り込む（Java の Result 型に相当）。
type AuthProviderParseResult =
  | { ok: true; value: ServeAuthProviderInstallRequest }
  | { ok: false; code: string; error: string };

// 【補足】POST /workspace/auth/provider のリクエストボディを検証・正規化する。検証順:
//   1. providerId と apiKey は必須（空白のみも不可）
//   2. wireApi は未指定 / chat-completions / responses のみ
//   3. baseUrl を parseAuthProviderBaseUrl() で検証（allowPrivateBaseUrl でプライベート宛先を許可）
//   4. advancedConfig.purpose は未指定 / image / voice のみで、custom-openai-compatible 専用
//   5. voice（音声文字起こし）: OpenAI プロトコル＋Chat Completions、baseUrl・モデル ID 必須、
//      かつ全モデルが resolveVoiceTransport() で対応済みであること
//   6. image（画像生成）: モデル ID 必須、HTTPS でクエリ・フラグメントの無い baseUrl
//   7. advancedConfig の各項目は型が正しいものだけを拾い、不正な値は黙って無視する
// apiKey は trim せず元の値のまま保存する点に注意（providerId は trim する）。
export function parseAuthProviderInstallRequest(
  body: Record<string, unknown>,
  options?: { allowPrivateBaseUrl?: boolean },
): AuthProviderParseResult {
  const providerId = body['providerId'];
  const apiKey = body['apiKey'];
  if (
    typeof providerId !== 'string' ||
    providerId.trim().length === 0 ||
    typeof apiKey !== 'string' ||
    apiKey.trim().length === 0
  ) {
    return {
      ok: false,
      code: 'invalid_request',
      error: '`providerId` and `apiKey` are required',
    };
  }
  const protocol = body['protocol'];
  const wireApi = body['wireApi'];
  if (
    wireApi !== undefined &&
    wireApi !== 'chat-completions' &&
    wireApi !== 'responses'
  ) {
    return {
      ok: false,
      code: 'invalid_api',
      error: '`wireApi` must be chat-completions or responses',
    };
  }
  const baseUrl = parseAuthProviderBaseUrl(
    body['baseUrl'],
    options?.allowPrivateBaseUrl === true,
  );
  if (baseUrl === null) {
    return {
      ok: false,
      code: 'invalid_base_url',
      error:
        '`baseUrl` must be an http(s) URL without credentials or blocked private-network host',
    };
  }
  const modelIds = parseStringArray(body['modelIds']);
  const rawAdvanced =
    body['advancedConfig'] && typeof body['advancedConfig'] === 'object'
      ? (body['advancedConfig'] as Record<string, unknown>)
      : undefined;
  const purpose = rawAdvanced?.['purpose'];
  if (purpose !== undefined && purpose !== 'image' && purpose !== 'voice') {
    return {
      ok: false,
      code: 'invalid_model_purpose',
      error: 'Invalid model purpose',
    };
  }
  if (purpose && providerId.trim() !== 'custom-openai-compatible') {
    return {
      ok: false,
      code: 'invalid_model_purpose',
      error: 'Model purpose requires a custom provider',
    };
  }
  if (
    purpose === 'voice' &&
    ((protocol ?? 'openai') !== 'openai' ||
      wireApi === 'responses' ||
      !baseUrl ||
      !modelIds?.length ||
      modelIds.some((id) => resolveVoiceTransport(id) === 'unsupported'))
  ) {
    return {
      ok: false,
      code: 'invalid_voice_model',
      error:
        'Voice transcription requires OpenAI Chat Completions and a supported ASR model ID',
    };
  }
  if (
    purpose === 'image' &&
    (!modelIds?.length ||
      !baseUrl?.startsWith('https://') ||
      new URL(baseUrl).search ||
      new URL(baseUrl).hash)
  ) {
    return {
      ok: false,
      code: 'invalid_image_model',
      error:
        'Image generation requires an HTTPS endpoint without query or fragment',
    };
  }
  const rawMultimodal =
    rawAdvanced?.['multimodal'] && typeof rawAdvanced['multimodal'] === 'object'
      ? (rawAdvanced['multimodal'] as Record<string, unknown>)
      : undefined;
  const contextWindowSize = parsePositiveBoundedInteger(
    rawAdvanced?.['contextWindowSize'],
    10_000_000,
  );
  const maxTokens = parsePositiveBoundedInteger(
    rawAdvanced?.['maxTokens'],
    10_000_000,
  );
  const advancedConfig: ServeAuthProviderInstallRequest['advancedConfig'] =
    rawAdvanced
      ? {
          ...(rawAdvanced['replaceExisting'] === true
            ? { replaceExisting: true }
            : {}),
          ...(purpose ? { purpose } : {}),
          ...(typeof rawAdvanced['enableThinking'] === 'boolean'
            ? { enableThinking: rawAdvanced['enableThinking'] }
            : {}),
          ...(rawMultimodal
            ? {
                multimodal: {
                  ...(typeof rawMultimodal['image'] === 'boolean'
                    ? { image: rawMultimodal['image'] }
                    : {}),
                  ...(typeof rawMultimodal['pdf'] === 'boolean'
                    ? { pdf: rawMultimodal['pdf'] }
                    : {}),
                  ...(typeof rawMultimodal['audio'] === 'boolean'
                    ? { audio: rawMultimodal['audio'] }
                    : {}),
                  ...(typeof rawMultimodal['video'] === 'boolean'
                    ? { video: rawMultimodal['video'] }
                    : {}),
                },
              }
            : {}),
          ...(contextWindowSize !== undefined ? { contextWindowSize } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
        }
      : undefined;
  return {
    ok: true,
    value: {
      providerId: providerId.trim(),
      ...(wireApi ? { wireApi } : {}),
      ...(typeof protocol === 'string' && protocol.trim()
        ? {
            protocol:
              protocol.trim() as ServeAuthProviderInstallRequest['protocol'],
          }
        : {}),
      ...(baseUrl ? { baseUrl } : {}),
      apiKey,
      ...(modelIds ? { modelIds } : {}),
      ...(advancedConfig ? { advancedConfig } : {}),
    },
  };
}
