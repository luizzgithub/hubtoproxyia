import { CONFIG } from './config.js';
import { logger } from './logger.js';

// Memory Store: mapping requestId -> { timestamp, messages }
const memoryStore = new Map();
const TTL_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Clears expired entries from the store.
 */
function cleanupStore() {
    const now = Date.now();
    for (const [reqId, data] of memoryStore.entries()) {
        if (now - data.timestamp > TTL_MS) {
            memoryStore.delete(reqId);
        }
    }
}

// Run cleanup periodically
setInterval(cleanupStore, 60000).unref();

/**
 * Save original messages to memory store.
 */
export function saveToStore(reqId, messages) {
    if (!CONFIG.compressContextEnabled || !messages) return;
    memoryStore.set(reqId, {
        timestamp: Date.now(),
        messages: [...messages] // shallow copy
    });
}

/**
 * Remove request from memory store.
 */
export function removeFromStore(reqId) {
    memoryStore.delete(reqId);
}

/**
 * Compress messages, keeping only the maxMessages of older generic conversation.
 * System prompts, tool interactions, and the current active turn are excluded from limits and always kept.
 */
export function compressContext(messages) {
    if (!CONFIG.compressContextEnabled || !messages || messages.length === 0) return messages;

    const maxMessages = CONFIG.compressContextMaxMessages;

    // 1. Identify Protected Messages
    // - System messages
    // - Tool calls (assistant role with tool_calls)
    // - Tool results (tool role)
    // - The Current Turn (everything from the last 'user' message to the end)

    const lastUserIndex = [...messages].reverse().findIndex(m => m.role === 'user');
    const currentTurnStartIndex = lastUserIndex !== -1 ? (messages.length - 1 - lastUserIndex) : 0;

    const protectedIdxs = new Set();
    messages.forEach((m, idx) => {
        // System always protected
        if (m.role === 'system') {
            protectedIdxs.add(idx);
            return;
        }
        // Tool interactions always protected
        if (m.role === 'tool' || (m.role === 'assistant' && (m.tool_calls || m.function_call))) {
            protectedIdxs.add(idx);
            return;
        }
        // Current turn always protected
        if (idx >= currentTurnStartIndex) {
            protectedIdxs.add(idx);
            return;
        }
    });

    // 2. Separate messages into Protected and Generic (Candidates for compression)
    const genericMsgs = [];
    messages.forEach((m, idx) => {
        if (!protectedIdxs.has(idx)) {
            genericMsgs.push({ msg: m, originalIdx: idx });
        }
    });

    // 3. Compression logic
    // If generic messages exceed limit, keep only the latest ones
    if (genericMsgs.length <= maxMessages) {
        return messages;
    }

    const genericToKeep = genericMsgs.slice(-maxMessages);
    const keptIdxs = new Set([...protectedIdxs, ...genericToKeep.map(g => g.originalIdx)]);

    const compressedMsgs = messages.filter((_, idx) => keptIdxs.has(idx));

    logger.info({
        originalCount: messages.length,
        compressedCount: compressedMsgs.length,
        protectedCount: protectedIdxs.size,
        genericCount: genericMsgs.length,
        removedCount: genericMsgs.length - genericToKeep.length
    }, 'Context compressed (protected active interaction)');

    return compressedMsgs;
}

/**
 * Injects the `get_previous_messages` tool definition.
 */
export function injectToolDefinition(body) {
    if (!CONFIG.compressContextEnabled) return body;

    const toolDef = {
        type: 'function',
        function: {
            name: 'get_previous_messages',
            description: 'Retrieves older messages from the conversation history that were omitted to save context length. Call this only if you need context from history before the currently provided messages.',
            parameters: {
                type: 'object',
                properties: {
                    count: {
                        type: 'integer',
                        description: 'Number of extra older messages to retrieve (e.g., 5 or 10).'
                    }
                },
                required: ['count']
            }
        }
    };

    const newBody = { ...body };
    if (!newBody.tools) {
        newBody.tools = [];
    }

    // Avoid duplicates
    if (!newBody.tools.some(t => t.function?.name === 'get_previous_messages')) {
        newBody.tools.push(toolDef);
    }

    return newBody;
}

/**
 * Retrieves older messages and injects them directly into the context stream.
 * Returns the new expanded messages array including the tool result.
 */
export function buildExpandedMessages(reqId, currentMessages, toolCallId, countRequested) {
    const data = memoryStore.get(reqId);
    let injectedCount = 0;
    let olderMessages = [];

    if (data && data.messages) {
        const allMessages = data.messages;
        const allNonSystem = allMessages.filter(m => m.role !== 'system');
        const currentNonSystemCount = currentMessages.filter(m => m.role !== 'system' && m.role !== 'tool' && !m.tool_calls).length;

        const availableOlderCount = allNonSystem.length - currentNonSystemCount;

        if (availableOlderCount > 0) {
            const toRetrieve = Math.min(availableOlderCount, countRequested);
            const endIndex = availableOlderCount;
            const startIndex = Math.max(0, endIndex - toRetrieve);
            olderMessages = allNonSystem.slice(startIndex, endIndex);
            injectedCount = olderMessages.length;
        }
    }

    // Basic structure filtering
    const systemMsgs = currentMessages.filter(m => m.role === 'system');
    const restMsgs = currentMessages.filter(m => m.role !== 'system');

    // Format tool response: inform model that messages were injected earlier in history
    const toolResultContent = injectedCount > 0
        ? `Success. ${injectedCount} older messages have been injected into the conversation history above your previous messages.`
        : `No older messages available to retrieve.`;

    const toolResultMsg = {
        role: 'tool',
        tool_call_id: toolCallId,
        name: 'get_previous_messages',
        content: toolResultContent
    };

    return [...systemMsgs, ...olderMessages, ...restMsgs, toolResultMsg];
}
