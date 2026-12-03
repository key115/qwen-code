/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  LIVE_MESSAGES,
  displayLiveMessage,
  liveMessage,
  liveText,
} from './messages.js';

// 【補足】このファイルの役割: Qwen Live の表示文言カタログ（i18n/messages.ts）のテスト。
// messages.ts は英語（en）と中国語（zh-CN）の文言辞書 LIVE_MESSAGES と、次の 3 関数を提供する:
// - liveText(language, key): キーから指定言語の文言を取り出す（{name} 形式のプレースホルダーを埋める）
// - liveMessage(key, params): 「'qwen-live-ui:' + JSON」形式のマーカー文字列にエンコードする
//   （ホスト側プロセスから Electron の UI へ、言語に依存しない形でメッセージを渡すため）
// - displayLiveMessage(language, value): マーカー文字列を表示用の文章に戻す（liveMessage の逆変換）
// ここでは「辞書の整合性」「ユーザー入力を誤って翻訳しない安全性」「長さ上限」などを検証する。

describe('Live display text catalogue', () => {
  // 【補足】全キーについて、en と zh-CN の両方が空でなく、{index} のようなプレースホルダーの集合が
  // 一致することを確認する。片方の言語だけプレースホルダーが欠けると、その言語で値が表示されない
  // （または "{index}" がそのまま出る）ため、辞書を編集したときの事故を防ぐ目的。
  it('keeps English and Chinese placeholders in sync for every text', () => {
    for (const pair of Object.values(LIVE_MESSAGES)) {
      expect(pair.en.trim()).not.toBe('');
      expect(pair['zh-CN'].trim()).not.toBe('');
      const placeholders = (value: string) =>
        (value.match(/\{\w+\}/g) ?? []).sort();
      expect(placeholders(pair.en)).toEqual(placeholders(pair['zh-CN']));
    }
  });

  // 【補足】displayLiveMessage() の判定ルールを一通り確認する:
  // 1. マーカー単体 → 指定言語で表示（zh-CN なら「麦克风 2」）
  // 2. Electron の IPC エラーが付ける既知の前置き（"Error invoking remote method 'live:...': Error: "）
  //    の後ろにマーカーがある → 前置きを外して翻訳する
  // 3. ユーザーが付けた名前など、未知の前置きの後ろにマーカーがある → 翻訳せずそのまま返す
  //    （ユーザー入力にマーカー風の文字列を混ぜて表示を乗っ取られないようにする安全策）
  // 4. マーカーを含まない普通の文字列 → そのまま
  // 5. 辞書に無いキーの JSON → 解析できても翻訳せず元の文字列のまま（'unknown' を含む）
  // 6. 'camera_snapshot_resolution_unavailable' のようなエラーコード → 'code.' + 値 のキーで翻訳
  it('renders stable messages and safe Electron wrappers without translating user content', () => {
    const marker = liveMessage('host.device.fallback', { index: 2 });
    expect(displayLiveMessage('zh-CN', marker)).toBe('麦克风 2');
    expect(
      displayLiveMessage(
        'en',
        `Error invoking remote method 'live:set-language': Error: ${marker}`,
      ),
    ).toBe('Microphone 2');
    expect(displayLiveMessage('zh-CN', `My named library ${marker}`)).toBe(
      `My named library ${marker}`,
    );
    expect(displayLiveMessage('zh-CN', 'User-supplied library')).toBe(
      'User-supplied library',
    );
    expect(
      displayLiveMessage('zh-CN', 'qwen-live-ui:{"key":"unknown","params":{}}'),
    ).toContain('unknown');
    expect(
      displayLiveMessage('zh-CN', 'camera_snapshot_resolution_unavailable'),
    ).toBe(liveText('zh-CN', 'code.camera_snapshot_resolution_unavailable'));
  });

  // 【補足】設定ファイルにアクセスできないときの案内文が、独立コマンド `qwen-live init` を
  // 指していることを確認する。`qwen live init`（qwen CLI のサブコマンド風）と書くと
  // 実在しないコマンドを案内してしまうため、誤記の回帰を防ぐ。
  it('points config-file recovery at the standalone Live initializer', () => {
    for (const language of ['en', 'zh-CN'] as const) {
      expect(liveText(language, 'host.config.inaccessible')).toContain(
        'qwen-live init',
      );
      expect(liveText(language, 'host.config.inaccessible')).not.toContain(
        'qwen live init',
      );
    }
  });

  // 【補足】デバッグ録画（Monitor アーカイブ）には実際の画面・カメラ映像、音声、プロンプト/応答が
  // 含まれる。CLI の使い方（cli.usage）とデバッグ開始時の通知（cli.debugNotice）の両方で、
  // 両言語ともその危険性を警告していることを確認する（プライバシー上の告知が消えないように）。
  it('warns about sensitive debug recordings in both languages', () => {
    expect(liveText('en', 'cli.usage')).toContain(
      'save sensitive visual Monitor archives',
    );
    expect(liveText('zh-CN', 'cli.usage')).toContain(
      '保存含敏感内容的视觉 Monitor 归档',
    );
    expect(liveText('en', 'cli.debugNotice')).toContain(
      'archives contain real screen/camera frames, audio and prompt/response text',
    );
    expect(liveText('zh-CN', 'cli.debugNotice')).toContain(
      '归档包含真实屏幕／摄像头画面、音频和提示词／回复文本',
    );
  });

  // 【補足】liveMessage() はエンコード結果を 512 文字以内に収める（ステータス欄の上限対策）。
  // その際、JSON 文字列を途中で切ると displayLiveMessage() で解析できなくなるので、
  // 削るのは引数の値（詳細）だけ、という仕様を確認する。
  // 入力例: 長い文字列 / NUL 文字（JSON では \u0000 の 6 文字に膨らむ）/ エスケープが必要な \" と改行。
  // エスケープで長さが増える文字でも、512 以下かつ正しく翻訳できる（接頭辞が残らない）ことを見る。
  it('bounds encoded details without emitting truncated JSON', () => {
    for (const detail of [
      'large '.repeat(2000),
      '\u0000'.repeat(300),
      '\\"\n'.repeat(300),
    ]) {
      const message = liveMessage('host.error.requiredMessage', {
        messageType: detail,
      });
      expect(message.length).toBeLessThanOrEqual(512);
      expect(displayLiveMessage('en', message)).toContain(
        'Required Live message',
      );
      expect(displayLiveMessage('zh-CN', message)).not.toContain(
        'qwen-live-ui:',
      );
    }
  });

  // 【補足】引数の値そのものがエンコード済みメッセージ（入れ子）の場合、内側も翻訳されることを確認する。
  // displayLiveMessage() は深さ 3 まで再帰的に引数を翻訳してから外側の文言に埋め込む。
  it('resolves a nested owned message while retaining external detail', () => {
    const message = liveMessage('host.error.requiredMessage', {
      messageType: liveMessage('ui.settings'),
    });
    expect(displayLiveMessage('zh-CN', message)).toContain('“设置”');
  });
});
