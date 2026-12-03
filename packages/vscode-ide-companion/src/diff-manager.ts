/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  IdeDiffAcceptedNotificationSchema,
  IdeDiffClosedNotificationSchema,
} from '@qwen-code/qwen-code-core';
import { type JSONRPCNotification } from '@modelcontextprotocol/sdk/types.js';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { DIFF_SCHEME } from './extension.js';
import {
  findLeftGroupOfChatWebview,
  findRightGroupOfChatWebview,
} from './utils/editorGroupUtils.js';
import { resolveWorkspacePath } from './utils/file-path.js';

// 【補足】このファイルの役割: AI（CLI）が提案したファイル変更を、VS Code の差分エディター
// （左: 変更前 / 右: 変更後）で表示し、ユーザーの「承認（accept）」「取り消し（cancel）」「タブを閉じる」
// を CLI やチャット UI に通知する。
// 主な登場人物:
//   - DiffContentProvider: 差分の左右に表示する「メモリ上の仮想ドキュメント」の中身を提供する。
//   - DiffManager: 開いている差分タブの状態管理と、結果の通知（イベント発火）を行う。
// 呼び出し元:
//   - extension.ts の activate() で生成され、qwen.diff.accept / qwen.diff.cancel コマンド等に繋がる。
//   - ide-server.ts（CLI と MCP で通信する IDE サーバー）が openDiff / closeDiff ツールから showDiff()/closeDiff() を呼び、
//     onDidChange で発火した ide/diffAccepted・ide/diffClosed 通知を CLI に転送する。
//   - commands/index.ts の qwenCode.showDiff コマンド（チャット Webview からの差分表示）。

// 【補足】TextDocumentContentProvider は、独自 URI スキーム（ここでは extension.ts の DIFF_SCHEME =
// 'qwen-diff'）のドキュメントを開いたときに中身の文字列を返す VS Code の仕組み。
// 実ファイルを作らずに差分の左右を表示できる。キーは URI 文字列。
export class DiffContentProvider implements vscode.TextDocumentContentProvider {
  private content = new Map<string, string>();
  private onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();

  // 【補足】VS Code はこのイベントを購読し、発火された URI のドキュメントを再読み込みする。
  get onDidChange(): vscode.Event<vscode.Uri> {
    return this.onDidChangeEmitter.event;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.content.get(uri.toString()) ?? '';
  }

  setContent(uri: vscode.Uri, content: string): void {
    this.content.set(uri.toString(), content);
    this.onDidChangeEmitter.fire(uri);
  }

  deleteContent(uri: vscode.Uri): void {
    this.content.delete(uri.toString());
  }

  getContent(uri: vscode.Uri): string | undefined {
    return this.content.get(uri.toString());
  }
}

/** Options controlling how a diff editor is opened. （差分エディターの開き方を制御するオプション） */
export interface ShowDiffOptions {
  /**
   * Open the right-hand (proposed) side as read-only. Use this when the
   * approval flow cannot round-trip user edits: the approving daemon tool
   * applies its own proposed content, so an editable right side would
   * silently discard anything the user typed (e.g. web-shell permission
   * diffs opened while IDE mode is off).
   *
   * 日本語
   * 右側（提案内容）を読み取り専用で開く。承認フローがユーザーの編集内容を往復できない場合に使う:
   * 承認を行う daemon ツールは自分の提案内容をそのまま適用するので、右側が編集可能だと
   * ユーザーが入力した内容は黙って捨てられてしまう（例: IDE モードがオフの状態で開かれた
   * web-shell の権限確認用の差分）。
   */
  readOnly?: boolean;
  /** WebShell permission request represented by this native diff. （このネイティブ差分が表す WebShell の権限リクエスト ID） */
  permissionRequestId?: string;
}

// Information about a diff view that is currently open.
// 現在開いている差分ビューの情報。
interface DiffInfo {
  // The path exactly as the caller supplied it, byte for byte. The CLI keys
  // its pending openDiff promises by the string it sent, so this is what has to
  // go back out in the accepted/closed notifications. Must never be normalized
  // or resolved, or the echo stops matching the CLI's key for any path that
  // wasn't already in normalized form.
  // 呼び出し元が渡したパスを 1 バイトも変えずに保持する。CLI は送った文字列をキーに
  // 保留中の openDiff の Promise を管理しているので、accepted/closed 通知で返すのはこの値でなければならない。
  // 正規化や解決をしてはいけない。さもないと、もともと正規化された形でなかったパスでは
  // 返した値が CLI のキーと一致しなくなる。
  originalFilePath: string;
  // The same file resolved against the workspace. Everything that has to match
  // a path — closing, deduping, focusing, active-editor tracking — compares
  // this, so a caller may open with one form and close with the other.
  // 同じファイルをワークスペース基準で解決したパス。閉じる・重複排除・フォーカス・アクティブエディター追跡など、
  // パスの一致判定が必要な処理はすべてこちらで比較する。そのため、開くときと閉じるときで
  // 呼び出し元が別の表記（相対/絶対など）を使っても対応できる。
  resolvedFilePath: string;
  oldContent: string;
  newContent: string;
  leftDocUri: vscode.Uri;
  rightDocUri: vscode.Uri;
  permissionRequestId?: string;
  /**
   * Whether the right-hand side was opened read-only. Reuse must match on
   * this too: refocusing a writable twin for a read-only approval (or vice
   * versa) would hand one flow the other flow's edit semantics.
   *
   * 日本語
   * 右側を読み取り専用で開いたかどうか。差分を再利用するときはこれも一致する必要がある:
   * 読み取り専用の承認に対して書き込み可能な同じ差分をフォーカスし直す（またはその逆）と、
   * 一方のフローに他方の編集の扱いを渡してしまうため。
   */
  readOnly: boolean;
}

/**
 * Manages the state and lifecycle of diff views within the IDE.
 *
 * 日本語
 * IDE 内の差分ビューの状態とライフサイクル（開く〜閉じる）を管理する。
 * 【補足】ウィンドウごとに 1 つだけ作られ（extension.ts）、すべてのチャット画面・CLI セッションで共有される。
 * diffDocuments のキーは右側（変更後）ドキュメントの URI 文字列。
 * 結果の通知経路は 2 つ:
 *   - onDidChange: JSON-RPC 形式の ide/diffAccepted・ide/diffClosed 通知（ide-server.ts 経由で CLI へ）
 *   - onDidClosePermissionDiff: 権限確認用の差分が投票なしで閉じられたことをチャット画面へ
 */
export class DiffManager {
  private readonly onDidChangeEmitter =
    new vscode.EventEmitter<JSONRPCNotification>();
  readonly onDidChange = this.onDidChangeEmitter.event;

  private readonly onDidClosePermissionDiffEmitter = new vscode.EventEmitter<{
    permissionRequestId: string;
  }>();
  /**
   * Fires when a diff opened for a pending permission is closed without a vote.
   *
   * `onDidChange` carries `ide/diffClosed` to IDE-mode MCP transports, which no
   * web-shell host is; a chat surface that opened the diff itself would
   * otherwise never learn the user closed it, and would keep waiting for a
   * decision on an edit the user can no longer see (#10557). `qwen.diff.accept`
   * and `qwen.diff.cancel` do not reach here for a request-bound diff — they
   * route the vote through `respondToPendingPermission` instead — and
   * `closeDiffEditor` drops the entry before the tab closes, so a close the
   * chat surface asked for does not echo back as a dismissal.
   *
   * 日本語
   * 保留中の権限リクエスト用に開いた差分が、承認/拒否（投票）なしで閉じられたときに発火する。
   *
   * `onDidChange` は `ide/diffClosed` を IDE モードの MCP トランスポートに届けるが、web-shell の
   * ホストはそれではない。そのため、差分を自分で開いたチャット画面は、このイベントが無いと
   * ユーザーが差分を閉じたことを知る手段がなく、もう見えない編集について判断を待ち続けてしまう（#10557）。
   * リクエストに紐付いた差分では `qwen.diff.accept` と `qwen.diff.cancel` はここに来ない
   * （代わりに `respondToPendingPermission` 経由で投票する）。また `closeDiffEditor` はタブを閉じる前に
   * エントリを削除するので、チャット画面自身が依頼したクローズが「却下」として跳ね返ってくることはない。
   */
  readonly onDidClosePermissionDiff =
    this.onDidClosePermissionDiffEmitter.event;
  private diffDocuments = new Map<string, DiffInfo>();
  private readonly subscriptions: vscode.Disposable[] = [];
  // Dedupe: remember recent showDiff calls keyed by (file+content)
  // 重複排除: 直近の showDiff 呼び出しを (ファイル + 内容) をキーに、表示時刻（ミリ秒）と共に覚えておく。
  private recentlyShown = new Map<string, number>();
  private pendingDelayTimers = new Map<string, NodeJS.Timeout>();
  private static readonly DEDUPE_WINDOW_MS = 1500;
  // Optional hooks from extension to influence diff behavior
  // - shouldDelay: when true, we defer opening diffs briefly (e.g., while a permission drawer is open)
  // - shouldSuppress: when true, we skip opening diffs entirely (e.g., in auto/yolo mode)
  // 差分の挙動を変えるために拡張機能本体から渡される任意のフック:
  // - shouldDelay: true のとき、差分を開くのを少し遅らせる（例: 権限確認ドロワーが開いている間）
  // - shouldSuppress: true のとき、差分を一切開かない（例: auto/yolo モード）
  // 【注意: 実装との差異】shouldDelay・shouldSuppress・下の suppressUntil・上の pendingDelayTimers は
  // コンストラクタ/suppressFor() で設定されるだけで、showDiff() などどこからも読まれていない。
  // そのため現状では遅延・抑止の効果は無い（extension.ts から渡されるフックも呼ばれない）。
  private shouldDelay?: () => boolean;
  private shouldSuppress?: () => boolean;
  // Timed suppression window (e.g. immediately after permission allow)
  // 時間指定の抑止期間（例: 権限を許可した直後）。この時刻（ミリ秒）まで抑止する想定。
  private suppressUntil: number | null = null;

  // 【補足】差分を表示するエディターグループ（画面分割の列）を決める。
  // 1. 左右の URI が渡され、その差分が既にどこかのタブで開いていれば、そのグループを返す。
  // 2. それ以外は「チャット Webview の左のグループ → 右のグループ → アクティブなエディターの列
  //    → アクティブ列」の順に採用する。チャット画面を差分で覆い隠さないための配慮。
  private getTargetViewColumn(
    leftDocUri?: vscode.Uri,
    rightDocUri?: vscode.Uri,
  ): vscode.ViewColumn {
    if (leftDocUri && rightDocUri) {
      const leftUri = leftDocUri.toString();
      const rightUri = rightDocUri.toString();
      for (const group of vscode.window.tabGroups.all) {
        const containsDiff = group.tabs.some((tab) => {
          const input = tab.input as
            | {
                original?: vscode.Uri;
                modified?: vscode.Uri;
              }
            | undefined;
          return (
            input?.original?.toString() === leftUri &&
            input?.modified?.toString() === rightUri
          );
        });
        if (containsDiff) {
          return group.viewColumn;
        }
      }
    }

    return (
      findLeftGroupOfChatWebview() ??
      findRightGroupOfChatWebview() ??
      vscode.window.activeTextEditor?.viewColumn ??
      vscode.ViewColumn.Active
    );
  }

  constructor(
    private readonly log: (message: string) => void,
    private readonly diffContentProvider: DiffContentProvider,
    shouldDelay?: () => boolean,
    shouldSuppress?: () => boolean,
  ) {
    this.shouldDelay = shouldDelay;
    this.shouldSuppress = shouldSuppress;
    // 【補足】アクティブなエディターが切り替わるたびに、差分表示中かどうかの
    // コンテキストキー qwen.diff.isVisible を更新する（package.json の when 句で
    // 承認/取り消しボタンの表示切り替えに使われる）。
    this.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.onActiveEditorChange(editor);
      }),
    );
    this.onActiveEditorChange(vscode.window.activeTextEditor);
  }

  dispose() {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.onDidClosePermissionDiffEmitter.dispose();
  }

  /**
   * Checks if a diff view already exists for the given file path and content
   *
   * 日本語
   * 指定ファイル・内容の差分ビューが既に存在するかを調べる。
   * 【補足】パス・左右の内容・読み取り専用かどうか・権限リクエスト ID がすべて一致するものだけを「同じ」とみなす。
   * @param filePath Path to the file being diffed（差分対象ファイルのパス）
   * @param oldContent The original content (left side)（変更前の内容。左側）
   * @param newContent The modified content (right side)（変更後の内容。右側）
   * @param readOnly Writability the requester needs; only diffs with the
   * same writability are reusable（呼び出し元が必要とする書き込み可否。同じ可否の差分だけ再利用できる）
   * @returns True if a diff view with the same content already exists, false otherwise（同内容の差分があれば true）
   */
  private hasExistingDiff(
    filePath: string,
    oldContent: string,
    newContent: string,
    readOnly: boolean,
    permissionRequestId?: string,
  ): boolean {
    for (const diffInfo of this.diffDocuments.values()) {
      if (
        diffInfo.resolvedFilePath === filePath &&
        diffInfo.oldContent === oldContent &&
        diffInfo.newContent === newContent &&
        diffInfo.readOnly === readOnly &&
        diffInfo.permissionRequestId === permissionRequestId
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Finds an existing diff view for the given file path and focuses it
   *
   * 日本語
   * 指定ファイルの既存の差分ビューを探し、フォーカスする。
   * 【補足】'vscode.diff' コマンドを同じ URI で再実行すると、新しいタブを作らず既存タブが前面に出る。
   * preserveFocus: true なので、キーボードフォーカスはチャット側に残る。
   * @param filePath Path to the file being diffed（差分対象ファイルのパス）
   * @param readOnly Only diffs opened with the same writability are eligible（同じ書き込み可否で開いた差分だけが対象）
   * @returns True if an existing diff view was found and focused, false otherwise（見つけてフォーカスできれば true）
   */
  private async focusExistingDiff(
    filePath: string,
    readOnly: boolean,
    permissionRequestId?: string,
  ): Promise<boolean> {
    const resolvedPath = resolveWorkspacePath(path.normalize(filePath));
    for (const [, diffInfo] of this.diffDocuments.entries()) {
      if (
        diffInfo.resolvedFilePath === resolvedPath &&
        diffInfo.readOnly === readOnly &&
        diffInfo.permissionRequestId === permissionRequestId
      ) {
        const rightDocUri = diffInfo.rightDocUri;
        const leftDocUri = diffInfo.leftDocUri;

        const diffTitle = `${path.basename(filePath)} (Before ↔ After)`;

        try {
          await vscode.commands.executeCommand(
            'vscode.diff',
            leftDocUri,
            rightDocUri,
            diffTitle,
            {
              viewColumn: this.getTargetViewColumn(leftDocUri, rightDocUri),
              preview: false,
              preserveFocus: true,
            },
          );
          return true;
        } catch (error) {
          this.log(`Failed to focus existing diff: ${error}`);
          return false;
        }
      }
    }
    return false;
  }

  /**
   * Creates and shows a new diff view.
   * - Overload 1: showDiff(filePath, newContent)
   * - Overload 2: showDiff(filePath, oldContent, newContent)
   * If only newContent is provided, the old content will be read from the
   * filesystem (empty string when file does not exist).
   *
   * 日本語
   * 新しい差分ビューを作成して表示する。
   * - オーバーロード 1: showDiff(filePath, newContent)
   * - オーバーロード 2: showDiff(filePath, oldContent, newContent)
   * newContent だけが渡された場合、変更前の内容はファイルシステムから読む（ファイルが無ければ空文字）。
   * 【補足】TypeScript のオーバーロードは、シグネチャ宣言を複数並べ、最後に 1 つだけ実装を書く方式
   * （Java のように実装を複数書くことはできない）。実装側では第 3 引数 b が文字列かどうかで
   * どちらの呼び方かを判別している。
   * 処理の流れ:
   *   1. パスを正規化・解決し、変更前の内容を確定する
   *   2. 同じ差分が既にあれば、1.5 秒以内の重複なら無視、それ以降なら既存タブをフォーカスして終了
   *   3. 左右用の仮想 URI（qwen-diff スキーム）を作って内容を登録し、diffDocuments に記録
   *   4. コンテキストキー qwen.diff.isVisible を true にし、'vscode.diff' コマンドで差分エディターを開く
   *   5. 読み取り専用でなければ、右側をこのセッション中だけ編集可能にする
   */
  async showDiff(
    filePath: string,
    newContent: string,
    options?: ShowDiffOptions,
  ): Promise<void>;
  async showDiff(
    filePath: string,
    oldContent: string,
    newContent: string,
    options?: ShowDiffOptions,
  ): Promise<void>;
  async showDiff(
    filePath: string,
    a: string,
    b?: string | ShowDiffOptions,
    options?: ShowDiffOptions,
  ): Promise<void> {
    const normalizedPath = path.normalize(filePath);
    const resolvedPath = resolveWorkspacePath(normalizedPath);
    const haveOld = typeof b === 'string';
    const resolvedOptions = haveOld ? options : b;
    const readOnly = resolvedOptions?.readOnly === true;
    const oldContent = haveOld
      ? a
      : await this.readOldContentFromFs(resolvedPath);
    const newContent = haveOld ? (b as string) : a;
    const key = this.makeKey(resolvedPath, oldContent, newContent);

    // Check if a diff view with the same content, writability, and permission
    // owner already exists. A read-only approval must never be deduped onto a
    // writable diff, and two permission requests must not share a diff.
    // 内容・書き込み可否・権限リクエストの持ち主がすべて同じ差分ビューが既にあるか確認する。
    // 読み取り専用の承認を書き込み可能な差分に重複排除で寄せてはならず、
    // 2 つの権限リクエストが 1 つの差分を共有してもいけない。
    if (
      this.hasExistingDiff(
        resolvedPath,
        oldContent,
        newContent,
        readOnly,
        resolvedOptions?.permissionRequestId,
      )
    ) {
      const last = this.recentlyShown.get(key) || 0;
      const now = Date.now();
      if (now - last < DiffManager.DEDUPE_WINDOW_MS) {
        // Within dedupe window: ignore the duplicate request entirely
        // 重複排除の時間枠内: 重複リクエストを完全に無視する
        this.log(
          `Duplicate showDiff suppressed for ${filePath} (within ${DiffManager.DEDUPE_WINDOW_MS}ms)`,
        );
        return;
      }
      // Outside the dedupe window: softly focus the existing diff
      // 時間枠の外: 既存の差分を控えめに（フォーカスを奪わずに）前面に出す
      await this.focusExistingDiff(
        resolvedPath,
        readOnly,
        resolvedOptions?.permissionRequestId,
      );
      this.recentlyShown.set(key, now);
      return;
    }
    // Left side: old content using qwen-diff scheme
    // Use Uri.file() to properly handle Windows paths (e.g., C:\Users\...)
    // then change the scheme to our custom diff scheme
    // 左側: qwen-diff スキームで変更前の内容を表示する。
    // Windows のパス（例: C:\Users\...）を正しく扱うため Uri.file() を使い、
    // その後スキームを独自の差分スキームに変更する。
    // 【補足】query に乱数を入れるのは、同じファイルで差分を開き直しても URI が毎回別物になり、
    // VS Code のドキュメントキャッシュに古い内容が残らないようにするため【推測】。
    const leftDocUri = vscode.Uri.file(resolvedPath).with({
      scheme: DIFF_SCHEME,
      query: `old&rand=${Math.random()}`,
    });
    this.diffContentProvider.setContent(leftDocUri, oldContent);

    // Right side: new content using qwen-diff scheme
    // 右側: qwen-diff スキームで変更後の内容を表示する
    const rightDocUri = vscode.Uri.file(resolvedPath).with({
      scheme: DIFF_SCHEME,
      query: `new&rand=${Math.random()}`,
    });
    this.diffContentProvider.setContent(rightDocUri, newContent);

    this.addDiffDocument(rightDocUri, {
      originalFilePath: filePath,
      resolvedFilePath: resolvedPath,
      oldContent,
      newContent,
      leftDocUri,
      rightDocUri,
      readOnly,
      permissionRequestId: resolvedOptions?.permissionRequestId,
    });

    const diffTitle = `${path.basename(resolvedPath)} (Before ↔ After)`;
    await vscode.commands.executeCommand(
      'setContext',
      'qwen.diff.isVisible',
      true,
    );

    // Prefer opening the diff in the group to the left of the chat webview.
    // When that isn't available (e.g. chat is in the leftmost group), try the
    // group to the right so we reuse existing layout. Sidebar chat has no
    // editor group, so fall back to the active group rather than creating one.
    // チャット Webview の左隣のグループに差分を開くのを優先する。
    // それが無い場合（例: チャットが一番左のグループにある）は、既存のレイアウトを再利用するため右隣を試す。
    // サイドバーのチャットにはエディターグループが無いので、新しく作らずアクティブなグループにフォールバックする。
    const targetViewColumn = this.getTargetViewColumn();

    await vscode.commands.executeCommand(
      'vscode.diff',
      leftDocUri,
      rightDocUri,
      diffTitle,
      {
        viewColumn: targetViewColumn,
        preview: false,
        preserveFocus: true,
      },
    );
    // The writeable-in-session flag exists so users can adjust the proposed
    // content before accepting; that only round-trips when an IDE-mode
    // resolver consumes the edited text. Read-only callers (web-shell
    // permission approvals) would silently lose edits, so keep them locked.
    // 「このセッション中は書き込み可能」フラグは、ユーザーが承認前に提案内容を手直しできるようにするためのもの。
    // ただしそれが往復するのは、IDE モードのリゾルバー（解決処理）が編集後のテキストを受け取る場合だけ。
    // 読み取り専用の呼び出し元（web-shell の権限承認）では編集内容が黙って失われるので、ロックしたままにする。
    if (!readOnly) {
      await vscode.commands.executeCommand(
        'workbench.action.files.setActiveEditorWriteableInSession',
      );
    }

    this.recentlyShown.set(key, Date.now());
  }

  /**
   * Closes an open diff view for a specific file.
   *
   * 日本語
   * 指定ファイルの開いている差分ビューを閉じる。
   * 【補足】戻り値は閉じる直前の右側の内容（ユーザーが手直しした可能性のある最終内容）。該当が無ければ undefined。
   * suppressNotification = true なら ide/diffClosed 通知を出さない（commands/index.ts の closeDiff コマンドは true を渡す）。
   * permissionRequestId を渡すと、その権限リクエストに紐付いた差分だけを対象にする。
   */
  async closeDiff(
    filePath: string,
    suppressNotification = false,
    permissionRequestId?: string,
  ) {
    const normalizedPath = path.normalize(filePath);
    const resolvedPath = resolveWorkspacePath(normalizedPath);
    // DiffManager is a per-window singleton shared by every surface and
    // session, so two entries can legitimately share a resolvedFilePath: a
    // webview permission-preview diff and a CLI session's proposed edit on
    // the same file, with different content. Matching on resolvedFilePath
    // alone and taking the first insertion-order hit can close the wrong
    // caller's diff and hand its content back to a different session, which
    // the tool scheduler then writes out as that session's "user edit". Prefer
    // the entry whose originalFilePath is the same form the caller used; only
    // fall back to the first resolvedFilePath match (preserving the existing
    // cross-form close guarantee) when nothing matches the exact form.
    //
    // 日本語
    // DiffManager はウィンドウ単位のシングルトンで、すべての画面・セッションが共有する。そのため
    // 同じ resolvedFilePath を持つエントリが 2 つあることも正当にあり得る（例: Webview の権限プレビュー用差分と、
    // CLI セッションが同じファイルに提案した編集で、内容が異なるもの）。resolvedFilePath だけで照合して
    // 挿入順で最初に当たったものを取ると、別の呼び出し元の差分を閉じてしまい、その内容を別のセッションに
    // 返してしまう。するとツールスケジューラーがそれを「そのセッションのユーザー編集」として書き出してしまう。
    // そこで、originalFilePath が呼び出し元と同じ表記のエントリを優先し、完全一致が無い場合だけ
    // 最初の resolvedFilePath 一致にフォールバックする（従来の「表記が違っても閉じられる」保証は維持）。
    // 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。
    let openDiff: DiffInfo | undefined;
    let fallbackDiff: DiffInfo | undefined;
    for (const [, diffInfo] of this.diffDocuments.entries()) {
      if (
        diffInfo.resolvedFilePath === resolvedPath &&
        (permissionRequestId === undefined ||
          diffInfo.permissionRequestId === permissionRequestId)
      ) {
        if (path.normalize(diffInfo.originalFilePath) === normalizedPath) {
          openDiff = diffInfo;
          break;
        }
        fallbackDiff ??= diffInfo;
      }
    }
    openDiff ??= fallbackDiff;

    if (openDiff) {
      const uriToClose = openDiff.rightDocUri;
      const rightDoc = await vscode.workspace.openTextDocument(uriToClose);
      const modifiedContent = rightDoc.getText();
      await this.closeDiffEditor(uriToClose);
      // An id-less close matches by path alone: that caller does not know an
      // approval owns this diff, so it cannot tell the surface holding the
      // request. Fire the dismissal here, because closeDiffEditor already
      // dropped the entry and the onDidCloseTextDocument -> cancelDiff hop that
      // follows finds nothing (#10557 through a second door: an IDE-mode CLI
      // closing the tab leaves the shell locked on a diff that is gone). A
      // caller that passed the id *is* that surface and has cleared its own
      // state, so its close must not echo back.
      //
      // 日本語
      // ID なしのクローズはパスだけで照合する。その呼び出し元は、承認待ちのリクエストがこの差分を
      // 所有していることを知らないので、リクエストを持っている画面に伝えられない。そのためここで却下を通知する。
      // closeDiffEditor が既にエントリを削除しており、後続の onDidCloseTextDocument -> cancelDiff の経路では
      // 何も見つからないからだ（#10557 の別ルート: IDE モードの CLI がタブを閉じると、shell が
      // 既に消えた差分に対してロックされたままになる）。ID を渡した呼び出し元はまさにその画面であり、
      // 自分の状態は片付け済みなので、そのクローズを跳ね返してはならない。
      if (permissionRequestId === undefined && openDiff.permissionRequestId) {
        this.onDidClosePermissionDiffEmitter.fire({
          permissionRequestId: openDiff.permissionRequestId,
        });
      }
      if (!suppressNotification) {
        this.onDidChangeEmitter.fire(
          IdeDiffClosedNotificationSchema.parse({
            jsonrpc: '2.0',
            method: 'ide/diffClosed',
            params: {
              // Echo the path the diff was opened with, not the one we were
              // asked to close: the CLI keys its pending promise by the former
              // and the two can now legitimately differ in form.
              // 閉じるよう依頼されたパスではなく、差分を開いたときのパスを返す。CLI は前者をキーに
              // 保留中の Promise を管理しており、今は両者の表記が正当に異なり得るため。
              filePath: openDiff.originalFilePath,
              content: modifiedContent,
            },
          }),
        );
      }
      return modifiedContent;
    }
    return;
  }

  /**
   * User accepts the changes in a diff view. Does not apply changes.
   *
   * 日本語
   * ユーザーが差分ビューの変更を承認した。ファイルへの書き込み自体はここでは行わない。
   * 【補足】右側の最終内容を ide/diffAccepted 通知で CLI に返し、実際の書き込みは CLI 側のツールが行う。
   * extension.ts の qwen.diff.accept コマンド（権限リクエストに紐付かない差分のとき）から呼ばれる。
   */
  async acceptDiff(rightDocUri: vscode.Uri) {
    const diffInfo = this.diffDocuments.get(rightDocUri.toString());
    if (!diffInfo) {
      this.log(`No diff info found for ${rightDocUri.toString()}`);
      return;
    }

    const rightDoc = await vscode.workspace.openTextDocument(rightDocUri);
    const modifiedContent = rightDoc.getText();
    await this.closeDiffEditor(rightDocUri);

    this.onDidChangeEmitter.fire(
      IdeDiffAcceptedNotificationSchema.parse({
        jsonrpc: '2.0',
        method: 'ide/diffAccepted',
        params: {
          filePath: diffInfo.originalFilePath,
          content: modifiedContent,
        },
      }),
    );
  }

  // 【補足】差分タブに紐付いた権限リクエスト ID を返す。extension.ts で、承認/取り消しを
  // CLI 通知にするか、チャット画面の権限応答にするかの振り分けに使われる。
  getPermissionRequestId(rightDocUri: vscode.Uri): string | undefined {
    return this.diffDocuments.get(rightDocUri.toString())?.permissionRequestId;
  }

  hasDiff(rightDocUri: vscode.Uri): boolean {
    return this.diffDocuments.has(rightDocUri.toString());
  }

  /**
   * Called when a user cancels a diff view.
   *
   * 日本語
   * ユーザーが差分ビューを取り消したときに呼ばれる。
   * 【補足】qwen.diff.cancel コマンドのほか、ユーザーがタブを直接閉じたとき（extension.ts の
   * onDidCloseTextDocument）にも呼ばれる。ide/diffClosed を通知し、権限リクエストに紐付いていれば
   * onDidClosePermissionDiff も発火する。
   */
  async cancelDiff(rightDocUri: vscode.Uri) {
    const diffInfo = this.diffDocuments.get(rightDocUri.toString());
    if (!diffInfo) {
      this.log(`No diff info found for ${rightDocUri.toString()}`);
      // Even if we don't have diff info, we should still close the editor.
      // 差分情報が無くても、エディターは閉じておくべき。
      await this.closeDiffEditor(rightDocUri);
      return;
    }

    const rightDoc = await vscode.workspace.openTextDocument(rightDocUri);
    const modifiedContent = rightDoc.getText();
    await this.closeDiffEditor(rightDocUri);

    this.onDidChangeEmitter.fire(
      IdeDiffClosedNotificationSchema.parse({
        jsonrpc: '2.0',
        method: 'ide/diffClosed',
        params: {
          filePath: diffInfo.originalFilePath,
          content: modifiedContent,
        },
      }),
    );

    if (diffInfo.permissionRequestId) {
      this.onDidClosePermissionDiffEmitter.fire({
        permissionRequestId: diffInfo.permissionRequestId,
      });
    }
  }

  // 【補足】アクティブなエディターが管理中の差分（右側 URI 一致、または元ファイルのパス一致）なら
  // qwen.diff.isVisible を true にする。
  private async onActiveEditorChange(editor: vscode.TextEditor | undefined) {
    let isVisible = false;
    if (editor) {
      isVisible = this.diffDocuments.has(editor.document.uri.toString());
      if (!isVisible) {
        for (const document of this.diffDocuments.values()) {
          if (document.resolvedFilePath === editor.document.uri.fsPath) {
            isVisible = true;
            break;
          }
        }
      }
    }
    await vscode.commands.executeCommand(
      'setContext',
      'qwen.diff.isVisible',
      isVisible,
    );
  }

  private addDiffDocument(uri: vscode.Uri, diffInfo: DiffInfo) {
    this.diffDocuments.set(uri.toString(), diffInfo);
  }

  private async closeDiffEditor(rightDocUri: vscode.Uri) {
    const diffInfo = this.diffDocuments.get(rightDocUri.toString());
    await vscode.commands.executeCommand(
      'setContext',
      'qwen.diff.isVisible',
      false,
    );

    if (diffInfo) {
      this.diffDocuments.delete(rightDocUri.toString());
      this.diffContentProvider.deleteContent(rightDocUri);
    }

    // Find and close the tab corresponding to the diff view
    // 差分ビューに対応するタブを探して閉じる
    // 【補足】差分タブの tab.input は { original, modified } を持つ（TabInputTextDiff）。modified が右側 URI。
    for (const tabGroup of vscode.window.tabGroups.all) {
      for (const tab of tabGroup.tabs) {
        const input = tab.input as {
          modified?: vscode.Uri;
          original?: vscode.Uri;
        };
        if (input && input.modified?.toString() === rightDocUri.toString()) {
          await vscode.window.tabGroups.close(tab);
          return;
        }
      }
    }
  }

  /** Close all open qwen-diff editors （開いている qwen-diff エディターをすべて閉じる） */
  async closeAll(): Promise<void> {
    // Collect keys first to avoid iterator invalidation while closing
    // 閉じている最中に Map が変更されてイテレーターが壊れないよう、先にキーを配列に集める
    const uris = Array.from(this.diffDocuments.keys()).map((k) =>
      vscode.Uri.parse(k),
    );
    for (const uri of uris) {
      try {
        await this.closeDiffEditor(uri);
      } catch (err) {
        this.log(`Failed to close diff editor: ${err}`);
      }
    }
  }

  // Read the current content of file from the workspace; return empty string if not found
  // ワークスペースからファイルの現在の内容を読む。見つからなければ空文字を返す（新規作成ファイル扱い）
  private async readOldContentFromFs(filePath: string): Promise<string> {
    try {
      const fileUri = vscode.Uri.file(filePath);
      const document = await vscode.workspace.openTextDocument(fileUri);
      return document.getText();
    } catch {
      return '';
    }
  }

  private makeKey(filePath: string, oldContent: string, newContent: string) {
    // Simple stable key; content could be large but kept transiently
    // 単純で安定したキー。内容が大きい場合もあるが、一時的に保持するだけなので許容する
    // 【補足】\u241F は「␟」（Unit Separator 記号）。通常のテキストに現れにくい区切り文字として使っている。
    return `${filePath}\u241F${oldContent}\u241F${newContent}`;
  }

  /** Temporarily suppress opening diffs for a short duration. （短時間、差分を開くのを一時的に抑止する） */
  // 【注意: 実装との差異】suppressUntil を設定するだけで、showDiff() 側はこの値を参照していないため
  // 現状では抑止効果が無い。extension.ts の qwen.diff.suppressBriefly コマンドから呼ばれる。
  suppressFor(durationMs: number): void {
    this.suppressUntil = Date.now() + Math.max(0, durationMs);
  }
}
