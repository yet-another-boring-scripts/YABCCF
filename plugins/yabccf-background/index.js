const el = (tag, style, text) => Object.assign(document.createElement(tag), { textContent: text ?? '' }, { style });
const age = (s) => (s >= 3600 ? `${Math.floor(s / 3600)} ч ${Math.floor((s % 3600) / 60)} мин` : s >= 60 ? `${Math.floor(s / 60)} мин` : `${s} с`);

export function mount(root, api) {
    const box = el('div', 'height:100%;overflow:auto;padding:12px;font-size:14px;display:flex;flex-direction:column;gap:8px;box-sizing:border-box', 'Загружаю…');
    root.append(box);
    const failed = (e) => box.replaceChildren(el('div', 'color:#e5484d', `Не получилось: ${e.message}`));
    const show = (tasks) => box.replaceChildren(...(tasks.length ? tasks.map((t) => {
        const card = el('div', 'border:1px solid #8883;border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:6px');
        const head = el('div', 'display:flex;gap:8px;align-items:center');
        const button = el('button', 'border:1px solid #8884;border-radius:6px;background:transparent;color:inherit;padding:4px 10px;cursor:pointer', 'Стоп');
        button.addEventListener('click', () => { if (confirm(`Остановить команду в чате «${t.chat}»?`)) api.rpc('POST', 'stop', { pid: t.pid }).then(show, failed); });
        head.append(el('div', 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', t.chat), el('span', 'opacity:.65;white-space:nowrap', age(t.seconds)), button);
        card.append(head, el('pre', 'margin:0;font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:96px;overflow:auto;opacity:.8', t.command));
        return card;
    }) : [el('div', 'opacity:.65', 'Сейчас ни один чат не держит команд.')]));
    const load = () => api.rpc('GET', 'tasks').then(show, failed);
    load();
    root._timer = setInterval(load, 5000);
}

export function unmount(root) {
    clearInterval(root._timer);
    root.replaceChildren();
}
