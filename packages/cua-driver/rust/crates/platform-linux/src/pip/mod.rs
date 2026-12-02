//! Native window previews are currently unavailable on Linux.
//!
//! 現在、Linux ではネイティブウィンドウのプレビューを利用できない。

pub fn initialize(config: &pip_preview::PipConfig) -> anyhow::Result<()> {
    anyhow::ensure!(
        !config.enabled,
        "Window previews are not supported on Linux."
    );
    Ok(())
}
