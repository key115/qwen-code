// 【補足】このファイルの役割: セッションの「作成元（source）」メタデータの型・定数・検証関数をまとめる。
// sourceType は作成元の種類（例: 'default'、'standalone'、'scheduled_task'）、sourceId はその中での識別子。
// 作成元はセッション一覧のフィルタリングや、スケジュールタスク実行・スタンドアロンセッションの判別に使われる。
// 主な呼び出し元:
// - packages/cli/src/serve/routes/session.ts / session-catalog.ts / acp-http/dispatch.ts の parseSessionSource()
//   （HTTP リクエストの sourceType / sourceId を検証）
// - packages/cli/src/acp-integration/acpAgent.ts（ACP の _meta['qwen.session.source'] から作成元を取り出す）
// - packages/cli/src/serve/create-sub-session.ts、conversations/standalone-session-service.ts
// パッケージ外からは `@qwen-code/acp-bridge/sessionSource` としても参照される。
export interface SessionSourceMetadata {
  sourceType?: string;
  sourceId?: string;
}

// 【補足】ACP リクエストの _meta 内で作成元情報を格納するキー（acpAgent.ts の getSessionSource() が読む）。
// sourceType は英小文字で始まる 1〜64 文字（英小文字・数字・_・-）、sourceId は最大 256 文字。
// 'standalone' は予約済みの作成元種別、daemonOwnedStandaloneCreation は
// 「デーモンが所有するスタンドアロンセッションの作成」を示す _meta 内のフラグ名。
export const SESSION_SOURCE_META_KEY = 'qwen.session.source';
export const SESSION_SOURCE_TYPE_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
export const MAX_SESSION_SOURCE_ID_LENGTH = 256;
export const STANDALONE_SESSION_SOURCE_TYPE = 'standalone';
export const DAEMON_OWNED_STANDALONE_CREATION_KEY =
  'daemonOwnedStandaloneCreation';

// 【補足】作成元が予約語 'standalone' かどうかの型ガード。戻り値型の
// `sourceType is typeof STANDALONE_SESSION_SOURCE_TYPE` は、true の分岐で sourceType を
// リテラル型 'standalone' に絞り込む（`typeof 定数` は値ではなく型を取り出す TypeScript の構文）。
export function isReservedStandaloneSessionSourceType(
  sourceType: unknown,
): sourceType is typeof STANDALONE_SESSION_SOURCE_TYPE {
  return sourceType === STANDALONE_SESSION_SOURCE_TYPE;
}

/**
 * Creator attribution of the fresh child session a per-run scheduled task
 * dispatches each fire into. The child keeps the `default` source type so it
 * lists alongside ordinary conversations (a task's bound controller session is
 * `scheduled_task`, which the default session list filters out); the id prefix
 * is what marks it as a task run. The web-shell sidebar mirrors the prefix
 * literally — it cannot import this package.
 *
 * 日本語
 * スケジュールタスクの「実行ごとに新規作成する」モードで、発火のたびにディスパッチされる
 * 新しい子セッションの作成元情報。子セッションは `default` の作成元種別を保つので、通常の会話と
 * 一緒に一覧に並ぶ（タスクに紐づく制御用セッションは `scheduled_task` で、既定のセッション一覧からは
 * 除外される）。タスク実行であることを示すのは ID の接頭辞のほう。web-shell のサイドバーは
 * このパッケージを import できないため、同じ接頭辞を文字列リテラルとして複製している。
 */
export const SCHEDULED_TASK_RUN_SOURCE_TYPE = 'default';
export const SCHEDULED_TASK_RUN_SOURCE_ID_PREFIX = 'scheduled_task_run:';

// 【補足】作成元が「スケジュールタスクの実行用子セッション」かどうか。
// `source.sourceId?.startsWith(...) === true` は、sourceId が undefined のとき `?.` により
// undefined が返るため、`=== true` で明示的に boolean 化している。
// 呼び出し元: packages/cli/src/serve/create-sub-session.ts、conversations/standalone-session-service.ts
export function isScheduledTaskRunSource(
  source: SessionSourceMetadata,
): boolean {
  return (
    source.sourceType === SCHEDULED_TASK_RUN_SOURCE_TYPE &&
    source.sourceId?.startsWith(SCHEDULED_TASK_RUN_SOURCE_ID_PREFIX) === true
  );
}

// 【補足】外部入力（HTTP ボディやクエリ）の sourceType / sourceId を検証する。
// 戻り値は成功時のメタデータか `{ error }` のユニオン型で、例外は投げない（呼び出し側が 400 応答に変換する）。
// 判定の流れ:
// 1. 両方 undefined → 空オブジェクト（作成元指定なし）
// 2. sourceType が文字列でない／パターン不一致 → エラー（sourceId だけの指定もここで弾かれる）
// 3. sourceId 未指定 → sourceType のみ
// 4. sourceId が空・長すぎ・制御文字（0〜31 と 127）を含む → エラー
// `[...sourceId]` はスプレッド構文で、文字列をコードポイント単位の配列に分解する。
export function parseSessionSource(
  sourceType: unknown,
  sourceId: unknown,
): SessionSourceMetadata | { error: string } {
  if (sourceType === undefined && sourceId === undefined) return {};
  if (
    typeof sourceType !== 'string' ||
    !SESSION_SOURCE_TYPE_PATTERN.test(sourceType)
  ) {
    return {
      error: '`sourceType` must match [a-z][a-z0-9_-]{0,63} when provided',
    };
  }
  if (sourceId === undefined) return { sourceType };
  if (
    typeof sourceId !== 'string' ||
    sourceId.length === 0 ||
    sourceId.length > MAX_SESSION_SOURCE_ID_LENGTH ||
    [...sourceId].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  ) {
    return {
      error: `\`sourceId\` must be a non-empty string of at most ${MAX_SESSION_SOURCE_ID_LENGTH} characters without control characters`,
    };
  }
  return { sourceType, sourceId };
}
