import type { ContentGenerator } from '../contentGenerator.js';
import type { Config } from '../../config/config.js';
import { type OpenAICompatibleProvider } from './provider/index.js';
import type {
  EmbedContentParameters,
  EmbedContentResponse,
  GenerateContentParameters,
  GenerateContentResponse,
} from '@google/genai';
import type { PipelineConfig } from './types.js';
import { ContentGenerationPipeline } from './pipeline.js';
import { EnhancedErrorHandler } from './errorHandler.js';
import type { ContentGeneratorConfig } from '../contentGenerator.js';
import { isAbortError } from '../../utils/errors.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { redactProxyError } from '../../utils/runtimeFetchOptions.js';
import { extractTextFromContents } from '../../utils/extract-text-from-contents.js';

// 【補足】このファイルの役割: OpenAI 互換 Chat Completions API 用の ContentGenerator 実装。
// ContentGenerator は Gemini SDK（@google/genai）の型でリクエスト/レスポンスを扱う共通インターフェースで、
// 本クラスは実処理を ./pipeline.ts の ContentGenerationPipeline に委譲する薄いアダプター。
// （Gemini 形式 ⇔ OpenAI 形式の変換は ./converter.ts、ベンダー差分は ./provider/ が担当）
// 生成元: ./index.ts の createOpenAIContentGenerator()。

// 【補足】デバッグログ用ロガー。'OPENAI' はログのカテゴリ名。
const debugLogger = createDebugLogger('OPENAI');

// 【補足】`implements ContentGenerator` は Java の implements と同様にインターフェース実装を宣言する
// （ただし TS は構造的型付けなので、形が合っていれば implements が無くても代入可能）。
export class OpenAIContentGenerator implements ContentGenerator {
  protected pipeline: ContentGenerationPipeline;

  constructor(
    contentGeneratorConfig: ContentGeneratorConfig,
    cliConfig: Config,
    provider: OpenAICompatibleProvider,
  ) {
    // Create pipeline configuration
    // （パイプライン設定を作成する）
    // 【補足】エラーハンドラには「このエラーのログを抑制すべきか」を判定するコールバックを渡す。
    // アロー関数で包むことで、サブクラスがオーバーライドした shouldSuppressErrorLogging が
    // `this` 経由で呼ばれる（メソッドを直接渡すと this が外れる JS 特有の問題を回避）。
    const pipelineConfig: PipelineConfig = {
      cliConfig,
      provider,
      contentGeneratorConfig,
      errorHandler: new EnhancedErrorHandler(
        (error: unknown, request: GenerateContentParameters) =>
          this.shouldSuppressErrorLogging(error, request),
        contentGeneratorConfig.authType,
      ),
    };

    this.pipeline = new ContentGenerationPipeline(pipelineConfig);
  }

  /**
   * Hook for subclasses to customize error handling behavior
   *
   * 日本語
   * サブクラスがエラー処理の振る舞いをカスタマイズするためのフック（protected メソッド）。
   * 【補足】サブクラス例: packages/core/src/qwen/qwenContentGenerator.ts の QwenContentGenerator。
   * @param error The error that occurred （発生したエラー）
   * @param request The original request （元のリクエスト）
   * @returns true if error logging should be suppressed, false otherwise （エラーログを抑制すべきなら true、そうでなければ false）
   */
  protected shouldSuppressErrorLogging(
    error: unknown,
    request: GenerateContentParameters,
  ): boolean {
    // Only suppress error logging for user-initiated cancellations.
    // We check that BOTH:
    // 1. The error is an AbortError
    // 2. AND our abort signal was explicitly aborted (user-initiated)
    //
    // This ensures we don't suppress network-related abort errors that
    // the user should be aware of.
    //
    // 日本語
    // ユーザー起点のキャンセルの場合だけエラーログを抑制する。次の両方を確認する:
    // 1. エラーが AbortError であること
    // 2. かつ、こちらの中断シグナル（AbortSignal）が明示的に中断されていること（ユーザー起点）
    //
    // これにより、ユーザーが気付くべきネットワーク起因の中断エラーまで抑制してしまうことを防ぐ。
    // 【補足】`request.config?.abortSignal?.aborted` はオプショナルチェーン。途中が
    // null/undefined なら例外を投げずに undefined を返す（Java の Optional 連鎖を簡潔にした形）。
    if (isAbortError(error) && request.config?.abortSignal?.aborted) {
      return true;
    }

    return false;
  }

  // 【補足】非ストリーミング生成。pipeline.execute() が Gemini 形式→OpenAI 形式への変換、
  // API 呼び出し、OpenAI 形式→Gemini 形式への逆変換までをまとめて行う。
  // userPromptId はユーザー入力 1 回ごとの ID で、ログ/テレメトリの紐付けに使われる。
  async generateContent(
    request: GenerateContentParameters,
    userPromptId: string,
  ): Promise<GenerateContentResponse> {
    return this.pipeline.execute(request, userPromptId);
  }

  // 【補足】ストリーミング生成。戻り値は「AsyncGenerator を返す Promise」で、
  // 呼び出し側は `for await (const chunk of stream)` で逐次チャンクを受け取る。
  async generateContentStream(
    request: GenerateContentParameters,
    userPromptId: string,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    return this.pipeline.executeStream(request, userPromptId);
  }

  // 【補足】埋め込み（embedding）ベクトルの生成。contents からテキストを抽出し、
  // OpenAI の embeddings API を呼ぶ。モデル名は固定（text-embedding-ada-002）。
  // 失敗時はプロキシ認証情報などを伏せた（redact）エラーをログに記録し、そのメッセージを
  // 'OpenAI API error: ...' として持つ新しい Error を投げる（元のエラーオブジェクトはそのまま再スローしない）。
  async embedContent(
    request: EmbedContentParameters,
  ): Promise<EmbedContentResponse> {
    const text = extractTextFromContents(request.contents);

    try {
      const embedding = await this.pipeline.client.embeddings.create({
        model: 'text-embedding-ada-002', // Default embedding model （既定の埋め込みモデル）
        input: text,
      });

      return {
        embeddings: [
          {
            values: embedding.data[0].embedding,
          },
        ],
      };
    } catch (error) {
      const redactedError = redactProxyError(error);
      debugLogger.error('OpenAI API Embedding Error:', redactedError);
      throw new Error(
        `OpenAI API error: ${redactedError instanceof Error ? redactedError.message : String(redactedError)}`,
      );
    }
  }
}
