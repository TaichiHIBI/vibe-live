//! The word list a transcription can carry: terms an engine that reads text
//! prompts keeps in front of every decode, and replacement rules that rewrite
//! what the engine heard into how the term is written.
//!
//! One entry per line. A line is either terms separated by `,` or `、`, or a
//! rule `TERM = heard, heard` (`＝` works too): the term joins the prompt, and
//! wherever a heard form shows up in the transcript it becomes the term. A
//! prompt can only make the engine spell what was said; a rule also covers a
//! term spoken differently from how it is written (an acronym read out in
//! full) and a mishearing that keeps coming back.

/// Characters the matcher skips, on both sides (after `fold`): an engine spaces
/// and hyphenates Latin words and dots katakana compounds as it likes.
fn skipped(c: char) -> bool {
    c.is_whitespace() || matches!(c, '-' | '‐' | '・' | '･')
}

/// Full-width ASCII as half-width, and ASCII case folded.
fn fold(c: char) -> char {
    let c = match c {
        '\u{FF01}'..='\u{FF5E}' => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
        _ => c,
    };
    c.to_ascii_lowercase()
}

fn key(text: &str) -> Vec<char> {
    text.chars().map(fold).filter(|&c| !skipped(c)).collect()
}

fn items(list: &str) -> impl Iterator<Item = &str> {
    list.split([',', '、', '，']).map(str::trim).filter(|item| !item.is_empty())
}

struct Rule {
    key: Vec<char>,
    term: String,
}

#[derive(Default)]
pub struct Vocabulary {
    terms: Vec<String>,
    /// Longest key first, so `シングルセルRNAシーケンス` wins over `シングルセル`.
    rules: Vec<Rule>,
}

impl Vocabulary {
    pub fn parse(text: &str) -> Self {
        let mut vocabulary = Self::default();
        for line in text.lines() {
            match line.split_once(['=', '＝']) {
                Some((term, heard)) => {
                    let term = term.trim();
                    if term.is_empty() {
                        continue;
                    }
                    vocabulary.add_term(term);
                    for heard in items(heard) {
                        let key = key(heard);
                        if !key.is_empty() && vocabulary.rules.iter().all(|rule| rule.key != key) {
                            vocabulary.rules.push(Rule {
                                key,
                                term: term.to_owned(),
                            });
                        }
                    }
                }
                None => items(line).for_each(|term| vocabulary.add_term(term)),
            }
        }
        vocabulary.rules.sort_by_key(|rule| std::cmp::Reverse(rule.key.len()));
        vocabulary
    }

    fn add_term(&mut self, term: &str) {
        if !self.terms.iter().any(|known| known == term) {
            self.terms.push(term.to_owned());
        }
    }

    /// The terms for the prompt, in the order they were written.
    pub fn terms(&self) -> &[String] {
        &self.terms
    }

    /// `text` with every heard form replaced by its term.
    pub fn apply(&self, text: &str) -> String {
        if self.rules.is_empty() {
            return text.to_owned();
        }
        // The characters the rules are matched against, each with its byte span in `text`.
        let chars: Vec<(char, usize, usize)> = text
            .char_indices()
            .map(|(at, c)| (fold(c), at, at + c.len_utf8()))
            .filter(|&(c, _, _)| !skipped(c))
            .collect();
        let mut out = String::with_capacity(text.len());
        let mut copied = 0;
        let mut i = 0;
        while i < chars.len() {
            match self.rules.iter().find(|rule| matches_at(text, &chars, i, &rule.key)) {
                Some(rule) => {
                    let (start, end) = (chars[i].1, chars[i + rule.key.len() - 1].2);
                    out.push_str(&text[copied..start]);
                    out.push_str(&rule.term);
                    copied = end;
                    i += rule.key.len();
                }
                None => i += 1,
            }
        }
        out.push_str(&text[copied..]);
        out
    }

    /// Rewrite a segment's text, and drop its word timings when a rule changed it.
    ///
    /// Speaker attribution rebuilds a segment split at a speaker change from its
    /// words, which still spell what the engine heard, so the rewrite would be
    /// lost. Without words the segment stays whole and keeps the rewritten text.
    pub fn apply_to_segment(&self, segment: &mut whisper_rs::Segment) {
        let text = self.apply(&segment.text);
        if text != segment.text {
            segment.text = text;
            segment.words.clear();
        }
    }
}

/// Whether `key` starts at `chars[i]`, the characters `apply` matches against.
fn matches_at(text: &str, chars: &[(char, usize, usize)], i: usize, key: &[char]) -> bool {
    let Some(found) = chars.get(i..i + key.len()) else {
        return false;
    };
    if !found.iter().zip(key).all(|(&(c, _, _), &k)| c == k) {
        return false;
    }
    // A Latin heard form is a whole word: `gene` must not fire inside `genes`.
    let word = |c: Option<char>| c.is_some_and(|c| fold(c).is_ascii_alphanumeric());
    let (start, end) = (found[0].1, found[found.len() - 1].2);
    let joined_before = word(key.first().copied()) && word(text[..start].chars().next_back());
    let joined_after = word(key.last().copied()) && word(text[end..].chars().next());
    !(joined_before || joined_after)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terms_come_from_lists_and_rules_in_order() {
        let vocabulary = Vocabulary::parse("Visium, UMAP、scVI\n scRNA-seq = シングルセルRNAシーケンス\n\nUMAP, Xenium");
        assert_eq!(vocabulary.terms(), ["Visium", "UMAP", "scVI", "scRNA-seq", "Xenium"]);
    }

    #[test]
    fn heard_forms_become_the_term() {
        let vocabulary =
            Vocabulary::parse("gene program ＝ ジーンプログラム、人員プログラム\nscRNA-seq = シングルセルRNAシーケンス");
        assert_eq!(
            vocabulary.apply("それで人員プログラムとジーン・プログラムをシングルセル RNA シーケンスで見ると"),
            "それでgene programとgene programをscRNA-seqで見ると"
        );
    }

    #[test]
    fn longest_heard_form_wins() {
        let vocabulary = Vocabulary::parse("シングルセル解析 = シングルセル\nscRNA-seq = シングルセルRNAシーケンス");
        assert_eq!(
            vocabulary.apply("シングルセルRNAシーケンスとシングルセル"),
            "scRNA-seqとシングルセル解析"
        );
    }

    #[test]
    fn latin_forms_match_whole_words_ignoring_case_and_width() {
        let vocabulary = Vocabulary::parse("scRNA-seq = single cell RNA seq\nGene = gene");
        assert_eq!(vocabulary.apply("a Single-cell ＲＮＡ seq run"), "a scRNA-seq run");
        assert_eq!(vocabulary.apply("single cell RNA sequencing"), "single cell RNA sequencing");
        assert_eq!(vocabulary.apply("genes and gene"), "genes and Gene");
        assert_eq!(vocabulary.apply("ｇｅｎｅｓ"), "ｇｅｎｅｓ");
    }

    fn segment(text: &str, words: &[&str]) -> whisper_rs::Segment {
        whisper_rs::Segment {
            start: 0,
            end: 100,
            text: text.to_owned(),
            no_speech_prob: 0.0,
            words: words
                .iter()
                .enumerate()
                .map(|(at, word)| whisper_rs::Word {
                    start: at as i64 * 10,
                    end: at as i64 * 10 + 10,
                    text: (*word).to_owned(),
                })
                .collect(),
        }
    }

    #[test]
    fn a_rewritten_segment_loses_its_words_so_attribution_keeps_it_whole() {
        let vocabulary = Vocabulary::parse("UMAP = ユーマップ");
        let mut rewritten = segment("ユーマップで見る", &["ユーマップで", "見る"]);
        vocabulary.apply_to_segment(&mut rewritten);
        assert_eq!(rewritten.text, "UMAPで見る");
        assert!(rewritten.words.is_empty());

        let mut untouched = segment("そのまま見る", &["そのまま", "見る"]);
        vocabulary.apply_to_segment(&mut untouched);
        assert_eq!(untouched.text, "そのまま見る");
        assert_eq!(untouched.words.len(), 2);
    }

    #[test]
    fn text_without_rules_is_untouched() {
        assert_eq!(Vocabulary::parse("UMAP").apply("ユーマップ"), "ユーマップ");
        assert_eq!(Vocabulary::parse("").apply(" そのまま "), " そのまま ");
    }
}
