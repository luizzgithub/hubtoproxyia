import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOG_FILE = path.join(__dirname, '..', 'logs', 'tool-usage.json');

// In-memory state
let toolData = {
    availableTools: {},
    usedTools: {}
};

// Ensure directory and load existing
async function init() {
    try {
        await fs.mkdir(path.dirname(LOG_FILE), { recursive: true });
        const data = await fs.readFile(LOG_FILE, 'utf8');
        toolData = JSON.parse(data);
    } catch (err) {
        // File doesn't exist or invalid JSON, start fresh
    }
}
init();

let saveTimeout = null;
function scheduleSave() {
    if (saveTimeout) clearTimeout(saveTimeout);
    saveTimeout = setTimeout(async () => {
        try {
            await fs.writeFile(LOG_FILE, JSON.stringify(toolData, null, 2), 'utf8');
        } catch (err) {
            console.error('Failed to save tool usage:', err);
        }
    }, 5000); // 5 seconds debounce
}

/**
 * Captures descriptions of tools made available by the IDE.
 */
export function captureTools(body) {
    if (!body || !Array.isArray(body.tools)) return;

    let updated = false;
    const now = new Date().toISOString();

    for (const tool of body.tools) {
        if (tool.type === 'function' && tool.function && tool.function.name) {
            const name = tool.function.name;
            if (!toolData.availableTools[name]) {
                toolData.availableTools[name] = {
                    description: tool.function.description || '',
                    firstSeen: now,
                    lastSeen: now,
                    parameters: tool.function.parameters
                };
                updated = true;
            } else {
                toolData.availableTools[name].lastSeen = now;
                // Update description if changed
                if (tool.function.description) {
                    toolData.availableTools[name].description = tool.function.description;
                }
                // Update params
                toolData.availableTools[name].parameters = tool.function.parameters;
                updated = true;
            }
        }
    }

    if (updated) scheduleSave();
}

import { CONFIG } from './config.js';

/**
 * Common parameter name errors by LLMs.
 */
/**
 * Predefined aliases for common required parameters in code tools.
 */
const PARAM_ALIASES = {
    'filepath': ['path', 'filePath', 'file_path', 'filename', 'file'],
    'content': ['code', 'text'],
    'changes': ['diff', 'patch']
};

/**
 * Corrects common parameter errors in tool calls and fixes protocol mismatches.
 * @param {Array} toolCalls - Array of tool call objects from the LLM.
 * @returns {{ toolCalls: Array, fixesRecord: Array }} The corrected tool calls and the telemetry of fixes.
 */
export function applyToolFixes(toolCalls) {
    let fixesRecord = [];
    if (!CONFIG.toolCallFixEnabled || !Array.isArray(toolCalls)) return { toolCalls, fixesRecord };

    for (let i = 0; i < toolCalls.length; i++) {
        const call = toolCalls[i];
        const initialSnapshot = JSON.stringify(call);
        const appliedFixes = [];

        // 1. Handle root-level name/arguments (Qwen/GLM common issue)
        if (!call.function && (call.name || call.arguments)) {
            call.type = call.type || 'function';
            call.function = {
                name: call.name || 'unknown_tool',
                arguments: call.arguments || '{}'
            };
            delete call.name;
            delete call.arguments;
            appliedFixes.push("root-to-function");
        }

        // 2. Ensure ID exists
        if (!call.id) {
            call.id = `call_${Date.now()}_${i}`;
            appliedFixes.push("added-missing-id");
        }

        if (call.type === 'function' && call.function) {
            let args = call.function.arguments;

            // 3. Ensure 'arguments' is a JSON string, not a plain object
            if (typeof args === 'object' && args !== null) {
                try {
                    args = JSON.stringify(args);
                    appliedFixes.push("object-to-string");
                } catch (e) {
                    args = "{}";
                }
            }

            if (typeof args === 'string') {
                try {
                    let parsedArgs = JSON.parse(args || '{}');
                    let updated = false;

                    const toolName = call.function.name;
                    const schema = toolName ? toolData.availableTools[toolName]?.parameters : null;
                    const requiredParams = schema && Array.isArray(schema.required) ? schema.required : [];
                    const allParams = schema && schema.properties ? Object.keys(schema.properties) : [];

                    // 4. Schema-driven alias correction
                    for (const [official, officialAliases] of Object.entries(PARAM_ALIASES)) {
                        if (!schema || allParams.includes(official) || requiredParams.includes(official)) {
                            if (parsedArgs[official] === undefined) {
                                for (const alias of officialAliases) {
                                    if (parsedArgs[alias] !== undefined) {
                                        parsedArgs[official] = parsedArgs[alias];
                                        delete parsedArgs[alias];
                                        updated = true;
                                        appliedFixes.push(`alias-${alias}-to-${official}`);
                                        break;
                                    }
                                }
                            }
                        }
                    }

                    // 5. Schema-driven required parameters filling
                    if (requiredParams.length > 0) {
                        for (const req of requiredParams) {
                            if (parsedArgs[req] === undefined) {
                                parsedArgs[req] = ""; // default empty value to prevent schema validation failures in IDE
                                updated = true;
                                appliedFixes.push(`filled-required-${req}`);
                            }
                        }
                    }

                    if (updated || typeof call.function.arguments !== 'string') {
                        call.function.arguments = JSON.stringify(parsedArgs);
                    }
                } catch (e) {
                    // Fallback to strict stringify if parsing fails but it's an object somehow
                    if (typeof call.function.arguments !== 'string') {
                        try {
                            call.function.arguments = JSON.stringify(call.function.arguments || {});
                            appliedFixes.push("object-to-string-fallback");
                        } catch (err) {
                            call.function.arguments = "{}";
                        }
                    }
                }
            }
        }

        if (appliedFixes.length > 0) {
            fixesRecord.push({
                index: i,
                toolName: call.function?.name || 'unknown',
                originalContent: initialSnapshot,
                appliedFixes
            });
        }
    }
    return { toolCalls, fixesRecord };
}

/**
 * Injects rules into the system prompt to force the correct tool call format.
 */
export function injectToolInstructions(body) {
    if (!CONFIG.toolCallFixEnabled) return body;
    if (!body || !Array.isArray(body.tools) || body.tools.length === 0) return body;
    if (!Array.isArray(body.messages)) return body;

    const sysInstruction = `When calling tools you MUST respond with:\n{\n "tool_calls": [{\n   "type": "function",\n   "function": {\n     "name": "tool_name",\n     "arguments": "{\\"param\\":\\"value\\"}"\n   }\n }]\n}`;

    const newBody = { ...body, messages: [...body.messages] };
    const sysIdx = newBody.messages.findIndex(m => m.role === 'system');

    if (sysIdx >= 0) {
        newBody.messages[sysIdx] = {
            ...newBody.messages[sysIdx],
            content: newBody.messages[sysIdx].content + '\n\n' + sysInstruction
        };
    } else {
        newBody.messages.unshift({ role: 'system', content: sysInstruction });
    }

    return newBody;
}

/**
 * Captures tool usage effectively made by the LLM by examining message history.
 */
export function captureToolUsage(messages) {
    if (!Array.isArray(messages)) return;

    let updated = false;
    const now = new Date().toISOString();

    for (const msg of messages) {
        if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
            // Apply fixes before capturing usage (to record corrected version)
            const { toolCalls: fixedCalls } = applyToolFixes(msg.tool_calls);
            msg.tool_calls = fixedCalls;

            for (const call of msg.tool_calls) {
                if (call.type === 'function' && call.function && call.function.name) {
                    const name = call.function.name;
                    if (!toolData.usedTools[name]) {
                        toolData.usedTools[name] = { count: 0, lastUsed: now, seenIds: [] };
                    }

                    // Duplicate prevention based on tool_call id
                    if (call.id && !toolData.usedTools[name].seenIds.includes(call.id)) {
                        toolData.usedTools[name].count++;
                        toolData.usedTools[name].lastUsed = now;
                        toolData.usedTools[name].seenIds.push(call.id);

                        // Keep array size manageable
                        if (toolData.usedTools[name].seenIds.length > 2000) {
                            toolData.usedTools[name].seenIds.shift();
                        }
                        updated = true;
                    }
                }
            }
        }
    }

    if (updated) scheduleSave();
}
