# Walkthrough: Context Compression

A funcionalidade **Context Compression com suporte a Tool Call** foi implementada e validada no código fonte. Esta arquitetura permite reduzir consideravelmente o tamanho do contexto que o `ProxyHub` envia para o provider por padrão, economizando tempo e custo, enquanto provê a inteligência para o LLM puxar mais histórico de mensagens ativamente quando sentir falta.

## Alterações Importantes

### 1. Configurações
- **[c:\Projeto\nodejs\hubtoproxyia\.env](file:///c:/Projeto/nodejs/hubtoproxyia/.env)**: Você pode ligar/desligar a feature alterando `COMPRESS_CONTEXT_ENABLED=true`. O padrão agora está limitando em mantendo as 20 mensagens mais recentes (além dos `system`).
- **[c:\Projeto\nodejs\hubtoproxyia\src\config.js](file:///c:/Projeto/nodejs/hubtoproxyia/src/config.js)**: Carregamento dessas configurações com fallback para `false` e `20`.

### 2. O Módulo Core
- **[c:\Projeto\nodejs\hubtoproxyia\src\context-compressor.js](file:///c:/Projeto/nodejs/hubtoproxyia/src/context-compressor.js)**:
  - `memoryStore`: Registra um dicionário com base no `RequestId`, mantendo os arrays originais enviados pelo IDE do usuário num cache de 10 minutos.
  - [compressContext](file:///c:/Projeto/nodejs/hubtoproxyia/src/context-compressor.js#41-66): Elimina mensagens excedentes do limite configurado, priorizando preservação de system messages.
  - [injectToolDefinition](file:///c:/Projeto/nodejs/hubtoproxyia/src/context-compressor.js#67-103): Adiciona passivamente ao payload do LLM a tool `get_previous_messages`, permitindo ao modelo interagir via parametro `count`.
  - [buildExpandedMessages](file:///c:/Projeto/nodejs/hubtoproxyia/src/context-compressor.js#104-147): Atua repovoando as mensagens omitidas logo abaixo dos `system messages` e entrega a confirmação ao modelo com formato pseudo-tool call.

### 3. Integração de Middleware Silencioso (Server)
- **[c:\Projeto\nodejs\hubtoproxyia\src\server.js](file:///c:/Projeto/nodejs/hubtoproxyia/src/server.js)**:
  - **Start Request Logging/Action**: Inicialmente a request original é cacheada ([saveToStore](file:///c:/Projeto/nodejs/hubtoproxyia/src/context-compressor.js#23-33)), comprimida ([compressContext](file:///c:/Projeto/nodejs/hubtoproxyia/src/context-compressor.js#41-66)) e tem tools acopladas ([injectToolDefinition](file:///c:/Projeto/nodejs/hubtoproxyia/src/context-compressor.js#67-103)).
  - **Smart Stream Interception**: Na função [pipeStreamWithFallback](file:///c:/Projeto/nodejs/hubtoproxyia/src/server.js#88-187), é feita a leitura do evento `.on('data', chunk)`. Em vez de imediatamente efetuar `res.write`, ele busca a string `"tool_calls"` em conjunção com nosso nome `"get_previous_messages"`. Se achar:
    - Cancela completamente a escrita em stream.
    - Captura toda a resposta residual até a stream acabar, montando o JSON completo fragmentado (SSE format).
    - Lança um rejeito controlável (`streamErr.isToolIntercept = true`).
  - **Repetition Loop**: Nos loops do `router`, se cair neste catch específico, decrescemos `attemptIndex` (forçando nova tentativa ao invés de fallback) mas com a variação inteligente invocando o [buildExpandedMessages()](file:///c:/Projeto/nodejs/hubtoproxyia/src/context-compressor.js#104-147).

## Como Validar

1. **Ative a Compressão**: Tenha certeza de que [.env](file:///c:/Projeto/nodejs/hubtoproxyia/.env) está com `COMPRESS_CONTEXT_ENABLED=true`
2. **Abra o log**: Suba o hub rodando na console: `npm run dev` (ou similar)
3. **Mande uma request gigante no Cursor IDE**: Envie mais de 25 interações contendo mensagens sem utilidade (1, 2, 3...) ao modelo (`qwen-plus` ou `glm-5`).
4. **Verifique no log do console**: 
    - Você deverá ver `"Context compressed" originalCount: X, compressedCount: 20`.
    - Tente perguntar ao modelo sobre as primeiras linhas da conversa. O log informará `"Intercepted get_previous_messages tool call. Expanding context."` caso ele chame a tool com sucesso.
    - Se a requisição de busca histórica do LLM for aceita, você nem perceberá que duas conexões ocorreram além do ligeiro tempo de delay no primeiro dígito na sua IDE.

Para quaisquer bugs imprevistos advindos da quebra de JSON no momento do Streaming provider-específico (um provedor enviando os SSE's muito diferente do padrão OpenAI), o ProxyHub reportará um `error no parse intercepted tool call`. Qualquer ajuste necessário na regex ou na captura dos chunks precisaria ser feito em `stream.on('data')`.  

Todas as propostas do *plano de compressão de contexto* foram finalizadas no código com sucesso.
