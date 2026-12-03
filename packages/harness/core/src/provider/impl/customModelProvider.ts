/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: settings.json の `providers.<id>` で利用者が定義した「カスタムプロバイダー」
// （OpenAI 互換 API など）を、共通インターフェース ModelProvider として実装するクラス。
// - 生成元: customModelProviderFactory.ts の createCustomModelProvider()、qwen/subscription/provider.ts。
// - 推論は customModelInference.ts の再試行ラッパーに委譲し、プロンプトキャッシュの付与
//   （customPromptCache.ts）・エラーコード変換・API キーのマスキングをこのクラスで行う。
// - モデル選択は customModelSelector.ts、モデルごとの利用者設定（思考レベル等）の永続化は modelConfigStore.ts。

import type { Model } from '../model/model.js';
import type { ModelConfig } from '../model/model.js';
import type { ModelProvider } from '../modelProvider.js';
import type { ModelSelection } from '../model/modelSelection.js';
import type { ModelSelectContext } from '../model/modelSelectContext.js';
import type { ModelStreamRequest } from '../modelStreamRequest.js';
import type { ModelStreamResponse } from '../modelStreamResponse.js';
import { createRetryingCustomInference } from './customModelInference.js';
import { applyPromptCachePolicy } from './customPromptCache.js';
import {
  classifyClientError,
  ModelInferenceError,
  type ModelInferenceErrorDetail,
} from '../modelInferenceError.js';
import type { SettingsService } from '@qwen-code/resource';
import type { CustomClient } from '../../client/customClient.js';
import { MALFORMED_RESPONSE_CODE } from '../../client/clientError.js';
import { isAbortErrorDeep } from '../../utils/errors.js';
import type { ModelTransport } from '../transport/modelTransport.js';
import type { ModelTransportManager } from '../transport/modelTransportManager.js';
import type { CustomProviderConfig } from './customProviderConfig.js';
import {
  ModelConfigStore,
  type ModelConfigStoreScope,
} from './modelConfigStore.js';
import { CustomModelSelector } from './customModelSelector.js';

// 【補足】カスタムプロバイダー由来のエラーに付ける独自エラーコード。UI やテレメトリーで原因を区別するために使う
// 【推測】。プロトコル不正（応答形式が壊れている）は 200006、HTTP ステータスごとに 200001〜200005 を割り当てる。
const CUSTOM_PROVIDER_PROTOCOL_ERROR_CODE = '200006';
const CUSTOM_PROVIDER_HTTP_ERROR_CODES: Readonly<
  Partial<Record<number, string>>
> = {
  400: '200001',
  403: '200002',
  404: '200003',
  405: '200004',
  502: '200005',
};

export interface CreateCustomModelProviderOptions {
  readonly transportManager: ModelTransportManager;
  readonly config: CustomProviderConfig;
  readonly client: CustomClient;
  /** 偏好读写器由 provider 内部构造；装配点只声明它落哪层 settings。 */
  // （上の中国語コメントの訳）設定（preference）の読み書き器は provider 内部で生成する。組み立て側は
  // それをどの層の settings に書くかだけを指定する。
  readonly settingsService: SettingsService;
  readonly scope: ModelConfigStoreScope;
  /** scope === 'project' 时必填：决定读哪个工作区目录下的 settings。 */
  // （上の中国語コメントの訳）scope === 'project' のとき必須。どのワークスペースディレクトリの settings を読むかを決める。
  readonly cwd?: string;
}

// 【補足】`implements ModelProvider` は Java のインターフェース実装と同じ意味。
// ただし TypeScript は構造的型付けなので、メソッドの形さえ合えば implements が無くても代入可能。
export class CustomModelProvider implements ModelProvider {
  private readonly modelTransport: ModelTransport;
  private readonly config: CustomProviderConfig;
  /** 网络执行器：连接信息构造期绑定在 client 上（实例即配置）。 */
  // （上の中国語コメントの訳）ネットワーク実行器。接続情報（baseUrl・API キー等）は生成時に client に
  // 束縛済み（インスタンス＝設定）。
  private readonly client: CustomClient;
  /** 选模策略：main 直通锚点，其余 purpose 查 routing 表后回落主模型。 */
  // （上の中国語コメントの訳）モデル選択戦略。main 用途はアンカー（主モデル）を直接使い、それ以外の
  // 用途（purpose）は routing 表を引いて、見つからなければ主モデルにフォールバックする。
  private readonly selector: CustomModelSelector;
  /** 偏好读写器：本 provider 全部模型的偏好都落它绑定的 settings scope。 */
  // （上の中国語コメントの訳）設定の読み書き器。この provider の全モデルの設定は、これに束縛された settings スコープに保存される。
  private readonly store: ModelConfigStore;
  // 【補足】進行中の推論レスポンス。stop() 時にまとめてキャンセルするために保持する。
  private readonly active = new Set<ModelStreamResponse>();

  constructor(options: CreateCustomModelProviderOptions) {
    this.modelTransport = options.transportManager.resolve(
      options.config.protocol,
    );
    this.config = options.config;
    this.client = options.client;
    this.selector = new CustomModelSelector(options.config, this);
    this.store = new ModelConfigStore({
      providerId: this.providerId,
      settingsService: options.settingsService,
      scope: options.scope,
      cwd: options.cwd,
    });
  }

  get providerId(): string {
    return this.config.providerId;
  }

  // 【補足】start/stop はプロバイダーのライフサイクル。modelProviderManager.ts から呼ばれる。
  // start で設定ストアの監視を開始し、stop で監視停止と進行中推論のキャンセルを行う。
  start(): Promise<void> {
    this.store.start();
    return Promise.resolve();
  }

  stop(): Promise<void> {
    this.store.stop();
    for (const response of this.active) void response.cancel?.();
    this.active.clear();
    return Promise.resolve();
  }

  listModels(): Promise<Model[]> {
    return Promise.resolve([...this.config.models]);
  }

  select(context: ModelSelectContext): Promise<ModelSelection> {
    return this.selector.select(context);
  }

  /** 偏好按完整 Model 读写，store 仍按 model.key 管理存储条目。 */
  // （上の中国語コメントの訳）設定は Model オブジェクト単位で読み書きするが、ストア内部では
  // 従来どおり model.key をキーとしてエントリを管理する。
  getModelConfig(model: Model): ModelConfig | undefined {
    return this.store.load(model.key);
  }

  // 【補足】patch は部分更新。persist=false ならメモリ上だけ（セッション限り）の変更になる【推測】。
  setModelConfig(model: Model, patch: ModelConfig, persist?: boolean): boolean {
    return this.store.save(model.key, patch, persist);
  }

  // 【補足】推論の入口。手順:
  //   1. モデルごとのプロンプトキャッシュ方針を prompt に適用（applyPromptCachePolicy）
  //   2. 再試行付き推論を開始（createRetryingCustomInference）。エラー分類には API キーをマスクする classifyError を使う
  //   3. エラーにプロバイダー独自コードを付ける（withErrorCodes）
  //   4. 進行中一覧 active に登録し、完了（成功・失敗とも）で外す
  inference(request: ModelStreamRequest): Promise<ModelStreamResponse> {
    const inference = createRetryingCustomInference(
      this.modelTransport,
      this.client,
      {
        ...request,
        prompt: applyPromptCachePolicy(
          request.prompt,
          this.config.promptCache.get(request.resolution.model.key),
        ),
      },
      (error) => this.classifyError(error),
      { firstPayloadTimeoutMs: this.config.firstPayloadTimeoutMs },
    );
    const response = this.withErrorCodes(inference);
    this.active.add(response);
    const cleanup = () => {
      this.active.delete(response);
    };
    void response.completed.then(cleanup, cleanup);
    return Promise.resolve(response);
  }

  /** 重试结束后仅包装本 Provider 的错误出口，不改变共享重试器或原始错误。 */
  // （上の中国語コメントの訳）再試行が終わった後のエラー出口だけを、この Provider 用に包む。
  // 共有の再試行器や元のエラーオブジェクトは変更しない。
  // 【補足】コード決定ルール:
  //   - protocol エラーでコード無し（または MALFORMED_RESPONSE）→ 200006
  //   - プロバイダーがコードを返していればそれを優先
  //   - それも無ければ HTTP ステータスから CUSTOM_PROVIDER_HTTP_ERROR_CODES で変換
  // WeakMap で同じエラーの変換結果をキャッシュし、completed と events の両方から同一オブジェクトが投げられるようにする。
  private withErrorCodes(response: ModelStreamResponse): ModelStreamResponse {
    const mappedErrors = new WeakMap<
      ModelInferenceError,
      ModelInferenceError
    >();
    const mapError = (error: unknown): unknown => {
      if (!(error instanceof ModelInferenceError) || isAbortErrorDeep(error)) {
        return error;
      }
      const cached = mappedErrors.get(error);
      if (cached) return cached;
      const providerCode = error.code?.trim() ? error.code : undefined;
      const code =
        error.kind === 'protocol' &&
        (providerCode === undefined || providerCode === MALFORMED_RESPONSE_CODE)
          ? CUSTOM_PROVIDER_PROTOCOL_ERROR_CODE
          : (providerCode ??
            (error.status !== undefined
              ? CUSTOM_PROVIDER_HTTP_ERROR_CODES[error.status]
              : undefined));
      if (code === error.code) return error;
      const mapped = new ModelInferenceError(error.message, {
        ...error,
        code,
        cause: error.cause ?? error,
      });
      mappedErrors.set(error, mapped);
      return mapped;
    };
    return {
      ...response,
      completed: response.completed.catch((error: unknown) => {
        throw mapError(error);
      }),
      events: {
        async *[Symbol.asyncIterator]() {
          try {
            yield* response.events;
          } catch (error) {
            throw mapError(error);
          }
        },
      },
    };
  }

  /** 通用协议映射之外只补密钥脱敏：上游错误体可能回显请求里的 key。 */
  // （上の中国語コメントの訳）共通のプロトコル変換に加えて、API キーのマスキングだけを追加する。
  // 上流のエラー本文がリクエスト中のキーをそのまま返してくることがあるため。
  // 【補足】split(apiKey).join('[REDACTED]') は「全出現箇所の置換」。正規表現を使わないので
  // キーに特殊文字が含まれていても安全。
  private classifyError(error: unknown): ModelInferenceErrorDetail {
    const detail = classifyClientError(error);
    const apiKey = this.config.apiKey;
    if (!apiKey) return detail;
    const message =
      detail.message ??
      (error instanceof Error ? error.message : String(error));
    return { ...detail, message: message.split(apiKey).join('[REDACTED]') };
  }

  getModel(key: string): Promise<Model | undefined> {
    return Promise.resolve(
      this.config.models.find((model) => model.key === key),
    );
  }
}
