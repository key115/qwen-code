// 【補足】このファイルの役割: ./paths.ts（チャネル系パッケージ共通のパス解決ユーティリティ）の単体テスト。
// 対象は ~ 展開と絶対パス化（resolvePath）、グローバル設定ディレクトリ（getGlobalQwenDir: QWEN_HOME または ~/.qwen）、
// ワークスペースパスの正規化（canonicalizeWorkspacePath）とそこから導くスコープ用ディレクトリ名（getWorkspaceScopeDirName）。
// スコープ名は channel-events.ts や各チャネルの *state.ts の保存先に使われるため、同じディレクトリの別表記
// （シンボリックリンク・末尾の区切り文字・`..`）が別の保存先にならないことが重要。
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  canonicalizeWorkspacePath,
  getGlobalQwenDir,
  getWorkspaceScopeDirName,
  resolvePath,
} from './paths.js';

// 【補足】環境変数 QWEN_HOME の各種表記（未設定・絶対パス・相対パス・~/・~\・~ 単体）から
// 設定ディレクトリが正しく決まることを検証する。テストごとに process.env を書き換えるため、
// afterEach で元の値に戻す（未設定だった場合は delete する）。
describe('channels/base paths – getGlobalQwenDir', () => {
  const originalEnv = process.env['QWEN_HOME'];

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env['QWEN_HOME'] = originalEnv;
    } else {
      delete process.env['QWEN_HOME'];
    }
  });

  it('defaults to ~/.qwen when QWEN_HOME is not set', () => {
    delete process.env['QWEN_HOME'];
    expect(getGlobalQwenDir()).toBe(path.join(os.homedir(), '.qwen'));
  });

  it('uses QWEN_HOME when set to absolute path', () => {
    const configDir = path.resolve('/tmp/custom-qwen');
    process.env['QWEN_HOME'] = configDir;
    expect(getGlobalQwenDir()).toBe(configDir);
  });

  it('resolves relative QWEN_HOME against process.cwd', () => {
    process.env['QWEN_HOME'] = 'relative/config';
    expect(getGlobalQwenDir()).toBe(path.resolve('relative/config'));
  });

  it('expands tilde (~/x) in QWEN_HOME', () => {
    process.env['QWEN_HOME'] = '~/custom-qwen';
    expect(getGlobalQwenDir()).toBe(path.join(os.homedir(), 'custom-qwen'));
  });

  it('expands Windows-style tilde (~\\x) in QWEN_HOME', () => {
    process.env['QWEN_HOME'] = '~\\custom-qwen';
    expect(getGlobalQwenDir()).toBe(path.join(os.homedir(), 'custom-qwen'));
  });

  it('treats bare tilde (~) as home directory', () => {
    process.env['QWEN_HOME'] = '~';
    expect(getGlobalQwenDir()).toBe(path.normalize(os.homedir()));
  });
});

// 【補足】resolvePath() が絶対パスはそのまま、~ / ~/x / ~\x はホームディレクトリ基準、相対パスは
// カレントディレクトリ基準の絶対パスにすることを検証する（packages/core の Storage.resolvePath() と同じ挙動）。
describe('channels/base paths – resolvePath', () => {
  it('returns absolute paths unchanged', () => {
    const abs = path.resolve('/tmp/x');
    expect(resolvePath(abs)).toBe(abs);
  });

  it('expands bare tilde (~) to home directory', () => {
    expect(resolvePath('~')).toBe(path.normalize(os.homedir()));
  });

  it('expands POSIX-style tilde (~/x)', () => {
    expect(resolvePath('~/xomo')).toBe(path.join(os.homedir(), 'xomo'));
  });

  it('expands Windows-style tilde (~\\x)', () => {
    expect(resolvePath('~\\xomo')).toBe(path.join(os.homedir(), 'xomo'));
  });

  it('resolves relative paths against process.cwd', () => {
    expect(resolvePath('relative/dir')).toBe(path.resolve('relative/dir'));
  });
});

describe('canonicalizeWorkspacePath', () => {
  // Regression for the #7065 review finding: scope identity must follow the
  // repo's workspace-canonicalization contract (realpath after resolve), so
  // symlinked spellings of the same directory — e.g. macOS `/tmp/ws` vs
  // `/private/tmp/ws` — address the same store from the worker and the CLI.
  //
  // 日本語
  // #7065 のレビュー指摘に対する回帰テスト: スコープの同一性は、リポジトリのワークスペース正規化の契約
  // （resolve の後に realpath）に従わなければならない。そうすれば、同じディレクトリのシンボリックリンク経由の
  // 表記（例: macOS の `/tmp/ws` と `/private/tmp/ws`）でも、ワーカーと CLI が同じ保存先を参照する。
  // 【補足】一時ディレクトリへのシンボリックリンクを実際に作り、リンク側と実体側で正規化結果・スコープ名が
  // 一致することを確認する。finally でリンクとディレクトリを必ず削除する。
  it('collapses a symlinked spelling to the same scope as the real path', () => {
    const real = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ws-'));
    const link = `${real}-link`;
    fs.symlinkSync(real, link);
    try {
      expect(canonicalizeWorkspacePath(link)).toBe(
        canonicalizeWorkspacePath(real),
      );
      expect(getWorkspaceScopeDirName(link)).toBe(
        getWorkspaceScopeDirName(real),
      );
    } finally {
      fs.unlinkSync(link);
      fs.rmSync(real, { recursive: true, force: true });
    }
  });

  it('collapses trailing-separator and dot-dot spellings of a nonexistent path', () => {
    // The realpath step cannot help for paths that do not exist on disk, so
    // the resolved fallback itself must canonicalize equivalent spellings.
    // ディスク上に存在しないパスには realpath の手順が役に立たないので、resolve した結果による代替経路
    // （フォールバック）自体が、同等の表記（末尾の区切り文字、`..` を含む表記）を正規化しなければならない。
    const missing = path.join(os.tmpdir(), 'qwen-scope-missing-norm');
    expect(getWorkspaceScopeDirName(`${missing}${path.sep}`)).toBe(
      getWorkspaceScopeDirName(missing),
    );
    expect(
      getWorkspaceScopeDirName(
        path.join(missing, '..', 'qwen-scope-missing-norm'),
      ),
    ).toBe(getWorkspaceScopeDirName(missing));
  });

  // 【補足】存在しないパス（realpath が ENOENT で失敗する）でも例外にせず、resolvePath の結果をそのまま使うことを検証。
  // まだ作られていないワークスペースでもスコープ名を計算できるようにするため。
  it('keeps the resolved spelling for a path that does not exist (ENOENT fallback)', () => {
    const missing = path.join(os.tmpdir(), 'qwen-scope-missing', 'nested');
    expect(canonicalizeWorkspacePath(missing)).toBe(resolvePath(missing));
    // The scope name of a nonexistent path is exactly the one computed from
    // its resolved spelling — the realpath step degrades to a no-op.
    // 存在しないパスのスコープ名は、その resolve 後の表記から計算したものとまったく同じになる
    // — realpath の手順は何もしない処理に退化する。
    expect(getWorkspaceScopeDirName(missing)).toBe(
      getWorkspaceScopeDirName(resolvePath(missing)),
    );
  });
});
