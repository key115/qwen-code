/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getTranslator } from '../../i18n';
import { formatElapsed } from './agents-view-logic';
import {
  COLLAB_MESSAGES_EN,
  COLLAB_MESSAGES_RU,
  COLLAB_MESSAGES_ZH,
} from './messages';
import * as transcriptStub from './messages.transcript-stub';

// 【補足】このファイルの役割: エージェント協調（collaboration）機能の UI 文言辞書（./messages.ts の
// COLLAB_MESSAGES_EN / _ZH / _RU）のテスト。
// - メインの翻訳関数 getTranslator()（../../i18n）経由で文言が引けること。
// - 3 言語のキー集合が一致していること（訳し漏れ検出）。
// - トランスクリプト用ビルドでは空の差し替え（./messages.transcript-stub.ts）になること。
// - 埋め込み用の共通辞書（i18n.tsx / i18n-zh-cn.ts）に協調用キーが紛れ込んでいないこと。
// - 「保存できなかった」「タイムアウト」通知の文言規則（add-runtime-dialog が使う）。
// CLIENT_DIR は packages/web-shell/client を指す（辞書ファイルをテキストとして読むため）。
const CLIENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '../..');

describe('collaboration messages', () => {
  // 【補足】協調用の文言を別ファイルに分けた後も、アプリ共通の翻訳関数から英語・中国語で引けること（埋め込み変数の置換も含む）。
  it('still reach the app through the main dictionary, in both languages', () => {
    expect(getTranslator('en')('collab.agent.new')).toBe('New agent');
    expect(getTranslator('zh-CN')('collab.agent.new')).toBe('新建 Agent');
    expect(
      getTranslator('zh-CN')('collab.runtime.joinConnected', {
        server: 'https://coordinator:4170',
      }),
    ).toBe('这台电脑已作为 Runtime 加入 https://coordinator:4170。');
  });

  // 【補足】経過時間の整形（formatElapsed）が読み手の言語に従うこと（405 秒 → '6 分 45 秒'、45 秒 → '45s'）。
  it("format durations in the reader's language", () => {
    expect(formatElapsed(405_000, getTranslator('zh-CN'))).toBe('6 分 45 秒');
    expect(formatElapsed(45_000, getTranslator('en'))).toBe('45s');
  });

  // 【補足】英語辞書のキーは 'collab.' で始まるもの（と agents.description）だけで、中国語・ロシア語辞書と過不足なく一致すること。
  it('hold only workspace-agent keys, translated one for one', () => {
    const en = Object.keys(COLLAB_MESSAGES_EN);
    expect(en.length).toBeGreaterThan(0);
    expect(
      en.every(
        (key) => key.startsWith('collab.') || key === 'agents.description',
      ),
    ).toBe(true);
    expect(Object.keys(COLLAB_MESSAGES_ZH).sort()).toEqual([...en].sort());
    expect(Object.keys(COLLAB_MESSAGES_RU).sort()).toEqual([...en].sort());
  });

  // 【補足】トランスクリプト用スタブは同じ export 名を持ち、中身はすべて空オブジェクトであること
  // （import 側のコードを変えずに差し替えられるようにするため）。
  it('are replaced by a stub of the same shape in the transcript build', () => {
    expect(Object.keys(transcriptStub).sort()).toEqual([
      'COLLAB_MESSAGES_EN',
      'COLLAB_MESSAGES_RU',
      'COLLAB_MESSAGES_ZH',
    ]);
    expect(transcriptStub.COLLAB_MESSAGES_EN).toEqual({});
    expect(transcriptStub.COLLAB_MESSAGES_ZH).toEqual({});
    expect(transcriptStub.COLLAB_MESSAGES_RU).toEqual({});
  });

  // A collaboration key in these catalogs would ship to every exported document.
  // これらの辞書に協調用のキーがあると、エクスポートされるすべての文書に同梱されてしまう。
  // 【補足】そこで辞書ファイルのソースを読み、行頭（2 スペースのインデント）に 'collab. 等のキーが無いことを確認する。
  it.each(['i18n.tsx', 'i18n-zh-cn.ts'])(
    'are defined outside the embedded catalog in %s',
    (filename) => {
      const dictionary = readFileSync(join(CLIENT_DIR, filename), 'utf8');
      expect(dictionary).not.toMatch(/^ {2}'collab\./m);
      expect(dictionary).not.toMatch(/^ {2}'agents\.description'/m);
    },
  );
});

describe('the join notices', () => {
  const en = COLLAB_MESSAGES_EN['collab.runtime.notSavedHere'];
  const zh = COLLAB_MESSAGES_ZH['collab.runtime.notSavedHere'];
  const tw = getTranslator('zh-TW');

  // 【補足】「このコンピューターは参加したが保存できなかった」通知に、recorded が 'true' のときだけ
  // 「同じ参加コマンドを再実行すれば保存できる」という対処法を付けること（英語・簡体字・繁体字の 3 種で確認）。
  // 辞書の値は文字列か「引数を受け取って文字列を返す関数」のどちらかなので、typeof で分岐して呼んでいる。
  it('advises a rerun only when the credential recorded the join', () => {
    // An older daemon sends no `recorded`: absent means unknown, and the
    // rerun it would be advised to make can be refused.
    // 古いデーモンは `recorded` を送らない: 無いことは「不明」を意味し、勧めた再実行は拒否される可能性がある。
    const cases = [
      [undefined, '', '', ''],
      ['false', '', '', ''],
      [
        'true',
        ' Run the same join command again to save it.',
        '再运行一次同样的加入命令即可保存。',
        '再執行一次同樣的加入命令即可儲存。',
      ],
    ] as const;
    for (const [recorded, remedyEn, remedyZh, remedyTw] of cases) {
      expect(
        typeof en === 'function' ? en({ error: 'disk full', recorded }) : en,
      ).toBe(
        `This computer joined, but could not save the connection, so it will not reconnect after a restart or a workspace reload: disk full.${remedyEn}`,
      );
      expect(
        typeof zh === 'function' ? zh({ error: 'disk full', recorded }) : zh,
      ).toBe(
        `这台电脑已加入，但没能保存这次连接，重启或重新加载工作区后不会自动重连：disk full。${remedyZh}`,
      );
      expect(
        tw('collab.runtime.notSavedHere', { error: 'disk full', recorded }),
      ).toBe(
        `這臺電腦已加入，但沒能儲存這次連線，重啟或重新載入工作區後不會自動重連：disk full。${remedyTw}`,
      );
    }
  });

  // 【補足】エラー詳細が無い場合は、末尾がコロンで途切れず、ピリオドで終わる文になること。
  it('renders the empty-error fallback without a dangling colon', () => {
    expect(typeof en === 'function' ? en({}) : en).toBe(
      'This computer joined, but could not save the connection, so it will not reconnect after a restart or a workspace reload.',
    );
  });

  // 【補足】参加タイムアウト時のヒントは「再実行すれば続きから進む」と断言せず、
  // 「デーモンがトークンを記録していれば〜、拒否されたら〜」と場合分けして説明すること。
  it('the timed-out join hint names the branches instead of promising', () => {
    const enTimeout = COLLAB_MESSAGES_EN['collab.runtime.joinTimedOut'];
    const zhTimeout = COLLAB_MESSAGES_ZH['collab.runtime.joinTimedOut'];
    const enText = typeof enTimeout === 'function' ? enTimeout({}) : enTimeout;
    const zhText = typeof zhTimeout === 'function' ? zhTimeout({}) : zhTimeout;
    // Whether the daemon recorded the token is unknowable after a timeout:
    // the hint must not promise the rerun goes on (a released daemon would
    // tear the live connection down and refuse).
    // タイムアウト後は、デーモンがトークンを記録したかどうかを知る方法がない: ヒントは再実行で続きが進むと
    // 約束してはならない（トークンを手放したデーモンは、生きている接続を切断した上で拒否するかもしれない）。
    expect(enText).toContain('if the daemon recorded this join’s token');
    expect(enText).not.toContain('picks up what this attempt did');
    expect(zhText).toContain('若守护进程记录了本次加入的令牌');
    expect(zhText).not.toContain('会接着这次尝试已完成的部分继续');
    const twText = tw('collab.runtime.joinTimedOut', {});
    expect(twText).toContain('若守護程序已記錄本次加入的令牌');
    expect(twText).toContain('沿用');
    expect(tw('collab.runtime.joinTimedOut', { error: 'boom' })).toContain(
      '（boom）',
    );
  });
});
