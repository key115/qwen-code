/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  AuthType,
  type AvailableModel,
  type Config,
} from '@qwen-code/qwen-code-core';
import { z } from 'zod';
import { sortModelEntriesForDisplay } from './model-display-order.js';

export const ACP_ROUTE_ID_PREFIX = 'qwen-route:v1:';

export function publicProviderBaseUrl(baseUrl: string): string | undefined {
  if (!/^https?:\/\//i.test(baseUrl.trim())) return undefined;
  try {
    const url = new URL(baseUrl);
    // Clearing the four fields below does not touch `pathname`, so a second
    // authority folded into the path survives all of them and `url.href`
    // re-emits it verbatim: `https://gw/v1/https://user:sk@other/v1` reads
    // empty on username, password, search and hash while the credential is
    // still in the returned string. Enumerating the join characters does not
    // converge — a plain `/` needs no folding at all, and `;` and `{` behave
    // differently only by accident of percent-encoding — so reject the shape
    // rather than list it. A legitimate provider endpoint never carries a
    // second scheme in its path.
    //
    // 日本語
    // 下の 4 項目を消しても `pathname` は変わらない。そのため、
    // パスに取り込まれた 2 つ目のオーソリティは残り、`url.href` が
    // そのまま返す。`https://gw/v1/https://user:sk@other/v1` では
    // username、password、search、hash は空だが、
    // 返り値の文字列に認証情報が残る。区切り文字の列挙では対処しきれない。
    // 単なる `/` には変換が不要で、`;` と `{` の違いも
    // パーセントエンコーディングの副作用にすぎないため、この構造自体を拒否する。
    // 正規のプロバイダーのエンドポイントでは、
    // パスに 2 つ目のスキームが入ることはない。
    if (/:\/\//.test(url.pathname)) return undefined;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
}

function getRouteEndpointIdentity(baseUrl: string | undefined): string | null {
  if (!baseUrl) return null;
  try {
    const url = new URL(baseUrl);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return sanitizeProviderBaseUrl(baseUrl).split(/[?#]/, 1)[0] ?? null;
  }
}

/**
 * ACP model IDs use `${modelId}(${authType})` when that route is unique.
 * Colliding routes receive an opaque selector from `buildAcpModelOptions`.
 *
 * NOTE: The VSCode webview side mirrors this encoding contract in
 * `packages/vscode-ide-companion/src/webview/utils/discontinuedModel.ts` to
 * detect discontinued Qwen OAuth registry models without changing the wire
 * format. If the encoding here evolves (new authTypes, runtime prefix changes,
 * etc.), update that file too.
 *
 * 日本語
 * ACP のモデル ID は、経路を一意に識別できる場合は `${modelId}(${authType})` を使う。
 * 衝突する経路には `buildAcpModelOptions` が内部形式のセレクターを割り当てる。
 * VSCode の Webview 側でも `packages/vscode-ide-companion/src/webview/utils/discontinuedModel.ts` に
 * 同じ形式を実装している。通信形式を変えずに、提供が終了した Qwen OAuth レジストリの
 * モデルを検出するため。認証種別の追加や実行時の接頭辞変更などで
 * この形式を変えるときは、そちらのファイルも更新する。
 */
function formatAcpModelId(modelId: string, authType: AuthType): string {
  return `${modelId}(${authType})`;
}

interface AcpModelOption {
  model: AvailableModel;
  modelId: string;
  effectiveModelId: string;
}

export function buildAcpModelOptions(
  models: readonly AvailableModel[],
): AcpModelOption[] {
  const candidates = models
    .filter(
      (model) =>
        model.fastOnly !== true &&
        model.voiceOnly !== true &&
        model.imageOnly !== true,
    )
    .map((model) => {
      const effectiveModelId =
        model.isRuntimeModel && model.runtimeSnapshotId
          ? model.runtimeSnapshotId
          : model.id;
      return {
        model,
        effectiveModelId,
        legacyModelId: formatAcpModelId(effectiveModelId, model.authType),
      };
    });
  const counts = new Map<string, number>();
  for (const candidate of candidates) {
    counts.set(
      candidate.legacyModelId,
      (counts.get(candidate.legacyModelId) ?? 0) + 1,
    );
  }
  const discriminators = new Set<string>();

  const rows = candidates.map(({ model, effectiveModelId, legacyModelId }) => {
    const discriminator = [
      legacyModelId,
      model.label,
      model.envKey ?? null,
      model.registryBaseUrl === undefined,
      getRouteEndpointIdentity(model.registryBaseUrl ?? model.baseUrl),
    ] as const;
    const discriminatorKey = JSON.stringify(discriminator);
    if (
      counts.get(legacyModelId) !== 1 &&
      discriminators.has(discriminatorKey)
    ) {
      throw new Error(
        `ACP model routes for "${legacyModelId}" need distinct names, envKey values, or public endpoints.`,
      );
    }
    discriminators.add(discriminatorKey);

    return {
      model,
      effectiveModelId,
      modelId:
        counts.get(legacyModelId) === 1
          ? legacyModelId
          : `${ACP_ROUTE_ID_PREFIX}${createHash('sha256')
              .update(discriminatorKey)
              .digest('base64url')
              .slice(0, 16)}`,
    };
  });
  return sortModelEntriesForDisplay(rows);
}

export function resolveAcpModelOption(
  input: string,
  models: readonly AvailableModel[],
): {
  modelId: string;
  authType: AuthType;
  baseUrl?: string;
  registryBaseUrl?: string | null;
  isRuntime: boolean;
} | null {
  const matched = buildAcpModelOptions(models).find(
    (option) => option.modelId === input.trim(),
  );
  if (!matched) return null;
  return {
    modelId: matched.effectiveModelId,
    authType: matched.model.authType,
    ...(matched.model.registryBaseUrl !== undefined
      ? { baseUrl: matched.model.registryBaseUrl }
      : {}),
    ...(!matched.model.isRuntimeModel
      ? { registryBaseUrl: matched.model.registryBaseUrl ?? null }
      : {}),
    isRuntime: matched.model.isRuntimeModel === true,
  };
}

export function resolveAcpFastModelSelector(
  input: string,
  models: readonly AvailableModel[],
): string | null {
  const option = buildAcpModelOptions(models).find(
    (candidate) => candidate.modelId === input.trim(),
  );
  if (!option || option.model.isRuntimeModel || option.model.visionOnly) {
    return null;
  }
  const { model } = option;
  const selector = `${model.authType}:${model.id}`;
  return model.authType === AuthType.QWEN_OAUTH
    ? selector
    : `${selector}\0${model.registryBaseUrl ?? ''}`;
}

export function getCurrentAcpModelId(
  options: readonly AcpModelOption[],
  modelId: string,
  authType?: AuthType,
  registryBaseUrl?: string | null,
): string {
  if (!modelId || !authType) return modelId;
  const matching = options.filter(
    (option) =>
      option.effectiveModelId === modelId && option.model.authType === authType,
  );
  if (matching[0]?.model.isRuntimeModel) return matching[0].modelId;
  if (registryBaseUrl !== undefined) {
    const exact = matching.find(
      (option) => (option.model.registryBaseUrl ?? null) === registryBaseUrl,
    );
    return exact?.modelId ?? modelId;
  }
  return matching.length === 1
    ? matching[0]!.modelId
    : formatAcpModelId(modelId, authType);
}

export function sanitizeProviderBaseUrl(baseUrl: string): string {
  const scheme = baseUrl.match(/^[A-Za-z][A-Za-z\d+.-]*:\/\//);
  if (!scheme) {
    return baseUrl;
  }

  const authorityStart = scheme[0].length;
  const stripAt = (at: number) =>
    `${baseUrl.slice(0, authorityStart)}${baseUrl.slice(at + 1)}`;
  const authorityEnd = findAuthorityEnd(baseUrl, authorityStart);
  const authorityAt = baseUrl
    .slice(authorityStart, authorityEnd)
    .lastIndexOf('@');
  const authorityAtIndex =
    authorityAt === -1 ? -1 : authorityStart + authorityAt;

  try {
    const parsed = new URL(baseUrl);
    if (parsed.username || parsed.password) {
      return authorityAtIndex >= authorityStart
        ? stripAt(authorityAtIndex)
        : baseUrl;
    }
    return baseUrl;
  } catch {
    if (authorityAtIndex >= authorityStart) {
      return stripAt(authorityAtIndex);
    }

    const fallbackAt = findUnescapedUserInfoFallbackAt(
      baseUrl,
      authorityStart,
      authorityEnd,
    );
    return fallbackAt === -1 ? baseUrl : stripAt(fallbackAt);
  }
}

function findUnescapedUserInfoFallbackAt(
  baseUrl: string,
  authorityStart: number,
  authorityEnd: number,
): number {
  const at = baseUrl.lastIndexOf('@');
  if (at < authorityStart || authorityEnd >= at) {
    return -1;
  }

  const colon = baseUrl.indexOf(':', authorityStart);
  if (colon === -1 || colon > authorityEnd) {
    return -1;
  }

  const portCandidate = baseUrl.slice(colon + 1, authorityEnd);
  return /^\d+$/.test(portCandidate) ? -1 : at;
}

function findAuthorityEnd(baseUrl: string, authorityStart: number): number {
  const slash = baseUrl.indexOf('/', authorityStart);
  const query = baseUrl.indexOf('?', authorityStart);
  const hash = baseUrl.indexOf('#', authorityStart);
  let end = baseUrl.length;
  if (slash !== -1) end = Math.min(end, slash);
  if (query !== -1) end = Math.min(end, query);
  if (hash !== -1) end = Math.min(end, hash);
  return end;
}

/**
 * Extracts the base model id from an ACP model id string.
 *
 * If the string ends with `(...)`, the suffix is removed; otherwise returns the
 * trimmed input as-is.
 *
 * 日本語
 * ACP のモデル ID 文字列から元のモデル ID を取り出す。
 * 文字列が `(...)` で終わる場合は接尾部を除き、それ以外は前後の空白を除いた入力を返す。
 */
export function parseAcpBaseModelId(value: string): string {
  const trimmed = value.trim();
  const closeIdx = trimmed.lastIndexOf(')');
  const openIdx = trimmed.lastIndexOf('(');
  if (openIdx >= 0 && closeIdx === trimmed.length - 1 && openIdx < closeIdx) {
    return trimmed.slice(0, openIdx);
  }
  return trimmed;
}

/**
 * Parses an ACP model option string into `{ modelId, authType? }`.
 *
 * Supports the following formats:
 * - `${modelId}(${authType})` - Standard registry model (e.g., "gpt-4(USE_OPENAI)")
 * - `${snapshotId}(${authType})` - Runtime model snapshot (e.g., "$runtime|USE_OPENAI|gpt-4(USE_OPENAI)")
 *   where snapshotId is in format `$runtime|${authType}|${modelId}`
 * - Plain model ID - Returns as-is with no authType
 *
 * If the string ends with `(...)` and `...` is a valid `AuthType`, returns both;
 * otherwise returns the trimmed input as `modelId` only.
 *
 * 日本語
 * ACP のモデル選択肢を解析し、`{ modelId, authType? }` にする。
 * 対応する形式
 * - `${modelId}(${authType})` — 通常のレジストリモデル（例は "gpt-4(USE_OPENAI)"）
 * - `${snapshotId}(${authType})` — 実行時モデルのスナップショット（例は "$runtime|USE_OPENAI|gpt-4(USE_OPENAI)"）
 *   snapshotId の形式は `$runtime|${authType}|${modelId}`
 * - モデル ID のみ — authType を付けずそのまま返す
 * 末尾が `(...)` で、内側の `...` が有効な `AuthType` なら両方を返す。
 * それ以外は前後の空白を除いた入力を `modelId` として返す。
 */
export function parseAcpModelOption(input: string): {
  modelId: string;
  authType?: AuthType;
} {
  const trimmed = input.trim();
  const closeIdx = trimmed.lastIndexOf(')');
  const openIdx = trimmed.lastIndexOf('(');
  if (openIdx >= 0 && closeIdx === trimmed.length - 1 && openIdx < closeIdx) {
    const maybeModelId = trimmed.slice(0, openIdx);
    const maybeAuthType = trimmed.slice(openIdx + 1, closeIdx);
    const parsedAuthType = z.nativeEnum(AuthType).safeParse(maybeAuthType);
    if (parsedAuthType.success) {
      return { modelId: maybeModelId, authType: parsedAuthType.data };
    }
  }
  return { modelId: trimmed };
}

/**
 * Whether a bare `modelId` resolves to the SAME provider identity as the active
 * content generator — same auth type, base URL, and credential env key.
 *
 * A per-turn inline `modelOverride` reuses the active provider's endpoint and
 * credentials and only swaps the model id; it cannot rebuild baseUrl/envKey for
 * a different provider. Any consumer that applies a `submit_prompt` result's
 * `modelOverride` must gate on this so an override naming a same-id model owned
 * by a different provider (or a different auth type) is never silently sent to
 * the active endpoint/account — even if a future (or untrusted) slash command
 * produces the override instead of the validated `/model` command. `modelId` is
 * the bare id without any `(authType)` suffix.
 *
 * 日本語
 * 接尾部のない `modelId` に対応するプロバイダーが、使用中のコンテンツ生成器と
 * 同じ認証種別、ベース URL、認証情報の環境変数キーを持つかを判定する。
 * ターン単位のインライン `modelOverride` は、使用中のエンドポイントと認証情報を再利用し、
 * モデル ID だけを差し替える。別プロバイダー向けに baseUrl や envKey を組み立て直すことはできない。
 * `submit_prompt` の結果の `modelOverride` を適用する箇所は、この判定を必ず通す。
 * これにより、同一 ID のモデルが別プロバイダーや別の認証種別に属する場合に、
 * 使用中のエンドポイントとアカウントへ誤送信することを防ぐ。検証済みの `/model` 以外に、
 * 将来追加されるスラッシュコマンドや信頼できないコマンドが上書きを作る場合も同様。
 * `modelId` は `(authType)` の接尾部を含まない ID を指す。
 */
export function isInlineModelOverrideAllowed(
  config: Config,
  modelId: string,
): boolean {
  const contentGeneratorConfig = config.getContentGeneratorConfig();
  const authType = contentGeneratorConfig?.authType;
  if (!authType) {
    return false;
  }
  const activeBaseUrl = contentGeneratorConfig.baseUrl;
  const activeEnvKey = contentGeneratorConfig.apiKeyEnvKey;
  return config
    .getAvailableModelsForAuthType(authType)
    .filter((m) => !m.fastOnly && !m.voiceOnly && !m.imageOnly)
    .some(
      (m) =>
        m.id === modelId &&
        (m.baseUrl ?? undefined) === (activeBaseUrl ?? undefined) &&
        (m.envKey ?? undefined) === (activeEnvKey ?? undefined),
    );
}
