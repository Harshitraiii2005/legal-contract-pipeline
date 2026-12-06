import { BaseAgent } from '../agents/base-agent';
import { createLLMProvider, type LLMProvider } from '../llm/provider';
import type { Budget } from '../llm/cost';
import { MovesSchema, ourCounselPrompt, counterpartyCounselPrompt, mediatorPrompt, type CounterpartyStyle } from '../prompts/negotiation';
import type { AgentView, Move, Negotiators } from './engine';

// One batched structured-output call per round. agentName is what shows up
// in llm_call logs: OurCounsel, CounterpartyCounsel, Mediator.
class NegotiationAgent extends BaseAgent {
  protected maxTokens = 8000;

  constructor(
    readonly agentName: string,
    private prompt: (view: AgentView) => string,
    private temperature: number,
    budget: Budget,
    llm: LLMProvider
  ) {
    super(llm);
    this.onLlmCall = budget.record;
  }

  async execute(view: AgentView): Promise<Move[]> {
    const { moves } = await this.callLlmObject(this.prompt(view), MovesSchema, { temperature: this.temperature });
    return moves;
  }
}

export function createNegotiators(opts: {
  representedParty: string;
  style: CounterpartyStyle;
  budget: Budget;
  llm?: LLMProvider;
}): Negotiators {
  const llm = opts.llm ?? createLLMProvider();
  const ours = new NegotiationAgent('OurCounsel', (v) => ourCounselPrompt(v, opts.representedParty), 0, opts.budget, llm);
  // A little temperature makes the counterparty less predictable (OpenAI only;
  // Claude on Bedrock ignores sampling params).
  const counterparty = new NegotiationAgent('CounterpartyCounsel', (v) => counterpartyCounselPrompt(v, opts.representedParty, opts.style), 0.4, opts.budget, llm);
  const mediator = new NegotiationAgent('Mediator', (v) => mediatorPrompt(v, opts.representedParty), 0, opts.budget, llm);
  return {
    ours: (v) => ours.execute(v),
    counterparty: (v) => counterparty.execute(v),
    mediator: (v) => mediator.execute(v),
  };
}
