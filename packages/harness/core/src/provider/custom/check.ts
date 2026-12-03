/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingsService } from '@qwen-code/resource';
import { composeAbortSignals } from '../../utils/fetch.js';
import {
  createCustomModelProvider,
  customModelFromRuntime,
} from '../impl/customModelProviderFactory.js';
import { safeConfigLogText } from '../impl/customModelProviderConfigLog.js';
import { ModelInferenceError } from '../modelInferenceError.js';
import { ChatCompletionsTransport } from '../transport/impl/chatCompletionsTransport.js';
import { ResponsesTransport } from '../transport/impl/responsesTransport.js';
import { MessagesTransport } from '../transport/impl/messagesTransport.js';
import { GeminiTransport } from '../transport/impl/geminiTransport.js';
import { ModelTransportManager } from '../transport/modelTransportManager.js';
import type { CustomProviderRuntime } from './types.js';

// 【補足】このファイルの役割: カスタムプロバイダーの「接続テスト」。設定を保存する前に、入力された
// ベース URL・API キー・既定モデルで実際に小さな推論リクエスト（"Reply with OK."、最大出力 16 トークン）を送り、
// 本当に通信できるかを確かめる。呼び出し元は provider/custom/customProviderManager.ts。
// 失敗時のエラーメッセージから API キーを伏せ字にする（redactCheckError）のも重要な役割。

// 【補足】トランスポート（OpenAI Chat Completions / Responses / Anthropic Messages / Gemini の各通信方式）の
// 管理オブジェクト。初回のチェック時に一度だけ作って使い回す（モジュールスコープの遅延初期化）。
let transports: ModelTransportManager | undefined;

/** 检查尚未保存的默认模型，不注册到会话，也不读取或写入模型偏好。 */
// （上の中国語 JSDoc の訳）まだ保存されていない既定モデルを検査する。セッションには登録せず、モデルの好み設定の読み書きもしない。
// 【補足】処理の流れ:
// 1. 呼び出し元の中断シグナル（AbortSignal）が既に中断済みなら即座に例外
// 2. 候補設定（runtime）からプロバイダーを生成
// 3. 30 秒のタイムアウト用 AbortController を作り、呼び出し元のシグナルと合成（どちらかが中断したら中断）
// 4. select() でモデル解決 → inference() で推論 → completed でストリーム完了まで待つ
// 5. 失敗時: 中断が原因ならその理由をそのまま投げ、それ以外は API キーを伏せたエラーに変換して投げる
// 6. finally でタイマー解除・シグナル合成の後始末・プロバイダー停止を必ず行う
export async function checkCustomProviderConnection(
  runtime: CustomProviderRuntime,
  settingsService: SettingsService,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const provider = createCustomModelProvider(
    runtime,
    (transports ??= new ModelTransportManager([
      new ChatCompletionsTransport(),
      new ResponsesTransport(),
      new MessagesTransport(),
      new GeminiTransport(),
    ])),
    settingsService,
    'user',
  );
  const timeout = new AbortController();
  const timer = setTimeout(() => {
    timeout.abort(
      new DOMException('Custom Provider check timed out', 'TimeoutError'),
    );
  }, 30_000);
  // 【補足】unref() は「このタイマーだけが残っていても Node.js プロセスの終了を妨げない」ようにする。
  // `?.()` はメソッドが存在する場合だけ呼ぶ（ブラウザ等 unref が無い環境への配慮）。
  timer.unref?.();
  const combined = composeAbortSignals(
    signal ? [signal, timeout.signal] : [timeout.signal],
  );
  try {
    // parser 保证默认模型存在；检查只使用候选配置，不启动偏好存储。
    // （訳）既定モデルが存在することは parser が保証している。検査は候補の設定だけを使い、好み設定のストアは起動しない。
    // 【補足】末尾の `!`（non-null アサーション）は「undefined ではない」とコンパイラに伝える記法。
    const model = customModelFromRuntime(
      runtime,
      runtime.models.get(runtime.defaultModel)!,
    );
    // 不带思考参数：能力投影会给所有思考模型补 none，无法据此判断上游是否接受关闭思考。
    // （訳）思考パラメータは付けない。能力の投影処理はすべての思考モデルに none を補うので、それを基に
    // 上流サービスが「思考オフ」を受け付けるかどうかは判断できないため。
    const resolution = await provider.select({
      purpose: 'main',
      mainModel: model,
      overrideSelection: { config: { context: { maxOutputTokens: 16 } } },
      signal: combined.signal,
    });
    const response = await provider.inference({
      resolution,
      prompt: { messages: [{ role: 'user', content: 'Reply with OK.' }] },
      control: { signal: combined.signal },
    });
    // 完整的预算耗尽终态也表示推理已调通；不把异常或未完成的流当作成功。
    // （訳）出力予算（16 トークン）を使い切って正常に終わった場合も推論は通ったとみなす。
    // 例外や未完了のストリームは成功扱いにしない。
    await response.completed;
  } catch (error) {
    if (combined.signal.aborted) throw combined.signal.reason;
    throw redactCheckError(error, runtime.apiKey);
  } finally {
    clearTimeout(timer);
    combined.cleanup();
    await provider.stop();
  }
}

// 【補足】エラーメッセージ中の API キーを safeConfigLogText で伏せ字にした新しいエラーを作る。
// UI に表示したりログに残したりしても秘密情報が漏れないようにするため。
function redactCheckError(error: unknown, apiKey: string): Error {
  const redact = (value: string) => safeConfigLogText(value, [apiKey]);
  const message = redact(
    error instanceof Error ? error.message : String(error),
  );
  // 推理错误的 cause 可含原始响应和凭据，检查出口只保留可展示的诊断字段。
  // （訳）推論エラーの cause（原因として連結された元エラー）には生の応答や資格情報が含まれうるので、
  // 検査の出口では表示してよい診断項目（種類・フェーズ・HTTP ステータス・コード）だけを残す。
  if (error instanceof ModelInferenceError) {
    return new ModelInferenceError(message, {
      kind: error.kind,
      phase: error.phase,
      status: error.status,
      code: error.code === undefined ? undefined : redact(error.code),
    });
  }
  return new Error(message);
}
