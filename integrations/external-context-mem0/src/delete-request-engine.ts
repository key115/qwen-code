/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  applyAuthentication,
  readBoundedBody,
  type FetchLike,
} from './request-engine.js';
import { isDeletionContent, isMemoryId } from './delete-profile.js';
import type {
  DeleteProvider,
  DeleteRuntimeConfiguration,
  ForgetReason,
  ForgetResult,
} from './types.js';

// 【補足】このファイルの役割: 削除ダイアレクトに従って、レコードの取得（GET）と「確認付き削除」を行うエンジン。
// delete-main.ts で生成され、delete-mcp.ts の context_get / context_forget から DeleteProvider として呼ばれる。
// 削除（forget）の流れ:
//   1. 対象を GET し、ID・設定された全 scope・本文が承認された内容と完全一致するか確認
//   2. 一致したときだけ DELETE を 1 回送る
//   3. DELETE が成功したら、もう一度 GET して「存在しない」ことを確認できたときだけ deleted
// 1 回の呼び出し全体（GET → DELETE → GET）に設定の timeoutMs が 1 つだけかかる（承認待ちの時間は含まない）。
// 注意: 最後の GET と DELETE はアトミックではないので、その間の更新も削除され得る（README 参照）。

// 【補足】GET の解釈結果（内部用）。found = 一致して本文あり、absent = 存在しない（ダイアレクトの notFound 形式）、
// unavailable = 存在するが scope が一致しない（他のスコープのレコードなので本文を見せない）。
type Target =
  | { status: 'found'; content: string }
  | { status: 'absent' | 'unavailable' };

export function createDeleteRequestEngine(
  runtime: DeleteRuntimeConfiguration,
  fetcher: FetchLike = fetch,
): DeleteProvider {
  // 【補足】GET / DELETE 共通の URL と RequestInit を作る。
  // URL = origin + basePath（末尾 / 除去）+ pathPrefix + encodeURIComponent(ID) + pathSuffix。
  // 例: pathPrefix "/memories/"、ID "abc-123"、pathSuffix "" → /memories/abc-123
  // 中断シグナルは呼び出し元の signal と timeoutMs を合成したもので、この 1 つを GET・DELETE・GET で共有する
  // （つまり 3 ステップ全体で 1 つの期限になる）。`'manual' as const` は型をリテラルに固定するため。
  function request(memoryId: string, signal: AbortSignal) {
    const url = new URL(runtime.instance.endpoint.origin);
    url.pathname = `${runtime.instance.endpoint.basePath.replace(/\/$/u, '')}${runtime.dialect.record.pathPrefix}${encodeURIComponent(memoryId)}${runtime.dialect.record.pathSuffix}`;
    const headers = new Headers({ accept: 'application/json' });
    applyAuthentication(headers, runtime);
    return {
      url,
      init: {
        headers,
        redirect: 'manual' as const,
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(runtime.instance.timeoutMs),
        ]),
      },
    };
  }

  // 【補足】対象を GET して解釈する。手順:
  //   1. 200 以外: 404 かつ notFound が 'http-404' なら absent、それ以外は例外（判定不能）
  //   2. 200 で JSON が null かつ notFound が 'null-200' なら absent
  //   3. オブジェクトでない、または error がある → 例外
  //   4. idField の値が要求した ID と一致しなければ例外（別レコードを返された）
  //   5. 設定された scope（user_id / agent_id / app_id）のどれかが一致しなければ unavailable
  //      （他スコープのレコードの本文を漏らさない）
  //   6. 本文（contentField）が文字列で妥当なら found
  // 例外は呼び出し側で failed / verification_failed / unknown に変換される。
  async function readTarget(
    memoryId: string,
    url: URL,
    init: RequestInit,
  ): Promise<Target> {
    init.signal?.throwIfAborted();
    const response = await fetcher(url, { ...init, method: 'GET' });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      if (
        response.status === 404 &&
        runtime.dialect.record.notFound === 'http-404'
      )
        return { status: 'absent' };
      throw new Error('Target read failed.');
    }
    const value: unknown = JSON.parse(await readBoundedBody(response));
    if (value === null && runtime.dialect.record.notFound === 'null-200')
      return { status: 'absent' };
    if (!isRecord(value) || hasError(value)) throw new Error('Invalid target.');
    const { idField, contentField } = runtime.dialect.record;
    if (value[idField] !== memoryId) throw new Error('Invalid target.');
    for (const [key, field] of [
      ['userId', 'user_id'],
      ['agentId', 'agent_id'],
      ['appId', 'app_id'],
    ] as const) {
      const expected = runtime.instance.scope[key];
      if (expected !== undefined && value[field] !== expected)
        return { status: 'unavailable' };
    }
    const content = value[contentField];
    if (typeof content !== 'string' || !isDeletionContent(content))
      throw new Error('Invalid target.');
    return { status: 'found', content };
  }

  // 【補足】DeleteProvider の実装をオブジェクトリテラルで返す（内部関数 request / readTarget はクロージャーとして共有）。
  return {
    // 【補足】context_get 用。ID を検証して GET し、found なら本文を、absent / unavailable なら unavailable を返す。
    // 存在しないのか他スコープなのかは区別せずに返す（他スコープのレコードの存在を推測させないため）。
    async get({ memoryId, signal }) {
      if (!isMemoryId(memoryId)) return { status: 'failed' };
      try {
        signal.throwIfAborted();
        const { url, init } = request(memoryId, signal);
        const target = await readTarget(memoryId, url, init);
        init.signal.throwIfAborted();
        return target.status === 'found'
          ? { status: 'found', memoryId, content: target.content }
          : { status: 'unavailable', memoryId };
      } catch {
        return { status: 'failed', memoryId };
      }
    },
    // 【補足】context_forget 用。submitted フラグで「DELETE を送ったか」を記録し、
    // 例外時の結果を分ける: 送る前なら not_deleted（キャンセルなら cancelled、それ以外は verification_failed）、
    // 送った後なら unknown（削除されたかもしれない）。
    // DELETE 応答は 2xx で、本文が上限内の妥当な JSON であることだけを確認する（内容のフィールドは見ない）。
    // 204 No Content などの空本文は JSON.parse が失敗するので unknown になる。
    async forget({ memoryId, expectedContent, signal }) {
      const validId = isMemoryId(memoryId);
      const notDeleted = (reason: ForgetReason): ForgetResult => ({
        status: 'not_deleted',
        ...(validId ? { memoryId } : {}),
        reason,
      });
      if (!validId || !isDeletionContent(expectedContent))
        return notDeleted('invalid_input');
      let submitted = false;
      try {
        signal.throwIfAborted();
        const { url, init } = request(memoryId, signal);
        const target = await readTarget(memoryId, url, init);
        init.signal.throwIfAborted();
        if (target.status !== 'found') return notDeleted('target_unavailable');
        if (target.content !== expectedContent)
          return notDeleted('target_changed');
        submitted = true;
        const response = await fetcher(url, { ...init, method: 'DELETE' });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          return { status: 'unknown', memoryId };
        }
        JSON.parse(await readBoundedBody(response));
        const after = await readTarget(memoryId, url, init);
        init.signal.throwIfAborted();
        return {
          status: after.status === 'absent' ? 'deleted' : 'unknown',
          memoryId,
        };
      } catch {
        return submitted
          ? { status: 'unknown', memoryId }
          : notDeleted(signal.aborted ? 'cancelled' : 'verification_failed');
      }
    },
  };
}

// 【補足】error / errors フィールドが null 以外の値を持っていればエラー応答とみなす。
function hasError(value: Record<string, unknown>): boolean {
  return ['error', 'errors'].some(
    (key) => value[key] !== undefined && value[key] !== null,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
