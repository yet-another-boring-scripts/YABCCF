// English for the messages the site gets from the bot and from its own listener (they are written in Russian where they are thrown).
// An unknown message stays as it is, so a new Russian text never breaks anything; it just shows in Russian until it is added here.
const EXACT = {
    'Слишком часто': 'Too many requests',
    'Слишком много попыток, подожди минуту': 'Too many attempts, wait a minute',
    'Нужен JSON': 'JSON is required',
    'Вход устарел, нажми «Войти через GitHub» ещё раз': 'The sign-in has expired, press “Sign in with GitHub” again',
    'Ключ не найден. Возьми его у бота командой /key (или выпусти новый: /newkey).': 'Key not found. Get it from the bot with /key (or issue a new one: /newkey).',
    'Ключ не найден': 'Key not found',
    'Не указан товар': 'No product given',
    'Не получилось создать счёт, попробуй позже': 'Could not create the invoice, try again later',
    'Вход не получился: вернись на сайт и нажми кнопку ещё раз': 'The sign-in failed: go back to the site and press the button again',
    'GitHub отменил вход': 'GitHub cancelled the sign-in',
    'GitHub сейчас не отвечает, попробуй чуть позже': 'GitHub is not answering now, try again a bit later',
    'GitHub не подтвердил вход, нажми кнопку ещё раз': 'GitHub did not confirm the sign-in, press the button again',
    'Новые аккаунты сейчас не выдаются, попробуй попозже': 'New accounts are not being issued now, try again later',
    'Нужен личный аккаунт GitHub, не организация': 'A personal GitHub account is required, not an organization',
    'Набор закрыт: ключи закончились': 'Sign-up is closed: the keys have run out',
    'Сначала возьми ключ в боте: /key': 'First get a key in the bot: /key',
    'Этот аккаунт GitHub уже привязан к другому Telegram': 'This GitHub account is already linked to another Telegram',
    'Этот аккаунт GitHub уже получил ключ': 'This GitHub account has already received a key',
    'Такого пакета токенов нет': 'There is no such token pack',
    'Не тот товар': 'Wrong product',
    'На твоём тире чекина нет': 'There is no check-in on your tier',
    'Сегодня чекин уже был, новый откроется в 00:00 UTC': 'You have already checked in today, the next one opens at 00:00 UTC',
    'Вход только через GitHub: нажми «Войти через GitHub»': 'Sign-in is through GitHub only: press “Sign in with GitHub”',
    'Логин GitHub выглядит неверно': 'The GitHub login looks wrong',
    'Задача устарела, обнови страницу': 'The task has expired, reload the page',
    'Проверка не пройдена': 'The check was not passed',
    'Такого аккаунта на GitHub нет': 'There is no such account on GitHub',
    'Ссылка для привязки устарела или уже использована: возьми новую (в боте /github или на сайте «Привязать GitHub»)': 'The linking link has expired or was already used: take a new one (in the bot with /github or on the site with “Link GitHub”)',
    'GitHub привязать нельзя: он уже привязан или вход через GitHub выключен': 'GitHub cannot be linked: it is already linked or the GitHub sign-in is off',
    'Бонус за ключи сейчас выключен': 'The bonus for keys is off at the moment',
    'Ключ выглядит неверно': 'The key looks wrong',
    'Этот ключ уже сдан': 'This key was already handed in',
    'Сегодня ключей уже хватит, приходи завтра': 'Enough keys for today, come back tomorrow',
    'Такого провайдера нет в списке': 'There is no such provider in the list',
    'Этот ключ уже в пуле': 'This key is already in the pool',
    'Сервер сейчас не отвечает, попробуй позже': 'The server does not answer now, try again later',
    'Провайдер не принял ключ': 'The provider did not accept the key',
    'Не удалось проверить ключ, попробуй позже': 'Could not check the key, try again later',
    'Telegram уже привязан': 'Telegram is already linked',
    'Оплата в рублях скоро появится': 'Payment in roubles is coming soon',
    'Слишком много неоплаченных счетов, подожди час': 'Too many unpaid invoices, wait an hour',
    'GitHub уже привязан': 'GitHub is already linked',
    'Аккаунт с сайта объединён с твоим Telegram': 'The site account is merged with your Telegram',
};
const PATTERNS = [
    [/^Всего можно (\d+) дополнительных запросов, у тебя уже (\d+)$/, (m) => `At most ${m[1]} extra parallel requests are possible, you already have ${m[2]}`],
    [/^Аккаунту (\S+) меньше (\d+) месяцев \(создан ([^)]+)\); подойдёт с (.+)$/, (m) => `The account ${m[1]} is younger than ${m[2]} months (created ${m[3]}); it will qualify from ${m[4]}`],
    [/^К этому Telegram уже привязан другой GitHub \((.+)\)$/, (m) => `Another GitHub is already linked to this Telegram (${m[1]})`],
    [/^GitHub (\S+) привязан(?:: \+(.+) токенов)?$/, (m) => `GitHub ${m[1]} is linked${m[2] ? `: +${m[2]} tokens` : ''}`],
];

export function english(message) {
    const text = String(message ?? '');
    if (EXACT[text]) return EXACT[text];
    for (const [pattern, make] of PATTERNS) {
        const found = pattern.exec(text);
        if (found) return make(found);
    }
    return text;
}
