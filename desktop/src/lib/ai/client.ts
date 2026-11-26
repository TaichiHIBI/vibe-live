import { fetch } from '@tauri-apps/plugin-http'
import { PLACEHOLDERS, type AiConnection } from './config'

/** Output ceiling; the input side of the context is what is left after it and a margin. */
const MAX_OUTPUT_TOKENS = 8_192
const SAFETY_TOKENS = 1_024
const BYTES_PER_TOKEN = 4
/**
 * Claude's output ceilings. The local one above is about fitting a small context; Claude's
 * window is far larger, and a model that thinks first (Sonnet 5.5 does unless told otherwise)
 * spends the same allowance on its thinking, so 8k cut long summaries off mid-sentence. A
 * stream has no request timeout to stay under; a one-shot request keeps to less.
 */
const CLAUDE_STREAM_OUTPUT_TOKENS = 32_000
const CLAUDE_ASK_OUTPUT_TOKENS = 16_000

/**
 * The answer stopped at the output ceiling instead of ending; `text` is what arrived. Thrown so
 * no caller takes it for a whole answer: one that can use a partial answer catches it and keeps
 * `text`, the others report it as the error it is.
 */
export class OutputCutOff extends Error {
	constructor(readonly text: string) {
		super('The answer reached the output limit and was cut off')
		this.name = 'OutputCutOff'
	}
}

/** `text` when the answer ended on its own; a cut-off or a refusal is thrown instead. */
function finished(label: string, text: string, stop: string | null | undefined) {
	// Claude says max_tokens, OpenAI and Ollama say length.
	if (stop === 'max_tokens' || stop === 'length') throw new OutputCutOff(text)
	if (stop === 'refusal') throw new Error(`${label} declined to answer (stop reason: refusal)`)
	return text
}

export interface AiClient {
	/** The whole answer at once. */
	ask(prompt: string): Promise<string>
	/** The answer as it arrives; resolves with the whole text. */
	stream(prompt: string, onToken: (text: string) => void): Promise<string>
	/**
	 * Let go of the model's memory when there is one to let go of: a local server keeps the last
	 * model loaded for minutes, and a one-off task should not leave it sitting on the GPU beside
	 * the speech model. A no-op for hosted APIs.
	 */
	release(): Promise<void>
}

export function outputTokens(contextTokens: number) {
	return Math.max(1, Math.min(MAX_OUTPUT_TOKENS, Math.floor(contextTokens / 4)))
}

/** Bytes of prompt that fit beside the answer in this context. */
export function inputBudgetBytes(contextTokens: number) {
	return Math.max(1, contextTokens - outputTokens(contextTokens) - SAFETY_TOKENS) * BYTES_PER_TOKEN
}

export function utf8Bytes(value: string) {
	let bytes = 0
	for (const character of value) {
		const code = character.codePointAt(0)!
		bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
	}
	return bytes
}

/** Fill `{transcript}`, `{text}`, `{language}`, `{speakers}`; `%s` still works for old prompts. */
export function fillPrompt(template: string, values: { transcript?: string; text?: string; language?: string; speakers?: string }) {
	const body = values.transcript ?? values.text ?? ''
	return template
		.replace(/%s/g, body)
		.split(PLACEHOLDERS.transcript)
		.join(values.transcript ?? body)
		.split(PLACEHOLDERS.text)
		.join(values.text ?? body)
		.split(PLACEHOLDERS.language)
		.join(values.language ?? '')
		.split(PLACEHOLDERS.speakers)
		.join(values.speakers ?? '')
}

/**
 * Split a transcript's lines into pieces that each fit the context beside the prompt,
 * cutting only between lines. One piece when it all fits.
 */
export function chunkLines(lines: string[], template: string, contextTokens: number): string[] {
	const budget = inputBudgetBytes(contextTokens) - utf8Bytes(template)
	const chunks: string[] = []
	let current: string[] = []
	let size = 0
	for (const line of lines) {
		const bytes = utf8Bytes(line) + 1
		if (size + bytes > budget && current.length > 0) {
			chunks.push(current.join('\n'))
			current = []
			size = 0
		}
		current.push(line)
		size += bytes
	}
	if (current.length > 0) chunks.push(current.join('\n'))
	return chunks.length > 0 ? chunks : ['']
}

/** Read an SSE or NDJSON body line by line. */
async function readLines(response: Response, onLine: (line: string) => void) {
	const reader = response.body?.getReader()
	if (!reader) {
		onLine(await response.text())
		return
	}
	const decoder = new TextDecoder()
	let buffer = ''
	for (;;) {
		const { value, done } = await reader.read()
		if (done) break
		buffer += decoder.decode(value, { stream: true })
		let newline = buffer.indexOf('\n')
		while (newline >= 0) {
			onLine(buffer.slice(0, newline).replace(/\r$/, ''))
			buffer = buffer.slice(newline + 1)
			newline = buffer.indexOf('\n')
		}
	}
	if (buffer) onLine(buffer)
}

async function failure(label: string, response: Response) {
	let detail = ''
	try {
		const text = await response.text()
		try {
			const json = JSON.parse(text)
			detail = json?.error?.message ?? json?.error ?? text
		} catch {
			detail = text
		}
	} catch {
		// no body
	}
	return new Error(`${label}: ${response.status} ${response.statusText}${detail ? ` · ${String(detail).slice(0, 300)}` : ''}`)
}

class Ollama implements AiClient {
	constructor(private connection: AiConnection) {}
	private body(prompt: string, stream: boolean) {
		return JSON.stringify({
			model: this.connection.model,
			prompt,
			stream,
			options: { num_ctx: this.connection.contextTokens, num_predict: outputTokens(this.connection.contextTokens) },
		})
	}
	private headers() {
		// Ollama checks Origin; the plugin's unsafe-headers feature lets us set it.
		return { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1' }
	}
	async ask(prompt: string) {
		const response = await fetch(`${this.connection.ollamaBaseUrl.replace(/\/+$/, '')}/api/generate`, {
			method: 'POST',
			headers: this.headers(),
			body: this.body(prompt, false),
		})
		if (!response.ok) throw await failure('Ollama', response)
		const body = await response.json()
		return finished('Ollama', body?.response ?? '', body?.done_reason)
	}
	async release() {
		// An empty prompt with keep_alive 0 is Ollama's documented way to unload a model now.
		const response = await fetch(`${this.connection.ollamaBaseUrl.replace(/\/+$/, '')}/api/generate`, {
			method: 'POST',
			headers: this.headers(),
			body: JSON.stringify({ model: this.connection.model, keep_alive: 0 }),
		})
		if (!response.ok) throw await failure('Ollama', response)
	}
	async stream(prompt: string, onToken: (text: string) => void) {
		const response = await fetch(`${this.connection.ollamaBaseUrl.replace(/\/+$/, '')}/api/generate`, {
			method: 'POST',
			headers: this.headers(),
			body: this.body(prompt, true),
		})
		if (!response.ok) throw await failure('Ollama', response)
		let text = ''
		let stop: string | undefined
		let streamError: Error | undefined
		await readLines(response, (line) => {
			if (!line.trim()) return
			try {
				const event = JSON.parse(line)
				if (event?.error) streamError = new Error(`Ollama: ${event.error}`)
				if (event?.done_reason) stop = event.done_reason
				const piece = event?.response
				if (piece) {
					text += piece
					onToken(piece)
				}
			} catch {
				// a partial line; the next read completes it
			}
		})
		if (streamError) throw streamError
		return finished('Ollama', text, stop)
	}
}

class OpenAICompatible implements AiClient {
	constructor(private connection: AiConnection) {}
	private url() {
		return `${(this.connection.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`
	}
	private headers() {
		const headers: Record<string, string> = { 'Content-Type': 'application/json' }
		if (this.connection.openaiApiKey) headers.Authorization = `Bearer ${this.connection.openaiApiKey}`
		return headers
	}
	private body(prompt: string, stream: boolean) {
		return JSON.stringify({
			model: this.connection.model,
			max_tokens: outputTokens(this.connection.contextTokens),
			stream,
			messages: [{ role: 'user', content: prompt }],
		})
	}
	async ask(prompt: string) {
		const response = await fetch(this.url(), { method: 'POST', headers: this.headers(), body: this.body(prompt, false) })
		if (!response.ok) throw await failure('OpenAI', response)
		const choice = (await response.json()).choices?.[0]
		return finished('OpenAI', choice?.message?.content ?? '', choice?.finish_reason)
	}
	async stream(prompt: string, onToken: (text: string) => void) {
		const response = await fetch(this.url(), { method: 'POST', headers: this.headers(), body: this.body(prompt, true) })
		if (!response.ok) throw await failure('OpenAI', response)
		let text = ''
		let stop: string | undefined
		let streamError: Error | undefined
		await readLines(response, (line) => {
			if (!line.startsWith('data:')) return
			const data = line.slice(5).trim()
			if (data === '[DONE]') return
			try {
				const event = JSON.parse(data)
				if (event?.error) streamError = new Error(`OpenAI: ${event.error.message ?? JSON.stringify(event.error)}`)
				const choice = event.choices?.[0]
				if (choice?.finish_reason) stop = choice.finish_reason
				const piece = choice?.delta?.content
				if (piece) {
					text += piece
					onToken(piece)
				}
			} catch {
				// keep-alive or partial line
			}
		})
		if (streamError) throw streamError
		return finished('OpenAI', text, stop)
	}
	async release() {
		// Nothing to unload behind a hosted API.
	}
}

class Claude implements AiClient {
	constructor(private connection: AiConnection) {}
	private headers() {
		return { Origin: '', Referer: '', 'X-API-Key': this.connection.claudeApiKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }
	}
	private body(prompt: string, stream: boolean) {
		return JSON.stringify({
			model: this.connection.model,
			max_tokens: stream ? CLAUDE_STREAM_OUTPUT_TOKENS : CLAUDE_ASK_OUTPUT_TOKENS,
			stream,
			messages: [{ role: 'user', content: prompt }],
		})
	}
	async ask(prompt: string) {
		const response = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: this.headers(), body: this.body(prompt, false) })
		if (!response.ok) throw await failure('Claude', response)
		const message = await response.json()
		// A model that thinks first puts a thinking block (no `text`) ahead of the answer.
		const blocks: { text?: unknown }[] = Array.isArray(message?.content) ? message.content : []
		const text = blocks.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('')
		return finished('Claude', text, message?.stop_reason)
	}
	async stream(prompt: string, onToken: (text: string) => void) {
		const response = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: this.headers(), body: this.body(prompt, true) })
		if (!response.ok) throw await failure('Claude', response)
		let text = ''
		let stop: string | undefined
		let streamError: Error | undefined
		await readLines(response, (line) => {
			if (!line.startsWith('data:')) return
			try {
				const event = JSON.parse(line.slice(5).trim())
				if (event?.type === 'message_delta' && event.delta?.stop_reason) stop = event.delta.stop_reason
				// An overload or a server error mid-answer arrives as an event; the body then ends.
				if (event?.type === 'error') streamError = new Error(`Claude: ${event.error?.type ?? 'error'} · ${event.error?.message ?? ''}`)
				const piece = event?.type === 'content_block_delta' ? event.delta?.text : undefined
				if (piece) {
					text += piece
					onToken(piece)
				}
			} catch {
				// partial line
			}
		})
		if (streamError) throw streamError
		return finished('Claude', text, stop)
	}
	async release() {
		// Nothing to unload behind a hosted API.
	}
}

export function createClient(connection: AiConnection): AiClient {
	if (connection.platform === 'ollama') return new Ollama(connection)
	if (connection.platform === 'openai') return new OpenAICompatible(connection)
	return new Claude(connection)
}

/** One tiny round trip: how long it took, or the exact error, before anyone waits on a summary. */
export async function testConnection(connection: AiConnection): Promise<{ ok: true; ms: number; reply: string } | { ok: false; error: string }> {
	const started = performance.now()
	try {
		const reply = await createClient(connection).ask('Reply with the single word OK.')
		return { ok: true, ms: Math.round(performance.now() - started), reply: reply.trim().slice(0, 40) }
	} catch (error) {
		return { ok: false, error: String(error instanceof Error ? error.message : error) }
	}
}
