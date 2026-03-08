import test from 'node:test';
import assert from 'node:assert';
import { resolveProvider, getAutoChain, getModelRoutes } from '../src/router.js';
import { CONFIG } from '../src/config.js';

test('Model Router Validation', async (t) => {

    await t.test('should resolve models to correct providers based on prefix', () => {
        const testCases = [
            { model: 'glm-4', expectedProvider: 'zai' },
            { model: 'qwen-turbo', expectedProvider: 'alibaba' },
            { model: 'MiniMax-text', expectedProvider: 'alibaba' },
            { model: 'openai/gpt-4', expectedProvider: 'openrouter' },
            { model: 'gpt-oss:llama3', expectedProvider: 'ollama' }
        ];

        for (const { model, expectedProvider } of testCases) {
            const result = resolveProvider(model);
            assert.strictEqual(result.providerName, expectedProvider, `Model ${model} should route to ${expectedProvider}`);
        }
    });

    await t.test('should fallback to default provider for unknown models', () => {
        const result = resolveProvider('unknown-model-xyz');
        assert.strictEqual(result.providerName, CONFIG.defaultProvider, 'Should fallback to default provider');
    });

    await t.test('should handle AUTO model correctly for different tiers', () => {
        const tiers = ['small', 'medium', 'large'];

        for (const tier of tiers) {
            const result = resolveProvider('auto', tier);
            assert.strictEqual(result.isAuto, true, `AUTO model for tier ${tier} should return isAuto: true`);
            assert.ok(Array.isArray(result.chain), `AUTO model for tier ${tier} should return a chain array`);
            assert.ok(result.chain.length > 0, `AUTO model for tier ${tier} should have at least one provider in chain`);

            // Validate each item in the chain
            for (const item of result.chain) {
                assert.ok(item.provider, 'Chain item should have a provider');
                assert.ok(item.providerName, 'Chain item should have a providerName');
                assert.ok(item.model, 'Chain item should have a model');

                // Extra validation for models in chains (LLM names)
                if (item.providerName === 'zai') {
                    assert.ok(item.model.startsWith('glm'), `ZAI model should start with glm: ${item.model}`);
                }
                if (item.providerName === 'alibaba') {
                    assert.ok(item.model.startsWith('qwen'), `Alibaba model should start with qwen: ${item.model}`);
                }
            }
        }
    });

    await t.test('should list all configured routes', () => {
        const routes = getModelRoutes();
        assert.ok(Array.isArray(routes), 'getModelRoutes should return an array');
        assert.ok(routes.some(r => r.prefix === '*'), 'Should have a default catch-all route');
    });
});
