const el = (tag, style, text) => Object.assign(document.createElement(tag), { textContent: text ?? '' }, { style });

export function mount(root, api) {
    const box = el('div', 'height:100%;overflow:auto;padding:12px;font-size:14px;display:flex;flex-direction:column;gap:8px;box-sizing:border-box');
    root.append(box);
    const load = () => {
        box.replaceChildren(el('div', 'opacity:.65', 'Проверяю репозитории…'));
        api.rpc('GET', 'report').then(({ scanned, dirty }) => {
            const again = el('button', 'align-self:flex-start;border:1px solid #8884;border-radius:6px;background:transparent;color:inherit;padding:4px 10px;cursor:pointer', 'Проверить ещё раз');
            again.addEventListener('click', load);
            box.replaceChildren(el('div', 'opacity:.65', dirty.length ? `Не всё в Git: ${dirty.length} из ${scanned}` : `Всё в Git (${scanned} репозиториев).`), ...dirty.map((r) => {
                const card = el('div', 'border:1px solid #8883;border-radius:8px;padding:8px 10px');
                const what = r.error || [r.changed && `не закоммичено файлов: ${r.changed}`, r.remote && r.unpushed && `не запушено коммитов: ${r.unpushed}`].filter(Boolean).join(' · ');
                card.append(el('div', 'overflow-wrap:anywhere', r.dir), el('div', 'font-size:12px;opacity:.65', [r.branch, what].filter(Boolean).join(' — ')));
                return card;
            }), again);
        }, (e) => box.replaceChildren(el('div', 'color:#e5484d', `Не получилось: ${e.message}`)));
    };
    load();
}

export function unmount(root) {
    root.replaceChildren();
}
