/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  AUX_MODEL_SELECTOR_SETTING_KEYS,
  formatAuxModelSelectorForDisplay,
  formatSettingRowValue,
  isAuxModelSelectorSettingKey,
  publicAuxModelSelectorValue,
} from './aux-model-selector.js';

// 【補足】このファイルの役割: aux-model-selector.ts の単体テスト。
// 補助モデル設定（visionModel / fastModel など）は `authType:モデルID\0baseUrl` 形式で保存され、
// baseUrl に `user:sk-xxx@` のような認証情報が含まれ得る。このモジュールはその値を外部に出す
// （ACP 応答・serve の API・/settings ダイアログ・システム情報表示）前に認証情報を除去する。
// 主な利用元: serve/routes/workspace-settings.ts、acp-integration/acpAgent.ts、
// ui/components/SettingsDialog.tsx、ui/systemInfo.ts。
// テストの中心は「どんな細工をした入力でも 'sk-secret' が出力に残らないこと（fail closed: 疑わしければ捨てる）」。
// 例: `https://gw/v1<区切り文字>https://user:sk-secret@other/v1` のように、2 つ目の URL をパスに紛れ込ませる攻撃形。

// 【補足】設定キーの判定: 5 つの補助モデルキーだけが対象で、ネストしたキーや似た名前は対象外。
describe('AUX_MODEL_SELECTOR_SETTING_KEYS', () => {
  it('covers the five aux-model selector settings', () => {
    for (const key of [
      'visionModel',
      'imageModel',
      'advisorModel',
      'fastModel',
      'compactionModel',
    ]) {
      expect(isAuxModelSelectorSettingKey(key)).toBe(true);
      expect(AUX_MODEL_SELECTOR_SETTING_KEYS.has(key)).toBe(true);
    }
  });

  it('does not match unrelated or nested keys', () => {
    for (const key of ['model.name', 'voiceModel', 'mcpServers', 'model']) {
      expect(isAuxModelSelectorSettingKey(key)).toBe(false);
    }
  });
});

// 【補足】publicAuxModelSelectorValue(): 外部（API/ACP）へ返す値を作る関数。
// 安全と分かる値はバイト単位で同一のまま返し（クライアント側の === 比較を壊さないため）、
// 認証情報・クエリ・フラグメントは除去し、公開できない接尾部は丸ごと落とす。
describe('publicAuxModelSelectorValue', () => {
  it('passes a plain selector without a suffix through unchanged', () => {
    expect(publicAuxModelSelectorValue('openai:gpt-x')).toBe('openai:gpt-x');
  });

  it('keeps the empty-suffix form unchanged', () => {
    expect(publicAuxModelSelectorValue('openai:gpt-x\0')).toBe(
      'openai:gpt-x\0',
    );
  });

  it('serves a clean http(s) suffix byte-identically', () => {
    const value = 'openai:gpt-x\0https://api.example.com/v1';
    expect(publicAuxModelSelectorValue(value)).toBe(value);
  });

  it('serves a credential-free @ in the path byte-identically', () => {
    // The fold guard must not degrade into an `includes('@')` test: an `@` in
    // the path is not userinfo, and blanking the suffix would drop the very
    // endpoint pin it exists to keep.
    //
    // 日本語
    // 変換のチェックを単なる `includes('@')` で済ませてはいけない。
    // パスにある `@` はユーザー情報ではないため、接尾部を消すと
    // セレクターが保持すべきエンドポイントの指定も失われる。
    const value = 'openai:gpt-x\0https://host.example/v1/@org/model';
    expect(publicAuxModelSelectorValue(value)).toBe(value);
  });

  it('strips userinfo credentials from the suffix', () => {
    expect(
      publicAuxModelSelectorValue(
        'openai:gpt-x\0https://user:sk-secret@api.example.com/v1',
      ),
    ).toBe('openai:gpt-x\0https://api.example.com/v1');
  });

  it('strips query and hash from the suffix', () => {
    expect(
      publicAuxModelSelectorValue(
        'openai:gpt-x\0https://api.example.com/v1?api-key=sk-secret#frag',
      ),
    ).toBe('openai:gpt-x\0https://api.example.com/v1');
  });

  // 【補足】http/https 以外の接尾部は安全に整形できないので、接尾部ごと捨ててセレクター部分だけ返す。
  it('drops a non-http(s) suffix rather than emitting it', () => {
    expect(
      publicAuxModelSelectorValue('openai:gpt-x\0ftp://user:sk-secret@host/'),
    ).toBe('openai:gpt-x');
    expect(publicAuxModelSelectorValue('openai:gpt-x\0not-a-url')).toBe(
      'openai:gpt-x',
    );
  });

  // 【補足】制御文字・空白類・URL で特殊な記号など、区切りに使われ得る文字を 1 つずつ試すパラメータ化テスト。
  // [ラベル, 区切り文字] の組で、ラベルはテスト名の %s に入るだけ（`_label` は未使用の意味）。
  it.each([
    ['a second NUL (C0)', '\0'],
    ['DEL', '\u007f'],
    ['the C1 range', '\u009f'],
    ['an ASCII space', ' '],
    ['a backslash', '\\'],
    ['NBSP', '\u00a0'],
    ['U+2028', '\u2028'],
    ['an ideographic space', '\u3000'],
    ['a pipe', '|'],
    ['a double quote', '"'],
    ['a backtick', '`'],
    ['an angle bracket', '<'],
  ])('drops a suffix whose credential hides behind %s', (_label, folded) => {
    // `new URL()` succeeds on every one of these with the joining character
    // folded into the pathname, so username/password/search/hash all read
    // empty while the credential text after it is still in the string. The
    // "already clean" shortcut inspects parsed fields but returns the
    // UNPARSED input, so it must not fire on any of them. Narrowing the
    // guard back to `\p{Cc}` alone must red every non-control row.
    //
    // 日本語
    // どの入力でも `new URL()` は成功し、区切り文字はパスに取り込まれる。
    // username、password、search、hash はすべて空になるが、
    // 区切り文字の後にある認証情報は元の文字列に残る。
    // 「除去不要」の早期リターンは解析済みのフィールドを確認しながらも、
    // 解析していない元の入力を返すので、これらの入力には適用してはいけない。
    // チェックを `\p{Cc}` だけに戻すと、制御文字以外のケースはすべて失敗するはず。
    const hidden = `openai:gpt-x\0https://gw.example/v1${folded}https://user:sk-secret@other.example/v1`;
    expect(publicAuxModelSelectorValue(hidden)).toBe('openai:gpt-x');
  });

  // 【補足】上のテストの補完。入力文字の列挙ではなく「出力しようとする文字列を検証する」方式が
  // 機能していることを、列挙リストに無い区切り文字で確かめる。
  it.each([
    ['a plain slash', '/'],
    ['an opening brace', '{'],
    ['a semicolon', ';'],
    ['a percent-encoded space', '%20'],
    ['a zero-width space (U+200B)', '\u200b'],
  ])(
    'drops a suffix whose second authority hides behind %s the fold guard does not list',
    (_label, join) => {
      // An input-character enumeration cannot converge: each of these joins
      // also leaves `username`/`password`/`search`/`hash` empty, and a plain
      // `/` involves no folding at all, so the "already clean" shortcut used
      // to return the UNPARSED suffix with the credential still in it. The
      // gate validates the text it is about to emit instead — a pathname that
      // embeds a second authority is not publishable — so removing that output
      // check must red every row here.
      //
      // 日本語
      // 入力の区切り文字を列挙する方法では対処しきれない。
      // どの区切り文字でも `username`、`password`、`search`、`hash` は空になり、
      // 単なる `/` では変換も要らない。そのため「除去不要」の早期リターンが
      // 認証情報を含む未解析の接尾部を返していた。
      // 代わりに、出力する文字列そのものを検証する。2 つ目のオーソリティが
      // パスに含まれていれば公開できない。そのため、出力前のチェックを外すと
      // ここにあるケースがすべて失敗するはず。
      const hidden = `openai:gpt-x\0https://gw.example/v1${join}https://user:sk-secret@other.example/v1`;
      expect(publicAuxModelSelectorValue(hidden)).toBe('openai:gpt-x');
      expect(publicAuxModelSelectorValue(hidden)).not.toContain('sk-secret');
    },
  );

  it('renders a non-string value instead of throwing', () => {
    // `loadSettings` applies no type validation, so a workspace-scope
    // `settings.json` can hand a wire site `fastModel: 42`. The scrub's first
    // statement is `value.indexOf('\0')`; throwing there takes out the whole
    // enclosing status cell, not just this field.
    //
    // 日本語
    // `loadSettings` は型を検証しないので、ワークスペースの
    // `settings.json` にある `fastModel: 42` が通信処理まで届き得る。
    // 除去処理の最初の文は `value.indexOf('\0')` なので、ここで例外を投げると
    // このフィールドだけでなく、外側のステータス表示全体が失敗する。
    expect(publicAuxModelSelectorValue(42)).toBe('42');
    expect(publicAuxModelSelectorValue(true)).toBe('true');
    expect(publicAuxModelSelectorValue({ a: 1 })).toBe('[object Object]');
    expect(publicAuxModelSelectorValue(undefined)).toBe('');
  });

  it('scrubs the suffix even when the selector itself is empty', () => {
    // Malformed value (no selector): readers drop it, but the credential must
    // still not pass through.
    //
    // 日本語
    // セレクターがなく形式が不正なら読み取り側は値を捨てるが、
    // その場合も認証情報を通してはいけない。
    expect(
      publicAuxModelSelectorValue('\0https://user:sk-secret@host/v1'),
    ).toBe('\0https://host/v1');
  });
});

// 【補足】formatAuxModelSelectorForDisplay(): 画面表示用の整形。`selector (baseUrl)` 形式で見せ、
// 生の NUL 文字は端末表示を乱すので出さない（解析できない値は NUL を「バックスラッシュ + 0」の 2 文字に置き換える）。
// 公開用と同じく認証情報は必ず除去する。
describe('formatAuxModelSelectorForDisplay', () => {
  it('shows a plain selector as-is', () => {
    expect(formatAuxModelSelectorForDisplay('openai:gpt-x')).toBe(
      'openai:gpt-x',
    );
  });

  it('renders a clean suffix as selector (baseUrl)', () => {
    expect(
      formatAuxModelSelectorForDisplay('openai:gpt-x\0https://a.example/v1'),
    ).toBe('openai:gpt-x (https://a.example/v1)');
  });

  it('strips userinfo credentials in the rendered baseUrl', () => {
    expect(
      formatAuxModelSelectorForDisplay(
        'openai:gpt-x\0https://user:sk-secret@a.example/v1',
      ),
    ).toBe('openai:gpt-x (https://a.example/v1)');
  });

  it('omits an unpublishable suffix from the display', () => {
    expect(formatAuxModelSelectorForDisplay('openai:gpt-x\0not-a-url')).toBe(
      'openai:gpt-x',
    );
  });

  // 【補足】NUL が 2 つある細工された値では、接尾部を表示せずセレクターだけにする。
  it('emits neither a raw NUL nor the credential for a two-NUL suffix', () => {
    const twoNul =
      'openai:gpt-x\0https://gw.example/v1\0https://user:sk-secret@other.example/v1';
    const rendered = formatAuxModelSelectorForDisplay(twoNul);
    expect(rendered).toBe('openai:gpt-x');
    expect(rendered).not.toContain('sk-secret');
    expect(rendered).not.toContain('\0');
  });

  it('renders a non-string setting instead of throwing', () => {
    // Settings are not type-validated on load, and `getExtendedSystemInfo`
    // has no enclosing try: a non-string `fastModel` must render, not reject.
    //
    // 日本語
    // 読み込み時に設定の型は検証されず、`getExtendedSystemInfo` には呼び出しを囲む try がない。
    // 文字列以外の `fastModel` も例外を投げずに表示する必要がある。
    expect(formatAuxModelSelectorForDisplay(42)).toBe('42');
    expect(formatAuxModelSelectorForDisplay(true)).toBe('true');
    expect(formatAuxModelSelectorForDisplay({ a: 1 })).toBe('[object Object]');
    expect(formatAuxModelSelectorForDisplay(undefined)).toBe('');
  });

  // 【補足】セレクター部分が空（先頭が NUL）の不正な値は、NUL を `\0` の 2 文字に置き換えて表示する（従来の表示形式を維持）。
  it('keeps the NUL-escaped rendering for unparseable values', () => {
    expect(formatAuxModelSelectorForDisplay('\0https://a.example/v1')).toBe(
      '\\0https://a.example/v1',
    );
  });

  it('scrubs the credential on the empty-selector branch too', () => {
    // Fail closed: `publicAuxModelSelectorValue` scrubs this same input on the
    // wire, so the display path must not be the one surface that echoes it.
    //
    // 日本語
    // `publicAuxModelSelectorValue` は通信時に同じ入力から認証情報を除く。
    // 表示時にも認証情報をそのまま出さない。
    const malformed = '\0https://user:sk-secret@host/v1';
    expect(formatAuxModelSelectorForDisplay(malformed)).toBe(
      '\\0https://host/v1',
    );
    expect(formatAuxModelSelectorForDisplay(malformed)).not.toContain(
      'sk-secret',
    );
    expect(formatAuxModelSelectorForDisplay(malformed)).not.toContain('\0');
  });

  it('drops an unpublishable suffix on the empty-selector branch', () => {
    expect(formatAuxModelSelectorForDisplay('\0not-a-url')).toBe('');
    expect(formatAuxModelSelectorForDisplay('\0ftp://user:sk@host/')).toBe('');
  });
});

describe('formatSettingRowValue', () => {
  // Both `/settings` renderers route their inline rows through this one copy,
  // so neither dialog can re-render a credential-bearing suffix raw.
  //
  // 日本語
  // `/settings` の 2 つの表示処理は、ともにインライン行を同じヘルパーに渡す。
  // どちらのダイアログでも、認証情報を含む接尾部を加工せずに再表示できない。
  // 【補足】formatSettingRowValue(key, value) は /settings 画面の 1 行分の値表示を作る。
  // 補助モデルキーかつ文字列なら上の表示整形を通し、それ以外は従来どおり String(value) で表示する。
  const credentialSelector = 'o:f\0https://user:sk-secret@h.example/v1';

  it('redacts userinfo from every aux-model selector row', () => {
    for (const key of AUX_MODEL_SELECTOR_SETTING_KEYS) {
      expect(formatSettingRowValue(key, credentialSelector)).toBe(
        'o:f (https://h.example/v1)',
      );
    }
  });

  it('drops an unpublishable suffix instead of echoing it', () => {
    expect(formatSettingRowValue('fastModel', 'o:f\0not-a-url')).toBe('o:f');
  });

  it('keeps non-aux keys and non-string values on the legacy String() path', () => {
    expect(formatSettingRowValue('general.preferredEditor', 'nvim')).toBe(
      'nvim',
    );
    // An aux key with a non-string value is not a selector, so the suffix
    // branch must not fire; a plain number still renders as before.
    //
    // 日本語
    // 補助モデルの設定値が文字列でなければセレクターではないので、
    // 接尾部の処理には入らない。数値は従来どおり表示する。
    expect(formatSettingRowValue('fastModel', 42)).toBe('42');
  });
});
