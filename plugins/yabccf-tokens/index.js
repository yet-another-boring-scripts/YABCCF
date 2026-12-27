const el = (tag, style, text) => Object.assign(document.createElement(tag), { textContent: text ?? '' }, { style });
const short = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}М` : n >= 1e3 ? `${Math.round(n / 1e3)}К` : String(n));

function table(title, head, rows) {
    const wrap = el('div', 'overflow-x:auto');
    const t = el('table', 'width:100%;border-collapse:collapse');
    const line = (cells, tag, style) => {
        const tr = el('tr', 'border-bottom:1px solid #8883');
        tr.append(...cells.map((c, i) => el(tag, `padding:5px 8px;text-align:${i ? 'right' : 'left'};${i ? 'white-space:nowrap;' : 'max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'}${style}`, c)));
        return tr;
    };
    t.append(line(head, 'th', 'font-weight:600;opacity:.7'), ...rows.map((r) => line(r, 'td', '')));
    wrap.append(el('div', 'font-weight:600;margin-bottom:4px', title), t);
    return wrap;
}

export function mount(root, api) {
    const box = el('div', 'height:100%;overflow:auto;padding:12px;font-size:13px;display:flex;flex-direction:column;gap:16px;box-sizing:border-box', 'Считаю по логам за 7 дней…');
    root.append(box);
    api.rpc('GET', 'report').then(({ days, chats }) => {
        const nums = (r) => [String(r.replies), short(r.fresh), short(r.cached), short(r.out), short(Math.round((r.fresh + r.cached) / (r.replies || 1)))];
        const head = (first) => [first, 'Ответов', 'Новые', 'Из кэша', 'Вывод', 'Контекст в среднем'];
        box.replaceChildren(
            table('По дням', head('День'), days.map((d) => [d.day, ...nums(d)])),
            table('Самые дорогие чаты', head('Чат'), chats.map((c) => [c.title, ...nums(c)])),
            el('div', 'opacity:.65', 'Чем больше средний контекст, тем дороже каждый ответ: длинный чат выгоднее сжать или начать новый.'),
        );
    }, (e) => box.replaceChildren(el('div', 'color:#e5484d', `Не получилось: ${e.message}`)));
}

export function unmount(root) {
    root.replaceChildren();
}
