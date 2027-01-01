const el = (tag, style, text) => Object.assign(document.createElement(tag), { textContent: text ?? '' }, { style });

export function mount(root, api) {
    const box = el('div', 'height:100%;overflow:auto;padding:12px;font-size:14px;display:flex;flex-direction:column;gap:6px;box-sizing:border-box', 'Загружаю…');
    root.append(box);
    const load = () => api.rpc('GET', 'ports').then((ports) => box.replaceChildren(...(ports.length ? ports.map((p) => {
        const card = el('div', 'border:1px solid #8883;border-radius:8px;padding:8px 10px');
        const head = el('div', 'display:flex;justify-content:space-between;gap:8px');
        head.append(el('span', 'font-weight:600', String(p.port)), el('span', 'font-size:12px;opacity:.65', p.local ? 'только внутри' : 'открыт наружу из контейнера'));
        card.append(head, el('div', 'font-size:12px;opacity:.65;overflow-wrap:anywhere', p.command || 'процесс другого пользователя'));
        return card;
    }) : [el('div', 'opacity:.65', 'Никто ничего не слушает.')])), (e) => box.replaceChildren(el('div', 'color:#e5484d', `Не получилось: ${e.message}`)));
    load();
    root._timer = setInterval(load, 10000);
}

export function unmount(root) {
    clearInterval(root._timer);
    root.replaceChildren();
}
