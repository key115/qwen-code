package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;

// 【補足】このファイルの役割: Managed Agent のセッション（ma_session テーブルのルート行）が
// 「Workspace CSI 専用のプライベートセッション（is_csi_guard = true で固定されたもの）」かどうかを判定し、
// そうであれば従来（legacy）の Managed Agent API による変更操作を 409 で拒否するガード。
// JdbcManagedSessionStore など同パッケージの永続化クラスから、セッション変更の前に呼ばれる。
// このディレクトリはアーカイブ（ビルド対象外）であり、is_csi_guard 列は現行スキーマから削除済み（README.md 参照）。
// MySQL（InnoDB）の REPEATABLE READ 分離レベルにおける「一貫性読み取り（ロックしない SELECT）」と
// 「ロック読み取り（SELECT ... FOR UPDATE）」の違い、ギャップロック、デッドロック回避が設計の要点になっている。
final class ManagedLegacySessionGuard {
    private ManagedLegacySessionGuard() { }

    static boolean isPrivate(JdbcTemplate jdbc, String tenantId, String sessionId) {
        // The pin columns are written only with the root, so a consistent
        // read decides a visible root without locking it. A locking probe
        // that found no pinned idx_ma_session_csi_guard entry left a gap
        // lock over later Sessions, including other tenants' first roots
        // (#13996), and locking an ordinary root here would precede the
        // placement guard that lockPublicationWriter takes next.
        //
        // 日本語
        // 固定（pin）列はルート行と同時にしか書き込まれないため、見えているルートについては
        // ロックせずに一貫性読み取り（consistent read）だけで判定できる。以前のようにロック付きで
        // 調べると、固定済みの idx_ma_session_csi_guard エントリが見つからなかった場合に、後続のセッション
        // （他テナントの最初のルートも含む）にまたがるギャップロック（gap lock）が残ってしまった（#13996）。
        // また、ここで通常のルートをロックすると、直後に lockPublicationWriter が取る配置ガード
        // （placement guard）より先にロックを取ることになり、ロック順序が崩れる。
        // 【補足】処理の流れ:
        //   1. まずロックなしで pin を読む。FALSE（＝ルートは存在し、CSI 固定ではない）なら即 false を返す。
        //   2. TRUE または null（スナップショットに見えない）なら、FOR UPDATE で現在値を読み直して判定する。
        if (Boolean.FALSE.equals(pin(jdbc, tenantId, sessionId, false))) {
            return false;
        }
        // A pinned root, or one outside this snapshot, is read current and
        // locked by its primary key. Behind a tenant guard that read can
        // close a cycle with a pinned CSI Session's continuation, so a
        // deadlock victim here is named like the guard side (#13800 R1-1).
        // 固定済みのルート、またはこのスナップショットに含まれないルートは、現在の状態を
        // 主キーで読み取ってロックする。テナントガードの取得後にこの読み取りを行うと、
        // CSI に固定されたセッションの継続処理と循環待ちになる場合がある。このため、ここで
        // デッドロックの解消対象に選ばれた場合は、ガード側と同じ名前で扱う（#13800 R1-1）。
        return JdbcManagedSessionStore.namedRootDeadlock(() ->
                Boolean.TRUE.equals(pin(jdbc, tenantId, sessionId, true)));
    }

    /**
     * A current-read variant for a caller that already holds placement and takes
     * the Session root and head next (the projection collector). The consistent
     * fast path in {@link #isPrivate} would fix the caller's REPEATABLE READ view
     * before those locks, hiding a lease committed while the caller waits on the
     * head lock (R2-1). A primary-key locking read decides the pin without fixing
     * the view, keeps root-before-head, and leaves no cross-tenant pin-index gap
     * (#13996).
     *
     * 日本語
     * 既に配置（placement）ロックを持ち、次にセッションのルートとヘッドをロックする呼び出し元
     * （projection collector）向けの、現在値読み取り（current read）版。{@link #isPrivate} の一貫性読み取りによる
     * 高速経路を使うと、それらのロックを取る前に呼び出し元の REPEATABLE READ のスナップショット（view）が
     * 確定してしまい、ヘッドのロック待ちの間にコミットされたリース（lease）が見えなくなる（R2-1）。
     * 主キーによるロック読み取りなら、スナップショットを確定させずに固定状態を判定でき、
     * 「ルート→ヘッド」のロック順序も保ち、テナントをまたぐ pin インデックスのギャップロックも残さない（#13996）。
     * 【補足】MySQL の REPEATABLE READ では、トランザクション内で最初の一貫性読み取りを行った時点で
     * スナップショットが固定される。FOR UPDATE は常に最新のコミット済み値を読むためこの影響を受けない。
     */
    static boolean isPrivateCurrentRead(JdbcTemplate jdbc, String tenantId, String sessionId) {
        return JdbcManagedSessionStore.namedRootDeadlock(() ->
                Boolean.TRUE.equals(pin(jdbc, tenantId, sessionId, true)));
    }

    /** The root's pin, or null without a root. （ルートの固定状態を返す。ルートがなければ null。） */
    // 【補足】戻り値は Boolean（ラッパー型）で 3 値を表す: TRUE=CSI 固定、FALSE=通常ルート、null=ルート行なし。
    // locking=true なら SELECT ... FOR UPDATE（行ロック付き・最新値読み取り）になる。
    // tenant_id / session_id は ManagedSchemaKeys.identity() でバイナリキー（BINARY 列）に変換して検索する。
    private static Boolean pin(JdbcTemplate jdbc, String tenantId, String sessionId, boolean locking) {
        return jdbc.execute((ConnectionCallback<Boolean>) connection -> {
            try (var statement = connection.prepareStatement(
                    "SELECT is_csi_guard FROM ma_session WHERE tenant_id = ? AND session_id = ?"
                            + (locking ? " FOR UPDATE" : ""))) {
                statement.setQueryTimeout(10);
                statement.setBytes(1, ManagedSchemaKeys.identity(tenantId));
                statement.setBytes(2, ManagedSchemaKeys.identity(sessionId));
                try (var rows = statement.executeQuery()) {
                    return rows.next() ? rows.getBoolean(1) : null;
                }
            }
        });
    }

    // 【補足】CSI 専用のプライベートセッションであれば、従来 API による変更を 409 Conflict
    // （エラーコード csi_managed_mutation_unavailable）で拒否する。通常セッションなら何もしない。
    static void requireLegacyMutation(JdbcTemplate jdbc, String tenantId, String sessionId) {
        requireLegacyMutation(isPrivate(jdbc, tenantId, sessionId));
    }

    static void requireLegacyMutation(boolean privateSession) {
        if (privateSession) {
            throw new ManagedAgentException(409, "csi_managed_mutation_unavailable",
                    "The private CSI Session does not admit legacy Managed Agent mutations.");
        }
    }
}
