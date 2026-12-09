// What the website sells and for how much (roubles). One place, so the page, the order and the payment agree.
//  - tokens: a flat price per billion; a pack of UNLIMITED_AT is the unlimited tier for the paid days
//  - slots (+1 request at once): each next slot a person owns is cheaper, up to SLOT_MAX in all; the page shows only the total, never the ladder
export const BILLION = 1_000_000_000;
export const UNLIMITED_AT = 5 * BILLION;
export const SLOT_MAX = 30;
export const TOKEN_STEP = BILLION / 2; // the smallest pack and the step between packs

export const DEFAULT_PACK_RUB = 200; // for UNLIMITED_AT tokens
export const DEFAULT_ULTRA_RUB = 550; // "Ultra": the unlimited pack + ULTRA_SLOTS more slots + the premium models
export const ULTRA_SLOTS = 5;
export const DEFAULT_LADDER = [100, 75, 50, 45, 40, 35, 30]; // price of the 1st, 2nd, ... slot; the last one repeats

export function createPricing({ packRub = DEFAULT_PACK_RUB, ladder = DEFAULT_LADDER, ultraRub = DEFAULT_ULTRA_RUB } = {}) {
    const slotPrice = (n) => ladder[Math.min(n, ladder.length) - 1];
    return {
        packRub, ultraRub, ultraSlots: ULTRA_SLOTS, slotMax: SLOT_MAX, unlimitedAt: UNLIMITED_AT, step: TOKEN_STEP, perBillion: packRub / (UNLIMITED_AT / BILLION),
        /** Roubles for `tokens` tokens; null when the amount is not a pack we sell (a multiple of the step, up to the unlimited pack). */
        tokens(tokens) {
            if (!Number.isInteger(tokens) || tokens < TOKEN_STEP || tokens > UNLIMITED_AT || tokens % TOKEN_STEP) return null;
            return Math.round((packRub * tokens) / UNLIMITED_AT);
        },
        /** Roubles for `count` more slots to a person who already owns `owned`; null when it does not fit in SLOT_MAX. */
        slots(owned, count) {
            if (!Number.isInteger(owned) || !Number.isInteger(count) || owned < 0 || count < 1 || owned + count > SLOT_MAX) return null;
            let total = 0;
            for (let n = owned + 1; n <= owned + count; n += 1) total += slotPrice(n);
            return total;
        },
        /** The price of the first slot: the only slot price the page names. */
        firstSlot: slotPrice(1),
    };
}

/** "unlimited" tokens or slots as the payment's product column keeps them: `tokens:<millions>` and `slot:<count>`. */
export const productOf = (kind, qty) => `${kind}:${qty}`;
export const parseProduct = (text) => {
    const hit = /^(tokens|slot|ultra):(\d{1,9})$/.exec(text ?? '');
    return hit ? { kind: hit[1], qty: Number(hit[2]) } : null;
};

/** Reads the prices from the environment (give the result to createPricing): SITE_PRICE_RUB (the unlimited pack), SITE_ULTRA_RUB and SITE_SLOT_LADDER ("100,75,50"). */
export function pricingFromEnv(env) {
    const rub = env.SITE_PRICE_RUB === undefined || env.SITE_PRICE_RUB === '' ? DEFAULT_PACK_RUB : Number(env.SITE_PRICE_RUB);
    if (!Number.isInteger(rub) || rub < 1) throw new Error('SITE_PRICE_RUB must be a whole number of roubles from 1');
    const ladder = (env.SITE_SLOT_LADDER || '').split(',').map((item) => item.trim()).filter(Boolean).map(Number);
    if (ladder.some((value) => !Number.isInteger(value) || value < 1)) throw new Error('SITE_SLOT_LADDER must be whole roubles, e.g. "100,75,50"');
    const ultra = env.SITE_ULTRA_RUB === undefined || env.SITE_ULTRA_RUB === '' ? DEFAULT_ULTRA_RUB : Number(env.SITE_ULTRA_RUB);
    if (!Number.isInteger(ultra) || ultra < 1) throw new Error('SITE_ULTRA_RUB must be a whole number of roubles from 1');
    return { packRub: rub, ultraRub: ultra, ladder: ladder.length ? ladder : DEFAULT_LADDER }; // plain data: the bot clones its config
}
