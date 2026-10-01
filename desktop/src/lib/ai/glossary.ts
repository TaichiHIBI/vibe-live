import type { AiClient } from './client'
import { inputBudgetBytes, utf8Bytes } from './client'
import { variantKey } from '~/lib/vocabulary'

/** Caps an AI-written list; only its head reaches Whisper anyway (the server keeps about 150 tokens of terms). */
export const GLOSSARY_MAX_CHARS = 400

const GLOSSARY_TEMPLATE = `You prepare a word list for a speech-recognition model (Whisper). It has two parts.
Topic of the recording: {topic}
Language of the recording: {language}

Below is a rough automatic transcript of the same recording (it may be empty). It contains misheard words: homophones spelled with the wrong characters, and English terms written out by their sound (in katakana, for Japanese).

1. TERMS: the technical terms, proper nouns and jargon spoken in this recording, each written CORRECTLY. Take them from the transcript; only when it is empty, list the terms likely to be spoken on this topic. Do not add related terms that nobody said. The model reads only about the first 20, so:
- first, the terms a general speech model gets wrong: terms this field writes in the Latin alphabet even in this language (abbreviations, product and model names, English technical terms), and rare names;
- leave out everyday words and common terms it already spells right;
- write Latin-alphabet terms with the spelling and capitalization the field uses (lower case for ordinary English terms), and fix misheard homophones and misspellings from context.
At most 20 terms, no repeats.

2. FIXES: go through the transcript and find each term of part 1 that appears there written wrongly: an English term written out by its sound, an acronym read out in full, a misspelling. For each, a line "TERM = heard form, heard form" with the wrong forms copied exactly as they appear. Only terms this field writes in the Latin alphabet, not loanwords normally written in the local script (data, model or simulation in Japanese katakana stay as they are). Skip a wrong form you cannot tell the term of; do not guess. With an empty transcript, give the forms a speech model would likely write instead, in the local script (katakana for Japanese), not spacing or case variants. A heard form must be specific: never a short or everyday word, nor one that is part of other words. At most 10 fixes; none when there is nothing to fix.

Output only the list, in this shape:
TERM, TERM, TERM
TERM = heard form, heard form
The terms on the first line, then one fix per line. No numbering, no headings, no explanations, nothing else.

Transcript:
{transcript}`

export interface GlossaryInput {
	topic: string
	/** The existing transcript, one line per segment; may be empty. */
	transcript: string
	/** Human-readable language name or code of the recording. */
	language: string
	contextTokens: number
}

export function buildGlossaryPrompt({ topic, transcript, language, contextTokens }: GlossaryInput) {
	const frame = GLOSSARY_TEMPLATE.replace('{topic}', topic.trim() || '(unknown)').replace('{language}', language)
	// The head of the transcript is what fits; a glossary does not need all of it.
	const budget = Math.max(0, inputBudgetBytes(contextTokens) - utf8Bytes(frame))
	let body = ''
	for (const line of transcript.split('\n')) {
		if (utf8Bytes(body) + utf8Bytes(line) + 1 > budget) break
		body += (body ? '\n' : '') + line
	}
	return frame.replace('{transcript}', body || '(none)')
}

/** At most this many fix lines are kept from an AI answer. */
const GLOSSARY_MAX_FIXES = 10
/**
 * A heard form the AI wrote must be at least this long (as the server matches it): Japanese has
 * no word boundaries, so a short one (セル for cell) would rewrite every word containing it.
 */
const MIN_AI_HEARD_FORM = 3

function cleanItem(item: string) {
	return item
		.replace(/^[\s\-*•\d.)]+/, '')
		.replace(/[\s.。]+$/, '')
		.trim()
}

/**
 * Whatever the model wrote, as a word list: one comma-separated line of terms, then its
 * `TERM = heard form, …` fix lines, each kept whole.
 */
export function normalizeGlossary(answer: string) {
	const termLines: string[] = []
	const fixes: string[] = []
	for (const line of answer.replace(/^```[^\n]*\n?|```$/g, '').split('\n')) {
		const split = line.search(/[=＝]/)
		if (split < 0) {
			termLines.push(line)
			continue
		}
		const term = cleanItem(line.slice(0, split))
		const heard = line
			.slice(split + 1)
			.split(/[,、，]/)
			.map(cleanItem)
			.filter((form) => variantKey(form).length >= MIN_AI_HEARD_FORM)
		if (term && heard.length && fixes.length < GLOSSARY_MAX_FIXES) fixes.push(`${term} = ${[...new Set(heard)].join(', ')}`)
	}
	const terms = [
		...new Set(
			termLines
				.join('\n')
				.split(/[,、\n]+/)
				.map(cleanItem)
				.filter(Boolean),
		),
	]
	let line = ''
	for (const term of terms) {
		const next = line ? `${line}, ${term}` : term
		if (next.length > GLOSSARY_MAX_CHARS) break
		line = next
	}
	return [line, ...fixes].filter(Boolean).join('\n')
}

export async function generateGlossary(client: AiClient, input: GlossaryInput) {
	try {
		return normalizeGlossary(await client.ask(buildGlossaryPrompt(input)))
	} finally {
		// One-off job: the AI model must not stay on the GPU beside the speech model afterwards.
		await client.release().catch((error) => console.warn('releasing the AI model failed', error))
	}
}
