package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;

import javax.sql.DataSource;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.function.Supplier;

// 【補足】このファイルの役割: テスト用の「裏口（test access）」クラス。
// 本番コードの多くのメソッドは package-private（public なし）で、別パッケージのテストからは呼べない。
// このクラスは本番と同じパッケージ com.alibaba.qwen.code.runtimebroker.persistence に置かれているため、
// package-private な JdbcRepositorySupport / JdbcToolExecutionRepository / ToolExecutionRows 等を呼び出せる。
// それを public static メソッドとして公開し、別パッケージのテスト
// （provisioning/local/RuntimeHarnessDrainTest、DurableLocalProcessRuntimeProvisionerTest など）から使えるようにしている。
// 本番の公開 API を広げずにテストから内部操作できるようにするための、Java でよく使われる手法。
public final class RuntimeBrokerTestAccess {
    private RuntimeBrokerTestAccess() {
    }

    public static boolean matches(RuntimeRecoveryEvidence evidence,
            RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease lease) {
        return evidence.matches(seed, handle, lease);
    }

    public static boolean sameIdentity(RuntimeSessionRecord expected, RuntimeSessionRecord actual) {
        return expected.sameIdentity(actual);
    }

    public static boolean sameIdentity(RuntimeBindingRecord expected, RuntimeBindingRecord actual) {
        return expected.sameIdentity(actual);
    }

    public static byte[] encode(RuntimeProvisionSeed seed) {
        return seed.encode();
    }

    public static RuntimeProvisionSeed decodeSeed(byte[] encoded) {
        return RuntimeProvisionSeed.decode(encoded);
    }

    // 【補足】JDBC トランザクション内で work を実行し、コミットして結果を返す（失敗時はロールバック）。
    // work::run はメソッド参照で、このクラスの SqlWork を本番側の JdbcRepositorySupport.SqlWork に変換している。
    public static <T> T transaction(DataSource source, SqlWork<T> work) {
        return JdbcRepositorySupport.transaction(source, work::run);
    }

    public static void setIdentity(PreparedStatement statement, int index, String value) throws SQLException {
        JdbcRepositorySupport.setIdentity(statement, index, value);
    }

    /**
     * The execution-level authorizing CAS, without the binding-level dispatch
     * admission: mints authorization evidence on a claimed execution whose
     * fixture deliberately omits admission evidence.
     *
     * 日本語
     * 実行（execution）単位の認可 CAS（compare-and-set: 期待値と一致した場合だけ更新する楽観的更新）を、
     * バインディング単位のディスパッチ受付（admission）チェック抜きで行う。
     * テスト用データ（fixture）が意図的に受付の証跡を持たない、占有済み（claimed）の実行に対して認可の証跡を発行する。
     * 【補足】通常の経路では受付チェックを通らないと認可できないため、認可処理そのものだけを試したいテストで使う。
     */
    public static ToolExecutionRecord authorizeDispatch(DataSource source, ToolExecutionRecord expected,
            String owner, long generation, long bindingVersion) {
        return JdbcRepositorySupport.transaction(source,
                connection -> JdbcToolExecutionRepository.authorizeDispatch(connection, expected, owner,
                        generation, bindingVersion));
    }

    /**
     * Installs an execution row directly, bypassing the admission the public
     * findOrCreate enforces.
     *
     * 日本語
     * 公開 API の findOrCreate が強制する受付（admission）チェックを迂回し、実行（execution）の行を直接 INSERT する。
     * 【補足】異常系や中途半端な状態をテストで作り出すために使う。
     */
    public static ToolExecutionRecord insertExecution(DataSource source, ToolExecutionRecord record) {
        return JdbcRepositorySupport.transaction(source, connection -> {
            ToolExecutionRows.insertExecution(connection, record);
            return record;
        });
    }

    /** The owner dispatch CAS on the execution row alone, without binding-level admission. （バインディング単位の受付チェックなしで、実行行だけに対して所有者によるディスパッチ CAS を行う。） */
    // 【補足】行を FOR UPDATE（第 3 引数 true）で読み、以下がすべて満たされる場合だけ version+1 で更新する。1 つでも外れれば null（更新失敗）:
    //   識別情報・認可・version が期待値と一致 / 終了状態でも UNKNOWN でもない / ディスパッチ情報が一致し、
    //   DB 時計で見てディスパッチのリースが有効 / 所有者（owner）と世代番号（dispatchGeneration）が一致。
    // 世代番号は、古い所有者が遅れて書き込む（いわゆる zombie write）のを防ぐためのフェンシングトークン（fencing token）。
    public static ToolExecutionRecord compareAndSet(DataSource source, ToolExecutionRecord expected,
            ToolExecutionRecord replacement, String owner, long dispatchGeneration) {
        return JdbcRepositorySupport.transaction(source, connection -> {
            ToolExecutionRecord current = ToolExecutionRows.selectByExecutionId(
                    connection, expected.getExecutionCallId(), true);
            if (current == null
                    || !current.sameIdentity(expected)
                    || !current.sameAuthorization(expected)
                    || current.getVersion() != expected.getVersion()
                    || current.isTerminal()
                    || current.getState() == ToolExecutionRecord.State.UNKNOWN
                    || !current.sameDispatch(expected)
                    || !current.hasLiveDispatchAt(JdbcRepositorySupport.databaseNowPrecise(connection))
                    || !owner.equals(current.getDispatchOwner())
                    || current.getDispatchGeneration() != dispatchGeneration) {
                return null;
            }
            ToolExecutionRecord updated = replacement.withVersion(expected.getVersion() + 1);
            ToolExecutionRows.updateExecution(connection, updated);
            return updated;
        });
    }

    // 【補足】時計（Clock）や実行 ID 生成器（executionIds）を差し替えられる RuntimeBrokerService のコンストラクタは
    // package-private なので、service パッケージ側の BrokerServiceTestAccess 経由で生成する（裏口クラスの連鎖）。
    // 時刻と ID を固定できるため、リース期限切れなどをテストで決定的に再現できる。
    public static RuntimeBrokerService service(HarnessSessionResolver sessions,
            RuntimeProvisioner provisioner, RuntimeTransport transport,
            RuntimeBindingRepository bindings, RuntimeSessionRepository runtimeSessions,
            ToolExecutionRepository executions, String owner, Duration operationLease,
            Duration dispatchLease, Clock clock, Supplier<String> executionIds) {
        return com.alibaba.qwen.code.runtimebroker.service.BrokerServiceTestAccess.create(sessions, provisioner, transport, bindings,
                runtimeSessions, executions, owner, operationLease, dispatchLease, clock, executionIds);
    }

    // 【補足】Connection を受け取って SQLException を投げうる処理の関数型インターフェース（transaction() 用）。
    @FunctionalInterface
    public interface SqlWork<T> {
        public T run(Connection connection) throws SQLException;
    }
}
