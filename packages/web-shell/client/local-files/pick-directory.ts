/**
 * Grant acquisition and recovery for the local-files bridge.
 *
 * Two paths, because the browser splits them: `pickDirectoryHandle` needs a
 * user gesture and opens the native picker; `ensureReadwritePermission` reports
 * whether an already-stored handle can be used silently. Chrome may answer
 * `granted` after a reload (persistent permission) or `prompt`, and `prompt`
 * can only be cleared by another real gesture — `requestPermission()` consumes
 * the activation that a page load does not have. The UI therefore needs a
 * reconnect affordance even though the common case is silent.
 *
 * 日本語
 * ローカルファイルブリッジのための「許可（grant）の取得」と「許可の復旧」。
 *
 * ブラウザ側の仕様がこの 2 つを分けているので、経路も 2 つある:
 * `pickDirectoryHandle` はユーザー操作（user gesture: クリックなど）を必要とし、
 * ネイティブのピッカーを開く。`ensureReadwritePermission` は、保存済みのハンドルを
 * ユーザーに聞かずに（silently）使えるかを報告する。Chrome はリロード後に
 * `granted`（永続的な許可）を返すこともあれば `prompt` を返すこともあり、`prompt` は
 * 改めて本物のユーザー操作がないと解消できない — `requestPermission()` は、
 * ページ読み込み時には存在しない一時的なユーザーアクティベーション（transient activation）を消費するため。
 * そのため、通常は黙って再接続できるとしても、UI には「再接続」ボタンが必要になる。
 *
 * 【補足】このファイルの役割:
 * ユーザーが「フォルダを接続」ボタンを押したときのピッカー起動と、リロード後に
 * IndexedDB（directory-handle-store.ts）から復元したハンドルの権限確認を担う。
 * 主な呼び出し元は useLocalFilesBridge.ts。結果は PickResult / PermissionResult という
 * 判別可能なユニオン型（discriminated union: kind や state の値で分岐できる型）で返し、
 * 例外ではなく値で「キャンセル」「利用不可」「失敗」を区別する。
 */

import {
  detectLocalFilesCapability,
  type LocalFilesBlocker,
  type LocalFilesWindowLike,
} from './capabilities.js';

// 【補足】ピッカーの結果。kind で分岐する:
//   picked=選択成功（handle あり） / cancelled=ユーザーがダイアログを閉じた /
//   unavailable=環境的に使えない（blocker あり） / failed=呼び出したが失敗（message あり）。
// Exclude<LocalFilesBlocker, null> は「null を除いたブロッカー型」を作るユーティリティ型。
export type PickResult =
  | { kind: 'picked'; handle: FileSystemDirectoryHandle }
  | { kind: 'cancelled' }
  | { kind: 'unavailable'; blocker: Exclude<LocalFilesBlocker, null> }
  /** The picker existed and was invoked, but the grant itself failed. */
  /** （訳）ピッカーは存在して呼び出せたが、許可そのものが失敗した。 */
  | { kind: 'failed'; message: string };

// 【補足】window.showDirectoryPicker の呼び出しシグネチャだけを型にしたもの
// （TypeScript では関数も interface で表現できる）。テストでは偽物を差し込む。
export interface DirectoryPickerLike {
  (options?: {
    id?: string;
    mode?: 'read' | 'readwrite';
  }): Promise<FileSystemDirectoryHandle>;
}

/** Same picker id every time so Chrome reopens the user's last choice. */
/** （訳）毎回同じピッカー id を使うので、Chrome は前回ユーザーが選んだ場所から開く。 */
const PICKER_ID = 'qwen-local-files';

// 【補足】ネイティブのフォルダ選択ダイアログを開いて結果を PickResult で返す。
// 必ずクリックハンドラなどユーザー操作の中から呼ぶこと（そうでないとブラウザが拒否する）。
// 手順:
//   1. detectLocalFilesCapability() で環境をチェックし、ブロッカーがあれば unavailable を返す。
//   2. readwrite モードでピッカーを開く（AI が書き込みもできるように読み書き権限を要求）。
//   3. 成功なら picked、AbortError ならキャンセル、それ以外は failed として返す。
export function pickDirectoryHandle(
  win: LocalFilesWindowLike,
): Promise<PickResult> {
  const capability = detectLocalFilesCapability(win);
  if (capability.blocker !== null) {
    return Promise.resolve({
      kind: 'unavailable',
      blocker: capability.blocker,
    });
  }
  const pick = win.showDirectoryPicker as DirectoryPickerLike;
  return pick({ id: PICKER_ID, mode: 'readwrite' }).then(
    (handle) => ({ kind: 'picked' as const, handle }),
    (err: unknown) =>
      // A dismissed picker is a normal outcome, not a failure — the UI must not
      // report it as one. Anything else keeps its own message: labelling a
      // policy block "unsupported browser" would send the user to the wrong fix.
      // 日本語
      // ピッカーを閉じた（キャンセルした）のは通常の結果であり失敗ではない — UI はそれを失敗として
      // 報告してはいけない。それ以外のエラーは元のメッセージを保持する: ポリシーによるブロックに
      // 「非対応ブラウザ」というラベルを付けると、ユーザーを間違った対処へ導いてしまうため。
      (err as { name?: unknown })?.name === 'AbortError'
        ? { kind: 'cancelled' as const }
        : {
            kind: 'failed' as const,
            message: err instanceof Error ? err.message : String(err),
          },
  );
}

// 【補足】権限確認の結果。state は 'granted' | 'denied' | 'prompt'（ブラウザ標準の PermissionState）。
export interface PermissionResult {
  state: PermissionState;
  /**
   * True when `requestPermission` ran and consumed the click's transient
   * activation — including when it ended in denial, in which case a picker
   * opened in the same click would fail gesture-less.
   *
   * 日本語
   * `requestPermission` が実行され、クリックの一時的アクティベーションを消費したときに true。
   * 拒否で終わった場合も含む。その場合、同じクリックの中でピッカーを開いても、
   * ユーザー操作なし扱いで失敗する。
   * 【補足】呼び出し側（useLocalFilesBridge.ts）はこの値を見て、同じクリックで
   * ピッカーにフォールバックしてよいかを判断する。
   */
  requested: boolean;
}

/**
 * Report — and optionally ask for — readwrite access to a stored handle. Pass
 * `allowRequest: true` only from inside a real click handler.
 *
 * 日本語
 * 保存済みハンドルへの読み書き権限を報告する（オプションで要求もする）。
 * `allowRequest: true` は本物のクリックハンドラの中からだけ渡すこと。
 *
 * 【補足】処理の流れ:
 * 1. queryPermission() で現在の状態を問い合わせる（ダイアログは出ない）。
 * 2. granted ならそのまま返す。prompt 以外（denied など）や allowRequest が無い場合も、問い合わせ結果をそのまま返す。
 * 3. prompt かつ allowRequest=true なら requestPermission() で許可ダイアログを出す。
 * ページ読み込み直後の自動再接続では allowRequest なしで呼ばれ、ユーザーが「再接続」を押したときは true で呼ばれる。
 */
export async function ensureReadwritePermission(
  handle: FileSystemDirectoryHandle,
  options: { allowRequest?: boolean } = {},
): Promise<PermissionResult> {
  const descriptor = { mode: 'readwrite' as const };
  let state: PermissionState;
  try {
    state = await handle.queryPermission(descriptor);
  } catch {
    // A handle whose permission cannot even be queried is unusable; report it
    // as denied so the caller asks the user to pick again.
    // 日本語
    // 権限の問い合わせすらできないハンドルは使えない。denied として報告し、
    // 呼び出し側がユーザーにフォルダを選び直してもらうようにする。
    return { state: 'denied', requested: false };
  }
  if (state === 'granted') return { state, requested: false };
  if (state !== 'prompt' || options.allowRequest !== true) {
    return { state, requested: false };
  }
  try {
    const requested = await handle.requestPermission(descriptor);
    return { state: requested, requested: true };
  } catch {
    return { state: 'denied', requested: true };
  }
}
