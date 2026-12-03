package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.repository.ChildResultRelayStore;
import com.alibaba.qwen.code.managedagent.repository.WakeRecoveryStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import org.apache.commons.lang3.StringUtils;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

// 【補足】このファイルの役割: 「ウェイク復旧（wake recovery）」の定期走査ジョブ。
// Harness（エージェント実行ランタイム）側の担当者（writer）が失われたのに、コミット済みで未処理の入力が残っている
// セッションを見つけ、Harness に読み込み直させて（起こして）処理を再開させる。イベント通知が失われた場合の保険。
// - 永続化側は contracts の repository/WakeRecoveryStore（実装 JdbcWakeRecoveryStore）。
// - 子セッション（サブエージェント実行）の場合は ChildResultRelayStore から親の実行状態を読み、
//   親が既に終了・停止要求済みなら起こさない。
// - セッションストア有効時（qwen.managed-agent.session-store.enabled=true）のみ Bean 化される。
// 詳細設計: docs/design/2026-10-18-hosted-wake-recovery.md
@Service
@ConditionalOnProperty(prefix = "qwen.managed-agent.session-store", name = "enabled", havingValue = "true")
public class WakeRecovery {
    private static final Logger LOG = LoggerFactory.getLogger(WakeRecovery.class);
    private static final int SCAN_LIMIT = 8;
    private final WakeRecoveryStore store;
    private final HarnessConnector harness;
    private final ChildResultRelayStore records;
    private final String defaultWorkspace;

    public WakeRecovery(WakeRecoveryStore store, HarnessConnector harness,
            ChildResultRelayStore records, ManagedAgentSettings properties) {
        this.store = store;
        this.harness = harness;
        this.records = records;
        defaultWorkspace = StringUtils.defaultIfBlank(properties.getSessionStore().getWorkspaceId(),
                properties.getRuntimeBroker().getWorkspaceId());
    }

    // 【補足】既定 2 秒ごと（設定 qwen.managed-agent.wake-recovery.scan-delay で変更可）に実行される。
    // 1 回の走査で最大 SCAN_LIMIT(8) 件の候補を処理する。手順:
    //   1. Harness が使えなければ何もしない（起こす先がないため）
    //   2. findPending() で候補を取得し、claim() で処理権を取る（複数ノードで同じ候補を二重処理しない）
    //   3. 印（stamped）の無い候補はジャーナル再生で未処理入力の有無を確認・記録し、無ければスキップ
    //   4. 子セッションなら親の子実行（child run）を確認し、終了済み/停止要求済みなら pending=false にしてスキップ
    //   5. harness.recoverForWake() で Harness にセッションを読み込み直させる
    // 例外は候補単位で warn ログにして次の候補へ進む（次回の走査で再試行される）。
    @Scheduled(scheduler = "wakeRecoveryScheduler", fixedDelayString = "${qwen.managed-agent.wake-recovery.scan-delay:2s}")
    public void scan() {
        if (!harness.isAvailable()) {
            return;
        }
        for (var candidate : store.findPending(defaultWorkspace, SCAN_LIMIT)) {
            try {
                if (!store.claim(candidate)) {
                    continue;
                }
                // A stamped head's seal already proved a due input at this
                // revision; only an unstamped head needs the journal replay.
                // 印付きのヘッドは封印時にこのリビジョンで期限に達した入力があると確認済みである。
                // ジャーナルの再生が必要なのは印のないヘッドだけ。
                if (!candidate.stamped()) {
                    var proof = store.hasPendingInput(candidate);
                    if (proof.isEmpty()) {
                        continue;
                    }
                    boolean pending = proof.get();
                    if (!store.recordPending(candidate, pending) || !pending) {
                        continue;
                    }
                }
                if (candidate.parentSessionId() != null) {
                    var run = records.childRunBody(candidate.tenantId(), candidate.parentSessionId(),
                            candidate.parentChildRunId());
                    if (run == null) {
                        throw new IllegalStateException("Child wake recovery cannot read its parent run");
                    }
                    if (ManagedExtensionRecords.isTerminalRunState(run.path("run").path("state").asText())
                            || run.path("stopRequested").asBoolean()) {
                        store.recordPending(candidate, false);
                        continue;
                    }
                }
                harness.recoverForWake(candidate.tenantId(), candidate.sessionId());
                LOG.info("wake recovery attached tenant={} session={}", candidate.tenantId(), candidate.sessionId());
            } catch (RuntimeException failure) {
                LOG.warn("wake recovery deferred tenant={} session={} failure={}", candidate.tenantId(),
                        candidate.sessionId(), failure.getMessage(), failure);
            }
        }
    }
}
