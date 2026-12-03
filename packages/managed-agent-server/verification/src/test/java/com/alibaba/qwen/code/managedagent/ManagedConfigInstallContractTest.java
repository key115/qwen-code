package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: 拡張機能設定のインストール（config install）レコードの検証規則
// （ManagedConfigInstall.require / successor / barrier / derivedOperationId）が、TypeScript 側と共有する
// フィクスチャ packages/core/src/managed-runtime/contracts/managed-config-install-v1.fixtures.json と一致するかを確かめる契約テスト。
// - 設定の適用は段階（phase）を踏む: preparing（準備中）→ prepared（Runtime 側へ配置済み）→ committed（確定）
//   → active（有効化済み）。失敗時は failed / recovery_required、以前の設定に戻す mode=recoverPrevious もある。
// - 各段階はリビジョン付きのレコードとして追記され、successor() が「前のリビジョンから次へ進んでよいか」を判定する。

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedConfigInstall;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.*;

class ManagedConfigInstallContractTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】フィクスチャの valid は require() を通り、invalid は InvalidRecordException で拒否されること、
    // legacy（旧形式の内容）は isPackageConfig() が false になる（＝このレコード型として扱わない）ことを確認する。
    // テスト名の「閉じたレコードを広げない」は、未知のキーを許すような緩い実装にしていないことを指す。
    @Test
    void consumesEverySharedValidAndInvalidContentWithoutBroadeningTheClosedRecord() throws IOException {
        JsonNode fixtures = fixtures();
        assertEquals(1, fixtures.required("schemaVersion").intValue());
        for (JsonNode fixture : fixtures.required("valid")) {
            assertDoesNotThrow(() -> ManagedConfigInstall.require(record(fixture.required("content"), 1)), fixture.path("name").asText());
        }
        for (JsonNode fixture : fixtures.required("invalid")) {
            assertThrows(ManagedExtensionRecords.InvalidRecordException.class,
                    () -> ManagedConfigInstall.require(record(fixture.required("content"), 1)), fixture.path("name").asText());
        }
        for (JsonNode fixture : fixtures.required("legacy")) {
            assertFalse(ManagedConfigInstall.isPackageConfig(fixture.required("content")), fixture.path("name").asText());
        }
    }

    // 【補足】段階遷移の規則を手書きのケースで確認する:
    // 1. null（初回）→ preparing → prepared → committed → active の順なら許可。
    // 2. prepared から committed を飛ばして active へ進むのは拒否。
    // 3. committed の段階で bundleRef（配置済み設定バンドルのダイジェスト）を書き換えるのも拒否
    //    （Runtime が確認応答（ack）した内容が後から変わると、実際に動く設定と記録がずれるため）。
    // 4. barrier(): committed は true（完了まで他の操作を通さない「関所」状態）、active は false。
    @Test
    void permitsStagedCommitAndEnableButRejectsSkippingOrRewritingAcknowledgedContent() throws IOException {
        ObjectNode preparing = record(content("nullable_preparing"), 1);
        ObjectNode prepared = record(content("prepared"), 2);
        ObjectNode committed = record(content("prepared"), 3).put("phase", "committed");
        ObjectNode active = record(content("active"), 4);
        assertDoesNotThrow(() -> ManagedConfigInstall.successor(null, preparing));
        assertDoesNotThrow(() -> ManagedConfigInstall.successor(preparing, prepared));
        assertDoesNotThrow(() -> ManagedConfigInstall.successor(prepared, committed));
        assertDoesNotThrow(() -> ManagedConfigInstall.successor(committed, active));
        assertThrows(ManagedExtensionRecords.InvalidRecordException.class, () -> ManagedConfigInstall.successor(prepared, active));
        ObjectNode changed = committed.deepCopy();
        ((ObjectNode) changed.path("bundleRef")).put("digest", "c".repeat(64));
        assertThrows(ManagedExtensionRecords.InvalidRecordException.class, () -> ManagedConfigInstall.successor(prepared, changed));
        assertTrue(ManagedConfigInstall.barrier(committed));
        assertFalse(ManagedConfigInstall.barrier(active));
    }

    // 【補足】共有フィクスチャの successors（前後の内容名と可否）を successor() で検証し、
    // phaseOperationIds では derivedOperationId() が TS 側と同じ UUID を導出することを確認する。
    // derivedOperationId は「接頭辞＋元の操作 ID」の SHA-256 から UUID v5 形式の ID を作る決定的な関数で、
    // 復旧（recoverPrevious）用の補償操作に元操作から一意に決まる ID を付けるために使う。
    @Test
    void consumesSharedSuccessorsAndDerivedPhaseIdentities() throws IOException {
        for (JsonNode fixture : fixtures().required("successors")) {
            ObjectNode previous = fixture.path("previous").isNull() ? null : record(content(fixture.path("previous").asText()), 1);
            ObjectNode next = record(content(fixture.path("next").asText()), 1);
            if (fixture.path("valid").asBoolean()) {
                assertDoesNotThrow(() -> ManagedConfigInstall.successor(previous, next), fixture.path("name").asText());
            } else {
                assertThrows(ManagedExtensionRecords.InvalidRecordException.class, () -> ManagedConfigInstall.successor(previous, next), fixture.path("name").asText());
            }
        }
        for (JsonNode fixture : fixtures().required("phaseOperationIds")) {
            assertEquals(fixture.path("expected").asText(), ManagedConfigInstall.derivedOperationId(
                    "managed-extension-recoverPrevious:", fixture.path("operationId").asText()));
        }
    }

    // 【補足】フィクスチャの valid から名前で内容を探して複製を返す。見つからなければテスト自体の誤りなので AssertionError。
    static ObjectNode content(String name) throws IOException {
        for (JsonNode fixture : fixtures().required("valid")) {
            if (name.equals(fixture.path("name").asText())) {
                return fixture.required("content").deepCopy();
            }
        }
        throw new AssertionError("Missing configuration fixture: " + name);
    }

    // 【補足】内容にレコード共通項目（operationId・revision・previousRecordRef）を付けてレコードにする。
    // revision 1 は前のレコードが無いので previousRecordRef を null、それ以外はダミーの参照を入れる。
    static ObjectNode record(JsonNode content, long revision) {
        ObjectNode record = content.deepCopy();
        record.put("operationId", content.path("command").path("operationId").asText()).put("revision", revision);
        if (revision == 1) {
            record.putNull("previousRecordRef");
        } else {
            record.putObject("previousRecordRef").put("resourceId", "previous").put("kind", "managed-config_install")
                    .put("schemaVersion", 1).put("byteLength", 2).put("digest", "a".repeat(64));
        }
        return record;
    }

    // 【補足】user.dir（実行時のカレント）から最大 6 階層までさかのぼって共有フィクスチャを探す。
    private static JsonNode fixtures() throws IOException {
        Path current = Path.of(System.getProperty("user.dir")).toAbsolutePath();
        for (int depth = 0; depth < 6 && current != null; depth++, current = current.getParent()) {
            Path file = current.resolve("packages/core/src/managed-runtime/contracts/managed-config-install-v1.fixtures.json");
            if (Files.isRegularFile(file)) {
                return JSON.readTree(file.toFile());
            }
        }
        throw new AssertionError("Missing shared managed configuration fixtures");
    }
}
