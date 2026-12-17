# FunPay → Telegram бот и Mini App

Автономный помощник продавца на FunPay: мгновенные уведомления в Telegram, ручные и AI-ответы в чаты, автонапоминания, автоподнятие лотов, генерация тикетов на плохие отзывы и полноценный Telegram Mini App.

## Что умеет

- 💬 **Уведомления о новых сообщениях** в чатах FunPay (включая фото/скрины) + кнопки прямо под сообщением:
  - **`✉️ Ответить`** — ответ своим текстом или готовым шаблоном;
  - **`🤖 Ответ ИИ`** — **принудительный ответ ИИ** (работает даже при активной ручной паузе, мьюте, ответе продавца или подключении поддержки/арбитража: анализирует всю переписку, заметки, скрины и сразу отвечает покупателю);
  - **`📝 Заметка`** — личная заметка по чату/заказу (ИИ учитывает её при ответах);
  - **`📱 В Mini App`** — открыть этот чат/заказ прямо в Telegram Mini App.
- 🤖 **AI-автоответчик покупателям** (`/ai on` / `/ai off`, проверка в песочнице `/aitest <текст>`):
  - работает бесплатно без ключей через Pollinations **или через свои ключи** (Groq, Google Gemini, OpenRouter, OpenAI, DeepSeek);
  - **анализ скриншотов** покупателя (`Vision`) перед ответом;
  - защита от флуда, оффтопа, контактов вне FunPay, prompt-инъекций и зацикливания; при споре/жалобе зовёт продавца.
- ⭐ **ИИ-тикеты на плохие отзывы (1–3★)**:
  - кнопка **`📝 ИИ-тикет на отзыв`** в Telegram и в Mini App (с возможностью указать акцент/пожелание и перегенерировать текст перед отправкой);
  - автоотправка жалоб на невалидные отзывы по таймеру (`REVIEW_TICKET_AUTO=1`), если покупатель молчит или нарушил правила.
- 📨 **Автоподтверждение зависших заказов**: напоминания покупателям и мульти-тикет в `support.funpay.com`, если заказ не подтверждён больше 24 часов.
- ⬆️ **Автоподнятие лотов** по кулдауну площадки, поиск аккаунтов (`/find`), управление ценами (`/lots`), статистика (`/stats`, `/top`), чёрный список (`/ban` / `/bans`).
- 📱 **Telegram Mini App** (`webapp_server.py` + `miniapp/`): чаты в реальном времени, заказы, лоты, автовыдача, тикеты на отзывы, заметки и аналитика.

---

## Быстрый старт (Windows / Linux / VPS)

### 1. Требования
- **Python 3.10+** (при установке на Windows отметьте галочку **Add Python to PATH**)
- Скачайте или склонируйте репозиторий:
  ```bash
  git clone https://github.com/RonnyM911/funpay-telegram-bot.git
  cd funpay-telegram-bot
  ```

### 2. Установка зависимостей
```bash
pip install -r requirements.txt
```

### 3. Создание `.env`
Скопируйте `.env.example` в `.env`:
- Windows PowerShell / CMD:
  ```cmd
  copy .env.example .env
  ```
- Linux / macOS:
  ```bash
  cp .env.example .env
  ```

Откройте `.env` и заполните **три обязательных поля**:

| Переменная | Где взять |
|---|---|
| `GOLDEN_KEY` | Откройте `funpay.com` → **F12** (DevTools) → **Application / Хранилище** → **Cookies** → `https://funpay.com` → значение cookie `golden_key` |
| `BOT_TOKEN` | Telegram → [@BotFather](https://t.me/BotFather) → `/newbot` → скопируйте токен вида `123456:AA...` |
| `TG_USER_ID` | Telegram → [@userinfobot](https://t.me/userinfobot) → ваш числовой ID (бот общается только с ним) |

> **Для РФ (если Telegram блокируется):**
> Запустите локальный [TgWsProxy](https://github.com/Flowseal/tg-ws-proxy) на `127.0.0.1:1443` (бот подхватит конфиг сам) **или** укажите рабочий MTProto-прокси в `TG_MTPROXY=host:port:secret`. VPN не требуется.

### 4. Настройка ИИ (рекомендуется)
По умолчанию в `.env.example` указан бесплатный `text.pollinations.ai` (имеет общий лимит с одного IP и не анализирует скриншоты так стабильно, как Gemini/Groq). Для быстрой работы в продакшене вставьте бесплатный ключ:
- **Google Gemini** (`GEMINI_API_KEY=...` — ключ в [Google AI Studio](https://aistudio.google.com/apikey)): используется для ИИ-тикетов на отзывы, анализа скриншотов (Vision) и как нейросеть;
- **Groq / OpenRouter / DeepSeek / OpenAI** (`LLM_API_URL`, `LLM_API_KEY`, `LLM_MODEL`): для мгновенных ответов в чате покупателям.
- Чтобы включить автоответчик сразу при старте, поставьте `LLM_ENABLED=1` (или включайте вручную в Telegram командой `/ai on`).

### 5. Первый запуск
1. Откройте своего нового бота в Telegram и нажмите **Start** (иначе бот не сможет первым прислать уведомление).
2. Запустите бота:
   - Windows: дважды кликните **`start.bat`** (остановка — **`stop.bat`**)
   - Linux / VPS / консоль:
     ```bash
     python bot.py
     ```
3. В Telegram придёт сообщение о запуске бота.

---

## Запуск Telegram Mini App (опционально)

Сам `bot.py` уже поднимает встроенный HTTP API (`webapp_server.py`) на порту `WEBAPP_PORT` (`20348`). Чтобы Telegram открывал Mini App по **HTTPS** (обязательное требование Telegram), статику и прокси из папки `miniapp/` можно бесплатно развернуть на **Railway**, **Vercel** или **Netlify**.

### Вариант на Railway / VPS (рекомендуется, без таймаутов 10с)
1. В `.env` вашего бота укажите:
   ```env
   WEBAPP_ENABLED=1
   WEBAPP_PORT=20348
   WEBAPP_PROXY_SECRET=придумайте_длинный_случайный_секрет
   ```
   Порт `WEBAPP_PORT` должен быть доступен извне на сервере, где крутится `bot.py`.
2. Создайте проект на **Railway** (или другом Node.js хостинге >= 20) с корневой директорией **`miniapp/`** (`npm start` → `node server.js`).
3. В переменных окружения этого Node.js сервиса задайте:
   - `BACKEND_URL` — адрес сервера с вашим ботом, например `http://ВАШ_IP:20348` (или `https://...` если перед ботом есть TLS);
   - `PROXY_SECRET` — то же значение, что и `WEBAPP_PROXY_SECRET` в `.env` бота.
4. Полученный HTTPS-домен прокси (вида `https://your-app.up.railway.app`) впишите в `.env` бота:
   ```env
   WEBAPP_URL=https://your-app.up.railway.app
   ```
5. Перезапустите `bot.py` — в меню бота появится кнопка **Mini App**, а проверка `https://your-app.up.railway.app/health` вернёт `{"ok": true, ...}`.

> Авторизация в Mini App защищена двойной проверкой: `X-Proxy-Secret` между прокси и ботом + криптографическая проверка подписи Telegram `initData` (`HMAC-SHA256`) строго для вашего `TG_USER_ID`.

---

## Команды в Telegram

| Команда | Что делает |
|---|---|
| `/start` | Главное меню и кнопки быстрого доступа |
| `/stats` | Баланс, заказы и выручка за сегодня / неделю |
| `/top` | Статистика продаж по серверам |
| `/lots` | Список лотов и массовое изменение цен |
| `/find` | Поиск аккаунта по нику, паролю или уровню |
| `/status` | Состояние бота, FunPay-аккаунта и AI |
| `/logs` | Последние записи из лога бота |
| `/presets` | Быстрые заготовки ответов |
| `/ai` / `/ai on` / `/ai off` | Статус и переключение AI-автоответчика |
| `/aitest <текст>` | Проверка ответа нейросети в песочнице (в FunPay не уходит) |
| `/rt` | Генерация и отправка ИИ-тикета на плохой отзыв |
| `/ban <ник>` / `/bans` / `/unban <ник>` | Чёрный список покупателей |
| `/cancel` | Отменить текущий ввод ответа/цены |

---

## Проверка и тесты

Для проверки логики бота без подключения к реальному FunPay:

```bash
python -m unittest test_blru_autolist.py test_reminders.py
python -m unittest test_support_inbox_alerts.ManualReviewAiTicketTests test_support_inbox_alerts.LiveAiReplyGuardsTests test_support_inbox_alerts.ForceAiButtonTests
```

---

## Безопасность

- Никому не передавайте файл **`.env`**, **`*.session`**, JSON-базы/кэши (`reminders.json`, `bans.json`, `notes.json`, `blru_accounts_db.json`, `orders_accounts_cache.json`) и `WEBAPP_PROXY_SECRET`. Все эти файлы уже добавлены в `.gitignore`.
- Не храните в коде личные ники, ключи или `golden_key`: для своей специфики магазина используйте переменные окружения `.env` (`LLM_SYSTEM_PROMPT`, `AI_SELLER_NAME`, `AI_REG_LOCATION`, `LOTS_FILTER`).
- Логи бота пишутся в `logs/bot.log`.
