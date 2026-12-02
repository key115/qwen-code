/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 音声入力（音声認識 ASR: Automatic Speech Recognition）に使うモデルの
// 判定ロジックを提供する。モデル ID から通信方式（transport）を決める resolveVoiceTransport()、
// 文字起こしに使える/選択できるモデルかを判定する関数、エラーメッセージ生成関数を含む。
// 主な利用元: services/voice-transcriber.ts、services/voice-service.ts、
// ui/components/ModelDialog.tsx と ui/commands/modelCommand.ts（ui/voice/voice-model.ts 経由の再エクスポート）、
// serve/server/auth-provider-helpers.ts。
import { AuthType, type AvailableModel } from '@qwen-code/qwen-code-core';
import { t } from '../i18n/index.js';

// 【補足】音声認識の通信方式。
// - 'qwen-asr-chat': qwen3-asr-flash を OpenAI 互換の chat API で呼ぶ（録音後に一括送信）。
// - 'qwen-asr-realtime': qwen3-asr-flash-realtime を使うリアルタイム（ストリーミング）方式。
// - 'dashscope-task-realtime': fun-asr / paraformer の DashScope タスク型リアルタイム方式。
// - 'unsupported': ASR として扱えないモデル。
// 【推測】各方式の詳細な通信実装は services/voice-transcriber.ts を参照。
export type VoiceTransport =
  | 'qwen-asr-chat'
  | 'qwen-asr-realtime'
  | 'dashscope-task-realtime'
  | 'unsupported';

/** Map a model id to the ASR transport it uses, or 'unsupported'. （モデル ID を、そのモデルが使う ASR 通信方式に対応付ける。該当しなければ 'unsupported'。） */
// 【補足】正規表現の例: 'qwen3-asr-flash-realtime' や 'qwen3-asr-flash-realtime-2025-10-27' → realtime、
// 'qwen3-asr-flash' や 'qwen3-asr-flash-2025-09-08' → chat、'paraformer-realtime-v2' → dashscope-task-realtime。
// chat 側の正規表現は末尾 `$` で固定しているため、realtime 系の ID を誤って chat と判定することはない。
export function resolveVoiceTransport(model: string): VoiceTransport {
  const id = model.toLowerCase();
  if (/^qwen3-asr-flash-realtime(?:-|$)/.test(id)) {
    return 'qwen-asr-realtime';
  }
  if (/^qwen3-asr-flash(?:-\d{4}-\d{2}-\d{2})?$/.test(id)) {
    return 'qwen-asr-chat';
  }
  if (/^(fun-asr|paraformer).*realtime(?:-|$)/.test(id)) {
    return 'dashscope-task-realtime';
  }
  return 'unsupported';
}

/**
 * A model that can be used as a voice transcription provider: an OpenAI-compatible,
 * non-runtime model with a baseUrl. Transport-agnostic on purpose — the record-time
 * config resolver also uses this and then enforces the exact baseUrl/transport rules.
 *
 * 日本語
 * 音声文字起こしのプロバイダーとして使えるモデルかを判定する: OpenAI 互換で、ランタイムモデルではなく、
 * baseUrl を持つモデル。あえて通信方式（transport）には依存しない — 録音時の設定リゾルバーも
 * この関数を使い、その後で厳密な baseUrl / transport のルールを適用するため。
 * 【補足】imageOnly（画像専用モデル）も除外している。
 */
export function isTranscribableVoiceModel(model: AvailableModel): boolean {
  return (
    model.authType === AuthType.USE_OPENAI &&
    model.isRuntimeModel !== true &&
    model.imageOnly !== true &&
    typeof model.baseUrl === 'string' &&
    model.baseUrl.trim().length > 0
  );
}

/**
 * Selection guard for `/model --voice` and the model dialog: transcribable AND a
 * model id we actually have an ASR transport for. This stops a non-ASR id (e.g. a
 * chat model picked by mistake) from being persisted as the voice model, where it
 * would report "enabled" in /voice status yet throw on every dictation.
 *
 * 日本語
 * `/model --voice` とモデル選択ダイアログ用の選択ガード: 文字起こし可能であり（transcribable）、
 * かつ実際に ASR の通信方式が用意されているモデル ID であること。これにより、ASR ではない ID
 * （例: 誤って選んだチャットモデル）が音声モデルとして保存されるのを防ぐ。もし保存されると
 * /voice status では「有効」と表示されるのに、音声入力のたびに例外が発生してしまう。
 */
export function isSelectableVoiceModel(model: AvailableModel): boolean {
  return (
    isTranscribableVoiceModel(model) &&
    resolveVoiceTransport(model.id) !== 'unsupported'
  );
}

// 【補足】音声モデルが使えない場合のユーザー向けメッセージを i18n（t() 関数で多言語化）して返す。
// {{modelName}} はプレースホルダーで、第 2 引数のオブジェクトで置換される。
export function formatUnsupportedVoiceModelMessage(modelName: string): string {
  return t(
    "Voice model '{{modelName}}' cannot be used for transcription. Configure an OpenAI-compatible model with baseUrl in settings.modelProviders.",
    {
      modelName,
    },
  );
}
