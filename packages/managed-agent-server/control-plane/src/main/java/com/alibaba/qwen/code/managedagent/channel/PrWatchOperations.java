package com.alibaba.qwen.code.managedagent.channel;

import org.apache.commons.codec.digest.DigestUtils;

import java.nio.charset.StandardCharsets;
import java.util.List;

/**
 * The Java mirror of the TS PR-watch construction contract
 * (packages/core/src/managed-runtime/managed-pr-watch-operations.ts): the
 * same sha256 over the same NUL-joined identity tuple, byte for byte, so a
 * transition derives one input id across the control plane and the Harness.
 * The shared fixture pins the parity (PrWatchOperationsParityTest).
 *
 * TypeScript の PR 監視用生成契約を Java で再現する。同じ識別情報を同じ順番で NUL 区切りにし、
 * 同一バイト列の SHA-256 を求めるため、制御プレーンと Harness で1回の遷移から同じ入力 ID
 * を導出できる。共有フィクスチャを使う PrWatchOperationsParityTest で一致を固定する。
 */
public final class PrWatchOperations {
    /** The source of every PR-watch input, as the wake scheduler admits it. （ウェイクスケジューラーが受理するすべての PR 監視入力のソース。） */
    public static final String PR_EVENT_INPUT_SOURCE = "pr_event";

    /** The minimal slice-1 transition set (state_change is deferred). （段階1で扱う最小限の遷移集合。state_change は後の段階に見送る。） */
    public static final List<String> PR_WATCH_TRANSITIONS =
            List.of("ci_failure", "merge_conflict", "head_change");

    /** Number.MAX_SAFE_INTEGER: the TS contract's positive-integer bound.
     * TypeScript 契約の正整数の上限 Number.MAX_SAFE_INTEGER。
     */
    private static final long MAX_SAFE_INTEGER = 9007199254740991L;
    private static final String SEPARATOR = Character.toString((char) 0);

    /** The TS envelope bounds (MANAGED_PR_WATCH_LIMITS), mirrored.
     * TypeScript のエンベロープの上限 MANAGED_PR_WATCH_LIMITS と同じ値。
     */
    public static final int MAX_TEXT_CHARS = 32_000;
    public static final int MAX_ENVELOPE_BYTES = 64 * 1024;
    public static final int MAX_EVIDENCE_CHARS = 4_000;

    private PrWatchOperations() {
    }

    public static boolean isPrWatchTransition(String value) {
        return PR_WATCH_TRANSITIONS.contains(value);
    }

    private static String escapeXml(String value) {
        return value.replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")
                .replace("\"", "&quot;");
    }

    /**
     * Byte-for-byte mirror of the TS prWatchInputText: the model-facing prompt
     * the Harness wraps the raw text in. The ingress bounds the WRAPPED prompt
     * (not the raw wire text), so a request the route accepts is a request the
     * Harness can admit; otherwise the row would stage permanently and every
     * redelivery would replay the same un-admittable payload.
     *
     * TypeScript の prWatchInputText とバイト単位で一致する、Harness が生の本文を包んでモデルに提示
     * するプロンプト。入口で制限するのは生の転送テキストでなくラップ後のプロンプトである。
     * これで経路が受理した要求を Harness も受け付けられる。さもないと行が仮登録されたまま残り、
     * 再配送のたびに同じ受理不能なペイロードを再生してしまう。
     */
    public static String prWatchInputText(String owner, String repo,
            long prNumber, String transition, String headSha, String evidence,
            String text) {
        StringBuilder wrapped = new StringBuilder();
        wrapped.append("<pr-watch-event>\n");
        wrapped.append("<pr>")
                .append(escapeXml(owner + "/" + repo + "#" + prNumber))
                .append("</pr>\n");
        wrapped.append("<transition>").append(escapeXml(transition))
                .append("</transition>\n");
        wrapped.append("<head-sha>").append(escapeXml(headSha))
                .append("</head-sha>");
        if (!evidence.isEmpty()) {
            wrapped.append("\n<evidence untrusted=\"true\">")
                    .append(escapeXml(evidence)).append("</evidence>");
        }
        wrapped.append("\n</pr-watch-event>\n").append(text);
        return wrapped.toString();
    }

    /**
     * The identity of one watched-PR transition occurrence; a redelivery of
     * the same occurrence derives the same id. The episode is the adapter's
     * durable per-PR occurrence counter and joins LAST: a legitimate
     * recurrence (dirty-clean-dirty on one head, head A-B-A) is a new episode
     * and must derive a new input id, never dedupe into the first admission.
     *
     * 監視中の PR の1回の遷移を識別し、同じ発生分を再配信したときは同じ ID を導出する。episode
     * はアダプターが永続化する PR 単位の発生カウンターで、識別情報の最後に連結する。同じ head の
     * dirty → clean → dirty や head の A → B → A は正当な別の発生であり、新しい入力 ID を取り、
     * 初回の受理と重複扱いしない。
     */
    public static String prWatchInputId(String tenantId,
            String channelInstanceId, String owner, String repo,
            long prNumber, String transition, String headSha, long episode) {
        return "prw-" + DigestUtils.sha256Hex(String.join(SEPARATOR,
                identity(tenantId, "tenantId"),
                identity(channelInstanceId, "channelInstanceId"),
                identity(owner, "owner"),
                identity(repo, "repo"),
                Long.toString(positive(prNumber, "prNumber")),
                identity(transition, "transition"),
                identity(headSha, "headSha"),
                Long.toString(positive(episode, "episode")))
                .getBytes(StandardCharsets.UTF_8)) + ":input";
    }

    /** The stable identity of a PR-watch binding (one per PR per channel). （PR 監視バインディングの安定した識別子。チャネルと PR の組ごとに1つ。） */
    public static String prWatchBindingId(String tenantId,
            String channelInstanceId, String owner, String repo,
            long prNumber) {
        return "prb-" + DigestUtils.sha256Hex(String.join(SEPARATOR,
                identity(tenantId, "tenantId"),
                identity(channelInstanceId, "channelInstanceId"),
                identity(owner, "owner"),
                identity(repo, "repo"),
                Long.toString(positive(prNumber, "prNumber")))
                .getBytes(StandardCharsets.UTF_8));
    }

    private static String identity(String value, String label) {
        if (value == null || value.isEmpty() || value.indexOf(0) >= 0) {
            throw new IllegalArgumentException(
                    label + " must be non-empty and hold no NUL.");
        }
        return value;
    }

    private static long positive(long value, String label) {
        if (value < 1 || value > MAX_SAFE_INTEGER) {
            throw new IllegalArgumentException(
                    label + " must be a positive safe integer.");
        }
        return value;
    }
}
