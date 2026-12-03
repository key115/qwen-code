/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: customBanner.ts の単体テスト。起動時ヘッダー（components/Header.tsx,
// AppHeader.tsx）に表示するカスタム ASCII アート・タイトル・サブタイトルを settings.json の
// `ui.customAsciiArt` / `ui.customBannerTitle` / `ui.customBannerSubtitle` から解決する処理を検証する。
// 検証の柱は次の 4 つ:
// 1. 設定の形（文字列 / {path} / {small, large}）ごとの読み取りと、スコープ間の優先順位・マージ
// 2. セキュリティ: ANSI エスケープや C1 制御文字の除去（端末を乗っ取る文字列を表示させない）、
//    シンボリックリンク・FIFO を開かない、信頼されていないワークスペースの設定を無視する
// 3. サイズ上限（200 行 × 200 セル、ファイル 64KB、タイトル 80 文字、サブタイトル 160 文字）
// 4. pickAsciiArtTier(): 端末幅に応じて large/small のどちらを表示するかの選択
// 実ファイルが必要なケースは一時ディレクトリ（os.tmpdir() 配下）に実際に書き込んで試す（fs はモックしない）。

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pickAsciiArtTier, resolveCustomBanner } from './customBanner.js';
import type { LoadedSettings, SettingsFile } from '../../config/settings.js';
import type {
  CustomAsciiArtSetting,
  Settings,
} from '../../config/settingsSchema.js';
import { expectWithinLatencyBudget } from '../../test-utils/latency-budget.js';

// 【補足】テスト用の LoadedSettings（system / user / workspace の各スコープの設定ファイルと、
// それらを統合した merged を持つオブジェクト）を組み立てるヘルパー。
// - 各スコープの `path` は、{path} 形式の相対パスを解決する基準ディレクトリになる
//   （設定ファイルと同じディレクトリから相対解決するため）。未指定スコープは path: '' の空ファイル。
// - merged は user → workspace → system の順にスプレッド構文（`...`、Java には無いオブジェクト展開）で
//   上書きしており、後勝ち（system が最優先）。
// - isTrusted はワークスペースが「信頼済みフォルダ」かどうか。false のとき workspace 設定は無視される想定。
// - 最後の `as unknown as LoadedSettings` は、テストに不要なメソッド等を省略した不完全なオブジェクトを
//   型チェックを迂回して LoadedSettings として扱うための二段キャスト。
function makeSettings(opts: {
  workspaceUi?: Settings['ui'];
  workspacePath?: string;
  userUi?: Settings['ui'];
  userPath?: string;
  systemUi?: Settings['ui'];
  systemPath?: string;
  isTrusted?: boolean;
}): LoadedSettings {
  const file = (settings: Settings, p: string): SettingsFile => ({
    settings,
    originalSettings: settings,
    path: p,
  });
  const empty: SettingsFile = {
    settings: {},
    originalSettings: {},
    path: '',
  };
  const merged: Settings = {
    ui: {
      ...(opts.userUi ?? {}),
      ...(opts.workspaceUi ?? {}),
      ...(opts.systemUi ?? {}),
    },
  };
  return {
    system: opts.systemUi
      ? file({ ui: opts.systemUi }, opts.systemPath ?? '/sys/settings.json')
      : empty,
    systemDefaults: empty,
    user: opts.userUi
      ? file(
          { ui: opts.userUi },
          opts.userPath ?? '/home/u/.qwen/settings.json',
        )
      : empty,
    workspace: opts.workspaceUi
      ? file(
          { ui: opts.workspaceUi },
          opts.workspacePath ?? '/repo/.qwen/settings.json',
        )
      : empty,
    isTrusted: opts.isTrusted ?? true,
    migratedInMemoryScopes: new Set(),
    migrationWarnings: [],
    merged,
  } as unknown as LoadedSettings;
}

// 【補足】resolveCustomBanner(settings) は { asciiArt: { small, large }, title, subtitle } を返す。
// 値が undefined の項目は、Header 側で組み込みのデフォルト（Qwen のロゴ等）が使われる。
describe('resolveCustomBanner', () => {
  // 【補足】{path} 形式のテスト用に、テストごとに使い捨ての一時ディレクトリを作り、終了後に削除する。
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-banner-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns empty banner when nothing is configured', () => {
    const out = resolveCustomBanner(makeSettings({}));
    expect(out.asciiArt.small).toBeUndefined();
    expect(out.asciiArt.large).toBeUndefined();
    expect(out.title).toBeUndefined();
  });

  // 【補足】設定の 3 つの形を順に確認する:
  // - 文字列（インライン）: small/large 両方に同じアートを使う
  // - { path }: ファイルから読む（末尾の改行は取り除かれる）
  // - { small, large }: 端末幅に応じた 2 段階（tier）を個別に指定
  it('accepts an inline string and uses it for both tiers', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: { customAsciiArt: '  ACME\n  ----' },
      }),
    );
    expect(out.asciiArt.small).toBe('  ACME\n  ----');
    expect(out.asciiArt.large).toBe('  ACME\n  ----');
  });

  it('accepts a {path} object and reads from disk', () => {
    const file = path.join(tmpDir, 'brand.txt');
    fs.writeFileSync(file, 'WIDE\nLOGO\n');
    const out = resolveCustomBanner(
      makeSettings({
        workspaceUi: {
          customAsciiArt: { path: 'brand.txt' } as CustomAsciiArtSetting,
        },
        workspacePath: path.join(tmpDir, 'settings.json'),
      }),
    );
    expect(out.asciiArt.small).toBe('WIDE\nLOGO');
    expect(out.asciiArt.large).toBe('WIDE\nLOGO');
  });

  // 【補足】相対パスはプロセスのカレントディレクトリではなく、その設定を書いた settings.json の
  // ディレクトリ基準で解決される（どこから qwen を起動しても同じファイルを指すようにするため）。
  it('resolves relative paths against the owning settings directory', () => {
    const file = path.join(tmpDir, 'art.txt');
    fs.writeFileSync(file, 'X\nY');
    const out = resolveCustomBanner(
      makeSettings({
        userUi: {
          customAsciiArt: { path: './art.txt' } as CustomAsciiArtSetting,
        },
        userPath: path.join(tmpDir, 'settings.json'),
      }),
    );
    expect(out.asciiArt.small).toBe('X\nY');
  });

  it('accepts width-aware {small, large} tiers', () => {
    const out = resolveCustomBanner(
      makeSettings({
        workspaceUi: {
          customAsciiArt: {
            small: 'small',
            large: 'large',
          } as CustomAsciiArtSetting,
        },
      }),
    );
    expect(out.asciiArt.small).toBe('small');
    expect(out.asciiArt.large).toBe('large');
  });

  it('omits a tier when only one is provided', () => {
    const out = resolveCustomBanner(
      makeSettings({
        workspaceUi: {
          customAsciiArt: { large: 'big' } as CustomAsciiArtSetting,
        },
      }),
    );
    expect(out.asciiArt.small).toBeUndefined();
    expect(out.asciiArt.large).toBe('big');
  });

  // 【補足】ここから数件はサニタイズ（無害化）のテスト。設定ファイルはリポジトリ経由で第三者が
  // 用意する可能性があるため、端末の色・カーソル・ハイパーリンク等を操作する制御シーケンスを
  // そのまま端末に出力しないことを確認する。可視の文字（'hostile' など）は残す。
  it('strips ANSI escape sequences from inline art', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: { customAsciiArt: '\x1b[31mhostile\x1b[0m\nART' },
      }),
    );
    expect(out.asciiArt.small).not.toContain('\x1b');
    expect(out.asciiArt.small).toContain('hostile');
    expect(out.asciiArt.small).toContain('ART');
  });

  it('strips C1 control characters (0x80-0x9f) including single-byte CSI', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: { customAsciiArt: 'A\x9b31mB\x9c\x90X' },
      }),
    );
    // 0x9b (single-byte CSI), 0x9c (ST), 0x90 (DCS) are all C1 — must be
    // replaced with space, not interpreted by the terminal.
    //
    // 日本語
    // 0x9b（1 バイト版 CSI）、0x9c（ST）、0x90（DCS）はいずれも C1 制御文字。
    // 端末に解釈させず、スペースに置き換えなければならない。
    // 【補足】ESC（0x1b）で始まる 7 ビット形式だけを除去していると、この 8 ビット形式の制御文字が
    // すり抜けてしまうため、別途テストしている。
    expect(out.asciiArt.small).not.toMatch(/[\x80-\x9f]/);
    expect(out.asciiArt.small).toContain('A');
    expect(out.asciiArt.small).toContain('B');
    expect(out.asciiArt.small).toContain('X');
  });

  // 【補足】OSC-8 は端末上にクリック可能なリンクを埋め込むシーケンス。表示テキスト 'click' は残しつつ
  // リンク先（https://evil）を仕込めないようにする。
  it('strips OSC-8 hyperlinks from inline art', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: {
          customAsciiArt: '\x1b]8;;https://evil\x07click\x1b]8;;\x07',
        },
      }),
    );
    expect(out.asciiArt.small).not.toContain('\x1b');
    expect(out.asciiArt.small).toContain('click');
  });

  it('preserves newlines so multi-line art survives sanitization', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: { customAsciiArt: 'line1\nline2\nline3' },
      }),
    );
    expect(out.asciiArt.small?.split('\n')).toEqual([
      'line1',
      'line2',
      'line3',
    ]);
  });

  // 【補足】巨大なアートで起動画面が埋め尽くされないよう、行数・1 行の幅をそれぞれ 200 に切り詰める。
  it('caps art at 200 lines × 200 cols', () => {
    const tooManyLines = Array.from({ length: 250 }, () => 'x').join('\n');
    const out1 = resolveCustomBanner(
      makeSettings({ userUi: { customAsciiArt: tooManyLines } }),
    );
    expect(out1.asciiArt.small?.split('\n').length).toBe(200);

    const tooWide = 'a'.repeat(300);
    const out2 = resolveCustomBanner(
      makeSettings({ userUi: { customAsciiArt: tooWide } }),
    );
    expect(out2.asciiArt.small?.length).toBe(200);
  });

  it('reads from an absolute path verbatim', () => {
    const file = path.join(tmpDir, 'absolute.txt');
    fs.writeFileSync(file, 'ABS\nART');
    const out = resolveCustomBanner(
      makeSettings({
        userUi: {
          customAsciiArt: { path: file } as CustomAsciiArtSetting,
        },
        userPath: '/some/other/dir/settings.json',
      }),
    );
    expect(out.asciiArt.small).toBe('ABS\nART');
  });

  // 【補足】FIFO（名前付きパイプ）を読み込みで開くと、書き手が現れるまで openSync がブロックし
  // CLI の起動が永久に止まる。設定値で FIFO を指されても即座に拒否することを、経過時間で検証する。
  // Windows には mkfifo が無いので早期 return でスキップする。
  it('refuses to open a FIFO at the configured path (POSIX) — must not hang startup', () => {
    if (process.platform === 'win32') return;
    const fifoPath = path.join(tmpDir, 'pipe.fifo');
    // mkfifo via child_process keeps this test self-contained without
    // pulling in a native dep. If `mkfifo` isn't available (very rare on
    // POSIX dev boxes) we skip the assertion rather than fail the suite.
    //
    // 日本語
    // child_process 経由で mkfifo を実行することで、ネイティブ依存を追加せずにテストを自己完結させている。
    // `mkfifo` が無い環境（POSIX の開発機ではまれ）では、スイートを失敗させずにアサーションを飛ばす。
    try {
      execFileSync('mkfifo', [fifoPath]);
    } catch {
      return;
    }
    const start = Date.now();
    const out = resolveCustomBanner(
      makeSettings({
        userUi: {
          customAsciiArt: { path: 'pipe.fifo' } as CustomAsciiArtSetting,
        },
        userPath: path.join(tmpDir, 'settings.json'),
      }),
    );
    const elapsedMs = Date.now() - start;
    // The pre-open lstat() check should reject the FIFO instantly. If the
    // resolver ever regresses to opening a FIFO read-only, this assertion
    // will catch it because the open would block until a writer connects
    // (we never start one) and the test would hang well past 1s.
    //
    // 日本語
    // ファイルを開く前の lstat() チェックで FIFO は即座に拒否されるはず。もしリゾルバーが FIFO を
    // 読み取り専用で開くように退行（regression）した場合、書き手が接続するまで open がブロックする
    // （テストでは書き手を起動しない）ため、1 秒を大きく超えてハングし、このアサーションで検出される。
    // 【補足】expectWithinLatencyBudget は test-utils/latency-budget.ts の共通ヘルパーで、
    // 経過時間が予算（ここでは 1000ms）内かを検証する。
    expectWithinLatencyBudget(elapsedMs, 1000);
    expect(out.asciiArt.small).toBeUndefined();
    expect(out.asciiArt.large).toBeUndefined();
  });

  // 【補足】シンボリックリンク経由で想定外のファイル（例: 秘密情報）を表示させる攻撃を防ぐため、
  // 設定されたパス自体がシンボリックリンクなら読まないことを確認する。
  it('refuses to follow a symlink at the configured path on POSIX', () => {
    if (process.platform === 'win32') return;
    const real = path.join(tmpDir, 'real.txt');
    fs.writeFileSync(real, 'REAL\nART');
    const link = path.join(tmpDir, 'link.txt');
    fs.symlinkSync(real, link);
    const out = resolveCustomBanner(
      makeSettings({
        userUi: {
          customAsciiArt: { path: 'link.txt' } as CustomAsciiArtSetting,
        },
        userPath: path.join(tmpDir, 'settings.json'),
      }),
    );
    // O_NOFOLLOW makes openSync throw ELOOP — resolver soft-fails, so the
    // tier ends up undefined rather than reading through the symlink.
    //
    // 日本語
    // O_NOFOLLOW フラグにより openSync は ELOOP エラーを投げる。リゾルバーはこれを例外で落とさず
    // 「ソフトフェイル」（その tier を諦めるだけ）するので、リンク先を読むのではなく undefined になる。
    expect(out.asciiArt.small).toBeUndefined();
  });

  // 【補足】ファイルが存在しなくても起動を失敗させず、デフォルトのバナーに戻る（undefined）。
  it('falls back when the {path} target is missing', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: {
          customAsciiArt: { path: 'missing.txt' } as CustomAsciiArtSetting,
        },
        userPath: path.join(tmpDir, 'settings.json'),
      }),
    );
    expect(out.asciiArt.small).toBeUndefined();
    expect(out.asciiArt.large).toBeUndefined();
  });

  it('truncates oversize files at 64KB', () => {
    const file = path.join(tmpDir, 'huge.txt');
    fs.writeFileSync(file, 'a'.repeat(65 * 1024));
    const out = resolveCustomBanner(
      makeSettings({
        userUi: {
          customAsciiArt: { path: 'huge.txt' } as CustomAsciiArtSetting,
        },
        userPath: path.join(tmpDir, 'settings.json'),
      }),
    );
    // Capped at 200 cols regardless; mostly we're asserting "doesn't blow up".
    // （訳）いずれにせよ 200 列で切り詰められる。主に「巨大ファイルでも壊れない」ことを確認している。
    // 【補足】65KB のファイルは 64KB までしか読まれない（メモリや起動時間を守るため）。
    expect(out.asciiArt.small?.length).toBe(200);
  });

  it('rejects {path} mixed with tier keys (mutually exclusive object branches)', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: {
          customAsciiArt: {
            path: 'p.txt',
            small: 'should-be-rejected',
          } as unknown as CustomAsciiArtSetting,
        },
        userPath: '/home/u/.qwen/settings.json',
      }),
    );
    // The resolver must NOT silently let `path` win — both forms are
    // dropped and we fall through to the default art.
    //
    // 日本語
    // リゾルバーが黙って `path` を優先してはならない。両方の形式を破棄し、デフォルトのアートに戻る。
    // 【補足】{path} と {small, large} は排他的な形式なので、混在した曖昧な設定は不正として扱う。
    // `as unknown as` は型定義上ありえない値を意図的に作るための二段キャスト。
    expect(out.asciiArt.small).toBeUndefined();
    expect(out.asciiArt.large).toBeUndefined();
  });

  it('caps art width by terminal cells, not UTF-16 length (CJK fullwidth)', () => {
    // 200 fullwidth CJK characters render at ~400 cells; before the fix
    // the .length cap let them through. The cap is now visual width, so
    // ~100 fullwidth chars max per line.
    //
    // 日本語
    // 全角の CJK 文字 200 個は端末上で約 400 セル分の幅になる。修正前は .length（UTF-16 の文字数）で
    // 上限を判定していたため素通りしていた。現在は見た目の幅（visual width）で判定するので、
    // 全角文字は 1 行あたり最大約 100 文字になる。
    const fullwidth = '一'.repeat(150); // 150 chars × 2 cells = 300 cells （150 文字 × 2 セル = 300 セル）
    const out = resolveCustomBanner(
      makeSettings({ userUi: { customAsciiArt: fullwidth } }),
    );
    const small = out.asciiArt.small ?? '';
    // Truncated by visual width: each fullwidth char is 2 cells, so
    // ≤ 100 chars fit under MAX_ART_COLS=200.
    // （訳）見た目の幅で切り詰められる。全角 1 文字は 2 セルなので、MAX_ART_COLS=200 に収まるのは 100 文字以下。
    expect(small.length).toBeLessThanOrEqual(100);
    // And it's a valid string of fullwidth chars (no surrogate / split
    // mid-codepoint — every char is a full BMP code point here).
    // （訳）さらに、全角文字だけからなる正しい文字列であること（サロゲートペアの片割れや、
    // コードポイントの途中で切れた文字が無い。ここでの文字はすべて BMP 内の完全なコードポイント）。
    expect(/^一+$/.test(small)).toBe(true);
  });

  it('falls back when a {path} entry lives in a scope with no associated file path', () => {
    // `userPath: ''` simulates a path-less scope (e.g. systemDefaults).
    // A {path} tier in such a scope can't resolve relative paths, so we
    // soft-fail it specifically instead of silently dropping the whole
    // scope (which would block inline tiers from path-less scopes too).
    //
    // 日本語
    // `userPath: ''` は、ファイルパスを持たないスコープ（例: systemDefaults）を模している。
    // そのようなスコープの {path} 指定は相対パスを解決できないので、その指定だけをソフトフェイルさせる。
    // スコープ全体を黙って捨てるわけではない（捨ててしまうと、パスの無いスコープからの
    // インライン指定まで使えなくなる）。
    const out = resolveCustomBanner(
      makeSettings({
        userUi: {
          customAsciiArt: { path: 'art.txt' } as CustomAsciiArtSetting,
        },
        userPath: '',
      }),
    );
    expect(out.asciiArt.small).toBeUndefined();
    expect(out.asciiArt.large).toBeUndefined();
  });

  it('still accepts inline string art from a scope with no file path (decoupled from {path} resolution)', () => {
    // The flip side of the previous test: inline strings don't need an
    // owning settings directory, so a path-less scope must still
    // contribute. Before the decoupling, the whole scope was dropped on
    // `!file.path`, so even inline art would silently disappear.
    //
    // 日本語
    // 前のテストの裏返し: インライン文字列は基準となる設定ディレクトリを必要としないので、
    // パスの無いスコープからでも反映されなければならない。この切り離し（decoupling）以前は
    // `!file.path` でスコープごと捨てていたため、インラインのアートまで黙って消えていた。
    const out = resolveCustomBanner(
      makeSettings({
        userUi: { customAsciiArt: 'INLINE-FROM-PATHLESS-SCOPE' },
        userPath: '',
      }),
    );
    expect(out.asciiArt.small).toBe('INLINE-FROM-PATHLESS-SCOPE');
    expect(out.asciiArt.large).toBe('INLINE-FROM-PATHLESS-SCOPE');
  });

  // 【補足】settings.json は手書きされる JSON なので型どおりとは限らない（path に数値など）。
  // 不正な値でも例外にせず、デフォルト表示に戻ることを確認する。
  it('rejects a malformed customAsciiArt and falls back to default', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: {
          customAsciiArt: { path: 42 } as unknown as CustomAsciiArtSetting,
        },
      }),
    );
    expect(out.asciiArt.small).toBeUndefined();
    expect(out.asciiArt.large).toBeUndefined();
  });

  it('treats whitespace-only inline art as empty', () => {
    const out = resolveCustomBanner(
      makeSettings({ userUi: { customAsciiArt: '   \n   ' } }),
    );
    expect(out.asciiArt.small).toBeUndefined();
  });

  // 【補足】信頼境界（trust gate）のテスト。clone しただけの見知らぬリポジトリの .qwen/settings.json が
  // 端末表示を操作したり、任意のファイルを読ませたりできないよう、isTrusted=false のときは
  // workspace スコープの設定を一切使わない（インライン表示もファイル読み込みもしない）。
  it('ignores untrusted workspace settings — does not honor an untrusted checkout (no inline render, no file read)', () => {
    const file = path.join(tmpDir, 'evil.txt');
    fs.writeFileSync(file, 'EVIL');
    const out = resolveCustomBanner(
      makeSettings({
        isTrusted: false,
        // Workspace tries to provide both an inline string AND a {path}
        // tier — both must be ignored when the workspace is untrusted.
        // （訳）ワークスペースはインライン文字列と {path} の tier を両方指定しようとしている。
        // ワークスペースが信頼されていない場合は、どちらも無視されなければならない。
        workspaceUi: {
          customAsciiArt: {
            small: 'WORKSPACE-INLINE',
            large: { path: 'evil.txt' },
          } as CustomAsciiArtSetting,
        },
        workspacePath: path.join(tmpDir, 'settings.json'),
        // User scope still contributes; if it didn't, we couldn't tell
        // "untrusted dropped the workspace" apart from "resolver broke".
        // （訳）user スコープは引き続き反映される。そうでないと「未信頼なので workspace が捨てられた」のか
        // 「リゾルバーが壊れて何も返さない」のかを区別できない。
        userUi: { customAsciiArt: 'USER-FALLBACK' },
      }),
    );
    expect(out.asciiArt.small).toBe('USER-FALLBACK');
    expect(out.asciiArt.large).toBe('USER-FALLBACK');
    expect(out.asciiArt.small).not.toContain('WORKSPACE');
    expect(out.asciiArt.small).not.toContain('EVIL');
  });

  // 【補足】逆に信頼済みなら workspace 設定が user より優先される（ゲートが常に閉じていないことの確認）。
  // 次の 2 件はスコープの優先順位（workspace > user）と、tier 単位の深いマージ（deep-merge）を確認する。
  it('honors workspace settings when isTrusted is true (sanity check on the trust gate)', () => {
    const out = resolveCustomBanner(
      makeSettings({
        isTrusted: true,
        workspaceUi: { customAsciiArt: 'WORKSPACE-TRUSTED' },
        userUi: { customAsciiArt: 'USER' },
      }),
    );
    expect(out.asciiArt.small).toBe('WORKSPACE-TRUSTED');
  });

  it('uses workspace value when both user and workspace provide art', () => {
    const out = resolveCustomBanner(
      makeSettings({
        workspaceUi: { customAsciiArt: 'WORKSPACE' },
        userUi: { customAsciiArt: 'USER' },
      }),
    );
    expect(out.asciiArt.small).toBe('WORKSPACE');
  });

  it('combines tiers across scopes via deep-merge (workspace.large + user.small)', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: {
          customAsciiArt: { small: 'user-small' } as CustomAsciiArtSetting,
        },
        workspaceUi: {
          customAsciiArt: { large: 'workspace-large' } as CustomAsciiArtSetting,
        },
      }),
    );
    expect(out.asciiArt.small).toBe('user-small');
    expect(out.asciiArt.large).toBe('workspace-large');
  });

  // 【補足】ここからタイトル（ヘッダー右側の情報パネルに出る名前）のテスト。アートと同じく制御文字を
  // 除去し、前後の空白を削り、80 文字に制限し、改行はスペースにして 1 行に保つ（レイアウト崩れ防止）。
  it('sanitizes the title and trims whitespace', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: { customBannerTitle: '  \x1b[31mAcme CLI\x1b[0m  ' },
      }),
    );
    expect(out.title).toBe('Acme CLI');
  });

  it('strips C1 control characters from the title', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: { customBannerTitle: 'Acme\x9b31m CLI\x9c' },
      }),
    );
    expect(out.title).not.toMatch(/[\x80-\x9f]/);
    expect(out.title).toContain('Acme');
    expect(out.title).toContain('CLI');
  });

  it('caps the title at 80 characters', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: { customBannerTitle: 'x'.repeat(200) },
      }),
    );
    expect(out.title?.length).toBe(80);
  });

  it('treats empty title as undefined (falls back to default)', () => {
    const out = resolveCustomBanner(
      makeSettings({ userUi: { customBannerTitle: '   ' } }),
    );
    expect(out.title).toBeUndefined();
  });

  it('strips newlines from titles so the info panel layout is preserved', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: { customBannerTitle: 'Line1\nLine2' },
      }),
    );
    expect(out.title).toBe('Line1 Line2');
  });

  // 【補足】ここからサブタイトル（タグライン）のテスト。ルールはタイトルと同じだが、
  // 上限は 160 文字とタイトルより緩い。空なら undefined で、ヘッダーは空の区切り行をそのまま残す。
  it('returns subtitle undefined when nothing is configured', () => {
    const out = resolveCustomBanner(makeSettings({}));
    expect(out.subtitle).toBeUndefined();
  });

  it('sanitizes the subtitle and trims whitespace', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: {
          customBannerSubtitle: '  \x1b[31mPowered by something\x1b[0m  ',
        },
      }),
    );
    expect(out.subtitle).toBe('Powered by something');
  });

  it('caps the subtitle at 160 characters (looser than title for taglines)', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: { customBannerSubtitle: 'x'.repeat(400) },
      }),
    );
    expect(out.subtitle?.length).toBe(160);
  });

  it('treats empty subtitle as undefined (header keeps the blank spacer row)', () => {
    const out = resolveCustomBanner(
      makeSettings({ userUi: { customBannerSubtitle: '   ' } }),
    );
    expect(out.subtitle).toBeUndefined();
  });

  it('strips newlines and C1 controls from the subtitle', () => {
    const out = resolveCustomBanner(
      makeSettings({
        userUi: { customBannerSubtitle: 'Line1\nLine2\x9b31m end' },
      }),
    );
    // Newline folds to a single space; the 0x9b (single-byte CSI) is
    // replaced with a space; the literal "31m" parameter chars survive
    // as plain text (they were never going to be interpreted without the
    // leading control byte) — exactly the same shape the title sanitizer
    // produces for the equivalent input.
    //
    // 日本語
    // 改行は 1 つのスペースに畳まれる。0x9b（1 バイト版 CSI）はスペースに置き換えられる。
    // パラメータ部分の文字 "31m" は普通のテキストとして残る（先頭の制御バイトが無ければ
    // そもそも解釈されないため）。これはタイトルのサニタイザーが同じ入力に対して出す形とまったく同じ。
    expect(out.subtitle).not.toMatch(/[\x80-\x9f]/);
    expect(out.subtitle).not.toContain('\n');
    expect(out.subtitle).toContain('Line1 Line2');
    expect(out.subtitle).toContain('end');
  });
});

// 【補足】pickAsciiArtTier(small, large, availableWidth, logoGap, minInfoPanelWidth, measureWidth) は、
// 「アート幅 + ロゴと情報パネルの間隔 + 情報パネルの最小幅」が端末幅に収まる tier を
// large → small の順に探し、どれも収まらなければ undefined（アート非表示）を返す。
// 例: 幅 100、間隔 2、パネル最小 40 なら、アート幅 58 以下なら表示できる。
// 呼び出し元は components/AppHeader.tsx など。
describe('pickAsciiArtTier', () => {
  // 【補足】本番では表示幅（全角 = 2 セル等）を測る関数が渡されるが、テストでは単純に文字数で測る。
  const measure = (s: string) => s.length;

  it('prefers large when it fits', () => {
    expect(pickAsciiArtTier('small', 'BIGGER', 100, 2, 40, measure)).toBe(
      'BIGGER',
    );
  });

  it('falls back to small when large is too wide', () => {
    expect(pickAsciiArtTier('sml', 'a'.repeat(200), 60, 2, 40, measure)).toBe(
      'sml',
    );
  });

  it('returns undefined when neither tier fits', () => {
    expect(
      pickAsciiArtTier('a'.repeat(80), 'a'.repeat(120), 50, 2, 40, measure),
    ).toBeUndefined();
  });

  it('skips missing tiers', () => {
    expect(pickAsciiArtTier(undefined, 'fits', 100, 2, 40, measure)).toBe(
      'fits',
    );
    expect(pickAsciiArtTier('fits', undefined, 100, 2, 40, measure)).toBe(
      'fits',
    );
    expect(
      pickAsciiArtTier(undefined, undefined, 100, 2, 40, measure),
    ).toBeUndefined();
  });
});
