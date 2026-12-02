/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// This is a replacement for the `is-in-ci` package that always returns false.
// We are doing this to avoid the issue where `ink` does not render the UI
// when it detects that it is running in a CI environment.
// This is safe because `ink` (and thus `is-in-ci`) is only used in the
// interactive code path of the CLI.
// See issue #1563 for more details.
// `is-in-ci` の代替で、常に false を返す。
// `ink` が CI 環境と判定すると UI を
// 描画しなくなる問題を避けるため。
// `ink` と、それが使う `is-in-ci` は CLI の対話経路だけで
// 利用するため、この扱いで問題ない。
// 詳しくは issue #1563 を参照。

const isInCi = false;

// eslint-disable-next-line import/no-default-export
export default isInCi;
