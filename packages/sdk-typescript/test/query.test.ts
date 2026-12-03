import { describe, expect, it } from 'vitest';
import { Query } from '../src/query/Query.js';
import type { Transport } from '../src/transport/Transport.js';
import {
  ControlRequestType,
  type CLIControlRequest,
  type CLIControlResponse,
} from '../src/types/protocol.js';

// 【補足】このファイルの役割: TypeScript SDK の Query クラス（src/query/Query.ts）の単体テスト。
// Query は CLI 子プロセスとの通信路（Transport）上で制御プロトコル（control_request / control_response）を
// やり取りし、request_id で応答を対応付ける。ここでは主に continueLastTurn()（中断された直前のターンを再開する
// 制御要求 continue_last_turn）について、成功・CLI エラー・タイムアウト・トランスポート終了/異常時に
// 待機中の Promise が必ず resolve/reject され、ハングしないことを検証する。
// 本物の CLI は起動せず、メモリ上で動く MockTransport / ThrowingTransport を差し込む。

// 【補足】読み取りループに「トランスポートが閉じた」ことを伝える番兵（sentinel）値。
// Symbol は他のどんな値とも一致しない一意な値なので、通常メッセージと取り違えない。
const CLOSED = Symbol('closed');

// 【補足】テスト用の偽トランスポート。
// - write(): Query が CLI に送った JSON を解析して writes に記録し、waitForWrite() の待機者を起こす
// - pushMessage(): CLI→SDK 方向のメッセージを模擬して投入する（読み取り待ちがいれば直接渡し、いなければ溜める）
// - readMessages(): 非同期ジェネレータ（async *）。溜まったメッセージを順に yield し、無ければ次の push か close まで待つ
// - waitForWrite(i): i 番目の書き込み（0 番目は initialize 要求）が届くまで待つ
// 「待機者の resolve 関数を配列に積んでおき、イベント発生時に呼ぶ」のは、Java の wait/notify を Promise で表現する定番パターン。
class MockTransport implements Transport {
  readonly isReady = true;
  readonly exitError = null;
  readonly writes: CLIControlRequest[] = [];

  private closed = false;
  private readonly messages: unknown[] = [];
  private readonly messageWaiters: Array<
    (message: unknown | typeof CLOSED) => void
  > = [];
  private readonly writeWaiters: Array<() => void> = [];

  close(): Promise<void> {
    this.closed = true;
    for (const resolve of this.messageWaiters.splice(0)) {
      resolve(CLOSED);
    }
    return Promise.resolve();
  }

  waitForExit(): Promise<void> {
    return Promise.resolve();
  }

  write(message: string): void {
    this.writes.push(JSON.parse(message) as CLIControlRequest);
    for (const resolve of this.writeWaiters.splice(0)) {
      resolve();
    }
  }

  pushMessage(message: unknown): void {
    const resolve = this.messageWaiters.shift();
    if (resolve) {
      resolve(message);
      return;
    }
    this.messages.push(message);
  }

  async *readMessages(): AsyncGenerator<unknown, void, unknown> {
    while (true) {
      if (this.messages.length > 0) {
        yield this.messages.shift();
        continue;
      }
      if (this.closed) {
        return;
      }
      const next = await new Promise<unknown | typeof CLOSED>((resolve) => {
        this.messageWaiters.push(resolve);
      });
      if (next === CLOSED) {
        return;
      }
      yield next;
    }
  }

  async waitForWrite(index: number): Promise<CLIControlRequest> {
    while (this.writes.length <= index) {
      await new Promise<void>((resolve) => {
        this.writeWaiters.push(resolve);
      });
    }
    return this.writes[index]!;
  }
}

/**
 * Transport whose read loop crashes (throws) after the initialize handshake
 * instead of closing cleanly via EOF. It replies to the INITIALIZE control
 * request so `query.initialized` resolves, then — once the next control request
 * has been written (e.g. continue_last_turn) — throws from `readMessages`,
 * exercising the message-router catch path that calls `finishTransportRead(err)`.
 *
 * 日本語
 * initialize ハンドシェイクの後、EOF できれいに閉じるのではなく読み取りループがクラッシュ（例外送出）する
 * トランスポート。INITIALIZE 制御要求には応答して `query.initialized` を解決させ、その後
 * 次の制御要求（例: continue_last_turn）が書き込まれた時点で `readMessages` から例外を投げる。
 * これにより、メッセージルーターの catch 経路（`finishTransportRead(err)` を呼ぶ箇所）を通す。
 */
class ThrowingTransport implements Transport {
  readonly isReady = true;
  readonly exitError = null;
  readonly writes: CLIControlRequest[] = [];

  private readonly writeWaiters: Array<() => void> = [];

  constructor(private readonly readError: Error) {}

  close(): Promise<void> {
    return Promise.resolve();
  }

  waitForExit(): Promise<void> {
    return Promise.resolve();
  }

  write(message: string): void {
    this.writes.push(JSON.parse(message) as CLIControlRequest);
    for (const resolve of this.writeWaiters.splice(0)) {
      resolve();
    }
  }

  private waitForWrite(index: number): Promise<CLIControlRequest> {
    return new Promise((resolve) => {
      const check = () => {
        if (this.writes.length > index) {
          resolve(this.writes[index]!);
          return;
        }
        this.writeWaiters.push(check);
      };
      check();
    });
  }

  async *readMessages(): AsyncGenerator<unknown, void, unknown> {
    // Reply to INITIALIZE so the handshake completes.
    // ハンドシェイクを完了させるため INITIALIZE に応答する。
    const initializeRequest = await this.waitForWrite(0);
    yield controlSuccess(initializeRequest, null);

    // Wait until the caller's follow-up control request is in flight, then
    // crash the read loop instead of returning (clean EOF).
    // 呼び出し側の後続の制御要求が送信中になるまで待ち、その後（正常な EOF として return するのではなく）
    // 読み取りループを例外でクラッシュさせる。
    await this.waitForWrite(1);
    throw this.readError;
  }
}

// 【補足】指定した要求（request_id）への成功応答（control_response）を CLI 側から返す形で作る補助関数。
function controlSuccess(
  request: CLIControlRequest,
  response: Record<string, unknown> | null,
): CLIControlResponse {
  return {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: request.request_id,
      response,
    },
  };
}

// 【補足】指定した要求への失敗応答（subtype: 'error'）を作る補助関数。
function controlError(
  request: CLIControlRequest,
  error: string,
): CLIControlResponse {
  return {
    type: 'control_response',
    response: {
      subtype: 'error',
      request_id: request.request_id,
      error,
    },
  };
}

describe('Query', () => {
  // 【補足】正常系: 手順は (1) 最初の書き込み＝initialize 要求に成功応答して初期化完了を待つ、
  // (2) continueLastTurn() が subtype のみの continue_last_turn 要求を送る、(3) CLI の応答 payload がそのまま返る。
  it('sends continue_last_turn control request and returns the payload', async () => {
    const transport = new MockTransport();
    const query = new Query(transport, {
      timeout: { controlRequest: 1000 },
    });

    const initializeRequest = await transport.waitForWrite(0);
    expect(initializeRequest.request.subtype).toBe(
      ControlRequestType.INITIALIZE,
    );
    transport.pushMessage(controlSuccess(initializeRequest, null));
    await query.initialized;

    const continuePromise = query.continueLastTurn();
    const continueRequest = await transport.waitForWrite(1);
    expect(continueRequest.request).toEqual({
      subtype: ControlRequestType.CONTINUE_LAST_TURN,
    });

    const payload = {
      accepted: true,
      interruption: 'interrupted_prompt',
    };
    transport.pushMessage(controlSuccess(continueRequest, payload));

    await expect(continuePromise).resolves.toEqual(payload);
    await query.close();
  });

  // 【補足】応答が来る前にトランスポートが閉じた（EOF）場合、待機中の Promise が
  // 「Transport closed before control response」で reject されることを確認する（永久に待たない）。
  it('rejects continueLastTurn when the transport closes before the response', async () => {
    const transport = new MockTransport();
    const query = new Query(transport, {
      timeout: { controlRequest: 1000 },
    });

    const initializeRequest = await transport.waitForWrite(0);
    transport.pushMessage(controlSuccess(initializeRequest, null));
    await query.initialized;

    const continuePromise = query.continueLastTurn();
    await transport.waitForWrite(1);
    await transport.close();

    await expect(continuePromise).rejects.toThrow(
      'Transport closed before control response',
    );
    await query.close();
  });

  // 【補足】読み取りループが例外で落ちた場合は、その例外自体で待機中の要求が reject されることを確認する。
  it('rejects continueLastTurn when the transport read loop throws', async () => {
    const readError = new Error('transport read crashed');
    const transport = new ThrowingTransport(readError);
    const query = new Query(transport, {
      timeout: { controlRequest: 1000 },
    });

    await query.initialized;

    // The control request write unblocks the read loop, which then throws and
    // rejects this pending request via finishTransportRead(err).
    // 制御要求の書き込みで読み取りループの待ちが解け、ループが例外を投げ、
    // finishTransportRead(err) 経由でこの保留中の要求を reject する。
    const continuePromise = query.continueLastTurn();

    await expect(continuePromise).rejects.toThrow('transport read crashed');
    await query.close();
  });

  // 【補足】SDK 内蔵 MCP サーバー（SDK MCP）宛ての応答待ち（pendingMcpResponses）も、
  // トランスポート終了時にまとめて reject されることを確認する。
  it('rejects pending MCP responses when the transport read loop ends', async () => {
    const transport = new MockTransport();
    const query = new Query(transport, {
      timeout: { controlRequest: 1000 },
    });

    const initializeRequest = await transport.waitForWrite(0);
    transport.pushMessage(controlSuccess(initializeRequest, null));
    await query.initialized;

    // ponytail: inject a pending MCP response directly instead of standing up a
    // full SDK MCP server + tool-call handshake — finishTransportRead drains
    // pendingMcpResponses the same way regardless of how the entry got there.
    // 簡略化: 完全な SDK MCP サーバーとツール呼び出しのハンドシェイクを用意する代わりに、保留中の MCP 応答を直接差し込む。
    // エントリがどう追加されたかに関係なく、finishTransportRead は pendingMcpResponses を同じように処理し尽くすため。
    // 【補足】`let rejectMcp!:` の `!` は「後で必ず代入される」と型チェッカーに伝える確定代入アサーション。
    // private な pendingMcpResponses へは `as unknown as {...}` で型を付け替えてアクセスしている（テスト専用の手法）。
    let rejectMcp!: (error: Error) => void;
    const mcpPending = new Promise<never>((_resolve, reject) => {
      rejectMcp = reject;
    });
    (
      query as unknown as {
        pendingMcpResponses: Map<string, { reject: (error: Error) => void }>;
      }
    ).pendingMcpResponses.set('server:1', { reject: rejectMcp });

    // Transport EOF ends the read loop, which calls finishTransportRead().
    // トランスポートの EOF で読み取りループが終わり、finishTransportRead() が呼ばれる。
    await transport.close();

    await expect(mcpPending).rejects.toThrow(
      'Transport closed before control response',
    );
    await query.close();
  });

  // 【補足】CLI の出力（stdout）が終わっただけでは Query 自体は閉じないことを確認する。
  // setTimeout(0) で 1 tick 待って読み取りループの終了処理を走らせた後でも、endInput()（入力側の終了通知）が例外にならない。
  it('does not close the query when the transport output ends', async () => {
    const transport = new MockTransport();
    const query = new Query(transport, {
      timeout: { controlRequest: 1000 },
    });

    const initializeRequest = await transport.waitForWrite(0);
    transport.pushMessage(controlSuccess(initializeRequest, null));
    await query.initialized;

    await transport.close();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(() => query.endInput()).not.toThrow();
    await query.close();
  });

  // 【補足】CLI がエラー応答を返したら、そのエラーメッセージで reject されることを確認する。
  it('rejects continueLastTurn when the CLI returns a control error', async () => {
    const transport = new MockTransport();
    const query = new Query(transport, {
      timeout: { controlRequest: 1000 },
    });

    const initializeRequest = await transport.waitForWrite(0);
    transport.pushMessage(controlSuccess(initializeRequest, null));
    await query.initialized;

    const continuePromise = query.continueLastTurn();
    const continueRequest = await transport.waitForWrite(1);
    transport.pushMessage(controlError(continueRequest, 'no turn to continue'));

    await expect(continuePromise).rejects.toThrow('no turn to continue');
    await query.close();
  });

  // 【補足】CLI が応答しない場合、設定したタイムアウト（controlRequest: 25ms）で
  // 「Control request timeout: continue_last_turn」として reject されることを確認する。
  it('rejects continueLastTurn when the control request times out', async () => {
    const transport = new MockTransport();
    const query = new Query(transport, {
      timeout: { controlRequest: 25 },
    });

    const initializeRequest = await transport.waitForWrite(0);
    transport.pushMessage(controlSuccess(initializeRequest, null));
    await query.initialized;

    const continuePromise = query.continueLastTurn();
    await transport.waitForWrite(1);

    await expect(continuePromise).rejects.toThrow(
      'Control request timeout: continue_last_turn',
    );
    await query.close();
  });
});
