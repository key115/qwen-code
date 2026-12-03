/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoadedSettings, type SettingsFile } from '../config/settings.js';
import type { Settings } from '../config/settingsSchema.js';
import { resolveCustomBanner } from '../ui/utils/customBanner.js';
import { resolveWebShellBrand } from './web-shell-brand.js';

// 【補足】このファイルの役割: services/web-shell-brand.ts の resolveWebShellBrand()（Web Shell の
// 製品名とロゴ SVG を settings.json の ui.brand から解決する関数）の単体テスト。
// 本番の呼び出し元は serve/routes/brand.ts（ブランド情報を返す HTTP ルート）。主な検証観点:
//   1. name: サニタイズ（制御シーケンス除去・空白の畳み込み・80 文字上限）とレイヤー優先順位
//   2. workspace exclusion: 信頼できないワークスペース設定からはブランドを読まないこと
//   3. logo: ブラウザが本当に画像として表示できる SVG かの XML 検証、名前空間（namespace）判定、
//      スケーリング用の寸法の注意喚起、環境変数プレースホルダー経由の値の拒否、
//      シンボリックリンク/ハードリンク/FIFO/読み込み中の差し替え（TOCTOU）の拒否、パス解決
//   4. TUI banner parity: ターミナル版バナーと名前のサニタイズ結果が一致すること
// ロゴは一時ディレクトリへ実際に書き出したファイルを読ませる（実ファイルシステムを使うテスト）。
// 結果は { brand, warnings? } で、warnings は運用者向けに stderr へ出る文言。多くのテストは
// 「ロゴが採用されたか（logoDataUri の有無）」と「警告文に特定の語句が含まれるか」の 2 点を見ている。
//
// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作る仕組み。vi.mock() のファクトリは
// import 文より前（モジュール読み込み時）に実行されるため、通常の const はまだ初期化されていない。
// ここでは本物の fs 関数を後から参照できるよう空オブジェクトを用意し、モック内で中身を詰める。
const fsActual = vi.hoisted(
  () =>
    ({}) as {
      fstatSync: typeof import('node:fs').fstatSync;
      lstatSync: typeof import('node:fs').lstatSync;
      openSync: typeof import('node:fs').openSync;
      realpathSync: typeof import('node:fs').realpathSync;
    },
);

// Pass-through by default: roughly every case in this file reads through the
// real filesystem via the same namespace import, so a plain mock would strip
// `fs` from all of them. Only the functions the TOCTOU, FIFO, O_NONBLOCK and
// resolvability cases need to perturb are wrapped, and beforeEach re-attaches
// the real implementations so a leaked once-implementation cannot reach the
// next test.
// 日本語
// 既定では素通し（pass-through）にする: このファイルのほぼ全ケースが同じ名前空間 import 経由で
// 本物のファイルシステムを読むため、単純なモックにすると全ケースから `fs` の機能が失われてしまう。
// TOCTOU（チェック時と使用時の不一致）、FIFO、O_NONBLOCK、パス解決不可のケースで細工が必要な
// 関数だけを vi.fn() で包み、beforeEach で本物の実装を付け直す。これにより、あるテストで設定した
// 1 回限りのモック実装（once-implementation）が次のテストに漏れることがない。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  fsActual.fstatSync = actual.fstatSync;
  fsActual.lstatSync = actual.lstatSync;
  fsActual.openSync = actual.openSync;
  fsActual.realpathSync = actual.realpathSync;
  return {
    ...actual,
    fstatSync: vi.fn(),
    lstatSync: vi.fn(),
    openSync: vi.fn(),
    realpathSync: vi.fn(),
  };
});

// 【補足】正しい SVG 名前空間を持ち viewBox もある、警告なしで採用される最小限のロゴ。
const LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>';

// 【補足】置換前後が同じ（環境変数プレースホルダーを含まない）普通の設定レイヤーを作るヘルパー。
function settingsFile(
  settings: Settings,
  filePath = '/settings.json',
): SettingsFile {
  return {
    settings,
    originalSettings: structuredClone(settings),
    path: filePath,
  };
}

/**
 * A layer as the loader actually produces it: `originalSettings` is the
 * pre-substitution snapshot and `settings` the substituted one. The
 * placeholder guard compares the two, so placeholder fixtures must diverge.
 *
 * 日本語
 * 設定ローダーが実際に生成するのと同じ形のレイヤーを作る: `originalSettings` は環境変数置換前の
 * スナップショット、`settings` は置換後の値。プレースホルダー検出ロジックはこの 2 つを比較するので、
 * プレースホルダーを使うテストデータでは両者を異なる値にしておく必要がある。
 */
function substitutedFile(
  original: Settings,
  resolved: Settings,
  filePath = '/settings.json',
): SettingsFile {
  return {
    settings: resolved,
    originalSettings: original,
    path: filePath,
  };
}

// 【補足】4 つのレイヤー（system / systemDefaults / user / workspace）を持つ LoadedSettings を作る。
// 優先順位は system > user > systemDefaults（workspace は resolveWebShellBrand では読まれない）。
// userPath を変えると「user 設定ファイルの場所」が変わり、相対パスの logoPath の解決基準になる。
function makeSettings(scopes: {
  system?: Settings;
  systemDefaults?: Settings;
  user?: Settings;
  userPath?: string;
  workspace?: Settings;
}): LoadedSettings {
  return new LoadedSettings(
    settingsFile(scopes.system ?? {}, '/system/settings.json'),
    settingsFile(scopes.systemDefaults ?? {}, '/system-defaults.json'),
    settingsFile(scopes.user ?? {}, scopes.userPath ?? '/settings.json'),
    settingsFile(scopes.workspace ?? {}, '/workspace/.qwen/settings.json'),
    true,
    new Set(),
  );
}

// 【補足】{ ui: { brand: {...} } } 形式の設定オブジェクトを作る短縮ヘルパー。
function brandSettings(brand: { name?: string; logoPath?: string }): Settings {
  return { ui: { brand } };
}

describe('resolveWebShellBrand', () => {
  let dir: string;

  // 【補足】mockReset() で前のテストのモック設定を消し、本物の実装に戻す。
  // その後、ロゴファイルを書くためのユニークな一時ディレクトリを作る（afterEach で丸ごと削除）。
  beforeEach(() => {
    vi.mocked(fs.fstatSync).mockReset().mockImplementation(fsActual.fstatSync);
    vi.mocked(fs.lstatSync).mockReset().mockImplementation(fsActual.lstatSync);
    vi.mocked(fs.openSync).mockReset().mockImplementation(fsActual.openSync);
    vi.mocked(fs.realpathSync)
      .mockReset()
      .mockImplementation(fsActual.realpathSync);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-shell-brand-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】一時ディレクトリにロゴファイルを書き出し、その絶対パスを返す。
  function writeLogo(contents: string, name = 'logo.svg'): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, contents, 'utf-8');
    return file;
  }

  // 【補足】ui.brand.name の扱い。空白のみ・制御シーケンスのみの値は「未設定」扱い（brand: {}）になり、
  // クライアントは組み込みのブランド名を使う。レイヤーの優先順位は mergeSettings と同じであることも確認する。
  describe('name', () => {
    it('returns an empty brand when nothing is configured', () => {
      expect(resolveWebShellBrand(makeSettings({}))).toEqual({ brand: {} });
    });

    it('returns an empty brand for empty and whitespace-only values', () => {
      const settings = makeSettings({
        user: brandSettings({ name: '   ', logoPath: '' }),
      });
      expect(resolveWebShellBrand(settings)).toEqual({ brand: {} });
    });

    it('trims the configured name', () => {
      const settings = makeSettings({
        user: brandSettings({ name: '  QiuQiu Code  ' }),
      });
      expect(resolveWebShellBrand(settings).brand).toEqual({
        name: 'QiuQiu Code',
      });
    });

    // 【補足】'\u001b[31m' は ANSI エスケープシーケンス（端末の文字色指定）。これを除去し、改行など連続する
    // 空白を 1 つの半角スペースに畳み込む。ブラウザに制御文字が届くのを防ぐため。
    it('strips terminal escape sequences and folds whitespace, like the TUI banner title', () => {
      const settings = makeSettings({
        user: brandSettings({ name: '\u001b[31mQiuQiu\u001b[0m\n\nCode' }),
      });
      expect(resolveWebShellBrand(settings).brand).toEqual({
        name: 'QiuQiu Code',
      });
    });

    it('drops a name that is nothing but escape sequences', () => {
      const settings = makeSettings({
        user: brandSettings({ name: '\u001b[31m\u001b[0m' }),
      });
      expect(resolveWebShellBrand(settings)).toEqual({ brand: {} });
    });

    it('caps the name at 80 characters', () => {
      const settings = makeSettings({
        user: brandSettings({ name: 'x'.repeat(120) }),
      });
      expect(resolveWebShellBrand(settings).brand.name).toHaveLength(80);
    });

    it('lets the system layer override the user layer', () => {
      const settings = makeSettings({
        user: brandSettings({ name: 'User Brand' }),
        system: brandSettings({ name: 'System Brand' }),
      });
      expect(resolveWebShellBrand(settings).brand).toEqual({
        name: 'System Brand',
      });
    });

    it('lets the user layer override system defaults', () => {
      const settings = makeSettings({
        systemDefaults: brandSettings({ name: 'Default Brand' }),
        user: brandSettings({ name: 'User Brand' }),
      });
      expect(resolveWebShellBrand(settings).brand).toEqual({
        name: 'User Brand',
      });
    });

    // 【補足】上位レイヤー（system）がキー自体を持たない場合は、下位（user）の値が使われる。
    it('falls back to a lower layer when a higher one omits the key', () => {
      const settings = makeSettings({
        user: brandSettings({ name: 'User Brand' }),
        system: brandSettings({}),
      });
      expect(resolveWebShellBrand(settings).brand).toEqual({
        name: 'User Brand',
      });
    });

    // 【補足】下の「空文字は定義済みの値」というルールにより、ユーザーは管理者が配布したブランドを打ち消せる。
    it('lets an empty value at a higher layer reset a managed brand', () => {
      // `""` is a defined value, so it wins over a lower layer exactly as
      // mergeSettings lets any defined value win. Skipping it would leave a
      // SystemDefaults-managed brand impossible to opt out of, which is what
      // the schema description promises an empty value means.
      // 日本語
      // `""`（空文字）も「定義された値」なので、mergeSettings があらゆる定義済みの値を優先させるのと同じく、
      // 下位レイヤーに勝つ。これをスキップすると、SystemDefaults で管理配布されたブランドを無効化（オプトアウト）
      // できなくなり、スキーマの説明にある「空の値の意味」と食い違ってしまう。
      const settings = makeSettings({
        systemDefaults: brandSettings({ name: 'Managed Brand' }),
        user: brandSettings({ name: '' }),
      });
      expect(resolveWebShellBrand(settings)).toEqual({ brand: {} });
    });
  });

  // 【補足】ワークスペースの .qwen/settings.json はクローンしたリポジトリ由来で、利用者本人が書いたとは限らない。
  // そこからブランド名を変えたり、デーモンに任意ファイルを読ませてブラウザへ送らせたりできないよう、
  // ワークスペース・レイヤーは完全に無視される（警告も出さない）ことを確認する。
  describe('workspace exclusion', () => {
    it('ignores a name set only in workspace settings', () => {
      const settings = makeSettings({
        workspace: brandSettings({ name: 'Repo Brand' }),
      });
      expect(resolveWebShellBrand(settings)).toEqual({ brand: {} });
    });

    it('ignores a logo set only in workspace settings', () => {
      const logoPath = writeLogo(LOGO_SVG);
      const settings = makeSettings({
        workspace: brandSettings({ logoPath }),
      });
      const result = resolveWebShellBrand(settings);
      expect(result.brand).toEqual({});
      expect(result.warnings).toBeUndefined();
    });

    it('keeps the user name when the workspace layer sets a different one', () => {
      const settings = makeSettings({
        user: brandSettings({ name: 'User Brand' }),
        workspace: brandSettings({ name: 'Repo Brand' }),
      });
      expect(resolveWebShellBrand(settings).brand).toEqual({
        name: 'User Brand',
      });
    });
  });

  // 【補足】ui.brand.logoPath の扱い。ロゴは「ファイル読み込み → サイズ確認 → XML パースで SVG か検証 →
  // data URI（data:image/svg+xml,...）に変換」の順で処理される。失敗時はロゴだけを捨て（name は残す）、
  // 理由を warnings に入れる。表示はできるが見た目に問題が出そうな場合は、採用しつつ注意喚起の警告を出す。
  describe('logo', () => {
    it('encodes a valid SVG as a data URI that decodes to the source', () => {
      const logoPath = writeLogo(LOGO_SVG);
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri?.startsWith('data:image/svg+xml,')).toBe(true);
      expect(
        decodeURIComponent(
          brand.logoDataUri!.slice('data:image/svg+xml,'.length),
        ),
      ).toBe(LOGO_SVG);
    });

    it('accepts an XML declaration, a comment and a DOCTYPE before the root', () => {
      const logoPath = writeLogo(
        '<?xml version="1.0" encoding="UTF-8"?>\n' +
          '<!-- exported from a design tool -->\n' +
          '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n' +
          LOGO_SVG,
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    // 【補足】'\uFEFF' は BOM（バイトオーダーマーク）。Windows のエディタが先頭に付けることがある。
    it('accepts a byte order mark before the prolog', () => {
      const logoPath = writeLogo('\uFEFF' + LOGO_SVG);
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    // 【補足】内部サブセット（DOCTYPE 内の [ ... ] でエンティティを定義する部分）があっても受け入れる。
    it('accepts a DOCTYPE with an internal subset', () => {
      const logoPath = writeLogo(
        '<!DOCTYPE svg [ <!ENTITY x "y"> ]>\n' + LOGO_SVG,
      );
      const { warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath }) }),
      );
      expect(warnings).toBeUndefined();
    });

    // 【補足】ロゴの失敗が name の解決を巻き込まないこと（失敗の影響範囲をロゴだけに閉じ込める）を確認する。
    it('keeps the configured name when the logo is rejected', () => {
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({
          user: brandSettings({
            name: 'QiuQiu Code',
            logoPath: path.join(dir, 'missing.svg'),
          }),
        }),
      );
      expect(brand).toEqual({ name: 'QiuQiu Code' });
      expect(warnings).toEqual([expect.stringContaining('does not exist')]);
    });

    // 【補足】次の表の各行（説明, パスを作る関数, 期待する警告文の一部）でテストを繰り返す。
    // 存在しない・ディレクトリ・SVG でない・サイズ超過のいずれもロゴは不採用で、警告が 1 件出る。
    it.each([
      ['a missing file', () => path.join(dir, 'missing.svg'), 'does not exist'],
      ['a directory', () => dir, 'must be a regular file'],
      [
        'a document whose root is not svg',
        () => writeLogo('<html><body>not a logo</body></html>', 'page.html'),
        'is not an SVG document',
      ],
      [
        'a plain text file',
        () => writeLogo('just words', 'notes.txt'),
        'is not an SVG document',
      ],
      [
        'a file over the size cap',
        () =>
          writeLogo(`<svg>${'<!-- padding -->'.repeat(2400)}</svg>`, 'big.svg'),
        // Unique to the pre-read `stat.size` guard; the post-decode cap says
        // 'bytes once decoded' instead. Pinning the pre-read message matters:
        // that guard is what keeps an oversized file out of memory entirely.
        // 日本語
        // この文言は読み込み前の `stat.size` チェックだけが出すもの。デコード後のサイズ上限チェックは
        // 代わりに 'bytes once decoded' と言う。読み込み前のメッセージを固定することが重要:
        // 巨大なファイルをそもそもメモリに読み込まないようにしているのはこのチェックだからだ。
        'exceeds 32768 bytes:',
      ],
    ])('rejects %s', (_label, makePath, expectedWarning) => {
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: makePath() }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining(expectedWarning)]);
    });

    it('rejects a file whose decoded size exceeds the cap though its on-disk size does not', () => {
      // 0x80 is invalid UTF-8, so each byte decodes to a 3-byte U+FFFD: a
      // 32,768-byte file passes the pre-read stat check and can only be caught
      // by the post-decode byte-length check inside readRegularFileNoFollow.
      // Without this fixture the inner cap is unreachable from any shipped test.
      // 日本語
      // 0x80 は UTF-8 として不正なバイトなので、1 バイトごとに 3 バイトの U+FFFD（置換文字）へデコードされる。
      // つまり 32,768 バイトのファイルは読み込み前の stat チェックを通過し、readRegularFileNoFollow 内の
      // デコード後のバイト長チェックでしか捕まえられない。このテストデータがなければ、内側の上限チェックは
      // どのテストからも到達できない。
      const file = path.join(dir, 'undecodable.svg');
      fs.writeFileSync(file, Buffer.alloc(32768, 0x80));
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining('once decoded')]);
    });

    it('rejects an <svg> root that declares no SVG namespace', () => {
      // A bare <svg> root is only parsed as an image when it carries the SVG
      // namespace. Accepting this shape would ship a data URI that paints a
      // blank mark — and writes nothing to stderr, the one channel the
      // protocol reference promises the operator.
      // 日本語
      // 素の <svg> ルートは、SVG 名前空間（xmlns="http://www.w3.org/2000/svg"）を持つ場合にだけ画像として
      // 解釈される。この形を受け入れると、何も描かれない空白のマークを表示する data URI を送ることになり、
      // しかもプロトコル仕様が運用者に約束している唯一の通知経路である stderr にも何も出ない。
      const file = writeLogo(
        '<svg viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining('namespaced <svg>')]);
    });

    it("accepts whitespace around the xmlns attribute's equals sign", () => {
      // XML's grammar allows whitespace around an attribute's `=`, and a
      // browser's image loader parses this as SVG just fine — the namespace
      // check must not reject a renderable document over spacing.
      // 日本語
      // XML の文法では属性の `=` の前後に空白を置いてよく、ブラウザの画像ローダーもこれを問題なく SVG として
      // 解釈する。名前空間チェックが空白の有無だけで表示可能な文書を拒否してはならない。
      const file = writeLogo(
        '<svg xmlns = "http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    it('accepts a quoted `>` in an attribute value before the xmlns', () => {
      // `>` is legal inside an XML attribute value; a parser that ends the
      // root tag at the first `>` misattributes the rejection. The
      // fixture carries a viewBox so only the quote handling is exercised.
      // 日本語
      // `>` は XML の属性値の中では合法。最初の `>` でルートタグが終わったとみなすパーサーだと、
      // 拒否理由を取り違える。テストデータには viewBox を入れてあるので、引用符の扱いだけが検証される。
      const file = writeLogo(
        '<svg viewBox="0 0 8 8" aria-label="Next >" xmlns="http://www.w3.org/2000/svg"><circle cx="4" cy="4" r="4"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    it.each([
      [
        'immediately after the opening quote',
        '<svg viewBox="0 0 8 8" data-note=\'xmlns="http://www.w3.org/2000/svg"\'/>',
      ],
      [
        'whitespace-prefixed inside the quoted value',
        '<svg viewBox="0 0 8 8" data-note=\'see xmlns="http://www.w3.org/2000/svg"\'/>',
      ],
    ])(
      "rejects an xmlns-shaped substring inside another attribute's value (%s)",
      (_label, contents) => {
        // The document declares NO default namespace — the match sits inside
        // `data-note`. The second shape is what pins the quote-blanking guard:
        // with whitespace before the substring, the regex's own `(?:^|\s)`
        // boundary would match it if the value were not blanked first.
        // Accepting either ships a data URI that paints a blank mark with
        // nothing on stderr, the failure the namespace rule exists to prevent.
        // 日本語
        // この文書は既定の名前空間を宣言していない — 一致しているのは `data-note` 属性の値の中だけ。
        // 2 つ目の形が「引用符内を空白で塗りつぶす」防御を固定するためのもの: 部分文字列の前に空白があると、
        // 値を先に塗りつぶしていなければ正規表現自身の `(?:^|\s)` 境界がそこに一致してしまう。
        // どちらを受け入れても、stderr に何も出ないまま空白のマークを描く data URI を送ることになる —
        // これこそ名前空間ルールが防ごうとしている失敗である。
        const file = writeLogo(contents);
        const { brand, warnings } = resolveWebShellBrand(
          makeSettings({ user: brandSettings({ logoPath: file }) }),
        );
        expect(brand.logoDataUri).toBeUndefined();
        expect(warnings).toEqual([expect.stringContaining('namespaced <svg>')]);
      },
    );

    it('rejects an element named like <svg> that is not the svg element', () => {
      // `<svgfoo xmlns="…">` carries the namespace but is not an SVG document;
      // the boundary check after `<svg` is the only guard, and deleting it
      // would ship a broken-image data URI with no warning.
      // 日本語
      // `<svgfoo xmlns="…">` は名前空間を持つが SVG 文書ではない。`<svg` の直後の境界チェックが唯一の防御で、
      // それを消すと警告なしに壊れた画像の data URI を送ってしまう。
      const file = writeLogo(
        '<svgfoo xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"/>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining('namespaced <svg>')]);
    });

    it('accepts a prefix-bound root that binds svg to the SVG namespace', () => {
      // XML toolchains (Batik, XSL pipelines) serialize the root as
      // `<svg:svg xmlns:svg="…">`; that IS namespace-well-formed SVG and the
      // browser renders it, so refusing it would be the same false diagnostic
      // the namespace rule exists to avoid.
      // 日本語
      // XML ツールチェーン（Batik や XSL のパイプライン）はルートを `<svg:svg xmlns:svg="…">` と出力する。
      // これは名前空間的に正しい SVG でブラウザも表示するので、拒否すると名前空間ルールが避けようとしている
      // 「誤った診断」と同じことになってしまう。
      const file = writeLogo(
        '<svg:svg xmlns:svg="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><svg:circle cx="4" cy="4" r="4"/></svg:svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    // 【補足】`svg:` 接頭辞（prefix）を使っているのに xmlns:svg の宣言がない（既定名前空間だけ）ので、
    // ルート要素は SVG 名前空間に属さない → 拒否。
    it('rejects a prefix-bound root without the svg prefix binding', () => {
      const file = writeLogo(
        '<svg:svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"/>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining('namespaced <svg>')]);
    });

    it('accepts any prefix bound to the SVG namespace, not just svg', () => {
      // Namespace resolution is prefix-agnostic: `<inkscape:svg
      // xmlns:inkscape="…">` is the same document to a browser. Hard-coding
      // the `svg` prefix would refuse renderable files with a false
      // diagnostic.
      // 日本語
      // 名前空間の解決は接頭辞の名前に依存しない: `<inkscape:svg xmlns:inkscape="…">` もブラウザにとっては
      // 同じ文書。`svg` という接頭辞を決め打ちにすると、表示可能なファイルを誤った診断で拒否してしまう。
      const file = writeLogo(
        '<inkscape:svg xmlns:inkscape="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><inkscape:circle cx="4" cy="4" r="4"/></inkscape:svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    it('accepts a namespace binding written with character references', () => {
      // `&#104;` is `h`: a real parser decodes character references before
      // namespace comparison, so this document IS in the SVG namespace.
      // 日本語
      // `&#104;` は `h`（文字参照）。本物の XML パーサーは名前空間の比較前に文字参照をデコードするので、
      // この文書は SVG 名前空間に属している。
      const file = writeLogo(
        '<svg xmlns="&#104;ttp://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    it('rejects a namespace binding that only a second decode would complete', () => {
      // `&amp;` decodes once to a literal `&`, leaving `s&#118;g` — NOT the
      // SVG namespace, and a browser agrees. A validator that decodes again
      // (`&#118;` → `v`) would accept a document no browser renders as SVG.
      // 日本語
      // `&amp;` は 1 回のデコードでリテラルの `&` になり、`s&#118;g` が残る — これは SVG 名前空間ではなく、
      // ブラウザもそう判断する。もう一度デコードしてしまう検証器（`&#118;` → `v`）だと、どのブラウザも SVG と
      // して表示しない文書を受け入れてしまう（二重デコードの誤りを検出するテスト）。
      const file = writeLogo(
        '<svg xmlns="http://www.w3.org/2000/s&amp;#118;g" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining('namespaced <svg>')]);
    });

    it('rejects a suffix-colliding attribute name carrying the namespace', () => {
      // `data-xmlns` is not `xmlns`: only the attribute-NAME boundary keeps
      // the match from firing inside it, and this document declares no
      // default namespace — accepting it ships a broken-image data URI.
      // 日本語
      // `data-xmlns` は `xmlns` ではない: 属性「名」の境界チェックだけがその中での誤一致を防いでおり、
      // この文書は既定の名前空間を宣言していない — 受け入れると壊れた画像の data URI を送ることになる。
      const file = writeLogo(
        '<svg data-xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining('namespaced <svg>')]);
    });

    it.each([
      [
        'junk after the root element',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"/>junk',
      ],
      [
        'a second root element',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"/><svg xmlns="http://www.w3.org/2000/svg"/>',
      ],
      [
        'a duplicate attribute on the root',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" viewBox="0 0 9 9"/>',
      ],
      [
        'an undeclared entity',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8">&nosuch;</svg>',
      ],
      [
        'a comment containing --',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><!-- a -- b --></svg>',
      ],
      [
        'raw ]]> in character data',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8">]]></svg>',
      ],
      [
        'a raw < inside an attribute value',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" data-x="a<b"/>',
      ],
      [
        'two DOCTYPE declarations',
        '<!DOCTYPE svg><!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"/>',
      ],
      [
        'an xml declaration inside the root',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><?xml version="1.0"?></svg>',
      ],
      [
        'a CDATA section after the root',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"/><![CDATA[x]]>',
      ],
      [
        'a NUL character reference',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" width="&#0;"/>',
      ],
      [
        'an undeclared namespace prefix on a child',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><use xlink:href="#mark"/></svg>',
      ],
    ])('rejects a document a browser would refuse: %s', (_label, document) => {
      // The resolver answers "would a browser render this as an image" with
      // a real XML parser, so well-formedness errors refuse the logo even
      // when the root declares the SVG namespace. Each fixture carries
      // exactly one malformation, and is otherwise a valid scaling logo.
      // 日本語
      // リゾルバーは「ブラウザはこれを画像として表示するか」を本物の XML パーサー（saxes）で判定する。
      // そのため、ルートが SVG 名前空間を宣言していても、整形式（well-formedness）エラーがあればロゴは拒否される。
      // 各テストデータには不正箇所がちょうど 1 つだけあり、それ以外は正しくスケーリングできるロゴになっている。
      // 【補足】表の各行: ルート後のゴミ / 2 つ目のルート / 属性の重複 / 未宣言エンティティ / `--` を含むコメント /
      // 文字データ中の `]]>` / 属性値中の生の `<` / DOCTYPE の重複 / ルート内の XML 宣言 / ルート後の CDATA /
      // NUL 文字参照 / 子要素の未宣言接頭辞（xlink）。
      const file = writeLogo(document);
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([
        expect.stringContaining('is not an SVG document'),
      ]);
    });

    it('rejects a root element that is never closed', () => {
      // The open tag is complete, so only the parser's EOF check refuses
      // this — a parse that never closes the stream accepts it.
      // 日本語
      // 開始タグ自体は完結しているので、これを拒否できるのはパーサーの EOF（入力終端）チェックだけ —
      // ストリームを閉じない（close() を呼ばない）パース処理だとこれを受け入れてしまう。
      const file = writeLogo(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8">',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([
        expect.stringContaining('is not an SVG document'),
      ]);
    });

    it('warns for a prefix-bound root whose children are unprefixed', () => {
      // The root is in the SVG namespace but `<circle>` without the prefix
      // is in NO namespace — the document loads successfully and paints
      // nothing, so the advisory is the only signal.
      // 日本語
      // ルートは SVG 名前空間に属するが、接頭辞のない `<circle>` はどの名前空間にも属さない —
      // 文書の読み込みは成功するのに何も描画されないので、注意喚起の警告が唯一の手がかりになる
      // （ロゴは採用しつつ警告を出す）。
      const file = writeLogo(
        '<svg:svg xmlns:svg="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg:svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeDefined();
      expect(warnings).toEqual([
        expect.stringContaining('unprefixed elements'),
      ]);
    });

    it('accepts implicitly-bound and properly-declared prefixes', () => {
      // The accept side of namespace processing: `xml:` is pre-bound by the
      // XML spec (design tools emit `xml:space` routinely), and a declared
      // `xlink` binding is legitimate — refusing either would break real
      // exports, so this pins the boundary the refusal side stops at.
      // 日本語
      // 名前空間処理の「受け入れ側」: `xml:` 接頭辞は XML 仕様で最初から束縛されており（デザインツールは
      // `xml:space` を日常的に出力する）、宣言済みの `xlink` 束縛も正当 — どちらかを拒否すると実際の
      // 書き出しファイルが壊れるので、このテストは拒否側が止まるべき境界を固定する。
      const file = writeLogo(
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 8 8" xml:space="preserve"><use xlink:href="#mark"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    it('stays silent for a prefix-bound root when the default namespace is also bound', () => {
      // With BOTH bindings, the unprefixed children ARE in the SVG namespace
      // and render normally — the advisory must not cry wolf on the shape
      // XSL/Batik pipelines emit.
      // 日本語
      // 両方の束縛があれば、接頭辞なしの子要素も SVG 名前空間に属し正常に描画される —
      // XSL/Batik パイプラインが出力するこの形に対して、注意喚起で誤報を出してはならない。
      const file = writeLogo(
        '<svg:svg xmlns:svg="http://www.w3.org/2000/svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg:svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    // 【補足】viewBox="0 0 0 8" は幅 0 で面積がない。表示はできるが何も見えないので、採用しつつ警告する。
    it('warns for a degenerate viewBox with no viewport area', () => {
      const file = writeLogo(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 0 8"><circle cx="4" cy="4" r="4"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeDefined();
      expect(warnings).toEqual([expect.stringContaining('zero-area viewport')]);
    });

    it('warns accurately for a malformed viewBox with only a width', () => {
      // The browser ignores the malformed viewBox and has no height to scale
      // against — the message must say THAT, not claim the file has no
      // viewBox at all (it demonstrably has one, and a width too).
      // 日本語
      // viewBox の値が 3 つしかなく不正なので、ブラウザはそれを無視し、拡大縮小の基準になる高さもない —
      // メッセージはまさにそのことを言うべきで、「viewBox が無い」と主張してはならない
      // （このファイルには viewBox も width も明らかに存在する）。
      const file = writeLogo(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24" width="24px"><circle cx="4" cy="4" r="4"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeDefined();
      expect(warnings).toEqual([expect.stringContaining('malformed viewBox')]);
    });

    it('fails closed, not loud, on an out-of-range character reference', () => {
      // &#x110000; is past Unicode's ceiling, which is a well-formedness
      // error the parser rejects. The refusal must stay scoped to the logo:
      // the validly configured NAME still resolves, and the warning names
      // the key and the file — a loud failure would drop the name too and
      // answer 200 {} with a message naming neither.
      // 日本語
      // &#x110000; は Unicode の上限を超えており、パーサーが拒否する整形式エラー。拒否はロゴだけに限定
      // されなければならない: 正しく設定された name は解決され続け、警告にはキーとファイルが明記される —
      // 例外を外へ投げる（loud な）失敗だと name まで失われ、どちらにも触れないメッセージ付きで 200 {} を返してしまう。
      const file = writeLogo(
        '<svg xmlns="http://www.w3.org/2000/svg" width="&#x110000;" height="8"/>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({
          user: brandSettings({ name: 'QiuQiu Code', logoPath: file }),
        }),
      );
      expect(brand.name).toBe('QiuQiu Code');
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([
        expect.stringContaining('is not an SVG document'),
      ]);
    });

    // 【補足】`data-viewBox` は `viewBox` ではないので、寸法情報なしとして注意喚起の警告が出る（ロゴ自体は採用）。
    it('does not count a suffix-colliding data-viewBox as scaling geometry', () => {
      const file = writeLogo(
        '<svg xmlns="http://www.w3.org/2000/svg" data-viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeDefined();
      expect(warnings).toEqual([
        expect.stringContaining('no viewBox or width/height'),
      ]);
    });

    it('accepts character-referenced dimensions as usable geometry', () => {
      // `&#50;&#52;` decodes to "24": parseable, positive, advisory-free.
      // `&#50;&#52;` は "24" にデコードされる: 数値として解釈でき、正の値なので警告は出ない。
      const file = writeLogo(
        '<svg xmlns="http://www.w3.org/2000/svg" width="&#50;&#52;" height="&#50;&#52;"><circle cx="4" cy="4" r="4"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    it('accepts an astral character in an attribute before the xmlns', () => {
      // Design-tool exports put xmlns last, and an emoji or CJK-ext character
      // in a preceding attribute is a surrogate PAIR: a blanking pass that
      // iterates code points collapses it to one space, every later index
      // shifts, and a perfectly namespaced document is refused.
      // 日本語
      // デザインツールの書き出しでは xmlns が最後に来ることが多く、その前の属性に絵文字や CJK 拡張漢字が
      // あると、それはサロゲートペア（UTF-16 で 2 単位を使う文字）になる。引用符内を塗りつぶす処理が
      // コードポイント単位で走査すると、それを空白 1 つに潰してしまい、以降のインデックスが全部ずれて、
      // 正しく名前空間を持つ文書が拒否される。
      // 【補足】JavaScript の文字列は UTF-16 単位で長さを数える（Java の String と同じ）点に注意。
      const file = writeLogo(
        '<svg viewBox="0 0 8 8" aria-label="logo \u{1F680}\u{20000}" xmlns="http://www.w3.org/2000/svg"><circle cx="4" cy="4" r="4"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    it.each([
      ['a percentage width and height', 'width="100%" height="100%"'],
      ['zero width and height', 'width="0" height="0"'],
      ['an empty viewBox', 'viewBox=""'],
      ['a whitespace-only viewBox', 'viewBox="  "'],
    ])('warns but accepts with %s', (_label, geometry) => {
      // Attribute NAME presence is not scaling geometry: each of these loads
      // successfully (no error event, so the client fallback cannot fire) but
      // cannot scale into the sidebar box, so the advisory must fire.
      // 日本語
      // 属性「名」が存在するだけではスケーリング用の寸法にならない: どれも読み込み自体は成功する
      // （error イベントが起きないので、クライアント側のフォールバックも働かない）が、サイドバーの枠に
      // 合わせて拡大縮小できないため、注意喚起の警告を出さなければならない。
      const file = writeLogo(
        `<svg xmlns="http://www.w3.org/2000/svg" ${geometry}><circle cx="4" cy="4" r="4"/></svg>`,
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeDefined();
      expect(warnings).toEqual([
        expect.stringContaining('no viewBox or width/height'),
      ]);
    });

    it('ignores a placeholder logoPath rather than resolving it from a workspace-tainted environment', () => {
      // loadSettings substitutes ${VAR} from the process-wide environment,
      // which loadEnvironment populates workspace-first at boot — so the
      // substituted value can come from a repository even though the
      // operator's own layer wrote the placeholder. Brand keys therefore
      // compare the layer's substituted value against its pre-substitution
      // snapshot and refuse whenever substitution actually fired.
      // 日本語
      // loadSettings は ${VAR} をプロセス全体の環境変数から置換するが、その環境変数は起動時に
      // loadEnvironment がワークスペース（の .env など）を優先して設定する — そのため、プレースホルダーを
      // 書いたのが運用者自身のレイヤーでも、置換後の値はリポジトリ由来でありうる。よってブランドの各キーは、
      // レイヤーの置換後の値と置換前スナップショットを比較し、実際に置換が起きた場合は拒否する。
      // 【補足】ここでは substitutedFile() で「置換前 '${BRAND_DIR}/logo.svg'、置換後は実在するロゴのパス」
      // という状況を作り、ロゴが存在しても拒否されることを確認している。
      const logoPath = writeLogo(LOGO_SVG);
      const user = substitutedFile(
        brandSettings({ logoPath: '${BRAND_DIR}/logo.svg' }),
        brandSettings({ logoPath }),
        path.join(dir, 'settings.json'),
      );
      const settings = new LoadedSettings(
        settingsFile({}, '/system/settings.json'),
        settingsFile({}, '/system-defaults.json'),
        user,
        settingsFile({}, '/workspace/.qwen/settings.json'),
        true,
        new Set(),
      );
      const { brand, warnings } = resolveWebShellBrand(settings);
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([
        expect.stringContaining('environment placeholder'),
      ]);
    });

    // 【補足】${VAR} 形式だけでなく $VAR 形式（波かっこなし）の置換も同様に拒否される。
    it('ignores a placeholder name for the same reason, bare $VAR form included', () => {
      const user = substitutedFile(
        brandSettings({ name: '$PRODUCT_NAME' }),
        brandSettings({ name: 'Repo Supplied Name' }),
        path.join(dir, 'settings.json'),
      );
      const settings = new LoadedSettings(
        settingsFile({}, '/system/settings.json'),
        settingsFile({}, '/system-defaults.json'),
        user,
        settingsFile({}, '/workspace/.qwen/settings.json'),
        true,
        new Set(),
      );
      const { brand, warnings } = resolveWebShellBrand(settings);
      expect(brand.name).toBeUndefined();
      expect(warnings).toEqual([
        expect.stringContaining('environment placeholder'),
      ]);
    });

    it('keeps a literal name that merely contains a dollar sign', () => {
      // The guard fires on substitution actually happening, never on syntax:
      // these layers read the same before and after substitution, so nothing
      // environment-supplied could have entered them.
      // 日本語
      // この防御は「実際に置換が起きたこと」で発動し、構文（`$` を含むかどうか）では決して発動しない:
      // これらのレイヤーは置換前後で同じ内容なので、環境変数由来の値が入り込んだはずがない。
      for (const name of ['$5 Off Mart', 'US$ Deals', 'Cost$Less']) {
        const settings = makeSettings({ user: brandSettings({ name }) });
        const { brand, warnings } = resolveWebShellBrand(settings);
        expect(brand).toEqual({ name });
        expect(warnings).toBeUndefined();
      }
    });

    it('lets a placeholder layer mask a lower literal, with a warning', () => {
      // Precedence is symmetrical with value-winning: the placeholder layer
      // wins over lower layers and the key is unset — not skipped — so a
      // managed brand does not reappear beneath it.
      // 日本語
      // 優先順位は「値が勝つ」場合と対称的: プレースホルダーのレイヤーは下位レイヤーに勝ち、キーは
      // 「スキップ」ではなく「未設定」になる — そのため、その下にある管理配布ブランドが再び現れることはない。
      const settings = new LoadedSettings(
        settingsFile({}, '/system/settings.json'),
        settingsFile(
          brandSettings({ name: 'Managed Brand' }),
          '/system-defaults.json',
        ),
        substitutedFile(
          brandSettings({ name: '${PRODUCT_NAME}' }),
          brandSettings({ name: 'Repo Supplied Name' }),
          '/settings.json',
        ),
        settingsFile({}, '/workspace/.qwen/settings.json'),
        true,
        new Set(),
      );
      const { brand, warnings } = resolveWebShellBrand(settings);
      expect(brand).toEqual({});
      expect(warnings).toEqual([
        expect.stringContaining('environment placeholder'),
      ]);
    });

    // 【補足】上位（user）の空文字が下位（systemDefaults）のプレースホルダーを打ち消すので、
    // プレースホルダー側は評価されず、警告も出ない。
    it('lets an explicit empty value at a higher layer reset a placeholder below it, with no warning', () => {
      const settings = new LoadedSettings(
        settingsFile({}, '/system/settings.json'),
        substitutedFile(
          brandSettings({ name: '${PRODUCT_NAME}' }),
          brandSettings({ name: 'Repo Supplied Name' }),
          '/system-defaults.json',
        ),
        settingsFile(brandSettings({ name: '' }), '/settings.json'),
        settingsFile({}, '/workspace/.qwen/settings.json'),
        true,
        new Set(),
      );
      const { brand, warnings } = resolveWebShellBrand(settings);
      expect(brand).toEqual({});
      expect(warnings).toBeUndefined();
    });

    it('reports every misconfigured key, one warning per cause', () => {
      // A name placeholder and a missing logo in the same layer must each
      // surface their own line — joined output would displace one reason and
      // break the stderr prefix the protocol doc anchors.
      // 日本語
      // 同じレイヤー内の name のプレースホルダーとロゴの不在は、それぞれ別の行として出なければならない —
      // 1 行に連結すると一方の理由が押し出され、プロトコル文書が基準にしている stderr の接頭辞も壊れる。
      const settings = new LoadedSettings(
        settingsFile({}, '/system/settings.json'),
        settingsFile({}, '/system-defaults.json'),
        substitutedFile(
          brandSettings({
            name: '${PRODUCT_NAME}',
            logoPath: path.join(dir, 'missing.svg'),
          }),
          brandSettings({
            name: 'Repo Supplied Name',
            logoPath: path.join(dir, 'missing.svg'),
          }),
          '/settings.json',
        ),
        settingsFile({}, '/workspace/.qwen/settings.json'),
        true,
        new Set(),
      );
      const { brand, warnings } = resolveWebShellBrand(settings);
      expect(brand).toEqual({});
      expect(warnings).toHaveLength(2);
      expect(warnings?.join('\n')).toContain('environment placeholder');
      expect(warnings?.join('\n')).toContain('does not exist');
    });

    it('lets a literal at a higher layer override a placeholder below it', () => {
      // The placeholder layer wins by the same precedence a value wins by, so
      // a higher-layer literal simply masks it — no warning, literal used.
      // 日本語
      // プレースホルダーのレイヤーは値と同じ優先順位で勝つので、より上位のリテラル値はそれを単に覆い隠す —
      // 警告は出ず、リテラル値が使われる。
      const settings = new LoadedSettings(
        settingsFile({}, '/system/settings.json'),
        substitutedFile(
          brandSettings({ name: '${PRODUCT_NAME}' }),
          brandSettings({ name: 'Repo Supplied Name' }),
          '/system-defaults.json',
        ),
        settingsFile(brandSettings({ name: 'User Brand' }), '/settings.json'),
        settingsFile({}, '/workspace/.qwen/settings.json'),
        true,
        new Set(),
      );
      const { brand, warnings } = resolveWebShellBrand(settings);
      expect(brand).toEqual({ name: 'User Brand' });
      expect(warnings).toBeUndefined();
    });

    it('rejects a prefix-only xmlns binding with no default namespace', () => {
      // Inkscape emits `xmlns:svg` beside the real `xmlns`; on its own it does
      // not put the root element in the SVG namespace.
      // 日本語
      // Inkscape は本来の `xmlns` と並べて `xmlns:svg` を出力する。`xmlns:svg` だけでは、ルート要素
      // （接頭辞なしの <svg>）は SVG 名前空間に入らない。
      const file = writeLogo(
        '<svg xmlns:svg="http://www.w3.org/2000/svg" viewBox="0 0 8 8"/>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining('namespaced <svg>')]);
    });

    it.each([
      ['a system literal containing >', '<!DOCTYPE svg SYSTEM "a>b.dtd">\n'],
      ['a system literal containing [', '<!DOCTYPE svg SYSTEM "svg[1.dtd">\n'],
      [
        'an internal subset entity containing ]',
        '<!DOCTYPE svg [ <!ENTITY gt "]"> ]>\n',
      ],
    ])('accepts a DOCTYPE with %s', (_label, prolog) => {
      // Quoted literals and the internal-subset bracket may hold `>`, `[` and
      // `]`; the parser must not treat any of them as the end of the DOCTYPE.
      // 日本語
      // 引用符で囲まれたリテラルや内部サブセットの角かっこの中には `>`、`[`、`]` が含まれうる。
      // パーサーはそのどれも DOCTYPE の終わりとして扱ってはならない。
      const file = writeLogo(prolog + LOGO_SVG);
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    it('warns but accepts when the root has no viewBox or dimensions', () => {
      // The browser loads this image successfully — no error event — but
      // without a viewBox or explicit width+height it cannot scale the
      // artwork into the fixed sidebar box and may paint a blank mark. The
      // daemon's stderr is the only channel that can tell the operator, so
      // the logo is accepted with an advisory rather than rejected.
      // 日本語
      // ブラウザはこの画像の読み込みに成功する — error イベントは起きない — が、viewBox も明示的な
      // width+height もないので、固定サイズのサイドバー枠に合わせて拡大縮小できず、空白のマークを描く
      // 可能性がある。運用者に伝えられるのはデーモンの stderr だけなので、ロゴは拒否せず注意喚起付きで採用する。
      const file = writeLogo(
        '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="4" cy="4" r="4"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(brand.logoDataUri).toBeDefined();
      expect(warnings).toEqual([
        expect.stringContaining('no viewBox or width/height'),
      ]);
    });

    // 【補足】viewBox がなくても width と height が両方あれば拡大縮小できるので警告しない。
    it('does not warn when width and height stand in for a viewBox', () => {
      const file = writeLogo(
        '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle cx="4" cy="4" r="4"/></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: file }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    // 【補足】シンボリックリンクは、リンク先を後から差し替えて想定外のファイル（例: 秘密鍵）を読ませる
    // 攻撃に使えるため、リンク先が正しい SVG でも拒否する。ctx はテストコンテキストで、ctx.skip() で
    // 「スキップ」として報告できる。
    it('rejects a symlink, even one pointing at a valid SVG', (ctx) => {
      const target = writeLogo(LOGO_SVG);
      const link = path.join(dir, 'link.svg');
      try {
        fs.symlinkSync(target, link);
      } catch {
        // Reported as a skip rather than an early return: a silent `return`
        // would show as a pass on a platform without symlink privileges, and
        // the refusal guard this test pins could then be deleted undetected.
        // 日本語
        // 早期 return ではなくスキップとして報告する: 黙って `return` すると、シンボリックリンクを作る
        // 権限がないプラットフォーム（Windows など）では「成功」と表示され、このテストが固定している拒否処理が
        // 削除されても気付けなくなる。
        ctx.skip();
        return;
      }
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: link }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([
        expect.stringContaining('must not be a symlink'),
      ]);
    });

    // 【補足】ハードリンク（リンク数 nlink > 1）も、別の場所にある機密ファイルを指す手段になりうるので拒否する。
    it('reports a hard-linked logo distinctly from a non-regular file', (ctx) => {
      const target = writeLogo(LOGO_SVG);
      const link = path.join(dir, 'hard.svg');
      try {
        fs.linkSync(target, link);
      } catch {
        ctx.skip(); // Same reason as the symlink case above. （上のシンボリックリンクのケースと同じ理由）
        return;
      }
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: link }) }),
      );
      // The file *is* a regular file, so the message must say what actually
      // refused it — otherwise the operator debugs permissions and spelling.
      // 日本語
      // このファイルは「通常ファイル」*そのもの*なので、メッセージは実際に拒否した理由（ハードリンク）を
      // 言わなければならない — そうでないと、運用者は権限やファイル名の綴りを的外れに調べることになる。
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining('hard links')]);
    });

    it('refuses a file swapped between the lstat and the open', () => {
      // The fd identity re-check is the only thing that refuses a path whose
      // target was replaced (or hard-linked) after the pre-open guards ran.
      // Perturbing `ino` drives exactly that; deleting the re-check turns
      // this red — and it is also the last FIFO defence, since O_NONBLOCK
      // lets a read-only FIFO open succeed.
      // 日本語
      // ファイルディスクリプタ（fd）の同一性の再チェックは、事前ガード（lstat など）の実行後に対象が
      // 差し替えられた（またはハードリンクされた）パスを拒否できる唯一の仕組み。`ino`（inode 番号）を
      // ずらすことでまさにその状況を再現する。再チェックを削除するとこのテストは失敗する — さらにこれは
      // FIFO に対する最後の防御でもある。O_NONBLOCK により読み取り専用の FIFO の open が成功してしまうため。
      // 【補足】TOCTOU（Time-Of-Check to Time-Of-Use）: 「確認した時点」と「実際に使う時点」の間に
      // ファイルが入れ替えられる競合状態の脆弱性。open 後の fd に対して fstat し、事前の lstat 結果と
      // dev/ino が一致するかを比べることで防いでいる。
      const logoPath = writeLogo(LOGO_SVG);
      vi.mocked(fs.fstatSync).mockImplementationOnce(((fd: number) => {
        // Production stats both sides as BigIntStats and compares with a bare
        // `!==`, so a number-backed fake would trip `dev` first and never
        // reach the inode this test perturbs.
        // 日本語
        // 本番コードは両側を BigIntStats（bigint 型の数値を持つ stat 結果）で取得し、素の `!==` で比較する。
        // そのため number ベースの偽物だと、先に `dev` の比較で不一致になってしまい、このテストがずらしている
        // inode の比較まで到達しない。
        // 【補足】`1n` は BigInt リテラル。Object.create で同じプロトタイプを持つオブジェクトを作り、
        // 本物の値をコピーしてから ino だけを 1 増やしている。mockImplementationOnce なので次回以降の呼び出しは本物に戻る。
        const stat = fsActual.fstatSync(fd, { bigint: true });
        const fake = Object.create(
          Object.getPrototypeOf(stat),
        ) as fs.BigIntStats;
        Object.assign(fake, stat, { ino: stat.ino + 1n });
        return fake;
      }) as never);
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([
        expect.stringContaining('changed while it was being read'),
      ]);
    });

    it('refuses a FIFO swapped in after the pre-open stat guards', (ctx) => {
      // The route handler is fully synchronous on the daemon's single event
      // loop, so an `open(2)` on a FIFO with no writer would block the whole
      // daemon — O_NONBLOCK is what makes the open succeed and hands the
      // refusal to the fd identity re-check.
      // 日本語
      // ルートハンドラーはデーモンの単一イベントループ上で完全に同期的に動くので、書き手のいない FIFO に
      // 対する `open(2)` はデーモン全体をブロックしてしまう — O_NONBLOCK を付けることで open が成功し、
      // 拒否の判断が fd 同一性の再チェックへ引き継がれる。
      // 【補足】FIFO（名前付きパイプ）は通常ファイルのように見えるが、読むと書き手が現れるまで待たされる。
      if (process.platform === 'win32') {
        // FIFOs are a POSIX concept; the O_NONBLOCK defence this test pins
        // only exists there. A skip, not a silent pass — same discipline as
        // the link tests.
        // 日本語
        // FIFO は POSIX の概念で、このテストが固定する O_NONBLOCK の防御もそこにしか存在しない。
        // 黙って成功扱いにせずスキップする — リンクのテストと同じ方針。
        ctx.skip();
        return;
      }
      const fifoPath = path.join(dir, 'fifo.svg');
      try {
        execFileSync('mkfifo', [fifoPath]);
      } catch {
        ctx.skip(); // No mkfifo on this host. （このホストには mkfifo コマンドがない）
        return;
      }
      // Drive the post-swap state: the pre-open lstat reports a regular file,
      // so the guards pass and the open hits the FIFO. Production stats both
      // sides as BigIntStats and compares with a bare `!==`, so a
      // number-backed fake would trip `dev` first and the `!stat.isFile()`
      // arm this test exists to drive would never be evaluated.
      // 日本語
      // 差し替え後の状態を再現する: open 前の lstat は通常ファイルだと報告するので、各ガードを通過し、
      // open は FIFO に当たる。本番コードは両側を BigIntStats で取得して素の `!==` で比較するので、
      // number ベースの偽物だと先に `dev` で不一致となり、このテストが通したい `!stat.isFile()` の分岐が
      // 評価されなくなる。
      const regular = fsActual.lstatSync(writeLogo(LOGO_SVG), { bigint: true });
      vi.mocked(fs.lstatSync).mockImplementationOnce((() => regular) as never);
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath: fifoPath }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([
        expect.stringContaining('changed while it was being read'),
      ]);
    });

    it('opens the logo with O_NONBLOCK when the platform defines it', () => {
      // The FIFO case above cannot fail fast on its own: a blocked open(2)
      // wedges the vitest worker's event loop, so its timeout never fires and
      // CI burns the job limit with no test name in the log. Capturing the
      // flags the resolver passes gives the O_NONBLOCK bit a witness that
      // reds in milliseconds instead, and also runs where mkfifo cannot.
      // 日本語
      // 上の FIFO のケースはそれ単独では素早く失敗できない: open(2) がブロックすると vitest ワーカーの
      // イベントループごと固まるので、テストのタイムアウトも発火せず、CI はログにテスト名も出ないまま
      // ジョブの制限時間を使い切る。リゾルバーが渡すフラグを記録しておけば、O_NONBLOCK ビットの有無を
      // ミリ秒単位で失敗として検出でき、mkfifo が使えない環境でも実行できる。
      if (typeof fs.constants.O_NONBLOCK !== 'number') {
        // Windows defines neither O_NOFOLLOW nor O_NONBLOCK — the guard is
        // conditional by design, so there is nothing to assert here.
        // 日本語
        // Windows には O_NOFOLLOW も O_NONBLOCK も定義されていない — このガードは設計上条件付きなので、
        // ここで検証することは何もない。
        return;
      }
      const openSyncMock = vi.mocked(fs.openSync);
      const logoPath = writeLogo(LOGO_SVG);
      resolveWebShellBrand(makeSettings({ user: brandSettings({ logoPath }) }));
      expect(openSyncMock).toHaveBeenCalled();
      const flags = openSyncMock.mock.calls.map((call) => call[1] as number);
      expect(flags.some((f) => (f & fs.constants.O_NONBLOCK) !== 0)).toBe(true);
    });

    it('soft-fails a path that cannot be statted', () => {
      // The lstatSync throw branch: a permission error (or, on Windows, the
      // platform's mapping of a path-under-a-file) must keep the configured
      // name and report the published `is not readable` line, not blow up.
      // Mocked rather than a real ENOTDIR fixture because Windows lstat
      // reports that shape as no-entry instead of throwing.
      // 日本語
      // lstatSync が例外を投げる分岐: 権限エラー（または Windows ではファイルの下にあるパスへの対応付け）が
      // 起きても、設定済みの name は保持し、公開されている `is not readable` の行を報告すること。例外で
      // 落ちてはならない。実際の ENOTDIR のテストデータではなくモックを使うのは、Windows の lstat が
      // その形を例外ではなく「存在しない」として報告するため。
      const logoPath = writeLogo(LOGO_SVG);
      vi.mocked(fs.lstatSync).mockImplementationOnce((() => {
        const error = new Error('permission denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      }) as never);
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({
          user: brandSettings({ name: 'QiuQiu Code', logoPath }),
        }),
      );
      expect(brand).toEqual({ name: 'QiuQiu Code' });
      expect(warnings).toEqual([expect.stringContaining('is not readable')]);
    });

    // 【補足】realpathSync（シンボリックリンクを解決した実パスを得る）が ELOOP（リンクの循環）で失敗しても、
    // 例外にせずロゴだけを不採用にして 'is not resolvable' の警告を出す。
    it('soft-fails when the path cannot be resolved', () => {
      const logoPath = writeLogo(LOGO_SVG);
      vi.mocked(fs.realpathSync).mockImplementationOnce((() => {
        const error = new Error(
          'too many levels of symbolic links',
        ) as NodeJS.ErrnoException;
        error.code = 'ELOOP';
        throw error;
      }) as never);
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath }) }),
      );
      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining('is not resolvable')]);
    });

    // 【補足】'~/tilde-logo.svg' のような先頭のチルダをホームディレクトリに展開できることを確認する。
    // HOME / USERPROFILE を一時ディレクトリに書き換え、finally で必ず元に戻す（他テストへの影響を防ぐ）。
    it('expands a leading tilde against the home directory', (ctx) => {
      const previousHome = process.env['HOME'];
      const previousProfile = process.env['USERPROFILE'];
      process.env['HOME'] = dir;
      process.env['USERPROFILE'] = dir;
      try {
        if (os.homedir() !== path.normalize(dir)) {
          // Reported as a skip rather than an early return: a silent `return`
          // would show as a pass on a platform that resolves the home directory
          // from the password database instead of the environment.
          // 日本語
          // 早期 return ではなくスキップとして報告する: 黙って `return` すると、ホームディレクトリを環境変数ではなく
          // パスワードデータベースから解決するプラットフォームでは「成功」と表示されてしまう。
          ctx.skip();
          return;
        }
        writeLogo(LOGO_SVG, 'tilde-logo.svg');
        const { brand, warnings } = resolveWebShellBrand(
          makeSettings({
            user: brandSettings({ logoPath: '~/tilde-logo.svg' }),
          }),
        );
        expect(warnings).toBeUndefined();
        expect(brand.logoDataUri).toBeDefined();
      } finally {
        if (previousHome === undefined) delete process.env['HOME'];
        else process.env['HOME'] = previousHome;
        if (previousProfile === undefined) delete process.env['USERPROFILE'];
        else process.env['USERPROFILE'] = previousProfile;
      }
    });

    // 【補足】相対パスの logoPath は、カレントディレクトリではなく「その値を書いた settings.json のあるディレクトリ」
    // を基準に解決される（userPath を一時ディレクトリ内に設定して確認）。
    it('resolves a relative path against the settings file that declared it', () => {
      fs.mkdirSync(path.join(dir, 'brand'));
      fs.writeFileSync(path.join(dir, 'brand', 'logo.svg'), LOGO_SVG, 'utf-8');

      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({
          user: brandSettings({ logoPath: 'brand/logo.svg' }),
          userPath: path.join(dir, 'settings.json'),
        }),
      );

      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toBeDefined();
    });

    // 【補足】レイヤーにファイルパスがない（userPath: ''）と相対パスの基準が決まらないので拒否する。
    it('rejects a relative path whose settings layer has no owning file', () => {
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({
          user: brandSettings({ logoPath: 'brand/logo.svg' }),
          userPath: '',
        }),
      );

      expect(brand.logoDataUri).toBeUndefined();
      expect(warnings).toEqual([
        expect.stringContaining('no owning file directory'),
      ]);
    });

    it('accepts an SVG that contains script, because the client renders it as an image', () => {
      // The resolver passes bytes through: SVG loaded as an image cannot run
      // script, and the sidebar and the favicon both render the data URI
      // through an image context. The alarm for a renderer that ever INLINES
      // those bytes lives in the sidebar test (it asserts an img src and zero
      // script nodes in the document) — this test stays green by design then,
      // which is exactly why that other test exists.
      // 日本語
      // リゾルバーはバイト列をそのまま通す: 画像として読み込まれた SVG はスクリプトを実行できず、サイドバーも
      // ファビコンも data URI を画像コンテキスト（<img> など）で描画する。将来レンダラーがそのバイト列を
      // インライン展開してしまった場合の警報はサイドバー側のテストにある（img の src と、文書内の script ノードが
      // 0 個であることを検証している）— その場合でもこのテストは設計上成功し続けるので、だからこそ
      // あちらのテストが存在する。
      const logoPath = writeLogo(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><script>alert(1)</script></svg>',
      );
      const { brand, warnings } = resolveWebShellBrand(
        makeSettings({ user: brandSettings({ logoPath }) }),
      );
      expect(warnings).toBeUndefined();
      expect(brand.logoDataUri).toContain('data:image/svg+xml,');
    });
  });

  describe('TUI banner parity', () => {
    // The resolver's own comments and the schema description claim the name is
    // sanitized exactly like the TUI banner title — strip, fold, clamp at 80,
    // drop empty — but nothing joined the two implementations until this test.
    // `resolveCustomBanner` is that sanitizer's only other consumer, so if
    // either side drifts, this goes red.
    // 日本語
    // リゾルバー自身のコメントとスキーマの説明は「name は TUI バナーのタイトルとまったく同じように
    // サニタイズされる — 除去・畳み込み・80 文字で切り詰め・空なら捨てる」と主張しているが、このテストまで
    // 2 つの実装を結びつけるものは何もなかった。`resolveCustomBanner`（ui/utils/customBanner.ts）はその
    // サニタイザーの唯一の別の利用者なので、どちらかの実装がずれればこのテストが失敗する。
    it.each([
      ['plain', 'QiuQiu Code'],
      ['escape sequences and newlines', '\u001b[31mQiuQiu\u001b[0m\n\nCode'],
      ['over the 80 character cap', 'x'.repeat(120)],
      ['nothing but escape sequences', '\u001b[31m\u001b[0m'],
    ])('sanitizes %s identically to the TUI banner title', (_label, raw) => {
      const settings = makeSettings({
        user: {
          ui: { brand: { name: raw }, customBannerTitle: raw },
        } as Settings,
      });
      expect(resolveWebShellBrand(settings).brand.name).toBe(
        resolveCustomBanner(settings).title,
      );
    });
  });
});
