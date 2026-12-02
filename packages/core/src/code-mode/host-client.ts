/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { CodeModeBindingPlan } from '../tools/code-mode.js';
import { resolveBundleDir } from '../utils/bundlePaths.js';
import { getJsInterpreterCommand } from '../utils/runtime-info.js';
import {
  CodeModeTurnTerminated,
  type CodeModeToolResult,
  type ToolCallRuntimeContext,
} from './tool-call-runtime.js';
import {
  CODE_MODE_MAX_OUTPUT_CHARS,
  CODE_MODE_MAX_SOURCE_CHARS,
  CODE_MODE_TIMEOUT_MS,
  encodeFrame,
  FrameDecoder,
  type CompleteMessage,
  type CodeModeContentItem,
  type HostMessage,
  type ParentMessage,
} from './protocol.js';

// 【補足】このファイルの役割: コードモードの「親プロセス側クライアント」。
// exec ツール（packages/core/src/tools/exec.ts）から executeCodeMode() が呼ばれ、
//   1. 子プロセス（host.ts / 配布物では codeModeHost.js）を起動
//   2. execute メッセージでゲストの JS ソースと利用可能ツール一覧を送信
//   3. 子から tool_call が届くたびに runtime.dispatch で実ツールを実行し、tool_result を返送
//   4. complete / error を受け取るか、タイムアウト・中断（AbortSignal）で子を強制終了
// という流れでサンドボックス実行を管理する。ゲストコードを別プロセスに隔離することで、
// 無限ループやメモリ暴走が CLI 本体に影響しないようにしている。

// Startup grace must cover host spawn + QuickJS WASM init, which takes
// several seconds on slow or heavily loaded machines.
// 起動猶予時間は、ホストプロセスの起動と QuickJS の WASM 初期化をカバーする必要がある。
// 遅いマシンや高負荷のマシンではこれに数秒かかる。
const CODE_MODE_HOST_STARTUP_GRACE_MS = 30_000;

export interface CodeModeExecutionResult {
  output: string;
  value?: unknown;
  content?: CodeModeContentItem[];
}

// 【補足】ゲストコードが例外で終わった場合のエラー。失敗までに出力された text や画像（result）を
// 保持しているので、exec.ts は失敗時でも途中出力をモデルへ返せる。
// `readonly result` はコンストラクタ引数に修飾子を付けるとフィールド宣言も兼ねる TS の省略記法
// （parameter property。Java でいう final フィールド + コンストラクタ代入を 1 行で書く形）。
export class CodeModeExecutionError extends Error {
  constructor(
    message: string,
    readonly result: CodeModeExecutionResult,
  ) {
    super(message);
    this.name = 'CodeModeExecutionError';
  }
}

// 【補足】子プロセスの起動コマンドを決める。実行形態によって 3 通り:
//   1. 開発時（このファイル自体が .ts）: tsx ローダーを --import して host.ts を直接実行
//   2. tsc ビルド後（dist に host.js が隣接）: host.js を実行
//   3. esbuild バンドル時: バンドルディレクトリの codeModeHost.js（esbuild.config.js で別出力）を実行
// import.meta.url は ESM で「このモジュール自身の URL」を表す（CommonJS の __filename に相当）。
function hostCommand(): { command: string; args: string[] } {
  const currentFile = fileURLToPath(import.meta.url);
  const { command } = getJsInterpreterCommand(import.meta.url);
  if (currentFile.endsWith('.ts')) {
    const require = createRequire(import.meta.url);
    return {
      command,
      args: [
        '--import',
        pathToFileURL(require.resolve('tsx')).href,
        path.join(path.dirname(currentFile), 'host.ts'),
      ],
    };
  }
  const sibling = path.join(path.dirname(currentFile), 'host.js');
  if (existsSync(sibling)) {
    return { command, args: [sibling] };
  }
  return {
    command,
    args: [path.join(resolveBundleDir(import.meta.url), 'codeModeHost.js')],
  };
}

// 【補足】子プロセスに渡す環境変数を最小限（PATH と一時ディレクトリ関連、Windows のシステム変数）に絞る。
// 【推測】API キーなどの秘密情報を含む親の環境変数をサンドボックスへ漏らさないためのセキュリティ対策。
function childEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'TMPDIR',
    'TEMP',
    'TMP',
  ]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function terminate(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGKILL');
}

// 【補足】子へ返すツール結果を上限内に収める。まず出力テキストを切り詰め、
// それでもフレーム上限（encodeFrame が例外を投げる）を超えるなら画像（content）を落として
// テキストのみの結果にする。
function boundedToolResult(
  id: string,
  result: CodeModeToolResult,
): CodeModeToolResult {
  const bounded = {
    ...result,
    output: result.output.slice(0, CODE_MODE_MAX_OUTPUT_CHARS),
  };
  try {
    encodeFrame({ type: 'tool_result', id, ok: true, result: bounded });
    return bounded;
  } catch {
    // Fall through to the text-only representation.
    // テキストのみの表現へフォールスルーする。
  }
  return { ...bounded, content: undefined };
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('Code mode execution was cancelled.');
}

// 【補足】コードモード実行のエントリポイント。呼び出し元: packages/core/src/tools/exec.ts。
// 引数: source = ゲスト JS、plan = 公開するツールの束縛（jsName ↔ 実ツール名）、
// runtime = 入れ子ツールの dispatch を持つコンテキスト、signal = ユーザー中断用の AbortSignal。
// timeoutMs / maxOutputChars は 1 以上・既定上限以下にクランプ（範囲内に丸める）される。
//
// タイムアウトは二重構造:
//   - 子プロセス内: ゲストコードの CPU 時間予算（timeoutMs）を QuickJS の割り込みで監視
//   - この親側: 壁時計タイマー（wall timer）= timeoutMs + 起動猶予。入れ子ツール実行中は
//     ツール自体の所要時間をゲストの責任にしないよう一時停止（pause）し、全ツール完了で再開する
export async function executeCodeMode(
  source: string,
  plan: CodeModeBindingPlan,
  runtime: ToolCallRuntimeContext,
  signal: AbortSignal,
  options: {
    timeoutMs?: number;
    maxOutputChars?: number;
  } = {},
): Promise<CodeModeExecutionResult> {
  if (source.length > CODE_MODE_MAX_SOURCE_CHARS) {
    throw new Error('JavaScript source exceeds the size limit.');
  }
  if (signal.aborted) throw abortReason(signal);

  const command = hostCommand();
  const timeoutMs = Math.min(
    Math.max(1, options.timeoutMs ?? CODE_MODE_TIMEOUT_MS),
    CODE_MODE_TIMEOUT_MS,
  );
  const maxOutputChars = Math.min(
    Math.max(1, options.maxOutputChars ?? CODE_MODE_MAX_OUTPUT_CHARS),
    CODE_MODE_MAX_OUTPUT_CHARS,
  );
  const child = spawn(command.command, command.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnvironment(),
  });
  // 【補足】ゲスト側の名前（jsName）から実ツール名への対応表。ここに無い名前の tool_call は拒否する。
  // nestedControllers は実行中の入れ子ツールごとの AbortController（id → controller）。
  const byJsName = new Map(
    plan.bindings.map((item) => [item.jsName, item.name]),
  );
  const decoder = new FrameDecoder<HostMessage>();
  const nestedControllers = new Map<string, AbortController>();
  let stderr = '';
  let completed: CompleteMessage | undefined;
  let terminating = false;
  let protocolError: Error | undefined;
  let wallTimer: ReturnType<typeof setTimeout> | undefined;
  let wallRemainingMs = timeoutMs + CODE_MODE_HOST_STARTUP_GRACE_MS;
  let wallDeadline = Date.now() + wallRemainingMs;
  let wallPaused = false;

  const send = (message: ParentMessage): void => {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.write(encodeFrame(message));
    }
  };
  const cancelNested = (reason: unknown): void => {
    for (const controller of nestedControllers.values())
      controller.abort(reason);
    nestedControllers.clear();
  };
  const onAbort = () => {
    cancelNested(abortReason(signal));
    terminate(child);
  };
  const onWallTimeout = () => {
    protocolError = new Error(
      `JavaScript execution timed out after ${
        timeoutMs + CODE_MODE_HOST_STARTUP_GRACE_MS
      }ms (guest budget ${timeoutMs}ms; the code-mode host may not have finished starting).`,
    );
    cancelNested(protocolError);
    terminate(child);
  };
  const startWallTimer = (): void => {
    wallDeadline = Date.now() + wallRemainingMs;
    wallTimer = setTimeout(onWallTimeout, wallRemainingMs);
  };
  const pauseWallTimer = (): void => {
    if (wallPaused) return;
    wallRemainingMs = Math.max(1, wallDeadline - Date.now());
    if (wallTimer) clearTimeout(wallTimer);
    wallTimer = undefined;
    wallPaused = true;
  };
  const resumeWallTimer = (): void => {
    if (!wallPaused || completed || protocolError) return;
    wallPaused = false;
    startWallTimer();
  };
  signal.addEventListener('abort', onAbort, { once: true });

  // 【補足】stderr はエラーメッセージ用に先頭 8192 文字だけ保持する（無制限に溜めない）。
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < 8192)
      stderr += chunk.toString('utf8').slice(0, 8192 - stderr.length);
  });
  child.stdin.on('error', (error) => {
    if (!completed && !protocolError) protocolError = error;
  });
  // 【補足】子からのメッセージ処理（イベント駆動）。
  //   - complete: 結果を保存し、未完了の入れ子ツールをキャンセルして stdin を閉じる（子は自然終了）
  //   - error: CodeModeExecutionError として保存し、同様に後始末
  //   - tool_call: terminating 中は無視。未知のツールは即エラー返信。既知なら dispatch を非同期実行し、
  //     最初の入れ子ツール開始で壁時計タイマーを停止、最後の 1 つが終わったら再開する
  // `void promise` は「意図的に await しない」ことを示す書き方（floating promise の lint 回避）。
  child.stdout.on('data', (chunk: Buffer) => {
    try {
      for (const message of decoder.push(chunk)) {
        if (message.type === 'complete') {
          completed = message;
          cancelNested(
            new Error(
              'The exec program finished before this call was awaited.',
            ),
          );
          child.stdin.end();
          continue;
        }
        if (message.type === 'error') {
          protocolError = new CodeModeExecutionError(message.error, {
            output: message.output ?? '',
            ...(message.content ? { content: message.content } : {}),
          });
          cancelNested(protocolError);
          child.stdin.end();
          continue;
        }
        if (terminating) continue;
        const actualName = byJsName.get(message.name);
        if (!actualName) {
          send({
            type: 'tool_result',
            id: message.id,
            ok: false,
            error: `Tool "${message.name}" is not available in code mode.`,
          });
          continue;
        }
        const controller = new AbortController();
        if (nestedControllers.size === 0) pauseWallTimer();
        nestedControllers.set(message.id, controller);
        void runtime
          .dispatch(actualName, message.args, controller.signal)
          .then((result) =>
            send({
              type: 'tool_result',
              id: message.id,
              ok: true,
              result: boundedToolResult(message.id, result),
            }),
          )
          .catch((error) => {
            // 【補足】ターン自体が終了した場合は、個別のエラー返信ではなく terminate を 1 度だけ送り、
            // 子にゲスト実行全体を打ち切らせる。
            if (error instanceof CodeModeTurnTerminated) {
              if (!terminating) {
                terminating = true;
                send({ type: 'terminate' });
              }
              return;
            }
            send({
              type: 'tool_result',
              id: message.id,
              ok: false,
              error: (error instanceof Error
                ? error.message
                : String(error)
              ).slice(0, CODE_MODE_MAX_OUTPUT_CHARS),
            });
          })
          .finally(() => {
            nestedControllers.delete(message.id);
            if (nestedControllers.size === 0) resumeWallTimer();
          });
      }
    } catch (error) {
      protocolError = error instanceof Error ? error : new Error(String(error));
      terminate(child);
    }
  });

  startWallTimer();

  // 【補足】execute を送信し、子プロセスが終了（close）するまで待つ。
  // finally で必ずタイマー・リスナー・入れ子ツール・子プロセスを後始末する（リソースリーク防止）。
  // 終了後は「ユーザー中断 → プロトコル/タイムアウトエラー → 結果なし → 正常結果」の優先順で判定する。
  try {
    send({
      type: 'execute',
      source,
      tools: plan.bindings.map(({ name, jsName, description, deferred }) => ({
        name,
        jsName,
        description,
        deferred,
      })),
      timeoutMs,
      maxOutputChars,
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', () => resolve());
    });
  } finally {
    if (wallTimer) clearTimeout(wallTimer);
    signal.removeEventListener('abort', onAbort);
    cancelNested(new Error('Code mode runtime stopped.'));
    terminate(child);
  }

  if (signal.aborted) throw abortReason(signal);
  if (protocolError) throw protocolError;
  if (!completed) {
    throw new Error(
      `Code mode host exited without a result${stderr ? `: ${stderr}` : '.'}`,
    );
  }
  return {
    output: completed.output,
    ...(completed.value === undefined ? {} : { value: completed.value }),
    ...(completed.content === undefined ? {} : { content: completed.content }),
  };
}
