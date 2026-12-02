/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import {
  WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_EN,
  WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_RU,
  WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_ZH,
} from './workspace-artifact-library-messages';
import * as transcriptStub from './workspace-artifact-library-messages.transcript-stub';

// 【補足】このファイルの役割: ワークスペース成果物（artifact）ライブラリ画面の UI 文言辞書
// （workspace-artifact-library-messages.ts）のテスト。辞書は client/i18n 系ファイルで全体の翻訳テーブルに
// 取り込まれ、transcript 用ビルドでは vite.lib.config.ts の差し替え設定により
// .transcript-stub.ts（空オブジェクト）に置き換えられる。その両方の前提が崩れていないかを確かめる。

describe('workspace artifact library messages', () => {
  // 【補足】getTranslator(言語)(キー) で引いたときに各言語の訳が返る = 辞書が本体の翻訳テーブルへ
  // 正しく登録されていることを、英語・簡体字中国語・ロシア語で確認する。
  it('reach the app through the main dictionary, in every language', () => {
    expect(getTranslator('en')('workspaceArtifactLibrary.title')).toBe(
      'Artifacts',
    );
    expect(getTranslator('zh-CN')('workspaceArtifactLibrary.title')).toBe(
      '产物',
    );
    expect(getTranslator('ru')('workspaceArtifactLibrary.title')).toBe(
      'Артефакты',
    );
  });

  // 【補足】キーがすべて 'workspaceArtifactLibrary.' 接頭辞を持つこと（他画面のキーと衝突しない）と、
  // ZH・RU が EN とまったく同じキー集合を持つこと（訳し漏れ・余分なキーが無い）を検証する。
  it('hold only workspace-artifact-library keys, translated one for one', () => {
    const en = Object.keys(WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_EN);
    expect(en.length).toBeGreaterThan(0);
    expect(en.every((key) => key.startsWith('workspaceArtifactLibrary.'))).toBe(
      true,
    );
    expect(Object.keys(WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_ZH).sort()).toEqual(
      [...en].sort(),
    );
    expect(Object.keys(WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_RU).sort()).toEqual(
      [...en].sort(),
    );
  });

  // 【補足】transcript 用スタブが本体と同じ 3 つの export 名を持ち、中身は空であることを検証する。
  // export 名がずれると差し替え後のビルドで import が解決できなくなるため。
  it('are replaced by a stub of the same shape in the transcript build', () => {
    expect(Object.keys(transcriptStub).sort()).toEqual([
      'WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_EN',
      'WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_RU',
      'WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_ZH',
    ]);
    expect(transcriptStub.WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_EN).toEqual({});
    expect(transcriptStub.WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_ZH).toEqual({});
    expect(transcriptStub.WORKSPACE_ARTIFACT_LIBRARY_MESSAGES_RU).toEqual({});
  });
});
