//! The pinned part of the decoder prompt: a word list kept in front of the
//! rolling context in every window, the way faster-whisper places hotwords.
//! Put into the rolling context instead, the list is the first thing pushed
//! out — by its own length, and then by every window that is decoded.

/// Tokens the word list may take of the prompt, which holds `n_text_ctx / 2`
/// (224 for every released model). The rest is for what was just said, the
/// part that carries the style; it keeps at least a quarter in any case.
pub(crate) const VOCABULARY_MAX_TOKENS: usize = 150;

/// The word list's tokens, tokenized once per list rather than per call: a
/// live session decodes the same list every second.
#[derive(Default)]
pub(crate) struct PinnedVocabulary {
    terms: Vec<String>,
    max_prompt_ctx: usize,
    tokens: Vec<i32>,
}

impl PinnedVocabulary {
    pub(crate) fn tokens(&mut self, terms: &[String], max_prompt_ctx: usize, tokenize: impl Fn(&str) -> Vec<i32>) -> &[i32] {
        if self.terms != terms || self.max_prompt_ctx != max_prompt_ctx {
            self.tokens = fit(terms, max_prompt_ctx, tokenize);
            self.terms = terms.to_vec();
            self.max_prompt_ctx = max_prompt_ctx;
        }
        &self.tokens
    }
}

/// The terms as ` a, b, c`, cut after the last whole term that fits: the head
/// of the list is what the user put first.
fn fit(terms: &[String], max_prompt_ctx: usize, tokenize: impl Fn(&str) -> Vec<i32>) -> Vec<i32> {
    // One slot of the prompt is <|startofprev|>.
    let budget = VOCABULARY_MAX_TOKENS.min(max_prompt_ctx.saturating_sub(1) * 3 / 4);
    let mut text = String::new();
    let mut tokens = Vec::new();
    let mut used = 0;
    for term in terms {
        let next = format!("{text}{}{term}", if text.is_empty() { " " } else { ", " });
        let next_tokens = tokenize(&next);
        if next_tokens.len() > budget {
            break;
        }
        (text, tokens, used) = (next, next_tokens, used + 1);
    }
    if used < terms.len() {
        tracing::warn!(
            used,
            total = terms.len(),
            budget,
            "the word list is longer than the prompt holds; keeping the terms at its head"
        );
    }
    tokens
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One token per character, enough to check where the list is cut.
    fn chars(text: &str) -> Vec<i32> {
        text.chars().map(|c| c as i32).collect()
    }

    fn terms(list: &[&str]) -> Vec<String> {
        list.iter().map(|term| term.to_string()).collect()
    }

    #[test]
    fn joins_terms_behind_a_space() {
        let tokens = fit(&terms(&["UMAP", "scVI"]), 224, chars);
        assert_eq!(
            String::from_iter(tokens.iter().map(|&t| char::from_u32(t as u32).unwrap())),
            " UMAP, scVI"
        );
    }

    #[test]
    fn keeps_whole_terms_from_the_head() {
        let list = terms(&["a".repeat(100).as_str(), "b".repeat(40).as_str(), "c".repeat(40).as_str()]);
        // 101 for the first, 143 with the second, 185 with the third: over 150.
        assert_eq!(fit(&list, 224, chars).len(), 143);
        // A small context leaves a quarter for the rolling text: 63 * 3 / 4 = 47.
        assert!(fit(&list, 64, chars).is_empty());
        assert_eq!(fit(&terms(&["ab", "cd"]), 64, chars).len(), 7);
    }

    #[test]
    fn retokenizes_only_when_the_list_changes() {
        let calls = std::cell::Cell::new(0);
        let counting = |text: &str| {
            calls.set(calls.get() + 1);
            chars(text)
        };
        let mut pinned = PinnedVocabulary::default();
        let list = terms(&["UMAP", "scVI"]);
        pinned.tokens(&list, 224, counting);
        pinned.tokens(&list, 224, counting);
        assert_eq!(calls.get(), 2);
        pinned.tokens(&terms(&["UMAP"]), 224, counting);
        assert_eq!(calls.get(), 3);
    }
}
