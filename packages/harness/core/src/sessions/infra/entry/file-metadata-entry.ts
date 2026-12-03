/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Raw metadata read from a single session transcript file.
 *
 * This is an infrastructure DTO: it carries only the facts extracted from
 * disk, leaving domain projection to the manager layer.
 *
 * 日本語
 * 1 つのセッショントランスクリプトファイルから読み取った生のメタデータ。
 *
 * これはインフラ層の DTO で、ディスクから抽出した事実だけを運ぶ。ドメインへの射影は
 * マネージャー層に任せる。
 *
 * 【補足】このファイルの役割: セッション一覧（カタログ）作成時に、ファイル全体を読まずに
 * 「先頭行」と「末尾部分」だけから得た情報をまとめる型。infra/reader/file-system-reader.ts が作り、
 * domain/impl/manager/standard-session-manager.ts が Session へ変換する。
 * ライターが flush/close 時に最新メタデータを末尾へ再追記しているので、末尾だけで最新値が取れる。
 */
export interface SessionFileMetadata {
  /** Session identifier, typically the file stem. （セッション ID。通常はファイル名の拡張子を除いた部分） */
  readonly sessionId: string;
  /** Absolute path to the transcript file. （トランスクリプトファイルの絶対パス） */
  readonly sessionPath: string;
  /** Absolute path to the directory containing the transcript file. （トランスクリプトファイルを含むディレクトリの絶対パス） */
  readonly transcriptBucketDir: string;
  /** File size in bytes. （ファイルサイズ（バイト）） */
  readonly fileSize: number;
  /** ISO timestamp of the last file modification. （ファイルの最終更新の ISO 時刻） */
  readonly updatedAt: string;
  /** ISO timestamp parsed from the first JSONL line, falling back to updatedAt. （JSONL の先頭行から得た ISO 時刻。取れなければ updatedAt） */
  readonly startedAt: string;
  /** Current working directory parsed from the first JSONL line. （JSONL の先頭行から得た作業ディレクトリ） */
  readonly cwd: string;
  /** Latest workspace directories parsed from the transcript tail, if present. （トランスクリプト末尾から得た最新のワークスペースディレクトリ） */
  readonly directories: readonly string[] | undefined;
  /** Git branch parsed from the first JSONL line, if present. （JSONL の先頭行から得た git ブランチ） */
  readonly gitBranch: string | undefined;
  /** Latest custom title parsed from the transcript tail, if present. （末尾から得た最新のユーザー指定タイトル） */
  readonly customTitle: string | undefined;
  /** Latest AI-generated title parsed from the transcript tail, if present. （末尾から得た最新の AI 生成タイトル） */
  readonly aiTitle: string | undefined;
  /** Latest last-prompt entry parsed from the transcript tail, if present. （末尾から得た最新の last-prompt） */
  readonly lastPrompt: string | undefined;
  /** Latest summary entry parsed from the transcript tail, if present. （末尾から得た最新の要約） */
  readonly summary: string | undefined;
  /** Latest tag entry parsed from the transcript tail, if present. （末尾から得た最新のタグ） */
  readonly tag: string | undefined;
}
