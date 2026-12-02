/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンが受け付ける Bearer 認証情報（トークン）を、
// 待ち受けリスナーの種類（primary / local-control / remote-access）ごとにスコープを分けて管理する。
// トークンは平文で保持せず SHA-256 ダイジェストだけを持ち、比較は定数時間（timingSafeEqual）で行う。
// - server.ts で `new CredentialStore(opts.token)` として生成され、auth.ts の認証ミドルウェアが
//   isOpen()/verify() を呼ぶ。
// - ペアリングトークン（LAN 経由の Local Control 用）は service.ts、リモートトークンは
//   remote-access.ts、Web Shell 端末トークンは routes/web-shell-pairing.ts が登録する。
// - デスクトップリレー用の使い捨て認証情報は server.ts が発行し、acp-http/index.ts の
//   WebSocket アップグレード時に consumeDesktopRelayCredential() で消費される。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ListenerIdentity } from './listener-identity.js';

// 【補足】デスクトップリレー用認証情報に紐付く「どの ACP パスのどのセッション用か」という主張（claim）。
export interface DesktopRelayCredentialClaim {
  acpPath: string;
  sessionId: string;
}

/** A paired Web Shell device, as listed to the operator. （運用者に一覧表示される、ペアリング済み Web Shell 端末） */
export interface WebShellDevice {
  id: string;
  createdAt: number;
}

// 【補足】登録できる Web Shell 端末数の上限。メモリの無制限な増加を防ぐ。
const MAX_WEB_SHELL_DEVICES = 128;

/**
 * What the auth middleware needs from a credential source. Kept separate from
 * {@link CredentialStore} so `auth.ts` can depend on the shape by type alone
 * and keep its single-token fallback without importing the class at runtime.
 *
 * 日本語
 * 認証ミドルウェアが認証情報ソースに求める機能。{@link CredentialStore} とは分けて定義し、
 * `auth.ts` が型だけに依存できるようにする（実行時にクラスを import せずに、単一トークンの
 * フォールバック実装を保てる）。
 * 【補足】メソッド名の後ろの `?`（consumeDesktopRelayCredential?）は省略可能メソッドを表す。
 * singleTokenCredentials() の戻り値はこれを実装しない。
 */
export interface ListenerScopedCredentials {
  isOpen(listener: ListenerIdentity): boolean;
  verify(credentials: string, listener: ListenerIdentity): boolean;
  consumeDesktopRelayCredential?(
    credential: string,
    acpPath: string,
  ): DesktopRelayCredentialClaim | undefined;
}

/**
 * The daemon's accepted bearer credentials, scoped per listener.
 *
 * Before Local Control moved in-daemon, `bearerAuth` pre-hashed exactly one
 * token. That is why the CLI path handed the LAN the daemon token itself:
 * with a single credential there was nothing else to hand out, so a paired
 * phone held full-strength access revocable only by restart.
 *
 * The store replaces that single hash with a small set plus a scoping rule:
 *
 * | credential    | primary listener | local-control listener |
 * | ------------- | ---------------- | ---------------------- |
 * | runtime token | accepted         | **rejected**           |
 * | pairing token | **rejected**     | accepted               |
 * | Web Shell device token | accepted | **rejected**           |
 *
 * Both rejections matter. Rejecting the runtime token on the LAN is the
 * invariant the Rust proxy enforced explicitly. Rejecting the pairing token on
 * loopback keeps a leaked pairing credential from being replayed against the
 * operator's own surface, and means revocation has exactly one place to happen.
 *
 * 日本語
 * デーモンが受け付ける Bearer 認証情報を、リスナーごとにスコープを分けて保持する。
 *
 * Local Control がデーモン内に移る前、`bearerAuth` はトークンを 1 つだけ事前ハッシュしていた。
 * CLI 経路が LAN にデーモントークンそのものを渡していたのはそのためで、認証情報が 1 つしか
 * なければ他に渡せるものがなかった。結果、ペアリングしたスマートフォンが完全な権限を持ち、
 * 失効させるにはデーモン再起動しかなかった。
 *
 * このストアは単一のハッシュを、小さな集合とスコープ規則に置き換える（上の表）:
 * - ランタイムトークン: primary リスナーで受理、local-control リスナーでは拒否
 * - ペアリングトークン: primary では拒否、local-control で受理
 * - Web Shell 端末トークン: primary で受理、local-control では拒否
 *
 * どちらの拒否も重要である。LAN でランタイムトークンを拒否するのは、以前 Rust 製プロキシが
 * 明示的に強制していた不変条件。ループバックでペアリングトークンを拒否すれば、漏洩した
 * ペアリング認証情報を運用者自身の接続面に対して再利用されることを防げ、失効処理も 1 か所で済む。
 * 【補足】remote-access リスナーはリモートトークンだけを受理する（verify() 参照）。
 * `#runtime` のような `#` 付きフィールドは JavaScript のネイティブ private フィールドで、
 * Java の private と同様にクラス外から参照できない（実行時にも強制される）。
 */
export class CredentialStore implements ListenerScopedCredentials {
  #runtime: Buffer | undefined;
  #remote: Buffer | undefined;
  /** Pairing id → sha256 of the pairing secret. （ペアリング ID → ペアリング秘密値の sha256） */
  readonly #pairing = new Map<string, Buffer>();
  /** Device id → the digest and issuance time of its Web Shell credential. （端末 ID → その Web Shell 認証情報のダイジェストと発行時刻） */
  readonly #webShell = new Map<string, { digest: Buffer; createdAt: number }>();
  // 【補足】デスクトップリレー用の使い捨て認証情報。キーは認証情報の sha256（16 進文字列）、
  // 値は claim と有効期限。`A & B` は交差型（両方のプロパティを持つ型）。
  readonly #desktopRelay = new Map<
    string,
    DesktopRelayCredentialClaim & { expiresAt: number }
  >();

  // 【補足】runtimeToken は `--token` 等で指定されたデーモントークン。未指定（または空）なら
  // #runtime は undefined となり、primary リスナーは認証なしで開放される（isOpen 参照）。
  constructor(runtimeToken?: string) {
    this.#runtime = hashToken(runtimeToken);
  }

  // 【補足】remote-access.ts がリモートアクセス開始時にトークンを設定し、停止時に undefined で消す。
  setRemoteToken(token: string | undefined): void {
    this.#remote = hashToken(token);
  }

  // 【補足】Local Control（LAN）のペアリングトークンを登録・失効する。service.ts から呼ばれる。
  addPairingToken(id: string, token: string): void {
    this.#pairing.set(id, createHash('sha256').update(token, 'utf8').digest());
  }

  revokePairingToken(id: string): boolean {
    return this.#pairing.delete(id);
  }

  /**
   * Register a paired device's credential under `id`. Returns false when the
   * device cap is reached — the caller reports that as a conflict rather than
   * silently issuing a credential it cannot later list or revoke.
   *
   * 日本語
   * ペアリングした端末の認証情報を `id` で登録する。端末数の上限に達していれば false を返す。
   * 呼び出し元（routes/web-shell-pairing.ts）はそれを競合として報告し、後で一覧表示も失効も
   * できない認証情報を黙って発行することはしない。
   */
  addWebShellToken(id: string, token: string): boolean {
    if (this.#webShell.size >= MAX_WEB_SHELL_DEVICES) return false;
    this.#webShell.set(id, {
      digest: createHash('sha256').update(token, 'utf8').digest(),
      createdAt: Date.now(),
    });
    return true;
  }

  /** Revoke one device. Returns whether that device existed. （端末を 1 台失効させる。その端末が存在したかを返す） */
  revokeWebShellToken(id: string): boolean {
    return this.#webShell.delete(id);
  }

  /** A paired device's credential, without any secret material. （ペアリング済み端末の認証情報。秘密情報は一切含まない） */
  listWebShellDevices(): WebShellDevice[] {
    return Array.from(this.#webShell, ([id, entry]) => ({
      id,
      createdAt: entry.createdAt,
    }));
  }

  // 【補足】デスクトップリレー用の使い捨て認証情報を発行する（server.ts のルートから呼ばれる）。
  // 1) 期限切れのエントリを掃除  2) 未消費が 128 件以上なら発行拒否（undefined → 呼び出し元は 429）
  // 3) 32 バイトの乱数を base64url 化した値を発行し、ダイジェストだけを有効期限 2 分で保存。
  // 平文は呼び出し元へ返すだけで保持しない。
  createDesktopRelayCredential(
    claim: DesktopRelayCredentialClaim,
  ): string | undefined {
    const now = Date.now();
    for (const [digest, entry] of this.#desktopRelay) {
      if (entry.expiresAt <= now) this.#desktopRelay.delete(digest);
    }
    if (this.#desktopRelay.size >= 128) return undefined;

    const credential = randomBytes(32).toString('base64url');
    this.#desktopRelay.set(digestToken(credential), {
      ...claim,
      expiresAt: now + 120_000,
    });
    return credential;
  }

  // 【補足】発行済み認証情報を 1 回だけ消費する（acp-http/index.ts の接続アップグレード時）。
  // 見つかった時点で必ず削除するので、期限切れや ACP パス不一致で失敗した場合も再利用できない。
  consumeDesktopRelayCredential(
    credential: string,
    acpPath: string,
  ): DesktopRelayCredentialClaim | undefined {
    const digest = digestToken(credential);
    const claim = this.#desktopRelay.get(digest);
    if (!claim) return undefined;
    this.#desktopRelay.delete(digest);
    if (claim.expiresAt <= Date.now() || claim.acpPath !== acpPath) {
      return undefined;
    }
    return { acpPath: claim.acpPath, sessionId: claim.sessionId };
  }

  /**
   * Is the gate open — i.e. may an unauthenticated request through?
   *
   * Only ever true on the primary listener of a no-token loopback daemon,
   * preserving today's developer default. The LAN listener is never open: it
   * exists only while a pairing token does, and it must not inherit the
   * "operator chose the surface area" reasoning that governs `--hostname`.
   *
   * 日本語
   * ゲートは開いているか — つまり未認証のリクエストを通してよいか？
   *
   * トークン無しのループバックデーモンの primary リスナーでのみ true となり、現在の開発者向け
   * デフォルト挙動を維持する。LAN リスナーは決して開放されない: そもそもペアリングトークンが
   * ある間しか存在せず、`--hostname` に適用される「公開範囲は運用者が選んだ」という理屈を
   * 引き継いではならない。
   */
  isOpen(listener: ListenerIdentity): boolean {
    if (listener.kind !== 'primary') return false;
    return this.#runtime === undefined;
  }

  /**
   * Constant-time check of a presented credential against those valid for
   * `listener`. Every candidate in scope is compared even after a match so the
   * work is independent of which credential matched — with a handful of
   * pairing tokens the cost is negligible and the timing signal is not worth
   * reasoning about separately.
   *
   * 日本語
   * 提示された認証情報を、`listener` で有効なものと定数時間で照合する。一致が見つかった後も
   * スコープ内の全候補と比較し、どの認証情報が一致したかで処理量が変わらないようにする。
   * ペアリングトークンは数個程度なのでコストは無視でき、タイミング差を個別に検討する価値もない。
   * 【補足】リスナー種別ごとの照合対象:
   * - remote-access: リモートトークンのみ
   * - local-control: ペアリングトークンのみ
   * - primary: ランタイムトークンと Web Shell 端末トークン
   */
  verify(credentials: string, listener: ListenerIdentity): boolean {
    const candidate = createHash('sha256').update(credentials, 'utf8').digest();
    if (listener.kind === 'remote-access') {
      return this.#remote !== undefined && equalDigest(candidate, this.#remote);
    }
    let matched = false;
    if (listener.kind === 'local-control') {
      for (const expected of this.#pairing.values()) {
        if (equalDigest(candidate, expected)) matched = true;
      }
      return matched;
    }
    if (this.#runtime !== undefined && equalDigest(candidate, this.#runtime)) {
      matched = true;
    }
    for (const { digest } of this.#webShell.values()) {
      if (equalDigest(candidate, digest)) matched = true;
    }
    return matched;
  }
}

/**
 * Back-compat source for callers that still pass a bare token: one credential,
 * accepted on the primary listener, gate open when the token is absent.
 *
 * A bare token never authenticates on the LAN listener — a caller holding only
 * a single token has no pairing credential to offer, so a Local Control
 * session cannot be reached through this shape at all. That is the intended
 * failure direction: it degrades to "unreachable", not to "the runtime token
 * works over the LAN", which is exactly the behavior being retired.
 *
 * 日本語
 * まだ素のトークンを渡してくる呼び出し元向けの後方互換用ソース: 認証情報は 1 つだけで、
 * primary リスナーで受理し、トークンが無ければゲートを開放する。
 *
 * 素のトークンは LAN リスナーでは決して認証されない。トークン 1 つしか持たない呼び出し元には
 * 提示できるペアリング認証情報が無いので、この形では Local Control のセッションに到達できない。
 * これは意図した失敗方向であり、「ランタイムトークンが LAN 越しに使える」（まさに廃止しようと
 * している挙動）ではなく「到達不能」に縮退する。
 * 【補足】auth.ts の bearerAuth() で、認証ソースとして素のトークン文字列が渡された場合に
 * ListenerScopedCredentials の形へそろえるために使われる（acp-http/index.ts や
 * routes/daemon-update.ts でも同様に使われる）。
 */
export function singleTokenCredentials(
  token: string | undefined,
): ListenerScopedCredentials {
  const expected = hashToken(token);
  return {
    isOpen: (listener) => expected === undefined && listener.kind === 'primary',
    verify: (candidate, listener) => {
      if (expected === undefined || listener.kind !== 'primary') {
        return false;
      }
      return equalDigest(
        createHash('sha256').update(candidate, 'utf8').digest(),
        expected,
      );
    },
  };
}

// 【補足】空文字列も「トークン無し」とみなす（`--token ""` でうっかり空トークンが有効化されるのを防ぐ）。
function hashToken(token: string | undefined): Buffer | undefined {
  return token === undefined || token === ''
    ? undefined
    : createHash('sha256').update(token, 'utf8').digest();
}

function digestToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Digests are always 32 bytes here, but `timingSafeEqual` throws on a length
 * mismatch rather than returning false — guard so a future non-sha256 entry
 * can't turn an auth check into a 500.
 *
 * 日本語
 * ここでのダイジェストは常に 32 バイトだが、`timingSafeEqual` は長さが違うと false を返さず例外を
 * 投げる。将来 sha256 以外のエントリが入っても認証チェックが 500 エラーにならないよう、長さを先に確認する。
 */
function equalDigest(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}
