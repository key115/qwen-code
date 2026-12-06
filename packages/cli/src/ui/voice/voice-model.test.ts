/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AuthType, type AvailableModel } from '@qwen-code/qwen-code-core';
import {
  isSelectableVoiceModel,
  isTranscribableVoiceModel,
} from './voice-model.js';

// 【補足】このファイルの役割: 音声入力（ASR: 音声認識）に使うモデルの判定関数のテスト。
// 実装は services/voice-model.ts にあり、ui/voice/voice-model.ts はそれを再エクスポートしているだけ。
// - isTranscribableVoiceModel: 文字起こしに使える基本条件（OpenAI 互換・baseUrl あり・ランタイムモデルでない）
// - isSelectableVoiceModel: 上記に加え、ASR の通信方式（transport）が実在するモデル ID か
// 後者は `/model --voice`（commands/modelCommand.ts）やモデル選択ダイアログ（components/ModelDialog.tsx）で使われる。

// 【補足】テスト用の AvailableModel を作るヘルパー。デフォルト値に overrides を上書きする。
// Partial<T> は「T の全プロパティを省略可能にした型」。`...overrides` はスプレッド構文で、
// Java でいえばビルダーで一部の値だけ差し替えるのに近い。

function model(overrides: Partial<AvailableModel>): AvailableModel {
  return {
    id: 'qwen3-asr-flash',
    label: 'Qwen ASR',
    authType: AuthType.USE_OPENAI,
    baseUrl: 'https://dashscope.example/v1',
    ...overrides,
  } as AvailableModel;
}

describe('voice model guards', () => {
  it('isTranscribableVoiceModel accepts any OpenAI model with a baseUrl (transport-agnostic)', () => {
    expect(isTranscribableVoiceModel(model({}))).toBe(true);
    // Custom ids resolve at the config layer; transport is enforced separately.
    // カスタム ID は設定層で解決され、通信方式のチェックは別の箇所で行うため、ここでは受け入れる。
    expect(isTranscribableVoiceModel(model({ id: 'custom:asr' }))).toBe(true);
  });

  // 【補足】ランタイムモデル（実行時に動的に追加されたモデル）、空の baseUrl、画像専用モデルは不可。
  it('isTranscribableVoiceModel rejects runtime models and empty baseUrls', () => {
    expect(isTranscribableVoiceModel(model({ isRuntimeModel: true }))).toBe(
      false,
    );
    expect(isTranscribableVoiceModel(model({ baseUrl: '' }))).toBe(false);
    expect(isTranscribableVoiceModel(model({ imageOnly: true }))).toBe(false);
  });

  it('isSelectableVoiceModel accepts ids with a real ASR transport', () => {
    expect(isSelectableVoiceModel(model({}))).toBe(true);
    expect(
      isSelectableVoiceModel(model({ id: 'qwen3-asr-flash-realtime' })),
    ).toBe(true);
  });

  it('isSelectableVoiceModel rejects ids with no ASR transport', () => {
    // The core D fix: a chat/non-ASR id can no longer be persisted as voice.
    // 修正の要点（"D" の修正）: チャット用など ASR でない ID は、もう音声モデルとして保存できない。
    // 【補足】'qwen3-asr-flash-filetrans'（ファイル転写用）も対応する通信方式が無いので拒否される。
    expect(isSelectableVoiceModel(model({ id: 'gpt-4o' }))).toBe(false);
    expect(isSelectableVoiceModel(model({ id: 'custom:asr' }))).toBe(false);
    expect(
      isSelectableVoiceModel(model({ id: 'qwen3-asr-flash-filetrans' })),
    ).toBe(false);
  });
});
