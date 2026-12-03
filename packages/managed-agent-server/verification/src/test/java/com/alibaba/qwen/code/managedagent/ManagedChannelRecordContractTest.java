package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: チャネル（channel_route／channel_delivery）の「拡張レコード（extension record）」について、TypeScript 側（packages/core）と
// Java 側（このサーバー）が同じ規則で検証しているかを、共有フィクスチャ（fixture）で突き合わせる契約テスト。
// - フィクスチャ: packages/core/src/managed-runtime/contracts/managed-channel-record-v1.fixtures.json
//   （TypeScript 側では managed-channel-record.test.ts などが同じファイルを読む）。
// - Java 側の規則は ManagedExtensionProjection.RECORD_BODIES（ドメイン名 → Body）。Body は
//   taskKindOf（タスク種別の投影）、require（形式検証。不正なら InvalidRecordException）、
//   isStart（最初のリビジョンになれるか）、isSuccessor（直前のリビジョンの後継として妥当か）を持つ。
// - 片方だけ規則を変えると、Harness（TS）が書いたレコードをサーバー（Java）が拒否する等の不整合が起きるため、
//   両言語で同じ期待値を検証してずれを検出する。

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class ManagedChannelRecordContractTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void validatesTheSharedRecordsAndStarts() throws IOException {
        // 【補足】cases の各ケース: テンプレートに patch を重ねたレコードを作り、
        // (a) channel_delivery だけがタスク種別 "channel_delivery" を投影し、それ以外（ルート）は null であること、
        // (b) valid の期待どおり require() が通る／例外を投げること、(c) isStart() が start の期待と一致することを確認する。
        // 第 3 引数の id は失敗時にどのケースかを表示するためのメッセージ。
        JsonNode fixtures = fixtures();
        for (JsonNode fixture : fixtures.get("cases")) {
            String domain = fixture.get("domain").textValue();
            String id = fixture.get("id").textValue();
            var body = ManagedExtensionProjection.RECORD_BODIES.get(domain);
            // A delivery projects as a task of its route Session (#13746
            // F3); a route projects none.
            // 配送はそのルートのセッションのタスクとして投影される（#13746 F3）。ルート自体はタスクを投影
            // しない。
            assertEquals("channel_delivery".equals(domain)
                    ? "channel_delivery" : null,
                    body.taskKindOf().apply(null), id);
            JsonNode record = merge(fixtures.get("templates").get(domain), fixture.get("patch"));
            if (fixture.get("valid").booleanValue()) {
                body.require().accept(record);
            } else {
                assertThrows(InvalidRecordException.class, () -> body.require().accept(record), id);
            }
            assertEquals(fixture.get("start").booleanValue(), body.isStart().test(record), id);
        }
    }

    @Test
    void validatesTheSharedSuccessors() throws IOException {
        // 【補足】successors の各ケース: before → after のリビジョン遷移が許されるか（isSuccessor）を検証する。
        // 例: 状態 run.state を running にする遷移は許されるが、終了済みから戻す遷移は許されない、など。
        JsonNode fixtures = fixtures();
        for (JsonNode fixture : fixtures.get("successors")) {
            String domain = fixture.get("domain").textValue();
            JsonNode template = fixtures.get("templates").get(domain);
            assertEquals(fixture.get("valid").booleanValue(),
                    ManagedExtensionProjection.RECORD_BODIES.get(domain).isSuccessor().test(
                            merge(template, fixture.get("before")), merge(template, fixture.get("after"))),
                    fixture.get("id").textValue());
        }
    }

    static JsonNode fixtures() throws IOException {
        // 【補足】Maven はモジュールのディレクトリをカレントにして実行するため、カレントから親へ順にさかのぼり、
        // リポジトリルート配下の packages/core/... にある共有フィクスチャを探す。
        Path directory = Path.of("").toAbsolutePath();
        while (directory != null) {
            Path path = directory.resolve("packages/core/src/managed-runtime/contracts/managed-channel-record-v1.fixtures.json");
            if (Files.exists(path)) {
                return JSON.readTree(Files.readString(path));
            }
            directory = directory.getParent();
        }
        throw new IOException("Channel contract fixtures not found");
    }

    static JsonNode merge(JsonNode base, JsonNode patch) {
        // 【補足】JSON の深いマージ: base を複製し、patch の各キーで上書きする。値がオブジェクトなら再帰的にマージ、
        // それ以外（配列・数値・null 等）は丸ごと置き換える。テンプレートとの差分だけでケースを書けるようにするため。
        ObjectNode value = base == null || !base.isObject() ? JSON.createObjectNode() : base.deepCopy();
        patch.fields().forEachRemaining(entry -> value.set(entry.getKey(), entry.getValue().isObject()
                ? merge(value.get(entry.getKey()), entry.getValue()) : entry.getValue().deepCopy()));
        return value;
    }
}
