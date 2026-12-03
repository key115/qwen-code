/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createWorkerDiagnosticRedactor,
  normalizeWorkerDiagnostic,
  sanitizeWorkerDiagnostic,
} from './channel-worker-diagnostics.js';

// 【補足】このファイルの役割: channel-worker-diagnostics.ts のユニットテスト。
// チャネルワーカー子プロセスの診断文字列（stderr ログ行・起動失敗メッセージ等）を
// デーモンのログや `qwen channel status` に出す前に、
//   - ANSI エスケープ・制御文字・不可視文字を除去する（normalizeWorkerDiagnostic）
//   - デーモントークンや認証情報らしき環境変数の値を `<redacted>` に伏せる
//     （createWorkerDiagnosticRedactor / sanitizeWorkerDiagnostic）
// ことを検証する。これらは channel-worker-supervisor.ts や run-qwen-serve.ts から使われ、
// 失敗すると秘密情報の漏えいや端末表示の偽装につながるため、境界ケースを細かく確認している。
// 純粋関数のテストなのでモックは使っていない。

describe('channel worker diagnostics', () => {
  // 【補足】色付けの ANSI エスケープ（\u001b[31m 等）、ゼロ幅スペース（\u200b）、タブ（\t）、
  // 行区切り（\u2028）、異体字セレクタ（\ufe0f）がすべて消え、可視文字だけが残ることを確認する。
  // タブも制御文字として「空白に置換」ではなく「削除」される点に注意（hello と world が連結される）。
  it('removes ANSI, control characters, and dangerous invisible characters', () => {
    expect(
      normalizeWorkerDiagnostic(
        '\u001b[31mhello\u200b\tworld\u2028!\ufe0f\u001b[0m',
      ),
    ).toBe('helloworld!');
  });

  // 【補足】秘匿化の中心となるテスト。入力と期待値の対応は次のとおり:
  //   1. 'daemon.+token' … デーモントークン。正規表現メタ文字（. と +）を含むが、
  //      エスケープされて文字どおりに一致することを確認（エスケープ漏れだと別の文字列に誤一致する）。
  //   2. *_TOKEN / *_SECRET / *_API_KEY / *_DSN / *_CONNECTION_STRING の値 … 名前が認証情報らしいので伏せる。
  //   3. MULTILINE_PASSWORD … 複数行の値は、行ごと（'first.line' と 'second+line'）にも伏せる
  //      （ログは行単位で出るため、片方の行だけが出力されるケースに備える）。
  //   4. TABBED_SECRET … タブを空白にした形 'tabbed value' と、タブを削除した形 'tabbedvalue' の両方を伏せる
  //      （ログ側の正規化の違いに関係なく一致させるため）。
  //   5. SHORT_TOKEN='abc' … 4 文字未満は誤検出防止のため伏せない。
  //   6. PUBLIC_VALUE … 名前が認証情報らしくないので伏せない。
  it('redacts daemon and sensitive environment values safely', () => {
    const redact = createWorkerDiagnosticRedactor({
      daemonToken: 'daemon.+token',
      workerEnv: {
        SERVICE_TOKEN: 'token-value',
        CLIENT_SECRET: 'secret-value',
        GOOGLE_API_KEY: 'api-value',
        DATABASE_DSN: 'dsn-value',
        DATABASE_CONNECTION_STRING: 'connection-value',
        MULTILINE_PASSWORD: 'first.line\nsecond+line',
        TABBED_SECRET: 'tabbed\tvalue',
        SHORT_TOKEN: 'abc',
        PUBLIC_VALUE: 'public-value',
      },
    });

    expect(
      redact(
        'daemon.+token token-value secret-value api-value dsn-value connection-value first.line second+line tabbed value tabbedvalue abc public-value',
      ),
    ).toBe(
      '<redacted> <redacted> <redacted> <redacted> <redacted> <redacted> <redacted> <redacted> <redacted> <redacted> abc public-value',
    );
  });

  // 【補足】処理順序の検証。先に長さ制限（12 文字）で切ると秘密情報の途中で切れて一致しなくなり、
  // 秘密の断片が漏れてしまう。秘匿化してから切り詰めるので '<redacted>'（10 文字）+ 絵文字 2 個になる。
  // 長さは UTF-16 のコードユニットではなくコードポイント（code point）単位で数えるため、
  // 絵文字（サロゲートペア = 2 コードユニット）も 1 文字扱いで、途中で割れないことも確認している。
  it('redacts before enforcing the code-point length limit', () => {
    expect(
      sanitizeWorkerDiagnostic('secret-value🙂🙂🙂', 12, {
        workerEnv: { CLIENT_SECRET: 'secret-value' },
      }),
    ).toBe('<redacted>🙂🙂');
  });

  // 【補足】環境変数名の大文字小文字の揺れへの対応を確認する。utils/credential-names.ts の
  // isCredentialName() は大文字小文字を区別せず（toKEN / passWord / DsN）、さらに camelCase
  // （userApiKey → user_Api_Key）も単語区切りに変換して判定する。LABEL は対象外なので残る。
  it('keeps legacy mixed-case matches and recognizes camelCase names', () => {
    const redact = createWorkerDiagnosticRedactor({
      workerEnv: {
        toKEN: 'fixture-one',
        passWord: 'fixture-two',
        DsN: 'fixture-three',
        userApiKey: 'fixture-four',
        LABEL: 'public-value',
      },
    });

    expect(
      redact('fixture-one fixture-two fixture-three fixture-four public-value'),
    ).toBe('<redacted> <redacted> <redacted> <redacted> public-value');
  });
});
