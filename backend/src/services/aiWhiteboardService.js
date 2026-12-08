/**
 * AI Whiteboard Service
 * Powers AI Text-to-Diagram generation and Diagram/Text-to-Code synthesis.
 * Supports Google Gemini API (gemini-2.5-flash / gemini-2.0-flash) with a smart
 * domain-aware synthesizer fallback when offline or without an API key.
 */

const DEFAULT_GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash'];

function getGeminiConfig() {
  const apiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  const customModel = (process.env.GEMINI_MODEL || '').trim();
  const models = customModel
    ? [customModel, ...DEFAULT_GEMINI_MODELS.filter(m => m !== customModel)]
    : DEFAULT_GEMINI_MODELS;
  return { apiKey, models };
}

// Node colors and dimensions per diagram type
const PALETTE = {
  client:   { stroke: '#58a6ff', fill: '#161b22', icon: '💻', w: 170, h: 72 },
  gateway:  { stroke: '#2f81f7', fill: '#161b22', icon: '🌐', w: 170, h: 72 },
  service:  { stroke: '#3fb950', fill: '#161b22', icon: '⚙️', w: 175, h: 74 },
  database: { stroke: '#d29922', fill: '#161b22', icon: '🛢️', w: 165, h: 76 },
  cache:    { stroke: '#f0883e', fill: '#161b22', icon: '⚡', w: 155, h: 72 },
  queue:    { stroke: '#a371f7', fill: '#161b22', icon: '📨', w: 165, h: 72 },
  worker:   { stroke: '#79c0ff', fill: '#161b22', icon: '🔄', w: 170, h: 72 },
  external: { stroke: '#7d8590', fill: '#161b22', icon: '🔌', w: 165, h: 72 },
  decision: { stroke: '#f0883e', fill: '#161b22', icon: '❓', w: 160, h: 72 },
};

/**
 * Validate role permissions for AI whiteboard tools:
 * - educational: accessible ONLY by teacher
 * - professional & competitive: accessible by all members
 */
export function checkAiAccess(workspaceType, userRole, sessionRole) {
  if (workspaceType === 'educational') {
    const isTeacher = userRole === 'teacher' || sessionRole === 'teacher' || userRole === 'owner';
    if (!isTeacher) {
      const err = new Error('AI diagram and code tools are accessible only by the teacher in educational workspaces.');
      err.status = 403;
      throw err;
    }
  }
}

/**
 * AI Text-to-Diagram Generator
 */
export async function generateDiagramFromText({ prompt, diagramType = 'architecture', workspaceType, userRole, sessionRole }) {
  checkAiAccess(workspaceType, userRole, sessionRole);

  if (!prompt || !prompt.trim()) {
    throw new Error('Prompt is required for diagram generation');
  }

  const { apiKey } = getGeminiConfig();
  if (apiKey) {
    try {
      const geminiResult = await callGeminiForDiagram(prompt.trim(), diagramType, apiKey);
      if (geminiResult && geminiResult.length > 0) {
        return geminiResult;
      }
    } catch (err) {
      console.warn('[AI Whiteboard] Gemini API error, falling back to local synthesizer:', err.message);
    }
  }

  return synthesizeDiagramLocally(prompt.trim(), diagramType);
}

/**
 * AI Diagram/Text-to-Code Generator
 */
export async function generateCodeFromDiagram({ elements = [], prompt = '', language = 'typescript', codeType = 'full', workspaceType, userRole, sessionRole }) {
  checkAiAccess(workspaceType, userRole, sessionRole);

  const cleanLang = (language || 'typescript').toLowerCase();
  const diagramSummary = summarizeElements(elements);

  if (!prompt.trim() && elements.length === 0) {
    throw new Error('Please provide either diagram elements or a prompt to generate code');
  }

  const { apiKey } = getGeminiConfig();
  if (apiKey) {
    try {
      const geminiResult = await callGeminiForCode(elements, prompt.trim(), cleanLang, codeType, apiKey);
      if (geminiResult && geminiResult.code) {
        return geminiResult;
      }
    } catch (err) {
      console.warn('[AI Whiteboard] Gemini Code generation error, falling back to local synthesizer:', err.message);
    }
  }

  return synthesizeCodeLocally(elements, prompt.trim(), cleanLang, codeType, diagramSummary);
}

// ─── Gemini Integration ────────────────────────────────────────────────────────

async function callGeminiJson(promptText, apiKey) {
  const { models } = getGeminiConfig();
  let lastError = null;

  for (const model of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);

    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: promptText }] }],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: 'application/json',
          },
        }),
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        throw new Error(`Gemini (${model}) HTTP ${response.status}: ${errBody.slice(0, 140)}`);
      }

      const data = await response.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) {
        throw new Error(`Gemini (${model}) returned empty content`);
      }

      const stripped = rawText
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      return JSON.parse(stripped);
    } catch (err) {
      lastError = err;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new Error('All configured Gemini models failed');
}

async function callGeminiForDiagram(prompt, diagramType, apiKey) {
  const styleGuide = {
    architecture: 'Produce a system architecture diagram showing clients, gateways/servers, services, caches, queues, and databases (4-8 nodes).',
    flowchart: 'Produce a clear step-by-step workflow/flowchart with actors, request/processing steps, decisions if needed, and response/output steps (4-8 nodes) ordered left-to-right.',
    database: 'Produce an ER / relational database schema diagram where each node represents a core table/entity (with key fields summarized concisely if short) and connectors represent foreign-key relationships (1:N, N:M).',
    event_driven: 'Produce an event-driven streaming pipeline diagram showing producers, brokers/topics/queues, consumers/workers, and downstream stores/sinks (4-8 nodes).',
  }[diagramType] || 'Produce a complete software architecture or flow diagram with 4-8 clear nodes.';

  const systemPrompt = `You are an expert system architect and software diagram generator.
${styleGuide}
Ignore filler imperative words from the user such as "generate", "create diagram", etc., and focus on designing an accurate, complete diagram for what they described.
Return ONLY valid JSON matching this schema:
{
  "elements": [
    {
      "id": "node-1",
      "type": "rectangle",
      "x": 120,
      "y": 140,
      "width": 170,
      "height": 74,
      "text": "💻 Client App",
      "strokeColor": "#58a6ff",
      "fillColor": "#161b22",
      "strokeWidth": 2,
      "diagramType": "client"
    },
    {
      "id": "conn-1",
      "type": "connector",
      "sourceId": "node-1",
      "targetId": "node-2",
      "text": "HTTP/REST",
      "strokeColor": "#388bfd"
    }
  ]
}
Available diagramTypes: client, gateway, service, database, cache, queue, worker, external, decision.
Keep x coordinates spaced by ~240px horizontally and y coordinates spaced by ~140px vertically across rows. Connect every logical step/tier with labeled connectors.`;

  const parsed = await callGeminiJson(
    `${systemPrompt}\n\nUser Diagram Request:\nStyle: ${diagramType}\nPrompt: ${prompt}`,
    apiKey
  );
  const rawElements = Array.isArray(parsed) ? parsed : parsed?.elements || [];
  if (rawElements.length === 0) return null;

  const stamp = Date.now();
  return rawElements.map((el, i) => {
    const style = PALETTE[el.diagramType] || PALETTE.service;
    const isConn = el.type === 'connector';
    return {
      ...el,
      id: el.id || `gemini-el-${i}-${stamp}`,
      type: el.type || 'rectangle',
      x: typeof el.x === 'number' ? el.x : (isConn ? 0 : 120 + (i % 3) * 240),
      y: typeof el.y === 'number' ? el.y : (isConn ? 0 : 150 + Math.floor(i / 3) * 140),
      width: el.width || (isConn ? undefined : style.w),
      height: el.height || (isConn ? undefined : style.h),
      fillColor: el.fillColor || (isConn ? undefined : '#161b22'),
      strokeWidth: el.strokeWidth || 2,
      strokeColor: el.strokeColor || (isConn ? '#388bfd' : style.stroke),
      ...(isConn ? { style: el.style || 'curved' } : {}),
    };
  });
}

async function callGeminiForCode(elements, prompt, language, codeType, apiKey) {
  const summary = summarizeElements(elements);
  const sysPrompt = `You are a Principal Software Engineer.
Generate production-ready, clean, well-typed ${language} code based on the provided software diagram or user requirements.
Return JSON with:
{
  "code": "/* the complete generated code string */",
  "language": "${language}",
  "suggestedFilename": "filename_with_extension",
  "summary": "Brief 1-2 sentence explanation of generated code"
}`;

  const parsed = await callGeminiJson(
    `${sysPrompt}\n\nDiagram Architecture Summary:\n${summary}\n\nUser Extra Instructions:\n${prompt}\nTarget Code Type: ${codeType}`,
    apiKey
  );
  return parsed || null;
}

// ─── Intelligent Built-in Synthesizers (Offline / Fallback) ────────────────────

const NOISE_WORDS_RX = /^(please|generate|create|build|design|draw|make|show|give|me|a|an|the|basic|simple|full|complete|diagram|flow\s*diagram|flowchart|workflow|architecture\s*diagram|architecture|system\s*design|system|er\s*diagram|schema|for|of|with|using|and|to)$/i;

function classifyKeyword(word, defaultKind = 'service') {
  if (defaultKind === 'database') return 'database';
  const lower = word.toLowerCase();
  if (lower.match(/cleint|client|frontend|browser|user|sender|recipient|mobile|react|app|web|ui/)) return 'client';
  if (lower.match(/gateway|ingress|proxy|router|nginx|load balancer|server|ws|websocket/)) return 'gateway';
  if (lower.match(/db|database|sql|postgres|mongo|mysql|sqlite|store|dynamo|table|users|orders|messages|products|payments|items/)) return 'database';
  if (lower.match(/cache|redis|memcache|presence|session/)) return 'cache';
  if (lower.match(/queue|kafka|rabbit|sqs|pubsub|event|stream|broker|topic/)) return 'queue';
  if (lower.match(/worker|cron|consumer|job|process|analytics|notification|delivery/)) return 'worker';
  if (lower.match(/external|stripe|thirdparty|payment|smtp|email|twilio|oauth/)) return 'external';
  if (lower.match(/\?|check|verify|valid|auth\?|decision|^if\b/)) return 'decision';
  return defaultKind;
}

function getDomainBlueprint(prompt, diagramType) {
  const p = prompt.toLowerCase();

  // 1. Chat / Messaging / Real-time communication
  if (/\b(chat|messaging|messenger|slack|whatsapp|dm|realtime|real-time|socket\.io|websocket)\b/.test(p)) {
    if (diagramType === 'database') {
      return [
        { label: 'Users Table', kind: 'database', edge: '1:N' },
        { label: 'Conversations / Rooms', kind: 'database', edge: 'N:M' },
        { label: 'Room Members', kind: 'database', edge: '1:N' },
        { label: 'Messages Store', kind: 'database', edge: '1:N' },
        { label: 'Read Receipts', kind: 'database', edge: '' },
      ];
    }
    if (diagramType === 'event_driven') {
      return [
        { label: 'Sender Client', kind: 'client', edge: 'WS emit' },
        { label: 'WebSocket Server', kind: 'gateway', edge: 'publish' },
        { label: 'Chat Events Broker', kind: 'queue', edge: 'consume' },
        { label: 'Message Persister Worker', kind: 'worker', edge: 'INSERT' },
        { label: 'Messages Database', kind: 'database', edge: 'fan-out' },
        { label: 'Recipient Client', kind: 'client', edge: '' },
      ];
    }
    if (diagramType === 'flowchart') {
      return [
        { label: 'Sender Client', kind: 'client', edge: 'connect & send' },
        { label: 'Auth & JWT Check', kind: 'decision', edge: 'verified' },
        { label: 'WebSocket Chat Server', kind: 'gateway', edge: 'route room' },
        { label: 'Message Handler', kind: 'service', edge: 'save & broadcast' },
        { label: 'Messages Database', kind: 'database', edge: 'ACK stored' },
        { label: 'Recipient Client', kind: 'client', edge: '' },
      ];
    }
    return [
      { label: 'Client (Web / Mobile)', kind: 'client', edge: 'HTTP / WS' },
      { label: 'API & WebSocket Server', kind: 'gateway', edge: 'verify token' },
      { label: 'Chat & Auth Service', kind: 'service', edge: 'pub/sub' },
      { label: 'Redis Presence & Pub/Sub', kind: 'cache', edge: 'persist' },
      { label: 'Messages Database', kind: 'database', edge: '' },
    ];
  }

  // 2. Auth / Login / JWT / OAuth
  if (/\b(auth|login|signin|sign-in|signup|jwt|oauth|rbac|password|session)\b/.test(p)) {
    return [
      { label: 'Client App', kind: 'client', edge: 'credentials' },
      { label: 'API Gateway', kind: 'gateway', edge: 'forward' },
      { label: 'Auth Service', kind: 'service', edge: 'verify hash' },
      { label: 'Users Database', kind: 'database', edge: 'cache session' },
      { label: 'Redis Token Store', kind: 'cache', edge: 'issue JWT' },
    ];
  }

  // 3. E-commerce / Cart / Order / Checkout / Payment
  if (/\b(ecommerce|e-commerce|shop|store|cart|checkout|order|payment|billing)\b/.test(p)) {
    if (diagramType === 'database') {
      return [
        { label: 'Users', kind: 'database', edge: '1:N' },
        { label: 'Products', kind: 'database', edge: 'N:M' },
        { label: 'Orders', kind: 'database', edge: '1:N' },
        { label: 'OrderItems', kind: 'database', edge: '1:1' },
        { label: 'Payments', kind: 'database', edge: '' },
      ];
    }
    return [
      { label: 'Storefront Client', kind: 'client', edge: 'REST / GraphQL' },
      { label: 'API Gateway', kind: 'gateway', edge: 'routes' },
      { label: 'Catalog & Order Service', kind: 'service', edge: 'charge' },
      { label: 'Payment Gateway', kind: 'external', edge: 'emit event' },
      { label: 'Order Events Queue', kind: 'queue', edge: 'persist' },
      { label: 'PostgreSQL Database', kind: 'database', edge: '' },
    ];
  }

  // 4. Video / Streaming / Media / Upload
  if (/\b(video|stream|streaming|youtube|netflix|media|upload|transcode)\b/.test(p)) {
    return [
      { label: 'Creator / Viewer Client', kind: 'client', edge: 'upload / play' },
      { label: 'CDN & Edge Gateway', kind: 'gateway', edge: 'route' },
      { label: 'Media API Service', kind: 'service', edge: 'enqueue' },
      { label: 'Transcode Queue', kind: 'queue', edge: 'process' },
      { label: 'Video Worker', kind: 'worker', edge: 'store chunks' },
      { label: 'Object Storage & DB', kind: 'database', edge: '' },
    ];
  }

  // 5. Generic Client-Server / API / Web App prompt
  if (/\b(client|server|backend|frontend|api|rest|http|crud)\b/.test(p)) {
    if (diagramType === 'flowchart') {
      return [
        { label: 'Client Request', kind: 'client', edge: 'HTTP / JSON' },
        { label: 'Router / Middleware', kind: 'gateway', edge: 'validate' },
        { label: 'Server Controller', kind: 'service', edge: 'query' },
        { label: 'Database', kind: 'database', edge: 'response' },
      ];
    }
    return [
      { label: 'Client Application', kind: 'client', edge: 'HTTPS' },
      { label: 'API Gateway / Server', kind: 'gateway', edge: 'dispatches' },
      { label: 'Backend Service', kind: 'service', edge: 'reads/writes' },
      { label: 'Cache', kind: 'cache', edge: 'queries' },
      { label: 'Database', kind: 'database', edge: '' },
    ];
  }

  return null;
}

function cleanTokenPhrase(raw) {
  let s = raw
    .replace(/^[-\*\d\.\s]+/, '')
    .replace(/\bcleint\b/gi, 'Client')
    .trim();

  // Strip intro headings ending with colon or "with/using" when listing components
  s = s.replace(/^[^:]{3,60}:\s+/, '');
  s = s.replace(/^.*\b(?:system|architecture|app|application|platform|service|workflow|design|schema)\s+(?:with|using|including|having|via)\s+/i, '');

  // Strip leading/trailing filler & directive words
  let words = s.split(/\s+/).filter(Boolean);
  while (words.length > 0 && NOISE_WORDS_RX.test(words[0])) words.shift();
  while (words.length > 0 && NOISE_WORDS_RX.test(words[words.length - 1])) words.pop();
  s = words.join(' ').trim();

  if (!s || s.length < 2 || NOISE_WORDS_RX.test(s)) return '';
  return s.replace(/\b(flow\s*diagram|architecture\s*diagram|diagram|generate)\b/gi, '').replace(/\s+/g, ' ').trim();
}

function synthesizeDiagramLocally(prompt, diagramType) {
  const timestamp = Date.now();
  const elements = [];

  // Normalize explicit arrow syntax & descriptive titles before splitting
  const hasExplicitArrows = /(->|-->|=>|\bconnects to\b|\bcalls\b|\bqueries\b|\bpublishes to\b|\bsubscribes to\b|\breads from\b|\bwrites to\b|\bthen\b)/i.test(prompt);
  const commaCount = (prompt.match(/,/g) || []).length;

  let normalized = prompt
    .replace(/^[^:]{3,60}:\s+(?=.+(?:->|-->|=>|,))/, '')
    .replace(/^.*\b(?:system|architecture|app|application|platform|workflow|design|schema)\s+(?:with|using|including|having)\s+(?=.+(?:->|-->|=>|,))/i, '')
    .replace(/(->|-->|=>|\bconnects to\b|\bcalls\b|\bqueries\b|\bpublishes to\b|\bsubscribes to\b|\breads from\b|\bwrites to\b|\bthen\b)/gi, ' -> ');

  const rawTokens = hasExplicitArrows || commaCount >= 2
    ? normalized.split(/->|\n|,|\band\b|;/).map(s => s.trim()).filter(Boolean)
    : [];

  let parsedNodes = [];
  const seenLabels = new Set();
  const defaultKind = diagramType === 'database' ? 'database' : diagramType === 'event_driven' ? 'queue' : 'service';

  for (const raw of rawTokens) {
    const clean = cleanTokenPhrase(raw);
    if (!clean || clean.length < 2 || seenLabels.has(clean.toLowerCase())) continue;
    seenLabels.add(clean.toLowerCase());
    parsedNodes.push({
      label: clean.charAt(0).toUpperCase() + clean.slice(1),
      kind: classifyKeyword(clean, defaultKind),
    });
  }

  // Use rich domain blueprints whenever prompt is free-form prose or produced < 3 meaningful nodes
  if (parsedNodes.length < 3) {
    const blueprint = getDomainBlueprint(prompt, diagramType);
    if (blueprint) {
      parsedNodes = blueprint;
    } else {
      const topicWords = cleanTokenPhrase(prompt) || 'Core System';
      const shortTopic = topicWords.split(/\s+/).slice(0, 3).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
      if (diagramType === 'database') {
        parsedNodes = [
          { label: 'Users', kind: 'database', edge: '1:N' },
          { label: `${shortTopic} Records`, kind: 'database', edge: '1:N' },
          { label: 'Activity Logs', kind: 'database', edge: '1:N' },
          { label: 'Metadata & Config', kind: 'database', edge: '' },
        ];
      } else if (diagramType === 'event_driven') {
        parsedNodes = [
          { label: 'Producer Client', kind: 'client', edge: 'emits' },
          { label: `${shortTopic} Events`, kind: 'queue', edge: 'consumes' },
          { label: 'Stream Worker', kind: 'worker', edge: 'writes' },
          { label: 'Event Store DB', kind: 'database', edge: '' },
        ];
      } else {
        parsedNodes = [
          { label: 'Client App', kind: 'client', edge: 'requests' },
          { label: 'API Gateway', kind: 'gateway', edge: 'routes' },
          { label: `${shortTopic} Service`, kind: 'service', edge: 'caches' },
          { label: 'Redis Cache', kind: 'cache', edge: 'persists' },
          { label: 'Database', kind: 'database', edge: '' },
        ];
      }
    }
  }

  // Arrange in clean grid / workflow layout
  const startX = 110;
  const startY = 150;
  const colGap = 240;
  const rowGap = 140;
  const maxPerRow = diagramType === 'flowchart' ? 4 : 3;

  const nodeElements = [];

  parsedNodes.forEach((node, idx) => {
    const style = PALETTE[node.kind] || PALETTE.service;
    const col = idx % maxPerRow;
    const row = Math.floor(idx / maxPerRow);
    const x = startX + col * colGap;
    const y = startY + row * rowGap;
    const id = `ai-node-${idx}-${timestamp}`;

    const element = {
      id,
      type: 'rectangle',
      x,
      y,
      width: style.w,
      height: style.h,
      text: `${style.icon} ${node.label}`,
      strokeColor: style.stroke,
      fillColor: style.fill,
      strokeWidth: 2,
      diagramType: node.kind,
      status: 'existing',
    };

    nodeElements.push(element);
    elements.push(element);
  });

  for (let i = 0; i < nodeElements.length - 1; i++) {
    const src = nodeElements[i];
    const dst = nodeElements[i + 1];
    const edgeLabel = parsedNodes[i].edge || (i === 0 ? 'requests' : i === 1 ? 'routes' : 'persists');
    elements.push({
      id: `ai-conn-${i}-${timestamp}`,
      type: 'connector',
      x: 0,
      y: 0,
      sourceId: src.id,
      targetId: dst.id,
      strokeColor: '#388bfd',
      strokeWidth: 2,
      text: edgeLabel,
      style: 'curved',
    });
  }

  return elements;
}

function summarizeElements(elements) {
  if (!elements || elements.length === 0) return 'No diagram nodes provided.';
  const nodes = elements.filter(e => e.type !== 'connector' && e.type !== 'stroke');
  const conns = elements.filter(e => e.type === 'connector');
  const nodeMap = new Map(nodes.map(n => [n.id, n.text || n.label || 'Node']));

  const nodeLines = nodes.map(n => `- ${n.text || n.label} (${n.diagramType || n.type})`).join('\n');
  const connLines = conns
    .map(c => `- ${nodeMap.get(c.sourceId) || c.sourceId} -> ${nodeMap.get(c.targetId) || c.targetId}${c.text ? ` [${c.text}]` : ''}`)
    .join('\n');

  return `Nodes:\n${nodeLines}\n\nConnections:\n${connLines}`;
}

function synthesizeCodeLocally(elements, prompt, language, codeType, summary) {
  const nodes = (elements || []).filter(e => e.type !== 'connector' && e.type !== 'stroke');
  const cleanNames = nodes.map(n => (n.text || n.label || 'service').replace(/[^\w\s]/g, '').trim());

  if (language === 'sql') {
    const tables = cleanNames.length > 0 ? cleanNames : ['users', 'products', 'orders', 'payments'];
    const sqlStatements = tables.map(name => {
      const tbl = name.toLowerCase().replace(/\s+/g, '_');
      return `CREATE TABLE IF NOT EXISTS ${tbl} (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  status VARCHAR(50) DEFAULT 'active',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);`;
    }).join('\n\n');

    return {
      language: 'sql',
      suggestedFilename: 'schema.sql',
      summary: 'Generated relational database schema corresponding to diagram entities.',
      code: `-- Generated SQL Database Schema from Whiteboard Diagram
-- Architecture: ${summary.slice(0, 100).replace(/\n/g, ' ')}

${sqlStatements}
`,
    };
  }

  if (language === 'python') {
    const services = cleanNames.length > 0 ? cleanNames : ['AuthService', 'OrderService', 'PaymentService'];
    const routes = services.map(s => {
      const slug = s.toLowerCase().replace(/\s+/g, '_');
      return `@app.get("/api/${slug}/health")
async def ${slug}_health():
    """Health check endpoint for ${s}"""
    return {"status": "ok", "service": "${s}", "timestamp": datetime.utcnow()}

@app.post("/api/${slug}/action")
async def ${slug}_execute(payload: dict):
    """Executes business operation for ${s}"""
    # TODO: Implement domain logic
    return {"success": True, "processed_by": "${s}"}
`;
    }).join('\n\n');

    return {
      language: 'python',
      suggestedFilename: 'main.py',
      summary: 'FastAPI microservices boilerplate generated from whiteboard nodes.',
      code: `"""
FastAPI Microservices Architecture
Generated from Whiteboard Architecture Diagram
"""
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from datetime import datetime
from typing import Optional

app = FastAPI(title="CodeSync Architecture Service", version="1.0.0")

${routes}

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
`,
    };
  }

  // Default: TypeScript / Express
  const serviceList = cleanNames.length > 0 ? cleanNames : ['Auth', 'Payment', 'User', 'Order'];
  const routes = serviceList.map(s => {
    const slug = s.toLowerCase().replace(/\s+/g, '-');
    return `// ─── ${s} Routes ───
router.get('/${slug}/health', (req: Request, res: Response) => {
  res.json({ service: '${s}', status: 'healthy', uptime: process.uptime() });
});

router.post('/${slug}', async (req: Request, res: Response) => {
  try {
    const data = req.body;
    // Process domain event for ${s}
    res.status(201).json({ success: true, service: '${s}', data });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});`;
  }).join('\n\n');

  return {
    language: 'typescript',
    suggestedFilename: 'routes.ts',
    summary: 'TypeScript Express architecture router matching whiteboard services.',
    code: `import { Router, Request, Response } from 'express';

/**
 * Auto-generated Architecture Router from CodeSync Whiteboard
 * Synchronized with diagram elements:
 * ${serviceList.map(s => `* - ${s}`).join('\n ')}
 */
const router = Router();

${routes}

export default router;
`,
  };
}

export default {
  checkAiAccess,
  generateDiagramFromText,
  generateCodeFromDiagram,
};