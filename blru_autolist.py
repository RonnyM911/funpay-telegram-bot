# -*- coding: utf-8 -*-
"""
24/7 автовыставление аккаунтов BlRu (Black Russia) на FunPay.

Возможности:
- Хранение очереди аккаунтов, статусов (ready / on_sale / sold / refunded / paused)
  и настроек цен (единая базовая цена + индивидуальная цена на аккаунт) в JSON.
- Синхронизация от ПК-клиента BlRu (POST /api/blru/sync) без сброса уже проданных
  или выставленных лотов.
- При покупке (NEW_ORDER / sweep / reconcile): фиксация продажи в БД, проверка по
  живому FunPay (/lots/1442/trade), принудительное удаление пустого лота (deleted=1)
  и ПОВТОРНАЯ проверка исчезновения лота перед публикацией следующего аккаунта.
- Форматирование лота совместимо с BlRu (templates.py + servers.py).
"""

from __future__ import annotations

import datetime
import json
import logging
import os
import re
import secrets as _secrets
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

from bs4 import BeautifulSoup

log = logging.getLogger("funpay-blru")

BLACK_RUSSIA_NODE_ID = 1442
BLACK_RUSSIA_GAME_ID = 126
DEFAULT_BASE_PRICE = 30
DEFAULT_TARGET_SLOTS = 20
DEFAULT_WEALTH_TIERS: list[dict[str, int]] = [
    {"min_k": 0, "price": 19},
    {"min_k": 100, "price": 21},
    {"min_k": 350, "price": 22},
    {"min_k": 550, "price": 24},
]

DEFAULT_LOT_TEMPLATE = """🔑 ДАННЫЕ АККАУНТА / ACCOUNT DATA
👤 Ник: {login} | 🔑 Пароль: {password} | 🌐 Сервер: {server}

🟢 РУССКАЯ ВЕРСИЯ / RUSSIAN VERSION
📝 КРАТКОЕ ОПИСАНИЕ
🔥 {server} | {level} УРОВЕНЬ | БЕЗ ПРИВЯЗОК | {bonuses} | {main_stat} 🔥

📋 ПОДРОБНОЕ ОПИСАНИЕ:
⚡ АВТОВЫДАЧА! Аккаунт выдается мгновенно после оплаты! ⚡

🎮 Характеристики аккаунта для Black Russia:
🔹 Сервер: {server}
🔹 Уровень: {level}
🔹 Баланс: {money}
🔹 Имущество: {property}
🔹 Бонусы и рулетка (/donat): {bonuses}
🔐 Привязки: ПОЛНОСТЬЮ ОТСУТСТВУЮТ (почта, VK, TG не привязаны).

📌 ПРАВИЛА ПОКУПКИ (ОБЯЗАТЕЛЬНО ПРОЧИТАТЬ):
Для возврата или замены ОБЯЗАТЕЛЬНА непрерывная видеозапись экрана.
Включите запись ДО покупки, совершите оплату, скопируйте и сразу введите данные в игру.
Замена/возврат возможны только если пароль не подходит или аккаунт неактивен.
Если вы ошиблись сервером, передумали или нашли аккаунт лучше, возврата нет.
Продавец не несет ответственности за действия на аккаунте после успешного входа.

💖 После проверки подтвердите заказ и оставьте отзыв. Удачной игры! 💖

💬 СООБЩЕНИЕ ПОКУПАТЕЛЮ ПОСЛЕ ОПЛАТЫ:
🎉 Спасибо за покупку! Данные от твоего аккаунта отправлены ниже.
💎 Валюта и опыт с аккаунта лежат в добыче — проверь их сразу после входа. Если добычи нет — напиши в чат, разберёмся.
✅ После успешного входа и проверки аккаунта, пожалуйста, не забудь подтвердить заказ и оставить отзыв. Приятной игры!

🔵 АНГЛИЙСКАЯ ВЕРСИЯ / ENGLISH VERSION
📝 SHORT DESCRIPTION
🔥 {server} | LEVEL {level} | NO LINKS | {bonuses} | {main_stat} 🔥

📋 DETAILED DESCRIPTION:
⚡ AUTO DELIVERY! The account is delivered instantly after payment! ⚡

🎮 Account specs for Black Russia:
🔹 Server: {server}
🔹 Level: {level}
🔹 Balance: {money}
🔹 Property: {property}
🔹 Bonuses & Inventory (/donat): {bonuses}
🔐 Account links: COMPLETELY ABSENT (Email, VK, TG are not linked).

📌 PURCHASE RULES (MUST READ):
A continuous screen recording is REQUIRED for any return or replacement.
Start recording BEFORE purchase, complete the payment, copy the data, and enter it into the game immediately.
Replacement/refund is only possible if the password is incorrect or the account is inactive.
If you chose the wrong server, changed your mind, or found a better account, there are no refunds.

💖 After checking, please confirm the order and leave a review. Enjoy the game! 💖

💬 MESSAGE TO BUYER AFTER PAYMENT:
🎉 Thank you for your purchase! Your account details are sent below.
💎 The account's currency and XP are in the Loot (Добыча) tab — check them right after logging in. If the Loot is missing, message us in the chat.
✅ After successfully logging in and checking the account, please don't forget to confirm the order and leave a review. Have a great game!"""

DEFAULT_FUNPAY_SERVERS: dict[str, str] = {
    "8838": "№01 Red", "8839": "№02 Green", "8840": "№03 Blue", "8841": "№04 Yellow",
    "8842": "№05 Orange", "8843": "№06 Purple", "8844": "№07 Lime", "8845": "№08 Pink",
    "8846": "№09 Cherry", "8847": "№10 Black", "8848": "№11 Indigo", "8849": "№12 White",
    "8850": "№13 Magenta", "8851": "№14 Crimson", "8852": "№15 Gold", "8853": "№16 Azure",
    "8854": "№17 Platinum", "8855": "№18 Aqua", "8856": "№19 Gray", "8857": "№20 Ice",
    "8858": "№21 Chilli", "8859": "№22 Choco", "8860": "№23 Moscow", "8861": "№24 SPB",
    "8862": "№25 UFA", "8863": "№26 Sochi", "8864": "№27 Kazan", "8865": "№28 Samara",
    "8866": "№29 Rostov", "8867": "№30 Anapa", "8868": "№31 EKB", "8869": "№32 Krasnodar",
    "8870": "№33 Arzamas", "8871": "№34 Novosibirsk", "8872": "№35 Grozny", "8873": "№36 Saratov",
    "8874": "№37 Omsk", "8875": "№38 Irkutsk", "8876": "№39 Volgograd", "8877": "№40 Voronezh",
    "8878": "№41 Belgorod", "8879": "№42 Makhachkala", "8918": "№43 Vladikavkaz", "8981": "№44 Vladivostok",
    "9035": "№45 Kaliningrad", "9085": "№46 Chelyabinsk", "9117": "№47 Krasnoyarsk", "9204": "№48 Cheboksary",
    "9225": "№49 Khabarovsk", "9231": "№50 Perm", "9261": "№51 Tula", "9270": "№52 Ryazan",
    "9281": "№53 Murmansk", "9401": "№54 Penza", "9472": "№55 Kursk", "9489": "№56 Arkhangelsk",
    "9497": "№57 Orenburg", "9498": "№58 Kirov", "9539": "№59 Kemerovo", "9565": "№60 Tyumen",
    "9577": "№61 Tolyatti", "9587": "№62 Ivanovo", "9631": "№63 Stavropol", "9641": "№64 Smolensk",
    "9655": "№65 Pskov", "9712": "№66 Bryansk", "9783": "№67 Orel", "9871": "№68 Yaroslavl",
    "9898": "№69 Barnaul", "9903": "№70 Lipetsk", "9930": "№71 Ulyanovsk", "10016": "№72 Yakutsk",
    "10084": "№73 Tambov", "10139": "№74 Bratsk", "10236": "№75 Astrakhan", "10322": "№76 Chita",
    "10479": "№77 Kostroma", "10530": "№78 Vladimir", "10578": "№79 Kaluga", "10615": "№80 N.Novgorod",
    "10841": "№81 Taganrog", "10920": "№82 Vologda", "10949": "№83 Tver", "10957": "№84 Tomsk",
    "10978": "№85 Izhevsk", "11048": "№86 Surgut", "11057": "№87 Podolsk", "11142": "№88 Magadan",
    "11289": "№89 Cherepovets", "12305": "№90 Norilsk", "12556": "№91 Astana", "13096": "№92 Tashkent",
    "12641": "№× Rio",
    "13244": "№93 Minsk",
}

_SERVER_ALIASES: dict[str, str] = {
    "минск": "minsk",
    "stpetersburg": "spb", "saintpetersburg": "spb", "санктпетербург": "spb", "питер": "spb", "спб": "spb",
    "ekaterinburg": "ekb", "yekaterinburg": "ekb", "екатеринбург": "ekb", "екб": "ekb",
    "nnov": "nnovgorod", "nizhnynovgorod": "nnovgorod", "нижнийновгород": "nnovgorod", "нновгород": "nnovgorod",
    "rostovondon": "rostov", "ростовнадону": "rostov", "ростов": "rostov",
    "москва": "moscow", "казань": "kazan", "сочи": "sochi", "самара": "samara", "уфа": "ufa",
    "краснодар": "krasnodar", "новосибирск": "novosibirsk", "грозный": "grozny", "саратов": "saratov",
    "омск": "omsk", "иркутск": "irkutsk", "волгоград": "volgograd", "воронеж": "voronezh",
    "белгород": "belgorod", "махачкала": "makhachkala", "владикавказ": "vladikavkaz",
    "владивосток": "vladivostok", "калининград": "kaliningrad", "челябинск": "chelyabinsk",
    "красноярск": "krasnoyarsk", "чебоксары": "cheboksary", "хабаровск": "khabarovsk",
    "пермь": "perm", "тула": "tula", "рязань": "ryazan", "мурманск": "murmansk",
    "пенза": "penza", "курск": "kursk", "архангельск": "arkhangelsk", "оренбург": "orenburg",
    "киров": "kirov", "кемерово": "kemerovo", "тюмень": "tyumen", "тольятти": "tolyatti",
    "иваново": "ivanovo", "ставрополь": "stavropol", "смоленск": "smolensk", "псков": "pskov",
    "брянск": "bryansk", "орёл": "orel", "орел": "orel", "ярославль": "yaroslavl",
    "барнаул": "barnaul", "липецк": "lipetsk", "ульяновск": "ulyanovsk", "якутск": "yakutsk",
    "тамбов": "tambov", "братск": "bratsk", "астрахань": "astrakhan", "чита": "chita",
    "кострома": "kostroma", "владимир": "vladimir", "калуга": "kaluga", "таганрог": "taganrog",
    "вологда": "vologda", "тверь": "tver", "томск": "tomsk", "ижевск": "izhevsk",
    "сургут": "surgut", "подольск": "podolsk", "магадан": "magadan", "череповец": "cherepovets",
    "норильск": "norilsk", "астана": "astana", "ташкент": "tashkent", "рио": "rio",
    "красный": "red", "зеленый": "green", "зелёный": "green", "синий": "blue", "желтый": "yellow",
    "жёлтый": "yellow", "белый": "white", "черный": "black", "чёрный": "black", "розовый": "pink",
    "фиолетовый": "purple", "лайм": "lime", "золото": "gold", "золотой": "gold", "лед": "ice",
    "лёд": "ice", "платинум": "platinum", "платина": "platinum",
}

CYR_TO_LAT: dict[str, str] = {
    "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "yo",
    "ж": "zh", "з": "z", "и": "i", "й": "y", "к": "k", "л": "l", "м": "m",
    "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u",
    "ф": "f", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "shch",
    "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya",
    "А": "A", "Б": "B", "В": "V", "Г": "G", "Д": "D", "Е": "E", "Ё": "Yo",
    "Ж": "Zh", "З": "Z", "И": "I", "Й": "Y", "К": "K", "Л": "L", "М": "M",
    "Н": "N", "О": "O", "П": "P", "Р": "R", "С": "S", "Т": "T", "У": "U",
    "Ф": "F", "Х": "Kh", "Ц": "Ts", "Ч": "Ch", "Ш": "Sh", "Щ": "Shch",
    "Ъ": "", "Ы": "Y", "Ь": "", "Э": "E", "Ю": "Yu", "Я": "Ya",
}

_LIMIT_KEYWORDS = (
    "много предложений", "удалите ненужные", "лимит", "limit", "максимал",
    "превыш", "слот", "нет мест", "нет свободных", "заполнен", "достигнут",
)


def _now_str() -> str:
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def normalize_nick(nick: str) -> str:
    text = str(nick or "").replace("_", " ")
    return re.sub(r"\s+", " ", text).strip().lower()


def normalize_server_name(server: str) -> str:
    s = str(server or "").strip().lower()
    s = re.sub(r"^(?:№|#)\s*(?:\d+|x|×)?\s*", "", s)
    s = re.sub(r"[^a-zа-яё0-9]+", "", s)
    return _SERVER_ALIASES.get(s, s)


def make_account_fp_key(nick: str, server: str) -> str:
    n = normalize_nick(nick)
    s = normalize_server_name(server)
    return f"{n}@{s}" if (n or s) else ""


def match_server_id(account_server: str, server_map: dict[str, str] | None = None) -> Optional[str]:
    target = normalize_server_name(account_server)
    if not target:
        return None
    smap = server_map or DEFAULT_FUNPAY_SERVERS
    for sid, label in smap.items():
        if normalize_server_name(label) == target:
            return str(sid)
    for sid, label in smap.items():
        norm = normalize_server_name(label)
        if target and norm and (target in norm or norm in target):
            return str(sid)
    return None


def _short_money(val: int) -> str:
    if val >= 1_000_000 and val % 1_000_000 == 0:
        return f"{val // 1_000_000}м"
    if val >= 1000:
        return f"{val // 1000}к"
    return str(val)


def _parse_balance(raw: Any) -> int:
    if raw is None or isinstance(raw, bool):
        return 0
    if isinstance(raw, (int, float)):
        return max(0, int(raw))
    s = str(raw).strip().lower().replace(" ", "")
    if not s or s in {"none", "null", "нет", "-", "—"}:
        return 0
    m = re.search(r"(\d+(?:[.,]\d+)?)\s*(к|k|м|m)?", s)
    if not m:
        return 0
    val = float(m.group(1).replace(",", "."))
    unit = (m.group(2) or "").lower()
    if unit in {"к", "k"}:
        return int(val * 1_000)
    if unit in {"м", "m"}:
        return int(val * 1_000_000)
    return int(val)


def _property_total_and_items(raw: Any) -> tuple[int, str]:
    s = str(raw or "").strip()
    if not s or s.upper() == "NONE":
        return 0, ""
    m_sum = re.match(r"^\s*(\d+)\s*\((.+)\)\s*$", s)
    if m_sum:
        return int(m_sum.group(1)), m_sum.group(2).strip()
    if s.isdigit():
        return int(s), ""
    return 0, s


def _format_loot(raw: Any) -> str:
    s = str(raw or "").strip()
    if not s or s.upper() == "NONE":
        return ""
    return re.sub(r"\s*,\s*", ", ", s)


def _has_cyrillic(text: str) -> bool:
    return bool(re.search(r"[\u0400-\u04FF]", str(text or "")))


def clean_en_text(text: str) -> str:
    out = [CYR_TO_LAT.get(ch, ch) for ch in str(text or "")]
    res = re.sub(r"[\u0400-\u04FF]+", "", "".join(out))
    return re.sub(r" {2,}", " ", res).strip()


class _SafeDict(dict):
    def __missing__(self, key: str) -> str:
        return ""


def extract_account_stats(acc: dict[str, Any]) -> dict[str, Any]:
    nick_raw = str(acc.get("nickname") or acc.get("nick") or "").strip()
    pretty_nick = re.sub(r"\s+", " ", nick_raw.replace("_", " ")).strip()
    password = str(acc.get("password") or "").strip()
    server = str(acc.get("server") or "").strip().upper()
    server = re.sub(r"^№\s*(?:\d+|X|×)\s*", "", server, flags=re.I)

    try:
        level_num = int(acc.get("level") or acc.get("level_num") or 0)
    except (TypeError, ValueError):
        m_lvl = re.search(r"\d+", str(acc.get("level") or "0"))
        level_num = int(m_lvl.group(0)) if m_lvl else 0

    bal_num = _parse_balance(acc.get("balance"))
    if bal_num < 1000:
        money_k = 1
        money_str = "1К"
    else:
        money_k = bal_num // 1000
        money_str = _short_money(bal_num).upper()

    prop_raw = acc.get("property") or acc.get("property_val") or ""
    prop_total, prop_items = _property_total_and_items(prop_raw)
    property_k = prop_total // 1000
    if prop_total > 0:
        prop_str = _short_money(prop_total).upper()
        if prop_items:
            prop_str = f"{prop_str} ({prop_items})"
    else:
        prop_str = prop_items or "0К"

    bonuses = _format_loot(acc.get("loot") or acc.get("bonuses") or "")
    bonuses = re.sub(r"\s{2,}", ", ", bonuses).strip() or "без бонусов"

    if property_k >= max(money_k, 100):
        main_stat = f"ИМУЩКА {property_k}К"
    elif money_k > 0:
        main_stat = f"БАЛАНС {money_k}К"
    else:
        main_stat = f"{level_num} LVL"

    return {
        "login": pretty_nick,
        "raw_nick": nick_raw,
        "password": password,
        "server": server,
        "level": str(level_num),
        "level_num": level_num,
        "money": money_str,
        "money_num": bal_num,
        "money_k": money_k,
        "property": prop_str,
        "property_num": prop_total,
        "property_k": property_k,
        "bonuses": bonuses,
        "main_stat": main_stat,
    }


def _parse_sections(raw_template: str | None) -> dict[str, str]:
    raw = str(raw_template or "").strip() or DEFAULT_LOT_TEMPLATE
    if "=== summary_ru ===" in raw:
        sections: dict[str, str] = {}
        current_key = None
        buf: list[str] = []
        for line in raw.splitlines():
            m = re.match(r"^\s*===\s*([\w_]+)\s*===\s*$", line)
            if m:
                if current_key:
                    sections[current_key] = "\n".join(buf).strip()
                current_key = m.group(1)
                buf = []
            else:
                buf.append(line)
        if current_key:
            sections[current_key] = "\n".join(buf).strip()
        return sections

    lines = raw.splitlines()
    auto_reply = "👤 Ник: {login} | 🔑 Пароль: {password} | 🌐 Сервер: {server}"
    for line in lines[:8]:
        if "Ник:" in line and "Пароль:" in line:
            auto_reply = line.strip()
            break

    sum_ru = "🔥 {server} | {level} УРОВЕНЬ | БЕЗ ПРИВЯЗОК | {bonuses} | {main_stat} 🔥"
    sum_en = "🔥 {server} | LEVEL {level} | NO LINKS | {bonuses} | {main_stat} 🔥"
    for i, line in enumerate(lines):
        if "КРАТКОЕ ОПИСАНИЕ" in line and i + 1 < len(lines) and lines[i + 1].strip():
            sum_ru = lines[i + 1].strip()
        elif "SHORT DESCRIPTION" in line and i + 1 < len(lines) and lines[i + 1].strip():
            sum_en = lines[i + 1].strip()

    def _extract_block(start_marker: str, stop_markers: tuple[str, ...], fallback: str) -> str:
        collected: list[str] = []
        inside = False
        for line in lines:
            if start_marker in line:
                inside = True
                continue
            if inside:
                if any(stop in line for stop in stop_markers):
                    break
                collected.append(line)
        text = "\n".join(collected).strip()
        return text or fallback

    desc_ru = _extract_block(
        "ПОДРОБНОЕ ОПИСАНИЕ:",
        ("💬 СООБЩЕНИЕ ПОКУПАТЕЛЮ", "АНГЛИЙСКАЯ ВЕРСИЯ"),
        "⚡ АВТОВЫДАЧА! Аккаунт выдается мгновенно после оплаты! ⚡\n\n🔹 Сервер: {server}\n🔹 Уровень: {level}",
    )
    desc_en = _extract_block(
        "DETAILED DESCRIPTION:",
        ("💬 MESSAGE TO BUYER",),
        "⚡ AUTO DELIVERY! Account is delivered instantly after payment! ⚡\n\n🔹 Server: {server}\n🔹 Level: {level}",
    )
    pay_ru = _extract_block(
        "СООБЩЕНИЕ ПОКУПАТЕЛЮ ПОСЛЕ ОПЛАТЫ:",
        ("🔵 АНГЛИЙСКАЯ ВЕРСИЯ", "ENGLISH VERSION"),
        "🎉 Спасибо за покупку! Данные от твоего аккаунта отправлены ниже.",
    )
    pay_en = _extract_block(
        "MESSAGE TO BUYER AFTER PAYMENT:",
        (),
        "🎉 Thank you for your purchase! Your account details are sent below.",
    )

    return {
        "summary_ru": sum_ru,
        "summary_en": sum_en,
        "desc_ru": desc_ru,
        "desc_en": desc_en,
        "payment_msg_ru": pay_ru,
        "payment_msg_en": pay_en,
        "auto_reply_credentials": auto_reply,
    }


def build_lot_texts(acc: dict[str, Any], template_str: str | None = None) -> dict[str, str]:
    stats = extract_account_stats(acc)
    ctx = _SafeDict(
        server=stats["server"],
        level=stats["level"],
        money=stats["money"],
        property=stats["property"],
        bonuses=stats["bonuses"],
        login=stats["login"],
        password=stats["password"],
        main_stat=stats["main_stat"],
    )
    sections = _parse_sections(template_str)
    s_ru = sections.get("summary_ru", "").format_map(ctx)[:100].strip()
    s_en = clean_en_text(sections.get("summary_en", "").format_map(ctx))[:100].strip()
    if not s_en or _has_cyrillic(s_en):
        s_en = clean_en_text(f"BR {ctx['server']} | Level {ctx['level']} | {ctx['main_stat']}")[:100]

    d_ru = sections.get("desc_ru", "").format_map(ctx).strip()
    d_en = clean_en_text(sections.get("desc_en", "").format_map(ctx)).strip()
    if not d_en or _has_cyrillic(d_en):
        d_en = clean_en_text(f"Server: {ctx['server']}\nLevel: {ctx['level']}\nInstant delivery!")

    p_ru = sections.get("payment_msg_ru", "").format_map(ctx).strip()
    p_en = clean_en_text(sections.get("payment_msg_en", "").format_map(ctx)).strip()
    if _has_cyrillic(p_en):
        p_en = "Thank you for your purchase! Your account credentials have been sent."

    secrets = sections.get(
        "auto_reply_credentials",
        "👤 Ник: {login} | 🔑 Пароль: {password} | 🌐 Сервер: {server}",
    ).format_map(ctx).strip()

    return {
        "summary_ru": s_ru,
        "summary_en": s_en,
        "desc_ru": d_ru,
        "desc_en": d_en,
        "payment_msg_ru": p_ru,
        "payment_msg_en": p_en,
        "secrets": secrets,
    }


def _looks_like_limit_error(text: str) -> bool:
    low = str(text or "").lower()
    return any(w in low for w in _LIMIT_KEYWORDS)


def parse_offer_edit_create_form(html_text: str) -> dict[str, Any]:
    """Разбирает форму создания нового лота (lots/offerEdit?node=1442)."""
    soup = BeautifulSoup(html_text or "", "html.parser")
    form = soup.select_one("form.form-offer-editor") or soup.find("form", action=re.compile(r"offerSave", re.I))
    csrf = ""
    created_at = ""
    hidden_defaults: dict[str, str] = {}
    server_field_name = "server_id"
    server_map: dict[str, str] = {}

    if form is not None:
        for el in form.select("input, textarea, select"):
            name = el.get("name")
            if not name:
                continue
            if el.name == "select":
                opts = {}
                for opt in el.select("option"):
                    val = str(opt.get("value") or "").strip()
                    txt = opt.get_text(" ", strip=True)
                    if val and val != "0" and txt:
                        opts[val] = txt
                if "server" in name.lower() or (len(opts) > 20 and any("Red" in v for v in opts.values())):
                    server_field_name = name
                    server_map = opts
                continue
            itype = (el.get("type") or "").lower()
            if itype == "checkbox":
                continue
            val = el.get_text() if el.name == "textarea" else str(el.get("value") or "")
            hidden_defaults[name] = val
            if name == "csrf_token":
                csrf = val
            elif name == "form_created_at":
                created_at = val

    if not csrf:
        inp = soup.find("input", {"name": "csrf_token"})
        if inp and inp.get("value"):
            csrf = str(inp.get("value")).strip()
        else:
            m = re.search(r'"csrfToken"\s*:\s*"([^"]+)"', html_text or "")
            if m:
                csrf = m.group(1)

    notice_texts: list[str] = []
    seen_notices: set[str] = set()
    for sel in (".alert-warning", ".alert-danger", ".alert-info", ".alert", "p.lead", ".help-block", ".form-error"):
        for el in soup.select(sel):
            t = el.get_text(" ", strip=True)
            if t and t not in seen_notices:
                seen_notices.add(t)
                notice_texts.append(t)
    notice = " ".join(notice_texts).strip()
    available = form is not None and bool(csrf)
    limit_hit = _looks_like_limit_error(notice)
    return {
        "available": available,
        "csrf_token": csrf,
        "form_created_at": created_at or str(int(time.time())),
        "hidden_defaults": hidden_defaults,
        "server_field_name": server_field_name,
        "server_map": server_map or dict(DEFAULT_FUNPAY_SERVERS),
        "error": "" if available else (notice or "Форма создания лота недоступна"),
        "notice": notice,
        "limit_hit": limit_hit,
    }


def parse_trade_node_rows(html_text: str) -> list[dict[str, Any]]:
    """Парсит https://funpay.com/lots/1442/trade в структурированный список лотов."""
    soup = BeautifulSoup(html_text or "", "html.parser")
    rows: list[dict[str, Any]] = []
    seen: set[int] = set()
    for a in soup.select('a.tc-item[href*="offer="]'):
        href = a.get("href") or ""
        m = re.search(r"offer=(\d+)", href)
        if not m:
            continue
        oid = int(m.group(1))
        if oid in seen:
            continue
        seen.add(oid)
        cls = " ".join(a.get("class") or [])
        inactive = "warning" in cls
        srv_el = a.select_one(".tc-server")
        desc_el = a.select_one(".tc-desc-text") or a.select_one(".tc-desc")
        amt_el = a.select_one(".tc-amount")
        pr_el = a.select_one(".tc-price")
        amt_txt = amt_el.get_text(" ", strip=True).replace("\xa0", " ") if amt_el else ""
        m_amt = re.match(r"^\s*(\d+)", amt_txt)
        amt_num = int(m_amt.group(1)) if m_amt else None
        is_empty = amt_num == 0
        pr_txt = pr_el.get_text(" ", strip=True) if pr_el else ""
        m_pr = re.search(r"(\d+(?:[.,]\d+)?)", pr_txt.replace(" ", ""))
        pr_num = float(m_pr.group(1).replace(",", ".")) if m_pr else None
        rows.append({
            "id": oid,
            "active": not inactive,
            "amount": amt_txt,
            "amount_num": amt_num,
            "is_empty": is_empty,
            "server": srv_el.get_text(" ", strip=True) if srv_el else "",
            "title": desc_el.get_text(" ", strip=True) if desc_el else "",
            "price_num": pr_num,
        })
    return rows


def _find_offer_id_by_summary(rows: list[dict[str, Any]], summary_ru: str) -> str:
    """Находит id лота на /lots/1442/trade по summary_ru с учётом суффиксов FunPay (уровень/баланс/имущка)."""
    target = " ".join(str(summary_ru or "").split()).strip()
    if not target:
        return ""
    for row in reversed(rows):
        title = " ".join(str(row.get("title") or "").split()).strip()
        if title and title == target:
            return str(row["id"])
    for row in reversed(rows):
        title = " ".join(str(row.get("title") or "").split()).strip()
        if title and title.startswith(target):
            return str(row["id"])
    return ""


def _extract_offer_id_from_save_response(res_json: dict[str, Any]) -> str:
    for key in ("offer_id", "offerId", "id"):
        if res_json.get(key):
            return str(res_json[key]).strip()
    url_val = str(res_json.get("url") or res_json.get("redirect") or "")
    m = re.search(r"(?:offer=|/lots/offer\?id=)(\d+)", url_val)
    if m:
        return m.group(1)
    return ""


# Подписи полей лота — как в форме FunPay (для читаемых ошибок валидации)
_LOT_FIELD_LABELS = {
    "fields[level]": "Уровень",
    "fields[currency]": "Валюты на балансе (к)",
    "fields[property]": "Стоимость имущества (к)",
    "fields[summary][ru]": "Краткое описание (RU)",
    "fields[summary][en]": "Short description (EN)",
    "fields[desc][ru]": "Подробное описание (RU)",
    "fields[desc][en]": "Detailed description (EN)",
    "fields[payment_msg][ru]": "Сообщение покупателю (RU)",
    "fields[payment_msg][en]": "Сообщение покупателю (EN)",
    "price": "Цена",
    "amount": "Наличие",
    "secrets": "Товары",
}

# Поля, значение которых берётся из данных конкретного аккаунта: отказ по ним — проблема аккаунта,
# а не общих настроек (шаблона лота), поэтому такой аккаунт убирается из очереди.
_ACCOUNT_DATA_FIELDS = {"fields[level]", "fields[currency]", "fields[property]", "server_id"}


def lot_number(value_k: Any) -> str:
    """Строка для обязательного числового поля лота (значение в тысячах), >= 1.

    FunPay на PHP проверяет float-значение (empty((float)$val) / <= 0), поэтому
    как "0", так и "0.0" отклоняются ошибкой «Заполните это поле.». На живом FunPay
    в разделе 1442 минимальное валидное значение — "1" (при этом в тексте лота
    честно остаётся 0К)."""
    try:
        v = float(value_k)
    except (TypeError, ValueError):
        v = 0.0
    if v < 1:
        return "1"
    return str(int(v))


_FIELD_NAME_RE = re.compile(r"^[A-Za-z_][\w.\-]*(\[[^\]]*\])*$")
_ERR_FIELD_KEYS = {"field", "fieldname", "field_name", "name", "input", "inputname", "input_name", "target", "key", "id"}
_ERR_MSG_KEYS = {"msg", "message", "text", "error", "errors", "description", "value"}
# Как FunPay может назвать поле без оболочки fields[...] — приводим к каноническому имени
_FIELD_ALIASES = {
    "level": "fields[level]", "fields_level": "fields[level]", "[level]": "fields[level]",
    "currency": "fields[currency]", "fields_currency": "fields[currency]", "money": "fields[currency]",
    "property": "fields[property]", "fields_property": "fields[property]",
    "server": "server_id", "server": "server_id", "fields_server": "server_id",
}
_GENERIC_ERROR_WORDS = {"", "error", "true", "1", "yes"}


def canon_lot_field(name: Any) -> str:
    """Приводит имя поля из ответа FunPay к виду «fields[property]» / «fields[summary][ru]» / «server_id»."""
    n = str(name or "").strip()
    m = re.match(r"^fields\[([^\]\[]+)\]", n)
    if m:
        canon = f"fields[{m.group(1)}]"
        return canon if canon in _ACCOUNT_DATA_FIELDS else n
    return _FIELD_ALIASES.get(n.lower(), n)


def _looks_like_field_name(value: Any) -> bool:
    return isinstance(value, str) and bool(_FIELD_NAME_RE.match(value.strip()))


def _iter_funpay_field_errors(err: Any, _depth: int = 0):
    """Разворачивает структуру errors из ответа offerSave в пары (поле, текст).

    Формат у FunPay плавающий: словарь «поле: текст», список пар, список словарей,
    иногда просто строка (порой с JSON внутри) — разбираем все варианты."""
    if err is None or _depth > 6:
        return
    if isinstance(err, dict):
        keys = [str(k) for k in err.keys()]
        field_keys = [k for k in err if str(k).lower() in _ERR_FIELD_KEYS]
        msg_keys = [k for k in err if str(k).lower() in _ERR_MSG_KEYS]
        if field_keys and msg_keys:
            # {"field": "fields[property]", "msg": "Заполните это поле."}
            hint = ""
            for k in field_keys:
                v = err[k]
                if _looks_like_field_name(v):
                    hint = canon_lot_field(v)
                    break
            for k in msg_keys:
                yield from _iter_funpay_field_errors({hint: err[k]} if hint else err[k], _depth + 1)
            return
        if keys and all(k.isdigit() for k in keys):
            # {"0": "fields[property]", "1": "Заполните это поле."}
            yield from _iter_funpay_field_errors([err[k] for k in sorted(err.keys(), key=lambda x: int(x))], _depth + 1)
            return
        for k, v in err.items():
            lk = str(k).lower()
            if lk in _ERR_MSG_KEYS or (lk in _ERR_FIELD_KEYS and not isinstance(v, (list, tuple, dict)) and not _looks_like_field_name(v)):
                # {"error": "Заполните это поле."} — это текст ошибки, а не имя поля
                yield from _iter_funpay_field_errors(v, _depth + 1)
                continue
            field = canon_lot_field(k)
            if isinstance(v, dict):
                for sub_k, sub_v in v.items():
                    yield from _iter_funpay_field_errors({f"{field}[{sub_k}]": sub_v} if field else sub_v, _depth + 1)
            elif isinstance(v, (list, tuple)):
                yield from _iter_funpay_field_errors([field, *list(v)], _depth + 1)
            else:
                yield field, str(v or "").strip()
        return
    if isinstance(err, (list, tuple)):
        if not err:
            return
        scalars = all(not isinstance(x, (list, tuple, dict)) for x in err)
        if scalars:
            if _looks_like_field_name(err[0]) and err[0].strip().lower() not in ("error", "errors") and len(err) >= 2:
                # ["fields[property]", "Заполните это поле."]
                yield canon_lot_field(err[0]), " ".join(str(x) for x in err[1:] if x is not None and str(x).strip()).strip()
            else:
                # ["Заполните это поле.", ...] — поле не указано
                for x in err:
                    yield "", str(x or "").strip()
            return
        if _looks_like_field_name(err[0]) and err[0].strip().lower() not in ("error", "errors"):
            # ["fields[summary]", ["текст ru", "текст en"]]
            yield from _iter_funpay_field_errors([canon_lot_field(err[0]), *list(err[1:])], _depth + 1)
            return
        for item in err:
            yield from _iter_funpay_field_errors(item, _depth + 1)
        return
    if isinstance(err, str):
        s = err.strip()
        if s[:1] in ("[", "{"):
            try:
                yield from _iter_funpay_field_errors(json.loads(s), _depth + 1)
                return
            except Exception:
                pass
        yield "", s
        return
    if isinstance(err, (bool, int, float)):
        return
    yield "", str(err).strip()


def funpay_save_error_fields(res_json: dict[str, Any]) -> set[str]:
    """Канонические имена полей, на которые пожаловался FunPay в ответе offerSave."""
    out: set[str] = set()
    for src in (res_json.get("errors"), res_json.get("error")):
        if isinstance(src, bool):
            continue
        out.update(f for f, _t in _iter_funpay_field_errors(src) if f)
    return out


def format_funpay_save_error(res_json: dict[str, Any]) -> str:
    """Читаемое сообщение об отказе offerSave: «FunPay: Стоимость имущества (к) — Заполните это поле.»"""
    if not isinstance(res_json, dict):
        return f"FunPay: {str(res_json)[:300]}"
    raw_msg = str(res_json.get("msg") or "").strip()
    err_val = res_json.get("error")
    pairs = [p for p in _iter_funpay_field_errors(res_json.get("errors")) if p[0] or p[1]]
    if not pairs and isinstance(err_val, (dict, list, tuple, str)):
        pairs = [p for p in _iter_funpay_field_errors(err_val) if p[0] or p[1]]
    parts: list[str] = []
    for field, text in pairs:
        label = _LOT_FIELD_LABELS.get(field, field)
        if label and text:
            parts.append(f"{label} — {text}" if label != text else label)
        elif text:
            parts.append(text)
    if not parts and raw_msg.lower() not in _GENERIC_ERROR_WORDS:
        parts.append(raw_msg)
    if not parts and isinstance(err_val, str) and err_val.strip().lower() not in _GENERIC_ERROR_WORDS:
        parts.append(err_val.strip())
    if not parts:
        try:
            parts.append(json.dumps(res_json, ensure_ascii=False)[:300])
        except Exception:
            parts.append(str(res_json)[:300])
    return "FunPay: " + "; ".join(dict.fromkeys(p for p in parts if p))


class BlruAutoListManager:
    """Управляет БД аккаунтов BlRu, ценами и 24/7 автовыставлением на FunPay."""

    VALID_STATUSES = {"ready", "pending_delete", "on_sale", "sold", "refunded", "paused", "error"}

    def __init__(self, db_path: str | Path, env_sync_token: str = ""):
        self.db_path = Path(db_path)
        self._env_sync_token = str(env_sync_token or "").strip()
        self._lock = threading.RLock()
        self._publish_lock = threading.RLock()
        self._last_publish_ts = 0.0
        self._limit_cooldown_until = 0.0
        # Сколько раз подряд аккаунт упал с неопознанной ошибкой FunPay (в памяти, для проверки «виноват ли аккаунт»)
        self._funpay_error_strikes: dict[str, int] = {}
        self._rev = 0
        self._counts_cache: tuple[int, dict[str, Any]] | None = None
        self._state_cache: tuple[int, dict[str, Any]] | None = None
        self._data: dict[str, Any] = self._load_locked()

    # ---- Persistence ----

    def _default_data(self) -> dict[str, Any]:
        return {
            "version": 1,
            "sync_token": self._env_sync_token or _secrets.token_urlsafe(24),
            "settings": {
                "enabled": False,
                "base_price": DEFAULT_BASE_PRICE,
                "target_active_slots": DEFAULT_TARGET_SLOTS,
                "min_interval_sec": 6.0,
                "lot_template": "",
                "allowed_levels": [],
                "level_prices": {},
                "wealth_pricing": {
                    "enabled": False,
                    "metric": "total",
                    "levels": [3],
                    "tiers": [dict(t) for t in DEFAULT_WEALTH_TIERS],
                    "tiers_by_level": {},
                },
                "queue_order": "fifo",
                "min_balance_k": 0,
            },
            "accounts": {},
            "pending_deletions": [],
            "events": [],
            "last_pc_sync_at": "",
            "last_reconcile_at": "",
            "funpay_total_lots": None,
            "funpay_active_lots": None,
            "last_autolist_status": "",
            "last_autolist_error": "",
            "pending_price_sync": False,
        }

    def _load_locked(self) -> dict[str, Any]:
        base = self._default_data()
        if not self.db_path.is_file():
            self._save_locked(base)
            return base
        try:
            with open(self.db_path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if not isinstance(raw, dict):
                return base
        except Exception as e:
            log.warning("Не удалось прочитать %s (%s) — создаю свежую БД", self.db_path, e)
            return base

        settings = dict(base["settings"])
        if isinstance(raw.get("settings"), dict):
            settings.update(raw["settings"])
        settings["enabled"] = bool(settings.get("enabled", False))
        settings["base_price"] = max(1, int(float(settings.get("base_price") or DEFAULT_BASE_PRICE)))
        settings["target_active_slots"] = max(1, min(100, int(settings.get("target_active_slots") or DEFAULT_TARGET_SLOTS)))
        settings["min_interval_sec"] = max(2.0, min(120.0, float(settings.get("min_interval_sec") or 6.0)))
        settings["allowed_levels"] = self._normalize_allowed_levels(settings.get("allowed_levels"))
        settings["level_prices"] = self._normalize_level_prices(settings.get("level_prices"))
        settings["wealth_pricing"] = self._normalize_wealth_pricing(settings.get("wealth_pricing"))
        qo = str(settings.get("queue_order") or "fifo").strip().lower()
        settings["queue_order"] = qo if qo in ("fifo", "newest", "level_desc", "level_asc", "balance_desc") else "fifo"
        try:
            settings["min_balance_k"] = max(0, min(999999, int(float(settings.get("min_balance_k") or 0))))
        except (TypeError, ValueError):
            settings["min_balance_k"] = 0

        accounts = raw.get("accounts") if isinstance(raw.get("accounts"), dict) else {}
        recovered_zero_err = False
        for rec in accounts.values():
            if isinstance(rec, dict) and rec.get("status") == "error" and "заполните это поле" in str(rec.get("last_error") or "").lower():
                rec["status"] = "ready"
                rec["last_error"] = ""
                recovered_zero_err = True
        pending = raw.get("pending_deletions") if isinstance(raw.get("pending_deletions"), list) else []
        events = raw.get("events") if isinstance(raw.get("events"), list) else []
        token = self._env_sync_token or str(raw.get("sync_token") or "").strip() or _secrets.token_urlsafe(24)

        merged = {
            "version": 1,
            "sync_token": token,
            "settings": settings,
            "accounts": accounts,
            "pending_deletions": pending,
            "events": events[-60:],
            "last_pc_sync_at": str(raw.get("last_pc_sync_at") or ""),
            "last_reconcile_at": str(raw.get("last_reconcile_at") or ""),
            "funpay_total_lots": raw.get("funpay_total_lots"),
            "funpay_active_lots": raw.get("funpay_active_lots"),
            "last_autolist_status": str(raw.get("last_autolist_status") or ""),
            "last_autolist_error": str(raw.get("last_autolist_error") or ""),
            "pending_price_sync": bool(raw.get("pending_price_sync", False)),
        }
        if recovered_zero_err or (not raw.get("sync_token") and not self._env_sync_token):
            self._save_locked(merged)
        return merged

    def _save_locked(self, data: Optional[dict[str, Any]] = None) -> None:
        payload = data if data is not None else self._data
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.db_path.with_name(f"{self.db_path.name}.tmp.{os.getpid()}")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        os.replace(tmp, self.db_path)
        self._rev = getattr(self, "_rev", 0) + 1
        self._counts_cache = None
        self._state_cache = None

    def _push_event_locked(self, text: str, level: str = "info") -> None:
        evs = self._data.setdefault("events", [])
        evs.append({"ts": time.time(), "time": _now_str(), "level": level, "text": str(text)})
        if len(evs) > 60:
            self._data["events"] = evs[-60:]

    # ---- Auth & Settings ----

    def get_sync_token(self) -> str:
        with self._lock:
            if self._env_sync_token:
                return self._env_sync_token
            tok = str(self._data.get("sync_token") or "").strip()
            if not tok:
                tok = _secrets.token_urlsafe(24)
                self._data["sync_token"] = tok
                self._save_locked()
            return tok

    def verify_sync_token(self, token: str) -> bool:
        expected = self.get_sync_token()
        got = str(token or "").strip()
        if not expected or not got:
            return False
        import hmac
        return hmac.compare_digest(got, expected)

    @staticmethod
    def _normalize_allowed_levels(raw: Any) -> list[int]:
        if raw is None or raw == "":
            return []
        if isinstance(raw, str):
            items = [x.strip() for x in re.split(r"[,;\s]+", raw) if x.strip()]
        elif isinstance(raw, (list, tuple, set)):
            items = list(raw)
        else:
            return []
        out = set()
        for it in items:
            try:
                v = int(float(str(it).strip()))
                # 0 = уровень не распознан ПК; такие аккаунты тоже бывают продаваемыми,
                # поэтому их можно явно включить в фильтр
                if 0 <= v <= 99:
                    out.add(v)
            except (TypeError, ValueError):
                continue
        return sorted(out)

    @staticmethod
    def _normalize_level_prices(raw: Any) -> dict[str, int]:
        if not isinstance(raw, dict):
            return {}
        out: dict[str, int] = {}
        for k, v in raw.items():
            try:
                lvl = int(float(str(k).strip()))
                if not (0 <= lvl <= 99):
                    continue
                if v in (None, "", 0, "0"):
                    continue
                pr = int(round(float(str(v).replace(",", "."))))
                if 1 <= pr <= 99999:
                    out[str(lvl)] = pr
            except (TypeError, ValueError):
                continue
        return dict(sorted(out.items(), key=lambda x: int(x[0])))

    @staticmethod
    def _normalize_wp_tiers(raw_tiers: Any) -> list[dict[str, int]]:
        tiers_map: dict[int, int] = {}
        if isinstance(raw_tiers, list):
            for item in raw_tiers:
                if not isinstance(item, dict):
                    continue
                try:
                    min_k = int(round(float(str(item.get("min_k") if item.get("min_k") is not None else 0).replace(",", "."))))
                    pr = int(round(float(str(item.get("price") or 0).replace(",", "."))))
                except (TypeError, ValueError):
                    continue
                if min_k < 0 or min_k > 999999 or pr < 1 or pr > 99999:
                    continue
                tiers_map[min_k] = pr
        return [{"min_k": k, "price": v} for k, v in sorted(tiers_map.items(), key=lambda x: x[0])]

    @classmethod
    def _normalize_wealth_pricing(cls, raw: Any) -> dict[str, Any]:
        """Нормализует правила ценообразования от капитала (баланс / баланс+имущество), включая отдельные пороги по уровням."""
        if not isinstance(raw, dict):
            return {
                "enabled": False,
                "metric": "total",
                "levels": [3],
                "tiers": [dict(t) for t in DEFAULT_WEALTH_TIERS],
                "tiers_by_level": {},
            }
        enabled = bool(raw.get("enabled", False))
        metric = str(raw.get("metric") or "total").strip().lower()
        if metric not in ("total", "balance"):
            metric = "total"
        if "levels" in raw:
            levels = cls._normalize_allowed_levels(raw.get("levels"))
        else:
            levels = [3]

        tiers = cls._normalize_wp_tiers(raw.get("tiers"))
        if not tiers:
            tiers = [dict(t) for t in DEFAULT_WEALTH_TIERS]

        tiers_by_level: dict[str, list[dict[str, int]]] = {}
        raw_by_lvl = raw.get("tiers_by_level")
        if isinstance(raw_by_lvl, dict):
            lvl_pairs: list[tuple[int, list[dict[str, int]]]] = []
            for k, v in raw_by_lvl.items():
                try:
                    lv = int(str(k).strip())
                except (TypeError, ValueError):
                    continue
                if lv <= 0 or lv > 99:
                    continue
                norm = cls._normalize_wp_tiers(v)
                if norm:
                    lvl_pairs.append((lv, norm))
            for lv, norm in sorted(lvl_pairs, key=lambda x: x[0]):
                tiers_by_level[str(lv)] = norm

        return {
            "enabled": enabled,
            "metric": metric,
            "levels": levels,
            "tiers": tiers,
            "tiers_by_level": tiers_by_level,
        }

    def get_settings(self) -> dict[str, Any]:
        with self._lock:
            s = dict(self._data["settings"])
            s["allowed_levels"] = list(s.get("allowed_levels") or [])
            s["level_prices"] = dict(s.get("level_prices") or {})
            wp = s.get("wealth_pricing") or {}
            by_lvl = wp.get("tiers_by_level") or {}
            s["wealth_pricing"] = {
                "enabled": bool(wp.get("enabled", False)),
                "metric": str(wp.get("metric") or "total"),
                "levels": list(wp.get("levels") or []),
                "tiers": [dict(t) for t in (wp.get("tiers") or DEFAULT_WEALTH_TIERS)],
                "tiers_by_level": {str(k): [dict(t) for t in v] for k, v in by_lvl.items() if isinstance(v, list)},
            }
            return s

    def update_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            s = self._data["settings"]
            if "enabled" in patch:
                s["enabled"] = bool(patch["enabled"])
                self._push_event_locked(
                    f"Автовыставление {'включено' if s['enabled'] else 'выключено'} через Mini App"
                )
            if "base_price" in patch and patch["base_price"] not in (None, ""):
                val = int(round(float(str(patch["base_price"]).replace(",", "."))))
                if val < 1 or val > 99999:
                    raise ValueError("Базовая цена должна быть от 1 до 99999 ₽")
                s["base_price"] = val
                self._push_event_locked(f"Базовая цена изменена на {val} ₽")
            if "target_active_slots" in patch and patch["target_active_slots"] not in (None, ""):
                slots = int(patch["target_active_slots"])
                if slots < 1 or slots > 100:
                    raise ValueError("Лимит слотов должен быть от 1 до 100")
                s["target_active_slots"] = slots
            if "allowed_levels" in patch:
                lvls = self._normalize_allowed_levels(patch.get("allowed_levels"))
                s["allowed_levels"] = lvls
                self._push_event_locked(
                    f"Фильтр уровней: {', '.join(f'{x} LVL' for x in lvls) if lvls else 'все уровни'}"
                )
            if "level_prices" in patch:
                lp = self._normalize_level_prices(patch.get("level_prices"))
                s["level_prices"] = lp
                if lp:
                    self._push_event_locked(
                        "Цены по уровням: " + ", ".join(f"{k} LVL={v} ₽" for k, v in lp.items())
                    )
                else:
                    self._push_event_locked("Цены по уровням сброшены на базовую")
            if "wealth_pricing" in patch:
                wp = self._normalize_wealth_pricing(patch.get("wealth_pricing"))
                s["wealth_pricing"] = wp
                if wp["enabled"]:
                    metric_txt = "баланс" if wp["metric"] == "balance" else "капитал"
                    lvls_txt = ", ".join(f"{x} LVL" for x in wp["levels"]) if wp["levels"] else "все LVL"
                    by_lvl = wp.get("tiers_by_level") or {}
                    if by_lvl and wp["levels"]:
                        parts = []
                        for lv in wp["levels"]:
                            lt = by_lvl.get(str(lv)) or wp["tiers"]
                            parts.append(f"{lv} LVL: " + ", ".join(f"{t['min_k']}К+={t['price']}₽" for t in lt))
                        self._push_event_locked(f"Умная цена ({metric_txt}, {lvls_txt}): " + " | ".join(parts))
                    else:
                        tiers_txt = ", ".join(f"{t['min_k']}К+={t['price']}₽" for t in wp["tiers"])
                        self._push_event_locked(f"Умная цена ({metric_txt}, {lvls_txt}): {tiers_txt}")
                else:
                    self._push_event_locked("Умная цена от капитала выключена")
            if "queue_order" in patch and patch["queue_order"] is not None:
                qo = str(patch["queue_order"]).strip().lower()
                if qo not in ("fifo", "newest", "level_desc", "level_asc", "balance_desc"):
                    raise ValueError("Неизвестный порядок очереди")
                s["queue_order"] = qo
            if "min_balance_k" in patch and patch["min_balance_k"] not in (None, ""):
                mb = int(round(float(str(patch["min_balance_k"]).replace(",", "."))))
                s["min_balance_k"] = max(0, min(999999, mb))
            if "min_interval_sec" in patch and patch["min_interval_sec"] not in (None, ""):
                iv = float(str(patch["min_interval_sec"]).replace(",", "."))
                s["min_interval_sec"] = max(2.0, min(120.0, iv))
            if "lot_template" in patch:
                s["lot_template"] = str(patch.get("lot_template") or "")
            self._save_locked()
            return self.get_settings()

    def is_enabled(self) -> bool:
        with self._lock:
            return bool(self._data["settings"].get("enabled", False))

    # ---- Accounts & Sync ----

    @staticmethod
    def _is_valid_account(raw: dict[str, Any]) -> bool:
        nick = str(raw.get("nickname") or raw.get("nick") or "").strip()
        pwd = str(raw.get("password") or "").strip()
        srv = str(raw.get("server") or "").strip()
        if not nick or not srv or not pwd:
            return False
        if pwd.upper() == "NONE":
            return False
        try:
            lvl = int(raw.get("level") or 0)
        except (TypeError, ValueError):
            lvl = 0
        bal = _parse_balance(raw.get("balance"))
        prop_total, prop_items = _property_total_and_items(raw.get("property"))
        loot = _format_loot(raw.get("loot"))
        # Отсекаем пустышки (0 lvl без наград)
        if lvl <= 0 and bal <= 0 and prop_total <= 0 and not prop_items and not loot:
            return False
        return True

    @staticmethod
    def _account_wealth_k(rec: dict[str, Any], metric: str = "total") -> int:
        """Возвращает баланс или суммарный капитал (баланс + имущество) в тыс. ₽."""
        bal = _parse_balance(rec.get("balance"))
        if metric == "balance":
            return max(0, bal // 1000)
        prop_total, _ = _property_total_and_items(rec.get("property"))
        return max(0, (bal + prop_total) // 1000)

    def _effective_price_and_source_locked(self, rec: dict[str, Any]) -> tuple[int, str]:
        ov = rec.get("price_override")
        if ov is not None:
            try:
                v = int(round(float(ov)))
                if v > 0:
                    return v, "custom"
            except (TypeError, ValueError):
                pass
        try:
            lvl_num = int(rec.get("level") or 0)
        except (TypeError, ValueError):
            lvl_num = 0
        wp = self._data["settings"].get("wealth_pricing") or {}
        if wp.get("enabled"):
            wp_levels = wp.get("levels") or []
            if not wp_levels or lvl_num in wp_levels:
                by_lvl = wp.get("tiers_by_level") or {}
                tiers = by_lvl.get(str(lvl_num)) or wp.get("tiers") or []
                if tiers:
                    w_k = self._account_wealth_k(rec, str(wp.get("metric") or "total"))
                    for tier in reversed(tiers):
                        if w_k >= int(tier.get("min_k") or 0):
                            pr = int(tier.get("price") or 0)
                            if pr > 0:
                                return pr, "wealth"
        lp = self._data["settings"].get("level_prices") or {}
        lvl_key = str(lvl_num)
        if lvl_key in lp and int(lp[lvl_key]) > 0:
            return int(lp[lvl_key]), "level"
        return int(self._data["settings"].get("base_price") or DEFAULT_BASE_PRICE), "base"

    def _effective_price_locked(self, rec: dict[str, Any]) -> int:
        return self._effective_price_and_source_locked(rec)[0]

    def _is_eligible_for_autolist_locked(self, rec: dict[str, Any]) -> bool:
        if rec.get("status") != "ready":
            return False
        if str(rec.get("last_error") or "").strip().lower() in {
            "zero_property",
            "dead_checker",
            "stale_unverified",
        }:
            return False
        if re.search(r"[а-яА-ЯёЁ]", str(rec.get("nickname") or "")):
            return False
        s = self._data["settings"]
        allowed = s.get("allowed_levels") or []
        try:
            lvl = int(rec.get("level") or 0)
        except (TypeError, ValueError):
            lvl = 0
        if allowed and lvl not in allowed:
            return False
        min_bal_k = int(s.get("min_balance_k") or 0)
        if min_bal_k > 0:
            try:
                bal_rub = int(rec.get("balance") or 0)
            except (TypeError, ValueError):
                bal_rub = 0
            if bal_rub < min_bal_k * 1000:
                return False
        return True

    def _active_server_counts_locked(self, live_rows: Optional[list[dict[str, Any]]] = None) -> dict[str, int]:
        """Считает число уже активных лотов по каждому нормализованному серверу."""
        counts: dict[str, int] = {}
        seen_oids: set[int] = set()
        if isinstance(live_rows, list):
            for row in live_rows:
                if not row.get("active") or row.get("is_empty"):
                    continue
                oid_s = str(row.get("id") or "").strip()
                if oid_s.isdigit():
                    oid_i = int(oid_s)
                    if oid_i in seen_oids:
                        continue
                    seen_oids.add(oid_i)
                srv_k = normalize_server_name(row.get("server") or "")
                if srv_k:
                    counts[srv_k] = counts.get(srv_k, 0) + 1
        for rec in self._data["accounts"].values():
            if rec.get("status") != "on_sale":
                continue
            oid_s = str(rec.get("offer_id") or "").strip()
            if oid_s.isdigit() and int(oid_s) in seen_oids:
                continue
            srv_k = normalize_server_name(rec.get("server") or "")
            if srv_k:
                counts[srv_k] = counts.get(srv_k, 0) + 1
        return counts

    def _eligible_ready_accounts_locked(
        self,
        prefer_unique_servers: bool = False,
        live_rows: Optional[list[dict[str, Any]]] = None,
    ) -> list[dict[str, Any]]:
        cands = [r for r in self._data["accounts"].values() if self._is_eligible_for_autolist_locked(r)]
        order = str(self._data["settings"].get("queue_order") or "fifo").lower()
        if order == "newest":
            cands.sort(key=lambda r: (str(r.get("created_at") or ""), r["fp_key"]), reverse=True)
        elif order == "level_desc":
            cands.sort(key=lambda r: (-int(r.get("level") or 0), -int(r.get("balance") or 0), str(r.get("created_at") or ""), r["fp_key"]))
        elif order == "level_asc":
            cands.sort(key=lambda r: (int(r.get("level") or 0), str(r.get("created_at") or ""), r["fp_key"]))
        elif order == "balance_desc":
            cands.sort(key=lambda r: (-int(r.get("balance") or 0), -int(r.get("level") or 0), str(r.get("created_at") or ""), r["fp_key"]))
        else:
            cands.sort(key=lambda r: (str(r.get("created_at") or ""), r["fp_key"]))
        if prefer_unique_servers and len(cands) > 1:
            srv_counts = self._active_server_counts_locked(live_rows=live_rows)
            ranked = sorted(
                enumerate(cands),
                key=lambda pair: (srv_counts.get(normalize_server_name(pair[1].get("server") or ""), 0), pair[0]),
            )
            cands = [pair[1] for pair in ranked]
        return cands

    def _counts_locked(self) -> dict[str, Any]:
        cached = getattr(self, "_counts_cache", None)
        rev = getattr(self, "_rev", 0)
        if cached is not None and cached[0] == rev:
            return dict(cached[1])
        counts: dict[str, Any] = {
            "ready": 0,
            "eligible_ready": 0,
            "on_sale": 0,
            "sold": 0,
            "paused": 0,
            "refunded": 0,
            "error": 0,
            "pending_delete": len([p for p in self._data.get("pending_deletions", []) if not p.get("confirmed_gone")]),
            "total": 0,
            "level_counts": {},
        }
        lvl_map: dict[str, dict[str, int]] = {}
        for rec in self._data["accounts"].values():
            st = str(rec.get("status") or "ready")
            if st in ("ready", "on_sale", "sold", "paused", "refunded", "error"):
                counts[st] += 1
            elif st == "pending_delete":
                counts["sold"] += 1
            if self._is_eligible_for_autolist_locked(rec):
                counts["eligible_ready"] += 1
            counts["total"] += 1
            try:
                lvl = str(int(rec.get("level") or 0))
            except (TypeError, ValueError):
                lvl = "0"
            if lvl != "0":
                bucket = lvl_map.setdefault(lvl, {"ready": 0, "on_sale": 0, "sold": 0, "total": 0})
                bucket["total"] += 1
                if st in ("ready", "on_sale", "sold"):
                    bucket[st] += 1
                elif st == "pending_delete":
                    bucket["sold"] += 1
        counts["level_counts"] = dict(sorted(lvl_map.items(), key=lambda x: int(x[0])))
        self._counts_cache = (getattr(self, "_rev", 0), dict(counts))
        return counts

    def get_counts_fast(self) -> dict[str, Any]:
        """Сверхлёгкое чтение счётчиков очереди с кэшем по ревизии (для /api/live/pulse)."""
        cached = getattr(self, "_counts_cache", None)
        if cached is not None and cached[0] == getattr(self, "_rev", 0):
            return dict(cached[1])
        with self._lock:
            return self._counts_locked()

    def upsert_accounts_from_pc(
        self,
        accounts: list[dict[str, Any]],
        known_statuses: Optional[dict[str, dict[str, Any]]] = None,
    ) -> dict[str, Any]:
        """Синхронизирует аккаунты с ПК в БД 24/7 бота без потери продаж и кастомных цен."""
        known = known_statuses or {}
        added = 0
        updated = 0
        skipped_empty = 0

        with self._lock:
            now = _now_str()
            db_acc = self._data["accounts"]
            for raw in accounts or []:
                if not isinstance(raw, dict):
                    continue
                if not self._is_valid_account(raw):
                    skipped_empty += 1
                    continue
                nick = str(raw.get("nickname") or raw.get("nick") or "").strip()
                srv = str(raw.get("server") or "").strip().upper()
                fp_key = make_account_fp_key(nick, srv)
                if not fp_key:
                    continue

                ext = known.get(fp_key) if isinstance(known.get(fp_key), dict) else {}
                ext_status = str(ext.get("status") or "").strip()
                ext_reason = str(ext.get("reason") or ext_status or "").strip()
                ext_offer = str(ext.get("offer_id") or "").strip()
                ext_order = str(ext.get("order_id") or "").strip()
                bad_nick = bool(re.search(r"[а-яА-ЯёЁ]", nick))
                if bad_nick and not ext_status:
                    ext_status = "zero_property"
                    ext_reason = "zero_property"

                level = 0
                try:
                    level = int(raw.get("level") or 0)
                except (TypeError, ValueError):
                    level = 0
                bal = _parse_balance(raw.get("balance"))
                prop = str(raw.get("property") or "NONE").strip() or "NONE"
                loot = str(raw.get("loot") or "NONE").strip() or "NONE"
                created_at = str(raw.get("created_at") or "").strip() or now
                pwd = str(raw.get("password") or "").strip()

                cur = db_acc.get(fp_key)
                if cur is None:
                    init_status = "ready"
                    init_error = ""
                    if ext_status in ("on_sale", "sold", "refunded"):
                        init_status = ext_status
                    elif ext_status == "already_listed":
                        init_status = "paused"
                    elif ext_status in ("zero_property", "dead_checker", "stale_unverified"):
                        init_status = "paused"
                        init_error = ext_reason or ext_status
                    db_acc[fp_key] = {
                        "fp_key": fp_key,
                        "nickname": nick,
                        "password": pwd,
                        "server": srv,
                        "level": level,
                        "balance": bal,
                        "property": prop,
                        "loot": loot,
                        "created_at": created_at,
                        "status": init_status,
                        "price_override": ext.get("price") if ext.get("price") else None,
                        "offer_id": ext_offer,
                        "order_id": ext_order,
                        "buyer": str(ext.get("buyer") or ""),
                        "last_error": init_error,
                        "listed_at": str(ext.get("listed_at") or ""),
                        "sold_at": str(ext.get("sold_at") or ""),
                        "synced_at": now,
                        "updated_at": now,
                    }
                    added += 1
                else:
                    changed = False
                    if pwd and pwd != cur.get("password"):
                        cur["password"] = pwd
                        changed = True
                    if level > int(cur.get("level") or 0):
                        cur["level"] = level
                        changed = True
                    if bal > int(cur.get("balance") or 0):
                        cur["balance"] = bal
                        changed = True
                    if prop != "NONE" and (cur.get("property") in ("", "NONE", None) or len(prop) > len(str(cur.get("property") or ""))):
                        cur["property"] = prop
                        changed = True
                    if loot != "NONE" and (cur.get("loot") in ("", "NONE", None) or len(loot) > len(str(cur.get("loot") or ""))):
                        cur["loot"] = loot
                        changed = True
                    # Не откатываем sold/on_sale/refunded/paused, но если локально ready узнали актуальный статус на ПК — учитываем
                    if cur.get("status") == "ready" and ext_status in ("on_sale", "sold", "refunded"):
                        cur["status"] = ext_status
                        if ext_offer and not cur.get("offer_id"):
                            cur["offer_id"] = ext_offer
                        if ext_order and not cur.get("order_id"):
                            cur["order_id"] = ext_order
                        changed = True
                    elif cur.get("status") == "ready" and ext_status == "already_listed":
                        cur["status"] = "paused"
                        changed = True
                    elif cur.get("status") == "ready" and ext_status in ("zero_property", "dead_checker", "stale_unverified"):
                        cur["status"] = "paused"
                        cur["last_error"] = ext_reason or ext_status
                        changed = True
                    elif (
                        cur.get("status") == "paused"
                        and (ext_reason == "dead_checker" or ext_status == "dead_checker")
                        and str(cur.get("last_error") or "") != "dead_checker"
                    ):
                        cur["last_error"] = "dead_checker"
                        changed = True
                    elif (
                        cur.get("status") == "paused"
                        and str(cur.get("last_error") or "") in ("zero_property", "stale_unverified")
                        and ext_status in ("", "ready")
                        and not bad_nick
                    ):
                        # Аккаунт дофармился на ПК или прошёл свежий чек — возвращаем в очередь
                        cur["status"] = "ready"
                        cur["last_error"] = ""
                        changed = True
                    elif cur.get("status") == "error" and changed and ext_status in ("", "ready"):
                        # В очередь возвращаем только если данные аккаунта реально изменились —
                        # иначе аккаунт, проваливший публикацию, снова займёт попытку
                        cur["status"] = "ready"
                        cur["last_error"] = ""
                        changed = True
                        self._funpay_error_strikes.pop(cur.get("fp_key"), None)
                    cur["synced_at"] = now
                    if changed:
                        cur["updated_at"] = now
                        updated += 1

            self._data["last_pc_sync_at"] = now
            if added:
                self._push_event_locked(f"Синхронизация с ПК BlRu: +{added} новых акк. (обновлено {updated})")
            self._save_locked()
            counts = self._counts_locked()
            statuses_out = {
                k: {
                    "status": v.get("status"),
                    "offer_id": v.get("offer_id") or "",
                    "order_id": v.get("order_id") or "",
                    "effective_price": self._effective_price_locked(v),
                    "price_override": v.get("price_override"),
                }
                for k, v in db_acc.items()
            }
            return {
                "added": added,
                "updated": updated,
                "skipped_empty": skipped_empty,
                "counts": counts,
                "settings": dict(self._data["settings"]),
                "statuses": statuses_out,
            }

    def get_state_for_miniapp(self) -> dict[str, Any]:
        with self._lock:
            rev = getattr(self, "_rev", 0)
            cached = getattr(self, "_state_cache", None)
            if cached is not None and cached[0] == rev:
                return dict(cached[1])
            order_rank = {"ready": 0, "error": 1, "on_sale": 2, "paused": 3, "sold": 4, "refunded": 5}
            rows = []
            wp_metric = str((self._data["settings"].get("wealth_pricing") or {}).get("metric") or "total")
            for rec in self._data["accounts"].values():
                stats = extract_account_stats(rec)
                eff_p, p_src = self._effective_price_and_source_locked(rec)
                rows.append({
                    "fp_key": rec["fp_key"],
                    "nickname": rec.get("nickname") or "",
                    "server": rec.get("server") or "",
                    "level": int(rec.get("level") or 0),
                    "balance": int(rec.get("balance") or 0),
                    "money_str": stats["money"],
                    "property": rec.get("property") or "NONE",
                    "property_str": stats["property"],
                    "property_num": int(stats["property_num"] or 0),
                    "wealth_k": self._account_wealth_k(rec, wp_metric),
                    "total_wealth_k": self._account_wealth_k(rec, "total"),
                    "loot": rec.get("loot") or "NONE",
                    "bonuses": stats["bonuses"],
                    "status": rec.get("status") or "ready",
                    "price_override": rec.get("price_override"),
                    "effective_price": eff_p,
                    "price_source": p_src,
                    "eligible": self._is_eligible_for_autolist_locked(rec),
                    "offer_id": rec.get("offer_id") or "",
                    "order_id": rec.get("order_id") or "",
                    "buyer": rec.get("buyer") or "",
                    "last_error": rec.get("last_error") or "",
                    "created_at": rec.get("created_at") or "",
                    "listed_at": rec.get("listed_at") or "",
                    "sold_at": rec.get("sold_at") or "",
                })
            rows.sort(key=lambda r: (order_rank.get(r["status"], 9), str(r.get("created_at") or ""), r["fp_key"]))
            return {
                "settings": self.get_settings(),
                "sync": {
                    "token": self.get_sync_token(),
                    "last_pc_sync_at": self._data.get("last_pc_sync_at") or "",
                    "last_reconcile_at": self._data.get("last_reconcile_at") or "",
                    "funpay_total_lots": self._data.get("funpay_total_lots"),
                    "funpay_active_lots": self._data.get("funpay_active_lots"),
                    "last_autolist_status": self._data.get("last_autolist_status") or "",
                    "last_autolist_error": self._data.get("last_autolist_error") or "",
                },
                "counts": self._counts_locked(),
                "accounts": rows,
                "pending_deletions": list(self._data.get("pending_deletions") or []),
                "events": list(reversed(self._data.get("events") or []))[:25],
            }
            res = {
                "settings": self.get_settings(),
                "sync": {
                    "token": self.get_sync_token(),
                    "last_pc_sync_at": self._data.get("last_pc_sync_at") or "",
                    "last_reconcile_at": self._data.get("last_reconcile_at") or "",
                    "funpay_total_lots": self._data.get("funpay_total_lots"),
                    "funpay_active_lots": self._data.get("funpay_active_lots"),
                    "last_autolist_status": self._data.get("last_autolist_status") or "",
                    "last_autolist_error": self._data.get("last_autolist_error") or "",
                },
                "counts": self._counts_locked(),
                "accounts": rows,
                "pending_deletions": list(self._data.get("pending_deletions") or []),
                "events": list(reversed(self._data.get("events") or []))[:25],
            }
            self._state_cache = (rev, res)
            return dict(res)

    def fill_pending(self) -> tuple[int, int]:
        """(свободных слотов, готовых под фильтр аккаунтов) — есть ли ещё что выставлять."""
        with self._lock:
            target = int(self._data["settings"].get("target_active_slots") or DEFAULT_TARGET_SLOTS)
            on_sale = sum(1 for r in self._data["accounts"].values() if r.get("status") == "on_sale")
            return max(0, target - on_sale), len(self._eligible_ready_accounts_locked())

    def set_account_price(self, fp_key: str, price: Any) -> dict[str, Any]:
        key = str(fp_key or "").strip().lower()
        with self._lock:
            rec = self._data["accounts"].get(key)
            if not rec:
                raise KeyError(f"Аккаунт {fp_key} не найден в БД")
            if price in (None, "", 0, "0"):
                rec["price_override"] = None
            else:
                val = int(round(float(str(price).replace(",", "."))))
                if val < 1 or val > 99999:
                    raise ValueError("Цена должна быть от 1 до 99999 ₽")
                rec["price_override"] = val
            rec["updated_at"] = _now_str()
            eff = self._effective_price_locked(rec)
            self._save_locked()
            return {"fp_key": key, "price_override": rec["price_override"], "effective_price": eff, "offer_id": rec.get("offer_id") or ""}

    def set_account_status(self, fp_key: str, status: str) -> dict[str, Any]:
        key = str(fp_key or "").strip().lower()
        st = str(status or "").strip().lower()
        with self._lock:
            rec = self._data["accounts"].get(key)
            if not rec:
                raise KeyError(f"Аккаунт {fp_key} не найден в БД")
            if st == "delete":
                self._data["accounts"].pop(key, None)
                self._save_locked()
                return {"fp_key": key, "deleted": True}
            if st not in self.VALID_STATUSES:
                raise ValueError(f"Недопустимый статус: {status}")
            rec["status"] = st
            if st == "ready":
                rec["last_error"] = ""
                self._funpay_error_strikes.pop(key, None)
            rec["updated_at"] = _now_str()
            self._save_locked()
            return {"fp_key": key, "status": st}

    def _eligibility_reason_locked(self, rec: dict[str, Any]) -> str:
        st = rec.get("status") or "ready"
        if st != "ready":
            return f"Статус: {st}"
        if str(rec.get("last_error") or "").strip().lower() == "zero_property":
            return "Предупреждение FunPay (zero_property)"
        if re.search(r"[а-яА-ЯёЁ]", str(rec.get("nickname") or "")):
            return "Кириллица в нике"
        s = self._data["settings"]
        allowed = s.get("allowed_levels") or []
        try:
            lvl = int(rec.get("level") or 0)
        except (TypeError, ValueError):
            lvl = 0
        if allowed and lvl not in allowed:
            return f"Уровень {lvl if lvl > 0 else '?'} не в списке ({', '.join(str(x) for x in allowed)})"
        min_bal_k = int(s.get("min_balance_k") or 0)
        if min_bal_k > 0:
            try:
                bal_rub = int(rec.get("balance") or 0)
            except (TypeError, ValueError):
                bal_rub = 0
            if bal_rub < min_bal_k * 1000:
                return f"Баланс {bal_rub // 1000}К < минимума {min_bal_k}К"
        return "Проходит все фильтры 24/7"

    def get_account_detail(self, fp_key: str) -> dict[str, Any]:
        """Возвращает полную карточку аккаунта и предпросмотр лота FunPay."""
        key = str(fp_key or "").strip().lower()
        with self._lock:
            rec = self._data["accounts"].get(key)
            if not rec:
                raise KeyError(f"Аккаунт {fp_key} не найден в БД")
            s = self._data["settings"]
            stats = extract_account_stats(rec)
            eff_p, p_src = self._effective_price_and_source_locked(rec)
            wp_metric = str((s.get("wealth_pricing") or {}).get("metric") or "total")
            tpl = (s.get("lot_template") or "").strip() or None
            preview = build_lot_texts(rec, tpl)
            offer_id = str(rec.get("offer_id") or "")
            eligible = self._is_eligible_for_autolist_locked(rec)
            return {
                "fp_key": rec["fp_key"],
                "nickname": rec.get("nickname") or "",
                "password": rec.get("password") or "",
                "server": rec.get("server") or "",
                "level": int(rec.get("level") or 0),
                "balance": int(rec.get("balance") or 0),
                "money_str": stats["money"],
                "property": rec.get("property") or "NONE",
                "property_str": stats["property"],
                "property_num": int(stats["property_num"] or 0),
                "wealth_k": self._account_wealth_k(rec, wp_metric),
                "total_wealth_k": self._account_wealth_k(rec, "total"),
                "loot": rec.get("loot") or "NONE",
                "bonuses": stats["bonuses"],
                "status": rec.get("status") or "ready",
                "price_override": rec.get("price_override"),
                "effective_price": eff_p,
                "price_source": p_src,
                "eligible": eligible,
                "eligibility_reason": self._eligibility_reason_locked(rec),
                "offer_id": offer_id,
                "funpay_url": f"https://funpay.com/lots/offer?id={offer_id}" if offer_id else "",
                "order_id": rec.get("order_id") or "",
                "buyer": rec.get("buyer") or "",
                "last_error": rec.get("last_error") or "",
                "fail_count": int(self._funpay_error_strikes.get(key, 0) or 0),
                "created_at": rec.get("created_at") or "",
                "updated_at": rec.get("updated_at") or "",
                "listed_at": rec.get("listed_at") or "",
                "sold_at": rec.get("sold_at") or "",
                "lot_preview": preview,
                "using_custom_template": bool(tpl),
            }

    def update_account_fields(self, fp_key: str, fields: dict[str, Any]) -> dict[str, Any]:
        """Обновляет редактируемые параметры аккаунта из Mini App (пароль, уровень, баланс, имущество, цена)."""
        key = str(fp_key or "").strip().lower()
        with self._lock:
            rec = self._data["accounts"].get(key)
            if not rec:
                raise KeyError(f"Аккаунт {fp_key} не найден в БД")
            if "password" in fields:
                pw = str(fields.get("password") or "").strip()
                if not pw:
                    raise ValueError("Пароль не может быть пустым")
                rec["password"] = pw
            if "level" in fields and fields.get("level") not in (None, ""):
                lvl = int(round(float(str(fields["level"]).replace(",", "."))))
                if lvl < 0 or lvl > 999:
                    raise ValueError("Некорректный уровень")
                rec["level"] = lvl
            if "balance" in fields and fields.get("balance") not in (None, ""):
                bal = int(round(float(str(fields["balance"]).replace(" ", "").replace(",", "."))))
                if bal < 0:
                    raise ValueError("Баланс не может быть отрицательным")
                rec["balance"] = bal
            if "property" in fields:
                prop = str(fields.get("property") or "").strip() or "NONE"
                rec["property"] = prop
            if "loot" in fields:
                lt = str(fields.get("loot") or "").strip() or "NONE"
                rec["loot"] = lt
            if "price_override" in fields:
                p_raw = fields.get("price_override")
                if p_raw in (None, "", 0, "0"):
                    rec["price_override"] = None
                else:
                    pv = int(round(float(str(p_raw).replace(",", "."))))
                    if pv < 1 or pv > 99999:
                        raise ValueError("Цена должна быть от 1 до 99999 ₽")
                    rec["price_override"] = pv
            rec["updated_at"] = _now_str()
            self._save_locked()
        return self.get_account_detail(key)

    def _mark_account_error(self, key: str, message: str) -> bool:
        """Убирает ready-аккаунт из очереди автовыставления (status=error) с понятной причиной.

        Без этого провалившийся аккаунт оставался первым в FIFO и каждый цикл снова
        занимал попытку публикации, блокируя всю очередь."""
        with self._lock:
            rec = self._data["accounts"].get(key)
            if not rec or rec.get("status") != "ready":
                return False
            rec["status"] = "error"
            rec["last_error"] = str(message or "")[:300]
            rec["updated_at"] = _now_str()
            self._push_event_locked(
                f"⚠️ {rec.get('nickname')} [{rec.get('server')}] убран из очереди: {rec['last_error']}"
            )
            self._save_locked()
            return True

    # ---- Order / Purchase Handling & Verified Lot Removal ----

    def handle_order_event(
        self,
        order_id: str,
        *,
        offer_id: Any = None,
        nickname: str = "",
        server: str = "",
        buyer: str = "",
        status_name: str = "PAID",
        secrets_text: str = "",
        description: str = "",
        is_black_russia: bool = False,
    ) -> dict[str, Any]:
        """Фиксирует покупку/возврат в БД и ставит купленный лот на проверку удаления с FunPay."""
        oid = str(order_id or "").strip().lstrip("#").upper()
        off_id_num = 0
        try:
            off_id_num = int(offer_id or 0)
        except (TypeError, ValueError):
            off_id_num = 0

        # Если ник не передан явно — пробуем вытащить из secrets_text или description
        parsed_nick = str(nickname or "").strip()
        parsed_srv = str(server or "").strip()
        if not parsed_nick and secrets_text:
            m_n = re.search(r"(?:Ник|Логин|Nick)\s*:\s*([^|\n\r]+)", secrets_text, re.I)
            if m_n:
                parsed_nick = re.sub(r"[🔑👤🌐🔹📌⚡]+", "", m_n.group(1)).strip()
        if not parsed_srv and secrets_text:
            m_s = re.search(r"(?:Сервер|Server)\s*:\s*([^|\n\r]+)", secrets_text, re.I)
            if m_s:
                parsed_srv = re.sub(r"[🔑👤🌐🔹📌⚡]+", "", m_s.group(1)).strip()

        status_up = str(status_name or "PAID").strip().upper()
        is_refund = "REFUND" in status_up

        with self._lock:
            db_acc = self._data["accounts"]
            matched_key = ""

            # 1. Точный матч по offer_id
            if off_id_num > 0:
                for k, rec in db_acc.items():
                    if str(rec.get("offer_id") or "") == str(off_id_num):
                        matched_key = k
                        break

            # 2. Матч по fp_key (ник + сервер) или по нормализованному нику
            if not matched_key and parsed_nick and parsed_srv:
                cand = make_account_fp_key(parsed_nick, parsed_srv)
                if cand in db_acc:
                    matched_key = cand
            if not matched_key and parsed_nick:
                norm_n = normalize_nick(parsed_nick)
                for k, rec in db_acc.items():
                    if normalize_nick(rec.get("nickname") or "") == norm_n:
                        matched_key = k
                        break

            # 3. Если продался неизвестный по key, проверяем order_id
            if not matched_key and oid:
                for k, rec in db_acc.items():
                    if str(rec.get("order_id") or "").upper() == oid:
                        matched_key = k
                        break

            now = _now_str()
            if matched_key:
                rec = db_acc[matched_key]
                new_status = "refunded" if is_refund else "sold"
                prev_status = rec.get("status")
                rec["status"] = new_status
                if oid:
                    rec["order_id"] = oid
                if buyer:
                    rec["buyer"] = str(buyer)
                if not rec.get("sold_at"):
                    rec["sold_at"] = now
                rec["updated_at"] = now
                if off_id_num <= 0 and str(rec.get("offer_id") or "").isdigit():
                    off_id_num = int(rec["offer_id"])
                if prev_status != new_status:
                    self._push_event_locked(
                        f"Заказ #{oid or '?'} ({buyer or '?'}): {rec.get('nickname')} [{rec.get('server')}] -> {new_status}"
                    )

            # Ставим проверку/удаление лота (если это не возврат и заказ относится к BR)
            queued_del = False
            if not is_refund and (off_id_num > 0 or matched_key or is_black_russia):
                pending = self._data.setdefault("pending_deletions", [])
                already = any(
                    (off_id_num > 0 and int(p.get("offer_id") or 0) == off_id_num)
                    or (oid and str(p.get("order_id") or "").upper() == oid)
                    or (matched_key and str(p.get("fp_key") or "") == matched_key)
                    for p in pending
                )
                if not already:
                    pending.append({
                        "offer_id": off_id_num,
                        "order_id": oid,
                        "fp_key": matched_key,
                        "server": parsed_srv or (db_acc[matched_key].get("server") if matched_key else ""),
                        "node_id": BLACK_RUSSIA_NODE_ID,
                        "detected_at": time.time(),
                        "last_check_at": 0.0,
                        "delete_attempts": 0,
                        "confirmed_gone": False,
                    })
                    queued_del = True

            self._save_locked()
            return {
                "matched_key": matched_key,
                "offer_id": off_id_num,
                "queued_deletion": queued_del,
            }

    def has_blocking_pending_deletions(self) -> bool:
        with self._lock:
            now = time.time()
            # Блокируем до подтверждения удаления (максимум 15 мин на зависшие без offer_id)
            for p in self._data.get("pending_deletions", []):
                if p.get("confirmed_gone"):
                    continue
                if int(p.get("offer_id") or 0) > 0:
                    return True
                if now - float(p.get("detected_at") or now) < 900.0:
                    return True
            return False

    # ---- FunPay Live Verification & Publishing ----

    @staticmethod
    def _fetch_trade_rows(acc, acc_method_retry: Optional[Callable] = None) -> list[dict[str, Any]]:
        fn = acc_method_retry or (lambda m, ep, h, p: acc.method(m, ep, h, p, False, True))
        r = fn("get", f"lots/{BLACK_RUSSIA_NODE_ID}/trade", {"accept": "text/html"}, {})
        st = int(getattr(r, "status_code", 200) or 200)
        if st >= 400:
            raise RuntimeError(f"FunPay /lots/{BLACK_RUSSIA_NODE_ID}/trade HTTP {st}")
        html = r.content.decode("utf-8", "replace")
        low = html.lower()
        if "funpay.com/account/login" in low or ('name="login"' in low and "tc-item" not in low):
            raise RuntimeError("FunPay вернул страницу входа вместо списка лотов")
        return parse_trade_node_rows(html)

    @staticmethod
    def _delete_offer_via_form(acc, offer_id: int, acc_method_retry: Optional[Callable] = None) -> bool:
        fn = acc_method_retry or (lambda m, ep, h, p: acc.method(m, ep, h, p, False, True))
        try:
            rr = fn("get", f"lots/offerEdit?node={BLACK_RUSSIA_NODE_ID}&offer={offer_id}", {"accept": "*/*"}, {})
            html = rr.content.decode("utf-8", "replace")
            try:
                html = rr.json().get("html") or html
            except Exception:
                pass
            bs = BeautifulSoup(html, "html.parser")
            form = bs.find("form", class_="form-offer-editor")
            if form is None:
                # Форма не найдена — проверяем 404/уже удалён на следующем обходе trade
                return True
            payload: dict[str, str] = {}
            for field in form.find_all("input"):
                name = field.get("name")
                if not name or name == "deleted":
                    continue
                if (field.get("type") or "").lower() == "checkbox":
                    if field.has_attr("checked"):
                        payload[name] = field.get("value") or "on"
                else:
                    payload[name] = field.get("value") or ""
            for field in form.find_all("textarea"):
                tname = field.get("name")
                if tname:
                    payload[tname] = field.text or ""
            for field in form.find_all("select"):
                sname = field.get("name")
                if not sname:
                    continue
                sel = field.find("option", selected=True) or field.find("option")
                payload[sname] = (sel.get("value") or "") if sel else ""
            payload["deleted"] = "1"
            hdrs = {
                "accept": "application/json, text/javascript, */*; q=0.01",
                "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
                "x-requested-with": "XMLHttpRequest",
                "referer": f"https://funpay.com/lots/offerEdit?node={BLACK_RUSSIA_NODE_ID}&offer={offer_id}",
            }
            r2 = fn("post", "lots/offerSave", hdrs, payload)
            j = r2.json()
            return bool(j.get("done")) or not bool(j.get("error"))
        except Exception as e:
            log.warning("BlRu delete offer %s error: %s", offer_id, e)
            return False

    def verify_and_cleanup_pending(
        self,
        acc,
        *,
        acc_method_retry: Optional[Callable] = None,
        delete_offer_fn: Optional[Callable[[int, int], bool]] = None,
    ) -> dict[str, Any]:
        """Проверяет на живом FunPay, что купленный лот действительно удалился; при amount=0 добивает вручную."""
        with self._lock:
            pending_snap = [dict(p) for p in self._data.get("pending_deletions", []) if not p.get("confirmed_gone")]
        if not pending_snap:
            return {"checked": 0, "confirmed": [], "still_present": [], "trade_rows": None}

        rows = self._fetch_trade_rows(acc, acc_method_retry)
        by_id = {int(r["id"]): r for r in rows}

        confirmed: list[int] = []
        still_present: list[int] = []
        del_fn = delete_offer_fn or (lambda nid, oid: self._delete_offer_via_form(acc, oid, acc_method_retry))

        deleted_any = False
        for p in pending_snap:
            oid = int(p.get("offer_id") or 0)
            if oid <= 0:
                # Если offer_id не знали заранее, удаляем пустые лоты (amount=0) по разделу 1442
                empty_ids = [int(r["id"]) for r in rows if r.get("is_empty")]
                for eid in empty_ids:
                    if del_fn(BLACK_RUSSIA_NODE_ID, eid):
                        deleted_any = True
                continue
            row = by_id.get(oid)
            if row is not None:
                if row.get("is_empty") or not row.get("active") or True:
                    # Купленный лот ещё висит в разделе -> пробуем удалить
                    if del_fn(BLACK_RUSSIA_NODE_ID, oid):
                        deleted_any = True
                    still_present.append(oid)
            else:
                confirmed.append(oid)

        # Если что-то удаляли — перечитываем lots/1442/trade для строгой верификации исчезновения!
        if deleted_any:
            time.sleep(0.6)
            rows = self._fetch_trade_rows(acc, acc_method_retry)
            by_id = {int(r["id"]): r for r in rows}
            still_present = []
            for p in pending_snap:
                oid = int(p.get("offer_id") or 0)
                if oid > 0:
                    if oid in by_id:
                        still_present.append(oid)
                    elif oid not in confirmed:
                        confirmed.append(oid)

        now_ts = time.time()
        with self._lock:
            new_pending = []
            for p in self._data.get("pending_deletions", []):
                oid = int(p.get("offer_id") or 0)
                if oid > 0 and oid not in by_id:
                    self._push_event_locked(f"Удаление лота #{oid} подтверждено на FunPay")
                    continue
                if oid <= 0 and not any(r.get("is_empty") for r in rows) and (now_ts - float(p.get("detected_at") or now_ts) >= 8.0):
                    # После паузы >=8с в разделе нет пустых лотов (amount=0), значит FunPay удалил купленный лот сам
                    self._push_event_locked(f"Продажа #{p.get('order_id') or '?'}: отсутствие пустых лотов на FunPay подтверждено")
                    continue
                p["last_check_at"] = now_ts
                if oid in still_present:
                    p["delete_attempts"] = int(p.get("delete_attempts") or 0) + 1
                new_pending.append(p)
            self._data["pending_deletions"] = new_pending
            self._save_locked()

        return {
            "checked": len(pending_snap),
            "confirmed": confirmed,
            "still_present": still_present,
            "trade_rows": rows,
        }

    def publish_account_to_funpay(
        self,
        acc,
        fp_key: Optional[str] = None,
        *,
        custom_price: Optional[int] = None,
        acc_method_retry: Optional[Callable] = None,
        exclude: Optional[set] = None,
        live_rows: Optional[list[dict[str, Any]]] = None,
    ) -> dict[str, Any]:
        """Публикует конкретный (или следующий ready) аккаунт на FunPay.

        exclude — fp_key аккаунтов, которые не нужно брать автоматом (используется сверкой,
        чтобы проверить «зависшую» ошибку на другом аккаунте)."""
        with self._publish_lock:
            with self._lock:
                if fp_key:
                    key = str(fp_key).strip().lower()
                    rec = self._data["accounts"].get(key)
                    if not rec:
                        return {"ok": False, "code": "not_found", "message": f"Аккаунт {fp_key} не найден"}
                else:
                    # Выбираем следующий готовый аккаунт с приоритетом серверов без активных лотов на витрине
                    cands = self._eligible_ready_accounts_locked(
                        prefer_unique_servers=True,
                        live_rows=live_rows,
                    )
                    if exclude:
                        cands = [r for r in cands if r.get("fp_key") not in exclude]
                    if not cands:
                        any_ready = any(r.get("status") == "ready" for r in self._data["accounts"].values())
                        if any_ready:
                            return {"ok": False, "code": "filtered_empty", "message": "Нет готовых аккаунтов под выбранный фильтр уровней/баланса"}
                        return {"ok": False, "code": "queue_empty", "message": "Очередь готовых аккаунтов пуста"}
                    rec = cands[0]
                    key = rec["fp_key"]

                if rec.get("status") in ("on_sale", "sold", "refunded"):
                    return {"ok": False, "code": "invalid_status", "message": f"Аккаунт уже в статусе {rec.get('status')}"}

                price = int(round(float(custom_price))) if custom_price and int(custom_price) > 0 else self._effective_price_locked(rec)
                tpl = str(self._data["settings"].get("lot_template") or "")
                rec_copy = dict(rec)

            fn = acc_method_retry or (lambda m, ep, h, p: acc.method(m, ep, h, p, False, True))
            r_form = fn("get", f"lots/offerEdit?node={BLACK_RUSSIA_NODE_ID}", {"accept": "text/html"}, {})
            if getattr(r_form, "status_code", 200) == 429:
                self._limit_cooldown_until = time.time() + 60.0
                return {"ok": False, "code": "rate_limit", "message": "FunPay ограничил частоту запросов (HTTP 429)"}
            form_html = r_form.content.decode("utf-8", "replace")
            try:
                j_form = r_form.json()
                if isinstance(j_form, dict) and j_form.get("html"):
                    form_html = str(j_form["html"])
            except Exception:
                pass
            form_state = parse_offer_edit_create_form(form_html)
            if not form_state["available"]:
                code = "slot_limit" if form_state["limit_hit"] else "form_unavailable"
                if code == "slot_limit":
                    self._limit_cooldown_until = time.time() + 90.0
                return {"ok": False, "code": code, "message": form_state["error"]}

            stats = extract_account_stats(rec_copy)
            server_id = match_server_id(stats["server"], form_state["server_map"])
            if not server_id:
                msg = f"Сервер '{stats['server']}' не найден в списке FunPay"
                with self._lock:
                    if key in self._data["accounts"]:
                        self._data["accounts"][key]["status"] = "error"
                        self._data["accounts"][key]["last_error"] = msg
                        self._save_locked()
                return {"ok": False, "code": "server_not_found", "message": msg}

            texts = build_lot_texts(rec_copy, tpl)
            # Защита от дубля: проверяем, не висит ли такой же заголовок уже на lots/1442/trade
            try:
                cur_rows = self._fetch_trade_rows(acc, acc_method_retry)
                live_non_empty = [r for r in cur_rows if not r.get("is_empty")]
                lot_existing = _find_offer_id_by_summary(live_non_empty, texts["summary_ru"])
                if lot_existing:
                    with self._lock:
                        if key in self._data["accounts"]:
                            r_db = self._data["accounts"][key]
                            r_db["status"] = "on_sale"
                            r_db["offer_id"] = lot_existing
                            r_db["lot_summary"] = texts["summary_ru"]
                            r_db["updated_at"] = _now_str()
                            self._save_locked()
                    return {"ok": True, "fp_key": key, "offer_id": lot_existing, "price": price, "nickname": rec_copy.get("nickname"), "server": rec_copy.get("server"), "title": texts["summary_ru"], "deduped": True}
            except Exception:
                pass
            payload = dict(form_state["hidden_defaults"])
            payload.update({
                "csrf_token": form_state["csrf_token"],
                "form_created_at": form_state["form_created_at"],
                "offer_id": "0",
                "node_id": str(BLACK_RUSSIA_NODE_ID),
                "location": "",
                "deleted": "",
                form_state["server_field_name"]: str(server_id),
                "fields[server]": stats["server"],
                "fields[level]": lot_number(stats["level_num"]),
                "fields[currency]": lot_number(stats["money_k"]),
                "fields[property]": lot_number(stats["property_k"]),
                "fields[summary][ru]": texts["summary_ru"],
                "fields[summary][en]": texts["summary_en"],
                "fields[desc][ru]": texts["desc_ru"],
                "fields[desc][en]": texts["desc_en"],
                "fields[payment_msg][ru]": texts["payment_msg_ru"],
                "fields[payment_msg][en]": texts["payment_msg_en"],
                "price": str(price),
                "amount": "1",
                "active": "on",
                "auto_delivery": "on",
                "secrets": texts["secrets"],
            })

            hdrs = {
                "accept": "application/json, text/javascript, */*; q=0.01",
                "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
                "x-requested-with": "XMLHttpRequest",
                "referer": f"https://funpay.com/lots/offerEdit?node={BLACK_RUSSIA_NODE_ID}",
            }
            r_save = fn("post", "lots/offerSave", hdrs, payload)
            if getattr(r_save, "status_code", 200) == 429:
                self._limit_cooldown_until = time.time() + 60.0
                return {"ok": False, "code": "rate_limit", "message": "FunPay ограничил частоту сохранения (HTTP 429)"}
            try:
                res_json = r_save.json()
            except Exception:
                txt = getattr(r_save, "text", "")[:200]
                if _looks_like_limit_error(txt):
                    self._limit_cooldown_until = time.time() + 90.0
                    return {"ok": False, "code": "slot_limit", "message": txt or "Достигнут лимит слотов"}
                return {"ok": False, "code": "non_json", "message": f"Неожиданный ответ FunPay: {txt}"}

            if res_json.get("error"):
                err_msg = format_funpay_save_error(res_json)
                if _looks_like_limit_error(err_msg):
                    self._limit_cooldown_until = time.time() + 90.0
                    return {"ok": False, "code": "slot_limit", "message": err_msg, "fp_key": key}
                if funpay_save_error_fields(res_json) & _ACCOUNT_DATA_FIELDS:
                    # Отказ завязан на данных этого аккаунта (уровень/баланс/имущество): повторять
                    # его первым в очереди бессмысленно — помечаем и уступаем дорогу следующему.
                    self._mark_account_error(key, err_msg)
                    return {"ok": False, "code": "funpay_error", "message": err_msg, "fp_key": key, "account_error": True}
                # Прочее (шаблон лота, CSRF, разовый сбой) — аккаунт не виноват: короткая пауза
                self._limit_cooldown_until = max(self._limit_cooldown_until, time.time() + 30.0)
                strikes = self._funpay_error_strikes.get(key, 0) + 1
                self._funpay_error_strikes[key] = strikes
                return {"ok": False, "code": "funpay_error", "message": err_msg, "fp_key": key, "strikes": strikes}

            if not res_json.get("done"):
                return {"ok": False, "code": "unexpected_response", "message": f"FunPay не подтвердил публикацию: {res_json}"}

            lot_id = _extract_offer_id_from_save_response(res_json)
            if not lot_id:
                try:
                    rows = self._fetch_trade_rows(acc, acc_method_retry)
                    lot_id = _find_offer_id_by_summary(rows, texts["summary_ru"])
                except Exception:
                    pass

            now = _now_str()
            self._last_publish_ts = time.time()
            self._funpay_error_strikes.pop(key, None)
            with self._lock:
                if key in self._data["accounts"]:
                    r_db = self._data["accounts"][key]
                    r_db["status"] = "on_sale"
                    r_db["offer_id"] = lot_id
                    r_db["lot_summary"] = texts["summary_ru"]
                    if custom_price and int(custom_price) > 0:
                        r_db["price_override"] = int(custom_price)
                    r_db["listed_at"] = now
                    r_db["last_error"] = ""
                    r_db["updated_at"] = now
                    self._push_event_locked(
                        f"Выставлен {r_db['nickname']} [{r_db['server']}] за {price} ₽ (лот #{lot_id or '?'})"
                    )
                self._save_locked()

            return {
                "ok": True,
                "fp_key": key,
                "offer_id": lot_id,
                "price": price,
                "nickname": rec_copy.get("nickname"),
                "server": rec_copy.get("server"),
                "title": texts["summary_ru"],
            }

    def reconcile_and_fill(
        self,
        acc,
        *,
        orders_cache: Optional[dict[str, dict]] = None,
        acc_method_retry: Optional[Callable] = None,
        delete_offer_fn: Optional[Callable[[int, int], bool]] = None,
        force_fill: bool = False,
        max_publish: int = 1,
    ) -> dict[str, Any]:
        """
        Полный цикл 24/7 контроля:
        1) Подтверждает исчезновение проданных лотов (при amount=0 удаляет вручную).
        2) Сверят живой список lots/1442/trade и orders_acc_cache со статусами в БД.
        3) Если нет неподтверждённых удалений, автовыставление включено и есть свободные
           слоты (< target_active_slots), публикует следующий ready аккаунт.
        """
        with self._publish_lock:
            ver = self.verify_and_cleanup_pending(
                acc,
                acc_method_retry=acc_method_retry,
                delete_offer_fn=delete_offer_fn,
            )
            rows = ver["trade_rows"]
            if rows is None:
                rows = self._fetch_trade_rows(acc, acc_method_retry)

            # Чистим любые оставшиеся пустые лоты (amount=0), которые могли появиться в 1442
            del_fn = delete_offer_fn or (lambda nid, oid: self._delete_offer_via_form(acc, oid, acc_method_retry))
            purged_extra = 0
            for row in rows:
                if row.get("is_empty"):
                    if del_fn(BLACK_RUSSIA_NODE_ID, int(row["id"])):
                        purged_extra += 1
            if purged_extra:
                time.sleep(0.5)
                rows = self._fetch_trade_rows(acc, acc_method_retry)

            live_ids = {int(r["id"]) for r in rows}
            active_rows = [r for r in rows if r.get("active") and not r.get("is_empty")]
            active_live_ids = {int(r["id"]) for r in active_rows}

            # Сверяем order cache: вдруг продажа пришла пока бот перезагружался
            oc_nicks: dict[str, tuple[str, dict]] = {}
            if isinstance(orders_cache, dict):
                for oid, rec in orders_cache.items():
                    if not isinstance(rec, dict):
                        continue
                    for e in (rec.get("entries") or []):
                        n = normalize_nick(e.get("nick") or "")
                        if n:
                            oc_nicks[n] = (str(oid), rec)

            with self._lock:
                pending_ids = {
                    int(p.get("offer_id") or 0)
                    for p in self._data.get("pending_deletions", [])
                    if not p.get("confirmed_gone") and int(p.get("offer_id") or 0) > 0
                }
                for key, db_rec in self._data["accounts"].items():
                    st = db_rec.get("status")
                    if st == "on_sale" and not str(db_rec.get("offer_id") or "").isdigit():
                        sum_t = str(db_rec.get("lot_summary") or "").strip()
                        found_id = _find_offer_id_by_summary(rows, sum_t)
                        if found_id:
                            db_rec["offer_id"] = found_id
                    # Если аккаунт значится on_sale, но его лот пропал с trade-страницы -> проверяем orders_cache
                    if st == "on_sale" and str(db_rec.get("offer_id") or "").isdigit():
                        oid_num = int(db_rec["offer_id"])
                        if oid_num not in live_ids:
                            nn = normalize_nick(db_rec.get("nickname") or "")
                            hit = oc_nicks.get(nn)
                            if hit:
                                ord_id, ord_rec = hit
                                ord_st = str(ord_rec.get("status_name") or "").upper()
                                db_rec["status"] = "refunded" if "REFUND" in ord_st else "sold"
                                db_rec["order_id"] = ord_id
                                db_rec["sold_at"] = db_rec.get("sold_at") or _now_str()
                                self._push_event_locked(
                                    f"Сверка: {db_rec['nickname']} (лот #{oid_num}) найден в заказе #{ord_id} -> {db_rec['status']}"
                                )
                            else:
                                # Лот пропал с FunPay без заказа — возможно куплен до обновления кэша или удалён вручную
                                db_rec["status"] = "sold"
                                db_rec["sold_at"] = db_rec.get("sold_at") or _now_str()
                                self._push_event_locked(
                                    f"Сверка: лот #{oid_num} ({db_rec['nickname']}) отсутствует на FunPay -> помечен sold"
                                )
                    elif st == "sold" and not str(db_rec.get("order_id") or "").strip() and str(db_rec.get("offer_id") or "").isdigit():
                        oid_num = int(db_rec["offer_id"])
                        nn = normalize_nick(db_rec.get("nickname") or "")
                        if oid_num in active_live_ids and oid_num not in pending_ids and nn not in oc_nicks:
                            db_rec["status"] = "on_sale"
                            db_rec["sold_at"] = ""
                            db_rec["updated_at"] = _now_str()
                            self._push_event_locked(
                                f"Сверка: лот #{oid_num} ({db_rec['nickname']}) активен на FunPay без заказа -> восстановлен в on_sale"
                            )
                    # Не допускаем дубля, если ready аккаунт уже найден в закрытом/оплаченном заказе или уже выставлен на FunPay
                    elif st == "ready":
                        nn = normalize_nick(db_rec.get("nickname") or "")
                        if nn and nn in oc_nicks:
                            ord_id, ord_rec = oc_nicks[nn]
                            ord_st = str(ord_rec.get("status_name") or "").upper()
                            db_rec["status"] = "refunded" if "REFUND" in ord_st else "sold"
                            db_rec["order_id"] = ord_id
                            db_rec["sold_at"] = db_rec.get("sold_at") or _now_str()
                        else:
                            sum_live = str(db_rec.get("lot_summary") or "").strip() or build_lot_texts(db_rec, self._data["settings"].get("lot_template") or "")["summary_ru"]
                            live_hit = _find_offer_id_by_summary([r for r in rows if not r.get("is_empty")], sum_live)
                            if live_hit:
                                db_rec["status"] = "on_sale"
                                db_rec["offer_id"] = live_hit
                                db_rec["lot_summary"] = sum_live
                                self._push_event_locked(
                                    f"Сверка: {db_rec['nickname']} уже на FunPay (#{live_hit}) -> on_sale"
                                )
                self._data["last_reconcile_at"] = _now_str()
                self._save_locked()
                settings = dict(self._data["settings"])

            published: list[dict[str, Any]] = []
            blocked_reason = ""
            last_error_msg = ""
            retry_in = 0.0
            skipped_errors = 0
            target_slots = int(settings.get("target_active_slots") or DEFAULT_TARGET_SLOTS)
            free_slots = max(0, target_slots - len(rows))
            if self.has_blocking_pending_deletions():
                blocked_reason = "pending_delete"
            elif any(r.get("is_empty") for r in rows):
                blocked_reason = "empty_lots_remaining"
            elif not (settings.get("enabled") or force_fill):
                blocked_reason = "disabled"
            elif time.time() < self._limit_cooldown_until:
                blocked_reason = "limit_cooldown"
            elif free_slots <= 0:
                blocked_reason = "slots_full"
            else:
                to_pub = min(free_slots, max(1, int(max_publish)))
                min_iv = float(settings.get("min_interval_sec") or 6.0)
                attempts = 0
                # Запас попыток: провальные аккаунты помечаются error и пропускаются, не съедая слоты
                max_attempts = to_pub + 4
                # Аккаунты с неопознанной ошибкой FunPay: проверяем на другом аккаунте, виноват ли именно он
                deferred: list[dict[str, Any]] = []

                def _drop_suspect(suspect: dict[str, Any]) -> None:
                    self._funpay_error_strikes.pop(suspect.get("fp_key"), None)
                    self._mark_account_error(str(suspect.get("fp_key")), str(suspect.get("message") or ""))

                cur_rows = list(rows)
                while len(published) < to_pub and attempts < max_attempts:
                    attempts += 1
                    wait = min_iv - (time.time() - self._last_publish_ts)
                    if wait > 0 and attempts == 1 and not force_fill:
                        blocked_reason = "interval_cooldown"
                        retry_in = wait
                        break
                    if wait > 0:
                        time.sleep(wait)
                    res = self.publish_account_to_funpay(
                        acc,
                        acc_method_retry=acc_method_retry,
                        exclude={str(r.get("fp_key")) for r in deferred},
                        live_rows=cur_rows,
                    )
                    if res.get("ok"):
                        published.append(res)
                        oid_s = str(res.get("offer_id") or "").strip()
                        cur_rows.append({
                            "id": int(oid_s) if oid_s.isdigit() else 0,
                            "server": res.get("server") or "",
                            "active": True,
                            "is_empty": False,
                        })
                        if deferred and int(deferred[0].get("strikes") or 0) >= 2:
                            # Другой аккаунт выставился, а этот падает уже не первый раз — убираем его из очереди
                            _drop_suspect(deferred.pop(0))
                            skipped_errors += 1
                        continue
                    code = str(res.get("code") or "publish_error")
                    msg = str(res.get("message") or "").strip()
                    if msg:
                        last_error_msg = msg
                    if res.get("account_error"):
                        # Аккаунт уже помечен error — берём следующий из очереди
                        skipped_errors += 1
                        continue
                    if code == "funpay_error" and res.get("fp_key"):
                        deferred.append(res)
                        if len(deferred) >= 2:
                            # Два разных аккаунта падают одинаково — проблема общая (шаблон лота, CSRF), аккаунты не трогаем
                            break
                        continue
                    if code in ("filtered_empty", "queue_empty") and deferred:
                        # Проверить подозрение не на ком: снимаем аккаунт только после трёх провалов подряд
                        suspect = deferred[0]
                        if int(suspect.get("strikes") or 0) >= 3:
                            _drop_suspect(suspect)
                            skipped_errors += 1
                        break
                    blocked_reason = code
                    break
                if not blocked_reason and deferred:
                    blocked_reason = "funpay_error"
                    last_error_msg = str(deferred[-1].get("message") or last_error_msg)

            with self._lock:
                self._data["funpay_total_lots"] = len(rows) + len(published) - purged_extra
                self._data["funpay_active_lots"] = len(active_rows) + len(published)
                prev_status = str(self._data.get("last_autolist_status") or "")
                cur_status = "ok" if published else (blocked_reason or "idle")
                self._data["last_autolist_status"] = cur_status
                if blocked_reason in ("funpay_error", "form_unavailable", "slot_limit", "rate_limit", "non_json", "unexpected_response", "server_not_found"):
                    err_summary = last_error_msg or blocked_reason
                    self._data["last_autolist_error"] = err_summary[:300]
                    # Фиксируем одну и ту же ошибку (включая slot_limit) не чаще раза в час,
                    # чтобы мигание limit_cooldown <-> slot_limit не забивало журнал событий.
                    recent_same = any(
                        (time.time() - float(e.get("ts") or 0)) < 3600.0 and err_summary in str(e.get("text") or "")
                        for e in (self._data.get("events") or [])[-20:]
                    )
                    if not recent_same and (prev_status != cur_status or cur_status != "slot_limit"):
                        self._push_event_locked(f"⚠️ Автовыставление приостановлено ({blocked_reason}): {err_summary[:180]}", level="warning")
                elif published or blocked_reason in ("slots_full", "disabled", ""):
                    self._data["last_autolist_error"] = ""
                self._save_locked()

            return {
                "ok": True,
                "active_lots": len(active_rows),
                "total_trade_rows": len(rows),
                "funpay_total_lots": len(rows),
                "target_slots": target_slots,
                "free_slots": free_slots,
                "verified_deletions": ver,
                "purged_extra": purged_extra,
                "published": published,
                "blocked_reason": blocked_reason,
                "last_error": last_error_msg,
                "retry_in": retry_in,
                "skipped_errors": skipped_errors,
                "counts": self.get_state_for_miniapp()["counts"],
            }

    def get_on_sale_price_groups(self, level: Optional[int] = None) -> dict[int, list[int]]:
        """Возвращает {effective_price: [offer_id, ...]} для активных on_sale аккаунтов."""
        groups: dict[int, list[int]] = {}
        with self._lock:
            for rec in self._data["accounts"].values():
                if rec.get("status") != "on_sale":
                    continue
                oid_s = str(rec.get("offer_id") or "").strip()
                if not oid_s.isdigit() or int(oid_s) <= 0:
                    continue
                if level is not None and int(rec.get("level") or 0) != int(level):
                    continue
                eff = self._effective_price_locked(rec)
                groups.setdefault(eff, []).append(int(oid_s))
        return groups

    def has_pending_price_sync(self) -> bool:
        with self._lock:
            return bool(self._data.get("pending_price_sync", False))

    def clear_pending_price_sync(self, synced_count: int = 0) -> None:
        with self._lock:
            if self._data.get("pending_price_sync"):
                self._data["pending_price_sync"] = False
                if synced_count > 0:
                    self._push_event_locked(f"Цены {synced_count} активных лотов на FunPay обновлены по новым тирам")
                self._save_locked()
