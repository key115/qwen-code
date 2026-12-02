/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionDeclaration } from '@google/genai';
import type { ToolExecutionOrigin } from '../../core/turn.js';
import type { MediaPolicyToolDescriptor } from '../../tools/tools.js';
import type { OmniMediaRegistryView } from '../../services/media-memory/registry.js';
import { resolveMediaReference } from '../../services/media-memory/registry.js';
import { isPlainRecord } from './types.js';
import type {
  MediaPolicyToolConfigView,
  OmniPolicyToolModelAccessSettings,
} from './types.js';

/**
 * Shared modelAccess resolver + call gate for omni media-policy tools.
 *
 * Media-policy tools are always registered (the fixed-policy orchestrator
 * must be able to find them), but they are fixed-policy-only by default:
 * only `omni.processing.policyTools.<name>.modelAccess.enabled: true`
 * makes them callable by the model or by direct client calls. The gate
 * must hold on every surface at once — declaration lists, ToolSearch
 * keyword + select, the CoreToolScheduler, and ACP's Session.runTool() —
 * so all of them call into this module rather than re-deriving the rule.
 *
 * 日本語
 * omni メディアポリシーツール用の共通 modelAccess 解決処理 + 呼び出しゲート。
 *
 * メディアポリシーツールは常に登録される（固定ポリシーのオーケストレーターが見つけられる
 * 必要があるため）が、既定では固定ポリシー専用である: `omni.processing.policyTools.<name>.modelAccess.enabled: true`
 * のときだけ、モデルやクライアントからの直接呼び出しが可能になる。このゲートはすべての経路で同時に
 * 成り立たなければならない — 宣言リスト、ToolSearch のキーワード検索 + select、CoreToolScheduler、
 * ACP の Session.runTool() — ので、どれもルールを独自に導出せずこのモジュールを呼ぶ。
 *
 * 【補足】このファイルの役割と主な呼び出し元:
 * - projectMediaPolicyToolDeclaration: ./tools/media-policy-tool.ts の schema ゲッター（モデルに見せる宣言）
 * - isMediaPolicyToolHiddenFromModel: packages/core/src/tools/tool-registry.ts、tools/tool-search.ts、
 *   packages/cli/src/ui/commands/toolsCommand.ts（モデルから隠すかどうか）
 * - evaluateMediaPolicyToolCall: packages/core/src/core/coreToolScheduler.ts と
 *   packages/cli/src/acp-integration/session/Session.ts（実行直前の権限・引数ゲート）
 */

/** Historical name this module exported for its config view; kept as an
 * alias of the shared type so existing importers stay valid. */
/** 日本語: このモジュールが設定ビューとして以前エクスポートしていた名前。既存の import 元が
 * 壊れないよう、共通の型の別名として残している。 */
export type MediaPolicyConfigView = MediaPolicyToolConfigView;

/** Resolved modelAccess for one tool: always concrete (defaults applied). */
/** 日本語: 1 ツール分の解決済み modelAccess。常に具体値（既定値を適用済み）。 */
export interface ResolvedMediaPolicyModelAccess {
  /** Whether model/client-origin calls are allowed. Default false. */
  /** 日本語: モデル/クライアント起点の呼び出しを許可するか。既定は false。 */
  enabled: boolean;
  // 【補足】defaultArguments はモデルが上書きできる既定値、lockedArguments は運用者が固定し
  // モデルが指定してはならない値。
  defaultArguments: Record<string, unknown>;
  lockedArguments: Record<string, unknown>;
  /** Model-facing description override for the declaration projection. */
  /** 日本語: 宣言の射影（モデルに見せる形）で使うモデル向け説明の上書き。 */
  description?: string;
  /** Narrowing-only projection over the native parameter schema. */
  /** 日本語: ネイティブのパラメータースキーマに対する「狭めるだけ」の射影。 */
  parameterSchema?: Record<string, unknown>;
}

/**
 * Read `omni.processing.policyTools.<toolName>.modelAccess` leniently:
 * anything absent or malformed resolves to the fail-closed default
 * (`enabled: false`, no argument projection).
 *
 * 日本語
 * `omni.processing.policyTools.<toolName>.modelAccess` を寛容に読む: 存在しない・不正な値は
 * すべて fail-closed な既定（`enabled: false`、引数の射影なし）に解決される。
 * 【補足】厳格な検証は起動時に ./config.ts の validatePolicyTools が済ませているので、
 * ここでは例外を投げずに安全側の既定へ倒すだけにしている。
 */
export function resolveMediaPolicyModelAccess(
  config: MediaPolicyConfigView,
  toolName: string,
): ResolvedMediaPolicyModelAccess {
  const entry = config.getOmniPolicyToolsSettings?.()?.[toolName];
  const modelAccess: OmniPolicyToolModelAccessSettings | undefined =
    isPlainRecord(entry) && isPlainRecord(entry['modelAccess'])
      ? (entry['modelAccess'] as OmniPolicyToolModelAccessSettings)
      : undefined;
  return {
    enabled: modelAccess?.enabled === true,
    defaultArguments: isPlainRecord(modelAccess?.defaultArguments)
      ? modelAccess.defaultArguments
      : {},
    lockedArguments: isPlainRecord(modelAccess?.lockedArguments)
      ? modelAccess.lockedArguments
      : {},
    description:
      typeof modelAccess?.description === 'string' &&
      modelAccess.description !== ''
        ? modelAccess.description
        : undefined,
    parameterSchema: isPlainRecord(modelAccess?.parameterSchema)
      ? modelAccess.parameterSchema
      : undefined,
  };
}

/**
 * Model-visible declaration for a media-policy tool (decision D6, policy
 * design §9.4): the projection is applied at the SINGLE `schema` getter
 * the declaration surfaces read, while validation keeps using the native
 * schema (the harness-injected arguments the projection hides must stay
 * valid).
 *
 * Shape: the native parametersJsonSchema minus every
 * `modelAccess.lockedArguments` key (removed from `properties` and
 * `required` — the model must not see arguments it is forbidden to pass),
 * then — when `modelAccess.parameterSchema` is configured — narrowed to
 * the properties it names, with each named property's constraints merged
 * over the native ones. A projection property with no native counterpart
 * is ignored (narrowing-only: the projection can never ADD surface).
 * `modelAccess.description` overrides the tool description when set.
 *
 * 日本語
 * メディアポリシーツールのモデル向け宣言（決定 D6、ポリシー設計 §9.4）: 射影は宣言の各経路が読む
 * 「単一の」`schema` ゲッターで適用され、検証はネイティブのスキーマを使い続ける（射影が隠す、
 * ハーネスが注入する引数は有効なままでなければならない）。
 *
 * 形: ネイティブの parametersJsonSchema から `modelAccess.lockedArguments` のキーをすべて除き
 * （`properties` と `required` から削除 — モデルは渡すことを禁じられた引数を見てはならない）、
 * 次に — `modelAccess.parameterSchema` が設定されていれば — それが挙げるプロパティだけに狭め、
 * 挙げられた各プロパティの制約をネイティブの制約の上にマージする。ネイティブに対応のない射影の
 * プロパティは無視される（狭めるだけ: 射影が面を「追加」することは決してない）。
 * `modelAccess.description` が設定されていればツールの説明を上書きする。
 */
export function projectMediaPolicyToolDeclaration(
  config: MediaPolicyConfigView,
  native: {
    name: string;
    description: string;
    parametersJsonSchema: unknown;
    /** Descriptor-declared operator-only keys — hidden from the model
     * exactly like lockedArguments (the model must not see arguments the
     * gate forbids it to pass). */
    /** 日本語: 記述子が宣言した運用者専用（operator-only）のキー — lockedArguments と全く同様に
     * モデルから隠す（モデルは、ゲートが渡すことを禁じる引数を見てはならない）。 */
    operatorOnlyParams?: readonly string[];
  },
): FunctionDeclaration {
  const access = resolveMediaPolicyModelAccess(config, native.name);
  const description = access.description ?? native.description;
  const schema = isPlainRecord(native.parametersJsonSchema)
    ? native.parametersJsonSchema
    : undefined;
  const nativeProps =
    schema && isPlainRecord(schema['properties'])
      ? schema['properties']
      : undefined;
  // 【補足】スキーマが無い・properties が無い場合は射影できないので、説明だけ差し替えてそのまま返す。
  if (!schema || !nativeProps) {
    return {
      name: native.name,
      description,
      parametersJsonSchema: native.parametersJsonSchema,
    };
  }
  const lockedKeys = new Set([
    ...Object.keys(access.lockedArguments),
    ...(native.operatorOnlyParams ?? []),
  ]);
  const narrowProps =
    access.parameterSchema &&
    isPlainRecord(access.parameterSchema['properties'])
      ? (access.parameterSchema['properties'] as Record<string, unknown>)
      : undefined;
  // 【補足】ロック/運用者専用キーを除外し、narrowProps があればそれに含まれるキーだけを残す。
  // 上書きは `{ ...value, ...override }`（後勝ちのスプレッド）でネイティブ制約にマージする。
  const properties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(nativeProps)) {
    if (lockedKeys.has(key)) continue;
    if (narrowProps && !(key in narrowProps)) continue;
    const override = narrowProps?.[key];
    properties[key] =
      isPlainRecord(override) && isPlainRecord(value)
        ? { ...value, ...override }
        : value;
  }
  // 【補足】required も残ったプロパティだけに絞る。`(key): key is string` は型述語（type predicate）で、
  // filter の結果の型を string[] に絞り込む。
  const required = Array.isArray(schema['required'])
    ? (schema['required'] as unknown[]).filter(
        (key): key is string => typeof key === 'string' && key in properties,
      )
    : undefined;
  return {
    name: native.name,
    description,
    parametersJsonSchema: {
      ...schema,
      properties,
      ...(required !== undefined ? { required } : {}),
    },
  };
}

/**
 * Whether a tool must be hidden from model-facing declaration surfaces
 * (initial declarations, subagent filtered declarations, ToolSearch
 * keyword candidates and exact-select). True iff the tool is a
 * media-policy tool whose modelAccess is not enabled.
 *
 * 日本語
 * ツールをモデル向けの宣言経路（初期の宣言、サブエージェント用にフィルタされた宣言、ToolSearch の
 * キーワード候補と完全一致の select）から隠さなければならないか。ツールがメディアポリシーツールで、
 * かつ modelAccess が有効でない場合に限り true。
 */
export function isMediaPolicyToolHiddenFromModel(
  config: MediaPolicyConfigView,
  tool: { name: string; mediaPolicyDescriptor?: MediaPolicyToolDescriptor },
): boolean {
  if (!tool.mediaPolicyDescriptor) return false;
  return !resolveMediaPolicyModelAccess(config, tool.name).enabled;
}

/** Outcome of {@link evaluateMediaPolicyToolCall}. */
/** 日本語: {@link evaluateMediaPolicyToolCall} の結果。
 * 【補足】outcome で判別するユニオン型。pass なら実行に使う args、reject なら理由とメッセージ。 */
export type MediaPolicyCallGateResult =
  | {
      outcome: 'pass';
      /** Arguments to build the invocation with. For gated model/client
       * calls this is defaults + caller args + lockedArguments; for
       * everything else it is the caller args unchanged. */
      /** 日本語: 呼び出しの構築に使う引数。ゲート対象のモデル/クライアント呼び出しでは
       * 既定値 + 呼び出し元の引数 + lockedArguments、それ以外は呼び出し元の引数そのまま。 */
      args: Record<string, unknown>;
    }
  | {
      outcome: 'reject';
      /** 'execution_denied' → the call may not run at all;
       * 'invalid_params' → a parameter-level error the model can fix. */
      /** 日本語: 'execution_denied' → 呼び出しはそもそも実行できない。
       * 'invalid_params' → モデルが修正できるパラメーターレベルのエラー。 */
      reason: 'execution_denied' | 'invalid_params';
      message: string;
    };

/**
 * Execution-time gate applied by CoreToolScheduler and ACP Session.runTool
 * before an invocation is built:
 *
 * - a `fixed_policy` origin on a NON-media-policy tool is rejected
 *   (defense in depth — origins are never deserialized, but a forged
 *   origin must not become a permission bypass for Shell/Edit/MCP);
 * - a `fixed_policy` origin on a media-policy tool passes untouched (the
 *   orchestrator already resolved its own `arguments`; modelAccess does
 *   not apply to fixed calls);
 * - a model/client-origin call of a media-policy tool requires
 *   `modelAccess.enabled`, may reference its input by opaque session
 *   `resourceId` INSTEAD of `inputPath` (resolved here to the real
 *   locator — memory design M §5.2; for path-less media the model never
 *   learns the path, while a model-visible local file was shown its own
 *   path and may name it here or in `inputPath`),
 *   must not name any lockedArguments key explicitly, and gets
 *   defaults + lockedArguments merged in;
 * - everything else passes untouched.
 *
 * A missing origin fails closed as `{ kind: 'model' }`.
 *
 * 日本語
 * 呼び出しを構築する前に CoreToolScheduler と ACP Session.runTool が適用する実行時ゲート:
 *
 * - メディアポリシー「でない」ツールへの `fixed_policy` 起点は拒否する（多層防御 — 起点は
 *   デシリアライズされることはないが、偽造された起点が Shell/Edit/MCP の権限回避になってはならない）。
 * - メディアポリシーツールへの `fixed_policy` 起点はそのまま通す（オーケストレーターが自前の
 *   `arguments` をすでに解決済み。modelAccess は固定呼び出しには適用されない）。
 * - メディアポリシーツールのモデル/クライアント起点の呼び出しは `modelAccess.enabled` を必要とし、
 *   入力を `inputPath` の「代わりに」不透明なセッション `resourceId` で参照できる（ここで実際の
 *   ロケーターに解決される — メモリー設計 M §5.2。パスを持たないメディアではモデルはパスを知らず、
 *   モデルに見えるローカルファイルでは自身のパスが示されているので、ここか `inputPath` で指定できる）。
 *   lockedArguments のキーを明示的に指定してはならず、既定値 + lockedArguments がマージされる。
 * - それ以外はすべてそのまま通す。
 *
 * 起点が無い場合は `{ kind: 'model' }` として fail closed（安全側）に扱う。
 *
 * 【補足】処理順: 起点判定 → modelAccess.enabled 確認 → resourceId の解決（モダリティ照合を含む）
 * → lockedArguments 違反の検査 → operatorOnly 違反の検査 → 既定値 + 引数 + ロック値をマージして pass。
 */
export function evaluateMediaPolicyToolCall(params: {
  config: MediaPolicyConfigView & OmniMediaRegistryView;
  tool: { name: string; mediaPolicyDescriptor?: MediaPolicyToolDescriptor };
  args: Record<string, unknown>;
  executionOrigin: ToolExecutionOrigin | undefined;
}): MediaPolicyCallGateResult {
  const { config, tool } = params;
  let args = params.args;
  const origin = params.executionOrigin ?? { kind: 'model' };

  if (origin.kind === 'fixed_policy') {
    if (!tool.mediaPolicyDescriptor) {
      return {
        outcome: 'reject',
        reason: 'execution_denied',
        message:
          `Tool "${tool.name}" cannot run with a fixed-policy execution ` +
          `origin: it is not a media policy tool.`,
      };
    }
    return { outcome: 'pass', args };
  }

  if (!tool.mediaPolicyDescriptor) {
    return { outcome: 'pass', args };
  }

  const access = resolveMediaPolicyModelAccess(config, tool.name);
  if (!access.enabled) {
    return {
      outcome: 'reject',
      reason: 'execution_denied',
      message:
        `Tool "${tool.name}" is an omni media policy tool reserved for ` +
        `fixed-policy orchestration. Direct calls require ` +
        `"omni.processing.policyTools.${tool.name}.modelAccess.enabled": true.`,
    };
  }

  // Session-reference input (M §5.2): a gated caller may name its source by
  // the reference it was shown in a 【媒体路径】 / 【媒体资源】 annotation
  // instead of a real path — the opaque handle minted at delivery/recall, or,
  // for a model-visible local file, the absolute path itself.
  // `resolveMediaReference` accepts either form (reversing a displayed path
  // back to its binding, same as active recall). Resolution happens BEFORE the
  // lockedArguments check so a resolved inputPath cannot sidestep an
  // operator-pinned input.
  //
  // 日本語
  // セッション参照による入力（M §5.2）: ゲート対象の呼び出し元は、実際のパスの代わりに
  // 【媒体路径】/【媒体资源】注釈で示された参照で入力元を指定できる — 送信/想起時に発行された
  // 不透明なハンドル、またはモデルに見えるローカルファイルなら絶対パスそのもの。
  // `resolveMediaReference` はどちらの形式も受け付ける（表示されたパスをバインディングへ逆引きする。
  // 能動的想起と同じ）。解決は lockedArguments チェックの「前に」行うので、解決された inputPath が
  // 運用者が固定した入力を迂回することはできない。
  if (typeof args['resourceId'] === 'string') {
    if (args['inputPath'] !== undefined) {
      return {
        outcome: 'reject',
        reason: 'invalid_params',
        message:
          `Invalid parameters for tool "${tool.name}": provide exactly ` +
          `one of "inputPath" or "resourceId", not both.`,
      };
    }
    const registry = config.getOmniMediaResourceRegistry?.();
    const binding = registry
      ? resolveMediaReference(registry, args['resourceId'])
      : undefined;
    if (!binding) {
      // Neither an issued handle nor the path of a file delivered this
      // session (fabricated or stale cross-session reference) — reject,
      // never guess (M §9.2 stance).
      // 日本語: 発行済みのハンドルでも、このセッションで送信したファイルのパスでもない
      // （捏造された、または古いセッションをまたぐ参照）— 推測せず拒否する（M §9.2 の方針）。
      return {
        outcome: 'reject',
        reason: 'invalid_params',
        message:
          `Invalid parameters for tool "${tool.name}": resourceId ` +
          `"${args['resourceId']}" matches no media delivered this session. ` +
          `Use a handle or the absolute path from a 【媒体资源】 annotation ` +
          `or a recall result.`,
      };
    }
    // The handle's modality must be one this tool declares consuming. The
    // fixed-policy path validates this at startup; a gated caller holds
    // only opaque handles, so mixing two up is easy — and without this the
    // mistake becomes a spawned ffmpeg that burns the tool timeout and
    // returns an opaque stderr tail, instead of an instant parameter error
    // the caller can correct.
    //
    // 日本語
    // ハンドルのモダリティは、このツールが入力として宣言したものでなければならない。固定ポリシーの
    // 経路では起動時に検証されるが、ゲート対象の呼び出し元は不透明なハンドルしか持たないので
    // 取り違えやすい — このチェックが無いと、その誤りは ffmpeg を起動してツールのタイムアウトを
    // 使い切り、分かりにくい stderr の末尾を返すことになる。呼び出し元が直せる即時のパラメーター
    // エラーにする代わりに。
    const accepted = tool.mediaPolicyDescriptor.inputMediaTypes;
    if (accepted !== undefined && !accepted.includes(binding.mediaType)) {
      return {
        outcome: 'reject',
        reason: 'invalid_params',
        message:
          `Invalid parameters for tool "${tool.name}": resourceId ` +
          `"${args['resourceId']}" names ${binding.mediaType} media, but ` +
          `this tool accepts ${accepted.join(', ')}. Pass a handle whose ` +
          `media type matches.`,
      };
    }
    // 【補足】分割代入の残余（rest）構文で resourceId を取り除き、解決したファイル参照を inputPath に入れる。
    // `_resourceId` の先頭アンダースコアは「未使用変数」の lint 警告を避ける慣例。
    const { resourceId: _resourceId, ...rest } = args;
    args = { ...rest, inputPath: binding.fileRef };
  }

  // 【補足】呼び出し元がロック済みのキーを明示指定していたら拒否する（黙って上書きせず、モデルに直させる）。
  const lockedKeys = Object.keys(access.lockedArguments);
  const violations = lockedKeys.filter((key) =>
    Object.prototype.hasOwnProperty.call(args, key),
  );
  if (violations.length > 0) {
    return {
      outcome: 'reject',
      reason: 'invalid_params',
      message:
        `Invalid parameters for tool "${tool.name}": ` +
        `${violations.map((k) => `"${k}"`).join(', ')} ` +
        `${violations.length === 1 ? 'is' : 'are'} locked by configuration ` +
        `and must not be provided. Remove ${
          violations.length === 1 ? 'it' : 'them'
        } and retry.`,
    };
  }

  // Operator-only parameters (descriptor-declared, e.g. endpoint base URL
  // + credential env-var name): a gated caller must never set them — a
  // model-controlled endpoint/credential pair would let injected content
  // exfiltrate arbitrary environment secrets to an attacker host. They
  // remain settable through settings / defaultArguments / lockedArguments
  // (operator-controlled surfaces only).
  //
  // 日本語
  // 運用者専用のパラメーター（記述子が宣言するもの。例: エンドポイントのベース URL + 認証情報の
  // 環境変数名）: ゲート対象の呼び出し元は決して設定してはならない — モデルが制御できる
  // エンドポイント/認証情報の組は、注入されたコンテンツが任意の環境変数の秘密を攻撃者のホストへ
  // 持ち出すことを可能にしてしまう。これらは settings / defaultArguments / lockedArguments
  // （運用者が制御する経路のみ）からは引き続き設定できる。
  const operatorViolations = (
    tool.mediaPolicyDescriptor.operatorOnlyParams ?? []
  ).filter((key) => Object.prototype.hasOwnProperty.call(args, key));
  if (operatorViolations.length > 0) {
    return {
      outcome: 'reject',
      reason: 'invalid_params',
      message:
        `Invalid parameters for tool "${tool.name}": ` +
        `${operatorViolations.map((k) => `"${k}"`).join(', ')} ` +
        `${operatorViolations.length === 1 ? 'is' : 'are'} operator-only ` +
        `(set via omni.processing.policyTools.${tool.name} configuration) ` +
        `and must not be provided by the caller. Remove ${
          operatorViolations.length === 1 ? 'it' : 'them'
        } and retry.`,
    };
  }

  // 【補足】スプレッドは後勝ちなので、優先順位は lockedArguments > 呼び出し元の引数 > defaultArguments。
  return {
    outcome: 'pass',
    args: { ...access.defaultArguments, ...args, ...access.lockedArguments },
  };
}
