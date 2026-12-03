package com.alibaba.qwen.code.runtimebroker.spi;

import java.util.Map;
import java.util.concurrent.CompletionStage;

/**
 * Operator-run placement service for Session-exclusive tool workers. The
 * provider owns only the physical lifecycle; the Broker mints identity and
 * attests every endpoint it returns.
 *
 * 日本語
 * 運用者（operator）が運営する、Session 専用ツール Worker の配置サービス。プロバイダーが担うのは物理的な
 * ライフサイクル（起動・停止）だけで、識別子の発行と、返されたすべてのエンドポイントの検証（attest）は Broker が行う。
 *
 * 【補足】このファイルの役割: external-scratch / external-workspace 種別で使う、外部 HTTP プロバイダーとの通信口。
 * 実装は runtime-external モジュールの ExternalHttpRuntimeClient。戻り値の CompletionStage は Java の非同期結果
 * （JavaScript の Promise に相当）。プロバイダーを信用しすぎない設計で、返ってきた endpoint は Broker が
 * ManagedContextProtocol の attestation で本物か確かめてから使う。
 */
public interface ExternalRuntimeClient {
    /** Idempotent on {@code provisionRequestId}; returns {@code handle} and {@code endpoint}. （{@code provisionRequestId} について冪等（同じ ID で何度呼んでも 1 台だけ用意される）。{@code handle} と {@code endpoint} を返す。） */
    public CompletionStage<Map<String, Object>> provision(Map<String, Object> request);

    /** Returns {@code state} RUNNING, STARTING, GONE or UNKNOWN, and {@code endpoint} when RUNNING. （{@code state} として RUNNING / STARTING / GONE / UNKNOWN を返し、RUNNING のときは {@code endpoint} も返す。） */
    public CompletionStage<Map<String, Object>> observe(Map<String, Object> request);

    /**
     * Reattaches the provider to the persisted original Worker after a
     * provider-process restart. The request carries the original boot, scope,
     * handle and endpoint; implementations must never provision a replacement.
     *
     * 日本語
     * プロバイダープロセスの再起動後に、永続化しておいた元の Worker へプロバイダーを再接続する。
     * 要求には元の boot・スコープ・ハンドル・エンドポイントが含まれる。実装は決して代わりの Worker を新規作成してはならない。
     * 【補足】代わりを作ると、元の Worker 上の作業状態（ファイル等）を失ったまま別物として続行してしまうため。
     */
    public CompletionStage<Map<String, Object>> reattach(Map<String, Object> request);
}
