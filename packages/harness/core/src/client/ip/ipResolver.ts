/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 宛先ホスト名の代わりに直接接続する IP アドレス（直結候補）を解決する
// インターフェース群を定義する。利用者は pipeline/valve/ipValve.ts の IpValve。
// 【補足】なお buildCustomOutboundPipeline()（pipeline/outboundPipelineFactory.ts）は IpValve を組み込んでいないため、
// 現状の Custom Provider 経路ではこの解決は使われない（EndpointValve が IpValveError を参照するのみ）。

/**
 * 直连候选 IP 的来源标签。品牌化字符串：core 不解释取值，
 * 具体来源常量由各 client 侧具象化。
 *
 * 日本語
 * 直結候補 IP の出所ラベル。ブランド型（branded）の文字列で、core は値を解釈しない。
 * 具体的な出所定数は各クライアント側で定義する。
 */
declare const ipSource: unique symbol;
export type IpSource = string & {
  readonly [ipSource]: 'IpSource';
};

/** 一次直连候选尝试的反馈参数。 （1 回の直結候補試行の結果フィードバック用パラメーター。） */
export interface IpReportOptions {
  /** failure 仅指线路失败，不包括业务拒绝或取消。 （failure は回線の失敗のみを指し、業務上の拒否やキャンセルは含まない。） */
  readonly outcome: 'success' | 'failure';
}

/** 一次出站请求的目标IP。 （1 回の出站リクエストの宛先 IP。report で成否を解決側へ通知する。） */
export interface ResolvedIp {
  readonly ip: string;
  readonly source: IpSource;
  readonly report: (options: IpReportOptions) => void;
}

/** 按目标 origin 解析直连候选，返回最优的一个；undefined 表示无候选。 （宛先 origin から直結候補を解決し、最適な 1 つを返す。undefined は候補なし（ホスト名で送信）を意味する。） */
export interface IpResolver {
  resolve(origin: string): Promise<ResolvedIp | undefined>;
}
