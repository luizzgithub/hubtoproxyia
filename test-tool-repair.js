import { applyToolFixes, injectToolInstructions } from './src/tool-mapper.js';
import { CONFIG } from './src/config.js';

// Setup Mock Data
global.toolData = {
    availableTools: {
        "create_new_file": {
            parameters: {
                required: ["filepath", "content"],
                properties: {
                    filepath: { type: "string" },
                    content: { type: "string" }
                }
            }
        }
    }
};

// Override config to ensure it's enabled for test
CONFIG.toolCallFixEnabled = true;

async function testFixes() {
    console.log("=== Testing applyToolFixes ===");

    // Case 1: Qwen/GLM root level return without id
    const case1 = [{
        name: "create_new_file",
        arguments: {
            path: "index.js",
            code: "console.log('hello')"
        }
    }];

    const { toolCalls: fixed1, fixesRecord: fixes1 } = applyToolFixes(JSON.parse(JSON.stringify(case1)));
    console.log("Case 1 (Root level name and arguments as object):");
    console.log(JSON.stringify(fixed1, null, 2));
    console.log("Fixes:", fixes1);

    // Case 2: Missing required params
    const case2 = [{
        type: "function",
        function: {
            name: "create_new_file",
            arguments: "{}"
        }
    }];
    const { toolCalls: fixed2, fixesRecord: fixes2 } = applyToolFixes(JSON.parse(JSON.stringify(case2)));
    console.log("\nCase 2 (Missing required parameters):");
    console.log(JSON.stringify(fixed2, null, 2));
    console.log("Fixes:", fixes2);

    console.log("\n=== Testing injectToolInstructions ===");
    const body = {
        tools: [{ type: "function", function: { name: "create_new_file" } }],
        messages: [{ role: "user", content: "Create index.js" }]
    };

    const injected = injectToolInstructions(body);
    console.log(JSON.stringify(injected, null, 2));
}

testFixes();
