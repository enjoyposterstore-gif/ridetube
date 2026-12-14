'use strict';
const crypto = require('crypto');

// A session samples at most five saved words. Review mistakes first, then unseen words,
// then the least recently answered. Shuffle ties so a new dictionary gets a varied first round.
module.exports = function practicePage(o) {
    let deck = [], index = 0, right = 0, card = null, finished = false, saved = true;
    function action(name) {
        if (!card) return;
        if (!o.send({ cmd: 'practice', action: name, round: card.round })) card.stage = 'error';
        o.redraw();
    }
    function end() {
        if (card) action('end');
        deck = []; card = null; finished = false; index = 0; right = 0;
    }
    function next() {
        if (card) action('end');
        if (index >= deck.length) { finished = true; card = null; o.redraw(); return; }
        const entry = deck[index++];
        card = { round: crypto.randomBytes(8).toString('hex'), entry, stage: 'speaking', counted: false };
        if (!o.send({ cmd: 'practice', action: 'start', round: card.round, word: entry.word, text: entry.text })) card.stage = 'error';
        o.redraw();
    }
    function start() {
        end();
        const rank = (e) => e.known === false ? 0 : e.known === true ? 2 : 1;
        deck = o.words().map((e) => ({ e, tie: Math.random() }))
            .sort((a, b) => rank(a.e) - rank(b.e) || (a.e.reviewed || 0) - (b.e.reviewed || 0) || a.tie - b.tie)
            .slice(0, 5).map((row) => row.e);
        if (deck.length) next();
    }
    function update(m) {
        if (!card || m.round !== card.round) return;
        card.stage = m.stage; card.note = m.note; card.heard = m.heard;
        if (typeof m.correct === 'boolean' && !card.counted) {
            card.counted = true; card.correct = m.correct;
            if (m.correct) right++;
            saved = o.mark(card.entry.word, m.correct);
        }
        o.redraw();
    }
    function wheel(dir) {
        if (!card) return;
        if (dir === 'prev' && (card.stage === 'ready' || card.stage === 'result')) return action('repeat');
        if (dir === 'next' && card.stage === 'ready') return action('record');
        if (dir === 'next' && card.stage === 'result') next();
    }
    const notes = { key: 'Проверьте ключ Gemini в Phone remote.', quota: 'Квота Gemini исчерпана.',
        sound: 'Озвучка недоступна. Можно повторить или продолжить.',
        mic: 'Микрофон MGU недоступен. Ответьте через Phone remote.',
        grade: 'Не удалось проверить ответ. Попробуйте ещё раз.',
        unclear: 'Gemini не разобрал ответ. Попробуйте ещё раз.', unavailable: 'Служба тренировки недоступна.' };
    function draw(line, button) {
        if (!card) {
            if (finished) {
                line('Раунд завершён', 110, 32);
                line('Верно ' + right + ' из ' + deck.length, 178, 44);
            } else {
                line('Переведите на русский', 115, 36);
                line('До пяти слов из словаря. Слова с ошибками вернутся первыми.', 170, 24);
                line('Ответьте голосом. Запись начнётся по нажатию и уйдёт в Gemini.', 212, 24);
            }
            if (!o.words().length) line('Сначала сохраните слово в Learn English.', 282, 24);
            else if (!o.available()) line('Обновите службу RideTube и подключите Gemini.', 282, 24);
            else if (!o.hasKey()) line('Добавьте ключ Gemini в Phone remote.', 282, 24);
            else button('start', finished ? 'Ещё один раунд' : 'Начать раунд', 0, 278, start);
            if (o.hasRemote()) button('remote', 'Подключить телефон', 0, 350, o.openRemote);
            return;
        }
        line('Слово ' + index + ' из ' + deck.length, 98, 23);
        line(card.entry.word, 154, 44);
        const stages = { speaking: 'Gemini озвучивает…', ready: 'Как это по-русски?', recording: 'Слушаю ответ · 6 секунд',
            grading: 'Gemini проверяет ответ…', error: 'Не удалось начать тренировку.' };
        line(card.counted ? (card.correct ? 'Верно' : 'На повторение') + '  ·  ' + card.entry.text : stages[card.stage] || '', 206, 29);
        if (card.heard) line('Ваш ответ — ' + card.heard, 247, 22);
        if (card.note) line(notes[card.note] || 'Попробуйте ещё раз.', 281, 21);
        if (card.counted && !saved) line('Оценка доступна только в этом раунде. Память недоступна.', 308, 20);
        if (card.stage === 'ready') {
            button('record', 'Ответить голосом', 0, 332, () => action('record'));
            button('repeat', 'Повторить', 1, 332, () => action('repeat'));
            button('reveal', 'Не знаю', 2, 332, () => action('reveal'));
        } else if (card.stage === 'result') {
            button('next', index === deck.length ? 'Итоги' : 'Следующее слово', 0, 332, next);
            button('repeat', 'Повторить перевод', 1, 332, () => action('repeat'));
        } else if (card.stage === 'error') button('start', 'Начать заново', 0, 332, start);
        line('На руле   ← повторить     → ответить или продолжить', 432, 21);
    }
    return { draw, update, end, wheel, active: () => !!card };
};
