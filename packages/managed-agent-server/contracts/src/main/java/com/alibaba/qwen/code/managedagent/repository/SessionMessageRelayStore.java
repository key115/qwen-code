package com.alibaba.qwen.code.managedagent.repository;

import java.util.List;

// 【補足】このファイルの役割: セッション間メッセージ（親子エージェント間などで、あるセッションが別のセッションへ送る
// メッセージやコマンド）を中継するための配送台帳（ledger）の読み書き（H4d-b）。
// 送信側セッションのアウトボックス（送信待ちの記録）を見つけ、宛先セッションへ確実に 1 回だけ届ける。
// - 実装は persistence の JdbcSessionMessageRelayStore。
// - 利用元は control-plane の SessionMessageRelay（設計: docs/design/2026-10-10-managed-session-message-runtime.md）。
// 中継の流れ: findPendingMessages() で配送作業が残るものを見つける → claim() で処理権を取る → 宛先を確定して
// 受領記録・入力・ウェイクを宛先にコミット → advance() で状態を進める。失敗時は scheduleRetry()（試行回数を消費しない
// 待機）/ defer()（試行回数を消費する延期）、決着がついたら classify() で最終状態（done / orphaned / unknown など）にする。
public interface SessionMessageRelayStore {
    // 【補足】1 件あたりの最大試行回数。超えても確定できなければ unknown として諦める。
    public static final int MAX_ATTEMPTS = 64;

    // 【補足】「台帳上でまだ作業が残っている」ことを表す SQL 条件の断片（台帳の別名 l を前提に、他のクエリへ埋め込んで使う）。
    // 台帳行がまだ無い、または最終状態（done / orphaned / unknown）でなく試行回数が上限未満、のいずれか。
    public static final String LEDGER_OWES_WORK = "(l.delivery_id IS NULL"
            + " OR (l.transport_state NOT IN ('done', 'orphaned', 'unknown')"
            + " AND l.attempt_count < " + MAX_ATTEMPTS + "))";

    // 【補足】配送待ちのメッセージ 1 件。domain は記録のドメイン（メッセージかコマンドか）、deliveryState は送信側記録上の
    // 配送状態、recordResourceId は本文を保存したリソース。
    public record PendingMessage(String tenantId, String senderSessionId,
            String messageId, String domain, String deliveryState,
            String recordResourceId) {
    }

    // 【補足】台帳の 1 行。targetSessionId は確定した宛先、state は中継状態、claimedBy / claimedUntil / claimGeneration は処理権、
    // attempts は試行回数、nextRetryAt は次回の実行可能時刻、lastError は直近のエラー。10 引数の補助コンストラクタは世代 0。
    public record MessageRow(String tenantId, String senderSessionId,
            String messageId, String targetSessionId, String state,
            String claimedBy, long claimedUntil, int attempts,
            long nextRetryAt, String lastError, long claimGeneration) {
        public MessageRow(String tenantId, String senderSessionId, String messageId, String targetSessionId,
                String state, String claimedBy, long claimedUntil, int attempts, long nextRetryAt, String lastError) {
            this(tenantId, senderSessionId, messageId, targetSessionId, state, claimedBy, claimedUntil,
                    attempts, nextRetryAt, lastError, 0);
        }
    }

    // 【補足】セッションの親子関係（系譜）。親セッションと、親側で子を表す実行（child run）の ID。
    public record Lineage(String parentSessionId, String parentChildRunId) {
    }

    // 【補足】送信側の記録の現在の配送状態と本文リソース。
    public record CurrentRecord(String deliveryState,
            String recordResourceId) {
    }

    // 【補足】このワーカーが今処理できる、配送作業の残るメッセージを最大 limit 件返す。
    public List<PendingMessage> findPendingMessages(String workerId, long now,
            int limit);

    // 【補足】記録の現在の状態（currentRecord は本文リソース付き、deliveryState は状態だけ）。
    public CurrentRecord currentRecord(String tenantId, String sessionId,
            String domain, String messageId);

    public String deliveryState(String tenantId, String sessionId,
            String domain, String messageId);

    // 【補足】セッションの系譜。子宛て・親宛てのメッセージが正しい親子関係に沿っているかの確認に使う。
    public Lineage lineage(String tenantId, String sessionId);

    // 【補足】同じ送信側に、より古い未決着のコマンドがあるか（コマンドは厳密に順番どおり処理するため、あれば待つ）。
    public boolean olderOpenCommand(String tenantId, String senderSessionId,
            String commandId);

    // 【補足】同じ送信側の、より古い配送待ちメッセージの本文リソース ID 一覧（同じ宛先への順序を守るために使う）。
    public List<String> olderOwedMessages(String tenantId,
            String senderSessionId, String messageId);

    // 【補足】処理権を取って台帳行を返す（取れなければ null）。find() は処理権を取らずに読む。
    public MessageRow claim(String tenantId, String senderSessionId,
            String messageId, String owner, long leaseUntil, long now);

    public MessageRow find(String tenantId, String senderSessionId, String messageId);

    // 【補足】状態を次の段階へ進め、宛先を記録する。
    public void advance(MessageRow row, String owner, String state, String targetSessionId,
            long nextRetryAt, long leaseUntil, long now);

    // 【補足】試行回数を増やさずに次回の実行時刻だけ設定する（先行メッセージ待ちなど、失敗ではない待機）。
    public void scheduleRetry(MessageRow row, String owner, long nextRetryAt, long leaseUntil, long now);

    // 【補足】失敗として試行回数を 1 増やし、エラーを記録して次回へ延期する（SessionMessageRelay は指数バックオフで間隔を決める）。
    public void defer(MessageRow row, String owner, long nextRetryAt, String lastError, long leaseUntil, long now);

    // 【補足】最終状態に分類して処理権を手放す。
    public void classify(MessageRow row, String owner, String state, String lastError, long now);
}
