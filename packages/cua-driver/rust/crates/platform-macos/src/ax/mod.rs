//! macOS Accessibility (AX) API bindings and tree walker.
//!
//! # AX element indexing
//! Every *actionable* element in the tree is assigned an `element_index` (0-based,
//! depth-first). The index is stable within a single `get_window_state` snapshot
//! and is passed to `click`, `type_text`, etc. to identify the target element
//! without requiring pixel coordinates.
//!
//! # Tree format (treeMarkdown)
//! ```text
//!   - [0] AXButton "OK" [actions=[press]]
//!     - AXStaticText = "OK"
//!   - [1] AXTextField "Name" [value="John"]
//! ```
//! - Indexed elements: `- [N] AXRole "Title" [key=val ...]`
//! - Non-indexed (no actions, not interesting): `- AXRole = "value"`
//! - 2-space indent per depth level
//!
//! macOS のアクセシビリティ（AX）API のバインディングと、要素ツリーを走査する処理。
//!
//! AX 要素のインデックス
//! 操作可能な要素に、深さ優先・0始まりで `element_index` を割り当てる。
//! インデックスは1回の `get_window_state` スナップショット内で安定している。
//! `click` や `type_text` などに渡せば、ピクセル座標を使わず対象要素を指定できる。
//!
//! ツリーの表示形式（treeMarkdown）
//! インデックス付きの行には角括弧内の番号、ロール、タイトル、その他の属性を記す。
//! 操作できず、インデックスを割り当てない表示項目は、ロールに続けて値を記す。
//! 階層が1段深くなるごとに、スペース2個分インデントする。

pub(crate) mod app_text;
pub mod bindings;
pub mod cache;
pub(crate) mod dialogs;
pub mod enablement;
pub mod exact_target;
pub(crate) mod launch;
pub(crate) mod menu;
mod placeholder;
pub(crate) mod projection;
pub(crate) mod reveal_scroll;
pub mod revision;
pub mod sheets;
pub mod tree;
pub mod window_scope;

pub use cache::ElementCache;
pub use tree::{
    walk_tree, walk_tree_bounded, AXNode, TreeWalkResult, DEFAULT_MAX_DEPTH, DEFAULT_MAX_ELEMENTS,
};
pub use window_scope::WindowScope;
