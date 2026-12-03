/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: パイプライン先頭のバルブ ResilienceValve。リクエストの形状（ストリーミングか、
// 冪等な HTTP メソッドか）からプリセットを選び、リクエスト側の個別指定・パイプライン単位の streamTimeouts と
// 合成して「試行回数・各種タイムアウト・冪等性・本文の再送可否」を確定（結算）する。
// 確定値は CustomRequest（下流バルブ・transport が読む）と CustomResponse（応答本文を読む側が読む）の両方へ書き戻す。
// 後続の RetryValve（maxAttempts/idempotent/bodyReplayable）と transport/httpTransport.ts（各タイムアウト）がこれを使う。
import type { CustomRequest } from '../../request/customRequest.js';
import type { CustomResponse } from '../../response/customResponse.js';
import { deriveBodyReplayable } from '../../utils/bodyUtils.js';
import { isIdempotentMethod } from '../../utils/httpMethodUtils.js';
import { validatePositiveInteger } from '../../utils/numberUtils.js';
import { BaseValve } from './valve.js';

// 【補足】回復性（resilience）に関する制御値一式。各フィールドの意味:
//   idempotent: 再送しても副作用が重複しない要求か / maxAttempts: 最大試行回数（初回を含む）
//   connectTimeoutMs: TCP/TLS 接続確立の期限 / responseHeadersTimeoutMs: 応答ヘッダー受信までの期限
//   bodyIdleTimeoutMs: 本文受信中のデータ間隔の上限 / firstPayloadTimeoutMs: 最初のデータが届くまでの期限（ストリーミング用）
//   resetTimeoutOnStreamActivity: データ受信ごとにタイマーをリセットするか / bodyReplayable: 本文を再送用に再利用できるか
// 単位はすべてミリ秒。
export interface ResilienceFlowControls {
  idempotent: boolean;
  maxAttempts: number;
  connectTimeoutMs: number;
  responseHeadersTimeoutMs?: number;
  bodyIdleTimeoutMs?: number;
  firstPayloadTimeoutMs?: number;
  resetTimeoutOnStreamActivity?: boolean;
  bodyReplayable?: boolean;
}

/** 管线持有方给出的流式预算，优先于 SSE 预设，可被单个请求的声明覆盖。 （パイプライン所有者が与えるストリーミング用予算。SSE プリセットより優先され、個々のリクエストの宣言で上書きできる。） */
export type StreamTimeouts = Readonly<
  Pick<
    ResilienceFlowControls,
    | 'firstPayloadTimeoutMs'
    | 'bodyIdleTimeoutMs'
    | 'resetTimeoutOnStreamActivity'
  >
>;

// 流式载荷只能被消费一次，所以非幂等且不重发；启动由首包预算计时，不设总时限。
// ストリーミングのペイロードは 1 回しか消費できないため、非冪等扱いで再送しない。開始までは初回ペイロード予算で
// 計時し、全体の制限時間は設けない。
// 【補足】数値中の `_`（3_000）は桁区切りで、Java の 3_000 と同じ。値は 3000。
const DEFAULT_SSE_PRESET: ResilienceFlowControls = {
  idempotent: false,
  maxAttempts: 1,
  connectTimeoutMs: 3_000,
  firstPayloadTimeoutMs: 60_000,
};

// 幂等读（GET/HEAD/OPTIONS/TRACE）：可安全重发，预算按读请求收紧。
// 冪等な読み取り（GET/HEAD/OPTIONS/TRACE）: 安全に再送でき、予算は読み取り要求向けに短めにする。
const DEFAULT_SAFE_READ_PRESET: ResilienceFlowControls = {
  idempotent: true,
  maxAttempts: 3,
  connectTimeoutMs: 3_000,
  responseHeadersTimeoutMs: 30_000,
  bodyIdleTimeoutMs: 30_000,
};

// 其余形状：建连预算为同步对端留出余地，重发仍取决于幂等声明。
// その他の形状（POST 等の単発要求）: 接続予算は同期的に処理する相手側に余裕を持たせ、再送可否は依然として冪等宣言次第。
// 【補足】responseHeadersTimeoutMs が 300 秒と長いのは、非ストリーミングの LLM 応答は全文生成後にヘッダーが返るため【推測】。
const DEFAULT_UNARY_PRESET: ResilienceFlowControls = {
  idempotent: false,
  maxAttempts: 3,
  connectTimeoutMs: 3_000,
  responseHeadersTimeoutMs: 300_000,
  bodyIdleTimeoutMs: 60_000,
};

/**
 * 合并声明、校验预算并降级不可重放请求。
 *
 * 结算结果同时写回请求与响应两侧视图，保证链上后续各阀读到同一份契约。
 *
 * 日本語
 * 宣言を合成し、予算を検証し、再送不能なリクエストを（試行 1 回に）格下げする。
 *
 * 確定結果はリクエストとレスポンスの両方のビューへ書き戻し、連鎖上の後続バルブが同じ契約を読めるようにする。
 */
export class ResilienceValve extends BaseValve {
  // 【補足】streamTimeouts は customClientImpl.ts から Custom Provider 設定（firstPayloadTimeoutMs 等）が渡される。
  constructor(private readonly streamTimeouts: StreamTimeouts = {}) {
    super();
  }

  async invoke(
    request: CustomRequest,
    response: CustomResponse,
  ): Promise<void> {
    // 【補足】手順: プリセット選択 → 合成 → 正の整数か検証（不正なら例外） → リクエストへ反映 → レスポンスへ反映 → 次へ。
    const preset = this.resolvePreset(request);
    const settled = this.settleResilience(request, preset);
    this.validateSettledResilience(settled);
    this.applySettledRequest(request, settled);
    this.applySettledResponse(response, request, settled);
    await this.getNext()!.invoke(request, response);
  }

  /** 通用形状分流；幂等沿用 HTTP 方法语义，不做端点推测。 （汎用的な形状による振り分け。冪等性は HTTP メソッドの意味論に従い、端点からの推測はしない。） */
  private resolvePreset(request: CustomRequest): ResilienceFlowControls {
    if (request.streamResponse) return DEFAULT_SSE_PRESET;
    if (isIdempotentMethod(request.method)) return DEFAULT_SAFE_READ_PRESET;
    return DEFAULT_UNARY_PRESET;
  }

  // 【補足】各値の優先順位は「リクエストの個別指定 ?? パイプラインの streamTimeouts ?? プリセット」。
  // `??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う（0 や false はそのまま採用される）。
  // streamTimeouts はストリーミング要求にだけ適用し、それ以外では空オブジェクトとして無視する。
  private settleResilience(
    request: CustomRequest,
    preset: ResilienceFlowControls,
  ): ResilienceFlowControls {
    const connectTimeoutMs =
      request.connectTimeoutMs ?? preset.connectTimeoutMs;
    const streamTimeouts = request.streamResponse ? this.streamTimeouts : {};
    const settled: ResilienceFlowControls = {
      idempotent: request.idempotent ?? preset.idempotent,
      maxAttempts: request.maxAttempts ?? preset.maxAttempts,
      connectTimeoutMs,
      resetTimeoutOnStreamActivity:
        request.resetTimeoutOnStreamActivity ??
        streamTimeouts.resetTimeoutOnStreamActivity ??
        false,
      bodyReplayable: deriveBodyReplayable(request.method, request.body),
    };
    // 【補足】応答ヘッダー期限はプリセットが持つ場合のみ設定（SSE プリセットには無い）。requestTimeoutMs（旧来の
    // 全体タイムアウト指定）もここで代用され、最低でも接続期限以上になるよう Math.max で下限を保証する。
    if (preset.responseHeadersTimeoutMs !== undefined) {
      settled.responseHeadersTimeoutMs =
        request.responseHeadersTimeoutMs ??
        request.requestTimeoutMs ??
        Math.max(preset.responseHeadersTimeoutMs, connectTimeoutMs);
    }
    settled.bodyIdleTimeoutMs =
      request.bodyIdleTimeoutMs ??
      streamTimeouts.bodyIdleTimeoutMs ??
      preset.bodyIdleTimeoutMs;
    settled.firstPayloadTimeoutMs =
      request.firstPayloadTimeoutMs ??
      streamTimeouts.firstPayloadTimeoutMs ??
      preset.firstPayloadTimeoutMs;
    if (streamTimeouts.firstPayloadTimeoutMs !== undefined) {
      // 响应头必然先于首包到达：不随首包预算走，传输层的缺省响应头期限会先到期。
      // 応答ヘッダーは必ず初回ペイロードより先に届く: ヘッダー期限を初回ペイロード予算に合わせておかないと、
      // 転送層の既定の応答ヘッダー期限が先に切れてしまう。
      settled.responseHeadersTimeoutMs =
        request.responseHeadersTimeoutMs ??
        Math.max(
          request.firstPayloadTimeoutMs ?? streamTimeouts.firstPayloadTimeoutMs,
          connectTimeoutMs,
        );
    }
    return settled;
  }

  // 【補足】numberUtils.ts の validatePositiveInteger() は undefined を許容し、値があれば正の整数でなければ例外を投げる。
  private validateSettledResilience(settled: ResilienceFlowControls): void {
    validatePositiveInteger(settled.connectTimeoutMs, 'connectTimeoutMs');
    validatePositiveInteger(settled.maxAttempts, 'maxAttempts');
    validatePositiveInteger(
      settled.responseHeadersTimeoutMs,
      'responseHeadersTimeoutMs',
    );
    validatePositiveInteger(settled.bodyIdleTimeoutMs, 'bodyIdleTimeoutMs');
    validatePositiveInteger(
      settled.firstPayloadTimeoutMs,
      'firstPayloadTimeoutMs',
    );
  }

  private applySettledRequest(
    request: CustomRequest,
    settled: ResilienceFlowControls,
  ): void {
    const bodyReplayable = settled.bodyReplayable ?? false;
    // 流式请求即便显式声明了多次尝试也只发一次。
    // ストリーミング要求は、明示的に複数回の試行が宣言されていても 1 回しか送らない。
    // 【補足】本文が再送不能（ReadableStream 等）な場合も同様に 1 回へ格下げする。
    if (settled.maxAttempts > 1 && (!bodyReplayable || request.streamResponse)) {
      settled.maxAttempts = 1;
    }
    request.idempotent = settled.idempotent;
    request.maxAttempts = settled.maxAttempts;
    request.connectTimeoutMs = settled.connectTimeoutMs;
    if (settled.responseHeadersTimeoutMs !== undefined) {
      request.responseHeadersTimeoutMs = settled.responseHeadersTimeoutMs;
    }
    if (settled.bodyIdleTimeoutMs !== undefined) {
      request.bodyIdleTimeoutMs = settled.bodyIdleTimeoutMs;
    }
    if (settled.firstPayloadTimeoutMs !== undefined) {
      request.firstPayloadTimeoutMs = settled.firstPayloadTimeoutMs;
    }
    request.resetTimeoutOnStreamActivity =
      settled.resetTimeoutOnStreamActivity ?? false;
    request.bodyReplayable = bodyReplayable;
  }

  /** 把结算结果镜像到消费端视图；流式标志与下载上限不是结算字段，直接取请求声明。 （確定結果を消費側（応答を読む側）のビューへ写す。ストリーミングフラグとダウンロード上限は結算対象ではないので、リクエストの宣言をそのまま使う。） */
  private applySettledResponse(
    response: CustomResponse,
    request: CustomRequest,
    settled: ResilienceFlowControls,
  ): void {
    response.streamResponse = request.streamResponse;
    response.maxBytes = request.maxResponseBytes;
    response.firstPayloadTimeoutMs = settled.firstPayloadTimeoutMs;
    response.bodyIdleTimeoutMs = settled.bodyIdleTimeoutMs;
    response.resetTimeoutOnStreamActivity =
      settled.resetTimeoutOnStreamActivity ?? false;
  }
}
