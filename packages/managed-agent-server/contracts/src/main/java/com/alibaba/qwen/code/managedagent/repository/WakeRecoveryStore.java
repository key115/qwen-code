package com.alibaba.qwen.code.managedagent.repository;

import java.util.List;
import java.util.Optional;

// 【補足】このファイルの役割: 「ウェイク復旧（wake recovery）」のための読み書き。writer（Harness）が失われた後に、
// コミット済みなのにまだ処理されていない入力が残っているセッションを見つけ、Harness に読み込み直させる（起こす）。
// イベント転送の通知が失われても、この定期走査（保険）で必ず拾える。
// - 実装は persistence の JdbcWakeRecoveryStore。
// - 利用元は control-plane の WakeRecovery.scan()（既定 2 秒ごと）。手順:
//   1. findPending() で候補を取得  2. claim() で処理権を取る
//   3. 印（stamped）の無い候補は hasPendingInput() でジャーナルを再生して未処理入力の有無を確認し、recordPending() で記録
//   4. 子セッションなら親の実行が終了・停止要求済みでないか確認  5. Harness の recoverForWake() で読み込み直す
// 詳細は docs/design/2026-10-18-hosted-wake-recovery.md。
public interface WakeRecoveryStore {
    /** {@code stamped}: a clean suspension certified a due deliverable input at this revision. （{@code stamped}: 正常な中断が、このリビジョンで期限に達した配送可能な入力があると証明済みであること。） */
    // 【補足】候補 1 件。journalRevision / committedSequence / compactedThroughRevision はジャーナルの位置、
    // parentSessionId / parentChildRunId は子セッションの場合の親とその子実行の ID。
    public record Candidate(String tenantId, String workspaceId, String sessionId,
            long journalRevision, long committedSequence, long compactedThroughRevision,
            String parentSessionId, String parentChildRunId, boolean stamped) {
    }

    // 【補足】ウェイク走査が必要と印の付いた、所有者（writer）のいない ACTIVE な公開セッションのヘッドを、再試行時刻の
    // 古い順に最大 limit 件返す。保留中（wake pending）と分かっているものを先に、足りなければそれ以外も返す。
    public List<Candidate> findPending(String defaultWorkspace, int limit);

    // 【補足】候補の処理権を取る。他のノードが先に取っていれば false。
    public boolean claim(Candidate candidate);

    // 【補足】ジャーナルを再生して、未処理の入力があるかを判定する。判定できなければ空（今回は見送り）。
    public Optional<Boolean> hasPendingInput(Candidate candidate);

    // 【補足】判定結果を記録する。記録できなかった（状態が変わっていた）場合は false。
    public boolean recordPending(Candidate candidate, boolean pending);
}
