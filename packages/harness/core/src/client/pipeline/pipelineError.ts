/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: パイプライン単位の失敗を表すエラー型 PipelineError を定義する。
// バルブ単位の失敗は pipeline/valve/valveError.ts の ValveError を使う（使い分けは下記 JSDoc）。
// 【補足】現時点で harness/core の本番コード内に PipelineError を throw する箇所は見当たらない【推測: 将来用または外部利用向け】。

/** Options carried by a {@link PipelineError}. （{@link PipelineError} に渡すオプション。） */
export interface PipelineErrorOptions extends ErrorOptions {
  /** The pipeline that failed. （失敗したパイプラインの名前。） */
  readonly pipelineName: string;
}

/**
 * Answers "why did this pipeline stop" — a terminal envelope for framework
 * level failures (empty pipeline, initial output creation) or for shared
 * components that must attribute a failure to one pipeline.
 *
 * Weaker than {@link ValveError} by design: re-wrapping a ValveError as a
 * PipelineError adds no information, so only raise one at a genuine pipeline
 * boundary. Transport retry bookkeeping lives in its own error types.
 *
 * 日本語
 * 「なぜこのパイプラインが止まったか」に答えるエラー。フレームワークレベルの失敗（空のパイプライン、
 * 初期出力の生成失敗）や、失敗を特定の 1 パイプラインに帰属させる必要がある共有コンポーネント向けの最終的な包み（envelope）。
 *
 * 設計上 {@link ValveError} より弱い位置付け: ValveError を PipelineError で包み直しても情報は増えないので、
 * 本当のパイプライン境界でのみ投げること。転送（transport）のリトライ管理は専用のエラー型で扱う。
 * 【注意: 実装との差異】customOutboundPipeline.ts の「pipeline is empty」「pipeline has no initial output」は
 * PipelineError ではなく素の Error で投げられている。
 */
export class PipelineError extends Error {
  readonly pipelineName: string;

  // 【補足】options は ErrorOptions を継承しているので cause（原因エラー）も渡せる。super() にそのまま渡すことで
  // 標準の Error.cause が設定される（ES2022 の機能。Java の Throwable(cause) に相当）。
  constructor(message: string, options: PipelineErrorOptions) {
    super(message, options);
    this.name = 'PipelineError';
    this.pipelineName = options.pipelineName;
  }
}
