/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: アーティファクト（artifact。LLM が生成した単体の HTML ページ）を
// 公開するバックエンドの共通インターフェースと、各バックエンド用の設定型を定義する。
// 実装は local-publisher.ts（ローカルディスク）、host-publisher.ts（ユーザー指定コマンドでアップロード）、
// oss-publisher.ts（Aliyun OSS へ直接 PUT）。どれを使うかは create-publisher.ts の
// createArtifactPublisher() が設定から選び、artifact-tool.ts の ArtifactTool がこの型だけに依存する。
// Java で言えば「インターフェース + DTO + Strategy パターン」の構成。
import { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * Backend-agnostic contract for publishing an artifact. The local backend
 * writes to disk and returns a file:// URL; the host/oss backends upload to a
 * configured destination and return an https://
 * link. The {@link ArtifactTool} depends only on this interface so backends are
 * swappable without touching the tool.
 *
 * 日本語
 * アーティファクト公開のための、バックエンドに依存しない契約。local バックエンドはディスクに書き込み
 * file:// URL を返す。host/oss バックエンドは設定された宛先へアップロードし https:// のリンクを返す。
 * {@link ArtifactTool} はこのインターフェースだけに依存するので、ツールに手を入れずにバックエンドを
 * 差し替えられる。
 *
 * 【補足】この JSDoc は位置的には直下の ArtifactPublisherKind（バックエンド種別を表す文字列リテラルの
 * ユニオン型）に付いているが、内容は次の ArtifactPublisher インターフェースの説明。
 */
export type ArtifactPublisherKind = 'local' | 'host' | 'oss';

export interface ArtifactPublisher {
  /** Backend identifier, e.g. 'local'. （バックエンド識別子。例: 'local'） */
  readonly kind: ArtifactPublisherKind;
  /**
   * Publishes (or redeploys) the document. Implementations MUST be idempotent
   * for a given {@link PublishArtifactInput.id}: the same id redeploys to the
   * same destination/URL.
   *
   * 日本語
   * ドキュメントを公開（または再デプロイ）する。実装は {@link PublishArtifactInput.id} について
   * 冪等（idempotent）でなければならない: 同じ id なら同じ宛先・URL に再デプロイされる。
   *
   * 【補足】signal（AbortSignal）はユーザーのキャンセル（Esc 等）でアップロードを中断するためのもの。
   */
  publish(
    input: PublishArtifactInput,
    signal?: AbortSignal,
  ): Promise<PublishedArtifact>;
}

export interface PublishArtifactInput {
  /** Stable identity for this artifact (see {@link artifactIdFromPath}). （このアーティファクトの安定した識別子。artifactIdFromPath 参照） */
  id: string;
  /** Human-readable title (already sanitized). （人が読むタイトル。サニタイズ済み） */
  title: string;
  /** The full, wrapped, self-contained HTML document to publish. （公開する、ラップ済みで自己完結した HTML 文書全体） */
  html: string;
}

export interface PublishedArtifact {
  /** Stable artifact id (echoes the input id). （安定したアーティファクト id。入力 id をそのまま返す） */
  id: string;
  /** Address to open or share the artifact. （アーティファクトを開く・共有するためのアドレス） */
  url: string;
  /** Absolute path of the published document, when the backend writes to disk. （バックエンドがディスクに書き込む場合の、公開文書の絶対パス） */
  filePath?: string;
}

/**
 * Config for the host publisher. The artifact is uploaded by running
 * a user-supplied command; `{file}` (the local HTML path) and `{key}` (the
 * remote object key) are substituted, and `urlTemplate`'s `{key}` yields the
 * shareable URL. Credentials live in the user's command/environment — qwen
 * never stores them.
 *
 * 日本語
 * host パブリッシャーの設定。アーティファクトはユーザー指定のコマンドを実行してアップロードする。
 * `{file}`（ローカル HTML のパス）と `{key}`（リモートのオブジェクトキー）が置換され、
 * `urlTemplate` の `{key}` を置換したものが共有用 URL になる。認証情報はユーザーのコマンドや環境変数側にあり、
 * qwen は保存しない。
 */
export interface ArtifactHostConfig {
  /** Upload command, e.g. `aws s3 cp {file} s3://bkt/{key} --content-type text/html`. （アップロードコマンド） */
  uploadCommand: string;
  /** Shareable URL template, e.g. `https://bkt.s3.amazonaws.com/{key}`. （共有用 URL のテンプレート） */
  urlTemplate: string;
  /** Remote key prefix (default `artifacts`). Key = `{prefix}/{id}/index.html`. （リモートキーの接頭辞。既定は `artifacts`） */
  keyPrefix?: string;
}

/**
 * Config for the native Aliyun OSS publisher (zero-dependency). The
 * artifact is uploaded with a self-signed PUT Object request. Credentials come
 * from the environment (OSS_* / ALIBABA_CLOUD_*), never from settings.
 *
 * 日本語
 * ネイティブな Aliyun OSS パブリッシャー（外部依存なし）の設定。アーティファクトは自前で署名した
 * PUT Object リクエストでアップロードされる。認証情報は環境変数（OSS_* / ALIBABA_CLOUD_*）から取り、
 * 設定ファイル（settings）からは決して取らない。
 */
export interface ArtifactOssConfig {
  /** Bucket name. （バケット名） */
  bucket: string;
  /** OSS endpoint host, e.g. `oss-cn-hangzhou.aliyuncs.com`. （OSS エンドポイントのホスト名） */
  endpoint: string;
  /** Remote key prefix (default `artifacts`). Key = `{prefix}/{id}/index.html`. （リモートキーの接頭辞。既定は `artifacts`） */
  keyPrefix?: string;
  /** Object ACL (default `public-read` so the link is shareable). （オブジェクト ACL。リンクを共有できるよう既定は `public-read`） */
  acl?: string;
  /** Optional CDN / custom domain base for the returned URL (upload still uses endpoint). （返す URL 用の CDN/独自ドメインのベース。アップロード自体は endpoint を使う） */
  publicBaseUrl?: string;
}

/**
 * Derives a stable artifact id from the source fragment's file path. Identity
 * is keyed by path so re-publishing an edited file redeploys to the same URL;
 * a different path mints a new artifact.
 *
 * 日本語
 * 元になるフラグメントファイルのパスから安定したアーティファクト id を導出する。識別はパスで行うので、
 * 編集したファイルを再公開すると同じ URL に再デプロイされ、別のパスなら新しいアーティファクトになる。
 *
 * 【補足】絶対パスに解決してから SHA-1 ハッシュを取り、16 進 16 文字に切り詰める。
 * セキュリティ目的ではなく、URL やディレクトリ名に使える短く衝突しにくい識別子を得るための用途。
 */
export function artifactIdFromPath(filePath: string): string {
  const normalized = path.resolve(filePath);
  return createHash('sha1').update(normalized).digest('hex').slice(0, 16);
}
