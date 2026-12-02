/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import semver from 'semver';
import { EXTERNAL_TOOL_GUARD_TOKEN_ENV } from '@qwen-code/acp-bridge/externalToolGuard';
import { normalizeServeFastPathArgv } from '../utils/serve-fast-path-argv.js';

// 【補足】このファイルの役割: `qwen serve` デーモンの自己更新（self-update）後に、
// 同じプロセス ID（PID）のまま新しいバージョンのランチャーへ置き換えて再起動する関数を作る。
// Node の `process.execve`（現在のプロセスイメージを別プログラムで置き換える POSIX の execve(2)）を使うため、
// systemd などのプロセス管理から見ると PID が変わらない「その場での再起動」になる。
// 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts（deps.updateRestartArgv があるときだけ生成し、
// restartForUpdate として server.ts 経由で routes/daemon-update.ts に渡される）。
// 実際に再起動を発火するのは routes/daemon-update.ts の更新適用処理。

// 【補足】createDaemonUpdateRestarter: 再起動用クロージャを返すファクトリ関数。
// - options.argv: 元の `qwen serve ...` 起動引数（再起動時に --port/--token などを除いて再利用）
// - options.env: 再起動後プロセスに渡す環境変数のベース
// - options.token / externalToolGuardToken / managedRuntimeBroker*: 再起動後も引き継ぐ秘密情報
// - options.getPort: 現在実際に listen しているポート（--port 0 で自動割当された場合も同じポートを維持するため）
// - options.close: execve の前に HTTP サーバー等を正常終了させる処理
// 戻り値: `(launcher) => Promise<void>`（launcher は更新後の実行ファイルの絶対パス）。
// この環境で execve による再起動ができない場合は undefined を返し、呼び出し側は自己更新を「利用不可」として扱う。
// Java との比較: Java の型では「関数 | undefined」を直接書けないが、TS では関数型とのユニオン型で表現できる。
export function createDaemonUpdateRestarter(options: {
  argv: readonly string[];
  env: Readonly<NodeJS.ProcessEnv>;
  token?: string;
  externalToolGuardToken?: string;
  managedRuntimeBrokerUrl?: string;
  managedRuntimeBrokerToken?: string;
  getPort: () => number;
  close: () => Promise<void>;
}): ((launcher: string) => Promise<void>) | undefined {
  // 【補足】process.execve は比較的新しい Node（【推測】v22.15 / v23.11 以降、POSIX のみ）にしか無い API のため、
  // 型定義に無い可能性を考慮して交差型（intersection type）でオプショナルなメソッドとして型付けし、
  // `?.bind(process)` で存在する場合だけ this を束縛した関数を取り出す。
  const execve = (
    process as typeof process & {
      execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never;
    }
  ).execve?.bind(process);
  const argv = normalizeServeFastPathArgv(options.argv);
  // 【補足】次のいずれかなら再起動不可として undefined を返す:
  // execve が無い / Windows・IBM i（os400）では execve 不可 / Bun ランタイム /
  // サブコマンドが `serve` でない / 引数に `--` を含む（【推測】安全に再構成できないため）。
  if (
    !execve ||
    ['win32', 'os400'].includes(os.platform()) ||
    process.versions['bun'] ||
    argv[0] !== 'serve' ||
    argv.includes('--')
  ) {
    return undefined;
  }
  // 【補足】再起動後のプロセスに渡す環境変数を組み立てる。
  // 旧バージョンのランチャーが設定したバージョン固定・再起動関連の変数は、
  // 新バージョン側で誤って旧情報を使わないよう削除する。
  const env = { ...options.env };
  for (const key of [
    'QWEN_CODE_MANAGED_NPM_PIN',
    'QWEN_CODE_STARTUP_VERSION',
    'QWEN_CODE_RELAUNCH_ARGS',
    'QWEN_CODE_MANAGED_NPM_UPDATE_VERSION',
    'QWEN_CODE_LAUNCHER_PATH',
    'CLI_VERSION',
  ]) {
    delete env[key];
  }
  // 【補足】認証トークンは argv からは除去し（下のループ参照）、環境変数経由で渡す。
  // コマンドライン引数は ps などで他ユーザーから見える可能性があるため。【推測】
  if (options.token) env['QWEN_SERVER_TOKEN'] = options.token;
  else delete env['QWEN_SERVER_TOKEN'];
  if (options.externalToolGuardToken) {
    env[EXTERNAL_TOOL_GUARD_TOKEN_ENV] = options.externalToolGuardToken;
  }
  // `qwen serve` removes the Broker pair from its environment once read, and
  // the replacement keeps this PID, so systemd never hands it the pair again.
  // `qwen serve` は Broker の URL/トークンの組を読み取った後に自身の環境変数から削除する。
  // 置き換え後のプロセスは同じ PID を保つため、systemd がこの組を再び渡してくれることはない。
  // （そのため、ここで明示的に環境変数へ書き戻して引き継ぐ。）
  if (options.managedRuntimeBrokerUrl) {
    env['QWEN_MANAGED_RUNTIME_BROKER_URL'] = options.managedRuntimeBrokerUrl;
  }
  if (options.managedRuntimeBrokerToken) {
    env['QWEN_MANAGED_RUNTIME_BROKER_TOKEN'] =
      options.managedRuntimeBrokerToken;
  }
  // 【補足】元の argv から再起動時に不要・有害な引数を取り除く:
  // - `--port` / `--token`: ポートは getPort() の実値で付け直し、トークンは環境変数で渡すため除去。
  //   `--port=1234` 形式なら 1 要素、`--port 1234` 形式なら値の要素も index++ で読み飛ばす。
  // - `--open` / `--no-open` / `--open-with-auth` 系: 再起動のたびにブラウザが開くのを防ぐため除去。
  //   直後に true/false の値が別要素で続く場合はそれも読み飛ばす。
  const args: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const name = arg.split('=', 1)[0];
    if (name === '--port' || name === '--token') {
      if (!arg.includes('=')) index++;
      continue;
    }
    if (/^--(?:no-)?open(?:-with-auth)?(?:=|$)/.test(arg)) {
      if (
        !arg.includes('=') &&
        /^(?:true|false)$/.test(argv[index + 1] ?? '')
      ) {
        index++;
      }
      continue;
    }
    args.push(arg);
  }
  // 【補足】Node 自体へのオプション（--max-old-space-size 等）も npm 版の再起動時に引き継ぐ。
  const execArgv = [...process.execArgv];
  // 【補足】返すクロージャの処理手順:
  // 1. launcher が絶対パスであることを確認
  // 2. `.js` なら npm 配布版（node で実行）、それ以外はスタンドアロン版（シェルスクリプトのランチャー）と判定し、
  //    読み取り/実行権限を access で確認
  // 3. スタンドアロン版は shebang と `--version` 出力（semver 形式か）を検証して、壊れたランチャーへの置き換えを防ぐ
  // 4. 現在のポートを付けた引数を作り、options.close() でサーバーを閉じる
  // 5. execve でプロセスを置き換える（成功すると戻ってこない。戻り値型 never）
  return async (launcher) => {
    if (!isAbsolute(launcher))
      throw new Error('Update launcher must be absolute');
    const npmLauncher = launcher.endsWith('.js');
    await access(launcher, npmLauncher ? constants.R_OK : constants.X_OK);
    if (!npmLauncher) {
      // execFile may fall back to a shell for scripts execve would reject.
      // execFile は、execve なら拒否されるようなスクリプトでもシェルにフォールバックして実行してしまう可能性がある。
      // （そのため事前に shebang 行が想定どおりかを自前で確認する。）
      const [header] = (await readFile(launcher, 'utf8')).split('\n', 1);
      if (header !== '#!/usr/bin/env sh') {
        throw new Error('Unsupported standalone update launcher');
      }
      const { stdout } = await promisify(execFile)(launcher, ['--version'], {
        env,
        timeout: 10_000,
      });
      if (!semver.valid(stdout.trim())) {
        throw new Error('Updated launcher did not report a valid version');
      }
    }
    const cliArgs = [...args, '--port', String(options.getPort())];
    await options.close();
    if (npmLauncher) {
      execve(
        process.execPath,
        [process.execPath, ...execArgv, launcher, ...cliArgs],
        env,
      );
    } else {
      execve(launcher, [launcher, ...cliArgs], env);
    }
  };
}
