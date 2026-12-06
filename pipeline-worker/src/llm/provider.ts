import { createOpenAI } from '@ai-sdk/openai';
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import type { LanguageModel } from 'ai';
import { config } from '../config';

export type ProviderName = 'openai' | 'bedrock';

// Every agent's LLM call goes through one of these. Selected by LLM_PROVIDER.
export interface LLMProvider {
  readonly name: ProviderName;
  readonly modelId: string;
  readonly model: LanguageModel;
}

export function createLLMProvider(cfg: typeof config = config): LLMProvider {
  switch (cfg.llmProvider) {
    case 'openai':
      return {
        name: 'openai',
        modelId: cfg.openaiModel,
        model: createOpenAI({ apiKey: cfg.openaiApiKey })(cfg.openaiModel),
      };
    case 'bedrock':
      return {
        name: 'bedrock',
        modelId: cfg.bedrockModel,
        model: createAmazonBedrock({
          region: cfg.awsRegion,
          // The provider's own default reads only AWS_ACCESS_KEY_ID/SECRET from
          // env; the node chain also covers ECS task roles, SSO and ~/.aws.
          credentialProvider: defaultProvider(),
        })(cfg.bedrockModel),
      };
    default:
      throw new Error(`LLM_PROVIDER must be "openai" or "bedrock", got "${cfg.llmProvider}"`);
  }
}
