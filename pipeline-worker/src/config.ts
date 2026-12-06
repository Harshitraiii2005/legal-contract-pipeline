import dotenv from 'dotenv';
import path from 'path';

// Load .env from project root
dotenv.config({ path: path.join(__dirname, '../../.env') });
dotenv.config();

export const config = {
  env: process.env.ENV || 'development',
  debug: process.env.DEBUG === 'true',
  databaseUrl: process.env.DATABASE_URL || 'postgresql://legal:legal@localhost:5432/legaldb',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379/0',
  // "openai" or "bedrock" (Claude via Amazon Bedrock). See src/llm/provider.ts.
  llmProvider: process.env.LLM_PROVIDER || 'openai',
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  openaiModel: process.env.OPENAI_MODEL || 'gpt-4o',
  // A Bedrock inference profile id. "global." routes cross-region at list price.
  bedrockModel: process.env.BEDROCK_MODEL || 'global.anthropic.claude-opus-5-5',
  awsRegion: process.env.AWS_REGION || 'us-east-1',
  pineconeApiKey: process.env.PINECONE_API_KEY || '',
  pineconeEnv: process.env.PINECONE_ENV || 'us-east-1-aws',
  pineconeIndex: process.env.PINECONE_INDEX || 'contract-clauses',
  // S3 in AWS; MinIO locally (set S3_ENDPOINT). S3_ACCESS_KEY_ID is separate
  // from AWS_ACCESS_KEY_ID so local MinIO keys don't shadow real AWS
  // credentials that Bedrock needs. Unset, the default AWS chain is used.
  s3Bucket: process.env.S3_BUCKET || 'concord-contracts',
  s3Region: process.env.S3_REGION || process.env.AWS_REGION || 'us-east-1',
  s3Endpoint: process.env.S3_ENDPOINT || '',
  s3AccessKeyId: process.env.S3_ACCESS_KEY_ID || '',
  s3SecretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
  // Hard caps per negotiation run; the run stops (keeping what it has) once hit.
  negotiationMaxCostUsd: parseFloat(process.env.NEGOTIATION_MAX_COST_USD || '1'),
  negotiationMaxTokens: parseInt(process.env.NEGOTIATION_MAX_TOKENS || '300000', 10),
  smtpHost: process.env.SMTP_HOST || 'smtp.gmail.com',
  smtpPort: parseInt(process.env.SMTP_PORT || '587', 10),
  smtpUser: process.env.SMTP_USER || '',
  smtpPassword: process.env.SMTP_PASSWORD || '',
  emailFrom: process.env.EMAIL_FROM || 'dev.harshitrai@gmail.com',
};
