/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonClient } from '@qwen-code/sdk/daemon';
import { createDaemonRestRequest } from '../daemon/rest-request.js';

/**
 * Talks to the desktop relay on the viewer's own computer: a loopback socket
 * that `node-repl-mcp desktop-relay install` registers with launchd. The port
 * is fixed on both sides (`packages/node-repl/src/desktop-relay/constants.ts`).
 *
 * 日本語
 * 閲覧者自身のコンピューター上で動くデスクトップリレーと通信する。リレーは
 * `node-repl-mcp desktop-relay install` が launchd（macOS のサービス管理）に登録するループバック
 * （127.0.0.1 のみで待ち受ける）ソケットである。ポート番号は両側で固定されている
 * （`packages/node-repl/src/desktop-relay/constants.ts`）。
 */

// 【補足】このファイルの役割: Web Shell（ブラウザ）から、利用者の手元 PC で動くデスクトップリレーに
// HTTP でアクセスするクライアント関数群。リレーはリモートのデーモン（qwen serve）のセッションと手元 PC をつなぎ、
// デスクトップ操作などをリモートのエージェントから使えるようにする仕組み【推測】。
// 提供する関数:
//   - probeDesktopRelay: リレーの有無・バージョン・現在の接続状態を調べる（GET /status）。
//   - connectDesktopRelay: デーモンのランタイムを事前起動し、必要なら専用資格情報を取得してから
//     リレーに接続を依頼する（POST /connect。PC 側でユーザー承認ダイアログが出る）。
//   - disconnectDesktopRelay: 承認済みの接続を取り消す（POST /disconnect）。
// 呼び出し元: client/components/DesktopRelayControl.tsx。テストは desktop-relay-client.test.ts。

// 【補足】リレーの固定 URL。ブラウザから見て手元 PC のループバックアドレスを指す。
export const DESKTOP_RELAY_URL = 'http://127.0.0.1:47821';

/**
 * Pinned on purpose, never `@latest`. A `latest` build that predates the
 * `desktop-relay` subcommand ignores argv and connects a stdio MCP server, so
 * the command this panel hands out (with a Copy button, in exactly the
 * `missing` state that command produced) would block on stdin and install
 * nothing. `desktop-relay-client.test.ts` fails when the pin drifts from
 * `packages/node-repl/package.json`, and `.github/workflows/cd-cua-driver.yml`
 * must publish that version before the setup command can be used.
 *
 * 日本語
 * 意図的にバージョンを固定しており、`@latest` は決して使わない。`desktop-relay` サブコマンドより前の
 * `latest` ビルドは argv を無視して stdio の MCP サーバーとして接続してしまうため、このパネルが
 * （コピーボタン付きで、まさにそのコマンドが原因の `missing` 状態のときに）提示するコマンドは
 * 標準入力待ちでブロックし、何もインストールしない。固定バージョンが `packages/node-repl/package.json`
 * とずれると `desktop-relay-client.test.ts` が失敗する。また、このセットアップコマンドを使えるようにするには、
 * `.github/workflows/cd-cua-driver.yml` がそのバージョンを先に公開している必要がある。
 */
export const DESKTOP_RELAY_INSTALL_COMMAND =
  'npx -y @qwen-code/node-repl-mcp@0.27.0 desktop-relay install';

// 【補足】リレー側から見たリモート（デーモン）接続の段階: 接続中 → 登録中 → 接続済み、または停止/失敗。
// 文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
export type DesktopRelayRemotePhase =
  | 'connecting'
  | 'registering'
  | 'connected'
  | 'stopped'
  | 'failed';

// 【補足】リレーが現在つないでいる接続の情報（どのデーモンのどのセッションか、段階、メッセージ）。
export interface DesktopRelayActive {
  sessionId: string;
  daemonUrl: string;
  phase: DesktopRelayRemotePhase;
  message?: string;
}

// 【補足】probeDesktopRelay の結果。kind を判別子（discriminant）とする判別可能ユニオン型（discriminated union）:
//   - missing: リレーが見つからない（未インストール・未起動・応答が不正）。
//   - permission-required: ブラウザのローカルネットワークアクセス許可が拒否されている。
//   - ready: リレーが応答した。version と、接続中なら active を持つ。
// `switch (probe.kind)` で分岐すると、各分岐内で TypeScript が型を自動的に絞り込む。
export type DesktopRelayProbe =
  | { kind: 'missing' }
  | { kind: 'permission-required' }
  | { kind: 'ready'; version: string; active?: DesktopRelayActive };

// 【補足】接続要求。daemonUrl/sessionId はリレーに接続させる先、token はデーモンの認証トークン、
// workspace は対象ワークスペース（id または cwd で指定。省略時はプライマリワークスペース）。
export interface DesktopRelayConnectRequest {
  daemonUrl: string;
  sessionId: string;
  token?: string;
  workspace?: { kind: 'id' | 'cwd'; value: string };
}

export type DesktopRelayConnectResult =
  | { ok: true }
  | { ok: false; code: string; message?: string };

// 【補足】fetch と同じ形の関数型。テストでモックの fetch を差し込めるよう、各関数の引数で受け取る。
export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

const REMOTE_PHASES: ReadonlySet<string> = new Set([
  'connecting',
  'registering',
  'connected',
  'stopped',
  'failed',
]);

// 【補足】指定ミリ秒後に中断（abort）される AbortSignal を run に渡して実行する汎用ヘルパー。
// run が完了（成功/失敗）したら finally でタイマーを解除する。中断されると fetch は AbortError で reject する。
async function withTimeout<T>(
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

// 【補足】/status レスポンスの active フィールド（unknown 型 = 中身未検証の値）を実行時に検証し、
// 必須項目が揃い phase が既知の値なら DesktopRelayActive に変換する。不正なら undefined。
// 外部からの JSON は型が保証されないため、`as` による型変換の前に typeof で 1 つずつ確認している。
function parseActive(value: unknown): DesktopRelayActive | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const active = value as Record<string, unknown>;
  const phase = active['phase'];
  if (
    typeof active['sessionId'] !== 'string' ||
    typeof active['daemonUrl'] !== 'string' ||
    typeof phase !== 'string' ||
    !REMOTE_PHASES.has(phase)
  ) {
    return undefined;
  }
  return {
    sessionId: active['sessionId'],
    daemonUrl: active['daemonUrl'],
    phase: phase as DesktopRelayRemotePhase,
    ...(typeof active['message'] === 'string'
      ? { message: active['message'] }
      : {}),
  };
}

// 【補足】ブラウザの「ローカルネットワークアクセス」権限（公開サイトから 127.0.0.1 等へのアクセスを制限する
// Chrome の Private/Local Network Access 機能）が拒否されているかを Permissions API で調べる。
// API 非対応や未知の権限名で例外になった場合は false（＝権限の問題ではない）とみなす。
async function needsLocalNetworkPermission(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.permissions) return false;
  try {
    const status = await navigator.permissions.query({
      name: 'local-network-access' as PermissionName,
    });
    return status.state === 'denied';
  } catch {
    return false;
  }
}

// 【補足】リレーの存在確認。GET /status を既定 2 秒のタイムアウトで呼ぶ（cache: 'no-store' でキャッシュを使わない）。
// 応答が ok でない、または body.ok !== true なら missing。通信自体が失敗した場合は、
// ローカルネットワーク権限が拒否されていれば permission-required、そうでなければ missing を返す。
// 例外は投げず、常に DesktopRelayProbe のいずれかで結果を返す。
export async function probeDesktopRelay(
  fetchImpl: FetchLike = defaultFetch,
  timeoutMs = 2_000,
): Promise<DesktopRelayProbe> {
  try {
    const response = await withTimeout(timeoutMs, (signal) =>
      fetchImpl(`${DESKTOP_RELAY_URL}/status`, { cache: 'no-store', signal }),
    );
    if (!response.ok) return { kind: 'missing' };
    const body = (await response.json()) as Record<string, unknown>;
    if (body['ok'] !== true) return { kind: 'missing' };
    const active = parseActive(body['active']);
    return {
      kind: 'ready',
      version: typeof body['version'] === 'string' ? body['version'] : '',
      ...(active === undefined ? {} : { active }),
    };
  } catch {
    return (await needsLocalNetworkPermission())
      ? { kind: 'permission-required' }
      : { kind: 'missing' };
  }
}

// 【補足】処理の流れ:
//   1. デーモン用の DaemonClient と REST リクエスト関数を作る（可用性チェックは bypass=true で行わない）。
//   2. ランタイムを事前起動（prewarm）する: workspace 指定があれば `/workspaces/<id>/runtime/ensure`、
//      無ければ `/workspace/acp/preheat` に POST。失敗なら code='prewarm_failed' を返す。
//   3. token があれば `/desktop-relay/credential` でリレー専用の資格情報を発行してもらう
//      （デーモンのメイントークンそのものをリレーに渡さないため【推測】）。失敗なら 'credential_failed'。
//   4. リレーの `/connect` に、トークンを資格情報に差し替えた要求を POST（PC 側の承認ダイアログを最大 90 秒待つ）。
//   5. 失敗時はレスポンスの code（無ければ http_<status>）、通信例外なら 'unreachable' を返す。
// cancellation（呼び出し側の AbortSignal）は AbortSignal.any で各リクエストのタイムアウト signal と合成し、
// どちらかが中断されればリクエストを中断する。finally で DaemonClient を dispose して資源を解放する。
/** Resolves once the person at the computer has answered its dialog. （コンピューターの前にいる人がリレーのダイアログに応答した時点で解決する） */
export async function connectDesktopRelay(
  request: DesktopRelayConnectRequest,
  fetchImpl: FetchLike = defaultFetch,
  cancellation?: AbortSignal,
): Promise<DesktopRelayConnectResult> {
  const daemon = new DaemonClient({
    baseUrl: request.daemonUrl,
    token: request.token,
    fetch: (input, init) => fetchImpl(String(input), init),
  });
  const daemonRequest = createDaemonRestRequest(
    request.daemonUrl,
    request.token,
    daemon,
    true,
  );
  try {
    // Runtime ensure allows 60 seconds; leave time for its response to arrive.
    // 日本語: ランタイムの ensure は最大 60 秒かかり得るので、その応答が届く余裕を持たせて 65 秒にする。
    const prewarmResponse = await withTimeout(65_000, (signal) =>
      daemonRequest(
        request.workspace === undefined
          ? '/workspace/acp/preheat'
          : `/workspaces/${encodeURIComponent(request.workspace.value)}/runtime/ensure`,
        {
          method: 'POST',
          headers: {
            ...(request.token
              ? { authorization: `Bearer ${request.token}` }
              : {}),
            'content-type': 'application/json',
          },
          body: '{}',
          cache: 'no-store',
          signal: cancellation
            ? AbortSignal.any([signal, cancellation])
            : signal,
        },
      ),
    );
    if (!prewarmResponse.ok) {
      const body = (await prewarmResponse.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      return {
        ok: false,
        code: 'prewarm_failed',
        ...(typeof body['error'] === 'string'
          ? { message: body['error'] }
          : {}),
      };
    }

    let relayCredential = request.token;
    if (request.token) {
      const credentialResponse = await withTimeout(10_000, (signal) =>
        daemonRequest('/desktop-relay/credential', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${request.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            sessionId: request.sessionId,
            ...(request.workspace ? { workspace: request.workspace } : {}),
          }),
          cache: 'no-store',
          signal: cancellation
            ? AbortSignal.any([signal, cancellation])
            : signal,
        }),
      );
      const credentialBody = (await credentialResponse
        .json()
        .catch(() => ({}))) as Record<string, unknown>;
      if (
        !credentialResponse.ok ||
        typeof credentialBody['credential'] !== 'string'
      ) {
        return {
          ok: false,
          code: 'credential_failed',
          ...(typeof credentialBody['error'] === 'string'
            ? { message: credentialBody['error'] }
            : {}),
        };
      }
      relayCredential = credentialBody['credential'];
    }

    // The dialog waits up to a minute for an answer.
    // 日本語: ダイアログは応答を最大 1 分待つ（それより長い 90 秒をタイムアウトにしている）。
    const response = await withTimeout(90_000, (signal) =>
      fetchImpl(`${DESKTOP_RELAY_URL}/connect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...request, token: relayCredential }),
        cache: 'no-store',
        signal: cancellation ? AbortSignal.any([signal, cancellation]) : signal,
      }),
    );
    if (response.ok) return { ok: true };
    const body = (await response.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    return {
      ok: false,
      code:
        typeof body['code'] === 'string'
          ? body['code']
          : `http_${response.status}`,
      ...(typeof body['message'] === 'string'
        ? { message: body['message'] }
        : {}),
    };
  } catch (error) {
    return {
      ok: false,
      code: 'unreachable',
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    daemon.dispose();
  }
}

/**
 * Revokes the approved session. Resolves `false` when the relay was unreachable
 * or refused, so a caller can never report a revocation that did not happen.
 * The next status probe shows whatever state is left.
 *
 * 日本語
 * 承認済みのセッションを取り消す。リレーに到達できなかった、または拒否された場合は `false` で解決するので、
 * 呼び出し側が実際には起きていない取り消しを報告してしまうことはない。
 * 残っている状態は、次回のステータス確認（probe）で分かる。
 */
export async function disconnectDesktopRelay(
  fetchImpl: FetchLike = defaultFetch,
): Promise<boolean> {
  try {
    const response = await withTimeout(5_000, (signal) =>
      fetchImpl(`${DESKTOP_RELAY_URL}/disconnect`, {
        method: 'POST',
        cache: 'no-store',
        signal,
      }),
    );
    return response.ok;
  } catch {
    return false;
  }
}
