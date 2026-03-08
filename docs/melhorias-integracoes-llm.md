# Análise ProxyHub — Melhorias de Integração LLM para Programação

> **Data:** 2026-03-05  
> **Projeto:** ProxyHub (hubtoproxyia)  
> **Foco:** Melhorar integrações LLM com ênfase em programação

---

## Arquitetura Atual

O ProxyHub é um proxy local OpenAI-compatible que roteia requisições para 4 providers:

```
IDE (Cursor, etc.) → ProxyHub (:4141) → Provider correto
                                        ├── Z.ai (glm-*)
                                        ├── Alibaba DashScope (qwen*)
                                        ├── OpenRouter (openai/*)
                                        └── Ollama (fallback)
```

**Pontos fortes:**
- Roteamento por prefixo simples e eficaz (`config.js` → `parseModelRoutes`)
- Fila sequencial (PQueue concurrency:1) por provider — evita rate limit
- Cascateamento AUTO com fallback automático (`router.js` → `resolveProvider`)
- Streaming SSE passthrough direto
- Logs JSONL por dia (`logger.js` → `RequestLogger`)

**Pontos fracos identificados:**
- Nenhum controle de tokens (tamanho do prompt)
- Providers duplicados (~50 linhas idênticas × 4 arquivos)
- Sem métricas de qualidade/custo
- Sem otimizações específicas para código
- Sem retry/backoff nos providers
- Health check superficial (só conta fila, não testa conectividade)

---

## Proposta 1 — Token Counter (Cálculo de Tamanho do Prompt)

### Problema
O ProxyHub não sabe quantos tokens está enviando. Isso causa:
- Estouro de contexto (erros 400/413 nos providers)
- Desperdício de dinheiro enviando prompts grandes para modelos caros
- Incapacidade de rotear inteligentemente por tamanho
- Logs sem informação de usage real

### Solução

Criar `src/token-counter.js`:

```javascript
/**
 * Token Counter — Estimativa de tokens para roteamento inteligente
 * 
 * Estratégias de contagem:
 * 1. Rápida: chars / 4 (inglês) ou chars / 2.5 (multi-idioma)
 * 2. Precisa: usar tiktoken-lite para encoding cl100k_base
 */

/**
 * Conta tokens estimados de um array de messages.
 * @param {Array<{role: string, content: string}>} messages
 * @returns {{ tokens: number, chars: number, bytes: number }}
 */
export function countTokens(messages) {
    let totalChars = 0;
    let totalBytes = 0;

    for (const msg of messages) {
        const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
        totalChars += content.length;
        totalBytes += Buffer.byteLength(content, 'utf8');
        // Overhead por mensagem (role, separadores)
        totalChars += (msg.role?.length || 0) + 4;
    }

    // Heurística: código (ASCII-heavy) ≈ chars/4, multi-idioma ≈ chars/2.5
    const asciiRatio = countAsciiRatio(messages);
    const divisor = asciiRatio > 0.8 ? 4 : 2.5;
    const tokens = Math.ceil(totalChars / divisor);

    return { tokens, chars: totalChars, bytes: totalBytes };
}

/**
 * Calcula a proporção de caracteres ASCII nas mensagens.
 */
function countAsciiRatio(messages) {
    let ascii = 0, total = 0;
    for (const msg of messages) {
        const content = typeof msg.content === 'string' ? msg.content : '';
        for (const ch of content) {
            total++;
            if (ch.charCodeAt(0) < 128) ascii++;
        }
    }
    return total > 0 ? ascii / total : 0.5;
}

/**
 * Determina a tier de contexto necessária.
 * @param {number} tokens
 * @returns {'small' | 'medium' | 'large'}
 */
export function getContextTier(tokens) {
    if (tokens < 4000) return 'small';
    if (tokens < 32000) return 'medium';
    return 'large';
}
```

### Integração no `server.js`

```javascript
import { countTokens, getContextTier } from './token-counter.js';

// Dentro do handler POST /v1/chat/completions:
const tokenInfo = countTokens(body.messages || []);
const contextTier = getContextTier(tokenInfo.tokens);

logger.info({
    reqId: req._requestId,
    model,
    stream: isStream,
    messagesCount: body?.messages?.length || 0,
    estimatedTokens: tokenInfo.tokens,    // NOVO
    contextTier,                           // NOVO
}, '→ Incoming request');

// Nos headers de resposta:
res.setHeader('X-ProxyHub-InputTokens', String(tokenInfo.tokens));
res.setHeader('X-ProxyHub-ContextTier', contextTier);
```

### No `requestLogger`:

```javascript
requestLogger.log({
    reqId: req._requestId,
    model: currentModel,
    provider: currentProviderName,
    status: 200,
    latencyMs,
    inputTokens: tokenInfo.tokens,     // NOVO
    inputChars: tokenInfo.chars,       // NOVO
    contextTier,                       // NOVO
    usage: data.usage || null,
});
```

**Esforço:** ~2 horas  
**Impacto:** Alto — habilita roteamento por contexto e analytics de custo

---

## Proposta 2 — Modelos Virtuais por Tipo de Tarefa

### Problema
O usuário precisa saber qual modelo específico usar para cada tipo de tarefa de código. Essa decisão deveria ser do ProxyHub.

### Solução

Criar modelos virtuais que o Cursor pode selecionar, e o ProxyHub traduz para o modelo/provider real:

```env
# .env — Modelos Virtuais
VIRTUAL_MODELS=code-gen:zai:glm-5,code-review:alibaba:qwen3.5-plus,code-fix:zai:glm-5,code-explain:alibaba:qwen3.5,code-test:zai:glm-5,code-refactor:alibaba:qwen3.5-plus
```

### Implementação em `config.js`

```javascript
/**
 * Parse VIRTUAL_MODELS env var into a Map of virtualName → { provider, model }.
 * Format: "code-gen:zai:glm-5,code-review:alibaba:qwen3.5-plus"
 */
function parseVirtualModels(val) {
    const models = new Map();
    if (!val || typeof val !== 'string') return models;
    for (const entry of val.split(',')) {
        const parts = entry.trim().split(':');
        if (parts.length >= 3) {
            const name = parts[0].trim();
            const provider = parts[1].trim();
            const model = parts.slice(2).join(':').trim(); // suporta ":" no nome do modelo
            models.set(name.toLowerCase(), { provider, model });
        }
    }
    return models;
}

// Em CONFIG:
virtualModels: parseVirtualModels(process.env.VIRTUAL_MODELS || ''),
```

### Implementação em `router.js`

```javascript
export function resolveProvider(model) {
    if (!model) {
        return { provider: providers[CONFIG.defaultProvider], providerName: CONFIG.defaultProvider };
    }

    const lowerModel = model.toLowerCase();

    // NOVO: Check virtual models first
    const virtual = CONFIG.virtualModels.get(lowerModel);
    if (virtual) {
        const provider = providers[virtual.provider];
        if (provider) {
            logger.info({ virtualModel: model, actualModel: virtual.model, provider: virtual.provider }, 'Virtual model resolved');
            return { provider, providerName: virtual.provider, resolvedModel: virtual.model };
        }
    }

    // Check for AUTO model
    if (lowerModel === 'auto') { /* ... existing code ... */ }

    // ... rest of existing routing ...
}
```

### Uso no Cursor

| O que configura no Cursor | O que ProxyHub envia | Provider |
|---------------------------|---------------------|----------|
| `code-gen` | `glm-5` | Z.ai |
| `code-review` | `qwen3.5-plus` | Alibaba |
| `code-fix` | `glm-5` | Z.ai |
| `code-explain` | `qwen3.5` | Alibaba |
| `code-test` | `glm-5` | Z.ai |
| `code-refactor` | `qwen3.5-plus` | Alibaba |

**Esforço:** ~2 horas  
**Impacto:** Alto — UX excelente, cada tarefa com o LLM ideal

---

## Proposta 3 — Roteamento por Tamanho de Prompt (AUTO-SMART)

### Problema
O modelo `AUTO` atual tenta providers em ordem fixa sem considerar o tamanho do prompt. Um prompt de 2K tokens não precisa de um modelo 128K.

### Solução

Criar modelo virtual `AUTO-SMART` que considera o tamanho:

```javascript
// Em router.js:
if (lowerModel === 'auto-smart') {
    const tokenInfo = countTokens(body.messages || []);
    const tier = getContextTier(tokenInfo.tokens);
    
    const chains = {
        small: [
            // Prompts pequenos: modelos rápidos e baratos
            { provider: providers.alibaba, providerName: 'alibaba', model: 'qwen3.5' },
            { provider: providers.ollama, providerName: 'ollama', model: 'qwen3.5' },
        ],
        medium: [
            // Prompts médios: modelos fortes
            { provider: providers.zai, providerName: 'zai', model: 'glm-5' },
            { provider: providers.alibaba, providerName: 'alibaba', model: 'qwen3.5-plus' },
        ],
        large: [
            // Prompts grandes: modelos com janela de contexto grande
            { provider: providers.alibaba, providerName: 'alibaba', model: 'qwen3.5-plus' }, // 128K
            { provider: providers.zai, providerName: 'zai', model: 'glm-5' },
        ],
    };
    
    return { isAuto: true, chain: chains[tier] };
}
```

**Esforço:** ~4 horas (depende da Proposta 1)  
**Impacto:** Alto — otimiza custo e reduz falhas por estouro de contexto

---

## Proposta 4 — System Prompt Injection para Programação

### Problema
O Cursor envia prompts genéricos. O ProxyHub poderia enriquecer com instruções específicas para código.

### Solução

Criar `src/prompt-enhancer.js`:

```javascript
/**
 * Detecta se a requisição é sobre programação
 * Análise heurística das mensagens
 */
export function isProgrammingRequest(messages) {
    const codeIndicators = [
        /```[\w]*\n/,                    // code blocks
        /\b(function|class|import|export|const|let|var|def|return)\b/,
        /\b(refactor|debug|fix|implement|code|api|endpoint|component)\b/i,
        /\.(js|ts|py|java|go|rs|cpp|html|css|sql)\b/,
    ];
    const lastUserMsg = messages.filter(m => m.role === 'user').pop()?.content || '';
    return codeIndicators.some(re => re.test(lastUserMsg));
}

/**
 * Detecta a linguagem predominante nas mensagens
 */
export function detectLanguage(messages) {
    const content = messages.map(m => m.content).join('\n');
    const patterns = {
        javascript: /\b(const |let |var |function |=>|require\(|import .+ from)\b/,
        typescript: /\b(interface |type |: string|: number|<T>)\b/,
        python: /\b(def |import |from .+ import|self\.|__init__)\b/,
        java: /\b(public class|private |System\.out|@Override)\b/,
        sql: /\b(SELECT |INSERT |UPDATE |CREATE TABLE|JOIN )\b/i,
    };
    for (const [lang, pattern] of Object.entries(patterns)) {
        if (pattern.test(content)) return lang;
    }
    return 'unknown';
}

/**
 * Injeta system prompt otimizado para código
 */
export function enhanceForProgramming(messages, options = {}) {
    const { language, taskType } = options;
    
    const codeSystemPrompt = {
        role: 'system',
        content: [
            'You are an expert software engineer.',
            language !== 'unknown' ? `Primary language: ${language}.` : '',
            'Rules:',
            '- Write clean, production-ready code',
            '- Include error handling',
            '- Use modern language features and best practices',
            '- Add concise inline comments for complex logic only',
            '- Follow consistent naming conventions',
            '- Prefer composition over inheritance',
            '- Keep functions small and focused',
        ].filter(Boolean).join('\n'),
    };
    
    // Insere como primeiro system message (ou antes do primeiro user message)
    const existingSystemIdx = messages.findIndex(m => m.role === 'system');
    if (existingSystemIdx >= 0) {
        // Append ao system existente
        messages[existingSystemIdx].content += '\n\n' + codeSystemPrompt.content;
        return messages;
    }
    return [codeSystemPrompt, ...messages];
}
```

### Integração no `server.js`

```javascript
import { isProgrammingRequest, detectLanguage, enhanceForProgramming } from './prompt-enhancer.js';

// No handler, antes de enviar ao provider:
let processedBody = { ...body };
if (isProgrammingRequest(body.messages)) {
    const lang = detectLanguage(body.messages);
    processedBody.messages = enhanceForProgramming([...body.messages], { language: lang });
    logger.debug({ language: lang }, 'Programming prompt enhanced');
}
```

> **Nota:** Essa feature deve ser **opcional** e configurável via env `ENHANCE_CODE_PROMPTS=true`.

**Esforço:** ~3 horas  
**Impacto:** Médio — melhora qualidade de respostas de código

---

## Proposta 5 — Context Compressor

### Problema
IDEs como Cursor enviam todo o histórico de conversa. Em sessões longas, isso:
- Estourar o contexto do modelo
- Aumentar custo (paga por token)
- Incluir informações irrelevantes/desatualizadas

### Solução

Criar `src/context-compressor.js`:

```javascript
/**
 * Comprime o histórico de mensagens para otimizar contexto.
 * 
 * Estratégias:
 * 1. Deduplicação: remover system prompts duplicados
 * 2. Truncamento: manter apenas últimas N mensagens + system
 * 3. Sumarização: resumir mensagens antigas (requer um LLM call extra)
 */

const MAX_CONTEXT_MESSAGES = 20; // Manter no máximo 20 mensagens

/**
 * Comprime mensagens para caber no contexto.
 * @param {Array} messages - Array de mensagens OpenAI-format
 * @param {Object} options
 * @param {number} options.maxMessages - Máximo de mensagens a manter
 * @param {number} options.maxTokens - Máximo de tokens estimados
 * @returns {Array} Mensagens comprimidas
 */
export function compressContext(messages, options = {}) {
    const maxMessages = options.maxMessages || MAX_CONTEXT_MESSAGES;
    let result = [...messages];

    // 1. Remover system messages duplicados (manter o último)
    result = deduplicateSystemMessages(result);

    // 2. Se exceeder maxMessages, truncar mantendo:
    //    - Todos os system messages
    //    - Últimas N mensagens user/assistant
    if (result.length > maxMessages) {
        const systemMsgs = result.filter(m => m.role === 'system');
        const nonSystem = result.filter(m => m.role !== 'system');
        const kept = nonSystem.slice(-1 * (maxMessages - systemMsgs.length));
        result = [...systemMsgs, ...kept];
    }

    // 3. Remover code blocks duplicados em mensagens antigas
    result = deduplicateCodeBlocks(result);

    return result;
}

function deduplicateSystemMessages(messages) {
    const systemIndices = [];
    messages.forEach((m, i) => { if (m.role === 'system') systemIndices.push(i); });
    
    if (systemIndices.length <= 1) return messages;
    
    // Manter apenas o último system message, merge conteúdo
    const mergedContent = systemIndices.map(i => messages[i].content).join('\n\n');
    const result = messages.filter((m, i) => !systemIndices.includes(i) || i === systemIndices[systemIndices.length - 1]);
    const lastSystemIdx = result.findIndex(m => m.role === 'system');
    if (lastSystemIdx >= 0) result[lastSystemIdx].content = mergedContent;
    
    return result;
}

function deduplicateCodeBlocks(messages) {
    // Em mensagens antigas (não as últimas 4), remover blocos de código grandes repetidos
    if (messages.length <= 4) return messages;
    
    const seenBlocks = new Set();
    const cutoff = messages.length - 4;
    
    return messages.map((msg, i) => {
        if (i >= cutoff || msg.role === 'system') return msg;
        
        let content = msg.content;
        const codeBlockRegex = /```[\w]*\n([\s\S]*?)```/g;
        content = content.replace(codeBlockRegex, (match, code) => {
            const hash = simpleHash(code.trim());
            if (seenBlocks.has(hash)) {
                return '```\n[código já apresentado anteriormente]\n```';
            }
            seenBlocks.add(hash);
            return match;
        });
        
        return { ...msg, content };
    });
}

function simpleHash(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash |= 0;
    }
    return hash;
}
```

### Ativação

```env
# .env
COMPRESS_CONTEXT=true
COMPRESS_MAX_MESSAGES=20
```

**Esforço:** ~4 horas  
**Impacto:** Médio — reduz custos e erros de contexto em sessões longas

---

## Proposta 6 — Split de Pensamentos (Chain-of-Thought Pipeline)

### Conceito

Dividir uma tarefa complexa de código em sub-etapas, cada uma processada pelo melhor LLM para aquele tipo de raciocínio.

```
Requisição: "Refatore este módulo"
  │
  ├─► 1. ANÁLISE (GLM-5) ─── Entende o código atual, identifica problemas
  │
  ├─► 2. PLANEJAMENTO (qwen3.5-plus) ─── Propõe estratégia de refatoração
  │
  ├─► 3. GERAÇÃO (GLM-5) ─── Escreve o código refatorado
  │
  └─► 4. REVISÃO (qwen3.5-plus) ─── Valida, busca bugs, sugere ajustes
       │
       └─► Resposta Final → IDE
```

### Mapeamento de roles para modelos

| Etapa | Papel | Melhor modelo | Motivo |
|-------|-------|---------------|--------|
| 1. Análise | Entender contexto e extrair requisitos | `glm-5` (Z.ai) | Forte em compreensão profunda de código |
| 2. Planejamento | Definir estratégia e passos | `qwen3.5-plus` (Alibaba) | Bom em raciocínio lógico estruturado |
| 3. Geração | Escrever código novo | `glm-5` ou `qwen3-coder-next` | Melhor em completar/gerar código |
| 4. Revisão | Code review final | Modelo diferente do que gerou | Perspectiva independente, reduz viés |

### Implementação — `src/pipeline.js`

```javascript
/**
 * Chain-of-Thought Pipeline
 * Divide tarefas complexas em sub-etapas com LLMs especializados.
 */

const PIPELINE_CONFIGS = {
    'split-refactor': {
        description: 'Refatoração com análise, planejamento, geração e revisão',
        steps: [
            {
                name: 'analyze',
                provider: 'zai',
                model: 'glm-5',
                systemPrompt: 'You are a code analyst. Analyze the following code and identify: 1) Current structure 2) Problems/smells 3) Dependencies. Output a structured analysis ONLY, do not write new code.',
            },
            {
                name: 'plan',
                provider: 'alibaba',
                model: 'qwen3.5-plus',
                systemPrompt: 'You are a software architect. Based on the analysis provided, create a step-by-step refactoring plan. Be specific about what to change, move, rename, or restructure. Output the plan ONLY.',
                includesPrevious: true,
            },
            {
                name: 'generate',
                provider: 'zai',
                model: 'glm-5',
                systemPrompt: 'You are an expert programmer. Based on the original code and the refactoring plan, write the complete refactored code. Follow the plan precisely.',
                includesPrevious: true,
            },
            {
                name: 'review',
                provider: 'alibaba',
                model: 'qwen3.5-plus',
                systemPrompt: 'You are a code reviewer. Review the refactored code for: bugs, edge cases, performance issues, and adherence to the plan. If issues are found, provide the corrected code. Output ONLY the final, production-ready code.',
                includesPrevious: true,
            },
        ],
    },
    'split-debug': {
        description: 'Debug com diagnóstico e correção em etapas',
        steps: [
            {
                name: 'diagnose',
                provider: 'zai',
                model: 'glm-5',
                systemPrompt: 'You are a debugging expert. Analyze the code and error. Identify: 1) Root cause 2) Contributing factors 3) Affected components. Do NOT write fixes yet.',
            },
            {
                name: 'fix',
                provider: 'alibaba',
                model: 'qwen3.5-plus',
                systemPrompt: 'Based on the diagnosis, write the minimal fix. Explain each change briefly.',
                includesPrevious: true,
            },
        ],
    },
};

/**
 * Executa uma pipeline de chain-of-thought.
 * @param {string} pipelineName - Nome da pipeline (ex: 'split-refactor')
 * @param {Array} originalMessages - Messages do request original
 * @param {Object} providers - Provider registry
 * @returns {Object} Resposta final no formato OpenAI
 */
export async function executePipeline(pipelineName, originalMessages, providers) {
    const config = PIPELINE_CONFIGS[pipelineName];
    if (!config) throw new Error(`Unknown pipeline: ${pipelineName}`);

    let previousOutput = '';
    let finalResponse = null;

    for (const step of config.steps) {
        const messages = buildStepMessages(step, originalMessages, previousOutput);
        
        const provider = providers[step.provider];
        const response = await provider.enqueue({
            model: step.model,
            messages,
            stream: false, // Pipeline steps are always non-streaming
            temperature: 0.3, // Lower temp for consistency
        });

        previousOutput = response.data.choices?.[0]?.message?.content || '';
        finalResponse = response.data;
    }

    return finalResponse;
}

function buildStepMessages(step, originalMessages, previousOutput) {
    const messages = [
        { role: 'system', content: step.systemPrompt },
    ];

    // Incluir mensagens originais do usuário
    const userMessages = originalMessages.filter(m => m.role === 'user');
    messages.push(...userMessages);

    // Se deve incluir output da etapa anterior
    if (step.includesPrevious && previousOutput) {
        messages.push({
            role: 'assistant',
            content: `[Previous step output]\n${previousOutput}`,
        });
        messages.push({
            role: 'user',
            content: `Based on the above analysis, proceed with the "${step.name}" step.`,
        });
    }

    return messages;
}
```

### Uso no Cursor

```
model: "split-refactor"   →  Pipeline completa de refatoração (4 etapas)
model: "split-debug"      →  Pipeline de debug (2 etapas)
```

> **Nota:** O split de pensamentos NÃO suporta streaming (retorna resposta completa ao final). Latência será 4x do normal para pipelines de 4 etapas.

**Esforço:** ~1 dia  
**Impacto:** Alto — qualidade significativamente maior para tarefas complexas

---

## Proposta 7 — Ensemble / Voting de LLMs

### Conceito

Enviar o mesmo prompt para 2+ LLMs simultaneamente e selecionar a melhor resposta.

### Opção A — Voting (Seleção por Consenso)

```
IDE → ProxyHub → [LLM-A, LLM-B, LLM-C] (paralelo) → Melhor resposta → IDE
```

**Como funciona:**
1. Envia para N providers em paralelo (Promise.allSettled)
2. Compara respostas por:
   - Tamanho (respostas muito curtas = suspeito)
   - Presença de code blocks (para tarefas de código)
   - Similaridade entre respostas (consenso)
3. Seleciona a resposta mais consistente com a maioria

### Opção B — Synthesis (Síntese Inteligente)

```
IDE → ProxyHub → [LLM-A, LLM-B] → LLM-C sintetiza → IDE
```

**Como funciona:**
1. Coleta respostas de 2 LLMs em paralelo
2. Envia ambas respostas para um 3º LLM (mais barato) com prompt:
   > "Aqui estão duas soluções para o mesmo problema. Analise ambas e crie a melhor solução combinando os pontos fortes de cada uma."
3. Retorna a síntese

### Implementação — `src/ensemble.js`

```javascript
/**
 * Ensemble — Multi-LLM response selection/synthesis
 */

const ENSEMBLE_CONFIGS = {
    'ensemble-vote': {
        mode: 'vote',
        candidates: [
            { provider: 'zai', model: 'glm-5' },
            { provider: 'alibaba', model: 'qwen3.5-plus' },
        ],
    },
    'ensemble-synth': {
        mode: 'synthesis',
        candidates: [
            { provider: 'zai', model: 'glm-5' },
            { provider: 'alibaba', model: 'qwen3.5-plus' },
        ],
        synthesizer: { provider: 'alibaba', model: 'qwen3.5' },
    },
};

export async function executeEnsemble(ensembleName, body, providers) {
    const config = ENSEMBLE_CONFIGS[ensembleName];
    if (!config) throw new Error(`Unknown ensemble: ${ensembleName}`);

    // Enviar para todos os candidatos em paralelo
    const promises = config.candidates.map(c => {
        const provider = providers[c.provider];
        return provider.enqueue({ ...body, model: c.model, stream: false })
            .then(r => ({ success: true, data: r.data, provider: c.provider, model: c.model }))
            .catch(e => ({ success: false, error: e.message, provider: c.provider, model: c.model }));
    });

    const results = await Promise.all(promises);
    const successful = results.filter(r => r.success);

    if (successful.length === 0) {
        throw new Error('All ensemble candidates failed');
    }

    if (config.mode === 'vote') {
        return selectBestResponse(successful);
    } else {
        return synthesizeResponses(successful, config.synthesizer, body, providers);
    }
}

function selectBestResponse(responses) {
    // Scoring heuristic
    return responses.map(r => {
        const content = r.data.choices?.[0]?.message?.content || '';
        let score = 0;
        score += content.length > 100 ? 10 : 0;           // Penaliza respostas muito curtas
        score += (content.match(/```/g) || []).length * 5;  // Bonus para code blocks
        score += content.includes('function') ? 3 : 0;     // Bonus para código
        score += content.includes('error') ? -2 : 0;       // Penaliza menções de erro
        return { ...r, score };
    }).sort((a, b) => b.score - a.score)[0].data;
}

async function synthesizeResponses(responses, synthConfig, body, providers) {
    const contents = responses.map((r, i) =>
        `=== Solution ${i + 1} (${r.model}) ===\n${r.data.choices?.[0]?.message?.content || ''}`
    ).join('\n\n');

    const synthBody = {
        model: synthConfig.model,
        stream: false,
        messages: [
            {
                role: 'system',
                content: 'You are a code synthesis expert. You will receive multiple solutions to the same problem. Analyze them and produce the best single solution, combining strengths from each.',
            },
            ...body.messages.filter(m => m.role === 'user'),
            {
                role: 'assistant',
                content: contents,
            },
            {
                role: 'user',
                content: 'Based on the solutions above, produce the definitive best solution. Output only the final code/answer.',
            },
        ],
    };

    const provider = providers[synthConfig.provider];
    const synthResponse = await provider.enqueue(synthBody);
    return synthResponse.data;
}
```

### Uso no Cursor

```
model: "ensemble-vote"   →  2 LLMs em paralelo, seleciona melhor
model: "ensemble-synth"  →  2 LLMs + síntese por 3º LLM
```

> **Nota:** Ensemble multiplica o custo (2-3x) e não suporta streaming.

**Esforço:** ~1 dia  
**Impacto:** Médio — útil para decisões arquiteturais críticas

## Proposta 8 — Middleware de Correção Automática de Tool Calls (Schema-driven Repair)

### Problema
O ProxyHub (quando atuando como backend para ferramentas que esperam a API da OpenAI perfeitamente definida, como a extensão Continue) falha ao repassar chamadas de função geradas por alguns LLMs (Qwen, GLM).
Estes modelos frequentemente formatam o `base JSON` do tool de forma errônea, seja retornando os `arguments` como objeto literal (ao invés de string JSON), seja alterando o nome de propriedades importantes (`filepath` virando `path`), ou abstraindo arrays na formatação incorreta. O editor rejeita a chamada incompleta ou mal-formatada.

### Solução

Implementar um middleware para aplicar **Schema-driven tool repair** com preenchimento em fallback.

**No arquivo `src/tool-mapper.js`:**
1. Lidar com chamadas em que `name` e `arguments` vêm diretamente na raiz da chamada.
2. Converter `arguments` (se formados como Object real) para `String JSON` compatível com OpenAI.
3. Adicionar ID da chamada (se for gerado vazio).
4. Usar `toolData.availableTools` para corrigir propriedades renomeadas. Ex: se o array requisitado é `filepath` e o modelo passa `path`.
5. Se uma propriedade é estritamente de `schema.required` e não está presente, incluímos vazia (`""`) pelo menos para a validação da extensão/IDE aceitar a chamada, antes de quebrar em client-side.

**No arquivo `src/server.js`:**
Sempre que recebermos uma indicação que a ferramenta tem acesso a tools (`body.tools`), vamos fortalecer essa necessidade logo no *System Prompt* (injecting instructions):
```json
When calling tools you MUST respond with:
{ "tool_calls": [{ "type": "function", "function": { "name": "tool_name", "arguments": "{\"param\":\"value\"}" } }] }
```
Dessa forma reduzimos muito o índice de erros de formatos "criativos" dos LLMs.

**Auto-Retry Inteligente e Mock Streaming SSE:**
Quando as ferramentas são usadas, a ida ao Provider é forçada para *Non-Streaming*, capturando o JSON. Se a chamada formatada for inválida, disparamos um auto-retry silencioso reinjetando a mensagem que quebrou e a diretiva *"The tool call was invalid"*, diminuindo chances da requisição quebrar no usuário.
Como desabilitamos o stream ao Provider, caso a IDE tenha requisitado Streaming (ex: Cursor/Continue), o ProxyHub retorna blocos sucessivos SSE emulando processamento em tempo real (incluindo *Thinking Messages* de feedback).

**Telemetria de Ferramentas (ToolRepairLogger):**
A fim de gerenciar e mitigar alucinações nas requisições, `server.js` exporta logs analíticos (`logs/tool-repairs-YYYY-MM-DD.jsonl`) registrando para cada reparo de ferramenta:
1. Snapshot do defeito gerado
2. O que o Proxy fixou explicitamente (ex: `["object-to-string", "alias-..."]`)
3. `isFatal: true` caso um *Auto-Retry* tenha acionado.

**Esforço:** ~2 horas  
**Impacto:** Alto — Habilita modelos mais baratos como o Alibaba Qwen e Z.ai GLM para uso irrestrito em IDEs que usam Continue/Cursor e tools dinâmicos, garantindo compatibilidade da API e robustez.

---

## Refatoração: Provider Base Class

### Problema Atual

Os 4 providers (`zai.js`, `dashscope.js`, `openrouter.js`, `ollama.js`) são quase idênticos:
- Mesmo padrão PQueue(concurrency:1)
- Mesmo `enqueue()` → `forward()`
- Mesmo `axios.post()` com headers similares
- ~200 linhas de código repetido

### Solução — `src/providers/base-provider.js`

```javascript
/**
 * BaseProvider — Classe base para todos os providers LLM.
 * Elimina duplicação e padroniza comportamento.
 */
import axios from 'axios';
import PQueue from 'p-queue';
import { logger } from '../logger.js';

export class BaseProvider {
    constructor(name, config) {
        this.name = name;
        this.config = config;
        this.queue = new PQueue({
            concurrency: 1,
            interval: config.queueDelay,
            intervalCap: 1,
        });
    }

    /**
     * Enfileira uma requisição de chat completion.
     */
    enqueue(body) {
        return this.queue.add(() => this.forward(body));
    }

    /**
     * Constrói headers padrão. Override para headers customizados.
     */
    buildHeaders() {
        const headers = { 'Content-Type': 'application/json' };
        if (this.config.apiKey) {
            headers['Authorization'] = `Bearer ${this.config.apiKey}`;
        }
        return headers;
    }

    /**
     * URL do endpoint. Override para paths diferentes.
     */
    getUrl() {
        return `${this.config.baseUrl}/chat/completions`;
    }

    /**
     * Forward da requisição ao provider.
     */
    async forward(body) {
        const url = this.getUrl();
        const headers = this.buildHeaders();

        logger.debug({ provider: this.name, model: body.model, stream: body.stream }, `Forwarding to ${this.name}`);

        return axios.post(url, body, {
            headers,
            timeout: this.config.timeout,
            responseType: body.stream ? 'stream' : 'json',
        });
    }

    pending() {
        return this.queue.size + this.queue.pending;
    }
}
```

### Providers simplificados

```javascript
// zai.js → 5 linhas
import { BaseProvider } from './base-provider.js';
import { CONFIG } from '../config.js';
export default new BaseProvider('zai', CONFIG.zai);

// dashscope.js → 5 linhas
import { BaseProvider } from './base-provider.js';
import { CONFIG } from '../config.js';
export default new BaseProvider('alibaba', CONFIG.alibaba);

// openrouter.js → Override para headers extras
import { BaseProvider } from './base-provider.js';
import { CONFIG } from '../config.js';

class OpenRouterProvider extends BaseProvider {
    buildHeaders() {
        const headers = super.buildHeaders();
        if (this.config.siteUrl) headers['HTTP-Referer'] = this.config.siteUrl;
        if (this.config.siteTitle) headers['X-Title'] = this.config.siteTitle;
        return headers;
    }
}
export default new OpenRouterProvider('openrouter', CONFIG.openrouter);

// ollama.js → Override para URL /v1/chat/completions
import { BaseProvider } from './base-provider.js';
import { CONFIG } from '../config.js';

class OllamaProvider extends BaseProvider {
    getUrl() { return `${this.config.baseUrl}/v1/chat/completions`; }
}
export default new OllamaProvider('ollama', CONFIG.ollama);
```

**Resultado:** De ~200 linhas → ~60 linhas. Adicionar um novo provider = 5 linhas.

---

## Proposta 9 — Mapeamento e Captura de Tool Calls (Functions)

### Problema
O ProxyHub atua como um intermediário entre o IDE (como o Cursor) e os provedores de LLM. Atualmente, o proxy repassa as `tools` (funções disponíveis) e os `tool_calls` (uso das funções) sem analisar ou registrar essas informações de forma estruturada. Não temos visibilidade de:
- Quais ferramentas o IDE disponibiliza para os LLMs em cada contexto.
- Quais dessas ferramentas os LLMs efetivamente decidem usar.
- A frequência de uso de cada ferramenta.

### Solução
Implementar um módulo de captura que mapeie assincronamente as ferramentas disponíveis enviadas no corpo da requisição (`body.tools`) e as ferramentas efetivamente chamadas (`body.messages`). Esse mapeamento será salvo num arquivo JSON local (`logs/tool-usage.json`) para futura análise.

Criar `src/tool-mapper.js`:
- `captureTools(body)`: Extrai as descrições do array `body.tools`.
- `captureToolUsage(messages)`: Com base no histórico (`body.messages`), contabiliza chamadas a tools a partir das propriedades `tool_calls` nos assistant messages ou os retornos em `role: 'tool'`.
- `saveToJson()`: Salva e atualiza o mapeamento no arquivo de log via *debounce*, evitando overhead no processamento principal das requisições.

**Esforço:** ~2 horas  
**Impacto:** Médio — Fornece métricas ricas para debug e permite analisar a usabilidade real das chamadas de ferramentas.

---

## Resumo — Prioridade de Implementação

| # | Feature | Esforço | Impacto | Dependência | Prioridade |
|---|---------|---------|---------|-------------|------------|
| 1 | **Token Counter** | ~2h | Alto | Nenhuma | 🟢 Fase 1 |
| 2 | **Modelos Virtuais** | ~2h | Alto | Nenhuma | 🟢 Fase 1 |
| 3 | **BaseProvider refactor** | ~2h | Médio | Nenhuma | 🟢 Fase 1 |
| 4 | **Roteamento por tamanho (AUTO-SMART)** | ~4h | Alto | Token Counter | 🟡 Fase 2 |
| 5 | **System Prompt Injection** | ~3h | Médio | Nenhuma | 🟡 Fase 2 |
| 6 | **Context Compressor** | ~4h | Médio | Token Counter | 🟡 Fase 2 |
| 7 | **Split de Pensamentos** | ~1 dia | Alto | Modelos Virtuais | 🔴 Fase 3 |
| 8 | **Ensemble/Voting** | ~1 dia | Médio | BaseProvider | 🔴 Fase 3 |
| 9 | **Mapeamento e Correção de Tool Calls**| ~2h | Médio | Nenhuma | ✅ Concluído |

### Estrutura final proposta

```
proxyhub/
├── src/
│   ├── config.js              # + virtualModels, compressContext
│   ├── logger.js              # (sem mudanças)
│   ├── router.js              # + virtual models, AUTO-SMART
│   ├── server.js              # + token counting, compression, enhancement, + tool-mapper logic
│   ├── token-counter.js       # NOVO — estimativa de tokens
│   ├── prompt-enhancer.js     # NOVO — system prompt para código
│   ├── context-compressor.js  # NOVO — compressão de histórico
│   ├── pipeline.js            # NOVO — chain-of-thought split
│   ├── ensemble.js            # NOVO — multi-LLM voting/synthesis
│   ├── tool-mapper.js         # NOVO — captura de usos e disponibilização de tools
│   └── providers/
│       ├── base-provider.js   # NOVO — classe base
│       ├── zai.js             # Simplificado (5 linhas)
│       ├── dashscope.js       # Simplificado (5 linhas)
│       ├── openrouter.js      # Simplificado (override headers)
│       └── ollama.js          # Simplificado (override URL)
└── docs/
    └── melhorias-integracoes-llm.md  # Este documento
```
