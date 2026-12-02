//! Native window previews are currently unavailable on Windows.
//!
//! 現在、Windows ではネイティブウィンドウのプレビューを利用できない。

pub fn initialize(config: &pip_preview::PipConfig) -> anyhow::Result<()> {
    anyhow::ensure!(
        !config.enabled,
        "Window previews are not supported on Windows."
    );
    Ok(())
}
