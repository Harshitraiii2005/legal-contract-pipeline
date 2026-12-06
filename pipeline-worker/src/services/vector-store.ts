import { Pinecone, type Index } from '@pinecone-database/pinecone';
import { errorMessage } from '../utils/errors';
import { config } from '../config';
import crypto from 'crypto';

// The slice of @xenova/transformers used here (types/transformers.d.ts declares the module untyped).
type Encoder = (text: string, opts: { pooling: 'mean'; normalize: boolean }) => Promise<{ data: Float32Array }>;

export interface RagHit {
  id: string;
  score: number;
  text: string;
  type: string;
  risk_score?: number;
}

let pipeline: Encoder | null = null;
let encoderUnavailable = false;

async function getEncoder() {
  if (pipeline) return pipeline;
  if (encoderUnavailable) return null; // don't retry a failed model download on every call
  try {
    // Dynamically import @xenova/transformers to keep it optional
    const { pipeline: loadPipeline } = await import('@xenova/transformers');
    pipeline = (await loadPipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2')) as Encoder;
    return pipeline;
  } catch (err) {
    console.warn('[vector_store] Failed to load @xenova/transformers, RAG embeddings will be mocked.');
    encoderUnavailable = true;
    return null;
  }
}

export class VectorStoreService {
  private pc: Pinecone | null = null;
  private index: Index | null = null;

  constructor() {
    if (config.pineconeApiKey) {
      this.pc = new Pinecone({ apiKey: config.pineconeApiKey, environment: config.pineconeEnv });
    }
  }

  private async getIndex() {
    if (this.index) return this.index;
    if (!this.pc) return null;

    try {
      const indexName = config.pineconeIndex;
      // SDK v1 returns an array, v2+ returns { indexes }: accept both.
      const listed: unknown = await this.pc.listIndexes();
      const raw: unknown[] = Array.isArray(listed) ? listed : (listed as { indexes?: unknown[] }).indexes || [];
      const existing = raw.map((i) => (typeof i === 'string' ? i : (i as { name: string }).name));

      if (!existing.includes(indexName)) {
        await this.pc.createIndex({
          name: indexName,
          dimension: 384,
          metric: 'cosine',
        });
        console.log(`[vector_store] Pinecone index ${indexName} created`);
      }
      this.index = this.pc.index(indexName);
      return this.index;
    } catch (err) {
      console.warn(`[vector_store] Failed to initialize Pinecone index: ${errorMessage(err)}`);
      return null;
    }
  }

  async query(text: string, topK: number = 3, filter?: object): Promise<RagHit[]> {
    try {
      const index = await this.getIndex();
      if (!index) return [];

      const vec = await this.embed(text);
      if (!vec) return [];

      const response = await index.query({ vector: vec, topK, includeMetadata: true, ...(filter ? { filter } : {}) });
      return (response.matches || []).map((match) => ({
        id: match.id,
        score: Math.round((match.score ?? 0) * 10000) / 10000,
        text: String(match.metadata?.text || ''),
        type: String(match.metadata?.type || ''),
        risk_score: match.metadata?.risk_score as number | undefined,
      }));
    } catch (err) {
      console.warn(`[vector_store] Query failed: ${errorMessage(err)}`);
      return [];
    }
  }

  async upsertClause(
    text: string,
    clauseType: string,
    riskScore: number,
    contractId: string,
    clauseId: number
  ): Promise<string> {
    const docId = crypto.createHash('sha256').update(`${contractId}:${clauseId}`).digest('hex').substring(0, 32);
    try {
      const index = await this.getIndex();
      if (!index) return docId;

      const vec = await this.embed(text);
      if (!vec) return docId;

      await index.upsert([
        {
          id: docId,
          values: vec,
          metadata: {
            text: text.substring(0, 1000), // Pinecone metadata limit
            type: clauseType,
            risk_score: riskScore,
            contract_id: contractId,
          },
        },
      ]);
    } catch (err) {
      console.warn(`[vector_store] Upsert failed: ${errorMessage(err)}`);
    }
    return docId;
  }

  private async embed(text: string): Promise<number[] | null> {
    const encoder = await getEncoder();
    if (!encoder) {
      // Return a dummy 384-dim array if encoder is unavailable
      return Array(384).fill(0).map(() => Math.random() - 0.5);
    }
    try {
      const output = await encoder(text, { pooling: 'mean', normalize: true });
      return Array.from(output.data);
    } catch (err) {
      console.warn(`[vector_store] Embedding generation failed: ${errorMessage(err)}`);
      return null;
    }
  }
}
export const vectorStoreService = new VectorStoreService();

// A real MiniLM embedding (384-dim, normalized) or null. Unlike the private
// embed() above, never returns a random vector: pgvector callers must fall
// back to exact matching instead of ranking by noise.
export async function embedText(text: string): Promise<number[] | null> {
  const encoder = await getEncoder();
  if (!encoder) return null;
  try {
    const output = await encoder(text, { pooling: 'mean', normalize: true });
    return Array.from(output.data as Float32Array);
  } catch (err) {
    console.warn(`[vector_store] Embedding generation failed: ${errorMessage(err)}`);
    return null;
  }
}
