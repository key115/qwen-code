/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import {
  getGlobalQwenDir,
  getRuntimeBaseDir,
  resetEnvBootstrapForTesting,
} from './paths.js';

// 【補足】このファイルの役割:
// - paths.ts の getGlobalQwenDir()（Qwen のホーム。既定 ~/.qwen）と getRuntimeBaseDir()（ロックファイル等の置き場）が、
//   CLI と同じ規則でディレクトリを決めることを検証する。CLI と拡張で場所がずれると、IDE 連携のロックファイルや
//   セッション履歴を互いに見つけられなくなるため、この規則の回帰テストは重要。
// - 決定規則（優先度の高い順）:
//   1. 実際の環境変数 QWEN_RUNTIME_DIR / QWEN_HOME
//   2. .env ファイル（~/.qwen/.env → ~/.env → 見つかった QWEN_HOME 配下の .env）から補った値
//   3. 既定値 ~/.qwen
//   いずれもチルダ（~）展開と、相対パスのカレントディレクトリ基準での絶対パス化を行う。
// - process.env を直接書き換えるテストなので、各 describe の beforeEach/afterEach で必ず退避・復元している。

/**
 * Each test gets a clean temp homedir (no `.env` files), so the lazy
 * `bootstrapHomeEnvOverrides()` becomes a no-op unless the test explicitly
 * writes `.env` content into the mocked home. ESM bans spying on `os.homedir`,
 * so we redirect via the underlying `HOME` / `USERPROFILE` env vars.
 *
 * 日本語
 * 各テストは .env ファイルの無いまっさらな一時ホームディレクトリを使う。そのため、遅延実行される
 * `bootstrapHomeEnvOverrides()` は、テストが偽のホームに明示的に .env を書かない限り何もしない。
 * ESM ではモジュールの export（`os.homedir`）を spy で差し替えられないため、その元になる
 * 環境変数 `HOME` / `USERPROFILE`（Windows 用）を書き換えて os.homedir() の戻り値を誘導している。
 * 【補足】戻り値の cleanup() で環境変数を元に戻し、一時ディレクトリを削除する。
 * fs.realpathSync() で実パスに直すのは、macOS の /tmp → /private/tmp のようなシンボリックリンク差で
 * 期待値と比較がずれるのを防ぐため（【推測】）。
 */
function withCleanHome() {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-paths-test-'));
  const realHome = fs.realpathSync(tempHome);
  const originalHomeEnv = process.env['HOME'];
  const originalUserProfile = process.env['USERPROFILE'];
  process.env['HOME'] = realHome;
  process.env['USERPROFILE'] = realHome;
  return {
    tempHome: realHome,
    cleanup: () => {
      if (originalHomeEnv !== undefined) {
        process.env['HOME'] = originalHomeEnv;
      } else {
        delete process.env['HOME'];
      }
      if (originalUserProfile !== undefined) {
        process.env['USERPROFILE'] = originalUserProfile;
      } else {
        delete process.env['USERPROFILE'];
      }
      fs.rmSync(realHome, { recursive: true, force: true });
    },
  };
}

// 【補足】Qwen のホームディレクトリの決め方（QWEN_HOME 環境変数とチルダ展開・相対パス解決）を検証する。
describe('vscode-ide-companion paths – getGlobalQwenDir', () => {
  const originalEnv = process.env['QWEN_HOME'];
  let home: ReturnType<typeof withCleanHome>;

  // 【補足】.env 読み込みは「プロセスで 1 回だけ」のラッチ付きなので、テストごとにリセットしてから偽ホームを用意する。
  beforeEach(() => {
    resetEnvBootstrapForTesting();
    home = withCleanHome();
  });

  afterEach(() => {
    home.cleanup();
    if (originalEnv !== undefined) {
      process.env['QWEN_HOME'] = originalEnv;
    } else {
      delete process.env['QWEN_HOME'];
    }
  });

  // 【補足】QWEN_HOME 未設定なら <ホーム>/.qwen になる。
  it('defaults to ~/.qwen when QWEN_HOME is not set', () => {
    delete process.env['QWEN_HOME'];
    expect(getGlobalQwenDir()).toBe(path.join(home.tempHome, '.qwen'));
  });

  it('uses QWEN_HOME when set to absolute path', () => {
    const configDir = path.resolve('/tmp/custom-qwen');
    process.env['QWEN_HOME'] = configDir;
    expect(getGlobalQwenDir()).toBe(configDir);
  });

  // 【補足】相対パスはカレントディレクトリ（process.cwd()）基準の絶対パスに直す。
  it('resolves relative QWEN_HOME against process.cwd', () => {
    process.env['QWEN_HOME'] = 'relative/config';
    expect(getGlobalQwenDir()).toBe(path.resolve('relative/config'));
  });

  it('expands tilde (~/x) in QWEN_HOME', () => {
    process.env['QWEN_HOME'] = '~/custom-qwen';
    expect(getGlobalQwenDir()).toBe(path.join(home.tempHome, 'custom-qwen'));
  });

  // 【補足】Windows 形式の区切り文字 "~\" でもチルダ展開されることを確認する。
  it('expands Windows-style tilde (~\\x) in QWEN_HOME', () => {
    process.env['QWEN_HOME'] = '~\\custom-qwen';
    expect(getGlobalQwenDir()).toBe(path.join(home.tempHome, 'custom-qwen'));
  });

  it('treats bare tilde (~) as home directory', () => {
    process.env['QWEN_HOME'] = '~';
    expect(getGlobalQwenDir()).toBe(home.tempHome);
  });
});

// 【補足】ランタイムディレクトリの決め方を検証する。優先順位は QWEN_RUNTIME_DIR > QWEN_HOME > ~/.qwen。
describe('vscode-ide-companion paths – getRuntimeBaseDir', () => {
  const originalHome = process.env['QWEN_HOME'];
  const originalRuntime = process.env['QWEN_RUNTIME_DIR'];
  let home: ReturnType<typeof withCleanHome>;

  // 【補足】.env 読み込みは「プロセスで 1 回だけ」のラッチ付きなので、テストごとにリセットしてから偽ホームを用意する。
  beforeEach(() => {
    resetEnvBootstrapForTesting();
    home = withCleanHome();
  });

  afterEach(() => {
    home.cleanup();
    if (originalHome !== undefined) {
      process.env['QWEN_HOME'] = originalHome;
    } else {
      delete process.env['QWEN_HOME'];
    }
    if (originalRuntime !== undefined) {
      process.env['QWEN_RUNTIME_DIR'] = originalRuntime;
    } else {
      delete process.env['QWEN_RUNTIME_DIR'];
    }
  });

  it('falls back to getGlobalQwenDir() when neither env var is set', () => {
    delete process.env['QWEN_HOME'];
    delete process.env['QWEN_RUNTIME_DIR'];
    expect(getRuntimeBaseDir()).toBe(getGlobalQwenDir());
  });

  it('uses QWEN_RUNTIME_DIR when set to absolute path', () => {
    delete process.env['QWEN_HOME'];
    const runtimeDir = path.resolve('/tmp/custom-runtime');
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    expect(getRuntimeBaseDir()).toBe(runtimeDir);
  });

  it('resolves relative QWEN_RUNTIME_DIR against process.cwd', () => {
    delete process.env['QWEN_HOME'];
    process.env['QWEN_RUNTIME_DIR'] = 'relative/runtime';
    expect(getRuntimeBaseDir()).toBe(path.resolve('relative/runtime'));
  });

  it('expands tilde (~/x) in QWEN_RUNTIME_DIR', () => {
    delete process.env['QWEN_HOME'];
    process.env['QWEN_RUNTIME_DIR'] = '~/custom-runtime';
    expect(getRuntimeBaseDir()).toBe(
      path.join(home.tempHome, 'custom-runtime'),
    );
  });

  it('falls back to QWEN_HOME when QWEN_RUNTIME_DIR is unset', () => {
    delete process.env['QWEN_RUNTIME_DIR'];
    const configDir = path.resolve('/tmp/custom-qwen');
    process.env['QWEN_HOME'] = configDir;
    expect(getRuntimeBaseDir()).toBe(configDir);
  });

  // 【補足】両方設定されていれば QWEN_RUNTIME_DIR が優先される。
  it('QWEN_RUNTIME_DIR takes priority over QWEN_HOME', () => {
    const configDir = path.resolve('/tmp/custom-qwen');
    const runtimeDir = path.resolve('/tmp/custom-runtime');
    process.env['QWEN_HOME'] = configDir;
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    expect(getRuntimeBaseDir()).toBe(runtimeDir);
  });
});

// 【補足】環境変数が無いときに .env ファイルから QWEN_HOME / QWEN_RUNTIME_DIR を補う処理
// （paths.ts の bootstrapHomeEnvOverrides()。CLI の preResolveHomeEnvOverrides と同じ規則）を検証する。
// 偽ホームに実際に .env を書き込み、どのファイルがどの順で読まれるかを確認する。
describe('vscode-ide-companion paths – .env bootstrap', () => {
  const originalHome = process.env['QWEN_HOME'];
  const originalRuntime = process.env['QWEN_RUNTIME_DIR'];
  let home: ReturnType<typeof withCleanHome>;

  beforeEach(() => {
    resetEnvBootstrapForTesting();
    home = withCleanHome();
    delete process.env['QWEN_HOME'];
    delete process.env['QWEN_RUNTIME_DIR'];
  });

  afterEach(() => {
    home.cleanup();
    if (originalHome !== undefined) {
      process.env['QWEN_HOME'] = originalHome;
    } else {
      delete process.env['QWEN_HOME'];
    }
    if (originalRuntime !== undefined) {
      process.env['QWEN_RUNTIME_DIR'] = originalRuntime;
    } else {
      delete process.env['QWEN_RUNTIME_DIR'];
    }
  });

  // 【補足】~/.qwen/.env の QWEN_HOME が使われ、process.env にも書き戻されることを確認する。
  it('reads QWEN_HOME from <homedir>/.qwen/.env', () => {
    const configDir = path.resolve('/tmp/from-qwen-dotenv');
    fs.mkdirSync(path.join(home.tempHome, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(home.tempHome, '.qwen', '.env'),
      `QWEN_HOME=${configDir}\n`,
    );
    expect(getGlobalQwenDir()).toBe(configDir);
    expect(process.env['QWEN_HOME']).toBe(configDir);
  });

  // 【補足】~/.qwen/.env が無ければ ~/.env も探す。
  it('reads QWEN_HOME from <homedir>/.env when ~/.qwen/.env is absent', () => {
    const configDir = path.resolve('/tmp/from-home-dotenv');
    fs.writeFileSync(
      path.join(home.tempHome, '.env'),
      `QWEN_HOME=${configDir}\n`,
    );
    expect(getGlobalQwenDir()).toBe(configDir);
    expect(process.env['QWEN_HOME']).toBe(configDir);
  });

  // 【補足】実際の環境変数が設定済みなら .env の値で上書きしない（環境変数が最優先）。
  it('process env wins over .env file', () => {
    const envDir = path.resolve('/tmp/from-process-env');
    const dotenvDir = path.resolve('/tmp/from-dotenv');
    process.env['QWEN_HOME'] = envDir;
    fs.mkdirSync(path.join(home.tempHome, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(home.tempHome, '.qwen', '.env'),
      `QWEN_HOME=${dotenvDir}\n`,
    );
    expect(getGlobalQwenDir()).toBe(envDir);
  });

  // 【補足】QWEN_HOME が環境変数で指定済みなら、~/.qwen ではなく <QWEN_HOME>/.env から QWEN_RUNTIME_DIR を読む。
  it('reads QWEN_RUNTIME_DIR from <QWEN_HOME>/.env when QWEN_HOME is preset', () => {
    const configDir = path.join(home.tempHome, 'custom-qwen');
    const runtimeDir = path.resolve('/tmp/from-runtime-dotenv');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, '.env'),
      `QWEN_RUNTIME_DIR=${runtimeDir}\n`,
    );
    process.env['QWEN_HOME'] = configDir;
    expect(getRuntimeBaseDir()).toBe(runtimeDir);
  });

  // 【補足】QWEN_HOME が環境変数で指定済みなら ~/.env は読まない。
  // ~/.env はプロジェクト外の汎用ファイルなので、QWEN_HOME を探す必要があるときだけ参照する設計。
  it('does not read <homedir>/.env when QWEN_HOME is preset', () => {
    const configDir = path.resolve('/tmp/preset-qwen-home');
    process.env['QWEN_HOME'] = configDir;
    fs.writeFileSync(
      path.join(home.tempHome, '.env'),
      `QWEN_RUNTIME_DIR=/tmp/should-be-ignored\n`,
    );
    expect(getRuntimeBaseDir()).toBe(configDir);
    expect(process.env['QWEN_RUNTIME_DIR']).toBeUndefined();
  });

  // 【補足】2 段階の発見を確認する:
  // 1. ~/.qwen/.env で新しい QWEN_HOME（configDir）が見つかる
  // 2. その configDir/.env も読み、QWEN_RUNTIME_DIR を得る
  // これが無いと、拡張が CLI とは別のランタイムディレクトリにロックファイルを書いてしまう。
  // configDir は偽ホームの外に作るので、try/finally で必ず削除する。
  it('reads QWEN_RUNTIME_DIR from <new QWEN_HOME>/.env after discovery via ~/.qwen/.env', () => {
    const configDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-bootstrap-cfg-')),
    );
    const runtimeDir = path.resolve('/tmp/from-discovered-runtime');
    fs.mkdirSync(path.join(home.tempHome, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(home.tempHome, '.qwen', '.env'),
      `QWEN_HOME=${configDir}\n`,
    );
    fs.writeFileSync(
      path.join(configDir, '.env'),
      `QWEN_RUNTIME_DIR=${runtimeDir}\n`,
    );
    try {
      expect(getRuntimeBaseDir()).toBe(runtimeDir);
      expect(process.env['QWEN_HOME']).toBe(configDir);
      expect(process.env['QWEN_RUNTIME_DIR']).toBe(runtimeDir);
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });
});
