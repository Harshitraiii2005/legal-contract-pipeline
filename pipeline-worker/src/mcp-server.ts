import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { errorMessage } from './utils/errors';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { ConcordSDK } from './sdk';
import express from 'express';
import crypto from 'crypto';

// Initialize the Concord SDK
const sdk = new ConcordSDK();

// Create MCP Server
const server = new Server(
  {
    name: 'concord',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Define tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'analyze_contract',
        description: 'Analyzes a legal contract text end-to-end through the multi-agent AI pipeline (extracts clauses, scores risks, checks compliance frameworks, and generates mitigated redlines).',
        inputSchema: {
          type: 'object',
          properties: {
            contractText: {
              type: 'string',
              description: 'The raw text content of the contract to analyze.',
            },
            contractName: {
              type: 'string',
              description: 'Name of the contract document.',
            },
            representedParty: {
              type: 'string',
              description: 'The party whose perspective is represented ("Client" or "Provider"). If omitted, it is auto-detected.',
              enum: ['Client', 'Provider'],
            },
          },
          required: ['contractText', 'contractName'],
        },
      },
    ],
  };
});

// Handle tool execution requests
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  if (name !== 'analyze_contract') {
    throw new Error(`Tool not found: ${name}`);
  }

  const { contractText, contractName, representedParty } = args as {
    contractText: string;
    contractName: string;
    representedParty?: string;
  };

  if (!contractText || !contractText.trim()) {
    return {
      content: [
        {
          type: 'text',
          text: 'Error: Contract text must not be empty.',
        },
      ],
      isError: true,
    };
  }

  try {
    const contractId = `mcp-${Date.now()}`;
    const result = await sdk.analyzeContract(
      contractId,
      contractName,
      contractText,
      representedParty
    );

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result.report || result, null, 2),
        },
      ],
    };
  } catch (err) {
    return {
      content: [
        {
          type: 'text',
          text: `Error executing contract analysis: ${errorMessage(err)}`,
        },
      ],
      isError: true,
    };
  }
});

// Start transport based on parameters
async function startServer() {
  const isSSE = process.argv.includes('--sse') || process.env.MCP_TRANSPORT === 'sse';

  if (isSSE) {
    const port = parseInt(process.env.MCP_PORT || '8081', 10);
    const host = process.env.MCP_HOST || '127.0.0.1';
    const token = process.env.MCP_AUTH_TOKEN;
    // Every tool call runs paid LLM analysis: never serve it to the network unauthenticated.
    if (!token && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
      throw new Error(`MCP_AUTH_TOKEN must be set to listen on ${host}`);
    }

    const app = express();
    if (token) {
      const expected = Buffer.from(`Bearer ${token}`);
      const requireAuth: express.RequestHandler = (req, res, next) => {
        const got = Buffer.from(req.get('authorization') ?? '');
        if (got.length === expected.length && crypto.timingSafeEqual(got, expected)) return next();
        res.status(401).send('Unauthorized');
      };
      app.use(requireAuth);
    }
    app.use(express.json());

    const activeTransports: Record<string, SSEServerTransport> = {};

    app.get('/sse', async (req, res) => {
      console.log('[MCP Server] New SSE connection request');
      const transport = new SSEServerTransport('/message', res);
      activeTransports[transport.sessionId] = transport;

      await server.connect(transport);

      transport.onclose = () => {
        console.log(`[MCP Server] Connection closed for session: ${transport.sessionId}`);
        delete activeTransports[transport.sessionId];
      };
    });

    app.post('/message', async (req, res) => {
      const sessionId = req.query.sessionId as string;
      console.log(`[MCP Server] Incoming POST message for session: ${sessionId}`);
      const transport = activeTransports[sessionId];
      if (!transport) {
        res.status(404).send('Session not found');
        return;
      }
      await transport.handlePostMessage(req, res, req.body);
    });

    app.listen(port, host, () => {
      console.log(`[MCP Server] Concord MCP Server running on SSE: http://${host}:${port}`);
      console.log(`[MCP Server] GET /sse to connect, POST /message?sessionId=<id> to send messages`);
    });
  } else {
    // Default to stdio
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('[MCP Server] Concord MCP Server running on stdio');
  }
}

startServer().catch((err) => {
  console.error('[MCP Server] Critical error running MCP Server:', err);
  process.exit(1);
});
