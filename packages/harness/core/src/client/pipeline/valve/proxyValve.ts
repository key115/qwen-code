/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: HTTP プロキシ経路を選んでリクエストに設定するバルブ ProxyValve。
// プロキシ URL は proxy/proxyInstance.ts の ProxyInstance（プロセス全体で 1 つ）から取り、
// NO_PROXY 等で迂回すべき origin でなければ CustomRequest.setProxy() で設定する。
// 実際のプロキシ経由接続は transport/httpTransport.ts 側（request.proxy を見て dispatcher を選ぶ）で行う。
import type { CustomRequest } from '../../request/customRequest.js';
import type { CustomResponse } from '../../response/customResponse.js';
import type { ProxyInstance } from '../../proxy/proxyInstance.js';
import { BaseValve } from './valve.js';

/**
 * Selects and applies a proxy route before passing the input to the next stage.
 *
 * The instance is never constructed here: the composition root owns it and
 * passes the same one to every pipeline it assembles. `undefined` means this
 * pipeline leaves routing to the process-wide fetch default.
 *
 * ProxyInstance resolves process-level configuration; origin is used only for
 * target-specific bypass evaluation.
 *
 * 日本語
 * 次の段へ渡す前に、プロキシ経路を選んでリクエストに適用する。
 *
 * インスタンスはここでは生成しない: 構成ルート（composition root）が所有し、組み立てる全パイプラインへ同じものを渡す。
 * `undefined` の場合、このパイプラインは経路選択をプロセス全体の fetch 既定動作に任せる。
 *
 * ProxyInstance はプロセスレベルの設定を解決する。origin は宛先ごとの迂回（bypass）判定にだけ使う。
 * 【補足】buildCustomOutboundPipeline() は options.proxyInstance を渡すが、customClientImpl.ts も
 * provider/custom/request.ts も現状 proxyInstance を指定していないため、そこでは常に undefined となる。
 */
export class ProxyValve extends BaseValve {
  constructor(private readonly proxyInstance: ProxyInstance | undefined) {
    super();
  }

  async invoke(input: CustomRequest, output: CustomResponse): Promise<void> {
    const origin = input.origin;
    const proxyUrl = this.proxyInstance?.resolve();
    if (
      origin !== undefined &&
      proxyUrl !== undefined &&
      !this.proxyInstance?.bypass(origin)
    ) {
      input.setProxy(proxyUrl);
    }
    await this.getNext()!.invoke(input, output);
  }
}
