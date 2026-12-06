/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./osc8.ts（OSC 8 ハイパーリンク関連ユーティリティ）の単体テスト。
// OSC 8 は `ESC ] 8 ;; URL BEL ラベル ESC ] 8 ;; BEL` という端末エスケープシーケンスで、
// 対応端末ではラベル文字列をクリック可能なリンクとして表示できる。
// ただし LLM の出力（信頼できない文字列）をそのまま埋め込むため、次の安全性を重点的に検証する:
//   1. 制御文字の除去（sanitizeForOsc）— シーケンスの「封筒（envelope）」を壊されないように
//   2. 危険なスキーム（javascript: / file: 等）の拒否（isSafeOscScheme）
//   3. 見た目と実際の行き先が違うリンクの検出（labelMayDeceive）
//   4. 端末が OSC 8 に対応しているかの判定（supportsHyperlinks）— 非対応端末にはゴミ文字が出るため
// 本体の利用元: ui/utils/InlineMarkdownRenderer.tsx、ui/utils/TableRenderer.tsx、ui/utils/windowTitle.ts 等。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BARE_URL_PATTERN,
  HYPERLINK_ENV_KEYS,
  isSafeOscScheme,
  labelMayDeceive,
  osc8Close,
  osc8Hyperlink,
  osc8Open,
  sanitizeForOsc,
  supportsHyperlinks,
  trimTrailingUrlPunctuation,
} from './osc8.js';

// 【補足】ESC=0x1B（エスケープ開始）、BEL=0x07（OSC シーケンスの終端としてここでは使われる）。
const ESC = '\x1b';
const BEL = '\x07';

// 【補足】supportsHyperlinks() が参照する環境変数（HYPERLINK_ENV_KEYS）をすべて消し、
// テストを実行している開発者の端末環境（iTerm、VS Code など）の影響を受けないようにする。
function clearHyperlinkEnv() {
  for (const key of HYPERLINK_ENV_KEYS) {
    delete process.env[key];
  }
}

describe('osc8 helpers', () => {
  // 【補足】process.env / process.stdout.isTTY / process.platform はグローバル状態なので、
  // 開始時の値を保存しておき、各テストの前後で必ず元に戻す。
  // Object.defineProperty を使うのは、platform や isTTY が普通の代入では書き換えられない（読み取り専用）ため。
  const savedEnv = { ...process.env };
  const savedIsTTY = process.stdout.isTTY;
  const savedPlatform = process.platform;

  beforeEach(() => {
    // Start every test from a known baseline. supportsHyperlinks() has no
    // memoization so a fresh env is enough.
    // 日本語
    // 毎テストを既知の初期状態から始める。supportsHyperlinks() は結果をキャッシュ（memoization）しないので、
    // 環境変数を新しくするだけで十分。
    process.env = { ...savedEnv };
    clearHyperlinkEnv();
    // Reset platform too so a prior test that flipped to win32 can't leak.
    // 前のテストが win32 に切り替えた影響が漏れないよう、platform もリセットする。
    Object.defineProperty(process, 'platform', {
      configurable: true,
      value: savedPlatform,
    });
    // Symmetric isTTY reset — the early describes (sanitizer, scheme, trim)
    // don't call setTTY() themselves, so without this they would inherit
    // whatever the previous test left behind.
    // 日本語
    // isTTY も同様にリセットする。前半の describe（sanitizer, scheme, trim）は自分で setTTY() を
    // 呼ばないため、これがないと直前のテストが残した値を引き継いでしまう。
    Object.defineProperty(process.stdout, 'isTTY', {
      configurable: true,
      value: savedIsTTY,
    });
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    Object.defineProperty(process.stdout, 'isTTY', {
      configurable: true,
      value: savedIsTTY,
    });
    Object.defineProperty(process, 'platform', {
      configurable: true,
      value: savedPlatform,
    });
  });

  // 【補足】sanitizeForOsc: OSC シーケンスに埋め込む文字列から、シーケンスを途中で終わらせたり
  // 表示を偽装したりできる文字を取り除く。ここが漏れると、悪意ある URL が端末に任意の
  // エスケープシーケンスを注入できてしまう（セキュリティ上重要）。
  describe('sanitizeForOsc', () => {
    it('strips C0 control bytes and DEL', () => {
      expect(sanitizeForOsc('a\x00b\x07c\x1bd\x7fe')).toBe('abcde');
    });

    it('strips C1 control bytes (\\x80-\\x9f)', () => {
      // \x9c is 8-bit ST and \x9d is 8-bit OSC — terminals that honor C1
      // controls treat these as sequence boundaries, so they must not
      // survive inside an OSC 8 target.
      // 日本語
      // \x9c は 8 ビット版の ST（文字列終端）、\x9d は 8 ビット版の OSC。C1 制御文字を解釈する端末は
      // これらをシーケンスの境界として扱うため、OSC 8 のリンク先の中に残してはならない。
      expect(sanitizeForOsc('a\x80b\x9cc\x9dd\x9fe')).toBe('abcde');
    });

    it('strips Unicode bidi controls (label spoofing)', () => {
      // U+202E (RLO) in a link label would visually reverse the trailing
      // bytes, letting `safe.com` render as a different host even though
      // the OSC target is sanitized.
      // 日本語
      // リンクのラベルに U+202E（RLO: 右から左への上書き）があると、それ以降の文字が見た目上反転する。
      // OSC のリンク先を無害化していても、`safe.com` が別のホスト名のように表示されてしまう。
      expect(sanitizeForOsc('safe.com\u202emoc.live')).toBe('safe.commoc.live');
      // Every bidi control covered by the regex.
      // 正規表現が対象とする双方向（bidi）制御文字をすべて確認する。
      expect(
        sanitizeForOsc(
          'a\u200eb\u200fc\u202ad\u202be\u202cf\u202dg\u202eh\u2066i\u2067j\u2068k\u2069l',
        ),
      ).toBe('abcdefghijkl');
    });

    it('strips line / paragraph separators (envelope fracture)', () => {
      // U+2028 / U+2029 are treated as line breaks inside an OSC payload
      // by some terminals, fracturing the envelope.
      // 日本語
      // U+2028 / U+2029（行区切り／段落区切り）は、一部の端末で OSC ペイロード内の改行として扱われ、
      // 封筒（envelope）が分断されてしまう。
      expect(sanitizeForOsc('a\u2028b\u2029c')).toBe('abc');
    });

    // 【補足】除去しすぎていないこと（日本語・中国語などの通常の文字は残る）も確認する。
    it('keeps printable ASCII and unicode intact', () => {
      expect(sanitizeForOsc('https://example.com/路径?q=v')).toBe(
        'https://example.com/路径?q=v',
      );
    });
  });

  // 【補足】osc8Hyperlink(url, label?): リンク全体のシーケンスを組み立てる。
  describe('osc8Hyperlink', () => {
    it('emits the canonical OSC 8 envelope with BEL terminators', () => {
      expect(osc8Hyperlink('https://example.com', 'click me')).toBe(
        `${ESC}]8;;https://example.com${BEL}click me${ESC}]8;;${BEL}`,
      );
    });

    it('defaults the label to the url', () => {
      expect(osc8Hyperlink('https://example.com')).toBe(
        `${ESC}]8;;https://example.com${BEL}https://example.com${ESC}]8;;${BEL}`,
      );
    });

    it('strips embedded escapes so they cannot break out of the envelope', () => {
      const malicious = `https://example.com${BEL}${ESC}]8;;evil${BEL}`;
      const out = osc8Hyperlink(malicious, `lbl${ESC}[31m`);
      // Exactly two ESC and two BEL bytes — the envelope's own terminators.
      // ESC と BEL がちょうど 2 個ずつ（封筒自身の終端分）だけであることを確認する。
      // 【補足】URL やラベルに埋め込まれた ESC / BEL が除去され、`]8;;evil` などは単なる文字として残る。
      // eslint-disable-next-line no-control-regex
      expect((out.match(/\x1b/g) ?? []).length).toBe(2);
      // eslint-disable-next-line no-control-regex
      expect((out.match(/\x07/g) ?? []).length).toBe(2);
      expect(out).toContain('https://example.com]8;;evil');
      expect(out).toContain('lbl[31m');
    });

    it('produces an envelope that composes from osc8Open + osc8Close', () => {
      expect(osc8Open('https://x.test') + 'label' + osc8Close()).toBe(
        osc8Hyperlink('https://x.test', 'label'),
      );
    });
  });

  // 【補足】isSafeOscScheme: リンクとして許可するスキームのホワイトリスト判定。
  // javascript: / data: / file: などはクリックでスクリプト実行やローカルファイル参照につながるため拒否する。
  // it.each は配列の各要素でテストを繰り返す vitest の機能（JUnit の @ParameterizedTest に相当）。%s に値が入る。
  describe('isSafeOscScheme', () => {
    it.each([
      'http://example.com',
      'https://example.com/path',
      'HTTPS://example.com', // case-insensitive scheme （スキームは大文字小文字を区別しない）
      'mailto:user@example.com',
      'ftp://example.com/file',
      'ftps://example.com',
      'sftp://host/path',
      'ssh://host',
    ])('allows %s', (url) => {
      expect(isSafeOscScheme(url)).toBe(true);
    });

    it.each([
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html;base64,PHNjcmlwdD4=',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'chrome://settings',
      'about:blank',
      // Relative / fragment / empty — no scheme at all.
      // 相対パス・フラグメント・空文字 — スキームがまったく無いもの。
      '',
      '#anchor',
      '/relative/path',
      './doc.html',
      'just text',
    ])('rejects %s', (url) => {
      expect(isSafeOscScheme(url)).toBe(false);
    });
  });

  // 【補足】labelMayDeceive(label, url): 表示ラベルが実際のリンク先と別の場所を指しているように
  // 見えるか（フィッシング的な偽装か）を判定する。true の場合、呼び出し側はラベルの後ろに
  // `(url)` を付けて本当のリンク先を見せる。
  describe('labelMayDeceive', () => {
    it('flags labels containing a different URL than the target', () => {
      // The classic spoof: label looks like one host, target is another.
      // 典型的な偽装: ラベルはあるホストに見えるが、リンク先は別のホスト。
      expect(
        labelMayDeceive('https://google.com', 'https://attacker.com'),
      ).toBe(true);
      expect(
        labelMayDeceive('Visit https://safe.com now', 'https://evil.com/x'),
      ).toBe(true);
      // Scheme-only label still trips the heuristic — defensively
      // permissive: a bare `mailto:` label that doesn't equal the URL is
      // suspicious enough to keep the `(url)` suffix visible.
      // 日本語
      // スキームだけのラベルでもこのヒューリスティックに引っかかる — 安全側に倒した判定。
      // URL と一致しない素の `mailto:` ラベルは十分怪しいので、`(url)` の付記を表示したままにする。
      expect(labelMayDeceive('mailto:friend', 'mailto:other')).toBe(true);
    });

    it('does NOT flag when the label equals the target', () => {
      const url = 'https://example.com/x';
      expect(labelMayDeceive(url, url)).toBe(false);
    });

    it('flags bare-host labels whose host differs from the target', () => {
      // The single most common click-deception shape in markdown — and one
      // a careful attacker would prefer over a full `https://…` label,
      // since it looks more natural. Must NOT escape the heuristic.
      // 日本語
      // Markdown で最もよくあるクリック偽装の形。完全な `https://…` のラベルより自然に見えるため、
      // 慎重な攻撃者はむしろこちらを選ぶ。ヒューリスティックから漏れてはならない。
      expect(labelMayDeceive('google.com', 'https://attacker.com')).toBe(true);
      expect(
        labelMayDeceive('paypal.com', 'https://phish.example.org/login'),
      ).toBe(true);
      // Punycode IDN attack — label `google.com`, target is the lookalike
      // punycode host. Label host does not equal target host → flag.
      // 日本語
      // Punycode による国際化ドメイン名（IDN）攻撃 — ラベルは `google.com`、リンク先はそっくりな
      // punycode ホスト。ラベルのホストとリンク先のホストが一致しないので検出される。
      expect(labelMayDeceive('google.com', 'https://xn--googl-fsa.com')).toBe(
        true,
      );
    });

    it('does NOT flag bare-host labels that match the target', () => {
      // Honest rendering: label is the same host the URL points to.
      // 正直な表示: ラベルは URL が指すのと同じホスト。
      expect(labelMayDeceive('google.com', 'https://google.com/page')).toBe(
        false,
      );
      expect(
        labelMayDeceive('docs.example.com', 'https://docs.example.com/x'),
      ).toBe(false);
    });

    it('flags IPv4 literal labels whose host differs from the target', () => {
      // `[1.1.1.1](https://attacker.com)` — common shape (Cloudflare DNS,
      // Google DNS) the model might emit. Same click-deception class as a
      // bare hostname but the alphabetic-TLD regex skips it, so a separate
      // dotted-quad rule has to catch it.
      // 日本語
      // `[1.1.1.1](https://attacker.com)` — モデルが出力しうるよくある形（Cloudflare DNS、Google DNS）。
      // 素のホスト名と同じ種類のクリック偽装だが、英字の TLD を前提とする正規表現では拾えないため、
      // ドット区切り 4 つ組（dotted-quad）用の別ルールで検出する必要がある。
      expect(labelMayDeceive('1.1.1.1', 'https://attacker.com')).toBe(true);
      expect(labelMayDeceive('192.168.1.1', 'https://evil.com')).toBe(true);
      expect(labelMayDeceive('Click 8.8.8.8 here', 'https://evil.com')).toBe(
        true,
      );
    });

    it('does NOT flag IPv4 literal labels that match the target', () => {
      expect(labelMayDeceive('1.1.1.1', 'https://1.1.1.1/dns')).toBe(false);
    });

    it('does NOT flag email-style labels matching the mailto target', () => {
      // `new URL('mailto:x@y').hostname` is empty; the implementation has to
      // pull the host from after the `@` or every mailto link with a
      // bare-email label would be falsely flagged.
      // 日本語
      // `new URL('mailto:x@y').hostname` は空文字になる。実装側で `@` の後ろからホストを取り出さないと、
      // メールアドレスをラベルにした mailto リンクがすべて誤検出されてしまう。
      expect(
        labelMayDeceive('support@example.com', 'mailto:support@example.com'),
      ).toBe(false);
      // …but a mismatched mailto domain IS deceptive.
      // …ただし mailto のドメインが一致しない場合は偽装とみなす。
      expect(
        labelMayDeceive('support@example.com', 'mailto:abuse@evil.com'),
      ).toBe(true);
    });

    it('flags same-host different-path labels', () => {
      // `[https://google.com/safe](https://google.com/evil)` — same host but
      // the label hides which path. The `://` pattern fires here and the
      // user sees the real path in the `(url)` suffix.
      // 日本語
      // `[https://google.com/safe](https://google.com/evil)` — ホストは同じだがラベルがパスを隠している。
      // ここでは `://` を含むパターンが発火し、利用者は `(url)` の付記で本当のパスを確認できる。
      expect(
        labelMayDeceive('https://google.com/safe', 'https://google.com/evil'),
      ).toBe(true);
    });

    it('does NOT flag plain-text or numeric labels', () => {
      expect(labelMayDeceive('click here', 'https://example.com')).toBe(false);
      expect(labelMayDeceive('docs', 'https://example.com')).toBe(false);
      expect(labelMayDeceive('', 'https://example.com')).toBe(false);
      // Version strings like `v1.2.3` are not host-like (last segment is
      // digits, not alphabetic) so they don't trip the heuristic.
      // 日本語
      // `v1.2.3` のようなバージョン文字列は、最後の区切りが英字でなく数字なのでホスト名には見えず、
      // ヒューリスティックに引っかからない。
      expect(labelMayDeceive('v1.2.3', 'https://example.com')).toBe(false);
    });
  });

  // 【補足】trimTrailingUrlPunctuation: 文章中の裸の URL（例: "見て https://x.com." ）から、
  // URL の一部ではない末尾の句読点を取り除く。ただし Wikipedia のような括弧付き URL の
  // 対応の取れた閉じ括弧は URL の一部として残す。
  describe('trimTrailingUrlPunctuation', () => {
    it.each([
      ['https://example.com.', 'https://example.com'],
      ['https://example.com,', 'https://example.com'],
      ['https://example.com!', 'https://example.com'],
      ['https://example.com?q=1)', 'https://example.com?q=1'],
      ['https://example.com:::', 'https://example.com'],
      ['https://example.com).', 'https://example.com'],
    ])('trims sentence punctuation: %s -> %s', (input, expected) => {
      expect(trimTrailingUrlPunctuation(input)).toBe(expected);
    });

    it('preserves a trailing close-paren when balanced inside the URL', () => {
      const url = 'https://en.wikipedia.org/wiki/Foo_(bar)';
      expect(trimTrailingUrlPunctuation(url)).toBe(url);
    });

    it('trims a trailing `>` (CommonMark autolink delimiter)', () => {
      expect(trimTrailingUrlPunctuation('https://example.com>')).toBe(
        'https://example.com',
      );
    });

    it('trims an unbalanced trailing close-paren', () => {
      expect(trimTrailingUrlPunctuation('https://example.com/x)')).toBe(
        'https://example.com/x',
      );
    });

    it('returns the input unchanged when there is no trailing punctuation', () => {
      expect(trimTrailingUrlPunctuation('https://example.com/x')).toBe(
        'https://example.com/x',
      );
    });
  });

  // 【補足】BARE_URL_PATTERN: テキスト中から裸の URL を見つける正規表現。
  // 日本語・中国語の URL 内の文字（漢字・々・〆 など）は URL の一部として含め、
  // 「。」「、」「：」などの全角句読点の手前で URL を終わらせることを検証する。
  // 日本語文中に URL を書いたとき、続く文章までリンクに含まれてしまうのを防ぐため。
  describe('BARE_URL_PATTERN', () => {
    it.each([
      'https://ja.wikipedia.org/wiki/人々',
      'https://ja.wikipedia.org/wiki/〆切',
      'https://example.com/二〇二六年報',
      'https://ja.example.com/〼道と〻次',
      'https://example.com/〱〢',
      'https://example.com/a︳b︴c',
      'https://zh.wikipedia.org/wiki/北京',
    ])('keeps word-forming CJK characters in %s', (url) => {
      expect(new RegExp(BARE_URL_PATTERN).exec(url)?.[0]).toBe(url);
    });

    it.each([
      'https://en.wikipedia.org/wiki/Mexico–United_States_border',
      'https://example.com/it’s',
      'https://example.com/thing…',
    ])('keeps typographic punctuation inside %s', (url) => {
      expect(new RegExp(BARE_URL_PATTERN).exec(url)?.[0]).toBe(url);
    });

    it.each([
      ['https://example.com/page。下一步', 'https://example.com/page'],
      ['https://example.com/page、続き', 'https://example.com/page'],
      ['https://example.com/page：説明', 'https://example.com/page'],
      ['https://example.com/page？質問', 'https://example.com/page'],
      ['https://example.com/page！注意', 'https://example.com/page'],
    ])('stops before CJK punctuation in %s', (input, expected) => {
      expect(new RegExp(BARE_URL_PATTERN).exec(input)?.[0]).toBe(expected);
    });

    it.each([
      ['https://example.com/x﹙備註﹚', 'https://example.com/x'],
      ['https://example.com/a︒後続', 'https://example.com/a'],
      ['https://example.com/p﹖説明', 'https://example.com/p'],
    ])('stops before CJK compat/vertical forms in %s', (input, expected) => {
      expect(new RegExp(BARE_URL_PATTERN).exec(input)?.[0]).toBe(expected);
    });
  });

  // 【補足】supportsHyperlinks(stream?): 現在の端末が OSC 8 を表示できるかを環境変数から判定する。
  // 判定の優先順位（テストから読み取れる仕様）:
  //   1. 非 TTY（パイプやファイルへの出力）なら常に false（FORCE_HYPERLINK=1 でも覆らない）
  //   2. NO_COLOR / QWEN_DISABLE_HYPERLINKS は最優先で無効化
  //   3. FORCE_HYPERLINK が設定されていればそれで確定（空文字か 0 以外の整数=有効、0 や非数値=無効。tmux 内でも有効にできる）
  //   4. CI・tmux・GNU screen は無効
  //   5. 既知の端末（iTerm, VS Code, Windows Terminal, Kitty など）をバージョン付きで判定
  //   6. 不明な端末は false（非対応端末で生のエスケープ文字が表示されるのを避けるため）
  describe('supportsHyperlinks', () => {
    // 【補足】テスト用に isTTY / platform を書き換えるヘルパー。
    function setTTY(value: boolean) {
      Object.defineProperty(process.stdout, 'isTTY', {
        configurable: true,
        value,
      });
    }
    function setPlatform(value: NodeJS.Platform) {
      Object.defineProperty(process, 'platform', {
        configurable: true,
        value,
      });
    }

    it('returns false when stdout is not a TTY', () => {
      setTTY(false);
      process.env['TERM_PROGRAM'] = 'iTerm.app';
      process.env['TERM_PROGRAM_VERSION'] = '3.5.0';
      expect(supportsHyperlinks()).toBe(false);
    });

    it('returns false when NO_COLOR is set', () => {
      setTTY(true);
      process.env['TERM_PROGRAM'] = 'iTerm.app';
      process.env['TERM_PROGRAM_VERSION'] = '3.5.0';
      process.env['NO_COLOR'] = '1';
      expect(supportsHyperlinks()).toBe(false);
    });

    it('returns false when FORCE_COLOR=0', () => {
      setTTY(true);
      process.env['TERM_PROGRAM'] = 'iTerm.app';
      process.env['TERM_PROGRAM_VERSION'] = '3.5.0';
      process.env['FORCE_COLOR'] = '0';
      expect(supportsHyperlinks()).toBe(false);
    });

    it('returns false in CI', () => {
      setTTY(true);
      process.env['CI'] = 'true';
      process.env['TERM_PROGRAM'] = 'iTerm.app';
      process.env['TERM_PROGRAM_VERSION'] = '3.5.0';
      expect(supportsHyperlinks()).toBe(false);
    });

    it('returns false inside tmux even on a capable terminal', () => {
      setTTY(true);
      process.env['TMUX'] = '/tmp/tmux-1000/default,1,0';
      process.env['TERM_PROGRAM'] = 'iTerm.app';
      process.env['TERM_PROGRAM_VERSION'] = '3.5.0';
      expect(supportsHyperlinks()).toBe(false);
    });

    it('returns false inside GNU screen', () => {
      setTTY(true);
      process.env['STY'] = '1234.host';
      process.env['WT_SESSION'] = '00000000-0000-0000-0000-000000000000';
      expect(supportsHyperlinks()).toBe(false);
    });

    it('lets a detected TERM_PROGRAM win even on win32', () => {
      setTTY(true);
      setPlatform('win32');
      process.env['TERM_PROGRAM'] = 'vscode';
      process.env['TERM_PROGRAM_VERSION'] = '1.80.0';
      expect(supportsHyperlinks()).toBe(true);
    });

    it('returns false on bare win32 (no detected terminal)', () => {
      setTTY(true);
      setPlatform('win32');
      delete process.env['TERM_PROGRAM'];
      expect(supportsHyperlinks()).toBe(false);
    });

    it('returns true for Windows Terminal even on win32', () => {
      setTTY(true);
      setPlatform('win32');
      process.env['WT_SESSION'] = '00000000-0000-0000-0000-000000000000';
      expect(supportsHyperlinks()).toBe(true);
    });

    // 【補足】TERM_PROGRAM が古いバージョンだと OSC 8 未対応なので、バージョンで判定する端末群。
    describe('version-gated TERM_PROGRAMs', () => {
      it('iTerm.app >= 3.1 is enabled, < 3.1 is not', () => {
        setTTY(true);
        process.env['TERM_PROGRAM'] = 'iTerm.app';
        process.env['TERM_PROGRAM_VERSION'] = '3.5.0';
        expect(supportsHyperlinks()).toBe(true);
        process.env['TERM_PROGRAM_VERSION'] = '3.1.0';
        expect(supportsHyperlinks()).toBe(true);
        process.env['TERM_PROGRAM_VERSION'] = '3.0.15';
        expect(supportsHyperlinks()).toBe(false);
        process.env['TERM_PROGRAM_VERSION'] = '2.9.20140903';
        expect(supportsHyperlinks()).toBe(false);
      });

      it('vscode >= 1.72 is enabled, < 1.72 is not', () => {
        setTTY(true);
        process.env['TERM_PROGRAM'] = 'vscode';
        process.env['TERM_PROGRAM_VERSION'] = '1.72.0';
        expect(supportsHyperlinks()).toBe(true);
        process.env['TERM_PROGRAM_VERSION'] = '1.71.2';
        expect(supportsHyperlinks()).toBe(false);
      });

      it('WezTerm requires the dated build >= 20200620', () => {
        setTTY(true);
        process.env['TERM_PROGRAM'] = 'WezTerm';
        process.env['TERM_PROGRAM_VERSION'] = '20200620-000000';
        expect(supportsHyperlinks()).toBe(true);
        process.env['TERM_PROGRAM_VERSION'] = '20191123-000000';
        expect(supportsHyperlinks()).toBe(false);
      });
    });

    it('VTE 0.50.0 is blocked due to known segfault; >= 0.50 otherwise enabled', () => {
      setTTY(true);
      process.env['VTE_VERSION'] = '0.50.0';
      expect(supportsHyperlinks()).toBe(false);
      process.env['VTE_VERSION'] = '0.52.0';
      expect(supportsHyperlinks()).toBe(true);
      process.env['VTE_VERSION'] = '0.48.0';
      expect(supportsHyperlinks()).toBe(false);
    });

    it('VTE 0.50.0 reported in packed form (5000) is also blocked', () => {
      // VTE historically reports VTE_VERSION as a packed integer; the
      // string-compare path would miss this case and let the segfault fire.
      // 日本語
      // VTE は歴史的に VTE_VERSION を詰めた整数（packed integer、0.50.0 → 5000）で報告する。
      // 文字列比較の経路だけではこのケースを見逃し、セグフォルト（segfault）を引き起こしてしまう。
      setTTY(true);
      process.env['VTE_VERSION'] = '5000';
      expect(supportsHyperlinks()).toBe(false);
      process.env['VTE_VERSION'] = '5002';
      expect(supportsHyperlinks()).toBe(true);
    });

    it('Kitty is enabled via KITTY_WINDOW_ID or TERM=xterm-kitty', () => {
      setTTY(true);
      process.env['KITTY_WINDOW_ID'] = '1';
      expect(supportsHyperlinks()).toBe(true);
      delete process.env['KITTY_WINDOW_ID'];
      process.env['TERM'] = 'xterm-kitty';
      expect(supportsHyperlinks()).toBe(true);
    });

    it('Ghostty is enabled via GHOSTTY_RESOURCES_DIR or TERM=xterm-ghostty', () => {
      setTTY(true);
      process.env['GHOSTTY_RESOURCES_DIR'] = '/path';
      expect(supportsHyperlinks()).toBe(true);
    });

    it('Konsole ≥ 21.04 is enabled via KONSOLE_VERSION', () => {
      setTTY(true);
      process.env['KONSOLE_VERSION'] = '230400';
      expect(supportsHyperlinks()).toBe(true);
      process.env['KONSOLE_VERSION'] = '210400';
      expect(supportsHyperlinks()).toBe(true);
    });

    it('Konsole < 21.04 falls through (no OSC 8 in 20.x)', () => {
      // KONSOLE_VERSION is set by every Konsole release, including ones
      // that pre-date OSC 8 support. Without a version gate those older
      // sessions would receive escape bytes they can't render.
      // 日本語
      // KONSOLE_VERSION は OSC 8 対応前のものを含むすべての Konsole リリースで設定される。
      // バージョンで絞らないと、古いセッションに表示できないエスケープバイトを送ってしまう。
      setTTY(true);
      process.env['KONSOLE_VERSION'] = '201200'; // Konsole 20.12 （Konsole 20.12 のバージョン）
      expect(supportsHyperlinks()).toBe(false);
      process.env['KONSOLE_VERSION'] = '210399'; // one patch below the gate （基準より 1 つ前のパッチ）
      expect(supportsHyperlinks()).toBe(false);
    });

    it('Alacritty is enabled via TERM=alacritty', () => {
      setTTY(true);
      process.env['TERM'] = 'alacritty';
      expect(supportsHyperlinks()).toBe(true);
    });

    it('Alacritty fallback: ALACRITTY_LOG/WINDOW_ID/SOCKET when terminfo missing', () => {
      setTTY(true);
      // Simulate Alacritty falling back to TERM=xterm-256color because the
      // alacritty terminfo isn't installed on this host.
      // 日本語
      // このホストに alacritty の terminfo が入っておらず、Alacritty が TERM=xterm-256color に
      // フォールバックした状況を再現する。
      process.env['TERM'] = 'xterm-256color';
      process.env['ALACRITTY_LOG'] = '/tmp/Alacritty-12345.log';
      expect(supportsHyperlinks()).toBe(true);
      delete process.env['ALACRITTY_LOG'];
      process.env['ALACRITTY_WINDOW_ID'] = '12345';
      expect(supportsHyperlinks()).toBe(true);
      delete process.env['ALACRITTY_WINDOW_ID'];
      process.env['ALACRITTY_SOCKET'] = '/tmp/alacritty.sock';
      expect(supportsHyperlinks()).toBe(true);
    });

    it('JetBrains JediTerm is enabled via TERMINAL_EMULATOR', () => {
      setTTY(true);
      process.env['TERMINAL_EMULATOR'] = 'JetBrains-JediTerm';
      expect(supportsHyperlinks()).toBe(true);
    });

    it('Warp Terminal is intentionally NOT auto-detected (no OSC 8 support yet)', () => {
      // Warp's current rendering engine doesn't honor OSC 8 — it prints the
      // envelope as visible garbage. Falls through to the final return false
      // until Warp ships support. Users on a Warp build that does support
      // OSC 8 can opt in via FORCE_HYPERLINK=1.
      // 日本語
      // Warp の現在の描画エンジンは OSC 8 に対応しておらず、シーケンスが目に見えるゴミとして表示される。
      // Warp が対応するまでは最後の return false に落ちる。OSC 8 に対応した Warp ビルドを使う利用者は
      // FORCE_HYPERLINK=1 で明示的に有効化できる。
      setTTY(true);
      process.env['TERM_PROGRAM'] = 'WarpTerminal';
      expect(supportsHyperlinks()).toBe(false);
      process.env['FORCE_HYPERLINK'] = '1';
      expect(supportsHyperlinks()).toBe(true);
    });

    it('mintty ≥ 3.3 is enabled, < 3.3 is not, missing version refuses', () => {
      // Older mintty builds (still shipping in some Git-for-Windows distros
      // and dev environments like Laragon) print raw OSC 8 escape bytes as
      // visible garbage instead of ignoring them — see issue #4420. mintty
      // has set TERM_PROGRAM_VERSION since 2.7 (2017), so a missing version
      // implies an ancient build and we refuse.
      // 日本語
      // 古い mintty（一部の Git for Windows 配布物や Laragon などの開発環境にまだ同梱されている）は
      // OSC 8 のエスケープバイトを無視せず、目に見えるゴミとして表示してしまう（issue #4420 参照）。
      // mintty は 2.7（2017 年）から TERM_PROGRAM_VERSION を設定しているため、バージョンが無ければ
      // 非常に古いビルドとみなして拒否する。
      setTTY(true);
      process.env['TERM_PROGRAM'] = 'mintty';
      process.env['TERM_PROGRAM_VERSION'] = '4.0.0';
      expect(supportsHyperlinks()).toBe(true);
      process.env['TERM_PROGRAM_VERSION'] = '3.7.1';
      expect(supportsHyperlinks()).toBe(true);
      process.env['TERM_PROGRAM_VERSION'] = '3.3.0';
      expect(supportsHyperlinks()).toBe(true);
      process.env['TERM_PROGRAM_VERSION'] = '3.2.9';
      expect(supportsHyperlinks()).toBe(false);
      process.env['TERM_PROGRAM_VERSION'] = '3.1.0';
      expect(supportsHyperlinks()).toBe(false);
      process.env['TERM_PROGRAM_VERSION'] = '2.9.8';
      expect(supportsHyperlinks()).toBe(false);
      process.env['TERM_PROGRAM_VERSION'] = '';
      expect(supportsHyperlinks()).toBe(false);
      delete process.env['TERM_PROGRAM_VERSION'];
      expect(supportsHyperlinks()).toBe(false);
      // Users on mintty 3.1–3.2 who know their build's OSC 8 implementation
      // works can opt back in via FORCE_HYPERLINK=1 — same escape hatch the
      // Warp and Hyper tests above assert. Pin the contract so a future
      // refactor that reorders early-exit checks can't silently break it.
      // 日本語
      // mintty 3.1〜3.2 で自分のビルドの OSC 8 実装が動くと分かっている利用者は、FORCE_HYPERLINK=1 で
      // 再び有効化できる — 上の Warp や Hyper のテストで確認しているのと同じ抜け道。
      // 将来のリファクタリングで早期 return の順序が入れ替わっても壊れないよう、この契約を固定しておく。
      process.env['TERM_PROGRAM_VERSION'] = '3.2.9';
      process.env['FORCE_HYPERLINK'] = '1';
      expect(supportsHyperlinks()).toBe(true);
    });

    it('Hyper is intentionally not auto-detected (requires FORCE_HYPERLINK)', () => {
      setTTY(true);
      process.env['TERM_PROGRAM'] = 'Hyper';
      expect(supportsHyperlinks()).toBe(false);
      process.env['FORCE_HYPERLINK'] = '1';
      expect(supportsHyperlinks()).toBe(true);
    });

    it('Apple Terminal is not auto-detected (no OSC 8 support)', () => {
      setTTY(true);
      process.env['TERM_PROGRAM'] = 'Apple_Terminal';
      process.env['TERM_PROGRAM_VERSION'] = '447';
      expect(supportsHyperlinks()).toBe(false);
    });

    it('honors FORCE_HYPERLINK=1 inside tmux on a TTY', () => {
      setTTY(true);
      process.env['TMUX'] = '/tmp/x,1,0';
      process.env['FORCE_HYPERLINK'] = '1';
      expect(supportsHyperlinks()).toBe(true);
    });

    it('FORCE_HYPERLINK=1 does NOT override non-TTY suppression', () => {
      // A user with `FORCE_HYPERLINK=1` in their shell profile (to enable
      // OSC 8 inside tmux interactively) must still get a clean pipe when
      // running `qwen | cat` — escape bytes never go into a file/pipe.
      // 日本語
      // tmux 内で対話的に OSC 8 を使うためにシェルの設定で `FORCE_HYPERLINK=1` を設定している利用者でも、
      // `qwen | cat` を実行したときはきれいなパイプ出力を得られなければならない —
      // エスケープバイトはファイルやパイプに決して流さない。
      setTTY(false);
      process.env['FORCE_HYPERLINK'] = '1';
      expect(supportsHyperlinks()).toBe(false);
    });

    it('FORCE_HYPERLINK=0 disables even on capable terminals', () => {
      setTTY(true);
      process.env['TERM_PROGRAM'] = 'iTerm.app';
      process.env['TERM_PROGRAM_VERSION'] = '3.5.0';
      process.env['FORCE_HYPERLINK'] = '0';
      expect(supportsHyperlinks()).toBe(false);
    });

    // 【補足】FORCE_HYPERLINK が設定されていれば、それ以降の端末判定は行わずにその値だけで決まる。
    // 有効になるのは空文字か 0 以外の整数のみで、'false' / 'off' / '1abc' のような非数値は false になる
    // （iTerm 3.5 という対応端末でも false になる点に注意）。supports-hyperlinks パッケージの仕様に合わせたもの。
    it('does not force hyperlinks for non-numeric FORCE_HYPERLINK values', () => {
      setTTY(true);
      process.env['TERM_PROGRAM'] = 'iTerm.app';
      process.env['TERM_PROGRAM_VERSION'] = '3.5.0';

      for (const value of ['false', 'off', '1abc']) {
        process.env['FORCE_HYPERLINK'] = value;
        expect(supportsHyperlinks()).toBe(false);
      }
    });

    it('forces hyperlinks for empty and non-zero numeric FORCE_HYPERLINK values', () => {
      setTTY(true);
      process.env['TERM'] = 'dumb';

      for (const value of ['', '1', '+1', '-1']) {
        process.env['FORCE_HYPERLINK'] = value;
        expect(supportsHyperlinks()).toBe(true);
      }
    });

    it('hard opt-outs (NO_COLOR/QWEN_DISABLE_HYPERLINKS) win over FORCE_HYPERLINK', () => {
      setTTY(true);
      process.env['FORCE_HYPERLINK'] = '1';
      process.env['NO_COLOR'] = '1';
      expect(supportsHyperlinks()).toBe(false);
      delete process.env['NO_COLOR'];
      process.env['QWEN_DISABLE_HYPERLINKS'] = '1';
      expect(supportsHyperlinks()).toBe(false);
    });

    it('returns false for an unknown terminal even on a TTY', () => {
      setTTY(true);
      process.env['TERM'] = 'dumb';
      expect(supportsHyperlinks()).toBe(false);
    });

    // 【補足】stdout 以外のストリーム（stderr など）を引数で渡して判定できることを確認する。
    it('accepts a stream argument so non-stdout writers can be probed', () => {
      const fakeStream = { isTTY: true } as NodeJS.WriteStream;
      process.env['WT_SESSION'] = '00000000-0000-0000-0000-000000000000';
      Object.defineProperty(process.stdout, 'isTTY', {
        configurable: true,
        value: false,
      });
      expect(supportsHyperlinks(fakeStream)).toBe(true);
      expect(supportsHyperlinks(process.stdout)).toBe(false);
    });
  });
});
