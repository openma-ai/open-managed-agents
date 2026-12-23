//! Open Managed Agents v2 — First-Class Server Tool Outer Bond (`web_fetch` / `web_search`).
//!
//! Strictly isolated outside Ring 1 Core and sandboxes, governed by SSRF/DNS-rebinding
//! shields, `allowed_hosts` allowlists, untrusted-data framing, and `Ambiguous` timeouts.

#![forbid(unsafe_code)]

pub mod executor;
pub mod extract;
pub mod policy;

pub use executor::{
    SearchBackend, SearchResultItem, ServerToolExecutor, UnconfiguredSearchBackend,
};
pub use extract::extract_html_to_markdown;
pub use policy::{ParsedUrl, ServerToolPolicy, check_ip_allowed, validate_url_static};
