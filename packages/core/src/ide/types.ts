/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI（IdeClient）と IDE コンパニオン拡張の間でやり取りするデータの
// スキーマを zod で定義する。zod スキーマは実行時バリデーションと TypeScript 型（z.infer）の両方を
// 一箇所から得られるのが利点（Java で言えば Bean Validation 付き DTO と型定義を兼ねる）。
// - CLI 側: packages/core/src/ide/ide-client.ts が通知の受信（setNotificationHandler）に使う。
// - 拡張側: packages/vscode-ide-companion/src/ide-server.ts / diff-manager.ts が送信内容の生成・
//   MCP ツールの入力スキーマに使う。
// 通知（Notification）は JSON-RPC 2.0 形式で、MCP（Model Context Protocol）接続上で送られる。

import { z } from 'zod';

/**
 * A file that is open in the IDE.
 *
 * 日本語
 * IDE で開いているファイル 1 件を表す。
 */
export const FileSchema = z.object({
  /**
   * The absolute path to the file.
   *
   * 日本語
   * ファイルの絶対パス。
   */
  path: z.string(),
  /**
   * The unix timestamp of when the file was last focused.
   *
   * 日本語
   * ファイルが最後にフォーカスされた時刻（Unix タイムスタンプ）。ideContext.ts で新しい順の並べ替えに使う。
   */
  timestamp: z.number(),
  /**
   * Whether the file is the currently active file. Only one file can be active at a time.
   *
   * 日本語
   * 現在アクティブなファイルかどうか。同時にアクティブにできるファイルは 1 つだけ。
   */
  isActive: z.boolean().optional(),
  /**
   * The text that is currently selected in the active file.
   *
   * 日本語
   * アクティブなファイルで現在選択されているテキスト。
   */
  selectedText: z.string().optional(),
  /**
   * The cursor position in the active file.
   *
   * 日本語
   * アクティブなファイル内のカーソル位置。
   */
  cursor: z
    .object({
      /**
       * The 1-based line number.
       *
       * 日本語
       * 1 始まりの行番号。
       */
      line: z.number(),
      /**
       * The 1-based character offset.
       *
       * 日本語
       * 1 始まりの文字オフセット（桁位置）。
       */
      character: z.number(),
    })
    .optional(),
});
// 【補足】z.infer でスキーマから静的な型を導出する。スキーマを変えれば型も自動で追従する。
export type File = z.infer<typeof FileSchema>;

/**
 * The context of the IDE.
 *
 * 日本語
 * IDE のコンテキスト（ワークスペースの状態）。ideContext.ts のストアに保持され、
 * LLM へ送るプロンプトに「ユーザーが開いているファイル」等として添付される。
 */
export const IdeContextSchema = z.object({
  workspaceState: z
    .object({
      /**
       * The list of files that are currently open.
       *
       * 日本語
       * 現在開いているファイルの一覧。
       */
      openFiles: z.array(FileSchema).optional(),
      /**
       * Whether the workspace is trusted.
       *
       * 日本語
       * ワークスペースが信頼済み（VS Code の Workspace Trust）かどうか。
       */
      isTrusted: z.boolean().optional(),
    })
    .optional(),
});
export type IdeContext = z.infer<typeof IdeContextSchema>;

/**
 * A notification that the IDE context has been updated.
 *
 * 日本語
 * IDE コンテキストが更新されたことを知らせる通知。`z.literal` で jsonrpc/method の値を固定し、
 * 受信側はメソッド名でこのスキーマを選んで params を検証する。
 */
export const IdeContextNotificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.literal('ide/contextUpdate'),
  params: IdeContextSchema,
});

/**
 * A notification that a diff has been accepted in the IDE.
 *
 * 日本語
 * IDE で diff が承認されたことを知らせる通知。ide-client.ts は openDiff() で待機中の Promise を解決する。
 */
export const IdeDiffAcceptedNotificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.literal('ide/diffAccepted'),
  params: z.object({
    /**
     * The absolute path to the file that was diffed.
     *
     * 日本語
     * diff 対象だったファイルの絶対パス。
     */
    filePath: z.string(),
    /**
     * The full content of the file after the diff was accepted, which includes any manual edits the user may have made.
     *
     * 日本語
     * diff 承認後のファイル全体の内容。ユーザーが diff 画面で手動編集した内容も含む。
     */
    content: z.string(),
  }),
});

/**
 * A notification that a diff has been rejected in the IDE.
 *
 * 日本語
 * IDE で diff が却下されたことを知らせる通知。
 */
export const IdeDiffRejectedNotificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.literal('ide/diffRejected'),
  params: z.object({
    /**
     * The absolute path to the file that was diffed.
     *
     * 日本語
     * diff 対象だったファイルの絶対パス。
     */
    filePath: z.string(),
  }),
});

/**
 * This is defined for backwards compatibility only. Newer extension versions
 * will only send IdeDiffRejectedNotificationSchema.
 *
 * A notification that a diff has been closed in the IDE.
 *
 * 日本語
 * 後方互換のためだけに定義している。新しいバージョンの拡張は IdeDiffRejectedNotificationSchema のみを送る。
 *
 * IDE で diff が閉じられたことを知らせる通知。
 * 【注意: 実装との差異】このリポジトリの packages/vscode-ide-companion/src/diff-manager.ts は現在も
 * IdeDiffClosedNotificationSchema で通知を組み立てて送っている。
 */
export const IdeDiffClosedNotificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.literal('ide/diffClosed'),
  params: z.object({
    filePath: z.string(),
    content: z.string().optional(),
  }),
});

/**
 * The request to open a diff view in the IDE.
 *
 * 日本語
 * IDE で diff ビューを開くリクエスト（拡張側 MCP ツール openDiff の入力スキーマ）。
 */
export const OpenDiffRequestSchema = z.object({
  /**
   * The absolute path to the file to be diffed.
   *
   * 日本語
   * diff 対象ファイルの絶対パス。
   */
  filePath: z.string(),
  /**
   * The proposed new content for the file.
   *
   * 日本語
   * ファイルに対して提案する新しい内容。
   */
  newContent: z.string(),
});

/**
 * The request to close a diff view in the IDE.
 *
 * 日本語
 * IDE の diff ビューを閉じるリクエスト（拡張側 MCP ツール closeDiff の入力スキーマ）。
 */
export const CloseDiffRequestSchema = z.object({
  /**
   * The absolute path to the file to be diffed.
   *
   * 日本語
   * diff 対象ファイルの絶対パス。
   */
  filePath: z.string(),
  /**
   * 【補足】非推奨（deprecated）のフィールド。true なら閉じた際の ide/diffClosed 通知を送らない。
   * 拡張側（packages/vscode-ide-companion/src/ide-server.ts の closeDiff ツール）ではまだ読み取られている。
   * @deprecated
   */
  suppressNotification: z.boolean().optional(),
});
