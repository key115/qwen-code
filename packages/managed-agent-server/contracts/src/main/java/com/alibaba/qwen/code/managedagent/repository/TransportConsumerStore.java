package com.alibaba.qwen.code.managedagent.repository;

import java.util.List;
import java.util.Optional;
import java.util.OptionalLong;
import java.util.Set;

// 【補足】このファイルの役割: イベント転送（EventTransport。メッセージキュー経由で「セッションに新しい入力が来た」
// 「イベントが増えた」などの通知を受け取る仕組み）の受信側が、通知を受けて動いてよいかを SQL で確かめるための読み取り。
// 通知はあくまで「早めに SQL を見るきっかけ」で、判断は必ず DB の内容で行う（通知の欠落・重複に強くするため）。
// - 実装は persistence の JdbcTransportConsumerStore。
// - 利用元: control-plane の TransportWakeActivator（ウェイク通知）、EventTransportConsumer（実体化通知）、
//   OwnerSubscriptions（どのセッションを自分が保持しているか）。
public interface TransportConsumerStore {
    /**
     * {@code backstopOwned}: a clean suspension stamped this revision, and its
     * stamp shows nothing deliverable or a due time still ahead, so the wake
     * backstop owns the next attempt.
     *
     * 日本語
     * {@code backstopOwned}: 正常な中断（clean suspension）がこのリビジョンに印を付けており、その印が「配送できるものが
     * 無い」か「期限がまだ先」であることを示すので、次の試行はウェイクのバックストップ（定期的な保険の処理）が担当する。
     * 【補足】ウェイクの可否判定に使う情報。sessionStatus はセッションの状態、workspaceId はジャーナルの Workspace、
     * headState はジャーナルヘッドの状態、committedSequence はコミット済みの位置、liveWriter は有効な writer がいるか。
     */
    public record WakeFence(String sessionStatus, String workspaceId,
            String headState, long committedSequence, boolean liveWriter,
            boolean backstopOwned) {
        /** Whether a wake may act: an ACTIVE Session with an ACTIVE or SEALED journal head. （ウェイクが動いてよいか。セッションが ACTIVE で、ジャーナルヘッドが ACTIVE または SEALED であること。） */
        public boolean open() {
            return "ACTIVE".equals(sessionStatus)
                    && ("ACTIVE".equals(headState) || "SEALED".equals(headState));
        }
    }

    // 【補足】セッションのウェイク可否の判断材料。セッションが無ければ空。
    public Optional<WakeFence> wakeFence(String tenantId, String sessionId);

    // 【補足】sessionIds のうち、writerId が現在 writer として保持しているセッションの集合。
    public Set<String> heldBy(String writerId, String tenantId,
            List<String> sessionIds);

    // 【補足】ウェイク通知の処理権を取る。処理済み位置（watermark）を sequence へ進められたときだけ true。
    // 同じか古い sequence の通知は拒否されるので、重複通知で二重に動かない。
    public boolean claimWake(String tenantId, String sessionId,
            long sequence);

    // 【補足】メッセージ投影がどの sequence まで反映済みか。セッションが無ければ空。
    // EventTransportConsumer は通知の sequence がこれ以下なら重複として無視する。
    public OptionalLong materializedThrough(String tenantId,
            String sessionId);

    // 【補足】セッションが属する Workspace の ID。
    public Optional<String> workspaceOf(String tenantId, String sessionId);
}
