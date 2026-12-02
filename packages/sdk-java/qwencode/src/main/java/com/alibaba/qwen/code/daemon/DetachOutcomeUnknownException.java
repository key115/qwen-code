package com.alibaba.qwen.code.daemon;

/** Detach may have succeeded, and close will not issue another detach. （切り離しがすでに成功した可能性があり、close で再度の切り離しは行わない。） */
public final class DetachOutcomeUnknownException extends MutationOutcomeUnknownException {
    DetachOutcomeUnknownException(Throwable cause) {
        super("POST /session/:id/detach", cause);
    }
}
