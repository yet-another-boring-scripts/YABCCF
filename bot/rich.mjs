// Telegram rich messages (Bot API 10): the bot writes plain "legacy" HTML (<b>, <code>, <a>, newlines, "• " lines); this turns it into rich HTML
// (paragraphs, lists) and sends it with sendRichMessage. Anything Telegram refuses falls back to the old sendMessage, so a screen is never lost.

/** Legacy HTML (b/code/a with \n and "• " bullets) -> rich HTML blocks. */
export function legacyToRich(text) {
    const blocks = String(text).split(/\n{2,}/).map((part) => {
        const lines = part.split('\n');
        const out = [];
        let items = [];
        const flush = () => { if (items.length) out.push(`<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`); items = []; };
        let para = [];
        const endPara = () => { if (para.length) out.push(`<p>${para.join('<br>')}</p>`); para = []; };
        for (const line of lines) {
            if (/^[•·] /.test(line)) { endPara(); items.push(line.slice(2)); }
            else { flush(); para.push(line); }
        }
        flush(); endPara();
        return out.join('');
    });
    return blocks.join('');
}

/** Does the text of an error mean "this bot or client cannot do rich messages" (so the plain message is the right answer)? */
export const richRefused = (error) => error?.code === 400 || error?.code === 404 || error?.code === 501;

/** A table: rows of cells (strings of rich HTML), with a header row. */
export const table = (head, rows) => `<table bordered striped compact><tr>${head.map((cell) => `<th>${cell}</th>`).join('')}</tr>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</table>`;
