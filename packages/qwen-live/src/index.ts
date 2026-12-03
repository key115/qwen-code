#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `qwen-live` bin entry: load config, start the daemon, exit cleanly on
 * SIGINT/SIGTERM.
 *
 * 日本語
 * `qwen-live` コマンド（bin）のエントリーポイント: 設定を読み込み、デーモンを起動し、
 * SIGINT/SIGTERM を受けたらきれいに終了する。
 */

// 【補足】このファイルの役割:
// - package.json の "bin"（qwen-live → dist/index.js）と "main"/"exports"（"."）の両方を兼ねる。
//   1. コマンドとして直接実行された場合: 引数を parseLiveCliArgs()（cli-args.ts）で解析し、
//      help 表示 / `qwen-live init`（init.ts の runInit()）/ デーモン起動（main()）のいずれかを行う。
//   2. ライブラリとして import された場合: loadConfig / LiveDaemon / BackendRegistry と
//      アダプタ関連の型を再エクスポートするだけで、デーモンは起動しない（末尾の invokedDirectly 判定）。
// - デーモン本体は packages/qwen-live/src/daemon.ts の LiveDaemon。
// - 先頭の `#!/usr/bin/env node` は shebang（Unix で直接実行するための行）。
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { runInit } from './init.js';
import { LiveDaemon } from './daemon.js';
import { LiveLogger } from './logger.js';
import { parseLiveCliArgs, type LiveCliArgs } from './cli-args.js';
import {
  displayLiveMessage,
  isLiveLanguage,
  liveText,
  type LiveLanguage,
} from './i18n/messages.js';

// 【補足】ヘルプやエラーメッセージを表示する言語を、設定ファイルから「ベストエフォート」で決める。
// loadConfig() の完全な検証を通さずに language だけを読むのは、設定が壊れていても
// ヘルプやエラー表示はできるようにするため（失敗時は 'en'）。
// データディレクトリの決め方（QWEN_LIVE_DATA_DIR、未設定なら ~/.qwen-live。`~` / `~/...` を展開）は
// config.ts の loadConfig() に合わせている【推測】。BOM（﻿）付きの JSON も許容する。
// 【補足】`?.` はオプショナルチェーン（undefined なら以降を評価せず undefined）、`||` は空文字も
// 偽として扱うので、空白だけの環境変数も「未設定」扱いになる。
function preferredLanguage(): LiveLanguage {
  try {
    const configuredDirectory =
      process.env['QWEN_LIVE_DATA_DIR']?.trim() ||
      join(homedir(), '.qwen-live');
    const directory =
      configuredDirectory === '~'
        ? homedir()
        : /^~[/\\]/u.test(configuredDirectory)
          ? join(homedir(), configuredDirectory.slice(2))
          : configuredDirectory;
    const config: unknown = JSON.parse(
      readFileSync(join(directory, 'config.json'), 'utf8').replace(
        /^\uFEFF/u,
        '',
      ),
    );
    if (
      config &&
      typeof config === 'object' &&
      'language' in config &&
      isLiveLanguage(config.language)
    )
      return config.language;
  } catch {
    /* Help remains available when config is missing or invalid. */
    // （訳）設定ファイルが無い・不正な場合でもヘルプは表示できるようにする。
  }
  return 'en';
}

// 【補足】ライブラリとして利用する側（埋め込み・テスト等）向けの公開 API。
// `export type { ... }` は型だけの再エクスポートで、コンパイル後の JS には残らない（verbatimModuleSyntax 対応）。
export { loadConfig, type BackendConfig, type LiveConfig } from './config.js';
export { LiveDaemon } from './daemon.js';
export { BackendRegistry } from './adaptor/registry.js';
export type {
  BackendAdaptor,
  BackendCapabilities,
  BackendEvent,
  BackendHandle,
} from './adaptor/types.js';

// 【補足】デーモン起動処理（`qwen-live` / `qwen-live --debug`）。流れ:
// 1. ロガーを作る（--debug なら debug レベル。デバッグ時は機微情報の扱いに関する注意文を出す）。
// 2. 未処理の Promise 拒否（unhandledRejection）をログに記録するだけにして、プロセスを落とさない。
// 3. loadConfig() で設定を読み LiveDaemon を生成（設定エラーはローカライズして出力し、終了コード 1）。
// 4. SIGINT/SIGTERM ハンドラを登録（二重実行防止フラグ付き）。stopForProcessExit() の完了後に exit(0)。
// 5. daemon.start() を待つ。起動失敗時はエラーを出し、stop() で後片付けして終了コード 1。
// 呼び出し元: 下の runCli()。
async function main(debug: boolean): Promise<void> {
  const logger = new LiveLogger(debug ? 'debug' : undefined);
  if (logger.debugEnabled) {
    logger.debug(liveText(preferredLanguage(), 'cli.debugNotice'));
  }
  // A stray rejection in a background chain (event pump, auto-approval)
  // must be diagnosable, not process-fatal.
  //
  // 日本語
  // バックグラウンドの Promise チェーン（イベントポンプ、自動承認など）で取りこぼされた拒否は、
  // プロセスを終了させるのではなく、原因を調べられるようにログへ残すべきである。
  // 【補足】Node.js は既定では unhandledRejection でプロセスを終了するため、ハンドラ登録でそれを防いでいる。
  process.on('unhandledRejection', (reason) => {
    logger.error(
      `unhandled rejection: ${
        reason instanceof Error
          ? (reason.stack ?? reason.message)
          : String(reason)
      }`,
    );
  });
  let daemon: LiveDaemon;
  try {
    daemon = new LiveDaemon(loadConfig(), { logger });
  } catch (error) {
    logger.error(
      displayLiveMessage(
        preferredLanguage(),
        error instanceof Error ? error.message : String(error),
      ),
    );
    process.exitCode = 1;
    return;
  }

  // 【補足】Ctrl+C の連打などでシグナルが複数回届いても停止処理を 1 回だけ走らせるためのフラグ。
  // 停止に失敗してもログを出した上で必ず process.exit(0) する（.finally）。
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`received ${signal}, shutting down`);
    daemon
      .stopForProcessExit()
      .catch((error: unknown) => {
        logger.error(
          `shutdown failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      })
      .finally(() => {
        process.exit(0);
      });
  };
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });

  try {
    await daemon.start();
  } catch (error) {
    logger.error(
      displayLiveMessage(
        preferredLanguage(),
        error instanceof Error ? error.message : String(error),
      ),
    );
    await daemon.stop().catch(() => undefined);
    process.exitCode = 1;
  }
}

// 【補足】解析済みの CLI 引数に応じて処理を振り分ける。
// - help: 使い方を標準出力へ（設定言語で表示）。
// - init: 対話式セットアップ（init.ts の runInit()）。失敗時はローカライズしたエラーを stderr へ。
// - start（既定）: main() でデーモン起動。
// `void` は「Promise を意図的に待たない」ことを明示する書き方（未処理 Promise の lint 警告対策）。
function runCli(args: LiveCliArgs): void {
  if (args.command === 'help') {
    process.stdout.write(`${liveText(preferredLanguage(), 'cli.usage')}\n`);
    return;
  }
  if (args.command === 'init') {
    void runInit().catch((error: unknown) => {
      process.stderr.write(
        `${displayLiveMessage(preferredLanguage(), error instanceof Error ? error.message : String(error))}\n`,
      );
      process.exitCode = 1;
    });
    return;
  }
  void main(args.debug);
}

// Only run as a daemon when invoked as the bin, not when imported. npm
// installs bins as symlinks and Node resolves import.meta.url through them,
// so compare against the realpath (same pattern as packages/cli/src/cli.ts);
// pathToFileURL also percent-encodes metacharacters (# ? %) the way Node did
// when it formed import.meta.url.
//
// 日本語
// bin として起動されたときだけデーモンとして動かし、import されたときは動かさない。npm は bin を
// シンボリックリンクとしてインストールし、Node は import.meta.url をリンク先へ解決するため、
// realpath（実体パス）と比較する（packages/cli/src/cli.ts と同じパターン）。
// また pathToFileURL は、Node が import.meta.url を作るときと同じようにメタ文字（# ? %）を
// パーセントエンコードする。
// 【補足】Java の `public static void main` と違い、ESM モジュールは import されただけでも
// トップレベルのコードが実行される。そのため「自分が直接実行されたか」を自前で判定している。
// process.argv[1] は実行されたスクリプトのパス。
let invokedDirectly = false;
if (process.argv[1] !== undefined) {
  try {
    const entry = realpathSync(process.argv[1]);
    // Direct file invocation…
    // （訳）ファイルを直接指定して起動した場合…
    invokedDirectly = import.meta.url === pathToFileURL(entry).href;
    // …or directory-form invocation (`node packages/qwen-live`): Node
    // resolves the directory against package.json main; compare against
    // the built entry the bin ships so main() still runs.
    //
    // 日本語
    // …またはディレクトリ指定で起動した場合（`node packages/qwen-live`）: Node はディレクトリを
    // package.json の main に従って解決するので、bin が同梱するビルド済みエントリー（dist/index.js）と比較し、
    // その場合でも main() が実行されるようにする。
    if (
      !invokedDirectly &&
      statSync(entry, { throwIfNoEntry: false })?.isDirectory()
    ) {
      invokedDirectly =
        import.meta.url === pathToFileURL(join(entry, 'dist', 'index.js')).href;
    }
  } catch {
    // 【補足】realpath に失敗した場合（ファイルが無い等）は、argv[1] をそのまま URL 化して比較する。
    invokedDirectly = import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}
// 【補足】直接実行時のみ CLI を動かす。引数解析エラー（未知の引数）はローカライズした
// エラーメッセージと使い方を stderr に出して終了コード 1 にする。
if (invokedDirectly) {
  try {
    runCli(parseLiveCliArgs(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(
      `${displayLiveMessage(preferredLanguage(), error instanceof Error ? error.message : String(error))}\n${liveText(preferredLanguage(), 'cli.usage')}\n`,
    );
    process.exitCode = 1;
  }
}
