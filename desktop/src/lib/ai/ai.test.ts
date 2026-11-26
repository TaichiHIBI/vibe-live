import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AI, migrateLegacy, modernizePrompt, presetPrompt } from './config'
import { chunkLines, createClient, fillPrompt, inputBudgetBytes, OutputCutOff, testConnection } from './client'

const fetchMock = vi.fn()
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: (...args: unknown[]) => fetchMock(...args) }))

afterEach(() => fetchMock.mockReset())

describe('migrateLegacy', () => {
	it('returns the defaults with nothing to migrate', () => {
		expect(migrateLegacy(null)).toEqual(DEFAULT_AI)
		expect(migrateLegacy(undefined)).toEqual(DEFAULT_AI)
	})

	it('moves the old prompt to the summary task and gives dictation its own', () => {
		const migrated = migrateLegacy(
			{ platform: 'ollama', enabled: true, model: 'llama3', prompt: 'Summarize: %s', ollamaBaseUrl: 'http://box:11434', contextTokens: 8192 } as never,
			true,
		)
		expect(migrated.connection).toMatchObject({ platform: 'ollama', model: 'llama3', ollamaBaseUrl: 'http://box:11434', contextTokens: 8192 })
		expect(migrated.tasks.summary).toEqual({ enabled: true, autoOnFinish: true, preset: 'custom', prompt: 'Summarize: {transcript}' })
		expect(migrated.tasks.dictation).toEqual({ enabled: true, preset: 'punctuation', prompt: presetPrompt('punctuation') })
	})

	it('keeps the summary off when it was off', () => {
		const migrated = migrateLegacy({ platform: 'claude', enabled: false, prompt: '' } as never, true)
		expect(migrated.tasks.summary.enabled).toBe(false)
		expect(migrated.tasks.summary.autoOnFinish).toBe(false)
		expect(migrated.tasks.summary.preset).toBe('summary')
	})

	it('modernizes only the placeholder', () => {
		expect(modernizePrompt('a %s b', 'dictation')).toBe('a {text} b')
	})
})

describe('fillPrompt', () => {
	it('fills every placeholder, and %s for old prompts', () => {
		expect(fillPrompt('{language}: {transcript} / {speakers}', { transcript: 'hi', language: 'Hebrew', speakers: 'A, B' })).toBe('Hebrew: hi / A, B')
		expect(fillPrompt('old %s', { text: 'hi' })).toBe('old hi')
		expect(fillPrompt('{text}', { transcript: 'hi' })).toBe('hi')
	})
})

describe('chunkLines', () => {
	it('keeps one chunk when it fits, splits between lines when it does not', () => {
		const lines = ['one', 'two', 'three']
		expect(chunkLines(lines, '{transcript}', 4096)).toEqual(['one\ntwo\nthree'])
		const long = Array.from({ length: 200 }, (_, index) => `line ${index} ${'x'.repeat(100)}`)
		const chunks = chunkLines(long, '{transcript}', 4096)
		expect(chunks.length).toBeGreaterThan(1)
		expect(chunks.join('\n')).toBe(long.join('\n'))
		const budget = inputBudgetBytes(4096)
		for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(budget)
	})
})

function streamResponse(lines: string[]) {
	const encoder = new TextEncoder()
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const line of lines) controller.enqueue(encoder.encode(line + '\n'))
			controller.close()
		},
	})
	return { ok: true, status: 200, statusText: 'OK', body, text: async () => lines.join('\n'), json: async () => ({}) }
}

describe('createClient', () => {
	it('streams Ollama NDJSON', async () => {
		fetchMock.mockResolvedValue(streamResponse(['{"response":"Hel"}', '{"response":"lo"}', '{"done":true}']))
		const tokens: string[] = []
		const text = await createClient({ ...DEFAULT_AI.connection, platform: 'ollama' }).stream('p', (token) => tokens.push(token))
		expect(text).toBe('Hello')
		expect(tokens).toEqual(['Hel', 'lo'])
		expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:11434/api/generate')
		expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ stream: true, model: DEFAULT_AI.connection.model })
	})

	it('streams OpenAI SSE and stops at [DONE]', async () => {
		fetchMock.mockResolvedValue(
			streamResponse(['data: {"choices":[{"delta":{"content":"a"}}]}', '', 'data: {"choices":[{"delta":{"content":"b"}}]}', 'data: [DONE]']),
		)
		const text = await createClient({ ...DEFAULT_AI.connection, platform: 'openai', openaiApiKey: 'k' }).stream('p', () => {})
		expect(text).toBe('ab')
		expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer k')
	})

	it('streams Claude content deltas only', async () => {
		fetchMock.mockResolvedValue(
			streamResponse([
				'event: message_start',
				'data: {"type":"message_start"}',
				'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}',
			]),
		)
		const text = await createClient({ ...DEFAULT_AI.connection, platform: 'claude' }).stream('p', () => {})
		expect(text).toBe('hi')
	})

	it('gives Claude room for a long answer, more when streaming', async () => {
		fetchMock.mockResolvedValue(streamResponse(['data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}']))
		const client = createClient({ ...DEFAULT_AI.connection, platform: 'claude', contextTokens: 65_536 })
		await client.stream('p', () => {})
		expect(JSON.parse(fetchMock.mock.calls[0][1].body).max_tokens).toBe(32_000)
		fetchMock.mockResolvedValue({ ok: true, json: async () => ({ content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn' }) })
		await client.ask('p')
		expect(JSON.parse(fetchMock.mock.calls[1][1].body).max_tokens).toBe(16_000)
	})

	it('keeps what arrived when Claude hits max_tokens, as a cut-off', async () => {
		fetchMock.mockResolvedValue(
			streamResponse([
				'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":""}}',
				'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"half a sum"}}',
				'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}',
				'data: {"type":"message_stop"}',
			]),
		)
		const error = await createClient({ ...DEFAULT_AI.connection, platform: 'claude' })
			.stream('p', () => {})
			.catch((caught) => caught)
		expect(error).toBeInstanceOf(OutputCutOff)
		expect(error.text).toBe('half a sum')
	})

	it('reports an error event in the middle of a Claude stream', async () => {
		fetchMock.mockResolvedValue(
			streamResponse([
				'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"so far"}}',
				'event: error',
				'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
			]),
		)
		await expect(createClient({ ...DEFAULT_AI.connection, platform: 'claude' }).stream('p', () => {})).rejects.toThrow(
			'Claude: overloaded_error · Overloaded',
		)
	})

	it('reads the answer after a thinking block in a one-shot Claude reply', async () => {
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => ({
				content: [
					{ type: 'thinking', thinking: '' },
					{ type: 'text', text: 'the answer' },
				],
				stop_reason: 'end_turn',
			}),
		})
		expect(await createClient({ ...DEFAULT_AI.connection, platform: 'claude' }).ask('p')).toBe('the answer')
	})

	it('treats a refusal as an error, not an answer', async () => {
		fetchMock.mockResolvedValue({ ok: true, json: async () => ({ content: [], stop_reason: 'refusal' }) })
		await expect(createClient({ ...DEFAULT_AI.connection, platform: 'claude' }).ask('p')).rejects.toThrow('refusal')
	})

	it('flags OpenAI and Ollama answers that stopped at their length limit', async () => {
		fetchMock.mockResolvedValue(
			streamResponse(['data: {"choices":[{"delta":{"content":"a"}}]}', 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}', 'data: [DONE]']),
		)
		await expect(createClient({ ...DEFAULT_AI.connection, platform: 'openai' }).stream('p', () => {})).rejects.toBeInstanceOf(OutputCutOff)
		fetchMock.mockResolvedValue(streamResponse(['{"response":"a"}', '{"done":true,"done_reason":"length"}']))
		await expect(createClient({ ...DEFAULT_AI.connection, platform: 'ollama' }).stream('p', () => {})).rejects.toBeInstanceOf(OutputCutOff)
		fetchMock.mockResolvedValue(streamResponse(['{"response":"a"}', '{"done":true,"done_reason":"stop"}']))
		expect(await createClient({ ...DEFAULT_AI.connection, platform: 'ollama' }).stream('p', () => {})).toBe('a')
	})

	it('turns an error body into a readable message', async () => {
		fetchMock.mockResolvedValue({ ok: false, status: 401, statusText: 'Unauthorized', text: async () => '{"error":{"message":"bad key"}}' })
		const result = await testConnection({ ...DEFAULT_AI.connection, platform: 'openai' })
		expect(result).toMatchObject({ ok: false, error: 'OpenAI: 401 Unauthorized · bad key' })
	})

	it('reports a working connection with its latency', async () => {
		fetchMock.mockResolvedValue({ ok: true, json: async () => ({ content: [{ text: 'OK' }] }) })
		const result = await testConnection(DEFAULT_AI.connection)
		expect(result).toMatchObject({ ok: true, reply: 'OK' })
	})
})
