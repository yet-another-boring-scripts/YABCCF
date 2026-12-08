import assert from 'node:assert/strict';
import test from 'node:test';
import { BILLION, SLOT_MAX, createPricing, parseProduct, pricingFromEnv, productOf } from '../bot/pricing.mjs';

test('pricing: tokens are 200 roubles per 5 billion (5 billion is the unlimited pack), only whole half-billion packs are sold', () => {
    const p = createPricing();
    assert.deepEqual([BILLION / 2, BILLION, 2 * BILLION, 5 * BILLION].map((tokens) => p.tokens(tokens)), [20, 40, 80, 200]);
    assert.equal(p.perBillion, 40);
    for (const bad of [0, BILLION / 4, 5.5 * BILLION, 6 * BILLION, 1.5, '1000000000', null]) assert.equal(p.tokens(bad), null);
});

test('pricing: every slot a person already owns makes the next one cheaper (100, 75, 50, 45, 40, 35, then 30), 30 slots at most', () => {
    const p = createPricing();
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 20].map((owned) => p.slots(owned, 1)), [100, 75, 50, 45, 40, 35, 30, 30, 30]);
    assert.equal(p.slots(0, 3), 225);
    assert.equal(p.slots(0, SLOT_MAX), 100 + 75 + 50 + 45 + 40 + 35 + 24 * 30);
    assert.equal(p.slots(0, 2) + p.slots(2, 3), p.slots(0, 5)); // buying in parts costs the same as buying at once
    for (const [owned, count] of [[0, 31], [29, 2], [30, 1], [0, 0], [0, 1.5], [-1, 1]]) assert.equal(p.slots(owned, count), null);
    assert.equal(p.firstSlot, 100);
});

test('pricing: the environment sets the pack price and the ladder; the product column round-trips', () => {
    assert.deepEqual(pricingFromEnv({}).ladder, [100, 75, 50, 45, 40, 35, 30]);
    const custom = createPricing(pricingFromEnv({ SITE_PRICE_RUB: '300', SITE_SLOT_LADDER: '80, 60' }));
    assert.deepEqual([custom.tokens(5 * BILLION), custom.slots(0, 3)], [300, 200]); // the last price repeats
    assert.throws(() => pricingFromEnv({ SITE_PRICE_RUB: '0' }), /SITE_PRICE_RUB/);
    assert.throws(() => pricingFromEnv({ SITE_SLOT_LADDER: '100,x' }), /SITE_SLOT_LADDER/);
    assert.deepEqual(parseProduct(productOf('slot', 3)), { kind: 'slot', qty: 3 });
    assert.deepEqual(parseProduct('tokens:1500'), { kind: 'tokens', qty: 1500 });
    for (const bad of ['unlimited', 'slot', 'slot:', 'slot:-1', 'gift:2', null]) assert.equal(parseProduct(bad), null);
});
