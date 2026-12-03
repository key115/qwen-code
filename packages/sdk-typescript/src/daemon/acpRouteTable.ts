/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// ---------------------------------------------------------------------------
// Shared ACP route table
// ---------------------------------------------------------------------------
// Single source of truth for the URL→JSON-RPC mapping used by both
// `AcpWsTransport` and `AcpHttpTransport`. Keeping a single table
// prevents route inconsistencies between the two transport variants.
// ---------------------------------------------------------------------------
//
// 日本語
// ACP 共通ルートテーブル
// `AcpWsTransport` と `AcpHttpTransport` の両方が使う「URL → JSON-RPC」対応表の唯一の情報源
// （single source of truth）。表を 1 つに保つことで、2 種類のトランスポート間でルートの食い違いが起きない。
// ---------------------------------------------------------------------------
// 【補足】このファイルの役割:
// DaemonClient は REST 風の呼び出し（例: `POST /session/abc/prompt` + JSON ボディ）しか知らない。
// ACP トランスポートはその呼び出しをこの表で照合し、JSON-RPC の method 名と params に変換して送る。
// 処理の流れ（AcpHttpTransport.fetch() / AcpWsTransport.fetch() 内）:
//   1. acpTransportUtils.ts の matchRoute() が httpMethod と pattern（正規表現）で表を先頭から検索。
//   2. 一致したエントリの mapping.extractParams() に、正規表現のキャプチャ（segments）、
//      リクエストボディ、HTTP メソッド、クエリ文字列を渡して params を作る。
//   3. mapping.method を JSON-RPC の method として送信。notification なら応答を待たない。
// 例: `POST /session/abc/prompt` + `{ prompt: [...] }`
//     → `{ method: 'session/prompt', params: { prompt: [...], sessionId: 'abc' } }`
// 表は先勝ちなので、汎用的なパターン（ワークスペースの catch-all など）は具体的なルートより後ろに置く必要がある。

// 【補足】クライアントが希望するセッション ID を ACP の `_meta` に入れて渡すときのキー名。
// ACP 標準の session/new には sessionId 引数が無いため、拡張メタデータ経由で渡す
// （デーモン側 packages/acp-bridge/src/bridgeTypes.ts 等が同じキーを読む）。
const REQUESTED_SESSION_ID_META_KEY = 'qwen-code/sessionId';

// Kept local (instead of reusing `isRecord` from `acpTransportUtils.ts`):
// acpTransportUtils imports this module's ROUTE_TABLE, so re-importing the
// predicate from there would silently restore the
// acpRouteTable -> acpTransportUtils -> acpRouteTable runtime cycle this
// change exists to break. ESM cycles compile and test green, so the guard is
// this comment — do not consolidate without breaking the cycle some other
// way first.
//
// 日本語
// `acpTransportUtils.ts` の `isRecord` を再利用せずローカルに持っている理由:
// acpTransportUtils はこのモジュールの ROUTE_TABLE を import しているため、そちらから
// 判定関数を import し直すと acpRouteTable -> acpTransportUtils -> acpRouteTable という
// 実行時の循環 import が黙って復活してしまう（この変更はそれを断ち切るためのもの）。
// ESM の循環はコンパイルもテストも通ってしまうので、防御はこのコメントしかない。
// 別の方法で循環を断ち切る前に統合しないこと。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】1 つのルートが「どの JSON-RPC メソッドに、どんな params で変換されるか」を表す。
export interface RouteMapping {
  method: string;
  /**
   * Extract JSON-RPC params from URL path segments, request body, and — for the
   * REST-style query-backed helpers (`/file?path=…&maxBytes=…`, `/stat`,
   * `/list`, `/glob`, `context-usage?detail=…`) — the URL query string. The
   * daemon's ACP handlers are strictly typed (e.g. `maxBytes` must be a
   * `number`, `detail` must be the boolean `true`), so query values — which
   * arrive as strings — are coerced to the expected type here via
   * `strParam`/`numParam`/`boolParam`.
   *
   * 日本語
   * URL パスのセグメント、リクエストボディ、さらに REST 風のクエリ型ヘルパー
   * （`/file?path=…&maxBytes=…`、`/stat`、`/list`、`/glob`、`context-usage?detail=…`）
   * の場合は URL のクエリ文字列から、JSON-RPC の params を取り出す。
   * デーモンの ACP ハンドラーは型に厳格（例: `maxBytes` は `number`、`detail` は boolean の `true`
   * でなければならない）なので、文字列として届くクエリ値はここで
   * `strParam`/`numParam`/`boolParam` を使って期待される型に変換する。
   */
  extractParams: (
    segments: string[],
    body: unknown,
    httpMethod: string,
    query?: URLSearchParams,
  ) => Record<string, unknown>;
  /**
   * True for notifications (no response expected). The transport will
   * NOT wait for a JSON-RPC response from the server.
   *
   * 日本語
   * 通知（notification、レスポンスを期待しない）なら true。トランスポートは
   * サーバーからの JSON-RPC レスポンスを待たない。
   */
  notification?: boolean;
}

/** A string query param, omitted when absent. （文字列のクエリパラメータ。無ければ省略） */
// 【補足】戻り値をスプレッド構文（`...strParam(q, 'path')`）で params に混ぜ込む前提なので、
// 値が無いときは空オブジェクト `{}` を返してキー自体を作らない。
function strParam(
  q: URLSearchParams | undefined,
  name: string,
): Record<string, string> {
  const v = q?.get(name);
  return v == null ? {} : { [name]: v };
}

/**
 * A numeric query param coerced to a `number`, omitted when absent. The daemon's
 * ACP handlers require a real number (a query string's `"123"` would be
 * rejected). An unparseable value forwards as `NaN`, which the daemon rejects
 * the same way it would a malformed REST query.
 *
 * An empty value (`?maxBytes=`) is treated as ABSENT, not `0`: `Number('')` is
 * `0`, a plausible-but-unintended value the handler would otherwise honor.
 *
 * 日本語
 * 数値のクエリパラメータを `number` に変換する。無ければ省略。デーモンの ACP ハンドラーは
 * 本物の数値を要求する（クエリ文字列の `"123"` のままでは拒否される）。
 * 数値として解釈できない値は `NaN` のまま送られ、デーモンは不正な REST クエリと同じように拒否する。
 *
 * 空の値（`?maxBytes=`）は `0` ではなく「指定なし」として扱う。`Number('')` は `0` になり、
 * ハンドラーがそれっぽいが意図しない値として受け入れてしまうため。
 */
function numParam(
  q: URLSearchParams | undefined,
  name: string,
): Record<string, number> {
  const v = q?.get(name);
  return v == null || v === '' ? {} : { [name]: Number(v) };
}

/** A boolean query param (`?detail=true`), omitted when absent. （真偽値のクエリパラメータ（`?detail=true`）。無ければ省略。'true' 以外は false） */
function boolParam(
  q: URLSearchParams | undefined,
  name: string,
): Record<string, boolean> {
  const v = q?.get(name);
  // Treat an empty value (`?detail=`) as absent, mirroring `numParam`, so we
  // don't forward `{ detail: false }` for a param the caller never set.
  // （訳）空の値（`?detail=`）は `numParam` と同様に「指定なし」として扱う。
  // そうしないと呼び出し側が設定していないパラメータに `{ detail: false }` を送ってしまう。
  return v == null || v === '' ? {} : { [name]: v === 'true' };
}

// 【補足】ボディがオブジェクトならそのまま、そうでなければ空オブジェクトを返す。
// `{ ...bodyRecord(body), sessionId: segs[0] }` のように使い、ボディの内容に URL 由来の ID を足す。
// 後に書いたキーが勝つので、ボディに sessionId が入っていても URL の値で上書きされる。
function bodyRecord(body: unknown): Record<string, unknown> {
  return isRecord(body) ? body : {};
}

// 【補足】ルートテーブルの 1 行。HTTP メソッドとパスの正規表現で照合し、mapping で変換する。
export interface RouteEntry {
  httpMethod: string;
  pattern: RegExp;
  mapping: RouteMapping;
}

/**
 * Map of `METHOD PATH_PATTERN` to JSON-RPC method + params extractor.
 * Path segments are split by `/` after stripping the base URL prefix.
 *
 * Pattern conventions:
 *   - `:param` = named path param (consumed positionally)
 *   - `*`      = rest wildcard
 *
 * 日本語
 * `METHOD PATH_PATTERN` から「JSON-RPC メソッド + params 取り出し関数」への対応表。
 * パスはベース URL の接頭辞を取り除いた後、`/` で区切ったセグメントとして扱う。
 *
 * パターンの規約:
 *   - `:param` = 名前付きのパスパラメータ（位置順に消費される）
 *   - `*`      = 残り全部のワイルドカード
 * 【補足】実際には各エントリの pattern は正規表現で、`([^/]+)` がスラッシュを含まない 1 セグメント、
 * `(.+)` がスラッシュを含み得る残り全部（ワークスペースのパスなど）を表す。
 * `readonly RouteEntry[]` は読み取り専用配列で、実行時に書き換えられないことを型で保証する。
 */
export const ROUTE_TABLE: readonly RouteEntry[] = [
  // POST /session → session/new
  // ACP standard: session/new always creates an isolated session.
  // Strip non-standard params (sessionScope) — the server enforces
  // 'thread' regardless, so passing it is harmless but misleading.
  //
  // 日本語
  // 新規セッション作成。
  // ACP 標準: session/new は常に分離された新しいセッションを作る。
  // 非標準パラメータ（sessionScope）は取り除く。サーバーはどのみち 'thread' を強制するので、
  // 渡しても害は無いが誤解を招くため。
  // 【補足】extractParams の処理:
  //   1. ボディから sessionScope・sessionId・_meta を分割代入で取り出し、残りを rest に集める
  //      （`sessionScope: _` は「取り出して _ という名前で受ける」= 実質捨てる、という慣用表現）。
  //   2. ただし startupConfig が指定されているときだけは sessionScope を残す（startupScope）。
  //   3. sessionId が指定されていれば、ACP 標準に無い引数なので
  //      `_meta['qwen-code/sessionId']` に移して送る。既存の _meta は保持してマージする。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/?$/,
    mapping: {
      method: 'session/new',
      extractParams: (_s, body) => {
        if (!isRecord(body)) return {};
        const {
          sessionScope: _,
          sessionId,
          _meta,
          ...rest
        } = body as Record<string, unknown>;
        const startupScope =
          body.startupConfig !== undefined && _ !== undefined
            ? { sessionScope: _ }
            : {};
        if (sessionId === undefined) {
          return {
            ...rest,
            ...startupScope,
            ...(_meta !== undefined ? { _meta } : {}),
          };
        }
        return {
          ...rest,
          ...startupScope,
          _meta: {
            ...(isRecord(_meta) ? _meta : {}),
            [REQUESTED_SESSION_ID_META_KEY]: sessionId,
          },
        };
      },
    },
  },
  // POST /session/:id/prompt → session/prompt
  // （訳）セッションにプロンプト（ユーザーの指示）を送り、エージェントのターンを開始する。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/prompt$/,
    mapping: {
      method: 'session/prompt',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },
  // POST /session/:id/cancel → session/cancel (notification)
  // （訳）実行中のターンを中断する（通知 = レスポンスを待たない）。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/cancel$/,
    mapping: {
      method: 'session/cancel',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
      notification: true,
    },
  },
  // DELETE /session/:id → session/close
  // （訳）セッションを閉じる。
  {
    httpMethod: 'DELETE',
    pattern: /^\/session\/([^/]+)\/?$/,
    mapping: {
      method: 'session/close',
      extractParams: (segs) => ({ sessionId: segs[0] }),
    },
  },
  // POST /session/:id/load → session/load
  // （訳）保存済みセッションを読み込む（履歴の再生を含む）。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/load$/,
    mapping: {
      method: 'session/load',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },
  // POST /session/:id/resume → session/resume
  // （訳）保存済みセッションを再開する。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/resume$/,
    mapping: {
      method: 'session/resume',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },
  // POST /session/:id/permission/:reqId → session/permission
  // （訳）ツール実行の許可要求（permission request）に回答する。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/permission\/([^/]+)$/,
    mapping: {
      method: 'session/permission',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
        requestId: segs[1],
      }),
    },
  },
  // POST /permission/:reqId (without session prefix)
  // （訳）セッション ID を含まない形式で許可要求に回答する（requestId だけで特定）。
  {
    httpMethod: 'POST',
    pattern: /^\/permission\/([^/]+)$/,
    mapping: {
      method: 'session/permission',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        requestId: segs[0],
      }),
    },
  },
  // POST /session/:id/model → session/set_model
  // （訳）セッションで使うモデルを切り替える。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/model$/,
    mapping: {
      method: 'session/set_model',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },
  // 【補足】POST /session/:id/config-option → session/set_config_option
  // セッションの設定オプション（モードなど）を変更する。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/config-option$/,
    mapping: {
      method: 'session/set_config_option',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },
  // GET /capabilities → use initialize result (handled specially)
  // （訳）デーモンの機能一覧を取得。ACP では initialize の結果を使う（トランスポート側で特別扱い）。
  // 【補足】この method 名はダミーで、実際には送信されない。AcpHttpTransport / AcpWsTransport の
  // fetch() が `_capabilities` を見つけると、接続時の初期化（initialize）結果から応答を合成する。
  {
    httpMethod: 'GET',
    pattern: /^\/capabilities\/?$/,
    mapping: {
      method: '_capabilities',
      extractParams: () => ({}),
    },
  },
  // POST /workspace/mcp/initialize → _qwen/workspace/mcp/initialize
  // （訳）ワークスペースの MCP サーバー群を初期化する。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/mcp\/initialize\/?$/,
    mapping: {
      method: '_qwen/workspace/mcp/initialize',
      extractParams: (_segs, body) => bodyRecord(body),
    },
  },
  // POST /workspace/mcp/reload → _qwen/workspace/mcp/reload
  // （訳）ワークスペースの MCP 設定を再読み込みする。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/mcp\/reload\/?$/,
    mapping: {
      method: '_qwen/workspace/mcp/reload',
      extractParams: (_segs, body) => bodyRecord(body),
    },
  },
  // GET /health
  // （訳）ヘルスチェック。
  {
    httpMethod: 'GET',
    pattern: /^\/health\/?$/,
    mapping: {
      method: '_qwen/health',
      extractParams: () => ({}),
    },
  },

  // ---- Vendor session extensions (_qwen/ prefix) -------------------------
  // （訳）---- ベンダー独自のセッション拡張（`_qwen/` 接頭辞）----
  // 【補足】ACP 標準に無い Qwen Code 独自メソッドには `_qwen/` を付けて名前空間を分けている。

  // PATCH /session/:id/metadata → _qwen/session/update_metadata
  // （訳）セッションのメタデータ（タイトル等）を更新する。
  {
    httpMethod: 'PATCH',
    pattern: /^\/session\/([^/]+)\/metadata$/,
    mapping: {
      method: '_qwen/session/update_metadata',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },
  // PATCH /session/:id/organization → _qwen/session/update_organization
  // （訳）セッションの整理情報（グループ・ピン留め等）を更新する。【推測】
  {
    httpMethod: 'PATCH',
    pattern: /^\/session\/([^/]+)\/organization$/,
    mapping: {
      method: '_qwen/session/update_organization',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },
  // POST /session/:id/heartbeat → _qwen/session/heartbeat
  // （訳）セッションのハートビート（クライアントがまだ接続中であることの通知）。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/heartbeat$/,
    mapping: {
      method: '_qwen/session/heartbeat',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },
  // GET /session/:id/artifacts → _qwen/session/artifacts
  // （訳）セッションの成果物（artifact）一覧を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/session\/([^/]+)\/artifacts$/,
    mapping: {
      method: '_qwen/session/artifacts',
      extractParams: (segs) => ({ sessionId: segs[0] }),
    },
  },
  // GET /session/:id/attachments → _qwen/session/attachments
  // （訳）セッションの添付ファイル一覧を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/session\/([^/]+)\/attachments$/,
    mapping: {
      method: '_qwen/session/attachments',
      extractParams: (segs) => ({ sessionId: segs[0] }),
    },
  },
  // POST /session/:id/artifacts → _qwen/session/artifacts/add
  // （訳）セッションに成果物を追加する。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/artifacts$/,
    mapping: {
      method: '_qwen/session/artifacts/add',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },
  // DELETE /session/:id/artifacts/:artifactId → _qwen/session/artifacts/remove
  // （訳）セッションから成果物を削除する。
  {
    httpMethod: 'DELETE',
    pattern: /^\/session\/([^/]+)\/artifacts\/([^/]+)$/,
    mapping: {
      method: '_qwen/session/artifacts/remove',
      extractParams: (segs, body) => {
        const record = isRecord(body) ? body : {};
        return {
          sessionId: segs[0],
          artifactId: segs[1],
          ...(typeof record.clientId === 'string'
            ? { clientId: record.clientId }
            : {}),
        };
      },
    },
  },
  // POST /session/:id/recap → _qwen/session/recap
  // （訳）セッションの要約（recap）を生成する。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/recap$/,
    mapping: {
      method: '_qwen/session/recap',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },
  // POST /session/:id/btw → _qwen/session/btw
  // （訳）本流の会話を邪魔せずに横から質問する「btw（ちなみに）」機能。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/btw$/,
    mapping: {
      method: '_qwen/session/btw',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },
  // POST /session/:id/shell → _qwen/session/shell
  // （訳）セッションのコンテキストでシェルコマンドを実行する。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/shell$/,
    mapping: {
      method: '_qwen/session/shell',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },
  // POST /session/:id/branch → session/fork
  // （訳）セッションを分岐（fork）して新しいセッションを作る。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/branch$/,
    mapping: {
      method: 'session/fork',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },
  // POST /session/:id/detach → _qwen/session/detach
  // （訳）クライアントをセッションから切り離す（セッション自体は残る）。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/detach$/,
    mapping: {
      method: '_qwen/session/detach',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
      }),
    },
  },

  // ---- Session diagnostic routes (_qwen/ prefix) -------------------------
  // （訳）---- セッション診断用ルート（`_qwen/` 接頭辞）----

  // GET /session/:id/context → _qwen/session/context
  // （訳）セッションのコンテキスト情報を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/session\/([^/]+)\/context$/,
    mapping: {
      method: '_qwen/session/context',
      extractParams: (segs) => ({ sessionId: segs[0] }),
    },
  },
  // GET /session/:id/context-usage?detail=true → _qwen/session/context_usage
  // （訳）コンテキストウィンドウの使用量を取得する（detail=true で内訳付き）。
  {
    httpMethod: 'GET',
    pattern: /^\/session\/([^/]+)\/context-usage$/,
    mapping: {
      method: '_qwen/session/context_usage',
      extractParams: (segs, _b, _m, q) => ({
        sessionId: segs[0],
        ...boolParam(q, 'detail'),
      }),
    },
  },
  // GET /session/:id/supported-commands → _qwen/session/supported_commands
  // （訳）セッションで使えるスラッシュコマンド一覧を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/session\/([^/]+)\/supported-commands$/,
    mapping: {
      method: '_qwen/session/supported_commands',
      extractParams: (segs) => ({ sessionId: segs[0] }),
    },
  },
  // GET /session/:id/tasks → _qwen/session/tasks
  // （訳）セッションのタスク（バックグラウンド処理）一覧を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/session\/([^/]+)\/tasks$/,
    mapping: {
      method: '_qwen/session/tasks',
      extractParams: (segs, _body, _method, query) => ({
        sessionId: segs[0],
        ...boolParam(query, 'includeWorkflows'),
      }),
    },
  },
  // POST /session/:id/tasks/:taskId/cancel → _qwen/session/tasks/cancel
  // （訳）指定タスクをキャンセルする。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/tasks\/([^/]+)\/cancel$/,
    mapping: {
      method: '_qwen/session/tasks/cancel',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
        taskId: segs[1],
      }),
    },
  },
  // POST /session/:id/tasks/:taskId/workflow-action → _qwen/session/tasks/workflow_action
  // （訳）ワークフロータスクに対する操作（承認・再開など）を送る。
  {
    httpMethod: 'POST',
    pattern: /^\/session\/([^/]+)\/tasks\/([^/]+)\/workflow-action$/,
    mapping: {
      method: '_qwen/session/tasks/workflow_action',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        sessionId: segs[0],
        taskId: segs[1],
      }),
    },
  },
  // GET /session/:id/agents → _qwen/session/agents
  // （訳）セッション内のサブエージェント一覧を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/session\/([^/]+)\/agents$/,
    mapping: {
      method: '_qwen/session/agents',
      extractParams: (segs) => ({ sessionId: segs[0] }),
    },
  },
  // GET /session/:id/agent-trace → _qwen/session/agent_trace
  // （訳）エージェントの実行トレースを取得する（rootAgentId で起点を絞り込み可能）。
  {
    httpMethod: 'GET',
    pattern: /^\/session\/([^/]+)\/agent-trace$/,
    mapping: {
      method: '_qwen/session/agent_trace',
      extractParams: (segs, _body, _method, query) => ({
        sessionId: segs[0],
        ...strParam(query, 'rootAgentId'),
      }),
    },
  },
  // GET /session/:id/lsp -> _qwen/session/lsp
  // （訳）セッションの LSP（Language Server Protocol）状態を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/session\/([^/]+)\/lsp$/,
    mapping: {
      method: '_qwen/session/lsp',
      extractParams: (segs) => ({ sessionId: segs[0] }),
    },
  },
  // GET /session/:id/saved-workflows/:name -> _qwen/session/saved_workflow
  // （訳）保存済みワークフローを名前で取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/session\/([^/]+)\/saved-workflows\/([^/]+)$/,
    mapping: {
      method: '_qwen/session/saved_workflow',
      extractParams: (segs) => ({ sessionId: segs[0], name: segs[1] }),
    },
  },

  // ---- Granular workspace routes (_qwen/workspace/*) ---------------------
  // （訳）---- ワークスペース単位の個別ルート（`_qwen/workspace/*`）----

  // GET /workspace/mcp → _qwen/workspace/mcp
  // （訳）ワークスペースの MCP サーバー一覧と状態を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/mcp\/?$/,
    mapping: {
      method: '_qwen/workspace/mcp',
      extractParams: () => ({}),
    },
  },
  // GET /workspace/skills → _qwen/workspace/skills
  // （訳）ワークスペースのスキル一覧を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/skills\/?$/,
    mapping: {
      method: '_qwen/workspace/skills',
      extractParams: () => ({}),
    },
  },
  // GET /workspace/providers → _qwen/workspace/providers
  // （訳）ワークスペースで使えるモデルプロバイダー一覧を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/providers\/?$/,
    mapping: {
      method: '_qwen/workspace/providers',
      extractParams: () => ({}),
    },
  },
  // GET /workspace/env → _qwen/workspace/env
  // （訳）ワークスペースの環境情報を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/env\/?$/,
    mapping: {
      method: '_qwen/workspace/env',
      extractParams: () => ({}),
    },
  },
  // GET /workspace/preflight → _qwen/workspace/preflight
  // （訳）事前チェック（preflight）の結果を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/preflight\/?$/,
    mapping: {
      method: '_qwen/workspace/preflight',
      extractParams: () => ({}),
    },
  },
  // POST /workspace/init → _qwen/workspace/init
  // （訳）ワークスペースを初期化する。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/init\/?$/,
    mapping: {
      method: '_qwen/workspace/init',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // GET /workspace/trust → _qwen/workspace/trust
  // （訳）ワークスペースの信頼（trust）状態を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/trust\/?$/,
    mapping: {
      method: '_qwen/workspace/trust',
      extractParams: () => ({}),
    },
  },
  // POST /workspace/trust/request → _qwen/workspace/trust/request
  // （訳）ワークスペースの信頼を要求する。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/trust\/request\/?$/,
    mapping: {
      method: '_qwen/workspace/trust/request',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // POST /workspace/trust/grant → _qwen/workspace/trust/grant
  // （訳）ワークスペースに信頼を付与する。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/trust\/grant\/?$/,
    mapping: {
      method: '_qwen/workspace/trust/grant',
      extractParams: () => ({}),
    },
  },
  // GET /workspace/permissions → _qwen/workspace/permissions
  // （訳）ワークスペースの権限設定を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/permissions\/?$/,
    mapping: {
      method: '_qwen/workspace/permissions',
      extractParams: () => ({}),
    },
  },
  // POST /workspace/permissions → _qwen/workspace/permissions/set
  // （訳）ワークスペースの権限設定を変更する。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/permissions\/?$/,
    mapping: {
      method: '_qwen/workspace/permissions/set',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // GET /workspace/voice → _qwen/workspace/voice
  // （訳）音声（voice）設定を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/voice\/?$/,
    mapping: {
      method: '_qwen/workspace/voice',
      extractParams: () => ({}),
    },
  },
  // POST /workspace/voice → _qwen/workspace/voice/set
  // （訳）音声設定を変更する。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/voice\/?$/,
    mapping: {
      method: '_qwen/workspace/voice/set',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // POST /workspace/setup-github → _qwen/workspace/setup-github
  // （訳）GitHub 連携をセットアップする。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/setup-github\/?$/,
    mapping: {
      method: '_qwen/workspace/setup-github',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // GET /workspace/tools → _qwen/workspace/tools
  // （訳）ワークスペースで使えるツール一覧を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/tools\/?$/,
    mapping: {
      method: '_qwen/workspace/tools',
      extractParams: () => ({}),
    },
  },
  // GET /workspace/memory?content=true → _qwen/workspace/memory
  // （訳）メモリ（QWEN.md 等の記憶）を取得する（content=true で本文付き）。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/memory\/?$/,
    mapping: {
      method: '_qwen/workspace/memory',
      extractParams: (_s, _b, _m, q) => boolParam(q, 'content'),
    },
  },
  // POST /workspace/memory → _qwen/workspace/memory/write
  // （訳）メモリを書き込む。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/memory\/?$/,
    mapping: {
      method: '_qwen/workspace/memory/write',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // POST /workspace/memory/remember → _qwen/workspace/memory/remember
  // （訳）「記憶して」タスクを開始する（非同期処理）。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/memory\/remember\/?$/,
    mapping: {
      method: '_qwen/workspace/memory/remember',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // GET /workspace/memory/remember/:taskId → _qwen/workspace/memory/remember/get
  // （訳）「記憶して」タスクの状態を taskId で取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/memory\/remember\/([^/]+)$/,
    mapping: {
      method: '_qwen/workspace/memory/remember/get',
      extractParams: (segs) => ({ taskId: segs[0] }),
    },
  },
  // POST /workspace/memory/forget → _qwen/workspace/memory/forget
  // （訳）「忘れて」タスクを開始する。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/memory\/forget\/?$/,
    mapping: {
      method: '_qwen/workspace/memory/forget',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // GET /workspace/memory/forget/:taskId → _qwen/workspace/memory/forget/get
  // （訳）「忘れて」タスクの状態を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/memory\/forget\/([^/]+)$/,
    mapping: {
      method: '_qwen/workspace/memory/forget/get',
      extractParams: (segs) => ({ taskId: segs[0] }),
    },
  },
  // POST /workspace/memory/dream → _qwen/workspace/memory/dream
  // （訳）メモリ整理（dream）タスクを開始する。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/memory\/dream\/?$/,
    mapping: {
      method: '_qwen/workspace/memory/dream',
      extractParams: () => ({}),
    },
  },
  // GET /workspace/memory/dream/:taskId → _qwen/workspace/memory/dream/get
  // （訳）メモリ整理タスクの状態を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/memory\/dream\/([^/]+)$/,
    mapping: {
      method: '_qwen/workspace/memory/dream/get',
      extractParams: (segs) => ({ taskId: segs[0] }),
    },
  },
  // GET /workspace/agents → _qwen/workspace/agents/list
  // （訳）ワークスペースのエージェント定義一覧を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/agents\/?$/,
    mapping: {
      method: '_qwen/workspace/agents/list',
      extractParams: () => ({}),
    },
  },
  // POST /workspace/agents → _qwen/workspace/agents/create
  // （訳）エージェント定義を作成する。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/agents\/?$/,
    mapping: {
      method: '_qwen/workspace/agents/create',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // GET /workspace/agents/:agentType → _qwen/workspace/agents/get
  // （訳）エージェント定義を種類名で取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/agents\/([^/]+)\/?$/,
    mapping: {
      method: '_qwen/workspace/agents/get',
      extractParams: (segs) => ({ agentType: segs[0] }),
    },
  },
  // DELETE /workspace/agents/:agentType → _qwen/workspace/agents/delete
  // （訳）エージェント定義を削除する。
  {
    httpMethod: 'DELETE',
    pattern: /^\/workspace\/agents\/([^/]+)\/?$/,
    mapping: {
      method: '_qwen/workspace/agents/delete',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        agentType: segs[0],
      }),
    },
  },
  // GET /workspace/mcp/:server/tools → _qwen/workspace/mcp/tools
  // （訳）指定 MCP サーバーが提供するツール一覧を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/mcp\/([^/]+)\/tools\/?$/,
    mapping: {
      method: '_qwen/workspace/mcp/tools',
      extractParams: (segs) => ({ serverName: segs[0] }),
    },
  },
  // GET /workspace/mcp/:server/resources → _qwen/workspace/mcp/resources
  // （訳）指定 MCP サーバーが提供するリソース一覧を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/mcp\/([^/]+)\/resources\/?$/,
    mapping: {
      method: '_qwen/workspace/mcp/resources',
      extractParams: (segs) => ({ serverName: segs[0] }),
    },
  },
  // POST /workspace/mcp/servers → _qwen/workspace/mcp/servers/add
  // （訳）MCP サーバー設定を追加する。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/mcp\/servers\/?$/,
    mapping: {
      method: '_qwen/workspace/mcp/servers/add',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // DELETE /workspace/mcp/servers/:name → _qwen/workspace/mcp/servers/remove
  // （訳）MCP サーバー設定を削除する。
  {
    httpMethod: 'DELETE',
    pattern: /^\/workspace\/mcp\/servers\/([^/]+)\/?$/,
    mapping: {
      method: '_qwen/workspace/mcp/servers/remove',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        name: segs[0],
      }),
    },
  },
  // POST /workspace/set-tool-enabled → _qwen/workspace/set_tool_enabled
  // （訳）ツールの有効・無効を切り替える。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/set-tool-enabled\/?$/,
    mapping: {
      method: '_qwen/workspace/set_tool_enabled',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // POST /workspace/mcp/:server/restart → _qwen/workspace/restart_mcp_server
  // （訳）指定 MCP サーバーを再起動する。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/mcp\/([^/]+)\/restart\/?$/,
    mapping: {
      method: '_qwen/workspace/restart_mcp_server',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        serverName: segs[0],
      }),
    },
  },
  // GET /workspace/auth/status → _qwen/workspace/auth/status
  // （訳）認証状態を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/auth\/status\/?$/,
    mapping: {
      method: '_qwen/workspace/auth/status',
      extractParams: () => ({}),
    },
  },
  // POST /workspace/auth/device-flow → _qwen/workspace/auth/device_flow/start
  // （訳）デバイスフロー認証（OAuth device flow: 別端末でコードを入力して認可する方式）を開始する。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/auth\/device-flow\/?$/,
    mapping: {
      method: '_qwen/workspace/auth/device_flow/start',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // GET /workspace/auth/device-flow/:id → _qwen/workspace/auth/device_flow/get
  // （訳）デバイスフローの進行状況を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/auth\/device-flow\/([^/]+)\/?$/,
    mapping: {
      method: '_qwen/workspace/auth/device_flow/get',
      extractParams: (segs) => ({ id: segs[0] }),
    },
  },
  // DELETE /workspace/auth/device-flow/:id → _qwen/workspace/auth/device_flow/cancel
  // （訳）デバイスフローを取り消す。
  {
    httpMethod: 'DELETE',
    pattern: /^\/workspace\/auth\/device-flow\/([^/]+)\/?$/,
    mapping: {
      method: '_qwen/workspace/auth/device_flow/cancel',
      extractParams: (segs) => ({ id: segs[0] }),
    },
  },

  // GET /workspace/:id/sessions → session/list
  // （訳）ワークスペースのセッション一覧を取得する（クエリでページング・絞り込み）。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/(.+)\/sessions\/?$/,
    mapping: {
      method: 'session/list',
      extractParams: (segs, _body, _method, query) => {
        // 【補足】size（1 ページの件数）は ACP の session/list 標準引数ではないため _meta に入れて渡す。
        const size = query?.get('size');
        return {
          workspaceCwd: segs[0],
          ...strParam(query, 'cursor'),
          ...strParam(query, 'archiveState'),
          ...strParam(query, 'view'),
          ...strParam(query, 'group'),
          ...strParam(query, 'parentSessionId'),
          ...strParam(query, 'sourceType'),
          ...strParam(query, 'sourceId'),
          ...(size == null || size === ''
            ? {}
            : { _meta: { size: Number(size) } }),
        };
      },
    },
  },
  // GET /workspace/:id/session-groups → _qwen/workspace/session_groups/list
  // （訳）セッショングループ一覧を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/(.+)\/session-groups\/?$/,
    mapping: {
      method: '_qwen/workspace/session_groups/list',
      extractParams: (segs) => ({ workspaceCwd: segs[0] }),
    },
  },
  // POST /workspace/:id/session-groups → _qwen/workspace/session_groups/create
  // （訳）セッショングループを作成する。
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/(.+)\/session-groups\/?$/,
    mapping: {
      method: '_qwen/workspace/session_groups/create',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        workspaceCwd: segs[0],
      }),
    },
  },
  // PATCH /workspace/:id/session-groups/:groupId → _qwen/workspace/session_groups/update
  // （訳）セッショングループを更新する。
  {
    httpMethod: 'PATCH',
    pattern: /^\/workspace\/(.+)\/session-groups\/([^/]+)\/?$/,
    mapping: {
      method: '_qwen/workspace/session_groups/update',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        workspaceCwd: segs[0],
        groupId: segs[1],
      }),
    },
  },
  // DELETE /workspace/:id/session-groups/:groupId → _qwen/workspace/session_groups/delete
  // （訳）セッショングループを削除する。
  {
    httpMethod: 'DELETE',
    pattern: /^\/workspace\/(.+)\/session-groups\/([^/]+)\/?$/,
    mapping: {
      method: '_qwen/workspace/session_groups/delete',
      extractParams: (segs) => ({
        workspaceCwd: segs[0],
        groupId: segs[1],
      }),
    },
  },

  // ---- Workspace catch-all (must be AFTER all specific workspace routes) --
  // Handles any workspace path not matched above (e.g., /workspace/custom/path).
  //
  // （訳）---- ワークスペースの catch-all（すべての個別ワークスペースルートより後ろに置くこと）----
  // 上で一致しなかったワークスペースのパス（例: /workspace/custom/path）をすべて処理する。
  // 【補足】表は先勝ちなので、これを前に置くと `/workspace/mcp` などの個別ルートが
  // 全部ここに吸い込まれてしまう。
  {
    httpMethod: 'GET',
    pattern: /^\/workspace\/(.+)$/,
    mapping: {
      method: '_qwen/workspace',
      extractParams: (segs) => ({ path: segs[0] }),
    },
  },
  {
    httpMethod: 'POST',
    pattern: /^\/workspace\/(.+)$/,
    mapping: {
      method: '_qwen/workspace',
      extractParams: (segs, body) => ({
        ...bodyRecord(body),
        path: segs[0],
      }),
    },
  },

  // ---- File system routes -----------------------------------------------
  // These map the DaemonClient's file-system helpers to _qwen/file/* RPC
  // methods on the ACP daemon.
  //
  // （訳）---- ファイルシステム系ルート ----
  // DaemonClient のファイル操作ヘルパーを、ACP デーモンの `_qwen/file/*` RPC メソッドに対応付ける。

  // GET /file?path=…&maxBytes=…&line=…&limit=… → _qwen/file/read
  // （訳）ファイルをテキストとして読む（最大バイト数・開始行・行数で範囲指定）。
  {
    httpMethod: 'GET',
    pattern: /^\/file\/?$/,
    mapping: {
      method: '_qwen/file/read',
      extractParams: (_s, _b, _m, q) => ({
        ...strParam(q, 'path'),
        ...numParam(q, 'maxBytes'),
        ...numParam(q, 'line'),
        ...numParam(q, 'limit'),
        ...strParam(q, 'cursor'),
      }),
    },
  },
  // GET /file/bytes?path=…&offset=…&maxBytes=… → _qwen/file/read_bytes
  // （訳）ファイルをバイト列として読む（オフセットと最大バイト数で範囲指定）。
  {
    httpMethod: 'GET',
    pattern: /^\/file\/bytes\/?$/,
    mapping: {
      method: '_qwen/file/read_bytes',
      extractParams: (_s, _b, _m, q) => ({
        ...strParam(q, 'path'),
        ...numParam(q, 'offset'),
        ...numParam(q, 'maxBytes'),
      }),
    },
  },
  // GET /stat?path=… → _qwen/file/stat
  // （訳）ファイルのメタ情報（サイズ・種類など）を取得する。
  {
    httpMethod: 'GET',
    pattern: /^\/stat\/?$/,
    mapping: {
      method: '_qwen/file/stat',
      extractParams: (_s, _b, _m, q) => ({ ...strParam(q, 'path') }),
    },
  },
  // GET /list?path=… → _qwen/file/list
  // （訳）ディレクトリの中身を一覧する。
  {
    httpMethod: 'GET',
    pattern: /^\/list\/?$/,
    mapping: {
      method: '_qwen/file/list',
      extractParams: (_s, _b, _m, q) => ({ ...strParam(q, 'path') }),
    },
  },
  // GET /glob?pattern=… → _qwen/file/glob
  // （訳）glob パターンでファイルを検索する。
  {
    httpMethod: 'GET',
    pattern: /^\/glob\/?$/,
    mapping: {
      method: '_qwen/file/glob',
      extractParams: (_s, _b, _m, q) => ({ ...strParam(q, 'pattern') }),
    },
  },
  // POST /file/write → _qwen/file/write
  // （訳）ファイルを書き込む。
  {
    httpMethod: 'POST',
    pattern: /^\/file\/write\/?$/,
    mapping: {
      method: '_qwen/file/write',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // POST /file/edit → _qwen/file/edit
  // （訳）ファイルを編集（部分置換）する。
  {
    httpMethod: 'POST',
    pattern: /^\/file\/edit\/?$/,
    mapping: {
      method: '_qwen/file/edit',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },

  // ---- Bulk session operations -------------------------------------------
  // （訳）---- 複数セッションの一括操作 ----

  // POST /sessions/delete → _qwen/sessions/delete
  // （訳）複数セッションを一括削除する。
  {
    httpMethod: 'POST',
    pattern: /^\/sessions\/delete\/?$/,
    mapping: {
      method: '_qwen/sessions/delete',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // POST /sessions/archive → _qwen/sessions/archive
  // （訳）複数セッションを一括アーカイブする。
  {
    httpMethod: 'POST',
    pattern: /^\/sessions\/archive\/?$/,
    mapping: {
      method: '_qwen/sessions/archive',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
  // POST /sessions/unarchive → _qwen/sessions/unarchive
  // （訳）複数セッションのアーカイブを一括解除する。
  {
    httpMethod: 'POST',
    pattern: /^\/sessions\/unarchive\/?$/,
    mapping: {
      method: '_qwen/sessions/unarchive',
      extractParams: (_s, body) => bodyRecord(body),
    },
  },
];
