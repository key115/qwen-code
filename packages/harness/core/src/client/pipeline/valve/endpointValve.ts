/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 宛先端点を解決して CustomRequest の origin に設定するバルブ EndpointValve。
// リクエストが既に origin を持つ（絶対 URL 指定）なら解決しない。持たなければ EndpointResolver.resolve() で
// 端点を得て setOrigin() し、後続の送信結果（成功/回線失敗）を ResolvedEndpoint.report() で解決側へ返す。
// outboundPipelineFactory.ts で resilience の直後に 'endpoint' として登録される。
import type {
  EndpointReportOptions,
  EndpointResolver,
} from '../../endpoint/endpointResolver.js';
import type { CustomRequest } from '../../request/customRequest.js';
import type { CustomResponse } from '../../response/customResponse.js';
import { isNetworkFailureAbort } from '../../utils/networkUtils.js';
import { collectErrorObjects } from '../../../utils/errors.js';
import { BaseValve } from './valve.js';
import { IpValveError } from './ipValve.js';
import { ValveError } from './valveError.js';

// 【補足】処理の流れ:
//   1. presetOrigin（呼び出し側が絶対 URL で指定した origin）が無ければ resolver.resolve(endpointType) を呼ぶ。
//   2. どちらも無ければ ValveError（step='resolve'）を投げる。これは本バルブ自身の失敗なので ValveError を使う。
//   3. 解決した origin を設定して後続を実行。成功なら report(success)、失敗なら原因を分類して report する。
//   4. 例外が IpValveError なら中身（cause）を取り出して再送出し、IP バルブの包みを外部に漏らさない。
//   5. finally で origin を元に戻す（同じリクエストオブジェクトの再利用時に古い origin が残らないように）。
export class EndpointValve extends BaseValve {
  constructor(private readonly resolver: EndpointResolver) {
    super();
  }

  async invoke(input: CustomRequest, output: CustomResponse): Promise<void> {
    const presetOrigin = input.origin;
    const resolvedEndpoint =
      presetOrigin !== undefined
        ? undefined
        : await this.resolver.resolve(input.endpointType);

    if (presetOrigin === undefined && resolvedEndpoint === undefined) {
      throw new ValveError(
        `cannot resolve endpoint for ${String(input.endpointType)}`,
        { valveName: 'endpoint', step: 'resolve' },
      );
    }

    if (resolvedEndpoint) input.setOrigin(resolvedEndpoint.origin);

    try {
      await this.getNext()!.invoke(input, output);
      resolvedEndpoint?.report({ outcome: 'success' });
    } catch (error) {
      resolvedEndpoint?.report(this.resolveReportOptions(error, input.signal));
      throw error instanceof IpValveError ? error.cause : error;
    } finally {
      if (resolvedEndpoint) input.setOrigin(undefined);
    }
  }

  // 【補足】失敗を「端点（回線）の失敗」とみなすかの判定。以下はいずれも端点は健全とみなして success を返す:
  //   - 呼び出し側による中断（ただしネットワーク失敗由来の内部 abort は除く）
  //   - 原因連鎖（cause / AggregateError.errors）のどこかに HTTP statusCode がある = 相手から応答が返った
  //   - IpValveError で IP 解決が使われていた = 失敗は IP 側の責任として IpValve が報告済み
  // それ以外（DNS・接続失敗など）は failure。
  private resolveReportOptions(
    error: unknown,
    signal: AbortSignal | undefined,
  ): EndpointReportOptions {
    if (signal?.aborted && !isNetworkFailureAbort(signal))
      return { outcome: 'success' };
    for (const obj of collectErrorObjects(error)) {
      const status = (obj as { statusCode?: unknown }).statusCode;
      if (typeof status === 'number') return { outcome: 'success' };
    }
    if (
      error instanceof IpValveError &&
      (error.resolvedIp !== undefined || error.presetIp !== undefined)
    )
      return { outcome: 'success' };
    return { outcome: 'failure' };
  }
}
