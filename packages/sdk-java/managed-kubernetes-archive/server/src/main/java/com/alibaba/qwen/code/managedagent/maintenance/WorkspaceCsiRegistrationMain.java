package com.alibaba.qwen.code.managedagent.maintenance;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCsiReservationStore;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import org.apache.commons.lang3.StringUtils;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.nio.file.Files;
import java.nio.file.Path;

// 【補足】このファイルの役割: Workspace CSI の登録情報（運用者がレビュー済みの JSON ファイル）を
// DB に登録（register）または状態確認（inspect）するための、コマンドラインの保守用エントリポイント。
// 使い方: (register|inspect) <reviewed-registration-json>
// DB 接続情報は環境変数 K2_JDBC_URL / K2_JDBC_USER / K2_JDBC_PASSWORD から読む（Spring Boot は起動せず、
// DataSource や JdbcTemplate を手動で組み立てる）。実際の処理は WorkspaceCsiReservationStore が行う。
// deploy/k2-resident/README.md の運用手順から使われる想定。
// このディレクトリはビルド対象外のアーカイブ（managed-kubernetes-archive/README.md 参照）。
public final class WorkspaceCsiRegistrationMain {
    private WorkspaceCsiRegistrationMain() {
    }

    public static void main(String[] args) throws Exception {
        if (args.length != 2 || (!"register".equals(args[0]) && !"inspect".equals(args[0]))) {
            throw new IllegalArgumentException("Usage: (register|inspect) <reviewed-registration-json>");
        }
        String url = System.getenv("K2_JDBC_URL");
        String user = System.getenv("K2_JDBC_USER");
        String password = System.getenv("K2_JDBC_PASSWORD");
        if (StringUtils.isBlank(url) || StringUtils.isBlank(user) || password == null) {
            throw new IllegalStateException("K2_JDBC_URL, K2_JDBC_USER and K2_JDBC_PASSWORD are required");
        }
        // 【補足】重複キーや末尾の余分なトークンを含む JSON を拒否する厳格なパーサー設定。
        // 登録ファイルは 16 KiB を上限とし、1 バイト多く読んで超過を検出する。
        // 読み込みに失敗した場合は、内容を漏らさないよう汎用のエラーメッセージに置き換えている。
        ObjectMapper json = JsonMapper.builder().enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
                .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).build();
        WorkspaceCsiRegistration registration;
        try (var input = Files.newInputStream(Path.of(args[1]))) {
            byte[] bytes = input.readNBytes(16 * 1024 + 1);
            if (bytes.length > 16 * 1024) {
                throw new IllegalArgumentException("CSI registration exceeds its size limit");
            }
            registration = json.readValue(bytes, WorkspaceCsiRegistration.class);
        } catch (Exception error) {
            throw new IllegalArgumentException("CSI registration could not be read");
        }
        var dataSource = new DriverManagerDataSource(url, user, password);
        var store = new WorkspaceCsiReservationStore(new JdbcTemplate(dataSource),
                new DataSourceTransactionManager(dataSource), json);
        if ("register".equals(args[0])) {
            store.register(registration);
            System.out.println("CSI registration persisted; mounting remains disabled.");
        } else {
            var reservation = store.inspect(registration);
            System.out.println("CSI phase=" + reservation.phase() + " revision=" + reservation.revision());
        }
    }
}
