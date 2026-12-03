/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サンドボックス受け入れ検証専用の「テスト用ランチャー」。
// build.mjs がこのファイルを入口にして本番の CLI/core ソースを 1 つの launcher.mjs にバンドルし、
// verify.mjs が各テストケースごとに `node launcher.mjs <spec.json>` として子プロセス起動する。
// 通常の公開 CLI はこの内部サンドボックスモードを受け付けないため、ここで loadCliConfig() の
// 内部オプション（shellExecutionSandbox ポリシー）を直接注入して、本番と同じ設定読み込み・認証・
// 非対話モデル/ツールループ（runNonInteractive）を動かす。
// spec.json（verify.mjs が書く）で指定する主な項目:
//   - home / workspace / state: 隔離された HOME、作業ディレクトリ、ランタイム状態ディレクトリ
//   - baseUrl: verify.mjs がループバックで立てる決定的（deterministic）な OpenAI 互換モックサーバー
//   - startupOnly: 初期化だけ行う / second: 2 つ目の Config を同一プロセスで動かす
//   - direct: モデルを介さず本番の Shell ツールを直接実行し、キャンセル・タイムアウト・バックグラウンド化等を操作する
//   - summary: 結果 JSON の書き出し先（verify.mjs が読んで判定する）

import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadCliConfig } from '../../packages/cli/src/config/config.js';
import { LoadedSettings } from '../../packages/cli/src/config/settings.js';
import { runNonInteractive } from '../../packages/cli/src/nonInteractiveCli.js';
import { AuthType } from '../../packages/core/src/utils/auth-type.js';
import { runExitCleanup } from '../../packages/cli/src/utils/cleanup.js';

const spec = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
const installation = path.dirname(fileURLToPath(import.meta.url));
// 【補足】LoadedSettings に渡す設定ファイル 1 件分。ユーザー設定（user.json）にだけ spec.settings を入れ、
// それ以外のスコープは空にして、ホスト環境の設定が混ざらないようにしている。
const settingsFile = (name) => ({
  path: path.join(spec.home, name),
  settings: name === 'user.json' ? (spec.settings ?? {}) : {},
});
const settings = new LoadedSettings(
  settingsFile('system.json'),
  settingsFile('defaults.json'),
  settingsFile('user.json'),
  settingsFile('workspace.json'),
  true,
  new Set(),
);
// 【補足】CLI 引数（yargs の解析結果）に相当するオブジェクト。モック用の API キー・モデル名、
// 承認不要（yolo）モード、JSON 出力などテストに必要な値を固定し、spec.argv で上書きできる。
const argv = {
  bare: true,
  approvalMode: 'yolo',
  authType: 'openai',
  openaiApiKey: 'sk-mock',
  openaiBaseUrl: spec.baseUrl,
  model: 'mock-model',
  prompt: spec.prompt ?? 'Run the disposable fixture check',
  outputFormat: 'json',
  chatRecording: true,
  telemetry: false,
  ...(spec.argv ?? {}),
};
// 【補足】ホスト側が信頼して与えるサンドボックスポリシー。ネットワークは常に閉じ（closed）、
// ファイルシステムは既定で workspace-write（ワークスペース内のみ書き込み可）。
const policy = {
  workspace: spec.workspace,
  state: spec.state,
  installation,
  filesystem: spec.filesystem ?? 'workspace-write',
  network: 'closed',
  ...(spec.bwrapPath ? { bwrapPath: spec.bwrapPath } : {}),
};
// 【補足】本番の loadCliConfig() で Config を作る。引数の位置は packages/cli/src/config/config.ts の定義順
// （settings, argv, cwd, extensions, hooks, ..., 最後が内部オプション）。最後の引数で
// shellExecutionSandbox を注入するのがこのランチャーの要点。
const loadRuntime = (workspace, baseUrl = spec.baseUrl) =>
  loadCliConfig(
    spec.settings ?? {},
    { ...argv, openaiBaseUrl: baseUrl },
    workspace,
    argv.extensions,
    spec.hooks,
    undefined,
    undefined,
    undefined,
    false,
    { shellExecutionSandbox: { ...policy, workspace } },
  );
let config = await loadRuntime(spec.workspace);
const exists = (p) =>
  fs.access(p).then(
    () => true,
    () => false,
  );
// 【補足】条件が真になるまで 25ms 間隔でポーリングする（最大 400 回 = 約 10 秒）。
async function until(predicate, label) {
  for (let i = 0; i < 400; i++) {
    if (await predicate()) return;
    await delay(25);
  }
  throw new Error(`Timed out: ${label}`);
}
// 【補足】ここから実行本体。結果は必ず finally で spec.summary に書き出し、終了コードに反映する。
let summary;
try {
  await config.refreshAuth(AuthType.USE_OPENAI, true);
  await config.initialize();
  if (spec.startupOnly) {
    summary = { code: 0, initialized: true };
  } else if (!spec.direct) {
    // 【補足】通常ケース: モックモデルとの非対話ターン（プロンプト → ツール呼び出し → 応答）を本番コードで実行する。
    const code = await runNonInteractive(
      config,
      settings,
      argv.prompt,
      `${config.getSessionId()}-acceptance`,
    );
    summary = {
      code,
      sessionId: config.getSessionId(),
      tasks: config.getBackgroundShellRegistry().getAll(),
    };
    // 【補足】second 指定時は、同じプロセス内で 2 つ目の Config（別ワークスペース）を作り、
    // サンドボックス設定やファイル書き込み許可がインスタンス間で混ざらないことを確認する。
    if (spec.second) {
      const first = summary;
      config = await loadRuntime(spec.second.workspace, spec.second.baseUrl);
      await config.refreshAuth(AuthType.USE_OPENAI, true);
      await config.initialize();
      const secondCode = await runNonInteractive(
        config,
        settings,
        argv.prompt,
        `${config.getSessionId()}-second`,
      );
      summary = {
        code: code || secondCode,
        runtimes: [
          first,
          {
            code: secondCode,
            sessionId: config.getSessionId(),
            tasks: config.getBackgroundShellRegistry().getAll(),
          },
        ],
      };
    }
  } else {
    // 【補足】direct ケース: 本番の Shell ツール（run_shell_command）を直接呼び、ライフサイクルを外から操作する。
    // execute の引数は (signal, updateOutput, shellExecutionConfig, setPid, setPromoteAbortController, canPromote)。
    // pid と「バックグラウンドへ昇格させるための AbortController」をコールバックで受け取っておく。
    const registry = config.getToolRegistry();
    const shell = registry.getTool('run_shell_command');
    if (!shell) throw new Error('Production shell tool missing');
    const ac = new AbortController();
    let promoteAc, pid;
    const promise = shell.build(spec.direct.params).execute(
      ac.signal,
      undefined,
      undefined,
      (value) => {
        pid = value;
      },
      (value) => {
        promoteAc = value;
      },
      () => true,
    );
    // 【補足】後で await するまでの間に reject されても「未処理の Promise 拒否」で落ちないようにする定型処理。
    void promise.catch(() => {});
    // 【補足】以下はテストシナリオごとの操作:
    //   ready: ペイロードが準備完了ファイルを作るまで待つ / promote: 実行中コマンドをバックグラウンドへ昇格
    //   cancel: ユーザーキャンセルを模擬 / removeReceipt: サンドボックスの状態ファイル（受領証）を消して喪失時の挙動を確認
    //   gate: ペイロード側が待っている「進んでよい」ファイルを書く / taskStop: task_stop ツールで背景タスクを停止
    if (spec.direct.ready)
      await until(() => exists(spec.direct.ready), 'payload ready');
    if (spec.direct.promote) {
      await until(() => !!promoteAc, 'promotion controller');
      promoteAc.abort({ kind: 'background' });
    }
    if (spec.direct.cancel) ac.abort({ kind: 'user' });
    if (spec.direct.removeReceipt) {
      const controls = (await fs.readdir(spec.state)).filter((name) =>
        name.startsWith('sandbox-control-'),
      );
      if (controls.length !== 1)
        throw new Error(`Expected one receipt directory, got ${controls}`);
      await fs.unlink(path.join(spec.state, controls[0], 'status.json'));
    }
    if (spec.direct.gate) await fs.writeFile(spec.direct.gate, 'go');
    const result = await promise;
    if (spec.direct.taskStop) {
      const task = config
        .getBackgroundShellRegistry()
        .getAll()
        .find((task) => task.status === 'running');
      if (!task) throw new Error('No running production background task');
      const stop = registry.getTool('task_stop');
      if (!stop) throw new Error('Production task_stop missing');
      await stop
        .build({ task_id: task.id })
        .execute(new AbortController().signal);
    }
    // 【補足】すべての背景タスクが終了状態になるまで待ってから結果をまとめる（プロセスの取り残し検出のため）。
    await until(
      () =>
        config
          .getBackgroundShellRegistry()
          .getAll()
          .every((task) => task.status !== 'running'),
      'background terminal state',
    );
    const tasks = config.getBackgroundShellRegistry().getAll();
    summary = {
      code: 0,
      sessionId: config.getSessionId(),
      pid,
      result,
      tasks,
      policy: config.getShellExecutionSandbox?.(),
    };
  }
} catch (error) {
  summary = { code: 1, error: error.stack };
} finally {
  await fs.writeFile(
    spec.summary,
    JSON.stringify(
      summary,
      // 【補足】Error オブジェクトは JSON.stringify で空になるため message だけ残す。
      (_key, value) =>
        value instanceof Error ? { message: value.message } : value,
      2,
    ),
  );
  // 【補足】本番 CLI と同じ終了時クリーンアップ（子プロセスや一時資源の後始末）を実行する。
  await runExitCleanup();
}
process.exit(summary.code);
