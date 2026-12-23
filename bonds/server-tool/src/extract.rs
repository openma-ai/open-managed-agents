//! Pure Rust HTML-to-Markdown / clean-text extractor replacing vendor `env.AI.toMarkdown`.
//!
//! Strips `<script>` and `<style>` blocks, preserves structural newlines for headings/paragraphs,
//! decodes common HTML entities, and caps output deterministically at `max_bytes`.

pub fn extract_html_to_markdown(html: &str, max_bytes: usize) -> (String, bool) {
    let cleaned = strip_tag_block(&strip_tag_block(html, "script"), "style");
    let mut out = String::new();
    let mut in_tag = false;
    let mut tag_buf = String::new();

    for ch in cleaned.chars() {
        if ch == '<' {
            in_tag = true;
            tag_buf.clear();
            continue;
        }
        if ch == '>' && in_tag {
            in_tag = false;
            let tag_l = tag_buf
                .split_whitespace()
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();
            match tag_l.as_str() {
                "h1" => push_newline_prefix(&mut out, "# "),
                "h2" => push_newline_prefix(&mut out, "## "),
                "h3" => push_newline_prefix(&mut out, "### "),
                "li" => push_newline_prefix(&mut out, "- "),
                "p" | "div" | "br" | "/p" | "/div" | "/h1" | "/h2" | "/h3" | "/li" | "tr" => {
                    if !out.ends_with('\n') && !out.is_empty() {
                        out.push('\n');
                    }
                }
                _ => {}
            }
            continue;
        }
        if in_tag {
            tag_buf.push(ch);
        } else {
            out.push(ch);
        }
    }

    let decoded = out
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ");

    // Normalize whitespace line-by-line while preserving Markdown structure.
    let mut lines: Vec<String> = Vec::new();
    for raw in decoded.lines() {
        let collapsed: String = raw.split_whitespace().collect::<Vec<_>>().join(" ");
        if !collapsed.is_empty() {
            lines.push(collapsed);
        }
    }
    let joined = lines.join("\n");
    if joined.len() > max_bytes {
        let mut end = max_bytes;
        while end > 0 && !joined.is_char_boundary(end) {
            end -= 1;
        }
        (joined[..end].to_string(), true)
    } else {
        (joined, false)
    }
}

fn push_newline_prefix(out: &mut String, prefix: &str) {
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    out.push_str(prefix);
}

fn strip_tag_block(input: &str, tag: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;

    while cursor < input.len() {
        if let Some(rel_start) = lower[cursor..].find(&open) {
            let start = cursor + rel_start;
            out.push_str(&input[cursor..start]);
            if let Some(rel_end) = lower[start..].find(&close) {
                cursor = start + rel_end + close.len();
            } else {
                break;
            }
        } else {
            out.push_str(&input[cursor..]);
            break;
        }
    }
    out
}
