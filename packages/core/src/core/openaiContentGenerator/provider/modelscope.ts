import type OpenAI from 'openai';
import { DefaultOpenAICompatibleProvider } from './default.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';

// 【補足】このファイルの役割: ModelScope（modelscope.cn）の OpenAI 互換 API 向けプロバイダー。
// DefaultOpenAICompatibleProvider を継承し、非ストリーミング時に `stream_options` を
// 取り除く差分だけを持つ。../index.ts の determineProvider() で isModelScopeProvider() が
// true のときに選ばれる。

/**
 * Provider for ModelScope API
 * （ModelScope API 用のプロバイダー）
 */
export class ModelScopeOpenAICompatibleProvider extends DefaultOpenAICompatibleProvider {
  /**
   * Checks if the configuration is for ModelScope.
   * （設定が ModelScope 向けかどうかを判定する）
   * 【補足】baseUrl のホスト名が modelscope.cn またはそのサブドメインなら true。
   * URL として解析できない場合は例外を握りつぶして false を返す。
   */
  static isModelScopeProvider(config: ContentGeneratorConfig): boolean {
    const baseUrl = config.baseUrl ?? '';
    if (!baseUrl) return false;
    try {
      const hostname = new URL(baseUrl).hostname.toLowerCase();
      return (
        hostname === 'modelscope.cn' || hostname.endsWith('.modelscope.cn')
      );
    } catch {
      return false;
    }
  }

  /**
   * ModelScope does not support `stream_options` when `stream` is false.
   * This method removes `stream_options` if `stream` is not true.
   *
   * 日本語
   * ModelScope は `stream` が false のときに `stream_options` を受け付けない。
   * そのため `stream` が true でなければ `stream_options` を削除する。
   * 【補足】`override` は親クラスのメソッドを上書きすることを明示するキーワード（Java の @Override 相当）。
   * `as ...NonStreaming` は型アサーション（キャスト）で、delete 対象のプロパティ型を合わせるためのもの。
   */
  override buildRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    userPromptId: string,
  ): OpenAI.Chat.ChatCompletionCreateParams {
    const newRequest = super.buildRequest(request, userPromptId);
    if (!newRequest.stream) {
      delete (newRequest as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming)
        .stream_options;
    }

    return newRequest;
  }
}
