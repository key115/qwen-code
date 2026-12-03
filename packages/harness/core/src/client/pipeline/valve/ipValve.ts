/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 宛先ホスト名ではなく解決済み IP へ直結させるバルブ IpValve と、その失敗を包む IpValveError。
// IpResolver（ip/ipResolver.ts）で origin の直結候補 IP を求め、CustomRequest.setIp() に設定する。
// 【補足】buildCustomOutboundPipeline() には組み込まれておらず、現状はテスト（ipValve.test.ts）でのみ生成される。
// EndpointValve は IpValveError を見て「IP 経由の失敗か」を判定し、cause を取り出して再送出する。
import type {
  IpReportOptions,
  IpResolver,
  ResolvedIp,
} from '../../ip/ipResolver.js';
import type { CustomRequest } from '../../request/customRequest.js';
import type { CustomResponse } from '../../response/customResponse.js';
import { isNetworkFailureAbort } from '../../utils/networkUtils.js';
import { runLogger } from '../../../utils/runLogger.js';
import { BaseValve } from './valve.js';
import { ValveError } from './valveError.js';

// 【補足】後続（送信）での失敗を、どの IP を使っていたかという証跡（evidence）付きで包むエラー。
// resolvedIp / presetIp のどちらかがあれば、EndpointValve はその失敗を端点ではなく IP の問題とみなす。
// 【注意: 実装との差異】valveError.ts の JSDoc は「下流バルブのエラーを ValveError で包み直すな」と定めているが、
// IpValve は後続の失敗を IpValveError（ValveError のサブクラス）で包んでいる。EndpointValve が cause を
// 取り出して元のエラーに戻す前提の、例外的な設計と考えられる【推測】。
export class IpValveError extends ValveError {
  readonly resolvedIp?: ResolvedIp;
  readonly presetIp?: string;

  constructor(
    cause: unknown,
    evidence: { resolvedIp?: ResolvedIp; presetIp?: string } = {},
  ) {
    super(cause instanceof Error ? cause.message : String(cause), {
      valveName: 'ip',
      step: 'send',
      cause,
    });
    this.name = 'IpValveError';
    this.resolvedIp = evidence.resolvedIp;
    this.presetIp = evidence.presetIp;
  }
}

export class IpValve extends BaseValve {
  constructor(private readonly ipResolver: IpResolver) {
    super();
  }

  async invoke(input: CustomRequest, output: CustomResponse): Promise<void> {
    const presetIp = input.ip;
    let resolvedIp: ResolvedIp | undefined;
    // 【補足】IP が事前指定されておらず origin が分かっているときだけ解決する。解決自体の失敗は致命的にせず、
    // 警告ログを出してホスト名での送信にフォールバックする。
    if (presetIp === undefined && input.origin !== undefined) {
      try {
        resolvedIp = await this.ipResolver.resolve(input.origin);
      } catch (error) {
        runLogger.warn('[ip] resolve failed; sending by hostname', {
          origin: input.origin,
          error_type: error instanceof Error ? error.name : typeof error,
        });
      }
    }

    // 【補足】以降は EndpointValve と同じパターン: 設定 → 後続実行 → 成否を report → finally で元に戻す。
    if (resolvedIp) input.setIp(resolvedIp.ip);

    try {
      await this.getNext()!.invoke(input, output);
      resolvedIp?.report({ outcome: 'success' });
    } catch (error) {
      resolvedIp?.report(this.resolveReportOptions(error, input.signal));
      throw new IpValveError(error, { resolvedIp, presetIp });
    } finally {
      if (resolvedIp) input.setIp(undefined);
    }
  }

  // 【補足】呼び出し側の中断、または HTTP ステータス付きのエラー（相手が応答した）は IP の失敗ではないので success。
  private resolveReportOptions(
    error: unknown,
    signal: AbortSignal | undefined,
  ): IpReportOptions {
    if (signal?.aborted && !isNetworkFailureAbort(signal))
      return { outcome: 'success' };
    const statusCode = (error as { statusCode?: unknown } | undefined)
      ?.statusCode;
    return { outcome: typeof statusCode === 'number' ? 'success' : 'failure' };
  }
}
