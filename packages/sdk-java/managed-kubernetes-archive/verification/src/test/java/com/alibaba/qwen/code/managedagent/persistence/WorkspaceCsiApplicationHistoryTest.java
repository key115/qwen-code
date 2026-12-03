package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.AbstractDataSource;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;

// 【補足】このファイルの役割: WorkspaceCsiApplicationHistory（CSI アプリケーション処理の履歴を読み出す
// 読み取り専用リーダー）の安全装置を確認する単体テスト。確認するのは次の 3 点:
// 1. 渡された各リポジトリが同じ DataSource を使っているか（別 DB を混ぜると整合性が保証できない）。
// 2. 呼び出し元のトランザクション（ambient transaction）内で呼ばれたら拒否すること。
// 3. 新しい接続を読み取り専用（read-only）＋ REPEATABLE READ 分離レベルで開き、
//    ドライバーが read-only を無視する場合は SQL を 1 本も実行せずに拒否すること。
class WorkspaceCsiApplicationHistoryTest {
    // 【補足】検証内容: セッションストアまたはバインディングリポジトリが別の DataSource を使っている場合、
    // コンストラクタで IllegalArgumentException になり、トランザクションマネージャーには一切触れないこと。
    @Test
    void rejectsRepositoriesFromAnotherDataSource() {
        var first = new JdbcDataSource();
        var second = new JdbcDataSource();
        var jdbc = new JdbcTemplate(first);
        var manager = mock(PlatformTransactionManager.class);
        var bindings = new JdbcRuntimeBindingRepository(first, new AesGcmSecretProtector("test", new byte[32]));
        assertThatThrownBy(() -> new WorkspaceCsiApplicationHistory(jdbc, manager, bindings,
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(new JdbcTemplate(second)), null)).isInstanceOf(IllegalArgumentException.class);
        var foreign = new JdbcRuntimeBindingRepository(second, new AesGcmSecretProtector("test", new byte[32]));
        assertThatThrownBy(() -> new WorkspaceCsiApplicationHistory(jdbc, manager, foreign,
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc), null)).isInstanceOf(IllegalArgumentException.class);
        verifyNoInteractions(manager);
    }

    // 【補足】検証内容: 既にトランザクションが有効な状態（setActualTransactionActive(true) で模擬）で読み出すと、
    // 別の接続を取りに行く前に拒否されること。外側のトランザクションと別接続の読み取りが混ざると、
    // 一貫性のない結果を返したりデッドロックを招いたりする恐れがあるため。
    // finally で元の値に戻し、スレッドローカルな状態が他のテストへ漏れないようにしている。
    @Test
    void refusesAmbientTransactionsBeforeObtainingAnotherConnection() {
        var source = new JdbcDataSource();
        var jdbc = new JdbcTemplate(source);
        var manager = mock(PlatformTransactionManager.class);
        var reader = new WorkspaceCsiApplicationHistory(jdbc, manager,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc), null);
        boolean previous = TransactionSynchronizationManager.isActualTransactionActive();
        TransactionSynchronizationManager.setActualTransactionActive(true);
        try {
            assertThatThrownBy(() -> read(reader))
                    .isInstanceOf(IllegalArgumentException.class);
            verifyNoInteractions(manager);
        } finally {
            TransactionSynchronizationManager.setActualTransactionActive(previous);
        }
    }

    // 【補足】検証内容: 本物の H2 接続を java.lang.reflect.Proxy（動的プロキシ）で包み、
    // setReadOnly / setTransactionIsolation / prepareStatement / close の呼び出し回数を数える。
    // 期待値: 接続を 1 回開いて 1 回閉じ、read-only と REPEATABLE READ をそれぞれ 1 回要求し、
    // SQL（prepareStatement）は 0 回。かつトランザクションの後片付け（リソース解放）が済んでいること。
    @Test
    void requestsFreshReadOnlyRepeatableReadAndRefusesADriverIgnoringReadOnly() {
        var h2 = new JdbcDataSource();
        h2.setURL("jdbc:h2:mem:history-fresh-" + UUID.randomUUID());
        var opens = new AtomicInteger();
        var closes = new AtomicInteger();
        var readOnly = new AtomicInteger();
        var repeatableRead = new AtomicInteger();
        var queries = new AtomicInteger();
        var source = new AbstractDataSource() {
            @Override
            public Connection getConnection() throws java.sql.SQLException {
                opens.incrementAndGet();
                var delegate = h2.getConnection();
                return (Connection) Proxy.newProxyInstance(getClass().getClassLoader(), new Class<?>[] {Connection.class},
                        (proxy, method, arguments) -> {
                            if (method.getName().equals("setReadOnly") && Boolean.TRUE.equals(arguments[0])) {
                                readOnly.incrementAndGet();
                            }
                            if (method.getName().equals("setTransactionIsolation")
                                    && Integer.valueOf(Connection.TRANSACTION_REPEATABLE_READ).equals(arguments[0])) {
                                repeatableRead.incrementAndGet();
                            }
                            if (method.getName().equals("prepareStatement")) {
                                queries.incrementAndGet();
                            }
                            if (method.getName().equals("close")) {
                                closes.incrementAndGet();
                            }
                            // 【補足】数えた後は本物の接続に処理を委譲する。リフレクション呼び出しの例外は
                            // InvocationTargetException に包まれるので、元の例外を取り出して投げ直す。
                            try {
                                return method.invoke(delegate, arguments);
                            } catch (InvocationTargetException failure) {
                                throw failure.getCause();
                            }
                        });
            }

            @Override
            public Connection getConnection(String username, String password) throws java.sql.SQLException {
                return getConnection();
            }
        };
        var jdbc = new JdbcTemplate(source);
        var manager = new DataSourceTransactionManager(source);
        var reader = new WorkspaceCsiApplicationHistory(jdbc, manager,
                new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])),
                com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc), null);
        // H2 ignores setReadOnly; the production guard must reject that actual Connection before SQL.
        // H2 は setReadOnly を無視するため、本番のガードは SQL を
        // 実行する前に、その実際の Connection を拒否しなければならない。
        assertThatThrownBy(() -> read(reader))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(opens.get()).isEqualTo(1);
        assertThat(closes.get()).isEqualTo(1);
        assertThat(readOnly.get()).isEqualTo(1);
        assertThat(repeatableRead.get()).isEqualTo(1);
        assertThat(queries.get()).isZero();
        assertThat(TransactionSynchronizationManager.hasResource(source)).isFalse();
        assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isFalse();
    }

    private static void read(WorkspaceCsiApplicationHistory reader) {
        reader.readApplication("tenant", "workspace", "session", UUID.randomUUID().toString(), "token");
    }
}
