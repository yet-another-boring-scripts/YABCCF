// "Bring Your Key" (the Telegram side): a person brings an endpoint and a key for one of our models to make the service steadier.
// The key lives on the server as a private custom model (/api/admin/byok); this file keeps only who brought what and its state:
//   alive    the last checks of the key passed (a check every config.byokEveryMs; 3 failures in a row, or a refused key, switch it off)
//   verified the owner checked that the model is the original; only then it joins the public pool
// Tier: alive and verified = 5, alive and not yet verified = 4 (temporary), otherwise the person's own tier.
import { createHash } from 'node:crypto';

const MAX_ENTRIES = 3;
const AUTO_TRIES = 3;
const FAILS_TO_DIE = 3;
const FORM_TIER = 0; // sessions.tier of an open "add a key" dialog (the application forms use 3 and 4)
const ASK = 'Which company trained you, and what is your exact model name and version? Answer in one sentence.';

export const byokTier = (store, id) => {
    const rows = store.all("SELECT verified FROM byok WHERE tg_id = ? AND status = 'active' AND alive = 1 AND (custom = 0 OR verified = 1)", id); // a model not in our list gives nothing until the owner allowed it
    return rows.some((row) => row.verified) ? 5 : rows.length ? 4 : 0;
};

export function createByok({ verifier, exclusive, log, config, store, api, tg, say, notify, now, esc, button, person, ensureAccount, settle, sync, queueTokens, isOwner, ownerId, TIERS, WEEK, menu, L = () => (ru) => ru }) {
    const publicName = (modelId) => modelId.replace(/#\d+$/, '');
    const names = () => [...new Set([config.modelId, ...config.extraModels, ...config.claudeModels].map(publicName))];
    const providerOf = (name) => (config.claudeModels.some((id) => publicName(id) === name) && ![config.modelId, ...config.extraModels].some((id) => publicName(id) === name) ? 'claude' : config.provider);
    const stateText = (row, t) => (!row.alive ? t('⚠️ не отвечает, тир отключён', '⚠️ not answering, the tier is off') : row.verified ? t('✅ проверен: тир 5', '✅ verified: tier 5') : t('⏳ на проверке: временный тир 4', '⏳ being checked: a temporary tier 4'));
    const form = (id, step, data) => store.run('INSERT INTO sessions (tg_id, tier, step, data) VALUES (?, ?, ?, ?) ON CONFLICT (tg_id) DO UPDATE SET tier = excluded.tier, step = excluded.step, data = excluded.data', id, FORM_TIER, step, JSON.stringify(data));
    const active = (id) => store.all("SELECT * FROM byok WHERE tg_id = ? AND status = 'active' ORDER BY id", id);
    const failure = ({ status, error }, t) => (status === 401 || status === 403 ? t('Эндпоинт не принял ключ.', 'The endpoint did not accept the key.') : status === 404 ? t('Эндпоинт не нашёл такую модель или адрес.', 'The endpoint did not find that model or address.') : status === 429 ? t('Эндпоинт ответил «слишком много запросов», попробуй позже.', 'The endpoint answered "too many requests", try later.')
        : error === 'timeout' ? t('Эндпоинт не ответил за 25 секунд.', 'The endpoint did not answer within 25 seconds.') : error ? t('Эндпоинт недоступен.', 'The endpoint is unavailable.') : t(`Эндпоинт ответил ошибкой ${status}.`, `The endpoint answered with error ${status}.`));

    async function command(p) {
        const t = L(p);
        const rows = active(p.tg_id);
        const lines = [t('🔌 <b>Bring Your Key</b>: подключи свой ключ к нашей модели, чтобы сервис работал стабильнее.', '🔌 <b>Bring Your Key</b>: connect your own key to our model to make the service steadier.'), '',
            t('Пока владелец не проверил, что модель оригинальная, у тебя временный тир 4. После проверки тир 5, пока ключ работает: перестал работать, и тир 5 отключается; заработал снова, и он возвращается.', 'Until the owner checks that the model is original, you have a temporary tier 4. After the check, tier 5 while the key works: if it stops working, tier 5 goes off; when it works again, the tier comes back.'), '',
            t('Твой ключ обслуживает только запросы к имени с суффиксом <code>:ABK</code> (Allow Bring Key), например <code>claude-haiku-5-5:ABK</code>: хозяин эндпоинта видит промпты, поэтому обычные имена на него не идут.', 'Your key serves only requests to the name with the suffix <code>:ABK</code> (Allow Bring Key), for example <code>claude-haiku-5-5:ABK</code>: the owner of the endpoint sees the prompts, so the usual names do not go to it.'), '',
            ...(rows.length ? rows.map((row) => `#${row.id} · <code>${esc(row.model)}</code> · ${esc(row.host)} · ${stateText(row, t)}`) : [t('Ключей пока нет.', 'No keys yet.')])];
        const keyboard = [...rows.map((row) => [button(t(`🗑 Убрать №${row.id}`, `🗑 Remove #${row.id}`), `byok:rm:${row.id}`)]), ...(rows.length < MAX_ENTRIES ? [[button(t('➕ Добавить ключ', '➕ Add a key'), 'byok:add')]] : [])];
        return say(p.tg_id, lines.join('\n'), keyboard.length ? keyboard : undefined);
    }

    async function begin(p) {
        const t = L(p);
        if (!ownerId()) return say(p.tg_id, t('Приём ключей пока не настроен, попробуй позже.', 'Keys are not accepted yet, try again later.'));
        if (active(p.tg_id).length >= MAX_ENTRIES) return say(p.tg_id, t(`Можно подключить до ${MAX_ENTRIES} ключей.`, `You can connect up to ${MAX_ENTRIES} keys.`));
        form(p.tg_id, 0, {});
        return say(p.tg_id, t('Шаг 1 из 4. Адрес эндпоинта, https, например <code>https://api.example.com/v1</code>. Отменить: /cancel', 'Step 1 of 4. The endpoint address, https, for example <code>https://api.example.com/v1</code>. Cancel: /cancel'));
    }

    const askModel = (p) => say(p.tg_id, L(p)('Шаг 2 из 4. Какую нашу модель заменяет твой ключ?', 'Step 2 of 4. Which of our models does your key stand for?'), [...names().reduce((rows, name, i) => { if (i % 2 === 0) rows.push([]); rows.at(-1).push(button(name, `byok:m:${i}`)); return rows; }, []), [button(L(p)('➕ Модель не из списка', '➕ A model not in the list'), 'byok:other')]]);
    const askKey = (p) => say(p.tg_id, L(p)('Шаг 4 из 4. Ключ. Сообщение с ним я сразу удалю, а сам ключ хранится только на сервере. Отменить: /cancel', 'Step 4 of 4. The key. I will delete the message with it at once, and the key itself is kept only on the server. Cancel: /cancel'));

    /** Text typed during the dialog (the model is picked by a button). */
    async function input(p, message, session) {
        const t = L(p);
        const data = JSON.parse(session.data);
        const text = (message.text ?? '').trim();
        if (session.step === 0) {
            if (!/^https:\/\/[^\s/]+\S*$/.test(text) || text.length > 300) return say(p.tg_id, t('Нужен адрес вида <code>https://api.example.com/v1</code>.', 'An address like <code>https://api.example.com/v1</code> is needed.'));
            form(p.tg_id, 1, { ...data, endpoint: text });
            return askModel(p);
        }
        if (session.step === 1) return say(p.tg_id, t('Выбери модель кнопкой выше или нажми /cancel.', 'Pick the model with a button above or press /cancel.'));
        if (session.step === 5) {
            if (!/^https?:\/\/[^\s/]+\S*$/.test(text) || text.length > 300) return say(p.tg_id, t('Нужна ссылка вида <code>https://…</code>: откуда ты взял модель.', 'A link like <code>https://…</code> is needed: where you got the model.'));
            form(p.tg_id, 2, { ...data, source: text });
            return say(p.tg_id, t('Как эта модель называется у эндпоинта? Это же будет её имя у нас. Напиши название без пробелов.', 'What is this model called at the endpoint? It will be its name here too. Write the name without spaces.'));
        }
        if (session.step === 2) {
            if (!/^\S{1,200}$/.test(text)) return say(p.tg_id, t('Нужно название модели без пробелов.', 'A model name without spaces is needed.'));
            if (data.custom && (!/^[\w.-]{1,100}$/.test(text) || names().includes(text))) return say(p.tg_id, t('Имя: латиница, цифры, точка, дефис, до 100 знаков, и такой модели ещё нет в нашем списке (она есть? выбери её кнопкой).', 'The name: latin letters, digits, dot, dash, up to 100 characters, and it is not in our list yet (it is? pick it with its button).'));
            form(p.tg_id, 3, { ...data, ...(data.custom ? { model: text } : {}), upstream: text });
            return askKey(p);
        }
        tg('deleteMessage', { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
        return submit(p, data, text);
    }

    /** A model not in our list: nothing is granted until the owner has looked at where the key comes from. */
    async function custom(p, id, data) {
        const t = L(p);
        await say(p.tg_id, t('Ключ работает ✅ Модель отправлена владельцу: он проверит по твоей ссылке, что там можно взять ключ. Если всё в порядке, провайдер попадёт в белый список и ты получишь тир 5, пока ключ работает. Ключи: /byok', 'The key works ✅ The model was sent to the owner: they check through your link that a key can be taken there. If all is well the provider joins the whitelist and you get tier 5 while the key works. Keys: /byok'));
        if (ownerId()) await notify(ownerId(), `🆕 Модель не из списка №${id} от ${esc(p.username ? `@${p.username}` : p.tg_id)}: <code>${esc(data.model)}</code> · ${esc(new URL(data.endpoint).hostname)}\nОткуда: ${esc(data.source)}\nМожно ли там взять ключ? Проверь по ссылке: «Разрешить» добавит провайдера в белый список.`, [[button('✅ Разрешить', `byok:ok:${id}`), button('❌ Отклонить', `byok:no:${id}`)], [button('🤖 Спросить модель', `byok:ask:${id}`)]]);
    }

    async function submit(p, data, key) {
        const t = L(p);
        store.run('DELETE FROM sessions WHERE tg_id = ?', p.tg_id);
        if (!/^\S{8,500}$/.test(key)) return say(p.tg_id, t('Ключ выглядит неверно. Начни заново: /byok', 'The key looks wrong. Start again: /byok'));
        if (data.custom && !data.source) return say(p.tg_id, t('Без ссылки, откуда ты взял модель, она не принимается. Заново: /byok', 'Without a link to where you got the model it is not accepted. Again: /byok'));
        const hash = createHash('sha256').update(key).digest('hex');
        if (store.one("SELECT 1 FROM byok WHERE key_hash = ? AND status != 'removed'", hash)) return say(p.tg_id, t('Этот ключ уже подключён.', 'This key is already connected.'));
        await say(p.tg_id, t('Проверяю ключ…', 'Checking the key…'));
        const provider = providerOf(data.model);
        let result;
        try { result = await api('POST', '/byok', { provider, name: data.model, baseUrl: data.endpoint, apiKey: key, upstreamId: data.upstream }); }
        catch (error) { return say(p.tg_id, t(`Не получилось: ${esc(error.message)}. Заново: /byok`, `It did not work: ${esc(error.message)}. Again: /byok`)); }
        if (!result.ok) return say(p.tg_id, t(`${failure(result, t)} Ключ не сохранён. Заново: /byok`, `${failure(result, t)} The key was not saved. Again: /byok`));
        const id = Number(store.run('INSERT INTO byok (tg_id, record_id, model, host, key_hash, created, checked, custom, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', p.tg_id, result.recordId, data.model, new URL(data.endpoint).hostname, hash, now(), now(), data.custom ? 1 : 0, data.source ?? null).lastInsertRowid);
        if (data.custom) return custom(p, id, data);
        await ensureAccount(person(p.tg_id));
        // The first time only: the temporary tier 4 brings the tokens of tier 4 (weekly_next stays empty until a person has had any weekly refill).
        if (p.base_tier < 4 && person(p.tg_id).weekly_next === null) {
            queueTokens(p.tg_id, { floor: TIERS[4].weekly });
            store.run('UPDATE people SET weekly_next = ? WHERE tg_id = ?', now() + WEEK, p.tg_id);
        }
        await settle(p.tg_id).catch(() => {}); // the tick retries what failed
        await say(p.tg_id, t('Ключ работает ✅ Временный тир 4 включён. Сейчас модель проверится на оригинальность автоматически, и ты получишь тир 5 (пока ключ работает). Ключи: /byok', 'The key works ✅ The temporary tier 4 is on. The model is now checked for originality automatically, and you will get tier 5 (while the key works). Keys: /byok'), menu);
        void autoCheck(id).catch((error) => log?.error?.(`byok check ${id}: ${error.message}`));
    }

    /** Buttons of a person: add, pick the model, same name, remove. */
    async function callback(p, action, arg) {
        if (action === 'add') return begin(p);
        const session = store.one('SELECT * FROM sessions WHERE tg_id = ?', p.tg_id);
        const open = session?.tier === FORM_TIER ? session : null;
        if (action === 'm' && open?.step === 1) {
            const model = names()[Number(arg)];
            if (!model) return;
            form(p.tg_id, 2, { ...JSON.parse(open.data), model });
            const t = L(p);
            return say(p.tg_id, t('Шаг 3 из 4. Как эта модель называется у твоего эндпоинта? Напиши название или нажми кнопку.', 'Step 3 of 4. What is this model called at your endpoint? Write the name or press the button.'), [[button(t(`Так же: ${model}`, `The same: ${model}`), 'byok:same')]]);
        }
        if (action === 'other' && open?.step === 1) {
            form(p.tg_id, 5, { ...JSON.parse(open.data), custom: true });
            return say(p.tg_id, L(p)('Откуда ты взял эту модель и ключ? Пришли ссылку (страница, где её берут или регистрируются). <b>Без этого модель не принимается.</b> Владелец проверит, что там правда можно взять ключ, и тогда добавит провайдера в белый список. Отменить: /cancel', 'Where did you get this model and key? Send a link (the page where it is taken or where one registers). <b>Without it the model is not accepted.</b> The owner checks that a key can really be taken there, and then adds the provider to the whitelist. Cancel: /cancel'));
        }
        if (action === 'same' && open?.step === 2) {
            const data = JSON.parse(open.data);
            form(p.tg_id, 3, { ...data, upstream: data.model });
            return askKey(p);
        }
        if (action === 'rm') {
            const row = store.one("SELECT * FROM byok WHERE id = ? AND tg_id = ? AND status = 'active'", Number(arg), p.tg_id);
            if (!row) return;
            await api('DELETE', `/byok/${row.record_id}`).catch((error) => { if (error.status !== 404) throw error; });
            store.run("UPDATE byok SET status = 'removed' WHERE id = ?", row.id);
            await settle(p.tg_id).catch(() => {});
            return say(p.tg_id, L(p)(`Ключ №${row.id} убран. Твой тир: /me`, `Key #${row.id} was removed. Your tier: /me`), menu);
        }
    }

    /** The owner's buttons under a new key: original, fake, ask the model who it is. */
    async function decide(query, verdict, id) {
        const answer = (text) => tg('answerCallbackQuery', { callback_query_id: query.id, text });
        if (!isOwner(query.from.id)) return answer('Решает владелец.');
        const row = store.one("SELECT * FROM byok WHERE id = ? AND status = 'active'", id);
        if (!row) return answer('Этот ключ уже решён или убран.');
        if (verdict === 'ask') {
            const reply = await api('POST', `/byok/${row.record_id}/probe`, { prompt: ASK }).catch((error) => ({ ok: false, text: error.message }));
            await answer(reply.ok ? 'Ответ ниже' : 'Не ответил');
            return say(query.from.id, `№${id}: ${reply.ok ? esc(reply.text) || '(пусто)' : 'не ответил'}`);
        }
        if (verdict === 'ok') {
            if (row.verified) return answer('Уже проверен.');
            await accept(row);
            return answer('Проверен');
        }
        await reject(row);
        return answer('Отклонён, ключ удалён');
    }

    async function accept(row) {
        if (row.alive) await api('PATCH', `/byok/${row.record_id}`, { live: true, public: Boolean(row.custom) });
        store.run('UPDATE byok SET verified = 1 WHERE id = ?', row.id);
        if (row.custom) { // the provider is allowed: it is in the pool now, and the page the person named is where others register for the bonus (/reg) unless the owner set a link of their own
            const refs = (() => { try { return JSON.parse(store.kv.get('donate:refs') ?? '{}'); } catch { return {}; } })();
            if (!refs[row.host] && row.source) store.kv.set('donate:refs', JSON.stringify({ ...refs, [row.host]: row.source }));
            return notify(row.tg_id, L(row)(`Модель <code>${esc(row.model)}</code> разрешена ✅ Провайдер в белом списке, у тебя тир 5, пока ключ работает. Спасибо!`, `The model <code>${esc(row.model)}</code> is allowed ✅ The provider is whitelisted and you have tier 5 while the key works. Thank you!`));
        }
        await settle(row.tg_id).catch(() => {});
        return notify(row.tg_id, L(row)(`Ключ №${row.id} проверен ✅ У тебя тир 5, пока он работает. Он отвечает на запросы к <code>${esc(row.model)}:ABK</code>. Спасибо за стабильность!`, `Key #${row.id} is verified ✅ You have tier 5 while it works. It answers requests to <code>${esc(row.model)}:ABK</code>. Thanks for the stability!`), menu);
    }

    async function reject(row) {
        await api('DELETE', `/byok/${row.record_id}`).catch((error) => { if (error.status !== 404) throw error; });
        store.run("UPDATE byok SET status = 'rejected' WHERE id = ?", row.id);
        await settle(row.tg_id).catch(() => {});
        return notify(row.tg_id, L(row)(`Ключ №${row.id} не прошёл проверку на оригинальность и отключён. Временный тир 4 по нему снят.`, `Key #${row.id} did not pass the originality check and was switched off. The temporary tier 4 it gave is gone.`), menu);
    }

    /** The automatic check of a person's key (the same one the pool gets every day): original -> tier 5, fake -> removed; no answer or no reference model -> stays on the temporary tier 4, tried 3 times. */
    const checking = new Set();
    async function autoCheck(id) {
        if (checking.has(id)) return;
        checking.add(id);
        try { await autoCheckOnce(id); }
        finally { checking.delete(id); }
    }
    async function autoCheckOnce(id) {
        const row = store.one("SELECT * FROM byok WHERE id = ? AND status = 'active' AND verified = 0 AND alive = 1", id);
        const tries = Number(store.kv.get(`byok:auto:${id}`) ?? 0);
        if (!row || tries >= AUTO_TRIES) return;
        const record = { provider: providerOf(row.model), recordId: row.record_id, modelId: row.model, name: row.model };
        if (!verifier.hasReference(record)) return store.kv.set(`byok:auto:${id}`, AUTO_TRIES);
        store.kv.set(`byok:auto:${id}`, tries + 1);
        const result = await verifier.check(record);
        const fresh = () => store.one("SELECT * FROM byok WHERE id = ? AND status = 'active' AND verified = 0", id); // the person may have removed it meanwhile
        if (result.status === 'ok') return exclusive(async () => { const now = fresh(); if (now) await accept(now); });
        if (result.status === 'fail') return exclusive(async () => { const now = fresh(); if (now) await reject(now); });
    }

    /** Every config.byokEveryMs: one request with each key. `each` is the tick's one-row-at-a-time runner. */
    const tick = async (each) => {
        for (const row of store.all("SELECT id FROM byok WHERE status = 'active' AND verified = 0 AND alive = 1")) if (!checking.has(row.id)) void autoCheck(row.id).catch((error) => log?.error?.(`byok check ${row.id}: ${error.message}`)); // long: never under the lock
        return probes(each);
    };
    const probes = (each) => each(store.all("SELECT * FROM byok WHERE status = 'active' AND checked <= ?", now() - config.byokEveryMs), async (row) => {
        store.run('UPDATE byok SET checked = ? WHERE id = ?', now(), row.id);
        const result = await api('POST', `/byok/${row.record_id}/probe`).catch((error) => { if (error.status === 404) return { ok: false, status: 404 }; throw error; }); // a server that does not answer is not counted against the key
        if (result.ok) {
            store.run('UPDATE byok SET fails = 0 WHERE id = ?', row.id);
            if (row.alive) return;
            if (row.verified) await api('PATCH', `/byok/${row.record_id}`, { live: true, public: Boolean(row.custom) });
            store.run('UPDATE byok SET alive = 1 WHERE id = ?', row.id);
            await sync(row.tg_id);
            return notify(row.tg_id, L(row)(`Ключ №${row.id} снова работает: ${row.verified ? 'тир 5 вернулся' : 'временный тир 4 вернулся'}.`, `Key #${row.id} works again: ${row.verified ? 'tier 5 is back' : 'the temporary tier 4 is back'}.`));
        }
        const fails = row.fails + 1;
        const dies = row.alive && (fails >= FAILS_TO_DIE || result.status === 401 || result.status === 403);
        if (dies && row.verified) await api('PATCH', `/byok/${row.record_id}`, { live: false }); // out of the pool first: a record that fails keeps failing real requests
        store.run('UPDATE byok SET fails = ?, alive = ? WHERE id = ?', fails, dies ? 0 : row.alive, row.id);
        if (!dies) return;
        await sync(row.tg_id);
        const t = L(row);
        return notify(row.tg_id, t(`Ключ №${row.id} перестал работать (${failure(result, t)}). ${row.verified ? 'Тир 5 отключён' : 'Временный тир 4 снят'}; как только ключ заработает, он включится сам. Ключи: /byok`, `Key #${row.id} stopped working (${failure(result, t)}). ${row.verified ? 'Tier 5 is off' : 'The temporary tier 4 is gone'}; as soon as the key works, it turns on by itself. Keys: /byok`));
    });

    return { command, callback, input, decide, tick, FORM_TIER };
}
