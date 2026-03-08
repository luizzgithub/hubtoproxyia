/**
 * ProxyHub — Express Server
 *
 * Local OpenAI-compatible proxy that routes LLM requests to the correct
 * upstream provider, manages queues, and logs everything.
 *
 * Features:
 *   - Timeout/abort fallback: on timeout or stream error, automatically
 *     cascades to the next model in the AUTO chain
 *   - SSE continuation: if streaming fails mid-response, tries next provider
 *     and continues writing SSE to the same client response
 *
 * Endpoints:
 *   POST /v1/chat/completions  — Main proxy (OpenAI-compatible)
 *   GET  /v1/models            — List available model routes
 *   GET  /health               — Health check + queue status
 */

import express from 'express';
import { CONFIG } from './config.js';
import { logger, requestLogger, toolLogger } from './logger.js';
import { countTokens, getContextTier } from './token-counter.js';
import { resolveProvider, getQueueStatus, getModelRoutes, getAutoChain } from './router.js';
import { safeStringify } from './logger.js';
import { compressContext, saveToStore, removeFromStore, injectToolDefinition, buildExpandedMessages } from './context-compressor.js';
import { captureTools, captureToolUsage, applyToolFixes, injectToolInstructions } from './tool-mapper.js'; // NOVO: Captura e Correção de tools
import { validateApiKey } from './auth.js'; // NOVO: Autenticação via API key

// Array com os feedbacks visuais que mandamos para a IDE via stream mockado
const MOCK_MESSAGES_TO_REMOVE = [
    "⏳ *Validando ferramentas solicitadas de forma segura...*",
    "⏳ *Validando ferramentas (",
    "⚠️ *Detectado erro na chamada de ferramenta. Tentando corrigir (Auto-Retry)...*",
    "🧠 *Analisando o contexto da ferramenta...*",
    "⚙️ *Processando dados recebidos...*",
    "📡 *Aguardando resposta do modelo...*"
];

// Limpa esses textos das mensagens (history) que vieram da IDE
function cleanMockMessagesFromHistory(messages) {
    if (!Array.isArray(messages)) return messages;
    return messages.map(msg => {
        if (msg.role === 'assistant' && typeof msg.content === 'string') {
            let cleanedContent = msg.content;

            // 1. Remove primeiro as mensagens dinâmicas (mais específicas)
            // ⏳ *Validando ferramentas (tool1, tool2)...*
            cleanedContent = cleanedContent.replace(/⏳ \*Validando ferramentas \([^)]+\)\.\.\.\*(\n\n)?/g, '');

            // 2. Remove as mensagens fixas
            MOCK_MESSAGES_TO_REMOVE.forEach(mockMsg => {
                // Evitamos remover partes que podem ser prefixos de outras (como "⏳ *Validando ferramentas (")
                // se elas não forem a string completa que queremos remover no contexto estático
                if (!mockMsg.endsWith('(')) {
                    cleanedContent = cleanedContent.split(mockMsg + '\n\n').join('');
                    cleanedContent = cleanedContent.split(mockMsg).join('');
                }
            });

            return { ...msg, content: cleanedContent.trim() };
        }
        return msg;
    });
}

const app = express();

// ─── Middleware ───────────────────────────────────────────────

app.use(express.json({ limit: '50mb' }));

// Request ID & timing
app.use((req, res, next) => {
    req._startTime = Date.now();
    req._requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    next();
});

// Authentication: valida API key no padrão OpenAI para todos os endpoints /v1/*
app.use('/v1', validateApiKey);

// ─── Helpers ─────────────────────────────────────────────────

/**
 * Detect if an error is a timeout, abort, or connectivity failure
 * that warrants trying the next provider.
 * @param {Error} error
 * @returns {boolean}
 */
function isRetryableError(error) {
    // Axios timeout / abort codes
    const retryCodes = ['ECONNABORTED', 'ETIMEDOUT', 'ERR_CANCELED', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND'];
    if (error.code && retryCodes.includes(error.code)) return true;

    // HTTP status codes that indicate upstream failure
    const retryStatuses = [408, 429, 502, 503, 504];
    if (error.response?.status && retryStatuses.includes(error.response.status)) return true;

    // Axios timeout flag
    if (error.message?.includes('timeout') || error.message?.includes('aborted')) return true;

    return false;
}

/**
 * Build the full list of attempts for a request.
 * - If model is AUTO, use the AUTO chain directly.
 * - Otherwise, start with the resolved provider, then append AUTO chain
 *   as fallback (excluding duplicates of the original model+provider).
 *
 * @param {Object} resolved - Result from resolveProvider()
 * @param {string} model - Original model name from request
 * @returns {{ attempts: Array, isAuto: boolean }}
 */
function buildAttemptList(resolved, model) {
    if (resolved.isAuto) {
        return { attempts: resolved.chain, isAuto: true };
    }

    // Start with the originally resolved provider
    const primary = { ...resolved, model };
    const autoChain = getAutoChain();

    // Filter AUTO chain to exclude the exact same provider+model as primary
    const fallbacks = autoChain.filter(
        a => !(a.providerName === resolved.providerName && a.model === model)
    );

    return { attempts: [primary, ...fallbacks], isAuto: false };
}

/**
 * Stream upstream SSE to client response with fallback support.
 * Returns a Promise that resolves on success or rejects with the error
 * if the stream fails (so the caller can try the next provider).
 *
 * @param {import('http').ServerResponse} res - Express response
 * @param {import('axios').AxiosResponse} upstreamRes - Upstream response with stream
 * @param {Object} meta - Metadata for logging/headers
 * @param {boolean} headersAlreadySent - Whether SSE headers were already sent
 * @returns {Promise<void>}
 */
function pipeStreamWithFallback(res, upstreamRes, meta, headersAlreadySent) {
    return new Promise((resolve, reject) => {
        const stream = upstreamRes.data;

        let isInterceptingTool = false;
        let toolCallBuffer = "";

        stream.on('data', (chunk) => {
            const chunkStr = chunk.toString('utf8');

            // Check if this chunk initiates our specific tool call
            if (!headersAlreadySent && !isInterceptingTool) {
                if (chunkStr.includes('"tool_calls"') && chunkStr.includes('"get_previous_messages"')) {
                    isInterceptingTool = true;
                }
            }

            if (isInterceptingTool) {
                toolCallBuffer += chunkStr;
            } else {
                // Set SSE headers only once (first successful provider)
                if (!headersAlreadySent && !res.headersSent) {
                    res.setHeader('Content-Type', 'text/event-stream');
                    res.setHeader('Cache-Control', 'no-cache');
                    res.setHeader('Connection', 'keep-alive');
                    res.setHeader('X-ProxyHub-Provider', meta.providerName);
                    res.setHeader('X-ProxyHub-Model', meta.model);
                    res.setHeader('X-ProxyHub-Latency', String(meta.latencyMs));
                    res.setHeader('X-ProxyHub-InputTokens', String(meta.tokens || ''));
                    res.setHeader('X-ProxyHub-ContextTier', meta.tier || 'unknown');
                    headersAlreadySent = true;
                }

                if (!res.writableEnded) {
                    res.write(chunk);
                }
            }
        });

        stream.on('end', () => {
            if (isInterceptingTool) {
                // Parse the buffer to find the tool call arguments
                try {
                    const lines = toolCallBuffer.split('\n');
                    let combinedArgs = '';
                    let toolCallId = '';

                    for (const line of lines) {
                        if (line.startsWith('data: ') && line.trim() !== 'data: [DONE]') {
                            // Extract tool calls carefully (might be fragmented JSON)
                            try {
                                const data = JSON.parse(line.slice(6));
                                const tc = data.choices?.[0]?.delta?.tool_calls?.[0];
                                if (tc) {
                                    if (tc.id) toolCallId = tc.id;
                                    if (tc.function?.arguments) combinedArgs += tc.function.arguments;
                                }
                            } catch (e) {
                                // Ignore partial JSON chunks lines if malformed
                            }
                        }
                    }

                    const parsedArgs = JSON.parse(combinedArgs || '{}');
                    const count = parsedArgs.count || 20;

                    reject({
                        isToolIntercept: true,
                        toolCallId,
                        count
                    });
                } catch (err) {
                    logger.error({ err: err.message }, 'Failed to parse intercepted tool call');
                    reject(err);
                }
            } else {
                resolve();
            }
        });

        stream.on('error', (err) => {
            stream.destroy();
            reject(err);
        });

        stream.on('close', () => {
            // no-op
        });
    });
}


// ─── POST /v1/chat/completions ───────────────────────────────

app.post('/v1/chat/completions', async (req, res) => {
    let keepAliveInterval = null;

    const body = req.body;

    // NOVO: Limpamos as mensagens de feedback do proxy, impedindo que cheguem ao LLM
    if (body && body.messages) {
        body.messages = cleanMockMessagesFromHistory(body.messages);
    }

    const model = body?.model || 'unknown';
    const isStream = body?.stream === true;

    res.on('finish', () => {
        if (keepAliveInterval) clearInterval(keepAliveInterval);
        removeFromStore(req._requestId);
    });
    res.on('close', () => {
        if (keepAliveInterval) clearInterval(keepAliveInterval);
        removeFromStore(req._requestId);
    });

    logger.info({
        reqId: req._requestId,
        model,
        stream: isStream,
        messagesCount: body?.messages?.length || 0,
    }, '→ Incoming request');

    // Tool Call Mapping
    captureTools(body);
    captureToolUsage(body.messages);

    // Context Compression Injection
    saveToStore(req._requestId, body.messages);
    let processedBody = { ...body };
    processedBody.messages = compressContext(processedBody.messages);
    processedBody = injectToolDefinition(processedBody);
    processedBody = injectToolInstructions(processedBody); // Schema-driven Tool Instruction Injection

    const tokenInfo = countTokens(processedBody.messages || []);
    const contextTier = getContextTier(tokenInfo.tokens);

    // Resolve provider
    const resolved = resolveProvider(model, contextTier);

    if (!resolved.isAuto && !resolved.provider) {
        logger.error({ model }, 'No provider found');
        return res.status(400).json({
            error: { message: `No provider configured for model: ${model}`, type: 'invalid_request_error' },
        });
    }

    // Build full attempt list (original + AUTO fallback chain)
    const { attempts, isAuto } = buildAttemptList(resolved, model);
    let lastError = null;
    let headersAlreadySent = false;
    let attemptIndex = 0;
    let interceptionCount = 0; // Contador de intercepções de ferramenta (loop protection)

    for (let i = 0; i < attempts.length; i++) {
        const attempt = attempts[i];
        attemptIndex = i + 1;
        const currentProvider = attempt.provider;
        const currentProviderName = attempt.providerName;
        const currentModel = attempt.model || model;

        try {
            // Build request body (override model for AUTO/fallback)
            // Use deep clone to avoid shared state mutations between attempts
            const requestBody = JSON.parse(JSON.stringify(processedBody));
            if (currentModel !== model) {
                requestBody.model = currentModel;
            }

            const toolsPresent = Array.isArray(requestBody.tools) && requestBody.tools.length > 0;
            const upstreamStream = isStream && !toolsPresent;
            requestBody.stream = upstreamStream;

            // Fix for strict providers (like Dashscope/Alibaba): 
            // if stream is false, stream_options must not be present
            if (!upstreamStream && requestBody.stream_options) {
                delete requestBody.stream_options;
            }

            let upstreamRes;
            let latencyMs;
            let data;

            if (upstreamStream) {
                // Enqueue and wait for upstream response (headers / connection)
                upstreamRes = await currentProvider.enqueue(requestBody);
                latencyMs = Date.now() - req._startTime;

                // ─── Streaming: pipe with fallback ─────────────────────
                const meta = { providerName: currentProviderName, model: currentModel, latencyMs, tokens: tokenInfo.tokens, tier: contextTier };

                try {
                    await pipeStreamWithFallback(res, upstreamRes, meta, headersAlreadySent);
                    headersAlreadySent = true;

                    // Stream completed successfully
                    requestLogger.log({
                        reqId: req._requestId,
                        requestedModel: model,
                        actualModel: currentModel,
                        provider: currentProviderName,
                        status: 200,
                        latencyMs: Date.now() - req._startTime,
                        stream: true,
                        inputTokens: tokenInfo.tokens,
                        inputChars: tokenInfo.chars,
                        contextTier,
                        attemptIndex,
                        ...(attemptIndex > 1 && { fallbackFrom: model }),
                    });

                    // End the SSE stream
                    if (!res.writableEnded) {
                        res.end();
                    }
                    return;

                } catch (streamErr) {
                    if (streamErr.isToolIntercept) {
                        interceptionCount++;
                        if (interceptionCount > 3) {
                            logger.error({ reqId: req._requestId }, 'Max tool interceptions reached. Potential loop detected.');
                            throw new Error('Maximum tool call nesting exceeded (Potential Loop)');
                        }
                        logger.info({ count: streamErr.count, interceptionCount }, 'Intercepted get_previous_messages tool call. Expanding context.');
                        processedBody.messages = buildExpandedMessages(req._requestId, processedBody.messages, streamErr.toolCallId, streamErr.count);
                        i--; // Retry exact same provider with expanded context
                        continue;
                    }

                    // Stream failed mid-response (timeout, connection reset, etc.)
                    headersAlreadySent = res.headersSent;
                    lastError = streamErr;

                    logger.warn({
                        reqId: req._requestId,
                        model: currentModel,
                        provider: currentProviderName,
                        err: streamErr.message,
                        headersAlreadySent,
                        attemptIndex,
                    }, '⚡ Stream error — cascading to next fallback');

                    requestLogger.log({
                        reqId: req._requestId,
                        requestedModel: model,
                        actualModel: currentModel,
                        provider: currentProviderName,
                        status: 'stream-error',
                        latencyMs: Date.now() - req._startTime,
                        stream: true,
                        inputTokens: tokenInfo.tokens,
                        inputChars: tokenInfo.chars,
                        contextTier,
                        error: streamErr.message,
                        fallbackTriggered: true,
                        attemptIndex,
                    });

                    // If client already disconnected, no point retrying
                    if (res.writableEnded || res.destroyed) {
                        logger.warn({ reqId: req._requestId }, 'Client disconnected, aborting fallback');
                        return;
                    }

                    // Send SSE comment to mark the switch (debug info)
                    if (headersAlreadySent) {
                        const nextAttempt = attempts[attemptIndex]; // attemptIndex is already +1
                        if (nextAttempt) {
                            const switchComment = `\n\ndata: ${safeStringify({
                                object: 'proxyhub.fallback',
                                from: { provider: currentProviderName, model: currentModel },
                                to: { provider: nextAttempt.providerName, model: nextAttempt.model },
                                reason: String(streamErr.message || streamErr),
                            })}\n\n`;
                            res.write(switchComment);
                        }
                    }

                    // Continue to next attempt in the loop
                    continue;
                }

            } else {
                // ─── Non-streaming: return JSON or Mocked SSE ────────────────────────
                let retryCount = 0;
                let maxRetries = toolsPresent ? 1 : 0;
                let currentBody = { ...requestBody };

                if (isStream && !upstreamStream && !headersAlreadySent && !res.headersSent) {
                    res.setHeader('Content-Type', 'text/event-stream');
                    res.setHeader('Cache-Control', 'no-cache');
                    res.setHeader('Connection', 'keep-alive');
                    headersAlreadySent = true;

                    const initialId = `chatcmpl-${Date.now()}`;
                    let mockIndex = 0;

                    // Função interna para enviar o próximo feedback visual do ProxyHub
                    const sendNextMockMessage = () => {
                        if (mockIndex < MOCK_MESSAGES_TO_REMOVE.length) {
                            // Cuidado para pular a msg de Auto-Retry que é injetada manualmente de forma separada
                            if (mockIndex === 2) mockIndex++; // pula o index 2 agora (Auto-Retry)

                            let messageContent = MOCK_MESSAGES_TO_REMOVE[mockIndex];

                            // Especialização para a mensagem de validação de ferramentas
                            if (mockIndex === 1) { // "⏳ *Validando ferramentas (..."
                                const tools = processedBody.tools || [];
                                const toolNames = tools.map(t => t.function?.name).filter(Boolean).join(', ');
                                messageContent = toolNames
                                    ? `⏳ *Validando ferramentas (${toolNames})...*\n\n`
                                    : `⏳ *Validando ferramentas solicitadas de forma segura...*\n\n`;
                                mockIndex++; // Pula a mensagem genérica que estaria no index 0
                            } else {
                                messageContent += "\n\n";
                            }

                            res.write(`data: ${JSON.stringify({
                                id: initialId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: currentModel,
                                choices: [{ index: 0, delta: { role: 'assistant', content: messageContent }, finish_reason: null }]
                            })}\n\n`);
                            mockIndex++;
                        } else {
                            // Se acabar as mensagens com texto, fica mandando um "ping" invisível (comentário SSE) pro Stream não fechar
                            res.write(`:\n\n`);
                        }
                    };

                    // Envia o envio imediato da 1ª mensagem
                    sendNextMockMessage();

                    // Começa a rotacionar enviando uma nova a cada 10s para manter o stream quentinho
                    keepAliveInterval = setInterval(sendNextMockMessage, 10000);
                }

                while (retryCount <= maxRetries) {
                    upstreamRes = await currentProvider.enqueue(currentBody);

                    // FINALIZOU O REQUEST DO LLM (SUCESSO OU FALHA), PARA O STREAM MOCKADO!
                    if (keepAliveInterval) {
                        clearInterval(keepAliveInterval);
                        keepAliveInterval = null;
                    }

                    latencyMs = Date.now() - req._startTime;
                    data = upstreamRes.data;

                    let needsRetry = false;

                    // Tool Call Fixes (Non-streaming)
                    let fixesRecord = [];
                    if (data.choices?.[0]?.message?.tool_calls) {
                        const repairResult = applyToolFixes(data.choices[0].message.tool_calls);
                        fixesRecord = repairResult.fixesRecord;

                        // Check if still invalid
                        for (const call of data.choices[0].message.tool_calls) {
                            if (call.type === 'function' && call.function) {
                                try {
                                    JSON.parse(call.function.arguments);
                                } catch (e) {
                                    needsRetry = true;
                                    break;
                                }
                            }
                        }
                    }

                    // Log Telemetry
                    if (fixesRecord.length > 0 || needsRetry) {
                        try {
                            toolLogger.log({
                                reqId: req._requestId,
                                model: currentModel,
                                provider: currentProviderName,
                                attemptIndex: retryCount + 1,
                                isFatal: needsRetry,
                                fixes: fixesRecord,
                                finalData: data.choices?.[0]?.message?.tool_calls
                            });
                        } catch (e) {
                            logger.warn('Failed to write to toolLogger', e);
                        }
                    }

                    if (needsRetry && retryCount < maxRetries) {
                        logger.warn({ reqId: req._requestId, model: currentModel }, 'Tool call JSON was invalid. Executing intelligent auto-retry.');
                        retryCount++;

                        if (isStream && !upstreamStream) {
                            res.write(`data: ${JSON.stringify({
                                id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: currentModel,
                                choices: [{ index: 0, delta: { content: "⚠️ *Detectado erro na chamada de ferramenta. Tentando corrigir (Auto-Retry)...*\n\n" }, finish_reason: null }]
                            })}\n\n`);
                        }

                        const brokenAsstMsg = data.choices[0].message;
                        currentBody.messages = [
                            ...currentBody.messages,
                            brokenAsstMsg,
                            { role: 'user', content: "The tool call was invalid. Regenerate it using valid JSON arguments." }
                        ];
                        continue;
                    }

                    break;
                }

                try {
                    res.setHeader('X-ProxyHub-Provider', currentProviderName);
                    res.setHeader('X-ProxyHub-Model', currentModel);
                    res.setHeader('X-ProxyHub-Latency', String(latencyMs));
                    res.setHeader('X-ProxyHub-InputTokens', String(tokenInfo.tokens));
                    res.setHeader('X-ProxyHub-ContextTier', contextTier);
                    if (attemptIndex > 1) {
                        res.setHeader('X-ProxyHub-Fallback', 'true');
                        res.setHeader('X-ProxyHub-Attempt', String(attemptIndex));
                    }
                } catch (e) {
                    // If headers already sent, we can't set metadata headers, but we can write SSE comments
                    if (res.headersSent) {
                        res.write(`\n\n: X-ProxyHub-Provider: ${currentProviderName}\n`);
                        res.write(`: X-ProxyHub-Model: ${currentModel}\n`);
                    }
                }

                if (isStream && !upstreamStream) {
                    // Send Mock SSE block to simulate streaming for IDEs when tools disable upstream streaming
                    if (!headersAlreadySent && !res.headersSent) {
                        res.setHeader('Content-Type', 'text/event-stream');
                        res.setHeader('Cache-Control', 'no-cache');
                        res.setHeader('Connection', 'keep-alive');
                        headersAlreadySent = true;
                    }

                    const mockId = data.id || `chatcmpl-${Date.now()}`;
                    const mockModel = data.model || currentModel;
                    const choice = data.choices[0];

                    // delta chunk for role
                    res.write(`data: ${JSON.stringify({
                        id: mockId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: mockModel,
                        choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]
                    })}\n\n`);

                    // delta chunk for content
                    if (choice.message.content) {
                        res.write(`data: ${JSON.stringify({
                            id: mockId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: mockModel,
                            choices: [{ index: 0, delta: { content: choice.message.content }, finish_reason: null }]
                        })}\n\n`);
                    }

                    // delta chunks for tool_calls
                    if (choice.message.tool_calls) {
                        for (let t = 0; t < choice.message.tool_calls.length; t++) {
                            const tc = choice.message.tool_calls[t];
                            res.write(`data: ${JSON.stringify({
                                id: mockId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: mockModel,
                                choices: [{ index: 0, delta: { tool_calls: [{ index: t, id: tc.id, type: 'function', function: { name: tc.function.name, arguments: tc.function.arguments } }] }, finish_reason: null }]
                            })}\n\n`);
                        }
                    }

                    // delta chunk for finish_reason
                    res.write(`data: ${JSON.stringify({
                        id: mockId, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: mockModel,
                        choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason || 'stop' }]
                    })}\n\n`);

                    res.write('data: [DONE]\n\n');
                    res.end();
                } else {
                    res.json(data);
                }

                // Log the request
                requestLogger.log({
                    reqId: req._requestId,
                    requestedModel: model,
                    actualModel: currentModel,
                    provider: currentProviderName,
                    status: 200,
                    latencyMs,
                    stream: isStream,
                    inputTokens: tokenInfo.tokens,
                    inputChars: tokenInfo.chars,
                    contextTier,
                    usage: data?.usage || null,
                    responseModel: data?.model || currentModel,
                    attemptIndex,
                    ...(attemptIndex > 1 && { fallbackFrom: model }),
                });

                logger.info({
                    reqId: req._requestId,
                    model: currentModel,
                    provider: currentProviderName,
                    latencyMs,
                    usage: data?.usage,
                    attemptIndex,
                }, '← Response sent (Non-Streaming/Simulated)');

                return;
            }

        } catch (error) {
            if (keepAliveInterval) {
                clearInterval(keepAliveInterval);
                keepAliveInterval = null;
            }
            lastError = error;
            const status = error.response?.status || 502;
            const errorMessage = error.response?.data?.error?.message || error.message;
            const retryable = isRetryableError(error);

            logger.warn({
                reqId: req._requestId,
                model: currentModel,
                provider: currentProviderName,
                status,
                err: errorMessage,
                retryable,
                attemptIndex,
            }, `Attempt #${attemptIndex} failed`);

            requestLogger.log({
                reqId: req._requestId,
                requestedModel: model,
                actualModel: currentModel,
                provider: currentProviderName,
                status,
                latencyMs: Date.now() - req._startTime,
                stream: isStream,
                inputTokens: tokenInfo.tokens,
                inputChars: tokenInfo.chars,
                contextTier,
                error: errorMessage,
                retryable,
                attemptIndex,
            });

            // Non-retryable error on the first attempt (originally-requested provider) 
            // and not AUTO mode: still cascade to fallbacks
            // Retryable errors always cascade
            // Non-retryable errors on fallback attempts: stop trying
            if (!retryable && attemptIndex > 1 && !isAuto) {
                logger.warn({ reqId: req._requestId }, 'Non-retryable error on fallback, stopping');
                break;
            }

            // If client already disconnected, stop
            if (res.writableEnded || res.destroyed) {
                logger.warn({ reqId: req._requestId }, 'Client disconnected, aborting fallback');
                return;
            }

            // Continue to next attempt in the loop
            logger.info({
                reqId: req._requestId,
                nextAttempt: attempts[attemptIndex]?.model || 'none',
                nextProvider: attempts[attemptIndex]?.providerName || 'none',
            }, 'Cascading to next fallback...');
        }
    }

    // If we get here, all attempts failed
    const latencyMs = Date.now() - req._startTime;
    const finalStatus = lastError?.response?.status || 502;
    const finalErrorMessage = lastError?.response?.data?.error?.message || lastError?.message || 'All attempts failed';
    let errorData = lastError?.response?.data;

    // Se o erro vem de um stream (responseType: 'stream' no Axios), o data é um Stream e não pode ser JSON.stringify
    // Também checamos se é um objeto circular ou IncomingMessage (comum em erros de stream)
    const isStreamData = errorData && (typeof errorData.pipe === 'function' || errorData.constructor?.name === 'IncomingMessage');

    if (isStreamData) {
        errorData = null;
    }

    // Se o errorData ainda for um objeto, garantimos que ele é serializável (evita erros de estrutura circular)
    if (errorData && typeof errorData === 'object') {
        try {
            JSON.stringify(errorData);
        } catch (e) {
            logger.warn({ reqId: req._requestId }, 'Detected circular structure in errorData, sanitizing...');
            errorData = null; // Força o fallback para o objeto de erro padrão abaixo
        }
    }

    if (!errorData || typeof errorData !== 'object') {
        errorData = { error: { message: finalErrorMessage, type: 'proxy_error' } };
    }

    logger.error({
        reqId: req._requestId,
        model,
        status: finalStatus,
        err: finalErrorMessage,
        latencyMs,
        totalAttempts: attemptIndex,
    }, '← All attempts failed');

    requestLogger.log({
        reqId: req._requestId,
        model,
        provider: 'all-failed',
        status: finalStatus,
        latencyMs,
        stream: isStream,
        inputTokens: tokenInfo ? tokenInfo.tokens : undefined,
        inputChars: tokenInfo ? tokenInfo.chars : undefined,
        contextTier: typeof contextTier !== 'undefined' ? contextTier : undefined,
        error: String(finalErrorMessage),
        totalAttempts: attemptIndex,
    });

    // If headers already sent (partial stream), end with an error SSE event
    if (res.headersSent) {
        const errorEvent = `data: ${safeStringify({
            error: { message: String(finalErrorMessage), type: 'proxy_error' },
        })}\n\ndata: [DONE]\n\n`;
        res.write(errorEvent);
        res.end();
    } else {
        // Garantia final contra circularidade usando a versão segura de JSON.stringify se necessário via safeStringify ou sanitização já feita
        res.status(finalStatus).json(errorData);
    }
});

// Listener global para evitar que o processo caia por erros de JSON ou de Promises não capturadas em provedores
process.on('unhandledRejection', (reason, promise) => {
    logger.error({ reason: safeStringify(reason) }, '🛑 Unhandled Rejection at Promise');
});

// ─── GET /v1/models ──────────────────────────────────────────

app.get('/v1/models', (req, res) => {
    const routes = getModelRoutes();
    const models = routes.map((r, i) => ({
        id: r.prefix === '*' ? `default → ${r.provider}` : r.prefix,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: r.provider,
    }));

    res.json({
        object: 'list',
        data: models,
    });
});

// ─── GET /health ─────────────────────────────────────────────

app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        uptime: process.uptime(),
        queues: getQueueStatus(),
        routes: getModelRoutes(),
    });
});

// ─── Start Server ────────────────────────────────────────────

const PORT = CONFIG.server.port;
const HOST = CONFIG.server.host;

app.listen(PORT, HOST, () => {
    logger.info(`
╔══════════════════════════════════════════════════════╗
║                                                      ║
║   🚀 ProxyHub running on http://${HOST}:${PORT}        ║
║                                                      ║
║   OpenAI Base URL: http://localhost:${PORT}/v1         ║
║   Health:          http://localhost:${PORT}/health      ║
║                                                      ║
╚══════════════════════════════════════════════════════╝
  `);
    logger.info({ routes: getModelRoutes() }, 'Model routes loaded');
});

export default app;
