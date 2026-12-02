/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末（ターミナル）機能を持つ Managed Runtime ワーカーで、ユーザー用の対話端末を
// WebSocket で提供する ManagedRuntimeTerminals と、その定数群を定義する。
// - 端末の実体（PTY）管理は core の WebTerminalRegistry、フレームのやり取りは daemon の Web Terminal と共通の
//   createTerminalWsHandler()（routes/terminal.ts）に任せ、ここでは認証・セッション単位の所有権・上限だけを扱う。
// - 生成元: managed-runtime-attestation-worker.ts（ケイパビリティが端末用のワーカーのときだけ生成し、
//   register(server) で HTTP サーバーの upgrade イベントに接続する）。
// - control(): managed-terminal-routes.ts の端末制御ルートから呼ばれ、ホールド（hold）の保守問い合わせ
//   （状態確認・終了）に答える。
// 関連テスト: managed-runtime-terminal.test.ts

import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  WebTerminalRegistry,
  WEB_TERMINAL_FAILURE_EXIT_CODE,
} from '@qwen-code/qwen-code-core/services/web-terminal-registry.js';
import type {
  ManagedTerminalLook,
  ManagedTerminalOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-terminal-protocol.js';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import {
  createTerminalWsHandler,
  type WebTerminalWorkspaceContext,
} from './routes/terminal.js';
import type { ManagedRuntimeRequestIdentity } from './managed-runtime-attestation-contract.js';

/**
 * The user-terminal upgrade route of a terminal-capable Managed Runtime
 * worker. Only the control plane's relay reaches it, authenticated with the
 * same bearer/lease identity as every owned worker route; Session-level
 * authorization is enforced by the relay before it opens this connection.
 *
 * 日本語
 * 端末機能を持つ Managed Runtime ワーカーの、ユーザー端末用アップグレード（WebSocket）ルート。
 * ここに到達するのは制御プレーンの中継（relay）だけで、他のすべてのワーカー所有ルートと同じ
 * Bearer トークン／リース（lease）の身元で認証される。セッション単位の認可は、中継がこの接続を
 * 開く前に行う。
 * 【補足】`Object.freeze` で実行時に、`as const` で型レベルで（各値をリテラル型として）読み取り専用にしている。
 */
export const MANAGED_RUNTIME_TERMINAL_ROUTE = Object.freeze({
  key: 'terminal',
  method: 'GET',
  path: '/internal/managed-runtime/v3/terminal',
  protocolVersion: 3,
  cacheControl: 'no-store',
} as const);

/** Per-Session terminal cap within the worker-wide registry limit. （ワーカー全体のレジストリ上限とは別の、セッションごとの端末数上限） */
export const MAX_MANAGED_SESSION_TERMINALS = 4;

/**
 * The exit receipt WebTerminalRegistry.release() reports for a live PTY it
 * terminates (128 + SIGTERM). The hold's wire contract rejects an `exited`
 * answer whose evidence is entirely null, so a released terminal must carry
 * this proven code rather than a bare end. Kept in sync with the registry's
 * release() exit listener; a test pins the two together.
 *
 * 日本語
 * WebTerminalRegistry.release() が生きている PTY を終了させたときに報告する終了レシート
 * （128 + SIGTERM(15) = 143）。ホールドの通信契約は証拠がすべて null の `exited` 応答を拒否するので、
 * 解放された端末は単なる終了ではなく、この証明済みのコードを持たなければならない。
 * レジストリの release() の終了リスナーと同期を保っており、テストが両者を一致させている。
 */
export const TERMINAL_RELEASE_EXIT_CODE = 143;

// 【補足】端末 ID・セッションセレクターの最大長（異常に長い入力を拒否する）。
const MAX_SELECTOR_LENGTH = 256;

// 【補足】秘密値の比較。両方を SHA-256 で同じ長さにしてから timingSafeEqual（定数時間比較）で比べ、
// 比較時間からトークンを推測されるタイミング攻撃を防ぐ（timingSafeEqual は長さが違うと例外になるため）。
function equalSecret(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest();
  const db = createHash('sha256').update(b).digest();
  return timingSafeEqual(da, db);
}

// 【補足】WebSocket へのアップグレードを拒否する。upgrade イベントでは Express の res が無いため、
// 生のソケットに HTTP/1.1 の応答（JSON 本体付き）を直接書いてから切断する。
function refuseUpgrade(
  socket: Duplex,
  status: number,
  code: string,
  message: string,
): void {
  const body = JSON.stringify({ code, error: message });
  socket.write(
    `HTTP/1.1 ${status} ${code}\r\n` +
      'Content-Type: application/json\r\n' +
      'Cache-Control: no-store\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n' +
      '\r\n' +
      body,
  );
  socket.destroy();
}

// 【補足】端末操作（operation）が持つべきキーの完全な集合。過不足があれば不正として拒否する。
const OPERATION_KEYS = [
  'kind',
  'operationId',
  'sessionKey',
  'targetOperationId',
];

// 【補足】制御ルートから受け取った operation を検証して ManagedTerminalLook 型に変換する。
// kind は 'terminal-status'（状態確認）か 'terminal-terminate'（終了）のみ。sessionKey は tenantId/sessionId
// を持つオブジェクト、operationId/targetOperationId は 1〜512 文字の文字列であること。
// 不正なら 'managed_terminal_invalid' を投げる（managed-terminal-routes.ts が 400 に変換する）。
function parseTerminalOperation(value: unknown): ManagedTerminalLook {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('managed_terminal_invalid');
  }
  const object = value as Record<string, unknown>;
  if (
    Object.keys(object).sort().join(',') !==
    [...OPERATION_KEYS].sort().join(',')
  ) {
    throw new Error('managed_terminal_invalid');
  }
  const kind = object['kind'];
  if (kind !== 'terminal-status' && kind !== 'terminal-terminate') {
    throw new Error('managed_terminal_invalid');
  }
  const sessionKey = object['sessionKey'];
  if (
    !sessionKey ||
    typeof sessionKey !== 'object' ||
    typeof (sessionKey as Record<string, unknown>)['tenantId'] !== 'string' ||
    typeof (sessionKey as Record<string, unknown>)['sessionId'] !== 'string'
  ) {
    throw new Error('managed_terminal_invalid');
  }
  for (const key of ['operationId', 'targetOperationId'] as const) {
    const field = object[key];
    if (typeof field !== 'string' || !field || field.length > 512) {
      throw new Error('managed_terminal_invalid');
    }
  }
  return {
    kind,
    operationId: object['operationId'] as string,
    targetOperationId: object['targetOperationId'] as string,
    sessionKey: sessionKey as { tenantId: string; sessionId: string },
  };
}

/**
 * Hosts the worker's interactive terminals. Terminals are tagged with the
 * Runtime Session selector the relay supplies; an attach may only address a
 * terminal of the same Session, and each Session holds at most
 * MAX_MANAGED_SESSION_TERMINALS live terminals. The frame protocol is the
 * daemon Web Terminal's, delegated to the shared connection handler.
 *
 * 日本語
 * ワーカーの対話端末を収容する。端末には中継が渡す Runtime セッションのセレクターが付けられる。
 * 接続（attach）は同じセッションの端末しか指定できず、各セッションが同時に持てる生きた端末は
 * MAX_MANAGED_SESSION_TERMINALS 個まで。フレームのプロトコルは daemon の Web Terminal と同じで、
 * 共通の接続ハンドラーに委譲する。
 * 【補足】主なフィールド:
 * - registry: PTY の生成・状態・解放を管理する core の WebTerminalRegistry
 * - owners: 端末 ID → 所有セッションのセレクター。端末終了後も保持し、乗っ取り防止と終了の証明に使う
 * - wss: noServer モードの WebSocketServer。HTTP サーバーの upgrade を自前で受けて handleUpgrade() に渡す
 */
export class ManagedRuntimeTerminals {
  private readonly registry = new WebTerminalRegistry();
  private readonly owners = new Map<string, string>();
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly connection: (ws: WebSocket, req: IncomingMessage) => void;
  private disposed = false;

  constructor(
    private readonly identity: ManagedRuntimeRequestIdentity,
    private readonly workspaceCwd: string,
    private readonly env: Readonly<NodeJS.ProcessEnv>,
  ) {
    this.connection = createTerminalWsHandler(this.registry, (selector) =>
      this.resolveWorkspace(selector),
    ).onConnection;
  }

  /** Wires the upgrade listener of the worker's private HTTP server. （ワーカー専用 HTTP サーバーの upgrade リスナーを接続する） */
  register(server: Server): void {
    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket as Duplex, head);
    });
  }

  // 【補足】接続ハンドラーがセレクターから作業ディレクトリと環境変数を引くためのコールバック。
  // セレクターに関わらず、このワーカーのワークスペース（1 つ）を返す。
  private resolveWorkspace(
    selector: string,
  ): WebTerminalWorkspaceContext | undefined {
    if (!selector || selector.length > MAX_SELECTOR_LENGTH) return undefined;
    return { workspaceCwd: this.workspaceCwd, env: this.env };
  }

  // 【補足】アップグレード要求の認証。問題なければ undefined、あれば拒否用の { status, code } を返す。
  // 1. Authorization: Bearer <トークン> が boot のトークンと一致するか（不一致は 401）
  // 2. Cache-Control: no-store が付いているか（無ければ 400。他のワーカールートと同じ規約）
  // 3. リース ID / エポックのヘッダーが現在の身元と一致するか（不一致は 409。古いリースからの要求を拒否）
  private authorize(
    req: IncomingMessage,
  ): { status: number; code: string } | undefined {
    const authorization = req.headers['authorization'];
    if (
      typeof authorization !== 'string' ||
      !authorization.startsWith('Bearer ') ||
      !equalSecret(authorization.slice('Bearer '.length), this.identity.token)
    ) {
      return { status: 401, code: 'managed_runtime_unauthorized' };
    }
    if (req.headers['cache-control'] !== 'no-store') {
      return { status: 400, code: 'managed_runtime_attestation_invalid' };
    }
    if (
      req.headers['x-qwen-managed-lease-id'] !== this.identity.leaseId ||
      req.headers['x-qwen-managed-lease-epoch'] !== String(this.identity.epoch)
    ) {
      return { status: 409, code: 'managed_runtime_identity_conflict' };
    }
    return undefined;
  }

  // 【補足】指定セッションが持つ生きた端末（生成中を含む）の数。上限判定に使う。
  private liveCount(selector: string): number {
    let live = 0;
    for (const [terminalId, owner] of this.owners) {
      if (owner !== selector) continue;
      // A terminal mid-creation already charges the Session's budget; the
      // registry counts in-flight creations against its own ceiling too.
      // 生成途中の端末もすでにセッションの枠を消費している。レジストリも自身の上限に対して
      // 生成中のものを数えている。
      if (this.registry.isCreating(terminalId)) {
        live += 1;
        continue;
      }
      const state = this.registry.readState(terminalId);
      if (state && !state.exited && !state.failed) live += 1;
    }
    return live;
  }

  // 【補足】WebSocket アップグレード要求の処理手順:
  // 1. URL を解析し、GET かつ端末ルートのパスであることを確認（違えば 404）
  // 2. authorize() で認証、破棄済み（disposed）なら 503
  // 3. クエリの terminalId と cwd（セッションのセレクターとして使う）を検証
  // 4. 端末が別セッションの所有なら 409、新規端末でセッション上限に達していれば 429
  // 5. 所有者を記録してから WebSocket に昇格し、共通の接続ハンドラーに渡す
  private handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    // A malformed target (e.g. "//[") makes the WHATWG parser throw; refuse it
    // instead of letting the error escape the bare 'upgrade' listener and kill
    // the whole worker before authentication.
    // 不正なターゲット（例: "//["）では WHATWG の URL パーサーが例外を投げる。素の 'upgrade' リスナーから
    // 例外が漏れて、認証前にワーカー全体を落とさないよう、ここで拒否する。
    let url: URL;
    try {
      url = new URL(req.url ?? '', 'http://localhost');
    } catch {
      refuseUpgrade(socket, 400, 'managed_terminal_invalid', 'Invalid target.');
      return;
    }
    if (
      req.method !== 'GET' ||
      url.pathname !== MANAGED_RUNTIME_TERMINAL_ROUTE.path
    ) {
      refuseUpgrade(socket, 404, 'not_found', 'Unknown upgrade route.');
      return;
    }
    const refusal = this.authorize(req);
    if (refusal) {
      refuseUpgrade(
        socket,
        refusal.status,
        refusal.code,
        'Managed Runtime credentials are invalid.',
      );
      return;
    }
    if (this.disposed) {
      refuseUpgrade(
        socket,
        503,
        'managed_runtime_unavailable',
        'Worker is closing.',
      );
      return;
    }
    const terminalId = url.searchParams.get('terminalId');
    const selector = url.searchParams.get('cwd');
    if (
      !terminalId ||
      terminalId.length > MAX_SELECTOR_LENGTH ||
      !selector ||
      selector.length > MAX_SELECTOR_LENGTH
    ) {
      refuseUpgrade(
        socket,
        400,
        'managed_terminal_invalid',
        'Terminal identity is invalid.',
      );
      return;
    }
    // Admission only needs to know whether a session exists; readState
    // answers that without joining the whole scrollback (O(scrollback) per
    // upgrade otherwise).
    // 受け入れ判定には端末が存在するかどうかだけ分かればよい。readState はスクロールバック全体を
    // 連結せずにそれに答えられる（そうしないとアップグレードのたびに O(スクロールバック) かかる）。
    const state = this.registry.readState(terminalId);
    const owner = this.owners.get(terminalId);
    // Ownership is recorded before the asynchronous create completes and is
    // retained after the terminal ends, so the guard must not depend on a live
    // snapshot: otherwise a second Session could claim the id mid-create (or
    // after a release) and take over the first Session's terminal.
    // 所有権は非同期の生成が完了する前に記録され、端末の終了後も保持される。そのため判定は生きた状態の
    // スナップショットに依存してはならない。依存すると、生成途中（または解放後）に別のセッションが
    // その ID を奪い、最初のセッションの端末を乗っ取れてしまう。
    if (owner !== undefined && owner !== selector) {
      refuseUpgrade(
        socket,
        409,
        'managed_terminal_identity_conflict',
        'Terminal belongs to another Session.',
      );
      return;
    }
    if (!state && this.liveCount(selector) >= MAX_MANAGED_SESSION_TERMINALS) {
      refuseUpgrade(
        socket,
        429,
        'managed_terminal_limit',
        'Session terminal limit reached.',
      );
      return;
    }
    // 【補足】既存端末への再接続（state あり）は上限判定の対象外。新規の場合は接続ハンドラー（routes/terminal.ts）が registry.create() で端末を生成する。
    this.owners.set(terminalId, selector);
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      // 【補足】ハンドラーが同期・非同期どちらでも Promise.resolve で包み、失敗時はソケットを強制切断する。
      Promise.resolve(this.connection(ws, req)).catch(() => {
        try {
          ws.terminate();
        } catch {
          // Socket is already gone.
          // ソケットはすでに無くなっている。
        }
      });
    });
  }

  /**
   * Answers the hold's maintenance controls about one terminal. `running` is
   * registered-live; `exited` is a proven end (a native exit, or a terminal
   * this Session admitted that is no longer registered); `unknown` is anything
   * it cannot prove — never a claimed exit. The owners record is retained after
   * a terminal ends so a released/reclaimed terminal still answers `exited`
   * instead of wedging its hold.
   *
   * 日本語
   * 1 つの端末について、ホールドの保守制御に答える。`running` はレジストリ上で生きていること、
   * `exited` は証明済みの終了（PTY 自身の終了、またはこのセッションが受け入れた端末がもう登録されていないこと）、
   * `unknown` は証明できないものすべてであり、終了を主張することは決してない。端末の終了後も所有者の記録を
   * 保持するので、解放・回収された端末もホールドを詰まらせずに `exited` と答えられる。
   * 【補足】判定の順序:
   * 1. 別セッション所有の端末 → unknown（他人の端末の情報は返さない）
   * 2. 生きている → status なら running、terminate なら release() して exited（コード 143）
   * 3. 終了コードがある（自然終了・バックエンド障害） → そのコードで exited
   * 4. 生成中 → status なら unknown、terminate なら生成を取り消して exited（143）
   * 5. 解放済み → exited（143）／生成失敗 → exited（WEB_TERMINAL_FAILURE_EXIT_CODE）
   * 6. それ以外 → unknown
   */
  control(value: unknown): ManagedTerminalOperationView {
    const operation = parseTerminalOperation(value);
    const terminalId = operation.targetOperationId;
    const selector = operation.sessionKey.sessionId;
    const owner = this.owners.get(terminalId);
    if (owner !== undefined && owner !== selector) {
      return { operationId: terminalId, state: 'unknown' };
    }
    // Only the lifecycle state is needed here; reading the full snapshot would
    // join the whole scrollback on every maintenance poll.
    // ここではライフサイクル状態だけが必要。完全なスナップショットを読むと、保守ポーリングのたびに
    // スクロールバック全体を連結してしまう。
    const state = this.registry.readState(terminalId);
    if (state && !state.exited && !state.failed) {
      if (operation.kind === 'terminal-status') {
        return {
          operationId: terminalId,
          state: 'running',
          unitName: terminalId,
        };
      }
      this.registry.release(terminalId, this.workspaceCwd);
      return {
        operationId: terminalId,
        state: 'exited',
        evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
      };
    }
    // A native exit carries its own code; a backend failure carries the
    // registry's failure end evidence, so a definitively dead terminal settles
    // its hold instead of answering unknown forever.
    // 自然終了は自身の終了コードを持ち、バックエンド障害はレジストリの障害時終了の証拠を持つ。
    // これにより確実に死んだ端末は、いつまでも unknown と答える代わりにホールドを確定できる。
    if (state && state.exitCode !== undefined) {
      return {
        operationId: terminalId,
        state: 'exited',
        evidence: { exitCode: state.exitCode, exitSignal: null },
      };
    }
    // Ownership is recorded before the asynchronous create completes, so a
    // missing state here can still be a terminal mid-creation — not a proven
    // exit. Status keeps the hold; termination cancels the pending creation so
    // the shell can never start after the hold is discharged.
    // 所有権は非同期の生成完了前に記録されるので、ここで状態が無くても生成途中の端末かもしれず、
    // 終了の証明にはならない。status ではホールドを維持し、terminate では保留中の生成を取り消して、
    // ホールドが解除された後にシェルが起動することが決して無いようにする。
    if (this.registry.isCreating(terminalId)) {
      if (operation.kind === 'terminal-status') {
        return { operationId: terminalId, state: 'unknown' };
      }
      this.registry.release(terminalId, this.workspaceCwd);
      return {
        operationId: terminalId,
        state: 'exited',
        evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
      };
    }
    // A released terminal has a proven release receipt. A failed spawn also
    // leaves no state but was never released, so it must not claim a clean end.
    // 解放された端末には証明済みの解放レシートがある。spawn に失敗した端末も状態を残さないが、
    // 解放されたわけではないので、正常終了を主張してはならない。
    if (owner !== undefined && !state && this.registry.isReleased(terminalId)) {
      return {
        operationId: terminalId,
        state: 'exited',
        evidence: { exitCode: TERMINAL_RELEASE_EXIT_CODE, exitSignal: null },
      };
    }
    // A failed load/spawn left a failure end receipt: settle the hold with the
    // failure code — never the clean release code — instead of unknown forever.
    // 読み込み／spawn に失敗した端末は障害時の終了レシートを残している。いつまでも unknown と答える代わりに、
    // 障害コード（正常な解放コードではなく）でホールドを確定させる。
    if (
      owner !== undefined &&
      !state &&
      this.registry.isFailedCreation(terminalId)
    ) {
      return {
        operationId: terminalId,
        state: 'exited',
        evidence: {
          exitCode: WEB_TERMINAL_FAILURE_EXIT_CODE,
          exitSignal: null,
        },
      };
    }
    // Anything else without provable exit evidence must not claim an end the
    // wire contract would accept as settled.
    // 終了を証明する証拠の無いものは、通信契約が確定扱いする終了を主張してはならない。
    return { operationId: terminalId, state: 'unknown' };
  }

  /** Kills every terminal; used by the worker close path. （すべての端末を終了させる。ワーカーの終了処理で使う） */
  dispose(): void {
    this.disposed = true;
    this.registry.dispose();
    this.owners.clear();
    this.wss.close();
  }
}
