package com.alibaba.qwen.code.managedagent.maintenance;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: WorkspaceCsiRuntimeMain（オペレーターが手動で実行する CSI ランタイム用の
// 保守コマンド。serve / text / retire などのサブコマンドを持つ main クラス）の入力検証を確認する単体テスト。
// 共通の狙いは「不正・曖昧な入力は、認証情報（環境変数のトークンや DB 接続情報）を読む前や
// サーバーを起動する前に、IllegalArgumentException で即座に拒否される」ことの保証。
// 対象: server 配下の WorkspaceCsiRuntimeMain.readRequest() / requireAuthorityOrigin() / run()。
class WorkspaceCsiRuntimeMainTest {
    // 【補足】本番の run() と同じ厳格な JSON 設定（キー重複・未知プロパティ・末尾の余分なトークンをすべてエラー）。
    // Jackson の ObjectMapper は Java でおなじみの JSON ライブラリで、ここは TypeScript 特有の話ではない。
    private final ObjectMapper json = JsonMapper.builder().enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).build();
    // 【補足】JUnit 5 が各テスト用に一時ディレクトリを作り、終了後に削除してくれる。
    @TempDir Path directory;

    // 【補足】検証内容:
    // 1. 正しい Request を JSON に書き出して読み戻すと、元と equals で一致する（record なので値比較）。
    // 2. 次の 5 種類の「曖昧または過大な」入力はすべて同じ固定メッセージで拒否される:
    //    末尾に余分な JSON がある / 未知プロパティがある / sessionId キーが重複する /
    //    リテラル null / 64 KiB を超える（65537 バイトの空白）。
    // 【補足】エラー文言を固定にしているのは、要求ファイルの中身（秘密情報を含み得る）を
    // 例外メッセージ経由で漏らさないため。
    @Test
    void readsReviewedOriginalRequestAndRefusesAmbiguousOrOversizedConfiguration() throws Exception {
        var registration = new WorkspaceCsiRegistration("tenant", "storage", "cluster", "runtime", "pvc", "pvc-uid",
                "pv", "pv-uid", "diskplugin.csi.alibabacloud.com", "volume", "backend", "serial", "/workspace", 1);
        String uid = UUID.randomUUID().toString();
        var request = new WorkspaceCsiRuntimeMain.Request(registration, UUID.randomUUID().toString(), "a".repeat(64),
                "registry.example/worker@sha256:" + "b".repeat(64), List.of("node", "/opt/worker.js"), List.of(),
                new com.alibaba.qwen.code.managedagent.contracts.runtime.ProtectionIdentity(uid, "protect", uid, 1, "protect-binding", uid, 1));
        Path path = directory.resolve("request.json");
        String body = json.writeValueAsString(request);
        Files.writeString(path, body);
        assertThat(WorkspaceCsiRuntimeMain.readRequest(path, json)).isEqualTo(request);
        for (String rejected : List.of(body + " {}", body.replaceFirst("\\{", "{\"unexpected\":true,"),
                body.replaceFirst("\\{", "{\"sessionId\":\"foreign\","), "null", " ".repeat(65537))) {
            Files.writeString(path, rejected);
            assertThatThrownBy(() -> WorkspaceCsiRuntimeMain.readRequest(path, json))
                    .isInstanceOf(IllegalArgumentException.class).hasMessage("CSI operator request could not be read");
        }
    }

    // 【補足】検証内容: 権限確認先（authority）のオリジンとして許可されるのは、
    // (a) このプロセス自身が待ち受けるループバック HTTP アドレス（IPv6 の表記揺れは正規化して一致扱い）、
    // (b) パス・ユーザー情報を含まない正規形の HTTPS オリジン、のみであること。
    // 別ポート・localhost 表記・別ホストの http・末尾スラッシュ付き・user@ 付きは拒否される。
    // 他プロセスのループバックサーバーへ資格情報を送ってしまう事故を防ぐための制約。
    @Test
    void acceptsOnlyTheOwnedLoopbackListenerOrCanonicalHttpsAuthority() {
        URI server = URI.create("http://127.0.0.1:43190/");
        // 【補足】以下 4 行は許可されるケース（例外が出ないこと自体が検証）。ループの中は拒否されるケース。
        WorkspaceCsiRuntimeMain.requireAuthorityOrigin("http://127.0.0.1:43190", server); // 【補足】自身のリスナーと完全一致
        WorkspaceCsiRuntimeMain.requireAuthorityOrigin("https://broker.example", server); // 【補足】正規形の HTTPS オリジンは許可
        WorkspaceCsiRuntimeMain.requireAuthorityOrigin("http://[::1]:43190", URI.create("http://[::1]:43190/")); // 【補足】IPv6 ループバック
        WorkspaceCsiRuntimeMain.requireAuthorityOrigin("http://[::1]:43190", URI.create("http://[0:0:0:0:0:0:0:1]:43190/")); // 【補足】省略しない IPv6 表記も同一とみなす
        for (String origin : List.of("http://127.0.0.1:43191", "http://localhost:43190", "http://[::1]:43190", // 【補足】別ポート / localhost 表記 / 別アドレス
                "https://broker.example/", "https://user@broker.example", "http://broker.example")) { // 【補足】末尾スラッシュ / ユーザー情報付き / 外部ホストの http
            assertThatThrownBy(() -> WorkspaceCsiRuntimeMain.requireAuthorityOrigin(origin, server)).isInstanceOf(IllegalArgumentException.class);
        }
    }

    // 【補足】検証内容: "retire" サブコマンドは、権限サーバーへの問い合わせ（authority lookup）より先に
    // レビュー済み要求ファイルを読むこと。ファイルが無ければ、ネットワークや環境変数に触れる前に失敗する。
    @Test
    void retirementCommandReadsTheReviewedRequestBeforeAnyAuthorityLookup() {
        assertThatThrownBy(() -> WorkspaceCsiRuntimeMain.run(new String[] {"retire", directory.resolve("missing.json").toString(), UUID.randomUUID().toString()}))
                .isInstanceOf(IllegalArgumentException.class).hasMessage("CSI operator request could not be read");
    }

    // 【補足】検証内容: 引数なし・未知のサブコマンド・範囲外ポート（0 や 65536）・引数個数違いなど、
    // 使い方として不正なコマンドラインは、資格情報の読み込みやサーバー起動より前に拒否されること。
    @Test
    void refusesInvalidCommandBeforeReadingCredentialsOrStartingServer() {
        for (String[] args : List.of(new String[] {}, new String[] {"create", "missing", "43190"},
                new String[] {"serve", "missing", "0"}, new String[] {"serve", "missing", "65536"},
                new String[] {"physical"}, new String[] {"physical", "release", "missing", "missing", "retirement"})) {
            assertThatThrownBy(() -> WorkspaceCsiRuntimeMain.run(args)).isInstanceOf(IllegalArgumentException.class);
        }
    }
}
