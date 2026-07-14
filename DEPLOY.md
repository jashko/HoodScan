# DEPLOY.md — вывод HoodScan в интернет

Репозиторий уже инициализирован и закоммичен локально. Ниже — что делаешь ты (у меня нет твоих аккаунтов и платёжки), с точными командами.

## 1. GitHub (5 минут)

Создай пустой репозиторий на github.com (кнопка New → имя `hoodscan` → Private или Public → без README). Затем из папки проекта:

```bash
git remote add origin git@github.com:ТВОЙ_ЛОГИН/hoodscan.git
git push -u origin main
```

(или через HTTPS: `git remote add origin https://github.com/ТВОЙ_ЛОГИН/hoodscan.git`)

Если стоит GitHub CLI — ещё проще: `gh repo create hoodscan --private --source=. --push`

## 2. Хостинг — рекомендация

Приложению нужен **постоянно работающий Node-процесс** (индексер слушает сеть 24/7), поэтому serverless (Vercel/Netlify) НЕ подходит.

**Вариант А — Railway (railway.app), рекомендую для старта.**
Подключаешь GitHub-репо → Railway сам видит package.json → в Settings задаёшь Start Command `npm run build && npm start` → вкладка Variables: перенеси значения из `.env.example`. ~$5/мес, деплой при каждом git push, ноль администрирования. Аналог: Render.com (Background Worker + Web, есть free-тариф с засыпанием — для прода бери платный).

**Вариант Б — VPS Hetzner CX22 (~€4/мес), дешевле и своё.**
Ubuntu 24 → `apt install nodejs npm git` → клонируешь репо → `.env` → `npm run build` → запускаешь через systemd/pm2 (`pm2 start dist/src/main.js --name hoodscan`), сверху Cloudflare (бесплатный SSL + защита).

## 3. Домен

Имя проекта: **HoodScan**. Проверь по порядку на Namecheap / Cloudflare Registrar (~$10–30/год):

1. `hoodscan.io` — основной кандидат
2. `hoodscan.xyz` — дешёвый крипто-стандарт
3. `hoodscan.app` / `hoodscan.fun` — запасные

⚠️ **Юридическое**: не бери домены со словом `robinhood` — это торговая марка Robinhood Markets, отберут через UDRP. «Hood» в составе слова — общепринятая практика в экосистеме (сам чейн зовут hoodchain), но дисклеймер «Not affiliated with Robinhood Markets» уже стоит в футере сайта и должен остаться. Запасное полностью нейтральное имя, если захочешь перестраховаться: **FeatherScan** (перо — логотип самого чейна).

DNS: домен → Cloudflare (бесплатно) → A-запись на IP VPS или CNAME на Railway-домен. SSL включится автоматически.

## 4. Ключи и аккаунты (только ты можешь)

| Что | Где | Зачем |
|---|---|---|
| Alchemy API key | dashboard.alchemy.com → app на Robinhood Chain (free) | стабильный RPC вместо rate-limited публичного |
| Telegram-бот | @BotFather → `/newbot` → токен; создай канал, добавь бота админом | алерты = главный канал роста |
| NPM_ADDRESS | Blockscout: robinhoodchain.blockscout.com, поиск «NonfungiblePositionManager» | точный LP-lock чек |
| KNOWN_LOCKERS | открой любую NOXA-транзакцию создания токена → куда ушёл LP-NFT | распознавание NOXA-локов |

Всё это вписывается в `.env` (шаблон — `.env.example`).

## 5. Проверка после деплоя

```bash
npm run smoke        # RPC жив, пулы ловятся
curl https://ТВОЙ_ДОМЕН/api/health
```

Открой сайт — в hero-блоке должны тикать цифры, в ленте появляться токены. Дальше — по PLAN.md (день 2+).

## Что я не могу сделать со своей стороны (нужен ты)

1. **Push на GitHub** — нет доступа к твоему аккаунту. Репо и коммит готовы, команды выше.
2. **Оплата** домена/хостинга/регистраций.
3. **Создание TG-бота** — BotFather привязан к твоему Telegram.
4. **Alchemy-ключ** — регистрация на твою почту.
5. Финальный `npm run smoke` на живой сети — из моей песочницы внешние RPC закрыты, у тебя пройдёт.
