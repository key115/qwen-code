/**
 * 4d — React wiring for the local-files bridge.
 *
 * Owns the whole lifecycle the design doc describes: probe the context, restore
 * a stored grant silently when the browser allows it, otherwise wait for a real
 * click, then run {@link LocalFilesBridge} bound to the active session.
 *
 * Three rules here come from measurement, not preference:
 *  - `requestPermission()` consumes user activation, so a `prompt` state can
 *    only be cleared from inside a click handler — never from an effect.
 *  - Session-scoped registration emits no workspace event, so nothing outside
 *    this hook will report that the bridge came or went; this status is the
 *    only source of truth.
 *  - Registration needs a live session AND a live ACP channel, so a granted
 *    handle is kept even when no session exists yet, and the bridge starts the
 *    moment one appears.
 *
 * 日本語
 * 4d — ローカルファイルブリッジを React に組み込むためのフック。
 *
 * 設計書に書かれたライフサイクル全体を受け持つ: 実行環境を調べ、ブラウザが許すなら保存済みの
 * 許可を黙って復元し、そうでなければ本物のクリックを待ち、それからアクティブなセッションに
 * 結びつけた {@link LocalFilesBridge} を動かす。
 *
 * 以下 3 つのルールは好みではなく実測から来ている:
 *  - `requestPermission()` はユーザーアクティベーションを消費するので、`prompt` 状態は
 *    クリックハンドラの中からしか解消できない — effect からは決してできない。
 *  - セッションスコープの登録はワークスペースイベントを発行しないので、このフックの外には
 *    ブリッジの接続・切断を報告するものが何も無い。ここの status が唯一の情報源。
 *  - 登録には生きたセッション「と」生きた ACP チャネルが必要。そのため、まだセッションが無くても
 *    許可されたハンドルは保持しておき、セッションが現れた瞬間にブリッジを開始する。
 *
 * 【補足】このファイルの役割:
 * デーモン（qwen serve）接続時の「ローカルフォルダを AI に公開する」機能の中枢となる React フック。
 * 呼び出し元: components/LocalFilesControl.tsx（status を LocalFilesPanel.tsx で表示し、
 * ボタンから connect()/disconnect() を呼ぶ）。戻り値は { status, capability, connect, disconnect, restore }。
 * 構成要素: capabilities.ts（環境判定）、pick-directory.ts（ピッカー・権限）、
 * directory-handle-store.ts（IndexedDB 保存）、bridge-client.ts（WebSocket 状態機械）、
 * mcp-server.ts + local-directory.ts（ツールの実処理）。
 * 【補足】読み解きのポイント:
 * - 許可の保存レコードはオリジン単位で全タブ共有（1 スロット）。複数タブが同じレコードを読み書き・削除しうるため、
 *   「このレコードは本当に自分のタブが保存したものか」を isSameEntry（エントリの同一性）で慎重に確認するロジックが大半を占める。
 * - ピッカーや権限ダイアログは数十秒待つことがあり、その間に切断・アンマウント・セッション変更が起きうる。
 *   そのため多数の「世代番号（generation/epoch）」ref を持ち、await の後で古くなっていないか（stale）を確認する。
 * - useRef の値は再レンダーを起こさない可変の箱。useCallback/useEffect のクロージャが古い値を掴まないよう、
 *   最新値を ref 経由で読む設計（optionsRef, capabilityRef, statusRef など）になっている。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDaemonAvailabilityController } from '../daemon/availability-context.js';
import {
  LocalFilesBridge,
  openBrowserSocket,
  withOwnerLock,
  DEFAULT_LOCK_RETRY_DELAY_MS,
  LOCAL_FILES_LOCK_NAME,
  type AcpWorkspaceSelector,
  type LocalFilesBridgeState,
  type LockManagerLike,
  type OpenSocket,
} from './bridge-client.js';
import {
  detectLocalFilesCapability,
  type LocalFilesBlocker,
  type LocalFilesWindowLike,
} from './capabilities.js';
import {
  createDirectoryHandleStore,
  type DirectoryHandleStore,
} from './directory-handle-store.js';
import { LocalDirectory } from './local-directory.js';
import { LocalFilesMcpServer } from './mcp-server.js';
import {
  ensureReadwritePermission,
  pickDirectoryHandle,
} from './pick-directory.js';

// 【補足】UI に見せるフェーズ。bridge-client.ts の状態に、フック固有の状態を加えたもの:
//   unavailable=環境的に使えない / needs-session=許可はあるがセッション未選択 /
//   idle=未接続 / needs-gesture=権限の再確認にクリックが必要 / held-elsewhere=別タブが接続中 /
//   connecting・registering・connected・reconnecting・failed=ブリッジの状態そのまま。
// useManagedLocalFilesBridge.ts もこの型を共有している。
export type LocalFilesPhase =
  | 'unavailable'
  | 'needs-session'
  | 'idle'
  | 'needs-gesture'
  | 'held-elsewhere'
  | 'connecting'
  | 'registering'
  | 'connected'
  | 'reconnecting'
  | 'failed';

// 【補足】UI（LocalFilesPanel.tsx）が表示に使う状態一式。
export interface LocalFilesStatus {
  phase: LocalFilesPhase;
  /** Set when `phase` is 'unavailable'. */
  /** （訳）`phase` が 'unavailable' のときに設定される。 */
  blocker: LocalFilesBlocker;
  /** Granted directory name, once known. */
  /** （訳）許可されたディレクトリ名（分かった時点で設定）。 */
  rootName?: string;
  toolCount?: number;
  /** Reason for 'failed' / 'reconnecting', or a picker error. */
  /** （訳）'failed' / 'reconnecting' の理由、またはピッカーのエラー。 */
  message?: string;
}

const IDLE: LocalFilesStatus = { phase: 'idle', blocker: null };

/** Phases in which a bound bridge is live and correctly routed. */
// （上の JSDoc の訳）バインド済みのブリッジが生きていて、正しい宛先に接続されているフェーズ。
const LIVE_BRIDGE_PHASES: ReadonlySet<LocalFilesBridgeState['phase']> = new Set(
  ['connecting', 'registering', 'connected', 'reconnecting'],
);

// 【補足】ワークスペースセレクタを比較用の文字列キーにする（オブジェクトは参照比較になるため）。
function selectorKeyOf(selector?: { kind: string; value: string }): string {
  return selector === undefined ? '' : `${selector.kind}:${selector.value}`;
}

// 【補足】フックの引数。openSocket / locks / store / win / delay はテストで差し替えるための注入点。
// locks / store に null を渡すと「その機能が無い環境」として振る舞う（undefined なら既定値を使う）。
export interface UseLocalFilesBridgeOptions {
  /** The session the bridge binds to; undefined until one exists. */
  /** （訳）ブリッジを結びつけるセッション。セッションができるまでは undefined。 */
  sessionId: string | undefined;
  baseUrl: string;
  token?: string;
  /** Re-warm the ACP child before a registration retry. */
  /** （訳）登録の再試行前に ACP 子プロセスを再ウォームアップする関数。 */
  rewarm?: () => Promise<void>;
  openSocket?: OpenSocket;
  locks?: LockManagerLike | null;
  store?: DirectoryHandleStore | null;
  win?: LocalFilesWindowLike;
  /** Test seam for the bridge's backoff delays. */
  /** （訳）ブリッジのバックオフ待機をテストで差し替えるための注入点。 */
  delay?: (ms: number) => Promise<void>;
  /** The session's workspace when not the primary one; see the bridge. */
  /** （訳）プライマリでない場合のセッションのワークスペース。詳細はブリッジ側を参照。 */
  workspaceSelector?: AcpWorkspaceSelector;
  /**
   * Deployment-level blocker the browser probe cannot see (the session's
   * workspace is untrusted or live): withholds the bridge entirely.
   *
   * 日本語
   * ブラウザのプローブでは見えない、デプロイ側のブロッカー（セッションのワークスペースが
   * 未信頼または live）。指定されるとブリッジを完全に保留する。
   */
  withheldBlocker?: LocalFilesBlocker;
}

// 【補足】以下 3 つは本番環境での既定値。SSR やテスト（window が無い環境）でも落ちないよう typeof で確認する。
function defaultStore(baseUrl: string): DirectoryHandleStore | null {
  return typeof indexedDB === 'undefined' || typeof window === 'undefined'
    ? null
    : createDirectoryHandleStore(indexedDB, baseUrl, window.location.origin);
}

function defaultWindow(): LocalFilesWindowLike {
  return typeof window === 'undefined'
    ? { isSecureContext: false, self: {}, top: {} }
    : window;
}

function defaultLocks(): LockManagerLike | null {
  return typeof navigator === 'undefined' ? null : (navigator.locks ?? null);
}

// 【補足】bridge-client.ts の LocalFilesBridgeState を UI 用の LocalFilesStatus に変換する。
// idle / stopped は default で idle にまとめる。
function phaseFromBridge(
  state: LocalFilesBridgeState,
  rootName: string | undefined,
): LocalFilesStatus {
  switch (state.phase) {
    case 'held-elsewhere':
      return { phase: 'held-elsewhere', blocker: null, rootName };
    case 'connecting':
      return { phase: 'connecting', blocker: null, rootName };
    case 'registering':
      return { phase: 'registering', blocker: null, rootName };
    case 'connected':
      return {
        phase: 'connected',
        blocker: null,
        rootName,
        toolCount: state.toolCount,
      };
    case 'reconnecting':
      return {
        phase: 'reconnecting',
        blocker: null,
        rootName,
        message: state.reason,
      };
    case 'failed':
      return {
        phase: 'failed',
        blocker: null,
        rootName,
        message: state.message,
      };
    default:
      return { phase: 'idle', blocker: null, rootName };
  }
}

// 【補足】フック本体。以下、多数の ref の宣言 → 内部ヘルパー（useCallback）→ effect → connect/disconnect の順に並ぶ。
// availability はデーモンの可用性コントローラー。これが変わる（デーモン接続が差し替わる）とブリッジを作り直す。
export function useLocalFilesBridge(options: UseLocalFilesBridgeOptions) {
  const { sessionId } = options;
  const availability = useDaemonAvailabilityController();
  const availabilityRef = useRef(availability);
  const bridgeAvailabilityRef = useRef(availability);
  availabilityRef.current = availability;
  const win = options.win ?? defaultWindow();
  const store = useMemo(
    () =>
      options.store === undefined
        ? defaultStore(options.baseUrl)
        : options.store,
    // Resolved once per mount: the injected store is a stable test seam, and
    // re-creating the real one per render would reopen IndexedDB constantly.
    // 日本語
    // マウントごとに 1 回だけ解決する: 注入されたストアは安定したテスト用の差し替え口であり、
    // 本物のストアをレンダーのたびに作り直すと IndexedDB を絶えず開き直すことになる。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- per-mount seam, not a stale copy
    [],
  );
  const capability = useMemo(() => {
    const detected = detectLocalFilesCapability(win);
    // A browser-level probe verdict outranks a deployment-level withheld
    // reason: its copy carries the panel's only recovery affordance (open in
    // a new tab), and on every first paint capabilities are still undefined,
    // so the opposite order would mask cross-origin frames with a transient
    // "resolving" line.
    // 日本語
    // ブラウザ側プローブの判定は、デプロイ側の保留理由より優先する: その説明文にはパネル唯一の
    // 復旧手段（新しいタブで開く）が含まれており、また最初の描画時は必ず capabilities がまだ
    // undefined なので、逆の順序だとクロスオリジンのフレームが一時的な「解決中」の表示で隠れてしまう。
    return {
      ...detected,
      blocker: detected.blocker ?? options.withheldBlocker ?? null,
    };
  }, [win, options.withheldBlocker]);

  const [status, setStatus] = useState<LocalFilesStatus>(() =>
    capability.blocker !== null
      ? { phase: 'unavailable', blocker: capability.blocker }
      : IDLE,
  );

  // Every per-render value the bridge needs is read through this ref, so the
  // callbacks below keep a stable identity. An inline `rewarm` from the caller
  // would otherwise change them on every render and re-run the mount effect.
  // 日本語
  // ブリッジが必要とするレンダーごとの値はすべてこの ref 経由で読むので、下のコールバックは
  // 同一性（identity）を保てる。そうしないと、呼び出し側がインラインで渡す `rewarm` がレンダーのたびに
  // コールバックを変え、マウント時の effect を再実行させてしまう。
  const optionsRef = useRef(options);
  optionsRef.current = options;
  // Mirrored like optionsRef so startBridge — the single funnel every
  // continuation (restore, connect, rebind) ends in — fails closed on the
  // LIVE blocker: a withheldBlocker landing while a continuation is parked
  // must register nothing, not just stop a bridge that already exists.
  // 日本語
  // optionsRef と同様にミラーしておくことで、startBridge — すべての継続処理（restore, connect, rebind）
  // が最後に通る唯一の関門 — が「最新の」ブロッカーに対して安全側に倒れる: 継続処理が待機中に
  // withheldBlocker が届いた場合、既存のブリッジを止めるだけでなく、何も登録してはいけない。
  const capabilityRef = useRef(capability);
  capabilityRef.current = capability;
  // Mirrored so disconnect() can reconcile its optimistic terminal status
  // against what the panel showed before the click.
  // 日本語
  // disconnect() が、楽観的に書いた最終状態を、クリック前にパネルが表示していた内容と
  // 突き合わせられるようにミラーしておく。
  const statusRef = useRef(status);
  statusRef.current = status;
  const bridgeRef = useRef<LocalFilesBridge | undefined>(undefined);
  /**
   * The session the current bridge bound to, stamped alongside bridgeRef so
   * the rebind effect can tell a live, correctly-routed bridge from one a
   * session switch left behind.
   *
   * 日本語
   * 現在のブリッジが結びついたセッション。bridgeRef と一緒に記録しておき、rebind の effect が
   * 「生きていて正しい宛先のブリッジ」と「セッション切り替えで取り残されたブリッジ」を区別できるようにする。
   * 【補足】下の bridgeSelectorKeyRef / bridgeHandleNameRef も同じ目的（ワークスペース・フォルダ名の記録）。
   */
  const bridgeSessionRef = useRef<string | undefined>(undefined);
  const bridgeSelectorKeyRef = useRef<string>('');
  const bridgeHandleNameRef = useRef<string | undefined>(undefined);
  /** The handle object the live bridge serves, for entry-identity checks. */
  /** （訳）生きているブリッジが提供しているハンドルオブジェクト。エントリの同一性チェック用。 */
  const bridgeHandleRef = useRef<FileSystemDirectoryHandle | undefined>(
    undefined,
  );
  /**
   * The start() promise of the latest bridge: resolves once its run ended
   * and the owner-lock release completed, i.e. once the release is visible
   * to other contexts. disconnect() awaits it (bounded) on the owned path so
   * a probe decline afterwards can only mean a peer holds the lock.
   *
   * 日本語
   * 最新のブリッジの start() の Promise: run が終わり、所有ロックの解放が完了した時点、
   * つまり解放が他のコンテキストから見えるようになった時点で解決する。disconnect() は
   * 所有していた経路でこれを（時間制限付きで）待つので、その後のプローブが辞退されたら、
   * それは「別タブがロックを持っている」ことしか意味しない。
   */
  const runSettledRef = useRef<Promise<void> | undefined>(undefined);
  const handleRef = useRef<FileSystemDirectoryHandle | undefined>(undefined);
  /**
   * True once this mount's current bridge reached a phase that only runs
   * under the owner lock. Disconnect reads it before stopping the bridge: an
   * owned run held the lock exclusively, so after stop() no peer can hold it
   * and the revoke needs no arbitration — while a mount that never owned a
   * run must ask the lock manager before touching the origin-global record.
   *
   * 日本語
   * このマウントの現在のブリッジが、所有ロックの下でしか到達しないフェーズに達したら true。
   * Disconnect はブリッジを止める前にこれを読む: 所有していた run はロックを排他的に持っていたので、
   * stop() の後に他タブがロックを持っていることはありえず、取り消し（revoke）に調停は不要 —
   * 一方、一度も run を所有しなかったマウントは、オリジン共通のレコードに触れる前に
   * ロックマネージャに問い合わせなければならない。
   */
  const ownedRunRef = useRef(false);
  /**
   * Generation of the connect() currently in flight, so disconnect() can tell
   * a connect it already invalidated (which can never write the record) from
   * one started afterwards (which can).
   *
   * 日本語
   * 実行中の connect() の世代番号。disconnect() が、既に無効化した connect（レコードを書くことは
   * ありえない）と、その後に開始された connect（書きうる）を区別するために使う。
   */
  const connectGenerationRef = useRef(0);
  /**
   * True once the in-flight connect has persisted its pick or stored
   * handle. Both save sites stamp save()'s outcome, never the attempt: a
   * soft-failed save wrote nothing, so the record is not this connect's
   * own grant and must not veto a pending revoke (the clear() sibling in
   * disconnect honours the same boolean). `?? true`: with no store there
   * is nothing to veto over.
   *
   * 日本語
   * 実行中の connect がピッカーの選択結果または保存済みハンドルを永続化したら true。
   * 2 つの保存箇所はどちらも「試行」ではなく save() の結果を記録する: ソフトに失敗した save は
   * 何も書いていないので、そのレコードはこの connect 自身の許可ではなく、保留中の取り消しを
   * 拒否してはいけない（disconnect 側の clear() も同じ boolean に従う）。`?? true`: ストアが
   * 無ければ拒否すべき対象がそもそも無い。
   */
  const connectSavedRef = useRef(false);
  /**
   * The handle object the in-flight connect saved, stamped at both save
   * sites and reset at every connect's start. Basenames collide across
   * directories, so revoke() certifies a record as this connect's own write
   * by entry identity against this object, never by name.
   *
   * 日本語
   * 実行中の connect が保存したハンドルオブジェクト。両方の保存箇所で記録され、connect の
   * 開始ごとにリセットされる。フォルダ名（basename）はディレクトリ間で衝突しうるので、
   * revoke() がレコードを「この connect 自身が書いたもの」と認定するときは、名前ではなく
   * このオブジェクトとのエントリ同一性で判断する。
   */
  const connectBoundHandleRef = useRef<FileSystemDirectoryHandle | undefined>(
    undefined,
  );
  /**
   * True once the in-flight connect committed a panel status of its own,
   * so a revoke reconcile handed to its finally restores the pre-click
   * panel only when the connect wrote nothing (a dismissed picker) —
   * never over the connect's own needs-gesture/failed/unavailable write.
   *
   * 日本語
   * 実行中の connect が自分でパネルの状態を確定させたら true。これにより、connect の finally に
   * 引き継がれた取り消しの状態調整は、connect が何も書かなかった（ピッカーが閉じられた）場合に
   * 限ってクリック前のパネルを復元する — connect 自身が書いた needs-gesture/failed/unavailable を
   * 上書きすることは決してない。
   */
  const connectWroteStatusRef = useRef(false);
  /**
   * A forced rebuild parked by a Change-directory pick that landed during a
   * transient resolving blip: the live bridge must survive the blip, but the
   * rebind that follows the verdict must rebuild with force — its basename
   * exemption cannot tell the new same-named directory from the old one.
   *
   * 日本語
   * 一時的な「解決中」の揺らぎの間に Change directory で選択が行われたときに保留される、強制再構築の予約。
   * 生きているブリッジはその揺らぎを乗り越えなければならないが、判定確定後に続く rebind は
   * 強制的に再構築しなければならない — rebind の basename による除外判定では、同名の新しい
   * ディレクトリと古いディレクトリを区別できないため。
   */
  const pendingForceRebuildRef = useRef<FileSystemDirectoryHandle | undefined>(
    undefined,
  );
  /**
   * A revoke — or just its panel reconcile — handed to a connect's finally
   * because that connect may still write.
   *
   * 日本語
   * connect の finally に引き継がれた取り消し（またはその状態調整だけ）。その connect が
   * まだ書き込む可能性があるため。
   */
  const pendingRevokeRef = useRef<(() => Promise<boolean>) | undefined>(
    undefined,
  );
  /** Set when the last revoke deferred instead of deciding, so disconnect does not reconcile over an undecided outcome. */
  // （上の JSDoc の訳）直近の取り消しが決定せずに先送りされたときに設定される。未決定の結果に対して disconnect が状態調整しないようにする。
  const deferredRevokeRef = useRef(false);
  /**
   * Bumped by `disconnect()` and by unmount. Every await in `connect()` and
   * `restore()` re-checks it, because both can be waiting on a native picker
   * for tens of seconds: without this a connect that outlives the view would
   * start a bridge nobody can stop, holding the user's directory grant open.
   *
   * 日本語
   * `disconnect()` とアンマウントで増やす。`connect()` と `restore()` のすべての await の後で
   * これを再確認する。どちらもネイティブピッカーで数十秒待つことがあるため: これが無いと、
   * 画面より長生きした connect が誰にも止められないブリッジを開始し、ユーザーのディレクトリ許可を
   * 開いたままにしてしまう。
   */
  const generationRef = useRef(0);
  /**
   * Bumped at every binding startBridge() call — below the live-bridge
   * exemption, so a bind that stops at the needs-session exit invalidates
   * too: the epoch a rebind continuation captures so a connect that binds
   * a NEW grant while the continuation is parked on its store/permission
   * awaits invalidates it. disconnect()/unmount already invalidate it via
   * generationRef; a fresh bind must too, or the continuation rebuilds the
   * bridge over the handle the user just replaced.
   *
   * 日本語
   * startBridge() でバインドが行われるたびに増やす — 生きたブリッジの除外判定より後で増やすので、
   * needs-session の出口で止まるバインドも無効化を行う: rebind の継続処理が取り込む世代番号であり、
   * 継続処理がストア/権限の await で待機中に connect が「新しい」許可をバインドしたら、それを無効化する。
   * disconnect()/アンマウントは generationRef で既に無効化している。新しいバインドも無効化しなければ、
   * 継続処理がユーザーがたった今置き換えたハンドルでブリッジを作り直してしまう。
   */
  const handleEpochRef = useRef(0);
  /**
   * Bumped at both connect() save sites: the epoch parked restore() and
   * rebind continuations compare against, because a connect that commits a
   * save while one is parked has superseded its store.load() — including
   * on the same-entry early return, which never builds a bridge and so
   * never bumps handleEpochRef.
   *
   * 日本語
   * connect() の両方の保存箇所で増やす: 待機中の restore() と rebind の継続処理が比較する世代番号。
   * 待機中に connect が save を確定させたら、その継続処理の store.load() は古くなっているため —
   * 同一エントリによる早期 return（ブリッジを作らないので handleEpochRef は増えない）の場合も含む。
   */
  const saveEpochRef = useRef(0);
  /**
   * Bumped only by `disconnect()`: the revoke arbitration's cancellation
   * epoch. Unlike `generationRef` an unmount does not bump it, so a view
   * disappearing mid-arbitration cannot silently cancel a revoke the user
   * asked for — only a newer disconnect supersedes an older pending one.
   *
   * 日本語
   * `disconnect()` だけが増やす: 取り消し調停のキャンセル用世代番号。`generationRef` と違い
   * アンマウントでは増えないので、調停の途中で画面が消えても、ユーザーが頼んだ取り消しが
   * 黙ってキャンセルされることはない — 保留中の古い取り消しを上書きできるのは新しい disconnect だけ。
   */
  const revokeGenerationRef = useRef(0);
  // 【補足】connect() の実行中フラグ（ダブルクリックでピッカーが 2 つ開くのを防ぐ再入防止ガード）。
  const connectInFlightRef = useRef(false);
  /**
   * Set by disconnect(), cleared by connect(). restore() re-attaches from
   * the store, not from handleRef, so clearing the in-memory handle alone
   * cannot stop a later blocker flip from resurrecting a bridge over a
   * record that deliberately survived a declined revoke.
   *
   * 日本語
   * disconnect() が設定し、connect() が解除する。restore() は handleRef ではなくストアから
   * 再接続するので、メモリ上のハンドルを消すだけでは、後でブロッカーが切り替わったときに、
   * 辞退された取り消しを意図的に生き延びたレコードの上でブリッジが復活するのを止められない。
   */
  const detachedRef = useRef(false);
  /**
   * Set when a revoke found the origin-global record holding a peer's grant
   * instead of the one this mount named. While it stands, the revoke guard
   * refuses even a name-less click and no status write names a store-loaded
   * record — the Disconnect a name renders could never clear it. Cleared
   * when this mount provably re-owns the record: connect()'s stored-handle
   * arm over a committed re-save or an adopted record handle, its picker
   * arm over a committed pick, restore() binding the record's own handle
   * with no live bridge, or the rebind effect over an entry-identity match.
   *
   * 日本語
   * 取り消しの際に、オリジン共通のレコードがこのマウントが指名したものではなく別タブの許可を
   * 保持していると判明したときに設定される。これが立っている間、取り消しのガードは名前の無い
   * クリックすら拒否し、どの状態書き込みもストア由来のレコード名を表示しない — 名前が表示する
   * Disconnect ボタンではそれを消せないため。このマウントがレコードを再び所有していると証明できたときに解除される:
   * connect() の保存済みハンドル経路で再保存が確定したか、レコードのハンドルを採用したとき、
   * ピッカー経路で選択が確定したとき、生きたブリッジが無い状態で restore() がレコード自身のハンドルを
   * バインドしたとき、あるいは rebind の effect でエントリ同一性が一致したとき。
   */
  const foreignRecordRef = useRef(false);
  /**
   * The record handle behind the name the panel currently shows, stashed by
   * every status write that names the record without retaining its handle
   * in handleRef. revoke() uses it as ownership evidence when no bound
   * handle exists: the shown name was read out of the record itself, so a
   * name comparison could never detect a peer's same-basename swap.
   *
   * 日本語
   * パネルが現在表示している名前の元になったレコードのハンドル。handleRef にハンドルを保持せずに
   * レコード名を表示する状態書き込みのたびに退避される。revoke() はバインド済みのハンドルが無いとき、
   * これを所有の証拠として使う: 表示名はレコード自体から読んだものなので、名前の比較では
   * 別タブによる同名フォルダへのすり替えを決して検出できない。
   */
  const namedRecordRef = useRef<FileSystemDirectoryHandle | undefined>(
    undefined,
  );
  /**
   * Set when this mount's own revoke actually cleared the record: the grant
   * is released, so effect-driven naming writes must not adopt — for the
   * panel or as revoke ownership evidence — a record a peer writes
   * afterwards. Cleared where detachedRef is (connect's binding exits),
   * when a new grant re-establishes ownership.
   *
   * 日本語
   * このマウント自身の取り消しが実際にレコードを消したときに設定される: 許可は手放されたので、
   * effect による名前表示の書き込みは、その後に別タブが書いたレコードを（パネル表示用としても、
   * 取り消しの所有証拠としても）採用してはいけない。detachedRef と同じ場所（connect のバインド出口）、
   * つまり新しい許可で所有が再確立されたときに解除される。
   */
  const releasedRecordRef = useRef(false);

  // 【補足】現在のブリッジを止めて参照を外す。useCallback の依存配列が [] なので関数の同一性は不変。
  const stopBridge = useCallback(() => {
    const bridge = bridgeRef.current;
    bridgeRef.current = undefined;
    // The run ends here (or has already ended): the ownership latch must not
    // outlive it, or a later disconnect would skip arbitration over a lock
    // this mount no longer holds while a peer's live bridge depends on the
    // same origin-global record.
    // 日本語
    // run はここで終わる（または既に終わっている）: 所有ラッチ（latch: 一度立てると明示的に解除するまで
    // 保持されるフラグ）が run より長生きしてはいけない。そうしないと、別タブの生きたブリッジが同じ
    // オリジン共通レコードに依存しているのに、後の disconnect がこのマウントがもう持っていないロックを
    // 理由に調停を省略してしまう。
    ownedRunRef.current = false;
    bridge?.stop();
  }, []);

  /**
   * The one gate every store-derived name passes through: while the foreign
   * latch stands, no status write may name the record, because the
   * Disconnect a name renders could never clear it (the revoke guard below
   * vetoes). Binding the record's own handle re-arms naming — see the clear
   * sites in restore() and connect().
   *
   * 日本語
   * ストア由来の名前がすべて通る唯一の関門: 外部（foreign）ラッチが立っている間は、どの状態書き込みも
   * レコード名を表示してはいけない。その名前で表示される Disconnect ボタンでは決してレコードを消せない
   * （下の取り消しガードが拒否する）ため。レコード自身のハンドルをバインドすると名前表示が再び有効になる —
   * restore() と connect() の解除箇所を参照。
   */
  const recordRootName = useCallback(
    (name: string | undefined): string | undefined =>
      foreignRecordRef.current ? undefined : name,
    [],
  );

  // Entry identity that fails closed: an isSameEntry that rejects (a handle
  // whose entry cannot be compared) must read as "not the same entry", so
  // every guard keyed on it refuses instead of deleting a peer's grant.
  // 日本語
  // 安全側に倒れるエントリ同一性判定: isSameEntry が reject した場合（比較できないハンドル）は
  // 「同じエントリではない」と読まなければならない。そうすれば、これに基づくすべてのガードが
  // 別タブの許可を削除せずに拒否する。
  const sameEntryOrFalse = useCallback(
    async (
      a: FileSystemDirectoryHandle,
      b: FileSystemDirectoryHandle,
    ): Promise<boolean> => {
      try {
        return await a.isSameEntry(b);
      } catch {
        return false;
      }
    },
    [],
  );
  // A live bridge bound to this session and selector: the teardown exemption
  // below and the identity check in the async callers both key on it.
  // 日本語
  // このセッション・セレクタにバインドされた生きたブリッジがあるか: 下の後片付けの除外判定と、
  // 非同期の呼び出し元での同一性チェックの両方がこれに基づく。
  const boundLiveMatch = useCallback(
    () =>
      bridgeRef.current !== undefined &&
      LIVE_BRIDGE_PHASES.has(bridgeRef.current.getState().phase) &&
      bridgeAvailabilityRef.current === availabilityRef.current &&
      bridgeSessionRef.current === optionsRef.current.sessionId &&
      bridgeSelectorKeyRef.current ===
        selectorKeyOf(optionsRef.current.workspaceSelector),
    [],
  );
  // Basenames collide across directories, so "the record is this mount's
  // grant" needs entry identity, not name equality. load() returns a fresh
  // structured clone per call, so only isSameEntry can answer.
  // 日本語
  // フォルダ名はディレクトリ間で衝突しうるので、「レコードはこのマウントの許可だ」と言うには
  // 名前の一致ではなくエントリの同一性が必要。load() は呼ぶたびに新しい構造化複製を返すので
  // （=== では比較できない）、答えられるのは isSameEntry だけ。
  const sameBoundEntry = useCallback(
    async (handle: FileSystemDirectoryHandle) => {
      if (!boundLiveMatch()) return false;
      const boundHandle = bridgeHandleRef.current;
      if (boundHandle === undefined || boundHandle.name !== handle.name) {
        return false;
      }
      return await sameEntryOrFalse(boundHandle, handle);
    },
    [boundLiveMatch, sameEntryOrFalse],
  );

  // 【補足】ハンドルでブリッジを開始する唯一の入口。restore / connect / rebind の全経路がここに集まる。
  // 手順:
  //   1. force でなく、同じセッション・セレクタ・フォルダ名で生きたブリッジがあれば、作り直さずに return。
  //   2. 既存ブリッジを止め、ブロッカーがあれば unavailable にして終了。
  //   3. ハンドルを保持し、セッションが無ければ needs-session にして終了（セッション出現時に rebind で開始）。
  //   4. LocalDirectory → LocalFilesMcpServer → LocalFilesBridge を組み立てて start()。
  //      ブリッジの状態変化は onState で status に反映される。
  const startBridge = useCallback(
    (handle: FileSystemDirectoryHandle, opts?: { force?: boolean }) => {
      // A transient verdict (a resolving blip that clears) re-runs restore
      // and the rebind effect; tearing down a live, correctly-routed bridge
      // for it would close the socket and unregister the MCP server mid-
      // turn. Only a real session, selector, or handle change rebuilds; a
      // dead bridge (failed/held-elsewhere) is not exempt, so a withheld
      // verdict still reaches the panel through the blocker path. Callers
      // that bind a fresh grant (picker, stored-handle reconnect) force a
      // rebuild: same basename is not same directory.
      // 日本語
      // 一時的な判定（すぐ解消される「解決中」の揺らぎ）では restore と rebind の effect が再実行される。
      // そのために生きていて正しい宛先のブリッジを後片付けすると、ターンの途中でソケットを閉じて
      // MCP サーバーの登録を解除してしまう。作り直すのは、本当にセッション・セレクタ・ハンドルが
      // 変わったときだけ。死んだブリッジ（failed/held-elsewhere）は除外されないので、保留の判定は
      // ブロッカー経路でパネルに届く。新しい許可をバインドする呼び出し元（ピッカー、保存済みハンドルの
      // 再接続）は強制再構築する: 同じフォルダ名が同じディレクトリとは限らない。
      const bound = bridgeRef.current;
      if (
        opts?.force !== true &&
        bound !== undefined &&
        LIVE_BRIDGE_PHASES.has(bound.getState().phase) &&
        bridgeAvailabilityRef.current === availabilityRef.current &&
        bridgeSessionRef.current === optionsRef.current.sessionId &&
        bridgeSelectorKeyRef.current ===
          selectorKeyOf(optionsRef.current.workspaceSelector) &&
        bridgeHandleNameRef.current === handle.name
      ) {
        // Keep the in-memory grant aligned with the record even though the
        // bridge keeps serving the handle it already holds.
        // 日本語
        // ブリッジは既に持っているハンドルを使い続けるが、メモリ上の許可はレコードと一致させておく。
        handleRef.current = handle;
        return;
      }
      // Rebinding makes the record this mount's grant again: every caller
      // reaches here with the record's own handle, a committed write over
      // the record, or a rebind that re-asserts the latch afterwards when
      // the record is provably a peer's; revoke()'s identity check is the
      // backstop that re-latches a record this bind did not make ours.
      // 日本語
      // 再バインドにより、レコードは再びこのマウントの許可になる: ここに来る呼び出し元は必ず、
      // レコード自身のハンドル、レコードへの確定した書き込み、またはレコードが別タブのものと証明できる
      // 場合に後でラッチを立て直す rebind のいずれか。revoke() の同一性チェックが、このバインドで
      // 自分のものにならなかったレコードを再びラッチする最後の安全網になる。
      foreignRecordRef.current = false;
      stopBridge();
      // stopBridge() first: stopping afterwards would let the 'stopped' ->
      // idle mapping overwrite the unavailable status set here.
      // 日本語
      // stopBridge() を先に呼ぶ: 後で止めると、'stopped' → idle の変換が、ここで設定する
      // unavailable の状態を上書きしてしまう。
      const blocker = capabilityRef.current.blocker;
      if (blocker !== null) {
        // Name the grant: the panel's Disconnect — the only store.clear()
        // caller — must stay reachable over a persisted handle. A released
        // grant must not adopt whatever the record holds now.
        // 日本語
        // 許可の名前を表示する: パネルの Disconnect — 唯一の store.clear() 呼び出し元 — が、
        // 永続化されたハンドルに対して到達可能であり続けなければならない。手放した許可は、
        // 今レコードに入っているものを採用してはいけない。
        if (releasedRecordRef.current) {
          setStatus({ phase: 'unavailable', blocker });
        } else {
          namedRecordRef.current = handle;
          setStatus({ phase: 'unavailable', blocker, rootName: handle.name });
        }
        return;
      }
      // Remember the grant even when we cannot use it yet: a session may not
      // exist at this moment, and losing the handle here would leave the
      // rebind effect with nothing to start.
      // 日本語
      // まだ使えなくても許可は覚えておく: この時点でセッションが存在しないことがあり、ここでハンドルを
      // 失うと、rebind の effect が開始すべきものを何も持たなくなる。
      handleRef.current = handle;
      // A newly bound grant invalidates any parked rebind continuation,
      // even when the bind stops at the needs-session exit and builds no
      // bridge.
      // 日本語
      // 新しくバインドされた許可は、待機中の rebind 継続処理をすべて無効化する。バインドが
      // needs-session の出口で止まり、ブリッジを作らない場合でも同様。
      handleEpochRef.current += 1;
      const targetSession = optionsRef.current.sessionId;
      if (targetSession === undefined) {
        setStatus({
          phase: 'needs-session',
          blocker: null,
          rootName: handle.name,
        });
        return;
      }
      const current = optionsRef.current;
      ownedRunRef.current = false;
      const bridge = new LocalFilesBridge({
        availability: availabilityRef.current,
        baseUrl: current.baseUrl,
        sessionId: targetSession,
        server: new LocalFilesMcpServer(new LocalDirectory(handle)),
        openSocket: current.openSocket ?? openBrowserSocket,
        locks: current.locks === undefined ? defaultLocks() : current.locks,
        ...(current.token === undefined ? {} : { token: current.token }),
        ...(current.rewarm === undefined ? {} : { rewarm: current.rewarm }),
        ...(current.workspaceSelector === undefined
          ? {}
          : { workspaceSelector: current.workspaceSelector }),
        ...(current.delay === undefined ? {} : { delay: current.delay }),
        onState: (state) => {
          if (
            state.phase === 'connecting' ||
            state.phase === 'registering' ||
            state.phase === 'connected' ||
            state.phase === 'reconnecting'
          ) {
            ownedRunRef.current = true;
          }
          // A run that ended on its own released the lock without this mount
          // asking: the latch must die with it, not with the next stop.
          // 日本語
          // 自分で終わった run は、このマウントが頼まなくてもロックを解放している: ラッチは次の stop ではなく
          // run と一緒に消えなければならない。
          if (state.phase === 'failed' || state.phase === 'held-elsewhere') {
            ownedRunRef.current = false;
          }
          setStatus(phaseFromBridge(state, handle.name));
        },
      });
      bridgeRef.current = bridge;
      bridgeAvailabilityRef.current = availabilityRef.current;
      bridgeSessionRef.current = targetSession;
      bridgeSelectorKeyRef.current = selectorKeyOf(current.workspaceSelector);
      bridgeHandleNameRef.current = handle.name;
      bridgeHandleRef.current = handle;
      // The bridge's onState writes name this handle: keep the ownership
      // evidence alive for a revoke that outlives the bridge itself (a
      // stopped bridge gates bridgeHandleRef out of the decision).
      // 日本語
      // ブリッジの onState による書き込みはこのハンドルの名前を表示する: ブリッジ自体より長生きする
      // 取り消しのために所有の証拠を残しておく（止まったブリッジでは bridgeHandleRef が判断から除外されるため）。
      namedRecordRef.current = handle;
      // Kept so disconnect can await the run's lock release becoming
      // visible before blaming a probe decline on a peer.
      // 日本語
      // 保持しておくことで、disconnect は、プローブの辞退を別タブのせいにする前に、
      // run のロック解放が見えるようになるのを待てる。
      runSettledRef.current = bridge.start();
    },
    [stopBridge],
  );

  /**
   * Restore a stored grant without a gesture, so a reload reconnects silently
   * when the browser still considers the permission granted.
   *
   * 日本語
   * ユーザー操作なしで保存済みの許可を復元し、ブラウザがまだ権限を granted とみなしていれば、
   * リロード後に黙って再接続できるようにする。
   *
   * 【補足】マウント時と依存値の変化時に下の useEffect から呼ばれる（戻り値として外部にも公開）。
   * 流れ: ブロッカーがあれば名前の表示だけ → 保存済みハンドルを読み込み → 権限確認（要求はしない）→
   * granted でなければ needs-gesture → 切断済みなら名前の表示だけ → 既に同じフォルダで接続中なら何もしない
   * → それ以外は startBridge()。
   */
  const restore = useCallback(async () => {
    if (capability.blocker !== null) {
      // A withheld entry still owes the user a release path: name the stored
      // grant so the panel's Disconnect — the only store.clear() caller —
      // renders, without ever reaching startBridge.
      // 日本語
      // 保留中のエントリでも、ユーザーに解放の手段を提供する義務がある: 保存済みの許可の名前を表示して
      // パネルの Disconnect — 唯一の store.clear() 呼び出し元 — が描画されるようにする。startBridge には決して到達しない。
      const generation = generationRef.current;
      const persisted = store ? await store.load() : undefined;
      if (generationRef.current !== generation || !persisted) return;
      setStatus((prev) => {
        // Only name the record when the panel has no name of its own: a
        // mount whose bound handle already earned one would otherwise have
        // it replaced by whatever a peer wrote into the record slot.
        // 日本語
        // パネルが自分の名前を持っていないときだけレコード名を表示する: バインド済みのハンドルで既に名前を
        // 得ているマウントは、そうしないと別タブがレコードのスロットに書いたものに名前を置き換えられてしまう。
        if (prev.phase !== 'unavailable' || prev.rootName !== undefined) {
          return prev;
        }
        const rootName = releasedRecordRef.current
          ? undefined
          : recordRootName(persisted.name);
        // The stash follows the name: a write that does not name the record
        // must not point the revoke's ownership evidence at it. Idempotent
        // under a double-invoked updater (same prev, same persisted).
        // 日本語
        // 退避先は名前に従う: レコード名を表示しない書き込みは、取り消しの所有証拠をそのレコードに
        // 向けてはいけない。updater が 2 回呼ばれても冪等（同じ prev、同じ persisted）。
        // 【補足】React の StrictMode では setState の updater 関数が 2 回呼ばれることがあるため、副作用が冪等であることを確認している。
        if (rootName !== undefined) namedRecordRef.current = persisted;
        return rootName === undefined
          ? { phase: 'unavailable', blocker: prev.blocker }
          : { ...prev, rootName };
      });
      return;
    }
    if (!store) return;
    const generation = generationRef.current;
    const saveEpoch = saveEpochRef.current;
    // Every await below re-checks both epochs: a disconnect or unmount must
    // win over the parked continuation (disconnect() bumps the generation
    // first), and a connect that committed a save while it was parked has
    // superseded this load — every connect exit that binds or rebuilds saves
    // first, so the save epoch also covers builds. The detach latch is NOT
    // folded in here: it owns the explicit naming branch below, and gating
    // on it would keep that branch from ever writing rootName.
    // 日本語
    // 以下のすべての await の後で両方の世代番号を再確認する: disconnect やアンマウントは待機中の
    // 継続処理に勝たなければならず（disconnect() が先に generation を増やす）、待機中に save を確定させた
    // connect はこの load を古くしている — バインドや再構築を行う connect の出口はすべて先に保存するので、
    // save の世代番号はビルドもカバーする。切断ラッチはここには含めない: それは下の明示的な名前表示の
    // 分岐を受け持っており、ここで判定に使うとその分岐が rootName を書けなくなってしまう。
    const staleRestore = () =>
      generationRef.current !== generation ||
      saveEpochRef.current !== saveEpoch;
    const stored = await store.load();
    if (!stored || staleRestore()) return;
    const permission = await ensureReadwritePermission(stored);
    if (staleRestore()) return;
    if (permission.state !== 'granted') {
      // Deliberately NOT stored in `handleRef`: the session-rebind effect
      // starts a bridge from whatever it holds, and an ungranted handle would
      // register tools whose every call the browser then rejects, while the
      // UI reports a connected bridge. `connect()` re-reads the store instead.
      // Needs a real click; an effect cannot supply the activation.
      // A live, correctly-routed bridge keeps the panel truthful: the rebind
      // exemption writes no status of its own, so overwriting `connected`
      // with `needs-gesture` here would hide the only Disconnect button
      // while the tools stay registered.
      // 日本語
      // 意図的に `handleRef` には格納しない: セッション rebind の effect は handleRef にあるものから
      // ブリッジを開始するので、許可されていないハンドルを入れると、UI は接続済みと報告するのに、
      // すべての呼び出しをブラウザが拒否するツールを登録してしまう。`connect()` は代わりにストアを読み直す。
      // 本物のクリックが必要（effect ではアクティベーションを供給できない）。
      // 生きていて正しい宛先のブリッジがあれば、パネルは正しいままにする: rebind の除外判定は
      // 自分では状態を書かないので、ここで `connected` を `needs-gesture` で上書きすると、
      // ツールが登録されたまま唯一の Disconnect ボタンが隠れてしまう。
      if (boundLiveMatch()) return;
      // The live blocker read matches the sibling exits: a withhold that
      // landed while this continuation was parked must not be clobbered,
      // and the phase must follow the blocker or the panel renders the
      // withheld affordance without its explanation.
      // 日本語
      // 最新のブロッカーを読むのは兄弟の出口と同じ: この継続処理の待機中に届いた保留判定を
      // 上書きしてはならず、フェーズもブロッカーに従わなければ、パネルは説明抜きで保留時の操作を描画してしまう。
      const blocker = capabilityRef.current.blocker;
      const rootName = releasedRecordRef.current
        ? undefined
        : recordRootName(stored.name);
      if (rootName !== undefined) namedRecordRef.current = stored;
      setStatus(
        blocker !== null
          ? {
              phase: 'unavailable',
              blocker,
              ...(rootName === undefined ? {} : { rootName }),
            }
          : {
              phase: 'needs-gesture',
              blocker: null,
              ...(rootName === undefined ? {} : { rootName }),
            },
      );
      return;
    }
    if (detachedRef.current) {
      // disconnect() latched this mount off and the record survived a
      // declined revoke: keep naming the grant so the panel's Disconnect —
      // the only store.clear() caller — stays reachable, but never
      // re-attach a bridge behind the user's click. The live blocker read
      // matches startBridge: a withhold landing mid-restore must not be
      // clobbered by this parked continuation.
      // 日本語
      // disconnect() がこのマウントを切断状態にラッチし、レコードは辞退された取り消しを生き延びた:
      // パネルの Disconnect — 唯一の store.clear() 呼び出し元 — が到達可能であり続けるよう許可の名前は
      // 表示し続けるが、ユーザーのクリックの裏でブリッジを再接続することは決してしない。
      // 最新のブロッカーを読むのは startBridge と同じ: restore の途中で届いた保留判定を、
      // この待機中の継続処理が上書きしてはいけない。
      const blocker = capabilityRef.current.blocker;
      const rootName = releasedRecordRef.current
        ? undefined
        : recordRootName(stored.name);
      if (rootName !== undefined) namedRecordRef.current = stored;
      setStatus(
        blocker !== null
          ? {
              phase: 'unavailable',
              blocker,
              ...(rootName === undefined ? {} : { rootName }),
            }
          : { ...IDLE, ...(rootName === undefined ? {} : { rootName }) },
      );
      return;
    }
    // Identity, not basename: a same-named handle from another directory is
    // a foreign record even while this mount's bridge is live, and binding
    // it would let a later revoke delete a peer's grant.
    // 日本語
    // 名前ではなく同一性で判定する: 別ディレクトリにある同名のハンドルは、このマウントのブリッジが
    // 生きている間でも外部のレコードであり、それをバインドすると後の取り消しが別タブの許可を削除しうる。
    const sameEntry = await sameBoundEntry(stored);
    // A disconnect or unmount that landed inside the identity await must
    // win on BOTH exits: re-binding would resurrect the grant behind it,
    // and falling through would rebuild the bridge over a record a peer
    // wrote while this continuation was parked.
    // 日本語
    // 同一性確認の await の間に届いた disconnect やアンマウントは、「両方の」出口で勝たなければならない:
    // 再バインドするとその裏で許可を復活させてしまい、素通りすると、この継続処理の待機中に別タブが
    // 書いたレコードでブリッジを作り直してしまう。
    if (staleRestore() || detachedRef.current) return;
    if (sameEntry) {
      // The record holds the very entry the live bridge serves; the rebind
      // effect re-running alongside this restore owns the latch reset.
      // 日本語
      // レコードは生きているブリッジが提供しているまさにそのエントリを保持している。
      // この restore と並行して再実行される rebind の effect がラッチのリセットを受け持つ。
      handleRef.current = stored;
      return;
    }
    // 【補足】別のフォルダのレコードだが、生きたブリッジは別のハンドルで動いている → 別タブが書いたレコードとみなしラッチを立てる。
    if (boundLiveMatch()) {
      foreignRecordRef.current = true;
      return;
    }
    startBridge(stored);
  }, [
    boundLiveMatch,
    capability.blocker,
    recordRootName,
    sameBoundEntry,
    startBridge,
    store,
  ]);

  // 【補足】restore が作り直されるたび（依存値の変化時）とマウント時に、保存済みの許可を復元する。
  useEffect(() => {
    void restore();
  }, [restore]);

  // A session-scoped server belongs to exactly one session, so switching
  // sessions means registering against the new one. The workspace selector is
  // part of that identity: capabilities arrive asynchronously, and a selector
  // that resolves after the bridge started must rebind it onto the mount that
  // owns the session.
  // 日本語
  // セッションスコープのサーバーはちょうど 1 つのセッションに属するので、セッションを切り替えたら
  // 新しいセッションに対して登録し直す必要がある。ワークスペースセレクタもその識別情報の一部:
  // capabilities は非同期に届くので、ブリッジ開始後に解決したセレクタは、そのセッションを所有する
  // マウントへブリッジを再バインドしなければならない。
  const selectorKey = options.workspaceSelector
    ? `${options.workspaceSelector.kind}:${options.workspaceSelector.value}`
    : '';
  useEffect(() => {
    // A blocker that activates late (capabilities resolving an ineligible
    // workspace after the bridge started) must stop the running bridge and
    // withhold, instead of letting a rebind dial the primary mount for a
    // workspace the deployment declared ineligible. stopBridge() runs before
    // setStatus because stop() emits 'stopped' (mapped to idle).
    // 日本語
    // 遅れて有効になったブロッカー（ブリッジ開始後に capabilities が対象外のワークスペースと解決した）は、
    // デプロイが対象外と宣言したワークスペースのために rebind がプライマリのマウントへ接続するのを許さず、
    // 動いているブリッジを止めて保留しなければならない。stop() は 'stopped'（idle に変換される）を
    // 出すので、stopBridge() は setStatus より前に実行する。
    // 【補足】この useEffect は「rebind effect」と呼ばれ、セッション・可用性・セレクタ・ブロッカーが変わるたびに
    // 実行される。保持中のハンドルを検証してから startBridge() でブリッジを（必要なら）作り直す。
    if (capability.blocker !== null) {
      // A transient verdict (the snapshot or the registry entry has not
      // landed yet) must not tear down a bridge still bound to this
      // session: before the connect the same blip produced no blocker at
      // all and left the bridge running. Hard verdicts — ineligible,
      // unsupported — still stop it, as does a real session switch.
      // 日本語
      // 一時的な判定（スナップショットやレジストリのエントリがまだ届いていない）で、まだこのセッションに
      // バインドされているブリッジを後片付けしてはいけない: 接続前は同じ揺らぎでブロッカーは一切出ず、
      // ブリッジは動き続けていた。確定的な判定 — 対象外、非対応 — は止める。本当のセッション切り替えも同様。
      if (
        capability.blocker === 'workspace-resolving' &&
        bridgeRef.current !== undefined &&
        bridgeSessionRef.current === sessionId
      ) {
        return;
      }
      stopBridge();
      // Preserve a name restore() supplied: dropping it here would hide the
      // panel's Disconnect — the only revoke path — over a stored grant.
      // 日本語
      // restore() が提供した名前は保持する: ここで落とすと、保存済みの許可に対するパネルの
      // Disconnect — 唯一の取り消し経路 — が隠れてしまう。
      setStatus((prev) => {
        const rootName = recordRootName(prev.rootName);
        return {
          phase: 'unavailable',
          blocker: capability.blocker,
          ...(rootName === undefined ? {} : { rootName }),
        };
      });
      return;
    }
    const handle = handleRef.current;
    if (handle === undefined) {
      // Clear the one latch this hook can leave behind: an unavailable
      // status written while a blocker was live must return to idle once the
      // blocker clears, or the panel renders no Connect affordance for the
      // life of the mount. needs-gesture must survive (its handle is not in
      // handleRef either, but its phase is not unavailable).
      // 日本語
      // このフックが残しうる唯一のラッチを解除する: ブロッカーが有効な間に書かれた unavailable 状態は、
      // ブロッカーが解消したら idle に戻さなければならない。そうしないと、そのマウントが続く限りパネルに
      // Connect の操作が表示されない。needs-gesture は残さなければならない（そのハンドルも handleRef には
      // 無いが、フェーズは unavailable ではない）。
      pendingForceRebuildRef.current = undefined;
      setStatus((prev) => (prev.phase === 'unavailable' ? IDLE : prev));
      return;
    }
    // Rebind preconditions, in order: the store must still hold the grant (a
    // peer tab's disconnect clears it with no signal reaching this tab, and
    // the browser permission outlives the store), and the permission must
    // still be granted (a revocation after the original connect would
    // otherwise re-register tools whose every call the browser rejects).
    // An effect cannot supply activation, so never request.
    // 日本語
    // 再バインドの前提条件（この順序で）: ストアがまだ許可を保持していること（別タブの disconnect は
    // このタブに何の通知もなくストアを消し、ブラウザの権限はストアより長生きする）、そして権限が
    // まだ granted であること（最初の connect 後に取り消されていると、すべての呼び出しをブラウザが
    // 拒否するツールを再登録してしまう）。effect はアクティベーションを供給できないので、権限の要求は決してしない。
    let cancelled = false;
    const generation = generationRef.current;
    const epoch = handleEpochRef.current;
    // A connect that commits a save while this continuation is parked has
    // superseded its record load even when it builds no bridge: the
    // same-entry early return bumps only the save epoch.
    // 日本語
    // この継続処理の待機中に save を確定させた connect は、ブリッジを作らない場合でもこちらの
    // レコード読み込みを古くしている: 同一エントリによる早期 return は save の世代番号しか増やさない。
    const saveEpoch = saveEpochRef.current;
    // 【補足】effect のクリーンアップ（cancelled）・切断/アンマウント・新しいバインド・新しい保存の
    // いずれかが起きていれば true。await の後で毎回確認し、古い継続処理を打ち切る。
    const staleRebind = () =>
      cancelled ||
      generationRef.current !== generation ||
      handleEpochRef.current !== epoch ||
      saveEpochRef.current !== saveEpoch;
    const rebind = async () => {
      let recordIsForeign = false;
      if (store) {
        const persisted = await store.load();
        if (staleRebind()) return;
        if (!persisted) {
          handleRef.current = undefined;
          pendingForceRebuildRef.current = undefined;
          stopBridge();
          setStatus(IDLE);
          return;
        }
        // A record the bound handle is not the same entry as is foreign:
        // latch it so a later revoke cannot blind-clear the peer's grant.
        // The write waits for the re-check below: a disconnect that landed
        // inside the identity await must not leave a latch behind. The
        // assignment is two-way at the decision point: an identity proof
        // that the record IS this mount's own grant must clear a stale
        // latch even on the exits that never reach startBridge (permission
        // lapsed, superseded continuation), or the user's own record can
        // never be released and the panel loses its only clearing button.
        // 日本語
        // バインド済みのハンドルと同じエントリではないレコードは外部のもの: ラッチを立てて、後の取り消しが
        // 別タブの許可を無条件に消せないようにする。書き込みは下の再確認まで待つ: 同一性確認の await の間に
        // 届いた disconnect がラッチを残してはいけないため。代入は判断時点で双方向に行う: レコードが
        // このマウント自身の許可だという同一性の証明は、startBridge に到達しない出口（権限切れ、
        // 置き換えられた継続処理）でも古いラッチを解除しなければならない。そうしないと、ユーザー自身の
        // レコードを決して解放できず、パネルは唯一の解除ボタンを失う。
        recordIsForeign = !(await sameEntryOrFalse(handle, persisted));
        if (staleRebind()) return;
        foreignRecordRef.current = recordIsForeign;
      }
      const permission = await ensureReadwritePermission(handle);
      // A disconnect that landed while these awaits were in flight must win:
      // without this the continuation would resurrect the bridge behind it.
      // A connect that bound a NEW grant must win too: its bridge is the
      // truth, and rebuilding over the captured handle would roll it back.
      // 日本語
      // これらの await の実行中に届いた disconnect は勝たなければならない: これが無いと、継続処理が
      // その裏でブリッジを復活させてしまう。「新しい」許可をバインドした connect も勝たなければならない:
      // そのブリッジが正であり、取り込んだ古いハンドルで作り直すと巻き戻してしまう。
      if (staleRebind()) return;
      if (permission.state !== 'granted') {
        // Stop the previous session's bridge first: stop() emits 'stopped'
        // (mapped to idle), so the needs-gesture status must come after it.
        // 日本語
        // 先に前のセッションのブリッジを止める: stop() は 'stopped'（idle に変換される）を出すので、
        // needs-gesture の状態はその後に設定しなければならない。
        pendingForceRebuildRef.current = undefined;
        stopBridge();
        setStatus({
          phase: 'needs-gesture',
          blocker: null,
          rootName: handle.name,
        });
        return;
      }
      // A Change-directory pick parked during a resolving blip owes a forced
      // rebuild: startBridge's keep-bridge exemption compares basenames and
      // cannot tell the new same-named directory from the old one.
      // 日本語
      // 「解決中」の揺らぎの間に保留された Change directory の選択には強制再構築の義務がある:
      // startBridge のブリッジ維持の除外判定はフォルダ名で比較するので、同名の新しいディレクトリと
      // 古いディレクトリを区別できない。
      const forceRebuild = pendingForceRebuildRef.current !== undefined;
      pendingForceRebuildRef.current = undefined;
      startBridge(handle, forceRebuild ? { force: true } : undefined);
      // A rebind keeps serving the in-memory grant, so this effect owns the
      // latch over it: set when the record is a peer's entry, cleared when
      // the record is provably this mount's own again (the exemption exit
      // in startBridge verifies only basenames and cannot decide that).
      // 日本語
      // rebind はメモリ上の許可を使い続けるので、その上のラッチはこの effect が受け持つ: レコードが別タブの
      // エントリなら設定し、レコードが再びこのマウント自身のものと証明できたら解除する
      // （startBridge の除外判定の出口はフォルダ名しか確認しないので、それを判断できない）。
      foreignRecordRef.current = recordIsForeign;
    };
    void rebind();
    return () => {
      cancelled = true;
    };
  }, [
    sessionId,
    availability,
    selectorKey,
    sameEntryOrFalse,
    startBridge,
    stopBridge,
    store,
    capability.blocker,
    recordRootName,
  ]);

  // 【補足】アンマウント時のクリーンアップ専用 effect。世代を進めて待機中の connect/restore を無効化し、ブリッジを止める。
  useEffect(
    () => () => {
      generationRef.current += 1;
      stopBridge();
    },
    [stopBridge],
  );

  /** Must be called from a real click handler (it may open a native picker). */
  // （上の JSDoc の訳）必ず本物のクリックハンドラから呼ぶこと（ネイティブピッカーを開く可能性がある）。
  // 【補足】ユーザーの Connect / Change directory（forcePicker: true）クリックで呼ばれる。大まかな流れ:
  //   1. ブロッカーがあれば unavailable にして終了（「解決中」の揺らぎで生きたブリッジがある場合は除く）。
  //   2. 保存済みハンドルがあれば権限を確認・要求し、granted なら保存し直して startBridge()。
  //      要求してダメだった（アクティベーションを消費した）なら needs-gesture にして次のクリックを待つ。
  //   3. それ以外はピッカーを開き、選ばれたハンドルを保存して startBridge()。
  //   4. finally で、この connect の結果を待っていた取り消し（pendingRevokeRef）を処理する。
  // 戻り値: 再選択失敗なら { kind: 'repick-failed' }、揺らぎ中で変更を保留したなら { kind: 'change-deferred' }。
  const connect = useCallback(
    async (options?: { forcePicker?: boolean }) => {
      if (capability.blocker !== null) {
        // A transient resolving blip must not withhold a live, correctly-routed
        // bridge (mirrors the rebind effect's exemption): the panel stays
        // connected and a Change-directory click still reaches the picker
        // instead of overwriting the live status with `unavailable`. Hard
        // verdicts — ineligible, unsupported — still withhold.
        // 日本語
        // 一時的な「解決中」の揺らぎで、生きていて正しい宛先のブリッジを保留にしてはいけない
        // （rebind の effect の除外判定と同じ）: パネルは接続中のままで、Change directory のクリックは
        // 生きた状態を `unavailable` で上書きせずにピッカーまで到達する。確定的な判定 — 対象外、非対応 — は保留する。
        const transientLiveBridge =
          capability.blocker === 'workspace-resolving' &&
          bridgeRef.current !== undefined &&
          bridgeSessionRef.current === sessionId;
        if (!transientLiveBridge) {
          // Preserve a name restore() supplied: the revoke path must stay
          // reachable over a stored grant even while the entry is withheld.
          // 日本語
          // restore() が提供した名前は保持する: エントリが保留中でも、保存済みの許可に対する取り消し経路は
          // 到達可能でなければならない。
          setStatus((prev) => {
            const rootName = recordRootName(prev.rootName);
            return {
              phase: 'unavailable',
              blocker: capability.blocker,
              ...(rootName === undefined ? {} : { rootName }),
            };
          });
          return;
        }
      }
      // One picker at a time: a double click would otherwise open two native
      // dialogs and race two bridges for the same grant.
      // 日本語
      // ピッカーは一度に 1 つ: そうしないとダブルクリックでネイティブダイアログが 2 つ開き、
      // 同じ許可に対して 2 つのブリッジが競合する。
      if (connectInFlightRef.current) return;
      connectInFlightRef.current = true;
      const forcePicker = options?.forcePicker === true;
      const generation = generationRef.current;
      connectGenerationRef.current = generation;
      connectSavedRef.current = false;
      connectBoundHandleRef.current = undefined;
      connectWroteStatusRef.current = false;
      const stale = () => generationRef.current !== generation;
      try {
        // A peer tab's disconnect clears the store without signaling this tab:
        // an in-memory handle the store no longer holds must not reconnect.
        // 日本語
        // 別タブの disconnect はこのタブに通知せずストアを消す: ストアがもう保持していないメモリ上の
        // ハンドルで再接続してはいけない。
        if (store && handleRef.current) {
          const persisted = await store.load();
          if (stale()) return;
          if (!persisted) handleRef.current = undefined;
        }
        // A stored handle only needs its permission back, not a new picker run.
        // forcePicker (Change directory) skips reuse so the picker opens even
        // though a grant exists; the fresh pick is saved over the old record.
        // 日本語
        // 保存済みのハンドルなら、新たにピッカーを開く必要はなく権限を取り戻すだけでよい。
        // forcePicker（Change directory）は再利用をスキップし、許可があってもピッカーを開く。
        // 新しい選択は古いレコードの上に保存される。
        const stored = forcePicker
          ? undefined
          : (handleRef.current ?? (await store?.load()));
        if (stale()) return;
        if (stored) {
          const permission = await ensureReadwritePermission(stored, {
            allowRequest: true,
          });
          if (stale()) return;
          if (permission.state === 'granted') {
            connectBoundHandleRef.current = stored;
            connectSavedRef.current = (await store?.save(stored)) ?? true;
            saveEpochRef.current += 1;
            // Both latches clear only on the exits that bind a grant: a stale
            // or otherwise non-binding connect (dismissed picker, failed pick,
            // re-armed gesture) must not disarm either guard.
            // 日本語
            // 両方のラッチ（detachedRef / releasedRecordRef）は許可をバインドする出口でのみ解除する: 古くなった、
            // あるいはバインドしない connect（閉じられたピッカー、失敗した選択、再要求されたジェスチャー）が
            // どちらのガードも解除してはいけない。
            if (stale()) return;
            const sameEntry = await sameBoundEntry(stored);
            // A disconnect that landed inside the identity await must win over
            // the binding side effects below.
            // 日本語
            // 同一性確認の await の間に届いた disconnect は、下のバインドの副作用より優先しなければならない。
            if (stale()) return;
            // Already bound to this very entry: nothing to rebuild. A committed
            // re-save just wrote this mount's handle over the record, so the
            // record is its grant again even though nothing rebuilds; a soft-
            // failed save wrote nothing and the peer's record stays guarded.
            // 日本語
            // 既にまさにこのエントリにバインド済み: 作り直すものは無い。確定した再保存はこのマウントの
            // ハンドルをレコードに書いたばかりなので、何も作り直さなくてもレコードは再びこのマウントの許可になる。
            // ソフトに失敗した保存は何も書いておらず、別タブのレコードは保護されたまま。
            if (sameEntry) {
              if (connectSavedRef.current) foreignRecordRef.current = false;
              handleRef.current = stored;
              return;
            }
            detachedRef.current = false;
            releasedRecordRef.current = false;
            connectWroteStatusRef.current = true;
            startBridge(stored, { force: true });
            return;
          }
          // A request that ran consumed the click's transient activation, so a
          // picker opened now would reject SecurityError gesture-less: ask for
          // one more click instead of falling through. Deliberately does NOT
          // touch handleRef: the rebind effect starts a bridge from whatever it
          // holds, and an ungranted handle would register tools whose every
          // call the browser rejects.
          // 日本語
          // 要求を実行したことでクリックの一時的アクティベーションは消費されたので、今ピッカーを開くと
          // ジェスチャーなしとして SecurityError で拒否される: 素通りせず、もう 1 回のクリックを求める。
          // 意図的に handleRef には「触れない」: rebind の effect は handleRef にあるものからブリッジを開始し、
          // 許可されていないハンドルだと、すべての呼び出しをブラウザが拒否するツールを登録してしまうため。
          if (permission.requested) {
            connectWroteStatusRef.current = true;
            // The live blocker read matches the sibling writers: a withhold
            // that landed while the native prompt was open owns the phase, or
            // the panel renders the withheld affordance without its
            // explanation and offers a click the deployment forbade.
            // 日本語
            // 最新のブロッカーを読むのは兄弟の書き込み箇所と同じ: ネイティブの許可ダイアログが開いている間に
            // 届いた保留判定がフェーズを決める。そうしないと、パネルは説明抜きで保留時の操作を描画し、
            // デプロイが禁止したクリックを提示してしまう。
            const blocker = capabilityRef.current.blocker;
            const rootName = recordRootName(stored.name);
            if (rootName !== undefined) namedRecordRef.current = stored;
            setStatus(
              blocker !== null
                ? {
                    phase: 'unavailable',
                    blocker,
                    ...(rootName === undefined ? {} : { rootName }),
                  }
                : {
                    phase: 'needs-gesture',
                    blocker: null,
                    ...(rootName === undefined ? {} : { rootName }),
                  },
            );
            return;
          }
          // The query answered denied without any request: activation survived,
          // so a fresh pick is still possible within this click.
          // 日本語
          // 問い合わせが要求なしに denied と答えた: アクティベーションは残っているので、
          // このクリックの中で新たに選択することがまだできる。
        }
        const result = await pickDirectoryHandle(win);
        if (stale()) return;
        if (result.kind === 'cancelled') return;
        // A re-pick that fails must not misreport the still-running bridge as
        // failed, nor strand a later retry on the same-entry short-circuit:
        // leave the connected status (and the old grant) untouched. Report the
        // outcome so the Change-directory handler can surface it (R1-5). The
        // picker is only entered when the window capability probe is clean
        // (detected.blocker wins over withheldBlocker), so it can never answer
        // 'unavailable' here — only 'failed' needs the forced-path guard.
        // 日本語
        // 失敗した再選択で、まだ動いているブリッジを failed と誤報してはならず、後の再試行を同一エントリの
        // 早期 return で立ち往生させてもいけない: 接続済みの状態（と古い許可）はそのままにする。
        // 結果は戻り値で報告し、Change directory のハンドラが表示できるようにする（R1-5）。ピッカーに入るのは
        // ウィンドウの機能チェックが問題なしのとき（detected.blocker が withheldBlocker より優先）だけなので、
        // ここで 'unavailable' が返ることはない — 強制経路のガードが必要なのは 'failed' だけ。
        if (forcePicker && result.kind === 'failed') {
          return { kind: 'repick-failed' } as const;
        }
        if (result.kind === 'unavailable') {
          // Name the record-backed grant: the failure write must not hide the
          // panel's Disconnect, the only revoke path, over a persisted handle.
          // 日本語
          // レコードに裏付けられた許可の名前を表示する: 失敗の書き込みで、永続化されたハンドルに対する
          // パネルの Disconnect（唯一の取り消し経路）を隠してはいけない。
          const record = await store?.load();
          const rootName = recordRootName(record?.name);
          if (stale()) return;
          if (record !== undefined && rootName !== undefined) {
            namedRecordRef.current = record;
          }
          connectWroteStatusRef.current = true;
          setStatus({
            phase: 'unavailable',
            blocker: result.blocker,
            ...(rootName === undefined ? {} : { rootName }),
          });
          return;
        }
        if (result.kind === 'failed') {
          const record = await store?.load();
          const rootName = recordRootName(record?.name);
          if (stale()) return;
          if (record !== undefined && rootName !== undefined) {
            namedRecordRef.current = record;
          }
          connectWroteStatusRef.current = true;
          // A withhold that landed while the picker was open owns the phase:
          // the picker error must not replace the deployment's explanation.
          // 日本語
          // ピッカーが開いている間に届いた保留判定がフェーズを決める:
          // ピッカーのエラーでデプロイ側の説明を置き換えてはいけない。
          const blocker = capabilityRef.current.blocker;
          setStatus(
            blocker !== null
              ? {
                  phase: 'unavailable',
                  blocker,
                  ...(rootName === undefined ? {} : { rootName }),
                }
              : {
                  phase: 'failed',
                  blocker: null,
                  message: result.message,
                  ...(rootName === undefined ? {} : { rootName }),
                },
          );
          return;
        }
        // 【補足】ここからピッカーで選ばれた新しいハンドルの処理。まず保存し、成功なら外部ラッチを解除する。
        connectBoundHandleRef.current = result.handle;
        connectSavedRef.current = (await store?.save(result.handle)) ?? true;
        saveEpochRef.current += 1;
        if (connectSavedRef.current) foreignRecordRef.current = false;
        if (stale()) return;
        // A change that failed to persist must not leave the old directory as
        // the stored grant while the panel serves the new one: reject the
        // re-pick wholesale, keep the live bridge, and report the failure so
        // the handler can surface it. connectSavedRef stays false so a parked
        // pendingRevoke still runs in finally; the bind stamp is withdrawn
        // because this connect bound nothing.
        // 日本語
        // 永続化に失敗した変更で、パネルは新しいディレクトリを提供しているのに保存された許可は古い
        // ディレクトリのまま、という状態にしてはいけない: 再選択をまるごと拒否し、生きているブリッジを維持し、
        // ハンドラが表示できるよう失敗を報告する。connectSavedRef は false のままなので、保留中の
        // pendingRevoke は finally で実行される。この connect は何もバインドしていないので、バインドの記録は取り消す。
        if (forcePicker && !connectSavedRef.current) {
          connectBoundHandleRef.current = undefined;
          return { kind: 'repick-failed' } as const;
        }
        detachedRef.current = false;
        releasedRecordRef.current = false;
        connectWroteStatusRef.current = true;
        // Re-picking the already-bound entry must not tear down the live bridge:
        // the picker reopens the last choice, so confirming without navigating
        // lands here. Identity, not basename — a same-named folder elsewhere is
        // a different directory and still rebuilds. A disconnect or unmount
        // that landed inside the identity await must win on BOTH exits:
        // re-binding would resurrect the grant behind it.
        // 日本語
        // 既にバインド済みのエントリを選び直しても、生きているブリッジを後片付けしてはいけない:
        // ピッカーは前回の選択場所を開くので、移動せずに確定するとここに来る。名前ではなく同一性で判定する —
        // 別の場所にある同名フォルダは別のディレクトリなので作り直す。同一性確認の await の間に届いた
        // disconnect やアンマウントは「両方の」出口で勝たなければならない: 再バインドするとその裏で許可を復活させてしまう。
        const same = forcePicker && (await sameBoundEntry(result.handle));
        if (stale()) return;
        if (same) {
          handleRef.current = result.handle;
          pendingForceRebuildRef.current = undefined;
          return;
        }
        // During a transient resolving blip, do not tear down the live,
        // correctly-routed bridge for the forced rebuild; keep the fresh grant
        // and park a forced-rebuild obligation the rebind effect consumes once
        // the verdict settles. Without the obligation the rebind's basename
        // exemption would keep serving the OLD same-named directory. The
        // outcome is reported as deferred — the blip can outlive the click by
        // a long time, and the live bridge still serves the old directory, so
        // a silent success would misreport the change as effective. Hard
        // verdicts still withhold through startBridge below.
        // 日本語
        // 一時的な「解決中」の揺らぎの間は、強制再構築のために生きていて正しい宛先のブリッジを後片付けしない。
        // 新しい許可は保持し、判定が確定したら rebind の effect が消費する強制再構築の義務を保留しておく。
        // この義務が無いと、rebind のフォルダ名による除外判定が古い同名ディレクトリを提供し続けてしまう。
        // 結果は「保留（deferred）」として報告する — 揺らぎはクリックよりずっと長く続きうるし、生きている
        // ブリッジはまだ古いディレクトリを提供しているので、黙って成功とすると変更が反映されたと誤報してしまう。
        // 確定的な判定は下の startBridge 経由で保留される。
        if (
          forcePicker &&
          capabilityRef.current.blocker === 'workspace-resolving' &&
          bridgeRef.current !== undefined &&
          bridgeSessionRef.current === sessionId
        ) {
          handleRef.current = result.handle;
          handleEpochRef.current += 1;
          pendingForceRebuildRef.current = result.handle;
          return { kind: 'change-deferred' } as const;
        }
        pendingForceRebuildRef.current = undefined;
        startBridge(result.handle, { force: true });
      } finally {
        connectInFlightRef.current = false;
        // A revoke deferred by a disconnect waits for this connect's verdict:
        // it saved, so the record is its own grant and the revoke is dropped;
        // it left without saving, so the revoke proceeds here instead of being
        // swallowed by a veto whose connect never wrote anything.
        // 日本語
        // disconnect が先送りした取り消しは、この connect の結果を待っている: 保存したならレコードは
        // この connect 自身の許可なので取り消しは破棄する。保存せずに抜けたなら、何も書かなかった connect の
        // 拒否に飲み込まれるのではなく、ここで取り消しを進める。
        const pending = pendingRevokeRef.current;
        pendingRevokeRef.current = undefined;
        if (pending !== undefined && !connectSavedRef.current) await pending();
      }
    },
    [
      capability.blocker,
      recordRootName,
      sameBoundEntry,
      sessionId,
      startBridge,
      store,
      win,
    ],
  );

  // 【補足】ユーザーの Disconnect クリック。ブリッジを止め、保存済みの許可を（安全に消せる場合だけ）取り消す。
  // 難しさの源: 許可レコードはオリジン単位で全タブ共有なので、別タブのブリッジが同じレコードに依存しているかもしれない。
  // 大まかな流れ:
  //   1. 世代を進め、必要な事実（名前・ハンドル・所有状態）を退避してからブリッジを止め、楽観的に idle にする。
  //   2. revoke(): レコードが本当にこのマウントの許可かを同一性で確認し、そうなら store.clear()。
  //      実行中の connect があれば、その結果が出るまで取り消しを先送りする（pendingRevokeRef）。
  //   3. arbitratedRevoke(): 別タブがロックを持っていない（=ブリッジを動かしていない）ときだけ revoke() を実行する調停。
  //   4. 消せなかった場合は、クリック前のパネル表示（名前付き）に戻し、もう一度 Disconnect できるようにする。
  const disconnect = useCallback(async () => {
    // Invalidates any connect() still waiting on the picker, so a grant made
    // after the user asked to disconnect cannot start a bridge behind them.
    // 日本語
    // まだピッカーで待機中の connect() を無効化し、ユーザーが切断を求めた後に行われた許可で
    // その裏でブリッジが開始されないようにする。
    const generation = (generationRef.current += 1);
    // The revoke epoch: only a NEWER disconnect supersedes this one's
    // pending revoke — an unmount must not, or a view disappearing inside
    // the arbitration backoff would silently cancel the user's revoke.
    // 日本語
    // 取り消しの世代番号: この取り消しの保留を上書きできるのは「新しい」disconnect だけ —
    // アンマウントではいけない。そうしないと、調停のバックオフ中に画面が消えただけで、
    // ユーザーの取り消しが黙ってキャンセルされてしまう。
    const revokeGeneration = (revokeGenerationRef.current += 1);
    // Read the latch before stopBridge() clears it: an owned run held the
    // lock exclusively, so after stop() no peer can hold it and the revoke
    // needs no arbitration (our own release may still be settling).
    // 日本語
    // stopBridge() がラッチを消す前に読む: 所有していた run はロックを排他的に持っていたので、
    // stop() 後に別タブがロックを持っていることはありえず、取り消しに調停は不要
    // （自分自身の解放がまだ完了途中かもしれない）。
    const owned = ownedRunRef.current;
    // Facts the optimistic terminal write below would destroy: the name of
    // a grant still in the store, and the status to restore when no revoke
    // happens (every attempt declined, or the delete failing soft). The
    // parked fact needs the rendered status as well as the bridge: a
    // held-elsewhere bridge has already settled start() terminally, so a
    // second declined click finds bridgeRef empty and would otherwise
    // downgrade a truthful held-elsewhere panel to idle.
    // 日本語
    // 下の楽観的な最終状態の書き込みで失われる事実: ストアにまだある許可の名前と、取り消しが
    // 起きなかった場合（すべての試行が辞退された、または削除がソフトに失敗した）に復元すべき状態。
    // held-elsewhere だったという事実には、ブリッジだけでなく描画中の状態も必要: held-elsewhere の
    // ブリッジは start() を既に終えているので、2 回目の辞退されたクリックでは bridgeRef が空になっており、
    // そうでなければ正しい held-elsewhere のパネルを idle に格下げしてしまう。
    const name = handleRef.current?.name ?? statusRef.current.rootName;
    // The handle object this mount bound, captured before the clear below:
    // revoke() decides whether the record is a peer's grant by entry
    // identity against it, because basenames collide across directories.
    // bridgeHandleRef outlives its bridge (nothing clears it), so it counts
    // only while a bridge exists — after a disconnect released the grant,
    // the stale stamp would condemn the next record the panel names.
    // 日本語
    // このマウントがバインドしたハンドルオブジェクト。下でクリアされる前に取り込む: revoke() は、
    // フォルダ名がディレクトリ間で衝突しうるので、レコードが別タブの許可かどうかをこれとの
    // エントリ同一性で判断する。bridgeHandleRef はブリッジより長生きする（誰もクリアしない）ので、
    // ブリッジが存在する間だけ数える — disconnect が許可を手放した後だと、古い記録がパネルが次に
    // 表示するレコードを不当に外部扱いしてしまう。
    const boundHandle =
      handleRef.current ??
      (bridgeRef.current !== undefined ? bridgeHandleRef.current : undefined);
    // Captured with boundHandle: a deferred revoke re-enters long after the
    // click, and a connect that bound in between must not overwrite the
    // evidence for the grant the user clicked to release.
    // 日本語
    // boundHandle と一緒に取り込む: 先送りされた取り消しはクリックのずっと後に再開しうるので、
    // その間にバインドした connect が、ユーザーが解放しようとクリックした許可の証拠を上書きしてはいけない。
    const namedHandle = namedRecordRef.current;
    const parkedBeforeStop =
      bridgeRef.current?.getState().phase === 'held-elsewhere' ||
      statusRef.current.phase === 'held-elsewhere';
    stopBridge();
    handleRef.current = undefined;
    // Latch the detach: restore() re-attaches from the store, and the record
    // can deliberately survive a declined revoke — without the latch a later
    // blocker flip would resurrect a bridge behind the user's click.
    // 日本語
    // 切断をラッチする: restore() はストアから再接続し、レコードは辞退された取り消しを意図的に
    // 生き延びうる — ラッチが無いと、後でブロッカーが切り替わったときにユーザーのクリックの裏で
    // ブリッジが復活してしまう。
    detachedRef.current = true;
    setStatus(
      capability.blocker !== null
        ? { phase: 'unavailable', blocker: capability.blocker }
        : IDLE,
    );
    deferredRevokeRef.current = false;
    // What the panel showed before the click, for every path that leaves
    // the record — and a peer's dependence on it — exactly where it was:
    // a live blocker first (the withhold must survive the click), then the
    // parked bridge's state, else the named grant over an idle panel. The
    // blocker comes from the live mirror: a withhold that cleared while the
    // arbitration settled must not be re-asserted from this click's stale
    // snapshot. The parked arm keys on a genuinely declined arbitration: a
    // granted one whose delete merely failed soft has no peer to attribute
    // the directory to. A record the revoke refused as a peer's is named by
    // no arm: the Disconnect a name would render could never clear it.
    // 日本語
    // クリック前にパネルが表示していたもの。レコード — とそれへの別タブの依存 — を元のまま残す
    // すべての経路で使う: まず有効なブロッカー（保留はクリック後も残らなければならない）、次に
    // held-elsewhere だったブリッジの状態、それ以外は idle のパネルに許可の名前を表示する。
    // ブロッカーは最新のミラーから読む: 調停の間に解消された保留を、このクリック時点の古いスナップショットから
    // 再び主張してはいけない。held-elsewhere の分岐は、本当に辞退された調停でのみ使う: 許可されたが
    // 削除がソフトに失敗しただけの場合は、ディレクトリの持ち主とすべき別タブが存在しない。取り消しが
    // 別タブのものとして拒否したレコードは、どの分岐でも名前を表示しない: 名前が表示する Disconnect では
    // 決して消せないため。
    const unclearedStatus = (declined: boolean): LocalFilesStatus => {
      const blocker = capabilityRef.current.blocker;
      const named = recordRootName(name);
      return blocker !== null
        ? {
            phase: 'unavailable',
            blocker,
            ...(named === undefined ? {} : { rootName: named }),
          }
        : named === undefined
          ? IDLE
          : parkedBeforeStop && declined
            ? { phase: 'held-elsewhere', blocker: null, rootName: named }
            : { ...IDLE, rootName: named };
    };
    // 【補足】取り消しが成功した場合の表示（ブロッカーがあれば unavailable、無ければ idle）。
    const clearedStatus = (): LocalFilesStatus => {
      const blocker = capabilityRef.current.blocker;
      return blocker !== null ? { phase: 'unavailable', blocker } : IDLE;
    };
    const revoke = async (): Promise<boolean> => {
      // A later disconnect must win over this one's pending revoke.
      // 後の disconnect は、この disconnect の保留中の取り消しより優先する。
      if (revokeGenerationRef.current !== revokeGeneration) return false;
      // A connect stamped at or after this disconnect decides the record's
      // fate, not this revoke: still in flight, the revoke waits for its
      // finally; already finished, whether it saved says if the record is
      // its own grant (keep) or an abandoned attempt (revoke now).
      // 日本語
      // この disconnect と同時かその後に記録された connect がレコードの運命を決め、この取り消しは決めない:
      // まだ実行中なら取り消しはその finally を待つ。既に終わっていれば、保存したかどうかで、レコードが
      // その connect 自身の許可（残す）か、放棄された試み（今取り消す）かが分かる。
      if (connectGenerationRef.current >= generation) {
        if (connectInFlightRef.current) {
          // Defer the WHOLE arbitrated revoke, never the bare clear: the
          // lock this arbitration holds is released when withOwnerLock's
          // callback returns, so the deferred attempt must re-ask the lock
          // manager — and reconcile the panel with what it then achieves,
          // because nothing else derives the status from its outcome.
          // 日本語
          // 単なる clear ではなく、調停付きの取り消し「全体」を先送りする: この調停が持つロックは
          // withOwnerLock のコールバックが戻ると解放されるので、先送りされた試行はロックマネージャに
          // 改めて問い合わせなければならない — そしてその結果に応じてパネルを調整しなければならない。
          // 他にその結果から状態を導くものが無いため。
          pendingRevokeRef.current = async () => {
            // Read before the first await: a connect started while this
            // arbitration settles resets the per-connect flags at its start,
            // and this reconcile describes the connect whose finally handed
            // it here.
            // 日本語
            // 最初の await の前に読む: この調停の間に開始された connect は、開始時に connect ごとのフラグを
            // リセットする。この状態調整が説明するのは、finally でここに引き継いだ connect の方である。
            const handedOffWroteStatus = connectWroteStatusRef.current;
            const { cleared: clearedNow, declined: declinedNow } =
              await arbitratedRevoke();
            // A newer disconnect owns the status; leave its writes alone.
            // 新しい disconnect が状態を受け持つ。その書き込みには手を出さない。
            if (revokeGenerationRef.current !== revokeGeneration) {
              return clearedNow;
            }
            // A connect stamped at or after this disconnect that BOUND a
            // grant owns the status: it saved, or it parked a handle or a
            // live bridge in this mount — a soft-failed save still binds
            // both. An in-flight connect qualifies only when this revoke
            // actually re-deferred to it: a DECLINED re-arbitration never
            // runs revoke(), parks nothing, and must fall through to the
            // reconcile below or the panel loses its only revoke button.
            // 日本語
            // この disconnect と同時かその後に記録され、許可を「バインドした」connect が状態を受け持つ:
            // 保存したか、このマウントにハンドルや生きたブリッジを残した場合 — ソフトに失敗した保存でも
            // その両方はバインドされる。実行中の connect が該当するのは、この取り消しが実際にそれへ再度先送りした
            // 場合だけ: 辞退された再調停は revoke() を実行せず何も保留しないので、下の状態調整へ進まなければ、
            // パネルは唯一の取り消しボタンを失う。
            if (
              connectGenerationRef.current >= generation &&
              (pendingRevokeRef.current !== undefined ||
                connectSavedRef.current ||
                bridgeRef.current !== undefined ||
                handleRef.current !== undefined)
            ) {
              return clearedNow;
            }
            // An unbound connect can still have committed the authoritative
            // status itself (needs-gesture/failed/unavailable); only a
            // connect that wrote nothing gets the pre-click panel back.
            // 日本語
            // バインドしなかった connect でも、自分で正となる状態（needs-gesture/failed/unavailable）を
            // 確定させている可能性がある。何も書かなかった connect の場合だけクリック前のパネルに戻す。
            if (!clearedNow && handedOffWroteStatus) {
              return clearedNow;
            }
            setStatus(
              clearedNow ? clearedStatus() : unclearedStatus(declinedNow),
            );
            return clearedNow;
          };
          deferredRevokeRef.current = true;
          return false;
        }
        if (connectSavedRef.current) return false;
      }
      // The record is one origin-global slot and this delete can run from a
      // view that no longer exists: a grant a peer stored under a different
      // name while this revoke was deferred is not the grant the user
      // revoked, and a blind clear would delete it anyway.
      // 日本語
      // レコードはオリジン共通の 1 スロットであり、この削除はもう存在しない画面から実行されうる:
      // この取り消しが先送りされている間に別タブが別名で保存した許可は、ユーザーが取り消した許可ではなく、
      // 無条件に clear するとそれまで削除してしまう。
      const current = await store?.load();
      // A connect stamped at or after this disconnect that bound THIS
      // record owns it: a soft-failed save wrote nothing, but the bridge
      // serving the record is this mount's own, so a deferred revoke must
      // not delete the record from under that live bridge. A picker connect
      // that bound a DIFFERENT directory vetoes nothing: the record is not
      // its grant. Entry identity, not basename: same-named directories are
      // different grants.
      // 日本語
      // この disconnect と同時かその後に記録された connect が「この」レコードをバインドしたなら、それが所有者:
      // ソフトに失敗した保存は何も書いていないが、そのレコードを提供しているブリッジはこのマウント自身のものなので、
      // 先送りされた取り消しが生きたブリッジの下からレコードを消してはいけない。「別の」ディレクトリを
      // バインドしたピッカー経由の connect は何も拒否しない: そのレコードはその connect の許可ではないため。
      // 名前ではなくエントリの同一性で判定する: 同名のディレクトリは別の許可である。
      if (
        current !== undefined &&
        connectGenerationRef.current >= generation &&
        connectBoundHandleRef.current !== undefined &&
        (await sameEntryOrFalse(connectBoundHandleRef.current, current))
      ) {
        return false;
      }
      // A record this mount's own connect provably wrote is not foreign:
      // the save sites stamp the saved handle object and commit before a
      // later disconnect can read the record, so entry identity against
      // that stamp certifies the record as this mount's grant even though
      // a pre-disconnect connect stamps an older generation. A peer's
      // same-basename overwrite fails the identity check and stays guarded.
      // 日本語
      // このマウント自身の connect が書いたと証明できるレコードは外部のものではない: 保存箇所は
      // 保存したハンドルオブジェクトを記録し、後の disconnect がレコードを読む前に確定させるので、
      // その記録とのエントリ同一性で、disconnect 前の connect が古い世代で記録されていても、
      // レコードをこのマウントの許可と認定できる。別タブによる同名の上書きは同一性チェックで不合格になり、保護されたまま。
      const ownWrite =
        current !== undefined &&
        connectSavedRef.current &&
        !foreignRecordRef.current &&
        connectBoundHandleRef.current !== undefined &&
        (await sameEntryOrFalse(connectBoundHandleRef.current, current));
      // Decide "the record is a peer's grant" by entry identity. A mount
      // holding no bound handle falls back to the handle its last naming
      // write loaded — never to the shown name, which was read out of the
      // record itself and could never detect a peer's same-basename swap.
      // With no ownership evidence at all, refuse rather than clear.
      // 日本語
      // 「レコードは別タブの許可だ」はエントリの同一性で判断する。バインド済みのハンドルを持たない
      // マウントは、直近の名前表示の書き込みで読み込んだハンドルにフォールバックする — 表示名には
      // 決してフォールバックしない。表示名はレコード自体から読んだもので、別タブによる同名のすり替えを
      // 検出できないため。所有の証拠が一切無ければ、消さずに拒否する。
      const identity = boundHandle ?? namedHandle;
      const foreignRecord =
        current !== undefined &&
        (identity !== undefined
          ? !(await sameEntryOrFalse(current, identity))
          : true);
      // A fresh entry-identity proof that the record is this mount's own
      // grant retires a stale latch: without this, a record a peer swapped
      // back while no effect re-ran can never be released, and
      // unclearedStatus() blanks the name that renders the only clearing
      // button. Keyed on the identity evidence and on !foreignRecord, so a
      // rejecting isSameEntry — which sameEntryOrFalse reports as foreign —
      // keeps failing closed.
      // 日本語
      // レコードがこのマウント自身の許可だという新たなエントリ同一性の証明は、古いラッチを解除する:
      // これが無いと、どの effect も再実行されない間に別タブが元に戻したレコードを決して解放できず、
      // unclearedStatus() が唯一の解除ボタンを描画する名前を消してしまう。同一性の証拠と !foreignRecord を
      // 条件にしているので、reject する isSameEntry — sameEntryOrFalse は外部と報告する — は引き続き安全側に倒れる。
      if (current !== undefined && identity !== undefined && !foreignRecord) {
        foreignRecordRef.current = false;
      }
      if (
        current !== undefined &&
        !ownWrite &&
        (foreignRecordRef.current || foreignRecord)
      ) {
        // Not the grant this mount named: remember that the record is
        // foreign, so a later click with no name of its own cannot
        // blind-clear a peer's directory either.
        // 日本語
        // このマウントが指名した許可ではない: レコードが外部のものだと記憶しておき、後で自分の名前を
        // 持たないクリックがあっても、別タブのディレクトリを無条件に消せないようにする。
        foreignRecordRef.current = true;
        return false;
      }
      const cleared = (await store?.clear()) ?? true;
      if (cleared) {
        releasedRecordRef.current = true;
        // The display stash must not outlive the release: left in place it
        // would self-certify a peer's re-grant of the same entry.
        // 日本語
        // 表示用の退避値は解放より長生きしてはいけない: 残しておくと、別タブが同じエントリを
        // 許可し直したものを自分のものと誤認定してしまう。
        namedRecordRef.current = undefined;
      }
      return cleared;
    };
    const locks =
      optionsRef.current.locks === undefined
        ? defaultLocks()
        : optionsRef.current.locks;
    // 【補足】revoke() をタブ間ロックで調停して実行する。戻り値の cleared は消せたか、declined は
    // 別タブがロックを持っていて辞退されたか。3 つの経路がある:
    //   (a) 今まさに自分が run を所有している、またはロックマネージャが無い → そのまま revoke()。
    //   (b) クリック時に所有していた → 自分の解放が見えるまで少し待ち、ロックを取れたら revoke()。
    //   (c) 所有していなかった → withOwnerLock() で数回ロック取得を試み、取れたら revoke()。
    const arbitratedRevoke = async (): Promise<{
      cleared: boolean;
      declined: boolean;
    }> => {
      // Ownership must be a live fact, not only the click-time latch: the
      // deferred caller re-asks after the connect it yielded to may have
      // started THIS mount's bridge, whose lock must short-circuit the
      // arbitration the same way (a no-op for the direct caller, where
      // stopBridge() already cleared the latch).
      // 日本語
      // 所有はクリック時のラッチだけでなく「現在の」事実でなければならない: 先送りされた呼び出し元は、
      // 譲った connect が「この」マウントのブリッジを開始した後に再び問い合わせることがあり、その
      // ロックも同じように調停を省略させなければならない（直接の呼び出し元では、stopBridge() が既に
      // ラッチを消しているので何もしない）。
      if (ownedRunRef.current || locks === null) {
        // No lock manager: no cross-tab arbitration exists, so this context
        // is the only possible owner of the record.
        // 日本語
        // ロックマネージャが無い: タブ間の調停が存在しないので、このコンテキストが
        // レコードの唯一の所有者になりうる。
        return { cleared: await revoke(), declined: false };
      }
      if (owned) {
        // The click-time latch. While this mount's own lock release is still
        // invisible, no peer could have acquired the lock at all, so the
        // unarbitrated revoke stays correct (and lands inside a peer's
        // retry budget). Once the release is visible, a probe decline can
        // only mean a peer holds the lock: the revoke must then arbitrate
        // against it instead of deleting the record out from under it.
        // 日本語
        // クリック時のラッチ。このマウント自身のロック解放がまだ見えない間は、別タブがロックを取得することは
        // 一切できないので、調停なしの取り消しで正しい（しかも別タブの再試行枠の中に収まる）。解放が
        // 見えるようになった後は、プローブの辞退は別タブがロックを持っていることしか意味しない: その場合、
        // 取り消しはレコードをその下から消すのではなく、それと調停しなければならない。
        // 【補足】Promise.race で「run の終了（解放が見える）」と「100ms の予算切れ」のどちらが先かを判定している。
        const settled = runSettledRef.current;
        let visible = true;
        if (settled !== undefined) {
          const budget = new Promise<boolean>((resolve) => {
            setTimeout(() => resolve(false), DEFAULT_LOCK_RETRY_DELAY_MS);
          });
          visible = await Promise.race([settled.then(() => true), budget]);
        }
        if (!visible) {
          return { cleared: await revoke(), declined: false };
        }
        let granted: boolean | undefined;
        await locks.request(
          LOCAL_FILES_LOCK_NAME,
          { ifAvailable: true },
          async (lock) => {
            if (lock === null || lock === undefined) return;
            // Hold the lock across the read-decide-delete: a peer waking
            // from its retry budget inside revoke()'s awaits must decline
            // instead of starting a bridge over the record being released.
            // 日本語
            // 読み込み→判断→削除の間ロックを保持する: revoke() の await の途中で再試行枠から目覚めた
            // 別タブは、解放中のレコードの上でブリッジを開始せずに辞退しなければならない。
            granted = await revoke();
          },
        );
        if (granted !== undefined) {
          return { cleared: granted, declined: false };
        }
        // Fall through: a peer holds the freshly freed lock.
        // 下へ進む: 別タブが、解放されたばかりのロックを持っている。
      }
      // The store is origin-global and a peer tab's live bridge depends on
      // it, so a mount that never owned a run revokes only while no other
      // context holds the owner lock; withOwnerLock bounds that wait and
      // guards the conformant null decline (Web Locks 4.1).
      // 日本語
      // ストアはオリジン共通で、別タブの生きたブリッジがそれに依存しているので、一度も run を
      // 所有しなかったマウントは、他のどのコンテキストも所有ロックを持っていない間だけ取り消す。
      // withOwnerLock がその待ち時間を制限し、仕様準拠の null による辞退（Web Locks 4.1）も扱う。
      const delay =
        optionsRef.current.delay ??
        ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
      let cleared = false;
      const settled = await withOwnerLock({
        locks,
        delay,
        cancelled: () => revokeGenerationRef.current !== revokeGeneration,
        run: async () => {
          cleared = await revoke();
        },
      }).catch(async () => {
        // A rejecting manager is functionally no manager.
        // reject するロックマネージャは、機能的にはロックマネージャが無いのと同じ。
        cleared = await revoke();
        return true;
      });
      return { cleared, declined: !settled };
    };
    const { cleared, declined } = await arbitratedRevoke();
    // The optimistic write above is truthful only when the revoke decided;
    // every other path restores what the panel showed before the click and
    // keeps the revoke affordance reachable. A newer disconnect owns the
    // status, and a connect stamped at or after this disconnect that
    // actually wrote is authoritative — reconciling over either would
    // misreport its outcome as parked or idle.
    // 日本語
    // 上の楽観的な書き込みが正しいのは取り消しが決定した場合だけ。それ以外のすべての経路では、
    // クリック前にパネルが表示していたものを復元し、取り消しの操作を到達可能に保つ。新しい disconnect が
    // 状態を受け持つ場合と、この disconnect と同時かその後に記録され実際に書き込んだ connect が
    // 正である場合は、状態調整をするとその結果を held-elsewhere や idle と誤報してしまうので行わない。
    if (
      cleared ||
      deferredRevokeRef.current ||
      revokeGenerationRef.current !== revokeGeneration
    ) {
      return;
    }
    if (connectGenerationRef.current >= generation) {
      if (connectSavedRef.current) return;
      if (connectInFlightRef.current) {
        // The connect is still out: hand the reconcile to its finally,
        // which runs it only when the connect leaves without saving. The
        // closure then re-checks what the connect committed: a dismissed
        // picker wrote nothing, so the pre-click panel is restored; a
        // needs-gesture/failed/unavailable exit wrote the authoritative
        // status itself and must stand.
        // 日本語
        // connect がまだ終わっていない: 状態調整をその finally に引き継ぐ。finally は connect が保存せずに
        // 抜けたときだけそれを実行する。そのクロージャは connect が確定させたものを再確認する:
        // 閉じられたピッカーは何も書いていないのでクリック前のパネルを復元し、needs-gesture/failed/unavailable
        // の出口は正となる状態を自分で書いているので、それを残す。
        deferredRevokeRef.current = true;
        pendingRevokeRef.current = async () => {
          if (revokeGenerationRef.current !== revokeGeneration) return false;
          if (connectWroteStatusRef.current) return false;
          setStatus(unclearedStatus(declined));
          return false;
        };
        return;
      }
      // A connect that already settled committed its status itself; the
      // pre-click panel is restored only over a connect that wrote nothing.
      // 日本語
      // 既に決着した connect は自分で状態を確定させている。クリック前のパネルを復元するのは、
      // 何も書かなかった connect の場合だけ。
      if (connectWroteStatusRef.current) return;
    }
    setStatus(unclearedStatus(declined));
  }, [capability.blocker, recordRootName, sameEntryOrFalse, stopBridge, store]);

  // 【補足】UI に公開する API。status=表示状態、capability=環境判定の詳細、connect/disconnect=ボタン操作、
  // restore=保存済み許可の復元（主に内部とテスト用）。
  return { status, capability, connect, disconnect, restore };
}
