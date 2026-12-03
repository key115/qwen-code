/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/** A voice-transcription model option for the `/model --voice` picker. （`/model --voice` の選択肢に出す音声文字起こしモデルの項目） */
// 【補足】このファイルの役割: 音声認識（ASR）モデルの型と判定関数。App.tsx がモデル選択肢の型として、
// components/messages/AuthMessage.tsx が isVoiceModelId() で音声モデルかどうかの判定に使う。
export interface VoiceModelOption {
  /** Raw model id (no auth suffix) — what gets persisted as `voiceModel`. （認証方式の接尾辞を含まない生のモデル ID。設定 `voiceModel` に保存される値） */
  id: string;
  label?: string;
  authType?: string;
  baseUrl?: string;
  contextWindow?: number;
  modalities?: { audio?: boolean };
}

/**
 * Mirror of the CLI's `resolveVoiceTransport` id patterns (voice-model.ts): true
 * for ids the daemon has an ASR transport for. Kept in sync by hand because the
 * Web Shell can't import the CLI's voice modules.
 *
 * 日本語
 * CLI の `resolveVoiceTransport`（voice-model.ts）にある ID パターンの写し。デーモンが ASR（音声認識）
 * の通信手段を持っているモデル ID なら true。Web Shell は CLI の音声モジュールを import できないため、
 * 手作業で同期している。
 * 【補足】対象: qwen3-asr-flash-realtime 系、qwen3-asr-flash（日付付き版含む）、
 * fun-asr / paraformer の realtime 系。CLI 側のパターンを変えたらここも更新が必要。
 */
export function isVoiceModelId(id: string): boolean {
  const s = id.toLowerCase();
  return (
    /^qwen3-asr-flash-realtime(?:-|$)/.test(s) ||
    /^qwen3-asr-flash(?:-\d{4}-\d{2}-\d{2})?$/.test(s) ||
    /^(fun-asr|paraformer).*realtime(?:-|$)/.test(s)
  );
}
