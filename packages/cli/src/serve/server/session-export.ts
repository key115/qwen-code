/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）の HTTP API で、保存済みセッションの会話記録
// （transcript）を html / md / json / jsonl のいずれかの形式でエクスポートする処理をまとめたもの。
// - 主な呼び出し元: packages/cli/src/serve/routes/session.ts の handleSessionExport()
//   （GET .../session/:id/export）と、packages/cli/src/serve/conversations/standalone-session-service.ts。
// - 形式の検証は parseSessionExportFormat()（packages/cli/src/serve/routes/standalone-sessions.ts からも利用）。
// - 実際の整形処理は CLI の /export コマンドと共通の packages/cli/src/ui/utils/export/ を再利用している。
// - 読み込みは core の SessionService（ディスク上の JSONL ファイル）経由で、アクティブ/アーカイブ済みの両方に対応する。
import {
  SessionService,
  type SessionArchiveState,
} from '@qwen-code/qwen-code-core';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import {
  collectSessionData,
  generateExportFilename,
  normalizeSessionData,
  toHtml,
  toJson,
  toJsonl,
  toMarkdown,
  type ExportConfig,
  type ExportSessionData,
} from '../../ui/utils/export/index.js';

// Archived export materializes the full transcript in memory, so it stays
// bounded at 256 MiB rather than inheriting the 1 GiB streaming index ceiling.
//
// 日本語
// アーカイブ済みセッションのエクスポートは会話記録全体をメモリ上に展開するため、
// ストリーミング索引用の上限 1 GiB をそのまま使わず、256 MiB に制限している。
// 【補足】この上限を超えると core 側の loadArchivedSession() が SessionTranscriptTooLargeError を
// 投げる（ファイルサイズを読み込み前に確認する）。メモリ枯渇でデーモン全体が落ちるのを防ぐための安全弁。
export const ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024;

// 【補足】`as const` を付けると配列が readonly のタプル型になり、要素が string ではなく
// 'html' | 'md' | ... のリテラル型として保持される（Java の enum に近い使い方）。
const SESSION_EXPORT_FORMATS = ['html', 'md', 'json', 'jsonl'] as const;

// 【補足】`(typeof X)[number]` は「配列 X の要素型」を取り出す型演算。
// 結果は 'html' | 'md' | 'json' | 'jsonl' のユニオン型になり、定数配列と型定義を一元管理できる。
export type SessionExportFormat = (typeof SESSION_EXPORT_FORMATS)[number];

// 【補足】形式ごとの MIME タイプ（HTTP の Content-Type に使う）と整形関数の組。
interface ExportFormatDefinition {
  mimeType: string;
  // `records` is required because the HTML path cannot render without it: the
  // document projector is the only HTML implementation left, and it projects
  // from original records rather than from the normalized session data. The
  // other formatters take `ExportSessionData` alone and simply ignore the
  // second argument, which structural typing allows. Keep the signature shared
  // so a caller cannot pick a format and then forget to pass records.
  //
  // 日本語
  // HTML 形式は `records` が無いと描画できないため、この引数は必須にしている。
  // HTML を生成できる実装はドキュメントプロジェクター（document projector）だけになっており、
  // それは正規化済みのセッションデータではなく元のレコードから投影（project）するためである。
  // 他の整形関数は `ExportSessionData` だけを受け取り 2 番目の引数を単に無視するが、
  // 構造的型付け（structural typing）によりそれが許される。
  // シグネチャを共通にしておくことで、呼び出し側が形式を選んだあとに records を渡し忘れることを防ぐ。
  // 【補足】TypeScript では引数が少ない関数を、引数が多い関数型の変数に代入できる
  // （Java のインターフェース実装のような厳密なシグネチャ一致は不要）。
  render: (data: ExportSessionData, records: readonly unknown[]) => string;
}

// 【補足】Record<SessionExportFormat, ...> にすることで、形式を追加したときに
// ここへの定義漏れがコンパイルエラーになる（網羅性チェック）。
const EXPORT_FORMATS: Record<SessionExportFormat, ExportFormatDefinition> = {
  html: {
    mimeType: 'text/html; charset=utf-8',
    render: toHtml,
  },
  md: {
    mimeType: 'text/markdown; charset=utf-8',
    render: toMarkdown,
  },
  json: {
    mimeType: 'application/json; charset=utf-8',
    render: toJson,
  },
  jsonl: {
    mimeType: 'application/jsonl; charset=utf-8',
    render: toJsonl,
  },
};

// 【補足】エクスポート結果。ルート側でこれを Content-Type / Content-Disposition（filename）/
// 本文としてそのまま HTTP レスポンスに書き出す。
export interface SessionExportResult {
  format: SessionExportFormat;
  filename: string;
  mimeType: string;
  content: string;
}

// 【補足】クエリパラメータ `format` を検証する。
// - 未指定（undefined）なら既定の 'html'
// - 文字列以外（`?format=a&format=b` で配列になる場合など）や未知の値なら undefined を返し、
//   呼び出し側（routes/session.ts）が 400 Bad Request を返す。
export function parseSessionExportFormat(
  rawFormat: unknown,
): SessionExportFormat | undefined {
  if (rawFormat === undefined) return 'html';
  if (typeof rawFormat !== 'string') return undefined;
  return SESSION_EXPORT_FORMATS.includes(rawFormat as SessionExportFormat)
    ? (rawFormat as SessionExportFormat)
    : undefined;
}

// 【補足】対応形式の一覧をコピーして返す（エラーメッセージで許可値を示す用途）。
// スプレッド `[...X]` で複製するのは、readonly 配列を呼び出し側に変更されないようにするため。
export function sessionExportFormatValues(): SessionExportFormat[] {
  return [...SESSION_EXPORT_FORMATS];
}

// 【補足】セッションの会話記録を読み込み、指定形式の文字列に変換して返す。
// 処理の流れ:
// 1. ワークスペース（workspaceCwd）単位の SessionService を作る。runtimeBaseDir / worktreeRoot は
//   指定されたときだけ渡す（`...(cond ? {k: v} : {})` は「条件付きでプロパティを足す」TS/JS の定番パターン）。
// 2. archiveState が 'archived' ならアーカイブ領域から（サイズ上限付きで）、それ以外は通常領域から読む。
// 3. 見つからなければ SessionNotFoundError（ルート側で 404 に変換される）。
// 4. collectSessionData → normalizeSessionData で共通の中間表現にし、形式ごとの render() で文字列化する。
export async function exportSessionTranscript(params: {
  workspaceCwd: string;
  sessionId: string;
  format: SessionExportFormat;
  archiveState?: SessionArchiveState;
  config?: ExportConfig;
  runtimeBaseDir?: string;
  worktreeRoot?: string;
}): Promise<SessionExportResult> {
  const { workspaceCwd, sessionId, format } = params;
  const service = new SessionService(workspaceCwd, {
    ...(params.runtimeBaseDir !== undefined
      ? { runtimeBaseDir: params.runtimeBaseDir }
      : {}),
    ...(params.worktreeRoot !== undefined
      ? { worktreeRoot: params.worktreeRoot }
      : {}),
  });
  const sessionData =
    params.archiveState === 'archived'
      ? await service.loadArchivedSession(sessionId, {
          maxBytes: ARCHIVED_EXPORT_MAX_TRANSCRIPT_BYTES,
        })
      : await service.loadSession(sessionId);
  if (!sessionData) {
    throw new SessionNotFoundError(sessionId);
  }

  const exportConfig = params.config ?? {};
  const collected = await collectSessionData(
    sessionData.conversation,
    exportConfig,
  );
  const normalized = normalizeSessionData(
    collected,
    sessionData.conversation.messages,
    exportConfig,
  );
  const formatDefinition = EXPORT_FORMATS[format];
  return {
    format,
    filename: generateExportFilename(format),
    mimeType: formatDefinition.mimeType,
    content: formatDefinition.render(
      normalized,
      sessionData.conversation.messages,
    ),
  };
}
