/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell のブラウザ内ターミナル用 WebSocket ルート `/terminal` のハンドラを作る。
// ブラウザ（xterm.js 等）とサーバー側の擬似端末（PTY）を WebSocket で中継する。
// - 端末の実体（PTY プロセスとスクロールバック）は packages/core/src/services/web-terminal-registry.ts の
//   WebTerminalRegistry が terminalId ごとに保持し、WebSocket が切れても端末は生き続ける
//   （再接続時はスナップショットで画面を復元＝replay）。
// - 通信プロトコル: 端末からの出力はバイナリフレーム、端末への入力はテキストまたはバイナリフレーム。先頭が
//   NUL 文字（\x00）のテキストフレームは JSON の制御メッセージ（resize / release / snapshot / exit / error）。
// - WebSocket のクローズコード: 4000=端末終了、4001=端末利用不可/失敗、
//   4002=ワークスペース/セッション利用不可・ワークスペース不一致・プロトコル不一致、
//   4004=解放済み、1013=一時的に処理不可（背圧・入力過大・作成中。再試行可能）。
// 利用元: packages/cli/src/serve/server.ts（デーモンの WebSocket 追加ルート）と
// packages/cli/src/serve/managed-runtime-terminal.ts。

import type { IncomingMessage } from 'node:http';
import type { WebTerminalRegistry } from '@qwen-code/qwen-code-core';
import type { WebSocket } from 'ws';
import type { ExtraWsRoute } from '../acp-http/index.js';

// 【補足】定数の意味:
// - CONTROL_FRAME_PREFIX: 制御メッセージを示す先頭文字（NUL）。通常のテキスト入力の先頭に NUL が来ることは稀なため区別に使える【推測】。
// - MAX_PENDING_INPUT_BYTES: 端末の準備完了前に受け取って溜めておける入力の上限（64 KiB）。
// - MAX_TERMINAL_DIMENSION: resize で受け付ける行数・列数の上限。
// - MAX_SOCKET_BUFFERED_BYTES: WebSocket の未送信バッファがこれを超えたら出力の背圧とみなす（8 MiB）。
// - TERMINAL_HEARTBEAT_MS: ping/pong による死活監視の間隔。
const TERMINAL_WS_PATH = '/terminal';
const CONTROL_FRAME_PREFIX = '\x00';
const MAX_PENDING_INPUT_BYTES = 64 * 1024;
const MAX_TERMINAL_DIMENSION = 1000;
const MAX_SOCKET_BUFFERED_BYTES = 8 * 1024 * 1024;
const TERMINAL_HEARTBEAT_MS = 15_000;

// 【補足】ワークスペースのセレクタ（cwd クエリ）から解決される、端末起動に必要な情報。
// command を省略すると既定のシェル（resolveWebTerminalShell() が OS と環境変数から決定）が起動される。
export interface WebTerminalWorkspaceContext {
  workspaceCwd: string;
  env: Readonly<NodeJS.ProcessEnv>;
  command?: { file: string; args: string[] };
}

type TerminalControl =
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'release' };

// 【補足】端末出力をバイナリフレームで送る。接続が開いていない、または送信バッファが溜まりすぎている場合は
// 送らずに false を返す（呼び出し側は 1013 で切断し、クライアントの再接続とスナップショット復元に任せる）。
function sendOutput(ws: WebSocket, text: string): boolean {
  if (
    ws.readyState !== ws.OPEN ||
    ws.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES
  ) {
    return false;
  }
  ws.send(Buffer.from(text));
  return true;
}

function sendControl(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(CONTROL_FRAME_PREFIX + JSON.stringify(payload));
  }
}

// 【補足】制御フレームを解析する。制御フレームでない、または不正な内容なら null。
function parseControl(data: string): TerminalControl | null {
  if (!data.startsWith(CONTROL_FRAME_PREFIX)) return null;
  try {
    const parsed = JSON.parse(data.slice(CONTROL_FRAME_PREFIX.length)) as {
      type?: unknown;
      cols?: unknown;
      rows?: unknown;
    };
    if (parsed.type === 'release') return { type: 'release' };
    if (
      parsed.type === 'resize' &&
      Number.isInteger(parsed.cols) &&
      Number.isInteger(parsed.rows) &&
      (parsed.cols as number) > 0 &&
      (parsed.rows as number) > 0 &&
      (parsed.cols as number) <= MAX_TERMINAL_DIMENSION &&
      (parsed.rows as number) <= MAX_TERMINAL_DIMENSION
    ) {
      return {
        type: 'resize',
        cols: parsed.cols as number,
        rows: parsed.rows as number,
      };
    }
  } catch {
    // Malformed control frames are dropped by the caller.
    // 不正な制御フレームは呼び出し側で破棄される。
  }
  return null;
}

// 【補足】ws ライブラリの message イベントは string / Buffer / Buffer[] のいずれかで来るので、UTF-8 文字列に揃える。
function toText(data: unknown): string {
  return typeof data === 'string'
    ? data
    : Buffer.isBuffer(data)
      ? data.toString('utf8')
      : Array.isArray(data)
        ? Buffer.concat(data.map((chunk) => Buffer.from(chunk))).toString(
            'utf8',
          )
        : '';
}

// 【補足】`/terminal` 用の追加 WebSocket ルート（ExtraWsRoute）を生成する。接続時の処理の流れ:
// 1. ping/pong のハートビートを開始（pong が返らなければ terminate）
// 2. クエリ（terminalId / cwd / release / replay）を検証。release=1 なら端末を解放して終了
// 3. 端末の準備が整うまで届いた入力は pending に溜める（bufferMessage）
// 4. 既存端末が無ければ registry.create() で作成
// 5. 出力・終了・失敗のリスナーを登録し、スナップショット（画面の再現データ）を送信
// 6. 溜めていた入力を流し込み、以後は onMessage で入力・制御を処理
// bypassPrimaryDrain: true は、プライマリワークスペースが drain（停止準備）中でもこのルートを拒否しない指定
// （端末は自前でワークスペースを解決するため）。
export function createTerminalWsHandler(
  registry: WebTerminalRegistry,
  resolveWorkspace: (
    selector: string,
  ) => WebTerminalWorkspaceContext | undefined,
): ExtraWsRoute {
  return {
    path: TERMINAL_WS_PATH,
    bypassPrimaryDrain: true,
    onConnection: async (ws: WebSocket, req: IncomingMessage) => {
      let closed = false;
      let alive = true;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const onPong = () => {
        alive = true;
      };
      const stopHeartbeat = () => {
        if (heartbeat) clearInterval(heartbeat);
        heartbeat = undefined;
        ws.off('pong', onPong);
      };
      const terminate = () => {
        stopHeartbeat();
        try {
          ws.terminate();
        } catch {
          // Socket is already gone.
          // ソケットは既に無くなっている。
        }
      };
      const markClosed = () => {
        closed = true;
        stopHeartbeat();
      };
      ws.on('error', markClosed);
      ws.once('close', markClosed);
      ws.on('pong', onPong);
      // 【補足】死活監視: 毎回 alive を false にして ping を送り、次の周期までに pong（onPong）で true に
      // 戻らなければ応答なしとみなして強制切断する。
      heartbeat = setInterval(() => {
        if (!alive) {
          terminate();
          return;
        }
        alive = false;
        try {
          ws.ping();
        } catch {
          terminate();
        }
      }, TERMINAL_HEARTBEAT_MS);
      heartbeat.unref();
      const url = new URL(req.url ?? '', 'http://localhost');
      const terminalId = url.searchParams.get('terminalId');
      const selector = url.searchParams.get('cwd');
      const releaseOnly = url.searchParams.get('release') === '1';
      const workspace = selector ? resolveWorkspace(selector) : undefined;
      if (!terminalId || terminalId.length > 256 || !selector || !workspace) {
        sendControl(ws, {
          type: 'error',
          message: 'Terminal workspace unavailable',
        });
        ws.close(4002, 'Terminal workspace unavailable');
        return;
      }
      if (releaseOnly) {
        registry.release(terminalId, workspace.workspaceCwd);
        ws.close(4004, 'Terminal released');
        return;
      }
      // 【補足】replay=1 を付けない古いクライアントはプロトコル不一致としてページ再読み込みを促す。
      if (url.searchParams.get('replay') !== '1') {
        sendControl(ws, {
          type: 'error',
          message: 'Terminal protocol changed; reload this page.',
        });
        ws.close(4002, 'Terminal protocol mismatch');
        return;
      }
      const workspaceSelector = selector;

      // 【補足】端末の作成（非同期）を待っている間にもクライアントから入力や release が届きうるため、
      // いったん pending に溜めておき、準備完了後に順番どおり処理する。溜めすぎたら 1013 で切断。
      let created = false;
      let inputRejected = false;
      let releaseRequested = false;
      let pendingBytes = 0;
      const pending: Array<{ text: string; isBinary: boolean }> = [];
      const bufferMessage = (data: unknown, isBinary = false) => {
        const text = toText(data);
        if (!isBinary && parseControl(text)?.type === 'release') {
          releaseRequested = true;
        }
        pendingBytes += Buffer.byteLength(text);
        if (pendingBytes > MAX_PENDING_INPUT_BYTES) {
          inputRejected = true;
          sendControl(ws, {
            type: 'error',
            message: 'Terminal input too large',
          });
          ws.close(1013, 'Terminal input too large');
          return;
        }
        pending.push({ text, isBinary });
      };
      ws.on('message', bufferMessage);

      // 【補足】同じ terminalId の端末が別のワークスペースに属していたら拒否する（他ワークスペースの端末を
      // 乗っ取れないようにするためのチェック）。
      let snapshot = registry.readSnapshot(terminalId);
      if (snapshot && snapshot.workspaceCwd !== workspace.workspaceCwd) {
        sendControl(ws, {
          type: 'error',
          message: 'Terminal workspace mismatch',
        });
        ws.close(4002, 'Terminal workspace mismatch');
        return;
      }

      if (!snapshot) {
        let result;
        try {
          result = await registry.create({
            terminalId,
            workspaceCwd: workspace.workspaceCwd,
            env: workspace.env,
            command: workspace.command,
          });
        } catch {
          result = { error: 'Failed to create terminal' } as const;
        }
        if ('error' in result) {
          if (releaseRequested) {
            registry.release(terminalId, workspace.workspaceCwd);
            ws.close(4004, 'Terminal released');
            return;
          }
          if (result.retryable) {
            ws.close(1013, 'Terminal is being created');
            return;
          }
          sendControl(ws, { type: 'error', message: result.error });
          ws.close(4001, 'Terminal unavailable');
          return;
        }
        created = true;
      }

      if (releaseRequested) {
        registry.release(terminalId, workspace.workspaceCwd);
        ws.close(4004, 'Terminal released');
        return;
      }
      if (closed || inputRejected) {
        if (created && inputRejected) {
          registry.release(terminalId, workspace.workspaceCwd);
        }
        return;
      }

      let cleaned = false;
      const detach: {
        output?: () => void;
        exit?: () => void;
        failure?: () => void;
      } = {};
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        stopHeartbeat();
        detach.output?.();
        detach.exit?.();
        detach.failure?.();
        ws.off('message', onMessage);
      };
      const finishExited = (
        exitCode: number | undefined,
        releaseAfterReplay = false,
      ) => {
        sendControl(ws, { type: 'exit', exitCode });
        cleanup();
        if (releaseAfterReplay)
          registry.release(terminalId, workspace.workspaceCwd);
        ws.close(4000, 'Terminal exited');
      };
      // 【補足】ワークスペースが今も同じパスで利用可能か毎回確認する。ワークスペースが削除・差し替えられた後に
      // 古い端末へ入力が流れ続けるのを防ぐ。
      const ensureWorkspaceAvailable = () => {
        if (
          resolveWorkspace(workspaceSelector)?.workspaceCwd ===
          workspace.workspaceCwd
        ) {
          return true;
        }
        sendControl(ws, {
          type: 'error',
          message: 'Terminal workspace unavailable',
        });
        cleanup();
        ws.close(4002, 'Terminal workspace unavailable');
        return false;
      };
      // 【補足】準備完了後のメッセージ処理。不正な制御フレームは無視し、release / resize は制御として処理、
      // それ以外は端末への入力として registry.write() に渡す。書き込みが背圧または失敗なら切断する。
      const onMessage = (data: unknown, isBinary = false) => {
        const text = toText(data);
        const control = isBinary ? null : parseControl(text);
        if (!isBinary && text.startsWith(CONTROL_FRAME_PREFIX) && !control) {
          return;
        }
        if (control?.type === 'release') {
          cleanup();
          registry.release(terminalId, workspace.workspaceCwd);
          ws.close(4004, 'Terminal released');
          return;
        }
        if (control?.type === 'resize') {
          if (!ensureWorkspaceAvailable()) return;
          registry.resize(terminalId, control.cols, control.rows);
          return;
        }
        if (!ensureWorkspaceAvailable()) return;
        const writeResult = registry.write(terminalId, text);
        if (writeResult !== 'written') {
          sendControl(ws, {
            type: 'error',
            message:
              writeResult === 'backpressure'
                ? 'Terminal input backpressure'
                : 'Session unavailable',
          });
          cleanup();
          ws.close(
            writeResult === 'backpressure' ? 1013 : 4002,
            writeResult === 'backpressure'
              ? 'Terminal input backpressure'
              : 'Session unavailable',
          );
        }
      };

      detach.output = registry.addOutputListener(terminalId, (data) => {
        if (!ensureWorkspaceAvailable()) return;
        if (!sendOutput(ws, data)) {
          cleanup();
          ws.close(1013, 'Terminal output backpressure');
        }
      });
      if (!detach.output) {
        sendControl(ws, { type: 'error', message: 'Session unavailable' });
        ws.close(4002, 'Session unavailable');
        return;
      }
      detach.exit = registry.addExitListener(terminalId, (event) =>
        finishExited(event.exitCode),
      );
      // A backend-side resource failure is the terminal state: surface the
      // explicit error frame and close — never a fabricated exit frame.
      // バックエンド側のリソース障害は端末の最終状態である。明示的なエラーフレームを出して切断し、
      // 偽の exit フレームは決して作らない。
      detach.failure = registry.addFailureListener(terminalId, (message) => {
        sendControl(ws, { type: 'error', message });
        cleanup();
        ws.close(4001, 'Terminal failed');
      });
      snapshot = registry.readSnapshot(terminalId);
      if (!snapshot || snapshot.workspaceCwd !== workspace.workspaceCwd) {
        cleanup();
        sendControl(ws, { type: 'error', message: 'Session unavailable' });
        ws.close(4002, 'Session unavailable');
        return;
      }
      if (snapshot.failed) {
        // The registry keeps a failed session's buffer for exactly this
        // replay. The client must receive the snapshot control before its
        // first binary frame, just as on the live/exited path below.
        // レジストリは、まさにこの再生のために失敗したセッションのバッファを保持している。下の稼働中／終了済みの
        // 経路と同様に、クライアントは最初のバイナリフレームより前に snapshot 制御メッセージを受け取る必要がある。
        let replaySent = false;
        try {
          sendControl(ws, {
            type: 'snapshot',
            replay: !created,
            handlesPrimaryDa: snapshot.handlesPrimaryDa === true,
          });
          replaySent = sendOutput(ws, snapshot.output);
          if (replaySent) {
            sendControl(ws, {
              type: 'error',
              message: snapshot.failureMessage ?? 'Terminal failed',
            });
          }
        } finally {
          try {
            cleanup();
          } finally {
            // This is a logical failed state; the existing registry failure
            // guard releases retained state without sending another signal.
            // これは論理的な失敗状態である。レジストリ既存の失敗ガードが、追加のシグナルを送らずに
            // 保持している状態を解放する。
            registry.release(terminalId, workspace.workspaceCwd);
          }
        }
        ws.close(
          replaySent ? 4001 : 1013,
          replaySent ? 'Terminal failed' : 'Terminal output backpressure',
        );
        return;
      }

      // 【補足】ここからが通常運転。仮のリスナー（bufferMessage / markClosed）を本番用（onMessage / cleanup）に
      // 差し替え、スナップショット（replay: 既存端末への再接続かどうか）と画面出力を送ってから、
      // 溜めていた入力を処理する。既に終了済みの端末なら exit を送って解放する。
      ws.off('message', bufferMessage);
      ws.on('message', onMessage);
      ws.on('close', cleanup);
      ws.off('error', markClosed);
      ws.on('error', cleanup);
      if (!ensureWorkspaceAvailable()) return;
      sendControl(ws, {
        type: 'snapshot',
        replay: !created,
        handlesPrimaryDa: snapshot.handlesPrimaryDa === true,
      });
      if (!sendOutput(ws, snapshot.output)) {
        cleanup();
        ws.close(1013, 'Terminal output backpressure');
        return;
      }
      if (snapshot.exited) {
        finishExited(snapshot.exitCode, true);
        return;
      }
      for (const message of pending) {
        onMessage(message.text, message.isBinary);
      }
    },
  };
}

export { TERMINAL_WS_PATH };
