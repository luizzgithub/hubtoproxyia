import { CONFIG } from '../src/config.js';
import { getAutoChain, resolveProvider, getModelRoutes } from '../src/router.js';

/**
 * Script for validating LLM model names across all providers.
 * Checks against naming conventions to ensure consistency in the project.
 */

const VALIDATION_RULES = {
    zai: {
        pattern: /^(glm-|chatglm-)/i,
        description: 'Z.ai models should start with glm- or chatglm-'
    },
    alibaba: {
        pattern: /^(qwen|MiniMax)/i,
        description: 'Alibaba (DashScope) models should start with qwen or MiniMax'
    },
    ollama: {
        pattern: /^[a-z0-9.:-]+$/i,
        description: 'Ollama models should use lowercase, numbers, dots, colons or hyphens'
    },
    openrouter: {
        pattern: /^[a-z0-9-]+(\/[a-z0-9-]+)?$/i,
        description: 'OpenRouter models should follow provider/model-name or simple name format'
    }
};

function validateModel(providerName, model) {
    const rule = VALIDATION_RULES[providerName];
    if (!rule) return { valid: true, message: 'No specific rule for this provider' };

    // Check if the model name conforms to the provider's pattern
    const isValid = rule.pattern.test(model);
    return {
        valid: isValid,
        message: isValid ? 'OK' : `Invalid: ${rule.description}`
    };
}

function runValidation() {
    console.log('===========================================================');
    console.log('            LLM Model Name Validation Report             ');
    console.log('===========================================================\n');

    // 1. Validate Models in AUTO Chains
    console.log('[1/2] Checking AUTO Chains (src/router.js)...');
    ['small', 'medium', 'large'].forEach(tier => {
        console.log(`\n  --- Tier: ${tier.toUpperCase()} ---`);
        const chain = getAutoChain(tier);
        chain.forEach(item => {
            const result = validateModel(item.providerName, item.model);
            const status = result.valid ? '✅ [OK]  ' : '❌ [FAIL]';
            console.log(`  ${status} Provider: ${item.providerName.padEnd(12)} Model: ${item.model.padEnd(20)} | ${result.message}`);
        });
    });

    // 2. Validate Configured Routes
    console.log('\n[2/2] Checking Configured Routes (Prefixes)...');
    const routes = getModelRoutes();
    routes.forEach(route => {
        if (route.prefix === '*') {
            console.log(`\n  Default Provider: ${route.provider}`);
            return;
        }

        const result = validateModel(route.provider, route.prefix);
        const status = result.valid ? '✅ [OK]  ' : '⚠️ [WARN]';
        console.log(`  ${status} Prefix: ${route.prefix.padEnd(15)} → Provider: ${route.provider.padEnd(12)} | ${result.message}`);
    });

    console.log('\n===========================================================');
    console.log('                 Validation Complete                      ');
    console.log('===========================================================');
}

runValidation();
