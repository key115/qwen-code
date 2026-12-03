package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessDisabledException;

import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: Hosted Harness（エージェント実行デーモンへの接続）が無効な構成で使われる
// HarnessConnector の「何もしない」実装（Null Object パターン）。isAvailable() は false を返し、
// それ以外の操作はすべて HarnessDisabledException を投げる。
// 生成元: server/.../config/HarnessConfiguration.unavailableHarnessConnector()
// （他の HarnessConnector Bean がないときだけ登録される @ConditionalOnMissingBean）。
// これにより、Harness なしでもサーバーを起動でき、呼び出し側は null チェックなしで一貫したエラーを得られる。
public class UnavailableHarnessConnector implements HarnessConnector {
    @Override
    public boolean isAvailable() {
        return false;
    }

    @Override
    public Attachment createOrLoad(String tenantId, String sessionId,
            boolean loadExisting) {
        throw unavailable();
    }

    @Override
    public Attachment recoverManagedRuntime(String tenantId, String sessionId,
            boolean cancellation) {
        throw unavailable();
    }

    @Override
    public Admission submit(String tenantId, String sessionId,
            String promptId,
            List<Map<String, Object>> input, String payloadDigest) {
        throw unavailable();
    }

    @Override
    public SourceStream stream(String tenantId, String sessionId,
            long lastEventId,
            String eventEpoch) {
        throw unavailable();
    }

    @Override
    public void cancel(String tenantId, String sessionId) {
        throw unavailable();
    }

    // 【補足】revision 付きの版も、revision なしの版へ委譲して同じ例外を投げる。
    @Override
    public void rename(String tenantId, String sessionId, String title, long revision) {
        rename(tenantId, sessionId, title);
    }

    @Override
    public void rename(String tenantId, String sessionId, String title) {
        throw unavailable();
    }

    @Override
    public String closeSession(String tenantId, String sessionId) {
        throw unavailable();
    }

    // 【補足】専用の例外型にしているので、control-plane/.../session/HarnessCoordinator が
    // 「一時障害」ではなく「設定で無効」と判別でき、再試行回数を使い果たさずにターンを保留できる。
    private static HarnessDisabledException unavailable() {
        return new HarnessDisabledException("Hosted Harness is disabled");
    }
}
