/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import stripAnsi from 'strip-ansi';
import { renderWithProviders } from '../../test-utils/render.js';
import { getPlainTextLength, RenderInline } from './InlineMarkdownRenderer.js';
import { HYPERLINK_ENV_KEYS } from './osc8.js';

// 【補足】このファイルの役割: InlineMarkdownRenderer.tsx の <RenderInline />（1 行内の Markdown 記法
// ＝太字・コード・リンク・インライン数式 $...$ などを Ink のテキストに変換するコンポーネント）と
// getPlainTextLength()（装飾記号を除いた表示上の文字数を計算する関数。折り返しや表の列幅計算に使う）の単体テスト。
// 大きく 2 つの観点を検証する:
//   1. インライン数式: 明示的に有効化したときだけ $...$ を数式として描画し、シェル変数 $HOME や
//      金額 $5 を誤って数式扱いしないこと、エスケープ \$ やコードスパン内は文字どおり残すこと
//   2. OSC 8 ハイパーリンク: 対応端末ではリンクを ESC ] 8 ; ; URL BEL ... ESC ] 8 ; ; BEL で囲んで
//      クリック可能にし、非対応端末では従来どおり「ラベル (URL)」と表示すること。加えて
//      危険なスキームや双方向制御文字（bidi）による偽装を防ぐセキュリティ上の検証
// OSC 8 対応可否は環境変数（TERM_PROGRAM など）と stdout.isTTY で判定されるため、テストで書き換えて制御する。

describe('<RenderInline />', () => {
  const savedEnv = { ...process.env };
  const savedIsTTY = process.stdout.isTTY;
  const savedPlatform = process.platform;

  beforeEach(() => {
    process.env = { ...savedEnv };
    // Force unsupported by default so the pre-existing assertions in this
    // file (math, dollar variables, plain-text fast path) don't accidentally
    // pick up OSC 8 bytes from a developer's iTerm2 session.
    //
    // 日本語
    // 既定ではハイパーリンク非対応に強制する。そうしないと、このファイル内の既存の検証
    // （数式、ドル記号の変数、プレーンテキストの高速経路）が、開発者の iTerm2 セッションから
    // 意図せず OSC 8 のバイト列を拾ってしまう。
    for (const key of HYPERLINK_ENV_KEYS) {
      delete process.env[key];
    }
    Object.defineProperty(process.stdout, 'isTTY', {
      configurable: true,
      value: false,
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

  // 【補足】以下はインライン数式の検証。LLM の出力にはシェルコマンドや金額の「$」が頻出するため、
  // 既定では数式解釈をせず、enableInlineMath を指定したときだけ $\alpha$ → α のように描画する。
  // CJK 句読点（、。）に隣接した数式や 1 文字の数式 $x$ も認識できることを確認する。
  it('leaves shell-style dollar variables untouched by default', () => {
    const { lastFrame } = renderWithProviders(
      <RenderInline text="echo $HOME && echo $PATH" />,
    );

    expect(lastFrame()).toContain('echo $HOME && echo $PATH');
  });

  it('renders inline math only when explicitly enabled', () => {
    const { lastFrame } = renderWithProviders(
      <RenderInline text="value $\\alpha$" enableInlineMath />,
    );

    expect(lastFrame()).toContain('α');
    expect(lastFrame()).not.toContain('$\\alpha$');
  });

  it('renders single-character and CJK-adjacent inline math', () => {
    const { lastFrame } = renderWithProviders(
      <RenderInline text="Values $x$、$α$。" enableInlineMath />,
    );

    const output = (lastFrame() ?? '').replace(/\n/g, '');
    expect(output).toContain('Valuesx、α。');
    expect(output).not.toContain('$x$');
  });

  it('renders escaped dollars as prose while keeping inline code verbatim', () => {
    const { lastFrame } = renderWithProviders(
      <RenderInline
        text={'Literal \\$xy$ and code `$xy$ and \\$xy$`'}
        enableInlineMath
      />,
    );

    expect((lastFrame() ?? '').replace(/\n/g, '')).toContain(
      'Literal $xy$ and code$xy$ and \\$xy$',
    );
  });

  // 【補足】String.raw はバックスラッシュをエスケープとして解釈しないテンプレートリテラル
  // （\$ がそのまま 2 文字として渡る）。複数のパターンを 1 つの入力にまとめ、
  // 「数式」「金額」「エスケープされた $」が混在しても正しく分けられることを確認する。
  it('renders escaped dollars inside and next to inline math', () => {
    const text = String.raw`$x^2$ is valid math
it costs $5 and $10
$5-$10
literal \$x$
formula $x + \$5$
literal then math: \$$x^2$
math then literal: $x^2\$$`;
    const { lastFrame } = renderWithProviders(
      <RenderInline text={text} enableInlineMath />,
    );

    const output = (lastFrame() ?? '').replace(/\n/g, '');
    expect(output).toContain('x² is valid math');
    expect(output).toContain('it costs $5 and $10');
    expect(output).toContain('$5-$10');
    expect(output).toContain('literal $x$');
    expect(output).toContain('x + $5');
    expect(output).toContain('literal then math:');
    expect(output).toContain('$x²');
    expect(output).toContain('math then literal:');
    expect(output).toContain('x²$');
    expect(output).not.toContain('\\$');
  });

  // 【補足】コードスパン（`...` や ``...``）の中身は Markdown 的に「文字どおり」なので、
  // その中の $xy$ を数式にしてはいけない。バッククォートの連続数が異なる入れ子も正しく扱うことを確認する。
  it('keeps math literal inside multi-backtick code spans', () => {
    const { lastFrame } = renderWithProviders(
      <RenderInline text={'Use ``a `$xy$` b`` then $y$'} enableInlineMath />,
    );

    expect(lastFrame()).toContain('$xy$');
    expect(lastFrame()).not.toContain('$y$');
  });

  it('keeps longer backtick runs inside single-backtick code spans', () => {
    const { lastFrame } = renderWithProviders(
      <RenderInline text={'Use `a `` $xy$ `` b` then $y$'} enableInlineMath />,
    );

    expect(lastFrame()).toContain('$xy$');
    expect(lastFrame()).not.toContain('$y$');
  });

  // 【補足】getPlainTextLength(テキスト, 数式有効) が、実際に描画される見た目の文字数
  // （区切りの $ やバッククォート、エスケープ用 \ を除いた長さ）と一致することを確認する。
  // ここがずれると表のセル幅や折り返し位置の計算が崩れる。
  it('measures recognized single-character math without delimiters', () => {
    expect(getPlainTextLength('value $x$', true)).toBe('value x'.length);
    expect(getPlainTextLength('code `$xy$`', true)).toBe('code $xy$'.length);
    expect(getPlainTextLength('code ``a `$xy$` b``', true)).toBe(
      'code a `$xy$` b'.length,
    );
    expect(getPlainTextLength(String.raw`literal \$x$`, true)).toBe(
      'literal $x$'.length,
    );
    expect(getPlainTextLength(String.raw`formula $x + \$5$`, true)).toBe(
      'formula x + $5'.length,
    );
    expect(getPlainTextLength(String.raw`even \\$x$`, true)).toBe(
      'even \\x'.length,
    );
  });

  it('does not parse ordinary dollar amounts as inline math', () => {
    const { lastFrame } = renderWithProviders(
      <RenderInline text="cost is $5 and $10 later" enableInlineMath />,
    );

    expect(lastFrame()).toContain('cost is $5 and $10 later');
  });

  // 【補足】OSC 8 ハイパーリンク関連のテスト群。OSC 8 は端末に「この範囲のテキストはこの URL への
  // リンク」と伝えるエスケープシーケンスで、開始 '\x1b]8;;URL\x07' と終了 '\x1b]8;;\x07' の
  // 対（envelope、封筒）でラベルを囲む。対応端末では URL を表示せずラベルだけをクリック可能にできる。
  describe('markdown link OSC 8 wrapping', () => {
    // 【補足】stdout を TTY にし、iTerm2 3.5 を名乗る環境変数を設定して OSC 8 対応と判定させるヘルパー。
    function enableHyperlinks() {
      Object.defineProperty(process.stdout, 'isTTY', {
        configurable: true,
        value: true,
      });
      process.env['TERM_PROGRAM'] = 'iTerm.app';
      process.env['TERM_PROGRAM_VERSION'] = '3.5.0';
    }

    it('wraps a safe http(s) link and shows only the label (no `(url)` suffix)', () => {
      enableHyperlinks();
      const url = 'https://very.long.example.com/path/to/thing?with=params';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`click [here](${url}) please`} />,
      );

      const out = lastFrame() ?? '';
      // Envelope is present, pointing at the URL.
      // URL を指す封筒（開始・終了シーケンスの対）が存在する。
      expect(out).toContain(`\x1b]8;;${url}\x07`);
      expect(out).toContain('\x1b]8;;\x07');
      // Visible label is rendered…
      // 見えるラベルは描画される…
      expect(out).toContain('here');
      // …and the long URL is NOT repeated as plain text — capable terminals
      // expose the target via hover / copy-link instead.
      // …そして長い URL はプレーンテキストとして繰り返し表示されない。対応端末では
      // マウスホバーや「リンクをコピー」でリンク先を確認できるため。
      expect(out).not.toContain(`(${url})`);
    });

    it('falls back to showing the URL as label when [](url) has empty label', () => {
      enableHyperlinks();
      const url = 'https://example.com/x';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`go [](${url}) home`} />,
      );
      const out = lastFrame() ?? '';
      expect(out).toContain(`\x1b]8;;${url}\x07`);
      // Empty label would render an invisible link, so show the URL itself.
      // ラベルが空だと見えないリンクになってしまうので、URL 自体をラベルとして表示する。
      expect(out).toContain(url);
    });

    // 【補足】javascript: / data: / file: / vbscript: など、クリックするとスクリプト実行やローカルファイル参照に
    // つながる危険なスキームはクリック可能にしない（セキュリティ対策）。第 2 引数のメッセージは失敗時の説明。
    it('does not wrap dangerous schemes (javascript:, data:, file:, …)', () => {
      enableHyperlinks();
      for (const url of [
        'javascript:alert',
        'data:text/html',
        'file:///etc/passwd',
        'vbscript:msgbox',
      ]) {
        const { lastFrame } = renderWithProviders(
          <RenderInline text={`click [bad](${url}) end`} />,
        );
        const out = lastFrame() ?? '';
        expect(out, `scheme should not wrap: ${url}`).not.toContain('\x1b]8;;');
        // The URL stays visible so the user can read what they would click.
        // Strip any Ink-inserted soft wraps before checking for the URL.
        // URL は表示されたまま残り、ユーザーはクリックしたら何が開くかを読める。
        // URL を確認する前に、Ink が挿入した折り返し（改行・空白）を取り除く。
        expect(out.replace(/\s+/g, ' ')).toContain(url);
      }
    });

    it('falls back to plain "label (url)" rendering on unsupported terminals', () => {
      // Default: hyperlinks disabled (isTTY=false from beforeEach).
      // 既定: ハイパーリンクは無効（beforeEach で isTTY=false にしている）。
      const url = 'https://example.com/page';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`see [docs](${url})`} />,
      );

      const out = lastFrame() ?? '';
      expect(out).not.toContain('\x1b]8;;');
      expect(out).toContain('docs');
      expect(out).toContain(`(${url})`);
    });

    it('wraps bare URLs in an OSC 8 envelope when supported', () => {
      enableHyperlinks();
      const url = 'https://example.com/very/long/url';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`go to ${url} now`} />,
      );

      const out = lastFrame() ?? '';
      expect(out).toContain(`\x1b]8;;${url}\x07`);
      expect(out).toContain(url);
      expect(out).toContain('\x1b]8;;\x07');
    });

    it('trims trailing sentence punctuation from the OSC 8 target only', () => {
      enableHyperlinks();
      const url = 'https://example.com/page';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`see ${url}.`} />,
      );

      const out = lastFrame() ?? '';
      // Visible bytes retain the period (no regression).
      // 見える文字列には句点（ピリオド）が残る（以前の表示から変わらない）。
      expect(out).toContain(`${url}.`);
      // OSC 8 target is the URL without the trailing period.
      // OSC 8 のリンク先は末尾のピリオドを除いた URL になる。
      expect(out).toContain(`\x1b]8;;${url}\x07`);
      expect(out).not.toContain(`\x1b]8;;${url}.\x07`);
    });

    it('stops the bare-URL hyperlink at glued-on full-width CJK punctuation', () => {
      enableHyperlinks();
      const url = 'https://github.com/QwenLM/qwen-code/pull/8742';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`PR：${url}（2 commits，等 CI）`} />,
      );

      const out = lastFrame() ?? '';
      // OSC 8 target is exactly the URL — the （2 run is not swallowed into
      // the link (https://github.com/QwenLM/qwen-code/issues/8750).
      // OSC 8 のリンク先は URL ちょうど。直後の「（2」がリンクに飲み込まれない
      // （https://github.com/QwenLM/qwen-code/issues/8750）。
      // 【補足】中国語・日本語の文章では URL の直後に空白無しで全角括弧（（）や全角コンマ（，）が続くことが多い。
      expect(out).toContain(`\x1b]8;;${url}\x07`);
      expect(out).not.toContain(`\x1b]8;;${url}（`);
      // The glued-on punctuation renders as plain text after the link.
      // くっついた句読点はリンクの後ろに普通のテキストとして描画される。
      expect(out.replace(/\s+/g, ' ')).toContain('（2 commits，等 CI）');
    });

    // 【補足】「（说明_1）」と「URL_」の 2 つのアンダースコアが _..._ の強調（イタリック）記法と誤認され、
    // 間の URL が壊れたり '_' が消えたりしないことを確認する。下の __init__ のケースも同じ趣旨で、
    // Python の特殊メソッド名がそのまま表示されることを確認する。
    it('does not treat underscores around a later URL as emphasis', () => {
      enableHyperlinks();
      const firstUrl = 'https://a.com/x';
      const secondUrl = 'https://b.com/y';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`见 ${firstUrl}（说明_1）和 ${secondUrl}_。`} />,
      );

      const out = lastFrame() ?? '';
      expect(out).toContain(`\x1b]8;;${firstUrl}\x07`);
      expect(out).toContain(`\x1b]8;;${secondUrl}\x07`);
      expect(out.replace(/\s+/g, ' ')).toContain('（说明_1）和');
      expect(stripAnsi(out)).toContain(`${secondUrl}_`);
    });

    it('preserves dunder identifiers as visible text', () => {
      const { lastFrame } = renderWithProviders(
        <RenderInline text="Python 的 __init__ 方法" />,
      );

      expect(stripAnsi(lastFrame() ?? '')).toContain('__init__');
    });

    it('leaves bare URLs unwrapped when unsupported', () => {
      const url = 'https://example.com/plain';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`visit ${url}`} />,
      );

      const out = lastFrame() ?? '';
      expect(out).not.toContain('\x1b]8;;');
      expect(out).toContain(url);
    });

    // 【補足】tmux 内では外側の端末が OSC 8 に対応しているか判断できず、未対応だと制御文字が化けるため、
    // 環境変数 FORCE_HYPERLINK で明示的に強制しない限り OSC 8 を出さない。
    it('refuses to emit OSC 8 inside tmux without FORCE_HYPERLINK', () => {
      enableHyperlinks();
      process.env['TMUX'] = '/tmp/tmux-1000/default,1,0';
      const url = 'https://example.com/page';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`[ref](${url})`} />,
      );
      const out = lastFrame() ?? '';
      expect(out).not.toContain('\x1b]8;;');
    });

    it('preserves balanced parens inside the link URL (Wikipedia-style)', () => {
      enableHyperlinks();
      const url = 'https://en.wikipedia.org/wiki/Foo_(bar)';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`see [wiki](${url}) ok`} />,
      );
      const out = lastFrame() ?? '';
      // Envelope target must be the full URL including the inner `)` — even
      // though the URL isn't shown as visible text in wrap mode, it has to
      // be byte-correct in the envelope so clicking resolves.
      // 封筒のリンク先は内側の `)` を含む完全な URL でなければならない。ラップ（OSC 8）モードでは
      // URL は見えるテキストとして表示されないが、クリックで正しく開けるよう封筒内では
      // 1 バイトも違わない必要がある。
      expect(out).toContain(`\x1b]8;;${url}\x07`);
      // Visible bytes are just the label.
      // 見える文字列はラベルだけ。
      expect(out).toContain('wiki');
      expect(out).not.toContain(`(${url})`);
    });

    it('does not wrap a URL that contains whitespace', () => {
      // The link regex accepts `[^()]*` inside the URL group, which includes
      // whitespace. Every terminal rejects/truncates an OSC 8 target with
      // embedded whitespace, so we must NOT wrap — falling through preserves
      // the legacy "broken URL is at least visible" behavior.
      //
      // 日本語
      // リンクの正規表現は URL 部分に `[^()]*` を受け付けるので、空白も含まれてしまう。
      // 空白を含む OSC 8 のリンク先はどの端末でも拒否されるか途中で切られるため、ラップしてはならない。
      // ラップせずに通常処理へ流すことで、「壊れた URL でも少なくとも見える」という従来の振る舞いを保つ。
      enableHyperlinks();
      const { lastFrame } = renderWithProviders(
        <RenderInline text="see [doc](https://x.com path with space) end" />,
      );
      const out = lastFrame() ?? '';
      expect(out).not.toContain('\x1b]8;;');
      expect(out.replace(/\s+/g, ' ')).toContain('https://x.com path');
    });

    it('does not wrap a URL containing NBSP / Unicode whitespace', () => {
      // `/\s/` in JavaScript matches U+00A0 NBSP and other Unicode spaces,
      // so model output that smuggles them into the URL still falls through
      // to the legacy rendering.
      //
      // 日本語
      // JavaScript の `/\s/` は U+00A0（NBSP、改行しない空白）などの Unicode 空白にも一致するので、
      // モデルの出力がそれらを URL に紛れ込ませても、従来の表示方法にフォールバックする。
      enableHyperlinks();
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`[a](https://x.com\u00a0b)`} />,
      );
      const out = lastFrame() ?? '';
      expect(out).not.toContain('\x1b]8;;');
    });

    it('trims a trailing `>` from a CommonMark autolink URL target', () => {
      // `<https://x.com>` in the markdown source surfaces as the bare URL
      // `https://x.com>` after the regex matches; the trim function strips
      // the `>` from the OSC 8 target while the visible text keeps it.
      //
      // 日本語
      // Markdown ソース中の `<https://x.com>`（CommonMark の自動リンク）は、正規表現に一致した時点で
      // 裸の URL `https://x.com>` として現れる。トリム関数が OSC 8 のリンク先から `>` を取り除き、
      // 見えるテキストのほうには `>` を残す。
      enableHyperlinks();
      const url = 'https://example.com/auto';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`see <${url}> ok`} />,
      );
      const out = lastFrame() ?? '';
      expect(out).toContain(`\x1b]8;;${url}\x07`);
      expect(out).not.toContain(`\x1b]8;;${url}>\x07`);
    });

    it('mid-stream unclosed-link state emits a well-formed envelope, not a half-envelope', () => {
      // Streaming chunks arrive faster than the human eye; MarkdownDisplay
      // re-renders the whole line on each tick. While a chunk is in flight
      // and the closing `)` hasn't arrived, the link branch can't match, so
      // the bare-URL alternative wraps the partial URL. That's acceptable:
      // the next tick produces the full link. What we MUST guarantee is
      // that the envelope is always balanced — never a half-open OSC 8.
      //
      // 日本語
      // ストリーミングのチャンクは人間の目より速く届き、MarkdownDisplay は毎回行全体を再描画する。
      // チャンクの途中で閉じ括弧 `)` がまだ届いていない間は、リンクの分岐が一致しないため、
      // 裸 URL の分岐が途中までの URL をラップする。次の描画で完全なリンクになるので、それは許容できる。
      // 絶対に保証すべきなのは、封筒が常に対になっていること、つまり開いたままの OSC 8 を決して出さないこと。
      // 【補足】開いたままの OSC 8 が残ると、以降の端末出力すべてがリンク扱いになってしまう。
      enableHyperlinks();
      const { lastFrame } = renderWithProviders(
        <RenderInline text="partial [foo](https://example.com/page" />,
      );
      const out = lastFrame() ?? '';
      // Same count of opens (`\x1b]8;;…\x07`) and closes (`\x1b]8;;\x07`).
      // 開始（`\x1b]8;;…\x07`）と終了（`\x1b]8;;\x07`）の数が同じであること。
      // eslint-disable-next-line no-control-regex
      const opens = (out.match(/\x1b\]8;;[^\x07]+\x07/g) ?? []).length;
      // eslint-disable-next-line no-control-regex
      const closes = (out.match(/\x1b\]8;;\x07/g) ?? []).length;
      expect(opens).toBe(closes);
    });

    it('chunked stream finalizes to a single full link envelope', () => {
      enableHyperlinks();
      const url = 'https://example.com/page';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`done [foo](${url}) ok`} />,
      );
      const out = lastFrame() ?? '';
      // Final-state assertion: one envelope pointing at the URL, label only
      // in the visible bytes.
      // 最終状態の検証: URL を指す封筒が 1 つあり、見える文字列はラベルだけ。
      expect(out).toContain(`\x1b]8;;${url}\x07`);
      expect(out).toContain('foo');
      expect(out).not.toContain(`(${url})`);
    });

    it('sanitizes bidi controls in the URL when used as visible text', () => {
      // The OSC 8 target inside `osc8Open` is sanitized, but a model that
      // emits `[](https://example.com/a‮evil)` (empty label) would
      // otherwise render the raw URL — including the RLO — as visible text
      // via the `safeLabel || url` fallback. Same risk for the deceptive
      // `(url)` suffix. Both must render the sanitized URL.
      //
      // 日本語
      // `osc8Open` 内の OSC 8 リンク先は無害化（sanitize）されているが、モデルが
      // `[](https://example.com/a\u202eevil)`（ラベルが空）を出力すると、`safeLabel || url` の
      // フォールバックによって生の URL が RLO を含んだまま見えるテキストとして表示されてしまう。
      // 紛らわしい `(url)` 接尾辞にも同じ危険がある。どちらも無害化済みの URL を表示しなければならない。
      // 【補足】RLO（U+202E, Right-to-Left Override）は以降の文字を右から左へ逆順表示させる制御文字で、
      // URL やファイル名を別物に見せかける偽装（spoofing）に悪用される。
      enableHyperlinks();
      const dirtyUrl = 'https://example.com/a\u202eevil';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`see [](${dirtyUrl})`} />,
      );
      const out = lastFrame() ?? '';
      // The OSC target is sanitized (RLO byte stripped).
      // OSC のリンク先は無害化されている（RLO が取り除かれている）。
      expect(out).toContain('\x1b]8;;https://example.com/aevil\x07');
      // The visible URL fallback also has the RLO stripped.
      // フォールバックとして見える URL からも RLO が取り除かれている。
      expect(out).not.toContain('\u202e');
    });

    it('sanitizes bidi controls in the visible label (anti-spoof)', () => {
      // U+202E (RLO) injected into a label would visually reverse the
      // trailing bytes, letting a "click [safe.com](https://evil.com)"
      // render as a different host than the URL — a spoofing vector that
      // OSC 8's clickable region makes more dangerous than the legacy
      // `label (url)` rendering, because the user no longer sees the
      // URL in plain text.
      //
      // 日本語
      // ラベルに U+202E（RLO）を注入されると後続のバイトが視覚的に反転し、
      // "click [safe.com](https://evil.com)" が URL とは別のホストに見えてしまう。これは偽装の手口であり、
      // OSC 8 のクリック可能領域では従来の `label (url)` 表示よりも危険性が高い。
      // ユーザーが URL をプレーンテキストで見られなくなるからである。
      enableHyperlinks();
      const url = 'https://example.com/page';
      const spoofLabel = 'safe.com\u202emoc.live';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`click [${spoofLabel}](${url}) end`} />,
      );
      const out = lastFrame() ?? '';
      expect(out).toContain(`\x1b]8;;${url}\x07`);
      // The RLO byte must NOT survive into the rendered visible label.
      // RLO が描画後の見えるラベルに残ってはならない。
      expect(out).not.toContain('\u202e');
    });

    it('keeps the `(url)` suffix when the label looks like a mismatched URL', () => {
      // Anti-spoof: if the model emits `[https://google.com](https://evil.com)`
      // the OSC 8 branch must NOT hide the actual target, or the user sees
      // a clickable "google.com" that resolves to evil.com.
      //
      // 日本語
      // 偽装対策: モデルが `[https://google.com](https://evil.com)` を出力した場合、OSC 8 の分岐で
      // 実際のリンク先を隠してはならない。隠すと、ユーザーにはクリック可能な "google.com" が見えるのに
      // 実際には evil.com に飛ぶことになる。
      enableHyperlinks();
      const target = 'https://attacker.com/phish';
      const { lastFrame } = renderWithProviders(
        <RenderInline
          text={`click [https://google.com/auth](${target}) end`}
        />,
      );
      const out = lastFrame() ?? '';
      // Envelope is still emitted so the label is clickable.
      // ラベルをクリック可能にするため、封筒自体は出力される。
      expect(out).toContain(`\x1b]8;;${target}\x07`);
      // Visible label remains.
      // 見えるラベルはそのまま残る。
      expect(out).toContain('https://google.com/auth');
      // The real target stays visible right next to the link.
      // 本当のリンク先がリンクのすぐ隣に表示されたまま残る。
      expect(out).toContain(`(${target})`);
    });

    it('keeps the `(url)` suffix for bare-host labels (e.g. `google.com`)', () => {
      // The most natural click-deception form: the model writes a bare
      // hostname as the label that doesn't match the URL's host.
      // 最も自然なクリック詐欺の形: モデルが URL のホストと一致しない裸のホスト名をラベルに書くケース。
      enableHyperlinks();
      const target = 'https://attacker.com/phish';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`go to [google.com](${target}) end`} />,
      );
      const out = lastFrame() ?? '';
      expect(out).toContain(`\x1b]8;;${target}\x07`);
      expect(out).toContain('google.com');
      expect(out).toContain(`(${target})`);
    });

    it('elides `(url)` when label==url (no deception risk)', () => {
      // The model echoing a URL as both label and target is fine — the user
      // sees the URL either way, no deception. Keep the existing elision.
      // モデルが同じ URL をラベルとリンク先の両方に書くのは問題ない。どちらにせよユーザーには URL が
      // 見えるので偽装にならない。既存の省略（`(url)` を付けない）を維持する。
      enableHyperlinks();
      const url = 'https://example.com/page';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`see [${url}](${url}) end`} />,
      );
      const out = lastFrame() ?? '';
      expect(out).toContain(`\x1b]8;;${url}\x07`);
      // No duplicated `(url)` suffix — the label already shows the URL.
      // `(url)` 接尾辞を重複させない。ラベルがすでに URL を表示している。
      expect(out).not.toContain(`(${url})`);
    });

    it('non-TTY fallback is byte-identical to the legacy `label (url)` form', () => {
      // Pin the contract from the PR: when the terminal does not advertise
      // OSC 8 support, output must contain no OSC 8 envelope bytes and the
      // visible payload must be the legacy `label (url)` form. A regression
      // that adds a stray escape on the off-path would slip past the
      // `not.toContain('\x1b]8;;')` checks elsewhere if accompanied by
      // other escapes, so anchor a stricter substring assertion here too.
      // (isTTY=false from the suite-wide beforeEach disables hyperlinks.)
      //
      // 日本語
      // PR で定めた契約を固定する: 端末が OSC 8 対応を示していない場合、出力に OSC 8 の封筒バイトを
      // 一切含めず、見える内容は従来の `label (url)` 形式でなければならない。無効経路に余計なエスケープを
      // 加えてしまう退行は、他のエスケープと一緒に現れると別の箇所の `not.toContain('\x1b]8;;')`
      // 検証をすり抜けうるので、ここではより厳しい部分文字列の検証も置いておく。
      // （スイート全体の beforeEach で isTTY=false にしているため、ハイパーリンクは無効。）
      const url = 'https://example.com/page';
      const { lastFrame } = renderWithProviders(
        <RenderInline text={`see [docs](${url})`} />,
      );
      const out = lastFrame() ?? '';
      // No OSC 8 envelope, no related escape introducer.
      // OSC 8 の封筒も、関連するエスケープの開始部分も無い。
      expect(out).not.toContain('\x1b]8');
      // Exactly one occurrence of the legacy form, with the URL fully present.
      // 従来形式がちょうど 1 回現れ、URL が完全な形で含まれる。
      // 【注意: 実装との差異】コメントは「ちょうど 1 回」と書いているが、下の toContain は出現回数までは検証していない。
      expect(out).toContain(`docs`);
      expect(out).toContain(`(${url})`);
    });
  });
});
