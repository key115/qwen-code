/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// #14147: the SSE observer and event projection the hosted gate drivers
// used to carry as private copies (FG6e's hosted-sse-gap-driver.ts and
// FG8's hosted-monitor-run-fault-driver.ts held byte-identical parse loops
// and field mappings). One class serves both surfaces of a Session's event
// stream: `public` (the snake_case /v1/agents feed) and `web` (the
// camelCase WebShell feed).
//
// 日本語
// #14147: Hosted ゲート用ドライバーが private なコピーとして持っていた SSE オブザーバーとイベント射影
// （FG6e の hosted-sse-gap-driver.ts と FG8 の hosted-monitor-run-fault-driver.ts が、バイト単位で同一の
// パースループとフィールド対応表を持っていた）を共通化したもの。1 つのクラスで Session のイベントストリームの
// 2 つの面（surface）を扱う: `public`（snake_case の /v1/agents フィード）と `web`（camelCase の WebShell フィード）。
//
// 【補足】このファイルの役割:
// - SseObserver: managed-agent-server（Spring）の SSE（Server-Sent Events）エンドポイントに接続し、
//   受信したフレームを frames に蓄積しながら、id と payload の sequence/type の整合性を検査する。
// - projectEvents(): DB（イベントテーブル）の行を、各 surface が返すはずの JSON 形に変換する
//   （ドライバーが「SSE で受けた内容 == DB に確定した内容」を突き合わせるための期待値生成）。

import assert from 'node:assert/strict';
import { waitUntil } from './hosted-harness-process.js';

// 【補足】受信した SSE の 1 イベント。id は `id:` 行（= イベントの sequence）、event は `event:` 行、
// data は `data:` 行を JSON パースしたもの。
export type SseFrame = {
  id: number;
  event: string;
  data: Record<string, unknown>;
};

// 【補足】使い方: new SseObserver({...}) → start(after) でストリーム受信を開始（バックグラウンドの task で読み続ける）
// → through(seq) / terminalOfOtherTurn() で到着を待つ → close() で中断して受信中の例外を再送出。
// failure には受信ループ中の例外（自分で abort した場合を除く）が入り、待機メソッドで投げ直される。
// 【補足】コンストラクタ引数の `private readonly opts` は TypeScript のパラメータプロパティ
// （引数宣言だけでフィールド定義と代入を兼ねる。Java には無い省略記法）。
export class SseObserver {
  readonly frames: SseFrame[] = [];
  readonly controller = new AbortController();
  task?: Promise<void>;
  failure?: unknown;

  constructor(
    private readonly opts: {
      readonly surface: 'public' | 'web';
      readonly sessionId: string;
      readonly storeUrl: string;
      readonly tenantId: string;
      readonly timeoutMs: number;
    },
  ) {}

  // 【補足】after はリプレイ開始位置（この sequence より後のイベントから受け取る）。
  // public 面: GET .../events?stream=true に Last-Event-ID ヘッダーで再開位置を渡す（SSE 標準の再接続方式）。
  // web 面: POST /api/agent/web-shell/v1/events/stream にボディ { sessionId, afterSequence } で渡す。
  // signal は AbortSignal.any() で「close() による手動中断」と「timeoutMs 経過」のどちらかで中断されるよう合成する。
  // 応答ヘッダー確認までを await し、ボディの読み取りは this.task の非同期関数に任せてすぐ返る。
  async start(after?: number) {
    const { surface, sessionId, storeUrl, tenantId, timeoutMs } = this.opts;
    const response = await fetch(
      new URL(
        surface === 'public'
          ? `/v1/agents/sessions/${sessionId}/events?stream=true&after=0`
          : '/api/agent/web-shell/v1/events/stream',
        storeUrl,
      ),
      {
        method: surface === 'public' ? 'GET' : 'POST',
        headers: {
          'X-Qwen-Tenant-Id': tenantId,
          Accept: 'text/event-stream',
          ...(surface === 'web' ? { 'Content-Type': 'application/json' } : {}),
          ...(surface === 'public' && after !== undefined
            ? { 'Last-Event-ID': String(after) }
            : {}),
        },
        ...(surface === 'web'
          ? {
              body: JSON.stringify({
                sessionId,
                afterSequence: after ?? 0,
              }),
            }
          : {}),
        signal: AbortSignal.any([
          this.controller.signal,
          AbortSignal.timeout(timeoutMs),
        ]),
      },
    );
    assert.equal(response.status, 200);
    assert.match(
      response.headers.get('content-type') ?? '',
      /text\/event-stream/,
    );
    const reader = response
      .body!.pipeThrough(new TextDecoderStream())
      .getReader();
    // 【補足】SSE のパース: 受信テキストを pending に溜め、空行（"\n\n"）区切りで 1 イベントのブロックを切り出す。
    // ブロック内の `data:` 行を連結して JSON とし、`id:` と `event:` 行を取り出す。data の無いブロック
    // （コメントやハートビート）は読み飛ばす。即時実行の async 関数（IIFE）なので start() は待たずに戻る。
    this.task = (async () => {
      let pending = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += value;
          let end: number;
          while ((end = pending.indexOf('\n\n')) >= 0) {
            const block = pending.slice(0, end);
            pending = pending.slice(end + 2);
            const lines = block.split('\n');
            const data = lines
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trimStart())
              .join('\n');
            if (!data) continue;
            const idRaw = lines
              .find((line) => line.startsWith('id:'))
              ?.slice(3)
              .trim();
            // Validate the cursor format before numeric conversion: a
            // malformed id (1e0, 0x1, +2) coerces to a valid number and
            // would mask the cursor-format regression the replay and
            // continuity assertions rely on.
            // 日本語
            // 数値変換の前にカーソル形式を検証する: 不正な id（1e0, 0x1, +2）も Number() では有効な数値に
            // 変換されてしまい、リプレイと連続性のアサーションが依存しているカーソル形式の退行を覆い隠してしまう。
            assert.match(idRaw ?? '', /^\d+$/);
            const frame = {
              id: Number(idRaw),
              event:
                lines
                  .find((line) => line.startsWith('event:'))
                  ?.slice(6)
                  .trim() ?? '',
              data: JSON.parse(data) as Record<string, unknown>,
            };
            assert.equal(
              frame.id,
              frame.data['sequence'],
              'SSE id must equal payload sequence',
            );
            assert.equal(frame.event, frame.data['type']);
            this.frames.push(frame);
          }
        }
      } catch (cause) {
        // 【補足】close() で自ら中断した場合の AbortError は正常終了扱い。それ以外（アサーション失敗、
        // タイムアウト、接続断など）は failure に保存し、待機メソッドや close() で投げ直す。
        if (!this.controller.signal.aborted) this.failure = cause;
      } finally {
        reader.releaseLock();
      }
    })();
  }

  /** The turn a frame belongs to, read in the surface's own key style. （フレームが属するターン ID を、その surface のキー表記で読み取る。） */
  turnIdOf(frame: SseFrame): string | undefined {
    const value =
      frame.data[this.opts.surface === 'web' ? 'turnId' : 'turn_id'];
    return typeof value === 'string' ? value : undefined;
  }

  // 【補足】指定した sequence 以上のフレームが届くまで最大 10 秒待つ（30ms 間隔のポーリング。
  // waitUntil は hosted-harness-process.ts）。受信ループが失敗していれば即座に例外を投げる。
  async through(sequence: number) {
    await waitUntil(() => {
      if (this.failure) throw this.failure;
      return this.frames.some((frame) => frame.id >= sequence);
    }, 10_000);
  }

  /** Wait until a terminal frame of a turn other than `exclude` arrived. （`exclude` 以外のターンの終端フレームが届くまで待つ。） */
  // 【補足】terminal === true はターン終了（完了・失敗・キャンセル等）を表すイベント。最大 120 秒待つ。
  async terminalOfOtherTurn(exclude: string) {
    await waitUntil(() => {
      if (this.failure) throw this.failure;
      return this.frames.some((frame) => {
        const turnId = this.turnIdOf(frame);
        return (
          frame.data['terminal'] === true &&
          turnId !== undefined &&
          turnId !== exclude
        );
      });
    }, 120_000);
  }

  // 【補足】受信を中断し、受信タスクの終了を待ってから、記録された失敗があれば投げ直す。
  async close() {
    this.controller.abort();
    await this.task;
    if (this.failure) throw this.failure;
  }
}

/**
 * The events one case's Session committed, projected exactly the way the
 * public/WebShell surfaces shape them: snake_case keys and second-precision
 * created_at on the public surface, camelCase keys and raw gmt_create on
 * the WebShell surface.
 *
 * 日本語
 * 1 ケース分の Session が確定（コミット）したイベントを、public/WebShell 各面が整形するのとまったく同じ形に
 * 射影する: public 面は snake_case キーで created_at は秒精度、WebShell 面は camelCase キーで
 * gmt_create（ミリ秒）をそのまま使う。
 * 【補足】rows は DB のイベントテーブルの行（sequence_id, event_type, data_json, is_terminal 等）。
 * 値が null の項目（item_id 等）は出力から除く。is_terminal は DB により 0/1 か boolean で返るので
 * Boolean() で正規化する。web 面では正規表現で `_x` → `X` に置換してキーを camelCase 化する。
 */
export function projectEvents(
  rows: Array<Record<string, unknown>>,
  surface: string,
) {
  return rows.map((row) => {
    const fields: Record<string, unknown> = {
      schema_version: row['schema_version'],
      projection_version: row['projection_version'],
      sequence: row['sequence_id'],
      event_id: row['event_id'],
      session_id: row['session_id'],
      turn_id: row['turn_id'],
      item_id: row['item_id'],
      content_part_id: row['content_part_id'],
      type: row['event_type'],
      created_at:
        surface === 'public'
          ? Math.floor(Number(row['gmt_create']) / 1000)
          : row['gmt_create'],
      data: JSON.parse(String(row['data_json'])),
      terminal: Boolean(row['is_terminal']),
    };
    return Object.fromEntries(
      Object.entries(fields)
        .filter(([, value]) => value !== null)
        .map(([key, value]) => [
          surface === 'web'
            ? key.replace(/_([a-z])/g, (_, letter: string) =>
                letter.toUpperCase(),
              )
            : key,
          value,
        ]),
    );
  });
}
