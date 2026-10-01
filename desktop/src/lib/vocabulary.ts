/**
 * The word list, read the way the server reads it (the server does the real work; here it only
 * feeds the editor's meter and the AI merge). Each line is either terms for Whisper's prompt,
 * separated by commas, or a replacement rule `TERM = variant, variant`: wherever the transcript
 * says a variant, the server writes TERM. A rule's TERM is a prompt term too.
 */

/** Whisper tokens of prompt terms the server pins ahead of every decode; terms past it are dropped. */
export const VOCABULARY_PROMPT_TOKENS = 150

const LIST_SEPARATOR = /[,、，]/
// A Japanese IME types the full-width sign, so either one splits a rule.
const RULE_SEPARATOR = /[=＝]/

export interface VocabularyRule {
	term: string
	variants: string[]
}

export interface Vocabulary {
	/** Prompt terms in list order: the plain terms and the rules' TERMs, without repeats. */
	terms: string[]
	rules: VocabularyRule[]
}

// `trim` also strips the full-width space (U+3000), as the server does.
function splitList(text: string) {
	return text
		.split(LIST_SEPARATOR)
		.map((part) => part.trim())
		.filter(Boolean)
}

/**
 * A variant as the server matches it: full-width ASCII as half-width, ASCII case folded, and
 * spaces, hyphens and `・` dropped. Two variants with the same key are one rule there.
 */
export function variantKey(variant: string) {
	return [...variant]
		.map((c) => {
			const code = c.codePointAt(0)!
			return (code >= 0xff01 && code <= 0xff5e ? String.fromCodePoint(code - 0xfee0) : c).replace(/[A-Z]/, (l) => l.toLowerCase())
		})
		.filter((c) => !/\s/.test(c) && !['-', '‐', '・', '･'].includes(c))
		.join('')
}

export function parseVocabulary(text: string): Vocabulary {
	const terms: string[] = []
	const rules: VocabularyRule[] = []
	const keys = new Set<string>()
	for (const line of text.split('\n')) {
		const split = line.search(RULE_SEPARATOR)
		if (split < 0) {
			terms.push(...splitList(line))
			continue
		}
		const term = line.slice(0, split).trim()
		if (!term) continue
		terms.push(term)
		// The first rule to claim a heard form keeps it, as on the server.
		const variants = splitList(line.slice(split + 1)).filter((variant) => {
			const key = variantKey(variant)
			if (!key || keys.has(key)) return false
			keys.add(key)
			return true
		})
		if (variants.length) rules.push({ term, variants })
	}
	return { terms: [...new Set(terms)], rules }
}

/**
 * Add an AI-written list after the text: its new terms as one line, then its new rule lines. The
 * text may hold rule lines, which re-joining everything with commas would break. Terms already
 * listed, and heard forms already claimed by a rule (a misheard form must not become a prompt
 * term, nor a second rule), are left out.
 */
export function appendTerms(text: string, list: string) {
	const existing = parseVocabulary(text)
	const known = new Set(existing.terms)
	const claimed = new Set(existing.rules.flatMap((rule) => rule.variants.map(variantKey)))
	const incoming = parseVocabulary(list)
	const rules = incoming.rules
		.map((rule) => ({ ...rule, variants: rule.variants.filter((variant) => !claimed.has(variantKey(variant))) }))
		.filter((rule) => rule.variants.length)
	// The reply's own rules mark their heard forms as misheard too.
	for (const rule of rules) for (const variant of rule.variants) claimed.add(variantKey(variant))
	const terms = incoming.terms.filter((term) => !known.has(term) && !claimed.has(variantKey(term)))
	const lines = [...(terms.length ? [terms.join(', ')] : []), ...rules.map((rule) => `${rule.term} = ${rule.variants.join(', ')}`)]
	if (!lines.length) return text
	const head = text.trimEnd()
	return head ? `${head}\n${lines.join('\n')}` : lines.join('\n')
}

const KANA = /[぀-ヿㇰ-ㇿｦ-ﾟ]/
const KANJI = /[㐀-鿿豈-﫿]/
const ASCII_WORD = /^[A-Za-z0-9]+$/
const ASCII_PUNCTUATION = /^[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]$/
// An acronym run, a (capitalized) lower-case run, or digits: "scRNA" is "sc" + "RNA".
const WORD_PIECE = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g

/**
 * Rough Whisper (large-v3) token count. Its byte-level BPE gives a kanji 1–2 tokens and a kana
 * about one, and cuts Latin terms at case changes, acronyms finer than words; a space merges
 * into the Latin word after it. Fitted on Japanese and English bio/ML term lists against the
 * real tokenizer: within about ±10% for a whole list, looser for a single term.
 */
function tokenCost(text: string) {
	let tokens = 0
	const parts = [...text.matchAll(/[A-Za-z0-9]+|[\s\S]/gu)].map((match) => match[0])
	for (const [index, part] of parts.entries()) {
		if (ASCII_WORD.test(part)) {
			for (const [piece] of part.matchAll(WORD_PIECE)) tokens += Math.ceil(piece.length / (/^[A-Z]+$/.test(piece) ? 2 : 5))
		} else if (KANA.test(part)) tokens += 0.9
		else if (KANJI.test(part)) tokens += 1.4
		else if (/^\s$/.test(part)) tokens += ASCII_WORD.test(parts[index + 1] ?? '') ? 0 : 1
		else if (ASCII_PUNCTUATION.test(part)) tokens += 1
		else tokens += 2
	}
	return tokens
}

export function estimateWhisperTokens(text: string) {
	return Math.round(tokenCost(text))
}

/**
 * The terms joined as the server joins them, with how many of them, counted from the head, fit
 * in the prompt budget: the server keeps that many and drops the rest.
 */
export function promptBudget(terms: string[]) {
	let total = 0
	let fits = 0
	for (const [index, term] of terms.entries()) {
		total += tokenCost(index ? `, ${term}` : term)
		if (total <= VOCABULARY_PROMPT_TOKENS) fits = index + 1
	}
	return { tokens: Math.round(total), fits }
}
