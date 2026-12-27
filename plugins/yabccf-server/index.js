const el = (tag, style, text) => Object.assign(document.createElement(tag), { textContent: text ?? '' }, { style });
const gb = (bytes) => (bytes >= 1e9 ? `${(bytes / 2 ** 30).toFixed(1)} ГБ` : `${Math.round(bytes / 2 ** 20)} МБ`);

export function mount(root, api) {
    const box = el('div', 'height:100%;overflow:auto;padding:12px;font-size:14px;display:flex;flex-direction:column;gap:12px;box-sizing:border-box', 'Загружаю…');
    root.append(box);
    const bar = (label, used, total, text) => {
        const item = el('div', 'display:flex;flex-direction:column;gap:4px');
        const head = el('div', 'display:flex;justify-content:space-between;gap:8px');
        head.append(el('span', '', label), el('span', 'opacity:.7', text ?? `${gb(used)} из ${gb(total)}`));
        const track = el('div', 'height:6px;border-radius:3px;background:#8883;overflow:hidden');
        const share = total ? Math.min(used / total, 1) : 0;
        track.append(el('div', `height:100%;width:${share * 100}%;background:${share > 0.9 ? '#e5484d' : '#4f8cff'}`));
        item.append(head, track);
        return item;
    };
    const show = (s) => {
        const chats = el('div', 'display:flex;flex-direction:column;gap:6px');
        chats.append(el('div', 'font-weight:600', `Запущенные чаты: ${s.chats.length}`), ...s.chats.map((c) => {
            const row = el('div', 'display:flex;gap:8px;align-items:center;border:1px solid #8883;border-radius:8px;padding:8px 10px');
            const name = el('div', 'flex:1;min-width:0');
            name.append(el('div', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap', c.title), el('div', 'font-size:12px;opacity:.65;overflow-wrap:anywhere', c.cwd));
            const button = el('button', 'border:1px solid #8884;border-radius:6px;background:transparent;color:inherit;padding:4px 10px;cursor:pointer', 'Стоп');
            button.addEventListener('click', () => { if (confirm(`Остановить «${c.title}»? Текущий ответ прервётся.`)) api.rpc('POST', 'stop', { pid: c.pid }).then(show, failed); });
            row.append(name, el('span', 'white-space:nowrap', gb(c.rss)), button);
            return row;
        }));
        box.replaceChildren(
            bar('Память', s.memory.total - s.memory.free, s.memory.total),
            bar('Swap', s.swap.total - s.swap.free, s.swap.total),
            bar('Диск', s.disk.total - s.disk.free, s.disk.total),
            bar('Процессор', s.load, s.cores, `нагрузка ${s.load.toFixed(1)} на ${s.cores} ядр.`),
            chats,
        );
    };
    const failed = (e) => box.replaceChildren(el('div', 'color:#e5484d', `Не получилось: ${e.message}`));
    const load = () => api.rpc('GET', 'stats').then(show, failed);
    load();
    root._timer = setInterval(load, 5000);
}

export function unmount(root) {
    clearInterval(root._timer);
    root.replaceChildren();
}
