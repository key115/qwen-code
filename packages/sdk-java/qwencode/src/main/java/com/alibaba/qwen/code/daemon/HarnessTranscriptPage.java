package com.alibaba.qwen.code.daemon;

import java.util.List;
import java.util.Map;

/** One persisted transcript page used for Java-side reconciliation. （Java 側での照合に使う、永続化された会話記録の 1 ページ。） */
public final class HarnessTranscriptPage {
    private final String harnessSessionId;
    private final List<Object> events;
    private final String nextCursor;
    private final boolean more;
    private final Map<String, Object> raw;

    HarnessTranscriptPage(String harnessSessionId, List<Object> events,
            String nextCursor, boolean more, Map<String, Object> raw) {
        // getTranscript supplies a deeply immutable parsed response and its
        // getTranscript は深い階層まで不変の解析済み応答と、その events のビューを
        // events view. Retain them together instead of copying the event graph.
        // 渡す。イベントのオブジェクトグラフを複製せず、両方を一緒に保持する。
        this.harnessSessionId = harnessSessionId;
        this.events = events;
        this.nextCursor = nextCursor;
        this.more = more;
        this.raw = raw;
    }

    public String getHarnessSessionId() {
        return harnessSessionId;
    }

    public List<Object> getEvents() {
        return events;
    }

    public String getNextCursor() {
        return nextCursor;
    }

    public boolean hasMore() {
        return more;
    }

    public Map<String, Object> getRaw() {
        return raw;
    }
}
