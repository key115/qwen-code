/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import {
  ARTIFACT_LIBRARY_MESSAGES_EN,
  ARTIFACT_LIBRARY_MESSAGES_RU,
  ARTIFACT_LIBRARY_MESSAGES_ZH,
} from './managed-artifact-library-messages';
import * as transcriptStub from './managed-artifact-library-messages.transcript-stub';

// 【補足】このファイルの役割: 成果物ライブラリ（Artifact library）画面用の翻訳辞書
// （managed-artifact-library-messages.ts の EN/ZH/RU テーブル）を検証する。
// - メイン辞書（client/i18n の getTranslator）経由で各言語の文言が引けること
// - キーの名前空間と言語間のキー集合が一致すること
// - トランスクリプト（会話記録の静的出力）用ビルドでは、vite.lib.config.ts の別名設定で
//   同じ export 形状の空スタブ（*.transcript-stub.ts）に差し替わること
// 【補足】`import * as transcriptStub` は名前空間インポート（Java の static import 全体に近い）で、
// モジュールの全 export を 1 つのオブジェクトとして受け取る。

describe('artifact library messages', () => {
  // 【補足】英語・簡体字中国語・ロシア語それぞれで同じキーが正しい文言に解決されることを確認する。
  it('reach the app through the main dictionary, in every language', () => {
    expect(getTranslator('en')('managed.artifactLibrary.title')).toBe(
      'Artifact library',
    );
    expect(getTranslator('zh-CN')('managed.artifactLibrary.title')).toBe(
      '产物库',
    );
    expect(getTranslator('ru')('managed.artifactLibrary.title')).toBe(
      'Библиотека артефактов',
    );
  });

  // 【補足】キーがすべて 'managed.artifactLibrary.' で始まり（他画面のキー混入防止）、
  // ZH/RU が EN とまったく同じキー集合を持つ（訳し漏れ・余分なキーの防止）ことを検証する。
  it('hold only artifact-library keys, translated one for one', () => {
    const en = Object.keys(ARTIFACT_LIBRARY_MESSAGES_EN);
    expect(en.length).toBeGreaterThan(0);
    expect(en.every((key) => key.startsWith('managed.artifactLibrary.'))).toBe(
      true,
    );
    expect(Object.keys(ARTIFACT_LIBRARY_MESSAGES_ZH).sort()).toEqual(
      [...en].sort(),
    );
    expect(Object.keys(ARTIFACT_LIBRARY_MESSAGES_RU).sort()).toEqual(
      [...en].sort(),
    );
  });

  // 【補足】スタブが本物と同じ 3 つの export 名を持ち、中身は空オブジェクトであることを検証する。
  // 形状が違うとトランスクリプトビルドで import が壊れ、中身があるとバンドルサイズが無駄に増えるため。
  it('are replaced by a stub of the same shape in the transcript build', () => {
    expect(Object.keys(transcriptStub).sort()).toEqual([
      'ARTIFACT_LIBRARY_MESSAGES_EN',
      'ARTIFACT_LIBRARY_MESSAGES_RU',
      'ARTIFACT_LIBRARY_MESSAGES_ZH',
    ]);
    expect(transcriptStub.ARTIFACT_LIBRARY_MESSAGES_EN).toEqual({});
    expect(transcriptStub.ARTIFACT_LIBRARY_MESSAGES_ZH).toEqual({});
    expect(transcriptStub.ARTIFACT_LIBRARY_MESSAGES_RU).toEqual({});
  });
});
