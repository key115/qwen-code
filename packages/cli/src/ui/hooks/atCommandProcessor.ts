/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザー入力中の `@` 参照（@ファイル/ディレクトリ、@MCPサーバー:URI、
// @ext:拡張機能、@mcp:サーバー、@session:過去セッション、@https://メディアURL）を解析・解決し、
// 参照先の内容を LLM に送るプロンプトの Part 配列（PartListUnion）に展開する。
// UI には「Read File」「Read MCP Resource」等のツールカード（tool_group）として表示する。
// 主な呼び出し元:
// - ui/hooks/use-llm-stream.ts（対話 TUI の送信処理: handleAtCommand / resolveAtCommandQuery）
// - nonInteractiveCli.ts（非対話モード: handleAtCommand）
// - ui/opentui/live-session.ts（OpenTUI 版の送信処理: handleAtCommand）
// - acp-integration/session/Session.ts（参照パスの列挙: extractAtPathCommands）
// 全体の流れ: parseAllAtCommands で分解 → 参照種別ごとに収集・検証 → 非同期で読み込み →
// テキスト + 各種コンテンツ Part を組み立てて返す。

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Part, PartListUnion } from '@google/genai';
import type { Config, Extension } from '@qwen-code/qwen-code-core';
import {
  getErrorMessage,
  isNodeError,
  Storage,
  isSubpath,
  unescapePath,
  readManyFiles,
  shouldRunVisionBridge,
  emptyMcpResourceText,
  formatMcpResourceContents,
  summarizeMcpResource,
  SessionService,
  SessionReferenceService,
} from '@qwen-code/qwen-code-core';
import type {
  HistoryItemToolGroup,
  HistoryItemWithoutId,
  IndividualToolCallDisplay,
} from '../types.js';
import { ToolCallStatus } from '../types.js';
import { matchMcpServerPrefix } from './mcpResourceRef.js';
import {
  parseExtensionRef,
  matchExtensionByRef,
  buildExtensionRef,
} from './extension-mention-ref.js';
import { parseSessionRef, buildSessionRef } from './session-mention-ref.js';
import {
  buildExtensionMentionContext,
  EXTENSION_CONTEXT_BUDGET,
  getSanitizedExtensionDisplayName,
} from '../../utils/extension-mention.js';
import {
  buildMcpServerContextText,
  buildMcpServerRef,
  matchMcpServerByRef,
  parseMcpServerRef,
} from '../../utils/mcp-server-mention.js';

// 【補足】query: ユーザー入力全文、messageId: UI 履歴のタイムスタンプ（ツールカードの callId にも使う）、
// signal: ユーザーのキャンセル（Esc 等）で中断するための中断シグナル（AbortSignal）。
export interface ResolveAtCommandParams {
  query: string;
  config: Config;
  onDebugMessage: (message: string) => void;
  messageId: number;
  signal: AbortSignal;
}

interface HandleAtCommandParams extends ResolveAtCommandParams {
  addItem?: (item: HistoryItemWithoutId, baseTimestamp: number) => number;
}

// 【補足】processedQuery: LLM に送る Part 配列（null なら送らない）、shouldProceed: LLM 呼び出しを続けるか、
// toolDisplays: UI に出すツールカード、filesRead: 読み込んだ参照のラベル一覧。
export interface HandleAtCommandResult {
  processedQuery: PartListUnion | null;
  shouldProceed: boolean;
  toolDisplays?: IndividualToolCallDisplay[];
  filesRead?: string[];
}

// 【補足】チャット記録サービス（ChatRecordingService）に残す @ コマンド処理の結果。
export interface AtCommandRecording {
  filesRead: string[];
  status: 'success' | 'error';
  message?: string;
}

export interface ResolveAtCommandResult extends HandleAtCommandResult {
  recording?: AtCommandRecording;
}

// 【補足】parseAllAtCommands の出力単位。'text' は通常テキスト、'atPath' は `@` から始まる参照トークン。
interface AtCommandPart {
  type: 'text' | 'atPath';
  content: string;
}

/**
 * Parses a query string to find all '@<path>' commands and text segments.
 * Handles \ escaped spaces within paths.
 *
 * 日本語
 * クエリ文字列を解析し、すべての '@<path>' コマンドとテキスト部分を見つける。
 * パス中のバックスラッシュでエスケープされた空白（`\ `）も扱う。
 *
 * 【補足】例: "see @src/a.ts and @https://x/y.mp4。分析" →
 * [text "see ", atPath "@src/a.ts", text " and ", atPath "@https://x/y.mp4", text "。分析"]
 */
function parseAllAtCommands(query: string): AtCommandPart[] {
  const parts: AtCommandPart[] = [];
  let currentIndex = 0;

  while (currentIndex < query.length) {
    let atIndex = -1;
    let nextSearchIndex = currentIndex;
    // Find next unescaped '@'
    // エスケープされていない次の '@' を探す
    while (nextSearchIndex < query.length) {
      if (
        query[nextSearchIndex] === '@' &&
        (nextSearchIndex === 0 || query[nextSearchIndex - 1] !== '\\')
      ) {
        atIndex = nextSearchIndex;
        break;
      }
      nextSearchIndex++;
    }

    if (atIndex === -1) {
      // No more @
      // これ以上 @ がない（残りはすべてテキスト）
      if (currentIndex < query.length) {
        parts.push({ type: 'text', content: query.substring(currentIndex) });
      }
      break;
    }

    // Add text before @
    // @ より前のテキストを追加する
    if (atIndex > currentIndex) {
      parts.push({
        type: 'text',
        content: query.substring(currentIndex, atIndex),
      });
    }

    // Parse @path
    //
    // A URL ref (`@https://…`) is delimited differently from a filesystem
    // path. The punctuation terminators below exist to stop a path at a
    // sentence boundary ("see file.txt, then…"), but `?`, `&`, `,` and `;`
    // are structural in a URL — a presigned OSS/S3 link carries its signature
    // in the query string, so terminating at `?` would silently drop it and
    // the request would fail with HTTP 403.
    //
    // Instead a URL runs to the first character RFC 3986 does not permit
    // unencoded. That covers whitespace and also CJK prose written with no
    // space ("@https://host/a.mp4。分析一下"), which a whitespace-only rule
    // would swallow into the URL.
    // 日本語
    // @path を解析する
    //
    // URL 参照（`@https://…`）はファイルシステムのパスとは区切り方が異なる。下の句読点による終端は、
    // 文の区切り（"see file.txt, then…"）でパスを止めるためにあるが、`?`, `&`, `,`, `;` は URL では
    // 構造上の意味を持つ。署名付き（presigned）の OSS/S3 リンクはクエリ文字列に署名を持つので、
    // `?` で終端すると署名が黙って落ち、リクエストは HTTP 403 で失敗してしまう。
    //
    // 代わりに URL は、RFC 3986 がエンコードなしでは許可しない最初の文字まで続くものとする。これには空白だけでなく、
    // 空白なしで書かれた CJK の文章（"@https://host/a.mp4。分析一下"）も含まれる。空白だけを区切りとする規則だと、
    // その文章まで URL に飲み込んでしまう。
    const isUrlRef = /^https?:\/\//i.test(query.slice(atIndex + 1));
    // unreserved / gen-delims / sub-delims / pct-encoding, per RFC 3986.
    // RFC 3986 の非予約文字 / 一般区切り文字 / 副区切り文字 / パーセントエンコーディング（以外の文字に一致）。
    // 【補足】inEscape はバックスラッシュの直後の 1 文字を区切り判定から除外するためのフラグ。
    const NON_URL_CHAR = /[^A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]/;
    let pathEndIndex = atIndex + 1;
    let inEscape = false;
    while (pathEndIndex < query.length) {
      const char = query[pathEndIndex]!;
      if (inEscape) {
        inEscape = false;
      } else if (char === '\\') {
        inEscape = true;
      } else if (isUrlRef) {
        if (NON_URL_CHAR.test(char)) break;
      } else if (/[,\s;!?()[\]{}]/.test(char)) {
        // Path ends at first whitespace or punctuation not escaped
        // パスは、エスケープされていない最初の空白または句読点で終わる
        break;
      } else if (char === '.') {
        // For . we need to be more careful - only terminate if followed by whitespace or end of string
        // This allows file extensions like .txt, .js but terminates at sentence endings like "file.txt. Next sentence"
        // '.' はより慎重に扱う必要がある。直後が空白または文字列の終わりの場合のみ終端とする。
        // これにより .txt や .js のような拡張子は許しつつ、"file.txt. Next sentence" のような文末では止まる。
        const nextChar =
          pathEndIndex + 1 < query.length ? query[pathEndIndex + 1] : '';
        if (nextChar === '' || /\s/.test(nextChar)) {
          break;
        }
      }
      pathEndIndex++;
    }
    let rawAtPath = query.substring(atIndex, pathEndIndex);
    if (isUrlRef) {
      // `.`/`,`/`;`/`!`/`?` are legal URL characters but are usually prose
      // when they land at the very end ("@https://host/a.mp4. Explain it").
      // Trimmed after the scan rather than treated as terminators, so they
      // can never cut a URL short mid-query. Brackets and parens are left
      // alone: they appear balanced inside real URLs, and a wrapped URL still
      // yields a named error rather than a silently mangled request.
      // `.`/`,`/`;`/`!`/`?` は URL として正当な文字だが、末尾に来た場合はたいてい文章の一部である
      // （"@https://host/a.mp4. Explain it"）。これらは終端記号として扱わずスキャン後に削るので、
      // クエリの途中で URL を短く切ることは決してない。角括弧や丸括弧は残す。実際の URL 内では対になって現れ、
      // 括弧で囲まれた URL でも、黙って壊れたリクエストではなく名前のあるエラーになるため。
      const trimmed = rawAtPath.replace(/[.,;:!?]+$/, '');
      pathEndIndex = atIndex + trimmed.length;
      rawAtPath = trimmed;
    }
    // unescapePath expects the @ symbol to be present, and will handle it.
    // unescapePath は @ 記号が付いていることを前提としており、それも含めて処理する。
    const atPath = unescapePath(rawAtPath);
    parts.push({ type: 'atPath', content: atPath });
    currentIndex = pathEndIndex;
  }
  // Filter out empty text parts that might result from consecutive @paths or leading/trailing spaces
  // 連続する @path や前後の空白から生じうる空のテキスト部分を取り除く
  return parts.filter(
    (part) => !(part.type === 'text' && part.content.trim() === ''),
  );
}

// 【補足】クエリから `@` を除いたパス部分だけを取り出す（単独の `@` は除外）。
// acp-integration/session/Session.ts から、プロンプト中の参照パスを列挙するために使われる。
// `flatMap` で「該当すれば 1 要素、しなければ 0 要素」の配列を返し、filter+map を一度に行っている。
export function extractAtPathCommands(query: string): string[] {
  return parseAllAtCommands(query).flatMap((part) =>
    part.type === 'atPath' && part.content !== '@'
      ? [part.content.substring(1)]
      : [],
  );
}

/**
 * Detect an `@server:uri` MCP resource reference. Returns the parsed
 * `{ serverName, uri }` ONLY when `pathName` is prefixed by a configured MCP
 * server name followed by ':' (longest-prefix match via
 * `matchMcpServerPrefix`, so a server name containing ':' resolves). This
 * disambiguates resource refs from filesystem paths that legitimately contain
 * ':' (e.g. a Windows `C:\...` path, or a URL pasted as a path). Anything not
 * matching a known server — or a `@server:` with an empty URI — returns null
 * and falls through to the existing filesystem handling unchanged.
 *
 * 日本語
 * `@server:uri` 形式の MCP リソース参照を検出する。`pathName` の先頭が「設定済み MCP サーバー名 + ':'」の
 * 場合に限り、解析結果 `{ serverName, uri }` を返す（`matchMcpServerPrefix` による最長一致なので、
 * ':' を含むサーバー名も解決できる）。これにより、正当に ':' を含むファイルシステムのパス
 * （例: Windows の `C:\...` パスや、パスとして貼り付けた URL）とリソース参照を区別する。
 * 既知のサーバーに一致しないもの、または URI が空の `@server:` は null を返し、
 * 既存のファイルシステム処理にそのまま回される。
 */
function parseMcpResourceRef(
  pathName: string,
  mcpServerNames: ReadonlySet<string>,
): { serverName: string; uri: string } | null {
  const match = matchMcpServerPrefix(pathName, mcpServerNames);
  if (!match || !match.rest) return null;
  return { serverName: match.serverName, uri: match.rest };
}

/**
 * Processes user input potentially containing one or more '@<path>' commands.
 * If found, it attempts to read the specified files/directories using the
 * 'read_many_files' tool, and any `@server:uri` MCP resource references via
 * the MCP server. The user query is modified to include resolved paths, and
 * the content of the files/resources is appended in a structured block.
 *
 * @returns An object indicating whether the main hook should proceed with an
 *          LLM call and the processed query parts (including file content).
 *          （メインのフックが LLM 呼び出しを続けるべきかどうかと、処理済みのクエリ Part
 *          （ファイル内容を含む）を示すオブジェクト）
 *
 * 日本語
 * 1 つ以上の '@<path>' コマンドを含みうるユーザー入力を処理する。見つかった場合、指定されたファイル/
 * ディレクトリを 'read_many_files' ツール（の共通処理）で読み込み、`@server:uri` の MCP リソース参照は
 * MCP サーバー経由で読み込む。ユーザーのクエリは解決済みのパスを含むように書き換えられ、
 * ファイル/リソースの内容は構造化されたブロックとして後ろに追加される。
 *
 * 【補足】処理の段階:
 * 1. 解析: parseAllAtCommands でトークン化。@ 参照がなければクエリをそのまま返す。
 * 2. 分類（ループ）: URL メディア → 拡張機能 → セッション → MCP リソース → MCP サーバー → ファイル の順に判定。
 *    ファイルはワークスペース外・.gitignore/.qwenignore 対象を除外し、realpath で正規化する。
 * 3. 読み込み: MCP リソースは並列（Promise.allSettled）、URL メディアは逐次でダウンロード〜アップロード。
 *    拡張機能・MCP サーバー・セッションはコンテキスト用テキストを生成。
 * 4. ファイルは読み込み直前に再検証（TOCTOU 対策: 確認後にシンボリックリンク差し替え等で
 *    別ファイルにすり替わるのを防ぐ）してから readManyFiles で読む。
 * 5. [書き換えたクエリ文, 言及コンテキスト, ファイル, MCP リソース, URL メディア, 記憶メディア] の順で Part を返す。
 * 失敗の多くはエラーカードを出すだけでターンを継続するが、ファイル読み込みの致命的エラーとキャンセルは
 * shouldProceed: false で中断する。
 */
export async function resolveAtCommandQuery({
  query,
  config,
  onDebugMessage,
  messageId: userMessageTimestamp,
  signal,
}: ResolveAtCommandParams): Promise<ResolveAtCommandResult> {
  // 【補足】分割代入で messageId を userMessageTimestamp という別名で受け取っている（`{ a: b }` 構文）。
  const commandParts = parseAllAtCommands(query);
  const atPathCommandParts = commandParts.filter(
    (part) => part.type === 'atPath',
  );

  if (atPathCommandParts.length === 0) {
    return { processedQuery: [{ text: query }], shouldProceed: true };
  }

  // Get centralized file discovery service
  // 一元化されたファイル探索サービスを取得する
  // 【補足】projectTempDir はグローバル一時ディレクトリの実パス（シンボリックリンク解決後）。
  // 一時ディレクトリ配下のファイル（貼り付け画像など）はワークスペース外でも参照を許可するために使う。
  const fileDiscovery = config.getFileService();

  const respectFileIgnore = config.getFileFilteringOptions();
  const configuredProjectTempDir = Storage.getGlobalTempDir();
  const projectTempDir = await fs
    .realpath(configuredProjectTempDir)
    .catch(() => path.resolve(configuredProjectTempDir));

  const pathSpecsToRead: string[] = [];
  const atPathToResolvedSpecMap = new Map<string, string>();
  const contentLabelsForDisplay: string[] = [];
  const displayPaths = new Map<string, string>();
  const displayPathsByCanonicalPath = new Map<string, Set<string>>();
  const ignoredByReason: Record<string, string[]> = {
    git: [],
    qwen: [],
    both: [],
  };
  // 【補足】除外理由の判定: .gitignore と .qwenignore のそれぞれを（設定で有効な場合のみ）個別に確認し、
  // 'git' / 'qwen' / 'both' / undefined（除外されない）を返す。
  const getIgnoreReason = (
    candidate: string,
  ): 'git' | 'qwen' | 'both' | undefined => {
    const gitIgnored =
      respectFileIgnore.respectGitIgnore &&
      fileDiscovery.shouldIgnoreFile(candidate, {
        respectGitIgnore: true,
        respectQwenIgnore: false,
      });
    const qwenIgnored =
      respectFileIgnore.respectQwenIgnore &&
      fileDiscovery.shouldIgnoreFile(candidate, {
        respectGitIgnore: false,
        respectQwenIgnore: true,
      });
    return gitIgnored && qwenIgnored
      ? 'both'
      : gitIgnored
        ? 'git'
        : qwenIgnored
          ? 'qwen'
          : undefined;
  };

  // MCP resource references (`@server:uri`) collected during the loop and
  // read after it. Keyed by the configured MCP server names so a path that
  // merely contains ':' is never mistaken for a resource.
  // MCP リソース参照（`@server:uri`）はループ中に収集し、ループ後に読み込む。設定済み MCP サーバー名を
  // キーとするので、単に ':' を含むだけのパスがリソースと誤認されることはない。
  const mcpServerNames = new Set(Object.keys(config.getMcpServers() || {}));
  const mcpResourceRefs: Array<{
    originalAtPath: string;
    serverName: string;
    uri: string;
  }> = [];
  const mcpServerMentions: Array<{
    originalAtPath: string;
    serverName: string;
  }> = [];

  // Extension references (`@ext:<name>`) collected during the loop.
  // 拡張機能参照（`@ext:<name>`）。ループ中に収集する。
  const activeExtensions = config.getActiveExtensions?.() ?? [];
  const extensionMentions: Array<{
    originalAtPath: string;
    extension: Extension;
  }> = [];

  // Session references (`@session:<id|title>`) collected during the loop and
  // resolved after it. Each resolves to a slimmed, read-only block of a prior
  // session's history injected as reference context (never a fork/resume).
  // セッション参照（`@session:<id|title>`）はループ中に収集し、ループ後に解決する。それぞれは過去のセッション履歴を
  // 軽量化した読み取り専用ブロックとなり、参照用コンテキストとして注入される（フォークや再開ではない）。
  const sessionMentions: Array<{
    originalAtPath: string;
    ref: { id?: string; title?: string };
  }> = [];

  // URL media references (`@https://…`) collected during the loop and
  // localized (downloaded → recognized → promoted into the omni object
  // store) after it. Only active when omni delivery is on; otherwise URL
  // tokens keep today's fall-through behavior (left as text).
  // URL メディア参照（`@https://…`）はループ中に収集し、ループ後にローカル化する（ダウンロード → 認識 →
  // omni オブジェクトストアへ格納）。omni 配信が有効な場合のみ動作し、それ以外では URL トークンは
  // 従来どおりの素通り（テキストのまま残す）となる。
  // 【補足】omni は画像・音声・動画などのマルチモーダル入力を扱う core の仕組み（@qwen-code/qwen-code-core/omni）。
  const urlMediaRefs: Array<{ originalAtPath: string; url: string }> = [];
  /** `@`-referenced media whose bytes are gone but whose memory survives:
   * re-anchored to a session handle so recall stays reachable.
   * （`@` で参照されたメディアのうち、実体のバイト列は消えたが記憶（メモリ）は残っているもの。
   * セッションのハンドルに再アンカーし、想起（recall）できるようにする。） */
  const rememberedMediaRefs: Array<{
    originalAtPath: string;
    pathName: string;
    annotation: string;
  }> = [];

  for (const atPathPart of atPathCommandParts) {
    const originalAtPath = atPathPart.content; // e.g., "@file.txt" or "@" （例: "@file.txt" や "@"）

    if (originalAtPath === '@') {
      onDebugMessage(
        'Lone @ detected, will be treated as text in the modified query.',
      );
      continue;
    }

    const pathName = originalAtPath.substring(1);

    // URL media reference (`@https://…`): detected BEFORE every other
    // parser — a URL can't be an extension/session/MCP ref, and without
    // this branch it would fall through to filesystem resolution where the
    // ENOENT skip silently drops it. Only intercepted when omni delivery
    // is active; otherwise preserve the legacy text fall-through.
    // URL メディア参照（`@https://…`）: 他のどのパーサーよりも先に検出する。URL が拡張機能/セッション/MCP の
    // 参照であることはなく、この分岐がないとファイルシステムの解決に回され、ENOENT のスキップで黙って捨てられる。
    // omni 配信が有効なときだけ横取りし、それ以外は従来のテキスト素通りを維持する。
    // 【補足】`await import(...)` は動的 import。omni モジュールは重いので必要なときだけ読み込む（遅延ロード）。
    if (/^https?:\/\//i.test(pathName) && config.isOmniEnabled?.()) {
      const omni = await import('@qwen-code/qwen-code-core/omni');
      if (omni.isOmniDeliveryActive(config) && omni.parseHttpUrlRef(pathName)) {
        if (!urlMediaRefs.some((r) => r.url === pathName)) {
          urlMediaRefs.push({ originalAtPath, url: pathName });
        }
        // Keep the URL verbatim in the text sent to the model.
        // モデルに送るテキストでは URL をそのまま残す。
        atPathToResolvedSpecMap.set(originalAtPath, pathName);
        continue;
      }
    }

    // Extension reference (`@ext:<name>`): detected BEFORE MCP/filesystem
    // resolution. Only matches when the path starts with `ext:` and the name
    // corresponds to an active extension.
    // 拡張機能参照（`@ext:<name>`）: MCP/ファイルシステムの解決より先に検出する。パスが `ext:` で始まり、
    // 名前が有効な拡張機能に対応する場合のみ一致する。
    const extRef = parseExtensionRef(pathName);
    if (extRef) {
      const extension = matchExtensionByRef(extRef.name, activeExtensions);
      if (extension) {
        if (
          !extensionMentions.some((m) => m.extension.name === extension.name)
        ) {
          extensionMentions.push({ originalAtPath, extension });
        }
        atPathToResolvedSpecMap.set(originalAtPath, pathName);
        continue;
      }
      onDebugMessage(
        `Extension "${extRef.name}" not found among active extensions. ` +
          `Available: ${activeExtensions.map((e) => e.name).join(', ') || '(none)'}`,
      );
      continue;
    }

    // Session reference (`@session:<id|title>`): detected BEFORE MCP and
    // filesystem resolution so the ':' in the token isn't mistaken for a path
    // or intercepted by an MCP server literally named "session". Resolution
    // (load + slim) happens after the loop; here we only collect and normalize
    // escaped title delimiters in the prompt text.
    // セッション参照（`@session:<id|title>`）: MCP とファイルシステムの解決より先に検出する。トークン内の ':' が
    // パスと誤認されたり、"session" という名前の MCP サーバーに横取りされたりしないようにするため。
    // 解決（読み込み + 軽量化）はループ後に行い、ここでは収集と、プロンプト文中のエスケープされたタイトル区切りの正規化だけを行う。
    const sessionRef = parseSessionRef(pathName);
    if (sessionRef) {
      if (
        !sessionMentions.some(
          (m) =>
            (m.ref.id ?? m.ref.title) === (sessionRef.id ?? sessionRef.title),
        )
      ) {
        sessionMentions.push({ originalAtPath, ref: sessionRef });
      }
      atPathToResolvedSpecMap.set(
        originalAtPath,
        buildSessionRef(sessionRef.id ?? sessionRef.title!),
      );
      continue;
    }

    // MCP resource reference (`@server:uri`): detected BEFORE filesystem
    // resolution so a resource URI containing ':' / '//' isn't mistaken for
    // a path. Only matches when `server` is a configured MCP server; all
    // other `@...` tokens fall through to the filesystem logic untouched.
    // MCP リソース参照（`@server:uri`）: ファイルシステムの解決より先に検出し、':' や '//' を含むリソース URI が
    // パスと誤認されないようにする。`server` が設定済み MCP サーバーの場合のみ一致し、それ以外の `@...` トークンは
    // そのままファイルシステムのロジックに回される。
    const resourceRef = parseMcpResourceRef(pathName, mcpServerNames);
    if (resourceRef) {
      mcpResourceRefs.push({ originalAtPath, ...resourceRef });
      // Keep `@server:uri` verbatim in the text sent to the model.
      // モデルに送るテキストでは `@server:uri` をそのまま残す。
      atPathToResolvedSpecMap.set(originalAtPath, pathName);
      continue;
    }

    // 【補足】MCP サーバー参照（`@mcp:<server>`）: サーバー全体への言及。サーバーの説明やツール一覧を
    // コンテキストとして注入する（utils/mcp-server-mention.ts の buildMcpServerContextText）。
    const mcpServerRef = parseMcpServerRef(pathName);
    if (mcpServerRef) {
      const matched = matchMcpServerByRef(
        mcpServerRef.name,
        config.getMcpServers() || {},
      );
      if (matched) {
        if (
          !mcpServerMentions.some((m) => m.serverName === matched.serverName)
        ) {
          mcpServerMentions.push({
            originalAtPath,
            serverName: matched.serverName,
          });
        }
        atPathToResolvedSpecMap.set(
          originalAtPath,
          buildMcpServerRef(matched.serverName),
        );
        continue;
      }
      onDebugMessage(
        `MCP server "${mcpServerRef.name}" not found among configured MCP servers. ` +
          `Available: ${Object.keys(config.getMcpServers() || {}).join(', ') || '(none)'}`,
      );
      continue;
    }

    // Check if path should be ignored based on filtering options
    // フィルタリング設定に基づき、パスを無視すべきか確認する
    const workspaceContext = config.getWorkspaceContext();

    // Check if path is in project temp directory
    // パスがプロジェクトの一時ディレクトリ内にあるか確認する
    // 【補足】一時ディレクトリにもワークスペースにも含まれないパスはスキップする（ワークスペース外の
    // 任意ファイルを読み出させないためのセキュリティ境界）。
    const absolutePathName = path.isAbsolute(pathName)
      ? pathName
      : path.resolve(workspaceContext.getDirectories()[0] || '', pathName);

    if (
      !isSubpath(configuredProjectTempDir, absolutePathName) &&
      !isSubpath(projectTempDir, absolutePathName) &&
      !workspaceContext.isPathWithinWorkspace(pathName)
    ) {
      onDebugMessage(
        `Path ${pathName} is not in the workspace and will be skipped.`,
      );
      continue;
    }

    const ignoredReason = getIgnoreReason(pathName);
    if (ignoredReason) {
      const reason = ignoredReason;
      ignoredByReason[reason].push(pathName);
      const reasonText =
        reason === 'both'
          ? 'ignored by both git and qwen'
          : reason === 'git'
            ? 'git-ignored'
            : 'qwen-ignored';
      onDebugMessage(`Path ${pathName} is ${reasonText} and will be skipped.`);
      continue;
    }

    // 【補足】ワークスペースの各ディレクトリ（マルチルート対応）を順に試し、最初に見つかったものを採用する。
    // realpath でシンボリックリンクを解決した後のパスに対しても、ワークスペース内か・除外対象かを再確認する
    // （ワークスペース内のリンクが外部を指していても読めないようにするため）。
    let resolvedSuccessfully = false;
    let sawNotFound = false;
    let deferredIgnoreReason: string | undefined;
    for (const dir of config.getWorkspaceContext().getDirectories()) {
      try {
        const absolutePath = path.resolve(dir, pathName);
        const canonicalPath = await fs.realpath(absolutePath);
        const stats = await fs.stat(canonicalPath);
        if (
          !isSubpath(configuredProjectTempDir, canonicalPath) &&
          !isSubpath(projectTempDir, canonicalPath) &&
          !workspaceContext.isPathWithinWorkspace(canonicalPath)
        ) {
          onDebugMessage(
            `Path ${pathName} is not in the workspace and will be skipped.`,
          );
          continue;
        }
        const canonicalIgnoreReason = getIgnoreReason(canonicalPath);
        if (canonicalIgnoreReason) {
          deferredIgnoreReason = canonicalIgnoreReason;
          const reasonText =
            canonicalIgnoreReason === 'both'
              ? 'ignored by both git and qwen'
              : canonicalIgnoreReason === 'git'
                ? 'git-ignored'
                : 'qwen-ignored';
          onDebugMessage(
            `Path ${pathName} is ${reasonText} and will be skipped.`,
          );
          continue;
        }
        if (stats.isDirectory()) {
          onDebugMessage(`Path ${pathName} resolved to directory.`);
        } else {
          onDebugMessage(`Path ${pathName} resolved to file: ${absolutePath}`);
        }
        pathSpecsToRead.push(canonicalPath);
        atPathToResolvedSpecMap.set(originalAtPath, pathName);
        contentLabelsForDisplay.push(pathName);
        displayPaths.set(canonicalPath, pathName);
        const canonicalDisplays =
          displayPathsByCanonicalPath.get(canonicalPath) ?? new Set<string>();
        canonicalDisplays.add(pathName);
        displayPathsByCanonicalPath.set(canonicalPath, canonicalDisplays);
        resolvedSuccessfully = true;
      } catch (error) {
        if (isNodeError(error) && error.code === 'ENOENT') {
          sawNotFound = true;
          continue;
        } else {
          onDebugMessage(
            `Error stating path ${pathName}: ${getErrorMessage(error)}. Path ${pathName} will be skipped.`,
          );
        }
      }
      if (resolvedSuccessfully) {
        break;
      }
    }
    if (!resolvedSuccessfully && sawNotFound) {
      // The bytes are gone, but media memory may still hold everything
      // that was ever derived from them (transcripts, keyframes, the
      // processing history). A handle is normally minted only at delivery,
      // which needs the bytes — so that knowledge used to be unreachable
      // for good. The user's own `@`-reference is the same authorization a
      // delivery carries, so re-anchor from the recorded identity and hand
      // the model a handle it can recall with (design M §9.2.1).
      // 実体のバイト列は消えているが、メディアの記憶には、それから派生したすべて（文字起こし、キーフレーム、
      // 処理履歴）が残っている可能性がある。ハンドルは通常、配信時（バイト列が必要）にしか発行されないため、
      // その知識は永久に参照不能になっていた。ユーザー自身による `@` 参照は配信時と同じ認可にあたるので、
      // 記録された識別情報から再アンカーし、モデルに想起用のハンドルを渡す（設計 M §9.2.1）。
      let reanchored = false;
      if (config.isOmniEnabled?.()) {
        const { reanchorRememberedMedia } = await import(
          '@qwen-code/qwen-code-core/omni'
        );
        for (const dir of config.getWorkspaceContext().getDirectories()) {
          const anchor = await reanchorRememberedMedia(
            config,
            path.resolve(dir, pathName),
          );
          if (!anchor) continue;
          rememberedMediaRefs.push({
            originalAtPath,
            pathName,
            annotation: anchor.annotation,
          });
          atPathToResolvedSpecMap.set(originalAtPath, pathName);
          onDebugMessage(
            `Path ${pathName} is gone but remembered; re-anchored as ` +
              `${anchor.resourceId} (bytes unavailable).`,
          );
          reanchored = true;
          break;
        }
      }
      if (!reanchored) {
        onDebugMessage(
          `Path ${pathName} not found. Path ${pathName} will be skipped.`,
        );
      }
    }
    if (!resolvedSuccessfully && deferredIgnoreReason) {
      ignoredByReason[deferredIgnoreReason].push(pathName);
    }
  }

  // 【補足】LLM に送るテキスト部分を組み立てる。解決できた参照は `@<解決後の指定>` に置き換え、
  // 解決できなかった参照は元のトークンのまま残す。トークン間には必要に応じて空白を補う。
  // ファイル再検証で除外されたパスを反映するため、後でもう一度呼ばれる（関数として定義している理由）。
  const buildInitialQueryText = () => {
    let text = '';
    for (let i = 0; i < commandParts.length; i++) {
      const part = commandParts[i];
      if (part.type === 'text') {
        text += part.content;
      } else {
        const resolvedSpec = atPathToResolvedSpecMap.get(part.content);
        if (i > 0 && text.length > 0 && !text.endsWith(' ')) {
          const prevPart = commandParts[i - 1];
          if (prevPart.type === 'text' || prevPart.type === 'atPath') {
            text += ' ';
          }
        }
        if (resolvedSpec) {
          text += `@${resolvedSpec}`;
        } else {
          if (
            i > 0 &&
            text.length > 0 &&
            !text.endsWith(' ') &&
            !part.content.startsWith(' ')
          ) {
            text += ' ';
          }
          text += part.content;
        }
      }
    }
    return text.trim();
  };
  let initialQueryText = buildInitialQueryText();

  // Inform user about ignored paths
  // 無視されたパスについてユーザーに知らせる（デバッグメッセージとして出力）
  const totalIgnored =
    ignoredByReason['git'].length +
    ignoredByReason['qwen'].length +
    ignoredByReason['both'].length;

  if (totalIgnored > 0) {
    const messages = [];
    if (ignoredByReason['git'].length) {
      messages.push(`Git-ignored: ${ignoredByReason['git'].join(', ')}`);
    }
    if (ignoredByReason['qwen'].length) {
      messages.push(`Qwen-ignored: ${ignoredByReason['qwen'].join(', ')}`);
    }
    if (ignoredByReason['both'].length) {
      messages.push(`Ignored by both: ${ignoredByReason['both'].join(', ')}`);
    }

    const message = `Ignored ${totalIgnored} files:\n${messages.join('\n')}`;
    onDebugMessage(message);
  }

  // Read all MCP resource references in parallel — each is an independent RPC
  // to a (possibly different) server, mirroring how the file path batches via
  // `readManyFiles`. Order is preserved so cards/labels line up with the refs.
  // A failure surfaces as an error tool-card but does NOT abort the turn.
  // すべての MCP リソース参照を並列に読み込む。各読み込みは（異なる可能性のある）サーバーへの独立した RPC であり、
  // ファイルパスを `readManyFiles` でまとめて読むのと同様の扱い。順序は保持されるので、カード/ラベルが参照と対応する。
  // 失敗はエラーのツールカードとして表示されるが、ターンは中断しない。
  // 【補足】Promise.allSettled は全 Promise の完了（成功/失敗）を待ち、各結果を { status, value | reason } で返す。
  // Promise.all と違い、1 つが失敗しても他の結果を失わない。
  const resourceReads = await Promise.allSettled(
    mcpResourceRefs.map((ref) =>
      config
        .getToolRegistry()
        .readMcpResource(ref.serverName, ref.uri, { signal }),
    ),
  );

  // URL media localization: download → recognize → promote into the omni
  // object store → upload → fileData part. Sequential (media downloads can
  // be large; parallel GiB transfers would contend), failure-isolated per
  // URL (an error card is shown and the turn continues — mirroring the MCP
  // resource block's Promise.allSettled semantics).
  // URL メディアのローカル化: ダウンロード → 認識 → omni オブジェクトストアへ格納 → アップロード → fileData Part。
  // 逐次処理とする（メディアのダウンロードは大きくなりうるため、GiB 級の並列転送は競合する）。URL ごとに
  // 失敗を分離する（エラーカードを表示してターンは継続。MCP リソース処理の Promise.allSettled の意味論に合わせる）。
  const urlMediaParts: Part[] = [];
  const urlMediaDisplays: IndividualToolCallDisplay[] = [];
  const urlMediaLabels: string[] = [];
  if (urlMediaRefs.length > 0) {
    const core = await import('@qwen-code/qwen-code-core/omni');
    for (let i = 0; i < urlMediaRefs.length; i++) {
      const ref = urlMediaRefs[i];
      const callId = `client-url-media-${userMessageTimestamp}-${i}`;
      const hostLabel = (() => {
        try {
          return new URL(ref.url).hostname;
        } catch {
          return 'invalid-url';
        }
      })();
      let tempPartPath: string | undefined;
      try {
        const store = new core.OmniObjectStore(config.storage.getQwenDir());
        const downloadsDir = path.join(store.getOmniRootDir(), 'downloads');
        const downloaded = await core.downloadMediaUrl({
          url: ref.url,
          downloadsDir,
          maxBytes: core.effectiveMaxDownloadFileBytes(config),
          signal,
        });
        tempPartPath = downloaded.partPath;
        // Full local-file pipeline on the downloaded bytes: sniff/probe/
        // hash again (the design requires re-recognition from the local
        // file — never trust transfer-time observations), guard, store,
        // upload. Displays and error messages need a stable name; use the
        // URL basename.
        // ダウンロードしたバイト列に対してローカルファイルと同じ完全なパイプラインを実行する: 形式判定/調査/
        // ハッシュを改めて行い（設計上、ローカルファイルからの再認識が必須。転送時の観測値は決して信用しない）、
        // ガード、格納、アップロード。表示とエラーメッセージには安定した名前が必要なので、URL のベース名を使う。
        const urlBase = path.basename(new URL(ref.url).pathname) || hostLabel;
        // Per-modality gate, mirroring the local-file path in fileUtils:
        // media the active model cannot consume must not be stored and
        // uploaded — the fileData part would only be replaced by an
        // unsupported-modality placeholder in the converter, after paying
        // for the upload. (The download itself is unavoidable: modality
        // is only knowable from the bytes.) A null sniff falls through to
        // the pipeline, whose recognition failure names the problem.
        // モダリティ（画像/音声/動画など）ごとのゲート。fileUtils のローカルファイル経路と同じ。アクティブなモデルが
        // 扱えないメディアは格納もアップロードもしてはならない。そうしても fileData Part はコンバーターで
        // 「非対応モダリティ」のプレースホルダーに置き換えられるだけで、アップロードの費用が無駄になる。
        // （ダウンロード自体は避けられない: モダリティはバイト列からしか分からないため。）判定結果が null の場合は
        // パイプラインに進み、そこでの認識失敗が問題を明示する。
        const modalities =
          config.getContentGeneratorConfig?.()?.modalities ?? {};
        const sniffedModality = await core.sniffFileModality(
          downloaded.partPath,
        );
        if (sniffedModality && !modalities[sniffedModality]) {
          urlMediaDisplays.push({
            callId,
            name: 'Fetch Media URL',
            description: `Download ${ref.url}`,
            status: ToolCallStatus.Error,
            resultDisplay: `Skipped ${urlBase}: the active model does not accept ${sniffedModality} input.`,
            confirmationDetails: undefined,
          });
          continue;
        }
        const delivery = await core.processMediaForOmniDelivery(
          downloaded.partPath,
          config,
          // displayName: guard/error messages must name the URL's file, not
          // the opaque staging path the download landed under. sourceUrl:
          // the staging path is deleted in the finally below, so memory
          // must anchor this media's identity to the object store and
          // record the URL as its source — a handle bound to the staging
          // path would resolve to ENOENT for the rest of the session.
          // displayName: ガード/エラーメッセージには、ダウンロード先の不透明なステージングパスではなく、
          // URL のファイル名を表示する必要がある。sourceUrl: ステージングパスは下の finally で削除されるので、
          // 記憶はこのメディアの識別情報をオブジェクトストアに結び付け、URL をその出所として記録しなければならない。
          // ステージングパスに結び付けたハンドルは、セッションの残りの間ずっと ENOENT になってしまう。
          { signal, displayName: urlBase, sourceUrl: ref.url },
        );
        // §6.2/D8 ordering contract documented on buildTranscriptParts.
        // §6.2/D8 の順序に関する契約は buildTranscriptParts に記載されている。
        const transcriptParts = core.buildTranscriptParts(
          urlBase,
          delivery.transcripts,
        );
        // Additional media Parts (multi-output fixed policies): follow the
        // primary media slot in every branch below.
        // 追加のメディア Part（複数出力の固定ポリシー）: 下のすべての分岐で、主メディアの位置の後に続ける。
        const additionalParts = core.buildAdditionalMediaParts(
          urlBase,
          delivery.additionalMedia,
        );
        // Session resource handle (memory design M §5.2): leads the part
        // group in every branch below, exactly as readMediaViaOmniDelivery
        // does it. Without this, URL-delivered media accrues memory records
        // and an issued registry binding that the model is never told about
        // — active recall rejects the unknown handle and the passive
        // selector finds no handles to consult, so the session can never
        // recall what it just spent an upload collecting. Placed FIRST so
        // the disclosure keeps its D8 adjacency to the media part.
        // セッションのリソースハンドル（記憶設計 M §5.2）: readMediaViaOmniDelivery と全く同じく、下のすべての分岐で
        // Part 群の先頭に置く。これがないと、URL で配信されたメディアは記憶レコードと発行済みのレジストリ割り当てを
        // 蓄積するのに、モデルにはそれが一切知らされない。能動的な想起は未知のハンドルを拒否し、受動的なセレクターも
        // 参照できるハンドルを見つけられないため、セッションはアップロードしてまで集めた内容を想起できなくなる。
        // 開示（disclosure）がメディア Part と D8 の隣接関係を保てるよう、先頭に置く。
        const handleParts = delivery.resourceId
          ? [
              {
                text: core.formatResourceHandleText(
                  urlBase,
                  delivery.resourceId,
                ),
              },
            ]
          : [];
        if (delivery.omission) {
          // Explicit omission (policy design §10.2): the media is withheld
          // and the omission notice text stands in its place — mirroring
          // readMediaViaOmniDelivery. Not an error: the fetch succeeded;
          // the transport guard's verdict is the content.
          // 明示的な省略（ポリシー設計 §10.2）: メディアは送らず、代わりに省略通知のテキストを置く。
          // readMediaViaOmniDelivery と同じ。これはエラーではない: 取得は成功しており、転送ガードの判定結果そのものが内容である。
          urlMediaParts.push(...handleParts);
          urlMediaParts.push({
            text: core.formatOmissionText(urlBase, delivery.omission.reason),
          });
          urlMediaParts.push(...additionalParts);
          urlMediaParts.push(...transcriptParts);
          urlMediaLabels.push(ref.url);
          urlMediaDisplays.push({
            callId,
            name: 'Fetch Media URL',
            description: `Downloaded ${ref.url}`,
            status: ToolCallStatus.Success,
            resultDisplay: `Media omitted by the omni transport guard: ${urlBase}`,
            confirmationDetails: undefined,
          });
          continue;
        }
        if (!delivery.fileUri && transcriptParts.length > 0) {
          // Pure-transcript delivery (§6.2): the policies replaced the
          // media with text-only deliverables — no media Part is emitted
          // for the primary (additional deliverables, if any, still are).
          // The primary disclosure (chained prior lossy steps, decision
          // D8) still renders: the transcript was derived through them.
          // 文字起こしのみの配信（§6.2）: ポリシーによりメディアがテキストのみの成果物に置き換えられた。
          // 主メディアについてはメディア Part を出力しない（追加の成果物があればそれは出力する）。
          // 主メディアの開示（それ以前の非可逆な処理の連鎖、決定 D8）は引き続き表示する。文字起こしはそれらを経て得られたものだから。
          urlMediaParts.push(...handleParts);
          if (delivery.disclosure) {
            urlMediaParts.push({
              text: core.formatDisclosureText(urlBase, delivery.disclosure),
            });
          }
          urlMediaParts.push(...additionalParts);
          urlMediaParts.push(...transcriptParts);
          urlMediaLabels.push(ref.url);
          urlMediaDisplays.push({
            callId,
            name: 'Fetch Media URL',
            description: `Downloaded ${ref.url}`,
            status: ToolCallStatus.Success,
            resultDisplay: `Localized ${urlBase} and delivered as transcript (omni policy).`,
            confirmationDetails: undefined,
          });
          continue;
        }
        urlMediaParts.push(...handleParts);
        // Disclosure IMMEDIATELY before its media part (decision D8):
        // provider converters that relocate media move the pair together.
        // 開示（disclosure）はメディア Part の「直前」に置く（決定 D8）。メディアの位置を移動するプロバイダーの
        // コンバーターは、この 2 つを組として一緒に移動させる。
        if (delivery.disclosure) {
          urlMediaParts.push({
            text: core.formatDisclosureText(urlBase, delivery.disclosure),
          });
        }
        urlMediaParts.push({
          fileData: {
            fileUri: delivery.fileUri,
            mimeType: delivery.mimeType,
            displayName: urlBase,
          },
        });
        urlMediaParts.push(...additionalParts);
        urlMediaParts.push(...transcriptParts);
        urlMediaLabels.push(ref.url);
        urlMediaDisplays.push({
          callId,
          name: 'Fetch Media URL',
          description: `Downloaded ${ref.url}`,
          status: ToolCallStatus.Success,
          resultDisplay: `Localized ${urlBase} (${delivery.recognized.modality}, ${(delivery.recognized.sizeBytes / 1024 / 1024).toFixed(1)}MB) and delivered via omni upload${delivery.degraded ? ' (degraded by media policy)' : ''}.`,
          confirmationDetails: undefined,
        });
      } catch (error) {
        if (signal.aborted) {
          // User cancelled mid-download: end the turn quietly instead of
          // throwing — resolveAtCommandQuery has no throw contract, and a
          // rejection here would surface as an unhandled-rejection banner
          // (cancelOngoingRequest already handles the UI reset).
          // ユーザーがダウンロード中にキャンセルした: 例外を投げずに静かにターンを終える。resolveAtCommandQuery は
          // 例外を投げない契約であり、ここで reject すると未処理の Promise 拒否（unhandled rejection）のバナーとして
          // 表示されてしまう（UI のリセットは cancelOngoingRequest がすでに処理している）。
          if (tempPartPath) {
            await fs.rm(tempPartPath, { force: true }).catch(() => {});
          }
          return {
            processedQuery: null,
            shouldProceed: false,
            toolDisplays: [...urlMediaDisplays],
            filesRead: urlMediaLabels,
            // No chat-recording entry for a user-cancelled resolution.
            // ユーザーがキャンセルした解決処理については、チャット記録のエントリを残さない。
          };
        }
        const reason = getErrorMessage(error);
        onDebugMessage(`Failed to localize media URL ${ref.url}: ${reason}`);
        urlMediaDisplays.push({
          callId,
          name: 'Fetch Media URL',
          description: `Download ${ref.url}`,
          status: ToolCallStatus.Error,
          resultDisplay: `Failed to fetch media from ${hostLabel}: ${reason}`,
          confirmationDetails: undefined,
        });
      } finally {
        if (tempPartPath) {
          await fs.rm(tempPartPath, { force: true }).catch(() => {});
        }
      }
    }
  }

  const resourceParts: Part[] = [];
  const resourceDisplays: IndividualToolCallDisplay[] = [];
  const resourceLabels: string[] = [];
  for (let i = 0; i < mcpResourceRefs.length; i++) {
    const ref = mcpResourceRefs[i];
    const label = `${ref.serverName}:${ref.uri}`;
    const callId = `client-mcp-resource-${userMessageTimestamp}-${i}`;
    const outcome = resourceReads[i];

    // 【補足】allSettled の結果が 'rejected'（読み込み失敗）ならエラーカードを出して次へ。
    if (outcome.status === 'rejected') {
      onDebugMessage(
        `Failed to read MCP resource ${label}: ${getErrorMessage(outcome.reason)}`,
      );
      resourceDisplays.push({
        callId,
        name: 'Read MCP Resource',
        description: `Read resource ${label}`,
        status: ToolCallStatus.Error,
        resultDisplay: `Failed to read resource ${label}: ${getErrorMessage(outcome.reason)}`,
        confirmationDetails: undefined,
      });
      continue;
    }

    // Shared formatter (see `formatMcpResourceContents`): caps text/blob size,
    // promotes blobs to media parts, and frames the content with attribution
    // delimiters so the model gets a clear boundary around untrusted,
    // server-supplied content. Kept identical to the `read_mcp_resource` tool.
    // 共通フォーマッター（`formatMcpResourceContents` 参照）: テキスト/blob のサイズに上限を設け、blob をメディア Part に
    // 昇格させ、出所を示す区切りで内容を囲む。これによりモデルは、サーバーが供給した信頼できない内容の境界を
    // 明確に把握できる。`read_mcp_resource` ツールと同一の処理に保つ（プロンプトインジェクション対策の一部）。
    const formatted = formatMcpResourceContents(outcome.value, label);
    if (formatted.parts.length > 0) {
      resourceParts.push(...formatted.parts);
    } else {
      // Empty read: inject the same attributed diagnostic the `read_mcp_resource`
      // tool surfaces, so the model never gets a dangling `@server:uri` with zero
      // content and zero explanation (the two paths must not diverge).
      // 空の読み込み結果: `read_mcp_resource` ツールが示すのと同じ、出所付きの診断メッセージを注入する。
      // これにより、内容も説明もない宙ぶらりんの `@server:uri` がモデルに渡ることはない（2 つの経路の挙動を分岐させてはならない）。
      resourceParts.push({ text: emptyMcpResourceText(formatted, label) });
    }
    resourceLabels.push(label);

    // Reflect what was actually injected so a success card never hides an
    // empty/truncated read (no `contents`, or only non-text/non-blob entries
    // such as resource links / metadata).
    // 実際に注入した内容を反映し、成功カードが空/切り詰められた読み込み（`contents` がない、または
    // リソースリンク/メタデータのようなテキスト・blob 以外の項目しかない）を隠さないようにする。
    resourceDisplays.push({
      callId,
      name: 'Read MCP Resource',
      description: `Read resource ${label}`,
      status: ToolCallStatus.Success,
      resultDisplay: summarizeMcpResource(formatted),
      confirmationDetails: undefined,
    });
  }

  // Fallback for lone "@" or completely invalid @-commands resulting in empty
  // initialQueryText — only when there is nothing to read at all (no valid
  // file paths, resource references, or extension mentions).
  // 単独の "@" や、すべてが無効な @ コマンドで initialQueryText が空になった場合のフォールバック。
  // 読み込むものが一切ない場合（有効なファイルパス、リソース参照、拡張機能への言及がいずれもない）に限る。
  if (
    pathSpecsToRead.length === 0 &&
    mcpResourceRefs.length === 0 &&
    mcpServerMentions.length === 0 &&
    extensionMentions.length === 0 &&
    sessionMentions.length === 0 &&
    // URL media refs count as content too: without this, a URL-only prompt
    // would run the whole download→upload pipeline and then discard the
    // delivered parts (and their display cards) via this early return.
    // URL メディア参照も内容として数える。これがないと、URL だけのプロンプトでダウンロード→アップロードの
    // パイプライン全体を実行した後に、この早期 return で配信済み Part（と表示カード）を捨ててしまう。
    urlMediaRefs.length === 0
  ) {
    onDebugMessage('No valid file paths found in @ commands to read.');
    if (initialQueryText === '@' && query.trim() === '@') {
      // If the only thing was a lone @, pass original query (which might have spaces)
      // 単独の @ だけだった場合は、元のクエリ（空白を含みうる）をそのまま渡す
      return { processedQuery: [{ text: query }], shouldProceed: true };
    } else if (!initialQueryText && query) {
      // If all @-commands were invalid and no surrounding text, pass original query
      // すべての @ コマンドが無効で周囲のテキストもない場合は、元のクエリをそのまま渡す
      return { processedQuery: [{ text: query }], shouldProceed: true };
    }
    // Otherwise, proceed with the (potentially modified) query text that doesn't involve file reading
    // それ以外は、ファイル読み込みを伴わない（書き換えられている可能性のある）クエリテキストで続行する
    return {
      processedQuery: [{ text: initialQueryText || query }],
      shouldProceed: true,
    };
  }

  // Build extension context parts and display cards for @-mentioned extensions.
  // Processed BEFORE file reads so that extension labels/displays are available
  // in the file-read error path (mirroring how resourceDisplays/resourceLabels
  // are already built before the file read).
  // Aggregate cap across all extensions to prevent unbounded context injection.
  // @ で言及された拡張機能について、コンテキスト用 Part と表示カードを構築する。ファイル読み込みより「前」に
  // 処理するので、ファイル読み込みのエラー経路でも拡張機能のラベル/表示を使える（resourceDisplays/resourceLabels が
  // ファイル読み込み前に構築されているのと同じ）。すべての拡張機能を合計した上限を設け、コンテキストの際限ない注入を防ぐ。
  // 【補足】scopedMentionEntries には拡張機能・MCP サーバー・セッションの言及をまとめて入れ、後で入力順に並べ替える。
  let extensionContextBudgetRemaining = EXTENSION_CONTEXT_BUDGET;

  const scopedMentionEntries: Array<{
    originalAtPath: string;
    part: Part;
    label: string;
    display: IndividualToolCallDisplay;
  }> = [];
  for (let i = 0; i < extensionMentions.length; i++) {
    const { originalAtPath, extension } = extensionMentions[i];
    const displayName = getSanitizedExtensionDisplayName(extension);
    const callId = `client-extension-${userMessageTimestamp}-${i}`;

    const context = await buildExtensionMentionContext(extension, {
      remainingBudget: extensionContextBudgetRemaining,
      signal,
      onDebugMessage,
    });
    extensionContextBudgetRemaining = context.remainingBudget;

    scopedMentionEntries.push({
      originalAtPath,
      part: { text: context.text },
      label: buildExtensionRef(extension.name),
      display: {
        callId,
        name: 'Activate Extension',
        description: `Activated extension ${displayName}`,
        status: ToolCallStatus.Success,
        resultDisplay: undefined,
        confirmationDetails: undefined,
      },
    });
  }

  for (let i = 0; i < mcpServerMentions.length; i++) {
    const { originalAtPath, serverName } = mcpServerMentions[i];
    scopedMentionEntries.push({
      originalAtPath,
      part: { text: buildMcpServerContextText(config, serverName) },
      label: buildMcpServerRef(serverName),
      display: {
        callId: `client-mcp-server-${userMessageTimestamp}-${i}`,
        name: 'Activate MCP Server',
        description: `Activated MCP server ${serverName}`,
        status: ToolCallStatus.Success,
        resultDisplay: undefined,
        confirmationDetails: undefined,
      },
    });
  }

  // Resolve session references: load + deterministically slim a prior session
  // and inject it as a read-only reference block. A miss (not-found / ambiguous
  // title) surfaces an error card and leaves the `@session:` token as literal
  // text (already retained above), never aborting the turn.
  // セッション参照を解決する: 過去のセッションを読み込んで決定的に軽量化し、読み取り専用の参照ブロックとして注入する。
  // 見つからない/タイトルが曖昧な場合はエラーカードを表示し、`@session:` トークンはリテラルのテキストとして
  // 残す（上ですでに保持済み）。ターンは決して中断しない。
  // 【補足】タイトル指定の場合は SessionService.findSessionsByTitle で検索し、ちょうど 1 件一致したときだけ採用する。
  const resolvedSessionIds = new Set<string>();
  for (let i = 0; i < sessionMentions.length; i++) {
    const { originalAtPath, ref } = sessionMentions[i];
    const callId = `client-session-${userMessageTimestamp}-${i}`;

    let sessionId = ref.id;
    if (!sessionId && ref.title) {
      let matches: Array<{ sessionId: string }> = [];
      try {
        matches = await new SessionService(config.getProjectRoot(), {
          worktreeRoot: config.getWorktreeRoot?.(),
        }).findSessionsByTitle(ref.title);
      } catch (error: unknown) {
        const reason = `Could not look up sessions matching "@${originalAtPath.substring(1)}" (${getErrorMessage(error)}); try a session id instead.`;
        onDebugMessage(reason);
        scopedMentionEntries.push({
          originalAtPath,
          part: { text: '' },
          label: buildSessionRef(ref.title ?? originalAtPath),
          display: {
            callId,
            name: 'Referenced Session',
            description: `Reference session "${ref.title ?? ''}"`,
            status: ToolCallStatus.Error,
            resultDisplay: reason,
            confirmationDetails: undefined,
          },
        });
        continue;
      }
      if (matches.length === 1) {
        sessionId = matches[0].sessionId;
      } else {
        const reason =
          matches.length === 0
            ? `No session matches "@${originalAtPath.substring(1)}".`
            : `"@${originalAtPath.substring(1)}" is ambiguous (${matches.length} matches); use the picker or a session id.`;
        onDebugMessage(reason);
        scopedMentionEntries.push({
          originalAtPath,
          part: { text: '' },
          label: buildSessionRef(ref.title),
          display: {
            callId,
            name: 'Referenced Session',
            description: `Reference session "${ref.title}"`,
            status: ToolCallStatus.Error,
            resultDisplay: reason,
            confirmationDetails: undefined,
          },
        });
        continue;
      }
    }

    if (!sessionId) {
      const reason = `Session reference "@${originalAtPath.substring(1)}" could not be resolved.`;
      onDebugMessage(reason);
      scopedMentionEntries.push({
        originalAtPath,
        part: { text: '' },
        label: buildSessionRef(ref.title ?? ref.id ?? originalAtPath),
        display: {
          callId,
          name: 'Referenced Session',
          description: `Reference session "${ref.title ?? ref.id ?? ''}"`,
          status: ToolCallStatus.Error,
          resultDisplay: reason,
          confirmationDetails: undefined,
        },
      });
      continue;
    }

    // Cross-form dedup: a UUID ref and a title ref may resolve to the
    // same session — skip if already injected.
    // 形式をまたいだ重複排除: UUID 指定とタイトル指定が同じセッションに解決される場合がある。注入済みならスキップする。
    if (resolvedSessionIds.has(sessionId)) {
      onDebugMessage(
        `Session reference "@${originalAtPath.substring(1)}" resolves to session ${sessionId}, which was already referenced; skipping duplicate.`,
      );
      continue;
    }
    resolvedSessionIds.add(sessionId);

    let resolved;
    try {
      resolved = await new SessionReferenceService(config.getProjectRoot(), {
        worktreeRoot: config.getWorktreeRoot?.(),
      }).resolve(sessionId, ref.title ? { title: ref.title } : {});
    } catch (error: unknown) {
      const reason = `Failed to load session "${sessionId}" (${getErrorMessage(error)}); the transcript may be corrupted or unreadable.`;
      onDebugMessage(reason);
      scopedMentionEntries.push({
        originalAtPath,
        part: { text: '' },
        label: buildSessionRef(sessionId),
        display: {
          callId,
          name: 'Referenced Session',
          description: `Reference session ${sessionId}`,
          status: ToolCallStatus.Error,
          resultDisplay: reason,
          confirmationDetails: undefined,
        },
      });
      continue;
    }

    if ('notFound' in resolved) {
      const reason = `Session "${sessionId}" not found in this project.`;
      onDebugMessage(reason);
      scopedMentionEntries.push({
        originalAtPath,
        part: { text: '' },
        label: buildSessionRef(sessionId),
        display: {
          callId,
          name: 'Referenced Session',
          description: `Reference session ${sessionId}`,
          status: ToolCallStatus.Error,
          resultDisplay: reason,
          confirmationDetails: undefined,
        },
      });
      continue;
    }

    scopedMentionEntries.push({
      originalAtPath,
      part: { text: resolved.text },
      label: buildSessionRef(sessionId),
      display: {
        callId,
        name: 'Referenced Session',
        description: `Referenced session "${resolved.meta.title}"${
          resolved.truncated ? ' (truncated)' : ''
        }`,
        status: ToolCallStatus.Success,
        resultDisplay: undefined,
        confirmationDetails: undefined,
      },
    });
  }

  // 【補足】言及の Part をユーザー入力中の出現順に並べ替える（処理は種別ごとに行ったため順序が崩れている）。
  const scopedMentionOrder = new Map(
    atPathCommandParts.map((part, index) => [part.content, index]),
  );
  scopedMentionEntries.sort(
    (a, b) =>
      (scopedMentionOrder.get(a.originalAtPath) ?? Number.MAX_SAFE_INTEGER) -
      (scopedMentionOrder.get(b.originalAtPath) ?? Number.MAX_SAFE_INTEGER),
  );
  const scopedMentionParts = scopedMentionEntries.map((entry) => entry.part);
  const scopedMentionLabels = scopedMentionEntries.map((entry) => entry.label);
  const scopedMentionDisplays = scopedMentionEntries.map(
    (entry) => entry.display,
  );

  // Read files (if any). A hard read error aborts the turn, as before — but
  // any extension/resource tool-cards already gathered are still surfaced.
  // ファイルを読み込む（あれば）。致命的な読み込みエラーは従来どおりターンを中断するが、
  // すでに集めた拡張機能/リソースのツールカードは表示される。
  const fileParts: Part[] = [];
  let fileDisplays: IndividualToolCallDisplay[] = [];
  const revalidatedPathSpecs: string[] = [];
  const revalidatedDisplayPaths = new Map<string, string>();
  const validatedPathIdentities = new Map<
    string,
    { dev: number; ino: number }
  >();
  // 【補足】再検証で弾かれたパスを、クエリ書き換え用のマップと表示ラベルから取り除くヘルパー。
  const pruneSkippedPath = (approvedPath: string) => {
    const displayPath = displayPaths.get(approvedPath);
    const displayLabels =
      displayPathsByCanonicalPath.get(approvedPath) ??
      new Set(displayPath ? [displayPath] : []);
    for (const [originalAtPath, resolvedSpec] of atPathToResolvedSpecMap) {
      if (resolvedSpec === approvedPath || displayLabels.has(resolvedSpec)) {
        atPathToResolvedSpecMap.delete(originalAtPath);
      }
    }
    for (let index = contentLabelsForDisplay.length - 1; index >= 0; index--) {
      const label = contentLabelsForDisplay[index];
      if (label === approvedPath || displayLabels.has(label)) {
        contentLabelsForDisplay.splice(index, 1);
      }
    }
  };
  // 【補足】TOCTOU（確認時と使用時の差）対策の再検証: 先の確認から読み込みまでの間にパスが
  // シンボリックリンク等で別の場所を指すよう変わっていないか、realpath が一致するか、ファイル/ディレクトリか、
  // ワークスペース内か、除外対象でないかを確認する。合格したものは dev/ino（デバイス番号/inode 番号）を記録し、
  // readManyFiles 側で実際に開いたファイルが同一かを照合させる（validatedPathIdentities）。
  for (const approvedPath of pathSpecsToRead) {
    try {
      const currentPath = await fs.realpath(approvedPath);
      const stats = await fs.stat(currentPath);
      if (
        currentPath === approvedPath &&
        (stats.isFile() || stats.isDirectory()) &&
        (isSubpath(configuredProjectTempDir, currentPath) ||
          isSubpath(projectTempDir, currentPath) ||
          config.getWorkspaceContext().isPathWithinWorkspace(currentPath)) &&
        getIgnoreReason(currentPath) === undefined
      ) {
        revalidatedPathSpecs.push(currentPath);
        const displayPath = displayPaths.get(approvedPath);
        if (displayPath) revalidatedDisplayPaths.set(currentPath, displayPath);
        validatedPathIdentities.set(currentPath, {
          dev: stats.dev,
          ino: stats.ino,
        });
      } else {
        pruneSkippedPath(approvedPath);
        onDebugMessage(
          `Path ${approvedPath} failed revalidation and will be skipped.`,
        );
      }
    } catch {
      pruneSkippedPath(approvedPath);
      onDebugMessage(
        `Path ${approvedPath} changed before it could be read and will be skipped.`,
      );
    }
  }
  initialQueryText = buildInitialQueryText();
  if (revalidatedPathSpecs.length > 0) {
    try {
      const result = await readManyFiles(config, {
        paths: revalidatedPathSpecs,
        signal,
        preserveUnsupportedImageForBridge: shouldRunVisionBridge(config),
        validatedPathIdentities,
        displayPaths: revalidatedDisplayPaths,
      });

      const parts = Array.isArray(result.contentParts)
        ? result.contentParts
        : [result.contentParts];

      fileDisplays = result.files.map((file, index) => ({
        callId: `client-read-${userMessageTimestamp}-${index}`,
        name: file.isDirectory ? 'Read Directory' : 'Read File',
        description: `@${path.basename(file.filePath)}`,
        status: file.error ? ToolCallStatus.Error : ToolCallStatus.Success,
        resultDisplay: file.error
          ? `Failed to read ${path.basename(file.filePath)}: ${file.error}`
          : undefined,
        confirmationDetails: undefined,
      }));

      if (parts.length > 0 && !result.error) {
        for (const part of parts) {
          fileParts.push(typeof part === 'string' ? { text: part } : part);
        }
      } else {
        onDebugMessage('readManyFiles returned no content or empty content.');
      }
    } catch (error: unknown) {
      const errorToolCallDisplay: IndividualToolCallDisplay = {
        callId: `client-read-${userMessageTimestamp}`,
        name: 'Read File(s)',
        description: 'Error attempting to read files',
        status: ToolCallStatus.Error,
        resultDisplay: `Error reading files (${contentLabelsForDisplay.join(', ')}): ${getErrorMessage(error)}`,
        confirmationDetails: undefined,
      };
      const errorMessage =
        typeof errorToolCallDisplay.resultDisplay === 'string'
          ? errorToolCallDisplay.resultDisplay
          : undefined;
      const labelsOnError = [
        ...scopedMentionLabels,
        ...contentLabelsForDisplay,
        ...resourceLabels,
        ...urlMediaLabels,
      ];
      return {
        processedQuery: null,
        shouldProceed: false,
        toolDisplays: [
          ...scopedMentionDisplays,
          ...resourceDisplays,
          ...urlMediaDisplays,
          errorToolCallDisplay,
        ],
        filesRead: labelsOnError,
        recording: {
          filesRead: labelsOnError,
          status: 'error',
          message: errorMessage,
        },
      };
    }
  }

  // File and resource content are grouped by type, NOT interleaved by their
  // position in the user's query. The model correlates each @-reference with
  // its content block via the "--- Content from ... ---" delimiter labels (and
  // the verbatim `@server:uri` / `@path` left in the prompt text), not by
  // positional alignment, so grouping is safe.
  // Re-anchored media: a handle annotation plus an explicit note that the
  // bytes are gone, so the model recalls instead of trying to read.
  // ファイルとリソースの内容は種類ごとにまとめ、ユーザーのクエリ内の位置に合わせて交互に並べることはしない。
  // モデルは各 @ 参照と内容ブロックの対応を、"--- Content from ... ---" という区切りラベル（とプロンプト文に
  // そのまま残した `@server:uri` / `@path`）で判断し、位置の対応には頼らないので、まとめても安全である。
  // 再アンカーしたメディア: ハンドルの注記に加え、バイト列が失われたことを明示する注記を付ける。
  // これによりモデルは読み込もうとせず、想起（recall）を使う。
  // 【補足】下の中国語の文字列は「【メディア欠落】<パス>: ファイルはもうディスク上にないため画像/音声を配信できない。
  // 処理の記憶はまだ使える — 上のハンドルで omni_recall_media_memory を呼んで取り出すこと」という意味。
  // ラベルの「(记忆)」は「（記憶）」の意。
  const rememberedMediaParts: Part[] = rememberedMediaRefs.flatMap((ref) => [
    { text: ref.annotation },
    {
      text:
        `【媒体缺失】${ref.pathName}：文件已不在磁盘上，无法投递画面/音频。` +
        `其处理记忆仍可用——用上面的句柄调用 omni_recall_media_memory 取回。`,
    },
  ]);
  const processedQueryParts: PartListUnion = [
    { text: initialQueryText },
    ...scopedMentionParts,
    ...fileParts,
    ...resourceParts,
    ...urlMediaParts,
    ...rememberedMediaParts,
  ];
  const allLabels = [
    ...scopedMentionLabels,
    ...contentLabelsForDisplay,
    ...resourceLabels,
    ...urlMediaLabels,
    ...rememberedMediaRefs.map((ref) => `${ref.pathName} (记忆)`),
  ];

  return {
    processedQuery: processedQueryParts,
    shouldProceed: true,
    toolDisplays: [
      ...scopedMentionDisplays,
      ...fileDisplays,
      ...resourceDisplays,
      ...urlMediaDisplays,
    ],
    filesRead: allLabels,
    recording: {
      filesRead: allLabels,
      status: 'success',
    },
  };
}

// 【補足】resolveAtCommandQuery の結果に副作用を加えるラッパー:
// 1. チャット記録サービスに @ コマンドの処理結果を記録する（【推測】セッション再開時の履歴復元に使われる）。
// 2. addItem が渡されていれば、ツールカードを tool_group として UI 履歴に追加する。
// use-llm-stream.ts / nonInteractiveCli.ts / opentui/live-session.ts から呼ばれる。
export async function handleAtCommand(
  params: HandleAtCommandParams,
): Promise<HandleAtCommandResult> {
  const result = await resolveAtCommandQuery(params);

  if (result.recording) {
    const chatRecorder = params.config.getChatRecordingService?.();
    chatRecorder?.recordAtCommand({
      filesRead: result.recording.filesRead,
      status: result.recording.status,
      ...(result.recording.message
        ? { message: result.recording.message }
        : {}),
      userText: params.query,
    });
  }

  if (params.addItem && result.toolDisplays && result.toolDisplays.length > 0) {
    const toolGroupItem: HistoryItemToolGroup = {
      type: 'tool_group',
      tools: result.toolDisplays,
    };
    params.addItem(toolGroupItem, params.messageId);
  }

  return {
    processedQuery: result.processedQuery,
    shouldProceed: result.shouldProceed,
    toolDisplays: result.toolDisplays,
    filesRead: result.filesRead,
  };
}
