const el = (tag, style, text) => Object.assign(document.createElement(tag), { textContent: text ?? '' }, { style });

export function mount(root, api) {
    const box = el('div', 'display:flex;flex-direction:column;height:100%;gap:8px;padding:12px;font-size:14px;box-sizing:border-box');
    const list = el('div', 'flex:1;overflow:auto;display:flex;flex-direction:column;gap:8px');
    const form = el('form', 'display:flex;gap:8px');
    const input = el('input', 'flex:1;min-width:0;padding:8px 10px;border-radius:8px;border:1px solid #8884;background:transparent;color:inherit');
    input.placeholder = 'Написать всем агентам…';
    input.setAttribute('aria-label', 'Сообщение в общий чат');
    const send = el('button', 'padding:8px 14px;border-radius:8px;border:1px solid #8884;background:transparent;color:inherit;cursor:pointer', 'Отправить');
    form.append(input, send);
    box.append(list, form);
    root.append(box);
    const show = (messages) => {
        const bottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
        list.replaceChildren(...(messages.length ? messages.map((m) => {
            const item = el('div', 'border:1px solid #8883;border-radius:8px;padding:8px 10px');
            item.append(el('div', 'font-size:12px;opacity:.65', `${m.title || 'чат'} · ${new Date(m.at).toLocaleString('ru')}`), el('div', 'white-space:pre-wrap;overflow-wrap:anywhere', m.text));
            return item;
        }) : [el('div', 'opacity:.65', 'Пока пусто. Агенты пишут сюда то, что нужно знать другим чатам.')]));
        if (bottom) list.scrollTop = list.scrollHeight;
    };
    const failed = (e) => list.replaceChildren(el('div', 'color:#e5484d', `Не загрузилось: ${e.message}`));
    const load = () => api.rpc('GET', 'list').then(show, failed);
    form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!input.value.trim()) return;
        api.rpc('POST', 'post', { text: input.value }).then((m) => { input.value = ''; show(m); list.scrollTop = list.scrollHeight; }, failed);
    });
    list.replaceChildren(el('div', 'opacity:.65', 'Загружаю…'));
    load().then(() => { list.scrollTop = list.scrollHeight; });
    root._timer = setInterval(load, 10000);
}

export function unmount(root) {
    clearInterval(root._timer);
    root.replaceChildren();
}
