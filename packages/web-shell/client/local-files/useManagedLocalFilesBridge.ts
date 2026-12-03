/**
 * React wiring for the Managed-mode client filesystem bridge.
 *
 * The Managed control plane has no WebSocket and no ACP child to re-warm, so
 * this hook is deliberately simpler than the daemon's `useLocalFilesBridge`:
 * it reuses the same directory grant acquisition ({@link pickDirectoryHandle},
 * {@link createDirectoryHandleStore}) and the same {@link LocalFilesMcpServer},
 * but drives {@link ManagedClientFilesBridge} (HTTP register + SSE downlink +
 * POST responses) instead of the daemon WebSocket state machine.
 *
 * The grant is gesture-bound: a stored handle is restored silently when the
 * browser still allows it, otherwise `connect()` must run inside a real click.
 *
 * 日本語
 * Managed モードのクライアントファイルシステムブリッジを React に組み込むためのフック。
 *
 * Managed のコントロールプレーンには WebSocket も、再ウォームアップすべき ACP 子プロセスも無いので、
 * このフックはデーモン用の `useLocalFilesBridge` より意図的に単純にしてある:
 * ディレクトリ許可の取得（{@link pickDirectoryHandle}、{@link createDirectoryHandleStore}）と
 * {@link LocalFilesMcpServer} は同じものを再利用し、デーモンの WebSocket 状態機械の代わりに
 * {@link ManagedClientFilesBridge}（HTTP 登録 + SSE 下り通信 + POST 応答）を動かす。
 *
 * 許可はユーザー操作に縛られる: 保存済みハンドルはブラウザがまだ許可していれば黙って復元され、
 * そうでなければ `connect()` は本物のクリックの中で実行しなければならない。
 *
 * 【補足】このファイルの役割:
 * components/ManagedLocalFilesControl.tsx（Managed セッション画面のフォルダ接続 UI）から呼ばれ、
 * { status, connect, disconnect } を返す。status の型はデーモン版（useLocalFilesBridge.ts の
 * LocalFilesStatus）と共通なので、表示側の LocalFilesPanel をそのまま使える。
 * React の useRef は「再レンダーをまたいで値を保持するが、変更しても再レンダーしない箱」で、
 * 非同期処理中の最新状態（ハンドル・ブリッジ・世代番号）の保持に使っている。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { detectLocalFilesCapability } from './capabilities.js';
import {
  createDirectoryHandleStore,
  type DirectoryHandleStore,
} from './directory-handle-store.js';
import { LocalDirectory } from './local-directory.js';
import {
  ManagedClientFilesBridge,
  type ManagedClientFilesState,
  type ManagedFetch,
} from './managed-client-files-bridge.js';
import { LocalFilesMcpServer } from './mcp-server.js';
import {
  ensureReadwritePermission,
  pickDirectoryHandle,
} from './pick-directory.js';
import type {
  LocalFilesPhase,
  LocalFilesStatus,
} from './useLocalFilesBridge.js';

// 【補足】フックの引数。sessionId が undefined の間（セッション未選択）は接続できない。
// fetch は認証ヘッダー付きの Managed 用 fetch（プロバイダーから渡される）。
export interface UseManagedLocalFilesBridgeOptions {
  sessionId: string | undefined;
  /** The Managed WebShell API base, e.g. `/api/agent/web-shell/v1`. */
  /** （訳）Managed WebShell API のベース URL。例: `/api/agent/web-shell/v1`。 */
  baseUrl: string;
  fetch: ManagedFetch;
  /** Injected for tests; defaults to the live window. */
  /** （訳）テスト用に注入する。省略時は実際の window を使う。 */
  win?: Window;
  idb?: IDBFactory;
}

const IDLE: LocalFilesStatus = { phase: 'idle', blocker: null };

// 【補足】ManagedClientFilesBridge の状態を、UI 共通の LocalFilesPhase に変換する。
// Managed 版には再接続などの中間状態が無いので対応は単純。
function phaseOf(
  state: ManagedClientFilesState,
  hasSession: boolean,
): LocalFilesPhase {
  switch (state.phase) {
    case 'idle':
      return hasSession ? 'idle' : 'needs-session';
    case 'connecting':
      return 'connecting';
    case 'connected':
      return 'connected';
    case 'stopped':
      return 'idle';
    case 'failed':
      return 'failed';
  }
}

// 【補足】フック本体。connect() は「再選択（Change directory）が失敗した」ことだけを戻り値で返し、
// 呼び出し側（UI）はそれでトースト通知を出す。それ以外の結果は status で伝わる。
export function useManagedLocalFilesBridge(
  options: UseManagedLocalFilesBridgeOptions,
): {
  status: LocalFilesStatus;
  connect: (options?: {
    forcePicker?: boolean;
  }) => Promise<{ kind: 'repick-failed' } | undefined>;
  disconnect: () => Promise<void>;
} {
  const { sessionId, baseUrl, fetch } = options;
  const win =
    options.win ?? (typeof window !== 'undefined' ? window : undefined);
  const [status, setStatus] = useState<LocalFilesStatus>(IDLE);
  const handleRef = useRef<FileSystemDirectoryHandle | undefined>(undefined);
  const bridgeRef = useRef<ManagedClientFilesBridge | undefined>(undefined);
  // The live bridge's status unsubscribe: a superseded bridge's late `stopped`
  // (emitted after its awaited unregister) must not overwrite the new bridge's
  // status, so the listener is detached before the bridge is replaced/torn down.
  // 日本語
  // 現在のブリッジの状態購読を解除する関数: 置き換えられたブリッジが（await した登録解除の後で）
  // 遅れて出す `stopped` が新しいブリッジの状態を上書きしてはいけないので、ブリッジを
  // 置き換える／後片付けする前に購読を外す。
  const unsubscribeRef = useRef<(() => void) | undefined>(undefined);
  const storeRef = useRef<DirectoryHandleStore | undefined>(undefined);
  // Bumped on teardown/session change/disconnect so a connect() parked on the
  // native picker does not save a grant and register a bridge after the view
  // unmounted or the session changed (mirrors the daemon hook's generationRef).
  // 日本語
  // 後片付け・セッション変更・切断のたびに増やす世代番号。ネイティブピッカーで待機中の connect() が、
  // 画面のアンマウントやセッション変更の後に許可を保存してブリッジを登録してしまわないようにする
  // （デーモン用フックの generationRef と同じ仕組み）。
  // 【補足】connect() は開始時の世代を覚えておき、await のたびに stale()（世代が変わったか）を確認して中断する。
  const generationRef = useRef(0);
  // Re-entrancy guard: two rapid Connect clicks must not run two connect()
  // bodies concurrently (both would pick/register and race the bridge ref).
  // 日本語
  // 再入防止: 素早く 2 回 Connect をクリックしても、connect() の本体を 2 つ同時に走らせてはいけない
  // （両方がピッカー起動や登録を行い、bridgeRef を奪い合う）。
  const connectingRef = useRef(false);

  // 【補足】ブラウザ環境のブロッカーを判定（win が変わらない限り再計算しない）。
  const blocker = useMemo(
    () =>
      win ? detectLocalFilesCapability(win).blocker : 'unsupported-browser',
    [win],
  );

  // Restore a stored grant silently when the browser still permits it.
  // ブラウザがまだ許可していれば、保存済みの許可を黙って復元する。
  // 【補足】ここではハンドルを handleRef に入れるだけで、自動接続はしない（接続はユーザーの Connect 操作で行う）。
  // cancelled フラグは、非同期処理の途中で effect が破棄された（依存値の変化やアンマウント）場合に結果を捨てるためのもの。
  useEffect(() => {
    if (!win || blocker !== null) {
      setStatus({
        phase: 'unavailable',
        blocker: blocker ?? 'unsupported-browser',
      });
      return;
    }
    const idb = options.idb ?? win.indexedDB;
    const store = createDirectoryHandleStore(idb, baseUrl, win.location.origin);
    storeRef.current = store;
    let cancelled = false;
    void store.load().then(async (handle) => {
      if (cancelled || !handle) return;
      const permission = await ensureReadwritePermission(handle);
      if (cancelled) return;
      if (permission.state === 'granted') {
        handleRef.current = handle;
        setStatus((current) =>
          current.phase === 'unavailable' ? IDLE : current,
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [win, blocker, baseUrl, options.idb]);

  // Tear the bridge down when the session changes or the hook unmounts.
  // セッションが変わったとき、またはフックがアンマウントされたときにブリッジを後片付けする。
  // 【補足】useEffect が返す関数はクリーンアップ関数で、依存配列 [sessionId] が変わる直前と
  // アンマウント時に呼ばれる。
  useEffect(() => {
    return () => {
      generationRef.current += 1;
      unsubscribeRef.current?.();
      unsubscribeRef.current = undefined;
      void bridgeRef.current?.disconnect();
      bridgeRef.current = undefined;
      // The listener is detached, so the old bridge's late `stopped` can no
      // longer reset the panel; settle it here so a Session switch does not
      // keep the previous Session's connected state (which would hide Connect).
      // 日本語
      // 購読は解除済みなので、古いブリッジの遅れた `stopped` はもうパネルをリセットできない。
      // ここで状態を確定させ、セッションを切り替えても前のセッションの接続済み状態が残らないようにする
      // （残ると Connect ボタンが隠れてしまう）。
      setStatus((current) =>
        current.phase === 'unavailable' ? current : IDLE,
      );
    };
  }, [sessionId]);

  // 【補足】ユーザーの「切断」操作。ブリッジを止めて登録解除し、保存済みの許可も（自分のものなら）消す。
  const disconnect = useCallback(async () => {
    generationRef.current += 1;
    unsubscribeRef.current?.();
    unsubscribeRef.current = undefined;
    await bridgeRef.current?.disconnect();
    bridgeRef.current = undefined;
    // Release this mount's handle so a wrong directory can be undone:
    // Disconnect then Connect must reach the picker again instead of silently
    // reusing it.
    // 日本語
    // このマウントが持つハンドルを手放し、間違ったディレクトリを取り消せるようにする:
    // 切断してから接続したら、黙って再利用するのではなく、再びピッカーに到達しなければならない。
    const bound = handleRef.current;
    handleRef.current = undefined;
    // The grant slot is origin-scoped — one record shared by every tab — so
    // only clear it while it still holds THIS mount's directory. A peer tab
    // may have re-granted a different directory into the slot, and a blind
    // clear would delete that peer's grant. Entry identity fails closed: with
    // no bound handle, or an isSameEntry that rejects, leave the stored record
    // alone rather than risk deleting a grant this tab does not own.
    // 日本語
    // 許可の保存場所はオリジン単位 — 全タブで 1 レコードを共有する — なので、まだ「このマウントの」
    // ディレクトリを保持している場合に限って消す。別タブが別のディレクトリを許可し直している
    // かもしれず、確認せずに消すとそのタブの許可を削除してしまう。エントリの同一性確認は
    // 安全側に倒す（fail closed）: 手元にハンドルが無い場合や isSameEntry が reject した場合は、
    // このタブが所有していない許可を消す危険を冒さず、保存レコードには触れない。
    const stored = await storeRef.current?.load();
    if (stored && bound) {
      let same = false;
      try {
        same = await bound.isSameEntry(stored);
      } catch {
        same = false;
      }
      if (same) await storeRef.current?.clear();
    }
    setStatus((current) => (current.phase === 'unavailable' ? current : IDLE));
  }, []);

  // A closed tab stops answering the downlink; unregister the binding on
  // pagehide so the harness stops advertising tools no browser will answer.
  // The stored grant is kept for a silent restore on return; the control
  // plane also drops the binding when the SSE connection errors.
  // 日本語
  // 閉じられたタブは下り通信に応答しなくなる。pagehide でバインディングの登録を解除し、
  // どのブラウザも応答しないツールを Harness が公開し続けないようにする。
  // 保存済みの許可は、戻ってきたときに黙って復元できるよう残しておく。コントロールプレーンも
  // SSE 接続がエラーになったときにバインディングを破棄する。
  // 【補足】pagehide はタブを閉じる・別ページへ移動するときに発火するブラウザイベント。
  useEffect(() => {
    if (!win || typeof win.addEventListener !== 'function') return;
    const onPageHide = () => {
      // Bump the generation like disconnect() and the session cleanup do, so a
      // connect() still parked in the picker fails its stale() checkpoints and
      // cannot register a binding the closed tab is trying to release.
      // 日本語
      // disconnect() やセッションのクリーンアップと同様に世代を進め、まだピッカーで待機中の
      // connect() が stale() のチェックで失敗し、閉じようとしているタブのバインディングを登録できないようにする。
      generationRef.current += 1;
      const bridge = bridgeRef.current;
      // Clear the ref so a later Connect cannot call disconnect() a second
      // time on the already-disconnected bridge (an identity-less teardown).
      // 日本語
      // ref をクリアし、後の Connect が切断済みのブリッジに対して disconnect() を 2 回目に呼ぶ
      // （識別子なしの後片付けになる）ことがないようにする。
      unsubscribeRef.current?.();
      unsubscribeRef.current = undefined;
      bridgeRef.current = undefined;
      void bridge?.disconnect();
      // The listener is detached, so the bridge's late `stopped` no longer
      // drives the panel; settle the status here like disconnect() does.
      // 日本語
      // 購読は解除済みなので、ブリッジの遅れた `stopped` はもうパネルを動かさない。disconnect() と同様に
      // ここで状態を確定させる。
      setStatus((current) =>
        current.phase === 'unavailable' ? current : IDLE,
      );
    };
    win.addEventListener('pagehide', onPageHide);
    return () => win.removeEventListener('pagehide', onPageHide);
  }, [win]);

  // 【補足】ユーザーの Connect（または Change directory）クリックで呼ばれる接続処理。手順:
  //   1. 既存ハンドルがあれば、保存レコードとブラウザ権限がまだ有効かを確認して再利用する。
  //   2. 使えなければピッカーを開いて新しいハンドルを得て、IndexedDB に保存する。
  //   3. 同じフォルダを選び直しただけなら何もしない（再登録しない）。
  //   4. LocalDirectory → LocalFilesMcpServer → ManagedClientFilesBridge を組み立て、古いブリッジと入れ替えて接続する。
  // 各 await の後で stale() を確認し、途中でセッション変更等があれば中断する。
  const connect = useCallback(
    async (options?: { forcePicker?: boolean }) => {
      if (!win || blocker !== null || !sessionId) return;
      if (connectingRef.current) return;
      connectingRef.current = true;
      try {
        const forcePicker = options?.forcePicker === true;
        const generation = generationRef.current;
        const stale = () => generationRef.current !== generation;
        // forcePicker (Change directory) skips grant reuse so the picker opens
        // even though a grant exists; the fresh pick is saved over the record.
        // 日本語
        // forcePicker（ディレクトリ変更）は許可の再利用をスキップし、許可があってもピッカーを開く。
        // 新しく選んだものが保存レコードを上書きする。
        let handle = forcePicker ? undefined : handleRef.current;
        if (handle) {
          // Reuse preconditions, mirroring the daemon hook: the store must still
          // hold the grant (a peer tab may have disconnected it) and the browser
          // permission must still be granted (it can be revoked while the tab
          // stays open). Trusting handleRef outright would register a directory
          // the user just disconnected or no longer allows.
          // 日本語
          // 再利用の前提条件（デーモン用フックと同じ）: 保存場所がまだ許可を保持していること
          // （別タブが切断したかもしれない）、そしてブラウザの権限がまだ granted であること
          // （タブを開いたまま取り消されることがある）。handleRef を無条件に信頼すると、ユーザーが
          // たった今切断した、あるいはもう許可していないディレクトリを登録してしまう。
          const stored = await storeRef.current?.load();
          if (stale()) return;
          if (!stored) {
            handleRef.current = undefined;
            handle = undefined;
          } else {
            const permission = await ensureReadwritePermission(handle);
            if (stale()) return;
            if (permission.state !== 'granted') {
              // Do not register on a handle the browser no longer allows. Drop the
              // retained handle and fall through to the picker in this same
              // gesture, so the Connect click is not a silent no-op that only
              // reaches the picker on a second click.
              // 日本語
              // ブラウザがもう許可していないハンドルでは登録しない。保持していたハンドルを捨てて、
              // 同じユーザー操作のままピッカーへ進む。そうすれば Connect のクリックが、2 回目のクリックで
              // ようやくピッカーに到達するような「何も起きない」操作にならない。
              handleRef.current = undefined;
              handle = undefined;
            }
          }
        }
        if (!handle) {
          const picked = await pickDirectoryHandle(win);
          if (stale()) return;
          if (picked.kind === 'cancelled') return;
          // A failed re-pick must not misreport the still-running bridge; leave
          // the connected status and the old grant untouched. Report the outcome
          // so the Change-directory handler can surface it (R1-5). The picker
          // is only entered when the window capability probe is clean, so it
          // can never answer 'unavailable' here.
          // 日本語
          // 再選択の失敗で、まだ動いているブリッジの状態を誤って報告してはいけない。接続済みの状態と
          // 古い許可はそのままにする。結果は戻り値で報告し、Change directory のハンドラが表示できるようにする（R1-5）。
          // ピッカーに入るのはウィンドウの機能チェックが問題なしのときだけなので、ここで 'unavailable' が返ることはない。
          if (forcePicker && picked.kind === 'failed') {
            return { kind: 'repick-failed' } as const;
          }
          if (picked.kind === 'unavailable') {
            setStatus({ phase: 'unavailable', blocker: picked.blocker });
            return;
          }
          if (picked.kind === 'failed') {
            setStatus({
              phase: 'failed',
              blocker: null,
              message: picked.message,
            });
            return;
          }
          const previousHandle = handleRef.current;
          handle = picked.handle;
          handleRef.current = handle;
          // Save before the same-entry short-circuit, in the daemon hook's
          // order: re-confirming the bound folder must re-persist a grant the
          // record has lost (a peer tab's Disconnect clears the origin-scoped
          // slot), not discard the freshly granted handle.
          // 日本語
          // 同一エントリによる早期 return の前に保存する（デーモン用フックと同じ順序）: 接続中のフォルダを
          // 選び直して確認する操作は、保存レコードから失われた許可（別タブの Disconnect がオリジン単位の
          // 保存場所を消す）を保存し直すべきで、新しく許可されたハンドルを捨てるべきではない。
          const saved = (await storeRef.current?.save(handle)) ?? false;
          if (stale()) return;
          // A change that failed to persist must not leave the old directory
          // as the stored grant while the panel serves the new one: reject the
          // re-pick wholesale and keep the live bridge, exactly as the daemon
          // hook does. The record still holds the directory the bridge serves,
          // so a reload stays consistent and the handler's toast fires.
          // 日本語
          // 保存に失敗した変更で、パネルは新しいディレクトリを提供しているのに、保存された許可が古い
          // ディレクトリのまま、という状態にしてはいけない: デーモン用フックと全く同じく、再選択を
          // まるごと拒否して動いているブリッジを維持する。保存レコードはブリッジが提供している
          // ディレクトリを保持したままなので、リロードしても整合し、ハンドラのトーストも表示される。
          if (forcePicker && !saved) {
            handleRef.current = previousHandle;
            return { kind: 'repick-failed' } as const;
          }
          // Re-confirming the already-bound entry is not a change: the picker
          // reopens the last choice (fixed PICKER_ID), so pressing Select
          // without navigating must not tear down and re-register the live
          // bridge. Identity, not basename — a same-named folder elsewhere is
          // a real change; a throwing isSameEntry fails closed (not same).
          // 日本語
          // 既に接続中のエントリを選び直して確認するのは変更ではない: ピッカーは前回の選択場所を開く
          // （PICKER_ID が固定）ので、移動せずに「選択」を押しても、動いているブリッジを後片付けして
          // 再登録してはいけない。比較は名前ではなく同一性で行う — 別の場所にある同名フォルダは本物の変更。
          // isSameEntry が例外を投げた場合は安全側（同じではない）に倒す。
          if (forcePicker && previousHandle) {
            let same = false;
            try {
              same = await previousHandle.isSameEntry(handle);
            } catch {
              same = false;
            }
            if (stale()) return;
            if (same) return;
          }
        }
        if (stale()) return;
        const server = new LocalFilesMcpServer(new LocalDirectory(handle));
        const bridge = new ManagedClientFilesBridge({
          baseUrl,
          sessionId,
          server,
          fetch,
        });
        // Detach the previous bridge's listener before tearing it down: its
        // disconnect() awaits the unregister POST and only then emits `stopped`,
        // which would otherwise land after the new bridge's `connecting`/`connected`
        // and overwrite the live panel status with a stale idle.
        // 日本語
        // 前のブリッジを後片付けする前にその購読を外す: その disconnect() は登録解除の POST を
        // await してから `stopped` を出すので、そのままだと新しいブリッジの `connecting`/`connected` の
        // 後に届き、表示中のパネルの状態を古い idle で上書きしてしまう。
        unsubscribeRef.current?.();
        unsubscribeRef.current = undefined;
        bridgeRef.current?.disconnect();
        bridgeRef.current = bridge;
        unsubscribeRef.current = bridge.onState((state) => {
          setStatus({
            phase: phaseOf(state, true),
            blocker: null,
            rootName: handle.name,
            ...(state.phase === 'connected'
              ? { toolCount: state.toolCount }
              : {}),
            ...(state.phase === 'failed' ? { message: state.message } : {}),
          });
        });
        // Do not await the drain loop: it stays pending for the bridge's whole
        // connected lifetime, and awaiting it would hold the re-entrancy guard
        // for that entire span, making a later "Change directory" click return
        // at the guard before the picker opens. The guard only needs to cover
        // grant acquisition; connect() publishes its outcome (including
        // failure) through onState, so nothing is lost by not awaiting it.
        // 日本語
        // drain ループは await しない: ブリッジが接続している間ずっと pending のままなので、await すると
        // その間ずっと再入防止ガードを保持してしまい、後の「ディレクトリ変更」クリックがピッカーを開く前に
        // ガードで return してしまう。ガードがカバーすべきは許可の取得だけ。connect() は結果（失敗も含む）を
        // onState 経由で公開するので、await しなくても失われるものは無い。
        void bridge.connect();
      } finally {
        connectingRef.current = false;
      }
    },
    [win, blocker, sessionId, baseUrl, fetch],
  );

  // 【補足】ブロッカーがあるのに state 更新がまだ反映されていない初回レンダーなどでも、
  // 必ず unavailable を返すようにしている。
  if (blocker !== null && status.phase !== 'unavailable') {
    return {
      status: { phase: 'unavailable', blocker },
      connect,
      disconnect,
    };
  }
  return { status, connect, disconnect };
}
