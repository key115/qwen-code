/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Live Voice（ブラウザ内リアルタイム音声通話）機能の文言を
// まとめた live/messages.ts のテスト。Live の文言は本体の翻訳辞書（i18n.tsx / i18n-zh-cn.ts）から
// 分離されており、会話記録（transcript）表示用の軽量ビルドでは空のスタブ
// （messages.transcript-stub.ts）に差し替えられて同梱されない。ここではその分離が保たれていることと、
// 通常ビルドでは本体の翻訳関数から引けることを確認する。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getTranslator } from '../i18n';
import {
  LIVE_MESSAGES_EN,
  LIVE_MESSAGES_RU,
  LIVE_MESSAGES_ZH,
} from './messages';
import * as transcriptStub from './messages.transcript-stub';

// 【補足】LIVE_PREFIXES: Live 用と見なすキーの接頭辞。LIVE_KEY: ソース中にそのキーが
// 文字列リテラルとして現れるかを調べる正規表現。
const CLIENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const LIVE_PREFIXES = [
  'live.',
  'settings.liveSetup.',
  'settings.liveShortcut.',
];
const LIVE_KEY = /['"`](live\.|settings\.live(Setup|Shortcut)\.)/;

describe('Live Voice messages', () => {
  // 【補足】分離していても getTranslator() 経由で英語・中国語の文言を引けることを検証。
  it('still reach the app through the main dictionary, in both languages', () => {
    expect(getTranslator('en')('live.browser.connect')).toBe(
      'Talk in this browser',
    );
    expect(getTranslator('zh-CN')('live.browser.connect')).toBe(
      '在此浏览器中通话',
    );
    expect(
      getTranslator('en')('live.shortcutHint', { shortcut: 'Command+E' }),
    ).toBe('Global shortcut: Command+E');
    expect(
      getTranslator('en')('live.browser.sharingNamed', { target: 'Terminal' }),
    ).toBe('Terminal');
    expect(
      getTranslator('zh-CN')('live.browser.sharingNamed', {
        target: 'Terminal',
      }),
    ).toBe('Terminal');
  });

  // 【補足】messages.ts には Live 用のキーしか置かず、EN・ZH・RU のキー集合が完全に一致する
  // （訳の追加漏れ・余分なキーが無い）ことを検証。
  it('hold only Live keys, translated one for one', () => {
    const en = Object.keys(LIVE_MESSAGES_EN);
    expect(en.length).toBeGreaterThan(0);
    for (const key of en) {
      expect(LIVE_PREFIXES.some((prefix) => key.startsWith(prefix))).toBe(true);
    }
    expect(Object.keys(LIVE_MESSAGES_ZH).sort()).toEqual([...en].sort());
    expect(Object.keys(LIVE_MESSAGES_RU).sort()).toEqual([...en].sort());
  });

  // 【補足】スタブが本物と同じ export 名を持ち、中身は空であることを検証（名前がずれると差し替え後のビルドが壊れる）。
  it('are replaced by a stub of the same shape in the transcript build', () => {
    expect(Object.keys(transcriptStub).sort()).toEqual([
      'LIVE_MESSAGES_EN',
      'LIVE_MESSAGES_RU',
      'LIVE_MESSAGES_ZH',
    ]);
    expect(transcriptStub.LIVE_MESSAGES_EN).toEqual({});
    expect(transcriptStub.LIVE_MESSAGES_ZH).toEqual({});
    expect(transcriptStub.LIVE_MESSAGES_RU).toEqual({});
  });

  // The transcript build drops this module. Whether anything the transcript
  // renders asks for a Live string is a property of the built bundle, not of
  // the source tree — the composer's add menu opens Live Voice, and the
  // static import graph reaches the composer from the transcript entry even
  // though tree shaking removes it — so that half of the guard lives in
  // build-artifact.test.ts. This half keeps the strings from drifting back
  // into the catalogs the transcript embeds.
  //
  // 日本語
  // transcript ビルドはこのモジュールを取り除く。transcript が描画するものが Live の文言を
  // 要求するかどうかは、ソースツリーではなくビルド後のバンドルの性質である。入力欄（composer）の
  // 追加メニューは Live Voice を開くし、静的な import の依存関係上は transcript のエントリから
  // composer に到達してしまう（実際はツリーシェイキングで除去されるが）。そのためガードのその半分は
  // build-artifact.test.ts にある。こちらの半分は、Live の文言が transcript に同梱される
  // カタログ（i18n.tsx / i18n-zh-cn.ts）へ戻ってこないようにする役目。
  it.each(['i18n.tsx', 'i18n-zh-cn.ts'])(
    'are defined outside the embedded catalog in %s',
    (filename) => {
      const dictionary = readFileSync(join(CLIENT_DIR, filename), 'utf8');
      expect(dictionary).not.toMatch(LIVE_KEY);
    },
  );
});
