package com.alibaba.qwen.code.managedagent.model;

import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: RequestDigests（contracts モジュール。オブジェクトを正規化 JSON に
// してから SHA-256 ダイジェスト "sha256:<16進>" を計算する）の互換性テスト。
// ダイジェストは DB に保存され、後から届いたリクエストと比較される（冪等キーの内容一致判定など）。
// そのため期待値はハードコードした固定値で、Jackson の設定やバージョンを変えて出力バイト列が
// 1 バイトでも変わると、このテストが落ちて「過去の保存値と一致しなくなる」ことを知らせる。
class RequestDigestsTest {
    private final RequestDigests digests = new RequestDigests();

    // 【補足】ネストした Map のキーがアルファベット順に並べ替えられること（挿入順 z→a, beta→alpha
    // でも結果は固定）と、非 ASCII 文字（"中文"）が UTF-8 のままハッシュされることを検証する。
    @Test
    void preservesThePersistedDigestOfSortedNestedMapsAndUtf8Text() {
        Map<String, Object> value = new LinkedHashMap<>();
        value.put("z", List.of("中文", 1, true));
        Map<String, Object> nested = new LinkedHashMap<>();
        nested.put("beta", 2);
        nested.put("alpha", "x");
        value.put("a", nested);

        assertThat(digests.digest(value)).isEqualTo(
                "sha256:a8f649f7bbe9e4aea58bfc4bfdd542e4f8697505d6dcb36e6f017d6ec8ecb846");
    }

    // 【補足】Java の record も宣言順（zeta, alpha）ではなくプロパティ名のアルファベット順で
    // 直列化されることを、固定ダイジェストとの一致で確認する。
    @Test
    void preservesThePersistedDigestOfAlphabeticallySortedRecordProperties() {
        assertThat(digests.digest(new Payload("中文", 3))).isEqualTo(
                "sha256:019dd894d1f75f9428e5ab3defef7e06b565d909ac8c01265075a319b2e70455");
    }

    private record Payload(String zeta, int alpha) {
    }
}
