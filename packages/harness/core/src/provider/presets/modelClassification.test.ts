/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: modelClassification.ts の isGenerationModelId() を検証するユニットテスト。
// プロバイダーの /models API が返すモデル一覧には、チャット用 LLM 以外に画像・動画・音声生成、音声認識、
// 埋め込み（embedding）などのモデルも混ざっている。/models は能力情報を返さないため、モデル ID の名前パターン
// （ファミリー名や -image / -tts / t2v などの接尾辞）でヒューリスティック（経験則）に判定する。
// true になったモデルはモデル選択肢から除外される（harness/cli/src/ui/auth/AuthDialog.tsx で、modelDiscovery.ts の取得結果に適用）。チャットに使えないモデルを選ぶと
// 会話が必ず失敗するため、この判定が必要。逆にチャットモデルを誤って除外しないことも重要。
import { describe, expect, it } from 'vitest';

import { isGenerationModelId } from './modelClassification.js';

describe('isGenerationModelId', () => {
  // 【補足】生成系・サービス系と判定されるべき ID の一覧（画像/動画/音声/OCR/埋め込み等）。
  // 'openai/gpt-4o-mini-tts' のようにプロバイダー接頭辞付きの ID でも判定できることを確認。
  it.each([
    'wan2.7-image',
    'wan2.7-image-pro',
    'wan3.0-video',
    'wan2.7-t2v-plus',
    'qwen-image-3.0-pro',
    'qwen-audio-3.0-tts-plus',
    'qwen-audio-3.0-asr-flash',
    'qwen-audio-3.0-realtime-plus',
    'qwen-vl-ocr-latest',
    'qwen2-audio-instruct',
    'dall-e-3',
    'gpt-image-1',
    'gpt-4o-audio-preview',
    'whisper-1',
    'tts-1',
    'text-embedding-3-small',
    'sora-2',
    'cogview-4',
    'cogvideo-x',
    'image-01',
    'openai/gpt-4o-mini-tts',
    'minimax/video-01',
  ])('classifies %s as a generation model', (id) => {
    expect(isGenerationModelId(id)).toBe(true);
  });

  // 【補足】チャットモデルとして選択可能なままにすべき ID の一覧。
  // 'gpt-4o'（vision 対応だが生成モデルではない）や 'decision-model-preview'（'-model-' を含むが対象外）を誤判定しないことを確認。
  it.each([
    'qwen3.5-plus',
    'qwen3-coder-plus',
    'qwen3-coder-next',
    'qwen3-max-2026-01-23',
    'glm-5',
    'glm-5.3',
    'deepseek-v4-pro',
    'deepseek-v4.1-flash',
    'kimi-k2.7-code',
    'MiniMax-M2.5',
    'grok-4.20-multi-agent-0309',
    'gemini-2.5-flash',
    'claude-sonnet-4',
    'gpt-4o',
    'auto',
    'decision-model-preview',
  ])('keeps %s selectable as a chat model', (id) => {
    expect(isGenerationModelId(id)).toBe(false);
  });
});
