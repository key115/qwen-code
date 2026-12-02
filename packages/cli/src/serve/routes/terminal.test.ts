/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { WebTerminalRegistry } from '@qwen-code/qwen-code-core';
import type { WebSocket } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { createTerminalWsHandler } from './terminal.js';

// 【補足】このファイルの役割: ./terminal.ts の createTerminalWsHandler() が作る、Web Shell のブラウザ内
// ターミナル用 WebSocket ルート `/terminal` のハンドラ（onConnection）を検証するテスト。
// - 端末の実体（PTY とスクロールバック）を持つ WebTerminalRegistry
//   （packages/core/src/services/web-terminal-registry.ts）は vi.fn() の偽物に置き換え、WebSocket も
//   EventEmitter ベースの FakeWebSocket で代用する。`ws.emit('message' | 'close' | 'pong' | 'error')` で
//   クライアント側の動作を再現し、`ws.sent` / `ws.close` の呼び出しで送信内容と切断理由を確認する。
// - プロトコル: 端末出力はバイナリ（Buffer）フレーム、先頭が NUL（\x00）のテキストフレームは JSON の制御
//   メッセージ（snapshot / exit / error / resize / release）。クローズコードは 4000=端末終了、
//   4001=失敗（再試行不可）、4002=ワークスペース/セッション利用不可、4004=解放済み、1013=一時的（再試行可）。
// - 主な検証観点: 接続時の検証、作成待ち中の入力バッファ、スナップショット再送（replay）、終了・失敗の通知、
//   背圧（backpressure）、リスナーの解除漏れ防止、ワークスペースをまたいだ端末乗っ取りの防止。

// 【補足】ワークスペース解決の結果（端末を起動するディレクトリと環境変数）。resolveWorkspace は
// cwd セレクタが '/workspace' のときだけこれを返し、それ以外は「利用不可」（undefined）を表す。
// request は既定の接続 URL（terminalId と cwd、新プロトコルを示す replay=1 を含む）。
const context = {
  workspaceCwd: '/workspace',
  env: { PATH: '/runtime/bin' },
};
const resolveWorkspace = (selector: string) =>
  selector === '/workspace' ? context : undefined;
const request = {
  url: '/terminal?terminalId=terminal%3Amanual-1&cwd=%2Fworkspace&replay=1',
} as IncomingMessage;

// 【補足】ws ライブラリの WebSocket を模した偽物。readyState は常に OPEN（1）、bufferedAmount を書き換えて
// 送信バッファの詰まり（背圧）を再現できる。send されたデータは sent 配列に記録される。
// terminate は本物と同様に 'close' イベントを発火させる。
class FakeWebSocket extends EventEmitter {
  readonly OPEN = 1;
  readonly readyState = this.OPEN;
  bufferedAmount = 0;
  readonly sent: unknown[] = [];
  readonly send = vi.fn((data: unknown) => this.sent.push(data));
  readonly close = vi.fn();
  readonly ping = vi.fn();
  readonly terminate = vi.fn(() => this.emit('close'));
}

// 【補足】送信データのうちバイナリ（Buffer）フレーム＝端末出力だけを文字列として取り出すヘルパー。
// `(data): data is Buffer =>` は型ガード（戻り値が true なら data を Buffer 型に絞り込む TypeScript の構文）。
function sentOutput(ws: FakeWebSocket): string[] {
  return ws.sent
    .filter((data): data is Buffer => Buffer.isBuffer(data))
    .map((data) => data.toString());
}

// 【補足】偽の WebTerminalRegistry を作る。readSnapshot は与えたスナップショット（既存端末の出力・終了状態・
// 所属ワークスペース・失敗状態）を返し、undefined なら「端末がまだ無い」ので create() 経路に進む。
// add*Listener は解除関数（disposer）を返す。write は既定で 'written'（書き込み成功）を返す。
function registryWithSnapshot(
  snapshot:
    | {
        output: string;
        exited: boolean;
        exitCode?: number;
        workspaceCwd: string;
        handlesPrimaryDa?: boolean;
        failed?: boolean;
        failureMessage?: string;
      }
    | undefined,
) {
  return {
    create: vi.fn(async () => ({ terminalId: 'terminal:manual-1' })),
    readSnapshot: vi.fn(() => snapshot),
    addOutputListener: vi.fn(() => vi.fn()),
    addExitListener: vi.fn(() => vi.fn()),
    addFailureListener: vi.fn(() => vi.fn()),
    resize: vi.fn(() => true),
    write: vi.fn(() => 'written'),
    release: vi.fn(),
    releaseWorkspace: vi.fn(),
  } as unknown as WebTerminalRegistry;
}

describe('terminal WebSocket route', () => {
  // 【補足】ワークスペース解決が起動コマンド（SSH ワークスペースなら ssh -tt host ...）を返した場合、
  // それが端末作成時にそのまま registry.create() へ渡されることを検証する。
  it('passes the selected SSH launch command through to the terminal registry', async () => {
    const registry = registryWithSnapshot(undefined);
    const ws = new FakeWebSocket();
    const command = {
      file: 'ssh',
      args: ['-tt', 'host', 'cd /srv/project && exec sh -l'],
    };
    await createTerminalWsHandler(registry, () => ({
      ...context,
      command,
    })).onConnection(ws as unknown as WebSocket, request);
    expect(registry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: context.workspaceCwd,
        env: context.env,
        command,
      }),
    );
    ws.emit('close');
  });

  // 【補足】replay=1 を付けない旧プロトコルのクライアントは、PTY を作る前に 4002 'Terminal protocol mismatch'
  // で切断されることを検証する（クライアントにページ再読み込みを促す）。
  it('rejects legacy replay clients before creating a PTY', async () => {
    const registry = registryWithSnapshot(undefined);
    const ws = new FakeWebSocket();
    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      { url: request.url!.replace('&replay=1', '') } as IncomingMessage,
    );
    expect(ws.close).toHaveBeenCalledWith(4002, 'Terminal protocol mismatch');
    expect(registry.create).not.toHaveBeenCalled();
    expect(registry.addOutputListener).not.toHaveBeenCalled();
  });

  // 【補足】未知のワークスペース（cwd）と長すぎる terminalId（257 文字）は、PTY を作る前に 4002 で拒否されることを検証する。
  it('rejects invalid workspaces and terminal ids before creating a PTY', async () => {
    const registry = registryWithSnapshot(undefined);
    const unknown = new FakeWebSocket();
    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      unknown as unknown as WebSocket,
      {
        url: '/terminal?terminalId=terminal%3Amanual-1&cwd=%2Funknown',
      } as IncomingMessage,
    );
    expect(unknown.close).toHaveBeenCalledWith(
      4002,
      'Terminal workspace unavailable',
    );

    const oversizedId = new FakeWebSocket();
    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      oversizedId as unknown as WebSocket,
      {
        url: `/terminal?terminalId=${'x'.repeat(257)}&cwd=%2Fworkspace`,
      } as IncomingMessage,
    );
    expect(oversizedId.close).toHaveBeenCalledWith(
      4002,
      'Terminal workspace unavailable',
    );
    expect(registry.create).not.toHaveBeenCalled();
  });

  // 【補足】端末が無い場合は解決済みのワークスペース情報（cwd・env）で create() すること、作成待ちの間に
  // 届いた入力（'echo ready\r'）を溜めておき作成完了後に書き込むこと、最初の送信が snapshot 制御フレーム
  // （新規作成なので replay: false）であることを検証する。
  // readSnapshot は 1 回目 undefined（未作成）、2 回目以降は作成済みの画面を返すよう設定している。
  it('creates with the resolved runtime context and flushes buffered input', async () => {
    let resolveCreate: ((value: { terminalId: string }) => void) | undefined;
    const registry = registryWithSnapshot(undefined);
    vi.mocked(registry.create).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
    );
    vi.mocked(registry.readSnapshot)
      .mockReturnValueOnce(undefined)
      .mockReturnValue({
        output: 'prompt $ ',
        exited: false,
        workspaceCwd: '/workspace',
      });
    const ws = new FakeWebSocket();
    const connected = createTerminalWsHandler(
      registry,
      resolveWorkspace,
    ).onConnection(ws as unknown as WebSocket, request);
    ws.emit('message', 'echo ready\r');
    resolveCreate?.({ terminalId: 'terminal:manual-1' });
    await connected;

    expect(registry.create).toHaveBeenCalledWith({
      terminalId: 'terminal:manual-1',
      workspaceCwd: '/workspace',
      env: { PATH: '/runtime/bin' },
    });
    expect(sentOutput(ws)).toContain('prompt $ ');
    expect(ws.sent[0]).toBe(
      '\x00{"type":"snapshot","replay":false,"handlesPrimaryDa":false}',
    );
    expect(registry.write).toHaveBeenCalledWith(
      'terminal:manual-1',
      'echo ready\r',
    );
  });

  // 【補足】端末作成待ちの間にソケットエラーが起きても例外が漏れず（未処理例外でプロセスを落とさず）、
  // 作成完了後に出力リスナーを登録しない（閉じた接続に配信しない）ことを検証する。
  it('handles socket errors while terminal creation is pending', async () => {
    let resolveCreate: ((value: { terminalId: string }) => void) | undefined;
    const registry = registryWithSnapshot(undefined);
    vi.mocked(registry.create).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
    );
    const ws = new FakeWebSocket();
    const connected = createTerminalWsHandler(
      registry,
      resolveWorkspace,
    ).onConnection(ws as unknown as WebSocket, request);

    expect(() => ws.emit('error', new Error('socket failed'))).not.toThrow();
    resolveCreate?.({ terminalId: 'terminal:manual-1' });
    await connected;

    expect(registry.addOutputListener).not.toHaveBeenCalled();
  });

  // 【補足】ハートビート（15 秒ごとの ping）の検証。pong が返れば切断されず、次の周期で pong が無ければ
  // terminate され、出力リスナーも解除されることを確認する（半開き接続を放置しないため）。偽タイマーで時間を進める。
  it('terminates a terminal socket that misses a heartbeat', async () => {
    vi.useFakeTimers();
    const registry = registryWithSnapshot({
      output: '',
      exited: false,
      workspaceCwd: '/workspace',
    });
    const detachOutput = vi.fn();
    vi.mocked(registry.addOutputListener).mockReturnValueOnce(detachOutput);
    const ws = new FakeWebSocket();

    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ws.ping).toHaveBeenCalledOnce();
    ws.emit('pong');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ws.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);

    expect(ws.terminate).toHaveBeenCalledOnce();
    expect(detachOutput).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  // 【補足】接続 URL に release=1 を付けると、出力を購読せずに端末を解放し、4004 'Terminal released' で
  // 閉じることを検証する（クライアントが端末タブを閉じたときの経路）。
  it('releases an exited session from the connection handshake', async () => {
    const registry = registryWithSnapshot({
      output: 'done',
      exited: true,
      exitCode: 0,
      workspaceCwd: '/workspace',
    });
    const ws = new FakeWebSocket();

    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      {
        url: `${request.url}&release=1`,
      } as IncomingMessage,
    );

    expect(registry.release).toHaveBeenCalledWith(
      'terminal:manual-1',
      '/workspace',
    );
    expect(registry.addOutputListener).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalledWith(4004, 'Terminal released');
  });

  // 【補足】既に終了済みの端末へ接続した場合、残っている出力と exit 制御フレーム（終了コード 7）を再送し、
  // 4000 で閉じて端末を解放することを検証する。終了済み端末への入力は書き込まない（黙って捨てるのではなく
  // 接続を閉じてクライアントに知らせる）。失敗リスナーの解除は 1 回だけで、close 後に二重に呼ばれない。
  it('replays the exit state and closes instead of swallowing input', async () => {
    const registry = registryWithSnapshot({
      output: 'done\r\n',
      exited: true,
      exitCode: 7,
      workspaceCwd: '/workspace',
    });
    const detachFailure = vi.fn();
    vi.mocked(registry.addFailureListener).mockReturnValueOnce(detachFailure);
    const ws = new FakeWebSocket();

    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );

    expect(sentOutput(ws)).toEqual(['done\r\n']);
    expect(ws.sent).toContain('\x00{"type":"exit","exitCode":7}');
    expect(ws.close).toHaveBeenCalledWith(4000, 'Terminal exited');
    expect(registry.release).toHaveBeenCalledWith(
      'terminal:manual-1',
      '/workspace',
    );
    expect(registry.write).not.toHaveBeenCalled();
    expect(detachFailure).toHaveBeenCalledOnce();
    ws.emit('close');
    expect(detachFailure).toHaveBeenCalledOnce();
  });

  // 【補足】接続中にバックエンド（PTY 実装）がリソース上限などで失敗した場合、エラー制御フレームを送り、
  // 再試行不可の 4001 で 1 回だけ閉じることを検証する。子プロセスはバックエンドが既に終了させているので
  // release（再度のシグナル送信）は行わない。
  it('surfaces a backend resource failure as an error frame and a non-retryable close', async () => {
    const registry = registryWithSnapshot(undefined);
    // First read misses (the create path); the second lands on the live
    // session, so the failure below is delivered to an attached socket
    // instead of racing a 'Session unavailable' teardown.
    //
    // 日本語
    // 1 回目の読み取りは空振り（作成経路）、2 回目はライブのセッションに当たる。そのため、下の失敗は
    // 'Session unavailable' による切断処理と競合することなく、接続済みのソケットへ届けられる。
    vi.mocked(registry.readSnapshot)
      .mockReturnValueOnce(undefined)
      .mockReturnValue({
        output: '',
        exited: false,
        workspaceCwd: '/workspace',
      });
    let failure: ((message: string) => void) | undefined;
    const detachFailure = vi.fn(() => {
      failure = undefined;
    });
    vi.mocked(registry.addFailureListener).mockImplementationOnce(
      (_terminalId, listener) => {
        failure = listener;
        // The real disposer unregisters the listener, so a route that
        // detaches before delivery can no longer be driven by this test.
        //
        // 日本語
        // 本物の解除関数（disposer）はリスナーの登録を解除する。したがって、配信前にリスナーを解除してしまう
        // ルートは、このテストからはもう駆動できない（failure が undefined になり、テストが失敗する）。
        return detachFailure;
      },
    );
    const ws = new FakeWebSocket();
    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );

    failure!('qwen-bun-pty resource limit reached');

    expect(ws.sent).toContain(
      '\x00{"type":"error","message":"qwen-bun-pty resource limit reached"}',
    );
    expect(ws.sent).not.toContain(
      '\x00{"type":"error","message":"Session unavailable"}',
    );
    // Delivery runs cleanup: the listener is detached and the socket closes
    // exactly once, with the non-retryable code.
    //
    // 日本語
    // 配信時に後始末が実行される: リスナーは解除され、ソケットは再試行不可のコードでちょうど 1 回だけ閉じられる。
    expect(detachFailure).toHaveBeenCalledOnce();
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(ws.close).toHaveBeenCalledWith(4001, 'Terminal failed');
    // The backend already killed the child: the session is not released by
    // signalling it again — detach only, like the exit path.
    //
    // 日本語
    // バックエンドが既に子プロセスを終了させている。そのため再度シグナルを送ってセッションを解放することはせず、
    // 終了時の経路と同様にリスナーの解除だけを行う。
    expect(registry.release).not.toHaveBeenCalled();
  });

  // 【補足】接続前に既に失敗していた端末へ接続した場合、snapshot → 保持していた出力 → error の順で送ってから
  // 失敗リスナーを解除し（送信が解除より先であることを invocationCallOrder で確認）、端末を 1 回だけ解放して
  // 4001 で閉じることを検証する。出力が空文字でも同じ手順になること（%j は値を JSON 表記でテスト名に埋め込む）。
  it.each(['held\r\n', ''])(
    'handshakes before replaying failed output %j and releases once',
    async (output) => {
      const registry = registryWithSnapshot({
        output,
        exited: false,
        workspaceCwd: '/workspace',
        failed: true,
        failureMessage: 'resource limit reached',
      });
      const detachFailure = vi.fn();
      vi.mocked(registry.addFailureListener).mockReturnValueOnce(detachFailure);
      const ws = new FakeWebSocket();

      await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
        ws as unknown as WebSocket,
        request,
      );

      expect(ws.sent).toEqual([
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
        Buffer.from(output),
        '\x00{"type":"error","message":"resource limit reached"}',
      ]);
      expect(ws.send.mock.invocationCallOrder[0]!).toBeLessThan(
        detachFailure.mock.invocationCallOrder[0]!,
      );
      expect(detachFailure).toHaveBeenCalledOnce();
      expect(registry.release).toHaveBeenCalledExactlyOnceWith(
        'terminal:manual-1',
        '/workspace',
      );
      expect(ws.close).toHaveBeenCalledOnce();
      expect(ws.close).toHaveBeenCalledWith(4001, 'Terminal failed');
    },
  );

  // 【補足】失敗済み端末の再送中に送信バッファが上限（8 MiB）を超えている場合、出力を送らずに端末を解放し、
  // 1013（一時的・背圧）で閉じることを検証する。
  it('releases a failed replay when its binary output is backpressured', async () => {
    const registry = registryWithSnapshot({
      output: 'held\r\n',
      exited: false,
      workspaceCwd: '/workspace',
      failed: true,
      failureMessage: 'resource limit reached',
    });
    const ws = new FakeWebSocket();
    ws.bufferedAmount = 8 * 1024 * 1024 + 1;
    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );
    expect(ws.sent).toEqual([
      '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
    ]);
    expect(registry.release).toHaveBeenCalledExactlyOnceWith(
      'terminal:manual-1',
      '/workspace',
    );
    expect(ws.close).toHaveBeenCalledExactlyOnceWith(
      1013,
      'Terminal output backpressure',
    );
  });

  // 【補足】失敗済み端末の再送で、1・2・3 回目の send が例外を投げた場合でも、出力・終了・失敗の 3 種類の
  // リスナーがすべて解除され、端末が 1 回だけ解放されることを検証する。リスナーは EventEmitter に実際に
  // 登録して、解除後に遅れて来たイベントが送信や二重解放を起こさないことまで確認している。
  // 例外は onConnection の reject として呼び出し元に伝わる。
  it.each([1, 2, 3])(
    'detaches and releases when failed replay send %i throws',
    async (throwAt) => {
      const registry = registryWithSnapshot({
        output: 'held\r\n',
        exited: false,
        workspaceCwd: '/workspace',
        failed: true,
        failureMessage: 'resource limit reached',
      });
      const subscriptions = new EventEmitter();
      const detachOutput = vi.fn();
      const detachExit = vi.fn();
      const detachFailure = vi.fn();
      vi.mocked(registry.addOutputListener).mockImplementationOnce(
        (_id, listener) => {
          subscriptions.on('output', listener);
          detachOutput.mockImplementation(() => {
            subscriptions.off('output', listener);
          });
          return detachOutput;
        },
      );
      vi.mocked(registry.addExitListener).mockImplementationOnce(
        (_id, listener) => {
          subscriptions.on('exit', listener);
          detachExit.mockImplementation(() => {
            subscriptions.off('exit', listener);
          });
          return detachExit;
        },
      );
      vi.mocked(registry.addFailureListener).mockImplementationOnce(
        (_id, listener) => {
          subscriptions.on('failure', listener);
          detachFailure.mockImplementation(() => {
            subscriptions.off('failure', listener);
          });
          return detachFailure;
        },
      );
      const ws = new FakeWebSocket();
      const sendError = new Error('injected send failure');
      ws.send.mockImplementation((data) => {
        if (ws.send.mock.calls.length === throwAt) throw sendError;
        return ws.sent.push(data);
      });

      await expect(
        createTerminalWsHandler(registry, resolveWorkspace).onConnection(
          ws as unknown as WebSocket,
          request,
        ),
      ).rejects.toBe(sendError);

      const frames = [
        '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":false}',
        Buffer.from('held\r\n'),
        '\x00{"type":"error","message":"resource limit reached"}',
      ];
      expect(ws.sent).toEqual(frames.slice(0, throwAt - 1));
      expect(ws.send.mock.calls).toEqual(
        frames.slice(0, throwAt).map((frame) => [frame]),
      );
      expect(detachOutput).toHaveBeenCalledOnce();
      expect(detachExit).toHaveBeenCalledOnce();
      expect(detachFailure).toHaveBeenCalledOnce();
      for (const event of ['output', 'exit', 'failure']) {
        expect(subscriptions.listenerCount(event)).toBe(0);
      }
      expect(registry.release).toHaveBeenCalledExactlyOnceWith(
        'terminal:manual-1',
        '/workspace',
      );
      subscriptions.emit('output', 'late output');
      subscriptions.emit('exit', { exitCode: 7 });
      subscriptions.emit('failure', 'late failure');
      ws.emit('close');
      expect(ws.send).toHaveBeenCalledTimes(throwAt);
      expect(registry.release).toHaveBeenCalledOnce();
      expect(ws.close).not.toHaveBeenCalled();
    },
  );

  // 【補足】後始末（失敗リスナーの解除）自体が例外を投げても、端末の解放は必ず行われることを検証する
  // （後始末の失敗で PTY が残り続けるのを防ぐため）。
  it('still releases a failed replay when cleanup throws', async () => {
    const registry = registryWithSnapshot({
      output: 'held\r\n',
      exited: false,
      workspaceCwd: '/workspace',
      failed: true,
    });
    const cleanupError = new Error('injected detach failure');
    const detachFailure = vi.fn(() => {
      throw cleanupError;
    });
    vi.mocked(registry.addFailureListener).mockReturnValueOnce(detachFailure);
    const ws = new FakeWebSocket();

    await expect(
      createTerminalWsHandler(registry, resolveWorkspace).onConnection(
        ws as unknown as WebSocket,
        request,
      ),
    ).rejects.toBe(cleanupError);

    expect(detachFailure).toHaveBeenCalledOnce();
    expect(registry.release).toHaveBeenCalledExactlyOnceWith(
      'terminal:manual-1',
      '/workspace',
    );
    expect(ws.close).not.toHaveBeenCalled();
  });

  // 【補足】接続処理の途中（スナップショット再送の直前）で端末が消えた場合、出力リスナーを解除し、
  // 'Session unavailable' のエラーフレームを送って 4002 で閉じることを検証する。
  it('closes cleanly when the session disappears before replay', async () => {
    const snapshot = {
      output: '',
      exited: false,
      workspaceCwd: '/workspace',
    };
    const registry = registryWithSnapshot(snapshot);
    const detachOutput = vi.fn();
    vi.mocked(registry.readSnapshot)
      .mockReturnValueOnce(snapshot)
      .mockReturnValueOnce(undefined);
    vi.mocked(registry.addOutputListener).mockReturnValueOnce(detachOutput);
    const ws = new FakeWebSocket();

    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );

    expect(detachOutput).toHaveBeenCalledOnce();
    expect(ws.sent).toContain(
      '\x00{"type":"error","message":"Session unavailable"}',
    );
    expect(ws.close).toHaveBeenCalledWith(4002, 'Session unavailable');
  });

  // 【補足】接続中に PTY が終了したがソケットが既に閉じている（readyState=3: CLOSED）場合、終了結果を
  // 誰も受け取っていないので端末を解放せずに保持し、再接続時に出力と exit を再送してから解放することを検証する。
  it('preserves a live PTY exit until a reconnect replays it', async () => {
    let exit: ((event: { exitCode: number }) => void) | undefined;
    const snapshot = {
      output: '',
      exited: false,
      workspaceCwd: '/workspace',
      exitCode: undefined as number | undefined,
    };
    const registry = registryWithSnapshot(snapshot);
    vi.mocked(registry.addExitListener).mockImplementationOnce(
      (_terminalId, listener) => {
        exit = listener;
        return vi.fn();
      },
    );
    const ws = new FakeWebSocket();
    const handler = createTerminalWsHandler(registry, resolveWorkspace);
    await handler.onConnection(ws as unknown as WebSocket, request);

    snapshot.output = 'done\r\n';
    snapshot.exited = true;
    snapshot.exitCode = 9;
    Object.defineProperty(ws, 'readyState', { value: 3 });
    exit?.({ exitCode: 9 });

    expect(ws.close).toHaveBeenCalledWith(4000, 'Terminal exited');
    expect(registry.release).not.toHaveBeenCalled();

    const reconnect = new FakeWebSocket();
    await handler.onConnection(reconnect as unknown as WebSocket, request);

    expect(sentOutput(reconnect)).toEqual(['done\r\n']);
    expect(reconnect.sent).toContain('\x00{"type":"exit","exitCode":9}');
    expect(registry.release).toHaveBeenCalledWith(
      'terminal:manual-1',
      '/workspace',
    );
  });

  // 【補足】ワークスペースごと端末が解放された（ここでは releaseWorkspace が終了コード 143 の exit を発火させる。143 は慣例的に SIGTERM による終了を表す）場合、
  // 接続中の WebSocket に exit を通知して 4000 で閉じることを検証する。
  it('closes an active WebSocket when its workspace is released', async () => {
    let exit: ((event: { exitCode: number }) => void) | undefined;
    const registry = registryWithSnapshot({
      output: '',
      exited: false,
      workspaceCwd: '/workspace',
    });
    vi.mocked(registry.addExitListener).mockImplementationOnce(
      (_terminalId, listener) => {
        exit = listener;
        return vi.fn();
      },
    );
    vi.mocked(registry.releaseWorkspace).mockImplementationOnce(() => {
      exit?.({ exitCode: 143 });
    });
    const ws = new FakeWebSocket();
    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );

    registry.releaseWorkspace('/workspace');

    expect(ws.sent).toContain('\x00{"type":"exit","exitCode":143}');
    expect(ws.close).toHaveBeenCalledWith(4000, 'Terminal exited');
  });

  // 【補足】既存端末への 2 つの接続（再接続時に旧接続がまだ残っている重複状態）の両方に、ライブ出力が
  // バイナリで配信されることを検証する。接続直後は snapshot（replay: true、handlesPrimaryDa を反映）と
  // スナップショット出力が送られ、既存端末なので create() は呼ばれない。
  it('sends live PTY output as binary and allows reconnect overlap', async () => {
    const listeners: Array<(data: string) => void> = [];
    const registry = registryWithSnapshot({
      output: '',
      exited: false,
      workspaceCwd: '/workspace',
      handlesPrimaryDa: true,
    });
    vi.mocked(registry.addOutputListener).mockImplementation(
      (_terminalId, listener) => {
        listeners.push(listener);
        return vi.fn();
      },
    );
    const first = new FakeWebSocket();
    const second = new FakeWebSocket();

    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      first as unknown as WebSocket,
      request,
    );
    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      second as unknown as WebSocket,
      request,
    );
    listeners[0]?.('live');
    listeners[1]?.('live');

    expect(sentOutput(first)).toContain('live');
    expect(sentOutput(second)).toContain('live');
    expect(first.sent.slice(0, 2)).toEqual([
      '\x00{"type":"snapshot","replay":true,"handlesPrimaryDa":true}',
      Buffer.from(''),
    ]);
    expect(registry.create).not.toHaveBeenCalled();
  });

  // 【補足】端末作成中にソケットが（単に）閉じた場合は、作成された端末を解放せずに残し、再接続で使えるように
  // することを検証する。閉じた接続には出力リスナーを登録しない。
  it('keeps a session created after its socket closed for reconnect', async () => {
    let resolveCreate: ((value: { terminalId: string }) => void) | undefined;
    const registry = registryWithSnapshot(undefined);
    vi.mocked(registry.create).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
    );
    const ws = new FakeWebSocket();
    const connected = createTerminalWsHandler(
      registry,
      resolveWorkspace,
    ).onConnection(ws as unknown as WebSocket, request);

    ws.emit('close');
    resolveCreate?.({ terminalId: 'terminal:manual-1' });
    await connected;

    expect(registry.release).not.toHaveBeenCalled();
    expect(registry.addOutputListener).not.toHaveBeenCalled();
  });

  // 【補足】一方、作成中にクライアントが明示的に release 制御メッセージを送ってから閉じた場合は、作成完了後に
  // 端末を解放し 4004 で閉じることを検証する（「単なる切断」と「明示的な解放」を区別する）。
  it('releases a session explicitly closed while creation is pending', async () => {
    let resolveCreate: ((value: { terminalId: string }) => void) | undefined;
    const registry = registryWithSnapshot(undefined);
    vi.mocked(registry.create).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
    );
    const ws = new FakeWebSocket();
    const connected = createTerminalWsHandler(
      registry,
      resolveWorkspace,
    ).onConnection(ws as unknown as WebSocket, request);

    ws.emit('message', '\x00{"type":"release"}');
    ws.emit('close');
    resolveCreate?.({ terminalId: 'terminal:manual-1' });
    await connected;

    expect(registry.release).toHaveBeenCalledWith(
      'terminal:manual-1',
      '/workspace',
    );
    expect(ws.close).toHaveBeenCalledWith(4004, 'Terminal released');
    expect(registry.addOutputListener).not.toHaveBeenCalled();
  });

  // 【補足】同じ terminalId の端末を別の接続が作成中の場合（retryable: true のエラー）、1013 で閉じて
  // クライアントに再試行させることを検証する。何も送信しない。
  it('retries while another connection is creating the terminal', async () => {
    const registry = registryWithSnapshot(undefined);
    vi.mocked(registry.create).mockResolvedValueOnce({
      error: 'Web terminal terminal:manual-1 is being created',
      retryable: true,
    });
    const ws = new FakeWebSocket();

    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );

    expect(ws.close).toHaveBeenCalledWith(1013, 'Terminal is being created');
    expect(ws.sent).toEqual([]);
  });

  // 【補足】WebSocket のクローズ理由は 123 バイトまでという仕様上の制限がある（超えると RangeError）。
  // エラーメッセージに長い terminalId が含まれていても、固定の短い理由文字列で閉じることを検証する。
  it('uses a bounded close reason for a long terminal id', async () => {
    const terminalId = 'x'.repeat(256);
    const registry = registryWithSnapshot(undefined);
    vi.mocked(registry.create).mockResolvedValueOnce({
      error: `Web terminal ${terminalId} is being created`,
      retryable: true,
    });
    const ws = new FakeWebSocket();
    ws.close.mockImplementation((_code, reason) => {
      if (Buffer.byteLength(String(reason)) > 123) {
        throw new RangeError('close reason too large');
      }
    });

    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      {
        url: `/terminal?terminalId=${terminalId}&cwd=%2Fworkspace&replay=1`,
      } as IncomingMessage,
    );

    expect(ws.close).toHaveBeenCalledWith(1013, 'Terminal is being created');
  });

  // 【補足】作成待ち中に溜められる入力は 64 KiB までで、超えた場合は作成完了後に端末を解放し
  // 1013 'Terminal input too large' で閉じることを検証する（メモリを際限なく使わせないため）。
  it('caps input buffered while PTY creation is pending', async () => {
    let resolveCreate: ((value: { terminalId: string }) => void) | undefined;
    const registry = registryWithSnapshot(undefined);
    vi.mocked(registry.create).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
    );
    const ws = new FakeWebSocket();
    const connected = createTerminalWsHandler(
      registry,
      resolveWorkspace,
    ).onConnection(ws as unknown as WebSocket, request);

    ws.emit('message', 'x'.repeat(64 * 1024 + 1));
    resolveCreate?.({ terminalId: 'terminal:manual-1' });
    await connected;

    expect(ws.close).toHaveBeenCalledWith(1013, 'Terminal input too large');
    expect(registry.release).toHaveBeenCalledWith(
      'terminal:manual-1',
      '/workspace',
    );
    expect(registry.addOutputListener).not.toHaveBeenCalled();
  });

  // 【補足】作成待ち中に届いた resize 制御メッセージも溜めておき、作成完了後に適用することを検証する。
  it('flushes a resize buffered while PTY creation is pending', async () => {
    let resolveCreate: ((value: { terminalId: string }) => void) | undefined;
    const registry = registryWithSnapshot(undefined);
    vi.mocked(registry.create).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
    );
    vi.mocked(registry.readSnapshot)
      .mockReturnValueOnce(undefined)
      .mockReturnValue({
        output: '',
        exited: false,
        workspaceCwd: '/workspace',
      });
    const ws = new FakeWebSocket();
    const connected = createTerminalWsHandler(
      registry,
      resolveWorkspace,
    ).onConnection(ws as unknown as WebSocket, request);

    ws.emit('message', '\x00{"type":"resize","cols":120,"rows":40}');
    resolveCreate?.({ terminalId: 'terminal:manual-1' });
    await connected;

    expect(registry.resize).toHaveBeenCalledWith('terminal:manual-1', 120, 40);
  });

  // 【補足】PTY への入力が背圧（'backpressure'）になった場合、端末は解放せずに 1013 で閉じ、クライアントに
  // 再接続させることを検証する（大きな貼り付けなどの一時的な詰まりで端末を失わないため）。
  it('reconnects without releasing on PTY input backpressure', async () => {
    const registry = registryWithSnapshot({
      output: '',
      exited: false,
      workspaceCwd: '/workspace',
    });
    vi.mocked(registry.write).mockReturnValueOnce('backpressure');
    const ws = new FakeWebSocket();
    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );

    ws.emit('message', Buffer.from('large paste'), true);

    expect(registry.release).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalledWith(1013, 'Terminal input backpressure');
  });

  // 【補足】書き込み先の端末が既に存在しない（'unavailable'）場合は、再試行不要として 4002 で閉じることを検証する。
  it('closes without retry when the terminal session is unavailable', async () => {
    const registry = registryWithSnapshot({
      output: '',
      exited: false,
      workspaceCwd: '/workspace',
    });
    vi.mocked(registry.write).mockReturnValueOnce('unavailable');
    const ws = new FakeWebSocket();
    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );

    ws.emit('message', Buffer.from('input'), true);

    expect(registry.release).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalledWith(4002, 'Session unavailable');
  });

  // 【補足】最大サイズ（4 MiB。WebTerminalRegistry が保持する出力の上限）のスナップショットを送った直後で送信バッファに 4 MiB 溜まっていても、
  // 上限（8 MiB）未満なのでライブ出力は背圧扱いされずに送られることを検証する。
  it('allows live output while a maximum-size replay is buffered', async () => {
    let output: ((data: string) => void) | undefined;
    const registry = registryWithSnapshot({
      output: 'x'.repeat(4 * 1024 * 1024),
      exited: false,
      workspaceCwd: '/workspace',
    });
    vi.mocked(registry.addOutputListener).mockImplementationOnce(
      (_terminalId, listener) => {
        output = listener;
        return vi.fn();
      },
    );
    const ws = new FakeWebSocket();
    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );
    ws.bufferedAmount = 4 * 1024 * 1024;

    output?.('live');

    expect(ws.close).not.toHaveBeenCalledWith(
      1013,
      'Terminal output backpressure',
    );
    expect(sentOutput(ws)).toContain('live');
  });

  // 【補足】送信バッファが上限（8 MiB）を超えて詰まった接続は、出力リスナーを解除して 1013 で閉じることを
  // 検証する（読まないクライアントのためにメモリを消費し続けないため）。
  it('detaches and closes a stalled output connection', async () => {
    let output: ((data: string) => void) | undefined;
    const detachOutput = vi.fn();
    const registry = registryWithSnapshot({
      output: '',
      exited: false,
      workspaceCwd: '/workspace',
    });
    vi.mocked(registry.addOutputListener).mockImplementationOnce(
      (_terminalId, listener) => {
        output = listener;
        return detachOutput;
      },
    );
    const ws = new FakeWebSocket();
    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );
    ws.bufferedAmount = 8 * 1024 * 1024 + 1;

    output?.('more output');

    expect(detachOutput).toHaveBeenCalledOnce();
    expect(ws.close).toHaveBeenCalledWith(1013, 'Terminal output backpressure');
  });

  // 【補足】接続済みソケットが閉じると、出力・終了のリスナーが解除されることを検証する（リスナーのリーク防止）。
  it('detaches listeners after an attached socket closes', async () => {
    const detachOutput = vi.fn();
    const detachExit = vi.fn();
    const registry = registryWithSnapshot({
      output: '',
      exited: false,
      workspaceCwd: '/workspace',
    });
    vi.mocked(registry.addOutputListener).mockReturnValueOnce(detachOutput);
    vi.mocked(registry.addExitListener).mockReturnValueOnce(detachExit);
    const ws = new FakeWebSocket();
    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );

    ws.emit('close');

    expect(detachOutput).toHaveBeenCalledOnce();
    expect(detachExit).toHaveBeenCalledOnce();
  });

  // 【補足】セキュリティ検証: 同じ terminalId の端末が別ワークスペース（/other）に属している場合、
  // 4002 'Terminal workspace mismatch' で拒否し、その出力（'secret'）を購読させないことを検証する。
  it('prevents a terminal id from being claimed by another workspace', async () => {
    const registry = registryWithSnapshot({
      output: 'secret',
      exited: false,
      workspaceCwd: '/other',
    });
    const ws = new FakeWebSocket();

    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );

    expect(ws.close).toHaveBeenCalledWith(4002, 'Terminal workspace mismatch');
    expect(registry.addOutputListener).not.toHaveBeenCalled();
  });

  // 【補足】制御メッセージの扱いを検証する:
  // - NUL で始まるが JSON として不正なテキストは、入力としても書き込まずに破棄する。
  // - バイナリフレームは中身が制御メッセージの形でも、端末への入力として書き込む。
  // - 上限（1000）を超える resize は無視し、正しい resize は適用する。
  // - テキストの release 制御で端末を解放し 4004 で閉じる。
  it('handles release and resize controls while dropping invalid text controls', async () => {
    const registry = registryWithSnapshot({
      output: '',
      exited: false,
      workspaceCwd: '/workspace',
    });
    const ws = new FakeWebSocket();
    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );

    ws.emit('message', '\x00not-json');
    ws.emit('message', Buffer.from('\x00{"type":"release"}'), true);
    ws.emit('message', '\x00{"type":"resize","cols":1001,"rows":40}');
    ws.emit('message', '\x00{"type":"resize","cols":120,"rows":40}');
    ws.emit('message', '\x00{"type":"release"}');

    expect(registry.write).not.toHaveBeenCalledWith(
      'terminal:manual-1',
      '\x00not-json',
    );
    expect(registry.write).not.toHaveBeenCalledWith(
      'terminal:manual-1',
      '\x00{"type":"resize","cols":1001,"rows":40}',
    );
    expect(registry.write).toHaveBeenCalledWith(
      'terminal:manual-1',
      '\x00{"type":"release"}',
    );
    expect(registry.resize).toHaveBeenCalledWith('terminal:manual-1', 120, 40);
    expect(registry.release).toHaveBeenCalledWith(
      'terminal:manual-1',
      '/workspace',
    );
    expect(ws.close).toHaveBeenCalledWith(4004, 'Terminal released');
  });

  // 【補足】入力や resize の処理時にワークスペースが利用不可になっていた場合、書き込み・resize をせずに
  // エラーフレームを送って 4002 で閉じ、端末は解放しない（ワークスペースが戻れば再接続で使える）ことを検証する。
  // 最後に、ワークスペースが戻った状態で再接続すると出力リスナーが再登録される（端末が残っている）ことも確認する。
  it.each([
    { name: 'input', data: Buffer.from('pwd\r'), isBinary: true },
    {
      name: 'resize',
      data: '\x00{"type":"resize","cols":80,"rows":24}',
      isBinary: false,
    },
  ])(
    'reports an error when the workspace becomes unavailable during $name',
    async ({ data, isBinary }) => {
      let available = true;
      const registry = registryWithSnapshot({
        output: '',
        exited: false,
        workspaceCwd: '/workspace',
      });
      const ws = new FakeWebSocket();
      await createTerminalWsHandler(registry, () =>
        available ? context : undefined,
      ).onConnection(ws as unknown as WebSocket, request);

      available = false;
      ws.emit('message', data, isBinary);

      expect(ws.sent).toContain(
        '\x00{"type":"error","message":"Terminal workspace unavailable"}',
      );
      expect(registry.release).not.toHaveBeenCalled();
      expect(ws.close).toHaveBeenCalledWith(
        4002,
        'Terminal workspace unavailable',
      );
      expect(registry.write).not.toHaveBeenCalled();
      expect(registry.resize).not.toHaveBeenCalled();

      available = true;
      await createTerminalWsHandler(registry, () => context).onConnection(
        new FakeWebSocket() as unknown as WebSocket,
        request,
      );
      expect(registry.addOutputListener).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】出力の配信時にワークスペースが利用不可になっていた場合、その出力を送らず（情報漏洩防止）、
  // エラーフレームを送って 4002 で閉じることを検証する。
  it('stops output when the workspace becomes unavailable', async () => {
    let available = true;
    let output: ((data: string) => void) | undefined;
    const registry = registryWithSnapshot({
      output: '',
      exited: false,
      workspaceCwd: '/workspace',
    });
    vi.mocked(registry.addOutputListener).mockImplementationOnce(
      (_terminalId, listener) => {
        output = listener;
        return vi.fn();
      },
    );
    const ws = new FakeWebSocket();
    await createTerminalWsHandler(registry, () =>
      available ? context : undefined,
    ).onConnection(ws as unknown as WebSocket, request);

    available = false;
    output?.('secret output');

    expect(sentOutput(ws)).not.toContain('secret output');
    expect(ws.sent).toContain(
      '\x00{"type":"error","message":"Terminal workspace unavailable"}',
    );
    expect(ws.close).toHaveBeenCalledWith(
      4002,
      'Terminal workspace unavailable',
    );
  });

  // 【補足】端末作成が再試行不可のエラー（retryable なし）で失敗した場合、4001 'Terminal unavailable' で閉じることを検証する。
  it('rejects create failures with a non-retryable close code', async () => {
    const registry = registryWithSnapshot(undefined);
    vi.mocked(registry.create).mockResolvedValueOnce({
      error: 'PTY unavailable',
    });
    const ws = new FakeWebSocket();

    await createTerminalWsHandler(registry, resolveWorkspace).onConnection(
      ws as unknown as WebSocket,
      request,
    );

    expect(ws.close).toHaveBeenCalledWith(4001, 'Terminal unavailable');
  });
});
