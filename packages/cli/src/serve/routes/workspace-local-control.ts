/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { networkInterfaces } from 'node:os';
import type { Application, Request, Response, RequestHandler } from 'express';
import {
  AmbiguousLanInterfaceError,
  findExplicitCandidate,
  isRefusedExplicitAddress,
  listLanCandidates,
  NoLanInterfaceError,
  ReservedLanAddressError,
  UnknownLanInterfaceError,
} from '../local-control/lan-interfaces.js';
import { listenerIdentityOf } from '../local-control/listener-identity.js';
import { isLoopbackBind } from '../loopback-binds.js';
import {
  InvalidLocalControlTargetError,
  LocalControlBindError,
  type LocalControlService,
  type LocalControlStatus,
} from '../local-control/service.js';
import { requestHasOperatorAuthority } from '../auth.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  writeStderrLine,
  writeStderrLineSafe,
  writeStdoutLineSafe,
} from '../../utils/stdioHelpers.js';

// 【補足】このファイルの役割: 「Local Control」機能の HTTP ルートを登録する。
// Local Control は、ループバック（127.0.0.1）で動くデーモンに対し、LAN 上の別端末（スマートフォン等）から
// Web Shell を操作できるよう、LAN 向けの追加リスナーを開く機能。ペアリング URL（フラグメントに
// ペアリングトークンを含む）と QR コードで端末を接続する。
// - `GET  /workspace/local-control`          状態取得（ペアリング情報は権限のある要求にだけ返す）
// - `POST /workspace/local-control/enable`   有効化（プライマリ＝ループバックのリスナーからのみ）
// - `POST /workspace/local-control/disable`  無効化（どのリスナーからでも可）
// リスナーの起動・停止・トークン管理は ../local-control/service.ts、LAN インターフェース候補の列挙は
// ../local-control/lan-interfaces.ts、要求がどのリスナーから来たかの判定は
// ../local-control/listener-identity.ts（'primary' | 'local-control' | 'remote-access'）。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceLocalControlRoutes(app, {...})。

// 【補足】ルート登録の依存。daemonLog は `Pick<DaemonLogger, 'error'>` で error メソッドだけを要求する
// （テストで差し替えやすくするための最小インターフェース）。isDaemonDraining はシャットダウン中か。
// webShellAvailable は Web Shell の静的ファイルが配信可能か（無ければ有効化しても意味がない）。
export interface RegisterWorkspaceLocalControlRoutesDeps {
  service: LocalControlService;
  daemonLog?: Pick<DaemonLogger, 'error'>;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  isDaemonDraining?: () => boolean;
  webShellAvailable?: boolean;
  /** The daemon's primary bind hostname (runtime enable precondition). （デーモンのプライマリのバインド先ホスト名。実行時に有効化するための前提条件） */
  primaryBindHostname?: string;
  /** Whether tokenless primary-listener requests have operator authority. （トークン無しのプライマリリスナーへの要求が運用者権限を持つかどうか） */
  trustedLoopbackMode?: boolean;
}

// 【補足】サービスの状態に UI 表示用データ（QR コードのテキスト、LAN インターフェース候補、
// 明示的に許可されたアドレス）を付け足して返す。
async function withUiData(
  status: LocalControlStatus,
  service: LocalControlService,
) {
  let qrText: string | undefined;
  if (status.url) {
    // QR rendering is best-effort and must never fail the request. The pairing
    // URL is caller-influenced (`target` deep-links), so an over-capacity URL
    // can exceed the QR encoder's limit; if that threw, enable/status would 500
    // while the LAN listener is already live and stays live — a wedged card
    // with no way to disable. The Web Shell still shows the raw URL text, so
    // pairing remains possible without the QR block.
    // QR の描画はベストエフォートで、決してリクエストを失敗させてはならない。ペアリング URL は
    // 呼び出し元の影響を受ける（`target` によるディープリンク）ので、容量超過の URL は QR エンコーダの
    // 上限を超えうる。そこで例外が出ると、LAN リスナーは既に起動済みで動き続けているのに enable/status が
    // 500 になってしまう — 無効化する手段の無い、固まったカードになる。Web Shell は生の URL テキストも
    // 表示するので、QR ブロックが無くてもペアリングは可能。
    // 【補足】`await import(...)` は動的インポート。必要になったときだけ qrcode-terminal を読み込み、
    // 起動時の読み込みコストを避ける。
    try {
      const { default: qrcode } = (await import('qrcode-terminal')) as {
        default: typeof import('qrcode-terminal');
      };
      qrcode.setErrorLevel('Q');
      qrcode.generate(status.url, { small: true }, (code) => {
        qrText = code.trimEnd();
      });
    } catch {
      qrText = undefined;
    }
  }
  // Surface the operator's CLI-granted explicit address (#14136) as its own
  // field — never inside `interfaces`, which is the automatic-candidate list
  // the QR button resolves against listLanCandidates(). The card renders it
  // as a labelled row and re-posts it on re-enable. `explicitCandidate` is a
  // liveness view, present only while the host holds the address, so it
  // cannot tell a stale pick from a VPN/DHCP flap; `grantedAddress` reports
  // the recorded grant. A pick that is truly gone is dropped by the card on
  // the daemon's refusal to bind it, which returns the fresh candidate list.
  // 運用者が CLI で許可した明示アドレス（#14136）を独自のフィールドとして表に出す — `interfaces` の
  // 中には決して入れない。それは QR ボタンが listLanCandidates() に照らして解決する自動候補の一覧だから。
  // カードはそれをラベル付きの行として表示し、再有効化時に再送する。`explicitCandidate` は生存状態の
  // ビューで、ホストがそのアドレスを持っている間だけ存在するので、古い選択と VPN/DHCP の一時的な変動を
  // 区別できない。`grantedAddress` は記録された許可を報告する。本当に消えた選択は、デーモンがそれへの
  // バインドを拒否した時点（新しい候補一覧が返る）でカードが落とす。
  const grant = service.grantedExplicitCandidate;
  const explicitCandidate = grant
    ? findExplicitCandidate(grant.address, networkInterfaces())
    : undefined;
  return {
    ...status,
    qrText,
    interfaces: listLanCandidates(),
    explicitCandidate,
    // Provenance, not liveness: the host can stop holding a granted address
    // (VPN down, DHCP move) while the listener stays bound to it, and the
    // grant survives until a successful enable elsewhere supersedes it.
    // `explicitCandidate` alone therefore cannot tell the card whether a
    // retained pick is stale.
    // 生存状態ではなく由来（provenance）: リスナーがバインドしたままでも、ホストが許可済みアドレスを
    // 持たなくなることがある（VPN 切断、DHCP による移動）し、許可は別の場所での有効化が成功して
    // 置き換えるまで残り続ける。したがって `explicitCandidate` だけでは、保持された選択が古いかどうかを
    // カードに伝えられない。
    grantedAddress: grant?.address,
  };
}

/**
 * The pairing credential belongs to the Local Control listener, so only
 * requests from that listener or from the primary one may see it.
 *
 * Being authenticated is not the same fact: the secondary listeners share one
 * Express app, and each verifies only its own token. A remote-access bearer is
 * authenticated on the `remote-access` listener, which must not reach the
 * pairing secret of a different listener — nothing revokes `#pairing` when
 * remote access is turned off.
 *
 * 日本語
 * ペアリング用の認証情報は Local Control のリスナーに属するので、それを見てよいのは
 * そのリスナーかプライマリリスナーから来た要求だけ。
 *
 * 「認証済み」とは別の事実である: 二次リスナー群は 1 つの Express アプリを共有し、それぞれ自分の
 * トークンしか検証しない。リモートアクセスの Bearer トークンは `remote-access` リスナー上で認証されるが、
 * 別のリスナーのペアリング秘密に届いてはならない — リモートアクセスを切っても `#pairing` を
 * 無効化するものは何も無いからである。
 */
function ownsLocalControlListener(req: Request): boolean {
  const kind = listenerIdentityOf(req).kind;
  return kind === 'primary' || kind === 'local-control';
}

/**
 * `url` carries the pairing token in its fragment and `qrText` encodes it.
 * Return that material only to a request that both arrived on a listener which
 * owns it and holds operator authority there. Everyone else gets a redacted
 * status.
 *
 * 日本語
 * `url` はフラグメントにペアリングトークンを持ち、`qrText` はそれをエンコードしている。
 * これらは、その情報を所有するリスナーに届き、かつそこで運用者権限を持つ要求にだけ返す。
 * それ以外には伏せた状態を返す。
 * 【補足】`Awaited<ReturnType<typeof withUiData>>` は「withUiData の戻り値 Promise の中身の型」を
 * 関数定義から導出する TS の型演算。伏せる場合は分割代入で url と qrText を取り除き（先頭の `_` は
 * 未使用変数の lint 回避）、残りに urlRedacted（URL が存在したが伏せたか）を付ける。
 */
function presentStatus(
  req: Request,
  ui: Awaited<ReturnType<typeof withUiData>>,
  trustedLoopbackMode: boolean,
) {
  if (
    ownsLocalControlListener(req) &&
    requestHasOperatorAuthority(req, trustedLoopbackMode)
  ) {
    return ui;
  }
  const { url: _url, qrText: _qrText, ...rest } = ui;
  return { ...rest, urlRedacted: ui.url !== undefined };
}

/**
 * Enabling is restricted to the primary (loopback) listener.
 *
 * The asymmetry is the point. A page already reached over the LAN must not be
 * able to widen LAN access — otherwise a paired phone, or anything that got
 * hold of the pairing token, could re-enable Local Control after the operator
 * turned it off, or move it onto a different interface. Only someone at the
 * machine can grant.
 *
 * Disabling stays open to every caller admitted by its listener policy,
 * including a paired phone and a remote-access client. Revoking access is
 * always safe, and a remote-access bearer already reaches every other route
 * on this app, so denying it here would be security theatre while breaking
 * remote management. What it must not get is the pairing secret —
 * `presentStatus` scopes that to the listeners that own it.
 *
 * 日本語
 * 有効化はプライマリ（ループバック）リスナーに限定する。
 *
 * この非対称性こそが要点。既に LAN 経由で到達しているページが LAN へのアクセスを広げられてはならない —
 * さもないと、ペアリング済みのスマートフォンや、ペアリングトークンを入手した何者かが、運用者が切った
 * Local Control を再有効化したり、別のインターフェースに移したりできてしまう。許可を与えられるのは
 * そのマシンの前にいる人だけである。
 *
 * 無効化は、各リスナーのポリシーで受け入れられたすべての呼び出し元（ペアリング済みスマートフォンや
 * リモートアクセスクライアントを含む）に開いたままにする。アクセスの取り消しは常に安全であり、
 * リモートアクセスの Bearer はこのアプリの他のすべてのルートに既に届くので、ここで拒否するのは
 * リモート管理を壊すだけの見せかけのセキュリティになる。それが得てはならないのはペアリング秘密であり、
 * `presentStatus` がそれを所有するリスナーに限定している。
 */
function requirePrimaryListener(req: Request, res: Response): boolean {
  if (listenerIdentityOf(req).kind === 'primary') return true;
  res.status(403).json({
    error:
      'Local Control can only be enabled from the machine running the daemon.',
    code: 'local_control_remote_enable_denied',
  });
  return false;
}

export function registerWorkspaceLocalControlRoutes(
  app: Application,
  deps: RegisterWorkspaceLocalControlRoutesDeps,
): void {
  const trustedLoopbackMode = deps.trustedLoopbackMode === true;
  // 【補足】状態取得は mutate ゲートを通さない読み取りルート。秘密情報は presentStatus で出し分ける。
  app.get('/workspace/local-control', async (req, res) => {
    res
      .status(200)
      .json(
        presentStatus(
          req,
          await withUiData(deps.service.status(), deps.service),
          trustedLoopbackMode,
        ),
      );
  });

  app.post(
    '/workspace/local-control/enable',
    deps.mutate(),
    async (req, res) => {
      // 【補足】有効化の前提条件チェック（順に）: プライマリリスナーからか → Web Shell があるか →
      // プライマリがループバックにバインドされているか → デーモンがシャットダウン中でないか →
      // 指定アドレスが許可されたものか。すべて通過してから service.enable() で LAN リスナーを起動する。
      if (!requirePrimaryListener(req, res)) return;
      if (deps.webShellAvailable === false) {
        res.status(409).json({
          error: 'Local Control requires the Web Shell.',
          code: 'local_control_web_shell_unavailable',
        });
        return;
      }
      // Preserve the same documented loopback-primary boundary enforced by
      // the `--local-control` CLI flag.
      // `--local-control` CLI フラグが強制しているのと同じ、文書化されたループバック・プライマリの境界を守る。
      if (
        deps.primaryBindHostname !== undefined &&
        !isLoopbackBind(deps.primaryBindHostname)
      ) {
        res.status(409).json({
          error:
            'Local Control requires the daemon to be bound to loopback; ' +
            'restart it with --hostname 127.0.0.1.',
          code: 'local_control_non_loopback_bind',
        });
        return;
      }
      if (deps.isDaemonDraining?.()) {
        res.status(503).json({
          error: 'Daemon is shutting down.',
          code: 'daemon_draining',
        });
        return;
      }
      const body = (deps.safeBody(req) ?? {}) as {
        address?: unknown;
        target?: unknown;
      };
      // The explicit opt-in is granted by provenance, not by the shape of a
      // caller-supplied string: an HTTP-posted address must be a current
      // automatic candidate or the address the operator granted with
      // `--local-control-address` (recorded on the service). Anything else
      // keeps failing closed — otherwise any local process could move the
      // listener onto an address the operator never named and walk away with
      // the pairing credential. A re-post of the address the daemon is
      // currently serving skips the gate: the service no-ops an enable while
      // active, and that address may legitimately have left the candidate
      // list (DHCP reassignment) while the listener stays bound. The refusal
      // distinguishes an address the host holds but never granted (the
      // remedy is the CLI flag) from one the host no longer has.
      // 明示的なオプトインは、呼び出し元が渡した文字列の形ではなく由来（provenance）によって許可する:
      // HTTP で送られたアドレスは、現在の自動候補か、運用者が `--local-control-address` で許可した
      // アドレス（サービスに記録されている）でなければならない。それ以外は安全側に拒否し続ける —
      // さもないと、どのローカルプロセスでも運用者が名指ししていないアドレスにリスナーを移し、
      // ペアリング認証情報を持ち去れてしまう。デーモンが現在提供中のアドレスの再送はこの関門を飛ばす:
      // サービスは有効中の enable を何もしない操作として扱い、そのアドレスはリスナーがバインドしたまま
      // 候補一覧から正当に外れていることがある（DHCP の再割り当て）。拒否時には、ホストが持っているが
      // 許可されていないアドレス（対処は CLI フラグ）と、ホストがもう持っていないアドレスを区別する。
      // 【補足】エラーの選び方: 予約済みアドレス → ReservedLanAddressError、ホストにあるが未許可 →
      // LocalControlAddressNotGrantedError、ホストに無い → UnknownLanInterfaceError（ネストした三項演算子）。
      if (typeof body.address === 'string') {
        const live = deps.service.status();
        if (!live.active || live.address !== body.address) {
          if (
            !listLanCandidates().some((c) => c.address === body.address) &&
            body.address !== deps.service.grantedExplicitCandidate?.address
          ) {
            sendEnableError(
              res,
              isRefusedExplicitAddress(body.address)
                ? new ReservedLanAddressError(body.address)
                : findExplicitCandidate(body.address, networkInterfaces())
                  ? new LocalControlAddressNotGrantedError(body.address)
                  : new UnknownLanInterfaceError(body.address),
              deps.daemonLog,
            );
            return;
          }
        }
      }
      try {
        const ui = await withUiData(
          await deps.service.enable({
            address:
              typeof body.address === 'string' ? body.address : undefined,
            target: typeof body.target === 'string' ? body.target : undefined,
          }),
          deps.service,
        );
        if (!requestHasOperatorAuthority(req, trustedLoopbackMode) && ui.url) {
          // The response below has the secret removed; the operator still
          // needs it to pair. The daemon's own terminal is the one channel a
          // local attacker process cannot read over HTTP, so surface the URL
          // there (#9106).
          // 下の応答からは秘密が除かれるが、運用者はペアリングにそれを必要とする。デーモン自身の端末
          // （標準出力）は、ローカルの攻撃者プロセスが HTTP 経由で読めない唯一の経路なので、
          // URL はそこに表示する（#9106）。
          writeStdoutLineSafe(
            `qwen serve: Local Control pairing URL: ${ui.url}`,
          );
        }
        res.status(200).json(presentStatus(req, ui, trustedLoopbackMode));
      } catch (error) {
        sendEnableError(res, error, deps.daemonLog);
      }
    },
  );

  app.post(
    '/workspace/local-control/disable',
    deps.mutate(),
    async (req, res) => {
      // 【補足】無効化の要求が Local Control リスナー自身から来た場合、停止完了を待つと、この要求の
      // 応答を返す前に自分が乗っているリスナー（接続）を閉じてしまう【推測】。そこで先に `{ active: false }` を
      // 返し、停止処理は queueMicrotask で現在の処理の直後に回す（失敗は stderr に出すだけ）。
      // それ以外のリスナーからの要求では、停止完了を待ってから最新の状態を返す。
      if (listenerIdentityOf(req).kind === 'local-control') {
        queueMicrotask(() => {
          void deps.service.disable().catch((error) => {
            writeStderrLine(
              `qwen serve: Local Control disable failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
        });
        res.status(200).json({ active: false });
        return;
      }
      res
        .status(200)
        .json(
          presentStatus(
            req,
            await withUiData(await deps.service.disable(), deps.service),
            trustedLoopbackMode,
          ),
        );
    },
  );
}

/**
 * The enable gate's provenance refusal: the host holds the address, but it is
 * neither a current automatic candidate nor the operator's
 * `--local-control-address` grant. Distinct from UnknownLanInterfaceError —
 * which asserts the host does NOT have the address — because the remedy
 * differs, and the card renders this message verbatim.
 *
 * 日本語
 * 有効化の関門による由来ベースの拒否: ホストはそのアドレスを持っているが、それは現在の自動候補でも、
 * 運用者の `--local-control-address` による許可でもない。UnknownLanInterfaceError（ホストがそのアドレスを
 * 「持っていない」ことを表す）とは区別する。対処法が異なり、カードはこのメッセージをそのまま表示するため。
 * 【補足】`readonly code = ...` はクラスフィールドの宣言と初期化を同時に行う TS/ES の構文。
 */
class LocalControlAddressNotGrantedError extends Error {
  readonly code = 'local_control_address_not_granted';
  constructor(requested: string) {
    super(
      `${requested} is neither a current automatic candidate nor the address ` +
        'granted with --local-control-address. To expose it, restart the ' +
        `daemon with --local-control-address ${requested}.`,
    );
    this.name = 'LocalControlAddressNotGrantedError';
  }
}

// 【補足】enable の失敗を HTTP 応答に変換する。エラーの種類（instanceof）ごとに:
// - LAN インターフェース関連（曖昧・無し・不明・予約・未許可）→ 409（多くは候補一覧 interfaces 付き）
// - 不正な target → 400
// - バインド失敗（LocalControlBindError）→ bind_denied なら 403、それ以外は 409
// - その他 → 500（ログに診断情報を残す）
function sendEnableError(
  res: Response,
  error: unknown,
  daemonLog: RegisterWorkspaceLocalControlRoutesDeps['daemonLog'],
): void {
  // 409 rather than 400: the request was well-formed and the operator did
  // nothing wrong — the host simply has more than one answer. The candidate
  // list comes back with it so the client can ask and retry with `address`
  // instead of round-tripping through GET.
  // 400 ではなく 409: リクエストの形は正しく、運用者は何も間違えていない — 単にホストに答えが
  // 複数あるだけ。候補一覧を一緒に返すので、クライアントは GET を往復せずに尋ねて `address` 付きで
  // 再試行できる。
  if (error instanceof AmbiguousLanInterfaceError) {
    res.status(409).json({
      error: error.message,
      code: error.code,
      interfaces: error.candidates,
    });
    return;
  }
  if (error instanceof NoLanInterfaceError) {
    res.status(409).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof UnknownLanInterfaceError) {
    res.status(409).json({
      error: error.message,
      code: error.code,
      interfaces: listLanCandidates(),
    });
    return;
  }
  if (error instanceof ReservedLanAddressError) {
    res.status(409).json({
      error: error.message,
      code: error.code,
      interfaces: listLanCandidates(),
    });
    return;
  }
  if (error instanceof LocalControlAddressNotGrantedError) {
    res.status(409).json({
      error: error.message,
      code: error.code,
      interfaces: listLanCandidates(),
    });
    return;
  }
  if (error instanceof InvalidLocalControlTargetError) {
    res.status(400).json({ error: error.message, code: error.code });
    return;
  }
  const bindError = error instanceof LocalControlBindError ? error : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const diagnostic = bindError
    ? `Local Control enable failed (${bindError.errno}): ${message}`
    : `Local Control enable failed: ${message}`;
  try {
    if (daemonLog) {
      daemonLog.error(diagnostic, error instanceof Error ? error : undefined, {
        route: 'POST /workspace/local-control/enable',
        ...(bindError ? { errno: bindError.errno } : {}),
      });
    } else {
      writeStderrLineSafe(`qwen serve: ${diagnostic}`);
    }
  } catch {
    // Logging must not replace the HTTP error response with another failure.
    // ログ出力の失敗で、HTTP のエラー応答が別の失敗に置き換わってはならない。
    writeStderrLineSafe(`qwen serve: ${diagnostic}`);
  }
  res
    .status(bindError?.code === 'bind_denied' ? 403 : bindError ? 409 : 500)
    .json({
      error: message,
      code: bindError?.code ?? 'local_control_enable_failed',
    });
}
