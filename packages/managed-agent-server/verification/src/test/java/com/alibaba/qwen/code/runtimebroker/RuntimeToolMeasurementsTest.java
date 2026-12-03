package com.alibaba.qwen.code.runtimebroker;

import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: RuntimeToolMeasurements（結果プロトコル v4 の diagnostics メタデータ）の
// 読み出しと通信用 Map への変換（wireValue）を検証する。DB に保存済みの JSON をそのまま扱う前提なので、
// 「値の型を勝手に変換しない」「キー集合は厳密に固定」「返す Map は不変スナップショット」の 3 点を確認している。
class RuntimeToolMeasurementsTest {
    // 【補足】JSON から読んだ Long 値（4L 等）が int などに変換されず、そのまま取り出せること。
    // 変換してしまうとダイジェスト再計算や保存値との比較で不一致が起き得る。キー順序も保たれる。
    @Test
    void exposesNamedFieldsWithoutRetypingPersistedJsonValues() {
        Map<String, Object> raw = new LinkedHashMap<>();
        raw.put("protocolVersion", 4L);
        raw.put("executionProtocol", 2L);
        raw.put("measurements", null);
        raw.put("resultDigest", "a".repeat(64));

        var metadata = RuntimeToolMeasurements.metadata(
                Map.of(RuntimeToolMeasurements.FIELD, raw));

        assertEquals(4L, metadata.protocolVersion());
        assertEquals(2L, metadata.executionProtocol());
        assertNull(metadata.measurements());
        assertEquals("a".repeat(64), metadata.resultDigest());
        assertEquals(raw.keySet(), metadata.wireValue().keySet());
    }

    // 【補足】値の型検証はこのクラスでは行わない（"legacy" や 7 でも通す）が、キー集合は閉じている:
    // 未知のキー（extra）が混ざると runtime_tool_measurements_missing で拒否する。
    // 値の妥当性は別の層（ダイジェスト検証など）に任せ、ここでは形だけを固定するという役割分担。
    @Test
    void retainsTheClosedKeyCheckWithoutAddingValueValidation() {
        Map<String, Object> raw = new LinkedHashMap<>();
        raw.put("protocolVersion", "legacy");
        raw.put("executionProtocol", 2);
        raw.put("measurements", null);
        raw.put("resultDigest", 7);
        var metadata = RuntimeToolMeasurements.metadata(
                Map.of(RuntimeToolMeasurements.FIELD, raw));
        assertEquals("legacy", metadata.protocolVersion());
        assertEquals(7, metadata.resultDigest());

        raw.put("extra", true);
        RuntimeBrokerException error = assertThrows(RuntimeBrokerException.class,
                () -> RuntimeToolMeasurements.metadata(
                        Map.of(RuntimeToolMeasurements.FIELD, raw)));
        assertEquals("runtime_tool_measurements_missing", error.getCode());
    }

    // 【補足】wireValue() は入れ子の Map/List まで再帰的にコピーした不変スナップショットを返すこと:
    // 元の measurements や items を後から変更しても wire 側は "before" のまま、
    // さらに wire・入れ子 Map・入れ子 List のどれに書き込もうとしても UnsupportedOperationException になる。
    // 送信・保存後に呼び出し元が元データを書き換えても、記録済みの値が変わらないことを保証する。
    @Test
    @SuppressWarnings("unchecked")
    void wireValueTakesARecursiveImmutableSnapshot() {
        List<Object> items = new ArrayList<>();
        items.add("before");
        Map<String, Object> measurements = new LinkedHashMap<>();
        measurements.put("items", items);
        var metadata = new RuntimeToolMeasurements.Metadata(
                4, 2, measurements, "a".repeat(64));

        Map<String, Object> wire = metadata.wireValue();
        measurements.put("items", List.of("after"));
        items.add("later");

        Map<String, Object> saved = (Map<String, Object>) wire.get("measurements");
        assertEquals(List.of("before"), saved.get("items"));
        assertThrows(UnsupportedOperationException.class,
                () -> wire.put("extra", true));
        assertThrows(UnsupportedOperationException.class,
                () -> saved.put("extra", true));
        assertThrows(UnsupportedOperationException.class,
                () -> ((List<Object>) saved.get("items")).add("later"));
    }
}
