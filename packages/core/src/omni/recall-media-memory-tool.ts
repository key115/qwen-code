/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
} from '../tools/tools.js';
import type { ToolInvocation, ToolResult } from '../tools/tools.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { ToolDisplayNames, ToolNames } from '../tools/tool-names.js';
import {
  MediaMemoryRecallRejection,
  OMNI_MEMORY_RECALL_KINDS,
  type OmniMemoryRecallKind,
} from '../services/media-memory/index.js';
import { resolveMediaReference } from '../services/media-memory/registry.js';
import { createMediaMemoryRecallService } from './memory-recall.js';

/**
 * Active-mode recall surface (M §9, D10): registered ONLY when
 * `omni.memory.recall.mode === 'active'` — the sideQuery selector never
 * runs in that mode, and vice versa. Read-only by constitution (D11):
 * the tool consults persistent media memory and binds session handles;
 * it never writes a record.
 *
 * 日本語
 * アクティブモードの想起（recall）手段（M §9, D10）: `omni.memory.recall.mode === 'active'`
 * のときに「だけ」登録される — このモードでは sideQuery による選択器は動かず、逆も同様
 * （排他的）。設計原則（D11）として読み取り専用: このツールは永続化されたメディアメモリを
 * 参照してセッションのハンドルを紐付けるだけで、レコードを書き込むことは決してない。
 */

// 【補足】このファイルの役割: モデルが呼び出すツール `omni_recall_media_memory` を定義する。
// 過去のセッションで処理済みのメディア（文字起こし、キーフレーム、技術メタデータ、処理履歴）を
// 再処理せずに引き出すための読み取り専用ツール。実際の検索ロジックは
// ./memory-recall.ts の createMediaMemoryRecallService() と
// packages/core/src/services/media-memory/ 配下（recall.ts, registry.ts 等）にある。
// 登録元: packages/core/src/config/config.ts（動的 import して new OmniRecallMediaMemoryTool(this)）。
// 構成は Tool（宣言・パラメータ検証）と Invocation（1 回の実行）の 2 クラスに分かれる、
// このリポジトリのツール共通パターン（packages/core/src/tools/tools.ts）。

export interface OmniRecallMediaMemoryParams {
  /** Resource references from a delivered-media annotation: the absolute
   * path from a 【媒体路径】 annotation (a model-visible local file), or the
   * opaque session handle from a 【媒体资源】 annotation (path-less media).
   * Both resolve to the same session binding.
   * （配信済みメディアの注記から得たリソース参照: 【媒体路径】（メディアパス）注記の絶対パス
   * （モデルから見えるローカルファイル）か、【媒体资源】（メディアリソース）注記の不透明な
   * セッションハンドル（パスを持たないメディア）。どちらも同じセッションバインディングに解決される。）
   * 【補足】他のフィールド: query=自由記述の検索要求、kinds/roles=エントリ種別/成果物ロールでの
   * 絞り込み、includeHistoricalVersions=置き換え済みの旧バージョンも対象にするか、limit=最大件数。 */
  resourceIds: string[];
  query: string;
  kinds?: OmniMemoryRecallKind[];
  roles?: string[];
  includeHistoricalVersions?: boolean;
  limit?: number;
}

// 【補足】ツール呼び出し 1 回分の実行単位。execute() で想起サービスを呼び、結果を JSON 文字列として
// モデルへ返す（llmContent）。returnDisplay は UI 表示用の短い要約。
class OmniRecallMediaMemoryInvocation extends BaseToolInvocation<
  OmniRecallMediaMemoryParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: OmniRecallMediaMemoryParams,
  ) {
    super(params);
  }

  getDescription(): string {
    const handles = this.params.resourceIds.join(', ');
    return `Recall media memory for ${handles}`;
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    const service = createMediaMemoryRecallService(this.config);
    if (!service) {
      // Defensive: registration is gated on the normalized memory config,
      // so a missing config here means a stub/uninitialized embedding.
      // 防御的処理: 登録は正規化済みメモリ設定の有無でゲートされているので、ここで設定が
      // 無いのはスタブ/未初期化の組み込み環境を意味する。
      return {
        llmContent:
          'Media memory is not available in this session (omni memory is ' +
          'not configured).',
        returnDisplay: 'Media memory unavailable',
        error: {
          message: 'omni memory is not configured',
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
    }
    try {
      // 【補足】`...(cond ? { key } : {})` は「値が指定されたときだけキーを含める」条件付きスプレッド。
      // undefined のキーを明示的に渡さないことで、サービス側の既定値が使われる。
      const result = await service.recall({
        resourceIds: this.params.resourceIds,
        query: this.params.query,
        ...(this.params.kinds !== undefined
          ? { kinds: this.params.kinds }
          : {}),
        ...(this.params.roles !== undefined
          ? { roles: this.params.roles }
          : {}),
        ...(this.params.includeHistoricalVersions !== undefined
          ? {
              includeHistoricalVersions: this.params.includeHistoricalVersions,
            }
          : {}),
        ...(this.params.limit !== undefined
          ? { limit: this.params.limit }
          : {}),
      });
      return {
        llmContent: JSON.stringify(result, null, 1),
        returnDisplay:
          `Recall ${result.status}: ${result.entries.length} entr${
            result.entries.length === 1 ? 'y' : 'ies'
          }, ${result.gaps.length} gap${result.gaps.length === 1 ? '' : 's'}` +
          (result.nextPolicyActions?.length
            ? `, ${result.nextPolicyActions.length} suggested action${
                result.nextPolicyActions.length === 1 ? '' : 's'
              }`
            : ''),
      };
    } catch (err) {
      if (err instanceof MediaMemoryRecallRejection) {
        // Whole-request rejection (M §9.2): the request itself is invalid
        // — a parameter-level error the model can correct and retry.
        // リクエスト全体の拒否（M §9.2）: リクエスト自体が不正 — モデルが修正して再試行できる
        // パラメータレベルのエラーとして返す。
        return {
          llmContent: `Recall request rejected (${err.reason}): ${err.message}`,
          returnDisplay: `Recall rejected: ${err.reason}`,
          error: {
            message: err.message,
            type: ToolErrorType.INVALID_TOOL_PARAMS,
          },
        };
      }
      // 【補足】想定外の例外は再スローし、ツールスケジューラ側の共通エラー処理に任せる。
      throw err;
    }
  }
}

// 【補足】ツール本体（宣言側）。名前・説明・JSON Schema をモデルに公開し、
// validateToolParamValues() で設定依存の追加検証を行い、createInvocation() で実行単位を作る。
export class OmniRecallMediaMemoryTool extends BaseDeclarativeTool<
  OmniRecallMediaMemoryParams,
  ToolResult
> {
  static readonly Name = ToolNames.OMNI_RECALL_MEDIA_MEMORY;

  constructor(private readonly config: Config) {
    super(
      OmniRecallMediaMemoryTool.Name,
      ToolDisplayNames.OMNI_RECALL_MEDIA_MEMORY,
      'Recalls what is already known about media resources delivered in ' +
        'this session: prior transcripts, extracted keyframes, technical ' +
        'metadata, and processing history persisted by earlier sessions. ' +
        'Pass the reference announced next to delivered media — the ' +
        '【媒体路径】<absolute path> of a local file you read, or the ' +
        '【媒体资源】<resourceId> handle of path-less media (handles from ' +
        'recall results work too). Returns matching entries plus honest ' +
        'gaps — channels ' +
        'never processed or artifacts no longer available — and may ' +
        'suggest follow-up tool calls to gather missing evidence. Use ' +
        'this BEFORE reprocessing media: a transcript or keyframe set ' +
        'that already exists is returned instantly.',
      Kind.Read,
      {
        type: 'object',
        properties: {
          resourceIds: {
            type: 'array',
            // maxLength admits a full absolute path (the path form), not just
            // a ~16-char media-<n>-<hex> handle — an over-long bound would let
            // Ajv reject the very path the annotation displayed, before
            // resolution, with no shorter identifier to retry.
            // maxLength は ~16 文字の media-<n>-<hex> ハンドルだけでなく、完全な絶対パス
            // （パス形式）も受け入れる長さにしている — 境界が不適切だと、注記に表示された
            // パスそのものを解決前に Ajv（JSON Schema 検証ライブラリ）が拒否してしまい、
            // 再試行に使える短い識別子も無いため。
            // 【補足】【推測】原文は "an over-long bound"（長すぎる上限）と書いているが、
            // 文脈上パスを拒否してしまうのは「短すぎる上限」であり、表現が逆になっていると思われる
            // （実装の maxLength: 4096 は絶対パスを受け入れる十分な長さで、意図どおりに動く）。
            items: { type: 'string', minLength: 1, maxLength: 4096 },
            minItems: 1,
            description:
              'Resource references to consult, each taken from a 【媒体路径】 ' +
              'or 【媒体资源】 annotation or a prior recall result: the ' +
              'absolute path shown for a local file you read, or an opaque ' +
              'session handle. An unresolvable reference rejects the whole ' +
              'request.',
          },
          query: {
            type: 'string',
            minLength: 1,
            maxLength: 2048,
            description:
              'Free-text information need; orders results by relevance.',
          },
          kinds: {
            type: 'array',
            items: {
              type: 'string',
              enum: [...OMNI_MEMORY_RECALL_KINDS],
            },
            // An empty list would read as "restrict to nothing" and return a
            // silent miss; omit the key instead to mean "all kinds".
            // 空リストは「何にも絞り込まない（＝何も返さない）」と読まれ、黙って空振りになる。
            // 「すべての種別」を意味したいならキー自体を省略させる。
            minItems: 1,
            uniqueItems: true,
            description:
              'Restrict to entry kinds (default: all configured kinds).',
          },
          roles: {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: 128 },
            minItems: 1,
            uniqueItems: true,
            description:
              'Restrict to artifact roles (e.g. "transcript", "keyframe").',
          },
          includeHistoricalVersions: {
            type: 'boolean',
            description:
              'Also consult superseded file versions (default: only the ' +
              'current version).',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description:
              'Maximum entries to return (capped by session config).',
          },
        },
        required: ['resourceIds', 'query'],
        additionalProperties: false,
      },
      false, // isOutputMarkdown — structured JSON payload （出力は Markdown ではなく構造化 JSON）
      false, // canUpdateOutput （実行中の出力更新はしない）
      true, // shouldDefer — recall is an occasional lookup (matches web_fetch) （遅延ロード対象 — 想起はたまに使う検索なので。web_fetch と同じ扱い）
      false, // alwaysLoad （常時ロードしない）
      // 【補足】searchHint: 遅延ロード（shouldDefer）されたツールをツール検索で見つけるためのキーワード。
      'recall media memory transcript keyframe history resource',
    );
  }

  protected override validateToolParamValues(
    params: OmniRecallMediaMemoryParams,
  ): string | null {
    const maxFiles =
      this.config.getOmniMemoryConfig()?.recall.active.maxFilesPerCall;
    // 【補足】戻り値は「エラーメッセージ文字列」か「問題なし（null）」。設定が無ければ上限チェックしない。
    if (maxFiles === undefined) return null;
    // Count DISTINCT FILES, not raw references: one file is addressable by
    // two identifiers (its 【媒体路径】 path and its 【媒体资源】 handle), so a
    // compliant call naming one file both ways must not be charged twice.
    // `resolveBindings` dedups per resolved binding (recall.ts), so the tool
    // cap must count the same unit. Each unresolvable identifier still counts
    // once, so the downstream unknown-reference rejection is not pre-empted.
    // 生の参照数ではなく「重複のないファイル数」を数える: 1 つのファイルは 2 つの識別子
    // （【媒体路径】のパスと【媒体资源】のハンドル）で指せるので、同じファイルを両方の形で
    // 指定した正当な呼び出しを二重に数えてはならない。`resolveBindings` は解決後の
    // バインディング単位で重複排除するので（recall.ts）、ツール側の上限も同じ単位で数える
    // 必要がある。解決できない識別子もそれぞれ 1 回は数えるので、下流の
    // 「不明な参照」による拒否が先回りで潰されることはない。
    const registry = this.config.getOmniMediaResourceRegistry?.();
    const resolved = new Set<string>();
    const unresolvable = new Set<string>();
    for (const reference of params.resourceIds) {
      const binding = registry
        ? resolveMediaReference(registry, reference)
        : undefined;
      if (binding) resolved.add(binding.resourceId);
      else unresolvable.add(reference);
    }
    const distinct = resolved.size + unresolvable.size;
    if (distinct > maxFiles) {
      return (
        `resourceIds resolves to ${distinct} distinct media files; at most ` +
        `${maxFiles} may be consulted per call ` +
        `(omni.memory.recall.active.maxFilesPerCall). Split the request.`
      );
    }
    return null;
  }

  protected createInvocation(
    params: OmniRecallMediaMemoryParams,
  ): ToolInvocation<OmniRecallMediaMemoryParams, ToolResult> {
    return new OmniRecallMediaMemoryInvocation(this.config, params);
  }
}
