package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import org.springframework.jdbc.core.JdbcTemplate;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;

/**
 * The first lock of a tool publication lane, and its read of the original
 * binding (design 2026-11-04-managed-publication-placement).
 *
 * <p>Placement owners lock the Session root before the original binding:
 * {@code lockBindingControl}, lifecycle verification and hosted cleanup
 * commits all take the root, then the binding. A lane without placement
 * therefore locks the Session root first. Every transition out of
 * {@code READY} of a {@code session}-class binding holds that root, so a read
 * after it is current. A {@code workspace}-class binding has no root-holding
 * writers, so the lane shares its row after the root.
 *
 * ツール公開経路が最初に取得するロックと、元のバインディングの読み取りを扱う（設計
 * 2026-11-04-managed-publication-placement）。配置を担う処理は、元のバインディングより先に
 * セッションルートをロックする。lockBindingControl、ライフサイクル検証、Hosted の後始末の
 * コミットはいずれもルートからバインディングの順である。そのため配置ロックを取らない経路は最初に
 * セッションルートをロックする。session 種別のバインディングが READY から別状態に移る処理は
 * すべてこのルートを保持するので、取得後の読み取りは最新の状態を反映する。workspace
 * 種別の書き込み元はルートを保持しないため、この経路はルートを取った後、その行に共有ロックを
 * 取る。
 */
final class ToolPublicationPlacement {
    private ToolPublicationPlacement() {
    }

    /**
     * Whether a publication of {@code session} on this original may skip
     * placement: a native original whose binding is either shared by the
     * Workspace or isolated to this same Session.
     *
     * この元実行で session の公開が配置ロックを省略できるかどうか。対象はネイティブの元実行で、
     * そのバインディングを Workspace 全体で共有する場合か、このセッションのみに分離している場合で
     * ある。
     */
    static boolean free(JdbcTemplate jdbc, RuntimeBindingRepository bindings,
            RuntimeBindingRecord runtime, String session) {
        if (!(bindings instanceof JdbcRuntimeBindingRepository nativeBindings)
                || !nativeBindings.usesDataSource(jdbc.getDataSource())) {
            return false;
        }
        var request = runtime.getRequest();
        var scope = request.getScope();
        return "workspace".equals(scope.getIsolationClass())
                || "session".equals(scope.getIsolationClass()) && session.equals(request.getIsolationKey());
    }

    /**
     * Takes the lane's first lock: the Session root for a placement-free
     * original, otherwise placement, bounded and named as before (#13800).
     * Returns whether placement was taken; later placement locks of the lane
     * must follow it, because one taken after the root would close a cycle
     * with every placement owner that locks this root.
     *
     * 経路の最初のロックを取得する。配置ロックを必要としない元実行ならセッションルートを、
     * それ以外なら配置ロックを取り、従来どおり待ち時間を制限して失敗に名前を付ける（#13800）。
     * 配置ロックを取ったかどうかを返す。経路内で後に配置ロックが必要になる場合もこの選択に従う。
     * ルートの後で配置ロックを取ると、このルートをロックする各配置処理との間で待機が循環するためで
     * ある。
     */
    static boolean lockEntry(JdbcTemplate jdbc, RuntimeBindingRepository bindings,
            RuntimeBindingRecord runtime, String tenant, String session, boolean requirePlacement) {
        if (!requirePlacement && free(jdbc, bindings, runtime, session)) {
            ToolPublicationRetentionStore.lockSessionRoot(jdbc, tenant, session);
            return false;
        }
        JdbcManagedSessionStore.lockBounded(() -> JdbcWorkspaceLifecycleStore.lockPlacement(jdbc, tenant,
                JdbcManagedSessionStore.GUARD_ACQUIRE_TIMEOUT_SECONDS));
        return true;
    }

    /**
     * The lane's entry and its current original binding, on the lane's
     * transaction connection: under placement the row is locked for update,
     * as before; a {@code workspace}-class row is shared; a
     * {@code session}-class row is read without a lock, because its writers
     * take the binding before this root and would deadlock against a lock
     * taken after it. The read uses the repository's own connection, so it
     * sees the latest commit whatever the lane's isolation level.
     *
     * この経路への入口と、現在の元バインディングを、そのトランザクション接続で扱う。
     * 配置ロック下では従来どおり対象行を更新用にロックし、workspace 種別の行では共有ロックを取る。
     * session 種別の行はロックせずに読む。その書き込み側がこのルートより先にバインディングを取る
     * ため、ルートを取った後で行をロックするとデッドロックする。読み取りにはリポジトリ自身の接続を
     * 使うので、経路の分離レベルにかかわらず最新のコミットが見える。
     */
    static RuntimeBindingRecord lockOriginal(JdbcTemplate jdbc, JdbcRuntimeBindingRepository bindings,
            Connection target, RuntimeBindingRecord hint, String session) throws SQLException {
        String bindingId = hint.getBindingId();
        if (lockEntry(jdbc, bindings, hint, hint.getRequest().getScope().getTenantId(), session, false)) {
            return bindings.findByIdForUpdate(target, bindingId);
        }
        if ("workspace".equals(hint.getRequest().getScope().getIsolationClass())) {
            String lock = "H2".equals(target.getMetaData().getDatabaseProductName()) ? " FOR UPDATE" : " FOR SHARE";
            try (PreparedStatement statement = target.prepareStatement(
                    "SELECT binding_id FROM ma_runtime_binding WHERE binding_id = ?" + lock)) {
                // The bound findByIdForUpdate uses for the same row.
                // 同じ行を読む findByIdForUpdate が使用する制限時間。
                statement.setQueryTimeout(10);
                statement.setString(1, bindingId);
                statement.executeQuery().close();
            }
        }
        return bindings.findById(bindingId);
    }
}
