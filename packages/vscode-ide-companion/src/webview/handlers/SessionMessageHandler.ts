/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { logger } from '../../utils/logger.js';
import * as vscode from 'vscode';
import * as fsp from 'fs/promises';
import { pathToFileURL } from 'node:url';
import { BaseMessageHandler } from './BaseMessageHandler.js';
import type { ChatMessage } from '../../services/qwenAgentManager.js';
import type { Conversation } from '../../services/conversationStore.js';
import {
  getDisplayableImageMimeType,
  MAX_IMAGE_SIZE,
  splitMessageContentForImages,
  type ImageAttachment,
} from '../../utils/imageSupport.js';
import type { ApprovalModeValue } from '../../types/approvalModeValueTypes.js';
import {
  processImageAttachments,
  buildPromptBlocks,
} from '../utils/imageHandler.js';
import { isAuthenticationRequiredError } from '../../utils/authErrors.js';
import { getErrorMessage } from '../../utils/errorMessage.js';
import { stripZeroWidthSpaces } from '../../utils/inputPlaceholder.js';
import {
  exportSessionToFile,
  parseExportSlashCommand,
  type SessionExportFormat,
} from '../../services/sessionExportService.js';
import {
  DISCONTINUED_MESSAGES,
  isDiscontinuedModel,
} from '../utils/discontinuedModel.js';
import type { InlineFilePayload } from '../../types/webviewMessageTypes.js';

// 【補足】このファイルの役割: WebView（チャット画面）からの「会話・セッション系」メッセージを
// 処理する、VS Code 拡張側で最も中心的なハンドラー。
// - 'sendMessage' / 'editMessage': ユーザーの入力（添付ファイル・画像・選択範囲を含む）を
//   プロンプトに組み立て、QwenAgentManager（services/qwenAgentManager.ts）経由で
//   Qwen CLI（ACP = Agent Client Protocol で通信する子プロセス）に送る。
// - セッション管理: 新規作成 / 切替 / 一覧 / 再開（resume）/ 削除 / 名前変更。
// - '/export' コマンドによる会話のファイル書き出し、ストリーミングのキャンセル、
//   承認モード（approval mode）やモデルの変更。
// 応答本文はこのクラスではなく、agentManager のコールバック → WebViewProvider →
// 'transcriptUpdate' などのメッセージで WebView に直接流れる。ここでは送信の開始/終了
// （streamStart / streamEnd）や、ローカル会話ストア（conversationStore）への保存を担う。
// MessageRouter.ts に登録され、会話 ID の変更は updateCurrentConversationId() で全体に伝える。

// 【補足】添付ファイルをプロンプト内の XML 風タグ `<attached_file name="..." ...>` に埋め込む際、
// 属性値に使えない文字を HTML/XML エンティティに置き換えるための対応表。
// ファイル名に `"` や `<` が含まれていてもタグ構造が壊れない（プロンプトインジェクション的な
// タグ偽装も防ぐ）ようにする。
const INLINE_FILE_ATTRIBUTE_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

function escapeInlineFileAttribute(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) => INLINE_FILE_ATTRIBUTE_ESCAPES[character] ?? character,
  );
}

// 【補足】WebView から直接内容ごと渡されたテキストファイル（inlineFiles）を、プロンプト末尾に
// 次の形式で連結する:
//   <attached_file name="a.txt" media_type="text/plain">
//   （ファイル本文）
//   </attached_file>
// ファイルが無ければ元のテキストをそのまま返す。本文が空ならファイルブロックだけを返す。
function appendInlineFiles(
  promptText: string,
  inlineFiles: readonly InlineFilePayload[],
): string {
  if (inlineFiles.length === 0) {
    return promptText;
  }

  const fileBlocks = inlineFiles
    .map(
      (file) =>
        `<attached_file name="${escapeInlineFileAttribute(file.name)}" media_type="${escapeInlineFileAttribute(file.mediaType)}">\n${file.text}\n</attached_file>`,
    )
    .join('\n\n');

  return promptText.length > 0 ? `${promptText}\n\n${fileBlocks}` : fileBlocks;
}

// 【補足】エクスポート完了をチャットに表示する Markdown 文を作る。保存先は file:// URL の
// リンクにする。Markdown のリンク記法 `[text](url)` はパス中の括弧で壊れるため、
// `(` `)` をパーセントエンコード（%28 / %29）している。
function formatExportSuccessMessage(
  formatLabel: string,
  filename: string,
  filePath: string,
): string {
  const markdownLinkPath = pathToFileURL(filePath)
    .href.replace(/\(/g, '%28')
    .replace(/\)/g, '%29');
  return `Session exported to ${formatLabel}: [${filename}](${markdownLinkPath})`;
}

/**
 * Session message handler
 * Handles all session-related messages
 *
 * 日本語
 * セッションメッセージハンドラー。
 * セッション（会話）に関するメッセージをすべて扱う。
 * 【補足】主なフィールド:
 * - currentStreamContent: 現在のリクエストで受信中の応答テキストの蓄積（完了後に履歴へ保存）
 * - authHandler: 「Configure」ボタンが押されたときに起動する認証フロー
 *   （MessageRouter.setAuthInteractiveHandler() で注入される）
 * - isTitleSet: 会話タイトル（最初のメッセージから生成）を既に設定したか
 */
export class SessionMessageHandler extends BaseMessageHandler {
  private currentStreamContent = '';
  private authHandler: (() => Promise<void>) | null = null;
  private isTitleSet = false; // Flag to track if title has been set （タイトル設定済みかを記録するフラグ）

  canHandle(messageType: string): boolean {
    return [
      'sendMessage',
      'editMessage',
      'exportSession',
      'newQwenSession',
      'switchQwenSession',
      'getQwenSessions',
      'resumeSession',
      'deleteQwenSession',
      'renameQwenSession',
      'cancelStreaming',
      // UI action: open a new chat tab (new WebviewPanel)
      // UI 操作: 新しいチャットタブ（新しい WebviewPanel）を開く
      'openNewChatTab',
      // Settings-related messages
      // 設定関連のメッセージ
      'setApprovalMode',
      'setModel',
    ].includes(messageType);
  }

  /**
   * Set auth handler
   *
   * 日本語
   * 認証ハンドラーを設定する。
   * 【補足】呼び出し元: MessageRouter.setAuthInteractiveHandler()。未設定のときは
   * 'qwen-code.auth' コマンドにフォールバックする（promptAuth 参照）。
   */
  setAuthHandler(handler: () => Promise<void>): void {
    this.authHandler = handler;
  }

  async handle(message: { type: string; data?: unknown }): Promise<void> {
    const data = message.data as Record<string, unknown> | undefined;

    // 【補足】sendMessage と editMessage は同じ handleSendMessage() を使う。
    // 違いは editMessage が最後に targetTurnIndex（何番目のユーザー発言を編集するか）を渡す点で、
    // その場合は該当ターン以降の履歴を巻き戻してから送り直す。
    switch (message.type) {
      case 'sendMessage':
        await this.handleSendMessage(
          (data?.text as string) || '',
          data?.context as
            | Array<{
                type: string;
                name: string;
                value: string;
                startLine?: number;
                endLine?: number;
                isImage?: boolean;
              }>
            | undefined,
          data?.fileContext as
            | {
                fileName: string;
                filePath: string;
                startLine?: number;
                endLine?: number;
              }
            | undefined,
          data?.attachments as ImageAttachment[] | undefined,
          data?.inlineFiles as InlineFilePayload[] | undefined,
        );
        break;

      case 'editMessage':
        await this.handleSendMessage(
          (data?.text as string) || '',
          data?.context as
            | Array<{
                type: string;
                name: string;
                value: string;
                startLine?: number;
                endLine?: number;
                isImage?: boolean;
              }>
            | undefined,
          data?.fileContext as
            | {
                fileName: string;
                filePath: string;
                startLine?: number;
                endLine?: number;
              }
            | undefined,
          data?.attachments as ImageAttachment[] | undefined,
          data?.inlineFiles as InlineFilePayload[] | undefined,
          data?.targetTurnIndex as number | undefined,
        );
        break;

      case 'exportSession':
        await this.handleWebShellExport(
          (data?.text as string) || '',
          (data?.sessionId as string) || undefined,
        );
        break;

      case 'newQwenSession':
        await this.handleNewQwenSession();
        break;

      case 'switchQwenSession':
        await this.handleSwitchQwenSession((data?.sessionId as string) || '');
        break;

      case 'getQwenSessions':
        await this.handleGetQwenSessions(
          (data?.cursor as number | string | undefined) ?? undefined,
          (data?.size as number | undefined) ?? undefined,
        );
        break;

      case 'resumeSession':
        await this.handleResumeSession((data?.sessionId as string) || '');
        break;

      case 'deleteQwenSession':
        await this.handleDeleteQwenSession((data?.sessionId as string) || '');
        break;

      case 'renameQwenSession':
        await this.handleRenameQwenSession(
          (data?.sessionId as string) || '',
          (data?.title as string) || '',
        );
        break;

      case 'openNewChatTab':
        // Open a brand new chat tab (WebviewPanel) via the extension command
        // This does not alter the current conversation in this tab; the new tab
        // will initialize its own state and (optionally) create a new session.
        // 拡張機能のコマンド経由で、まったく新しいチャットタブ（WebviewPanel）を開く。
        // このタブの現在の会話は変更しない。新しいタブは自分で状態を初期化し、
        // （必要なら）新しいセッションを作る。
        // 【補足】WebView で選ばれていたモデル ID があれば、新しいタブの初期モデルとして引き継ぐ。
        try {
          const modelId =
            typeof data?.modelId === 'string' && data.modelId.trim().length > 0
              ? data.modelId.trim()
              : undefined;
          await vscode.commands.executeCommand('qwenCode.openNewChatTab', {
            initialModelId: modelId,
          });
        } catch (error) {
          logger.error(
            '[SessionMessageHandler] Failed to open new chat tab:',
            error,
          );
          const errorMsg = this.getErrorMessage(error);
          this.sendToWebView({
            type: 'error',
            data: { message: `Failed to open new chat tab: ${errorMsg}` },
          });
        }
        break;

      case 'cancelStreaming':
        // Handle cancel streaming request from webview
        // WebView からのストリーミング中断要求（Esc / 停止ボタン）を処理する。
        await this.handleCancelStreaming();
        break;

      case 'setApprovalMode':
        await this.handleSetApprovalMode(
          message.data as {
            modeId?: ApprovalModeValue;
          },
        );
        break;

      case 'setModel':
        await this.handleSetModel(
          message.data as {
            modelId?: string;
          },
        );
        break;

      default:
        logger.warn(
          '[SessionMessageHandler] Unknown message type:',
          message.type,
        );
        break;
    }
  }

  /**
   * Get current stream content
   *
   * 日本語
   * 現在蓄積中のストリーミング応答テキストを取得する。
   */
  getCurrentStreamContent(): string {
    return this.currentStreamContent;
  }

  /**
   * Append stream content
   *
   * 日本語
   * ストリーミング応答の断片（chunk）を追記する。
   * 【補足】MessageRouter.appendStreamContent() 経由で、エージェントから応答テキストが
   * 届くたびに呼ばれる。handleSendMessage() の送信完了後、蓄積結果を履歴に保存する。
   */
  appendStreamContent(chunk: string): void {
    this.currentStreamContent += chunk;
  }

  /**
   * Reset stream content
   *
   * 日本語
   * ストリーミング応答の蓄積をリセットする（新しいリクエストの開始時）。
   */
  resetStreamContent(): void {
    this.currentStreamContent = '';
  }

  // 【補足】メッセージ編集（editMessage）の前に、会話の現在の状態をコピーして保存しておく。
  // 編集処理の途中で失敗したとき restoreConversationSnapshot() で元に戻すためのバックアップ。
  //   1. ローカルの conversationStore にあれば、それをコピーして返す
  //      （messages 配列も各要素をスプレッドでコピーし、後の変更が影響しないようにする）
  //   2. 無ければ agentManager.getSessionMessages()（存在する場合のみ）で CLI 側の履歴を取得し、
  //      会話を再構築してストアにも保存する（タイトルは最初のユーザー発言、作成/更新日時は
  //      メッセージのタイムスタンプの最小/最大）
  // getSessionMessages を型アサーションで「あるかもしれないメソッド」として取り出しているのは、
  // 実装によっては存在しない可能性を考慮しているため【推測】。.call() で this を agentManager に固定する。
  private async captureConversationSnapshot(
    conversationId: string | null,
  ): Promise<Conversation | null> {
    if (!conversationId) return null;

    const conversation =
      await this.conversationStore.getConversation(conversationId);
    if (conversation) {
      return {
        ...conversation,
        messages: conversation.messages.map((message) => ({ ...message })),
      };
    }

    const getSessionMessages = (
      this.agentManager as {
        getSessionMessages?: (sessionId: string) => Promise<ChatMessage[]>;
      }
    ).getSessionMessages;
    if (!getSessionMessages) return null;

    const messages = await getSessionMessages.call(
      this.agentManager,
      conversationId,
    );
    if (messages.length === 0) return null;

    const timestamps = messages.map((message) => message.timestamp);
    const recoveredConversation: Conversation = {
      id: conversationId,
      title: messages.find((message) => message.role === 'user')?.content ?? '',
      messages: messages.map((message) => ({ ...message })),
      createdAt: Math.min(...timestamps),
      updatedAt: Math.max(...timestamps),
    };
    await this.conversationStore.upsertConversation(recoveredConversation);
    return recoveredConversation;
  }

  // 【補足】captureConversationSnapshot() で保存した状態に会話を戻し、
  // WebView に 'conversationLoaded'（restoreTranscript: true で画面のやり取りも復元させる）を送る。
  private async restoreConversationSnapshot(
    snapshot: Conversation | null,
  ): Promise<void> {
    if (!snapshot) return;

    const restored = await this.conversationStore.replaceMessages(
      snapshot.id,
      snapshot.messages,
    );
    if (!restored) {
      logger.warn(
        '[SessionMessageHandler] Failed to restore conversation snapshot; conversation not found:',
        snapshot.id,
      );
    }
    this.updateCurrentConversationId(snapshot.id);
    this.sendToWebView({
      type: 'conversationLoaded',
      data: { ...snapshot, restoreTranscript: true },
    });
  }

  /**
   * Monotonically increasing request counter used to tag streamStart/streamEnd
   * so the WebView can detect and discard stale events from previous requests.
   *
   * 日本語
   * streamStart/streamEnd に付ける単調増加のリクエストカウンター。
   * WebView が過去のリクエストからの古いイベントを見分けて捨てられるようにする。
   * 【補足】currentRequestId は現在進行中のリクエスト ID（'req-<連番>-<時刻>'）、
   * streamEndSent は同じリクエストに streamEnd を二重送信しないためのフラグ。
   */
  private requestCounter = 0;
  private currentRequestId: string | null = null;
  private streamEndSent = false;

  /**
   * Notify the webview that streaming has finished.
   * Includes the `requestId` so the webview can ignore stale events.
   * Guarded by `streamEndSent` to prevent duplicate streamEnd for the
   * same request (e.g. cancel handler + error handler both sending one).
   *
   * @param reason  Optional reason string (e.g. 'user_cancelled').
   * @param forRequestId  When provided, the call is scoped to a specific
   *   request invocation.  If a newer request has since overwritten
   *   `this.currentRequestId`, the call is silently dropped — this
   *   prevents a stale `handleSendMessage` invocation (resumed after
   *   cancellation) from emitting a streamEnd tagged as the newer request.
   *
   * 日本語
   * ストリーミングが終了したことを WebView に通知する。
   * WebView が古いイベントを無視できるよう `requestId` を含める。
   * `streamEndSent` で保護し、同じリクエストに対する streamEnd の重複
   * （例: キャンセル処理とエラー処理の両方が送る）を防ぐ。
   *
   * @param reason  任意の理由文字列（例: 'user_cancelled'）。
   * @param forRequestId  指定した場合、この呼び出しは特定のリクエストに限定される。
   *   その後に新しいリクエストが `this.currentRequestId` を上書きしていたら、何もせず捨てる。
   *   これにより、（キャンセル後に再開した）古い `handleSendMessage` 呼び出しが、
   *   新しいリクエストの ID 付きで streamEnd を送ってしまうのを防ぐ。
   * 【補足】具体例: リクエスト A を送信中にユーザーが停止し、すぐ B を送信。A の await が
   * 後から戻って sendStreamEnd(…, 'A') を呼んでも、currentRequestId は B なので無視される。
   * これが無いと、B の応答中なのに WebView が「終了」と判断して表示が崩れる。
   */
  private sendStreamEnd(reason?: string, forRequestId?: string): void {
    if (this.streamEndSent) {
      return;
    }
    // If the caller captured a request ID, only proceed when it still
    // matches the active request.  A mismatch means a newer request has
    // taken over the shared state; emitting now would incorrectly tag
    // the event with the newer request's ID.
    // 呼び出し元がリクエスト ID を控えている場合、それが現在のリクエストと一致するときだけ進む。
    // 不一致は新しいリクエストが共有状態を引き継いだことを意味し、ここで送ると
    // 新しいリクエストの ID を誤って付けてしまう。
    if (forRequestId && this.currentRequestId !== forRequestId) {
      return;
    }
    this.streamEndSent = true;

    const data: { timestamp: number; reason?: string; requestId?: string } = {
      timestamp: Date.now(),
    };

    if (reason) {
      data.reason = reason;
    }
    if (this.currentRequestId) {
      data.requestId = this.currentRequestId;
    }

    this.sendToWebView({
      type: 'streamEnd',
      data,
    });
  }

  /**
   * Prompt user to authenticate and invoke the registered auth handler/command.
   * Returns true if authentication was initiated.
   *
   * 日本語
   * ユーザーに認証を促し、登録済みの認証ハンドラー（無ければ認証コマンド）を起動する。
   * 認証を開始した場合は true を返す。
   * 【補足】VS Code 右下の警告通知に「Configure」ボタンを出す。閉じられたら false。
   */
  private async promptAuth(message: string): Promise<boolean> {
    const result = await vscode.window.showWarningMessage(message, 'Configure');
    if (result === 'Configure') {
      if (this.authHandler) {
        await this.authHandler();
      } else {
        await vscode.commands.executeCommand('qwen-code.auth');
      }
      return true;
    }
    return false;
  }

  /**
   * Prompt user to authenticate or view offline. Returns 'auth', 'offline', or 'dismiss'.
   * When configure is chosen, it triggers the auth handler/command.
   *
   * 日本語
   * 認証するかオフラインで閲覧するかをユーザーに尋ねる。'auth' / 'offline' / 'dismiss' を返す。
   * 「Configure」が選ばれた場合は認証ハンドラー（またはコマンド）を起動する。
   * 【補足】未接続のまま過去セッションを開こうとしたときなどに使い、「View Offline」なら
   * ローカルに保存された履歴だけを表示する。
   */
  private async promptAuthOrOffline(
    message: string,
  ): Promise<'auth' | 'offline' | 'dismiss'> {
    const selection = await vscode.window.showWarningMessage(
      message,
      'Configure',
      'View Offline',
    );

    if (selection === 'Configure') {
      if (this.authHandler) {
        await this.authHandler();
      } else {
        await vscode.commands.executeCommand('qwen-code.auth');
      }
      return 'auth';
    }
    if (selection === 'View Offline') {
      return 'offline';
    }
    return 'dismiss';
  }

  private getErrorMessage(error: unknown): string {
    return getErrorMessage(error);
  }

  // 【補足】エラーが「認証が必要」系（API キー未設定・期限切れ等）かを判定する。
  private shouldPromptAuth(error: unknown): boolean {
    return isAuthenticationRequiredError(error);
  }

  // 【補足】エクスポート対象セッションの作業ディレクトリ（cwd）を決める。
  // 会話履歴（transcript）は `~/.qwen/tmp/<cwd のハッシュ>/chats` に保存されるため、
  // CLI/daemon が使ったのと同じ綴りの cwd を渡さないと履歴が見つからない。
  //   1. セッション一覧から該当セッションの cwd が取れればそれを使う
  //   2. 取れなければ最初のワークスペースフォルダを realpath で正規化して使う
  //   3. ワークスペースが無ければ process.cwd()
  private async resolveSessionWorkingDir(sessionId: string): Promise<string> {
    try {
      const sessions = await this.agentManager.getSessionList();
      const match = sessions.find(
        (session) =>
          session.sessionId === sessionId || session.id === sessionId,
      );
      if (typeof match?.cwd === 'string' && match.cwd.length > 0) {
        return match.cwd;
      }
    } catch (error) {
      logger.warn(
        '[SessionMessageHandler] Failed to resolve export session cwd:',
        error,
      );
    }

    const fsPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!fsPath) return process.cwd();
    try {
      // `fs/promises` realpath is documented to use the same semantics as
      // `fs.realpath.native()`: it calls the realpath(3) binding directly, not
      // the JS component walker that `fs.realpath` uses and that echoes the
      // caller's casing on case-insensitive volumes (APFS/NTFS). That is the
      // spelling `canonicalizeWorkspace` in
      // packages/acp-bridge/src/workspacePaths.ts canonicalizes to, and the one
      // the transcript bucket is hashed from.
      // `fs/promises` の realpath は `fs.realpath.native()` と同じ動作と文書化されている:
      // realpath(3) のネイティブ実装を直接呼び、`fs.realpath` が使う JS 版の
      // パス要素走査（大文字小文字を区別しないボリューム（APFS/NTFS）で呼び出し側の
      // 綴りをそのまま返してしまう）は使わない。これは
      // packages/acp-bridge/src/workspacePaths.ts の `canonicalizeWorkspace` が正規化する
      // 綴りと同じであり、transcript の保存先バケットのハッシュ元にもなる綴りである。
      return await fsp.realpath(fsPath);
    } catch (error) {
      // A workspace folder that stops resolving while the window stays open
      // (deleted or renamed from a terminal, a removed worktree, an unmounted
      // volume, a dangling symlink) must not block the export. For a
      // non-symlinked folder whose spelling already matches the on-disk casing,
      // the raw spelling IS the canonical one, so the transcript bucket under
      // `~/.qwen/tmp/<getProjectHash(cwd)>/chats` still matches. The daemon
      // hashes the *canonicalized* workspace (packages/cli/src/serve/server.ts),
      // so two spellings do not: a case-variant on a case-insensitive volume
      // (`getProjectHash` lowercases only on win32) and any alias in a symlinked
      // folder that has stopped resolving both hash to a bucket the daemon never
      // wrote. There the export fails the way it did before this branch existed
      // — `loadSession` misses and `exportSessionToFile` throws "No active
      // session found to export." before it ever reaches the save dialog.
      // Only ENOENT falls back; EACCES/EIO/ELOOP keep propagating so transient
      // I/O failures are not hidden, matching `canonicalizeWorkspace` in
      // packages/acp-bridge/src/workspacePaths.ts.
      // ウィンドウを開いたままワークスペースフォルダが解決できなくなった場合
      // （ターミナルから削除・リネーム、worktree の削除、ボリュームのアンマウント、
      // リンク切れのシンボリックリンク）でも、エクスポートを止めてはいけない。
      // シンボリックリンクでなく、綴りがディスク上の大文字小文字と一致しているフォルダなら、
      // 生の綴りがそのまま正規形なので、`~/.qwen/tmp/<getProjectHash(cwd)>/chats` の
      // バケットは一致する。daemon は「正規化済み」のワークスペースをハッシュする
      // （packages/cli/src/serve/server.ts）ため、次の 2 つの綴りは一致しない:
      // 大文字小文字を区別しないボリューム上の大小違い（`getProjectHash` が小文字化するのは
      // win32 のみ）と、解決できなくなったシンボリックリンク配下の別名。どちらも daemon が
      // 書き込んでいないバケットのハッシュになる。その場合、エクスポートはこの分岐が無かった頃と
      // 同じように失敗する — `loadSession` が見つからず、`exportSessionToFile` が保存ダイアログに
      // 到達する前に "No active session found to export." を投げる。
      // ENOENT（存在しない）のときだけフォールバックする。EACCES/EIO/ELOOP は投げ直し、
      // 一時的な I/O 障害を隠さない。これは packages/acp-bridge/src/workspacePaths.ts の
      // `canonicalizeWorkspace` と同じ方針。
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return fsPath;
    }
  }

  // 【補足】'/export <形式>'（例: /export md）を実行し、セッションをファイルに書き出す。
  // 実処理は services/sessionExportService.ts の exportSessionToFile()（保存ダイアログを出す）。
  // 成功したらチャットに保存先リンク付きのメッセージを出し、'exportCompleted' も送る。
  private async handleExportCommand(
    format: SessionExportFormat,
    explicitSessionId?: string,
  ): Promise<void> {
    // Prefer the active ACP session id. The local conversation id may still be
    // a webview-only `conv_*` placeholder after starting a fresh session.
    // アクティブな ACP セッション ID を優先する。新しいセッションを開始した直後は、
    // ローカルの会話 ID がまだ WebView 専用の仮 ID（`conv_*`）のことがあるため。
    const sessionId =
      explicitSessionId ??
      this.agentManager.currentSessionId ??
      this.currentConversationId;
    if (!sessionId) {
      const errorMsg = 'No active session found to export.';
      this.sendToWebView({
        type: 'error',
        data: { message: errorMsg },
      });
      return;
    }

    try {
      const cwd = await this.resolveSessionWorkingDir(sessionId);
      const result = await exportSessionToFile({ sessionId, cwd, format });
      if (!result) {
        // User cancelled the save dialog
        // ユーザーが保存ダイアログをキャンセルした。
        return;
      }
      const formatLabel = format.toUpperCase();
      this.sendToWebView({
        type: 'message',
        data: {
          role: 'assistant',
          content: formatExportSuccessMessage(
            formatLabel,
            result.filename,
            result.uri.fsPath,
          ),
          timestamp: Date.now(),
          // Local confirmations never flow through ACP transcriptUpdate;
          // without localOnly the WebShell transcript renders them nowhere.
          // ローカルで作った確認メッセージは ACP の transcriptUpdate を通らないため、
          // localOnly を付けないと WebShell の transcript（会話表示）のどこにも描画されない。
          localOnly: true,
        },
      });
      this.sendToWebView({
        type: 'exportCompleted',
        data: {
          format: formatLabel,
          filename: result.filename,
          filePath: result.uri.fsPath,
        },
      });
    } catch (error) {
      const errorMsg = this.getErrorMessage(error);
      logger.error('[SessionMessageHandler] Failed to export session:', error);
      this.sendToWebView({
        type: 'error',
        data: { message: `Failed to export session: ${errorMsg}` },
      });
    }
  }

  // 【補足】WebShell UI からの 'exportSession' 要求を処理する。text を '/export ...' として解析し、
  // 形式が取れなければ何もしない。解析エラーは 'error' として WebView に通知する。
  private async handleWebShellExport(
    text: string,
    sessionId?: string,
  ): Promise<void> {
    try {
      const format = parseExportSlashCommand(text);
      if (!format) return;
      await this.handleExportCommand(format, sessionId);
    } catch (error) {
      this.sendToWebView({
        type: 'error',
        data: { message: this.getErrorMessage(error) },
      });
    }
  }

  /**
   * Handle send message request
   *
   * 日本語
   * メッセージ送信要求を処理する（このクラスで最も重要なメソッド）。
   * 【補足】処理の流れ:
   *   1. 空メッセージを無視。'/export' なら書き出し処理へ分岐して終了
   *   2. プロンプト組み立て: 添付コンテキスト（ファイルパス#開始行-終了行）を先頭に付け、
   *      画像添付を保存・置換し、インラインファイルを末尾に連結する
   *   3. 会話が無ければ conversationStore に新規作成
   *   4. 編集（editTargetTurnIndex 指定時）なら、スナップショットを取ってから
   *      ローカル履歴と CLI 側セッション履歴の両方を該当ターンまで巻き戻す
   *   5. 最初のメッセージなら会話タイトルを設定、ユーザー発言を保存して WebView に表示
   *   6. 未接続なら認証を促して終了。ACP セッションが無ければ作成
   *   7. requestId を採番して streamStart を送り、ユーザー発言（テキスト・画像）を
   *      transcript に反映してから agentManager.sendMessage() で送信（応答完了まで await）
   *   8. 応答テキストを履歴に保存して streamEnd。仮の会話 ID を ACP セッション ID に揃える
   *   9. エラー時: 編集の巻き戻しを復元し、キャンセル/セッション切れ/タイムアウト/その他で
   *      それぞれ異なる通知と streamEnd の reason を送る
   * @param text 入力テキスト
   * @param context 添付コンテキスト（ファイル・選択範囲・画像パス）
   * @param fileContext 送信時のアクティブファイル情報（表示用）
   * @param attachments 貼り付け画像など（base64 データ）
   * @param inlineFiles 内容ごと渡されたテキストファイル
   * @param editTargetTurnIndex 編集対象のユーザーターン番号（0 始まり。通常送信では undefined）
   */
  private async handleSendMessage(
    text: string,
    context?: Array<{
      type: string;
      name: string;
      value: string;
      startLine?: number;
      endLine?: number;
      isImage?: boolean;
    }>,
    fileContext?: {
      fileName: string;
      filePath: string;
      startLine?: number;
      endLine?: number;
    },
    attachments?: ImageAttachment[],
    inlineFiles?: InlineFilePayload[],
    editTargetTurnIndex?: number,
  ): Promise<void> {
    logger.log('[SessionMessageHandler] handleSendMessage called', {
      textLength: text.length,
      attachmentCount: attachments?.length ?? 0,
    });
    // Guard: do not process empty or whitespace-only messages.
    // This prevents ghost user-message bubbles when slash-command completions
    // or model-selector interactions clear the input but still trigger a submit.
    // ガード: 空または空白のみのメッセージは処理しない。
    // スラッシュコマンドの補完やモデル選択の操作が入力欄を空にしつつ送信を発火させた場合に、
    // 中身のないユーザー発言の吹き出しが出てしまうのを防ぐ。
    // 【補足】stripZeroWidthSpaces は入力欄のプレースホルダー用ゼロ幅スペースを除去する。
    const trimmedText = stripZeroWidthSpaces(text).trim();
    const hasAttachments = (attachments?.length ?? 0) > 0;
    const hasInlineFiles = (inlineFiles?.length ?? 0) > 0;
    if (!trimmedText && !hasAttachments && !hasInlineFiles) {
      logger.warn('[SessionMessageHandler] Ignoring empty message');
      return;
    }

    try {
      const exportFormat = parseExportSlashCommand(trimmedText);
      if (exportFormat) {
        await this.handleExportCommand(exportFormat);
        return;
      }
    } catch (error) {
      const errorMsg = this.getErrorMessage(error);
      this.sendToWebView({
        type: 'error',
        data: { message: errorMsg },
      });
      return;
    }

    // 【補足】displayText は画面・履歴に表示する文、promptText は LLM に送る文。
    // 添付コンテキストは promptText にだけ付ける（例: "/path/a.ts#10-20\n\n質問文"）。
    let displayText = trimmedText ? text : '';
    let promptText = text;
    if (context && context.length > 0) {
      const contextParts = context
        .map((ctx) => {
          if (ctx.startLine && ctx.endLine) {
            return `${ctx.value}#${ctx.startLine}${ctx.startLine !== ctx.endLine ? `-${ctx.endLine}` : ''}`;
          }
          return ctx.value;
        })
        .join('\n');

      promptText = `${contextParts}\n\n${text}`;
    }

    const {
      formattedText,
      displayText: updatedDisplayText,
      savedImageCount,
      promptImages,
    } = await processImageAttachments(promptText, attachments);
    // 【補足】processImageAttachments（webview/utils/imageHandler.ts）は貼り付け画像を一時ファイルに
    // 保存し、プロンプト用テキスト・表示用テキスト・保存できた枚数・送信する画像一覧を返す。
    // さらにコンテキストとして添付された画像ファイル（isImage）も、表示可能な形式なら画像として追加する。
    for (const ctx of context ?? []) {
      const mimeType = ctx.isImage
        ? getDisplayableImageMimeType(ctx.value)
        : undefined;
      if (mimeType) {
        promptImages.push({
          path: ctx.value,
          name: ctx.name,
          mimeType,
        });
      }
    }
    promptText = formattedText;
    promptText = appendInlineFiles(promptText, inlineFiles ?? []);
    displayText = updatedDisplayText;

    // 【補足】画像だけを送ろうとして 1 枚も保存できなかった場合は、空のメッセージを送らずにエラーにする。
    if (hasAttachments && !trimmedText && savedImageCount === 0) {
      const errorMsg =
        'Failed to attach the pasted image. Nothing was sent. Please paste the image again.';
      logger.warn('[SessionMessageHandler]', errorMsg);
      vscode.window.showErrorMessage(errorMsg);
      this.sendToWebView({
        type: 'error',
        data: { message: errorMsg },
      });
      return;
    }

    // Ensure we have an active conversation
    // アクティブな会話があることを保証する（無ければ作る）。
    if (!this.currentConversationId) {
      logger.log(
        '[SessionMessageHandler] No active conversation, creating one...',
      );
      try {
        const newConv = await this.conversationStore.createConversation();
        this.updateCurrentConversationId(newConv.id);
        // Carry the live ACP session id so this boundary re-pins the
        // transcript guard instead of re-opening the adopt-on-null window
        // to stale frames of the abandoned session on a first send.
        // 実行中の ACP セッション ID も一緒に渡し、この境界で transcript ガード（どのセッションの
        // 更新を表示するかの判定）を固定し直す。そうしないと最初の送信時に「ID 未設定なら
        // 採用する」状態に戻り、放棄した前のセッションの古い更新が表示されてしまう。
        this.sendToWebView({
          type: 'conversationLoaded',
          data: {
            ...newConv,
            ...(this.agentManager.currentSessionId
              ? { sessionId: this.agentManager.currentSessionId }
              : {}),
          },
        });
      } catch (error) {
        const errorMsg = `Failed to create conversation: ${this.getErrorMessage(error)}`;
        logger.error('[SessionMessageHandler]', errorMsg);
        vscode.window.showErrorMessage(errorMsg);
        this.sendToWebView({
          type: 'error',
          data: { message: errorMsg },
        });
        return;
      }
    }

    if (!this.currentConversationId) {
      const errorMsg =
        'Failed to create conversation. Please restart the extension.';
      logger.error('[SessionMessageHandler]', errorMsg);
      vscode.window.showErrorMessage(errorMsg);
      this.sendToWebView({
        type: 'error',
        data: { message: errorMsg },
      });
      return;
    }

    // 【補足】メッセージ編集用の状態。途中で失敗したときに「どこまで変更したか」を見て
    // 必要な分だけ元に戻す（簡易的なトランザクションのロールバック）。
    // - editRestoreSnapshot: ローカル会話のバックアップ
    // - editStoreMutationApplied: ローカル会話の切り詰めを実施済みか
    // - editAcpMutationApplied / editAcpHistorySnapshot: CLI 側セッションの巻き戻しを
    //   実施済みか、およびその前の履歴
    let editRestoreSnapshot: Conversation | null = null;
    let editStoreMutationApplied = false;
    let editAcpMutationApplied = false;
    let editAcpHistorySnapshot: unknown[] | null = null;

    if (editTargetTurnIndex !== undefined) {
      if (!Number.isInteger(editTargetTurnIndex) || editTargetTurnIndex < 0) {
        this.sendToWebView({
          type: 'error',
          data: { message: 'Invalid message edit target.' },
        });
        return;
      }
      if (!this.agentManager.isConnected) {
        await this.promptAuth(
          'You need to configure your provider to use Qwen Code.',
        );
        return;
      }

      try {
        editRestoreSnapshot = await this.captureConversationSnapshot(
          this.currentConversationId,
        );
        if (editRestoreSnapshot) {
          const truncated = await this.conversationStore.truncateFromUserTurn(
            this.currentConversationId,
            editTargetTurnIndex,
          );
          if (!truncated) {
            throw new Error('Conversation not found for edit target.');
          }
          editStoreMutationApplied = true;
        }

        // 【補足】CLI（ACP）側のセッション履歴も同じターンまで巻き戻す。
        // 戻り値の historyBeforeRewind を控えておき、失敗時に restoreSessionHistory() で戻す。
        const rewindResult =
          await this.agentManager.rewindSession(editTargetTurnIndex);
        editAcpHistorySnapshot = rewindResult?.historyBeforeRewind ?? null;
        editAcpMutationApplied = true;
        const retainedConversation =
          await this.conversationStore.getConversation(
            this.currentConversationId,
          );
        this.sendToWebView({
          type: 'conversationRewound',
          data: {
            targetTurnIndex: editTargetTurnIndex,
            sessionId: this.agentManager.currentSessionId,
            messages: retainedConversation?.messages ?? [],
          },
        });
      } catch (error) {
        if (editAcpMutationApplied && editAcpHistorySnapshot) {
          await this.agentManager.restoreSessionHistory(editAcpHistorySnapshot);
        }
        if (editStoreMutationApplied) {
          await this.restoreConversationSnapshot(editRestoreSnapshot);
        }
        const errorMsg = this.getErrorMessage(error);
        vscode.window.showErrorMessage(`Failed to edit message: ${errorMsg}`);
        this.sendToWebView({ type: 'error', data: { message: errorMsg } });
        return;
      }
    }

    // Check if this is the first message
    // 最初のメッセージかを確認する（編集時はターン 0 を編集しているかで判定）。
    let isFirstMessage = false;
    if (editTargetTurnIndex !== undefined) {
      isFirstMessage = editTargetTurnIndex === 0;
    } else {
      try {
        const conversation = await this.conversationStore.getConversation(
          this.currentConversationId,
        );
        isFirstMessage = !conversation || conversation.messages.length === 0;
      } catch (error) {
        logger.error(
          '[SessionMessageHandler] Failed to check conversation:',
          error,
        );
      }
    }

    // Generate title for first message, but only if it hasn't been set yet
    // 最初のメッセージからタイトルを生成する。ただしまだ設定していない場合のみ
    // （最初の発言を編集した場合は付け直す）。
    if (isFirstMessage && (!this.isTitleSet || editTargetTurnIndex === 0)) {
      this.sendToWebView({
        type: 'sessionTitleUpdated',
        data: {
          sessionId: this.currentConversationId,
          title: displayText,
        },
      });
      this.isTitleSet = true; // Mark title as set （タイトル設定済みにする）
    }

    // Save user message
    // ユーザーのメッセージを保存する（失敗したら編集の巻き戻しを元に戻して中断）。
    const userMessage: ChatMessage = {
      role: 'user',
      content: displayText,
      timestamp: Date.now(),
    };

    try {
      await this.conversationStore.addMessage(
        this.currentConversationId,
        userMessage,
      );
    } catch (error) {
      logger.error(
        '[SessionMessageHandler] Failed to save user message:',
        error,
      );

      if (editAcpMutationApplied && editAcpHistorySnapshot) {
        await this.agentManager.restoreSessionHistory(editAcpHistorySnapshot);
      }
      if (editStoreMutationApplied) {
        await this.restoreConversationSnapshot(editRestoreSnapshot);
      }

      const errorMsg = this.getErrorMessage(error);
      vscode.window.showErrorMessage(
        `${editTargetTurnIndex === undefined ? 'Failed to send' : 'Failed to edit'} message: ${errorMsg}`,
      );
      this.sendToWebView({
        type: 'error',
        data: { message: errorMsg },
      });
      return;
    }

    this.sendToWebView({
      type: 'message',
      data: { ...userMessage, fileContext },
    });

    // Check if agent is connected
    // エージェント（Qwen CLI）に接続済みか確認する。
    if (!this.agentManager.isConnected) {
      logger.warn('[SessionMessageHandler] Agent not connected');

      // The send aborts before the transcript echo runs, so the user's own
      // message would render nowhere; re-surface it as a local notice. The
      // eager copy above is intentionally untagged because on successful
      // sends the live transcript renders the prompt and a tagged copy here
      // would double-render it.
      // 送信は transcript へのエコー処理より前に中断されるため、ユーザー自身のメッセージが
      // どこにも表示されない。そこでローカル通知として改めて表示する。上で先に送った
      // コピーにあえてタグを付けていないのは、送信成功時には実際の transcript がプロンプトを
      // 描画するので、タグ付きのコピーがあると二重に表示されてしまうため。
      this.sendToWebView({
        type: 'message',
        data: { ...userMessage, localOnly: true },
      });

      // Show non-modal notification with Configure button
      // 「Configure」ボタン付きの非モーダル通知を表示する。
      await this.promptAuth(
        'You need to configure your provider to use Qwen Code.',
      );
      return;
    }

    // Ensure an ACP session exists before sending prompt
    // プロンプト送信前に ACP セッションが存在することを保証する（無ければワークスペースを
    // 作業ディレクトリとして新規作成）。
    if (!this.agentManager.currentSessionId) {
      try {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        const workingDir = workspaceFolder?.uri.fsPath || process.cwd();
        await this.agentManager.createNewSession(workingDir);
      } catch (createErr) {
        logger.error(
          '[SessionMessageHandler] Failed to create session before sending message:',
          createErr,
        );
        // Aborted before the transcript echo runs; re-surface the user's
        // own message as a local notice (see the not-connected branch).
        // transcript へのエコー前に中断したので、ユーザー自身のメッセージをローカル通知として
        // 表示し直す（未接続時の分岐を参照）。
        this.sendToWebView({
          type: 'message',
          data: { ...userMessage, localOnly: true },
        });
        const errorMsg = this.getErrorMessage(createErr);
        if (this.shouldPromptAuth(createErr)) {
          await this.promptAuth(
            'Your session has expired or is invalid. Please configure your provider to continue using Qwen Code.',
          );
          return;
        }
        vscode.window.showErrorMessage(`Failed to create session: ${errorMsg}`);
        return;
      }
    }

    // Send to agent
    //
    // Generate a unique requestId so the webview can correlate
    // streamStart/streamEnd and discard stale events.
    // エージェントへ送信する。
    //
    // 一意な requestId を生成し、WebView が streamStart/streamEnd を対応づけて
    // 古いイベントを捨てられるようにする。
    this.requestCounter += 1;
    this.currentRequestId = `req-${this.requestCounter}-${Date.now()}`;
    this.streamEndSent = false;

    // Capture locally so that if a newer handleSendMessage() overwrites
    // the shared fields while we are awaiting, our sendStreamEnd calls
    // will detect the mismatch and silently no-op instead of emitting
    // a streamEnd tagged with the newer request's ID.
    // ローカル変数に控えておく。await 中に新しい handleSendMessage() が共有フィールドを
    // 上書きしても、こちらの sendStreamEnd 呼び出しは不一致を検出して何もしない。
    // 新しいリクエストの ID 付きで streamEnd を送ってしまうことはない。
    const myRequestId = this.currentRequestId;

    try {
      this.resetStreamContent();

      this.sendToWebView({
        type: 'streamStart',
        data: {
          timestamp: Date.now(),
          requestId: myRequestId,
        },
      });

      // The companion's direct stdio ACP channel never receives a
      // user_message_chunk for an interactive prompt, so echo the user's
      // own turn into the transcript timeline (mirrors the daemon-bridge
      // echo on the SSE bus). Posted before the prompt is dispatched so
      // the user block renders ahead of this turn's assistant frames.
      // 拡張と CLI を直接つなぐ stdio の ACP チャネルでは、対話入力のプロンプトについて
      // user_message_chunk が届かない。そこでユーザー自身の発言を transcript のタイムラインに
      // エコーする（SSE バス上の daemon-bridge のエコーと同じ動き）。プロンプト送信前に
      // 投げるので、ユーザーの発言ブロックがこのターンのアシスタント応答より先に描画される。
      const transcriptEchoSessionId = this.agentManager.currentSessionId;
      const transcriptDisplayText =
        splitMessageContentForImages(displayText).text;
      if (transcriptEchoSessionId && transcriptDisplayText) {
        this.sendToWebView({
          type: 'transcriptUpdate',
          data: {
            sessionId: transcriptEchoSessionId,
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: transcriptDisplayText },
            },
          },
        });
      }
      // The prompt carries attached images as ACP `resource_link` blocks,
      // which the transcript reducer cannot render (no inline data). Echo
      // each saved image back as an inline `user_message_chunk` image part
      // (the daemon-echo content shape) so pasted/attached pictures render
      // in the WebShell transcript timeline alongside the prompt text.
      // プロンプトは添付画像を ACP の `resource_link` ブロック（ファイルへの参照）として運ぶが、
      // transcript の reducer はそれを描画できない（インラインのデータが無い）。そこで保存済みの
      // 各画像をインラインの `user_message_chunk` 画像パート（daemon のエコーと同じ形）として
      // エコーし、貼り付け/添付した画像がプロンプト本文と一緒に WebShell の会話表示に出るようにする。
      if (transcriptEchoSessionId && promptImages.length > 0) {
        for (const image of promptImages) {
          const imageData = await this.readPromptImageAsBase64(image.path);
          if (imageData === null) {
            continue;
          }
          this.sendToWebView({
            type: 'transcriptUpdate',
            data: {
              sessionId: transcriptEchoSessionId,
              update: {
                sessionUpdate: 'user_message_chunk',
                content: {
                  type: 'image',
                  data: imageData,
                  mimeType: image.mimeType,
                },
              },
            },
          });
        }
      }

      // 【補足】ここで実際に CLI へプロンプトを送る。buildPromptBlocks はテキストと画像を
      // ACP のコンテンツブロック配列に変換する。この await はエージェントのターン
      // （ツール実行を含む）が終わるまで戻らず、その間の応答は別経路で WebView に流れる。
      await this.agentManager.sendMessage(
        buildPromptBlocks(promptText, promptImages),
        { submittedPrompt: text },
      );

      // Save assistant message
      // アシスタントの応答（ストリーミングで蓄積したテキスト）を保存する。
      if (this.currentStreamContent && this.currentConversationId) {
        const assistantMessage: ChatMessage = {
          role: 'assistant',
          content: this.currentStreamContent,
          timestamp: Date.now(),
        };
        await this.conversationStore.addMessage(
          this.currentConversationId,
          assistantMessage,
        );
      }

      this.sendStreamEnd(undefined, myRequestId);

      // After first message, sync ACP session ID to webview for session list highlighting
      // 最初のメッセージの後、セッション一覧でハイライトできるよう ACP セッション ID を WebView に同期する。
      // 【補足】ローカルで仮に作った会話 ID（conv_*）を、CLI が発行した本物のセッション ID に
      // 付け替え（renameConversationId）、以後はその ID で管理する。
      const acpSessionId = this.agentManager.currentSessionId;
      if (acpSessionId && acpSessionId !== this.currentConversationId) {
        const previousConversationId = this.currentConversationId;
        if (previousConversationId) {
          const renamed = await this.conversationStore.renameConversationId(
            previousConversationId,
            acpSessionId,
          );
          if (!renamed) {
            logger.warn(
              '[SessionMessageHandler] Failed to align conversation store with ACP session id:',
              previousConversationId,
              acpSessionId,
            );
            return;
          }
        }
        this.updateCurrentConversationId(acpSessionId);
        this.sendToWebView({
          type: 'sessionTitleUpdated',
          data: {
            sessionId: acpSessionId,
            title:
              displayText.substring(0, 50) +
              (displayText.length > 50 ? '...' : ''),
          },
        });
      }
    } catch (error) {
      logger.error('[SessionMessageHandler] Error sending message:', error);

      if (editAcpMutationApplied && editAcpHistorySnapshot) {
        await this.agentManager.restoreSessionHistory(editAcpHistorySnapshot);
      }
      if (editStoreMutationApplied) {
        await this.restoreConversationSnapshot(editRestoreSnapshot);
      }

      const err = error as unknown as Error;
      // Safely convert error to string
      // エラーを安全に文字列化する。
      const errorMsg = this.getErrorMessage(error);
      const lower = errorMsg.toLowerCase();

      // Suppress user-cancelled/aborted errors (ESC/Stop button)
      // ユーザーによるキャンセル/中断（Esc や停止ボタン）由来のエラーは通知しない。
      // 【補足】エラーの型だけでは判別できない場合があるため、メッセージ文字列にも
      // 'abort' / 'cancel' などが含まれるかで判定している。
      const isAbortLike =
        (err && (err as Error).name === 'AbortError') ||
        lower.includes('abort') ||
        lower.includes('aborted') ||
        lower.includes('request was aborted') ||
        lower.includes('canceled') ||
        lower.includes('cancelled') ||
        lower.includes('user_cancelled');

      if (isAbortLike) {
        // Do not show VS Code error popup for intentional cancellations.
        // Ensure the webview knows the stream ended due to user action.
        // 意図的なキャンセルでは VS Code のエラーポップアップを出さない。
        // ユーザー操作でストリームが終わったことを WebView に確実に伝える。
        this.sendStreamEnd('user_cancelled', myRequestId);
        return;
      }
      // Check for session not found error and handle it appropriately
      // 「セッションが見つからない」エラー（または認証エラー）を確認し、適切に処理する。
      if (
        errorMsg.includes('Session not found') ||
        this.shouldPromptAuth(error)
      ) {
        // Show a more user-friendly error message for expired sessions
        // 期限切れセッションには、より分かりやすいエラーメッセージを表示する。
        await this.promptAuth(
          'Your session has expired or is invalid. Please configure your provider to continue using Qwen Code.',
        );

        // Send a specific error to the webview for better UI handling
        // UI 側で適切に扱えるよう、専用のエラー種別（sessionExpired）を WebView に送る。
        this.sendToWebView({
          type: 'sessionExpired',
          data: { message: 'Session expired. Please authenticate again.' },
        });
        this.sendStreamEnd('session_expired', myRequestId);
      } else {
        const isTimeoutError =
          lower.includes('timeout') || lower.includes('timed out');
        if (isTimeoutError) {
          // Note: session_prompt no longer has a timeout, so this should rarely occur
          // This path may still be hit for other methods (initialize, etc.) or network-level timeouts
          // 注: session_prompt にはもうタイムアウトが無いので、ここに来ることはまれ。
          // ただし他のメソッド（initialize 等）やネットワークレベルのタイムアウトでは通りうる。
          logger.warn(
            '[SessionMessageHandler] Request timed out; suppressing popup',
          );

          const timeoutMessage: ChatMessage = {
            role: 'assistant',
            content:
              'Request timed out. This may be due to a network issue. Please try again.',
            timestamp: Date.now(),
          };

          // Send a timeout message to the WebView. The popup is suppressed on
          // this path, so this notice is the only user feedback; tag it
          // localOnly or the WebShell transcript renders it nowhere.
          // タイムアウトのメッセージを WebView に送る。この経路ではポップアップを出さないので、
          // この通知がユーザーへの唯一のフィードバックになる。localOnly を付けないと
          // WebShell の transcript のどこにも表示されない。
          this.sendToWebView({
            type: 'message',
            data: { ...timeoutMessage, localOnly: true },
          });
          this.sendStreamEnd('timeout', myRequestId);
        } else {
          // Handling of Non-Timeout Errors
          // タイムアウト以外のエラーの処理（ポップアップ + WebView へのエラー通知）。
          vscode.window.showErrorMessage(`Error sending message: ${errorMsg}`);
          this.sendToWebView({
            type: 'error',
            data: { message: errorMsg },
          });
          this.sendStreamEnd('error', myRequestId);
        }
      }
    }
  }

  /**
   * Read a saved prompt image back from disk as base64 so the transcript
   * echo can carry it as inline data (the ACP `resource_link` form used in
   * the prompt has no inline payload the transcript reducer can render).
   * Returns `null` when the file is unreadable so the echo degrades to the
   * text-only turn instead of failing the send.
   *
   * 日本語
   * 保存済みのプロンプト画像をディスクから base64 として読み戻し、transcript へのエコーで
   * インラインデータとして運べるようにする（プロンプトで使う ACP の `resource_link` 形式には、
   * transcript の reducer が描画できるインラインのデータが無い）。
   * ファイルが読めない場合は `null` を返し、送信を失敗させずにテキストだけのターンとして表示させる。
   * 【補足】MAX_IMAGE_SIZE を超える画像も null（巨大な base64 を WebView に送らないため）。
   */
  private async readPromptImageAsBase64(
    imagePath: string,
  ): Promise<string | null> {
    try {
      const { size } = await fsp.stat(imagePath);
      if (size > MAX_IMAGE_SIZE) {
        logger.warn(
          '[SessionMessageHandler] Skipping oversized image for transcript echo:',
          imagePath,
          size,
        );
        return null;
      }
      const buffer = await fsp.readFile(imagePath);
      return buffer.toString('base64');
    } catch (error) {
      logger.warn(
        '[SessionMessageHandler] Failed to read image for transcript echo:',
        imagePath,
        error,
      );
      return null;
    }
  }

  /**
   * Handle new Qwen session request
   *
   * 日本語
   * 新しい Qwen セッションの作成要求を処理する。
   * 【補足】未接続なら認証を促し、forceNew: true で CLI に新規セッションを作らせる。
   * ローカルの会話 ID は null に戻し（最初の送信時に改めて作成される）、
   * WebView には 'conversationCleared' を送って画面をクリアさせる。
   */
  private async handleNewQwenSession(): Promise<void> {
    try {
      logger.log('[SessionMessageHandler] Creating new Qwen session...');

      // Ensure connection (auth) before creating a new session
      // 新しいセッションを作る前に接続（認証）済みであることを保証する。
      if (!this.agentManager.isConnected) {
        const proceeded = await this.promptAuth(
          'You need to configure your provider before creating a new session.',
        );
        if (!proceeded) {
          return;
        }
      }

      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      const workingDir = workspaceFolder?.uri.fsPath || process.cwd();

      await this.agentManager.createNewSession(workingDir, { forceNew: true });
      this.updateCurrentConversationId(null);

      // Publish the fresh ACP session id with the boundary so the
      // transcript guard drops trailing frames from the abandoned session
      // (which may still be streaming) instead of adopting them into the
      // new conversation.
      // 新しい ACP セッション ID を境界とともに通知する。これにより transcript ガードが、
      // 放棄した前のセッションから（まだストリーミング中かもしれない）遅れて届く更新を、
      // 新しい会話に取り込まずに捨てられる。
      this.sendToWebView({
        type: 'conversationCleared',
        data: {
          ...(this.agentManager.currentSessionId
            ? { sessionId: this.agentManager.currentSessionId }
            : {}),
        },
      });

      // Reset title flag when creating a new session
      // 新しいセッションを作ったのでタイトル設定済みフラグをリセットする。
      this.isTitleSet = false;
    } catch (error) {
      logger.error(
        '[SessionMessageHandler] Failed to create new session:',
        error,
      );

      // Safely convert error to string
      // エラーを安全に文字列化する。
      const errorMsg = this.getErrorMessage(error);
      // Check for authentication/session expiration errors
      // 認証エラー/セッション期限切れのエラーかを確認する。
      if (this.shouldPromptAuth(error)) {
        // Show a more user-friendly error message for expired sessions
        // 期限切れセッションには、より分かりやすいエラーメッセージを表示する。
        await this.promptAuth(
          'Your session has expired or is invalid. Please configure your provider to create a new session.',
        );

        // Send a specific error to the webview for better UI handling
        // UI 側で適切に扱えるよう、専用のエラー種別（sessionExpired）を WebView に送る。
        this.sendToWebView({
          type: 'sessionExpired',
          data: { message: 'Session expired. Please authenticate again.' },
        });
      } else {
        this.sendToWebView({
          type: 'error',
          data: { message: `Failed to create new session: ${errorMsg}` },
        });
      }
    }
  }

  /**
   * Handle switch Qwen session request
   *
   * 日本語
   * 別の Qwen セッションへの切り替え要求を処理する（セッション一覧で選んだとき）。
   * 【補足】処理の流れ:
   *   1. 未接続なら「認証する / オフラインで見る」を選ばせる。オフラインならローカルの
   *      履歴だけを表示して終了
   *   2. セッション一覧から対象の詳細（cwd 等）を取得
   *   3. 画面を空にしてから ACP の session/load で読み込む。履歴は load の戻り値ではなく
   *      session/update 通知として再生され、WebView に追記されていく
   *   4. 読み込み失敗時（フォールバック）: ローカル履歴を表示しつつ、接続中なら新しい
   *      ACP セッションを作って会話を続けられるようにする。未接続ならオフライン表示のみ
   * 'sessionLoadComplete' は WebView の「読み込み中」表示を解除する合図。
   */
  private async handleSwitchQwenSession(sessionId: string): Promise<void> {
    try {
      logger.log('[SessionMessageHandler] Switching to session:', sessionId);

      // If not connected yet, offer to authenticate or view offline
      // まだ未接続なら、認証するかオフラインで見るかを選ばせる。
      if (!this.agentManager.isConnected) {
        const choice = await this.promptAuthOrOffline(
          'You are not authenticated. Configure your provider to fully restore this session, or view it offline.',
        );

        if (choice === 'offline') {
          // Show messages from local cache only
          // ローカルキャッシュのメッセージだけを表示する。
          const messages =
            await this.agentManager.getSessionMessages(sessionId);
          this.updateCurrentConversationId(sessionId);
          this.sendToWebView({
            type: 'qwenSessionSwitched',
            data: { sessionId, messages },
          });
          this.sendToWebView({
            type: 'sessionLoadComplete',
            data: { sessionId },
          });
          vscode.window.showInformationMessage(
            'Showing cached session content. Configure your provider to interact with the AI.',
          );
          return;
        } else if (choice !== 'auth') {
          // User dismissed; clear loading state
          // ユーザーが閉じた。読み込み中状態を解除する。
          this.sendToWebView({
            type: 'sessionLoadComplete',
            data: { sessionId },
          });
          return;
        }
      }

      // Get session details (includes cwd and filePath when using ACP)
      // セッションの詳細を取得する（ACP 使用時は cwd と filePath を含む）。
      let sessionDetails: Record<string, unknown> | null = null;
      try {
        const allSessions = await this.agentManager.getSessionList();
        sessionDetails =
          allSessions.find(
            (s: { id?: string; sessionId?: string }) =>
              s.id === sessionId || s.sessionId === sessionId,
          ) || null;
      } catch (err) {
        logger.log(
          '[SessionMessageHandler] Could not get session details:',
          err,
        );
      }

      const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
      const workingDir = workspaceFolder?.uri.fsPath || process.cwd();

      // Try to load session via ACP (now we should be connected)
      // ACP 経由でセッションを読み込む（この時点では接続済みのはず）。
      try {
        // Set current id and clear UI first so replayed updates append afterwards
        // 先に現在の ID を設定して UI をクリアし、再生される更新がその後ろに追記されるようにする。
        this.updateCurrentConversationId(sessionId);
        this.sendToWebView({
          type: 'qwenSessionSwitched',
          data: { sessionId, messages: [], session: sessionDetails },
        });

        const loadResponse = await this.agentManager.loadSessionViaAcp(
          sessionId,
          (sessionDetails?.cwd as string | undefined) || undefined,
        );
        logger.log(
          '[SessionMessageHandler] session/load succeeded (per ACP spec result is null; actual history comes via session/update):',
          loadResponse,
        );

        // Reset title flag when switching sessions
        // セッションを切り替えたのでタイトル設定済みフラグをリセットする。
        this.isTitleSet = false;

        // Notify webview that session history has finished loading
        // セッション履歴の読み込みが完了したことを WebView に通知する。
        this.sendToWebView({
          type: 'sessionLoadComplete',
          data: { sessionId },
        });

        // Successfully loaded session, return early to avoid fallback logic
        // セッションの読み込みに成功したので、フォールバック処理を避けるためここで return する。
        return;
      } catch (loadError) {
        logger.warn(
          '[SessionMessageHandler] session/load failed, using fallback:',
          loadError,
        );

        // Check for authentication/session expiration errors
        // 認証エラー/セッション期限切れのエラーかを確認する。
        if (this.shouldPromptAuth(loadError)) {
          // Show a more user-friendly error message for expired sessions
          // 期限切れセッションには、より分かりやすいエラーメッセージを表示する。
          await this.promptAuth(
            'Your session has expired or is invalid. Please configure your provider to switch sessions.',
          );

          // Send a specific error to the webview for better UI handling
          // UI 側で適切に扱えるよう、専用のエラー種別（sessionExpired）を WebView に送る。
          this.sendToWebView({
            type: 'sessionExpired',
            data: { message: 'Session expired. Please authenticate again.' },
          });
          return;
        }

        // Fallback: create new session
        // フォールバック: 新しいセッションを作る（表示用の履歴はローカルから取得）。
        const messages = await this.agentManager.getSessionMessages(sessionId);

        // If we are connected, try to create a fresh ACP session so user can interact
        // 接続中なら新しい ACP セッションを作り、ユーザーが対話を続けられるようにする。
        if (this.agentManager.isConnected) {
          try {
            await this.agentManager.createNewSession(workingDir, {
              forceNew: true,
            });

            // Keep the viewed session identity aligned with what the webview sees
            // (the archived sessionId). The live ACP session lives on
            // agentManager.currentSessionId; the sync-on-first-message path
            // (see streamEnd handler) will flip both sides to the ACP id once
            // the user actually sends a message. Setting currentConversationId
            // to the new ACP id here would desync the backend from the webview
            // and cause rename/delete/title-update flows to target the wrong
            // session during the fallback window.
            // 表示中のセッションの識別子は WebView が見ているもの（保存済みの sessionId）に
            // 揃えておく。実際に動いている ACP セッションは agentManager.currentSessionId にある。
            // ユーザーが実際にメッセージを送ると、最初の送信時の同期処理（streamEnd 処理を参照）が
            // 両方を ACP の ID に切り替える。ここで currentConversationId を新しい ACP の ID にすると、
            // バックエンドと WebView の認識がずれ、フォールバック中の名前変更・削除・タイトル更新が
            // 別のセッションを対象にしてしまう。
            this.updateCurrentConversationId(sessionId);

            this.sendToWebView({
              type: 'qwenSessionSwitched',
              data: {
                sessionId,
                messages,
                session: sessionDetails,
                // The fallback created a fresh ACP session whose live
                // transcript frames carry the new id, not the archived one.
                // Publish it so the transcript filter adopts the session
                // that will actually stream instead of dropping every live
                // frame.
                // フォールバックで新しく作った ACP セッションの transcript 更新には、保存済みの ID では
                // なく新しい ID が付いている。それを通知し、transcript フィルターが実際にストリーミング
                // するセッションを採用するようにする（そうしないとライブの更新がすべて捨てられる）。
                liveSessionId: this.agentManager.currentSessionId ?? undefined,
              },
            });
            this.sendToWebView({
              type: 'sessionLoadComplete',
              data: { sessionId },
            });

            // Only show the cache warning if we actually fell back to local cache
            // and didn't successfully load via ACP
            // Check if we truly fell back by checking if loadError is not null/undefined
            // and if it's not a successful response that looks like an error
            // 本当にローカルキャッシュにフォールバックし、ACP での読み込みに成功しなかった場合だけ
            // キャッシュの警告を出す。loadError が null/undefined でなく、かつエラーのように見える
            // 成功応答（result を持つ）でないことで、本当にフォールバックしたかを確認する。
            if (
              loadError &&
              typeof loadError === 'object' &&
              !('result' in loadError)
            ) {
              vscode.window.showWarningMessage(
                'Session restored from local cache. Some context may be incomplete.',
              );
            }
          } catch (createError) {
            logger.error(
              '[SessionMessageHandler] Failed to create session:',
              createError,
            );

            // Check for authentication/session expiration errors in session creation
            // セッション作成時の認証エラー/期限切れを確認する。
            if (this.shouldPromptAuth(createError)) {
              // Show a more user-friendly error message for expired sessions
              // 期限切れセッションには、より分かりやすいエラーメッセージを表示する。
              await this.promptAuth(
                'Your session has expired or is invalid. Please configure your provider to switch sessions.',
              );

              // Send a specific error to the webview for better UI handling
              // UI 側で適切に扱えるよう、専用のエラー種別（sessionExpired）を WebView に送る。
              this.sendToWebView({
                type: 'sessionExpired',
                data: {
                  message: 'Session expired. Please authenticate again.',
                },
              });
              return;
            }

            throw createError;
          }
        } else {
          // Offline view only
          // オフライン表示のみ（未接続のため AI とは対話できない）。
          this.updateCurrentConversationId(sessionId);
          this.sendToWebView({
            type: 'qwenSessionSwitched',
            data: { sessionId, messages, session: sessionDetails },
          });
          this.sendToWebView({
            type: 'sessionLoadComplete',
            data: { sessionId },
          });
          vscode.window.showWarningMessage(
            'Showing cached session content. Configure your provider to interact with the AI.',
          );
        }
      }
    } catch (error) {
      logger.error('[SessionMessageHandler] Failed to switch session:', error);

      // Safely convert error to string
      // エラーを安全に文字列化する。
      const errorMsg = this.getErrorMessage(error);
      // Check for authentication/session expiration errors
      // 認証エラー/セッション期限切れのエラーかを確認する。
      if (this.shouldPromptAuth(error)) {
        // Show a more user-friendly error message for expired sessions
        // 期限切れセッションには、より分かりやすいエラーメッセージを表示する。
        await this.promptAuth(
          'Your session has expired or is invalid. Please configure your provider to switch sessions.',
        );

        // Send a specific error to the webview for better UI handling
        // UI 側で適切に扱えるよう、専用のエラー種別（sessionExpired）を WebView に送る。
        this.sendToWebView({
          type: 'sessionExpired',
          data: { message: 'Session expired. Please authenticate again.' },
        });
      } else {
        this.sendToWebView({
          type: 'error',
          data: { message: `Failed to switch session: ${errorMsg}` },
        });
      }
    }
  }

  /**
   * Handle get Qwen sessions request
   *
   * 日本語
   * Qwen セッション一覧の取得要求を処理する。
   * 【補足】cursor（ページング位置）付きなら追加読み込み（append: true）として扱い、
   * WebView は既存の一覧の後ろに足す。cursor 無しは先頭ページの取り直し。
   */
  private async handleGetQwenSessions(
    cursor?: number | string,
    size?: number,
  ): Promise<void> {
    try {
      // Paged when possible; falls back to full list if ACP not supported
      // 可能ならページ単位で取得する。ACP が対応していなければ全件取得にフォールバックする。
      const page = await this.agentManager.getSessionListPaged({
        cursor,
        size,
      });
      const append = cursor !== undefined && cursor !== '';
      this.sendToWebView({
        type: 'qwenSessionList',
        data: {
          sessions: page.sessions,
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
          append,
        },
      });
    } catch (error) {
      logger.error('[SessionMessageHandler] Failed to get sessions:', error);

      // Safely convert error to string
      // エラーを安全に文字列化する。
      const errorMsg = this.getErrorMessage(error);
      // Check for authentication/session expiration errors
      // 認証エラー/セッション期限切れのエラーかを確認する。
      if (this.shouldPromptAuth(error)) {
        // Show a more user-friendly error message for expired sessions
        // 期限切れセッションには、より分かりやすいエラーメッセージを表示する。
        await this.promptAuth(
          'Your session has expired or is invalid. Please configure your provider to view sessions.',
        );

        // Send a specific error to the webview for better UI handling
        // UI 側で適切に扱えるよう、専用のエラー種別（sessionExpired）を WebView に送る。
        this.sendToWebView({
          type: 'sessionExpired',
          data: { message: 'Session expired. Please authenticate again.' },
        });
      } else {
        this.sendToWebView({
          type: 'error',
          data: { message: `Failed to get sessions: ${errorMsg}` },
        });
      }
    }
  }

  /**
   * Handle cancel streaming request
   *
   * 日本語
   * ストリーミングの中断要求を処理する。
   * 【補足】CLI に現在のプロンプトのキャンセルを依頼し、成否にかかわらず
   * streamEnd（reason: 'user_cancelled'）を送って WebView の「応答中」表示を確実に終わらせる。
   * 中断された handleSendMessage() 側も sendStreamEnd を呼ぶが、streamEndSent で二重送信は防がれる。
   */
  private async handleCancelStreaming(): Promise<void> {
    try {
      logger.log('[SessionMessageHandler] Canceling streaming...');

      // Cancel the current streaming operation in the agent manager
      // agentManager で進行中のストリーミング処理をキャンセルする。
      await this.agentManager.cancelCurrentPrompt();

      // Use sendStreamEnd to include requestId for proper correlation
      // 正しく対応づけられるよう、requestId を含めるため sendStreamEnd を使う。
      this.sendStreamEnd('user_cancelled');

      logger.log('[SessionMessageHandler] Streaming cancelled successfully');
    } catch (_error) {
      logger.log('[SessionMessageHandler] Streaming cancelled (interrupted)');

      // Use sendStreamEnd (with duplicate guard) to include requestId
      // requestId を含めるため（重複防止付きの）sendStreamEnd を使う。
      this.sendStreamEnd('user_cancelled');
    }
  }

  /**
   * Handle resume session request
   *
   * 日本語
   * セッション再開（resume）要求を処理する。
   * 【補足】handleSwitchQwenSession() と似ているが、こちらは読み込み後にセッション一覧を
   * 取り直す。ACP での読み込みが認証以外の理由で失敗した場合はエラーを出さずに一覧更新だけ行う。
   */
  private async handleResumeSession(sessionId: string): Promise<void> {
    try {
      // If not connected, offer to authenticate or view offline
      // 未接続なら、認証するかオフラインで見るかを選ばせる。
      if (!this.agentManager.isConnected) {
        const choice = await this.promptAuthOrOffline(
          'You are not authenticated. Configure your provider to fully restore this session, or view it offline.',
        );

        if (choice === 'offline') {
          const messages =
            await this.agentManager.getSessionMessages(sessionId);
          this.updateCurrentConversationId(sessionId);
          this.sendToWebView({
            type: 'qwenSessionSwitched',
            data: { sessionId, messages },
          });
          vscode.window.showInformationMessage(
            'Showing cached session content. Configure your provider to interact with the AI.',
          );
          return;
        } else if (choice !== 'auth') {
          return;
        }
      }

      // Try ACP load first
      // まず ACP での読み込みを試す。
      try {
        // Pre-clear UI so replayed updates append afterwards
        // 先に UI をクリアし、再生される更新がその後ろに追記されるようにする。
        this.updateCurrentConversationId(sessionId);
        this.sendToWebView({
          type: 'qwenSessionSwitched',
          data: { sessionId, messages: [] },
        });

        await this.agentManager.loadSessionViaAcp(sessionId);

        // Reset title flag when resuming sessions
        // セッションを再開したのでタイトル設定済みフラグをリセットする。
        this.isTitleSet = false;

        // Successfully loaded session, return early to avoid fallback logic
        // セッションの読み込みに成功したので、フォールバック処理を避けるためここで return する。
        await this.handleGetQwenSessions();
        return;
      } catch (acpError) {
        // Check for authentication/session expiration errors
        // 認証エラー/セッション期限切れのエラーかを確認する。
        if (this.shouldPromptAuth(acpError)) {
          // Show a more user-friendly error message for expired sessions
          // 期限切れセッションには、より分かりやすいエラーメッセージを表示する。
          await this.promptAuth(
            'Your session has expired or is invalid. Please configure your provider to resume sessions.',
          );

          // Send a specific error to the webview for better UI handling
          // UI 側で適切に扱えるよう、専用のエラー種別（sessionExpired）を WebView に送る。
          this.sendToWebView({
            type: 'sessionExpired',
            data: { message: 'Session expired. Please authenticate again.' },
          });
          return;
        }
      }

      await this.handleGetQwenSessions();
    } catch (error) {
      logger.error('[SessionMessageHandler] Failed to resume session:', error);

      // Safely convert error to string
      // エラーを安全に文字列化する。
      const errorMsg = this.getErrorMessage(error);
      // Check for authentication/session expiration errors
      // 認証エラー/セッション期限切れのエラーかを確認する。
      if (this.shouldPromptAuth(error)) {
        // Show a more user-friendly error message for expired sessions
        // 期限切れセッションには、より分かりやすいエラーメッセージを表示する。
        await this.promptAuth(
          'Your session has expired or is invalid. Please configure your provider to resume sessions.',
        );

        // Send a specific error to the webview for better UI handling
        // UI 側で適切に扱えるよう、専用のエラー種別（sessionExpired）を WebView に送る。
        this.sendToWebView({
          type: 'sessionExpired',
          data: { message: 'Session expired. Please authenticate again.' },
        });
      } else {
        this.sendToWebView({
          type: 'error',
          data: { message: `Failed to resume session: ${errorMsg}` },
        });
      }
    }
  }

  /**
   * Handle delete session request
   *
   * 日本語
   * セッションの削除要求を処理する。
   * 【補足】現在表示中・実行中のセッションは削除させない（使用中のセッションが消えて
   * 状態が壊れるのを防ぐ）。削除自体は agentManager（CLI 側）に依頼する。
   */
  private async handleDeleteQwenSession(sessionId: string): Promise<void> {
    try {
      if (
        sessionId === this.currentConversationId ||
        sessionId === this.agentManager.currentSessionId
      ) {
        this.sendToWebView({
          type: 'error',
          data: { message: 'Cannot delete the current active session.' },
        });
        return;
      }

      const success = await this.agentManager.deleteSession(sessionId);
      if (success) {
        this.sendToWebView({
          type: 'sessionDeleted',
          data: { sessionId },
        });
      } else {
        this.sendToWebView({
          type: 'error',
          data: { message: 'Failed to delete session.' },
        });
      }
    } catch (error) {
      const errorMsg = this.getErrorMessage(error);
      this.sendToWebView({
        type: 'error',
        data: { message: `Failed to delete session: ${errorMsg}` },
      });
    }
  }

  /**
   * Handle rename session request
   *
   * 日本語
   * セッションの名前変更要求を処理する。
   * 【補足】改行を空白に置き換えて 1 行にし、空や 200 文字超はエラーにする。
   * 成功時は一覧用の 'sessionRenamed' に加え、表示中のセッションならタイトル表示も更新する。
   */
  private async handleRenameQwenSession(
    sessionId: string,
    title: string,
  ): Promise<void> {
    try {
      const trimmedTitle = title.trim().replace(/[\r\n]+/g, ' ');
      if (!trimmedTitle) {
        this.sendToWebView({
          type: 'error',
          data: { message: 'Please provide a name.' },
        });
        return;
      }
      // Matches SESSION_TITLE_MAX_LENGTH from @qwen-code/qwen-code-core/sessionService
      // @qwen-code/qwen-code-core の sessionService にある SESSION_TITLE_MAX_LENGTH と同じ値。
      if (trimmedTitle.length > 200) {
        this.sendToWebView({
          type: 'error',
          data: { message: 'Name is too long. Maximum 200 characters.' },
        });
        return;
      }

      const success = await this.agentManager.renameSession(
        sessionId,
        trimmedTitle,
      );
      if (success) {
        this.sendToWebView({
          type: 'sessionRenamed',
          data: { sessionId, title: trimmedTitle },
        });
        if (sessionId === this.currentConversationId) {
          this.sendToWebView({
            type: 'sessionTitleUpdated',
            data: { sessionId, title: trimmedTitle },
          });
        }
      } else {
        this.sendToWebView({
          type: 'error',
          data: { message: 'Failed to rename session.' },
        });
      }
    } catch (error) {
      const errorMsg = this.getErrorMessage(error);
      this.sendToWebView({
        type: 'error',
        data: { message: `Failed to rename session: ${errorMsg}` },
      });
    }
  }

  /**
   * Set approval mode via agent (ACP session/set_mode)
   *
   * 日本語
   * エージェント経由で承認モードを設定する（ACP の session/set_mode）。
   * 【補足】承認モード（approval mode）は、AI がファイル編集やコマンド実行などのツールを
   * 使う前にユーザーの許可を求めるかどうかの設定（例: 'default' は毎回確認、自動承認系もある）。
   */
  private async handleSetApprovalMode(data?: {
    modeId?: ApprovalModeValue;
  }): Promise<void> {
    try {
      const modeId = data?.modeId || 'default';
      await this.agentManager.setApprovalModeFromUi(modeId);
      // No explicit response needed; WebView listens for modeChanged
      // 明示的な応答は不要。WebView は modeChanged 通知を待ち受けている。
    } catch (error) {
      logger.error('[SessionMessageHandler] Failed to set mode:', error);
      const errorMsg = this.getErrorMessage(error);
      this.sendToWebView({
        type: 'error',
        data: { message: `Failed to set mode: ${errorMsg}` },
      });
    }
  }

  /**
   * Set model via agent (ACP session/set_model)
   * Displays VSCode native notifications on success or failure.
   *
   * 日本語
   * エージェント経由でモデルを設定する（ACP の session/set_model）。
   * 成功・失敗時に VS Code ネイティブの通知を表示する。
   */
  private async handleSetModel(data?: { modelId?: string }): Promise<void> {
    try {
      const modelId = data?.modelId;
      if (!modelId) {
        throw new Error('Model ID is required');
      }
      // Defensive guard: refuse non-runtime Qwen OAuth models in case the UI
      // is bypassed (programmatic call, stale webview, restored session).
      // 防御的なガード: UI を経由しない場合（プログラムからの呼び出し、古い WebView、
      // 復元されたセッション）に備え、提供終了（discontinued）した Qwen OAuth モデルへの
      // 切り替えを拒否する。
      if (isDiscontinuedModel(modelId)) {
        logger.warn(
          '[SessionMessageHandler] Rejected discontinued model',
          modelId,
        );
        const message = `Failed to switch model: ${DISCONTINUED_MESSAGES.blockedError}`;
        vscode.window.showErrorMessage(message);
        this.sendToWebView({
          type: 'error',
          data: { message },
        });
        return;
      }
      await this.agentManager.setModelFromUi(modelId);
      void vscode.window.showInformationMessage(
        `Model switched to: ${modelId}`,
      );
    } catch (error) {
      const errorMsg = this.getErrorMessage(error);
      logger.error('[SessionMessageHandler] Failed to set model:', error);
      vscode.window.showErrorMessage(`Failed to switch model: ${errorMsg}`);
      this.sendToWebView({
        type: 'error',
        data: { message: `Failed to set model: ${errorMsg}` },
      });
    }
  }
}
