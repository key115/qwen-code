/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペースメモリ（remember/forget/dream）操作が失敗したときの
// エラーから、(1) エラーコード、(2) 詳細メッセージ、(3) スタックトレースを安全に取り出す。
// 取り出した文字列はクライアントへ返したりログに出したりするため、
// 認証情報（API キー、Bearer トークン、URL 内のパスワード等）を伏せ字にし（redaction）、制御文字を除去し、長さを制限する。
// 呼び出し元: packages/cli/src/serve/workspace-remember.ts、serve/acp-http/dispatch.ts、acp-integration/acpAgent.ts。

import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';

// 【補足】定数・正規表現の概要:
// - MAX_REMEMBER_ERROR_DETAILS_CHARS: 詳細/スタック文字列の最大文字数
// - MAX_REMEMBER_ERROR_CAUSE_DEPTH: error.cause を辿る最大深さ（循環や異常に深い連鎖への防御）
// - *_WITH_SEPARATORS_RE 群: トークンの途中にゼロ幅文字・制御文字・特殊空白などの「見えない区切り」を
//   挟んで伏せ字処理をすり抜ける手口に対抗するため、そうした区切りを含む形でも秘密値を検出する。
//   検出対象: Bearer/QQBot 認証ヘッダー、sk-/ghp_/glpat- 等の既知トークン接頭辞、AWS キー（AKIA/ASIA）、
//   api_key=... 形式の代入、FOO_TOKEN=... 形式の環境変数、scheme://user:pass@ 形式の URL 資格情報。
// - \p{Cf} は Unicode の書式制御文字、\p{Variation_Selector} は異体字セレクタ（u フラグで Unicode プロパティを使用）。
const MAX_REMEMBER_ERROR_DETAILS_CHARS = 1000;
const MAX_REMEMBER_ERROR_CAUSE_DEPTH = 50;
const REMEMBER_ERROR_FORMAT_RE = /[\p{Cf}]|\p{Variation_Selector}/gu;
const REMEMBER_ERROR_SPACE_SEPARATOR_RE =
  /[\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/gu;
/* eslint-disable no-control-regex */
const REMEMBER_ERROR_CREDENTIAL_SEPARATOR_RE =
  /[\x00-\x1f\x7f-\x9f\p{Cf}\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]|\p{Variation_Selector}/gu;
const REMEMBER_ERROR_AUTH_SCHEME_INVISIBLE_RE =
  /\b(Bearer|QQBot)(?:[\x00-\x1f\x7f-\x9f\p{Cf}\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]|\p{Variation_Selector})+(?=[A-Za-z0-9._~+/=-])/giu;
const REMEMBER_ERROR_AUTH_TOKEN_WITH_SEPARATORS_RE =
  /\b(Bearer|QQBot)(?:\s|[\x00-\x1f\x7f-\x9f\p{Cf}\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]|\p{Variation_Selector})+((?:[A-Za-z0-9._~+/=-]+(?:[\x00-\x1f\x7f-\x9f\p{Cf}\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]|\p{Variation_Selector})+)*[A-Za-z0-9._~+/=-]+)/giu;
const REMEMBER_ERROR_BARE_TOKEN_WITH_SEPARATORS_RE =
  /\b(?:sk-|ghp_|gho_|ghs_|ghu_|github_pat_|glpat-|xox[b]-|xox[p]-)(?:[A-Za-z0-9_-]+(?:[\x00-\x1f\x7f-\x9f\p{Cf}\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]|\p{Variation_Selector})+)*[A-Za-z0-9_-]+/gu;
const REMEMBER_ERROR_AWS_KEY_WITH_SEPARATORS_RE =
  /\b(?:AKIA|ASIA)(?:[A-Z0-9]+(?:[\x00-\x1f\x7f-\x9f\p{Cf}\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]|\p{Variation_Selector})+)*[A-Z0-9]+/gu;
const REMEMBER_ERROR_SECRET_ASSIGNMENT_WITH_SEPARATORS_RE =
  /((?:api[_-]?key|token|secret|password|pwd)[_-]?[=:]\s*)((?:\S+(?:[\x00-\x1f\x7f-\x9f\p{Cf}\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]|\p{Variation_Selector})+)*\S+)/giu;
const REMEMBER_ERROR_ENV_SECRET_ASSIGNMENT_WITH_SEPARATORS_RE =
  /([A-Z][A-Z0-9]{0,50}(?:_[A-Z0-9]{1,50}){0,10}_(?:KEY|TOKEN|SECRET|PASSWORD)\s*[=:]\s*)((?:\S+(?:[\x00-\x1f\x7f-\x9f\p{Cf}\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]|\p{Variation_Selector})+)*\S+)/gu;
const REMEMBER_ERROR_URL_CREDENTIALS_WITH_SEPARATORS_RE =
  /(\b[a-z][a-z0-9+.-]{0,31}:\/\/)([^/@\s]*(?:[\x00-\x1f\x7f-\x9f\p{Cf}\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]|\p{Variation_Selector})+[^/@\s]*)@/giu;
const REMEMBER_ERROR_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/g;
/* eslint-enable no-control-regex */
// 【補足】詳細メッセージをクライアントに見せないエラーコード（例: 管理メモリが利用不可）。
const DETAIL_SUPPRESSED_REMEMBER_ERROR_CODES = new Set([
  'managed_memory_unavailable',
]);

// 【補足】失敗診断情報。details はクライアント向け（無ければ省略）、debugDetails はログ用に必ず値を持つ、
// stack はサニタイズ済みスタックトレース。
export interface WorkspaceMemoryFailureDiagnostics {
  details?: string;
  debugDetails: string;
  stack?: string;
}

type RememberErrorExtractionTarget = 'code' | 'details' | 'stack';
type WorkspaceMemoryExtractionLogger = {
  warn(message: string, context: { extractionError: string }): void;
};

// 【補足】「エラー情報の抽出処理そのもの」が例外を投げたときに警告ログを出すコールバックを作る。
// target は抽出に失敗した対象（code/details/stack）。
export function createWorkspaceMemoryExtractionErrorLogger(
  logger: WorkspaceMemoryExtractionLogger,
): (target: RememberErrorExtractionTarget, err: unknown) => void {
  return (target, err) => {
    logger.warn(`Failed to extract workspace memory error ${target}:`, {
      extractionError: err instanceof Error ? err.message : String(err),
    });
  };
}

function reportRememberErrorExtractionFailure(
  onExtractionError:
    | ((target: RememberErrorExtractionTarget, err: unknown) => void)
    | undefined,
  target: RememberErrorExtractionTarget,
  err: unknown,
): void {
  try {
    onExtractionError?.(target, err);
  } catch {
    // Preserve fallback behavior if extraction logging fails.
    // 抽出失敗のログ出力自体が失敗しても、フォールバック動作を維持する（例外を握りつぶす）。
  }
}

// 【補足】エラーオブジェクトからコードを探す優先順: record.code → record.data.errorKind → record.data.code。
// data は ACP ブリッジ経由の JSON-RPC エラーが詳細を載せる場所。
function errorCodeFromRecord(
  record: Record<string, unknown>,
): string | undefined {
  if (typeof record['code'] === 'string') return record['code'];
  const data = record['data'];
  if (data && typeof data === 'object') {
    const dataRecord = data as Record<string, unknown>;
    if (typeof dataRecord['errorKind'] === 'string') {
      return dataRecord['errorKind'];
    }
    if (typeof dataRecord['code'] === 'string') return dataRecord['code'];
  }
  return undefined;
}

// 【補足】見つかるまで error.cause の連鎖を再帰的に辿る。WeakSet で訪問済みオブジェクトを記録し、
// cause が循環していても無限再帰しないようにする。深さ上限も併用。
function rawRememberErrorCode(
  err: unknown,
  seen: WeakSet<object>,
  depth: number,
): string | undefined {
  if (depth > MAX_REMEMBER_ERROR_CAUSE_DEPTH) return undefined;
  if (!err || typeof err !== 'object') return undefined;
  if (seen.has(err)) return undefined;
  seen.add(err);

  const record = err as Record<string, unknown>;
  const direct = errorCodeFromRecord(record);
  if (direct) return direct;

  const cause = record['cause'];
  if (cause != null) {
    return rawRememberErrorCode(cause, seen, depth + 1);
  }

  return undefined;
}

export function extractRememberErrorCode(
  err: unknown,
  fallback = 'remember_failed',
): string {
  return rawRememberErrorCode(err, new WeakSet<object>(), 0) ?? fallback;
}

// 【補足】extractRememberErrorCode の例外安全版。getter が例外を投げるような異常なエラーオブジェクトでも
// 必ず fallback を返し、抽出失敗は onExtractionError で報告する。
export function workspaceMemoryFailureCode(
  err: unknown,
  fallback = 'remember_failed',
  onExtractionError?: (
    target: RememberErrorExtractionTarget,
    err: unknown,
  ) => void,
): string {
  try {
    return extractRememberErrorCode(err, fallback);
  } catch (extractionErr) {
    reportRememberErrorExtractionFailure(
      onExtractionError,
      'code',
      extractionErr,
    );
    return fallback;
  }
}

function detailFromRecord(
  record: Record<string, unknown>,
  seen: WeakSet<object>,
  depth: number,
): string | undefined {
  // Bridge errors carry the best failure reason in `data`; top-level
  // `message` and `cause` are generic fallbacks.
  // ブリッジのエラーは最も良い失敗理由を `data` に載せている。トップレベルの `message` と `cause` は
  // 汎用的なフォールバック。
  // 【補足】優先順: data.details → data.message → message → data（文字列の場合）→ cause を再帰的に辿る。
  const data = record['data'];
  if (data && typeof data === 'object') {
    const dataRecord = data as Record<string, unknown>;
    const details = dataRecord['details'];
    if (typeof details === 'string' && details.length > 0) return details;
    const message = dataRecord['message'];
    if (typeof message === 'string' && message.length > 0) return message;
  }

  const message = record['message'];
  if (typeof message === 'string' && message.length > 0) return message;

  if (typeof data === 'string' && data.length > 0) return data;

  const cause = record['cause'];
  if (cause != null) {
    return rawRememberErrorDetails(cause, seen, depth + 1);
  }

  return undefined;
}

function rawRememberErrorDetails(
  err: unknown,
  seen: WeakSet<object>,
  depth: number,
): string | undefined {
  if (depth > MAX_REMEMBER_ERROR_CAUSE_DEPTH) return undefined;
  if (typeof err === 'string' && err.length > 0) return err;
  if (!err || typeof err !== 'object') return undefined;
  if (seen.has(err)) return undefined;
  seen.add(err);
  return detailFromRecord(err as Record<string, unknown>, seen, depth);
}

// 【補足】詳細メッセージ用: 認証スキーム直後の見えない文字を空白に、書式文字を削除、特殊空白と
// 制御文字（改行含む）を空白に置換して 1 行に近い形にする。
function replaceControlChars(details: string): string {
  return details
    .replace(REMEMBER_ERROR_AUTH_SCHEME_INVISIBLE_RE, '$1 ')
    .replace(REMEMBER_ERROR_FORMAT_RE, '')
    .replace(REMEMBER_ERROR_SPACE_SEPARATOR_RE, ' ')
    .replace(REMEMBER_ERROR_CONTROL_RE, ' ');
}

// 【補足】スタック用: replaceControlChars と同様だが、改行・CR・タブは行構造を保つため残す。
function replaceStackControlChars(stack: string): string {
  return stack
    .replace(REMEMBER_ERROR_AUTH_SCHEME_INVISIBLE_RE, '$1 ')
    .replace(REMEMBER_ERROR_FORMAT_RE, '')
    .replace(REMEMBER_ERROR_SPACE_SEPARATOR_RE, ' ')
    .replace(REMEMBER_ERROR_CONTROL_RE, (char) =>
      char === '\n' || char === '\r' || char === '\t' ? char : ' ',
    );
}

// 【補足】秘密値の途中に挟まった見えない区切り文字を取り除き、トークンを連続した文字列に戻す。
// これにより後段の redactLogCredentials（通常の伏せ字処理）が正しく検出・マスクできる。
// 例: "Bearer abc<ゼロ幅空白>def" → "Bearer abcdef" → 伏せ字化。
function collapseCredentialSeparators(text: string): string {
  return text
    .replace(
      REMEMBER_ERROR_URL_CREDENTIALS_WITH_SEPARATORS_RE,
      (_match, scheme: string, userinfo: string) =>
        `${scheme}${userinfo.replace(REMEMBER_ERROR_CREDENTIAL_SEPARATOR_RE, '')}@`,
    )
    .replace(
      REMEMBER_ERROR_AUTH_TOKEN_WITH_SEPARATORS_RE,
      (_match, scheme: string, token: string) =>
        `${scheme} ${token.replace(REMEMBER_ERROR_CREDENTIAL_SEPARATOR_RE, '')}`,
    )
    .replace(REMEMBER_ERROR_BARE_TOKEN_WITH_SEPARATORS_RE, (token) =>
      token.replace(REMEMBER_ERROR_CREDENTIAL_SEPARATOR_RE, ''),
    )
    .replace(REMEMBER_ERROR_AWS_KEY_WITH_SEPARATORS_RE, (token) =>
      token.replace(REMEMBER_ERROR_CREDENTIAL_SEPARATOR_RE, ''),
    )
    .replace(
      REMEMBER_ERROR_SECRET_ASSIGNMENT_WITH_SEPARATORS_RE,
      (_match, prefix: string, value: string) =>
        `${prefix}${value.replace(REMEMBER_ERROR_CREDENTIAL_SEPARATOR_RE, '')}`,
    )
    .replace(
      REMEMBER_ERROR_ENV_SECRET_ASSIGNMENT_WITH_SEPARATORS_RE,
      (_match, prefix: string, value: string) =>
        `${prefix}${value.replace(REMEMBER_ERROR_CREDENTIAL_SEPARATOR_RE, '')}`,
    );
}

// 【補足】スタックは改行を区切り文字として扱うと行をまたいで結合してしまうので、
// 改行を保ったまま行ごとに collapseCredentialSeparators を適用する（split の捕獲グループで改行も配列に残す）。
function collapseCredentialSeparatorsByStackLine(stack: string): string {
  return stack
    .split(/(\r\n|\n|\r)/)
    .map((part) =>
      part === '\r\n' || part === '\n' || part === '\r'
        ? part
        : collapseCredentialSeparators(part),
    )
    .join('');
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

// 【補足】切断位置がサロゲートペア（UTF-16 で 2 単位になる絵文字等）の真ん中なら、1 つ手前で切る。
function truncateBeforeDanglingSurrogate(
  details: string,
  cutPoint: number,
): number {
  const beforeCut = details.charCodeAt(cutPoint - 1);
  const atCut = details.charCodeAt(cutPoint);
  if (isHighSurrogate(beforeCut) && isLowSurrogate(atCut)) {
    return cutPoint - 1;
  }
  return cutPoint;
}

function capRememberErrorText(redacted: string): string {
  if (redacted.length <= MAX_REMEMBER_ERROR_DETAILS_CHARS) return redacted;
  const truncationSuffix = '... [truncated]';
  const cutPoint = truncateBeforeDanglingSurrogate(
    redacted,
    MAX_REMEMBER_ERROR_DETAILS_CHARS - truncationSuffix.length,
  );
  return `${redacted.slice(0, cutPoint)}${truncationSuffix}`;
}

function redactAndCapRememberErrorText(normalized: string): string | undefined {
  const redacted = redactLogCredentials(normalized).trim();
  if (!redacted) return undefined;
  return capRememberErrorText(redacted);
}

function sanitizeRememberErrorDetails(details: string): string | undefined {
  // Keep credential normalization before redaction; auth schemes and token
  // values may otherwise be split by invisible characters.
  // 資格情報の正規化は伏せ字処理より前に行うこと。そうしないと認証スキームやトークン値が
  // 見えない文字で分断され、検出をすり抜けてしまう。
  // 【補足】処理順: 区切り除去 → 制御文字置換 → 伏せ字（redactLogCredentials）→ trim → 長さ制限。
  return redactAndCapRememberErrorText(
    replaceControlChars(collapseCredentialSeparators(details)),
  );
}

function sanitizeRememberErrorStack(stack: string): string | undefined {
  return redactAndCapRememberErrorText(
    replaceStackControlChars(collapseCredentialSeparatorsByStackLine(stack)),
  );
}

export function extractRememberErrorDetails(err: unknown): string | undefined {
  const raw = rawRememberErrorDetails(err, new WeakSet<object>(), 0);
  if (!raw) return undefined;
  return sanitizeRememberErrorDetails(raw);
}

export function extractRememberErrorStack(err: unknown): string | undefined {
  if (!(err instanceof Error) || !err.stack) return undefined;
  return sanitizeRememberErrorStack(err.stack);
}

export function shouldSuppressRememberErrorDetails(code: string): boolean {
  return DETAIL_SUPPRESSED_REMEMBER_ERROR_CODES.has(code);
}

// 【補足】失敗時の診断情報をまとめて作る公開関数。details と stack の抽出を個別の try/catch で囲み、
// 片方が失敗してももう片方は返せるようにする。details が取れなければ debugDetails は
// '<details unavailable>' になる。
export function workspaceMemoryFailureDiagnostics(
  err: unknown,
  onExtractionError?: (
    target: RememberErrorExtractionTarget,
    err: unknown,
  ) => void,
): WorkspaceMemoryFailureDiagnostics {
  let details: string | undefined;
  let stack: string | undefined;
  try {
    details = extractRememberErrorDetails(err);
  } catch (extractionErr) {
    reportRememberErrorExtractionFailure(
      onExtractionError,
      'details',
      extractionErr,
    );
    details = undefined;
  }
  try {
    stack = extractRememberErrorStack(err);
  } catch (extractionErr) {
    reportRememberErrorExtractionFailure(
      onExtractionError,
      'stack',
      extractionErr,
    );
    stack = undefined;
  }
  return {
    ...(details ? { details } : {}),
    debugDetails: details ?? '<details unavailable>',
    ...(stack ? { stack } : {}),
  };
}
