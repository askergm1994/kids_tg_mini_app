# Новогоднее расследование

Детская викторина в виде Telegram Mini App. Ребёнок слушает Снеговичка и нажимает на картинку.

- `index.html` — игра (движок шагов: стикер с голосом, кружок, выбор картинки).
- `quiz.json` — сценарий: вопросы, шаги, файлы, номер правильной картинки (с нуля).
- `media/` — картинки, голоса и видео.

Прогресс ребёнка хранится в Telegram CloudStorage (или в браузере, если открыто не в Telegram).

## Источники картинок
- `media/q3/tree.png`, `cactus.png`, `palm.png` — [Fluent Emoji](https://github.com/microsoft/fluentui-emoji) от Microsoft, лицензия MIT.
