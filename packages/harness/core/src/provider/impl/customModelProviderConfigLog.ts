/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: BYOK（利用者持ち込み API キー）設定の操作（list/create/update/delete/check）
// 1 回ごとの構造化ログを、秘密情報を漏らさない形で出力する。
// - 生成元: customModelProviderConfigCommon.ts の createConfigOperationLog()、
//   provider/custom/customProviderManager.ts。
// - 出力先は runLogger（デバッグ用の実行ログ）。1 行 1 JSON で `[custom-provider] {...}` 形式。
// - API キー・URL のクエリ文字列・`token=...` のような値をすべて [REDACTED] に置換してから書き出す。

import { redactTextForDebug } from '../../qoder/log-redaction.js';
import { runLogger } from '../../utils/runLogger.js';
import { CUSTOM_MODEL_PROVIDER_CONFIG_ERROR } from './customModelProviderConfigCommon.js';

// 【補足】ログに出せるのはスカラー値だけ（オブジェクトを入れられない型にして、設定全体の誤出力を防ぐ）。
type LogFields = Record<string, string | number | boolean | null | undefined>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>) : undefined;
}

/** Only diagnostic text is transformed; request data and errors are untouched. （変換するのは診断用テキストだけで、リクエストデータやエラー自体は変更しない） */
// 【補足】マスキング手順:
//   1. 登録された秘密値ごとに、そのまま / trim 済み / JSON エスケープ形 / URL エンコード形の変種を集める
//   2. 長い順に [REDACTED] へ置換（短い値を先に置換すると、長い値の一部だけが残ってしまうため）
//   3. URL はオリジンとパスだけを残す（ユーザー情報・クエリ・フラグメントを削除）
//   4. `sk-...` / `key-...` 形式のキーや `api_key=...` / `token: ...` などの値もパターンで伏せる
//   5. 改行・タブを空白に置換して 1 行化し、redactTextForDebug で 1024 文字に切り詰め・追加マスク
export function safeConfigLogText(
  text: string,
  secrets: readonly string[] = [],
): string {
  let safe = text;
  const variants = new Set<string>();
  for (const secret of secrets
    .flatMap((value) => [value, value.trim()])
    .filter(Boolean)) {
    variants.add(secret);
    variants.add(JSON.stringify(secret).slice(1, -1));
    try {
      variants.add(encodeURIComponent(secret));
    } catch {
      // Malformed UTF-16 is still a validation input worth diagnosing.
      // 不正な UTF-16（片割れのサロゲート等）でも、検証入力として診断する価値があるので例外は無視して続行する。
    }
  }
  for (const value of [...variants].sort((a, b) => b.length - a.length)) {
    safe = safe.split(value).join('[REDACTED]');
  }
  safe = safe.replace(/https?:\/\/[^\s"'<>]+/gi, (value) => {
    try {
      const url = new URL(value);
      // Userinfo, query strings and fragments can contain arbitrary credentials.
      // ユーザー情報（user:pass@）・クエリ文字列・フラグメントには任意の資格情報が含まれ得るので除去する。
      return `${url.origin}${url.pathname}`;
    } catch {
      return '[invalid URL]';
    }
  });
  return redactTextForDebug(
    safe
      .replace(/\b(?:sk-|key-)[\w-]+/gi, '[REDACTED]')
      .replace(
        /((?:api[_-]?key|password|secret|token|authorization)\s*[=:]\s*)[^\s,;]+/gi,
        '$1[REDACTED]',
      )
      .replace(/[\r\n\t]/g, ' '),
    1024,
  );
}

/** A per-operation context, shared only by this config request's helpers. （操作 1 回分のログ文脈。この設定リクエストを処理するヘルパー間でだけ共有する） */
// 【補足】使い方の流れ: new で生成 → addSecrets でマスク対象を登録 → context で stage や識別子を追記 →
// run(operation) で処理を実行し、成功/失敗/キャンセルと所要時間を 1 行で記録する。
export class CustomModelProviderConfigLog {
  private readonly fields: LogFields;
  private readonly startedAt = Date.now();
  private readonly secrets = new Set<string>();

  // 【補足】stage は処理段階（validation → lock → read → parse → persist など）。呼び出し側が context() で
  // 更新し、失敗時にどの段階で落ちたかを判別できるようにする。
  constructor(operation: string, requestId?: string) {
    this.fields = {
      operation,
      request_id: requestId ?? 'local',
      stage: 'validation',
    };
  }

  addSecrets(...values: unknown[]): void {
    for (const value of values) {
      if (typeof value === 'string' && value) this.secrets.add(value);
    }
  }

  context(fields: LogFields): void {
    Object.assign(this.fields, fields);
  }

  captureError(error: unknown): void {
    // Keep transport details before callers normalize the error for the wire.
    // 呼び出し側がエラーを通信用（wire）に正規化してしまう前に、通信層の詳細情報を記録しておく。
    this.context(this.errorFields(error));
  }

  event(event: string, fields: LogFields = {}): void {
    this.write('log', { ...this.fields, event, ...fields });
  }

  warning(event: string, error: unknown, fields: LogFields = {}): void {
    this.write('warn', {
      ...this.fields,
      event,
      ...this.errorFields(error),
      ...fields,
    });
  }

  // 【補足】操作を実行し結果をログに残す。例外は記録後そのまま再 throw する（ログは振る舞いを変えない）。
  // ログレベルの決め方: キャンセル → log、保存失敗や lock/read/parse/暗号化/persist 段階での失敗 → error
  // （設定ファイル破損などの深刻な問題）、それ以外（入力不正など）→ warn。
  async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    try {
      const result = await operation();
      this.write('log', {
        ...this.fields,
        result: 'success',
        duration_ms: Date.now() - this.startedAt,
      });
      return result;
    } catch (error) {
      const cancelled = signal?.aborted === true;
      const failure = this.errorFields(error);
      const level = cancelled
        ? 'log'
        : failure['code'] === CUSTOM_MODEL_PROVIDER_CONFIG_ERROR.persistFailed ||
            ['lock', 'read', 'parse', 'decrypt', 'encrypt', 'persist'].includes(
              String(this.fields['stage']),
            )
          ? 'error'
          : 'warn';
      this.write(level, {
        ...this.fields,
        ...failure,
        result: cancelled ? 'cancelled' : 'failed',
        duration_ms: Date.now() - this.startedAt,
      });
      throw error;
    }
  }

  // 【補足】エラーオブジェクトから、ログに出してよいスカラー値（name, code, field, HTTP ステータス等）だけを抜き出す。
  private errorFields(error: unknown): LogFields {
    const record = asRecord(error) ?? {};
    const cause = asRecord(record['cause']);
    const scalar = (value: unknown) =>
      typeof value === 'string' || typeof value === 'number'
        ? value
        : undefined;
    // JSON parser errors may quote raw settings (including unknown credentials).
    // JSON パーサーのエラーメッセージは生の設定内容（未知の資格情報を含む）を引用することがあるため、
    // parse 段階では固定文言に差し替え、cause のメッセージも出さない。
    const parsing = this.fields['stage'] === 'parse';
    return Object.fromEntries(
      Object.entries({
        error_name: scalar(record['name']),
        code: scalar(record['code']),
        field: scalar(record['field']),
        reason: parsing
          ? this.fields['operation'] === 'catalog'
            ? 'Failed to parse provider catalog'
            : 'Failed to parse stored provider configuration'
          : error instanceof Error
            ? error.message
            : String(error),
        cause_code: scalar(cause?.['code']),
        cause: parsing ? undefined : scalar(cause?.['message']),
        http_status: scalar(record['httpStatus'] ?? record['status']),
        upstream_code: scalar(record['upstreamCode']),
      }).filter(([, value]) => value !== undefined),
    );
  }

  private write(level: 'log' | 'warn' | 'error', fields: LogFields): void {
    // Whitelisted scalar fields only: never serialize configs, errors or headers.
    // 許可されたスカラー項目だけを出す。設定・エラー・ヘッダーのオブジェクトを丸ごとシリアライズしてはならない。
    try {
      const safe = Object.fromEntries(
        Object.entries(fields).map(([key, value]) => [
          key,
          typeof value === 'string'
            ? safeConfigLogText(value, [...this.secrets])
            : value,
        ]),
      );
      runLogger[level](`[custom-provider] ${JSON.stringify(safe)}`);
    } catch {
      // Diagnostics must not affect a successful mutation or mask its error.
      // 診断ログの失敗が、成功した更新処理に影響したり、本来のエラーを覆い隠したりしてはならない。
    }
  }
}
