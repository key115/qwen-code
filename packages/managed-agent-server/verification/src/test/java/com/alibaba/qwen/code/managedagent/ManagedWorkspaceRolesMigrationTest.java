package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ワークスペース権限テーブル ma_workspace_access の role 列（列挙値の文字列）と、
// セッション作成時の所有者（owner_actor_key）の決まり方を、マイグレーション適用後のスキーマで検証する。
// - 以前は権限を複数の真偽値列で持っていたが、role 列（READER / OPERATOR / OWNER）1 本に移行した。
//   その移行後のスキーマ制約（CHECK）が厳密であることをここで固定する。
// - DB は H2 インメモリ（MODE=MySQL で MySQL 互換モード）を使い、ManagedSchema.initialize() で
//   本番と同じマイグレーションを流してから検証する。
// - 権限の判定ロジック本体は contracts の WorkspaceAccess（canCreate() は OPERATOR 以上）と
//   persistence の JdbcManagedWorkspaceRegistry.accessOf()。
class ManagedWorkspaceRolesMigrationTest {
    // 【補足】actor_id 列はバイナリ（byte[]）で保存されるため、主体 ID を UTF-8 のバイト列で用意している。
    private static final byte[] OPERATOR = "operator"
            .getBytes(StandardCharsets.UTF_8);
    private static final byte[] READER = "reader"
            .getBytes(StandardCharsets.UTF_8);
    private static final byte[] CREATOR = "creator"
            .getBytes(StandardCharsets.UTF_8);

    // 【補足】検証の流れ:
    //   1. 新しい H2 DB にスキーマを作り、ワークスペースと OPERATOR / READER の権限行を入れる。
    //   2. OPERATOR はセッション作成可、READER は不可であることを確認（権限の読み取りが正しいか）。
    //   3. 不正な role（'NONE'、未知の 'SPECTATOR'、role 省略、末尾空白付き 'READER '）の INSERT が
    //      すべて DataIntegrityViolationException（DB 制約違反）になることを確認。
    //      → DB 側でも不正な権限行を作れないことを保証する（アプリのバグで誤った権限が残るのを防ぐ）。
    //   4. CREATOR（OPERATOR）がストア経由でセッションを作ると owner_actor_key が CREATOR になることを確認。
    @Test
    void freshRoleConstraintsAndSessionOwnerAuthorityRemainExact() {
        // 【補足】UUID 入りの DB 名でテストごとに別 DB にする。DB_CLOSE_DELAY=-1 は接続が全部閉じても
        // テスト中は DB を消さない指定、DATABASE_TO_LOWER は MySQL と同様に識別子を小文字扱いにする指定。
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:workspace-roles-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        jdbc.update("INSERT INTO ma_workspace (tenant_id,"
                + " workspace_id, workspace_generation, storage_id,"
                + " display_name, config_ref, policy_ref, state) VALUES"
                + " ('tenant', 'workspace', 1, 'storage', 'Workspace',"
                + " 'config', 'policy', 'ACTIVE')");
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES ('tenant', 'workspace', ?, 'OPERATOR')", OPERATOR);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role) VALUES ('tenant', 'workspace', ?, 'READER')", READER);
        assertThat(new JdbcManagedWorkspaceRegistry(jdbc).accessOf("tenant", "operator", "workspace").canCreate()).isTrue();
        assertThat(new JdbcManagedWorkspaceRegistry(jdbc).accessOf("tenant", "reader", "workspace").canCreate()).isFalse();
        assertThatThrownBy(() -> jdbc.update("INSERT INTO"
                + " ma_workspace_access (tenant_id, workspace_id,"
                + " actor_id, role) VALUES ('tenant', 'workspace', ?,"
                + " 'NONE')", "none-actor".getBytes(StandardCharsets.UTF_8)))
                .isInstanceOf(DataIntegrityViolationException.class);
        assertThatThrownBy(() -> jdbc.update("INSERT INTO"
                + " ma_workspace_access (tenant_id, workspace_id,"
                + " actor_id, role) VALUES ('tenant', 'workspace', ?,"
                + " 'SPECTATOR')",
                "spectator-actor".getBytes(StandardCharsets.UTF_8)))
                .isInstanceOf(DataIntegrityViolationException.class);
        // role carries no default: an INSERT omitting it must fail loudly,
        // as omitting a boolean did under the old NOT NULL columns.
        // role にデフォルト値はない。以前の NOT NULL の真偽値列を省略した場合と同じく、role を省いた
        // INSERT は明確に失敗する必要がある。
        assertThatThrownBy(() -> jdbc.update("INSERT INTO"
                + " ma_workspace_access (tenant_id, workspace_id,"
                + " actor_id) VALUES ('tenant', 'workspace', ?)",
                "default-actor".getBytes(StandardCharsets.UTF_8)))
                .isInstanceOf(DataIntegrityViolationException.class);
        // PAD SPACE comparisons accept a padded value into an IN-list
        // CHECK; the length-guarded CHECK stores only byte-exact enum
        // names.
        // PAD SPACE の比較では IN リストの CHECK が末尾空白付きの値も認める。長さも検査する CHECK
        // により、バイト単位で正確に一致する列挙名だけを保存できる。
        assertThatThrownBy(() -> jdbc.update("INSERT INTO"
                + " ma_workspace_access (tenant_id, workspace_id,"
                + " actor_id, role) VALUES ('tenant', 'workspace', ?,"
                + " 'READER ')",
                "padded-actor".getBytes(StandardCharsets.UTF_8)))
                .isInstanceOf(DataIntegrityViolationException.class);

        // A creation written after V53 keeps owner = creator on the store
        // path too; the two columns now only diverge through the handover
        // command that a later slice adds.
        // V53 以降に作成したものはストア経由でも owner と creator が等しい。両列が異なり得るのは、
        // 後の段階で追加する引き継ぎコマンドを通した場合だけである。
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id,"
                + " workspace_id, actor_id, role) VALUES ('tenant',"
                + " 'workspace', ?, 'OPERATOR')", CREATOR);
        // 【補足】本番に近い ManagedAgentStore を組み立て、トランザクション内でワークスペースセッション作成
        // コマンドを実行する。actorId "creator" の権限は上で OPERATOR として登録済み。
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, new ObjectMapper(),
                Clock.systemUTC(), ignored -> {},
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        var transactions = new TransactionTemplate(
                new DataSourceTransactionManager(source));
        String sessionId = transactions.execute(ignored -> store
                .insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                        .tenantId("tenant")
                        .actorId("creator")
                        .idempotencyKey("create")
                        .requestDigest("digest")
                        .agentId("qwen-code")
                        .selection(new WorkspaceSelection("workspace", "."))
                        .build())
                .sessionId());
        assertThat(jdbc.queryForObject("SELECT owner_actor_key FROM"
                + " ma_session WHERE session_id = ?",
                byte[].class, sessionId)).isEqualTo(CREATOR);
    }
}
