/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { Config } from '../config/config.js';
import type {
  ExecutionEnvironment,
  ExecutionWorkerMessage,
  ExecutionWorkerOptions,
  ExecutionWorkerReply,
  ExecutionWorkerRequest,
} from './execution-environment.js';
import { LocalExecutionEnvironment } from './local-execution-environment.js';

// 【補足】このファイルの役割: 実行ワーカー（execution worker）プロセス内部の本体。
// ホスト（packages/core/src/services/container-execution-environment.ts の ContainerExecution*）
// から stdin に 1 行 1 JSON で届く要求（ExecutionWorkerMessage）を読み、ワーカー内の
// LocalExecutionEnvironment に委譲して、結果を stdout に 1 行 1 JSON（ExecutionWorkerReply）で返す。
// エントリーポイントは execution-worker-main.ts。型定義は execution-environment.ts。
// つまり「ExecutionEnvironment インターフェースを JSON-RPC 風にプロセス越しに公開する」アダプタ。

/**
 * 【補足】ワーカー用の最小構成 Config を組み立て、LocalExecutionEnvironment を作る。
 * テレメトリ・MCP・PTY シェル・ファイルチェックポイントなど、ワーカーで不要な機能は無効化し、
 * ホストから渡された ExecutionWorkerOptions の値（出力切り詰め設定など）だけを反映する。
 */
export function createExecutionWorkerEnvironment(
  options: ExecutionWorkerOptions,
): LocalExecutionEnvironment {
  const config = new Config({
    targetDir: options.workspace,
    cwd: options.workspace,
    sessionId: options.sessionId,
    debugMode: false,
    fileReadCacheDisabled: options.fileReadCacheDisabled,
    truncateToolOutputLines: options.truncateToolOutputLines,
    truncateToolOutputThreshold: options.truncateToolOutputThreshold,
    fileFiltering: options.fileFiltering,
    defaultFileEncoding: options.defaultFileEncoding,
    shellDefaultTimeoutMs: options.shellDefaultTimeoutMs,
    shellHeartbeatIntervalMs: options.shellHeartbeatIntervalMs,
    shellExecutionConfig: {
      maxBufferedOutputBytes: options.maxBufferedOutputBytes,
    },
    fileCheckpointingEnabled: false,
    shouldUseNodePtyShell: false,
    telemetry: { enabled: false },
    deferTelemetryInitialization: true,
    usageStatisticsEnabled: false,
    mcpServers: {},
    // The host does not register worker artifacts.
    // ホストはワーカー側で作られた成果物（artifact）を登録しないため、記録機能を無効にする。
    artifactRecordingSupported: false,
  });
  // 【補足】出力ディレクトリが指定されていれば、一時ディレクトリとツール結果ディレクトリの取得
  // メソッドをインスタンス単位で上書きし、ホストと共有する出力先に書かせる。
  // `!`（非 null アサーション）は「この時点で undefined でない」とコンパイラに伝える TypeScript 構文。
  if (options.outputDirectory) {
    config.storage.getProjectTempDir = () => options.outputDirectory!;
    config.storage.getToolResultsDir = () => options.outputDirectory!;
  }
  return new LocalExecutionEnvironment(config);
}

/**
 * 【補足】入力ストリームから要求を読み続け、環境（environment）へディスパッチして応答を書き出す
 * メインループ。入力が終わる（ホストが stdin を閉じる）か例外が出るまで戻らない。
 * - 各要求は id ごとに AbortController を持ち、`{ cancel: id }` メッセージで中断できる。
 * - 要求は await せずに並行実行する（前の要求の完了を待たずに次の行を読む）。
 * - 終了時（finally）は、残っている要求をすべて abort → environment.dispose() →
 *   全要求の完了待ち → readline を閉じる、の順に後始末する。
 */
export async function runExecutionWorker(
  environment: ExecutionEnvironment,
  input: Readable,
  output: Writable,
): Promise<void> {
  // 【補足】実行中の要求の管理表（要求 ID → 中断用コントローラと完了 Promise）。
  const requests = new Map<
    string,
    { controller: AbortController; completion: Promise<void> }
  >();
  // 【補足】readline で入力を行単位に分割する。crlfDelay: Infinity は \r\n を常に 1 つの改行として扱う指定。
  const lines = createInterface({ input, crlfDelay: Infinity });
  // 【補足】応答は必ず 1 行の JSON として書く（ホスト側は行単位で JSON.parse する）。
  const reply = (message: ExecutionWorkerReply) => {
    output.write(`${JSON.stringify(message)}\n`);
  };
  // 【補足】要求の method に応じて ExecutionEnvironment の対応メソッドを呼ぶ。
  // ExecutionWorkerRequest は method をタグとする判別可能ユニオン（discriminated union）なので、
  // case ごとに request の型が絞り込まれ、request.invocationId などに型安全にアクセスできる。
  // 'execute' だけはストリーミング出力のため、途中経過を `{ id, update }` として逐次返す。
  const dispatch = (
    id: string,
    request: ExecutionWorkerRequest,
    signal: AbortSignal,
  ): Promise<unknown> => {
    switch (request.method) {
      case 'prepare':
        return environment.prepare(request.request, signal);
      case 'permission':
        return environment.permission(request.invocationId, signal);
      case 'confirmation':
        return environment.confirmation(request.invocationId, signal);
      case 'confirm':
        return environment.confirm(
          request.invocationId,
          request.outcome,
          request.payload,
          signal,
        );
      case 'execute':
        return environment.execute(request.invocationId, signal, (update) =>
          reply({ id, update }),
        );
      case 'modificationContent':
        return environment.modificationContent(
          request.toolName,
          request.params,
          signal,
        );
      case 'release':
        return environment.release(request.invocationId, signal);
      case 'invalidateReadCache':
        return environment.invalidateReadCache(request.paths);
      case 'dispose':
        return environment.dispose();
      default:
        throw new Error('Unknown execution worker method.');
    }
  };
  try {
    // 【補足】for await...of で非同期イテレータ（readline）から 1 行ずつ受け取る。
    for await (const line of lines) {
      const message: ExecutionWorkerMessage = JSON.parse(line);
      // 【補足】`'cancel' in message` は型ガードとして働き、ユニオンを { cancel: string } に絞り込む。
      // 該当要求が既に終わっていれば ?. により何もしない。
      if ('cancel' in message) {
        requests.get(message.cancel)?.controller.abort();
        continue;
      }
      if (!message.id || requests.has(message.id))
        throw new Error('Invalid or duplicate worker request ID.');
      const controller = new AbortController();
      // 【補足】Promise.resolve().then(...) で包むことで、dispatch が同期的に throw した場合
      // （未知の method など）も reject として扱い、エラー応答に変換できる。
      // 成功時は result（undefined は JSON で消えるため null に正規化）、失敗時は error メッセージを返し、
      // どちらの場合も最後に管理表から取り除く。
      const completion = Promise.resolve()
        .then(() => dispatch(message.id, message.request, controller.signal))
        .then(
          (result) => reply({ id: message.id, result: result ?? null }),
          (error: unknown) =>
            reply({
              id: message.id,
              error: error instanceof Error ? error.message : String(error),
            }),
        )
        .finally(() => requests.delete(message.id));
      requests.set(message.id, { controller, completion });
    }
  } finally {
    // 【補足】入力終了・不正メッセージ等でループを抜けたら、実行中の要求をすべて中断し、
    // 環境を破棄してから各要求の完了（成功・失敗問わず allSettled）を待つ。
    for (const request of requests.values()) request.controller.abort();
    await environment.dispose();
    await Promise.allSettled(
      [...requests.values()].map((request) => request.completion),
    );
    lines.close();
  }
}
