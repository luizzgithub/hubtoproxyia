# ProxyHub — Local OpenAI-Compatible LLM Proxy (v2.0)

HubtoProxyIA (ProxyHub) é um servidor proxy local de alto desempenho que expõe uma API compatível com OpenAI (`/v1/chat/completions`). 
Gerencie múltiplos providers de LLM em um só lugar, unificando roteamento, resiliência e contexto para qualquer IDE ou aplicação.

## 🚀 O que há de novo (v2.0+)

-   **Compressão de Contexto Inteligente**: Reduz automaticamente o histórico de mensagens e injeta uma ferramenta (`get_previous_messages`) para que a LLM possa "reembrar" mensagens antigas sob demanda.
-   **Cascateamento & Resiliência**: Sistema de fallback automático em cascata. Se um provider falha (timeout, 5xx ou abort), o proxy pula para o próximo modelo da lista `AUTO` instantaneamente, inclusive durante streaming SSE.
-   **Token Counting & Tiers**: Calcula tokens de entrada em tempo real e classifica requisições em tiers (Small, Medium, Large, Huge) para melhor roteamento.
-   **Tool Mapper**: Captura e normaliza definições de ferramentas (functions) entre diferentes providers.
-   **Fila Sequencial por Provider**: Garante que não ocorram requisições simultâneas para o mesmo provider (evita rate limits e sobrecarga).

---

## 🏗️ Como funciona

```mermaid
graph LR
    IDE[IDE / Cursor] -.-> Proxy
    subgraph ProxyHub [ProxyHub Port 4141]
        R[Router / AUTO] --> Q[Sequential Queues]
        Q --> C[Context Compressor]
        C --> T[Token Counter]
    end
    ProxyHub --> Z[Z.ai / GLM]
    ProxyHub --> A[Alibaba / QWEN]
    ProxyHub --> O[OpenRouter / OpenAI]
    ProxyHub --> L[Ollama / Local]
```

---

## 🛠️ Setup & Instalação

```bash
# Instalar dependências
npm install

# Configurar variáveis de ambiente
cp .env.example .env
# Edite o .env com suas API Keys

# Rodar em desenvolvimento
npm run dev

# Rodar em produção com PM2
npx pm2 start ecosystem.config.cjs
```

---

## 🔌 Endpoints

| Endpoint | Método | Descrição |
|---|---|---|
| `/v1/chat/completions` | POST | Proxy principal (OpenAI-compatible) |
| `/v1/models` | GET | Lista rotas de modelo configuradas |
| `/health` | GET | Health check + status das filas + rotas |

---

## 🎯 Roteamento de Modelos

Configurável via `MODEL_ROUTES` no `.env`. O roteamento é baseado em prefixo:

| Prefixo do Modelo | Provider | Exemplo |
|---|---|---|
| `glm-*` | Z.ai | `glm-5` |
| `qwen*` | Alibaba DashScope | `qwen-plus` |
| `MiniMax*` | Alibaba DashScope | `MiniMax-6b` |
| `openai/*` | OpenRouter | `openai/gpt-4o` |
| `gpt-oss*` | Ollama | `gpt-oss:120b` |
| `*` | Fallback (Default) | Qualquer outro |

### 🛡️ Resiliência com Modelo `AUTO`

Ao usar `model: "AUTO"` ou quando um modelo específico falha, o ProxyHub executa a seguinte corrente de fallback:

1.  **Z.ai**: `glm-5` → `glm-4.7`
2.  **Alibaba**: `qwen3-coder-next` → `qwen3.5-plus`
3.  **Z.ai**: `glm-5` (retry) → `glm-4.7`
4.  **Alibaba**: (fallback logic)
5.  **Ollama**: `qwen3.5` → `gpt-oss:120b`

---

## 📊 Estrutura do Projeto

```
hubtoproxyia/
├── src/
│   ├── server.js            # Servidor Express & Lógica de Fallback
│   ├── router.js            # Roteamento Model → Provider
│   ├── context-compressor.js # Gestão inteligente de contexto
│   ├── token-counter.js     # Contador de tokens e classificação
│   ├── tool-mapper.js       # Normalização de ferramentas
│   ├── config.js            # Configuração centralizada (.env)
│   ├── logger.js            # Logger (Pino + JSONL)
│   └── providers/           # Handlers específicos por provider
│       ├── zai.js
│       ├── dashscope.js
│       ├── openrouter.js
│       └── ollama.js
├── logs/                    # Logs JSONL rotativos
├── docs/                    # Documentação detalhada de melhorias
└── ecosystem.config.cjs     # Configuração PM2
```

---

## 📝 Logs & Monitoramento

Cada requisição gera uma entrada detalhada em `logs/requests-YYYY-MM-DD.jsonl` contendo:
-   `reqId`, `model`, `provider`
-   `latencyMs`, `status`
-   `inputTokens`, `contextTier`
-   `attemptIndex` (mostra se houve fallback)

Use `npx pm2 monit` para acompanhar o status do processo em tempo real.
