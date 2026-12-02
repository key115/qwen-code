/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: settings.json から音声入力関連の設定値を安全に読み取る小さな関数群。
// 対象: voiceModel（音声モデル名）、general.voice.enabled / mode / language。
// 設定ファイルはユーザーが自由に書けるため、値はすべて unknown として受け、型チェックしてから使う。
// 主な利用元: services/voice-service.ts、services/voice-transcriber.ts、ui/commands/voice-command.ts、
// serve/routes/workspace-voice.ts、acp-integration/session/Session.ts。
import { SettingScope, type LoadedSettings } from '../config/settings.js';

// 【補足】'hold' = キーを押している間だけ録音（プッシュ・トゥ・トーク）、'tap' = 1 回押して開始・もう 1 回で停止。
export type VoiceMode = 'hold' | 'tap';

// 【補足】引数の型を LoadedSettings 全体ではなく必要な部分だけの構造的型（structural type）にしている。
// TypeScript は名前ではなく形で型互換を判定するため、テストで最小限のオブジェクトを渡しやすい。
// 空文字や空白のみの値は「未設定」として undefined を返す。
export function readVoiceModel(settings: {
  merged?: { voiceModel?: unknown };
}): string | undefined {
  const value = settings.merged?.voiceModel;
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// 【補足】`=== true` で厳密比較し、"true" のような文字列が入っていても有効とはみなさない。
export function isVoiceEnabled(settings: {
  merged?: { general?: { voice?: { enabled?: unknown } } };
}): boolean {
  return settings.merged?.general?.voice?.enabled === true;
}

// 【補足】'tap' 以外（未設定・不正値を含む）はすべて既定の 'hold' として扱う。
export function readVoiceMode(settings: {
  merged?: { general?: { voice?: { mode?: unknown } } };
}): VoiceMode {
  return settings.merged?.general?.voice?.mode === 'tap' ? 'tap' : 'hold';
}

// 【補足】認識言語のヒント（例: 'ja'）。未設定なら空文字を返す（自動判定の意図）【推測】。
export function readVoiceLanguage(settings: LoadedSettings): string {
  const language = (
    settings.merged.general as { voice?: { language?: unknown } } | undefined
  )?.voice?.language;
  if (typeof language !== 'string') {
    return '';
  }
  return language.trim();
}

// 【補足】音声設定（general.voice.enabled / mode / language）を書き込むべき設定スコープを決める
// （services/voice-service.ts の buildWorkspaceVoiceSettingsWrites() などから呼ばれる）。
// ワークスペースが信頼済み（trusted）で、かつワークスペース設定に voice.enabled が既に boolean で
// 書かれている場合のみ Workspace スコープ、それ以外は User スコープ（~/.qwen/settings.json）。
// 未信頼のワークスペース設定には書き込まないのはセキュリティ上の配慮【推測】。
// `workspaceTrusted = settings.isTrusted === true` はデフォルト引数で、前の引数を参照できる。
export function getVoiceSettingsScope(
  settings: {
    isTrusted?: boolean;
    workspace?: { settings?: { general?: { voice?: { enabled?: unknown } } } };
  },
  workspaceTrusted = settings.isTrusted === true,
): SettingScope {
  return workspaceTrusted &&
    typeof settings.workspace?.settings?.general?.voice?.enabled === 'boolean'
    ? SettingScope.Workspace
    : SettingScope.User;
}

// 【補足】`value is VoiceMode` はユーザー定義の型ガード（type guard）。true を返した分岐内では
// value が VoiceMode 型に絞り込まれる（Java の instanceof 後のキャストを自動で行うイメージ）。
export function isVoiceMode(value: unknown): value is VoiceMode {
  return value === 'hold' || value === 'tap';
}
