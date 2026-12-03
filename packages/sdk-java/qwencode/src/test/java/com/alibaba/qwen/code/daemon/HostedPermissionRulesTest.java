package com.alibaba.qwen.code.daemon;

import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import java.util.stream.IntStream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: セッション単位の権限ルール（allow / ask / deny の 3 リスト）を検証・複製する
// HostedPermissionRules のテスト。ルールは "Read" や "Bash(npm test*)" のような文字列で、
// ツール実行をユーザー承認なしで許可（allow）・都度確認（ask）・拒否（deny）するかをデーモンへ伝える。
// 不正な書式や過大なサイズのルールをデーモンに送る前に SDK 側で弾くことが目的。
class HostedPermissionRulesTest {
    // 【補足】正しい書式のルールを受け入れ、呼び出し元のリストを「スナップショット（不変コピー）」として保持することを検証する。
    // 元の ArrayList を clear() しても件数が 6 のまま＝防御的コピー（defensive copy）されている。
    // 返り値は変更不可（UnsupportedOperationException）。全リストが空なら nonEmpty() は null を返す（送信時に省略される）。
    @Test
    void acceptsPortableRulesAndSnapshotsCallerOwnedLists() {
        var allow = new ArrayList<>(List.of("Read", "run_shell_command", "Bash(npm test*)", "monitor(echo (hello))",
                "mcp__docs__*", "WebFetch(domain:*.example.com)"));
        var rules = HostedPermissionRules.copyOf(Map.of("allow", allow, "ask", List.of("Write"), "deny", List.of("Bash(rm *)")));
        allow.clear();
        assertEquals(6, rules.get("allow").size());
        assertThrows(UnsupportedOperationException.class, () -> rules.get("allow").clear());
        assertThrows(UnsupportedOperationException.class, rules::clear);
        assertNull(HostedPermissionRules.nonEmpty(HostedPermissionRules.copyOf(empty())));
    }

    // 【補足】拒否されるべき入力を列挙して検証する: 空文字、前後の空白、パス条件付きルール（Read(/tmp/**)。
    // ホスト環境ではパスが移植不能なため不可）、未知の書式、空の括弧、URL 形式のドメイン指定、
    // 不正なワイルドカード位置、改行や NBSP（U+00A0）混入。さらにキー欠落・非文字列要素・重複ルールも拒否する。
    @Test
    void rejectsPathPredicatesUnknownShapesDuplicatesAndWhitespace() {
        for (String invalid : List.of("", " Read", "Read ", "Read(/tmp/**)", "Skill(name:build)", "Bash()",
                "WebFetch(domain:https://example.com)", "mcp__docs*__tool", "Bash(echo hi)\n", "Read\u00a0")) {
            assertThrows(IllegalArgumentException.class,
                    () -> HostedPermissionRules.copyOf(Map.of("allow", List.of(invalid), "ask", List.of(), "deny", List.of())));
        }
        assertThrows(IllegalArgumentException.class, () -> HostedPermissionRules.copyOf(Map.of("allow", List.of("Read"))));
        assertThrows(IllegalArgumentException.class, () -> HostedPermissionRules.copyOf(Map.of("allow", List.of(true), "ask", List.of(), "deny", List.of())));
        assertThrows(IllegalArgumentException.class, () -> HostedPermissionRules.copyOf(Map.of("allow", List.of("Read", "Read"), "ask", List.of(), "deny", List.of())));
    }

    // 【補足】サイズ上限を検証する:
    //   1. 1 ルールの UTF-8 バイト長上限（"中" は 3 バイトなので 170 文字で上限超過。文字数ではなくバイト数で数える）
    //   2. 1 リストあたり最大 32 件（33 件で拒否）
    //   3. 3 リスト合計の件数上限（32+32+1 で拒否）
    //   4. ポリシー全体のバイト数上限（長いルール 32 件で拒否）
    @Test
    void boundsUtf8SizeAndTheWholePolicy() {
        assertThrows(IllegalArgumentException.class, () -> HostedPermissionRules.copyOf(
                Map.of("allow", List.of("Bash(" + "中".repeat(170) + ")"), "ask", List.of(), "deny", List.of())));
        var many = IntStream.range(0, 33).mapToObj(value -> "tool_" + value).collect(Collectors.toList());
        assertThrows(IllegalArgumentException.class, () -> HostedPermissionRules.copyOf(Map.of("allow", many, "ask", List.of(), "deny", List.of())));
        var limit = many.subList(0, 32);
        assertThrows(IllegalArgumentException.class, () -> HostedPermissionRules.copyOf(Map.of("allow", limit, "ask", limit, "deny", List.of("Read"))));
        var longRules = IntStream.range(0, 32).mapToObj(value -> "Bash(" + "a".repeat(250) + value + ")").collect(Collectors.toList());
        assertThrows(IllegalArgumentException.class, () -> HostedPermissionRules.copyOf(Map.of("allow", longRules, "ask", List.of(), "deny", List.of())));
    }

    private Map<String, List<String>> empty() {
        return Map.of("allow", List.of(), "ask", List.of(), "deny", List.of());
    }
}
