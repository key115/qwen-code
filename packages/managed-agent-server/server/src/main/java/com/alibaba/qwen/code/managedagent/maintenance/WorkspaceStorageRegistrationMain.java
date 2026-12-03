package com.alibaba.qwen.code.managedagent.maintenance;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.WorkspaceMount;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader;
import org.apache.commons.lang3.StringUtils;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.util.List;

// 【補足】このファイルの役割: 運用者がコマンドラインから実行する保守用ツール（main メソッドを持つ
// 独立プログラム）。Spring は起動せず、DB に直接つないで WorkspaceStorageGuard
// （persistence/.../WorkspaceStorageGuard.java）の操作を 1 回だけ実行して終わる。
// Workspace のストレージ（サーバー上の実ディレクトリ）を DB に登録・隔離・復帰させるために使う。
// サブコマンド:
// - register <tenant> <storage> <canonical-root> <operation-uuid> --offline-confirmed
//     既存ディレクトリを Workspace ストレージとして登録する
// - fence <tenant> <storage> <canonical-root> <mount-revision> <operation-uuid> --offline-confirmed
//     保守作業の前にストレージを隔離（READY → FENCED）し、使われないようにする
// - restore-original（引数は fence と同じ）
//     隔離を解除して元のディレクトリで READY に戻す
// - inspect <tenant> <storage> <canonical-root>
//     状態を 1 行で表示するだけ（読み取り専用）
// 書き込み系は、サービスを止めた（オフライン）ことを運用者が確認した証として
// 最後の引数 --offline-confirmed を必須にしている。
// DB 接続先は環境変数 W1_JDBC_URL / W1_JDBC_USER / W1_JDBC_PASSWORD で渡す
// （パスワードをコマンド引数に出さないため）。
public final class WorkspaceStorageRegistrationMain {
    private WorkspaceStorageRegistrationMain() {
    }

    public static void main(String[] args) {
        boolean register = args.length == 6 && "register".equals(args[0]);
        boolean inspect = args.length == 4 && "inspect".equals(args[0]);
        boolean transition = args.length == 7
                && ("fence".equals(args[0]) || "restore-original".equals(args[0]));
        if ((!register && !transition && !inspect)
                || (!inspect && !"--offline-confirmed".equals(args[args.length - 1]))) {
            throw new IllegalArgumentException("Usage: register <tenant> <storage> <canonical-root>"
                    + " <operation-uuid> --offline-confirmed |"
                    + " (fence|restore-original) <tenant> <storage> <canonical-root>"
                    + " <mount-revision> <operation-uuid> --offline-confirmed |"
                    + " inspect <tenant> <storage> <canonical-root>");
        }
        String url = System.getenv("W1_JDBC_URL");
        String user = System.getenv("W1_JDBC_USER");
        String password = System.getenv("W1_JDBC_PASSWORD");
        if (StringUtils.isBlank(url) || StringUtils.isBlank(user) || password == null) {
            throw new IllegalStateException("W1_JDBC_URL, W1_JDBC_USER and W1_JDBC_PASSWORD are required");
        }
        // 【補足】Spring コンテナ無しで必要な部品だけを手で組み立てる。設定は空の
        // ManagedAgentProperties に、検証付き復旧を有効化し、対象のマウント
        // （テナント・ストレージ ID・正規化済みルートパス）1 件だけを登録したものを使う。
        // DriverManagerDataSource は接続プールなしの単純な DataSource（1 回限りの実行には十分）。
        DriverManagerDataSource dataSource = new DriverManagerDataSource(url, user, password);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new WorkspaceMount(args[1], args[2], args[3])));
        WorkspaceStorageGuard guard = new WorkspaceStorageGuard(new JdbcTemplate(dataSource),
                new DataSourceTransactionManager(dataSource), properties, new NativeStorageIdentityReader());
        if (inspect) {
            System.out.println(guard.inspect(args[1], args[2]));
        } else if (register) {
            guard.register(args[1], args[2], args[4]);
        } else if ("fence".equals(args[0])) {
            guard.fence(args[1], args[2], Long.parseLong(args[4]), args[5]);
        } else {
            guard.restoreOriginal(args[1], args[2], Long.parseLong(args[4]), args[5]);
        }
        if (!inspect) {
            System.out.println("Workspace storage maintenance operation verified.");
        }
    }
}
