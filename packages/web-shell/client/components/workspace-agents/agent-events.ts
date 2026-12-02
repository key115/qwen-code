/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Client for the session-agents stream under `/workspaces/:ws/agent/`
 * (`session-events?sessionId=`: a chat session's live agent runs). The roster
 * has no stream; the Agents page polls it.
 *
 * `fetch` rather than `EventSource`: the daemon wants a bearer header, which
 * `EventSource` cannot send. Frames are plain `event:` + one `data:` line.
 *
 * 日本語
 * `/workspaces/:ws/agent/` 配下のセッションエージェント用ストリーム（`session-events?sessionId=`:
 * チャットセッション内のエージェントのライブ実行）のクライアント。ロスター（エージェント一覧）には
 * ストリームが無く、Agents ページがポーリングで取得する。
 *
 * `EventSource` ではなく `fetch` を使う: デーモンは Bearer ヘッダーを要求するが、`EventSource` は
 * 任意のヘッダーを送れないため。フレームは単純な `event:` 行 + `data:` 行 1 つの形式。
 *
 * 【補足】このファイルの役割: SSE（Server-Sent Events）を fetch + ReadableStream で自前パースし、
 * 同じ URL・トークンの購読者で 1 本の接続を共有、切断時は指数バックオフ（exponential backoff,
 * 1 秒 → 最大 15 秒）で再接続する。呼び出し元は ./session-agents-api.ts（subscribeAgentStream）、
 * 状態型 AgentStreamState は ./use-session-agent-runs.ts でも使われる。
 */

// 【補足】ストリームの接続状態。'closed' の間、購読側はポーリングで代替する。
export type AgentStreamState = 'open' | 'closed';

// 【補足】再接続待ち時間の上限（ミリ秒）。`15_000` の `_` は数値の桁区切り（Java と同じ）。
const MAX_RETRY_MS = 15_000;

// 【補足】共有接続 1 本分の情報。listeners は購読者ごとのコールバック群、state は最新の接続状態、
// stop は接続を止める関数。

interface SharedStream {
  listeners: Set<{
    onEvent: (event: unknown) => void;
    onState: (state: AgentStreamState) => void;
    request: (signal: AbortSignal) => Promise<Response>;
    onDisconnect: () => void;
  }>;
  state: AgentStreamState;
  stop: () => void;
}

// 【補足】モジュール全体で共有する接続表（キー: URL + 改行 + トークン）。モジュールスコープの変数なので、
// 同じページ内のすべての購読者から参照されるシングルトン的な存在。
const shared = new Map<string, SharedStream>();

/**
 * Subscribes to a workspace's stream. Subscribers of the same URL share one
 * connection: browsers allow only a handful per origin, and the sidebar plus
 * an open conversation would otherwise hold several for the same workspace.
 *
 * 日本語
 * ワークスペースのストリームを購読する。同じ URL の購読者は 1 本の接続を共有する: ブラウザは
 * オリジンごとに少数の同時接続しか許さず、共有しないとサイドバーと開いている会話が同じ
 * ワークスペースに対して複数の接続を持ってしまう。
 *
 * 【補足】引数: onEvent（JSON 化済みイベント受信）、onState（open/closed の変化通知）、
 * request（AbortSignal を受けて fetch を行う関数。実際の接続には最初の購読者の request が使われる）、
 * onDisconnect（一度確立した接続が切れたとき）。戻り値は購読解除関数で、
 * 最後の購読者が解除したら接続自体を止めて共有表から削除する。
 * `<T = unknown>` は既定値付きのジェネリクス型引数。
 */
export function subscribeAgentStream<T = unknown>(
  url: string,
  token: string | undefined,
  onEvent: (event: T) => void,
  onState: (state: AgentStreamState) => void,
  request: (signal: AbortSignal) => Promise<Response>,
  onDisconnect: () => void,
): () => void {
  const key = `${url}\n${token ?? ''}`;
  // Every subscriber of one URL reads the same stream, so they agree on `T`.
  // 1 つの URL の購読者はすべて同じストリームを読むので、`T` は一致している（だからキャストしてよい）。
  const listener = {
    onEvent: onEvent as (event: unknown) => void,
    onState,
    request,
    onDisconnect,
  };
  let entry = shared.get(key);
  // 【補足】初回の購読者なら接続を新規作成。stop は openStream() の戻り値で後から差し替える
  // （作成時点では空関数のプレースホルダー）。
  if (!entry) {
    const created: SharedStream = {
      listeners: new Set([listener]),
      state: 'closed',
      stop: () => {},
    };
    created.stop = openStream(
      created.listeners,
      (event) => {
        for (const listener of created.listeners) listener.onEvent(event);
      },
      (state) => {
        created.state = state;
        for (const listener of created.listeners) listener.onState(state);
      },
    );
    shared.set(key, created);
    entry = created;
  } else {
    entry.listeners.add(listener);
    // A late joiner polls while the shared stream is down.
    // 後から参加した購読者には現在の状態を即座に通知する。共有ストリームが落ちていれば、その購読者はポーリングする。
    onState(entry.state);
  }
  // 【補足】`shared.get(key) !== current` の確認は、既に別の接続に置き換わっていた場合に
  // 新しい接続を誤って削除・停止しないための防御。
  const current = entry;
  return () => {
    current.listeners.delete(listener);
    if (current.listeners.size > 0 || shared.get(key) !== current) return;
    shared.delete(key);
    current.stop();
  };
}

// 【補足】実際の接続ループ。読み込み → 切断/失敗 → 'closed' 通知 → 待機 → 再接続、を stop されるまで繰り返す。
// 戻り値の関数を呼ぶと stopped を立てて進行中の fetch を AbortController で中断する。
function openStream(
  listeners: SharedStream['listeners'],
  onEvent: (event: unknown) => void,
  onState: (state: AgentStreamState) => void,
): () => void {
  let stopped = false;
  let controller: AbortController | undefined;
  let retryMs = 1_000;
  // 【補足】accepted: 今回の接続が正しいイベントストリームとして受理されたか（onDisconnect を呼ぶかの判定用）。
  let accepted = false;

  const readOnce = async () => {
    accepted = false;
    controller = new AbortController();
    // 【補足】Set の先頭（最も古い購読者）の request を使って接続する。購読者がいなければ何もしない。
    const listener = listeners.values().next().value;
    if (!listener) return;
    const response = await listener.request(controller.signal);
    // A proxy, or a route mounted after startup, can answer 200 with HTML —
    // `threads-api.ts` guards its own calls against the same thing. Only an
    // event stream counts as open: reporting anything else as `'open'` resets
    // `retryMs` on every cycle, so the backoff never grows and the resulting
    // open/closed flap keeps recreating the consumers' poll intervals before
    // they can elapse.
    // プロキシや、起動後にマウントされたルートは HTML で 200 を返すことがある —
    // `threads-api.ts` も自身の呼び出しで同じ事態を防いでいる。イベントストリームの場合だけ「接続済み」とみなす:
    // それ以外を `'open'` と報告すると毎回 `retryMs` がリセットされ、バックオフが伸びず、
    // その結果の open/closed のばたつき（flap）が、購読側のポーリング間隔を経過前に作り直し続けてしまう。
    if (
      !response.ok ||
      !response.body ||
      !(response.headers.get('content-type') ?? '').includes(
        'text/event-stream',
      )
    ) {
      throw new Error(`Agent event stream failed (${response.status})`);
    }
    accepted = true;
    onState('open');
    retryMs = 1_000;
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    // 【補足】SSE のパース手順:
    //   1. バイト列を TextDecoderStream で文字列に変換し、チャンクを buffer に連結する。
    //   2. 空行（\n\n）がフレームの区切り。区切りが見つかるたびに 1 フレームを切り出す。
    //   3. フレーム内の `data:` 行だけを取り出して連結し、JSON としてパースして onEvent に渡す。
    // reader.read() が done を返したら（サーバーが閉じたら）関数を抜け、外側のループで再接続する。
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (!data) continue;
        try {
          onEvent(JSON.parse(data) as unknown);
        } catch {
          // A malformed frame is skipped; the next `changed` resyncs anyway.
          // 壊れたフレームは読み飛ばす。どうせ次の `changed` イベントで再同期される。
        }
      }
    }
  };

  // 【補足】即時実行の async 関数（IIFE）で再接続ループをバックグラウンド実行する。void で戻り値の Promise を待たない。
  void (async () => {
    while (!stopped) {
      try {
        await readOnce();
      } catch {
        // Fall through to the retry below.
        // 下の再試行処理へそのまま進む。
      }
      if (stopped) return;
      // 【補足】一度受理された接続が切れた場合だけ onDisconnect を通知する（先頭の購読者のみ）。
      // 待機時間は失敗のたびに倍にし、MAX_RETRY_MS で頭打ち。接続成功時に 1 秒へ戻る。
      if (accepted) listeners.values().next().value?.onDisconnect();
      onState('closed');
      await new Promise((resolve) => setTimeout(resolve, retryMs));
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
    }
  })();

  return () => {
    stopped = true;
    controller?.abort();
  };
}
