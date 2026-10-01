import { describe, expect, it } from 'vitest'
import { appendTerms, estimateWhisperTokens, parseVocabulary, promptBudget, VOCABULARY_PROMPT_TOKENS } from './vocabulary'

describe('parseVocabulary', () => {
	it('reads plain lines as comma-separated terms', () => {
		expect(parseVocabulary('RKHS、グラム行列，表現定理\n  再生核 , ,\n')).toEqual({
			terms: ['RKHS', 'グラム行列', '表現定理', '再生核'],
			rules: [],
		})
	})

	it('reads a line with = as a rule whose term is also a prompt term', () => {
		const vocabulary = parseVocabulary(
			'Visium\nscRNA-seq = シングルセルRNAシーケンス, シングルセルRNAシークエンス\ngene program ＝ ジーンプログラム、ジェインプログラム、人員プログラム',
		)
		expect(vocabulary.terms).toEqual(['Visium', 'scRNA-seq', 'gene program'])
		expect(vocabulary.rules).toEqual([
			{ term: 'scRNA-seq', variants: ['シングルセルRNAシーケンス', 'シングルセルRNAシークエンス'] },
			{ term: 'gene program', variants: ['ジーンプログラム', 'ジェインプログラム', '人員プログラム'] },
		])
	})

	it('splits a rule at the first sign only and trims full-width spaces', () => {
		expect(parseVocabulary('　a=b ＝ c　').rules).toEqual([{ term: 'a', variants: ['b ＝ c'] }])
	})

	it('drops repeats and empty terms, and keeps a rule term without variants as a term', () => {
		expect(parseVocabulary('UMAP, UMAP\n = ユーマップ\nUMAP =\nPCA')).toEqual({ terms: ['UMAP', 'PCA'], rules: [] })
	})
	it('gives a heard form to the first rule only, matching as the server does', () => {
		const { rules } = parseVocabulary('A = Gene, single-cell\nB = ｇｅｎｅ, SINGLE CELL\nC = -, gene program')
		expect(rules).toEqual([
			{ term: 'A', variants: ['Gene', 'single-cell'] },
			{ term: 'C', variants: ['gene program'] },
		])
	})
})

describe('appendTerms', () => {
	it('keeps a heard form out of the terms when the same reply writes a rule for it', () => {
		expect(appendTerms('', 'ジーンプログラム, gene program\ngene program = ジーンプログラム')).toBe('gene program\ngene program = ジーンプログラム')
	})

	it('adds new rule lines after the new terms, skipping heard forms a rule already claims', () => {
		const text = 'UMAP\ngene program = ジーンプログラム'
		const list = 'gene program, scVI, UMAP\ngene program = ジーン・プログラム, 人員プログラム\nscVI = エスシーブイアイ'
		expect(appendTerms(text, list)).toBe(`${text}\nscVI\ngene program = 人員プログラム\nscVI = エスシーブイアイ`)
	})

	it('adds the new terms as a line of their own, after the rules', () => {
		expect(appendTerms('scRNA-seq = シングルセルRNAシーケンス\n', 'Visium, scRNA-seq, UMAP')).toBe('scRNA-seq = シングルセルRNAシーケンス\nVisium, UMAP')
	})

	it('skips terms already listed or written as a variant', () => {
		expect(appendTerms('gene program = ジーンプログラム', 'ジーンプログラム, gene program')).toBe('gene program = ジーンプログラム')
	})

	it('fills an empty list', () => {
		expect(appendTerms('  ', 'Visium, Visium, UMAP')).toBe('Visium, UMAP')
	})
})

// Measured with the openai/whisper-large-v3-turbo tokenizer.
const MEASURED: [string, number][] = [
	[
		'遺伝子発現, 過学習, 空間トランスクリプトミクス, 細胞型, クラスタリング, 次元削減, 主成分分析, 注意機構, 拡散モデル, 自己教師あり学習, バッチ効果, 転写因子, 単一細胞, 正則化, ベイズ推論, 変分オートエンコーダ, シングルセルRNAシーケンス, ジーンプログラム, 細胞間コミュニケーション, エピゲノム, クロマチン, 免疫細胞, 腫瘍微小環境, マルチモーダル, 損失関数, 勾配降下法, 確率的勾配降下法, 交差検証',
		241,
	],
	[
		'scRNA-seq, Visium, UMAP, AlphaFold, Transformer, spatial transcriptomics, gene program, scVI, Seurat, Scanpy, CellChat, GNN, contrastive learning, foundation model, Leiden, RNA velocity, CRISPR, ATAC-seq, Xenium, CosMx, t-SNE, PCA, LLM, fine-tuning, attention, embedding, diffusion model, variational autoencoder, batch effect, cell type annotation, Geneformer, scGPT, MERFISH, Stereo-seq, ligand-receptor, pseudotime, trajectory inference, Harmony, BBKNN, Louvain',
		154,
	],
	[
		'シングルセル, scRNA-seq, 空間トランスクリプトーム, Visium HD, Xenium, 細胞型アノテーション, バッチ補正, Harmony, scVI, 遺伝子制御ネットワーク, GRN, 転写因子, エンハンサー, ChIP-seq',
		99,
	],
	['再生核ヒルベルト空間, RKHS, グラム行列, 表現定理, カーネル法, 正定値カーネル, コーシー列, 完備, 内積空間, サポートベクターマシン, SVM, ガウス過程', 82],
	['gradient descent, backpropagation, ResNet, ViT, BERT, GPT-4, LoRA, RLHF, tokenizer, perplexity, overfitting, dropout, Adam, cross-entropy', 52],
]

describe('estimateWhisperTokens', () => {
	it.each(MEASURED)('is within 15%% of the real count for a whole list (%#)', (list, actual) => {
		expect(Math.abs(estimateWhisperTokens(list) - actual) / actual).toBeLessThan(0.15)
	})

	it('is close for single terms', () => {
		expect(estimateWhisperTokens('scRNA-seq')).toBe(5)
		expect(Math.abs(estimateWhisperTokens('ジーンプログラム') - 8)).toBeLessThanOrEqual(1)
		expect(Math.abs(estimateWhisperTokens('シングルセルRNAシーケンス') - 11)).toBeLessThanOrEqual(1)
	})
})

describe('promptBudget', () => {
	it('counts the terms joined with commas and keeps them all when they fit', () => {
		expect(promptBudget(['scRNA-seq', 'Visium'])).toEqual({ tokens: estimateWhisperTokens('scRNA-seq, Visium'), fits: 2 })
	})

	it('says how many terms from the head fit once the list runs over', () => {
		const terms = Array.from({ length: 40 }, () => '空間トランスクリプトミクス')
		const { tokens, fits } = promptBudget(terms)
		expect(tokens).toBeGreaterThan(VOCABULARY_PROMPT_TOKENS)
		expect(fits).toBeGreaterThan(0)
		expect(fits).toBeLessThan(terms.length)
		expect(promptBudget(terms.slice(0, fits)).tokens).toBeLessThanOrEqual(VOCABULARY_PROMPT_TOKENS)
		expect(promptBudget(terms.slice(0, fits + 1)).tokens).toBeGreaterThan(VOCABULARY_PROMPT_TOKENS)
	})
})
