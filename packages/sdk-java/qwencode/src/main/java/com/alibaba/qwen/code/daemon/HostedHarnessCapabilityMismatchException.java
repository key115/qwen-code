package com.alibaba.qwen.code.daemon;

/** The connected Hosted Harness does not match Java admission policy. （接続先の Hosted Harness が Java 側の受け入れポリシーを満たしていない。） */
public final class HostedHarnessCapabilityMismatchException
        extends DaemonException {
    private static final String CODE = "managed_capability_mismatch";

    private final String expectedDigest;
    private final String actualDigest;

    HostedHarnessCapabilityMismatchException(String expectedDigest,
            String actualDigest) {
        super(CODE + ": expected " + expectedDigest
                + " but Hosted Harness advertised " + actualDigest);
        this.expectedDigest = expectedDigest;
        this.actualDigest = actualDigest;
    }

    public String getCode() {
        return CODE;
    }

    public String getExpectedDigest() {
        return expectedDigest;
    }

    public String getActualDigest() {
        return actualDigest;
    }
}
