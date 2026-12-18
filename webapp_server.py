# -*- coding: utf-8 -*-
"""
Сверхлёгкий встроенный HTTP/TLS API-сервер для Telegram Mini App (FunPay).

Работает в том же asyncio-цикле, что и bot.py (0 лишних pip-зависимостей,
~3-5 МБ RAM), напрямую использует живую сессию FunPay (acc) и кэши бота.
Доступ строго только для владельца (TG_USER_ID): двойная проверка
X-Proxy-Secret + криптографическая подпись Telegram WebApp initData (HMAC-SHA256).
"""

import asyncio
import base64
import datetime
import hashlib
import hmac
import io
import json
import logging
import os
import random
import re
import ssl
import string
import time
import urllib.parse
import uuid
from typing import Any

from bs4 import BeautifulSoup
from requests_toolbelt import MultipartEncoder

log = logging.getLogger("funpay-webapp")

MAX_BODY_BYTES = 5 * 1024 * 1024  # 5 MB hard cap (protects 256 MB Kerit RAM)
INIT_DATA_MAX_AGE = 86400         # 24 hours

_CHAT_THANKS_RE = re.compile(
    r"(спасибо|спс|благодар|thanks|thx|(?<!не\s)работает|(?<!не\s)заш[её]л|(?<!не\s)решено|вс[её]\s*ок|норм|отлично|молод|топ|всё\s+хорошо)",
    re.I,
)
_RU_MONTHS_NUM = {
    "янв": 1, "фев": 2, "мар": 3, "апр": 4, "мая": 5, "июн": 6, "июл": 7, "авг": 8, "сен": 9, "окт": 10, "ноя": 11, "дек": 12,
}


def _parse_chat_ts(val: str) -> float | None:
    """Время сообщения из .chat-msg-date FunPay («сегодня, 21:30», «вчера, 21:30», «18 ноября, 21:30»,
    «04.12.2026, 21:30», «21:30:11») в unix timestamp (московское время)."""
    s = str(val or "").strip().lower()
    if not s:
        return None
    msk_tz = datetime.timezone(datetime.timedelta(hours=3))
    m = re.match(r"^(\d{1,2})\.(\d{1,2})\.(\d{2,4})(?:[,\s]+в?[,\s]*|\s+в\s+)(\d{1,2}):(\d{2})(?::(\d{2}))?", s)
    if m:
        dd, mo, yy_s, hh, mi, sec_s = m.groups()
        yy = int(yy_s)
        if yy < 100:
            yy += 2000
        sec = int(sec_s or 0)
        base = datetime.datetime(yy, int(mo), int(dd), int(hh), int(mi), sec, tzinfo=msk_tz)
        return base.timestamp()
    m = re.match(r"^(?:(сегодня|вчера|\d{1,2}\s+[а-я]+(?:\s+\d{4})?)[,\s]+(?:в\s+)?)?(\d{1,2}):(\d{2})(?::(\d{2}))?", s)
    if not m:
        return None
    word = (m.group(1) or "").strip()
    hh, mi, sec = int(m.group(2)), int(m.group(3)), int(m.group(4) or 0)
    now = datetime.datetime.now(msk_tz)
    day = now.replace(hour=hh, minute=mi, second=sec, microsecond=0)
    if word == "вчера":
        day -= datetime.timedelta(days=1)
    elif word and word != "сегодня":
        dm = re.match(r"^(\d{1,2})\s+([а-я]+)(?:\s+(\d{4}))?", word)
        mon = _RU_MONTHS_NUM.get(dm.group(2)[:3]) if dm else None
        if not mon:
            return None
        yy = int(dm.group(3)) if (dm and dm.group(3)) else (now.year if mon <= now.month else now.year - 1)
        day = day.replace(year=yy, month=mon, day=int(dm.group(1)))
    elif day > now + datetime.timedelta(minutes=5):
        day -= datetime.timedelta(days=1)
    return day.timestamp()


def _extract_msg_time_and_ts(raw_html: str) -> tuple[str, float | None]:
    """Достаёт отображаемые дату/время (всегда со временем, если оно есть в title) и unix ts."""
    if not raw_html:
        return "", None
    m_tag = re.search(r'<div\b([^>]*\bchat-msg-date\b[^>]*)>(.*?)</div>', raw_html, re.S | re.I)
    if not m_tag:
        m_tag = re.search(r'class="[^"]*chat-msg-date[^"]*"([^>]*)>([^<]*)<', raw_html, re.S | re.I)
        if not m_tag:
            return "", None
        attrs, inner = m_tag.group(1) or "", m_tag.group(2) or ""
    else:
        attrs, inner = m_tag.group(1) or "", m_tag.group(2) or ""
    vis = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", inner)).strip()
    m_title = re.search(r'\btitle="([^"]+)"', attrs, re.I)
    if not m_title:
        m_title = re.search(r"\btitle='([^']+)'", attrs, re.I)
    title = (m_title.group(1) or "").strip() if m_title else ""
    ts = _parse_chat_ts(title or vis)

    if vis and re.search(r"\b\d{1,2}:\d{2}\b", vis):
        return vis, ts
    if title:
        m_hm = re.search(r"(\d{1,2}:\d{2})", title)
        if m_hm:
            hhmm = m_hm.group(1)
            if vis:
                return f"{vis}, {hhmm}", ts
            if ts is not None:
                dt = datetime.datetime.fromtimestamp(ts, datetime.timezone(datetime.timedelta(hours=3)))
                return dt.strftime("%d.%m.%y, %H:%M"), ts
            return title, ts
    if ts is not None:
        dt = datetime.datetime.fromtimestamp(ts, datetime.timezone(datetime.timedelta(hours=3)))
        return dt.strftime("%d.%m.%y, %H:%M"), ts
    return vis or title, ts


def _parse_online_status_ts(online: bool, status: str) -> float | None:
    """Оценивает примерный unix timestamp последнего визита собеседника на FunPay по его статусу."""
    now = time.time()
    if online:
        return now
    s = re.sub(r"\s+", " ", str(status or "").strip().lower())
    if not s:
        return None
    if ("онлайн" in s or s == "в сети") and "был" not in s and "не " not in s:
        return now
    if "только что" in s or "сейчас" in s:
        return now
    m_rel = re.search(r"(\d+)?\s*(секунд\w*|минут\w*|час\w*|дн\w*|день|суток|сутк\w*|недел\w*)\s+назад", s)
    if m_rel:
        n = int(m_rel.group(1) or 1)
        unit = m_rel.group(2)
        if unit.startswith("сек"):
            return now - n
        if unit.startswith("мин"):
            return now - n * 60
        if unit.startswith("час"):
            return now - n * 3600
        if unit.startswith(("дн", "ден", "сут")):
            return now - n * 86400
        if unit.startswith("нед"):
            return now - n * 7 * 86400
    cleaned = re.sub(r"^(?:был[аи]?\s+(?:в\s+сети\s+)?)", "", s).strip()
    cleaned = re.sub(r"\s+в\s+(\d{1,2}:\d{2})", r", \1", cleaned)
    return _parse_chat_ts(cleaned)


def detect_image_type(raw: bytes) -> tuple[str, str]:
    """(имя файла, content-type) по сигнатуре байтов — не по расширению."""
    if raw[:3] == b"\xff\xd8\xff":
        return "photo.jpg", "image/jpeg"
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return "photo.png", "image/png"
    if raw[:6] in (b"GIF87a", b"GIF89a"):
        return "photo.gif", "image/gif"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "photo.webp", "image/webp"
    raise ValueError("Файл не похож на изображение (JPEG / PNG / GIF / WEBP)")


def upload_chat_image(acc, raw: bytes) -> int:
    """Загружает картинку на FunPay для отправки в чат и возвращает её id.

    FunPayAPI.upload_image всегда подписывает файл как «funpay_cardinal_image.png» с типом
    image/png — даже если внутри JPEG. FunPay проверяет настоящий тип файла и отвечал 400.
    Здесь передаём правдивые имя и тип."""
    name, ctype = detect_image_type(raw)
    boundary = "----WebKitFormBoundary" + "".join(random.sample(string.ascii_letters + string.digits, 16))
    form = MultipartEncoder(fields={"file": (name, raw, ctype), "file_id": "0"}, boundary=boundary)
    headers = {
        "accept": "*/*",
        "x-requested-with": "XMLHttpRequest",
        "content-type": form.content_type,
        "referer": "https://funpay.com/chat/",
    }
    r = acc.method("post", "file/addChatImage", headers, form)
    if getattr(r, "status_code", 200) != 200:
        msg = ""
        try:
            msg = str((r.json() or {}).get("msg") or "").strip()
        except Exception:
            pass
        err = RuntimeError(f"FunPay не принял фото (HTTP {r.status_code}){'. ' + msg if msg else ''}")
        err.funpay_rejected = True  # type: ignore[attr-defined]
        raise err
    try:
        file_id = int(r.json().get("fileId"))
    except Exception:
        raise RuntimeError("FunPay не вернул id загруженного фото")
    return file_id


# ---------------------------------------------------------------------------- #
#                          Аутентификация и безопасность                       #
# ---------------------------------------------------------------------------- #

def verify_proxy_secret(headers: dict[str, str], expected_secret: str) -> bool:
    if not expected_secret:
        return False
    got = headers.get("x-proxy-secret", "")
    return bool(got) and hmac.compare_digest(got, expected_secret)


def verify_telegram_init_data(
    init_data: str,
    bot_token: str,
    allowed_user_id: int,
    max_age: int = INIT_DATA_MAX_AGE,
    now_ts: float | None = None,
) -> tuple[bool, dict | None, str]:
    """Проверяет подпись Telegram WebApp initData по официальному алгоритму HMAC-SHA256."""
    if not init_data or not bot_token or not allowed_user_id:
        return False, None, "missing_auth"
    try:
        pairs = urllib.parse.parse_qsl(init_data, keep_blank_values=True)
    except Exception:
        return False, None, "malformed_init_data"
    data = dict(pairs)
    got_hash = data.pop("hash", "")
    if not got_hash:
        return False, None, "missing_hash"

    check_string = "\n".join(f"{k}={v}" for k, v in sorted(data.items()))
    secret_key = hmac.new(b"WebAppData", bot_token.encode("utf-8"), hashlib.sha256).digest()
    expected_hash = hmac.new(secret_key, check_string.encode("utf-8"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(got_hash.lower(), expected_hash.lower()):
        return False, None, "bad_signature"

    now = time.time() if now_ts is None else now_ts
    try:
        auth_date = int(data.get("auth_date", "0"))
    except ValueError:
        return False, None, "bad_auth_date"
    if auth_date <= 0 or (now - auth_date) > max_age or (auth_date - now) > 300:
        return False, None, "expired_init_data"

    try:
        user = json.loads(data.get("user", "{}"))
    except Exception:
        return False, None, "bad_user_json"
    if int(user.get("id") or 0) != int(allowed_user_id):
        return False, user, "forbidden_user"

    return True, user, "ok"


# ---------------------------------------------------------------------------- #
#                       Парсеры HTML FunPay & Support                          #
# ---------------------------------------------------------------------------- #

def parse_purchases_html(html_text: str) -> list[dict]:
    """Парсит https://funpay.com/orders/ (покупки владельца)."""
    soup = BeautifulSoup(html_text or "", "html.parser")
    out = []
    for a in soup.select("a.tc-item"):
        href = a.get("href") or ""
        m_id = re.search(r"/orders/([A-Z0-9]+)/?", href, re.I)
        oid = m_id.group(1).upper() if m_id else ""
        if not oid:
            continue
        cls = " ".join(a.get("class") or [])
        state = "closed"
        if "info" in cls:
            state = "paid"
        elif "warning" in cls:
            state = "refunded"
        dt_el = a.select_one(".tc-date-time")
        desc_el = a.select_one(".order-desc div") or a.select_one(".tc-desc")
        sub_el = a.select_one(".order-desc .text-muted")
        user_el = a.select_one(".media-user-name")
        status_el = a.select_one(".tc-status")
        price_el = a.select_one(".tc-price")
        out.append({
            "id": oid,
            "date": dt_el.get_text(" ", strip=True) if dt_el else "",
            "description": desc_el.get_text(" ", strip=True) if desc_el else "",
            "subcategory": sub_el.get_text(" ", strip=True) if sub_el else "",
            "seller": user_el.get_text(" ", strip=True) if user_el else "",
            "status_text": status_el.get_text(" ", strip=True) if status_el else "",
            "state": state,
            "price": price_el.get_text(" ", strip=True) if price_el else "",
        })
    return out


def parse_finance_html(html_text: str) -> list[dict]:
    """Парсит https://funpay.com/account/balance (история операций)."""
    soup = BeautifulSoup(html_text or "", "html.parser")
    out = []
    for it in soup.select(".tc-item"):
        dt_el = it.select_one(".tc-date-time")
        left_el = it.select_one(".tc-date-left")
        desc_el = it.select_one(".tc-desc")
        status_el = it.select_one(".tc-status")
        price_el = it.select_one(".tc-price")
        cls = " ".join(it.get("class") or [])
        title = desc_el.get_text(" ", strip=True) if desc_el else ""
        oid_m = re.search(r"#([A-Z0-9]{5,})", title)
        out.append({
            "date": dt_el.get_text(" ", strip=True) if dt_el else "",
            "ago": left_el.get_text(" ", strip=True) if left_el else "",
            "title": title,
            "order_id": oid_m.group(1) if oid_m else "",
            "status": status_el.get_text(" ", strip=True) if status_el else "",
            "amount": price_el.get_text(" ", strip=True) if price_el else "",
            "kind": "pending" if "transaction-status-waiting" in cls else "done",
        })
    return out


def parse_profile_reviews_html(html_text: str) -> dict:
    """Парсит /users/<id>/ — рейтинг, кол-во отзывов и список последних отзывов."""
    soup = BeautifulSoup(html_text or "", "html.parser")
    rating_el = soup.select_one(".big")
    cnt_el = soup.select_one(".rating-full-count")
    reviews = []
    for it in soup.select(".review-item")[:30]:
        head = it.select_one(".review-item-user") or it
        buyer_el = it.select_one(".review-item-order a, .media-user-name")
        order_el = it.select_one(".review-item-order a[href*='/orders/']")
        date_el = it.select_one(".review-item-date")
        detail_el = it.select_one(".review-item-detail")
        text_el = it.select_one(".review-item-text")
        answer_el = it.select_one(".review-item-answer-text")
        stars = 5
        r_div = it.find(class_=re.compile(r"^rating[1-5]$"))
        if r_div:
            for c in (r_div.get("class") or []):
                m = re.match(r"^rating([1-5])$", c)
                if m:
                    stars = int(m.group(1))
                    break
        oid = ""
        if order_el:
            mo = re.search(r"/orders/([A-Z0-9]+)", order_el.get("href", ""), re.I)
            if mo:
                oid = mo.group(1).upper()
        if not oid:
            mo = re.search(r"#([A-Z0-9]{5,})", it.get_text(" ", strip=True))
            if mo:
                oid = mo.group(1).upper()
        # имя покупателя
        author = ""
        user_link = it.select_one(".review-item-user a, .review-item-user .media-user-name")
        if user_link:
            author = user_link.get_text(" ", strip=True)
        elif buyer_el:
            author = buyer_el.get_text(" ", strip=True)
        reviews.append({
            "order_id": oid,
            "author": author,
            "date": date_el.get_text(" ", strip=True) if date_el else "",
            "detail": detail_el.get_text(" ", strip=True) if detail_el else "",
            "stars": stars,
            "text": text_el.get_text(" ", strip=True) if text_el else "",
            "reply": answer_el.get_text(" ", strip=True) if answer_el else "",
        })
    return {
        "rating": rating_el.get_text(" ", strip=True) if rating_el else "",
        "reviews_count": cnt_el.get_text(" ", strip=True) if cnt_el else str(len(reviews)),
        "reviews": reviews,
    }


_TICKET_STATUSES = (
    "В ожидании",
    "Открыта",
    "Открыт",
    "Решена",
    "Решён",
    "Решен",
    "Закрыта",
    "Закрыт",
    "Выполнена",
    "Выполнен",
    "Отклонена",
    "Отклонён",
    "Новая",
    "Новый",
)
_TICKET_STATUS_MAP = {s.lower().replace("ё", "е"): s for s in _TICKET_STATUSES}
_TICKET_STATUS_RE = re.compile(
    r"(?<!\w)(" + "|".join(re.escape(s) for s in _TICKET_STATUSES) + r")(?!\w)",
    re.I,
)
_TICKET_DATE_RE = re.compile(r"(?:назад|сегодня|вчера|только что|\d{2}:\d{2}|\d{2}\.\d{2})", re.I)


def _match_ticket_status(text: str) -> str:
    m = _TICKET_STATUS_RE.search((text or "").replace("ё", "е"))
    if not m:
        m = _TICKET_STATUS_RE.search(text or "")
    if not m:
        return ""
    key = m.group(1).lower().replace("ё", "е")
    return _TICKET_STATUS_MAP.get(key, m.group(1))


def _pick_ticket_card(a, tid: int):
    """Выбирает минимальный DOM-контейнер одной заявки (никогда не общий список)."""
    cur = a
    best = a
    for _ in range(4):
        if cur is None:
            break
        sub_ids = {
            int(x)
            for sub in cur.select('a[href^="/tickets/"]')
            for x in re.findall(r"^/tickets/(\d+)$", sub.get("href", ""))
        }
        if sub_ids and sub_ids != {tid}:
            break
        best = cur
        txt = cur.get_text(" ", strip=True)
        if _match_ticket_status(txt) or _TICKET_DATE_RE.search(txt):
            return cur
        cur = cur.parent
    return best


def parse_tickets_list_html(html_text: str) -> list[dict]:
    """Парсит https://support.funpay.com/tickets."""
    soup = BeautifulSoup(html_text or "", "html.parser")
    tickets = []
    seen = set()
    for a in soup.select('a[href^="/tickets/"]'):
        href = a.get("href", "")
        m = re.match(r"^/tickets/(\d+)$", href)
        if not m:
            continue
        tid = int(m.group(1))
        if tid in seen:
            continue
        seen.add(tid)
        card = _pick_ticket_card(a, tid)
        raw = card.get_text(" | ", strip=True) if card else a.get_text(" ", strip=True)
        parts = [p.strip() for p in raw.split("|") if p.strip() and p.strip() != "-"]
        # Статус сначала ищем в отдельном бейдже/сегменте карточки, потом по границам слов
        status = ""
        for p in parts:
            if p.lower().replace("ё", "е") in _TICKET_STATUS_MAP:
                status = p
                break
        if not status:
            status = _match_ticket_status(raw)
        # Тема и время из остальных сегментов этой карточки
        subject = ""
        updated = ""
        for p in parts:
            if f"#{tid}" in p:
                continue
            if status and p.lower().replace("ё", "е") == status.lower().replace("ё", "е"):
                continue
            if not updated and _TICKET_DATE_RE.search(p):
                updated = p
            elif not subject:
                subject = p
        tickets.append({
            "id": tid,
            "title": f"Заявка #{tid}",
            "subject": subject or "Обращение в поддержку",
            "status": status or "Открыта",
            "updated": updated,
        })
    return tickets


def parse_ticket_detail_html(ticket_id: int, html_text: str) -> dict:
    """Парсит https://support.funpay.com/tickets/<id>."""
    soup = BeautifulSoup(html_text or "", "html.parser")
    title_el = soup.select_one("h1, h2, .ticket-subject, .page-header")
    title = title_el.get_text(" ", strip=True) if title_el else f"Заявка #{ticket_id}"

    # Поля тикета (статус, номер заказа, тема)
    meta = {}
    body_txt = " ".join(soup.body.get_text(" ", strip=True).split()) if soup.body else ""
    m_st = re.search(
        r"\bСтатус\s+(" + "|".join(re.escape(s) for s in _TICKET_STATUSES) + r")(?!\w)",
        body_txt,
        re.I,
    )
    if m_st:
        meta["status"] = _TICKET_STATUS_MAP.get(m_st.group(1).lower().replace("ё", "е"), m_st.group(1))
    oids = sorted(set(re.findall(r"#?((?=[A-Z0-9]*[A-Z])[A-Z0-9]{6,10})\b", body_txt)))
    if oids:
        meta["orders"] = oids[:10]

    comments = []
    for c in soup.select(".ticket-comment"):
        auth_el = c.select_one(".comment-author")
        # В .comment-author часто имя + дата
        auth_txt = auth_el.get_text(" ", strip=True) if auth_el else ""
        # Убираем дубли заголовков и достаём тело
        body_el = c.select_one(".comment-body, .comment-text, .comment-content")
        if body_el:
            msg_txt = body_el.get_text("\n", strip=True)
        else:
            clone_txt = c.get_text("\n", strip=True)
            if auth_txt and clone_txt.startswith(auth_txt):
                clone_txt = clone_txt[len(auth_txt):].strip()
            msg_txt = clone_txt
        imgs = []
        for img in c.select("a[href*='/attachment/'], img"):
            u = img.get("href") or img.get("src") or ""
            if not u or "avatar" in u or u.startswith("data:"):
                continue
            if u.startswith("/"):
                u = "https://support.funpay.com" + u
            if u not in imgs:
                imgs.append(u)
        comments.append({
            "author": auth_txt,
            "text": msg_txt,
            "attachments": imgs,
        })

    can_reply = bool(soup.select_one('textarea[name="add_comment[comment][body_html]"]'))
    return {
        "id": ticket_id,
        "title": title,
        "status": meta.get("status", ""),
        "orders": meta.get("orders", []),
        "can_reply": can_reply,
        "comments": comments,
    }


def parse_offer_form_html(html_text: str, node_id: int, offer_id: int) -> dict:
    """Разбирает реальную HTML-форму FunPay lots/offerEdit в удобную JSON-схему."""
    soup = BeautifulSoup(html_text or "", "html.parser")
    form = soup.select_one("form.form-offer-editor") or soup.select_one("form")
    if not form:
        raise RuntimeError("Форма редактирования лота не найдена (возможно, устарела сессия)")

    fields = []
    raw_hidden = {}
    summary_ru = ""
    summary_en = ""
    desc_ru = ""
    desc_en = ""
    price = ""
    amount = ""
    active = True
    auto_delivery = False
    secrets = ""

    for el in form.select("input, textarea, select"):
        name = el.get("name")
        if not name:
            continue
        tag = el.name
        itype = (el.get("type") or "").lower()
        if tag == "input" and itype == "hidden":
            raw_hidden[name] = el.get("value") or ""
            continue
        if name == "fields[summary][ru]":
            summary_ru = el.get("value") or ""
            continue
        if name == "fields[summary][en]":
            summary_en = el.get("value") or ""
            continue
        if name == "fields[desc][ru]":
            desc_ru = el.get_text() or ""
            continue
        if name == "fields[desc][en]":
            desc_en = el.get_text() or ""
            continue
        if name == "price":
            price = el.get("value") or ""
            continue
        if name == "amount":
            amount = el.get("value") or ""
            continue
        if name == "active":
            active = el.has_attr("checked")
            continue
        if name == "auto_delivery":
            auto_delivery = el.has_attr("checked")
            continue
        if name == "secrets":
            secrets = el.get_text() or ""
            continue
        if name in ("deleted", "location", "csrf_token", "form_created_at", "node_id", "offer_id"):
            continue

        # Ищем человекочитаемый label
        grp = el.find_parent(class_=re.compile(r"form-group"))
        lbl_el = grp.select_one("label") if grp else None
        label = lbl_el.get_text(" ", strip=True) if lbl_el else name

        if tag == "select":
            options = []
            selected = ""
            for opt in el.select("option"):
                val = opt.get("value") or ""
                txt = opt.get_text(" ", strip=True)
                if opt.has_attr("selected"):
                    selected = val
                options.append({"value": val, "label": txt})
            fields.append({
                "name": name, "label": label, "kind": "select",
                "value": selected, "options": options,
            })
        elif tag == "textarea":
            fields.append({
                "name": name, "label": label, "kind": "textarea",
                "value": el.get_text() or "",
            })
        elif itype == "checkbox":
            fields.append({
                "name": name, "label": label, "kind": "checkbox",
                "value": bool(el.has_attr("checked")),
            })
        else:
            fields.append({
                "name": name, "label": label, "kind": "text",
                "value": el.get("value") or "",
            })

    return {
        "node_id": int(raw_hidden.get("node_id") or node_id or 0),
        "offer_id": int(raw_hidden.get("offer_id") or offer_id or 0),
        "summary_ru": summary_ru,
        "summary_en": summary_en,
        "desc_ru": desc_ru,
        "desc_en": desc_en,
        "price": price,
        "amount": amount,
        "active": active,
        "auto_delivery": auto_delivery,
        "secrets": secrets,
        "fields": fields,
    }


_GENERIC_OFFER_HEADERS = {"ваши предложения", "мои предложения", "your offers", "my offers", ""}


def _is_black_russia_node(node_id: int, title: str = "") -> bool:
    t = (title or "").strip().lower()
    return int(node_id) == 1442 or "black russia" in t or "блек раш" in t


def parse_trade_node_offers(html_text: str, node_id: int, default_title: str = "") -> tuple[str, list[dict]]:
    """Парсит https://funpay.com/lots/<node_id>/trade — ВСЕ лоты (активные, выключенные, пустые)."""
    soup = BeautifulSoup(html_text or "", "html.parser")
    node_title = (default_title or "").strip()
    h1 = soup.select_one("h1")
    h1_txt = h1.get_text(" ", strip=True) if h1 else ""
    if h1_txt and h1_txt.strip().lower() not in _GENERIC_OFFER_HEADERS:
        node_title = h1_txt
    if not node_title or node_title.strip().lower() in _GENERIC_OFFER_HEADERS:
        crumbs = [c.get_text(" ", strip=True) for c in soup.select(".breadcrumb li, ol.breadcrumb li") if c.get_text(strip=True)]
        crumbs = [c for c in crumbs if c.lower() not in _GENERIC_OFFER_HEADERS and "funpay" not in c.lower()]
        if crumbs:
            node_title = " • ".join(crumbs[-2:]) if len(crumbs) >= 2 else crumbs[-1]
    if not node_title or node_title.strip().lower() in _GENERIC_OFFER_HEADERS:
        node_title = "Аккаунты Black Russia" if int(node_id) == 1442 else f"Раздел #{node_id}"
    offers = []
    for a in soup.select('a.tc-item[href*="offer="]'):
        href = a.get("href", "")
        m = re.search(r"offer=(\d+)", href)
        if not m:
            continue
        oid = int(m.group(1))
        cls = " ".join(a.get("class") or [])
        inactive = "warning" in cls
        srv_el = a.select_one(".tc-server")
        desc_el = a.select_one(".tc-desc-text") or a.select_one(".tc-desc")
        amt_el = a.select_one(".tc-amount")
        pr_el = a.select_one(".tc-price")
        amt_txt = amt_el.get_text(" ", strip=True) if amt_el else ""
        is_empty = bool(re.match(r"^0(?:\s*шт\.?)?$", amt_txt))
        offers.append({
            "id": oid,
            "node_id": node_id,
            "node_title": node_title,
            "server": srv_el.get_text(" ", strip=True) if srv_el else "",
            "title": desc_el.get_text(" ", strip=True) if desc_el else f"Лот #{oid}",
            "amount": amt_txt,
            "is_empty": is_empty,
            "active": not inactive,
            "price": pr_el.get_text(" ", strip=True) if pr_el else "",
            "price_num": _extract_float(pr_el.get_text(" ", strip=True) if pr_el else ""),
        })
    return node_title, offers


def _extract_float(txt: str) -> float | None:
    m = re.search(r"(\d+(?:[.,]\d+)?)", (txt or "").replace(" ", ""))
    if not m:
        return None
    try:
        return float(m.group(1).replace(",", "."))
    except ValueError:
        return None


_EN_LAYOUT_CHARS = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`"
_RU_LAYOUT_CHARS = "йцукенгшщзхъфывапролджэячсмитьбюё"
_EN_TO_RU_TRANS = str.maketrans(_EN_LAYOUT_CHARS, _RU_LAYOUT_CHARS)
_RU_TO_EN_TRANS = str.maketrans(_RU_LAYOUT_CHARS, _EN_LAYOUT_CHARS)


def _normalize_search_text(text: Any) -> str:
    return str(text or "").lower().replace("ё", "е")


def _swap_keyboard_layout(tok: str) -> str:
    low = _normalize_search_text(tok)
    if re.search(r"[а-я]", low):
        return low.translate(_RU_TO_EN_TRANS)
    if re.search(r"[a-z]", low):
        return low.translate(_EN_TO_RU_TRANS)
    return low


def _search_tokens(query: str) -> list[str]:
    parts = [p.strip() for p in re.split(r"[\s,]+", _normalize_search_text(query)) if p.strip()]
    out: list[str] = []
    for p in parts:
        clean = p.lstrip("#")
        if clean:
            out.append(clean)
    return out


def _extract_order_id_query(query: str) -> str:
    toks = _search_tokens(query)
    if len(toks) != 1:
        return ""
    tok = toks[0].upper()
    if re.fullmatch(r"[A-Z0-9]{6,10}", tok) and re.search(r"[A-Z]", tok) and re.search(r"\d", tok):
        return tok
    return ""


def _match_search(haystack: str, query: str) -> bool:
    toks = _search_tokens(query)
    if not toks:
        return True
    hay = _normalize_search_text(haystack)
    for tok in toks:
        if tok in hay:
            continue
        sw = _swap_keyboard_layout(tok)
        if len(sw) >= 2 and sw != tok and sw in hay:
            continue
        return False
    return True


# ---------------------------------------------------------------------------- #
#                           Основной сервер Mini App                           #
# ---------------------------------------------------------------------------- #

class MiniAppServer:
    """Лёгкий asyncio HTTP/TLS сервер для Mini App API поверх контекста bot.py."""

    def __init__(self, ctx: dict[str, Any]):
        self.ctx = ctx
        self._cache: dict[str, tuple[float, Any]] = {}
        self._inflight: dict[str, asyncio.Future] = {}
        self._jobs: dict[str, dict] = {}
        self._server: asyncio.AbstractServer | None = None
        self._started_at = time.time()
        self._boot_id = uuid.uuid4().hex[:12]
        self._support_sess: tuple[float, Any, Any] | None = None
        self._prewarm_task: asyncio.Task | None = None
        self._chat_avatars: dict[int, str] = {}
        self._chat_uids: dict[int, int] = {}
        self._chat_online_cache: dict[int, tuple[float, bool, str]] = {}
        self._chat_online_inflight: dict[int, asyncio.Task] = {}
        self._chat_msgs_cache: dict[int, tuple[float, list[dict], int, str]] = {}
        self._chat_prefetch_ts: float = 0.0
        self._chat_problem_cache: dict[int, tuple[float, tuple, dict]] = {}
        self._order_review_cache: dict[str, tuple[float, int | None, str]] = {}
        self._order_lookup_cache: dict[str, tuple[float, dict | None]] = {}
        self._ticket_search_meta: dict[int, dict[str, str]] = {}
        self._last_good_balance: dict[str, Any] | None = None
        self._live_rev: dict[str, int] = {
            "chats": 1,
            "orders": 1,
            "lots": 1,
            "blru": 1,
            "tickets": 1,
            "profile": 1,
            "bot": 1,
            "analysis": 1,
        }
        self._live_all: int = 1
        self._last_log_sig: tuple[int, float] | None = None

    def _cget(self, key: str, default=None):
        val = self.ctx.get(key, default)
        return val() if callable(val) and key.startswith("_get_") else val

    async def _cached(self, key: str, ttl: float, loader, force: bool = False):
        now = time.time()
        if not force and key in self._cache:
            ts, val = self._cache[key]
            if now - ts < ttl:
                return val
        if key in self._inflight and not self._inflight[key].done():
            return await self._inflight[key]
        loop = asyncio.get_running_loop()
        fut = loop.create_future()
        self._inflight[key] = fut
        try:
            val = await loader()
            self._cache[key] = (time.time(), val)
            if not fut.done():
                fut.set_result(val)
            return val
        except Exception as e:
            if not fut.done():
                fut.set_exception(e)
            raise
        finally:
            if self._inflight.get(key) is fut:
                self._inflight.pop(key, None)

    _TOPIC_MAP = {
        "chats_list": "chats",
        "chats:": "chats",
        "chats_analysis": "analysis",
        "sells": "orders",
        "purchases": "orders",
        "orders": "orders",
        "all_lots": "lots",
        "tickets": "tickets",
        "balance": "profile",
        "profile": "profile",
        "finance": "profile",
        "blru": "blru",
        "bot": "bot",
    }

    def _topics_for_prefixes(self, *prefixes: str) -> list[str]:
        topics: list[str] = []
        for p in prefixes:
            pl = str(p or "").lower()
            for pref, topic in self._TOPIC_MAP.items():
                if pl.startswith(pref):
                    topics.append(topic)
        return list(set(topics))

    async def _cached_swr(self, key: str, ttl: float, stale_ttl: float, loader, force: bool = False):
        """Возвращает свежие данные, а если кэш слегка устарел (ttl <= age < stale_ttl) — отдаёт его мгновенно и обновляет в фоне."""
        now = time.time()
        if not force and key in self._cache:
            ts, val = self._cache[key]
            age = now - ts
            if age < ttl:
                return val
            if age < stale_ttl:
                if key not in self._inflight or self._inflight[key].done():
                    prev_pair = self._cache.get(key)
                    async def _bg():
                        try:
                            new_val = await self._cached(key, 0.0, loader, force=True)
                            if key == "profile" and isinstance(new_val, dict) and (
                                not (new_val.get("stats") or {}) or self._balance_unhealthy(new_val.get("balance"))
                            ):
                                if prev_pair is not None:
                                    self._cache[key] = prev_pair
                                else:
                                    self._cache.pop(key, None)
                                return
                            if key == "finance" and isinstance(new_val, dict) and self._balance_unhealthy(new_val.get("balance")):
                                if prev_pair is not None:
                                    self._cache[key] = prev_pair
                                else:
                                    self._cache.pop(key, None)
                                return
                            tps = self._topics_for_prefixes(key)
                            if tps:
                                self._bump_live(*tps)
                        except Exception as e:
                            log.debug("MiniApp SWR refresh %s skipped: %s", key, e)
                    asyncio.create_task(_bg())
                return val
        return await self._cached(key, ttl, loader, force=force)

    def _bump_live(self, *topics: str):
        bumped = False
        for t in topics:
            k = str(t or "").strip().lower()
            if k in self._live_rev:
                self._live_rev[k] += 1
                bumped = True
        if bumped or not topics:
            self._live_all += 1

    async def refresh_profile_in_place(self, include_finance: bool = False) -> None:
        """Обновляет баланс, профиль (и при необходимости финансы) в фоне БЕЗ удаления старого кэша из RAM,
        чтобы вкладка «Профиль» всегда открывалась мгновенно за ~0 мс и пушила готовые данные через pulse."""
        try:
            acc = self._acc()
            if not acc:
                return
            await self._load_balance_cached(10.0, 300.0, force=True)
            new_prof = await self._build_profile_payload(force=False)
            if isinstance(new_prof, dict) and (new_prof.get("stats") or {}) and not self._balance_unhealthy(new_prof.get("balance")):
                self._cache["profile"] = (time.time(), new_prof)
            full_st_fn = self.ctx.get("collect_full_stats")
            if callable(full_st_fn):
                try:
                    new_hist = await asyncio.to_thread(full_st_fn, False)
                    if isinstance(new_hist, dict) and new_hist.get("summary") is not None:
                        self._cache["stats_history"] = (time.time(), new_hist)
                except Exception:
                    pass
            if include_finance:
                new_fin = await self._build_finance_payload(force=False)
                if isinstance(new_fin, dict) and not self._balance_unhealthy(new_fin.get("balance")):
                    self._cache["finance"] = (time.time(), new_fin)
            self._bump_live("profile")
        except Exception as e:
            log.debug("MiniApp refresh_profile_in_place skipped: %s", e)

    def schedule_profile_refresh(self, include_finance: bool = False, delay: float = 0.2) -> None:
        try:
            loop = asyncio.get_running_loop()
            in_loop_thread = True
        except RuntimeError:
            loop = getattr(self, "_loop", None)
            in_loop_thread = False
        if loop is None or loop.is_closed():
            return

        def _launch():
            cur = getattr(self, "_profile_bg_task", None)
            if cur is not None and not cur.done():
                if include_finance:
                    self._profile_bg_want_fin = True
                return
            self._profile_bg_want_fin = bool(include_finance)

            async def _runner():
                if delay > 0:
                    await asyncio.sleep(delay)
                want_fin = bool(getattr(self, "_profile_bg_want_fin", False))
                self._profile_bg_want_fin = False
                await self.refresh_profile_in_place(include_finance=want_fin)

            self._profile_bg_task = loop.create_task(_runner())

        if in_loop_thread:
            _launch()
        else:
            try:
                loop.call_soon_threadsafe(_launch)
            except Exception:
                pass

    def _invalidate(self, *prefixes: str):
        swr_keep_keys = ("profile", "finance", "balance", "stats_history")
        need_prof_bg = False
        need_fin_bg = False
        now_inv = time.time()
        for k in list(self._cache):
            if any(k.startswith(p) for p in prefixes):
                if k in swr_keep_keys:
                    # Не удаляем тяжёлый снимок из RAM (иначе следующий клик ждёт 5+ с) —
                    # помечаем его слегка устаревшим для SWR и сразу обновляем в фоне!
                    _, old_val = self._cache[k]
                    self._cache[k] = (now_inv - 120.0, old_val)
                    need_prof_bg = True
                    if k == "finance":
                        need_fin_bg = True
                else:
                    self._cache.pop(k, None)
        if any(str(p).startswith(("profile", "balance", "finance")) for p in prefixes):
            need_prof_bg = True
            if any(str(p).startswith("finance") for p in prefixes):
                need_fin_bg = True
        topics = self._topics_for_prefixes(*prefixes)
        if topics:
            self._bump_live(*topics)
        if need_prof_bg:
            self.schedule_profile_refresh(include_finance=need_fin_bg, delay=0.2)

    # ---- HTTP protocol handler ----

    async def start(
        self,
        host: str = "0.0.0.0",
        port: int = 20348,
        tls_cert: str = "",
        tls_key: str = "",
    ):
        ssl_ctx = None
        if tls_cert and tls_key and os.path.isfile(tls_cert) and os.path.isfile(tls_key):
            ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ssl_ctx.minimum_version = ssl.TLSVersion.TLSv1_2
            ssl_ctx.load_cert_chain(certfile=tls_cert, keyfile=tls_key)
            try:
                ssl_ctx.set_alpn_protocols(["http/1.1"])
            except Exception:
                pass
        self._server = await asyncio.start_server(
            self._handle_conn, host=host, port=port, ssl=ssl_ctx, limit=65536,
            reuse_address=True, backlog=64,
        )
        try:
            self._loop = asyncio.get_running_loop()
        except RuntimeError:
            self._loop = None
        proto = "HTTPS (TLS)" if ssl_ctx else "HTTP"
        log.info("MiniApp API запущен: %s на %s:%s", proto, host, port)
        try:
            self._prewarm_task = asyncio.create_task(self._prewarm())
        except Exception:
            pass
        return self._server

    async def _prewarm(self):
        """Поэтапный тихий прогрев всех тяжёлых экранов (чаты, баланс, профиль, лоты, заказы, финансы, тикеты)."""
        await asyncio.sleep(2.5)
        try:
            acc = self._acc()
            if not acc:
                return
            raw_chats = await self._cached_swr("chats_list", 5.0, 300.0, self._load_chats_raw, force=False)
            if raw_chats:
                self._schedule_prefetch_top_chats(raw_chats, limit=6)
            await asyncio.sleep(5.0)
            await self._load_balance_cached(force=False)
            await asyncio.sleep(3.0)
            await self._api_profile(False)
            await asyncio.sleep(1.5)
            await self._api_stats_history(False)
            await asyncio.sleep(2.5)
            await self._cached("sells:None:", 20.0, lambda: asyncio.to_thread(acc.get_sells, None, True, True, True, None, None, None, None))
            await asyncio.sleep(2.5)
            await self._api_finance(False)
            await asyncio.sleep(2.5)
            await self._api_tickets_list(False)
            await asyncio.sleep(4.0)
            await self._cached("all_lots_br", 120.0, lambda: self._load_all_lots_safe(only_br=True))
            await asyncio.sleep(4.0)
            await self._api_chats_analysis(False, False)
        except Exception as e:
            log.debug("MiniApp prewarm skipped: %s", e)

    async def _get_support_sess(self, force: bool = False):
        now = time.time()
        if not force and self._support_sess is not None and (now - self._support_sess[0]) < 720.0:
            return self._support_sess[1], self._support_sess[2]
        sess_fn = self.ctx.get("_support_session")
        s, isolate = await asyncio.to_thread(sess_fn)
        self._support_sess = (time.time(), s, isolate)
        return s, isolate

    async def _support_get(self, url: str):
        last_err = None
        for attempt in range(3):
            s, isolate = await self._get_support_sess(attempt > 0)
            try:
                isolate("support.funpay.com")
                r = await asyncio.to_thread(s.get, url, timeout=15)
                if r.status_code in (401, 403) or "funpay.com/account/login" in str(getattr(r, "url", "")):
                    self._support_sess = None
                    s, isolate = await self._get_support_sess(True)
                    isolate("support.funpay.com")
                    r = await asyncio.to_thread(s.get, url, timeout=15)
                return r, s, isolate
            except Exception as e:
                last_err = e
                self._support_sess = None
                if attempt < 2:
                    await asyncio.sleep(0.35 * (attempt + 1))
                    continue
                raise last_err

    async def stop(self):
        if self._prewarm_task is not None and not self._prewarm_task.done():
            self._prewarm_task.cancel()
        prof_task = getattr(self, "_profile_bg_task", None)
        if prof_task is not None and not prof_task.done():
            prof_task.cancel()
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()
            self._server = None

    async def _send_json(self, writer: asyncio.StreamWriter, status: int, payload: Any, keep_alive: bool = False):
        reason = {
            200: "OK", 201: "Created", 400: "Bad Request", 401: "Unauthorized",
            403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed",
            413: "Payload Too Large", 500: "Internal Server Error", 502: "Bad Gateway",
        }.get(status, "OK")
        body = json.dumps(payload, ensure_ascii=False, default=str).encode("utf-8")
        conn_hdr = "Connection: keep-alive\r\nKeep-Alive: timeout=60, max=200\r\n" if keep_alive else "Connection: close\r\n"
        head = (
            f"HTTP/1.1 {status} {reason}\r\n"
            f"Content-Type: application/json; charset=utf-8\r\n"
            f"Content-Length: {len(body)}\r\n"
            f"Cache-Control: no-store\r\n"
            f"{conn_hdr}\r\n"
        ).encode("ascii")
        writer.write(head + body)
        await writer.drain()

    async def _handle_conn(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        req_count = 0
        try:
            while req_count < 200:
                try:
                    raw_line = await asyncio.wait_for(reader.readline(), timeout=65.0 if req_count > 0 else 15.0)
                except asyncio.TimeoutError:
                    if req_count > 0:
                        return
                    raise
                if not raw_line:
                    return
                req_count += 1
                req_line = raw_line.decode("latin-1", "replace").strip()
                parts = req_line.split(" ")
                if len(parts) < 2:
                    await self._send_json(writer, 400, {"ok": False, "error": "Malformed request"}, keep_alive=False)
                    return
                method = parts[0].upper()
                raw_target = parts[1]
                proto = parts[2].upper() if len(parts) > 2 else "HTTP/1.0"

                headers: dict[str, str] = {}
                for _ in range(100):
                    hl = await asyncio.wait_for(reader.readline(), timeout=10.0)
                    if hl in (b"\r\n", b"\n", b""):
                        break
                    if b":" in hl:
                        k, v = hl.decode("latin-1", "replace").split(":", 1)
                        headers[k.strip().lower()] = v.strip()

                conn_val = str(headers.get("connection") or "").lower()
                want_keep = ("HTTP/1.1" in proto) and ("close" not in conn_val)

                content_len = 0
                if "content-length" in headers:
                    try:
                        content_len = int(headers["content-length"])
                    except ValueError:
                        await self._send_json(writer, 400, {"ok": False, "error": "Invalid Content-Length"}, keep_alive=False)
                        return
                    if content_len < 0 or content_len > MAX_BODY_BYTES:
                        await self._send_json(writer, 413, {"ok": False, "error": "Payload exceeds 5 MB limit"}, keep_alive=False)
                        return

                body_bytes = b""
                if content_len > 0:
                    body_bytes = await asyncio.wait_for(reader.readexactly(content_len), timeout=30.0)

                parsed = urllib.parse.urlsplit(raw_target)
                path = parsed.path
                qs = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query, keep_blank_values=True).items()}

                status, resp = await self.dispatch(method, path, qs, headers, body_bytes)
                await self._send_json(writer, status, resp, keep_alive=want_keep)
                if not want_keep:
                    return
        except asyncio.TimeoutError:
            try:
                await self._send_json(writer, 408, {"ok": False, "error": "Request timeout", "retryable": True}, keep_alive=False)
            except Exception:
                pass
        except (ConnectionResetError, BrokenPipeError, EOFError, asyncio.IncompleteReadError) as e:
            log.debug("MiniApp HTTP client disconnected: %s", e)
        except Exception as e:
            if "connection lost" in str(e).lower():
                log.debug("MiniApp HTTP client connection lost: %s", e)
            else:
                log.exception("MiniApp HTTP handler error: %s", e)
                try:
                    await self._send_json(writer, 500, {"ok": False, "error": str(e), "retryable": True}, keep_alive=False)
                except Exception:
                    pass
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    # ---- Router + Auth ----

    def _extract_blru_token(self, headers: dict[str, str]) -> str:
        tok = str(headers.get("x-blru-token") or "").strip()
        if tok:
            return tok
        auth = str(headers.get("authorization") or "").strip()
        if auth.lower().startswith("bearer "):
            return auth[7:].strip()
        return ""

    async def dispatch(
        self,
        method: str,
        path: str,
        qs: dict[str, str],
        headers: dict[str, str],
        body_bytes: bytes,
    ) -> tuple[int, dict]:
        # Отдельный канал синхронизации ПК BlRu (без Telegram initData, с криптостойким X-Blru-Token)
        if path in ("/api/blru/sync", "/api/blru/sync/ping"):
            mgr = self.ctx.get("blru_manager")
            expected_secret = str(self.ctx.get("WEBAPP_PROXY_SECRET", "") or "")
            if headers.get("x-proxy-secret") and not verify_proxy_secret(headers, expected_secret):
                return 403, {"ok": False, "error": "Forbidden proxy"}
            if mgr is None or not mgr.verify_sync_token(self._extract_blru_token(headers)):
                return 403, {"ok": False, "error": "Invalid BlRu sync token"}
            body_sync: dict = {}
            if body_bytes:
                try:
                    body_sync = json.loads(body_bytes.decode("utf-8"))
                    if not isinstance(body_sync, dict):
                        return 400, {"ok": False, "error": "JSON body must be object"}
                except Exception:
                    return 400, {"ok": False, "error": "Invalid JSON body"}
            try:
                if path == "/api/blru/sync/ping" and method == "GET":
                    return 200, {"ok": True, "data": await self._api_blru_sync_ping()}
                if path == "/api/blru/sync" and method == "POST":
                    return 200, {"ok": True, "data": await self._api_blru_sync(body_sync)}
                return 405, {"ok": False, "error": f"Method not allowed: {method}"}
            except Exception as e:
                log.warning("BlRu sync API %s error: %s", path, e)
                return 400, {"ok": False, "error": str(e)}

        expected_secret = str(self.ctx.get("WEBAPP_PROXY_SECRET", "") or "")
        if not verify_proxy_secret(headers, expected_secret):
            return 403, {"ok": False, "error": "Forbidden"}

        if method == "GET" and path == "/health":
            acc = self._acc()
            return 200, {
                "ok": True,
                "boot_id": self._boot_id,
                "uptime": int(time.time() - self._started_at),
                "funpay_user": getattr(acc, "username", None) if acc else None,
            }

        ok_auth, _user, auth_reason = verify_telegram_init_data(
            headers.get("x-telegram-init-data", ""),
            str(self.ctx.get("BOT_TOKEN", "") or ""),
            int(self.ctx.get("TG_USER_ID", 0) or 0),
        )
        if not ok_auth:
            code = 403 if auth_reason == "forbidden_user" else 401
            return code, {"ok": False, "error": f"Auth failed: {auth_reason}"}

        body: dict = {}
        if body_bytes:
            try:
                body = json.loads(body_bytes.decode("utf-8"))
                if not isinstance(body, dict):
                    return 400, {"ok": False, "error": "JSON body must be object"}
            except Exception:
                return 400, {"ok": False, "error": "Invalid JSON body"}

        try:
            return await self._route(method, path, qs, body)
        except Exception as e:
            err_s = str(e)
            retryable = any(w in err_s.lower() for w in ("ssl", "eof", "timeout", "connection", "502", "503", "429"))
            payload = {"ok": False, "error": err_s, "retryable": retryable}
            if getattr(e, "retry_png", False):
                payload["retry_png"] = True
            log.warning("MiniApp API %s %s error: %s", method, path, err_s)
            return (502 if retryable else 400), payload

    def _acc(self):
        fn = self.ctx.get("get_acc")
        return fn() if callable(fn) else self.ctx.get("acc")

    async def _route(self, method: str, path: str, qs: dict[str, str], body: dict) -> tuple[int, dict]:
        force = qs.get("refresh") in ("1", "true")

        # 1. Bootstrap & Live pulse
        if method == "GET" and path == "/api/bootstrap":
            return 200, {"ok": True, "data": await self._api_bootstrap(force)}

        if method == "GET" and path == "/api/live/pulse":
            return 200, {"ok": True, "data": self._api_live_pulse()}

        # 2. Chats
        if method == "GET" and path == "/api/chats":
            return 200, {"ok": True, "data": await self._api_chats(qs.get("q", ""), qs.get("filter", "all"), force)}

        if method == "GET" and path == "/api/chats/analysis":
            return 200, {"ok": True, "data": await self._api_chats_analysis(force, async_mode=qs.get("async") in ("1", "true"))}

        m = re.match(r"^/api/chats/(\d+)/note$", path)
        if m and method == "POST":
            cid = int(m.group(1))
            name = self.ctx.get("chat_names", {}).get(cid, "")
            return 200, {"ok": True, "data": self._api_note_set(f"chat:{cid}", {**body, "name": name})}

        m = re.match(r"^/api/orders/([A-Za-z0-9]+)/note$", path)
        if m and method == "POST":
            return 200, {"ok": True, "data": self._api_note_set(f"order:{m.group(1).upper()}", body)}

        m = re.match(r"^/api/chats/(\d+)/messages$", path)
        if m:
            cid = int(m.group(1))
            if method == "GET":
                after_id = int(qs.get("after_id", "0") or 0)
                fast = qs.get("fast") in ("1", "true")
                swr = qs.get("swr") in ("1", "true")
                return 200, {"ok": True, "data": await self._api_chat_messages(cid, after_id, fast=fast, swr=swr)}
            if method == "POST":
                return 200, {"ok": True, "data": await self._api_chat_send(cid, str(body.get("text") or ""))}

        m = re.match(r"^/api/chats/(\d+)/image$", path)
        if m and method == "POST":
            cid = int(m.group(1))
            return 200, {"ok": True, "data": await self._api_chat_send_image(cid, body)}

        m = re.match(r"^/api/chats/(\d+)/orders$", path)
        if m and method == "GET":
            cid = int(m.group(1))
            return 200, {"ok": True, "data": await self._api_chat_orders(cid, qs.get("buyer", ""), force)}

        m = re.match(r"^/api/chats/(\d+)/ai$", path)
        if m and method == "POST":
            cid = int(m.group(1))
            return 200, {"ok": True, "data": await self._api_chat_ai_action(cid, str(body.get("action") or ""))}

        m = re.match(r"^/api/chats/(\d+)/ban$", path)
        if m and method == "POST":
            cid = int(m.group(1))
            return 200, {"ok": True, "data": await self._api_chat_ban(cid, bool(body.get("banned")), str(body.get("name") or ""))}

        # 3. Orders
        if method == "GET" and path == "/api/orders":
            return 200, {"ok": True, "data": await self._api_orders(
                qs.get("type", "sales"), qs.get("state", ""), qs.get("q", ""), qs.get("start_from", ""), force
            )}

        m = re.match(r"^/api/orders/([A-Za-z0-9]+)$", path)
        if m and method == "GET":
            return 200, {"ok": True, "data": await self._api_order_detail(m.group(1).upper())}

        m = re.match(r"^/api/orders/([A-Za-z0-9]+)/refund$", path)
        if m and method == "POST":
            if not body.get("confirm"):
                return 400, {"ok": False, "error": "Требуется подтверждение возврата (confirm=true)"}
            return 200, {"ok": True, "data": await self._api_order_refund(m.group(1).upper())}

        m = re.match(r"^/api/orders/([A-Za-z0-9]+)/review$", path)
        if m:
            oid = m.group(1).upper()
            if method == "POST":
                return 200, {"ok": True, "data": await self._api_order_review(oid, str(body.get("text") or ""), body.get("rating"))}
            if method == "DELETE":
                return 200, {"ok": True, "data": await self._api_order_review_delete(oid)}

        # 4. Lots
        if method == "GET" and path == "/api/lots":
            scope = (qs.get("scope", "br") or "br").strip().lower()
            return 200, {"ok": True, "data": await self._api_lots(qs.get("q", ""), qs.get("state", "all"), qs.get("node", ""), force, scope=scope)}

        if method == "GET" and path == "/api/lots/calc":
            node_id = int(qs.get("node", "1442") or 1442)
            pr_val = _extract_float(qs.get("price", "0")) or 0.0
            return 200, {"ok": True, "data": await self._api_lots_calc(node_id, pr_val)}

        if method == "GET" and path == "/api/lots/form":
            node_id = int(qs.get("node", "0") or 0)
            offer_id = int(qs.get("offer", "0") or 0)
            return 200, {"ok": True, "data": await self._api_lot_form(node_id, offer_id)}

        if method == "POST" and path == "/api/lots/save":
            return 200, {"ok": True, "data": await self._api_lot_save(body)}

        if method == "POST" and path == "/api/lots/raise":
            return 200, {"ok": True, "data": await self._api_lots_raise()}

        if method == "POST" and path == "/api/lots/bulk-price":
            return 200, {"ok": True, "data": await self._api_lots_bulk_price(body)}

        m = re.match(r"^/api/jobs/([a-zA-Z0-9_-]+)$", path)
        if m and method == "GET":
            job = self._jobs.get(m.group(1))
            if not job:
                return 404, {"ok": False, "error": "Задача не найдена"}
            return 200, {"ok": True, "data": job}

        # 5. Support tickets
        if method == "GET" and path == "/api/tickets":
            return 200, {"ok": True, "data": await self._api_tickets_list(force)}

        if method == "POST" and path == "/api/tickets":
            return 200, {"ok": True, "data": await self._api_ticket_create(body)}

        if method == "GET" and path == "/api/tickets/attachment":
            return 200, {"ok": True, "data": await self._api_ticket_attachment(qs.get("url", ""))}

        m = re.match(r"^/api/tickets/(\d+)$", path)
        if m and method == "GET":
            return 200, {"ok": True, "data": await self._api_ticket_detail(int(m.group(1)))}

        m = re.match(r"^/api/tickets/(\d+)/reply$", path)
        if m and method == "POST":
            return 200, {"ok": True, "data": await self._api_ticket_reply(int(m.group(1)), body)}

        m = re.match(r"^/api/reviews/([A-Za-z0-9]+)/ai-ticket/(draft|submit)$", path)
        if m and method == "POST":
            oid_rv = m.group(1).upper()
            if m.group(2) == "draft":
                return 200, {"ok": True, "data": await self._api_review_ai_ticket_draft(oid_rv, body)}
            return 200, {"ok": True, "data": await self._api_review_ai_ticket_submit(oid_rv, body)}

        # 6. Profile, Finance & Bot Controls
        if method == "GET" and path == "/api/profile":
            return 200, {"ok": True, "data": await self._api_profile(force)}

        if method == "GET" and path == "/api/stats/history":
            return 200, {"ok": True, "data": await self._api_stats_history(force)}

        if method == "GET" and path == "/api/stats/day":
            return 200, {"ok": True, "data": await self._api_stats_day(qs.get("date", ""))}

        if method == "GET" and path == "/api/finance":
            return 200, {"ok": True, "data": await self._api_finance(force)}

        if method == "GET" and path == "/api/bot/status":
            return 200, {"ok": True, "data": await self._api_bot_status()}

        if method == "POST" and path == "/api/bot/ai-toggle":
            return 200, {"ok": True, "data": await self._api_bot_ai_toggle(body.get("enabled"))}

        if method == "POST" and path == "/api/bot/ai-test":
            return 200, {"ok": True, "data": await self._api_bot_ai_test(str(body.get("text") or ""), bool(body.get("has_order")))}

        if method == "POST" and path == "/api/bot/purge-toggle":
            return 200, {"ok": True, "data": await self._api_bot_purge_toggle(body.get("enabled"))}

        if method == "POST" and path == "/api/bot/purge-empty":
            return 200, {"ok": True, "data": await self._api_bot_purge_empty()}

        if method == "GET" and path == "/api/bot/logs":
            lines = max(20, min(300, int(qs.get("lines", "120") or 120)))
            return 200, {"ok": True, "data": await self._api_bot_logs(lines)}

        # 7. BlRu 24/7 Auto-Listing Queue & Pricing
        if method == "GET" and path == "/api/blru/state":
            return 200, {"ok": True, "data": await self._api_blru_state()}

        if method == "GET" and path == "/api/blru/account":
            fp_key = str(qs.get("fp_key", "") or "").strip()
            return 200, {"ok": True, "data": await self._api_blru_account_detail(fp_key)}

        if method == "POST" and path == "/api/blru/account/update":
            return 200, {"ok": True, "data": await self._api_blru_account_update(body)}

        if method == "POST" and path == "/api/blru/settings":
            return 200, {"ok": True, "data": await self._api_blru_settings(body)}

        if method == "POST" and path == "/api/blru/account/price":
            return 200, {"ok": True, "data": await self._api_blru_account_price(body)}

        if method == "POST" and path == "/api/blru/account/status":
            return 200, {"ok": True, "data": await self._api_blru_account_status(body)}

        if method == "POST" and path == "/api/blru/publish":
            return 200, {"ok": True, "data": await self._api_blru_publish(body)}

        if method == "POST" and path == "/api/blru/reconcile":
            return 200, {"ok": True, "data": await self._api_blru_reconcile(body)}

        if method == "POST" and path == "/api/blru/prices/apply-live":
            return 200, {"ok": True, "data": await self._api_blru_apply_prices_live(body)}

        return 404, {"ok": False, "error": f"Unknown route: {method} {path}"}

    # ------------------------------------------------------------------------ #
    #                            Обработчики API                               #
    # ------------------------------------------------------------------------ #

    async def _api_bootstrap(self, force: bool = False) -> dict:
        acc = self._acc()
        bal = await self._load_balance_cached(8.0, 300.0, force=force)
        get_llm = self.ctx.get("get_llm_enabled", lambda: False)
        presets = list(self.ctx.get("PRESETS", []))
        prof_snap = None
        p_entry = self._cache.get("profile")
        if p_entry and isinstance(p_entry[1], dict) and (p_entry[1].get("stats") or {}):
            prof_snap = dict(p_entry[1])
            if isinstance(bal, dict) and (self._bal_has_value(bal) or bal.get("confirmed_zero")) and not bal.get("stale"):
                prof_snap["balance"] = bal
        else:
            self.schedule_profile_refresh(include_finance=False, delay=0.05)
        out = {
            "username": getattr(acc, "username", "") if acc else "",
            "user_id": getattr(acc, "id", 0) if acc else 0,
            "balance": bal,
            "ai_enabled": bool(get_llm()),
            "presets": presets,
            "server_time": int(time.time()),
        }
        if prof_snap is not None:
            out["profile"] = prof_snap
        return out

    @staticmethod
    def _bal_has_value(bal: dict[str, Any] | None) -> bool:
        if not isinstance(bal, dict):
            return False
        return any(float(bal.get(k, 0) or 0) > 0 for k in ("rub", "usd", "eur", "avail_rub"))

    def _remember_balance(self, bal: dict[str, Any], *, confirmed_zero: bool = False) -> dict[str, Any]:
        out = dict(bal)
        if self._bal_has_value(out):
            out["ok"] = True
            out["stale"] = False
            out.pop("confirmed_zero", None)
            self._last_good_balance = out
            return out
        if confirmed_zero:
            out["ok"] = True
            out["stale"] = False
            out["confirmed_zero"] = True
            self._last_good_balance = out
            return out
        if self._last_good_balance is not None and self._bal_has_value(self._last_good_balance):
            return {**self._last_good_balance, "stale": True}
        return {"rub": 0.0, "usd": 0.0, "eur": 0.0, "avail_rub": 0.0, "ok": False, "stale": True}

    async def _load_balance_cached(self, ttl: float = 10.0, stale_ttl: float = 90.0, force: bool = False) -> dict:
        val = await self._cached_swr("balance", ttl, stale_ttl, self._load_balance, force=force)
        # Никогда не залипаем на stale / временном 0.00 ₽ в кэше
        if isinstance(val, dict) and (val.get("stale") or not val.get("ok") or (not self._bal_has_value(val) and not val.get("confirmed_zero"))):
            self._cache.pop("balance", None)
        return val

    def _extract_raw_balance_from_html(self, html_text: str) -> dict[str, Any] | None:
        parse_fn = self.ctx.get("_parse_balance_from_html")
        if callable(parse_fn):
            try:
                bobj = parse_fn(html_text)
                if bobj is not None:
                    return {
                        "rub": float(getattr(bobj, "total_rub", 0) or 0),
                        "usd": float(getattr(bobj, "total_usd", 0) or 0),
                        "eur": float(getattr(bobj, "total_eur", 0) or 0),
                        "avail_rub": float(getattr(bobj, "available_rub", 0) or 0),
                    }
            except Exception:
                pass
        try:
            soup = BeautifulSoup(html_text or "", "html.parser")
            if not soup.find("div", {"class": "user-link-name"}):
                return None
            els = list(soup.select(".balances-value")) + list(soup.select("span.badge-balance"))
            rub_val = None
            usd_val = 0.0
            eur_val = 0.0
            ordered_els = sorted(
                els,
                key=lambda el: (0 if ("₽" in el.get_text(" ", strip=True) or "р" in el.get_text(" ", strip=True).lower()) else 1),
            )
            for el in ordered_els:
                raw_txt = el.get_text(" ", strip=True).replace("\xa0", " ").replace(" ", "")
                m = re.search(r"(\d+(?:[.,]\d+)?)", raw_txt)
                if not m:
                    continue
                num = float(m.group(1).replace(",", "."))
                if "$" in raw_txt:
                    if usd_val == 0.0:
                        usd_val = num
                    continue
                if "€" in raw_txt:
                    if eur_val == 0.0:
                        eur_val = num
                    continue
                if rub_val is None:
                    rub_val = num
            if rub_val is not None or usd_val > 0 or eur_val > 0:
                rv = float(rub_val or 0.0)
                return {"rub": rv, "usd": usd_val, "eur": eur_val, "avail_rub": rv}
        except Exception:
            pass
        return None

    def _balance_from_html_safe(self, html_text: str) -> dict | None:
        raw = self._extract_raw_balance_from_html(html_text)
        if raw is None:
            return None
        return self._remember_balance(raw, confirmed_zero=False)

    async def _load_balance(self) -> dict:
        acc = self._acc()
        if not acc:
            return dict(self._last_good_balance, stale=True) if self._last_good_balance else {"rub": 0.0, "usd": 0.0, "eur": 0.0, "ok": False, "stale": True}
        b = None
        saw_zero = False
        fn = self.ctx.get("_get_balance_safe")
        if callable(fn):
            try:
                b = await asyncio.to_thread(fn)
            except Exception:
                b = None
        if b is not None and not getattr(b, "_is_stale", False):
            if isinstance(b, (int, float)):
                raw_b = {"rub": float(b), "usd": 0.0, "eur": 0.0}
            else:
                raw_b = {
                    "rub": float(getattr(b, "total_rub", 0) or 0),
                    "usd": float(getattr(b, "total_usd", 0) or 0),
                    "eur": float(getattr(b, "total_eur", 0) or 0),
                    "avail_rub": float(getattr(b, "available_rub", 0) or 0),
                }
            if self._bal_has_value(raw_b):
                return self._remember_balance(raw_b)
            saw_zero = True
        elif b is not None and getattr(b, "_is_stale", False):
            # Живой запрос баланса не удался, сохраним stale только как резерв после свежих проверок
            stale_b = {
                "rub": float(getattr(b, "total_rub", 0) or 0),
                "usd": float(getattr(b, "total_usd", 0) or 0),
                "eur": float(getattr(b, "total_eur", 0) or 0),
                "avail_rub": float(getattr(b, "available_rub", 0) or 0),
            }
            if self._bal_has_value(stale_b) and not self._last_good_balance:
                self._last_good_balance = {**stale_b, "ok": True, "stale": True}
        try:
            r_bal = await asyncio.to_thread(acc.method, "get", "account/balance", {}, {}, False, True)
            raw_parsed = self._extract_raw_balance_from_html(r_bal.content.decode("utf-8", "replace"))
            if raw_parsed is not None:
                if self._bal_has_value(raw_parsed):
                    return self._remember_balance(raw_parsed)
                if saw_zero or self._last_good_balance is None:
                    return self._remember_balance(raw_parsed, confirmed_zero=True)
        except Exception:
            pass
        try:
            bobj = await asyncio.to_thread(acc.get_balance)
            if bobj is not None:
                raw_obj = {
                    "rub": float(getattr(bobj, "total_rub", getattr(bobj, "rub", 0)) or 0),
                    "usd": float(getattr(bobj, "total_usd", getattr(bobj, "usd", 0)) or 0),
                    "eur": float(getattr(bobj, "total_eur", getattr(bobj, "eur", 0)) or 0),
                    "avail_rub": float(getattr(bobj, "available_rub", 0) or 0),
                }
                if self._bal_has_value(raw_obj):
                    return self._remember_balance(raw_obj)
        except Exception:
            pass
        if self._last_good_balance is not None and self._bal_has_value(self._last_good_balance):
            return {**self._last_good_balance, "stale": True}
        if saw_zero:
            return self._remember_balance({"rub": 0.0, "usd": 0.0, "eur": 0.0, "avail_rub": 0.0}, confirmed_zero=True)
        return {"rub": 0.0, "usd": 0.0, "eur": 0.0, "ok": False, "stale": True}

    # ---- Chats ----

    _ESC_LAST_RE = re.compile(
        r"позову\s+продавца|передал\s+продавцу|продавец\s+уже\s+(?:получил|уведомл)|уточнит\s+детали",
        re.I,
    )

    async def _resolve_order_lookup(self, oid: str) -> dict[str, Any] | None:
        clean_oid = str(oid or "").strip().lstrip("#").upper()
        if not clean_oid:
            return None
        now = time.time()
        cached = self._order_lookup_cache.get(clean_oid)
        if cached:
            ttl = 300.0 if cached[1] is not None else 60.0
            if (now - cached[0]) < ttl:
                return cached[1]
        res: dict[str, Any] | None = None
        try:
            acc = self._acc()
            o = await asyncio.to_thread(acc.get_order, clean_oid)
            if o is not None:
                html_raw = str(getattr(o, "html", None) or "")
                cid = int(getattr(o, "chat_id", 0) or 0)
                if not cid and html_raw:
                    for pat in (
                        r'href=["\'][^"\']*?/chat/\?node=(\d{4,12})',
                        r'<div[^>]+class=["\'][^"\']*\bchat(?:-float)?\b[^"\']*["\'][^>]+data-(?:id|node)=["\'](\d{4,12})["\']',
                        r'data-node=["\'](\d{4,12})["\']',
                        r'data-id=["\'](\d{4,12})["\']',
                    ):
                        m_cid = re.search(pat, html_raw, re.I)
                        if m_cid:
                            cid = int(m_cid.group(1))
                            break
                st_obj = getattr(o, "status", None)
                st_name = (getattr(st_obj, "name", "") or "").lower()
                parse_entries = self.ctx.get("_parse_sold_order_html")
                creds: list[dict[str, str]] = []
                if callable(parse_entries) and html_raw:
                    try:
                        parsed_res = parse_entries(html_raw)
                        parsed_list = parsed_res.get("entries") if isinstance(parsed_res, dict) else parsed_res
                        for e in (parsed_list or []):
                            if isinstance(e, dict):
                                creds.append({
                                    "nick": str(e.get("nick") or ""),
                                    "server": str(e.get("server") or ""),
                                })
                    except Exception:
                        pass
                res = {
                    "id": clean_oid,
                    "chat_id": cid,
                    "buyer": str(getattr(o, "buyer_username", "") or ""),
                    "buyer_id": int(getattr(o, "buyer_id", 0) or 0),
                    "description": str(getattr(o, "short_description", None) or getattr(o, "full_description", None) or getattr(o, "description", "") or ""),
                    "price": float(getattr(o, "sum", None) or getattr(o, "price", 0) or 0),
                    "currency": str(getattr(o, "currency", "₽") or "₽"),
                    "date": str(getattr(o, "date", "") or "")[:19],
                    "state": st_name,
                    "has_creds": bool(creds),
                    "creds_preview": (f"{creds[0].get('nick', '')} ({creds[0].get('server', '')})" if creds else ""),
                }
        except Exception:
            res = None
        if len(self._order_lookup_cache) >= 120:
            self._order_lookup_cache.clear()
        self._order_lookup_cache[clean_oid] = (now, res)
        return res

    async def _api_chats(self, query: str, flt: str, force: bool) -> dict:
        raw_chats = await self._cached_swr("chats_list", 5.0, 300.0, self._load_chats_raw, force=force)
        now = time.time()
        esc_map = self.ctx.get("_ai_escalated", {})
        pause_map = self.ctx.get("_ai_manual_pause_until", {})
        mute_map = self.ctx.get("_ai_muted_until", {})
        is_banned = self.ctx.get("is_banned", lambda cid: False)
        esc_win = float(self.ctx.get("AI_ESCALATION_PAUSE", 1800))
        open_tags = self.ctx.get("OPEN_NOTE_TAGS") or {"check", "video", "wait", "dispute", "refund"}
        orders_cache = self.ctx.get("orders_acc_cache") or {}
        orders_lock = self.ctx.get("_orders_acc_lock")

        # Индексируем заказы и споры по покупателю/чату, чтобы в Чатах работал поиск по #номеру заказа, нику и отзыву
        unconfirmed_by_buyer: dict[str, int] = {}
        orders_by_buyer: dict[str, list[dict[str, str]]] = {}
        try:
            if orders_lock:
                with orders_lock:
                    o_items = list(orders_cache.items())
            else:
                o_items = list(orders_cache.items())
            for k_oid, r in o_items:
                if not isinstance(r, dict):
                    continue
                b_l = str(r.get("buyer") or "").strip().lower()
                oid_u = str(r.get("order_id") or r.get("id") or k_oid or "").strip().lstrip("#").upper()
                if str(r.get("status_name") or "").upper() == "PAID" and b_l:
                    unconfirmed_by_buyer[b_l] = unconfirmed_by_buyer.get(b_l, 0) + 1
                if b_l and oid_u:
                    ents = r.get("entries") or []
                    creds_s = " ".join(
                        f"{e.get('nick', '')} {e.get('server', '')}"
                        for e in ents if isinstance(e, dict)
                    ).strip()
                    orders_by_buyer.setdefault(b_l, []).append({
                        "oid": oid_u,
                        "title": str(r.get("title") or "")[:120],
                        "creds": creds_s[:160],
                    })
        except Exception:
            pass

        disputes_by_cid: dict[int, list[dict[str, str]]] = {}
        disputes_by_buyer: dict[str, list[dict[str, str]]] = {}
        get_rd = self.ctx.get("get_review_disputes_store")
        if callable(get_rd):
            try:
                rd_store = get_rd() or {}
                if isinstance(rd_store, dict):
                    for d_oid, d_rec in rd_store.items():
                        if not isinstance(d_rec, dict):
                            continue
                        clean_d_oid = str(d_rec.get("oid") or d_oid or "").strip().lstrip("#").upper()
                        if not clean_d_oid:
                            continue
                        info = {
                            "oid": clean_d_oid,
                            "buyer": str(d_rec.get("buyer") or "").strip(),
                            "text": str(d_rec.get("review_text") or "")[:180],
                            "tid": str(d_rec.get("ticket_id") or ""),
                        }
                        d_cid = int(d_rec.get("chat_id") or 0)
                        if d_cid:
                            disputes_by_cid.setdefault(d_cid, []).append(info)
                        d_buyer = info["buyer"].lower()
                        if d_buyer:
                            disputes_by_buyer.setdefault(d_buyer, []).append(info)
            except Exception:
                pass

        # Объединяем свежие чаты из /chat/ с заметками/эскалациями, ушедшими глубже топ-50
        chat_rows = list(raw_chats)
        seen_cids = {int(c["id"]) for c in chat_rows if c.get("id")}
        list_notes = self.ctx.get("list_notes")
        if callable(list_notes):
            try:
                for n_key, n_rec in list_notes().items():
                    if not str(n_key).startswith("chat:") or not isinstance(n_rec, dict):
                        continue
                    cid_s = str(n_key)[5:]
                    if not cid_s.isdigit():
                        continue
                    cid = int(cid_s)
                    if cid not in seen_cids and (n_rec.get("tag") or n_rec.get("note")):
                        seen_cids.add(cid)
                        chat_rows.append({
                            "id": cid,
                            "name": n_rec.get("name") or (self.ctx.get("chat_names") or {}).get(cid) or f"Chat #{cid}",
                            "avatar": self._chat_avatars.get(cid, ""),
                            "last_text": "",
                            "unread": False,
                            "time": "",
                        })
            except Exception:
                pass
        for cid, ts_esc in list(esc_map.items()):
            if (now - ts_esc) < esc_win and cid and int(cid) not in seen_cids:
                cid_i = int(cid)
                seen_cids.add(cid_i)
                chat_rows.append({
                    "id": cid_i,
                    "name": (self.ctx.get("chat_names") or {}).get(cid_i) or f"Chat #{cid_i}",
                    "avatar": self._chat_avatars.get(cid_i, ""),
                    "last_text": "",
                    "unread": False,
                    "time": "",
                })

        q = (query or "").strip()
        # При непустом поиске подключаем также чаты из споров по отзывам (например старые покупки)
        if q:
            for d_cid, d_list in disputes_by_cid.items():
                if d_cid not in seen_cids and d_list:
                    seen_cids.add(d_cid)
                    first_d = d_list[0]
                    d_b = first_d.get("buyer") or (self.ctx.get("chat_names") or {}).get(d_cid) or f"Chat #{d_cid}"
                    chat_rows.append({
                        "id": d_cid,
                        "name": d_b,
                        "avatar": self._chat_avatars.get(d_cid, ""),
                        "last_text": f"Отзыв #{first_d['oid']}: {first_d.get('text', '')}"[:140],
                        "unread": False,
                        "time": "",
                    })

        target_oid = _extract_order_id_query(q)
        resolved_order: dict[str, Any] | None = None
        if target_oid:
            resolved_order = await self._resolve_order_lookup(target_oid)
            if resolved_order and int(resolved_order.get("chat_id") or 0) > 0:
                rcid = int(resolved_order["chat_id"])
                if rcid not in seen_cids:
                    seen_cids.add(rcid)
                    rbuyer = str(resolved_order.get("buyer") or "").strip()
                    rdesc = str(resolved_order.get("description") or "").strip()
                    chat_rows.append({
                        "id": rcid,
                        "name": rbuyer or f"Заказ #{target_oid}",
                        "avatar": self._chat_avatars.get(rcid, ""),
                        "last_text": f"Заказ #{target_oid}: {rdesc}"[:140],
                        "unread": False,
                        "time": str(resolved_order.get("date") or "")[:16],
                    })

        # Если ищут старого покупателя по нику (напр. SellNode) — добираем его чат через FunPay get_sells(buyer=...)
        if q and not target_oid and re.fullmatch(r"@?[A-Za-z0-9_.-]{3,32}", q):
            buyer_q = q.lstrip("@")
            has_local_buyer = any(
                _match_search(f"{c.get('name', '')} {c.get('last_text', '')}", buyer_q)
                for c in chat_rows
            )
            if not has_local_buyer:
                try:
                    acc = self._acc()
                    if acc:
                        _, b_sells = await self._cached_swr(
                            f"sells_buyer:{buyer_q.lower()}:None",
                            30.0,
                            300.0,
                            lambda: asyncio.to_thread(acc.get_sells, None, True, True, True, None, None, buyer_q, None),
                        )
                        if b_sells:
                            first_s = b_sells[0]
                            s_oid = str(getattr(first_s, "id", "") or "").upper()
                            if s_oid:
                                b_ord = await self._resolve_order_lookup(s_oid)
                                if b_ord and int(b_ord.get("chat_id") or 0) > 0:
                                    bcid = int(b_ord["chat_id"])
                                    resolved_order = b_ord
                                    if bcid not in seen_cids:
                                        seen_cids.add(bcid)
                                        chat_rows.append({
                                            "id": bcid,
                                            "name": b_ord.get("buyer") or buyer_q,
                                            "avatar": self._chat_avatars.get(bcid, ""),
                                            "last_text": f"Заказ #{s_oid}: {b_ord.get('description', '')}"[:140],
                                            "unread": False,
                                            "time": str(b_ord.get("date") or "")[:16],
                                        })
                except Exception:
                    pass

        items = []
        unread_total = 0
        esc_total = 0
        for c in chat_rows:
            cid = int(c["id"])
            note = self._note_payload(f"chat:{cid}")
            tag_val = note.get("tag") or ""
            prob_cached = self._chat_problem_cache.get(cid)
            prob_kind = str((prob_cached[2] or {}).get("kind") or "") if prob_cached and (now - prob_cached[0]) < 600.0 else ""
            esc_by_map = (now - esc_map.get(cid, 0)) < esc_win
            esc_by_text = bool(c.get("last_text")) and bool(self._ESC_LAST_RE.search(str(c.get("last_text") or "")))
            escalated = (esc_by_map or esc_by_text) and tag_val != "done" and prob_kind not in ("ok", "done")
            paused = now < pause_map.get(cid, 0)
            muted = now < mute_map.get(cid, 0)
            banned = bool(is_banned(cid))
            b_low = str(c.get("name") or "").strip().lower()
            unconf = unconfirmed_by_buyer.get(b_low, 0)
            if c.get("unread"):
                unread_total += 1
            if escalated:
                esc_total += 1
            cached_onl = self._chat_online_cache.get(cid)
            onl_flag = bool(cached_onl[1]) if cached_onl and (now - cached_onl[0] < 180) else False
            onl_st = str(cached_onl[2] or "") if cached_onl and (now - cached_onl[0] < 180) else ""
            row = {
                **c, "escalated": escalated, "ai_paused": paused, "ai_muted": muted,
                "banned": banned, "online": onl_flag, "online_status": onl_st,
                "unconfirmed": unconf, **note,
            }
            if flt == "unread" and not row["unread"]:
                continue
            if flt == "escalated" and not row["escalated"]:
                continue
            if flt == "notes" and not (row["note"] or row["tag"]):
                continue
            if flt.startswith("tag:") and row["tag"] != flt[4:]:
                continue
            if flt == "open":
                if tag_val == "done":
                    continue
                is_open_row = (
                    tag_val in open_tags
                    or bool(row["note"])
                    or row["escalated"]
                    or unconf > 0
                    or prob_kind in ("buyer_waiting", "seller_called", "arbitration", "open_note")
                )
                if not is_open_row:
                    continue
            if q:
                b_ords = orders_by_buyer.get(b_low, [])
                d_items = disputes_by_cid.get(cid, []) or (disputes_by_buyer.get(b_low, []) if b_low != "покупатель" else [])
                extra_parts = [
                    str(cid),
                    row.get("name") or "",
                    row.get("last_text") or "",
                    row.get("note") or "",
                    row.get("tag") or "",
                    row.get("tag_label") or "",
                    *(f"#{x['oid']} {x['title']} {x['creds']}" for x in b_ords),
                    *(f"#{d['oid']} {d['text']} #{d['tid']}" for d in d_items),
                ]
                is_resolved_here = bool(
                    resolved_order
                    and (
                        (int(resolved_order.get("chat_id") or 0) == cid)
                        or (
                            not int(resolved_order.get("chat_id") or 0)
                            and b_low
                            and b_low == str(resolved_order.get("buyer") or "").strip().lower()
                        )
                    )
                )
                if is_resolved_here and resolved_order:
                    extra_parts.append(f"#{resolved_order['id']} {resolved_order.get('description', '')} {resolved_order.get('creds_preview', '')}")
                    row["matched_order"] = resolved_order["id"]

                hay = " ".join(x for x in extra_parts if x)
                matched = _match_search(hay, q)
                match_snippet = ""
                if not matched:
                    cached_m = self._chat_msgs_cache.get(cid)
                    if cached_m and isinstance(cached_m[1], list):
                        for cm in reversed(cached_m[1]):
                            mtxt = str(cm.get("text") or "")
                            if mtxt and _match_search(mtxt, q):
                                matched = True
                                match_snippet = " ".join(mtxt.split())[:110]
                                break
                if not matched:
                    continue
                row_oids: list[str] = []
                for src_oid in ([resolved_order["id"]] if is_resolved_here and resolved_order else []) + [x["oid"] for x in b_ords] + [d["oid"] for d in d_items]:
                    if src_oid and src_oid not in row_oids and _match_search(src_oid, q):
                        row_oids.append(src_oid)
                if row_oids:
                    row["order_ids"] = row_oids[:4]
                    if not row.get("matched_order"):
                        row["matched_order"] = row_oids[0]
                if match_snippet:
                    row["match_snippet"] = match_snippet
            items.append(row)
        if self._server is not None and not query and flt in ("all", "unread", "open"):
            self._schedule_prefetch_top_chats(raw_chats, limit=8)
        return {"chats": items, "unread_total": unread_total, "escalated_total": esc_total}

    # ---- Заметки и метки продавца ----
    def _note_payload(self, key: str) -> dict:
        get_note = self.ctx.get("get_note")
        rec = get_note(key) if callable(get_note) else None
        tags = self.ctx.get("NOTE_TAGS") or {}
        tag = str((rec or {}).get("tag") or "")
        meta = tags.get(tag) or {}
        return {"note": str((rec or {}).get("note") or ""), "tag": tag,
                "tag_label": meta.get("label", ""), "tag_emoji": meta.get("emoji", "")}

    def _api_note_set(self, key: str, body: dict) -> dict:
        set_note = self.ctx.get("set_note")
        if not callable(set_note):
            raise RuntimeError("Заметки недоступны")
        note = str(body.get("note") or "")
        tag = str(body.get("tag") or "")
        if not tag:
            # метку можно задать и хэштегом в тексте: «ждём видео #видео»
            parse = self.ctx.get("parse_note_tags")
            if callable(parse):
                note, tag = parse(note)
        set_note(key, str(body.get("name") or ""), note, tag)
        if str(key).startswith("chat:") and str(key)[5:].isdigit():
            self._chat_problem_cache.pop(int(str(key)[5:]), None)
        self._invalidate("chats_list", "chats_analysis")
        out = self._note_payload(key)
        out["saved"] = True
        return out

    _ANALYSIS_EXTRA_PROB_RE = re.compile(
        r"не\s+заходит|не\s+входит|не\s+работает|неверн\w*|неправильн\w*|не\s+подход\w*|"
        r"ошибк\w*|привяз\w*|почт\w*|пуст\w*|заблокир\w*|бан\b|бане\b|арбитраж|поддержк\w*|"
        r"жалоб\w*|возврат\w*|возрат\w*|замен\w*|манибек|обман\w*|скам|кинул|другой\s+серв",
        re.I,
    )
    _ANALYSIS_SYS_ARB_RE = re.compile(
        r"запрос\s+на\s+подтверждение|передан\s+на\s+рассмотрение|сотрудник\s+(?:поддержки|присоединится)|"
        r"повторно\s+открыт|открыл\s+спор|жалоб\w*|арбитраж",
        re.I,
    )
    _CLOSED_SYS_TYPES = {"ORDER_CONFIRMED", "ORDER_CONFIRMED_BY_ADMIN", "REFUND", "PARTIAL_REFUND"}
    _CLOSED_SYS_TEXT_RE = re.compile(r"подтвердил\s+успешное\s+выполнение|вернул\s+деньги", re.I)
    _REVIEW_SYS_TYPES = {"NEW_FEEDBACK", "FEEDBACK_CHANGED"}
    _REVIEW_SYS_TEXT_RE = re.compile(r"(?:написал|изменил)\s+отзыв\s+к\s+заказу", re.I)
    _ORDER_ID_HASH_RE = re.compile(r"#([A-Z0-9]{6,12})\b", re.I)
    _FAST_SKIP_LAST_RE = re.compile(
        r"^(?:спасибо,\s*что\s+подтвердили\s+заказ|огромное\s+спасибо\s+за\s+отзыв)|"
        r"подтвердил\s+успешное\s+выполнение\s+заказа|вернул\s+деньги\s+покупател",
        re.I,
    )

    def _extract_order_review(self, acc, text: str, msg_obj=None) -> tuple[int | None, str, str]:
        """Достаёт оценку (1..5), текст отзыва и ID заказа из текста/кэша/FunPay get_order."""
        m_oid = self._ORDER_ID_HASH_RE.search(text or "")
        oid = m_oid.group(1).upper() if m_oid else ""
        stars: int | None = None
        rev_txt = ""
        m_st = re.search(r"\((\d)\s*/\s*5\)", text or "")
        if not m_st and msg_obj is not None:
            raw_h = str(getattr(msg_obj, "html", None) or getattr(msg_obj, "raw_html", "") or "")
            m_st = re.search(r"rating-(\d)|\((\d)\s*/\s*5\)", raw_h, re.I)
        if m_st:
            g = next((x for x in m_st.groups() if x), None)
            if g and g.isdigit():
                stars = int(g)
        if stars is not None or not oid:
            return stars, rev_txt, oid

        cache_rec = self._order_review_cache.get(oid)
        if cache_rec is not None and (time.time() - cache_rec[0]) < 600.0:
            return cache_rec[1], cache_rec[2], oid

        orders_cache = self.ctx.get("orders_acc_cache") or {}
        orders_lock = self.ctx.get("_orders_acc_lock")
        try:
            if orders_lock:
                with orders_lock:
                    cached_o = orders_cache.get(oid)
            else:
                cached_o = orders_cache.get(oid)
            if isinstance(cached_o, dict):
                c_stars = cached_o.get("review_stars") or cached_o.get("stars")
                if c_stars is not None:
                    stars = int(c_stars)
                    rev_txt = str(cached_o.get("review_text") or "")[:160]
                    self._order_review_cache[oid] = (time.time(), stars, rev_txt)
                    return stars, rev_txt, oid
        except Exception:
            pass

        if acc and hasattr(acc, "get_order"):
            try:
                ord_obj = acc.get_order(oid)
                rev = getattr(ord_obj, "review", None)
                if rev is not None:
                    r_st = getattr(rev, "stars", None)
                    if r_st is not None:
                        stars = int(r_st)
                    rev_txt = (getattr(rev, "text", None) or "").strip()[:160]
                self._order_review_cache[oid] = (time.time(), stars, rev_txt)
            except Exception:
                pass
        return stars, rev_txt, oid

    def _fetch_chat_header_info(self, chat_id: int) -> tuple[int, bool, str, str]:
        """Читает .chat-header со страницы /chat/?node=<id>: (buyer_uid, online, online_status, avatar)."""
        acc = self._acc()
        if not acc or not chat_id:
            return 0, False, "", ""
        my_id = int(getattr(acc, "id", 0) or 0)
        buyer_uid = int(self._chat_uids.get(chat_id, 0) or 0)
        online = False
        status = ""
        avatar = ""
        try:
            r = acc.method("get", f"chat/?node={chat_id}", {"accept": "text/html"}, {}, False, True)
            html = r.content.decode("utf-8", "replace")
            m_hdr = re.search(r'<div\s+class="chat-header">(.*?)<div\s+class="chat-header-controls"', html, re.S)
            hdr = m_hdr.group(1) if m_hdr else html[:4000]
            for m_u in re.finditer(r'/users/(\d+)/', hdr):
                u_i = int(m_u.group(1))
                if u_i > 0 and u_i != my_id:
                    buyer_uid = u_i
                    break
            if buyer_uid > 0:
                self._chat_uids[chat_id] = buyer_uid
            online = bool(re.search(r'class="[^"]*\bmedia-user\b[^"]*\bonline\b', hdr))
            m_st = re.search(r'<(?:div|span)\s+class="[^"]*media-user-status[^"]*"[^>]*>(.*?)</(?:div|span)>', hdr, re.S)
            if m_st:
                status = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", m_st.group(1))).strip()
            av = self._extract_avatar_url(hdr)
            if av:
                avatar = av
                self._chat_avatars[chat_id] = av
        except Exception:
            pass
        return buyer_uid, online, status, avatar

    def _chat_problem(self, cid: int, name: str, note: dict, chat_row: dict | None = None) -> dict:
        """Разбирает переписку чата: учитывает закрытие заказа и пост-подтверждённую активность/отзывы."""
        acc = self._acc()
        my_id = getattr(acc, "id", None)
        is_complaint = self.ctx.get("is_buyer_complaint")
        ignored = self.ctx.get("ignored_user_ids") or set()
        out = {"kind": "ok", "since_min": None, "last_buyer": "", "last_mine": "", "buyer_uid": self._chat_uids.get(cid) or None}

        tag = note.get("tag")
        if tag == "done":
            out["kind"] = "done"
            return out

        try:
            if hasattr(acc, "get_chat_history_full"):
                msgs = acc.get_chat_history_full(cid, name)
            else:
                msgs = (acc.get_chats_histories({cid: name}) or {}).get(cid) or []
        except Exception as e:
            out["kind"] = "unknown"
            out["error"] = str(e)[:120]
            return out

        msg_list = list(msgs or [])
        all_other_uids: set[int] = set()
        open_oids: set[str] = set()
        clean_close_boundary = -1

        for idx_m, m in enumerate(msg_list):
            mtype = getattr(m, "type", None)
            mtype_name = str(getattr(mtype, "name", "NON_SYSTEM")) if mtype is not None else "NON_SYSTEM"
            text = (getattr(m, "text", None) or "").strip()
            aid = getattr(m, "author_id", None)
            if mtype_name != "NON_SYSTEM" or aid == 0:
                m_oid = self._ORDER_ID_HASH_RE.search(text)
                oid_tok = m_oid.group(1).upper() if m_oid else "__anon__"
                if mtype_name in ("ORDER_PURCHASED", "ORDER_REOPENED") or re.search(r"оплатил\s+заказ|повторно\s+открыт", text, re.I):
                    open_oids.add(oid_tok)
                elif mtype_name in self._CLOSED_SYS_TYPES or self._CLOSED_SYS_TEXT_RE.search(text):
                    open_oids.discard(oid_tok)
                    if not open_oids:
                        clean_close_boundary = idx_m
                continue
            if aid and aid != my_id and aid not in ignored:
                try:
                    aid_int = int(aid)
                    if aid_int > 0:
                        all_other_uids.add(aid_int)
                except (TypeError, ValueError):
                    pass

        if len(all_other_uids) == 1 and not out.get("buyer_uid"):
            b_uid_known = next(iter(all_other_uids))
            out["buyer_uid"] = b_uid_known
            self._chat_uids[cid] = b_uid_known

        try:
            fmt_msgs, _fmt_uid, fmt_cname = self._format_chat_messages(acc, msg_list, cid, name)
            self._store_chat_msgs_cache(cid, fmt_msgs, out.get("buyer_uid") or _fmt_uid, fmt_cname or name)
        except Exception:
            pass

        scoped_msgs = msg_list[clean_close_boundary + 1:] if clean_close_boundary >= 0 else msg_list

        seq = []
        has_open_arb = False
        last_sys_text = ""
        bad_review = False
        bad_rev_seq_idx = 0
        bad_rev_label = ""
        last_rev_msg = None

        for idx_s, m in enumerate(scoped_msgs):
            mtype = getattr(m, "type", None)
            mtype_name = str(getattr(mtype, "name", "NON_SYSTEM")) if mtype is not None else "NON_SYSTEM"
            text = (getattr(m, "text", None) or "").strip()
            aid = getattr(m, "author_id", None)
            if mtype_name != "NON_SYSTEM" or aid == 0:
                if self._ANALYSIS_SYS_ARB_RE.search(text):
                    has_open_arb = True
                    last_sys_text = text[:160]
                elif mtype_name in self._CLOSED_SYS_TYPES or self._CLOSED_SYS_TEXT_RE.search(text):
                    has_open_arb = False

                if mtype_name == "FEEDBACK_DELETED" or "удалил отзыв" in text.lower():
                    bad_review = False
                    bad_rev_label = ""
                    last_rev_msg = None
                elif mtype_name in self._REVIEW_SYS_TYPES or self._REVIEW_SYS_TEXT_RE.search(text):
                    # В FunPay бот шлёт «Огромное спасибо за отзыв!» только при оценке >= 4★
                    bot_thanked = False
                    for nxt in scoped_msgs[idx_s + 1:]:
                        nt = getattr(nxt, "type", None)
                        nt_name = str(getattr(nt, "name", "NON_SYSTEM")) if nt is not None else "NON_SYSTEM"
                        nt_txt = (getattr(nxt, "text", None) or "").strip().lower()
                        if nt_name in self._REVIEW_SYS_TYPES or nt_name == "FEEDBACK_DELETED":
                            break
                        if getattr(nxt, "author_id", None) == my_id and "огромное спасибо за отзыв" in nt_txt:
                            bot_thanked = True
                            break
                    if bot_thanked:
                        stars, rev_txt, rev_oid = 5, "", ""
                    else:
                        stars, rev_txt, rev_oid = self._extract_order_review(acc, text, m)
                    if stars is not None and 0 < stars < 4:
                        bad_review = True
                        bad_rev_seq_idx = len(seq)
                        last_rev_msg = m
                        bad_rev_label = (
                            f"⚠️ Отзыв {stars}/5"
                            + (f" к #{rev_oid}" if rev_oid else "")
                            + (f": {rev_txt[:90]}" if rev_txt else "")
                        )
                    elif (
                        stars is None
                        and rev_txt
                        and (
                            (callable(is_complaint) and is_complaint(rev_txt.lower()))
                            or bool(self._ANALYSIS_EXTRA_PROB_RE.search(rev_txt.lower()))
                        )
                    ):
                        bad_review = True
                        bad_rev_seq_idx = len(seq)
                        last_rev_msg = m
                        bad_rev_label = (
                            "⚠️ Отзыв"
                            + (f" к #{rev_oid}" if rev_oid else "")
                            + f": {rev_txt[:90]}"
                        )
                    elif stars is not None and stars >= 4:
                        bad_review = False
                        bad_rev_label = ""
                        last_rev_msg = None
                continue
            if aid in ignored:
                continue
            img = bool(getattr(m, "image_link", None))
            if not text and not img:
                continue
            seq.append(m)

        tail = seq[-25:]
        mine = [m for m in tail if getattr(m, "author_id", None) == my_id]
        theirs = [m for m in tail if getattr(m, "author_id", None) != my_id]
        last_b = theirs[-1] if theirs else None
        last_m = mine[-1] if mine else None
        if last_b is not None:
            other_uids = {int(getattr(m, "author_id", 0) or 0) for m in theirs if getattr(m, "author_id", None) and int(getattr(m, "author_id", 0) or 0) > 0}
            if len(other_uids) == 1:
                b_uid = next(iter(other_uids))
                out["buyer_uid"] = b_uid
                self._chat_uids[cid] = b_uid
            elif len(other_uids) > 1 and not out.get("buyer_uid"):
                # В чате писал ещё и модератор/арбитр FunPay — точный UID покупателя берём из .chat-header
                hdr_uid, _onl, _st, _av = self._fetch_chat_header_info(cid)
                if hdr_uid > 0:
                    out["buyer_uid"] = hdr_uid
            out["last_buyer"] = "[скриншот]" if getattr(last_b, "image_link", None) else (getattr(last_b, "text", "") or "")[:160]
        elif last_sys_text:
            out["last_buyer"] = last_sys_text
        out["last_mine"] = (getattr(last_m, "text", "") or "")[:160] if last_m is not None else ""
        ref = last_m if last_m is not None and (last_b is None or tail.index(last_m) > tail.index(last_b)) else last_b
        if ref is None and last_rev_msg is not None:
            ref = last_rev_msg
        if ref is not None:
            html_raw = getattr(ref, "html", None) or getattr(ref, "raw_html", "") or ""
            mm = re.search(r'class="[^"]*chat-msg-date[^"]*"[^>]*?(?:title="([^"]+)"|>([^<]+)<)', html_raw, re.I)
            if mm:
                ts = _parse_chat_ts(mm.group(1) or mm.group(2) or "")
                if ts is not None:
                    out["since_min"] = int((time.time() - ts) // 60)

        if tag in ("dispute", "refund", "check", "video", "wait"):
            out["kind"] = "open_note"

        # Проверяем хвост переписки целиком (на случай: «не заходит» + следом «???» / «ау»)
        comp_idx = -1
        comp_msg_txt = ""
        for i, m in enumerate(tail):
            if getattr(m, "author_id", None) == my_id:
                continue
            tx = (getattr(m, "text", "") or "").strip()
            tl = tx.lower()
            has_img = bool(getattr(m, "image_link", None))
            explicit_prob = bool(self._ANALYSIS_EXTRA_PROB_RE.search(tl))
            hit_kw = (callable(is_complaint) and is_complaint(tl)) or explicit_prob
            if has_img or explicit_prob or (hit_kw and not _CHAT_THANKS_RE.search(tl)):
                comp_idx = i
                comp_msg_txt = "[скриншот]" if has_img and not tx else tx[:160]
            elif comp_idx >= 0 and not explicit_prob and _CHAT_THANKS_RE.search(tl) and "?" not in tx:
                comp_idx = -1

        b_text = (getattr(last_b, "text", "") or "").strip() if last_b is not None else ""
        b_low = b_text.lower()
        buyer_last_overall = bool(last_b is not None and tail and tail[-1] is last_b)
        is_unread = bool((chat_row or {}).get("unread"))
        unanswered_q = bool(
            buyer_last_overall
            and (bool(self._ANALYSIS_EXTRA_PROB_RE.search(b_low)) or not _CHAT_THANKS_RE.search(b_low))
            and (
                "?" in b_text
                or is_unread
                or bool(re.search(r"\b(?:ау+|алло|вы\s+тут|долго|игнор|помоги)\b", b_low))
            )
        )
        last_b_complaint = (comp_idx >= 0) or unanswered_q
        if comp_msg_txt and out["last_buyer"] and comp_msg_txt != out["last_buyer"]:
            out["last_buyer"] = f"{comp_msg_txt} … {out['last_buyer']}"[:180]
        if bad_review and bad_rev_label:
            out["last_buyer"] = f"{bad_rev_label} · {out['last_buyer']}"[:180] if out["last_buyer"] else bad_rev_label[:180]
        mine_after = 0 if buyer_last_overall else (1 if last_m is not None else 0)
        mine_after_rev = any(getattr(mm, "author_id", None) == my_id for mm in seq[bad_rev_seq_idx:]) if bad_review else False
        m_text = (getattr(last_m, "text", "") or "") if last_m is not None else ""
        m_low = m_text.lower()
        mine_is_ai = "🤖" in m_text[:6] or "ии-помощник" in m_low[:60]
        mine_is_escalation = any(
            k in m_low for k in ("позову продавца", "передал продавцу", "продавец уже получил",
                                 "продавец уже уведомл", "видео с момента покупки", "уточнит детали")
        )
        if last_b_complaint and mine_after == 0:
            out["kind"] = "buyer_waiting"    # покупатель написал о проблеме / вопрос / скрин — ответа нет
        elif bad_review and not mine_after_rev:
            out["kind"] = "buyer_waiting"    # после подтверждения оставлен негативный отзыв (< 4★) без ответа
        elif last_b_complaint and mine_is_escalation:
            out["kind"] = "seller_called"    # ИИ позвал продавца, а продавец ещё не ответил сам
        elif has_open_arb:
            out["kind"] = "arbitration"      # в чате открыт запрос на подтверждение / арбитраж FunPay
        elif bad_review and out["kind"] == "ok":
            out["kind"] = "answered"         # продавец ответил на плохой отзыв, ждём исправления / #done
        elif last_b_complaint and not mine_is_ai:
            out["kind"] = "answered"         # продавец ответил вручную, покупатель молчит
        elif last_b_complaint and mine_is_ai and out["kind"] == "ok":
            # На жалобу отвечал только ИИ, продавец руками не подключался
            out["kind"] = "answered"
        return out

    async def _api_chats_analysis(self, force: bool = False, async_mode: bool = False) -> dict:
        """Чаты, где висит нерешённый спор/проблема: метка продавца, последняя реплика покупателя,
        кто должен ответить, онлайн ли покупатель и сколько у него незакрытых заказов."""
        async def _compute(job: dict | None = None):
            acc = self._acc()
            if not acc:
                return {"items": [], "scanned": 0, "generated_at": time.time()}
            if force:
                self._chat_problem_cache.clear()
            raw_chats = await self._cached_swr("chats_list", 10.0, 300.0, self._load_chats_raw, force=force)
            is_banned = self.ctx.get("is_banned", lambda cid: False)
            orders_cache = self.ctx.get("orders_acc_cache") or {}
            orders_lock = self.ctx.get("_orders_acc_lock")
            fetch_online = self.ctx.get("fetch_user_online")
            open_tags = self.ctx.get("OPEN_NOTE_TAGS") or {"dispute", "refund", "check", "video", "wait"}
            esc_map = self.ctx.get("_ai_escalated") or {}
            esc_win = float(self.ctx.get("AI_ESCALATION_PAUSE", 1800))
            try:
                if orders_lock:
                    with orders_lock:
                        order_items = list(orders_cache.items())
                else:
                    order_items = list(orders_cache.items())
            except Exception:
                order_items = []

            def _unconfirmed(name: str) -> int:
                nl = (name or "").strip().lower()
                return sum(
                    1 for _oid, r in order_items
                    if str((r or {}).get("buyer") or "").strip().lower() == nl
                    and str((r or {}).get("status_name") or "").upper() == "PAID"
                )

            by_id: dict[int, dict] = {}
            for c in raw_chats[:50]:
                cid = int(c["id"])
                if not is_banned(cid):
                    by_id[cid] = c
            # Добавляем чаты с открытыми заметками или активной эскалацией, даже если они ушли ниже 50-го в списке
            list_notes = self.ctx.get("list_notes")
            if callable(list_notes):
                try:
                    for n_key, n_rec in list_notes().items():
                        if not str(n_key).startswith("chat:") or not isinstance(n_rec, dict):
                            continue
                        cid_s = str(n_key)[5:]
                        if not cid_s.isdigit():
                            continue
                        cid = int(cid_s)
                        t_val = str(n_rec.get("tag") or "")
                        if (t_val in open_tags or (n_rec.get("note") and t_val != "done")) and cid not in by_id and not is_banned(cid):
                            by_id[cid] = {"id": cid, "name": n_rec.get("name") or f"Chat #{cid}", "avatar": self._chat_avatars.get(cid, ""), "time": "", "unread": False}
                except Exception:
                    pass
            now = time.time()
            active_esc_cids: set[int] = set()
            for cid, ts_esc in list(esc_map.items()):
                if now - ts_esc < esc_win and cid:
                    active_esc_cids.add(int(cid))
                    if cid not in by_id and not is_banned(cid):
                        nm = (self.ctx.get("chat_names") or {}).get(cid) or f"Chat #{cid}"
                        by_id[cid] = {"id": cid, "name": nm, "avatar": self._chat_avatars.get(cid, ""), "time": "", "unread": False}

            cands = [(c, self._note_payload(f"chat:{c['id']}")) for c in by_id.values()]
            if job is not None:
                job["total"] = len(cands)
            sem = asyncio.Semaphore(5)

            async def _one(c, note):
                try:
                    cid = int(c["id"])
                    t_tag = str(note.get("tag") or "")
                    t_note = str(note.get("note") or "")
                    last_tx = str(c.get("last_text") or "")
                    if t_tag == "done":
                        return c, note, {"kind": "done", "since_min": None, "last_buyer": "", "last_mine": "", "buyer_uid": self._chat_uids.get(cid) or None}
                    sig = (last_tx, bool(c.get("unread")), t_tag, t_note)
                    if not force:
                        if (
                            not c.get("unread")
                            and t_tag not in open_tags
                            and not t_note
                            and cid not in active_esc_cids
                            and last_tx
                            and self._FAST_SKIP_LAST_RE.search(last_tx.strip())
                        ):
                            prob = {"kind": "ok", "since_min": None, "last_buyer": "", "last_mine": "", "buyer_uid": self._chat_uids.get(cid) or None}
                            self._chat_problem_cache[cid] = (time.time(), sig, dict(prob))
                            return c, note, prob
                        cached_p = self._chat_problem_cache.get(cid)
                        if cached_p is not None and (time.time() - cached_p[0]) < 300.0 and cached_p[1] == sig:
                            return c, note, dict(cached_p[2])
                    async with sem:
                        prob = await asyncio.to_thread(self._chat_problem, cid, c["name"], note, c)
                    self._chat_problem_cache[cid] = (time.time(), sig, dict(prob))
                    return c, note, prob
                finally:
                    if job is not None:
                        job["done"] = int(job.get("done") or 0) + 1

            results = await asyncio.gather(*[_one(c, n) for c, n in cands], return_exceptions=True)
            flagged = []
            for res in results:
                if isinstance(res, BaseException):
                    continue
                c, note, prob = res
                if prob.get("kind") in ("ok", "done"):
                    continue
                flagged.append((c, note, prob))

            onl_sem = asyncio.Semaphore(6)

            async def _enrich_one(c, note, prob):
                online, status = (False, "")
                onl_cached = None if force else self._chat_online_cache.get(c["id"])
                if onl_cached is not None and (time.time() - onl_cached[0]) < 90.0:
                    online, status = bool(onl_cached[1]), str(onl_cached[2] or "")
                else:
                    buid = prob.get("buyer_uid") or self._chat_uids.get(c["id"]) or 0
                    async with onl_sem:
                        if buid and callable(fetch_online):
                            online, status = await asyncio.to_thread(fetch_online, buid)
                        elif not buid:
                            buid, online, status, av = await asyncio.to_thread(self._fetch_chat_header_info, c["id"])
                            if av and not c.get("avatar"):
                                c["avatar"] = av
                            if buid and not online and callable(fetch_online):
                                online, status2 = await asyncio.to_thread(fetch_online, buid)
                                if status2:
                                    status = status2
                    if buid or status:
                        self._chat_online_cache[c["id"]] = (time.time(), bool(online), str(status or ""))
                return {
                    "id": c["id"], "name": c["name"], "avatar": c.get("avatar", ""), "time": c.get("time", ""),
                    "unread": c.get("unread", False),
                    "tag": note.get("tag", ""), "tag_label": note.get("tag_label", ""), "tag_emoji": note.get("tag_emoji", ""),
                    "note": note.get("note", ""),
                    "problem": prob,
                    "online": bool(online), "status": status,
                    "unconfirmed": _unconfirmed(c["name"]),
                }

            items = list(await asyncio.gather(*[_enrich_one(c, n, p) for c, n, p in flagged]))
            rank = {"buyer_waiting": 0, "seller_called": 1, "arbitration": 2, "open_note": 3, "answered": 4, "unknown": 5}
            items.sort(key=lambda it: (rank.get(it["problem"].get("kind"), 6), it["problem"].get("since_min") if it["problem"].get("since_min") is not None else 10 ** 9))
            return {"items": items, "scanned": len(cands), "generated_at": time.time()}

        if not force and "chats_analysis" in self._cache:
            ts_c, val_c = self._cache["chats_analysis"]
            if time.time() - ts_c < 180.0:
                return val_c

        if async_mode:
            active_id = getattr(self, "_active_analysis_job", "")
            if active_id and active_id in self._jobs and self._jobs[active_id].get("status") == "running" and not force:
                j = self._jobs[active_id]
                return {"async": True, "job_id": active_id, "done": j.get("done", 0), "total": j.get("total", 0)}
            job_id = f"an_{int(time.time() * 1000)}"
            job = {"id": job_id, "status": "running", "done": 0, "total": 0, "result": None}
            self._jobs[job_id] = job
            self._active_analysis_job = job_id

            async def _runner():
                try:
                    res = await _compute(job=job)
                    self._cache["chats_analysis"] = (time.time(), res)
                    job["result"] = res
                    job["done"] = job["total"]
                    job["status"] = "done"
                except Exception as e:
                    job["status"] = "error"
                    job["error"] = str(e)

            asyncio.create_task(_runner())
            return {"async": True, "job_id": job_id, "done": 0, "total": 0}

        return await self._cached("chats_analysis", 180.0, _compute, force=force)

    @staticmethod
    def _extract_avatar_url(raw_html: str) -> str:
        if not raw_html:
            return ""
        m = re.search(r'class="[^"]*avatar-photo[^"]*"[^>]*style="[^"]*url\((["\']?)([^)"\']+)\1\)', raw_html, re.I)
        if not m:
            m = re.search(r'background-image\s*:\s*url\((["\']?)([^)"\']+)\1\)', raw_html, re.I)
        if not m:
            m = re.search(r'<img[^>]+class="[^"]*avatar[^"]*"[^>]+src="([^"]+)"', raw_html, re.I)
        if not m:
            return ""
        url = m.group(m.lastindex or 1).strip()
        if not url or "avatar.png" in url or "/img/layout/" in url or "noavatar" in url.lower():
            return ""
        if url.startswith("//"):
            return "https:" + url
        if url.startswith("/"):
            return "https://funpay.com" + url
        return url

    @staticmethod
    def _extract_chat_time(raw_html: str) -> str:
        if not raw_html:
            return ""
        m = re.search(r'class="[^"]*contact-item-time[^"]*"[^>]*>([^<]+)<', raw_html, re.I)
        return m.group(1).strip() if m else ""

    async def _load_chats_raw(self) -> list[dict]:
        acc = self._acc()
        if not acc:
            return []
        remember = self.ctx.get("remember_chat", lambda cid, nm: None)
        try:
            chats = await asyncio.to_thread(acc.request_chats)
            out = []
            for c in (chats or []):
                cid = int(getattr(c, "id", 0) or 0)
                nm = str(getattr(c, "name", "") or f"Chat #{cid}")
                c_html = str(getattr(c, "html", "") or "")
                avatar = self._extract_avatar_url(c_html)
                tm = self._extract_chat_time(c_html)
                if cid:
                    remember(cid, nm)
                    if avatar:
                        self._chat_avatars[cid] = avatar
                out.append({
                    "id": cid,
                    "name": nm,
                    "avatar": avatar,
                    "last_text": str(getattr(c, "last_message_text", "") or "")[:180],
                    "unread": bool(getattr(c, "unread", False)),
                    "time": tm,
                })
            return out
        except Exception:
            # Фолбэк на HTML /chat/
            r = await asyncio.to_thread(acc.method, "get", "chat/", {}, {}, False, True)
            raw_html = r.content.decode("utf-8", "replace")

            def _parse_chat_list_html():
                soup = BeautifulSoup(raw_html, "html.parser")
                items = []
                for a in soup.select("a.contact-item")[:60]:
                    cid_s = a.get("data-id") or ""
                    if not cid_s.isdigit():
                        continue
                    cid = int(cid_s)
                    nm_el = a.select_one(".media-user-name")
                    msg_el = a.select_one(".contact-item-message")
                    tm_el = a.select_one(".contact-item-time")
                    nm = nm_el.get_text(" ", strip=True) if nm_el else f"Chat #{cid}"
                    avatar = self._extract_avatar_url(str(a))
                    items.append({
                        "id": cid,
                        "name": nm,
                        "avatar": avatar,
                        "last_text": (msg_el.get_text(" ", strip=True) if msg_el else "")[:180],
                        "unread": "unread" in (a.get("class") or []),
                        "time": tm_el.get_text(" ", strip=True) if tm_el else "",
                    })
                return items

            out = await asyncio.to_thread(_parse_chat_list_html)
            for it in out:
                remember(it["id"], it["name"])
                if it["avatar"]:
                    self._chat_avatars[it["id"]] = it["avatar"]
            return out

    def _format_chat_messages(self, acc, msgs: list, chat_id: int, cname: str | None) -> tuple[list[dict], int, str]:
        """Форматирует сообщения чата для Mini App и извлекает (formatted_list, detected_buyer_uid, resolved_cname)."""
        chat_names = self.ctx.get("chat_names", {})
        bot_char = getattr(acc, "_Account__bot_character", "⁤")
        my_id = getattr(acc, "id", None)
        is_mod = self.ctx.get("_is_funpay_moderation_or_arb")
        buyer_uid = self._chat_uids.get(chat_id, 0)
        other_msg_uids: set[int] = set()
        resolved_cname = str(cname or "")
        out = []
        last_time = ""
        last_ts = 0.0
        for m in (msgs or []):
            mid = int(getattr(m, "id", 0) or 0)
            mtype = getattr(m, "type", None)
            mtype_name = getattr(mtype, "name", "NON_SYSTEM") if mtype is not None else "NON_SYSTEM"
            text = (getattr(m, "text", "") or "").replace(bot_char, "", 1).strip()
            raw_html = getattr(m, "html", None) or getattr(m, "raw_html", "") or ""
            raw_auth = getattr(m, "author", None) or getattr(m, "author_name", None) or ""
            aid = getattr(m, "author_id", None)
            mod_sys = callable(is_mod) and is_mod(text, str(raw_auth), raw_html)
            is_sys = (mtype_name != "NON_SYSTEM") or (aid == 0) or (mod_sys and aid != my_id)
            if not is_sys and aid and aid != my_id:
                try:
                    if int(aid) > 0:
                        other_msg_uids.add(int(aid))
                except (TypeError, ValueError):
                    pass
            if not resolved_cname and not is_sys and aid != my_id:
                cand = getattr(m, "chat_name", None) or getattr(m, "author", None)
                if cand:
                    resolved_cname = str(cand)
                    chat_names[chat_id] = resolved_cname
            img = getattr(m, "image_link", None) or ""
            msg_time, parsed_ts = _extract_msg_time_and_ts(raw_html)
            if msg_time:
                last_time = msg_time
            elif last_time and not is_sys:
                msg_time = last_time
            if parsed_ts is not None:
                last_ts = float(parsed_ts)
            elif last_ts > 0 and not is_sys:
                parsed_ts = last_ts
            auth_disp = "FunPay (система)" if (aid == 0 or mod_sys) else (raw_auth or ("Вы" if aid == my_id else (resolved_cname or "Покупатель")))
            out.append({
                "id": mid,
                "author_id": aid,
                "author": auth_disp,
                "from_me": aid == my_id and not is_sys,
                "is_system": is_sys,
                "type": mtype_name,
                "text": text,
                "image": img,
                "time": msg_time,
                "ts": round(float(parsed_ts), 1) if parsed_ts else 0.0,
            })

        if len(other_msg_uids) == 1 and buyer_uid <= 0:
            buyer_uid = next(iter(other_msg_uids))
            self._chat_uids[chat_id] = buyer_uid
        elif len(other_msg_uids) > 1 and chat_id not in self._chat_uids:
            # В чате больше одного собеседника (покупатель + поддержка FunPay) — уточняем UID из .chat-header
            buyer_uid = 0
        return out, int(buyer_uid or 0), resolved_cname

    def _store_chat_msgs_cache(self, chat_id: int, msgs_list: list[dict], buyer_uid: int = 0, cname: str = ""):
        while len(self._chat_msgs_cache) >= 80 and chat_id not in self._chat_msgs_cache:
            try:
                self._chat_msgs_cache.pop(next(iter(self._chat_msgs_cache)), None)
            except Exception:
                break
        self._chat_msgs_cache[int(chat_id)] = (time.time(), list(msgs_list), int(buyer_uid or 0), str(cname or ""))

    def _schedule_prefetch_top_chats(self, raw_chats: list[dict], limit: int = 6):
        now = time.time()
        if (now - self._chat_prefetch_ts) < 20.0:
            return
        to_warm = []
        for c in (raw_chats or [])[:max(1, limit * 2)]:
            cid = int((c or {}).get("id") or 0)
            if not cid:
                continue
            cached = self._chat_msgs_cache.get(cid)
            if cached and (now - cached[0]) < 45.0:
                continue
            to_warm.append((cid, str(c.get("name") or "")))
            if len(to_warm) >= limit:
                break
        if not to_warm:
            return
        self._chat_prefetch_ts = now

        async def _worker():
            sem = asyncio.Semaphore(2)
            acc = self._acc()
            if not acc:
                return

            async def _one(cid: int, cname: str):
                async with sem:
                    key = f"chat_msgs:{cid}"
                    if key in self._inflight and not self._inflight[key].done():
                        return
                    try:
                        await self._fetch_and_cache_chat_msgs(acc, cid, cname)
                    except Exception:
                        pass

            await asyncio.gather(*[_one(cid, nm) for cid, nm in to_warm], return_exceptions=True)

        try:
            asyncio.create_task(_worker())
        except Exception:
            pass

    def _schedule_bg_chat_online(self, chat_id: int, buyer_uid: int = 0):
        t = self._chat_online_inflight.get(chat_id)
        if t is not None and not t.done():
            return

        async def _run():
            try:
                fetch_online = self.ctx.get("fetch_user_online")
                buid = int(buyer_uid or self._chat_uids.get(chat_id, 0) or 0)
                if buid > 0 and callable(fetch_online):
                    onl, st = await asyncio.to_thread(fetch_online, buid)
                    self._chat_online_cache[chat_id] = (time.time(), bool(onl), str(st or ""))
                elif buid <= 0:
                    buid_h, onl_h, st_h, _av = await asyncio.to_thread(self._fetch_chat_header_info, chat_id)
                    if buid_h > 0 and not onl_h and not st_h and callable(fetch_online):
                        onl2, st2 = await asyncio.to_thread(fetch_online, buid_h)
                        if onl2 or st2:
                            onl_h, st_h = onl2, st2
                    self._chat_online_cache[chat_id] = (time.time(), bool(onl_h), str(st_h or ""))
            except Exception:
                pass
            finally:
                if self._chat_online_inflight.get(chat_id) is asyncio.current_task():
                    self._chat_online_inflight.pop(chat_id, None)

        try:
            self._chat_online_inflight[chat_id] = asyncio.create_task(_run())
        except Exception:
            pass

    async def _fetch_and_cache_chat_msgs(self, acc, chat_id: int, cname: str | None) -> tuple[list[dict], int, str]:
        async def _load():
            if hasattr(acc, "get_chat_history_full"):
                msgs = await asyncio.to_thread(acc.get_chat_history_full, chat_id, cname)
            else:
                h = await asyncio.to_thread(acc.get_chats_histories, {chat_id: cname})
                msgs = h.get(chat_id) or []
            fmt, buid, rcname = self._format_chat_messages(acc, msgs, chat_id, cname)
            self._store_chat_msgs_cache(chat_id, fmt, buid, rcname)
            return fmt, buid, rcname

        key = f"chat_msgs:{chat_id}"
        if key in self._inflight and not self._inflight[key].done():
            return await self._inflight[key]
        loop = asyncio.get_running_loop()
        fut = loop.create_future()
        self._inflight[key] = fut
        try:
            res = await _load()
            if not fut.done():
                fut.set_result(res)
            return res
        except Exception as e:
            if not fut.done():
                fut.set_exception(e)
            raise
        finally:
            if self._inflight.get(key) is fut:
                self._inflight.pop(key, None)

    def _build_chat_messages_response(
        self,
        chat_id: int,
        cname: str,
        out: list[dict],
        online: bool,
        online_status: str,
        now: float,
        stale: bool = False,
    ) -> dict:
        is_banned = self.ctx.get("is_banned", lambda cid: False)
        last_seen_ts = _parse_online_status_ts(bool(online), str(online_status or ""))
        resp = {
            "chat_id": chat_id,
            "chat_name": cname or f"Chat #{chat_id}",
            "avatar": self._chat_avatars.get(chat_id, ""),
            "online": bool(online),
            "online_status": str(online_status or ""),
            "last_seen_ts": round(float(last_seen_ts), 1) if last_seen_ts else 0.0,
            "ai_paused_sec": max(0, int(self.ctx.get("_ai_manual_pause_until", {}).get(chat_id, 0) - now)),
            "ai_muted_sec": max(0, int(self.ctx.get("_ai_muted_until", {}).get(chat_id, 0) - now)),
            "escalated": (now - self.ctx.get("_ai_escalated", {}).get(chat_id, 0)) < float(self.ctx.get("AI_ESCALATION_PAUSE", 1800)),
            "banned": bool(is_banned(chat_id)),
            "messages": out,
            **self._note_payload(f"chat:{chat_id}"),
        }
        if stale:
            resp["stale"] = True
        return resp

    async def _api_chat_messages(self, chat_id: int, after_id: int = 0, fast: bool = False, swr: bool = False) -> dict:
        acc = self._acc()
        chat_names = self.ctx.get("chat_names", {})
        cname = chat_names.get(chat_id)
        now = time.time()
        cached_onl = self._chat_online_cache.get(chat_id)
        need_online = not (cached_onl and (now - cached_onl[0] < 45))

        if swr and not after_id:
            cached_m = self._chat_msgs_cache.get(chat_id)
            if cached_m and (now - cached_m[0]) < 180.0:
                _, fmt_all, c_buid, c_name = cached_m
                onl, st = (cached_onl[1], cached_onl[2]) if cached_onl else (False, "")
                if need_online:
                    self._schedule_bg_chat_online(chat_id, c_buid)
                return self._build_chat_messages_response(
                    chat_id,
                    cname or c_name or "",
                    fmt_all,
                    onl,
                    st,
                    now,
                    stale=(now - cached_m[0]) > 2.5,
                )

        fetch_online = self.ctx.get("fetch_user_online")
        pre_uid = int(self._chat_uids.get(chat_id, 0) or 0)

        # Когда нужны и сообщения, и статус онлайн (fast=False), запускаем их ПАРАЛЛЕЛЬНО
        hdr_task = None
        onl_task = None
        if not fast and need_online:
            if pre_uid > 0 and callable(fetch_online):
                onl_task = asyncio.to_thread(fetch_online, pre_uid)
            elif pre_uid <= 0:
                hdr_task = asyncio.to_thread(self._fetch_chat_header_info, chat_id)

        if hdr_task is not None or onl_task is not None:
            results = await asyncio.gather(
                self._fetch_and_cache_chat_msgs(acc, chat_id, cname),
                hdr_task or onl_task,
                return_exceptions=True,
            )
            if isinstance(results[0], BaseException):
                raise results[0]
            fmt_all, buyer_uid, rcname = results[0]
            cname = cname or rcname
            online, online_status = (False, "")
            extra_res = results[1]
            if not isinstance(extra_res, BaseException):
                if hdr_task is not None:
                    buid_h, online_h, st_h, _av = extra_res
                    if buid_h > 0:
                        buyer_uid = buid_h
                    if buyer_uid > 0 and not online_h and not st_h and callable(fetch_online):
                        try:
                            online2, st2 = await asyncio.to_thread(fetch_online, buyer_uid)
                            if online2 or st2:
                                online_h, st_h = online2, st2
                        except Exception:
                            pass
                    online, online_status = online_h, st_h
                else:
                    online, online_status = extra_res
                self._chat_online_cache[chat_id] = (time.time(), bool(online), str(online_status or ""))
            elif cached_onl:
                online, online_status = cached_onl[1], cached_onl[2]
        else:
            fmt_all, buyer_uid, rcname = await self._fetch_and_cache_chat_msgs(acc, chat_id, cname)
            cname = cname or rcname
            online, online_status = (cached_onl[1], cached_onl[2]) if cached_onl else (False, "")
            if need_online:
                if fast:
                    self._schedule_bg_chat_online(chat_id, buyer_uid)
                elif buyer_uid > 0 and callable(fetch_online):
                    try:
                        online, online_status = await asyncio.to_thread(fetch_online, buyer_uid)
                        self._chat_online_cache[chat_id] = (time.time(), bool(online), str(online_status or ""))
                    except Exception:
                        if cached_onl:
                            online, online_status = cached_onl[1], cached_onl[2]
                elif buyer_uid <= 0:
                    try:
                        buid_h, online_h, st_h, _av = await asyncio.to_thread(self._fetch_chat_header_info, chat_id)
                        if buid_h > 0 and not online_h and not st_h and callable(fetch_online):
                            online2, st2 = await asyncio.to_thread(fetch_online, buid_h)
                            if online2 or st2:
                                online_h, st_h = online2, st2
                        online, online_status = online_h, st_h
                        self._chat_online_cache[chat_id] = (time.time(), bool(online), str(online_status or ""))
                    except Exception:
                        if cached_onl:
                            online, online_status = cached_onl[1], cached_onl[2]

        out = [m for m in fmt_all if int(m.get("id") or 0) > after_id] if after_id else list(fmt_all)
        return self._build_chat_messages_response(chat_id, cname or "", out, online, online_status, time.time(), stale=False)

    def _format_outgoing_msg(self, acc, msg, fallback_text: str = "", image_url: str = "") -> dict | None:
        if msg is None:
            return None
        mid = int(getattr(msg, "id", 0) or 0)
        raw_html = getattr(msg, "html", None) or getattr(msg, "raw_html", "") or ""
        msg_time, parsed_ts = _extract_msg_time_and_ts(raw_html)
        if not msg_time:
            msg_time = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=3))).strftime("%H:%M:%S")
        if not parsed_ts:
            parsed_ts = time.time()
        bot_char = getattr(acc, "_Account__bot_character", "⁤")
        text_val = (getattr(msg, "text", None) or fallback_text or "").replace(bot_char, "", 1).strip()
        img_val = getattr(msg, "image_link", None) or image_url or ""
        return {
            "id": mid,
            "author_id": getattr(acc, "id", None),
            "author": "Вы",
            "from_me": True,
            "is_system": False,
            "type": "NON_SYSTEM",
            "text": "" if (img_val and text_val in ("Изображение", "🖼 Изображение")) else text_val,
            "image": img_val,
            "time": msg_time,
            "ts": round(float(parsed_ts), 1),
        }

    def _append_chat_msgs_cache(self, chat_id: int, msg_dict: dict | None):
        if msg_dict is None:
            self._chat_msgs_cache.pop(chat_id, None)
            return
        cached = self._chat_msgs_cache.get(chat_id)
        if not cached:
            return
        _ts, msgs_list, buid, cname = cached
        mid = int(msg_dict.get("id") or 0)
        new_list = list(msgs_list)
        if not mid or not any(int(m.get("id") or 0) == mid for m in new_list):
            new_list.append(msg_dict)
        self._store_chat_msgs_cache(chat_id, new_list, buid, cname)

    async def _api_chat_send(self, chat_id: int, text: str) -> dict:
        text = (text or "").strip()
        if not text:
            raise ValueError("Пустой текст сообщения")
        acc = self._acc()
        resilient_send = self.ctx.get("_send_manual_reply_resilient")
        if callable(resilient_send):
            msg = await resilient_send(chat_id, text, source="Mini App")
        else:
            send_fn = self.ctx.get("send_funpay_message")
            msg = await asyncio.to_thread(send_fn, chat_id, text, False, True)
        self._invalidate("chats_list")
        self._chat_problem_cache.pop(chat_id, None)
        out = {"sent": True}
        msg_dict = self._format_outgoing_msg(acc, msg, fallback_text=text)
        self._append_chat_msgs_cache(chat_id, msg_dict)
        if msg_dict is not None:
            out["message"] = msg_dict
        return out

    async def _api_chat_send_image(self, chat_id: int, body: dict) -> dict:
        b64 = str(body.get("image_base64") or "").strip()
        if not b64:
            raise ValueError("Нет данных изображения")
        if "," in b64 and b64.startswith("data:"):
            b64 = b64.split(",", 1)[1]
        raw = base64.b64decode(b64)
        if len(raw) > 4 * 1024 * 1024:
            raise ValueError("Изображение слишком большое (> 4 МБ)")
        try:
            detect_image_type(raw)
        except ValueError as e:
            raise ValueError(str(e)) from None
        acc = self._acc()
        cname = self.ctx.get("chat_names", {}).get(chat_id)
        pause_fn = self.ctx.get("_ai_pause_on_manual_reply")
        if callable(pause_fn):
            pause_fn(chat_id, source="Mini App (фото)")
        try:
            img_id = await asyncio.to_thread(upload_chat_image, acc, raw)
        except RuntimeError as e:
            if getattr(e, "funpay_rejected", False) and raw[:3] == b"\xff\xd8\xff":
                # FunPay не принял JPEG — просим клиента пересобрать картинку в PNG и повторить
                err = ValueError(f"{e} Попробую переслать в другом формате.")
                err.retry_png = True  # type: ignore[attr-defined]
                raise err from None
            raise
        msg = await asyncio.to_thread(acc.send_message, chat_id, None, cname, img_id)
        self._invalidate("chats_list")
        self._chat_problem_cache.pop(chat_id, None)
        out = {"sent": True, "image_id": img_id}
        msg_dict = self._format_outgoing_msg(acc, msg)
        self._append_chat_msgs_cache(chat_id, msg_dict)
        if msg_dict is not None:
            out["message"] = msg_dict
        return out

    async def _api_chat_orders(self, chat_id: int, buyer_hint: str = "", force: bool = False) -> dict:
        """Возвращает ВСЕ заказы этого покупателя (от новых к старым) с распарсенными Ник / Пароль / Сервер."""
        acc = self._acc()
        hint_clean = str(buyer_hint or "").strip()
        if hint_clean.startswith("Chat #"):
            hint_clean = ""
        known_name = str(self.ctx.get("chat_names", {}).get(chat_id, "") or "").strip()
        if known_name.startswith("Chat #"):
            known_name = ""
        cname = hint_clean or known_name
        orders_cache = self.ctx.get("orders_acc_cache", {})
        orders_lock = self.ctx.get("_orders_acc_lock")
        cache_order_fn = self.ctx.get("_cache_sold_order_by_id")

        found: dict[str, dict] = {}
        date_ts_map: dict[str, float] = {}
        live_order_ids: list[str] = []
        chat_order_ids: list[str] = []
        chat_msgs_cache: list | None = None

        def _ensure_msgs() -> list:
            nonlocal chat_msgs_cache, cname
            if chat_msgs_cache is None and acc:
                chat_msgs_cache = (
                    acc.get_chat_history_full(chat_id, cname or None)
                    if hasattr(acc, "get_chat_history_full")
                    else acc.get_chat_history(chat_id)
                ) or []
                if not cname:
                    my_id = getattr(acc, "id", None)
                    for m in chat_msgs_cache:
                        aid = getattr(m, "author_id", None)
                        if aid and aid != my_id:
                            cand = str(getattr(m, "chat_name", None) or getattr(m, "author", None) or "").strip()
                            if cand and not cand.startswith("Chat #"):
                                cname = cand
                                self.ctx.setdefault("chat_names", {})[chat_id] = cname
                                break
            return chat_msgs_cache or []

        if not cname and acc:
            await asyncio.to_thread(_ensure_msgs)

        # 1. Мгновенный поиск по локальному кэшу проданных заказов
        if cname:
            cname_l = cname.strip().lower()
            items_copy = []
            if orders_lock:
                with orders_lock:
                    items_copy = list(orders_cache.items())
            else:
                items_copy = list(orders_cache.items())
            for oid, rec in items_copy:
                if not isinstance(rec, dict):
                    continue
                if str(rec.get("buyer") or "").strip().lower() == cname_l:
                    oid_u = str(oid).strip().lstrip("#").upper()
                    found[oid_u] = self._format_cached_order(oid_u, rec)
                    date_ts_map[oid_u] = float(rec.get("date_ts") or 0.0)

        # 2. Живой запрос продаж по покупателю (находим свежие заказы и актуальные статусы)
        sells_list = None
        if cname and acc:
            try:
                _, sells_list = await asyncio.to_thread(acc.get_sells, None, True, True, True, None, None, cname)
                for o in (sells_list or [])[:15]:
                    oid = str(getattr(o, "id", "") or "").strip().lstrip("#").upper()
                    if not oid:
                        continue
                    live_order_ids.append(oid)
                    st_name = str(getattr(getattr(o, "status", None), "name", "") or "")
                    dt_obj = getattr(o, "date", None)
                    if dt_obj is not None:
                        try:
                            date_ts_map[oid] = float(dt_obj.timestamp())
                        except Exception:
                            pass
                    meta = {
                        "buyer": getattr(o, "buyer_username", cname) or cname,
                        "title": getattr(o, "description", "") or "",
                        "price": getattr(o, "price", None),
                        "status": st_name,
                        "status_name": st_name,
                    }
                    if oid in found:
                        # Обновляем статус/цену/название из живого ответа FunPay
                        if meta["buyer"]:
                            found[oid]["buyer"] = str(meta["buyer"])
                        if meta["title"]:
                            found[oid]["title"] = str(meta["title"])
                        if meta["price"] is not None:
                            found[oid]["price"] = meta["price"]
                        if st_name:
                            found[oid]["status"] = st_name
                    if oid not in found or force or not found[oid].get("credentials"):
                        if callable(cache_order_fn):
                            try:
                                rec = await asyncio.to_thread(cache_order_fn, oid, meta)
                                if rec:
                                    found[oid] = self._format_cached_order(oid, rec)
                                    found[oid]["buyer"] = found[oid]["buyer"] or str(meta["buyer"])
                                    found[oid]["title"] = found[oid]["title"] or str(meta["title"])
                                    if found[oid]["price"] is None:
                                        found[oid]["price"] = meta["price"]
                                    if st_name:
                                        found[oid]["status"] = st_name
                                    continue
                            except TypeError:
                                try:
                                    rec = await asyncio.to_thread(cache_order_fn, oid)
                                    if rec:
                                        found[oid] = self._format_cached_order(oid, rec)
                                        if st_name:
                                            found[oid]["status"] = st_name
                                        continue
                                except Exception:
                                    pass
                            except Exception:
                                pass
                        found.setdefault(oid, {
                            "id": oid,
                            "buyer": str(meta["buyer"]),
                            "title": str(meta["title"]),
                            "price": meta["price"],
                            "status": st_name,
                            "date": str(dt_obj or ""),
                            "credentials": [],
                            "raw_delivery": "",
                        })
            except Exception as e:
                log.debug("chat_orders get_sells fallback failed: %s", e)

        # 3. Добираем недостающие заказы прямо из истории чата (на случай, если get_sells отстал или вернул не всё)
        if acc and (force or not found or not sells_list):
            try:
                msgs = await asyncio.to_thread(_ensure_msgs)
                per_order_creds: dict[str, list[dict]] = {}
                cur_oid = ""
                for m in (msgs or []):
                    t = getattr(m, "text", "") or ""
                    oids_msg = re.findall(r"#([A-Z0-9]{6,10})\b", t)
                    if oids_msg and ("оплатил" in t.lower() or "заказ" in t.lower() or getattr(m, "author_id", None) == 0):
                        for om in oids_msg:
                            om_u = om.upper()
                            cur_oid = om_u
                            if om_u not in chat_order_ids:
                                chat_order_ids.append(om_u)
                    m_cred = re.search(
                        r"Ник:\s*([^|\n]+)\|\s*🔑?\s*Пароль:\s*([^|\n]+?)(?:\|\s*🌐?\s*Сервер:\s*([^\n]+))?$",
                        t,
                        re.I | re.M,
                    )
                    if m_cred:
                        target_oid = cur_oid or (oids_msg[-1].upper() if oids_msg else "CHAT")
                        per_order_creds.setdefault(target_oid, []).append({
                            "nick": m_cred.group(1).strip(),
                            "password": m_cred.group(2).strip(),
                            "server": (m_cred.group(3) or "").strip(),
                            "raw": t.strip(),
                        })

                for oid_u in chat_order_ids:
                    if oid_u in found and found[oid_u].get("credentials"):
                        continue
                    fetched_ok = False
                    if callable(cache_order_fn):
                        try:
                            rec = await asyncio.to_thread(cache_order_fn, oid_u, {"buyer": cname})
                            if rec:
                                item = self._format_cached_order(oid_u, rec)
                                if not item["credentials"] and per_order_creds.get(oid_u):
                                    item["credentials"] = per_order_creds[oid_u]
                                    item["raw_delivery"] = "\n".join(c["raw"] for c in per_order_creds[oid_u])
                                found[oid_u] = item
                                fetched_ok = True
                        except TypeError:
                            try:
                                rec = await asyncio.to_thread(cache_order_fn, oid_u)
                                if rec:
                                    found[oid_u] = self._format_cached_order(oid_u, rec)
                                    fetched_ok = True
                            except Exception:
                                pass
                        except Exception:
                            pass
                    if not fetched_ok and oid_u not in found and per_order_creds.get(oid_u):
                        creds_o = per_order_creds[oid_u]
                        found[oid_u] = {
                            "id": oid_u,
                            "buyer": cname,
                            "title": "Из истории чата",
                            "price": None,
                            "status": "",
                            "date": "",
                            "credentials": creds_o,
                            "raw_delivery": "\n".join(c["raw"] for c in creds_o),
                        }

                if not found and per_order_creds.get("CHAT"):
                    creds_chat = per_order_creds["CHAT"]
                    found["CHAT"] = {
                        "id": "CHAT",
                        "buyer": cname,
                        "title": "Из истории чата",
                        "price": None,
                        "status": "",
                        "date": "",
                        "credentials": creds_chat,
                        "raw_delivery": "\n".join(c["raw"] for c in creds_chat),
                    }
            except Exception:
                pass

        # Сортируем от самого нового заказа к старым
        ordered: list[dict] = []
        seen_oids: set[str] = set()
        for oid in live_order_ids:
            if oid in found and oid not in seen_oids:
                ordered.append(found[oid])
                seen_oids.add(oid)
        for oid in reversed(chat_order_ids):
            if oid in found and oid not in seen_oids:
                ordered.append(found[oid])
                seen_oids.add(oid)
        rest = [found[oid] for oid in found if oid not in seen_oids]
        rest.sort(key=lambda x: date_ts_map.get(str(x.get("id") or ""), 0.0), reverse=True)
        ordered.extend(rest)
        return {"buyer": cname, "orders": ordered}

    def _format_cached_order(self, oid: str, rec: dict) -> dict:
        entries = rec.get("entries") or []
        creds = []
        for e in entries:
            if isinstance(e, dict):
                creds.append({
                    "nick": str(e.get("nick") or ""),
                    "password": str(e.get("password") or ""),
                    "server": str(e.get("server") or ""),
                    "raw": str(e.get("raw") or ""),
                })
        return {
            "id": oid,
            "buyer": str(rec.get("buyer") or ""),
            "title": str(rec.get("title") or ""),
            "price": rec.get("price"),
            "status": str(rec.get("status") or rec.get("status_name") or ""),
            "date": str(rec.get("date") or rec.get("date_str") or ""),
            "credentials": creds,
            "raw_delivery": "\n".join(c["raw"] for c in creds if c.get("raw")),
        }

    async def _api_chat_ai_action(self, chat_id: int, action: str) -> dict:
        now = time.time()
        pause_map = self.ctx.get("_ai_manual_pause_until", {})
        mute_map = self.ctx.get("_ai_muted_until", {})
        esc_map = self.ctx.get("_ai_escalated", {})
        reset_fn = self.ctx.get("_ai_reset_chat_limits")
        if action == "pause":
            pause_map[chat_id] = now + 1800
        elif action == "mute":
            mute_map[chat_id] = now + 3600
        elif action in ("resume", "reset"):
            pause_map.pop(chat_id, None)
            mute_map.pop(chat_id, None)
            esc_map.pop(chat_id, None)
            if callable(reset_fn):
                reset_fn(chat_id)
        else:
            raise ValueError(f"Неизвестное действие AI: {action}")
        self._invalidate("chats:", "chats_analysis")
        return {
            "action": action,
            "chat_id": chat_id,
            "ai_paused_sec": max(0, int(pause_map.get(chat_id, 0) - now)),
            "ai_muted_sec": max(0, int(mute_map.get(chat_id, 0) - now)),
        }

    async def _api_chat_ban(self, chat_id: int, banned: bool, name: str = "") -> dict:
        ban_fn = self.ctx.get("set_chat_ban")
        if callable(ban_fn):
            ban_fn(chat_id, banned, name)
        else:
            bans = self.ctx.get("bans", {})
            if banned:
                bans[str(chat_id)] = name or self.ctx.get("chat_names", {}).get(chat_id, str(chat_id))
            else:
                bans.pop(str(chat_id), None)
        self._invalidate("chats:", "chats_analysis")
        return {"chat_id": chat_id, "banned": banned}

    # ---- Orders ----

    async def _api_orders(self, kind: str, state: str, query: str, start_from: str, force: bool) -> dict:
        acc = self._acc()
        q = (query or "").strip()
        target_oid = _extract_order_id_query(q)
        if kind == "purchases":
            async def _fetch_p():
                r = await asyncio.to_thread(acc.method, "get", "orders/", {}, {}, False, True)
                return parse_purchases_html(r.content.decode("utf-8", "replace"))
            items = await self._cached_swr("purchases:list", 10.0, 300.0, _fetch_p, force=force)
            if state:
                items = [x for x in items if x["state"] == state]
            if q:
                items = [
                    x for x in items
                    if _match_search(
                        f"#{x['id']} {x['id']} {x.get('description', '')} {x.get('seller', '')} {x.get('status_text', '')} {x.get('date', '')}",
                        q,
                    )
                ]
            return {"type": "purchases", "orders": items, "next_from": None}

        # Sales
        st_arg = state if state in ("paid", "closed", "refunded") else None
        key = f"sells:{st_arg}:{start_from}"
        async def _fetch():
            return await asyncio.to_thread(acc.get_sells, start_from or None, True, True, True, None, None, None, st_arg)
        nxt, orders = await self._cached_swr(key, 6.0, 300.0, _fetch, force=force)
        orders_cache = self.ctx.get("orders_acc_cache", {})
        out = []
        for o in (orders or []):
            oid = str(getattr(o, "id", "") or "").upper()
            st_obj = getattr(o, "status", None)
            st_name = (getattr(st_obj, "name", "") or "").lower()
            cached = orders_cache.get(oid) if isinstance(orders_cache, dict) else None
            creds = (cached.get("entries") or []) if isinstance(cached, dict) else []
            row = {
                "id": oid,
                "date": str(getattr(o, "date", "") or "")[:19],
                "description": str(getattr(o, "description", "") or ""),
                "buyer": str(getattr(o, "buyer_username", "") or ""),
                "price": float(getattr(o, "price", 0) or 0),
                "currency": str(getattr(o, "currency", "₽") or "₽"),
                "state": st_name,
                "has_creds": bool(creds),
                "creds_preview": (f"{creds[0].get('nick', '')} ({creds[0].get('server', '')})" if creds and isinstance(creds[0], dict) else ""),
            }
            if q:
                hay = f"#{row['id']} {row['id']} {row['buyer']} {row['description']} {row['date']} {json.dumps(creds, ensure_ascii=False)}"
                if not _match_search(hay, q):
                    continue
            out.append(row)

        # Если искали по нику/паролю/#номеру и на первой странице не нашли — дополняем из orders_acc_cache
        if q and not start_from and isinstance(orders_cache, dict):
            seen_ids = {x["id"] for x in out}
            for oid, rec in list(orders_cache.items()):
                oid_u = str(oid or "").strip().lstrip("#").upper()
                if not oid_u or oid_u in seen_ids or not isinstance(rec, dict):
                    continue
                rec_state = str(rec.get("status_name") or rec.get("status") or "").lower()
                if st_arg and rec_state and rec_state != st_arg:
                    continue
                hay = f"#{oid_u} {oid_u} {json.dumps(rec, ensure_ascii=False)}"
                if _match_search(hay, q):
                    creds = rec.get("entries") or []
                    out.append({
                        "id": oid_u,
                        "date": str(rec.get("date") or ""),
                        "description": str(rec.get("title") or ""),
                        "buyer": str(rec.get("buyer") or ""),
                        "price": rec.get("price") or 0,
                        "currency": "₽",
                        "state": rec_state,
                        "has_creds": bool(creds),
                        "creds_preview": (f"{creds[0].get('nick', '')} ({creds[0].get('server', '')})" if creds and isinstance(creds[0], dict) else ""),
                    })
                    seen_ids.add(oid_u)
                    if len(out) >= 60:
                        break

        # Если искали старого покупателя по нику (напр. SellNode) — добираем всю историю его заказов с FunPay
        if q and not start_from and not target_oid and re.fullmatch(r"@?[A-Za-z0-9_.-]{2,32}", q):
            buyer_q = q.lstrip("@")
            try:
                _, b_orders = await self._cached_swr(
                    f"sells_buyer:{buyer_q.lower()}:{st_arg}",
                    30.0,
                    300.0,
                    lambda: asyncio.to_thread(acc.get_sells, None, True, True, True, None, None, buyer_q, st_arg),
                )
                seen_ids = {x["id"] for x in out}
                for o in (b_orders or []):
                    oid = str(getattr(o, "id", "") or "").upper()
                    if not oid or oid in seen_ids:
                        continue
                    st_obj = getattr(o, "status", None)
                    st_name = (getattr(st_obj, "name", "") or "").lower()
                    cached = orders_cache.get(oid) if isinstance(orders_cache, dict) else None
                    creds = (cached.get("entries") or []) if isinstance(cached, dict) else []
                    out.append({
                        "id": oid,
                        "date": str(getattr(o, "date", "") or "")[:19],
                        "description": str(getattr(o, "description", "") or ""),
                        "buyer": str(getattr(o, "buyer_username", "") or ""),
                        "price": float(getattr(o, "price", 0) or 0),
                        "currency": str(getattr(o, "currency", "₽") or "₽"),
                        "state": st_name,
                        "has_creds": bool(creds),
                        "creds_preview": (f"{creds[0].get('nick', '')} ({creds[0].get('server', '')})" if creds and isinstance(creds[0], dict) else ""),
                    })
                    seen_ids.add(oid)
            except Exception:
                pass

        # Дополняем совпадениями из споров по отзывам (например если старый заказ не в топ-50)
        if q and not start_from:
            get_rd = self.ctx.get("get_review_disputes_store")
            if callable(get_rd):
                try:
                    rd_store = get_rd() or {}
                    seen_ids = {x["id"] for x in out}
                    if isinstance(rd_store, dict):
                        for d_oid, d_rec in rd_store.items():
                            if not isinstance(d_rec, dict):
                                continue
                            clean_d_oid = str(d_rec.get("oid") or d_oid or "").strip().lstrip("#").upper()
                            if not clean_d_oid or clean_d_oid in seen_ids:
                                continue
                            hay_d = f"#{clean_d_oid} {clean_d_oid} {d_rec.get('buyer', '')} {d_rec.get('review_text', '')}"
                            if _match_search(hay_d, q):
                                r_ord = await self._resolve_order_lookup(clean_d_oid)
                                if r_ord and (not st_arg or r_ord.get("state") == st_arg or not r_ord.get("state")):
                                    out.append({
                                        "id": r_ord["id"],
                                        "date": r_ord.get("date", ""),
                                        "description": r_ord.get("description", ""),
                                        "buyer": r_ord.get("buyer", ""),
                                        "price": r_ord.get("price", 0),
                                        "currency": r_ord.get("currency", "₽"),
                                        "state": r_ord.get("state", ""),
                                        "has_creds": r_ord.get("has_creds", False),
                                        "creds_preview": r_ord.get("creds_preview", ""),
                                    })
                                    seen_ids.add(clean_d_oid)
                except Exception:
                    pass

        # Если искали конкретный #номер заказа (например старый или не в топ-50) — подгружаем его напрямую через get_order
        if target_oid and not start_from and all(x.get("id") != target_oid for x in out):
            resolved = await self._resolve_order_lookup(target_oid)
            if resolved:
                if not st_arg or resolved.get("state") == st_arg or not resolved.get("state"):
                    out.insert(0, {
                        "id": resolved["id"],
                        "date": resolved.get("date", ""),
                        "description": resolved.get("description", ""),
                        "buyer": resolved.get("buyer", ""),
                        "price": resolved.get("price", 0),
                        "currency": resolved.get("currency", "₽"),
                        "state": resolved.get("state", ""),
                        "has_creds": resolved.get("has_creds", False),
                        "creds_preview": resolved.get("creds_preview", ""),
                    })
        return {"type": "sales", "orders": out, "next_from": nxt}

    async def _api_order_detail(self, order_id: str) -> dict:
        acc = self._acc()
        o = await asyncio.to_thread(acc.get_order, order_id)
        cache_order_fn = self.ctx.get("_cache_sold_order_by_id")
        parse_entries = self.ctx.get("_parse_sold_order_html")
        creds = []
        html_raw = getattr(o, "html", None) or ""
        if callable(parse_entries) and html_raw:
            try:
                parsed_res = parse_entries(html_raw)
                parsed_list = parsed_res.get("entries") if isinstance(parsed_res, dict) else parsed_res
                for e in (parsed_list or []):
                    if isinstance(e, dict):
                        creds.append({
                            "nick": str(e.get("nick") or ""),
                            "password": str(e.get("password") or ""),
                            "server": str(e.get("server") or ""),
                            "raw": str(e.get("raw") or ""),
                        })
            except Exception:
                pass
        if not creds and callable(cache_order_fn):
            try:
                rec = await asyncio.to_thread(cache_order_fn, order_id)
                if rec:
                    creds = self._format_cached_order(order_id, rec)["credentials"]
            except Exception:
                pass

        # Также подтягиваем выданные строки прямо из объекта Order (secrets/delivered) и мини-ленту чата
        raw_delivery = "\n".join(c["raw"] for c in creds if c.get("raw"))
        soup = BeautifulSoup(html_raw, "html.parser") if html_raw else None
        if not raw_delivery and soup is not None:
            sec_el = soup.select_one(".secret-placeholder, .order-secrets")
            if sec_el:
                raw_delivery = sec_el.get_text("\n", strip=True)

        rev = getattr(o, "review", None)
        review_data = None
        if rev is not None:
            review_data = {
                "stars": getattr(rev, "stars", None),
                "text": str(getattr(rev, "text", "") or ""),
                "reply": str(getattr(rev, "reply", "") or ""),
                "author": str(getattr(rev, "author", "") or getattr(o, "buyer_username", "") or ""),
            }

        find_chat = self.ctx.get("_find_chat_id_by_name")
        extract_cid = self.ctx.get("_extract_chat_id_from_order_html")
        buyer = str(getattr(o, "buyer_username", "") or "")
        chat_id = None
        if callable(extract_cid) and html_raw:
            chat_id = extract_cid(html_raw)
        if not chat_id and html_raw:
            m_cid = re.search(r'href=["\'][^"\']*?/chat/\?node=(\d{4,12})', html_raw, re.I) or re.search(r'data-(?:id|node)=["\'](\d{4,12})["\']', html_raw, re.I)
            if m_cid:
                chat_id = int(m_cid.group(1))
        if not chat_id and callable(find_chat) and buyer:
            try:
                chat_id = find_chat(buyer, html_raw) if "html_raw" in getattr(find_chat, "__code__", type("", (), {"co_varnames": ()})).co_varnames else find_chat(buyer)
            except Exception:
                chat_id = find_chat(buyer)
        if not chat_id:
            chat_id = getattr(o, "chat_id", None)
        if not chat_id and buyer and acc and hasattr(acc, "get_chat_by_name"):
            try:
                ch = await asyncio.to_thread(acc.get_chat_by_name, buyer, True)
                if ch and getattr(ch, "id", None):
                    chat_id = int(ch.id)
            except Exception as e:
                log.debug("order_detail get_chat_by_name(%s) failed: %s", buyer, e)
        if chat_id and buyer:
            rem_fn = self.ctx.get("remember_chat")
            if callable(rem_fn):
                rem_fn(int(chat_id), buyer)
            elif isinstance(self.ctx.get("chat_names"), dict):
                self.ctx["chat_names"][int(chat_id)] = buyer

        chat_preview: list[dict] = []
        if soup is not None:
            my_name = str(getattr(acc, "username", "") or "").strip().lower()
            cur_author = ""
            cur_is_mine = False
            cur_is_staff = False
            cur_is_sys = False
            all_items: list[dict] = []
            paid_idx = -1
            oid_low = f"#{order_id.lower()}"
            for el in soup.select(".chat-msg-item"):
                auth_links = el.select(".chat-msg-author-link")
                auth_labels = el.select(".chat-msg-author-label")
                if auth_links or auth_labels:
                    link_txt = " ".join(" ".join(x.get_text(" ", strip=True) for x in auth_links).split())
                    lbl_txt = " ".join(" ".join(x.get_text(" ", strip=True) for x in auth_labels).split())
                    cur_author = f"{link_txt} ({lbl_txt})".strip() if (link_txt and lbl_txt) else (link_txt or lbl_txt)
                    auth_low = f"{link_txt} {lbl_txt}".lower()
                    cur_is_sys = "оповещение" in auth_low or "funpay" in auth_low and not lbl_txt
                    cur_is_staff = bool(re.search(r"\b(?:support|поддержка|арбитраж|модератор|администратор)\b", auth_low))
                    cur_is_mine = bool(my_name and link_txt.strip().lower().startswith(my_name) and not cur_is_staff)
                body_el = el.select_one(".chat-msg-text")
                txt = " ".join((body_el or el).get_text(" ", strip=True).split())
                is_img = bool(el.select_one("img, a[href*='sfunpay.com']"))
                if not txt and not is_img:
                    continue
                date_el = el.select_one(".chat-msg-date")
                tm = date_el.get_text(" ", strip=True) if date_el else ""
                if oid_low in txt.lower() and ("оплатил заказ" in txt.lower() or "paid for order" in txt.lower()):
                    paid_idx = len(all_items)
                if len(txt) > 320:
                    txt = txt[:319].rstrip() + "…"
                all_items.append({
                    "author": cur_author or buyer or "Чат",
                    "text": txt,
                    "is_mine": cur_is_mine,
                    "is_staff": cur_is_staff,
                    "is_sys": cur_is_sys,
                    "is_img": is_img,
                    "time": tm,
                })
            if paid_idx >= 0:
                sliced = all_items[paid_idx:]
            else:
                sliced = all_items
            chat_preview = sliced[-12:]

        rev_store_fn = self.ctx.get("get_review_disputes_store")
        rev_rec = {}
        if callable(rev_store_fn):
            try:
                rev_rec = dict((rev_store_fn() or {}).get(order_id.upper()) or {})
            except Exception:
                rev_rec = {}
        ticket_hist = [int(x) for x in (rev_rec.get("ticket_history") or []) if x]
        if rev_rec.get("ticket_id") and int(rev_rec["ticket_id"]) not in ticket_hist:
            ticket_hist.append(int(rev_rec["ticket_id"]))

        return {
            "id": order_id,
            "status": getattr(getattr(o, "status", None), "name", ""),
            "title": str(getattr(o, "short_description", None) or getattr(o, "title", None) or ""),
            "full_description": str(getattr(o, "full_description", "") or ""),
            "sum": float(getattr(o, "sum", 0) or 0),
            "currency": str(getattr(o, "currency", "₽") or "₽"),
            "buyer": buyer,
            "buyer_id": getattr(o, "buyer_id", None),
            "seller": str(getattr(o, "seller_username", "") or ""),
            "chat_id": int(chat_id) if chat_id else None,
            "chat_preview": chat_preview,
            "credentials": creds,
            "raw_delivery": raw_delivery,
            "review": review_data,
            "review_ticket_history": ticket_hist,
            "review_dispute_summary": str(rev_rec.get("last_reason") or ""),
            **self._note_payload(f"order:{order_id}"),
        }

    async def _api_order_refund(self, order_id: str) -> dict:
        acc = self._acc()
        await asyncio.to_thread(acc.refund, order_id)
        self._invalidate("sells:", "balance")
        return {"refunded": True, "order_id": order_id}

    async def _api_order_review(self, order_id: str, text: str, rating: int | None) -> dict:
        text = (text or "").strip()
        if not text:
            raise ValueError("Текст ответа на отзыв не может быть пустым")
        acc = self._acc()
        r_val = int(rating) if rating in (1, 2, 3, 4, 5) else 5
        await asyncio.to_thread(acc.send_review, order_id, text, r_val)
        self._invalidate("profile")
        return {"saved": True, "order_id": order_id}

    async def _api_order_review_delete(self, order_id: str) -> dict:
        acc = self._acc()
        await asyncio.to_thread(acc.delete_review, order_id)
        self._invalidate("profile")
        return {"deleted": True, "order_id": order_id}

    # ---- Lots ----

    async def _api_lots(self, query: str, state: str, node_filter: str, force: bool, scope: str = "br") -> dict:
        only_br = scope != "all"
        cache_key = "all_lots_br" if only_br else "all_lots_full"
        data = await self._cached_swr(cache_key, 15.0, 900.0, lambda: self._load_all_lots_safe(only_br=only_br), force=force)
        q = (query or "").strip().lower()
        items = []
        for it in data["lots"]:
            if only_br and not _is_black_russia_node(it["node_id"], it["node_title"]):
                continue
            if state == "active" and (not it["active"] or it["is_empty"]):
                continue
            if state == "inactive" and it["active"]:
                continue
            if state == "empty" and not it["is_empty"]:
                continue
            if node_filter and str(it["node_id"]) != str(node_filter):
                continue
            if q and q not in it["title"].lower() and q not in it["server"].lower() and q not in it["node_title"].lower() and q != str(it["id"]):
                continue
            items.append(it)

        nodes_out = [n for n in data["nodes"] if (not only_br or _is_black_russia_node(n["id"], n["title"]))]
        all_scoped_total = sum(1 for it in data["lots"] if (not only_br or _is_black_russia_node(it["node_id"], it["node_title"])))

        # Ближайший кулдаун поднятия
        unlock_map = self.ctx.get("_raise_node_unlock", {})
        now = time.time()
        due_cnt = sum(1 for n in nodes_out if now >= unlock_map.get(n["id"], 0))
        next_ts = min((t for t in unlock_map.values() if t > now), default=0)
        return {
            "lots": items,
            "total": all_scoped_total,
            "nodes": nodes_out,
            "raise_due_count": due_cnt,
            "raise_next_ts": int(next_ts),
        }

    async def _load_all_lots_safe(self, only_br: bool = False) -> dict:
        """Загружает лоты профиля БЕЗ автоудаления и БЕЗ лимита LOTS_LIMIT (для only_br — все разделы Black Russia)."""
        acc = self._acc()
        if not acc:
            return {"lots": [], "nodes": []}
        # Получаем список разделов торговли с профиля и парсим DOM вне asyncio event loop
        def _fetch_and_parse_profile_lots():
            r_prof = acc.method("get", f"users/{acc.id}/", {}, {}, False, True)
            prof_html = r_prof.content.decode("utf-8", "replace")
            node_ids = sorted({int(x) for x in re.findall(r"/lots/(\d+)/trade", prof_html)})
            known = self.ctx.get("_known_trade_nodes")
            if isinstance(known, set):
                known.update(node_ids)
                node_ids = sorted(set(node_ids) | set(known) | {1442})
            elif 1442 not in node_ids:
                node_ids = sorted(set(node_ids) | {1442})

            soup = BeautifulSoup(prof_html, "html.parser")
            nodes: dict[int, str] = {}
            lots: list[dict] = []
            seen_offer_ids: set[int] = set()
            trade_counts: dict[int, int] = {}
            prof_buyer_prices: dict[int, tuple[str, float | None]] = {}

            for blk in soup.select(".offer"):
                a_tr = blk.select_one('a[href*="/lots/"][href*="/trade"]')
                if not a_tr:
                    continue
                m = re.search(r"/lots/(\d+)/trade", a_tr.get("href", ""))
                if not m:
                    continue
                nid = int(m.group(1))
                title_el = blk.select_one(".offer-list-title h3, .offer-list-title a")
                raw_title = title_el.get_text(" ", strip=True) if title_el else ""
                if raw_title and raw_title.strip().lower() not in _GENERIC_OFFER_HEADERS:
                    nodes[nid] = raw_title
                elif nid not in nodes:
                    nodes[nid] = "Аккаунты Black Russia" if nid == 1442 else f"Раздел #{nid}"
                cnt = len(blk.select("a.tc-item"))
                trade_counts[nid] = cnt
                if only_br and not _is_black_russia_node(nid, nodes[nid]):
                    continue
                for item_a in blk.select("a.tc-item"):
                    href = item_a.get("href", "")
                    mo = re.search(r"id=(\d+)", href)
                    if not mo:
                        continue
                    oid = int(mo.group(1))
                    pr_el = item_a.select_one(".tc-price")
                    pr_txt = pr_el.get_text(" ", strip=True) if pr_el else ""
                    pr_num = _extract_float(pr_txt)
                    if pr_txt:
                        prof_buyer_prices[oid] = (pr_txt, pr_num)
                    if oid in seen_offer_ids:
                        continue
                    seen_offer_ids.add(oid)
                    srv_el = item_a.select_one(".tc-server")
                    desc_el = item_a.select_one(".tc-desc-text") or item_a.select_one(".tc-desc")
                    amt_el = item_a.select_one(".tc-amount")
                    amt_txt = amt_el.get_text(" ", strip=True) if amt_el else ""
                    lots.append({
                        "id": oid,
                        "node_id": nid,
                        "node_title": nodes[nid],
                        "server": srv_el.get_text(" ", strip=True) if srv_el else "",
                        "title": desc_el.get_text(" ", strip=True) if desc_el else f"Лот #{oid}",
                        "amount": amt_txt,
                        "is_empty": bool(re.match(r"^0(?:\s*шт\.?)?$", amt_txt)),
                        "active": True,
                        "price": pr_txt,
                        "price_num": pr_num,
                        "buyer_price": pr_num,
                        "buyer_price_str": pr_txt,
                    })
            return node_ids, nodes, lots, trade_counts, prof_buyer_prices

        node_ids, nodes, lots, trade_counts, prof_buyer_prices = await asyncio.to_thread(_fetch_and_parse_profile_lots)

        nodes.setdefault(1442, "Аккаунты Black Russia")
        br_nodes = [nid for nid in node_ids if _is_black_russia_node(nid, nodes.get(nid, ""))]
        if 1442 not in br_nodes:
            br_nodes.insert(0, 1442)

        if only_br:
            scrape_nodes = br_nodes
        else:
            extra = [nid for nid, c in sorted(trade_counts.items(), key=lambda x: -x[1]) if c >= 2 and nid not in br_nodes][:4]
            scrape_nodes = br_nodes + extra

        sem = asyncio.Semaphore(2)

        def _fetch_and_parse_node_sync(nid: int):
            rt = acc.method("get", f"lots/{nid}/trade", {}, {}, False, True)
            return parse_trade_node_offers(rt.content.decode("utf-8", "replace"), nid, default_title=nodes.get(nid, ""))

        async def _scrape_node(nid: int):
            async with sem:
                try:
                    return nid, await asyncio.to_thread(_fetch_and_parse_node_sync, nid)
                except Exception as e:
                    log.debug("trade scrape node %s failed: %s", nid, e)
                    return nid, None

        results = await asyncio.gather(*(_scrape_node(nid) for nid in scrape_nodes))
        for nid, parsed_node in results:
            if not parsed_node:
                continue
            ntitle, tr_offers = parsed_node
            if ntitle and ntitle.strip().lower() not in _GENERIC_OFFER_HEADERS:
                nodes[nid] = ntitle
            lots = [x for x in lots if x["node_id"] != nid]
            lots.extend(tr_offers)

        # Обогащаем ценой покупателя: с профиля (для активных) или через /lots/calc (для выключенных / без профиля)
        calc_pairs = []
        seen_calc_pairs: set[tuple[int, float]] = set()
        for it in lots:
            oid = int(it["id"])
            bp = prof_buyer_prices.get(oid)
            if bp:
                it["buyer_price_str"] = bp[0]
                it["buyer_price"] = bp[1]
            elif it.get("price_num") and it["price_num"] > 0:
                pair = (int(it["node_id"]), round(float(it["price_num"]), 2))
                if pair not in seen_calc_pairs:
                    seen_calc_pairs.add(pair)
                    calc_pairs.append(pair)

        calc_map: dict[tuple[int, float], tuple[str, float | None]] = {}
        if calc_pairs:
            async def _fetch_pair(nid_val: int, pr_val: float):
                async with sem:
                    c = await self._api_lots_calc(nid_val, pr_val)
                    if c.get("buyer_price_str"):
                        calc_map[(nid_val, pr_val)] = (c["buyer_price_str"], c.get("buyer_price"))
            await asyncio.gather(*(_fetch_pair(n, p) for n, p in calc_pairs[:16]))
            for it in lots:
                if it.get("buyer_price_str"):
                    continue
                if it.get("price_num") and it["price_num"] > 0:
                    c_hit = calc_map.get((int(it["node_id"]), round(float(it["price_num"]), 2)))
                    if c_hit:
                        it["buyer_price_str"] = c_hit[0]
                        it["buyer_price"] = c_hit[1]

        target_node_ids = br_nodes if only_br else sorted(set(node_ids) | set(nodes.keys()))
        node_list = [{"id": nid, "title": nodes.get(nid, f"Раздел #{nid}")} for nid in target_node_ids]
        return {"lots": lots, "nodes": node_list}

    async def _api_lots_calc(self, node_id: int, price: float) -> dict:
        if price <= 0:
            return {"price": price, "node_id": node_id, "buyer_price": None, "buyer_price_str": "", "methods": []}
        nid = node_id if node_id > 0 else 1442
        pkey = f"calc:{nid}:{price:.2f}"
        now = time.time()
        entry = self._cache.get(pkey)
        if entry and entry[0] > now:
            return entry[1]
        val = await self._fetch_lot_calc(nid, price)
        if val.get("buyer_price") is not None:
            self._cache[pkey] = (now + 1800.0, val)
        return val

    async def _fetch_lot_calc(self, node_id: int, price: float) -> dict:
        acc = self._acc()
        if not acc:
            return {"price": price, "node_id": node_id, "buyer_price": None, "buyer_price_str": "", "methods": []}
        try:
            r = await asyncio.to_thread(
                acc.method,
                "post",
                "lots/calc",
                {
                    "x-requested-with": "XMLHttpRequest",
                    "accept": "application/json, text/javascript, */*; q=0.01",
                    "referer": f"https://funpay.com/lots/{node_id}/trade",
                    "origin": "https://funpay.com",
                },
                {"nodeId": str(node_id), "price": f"{price:.2f}"},
            )
            status = getattr(r, "status_code", 0)
            if status != 200:
                log.warning("lots/calc HTTP %s (%s, %.2f): %s", status, node_id, price, (getattr(r, "text", "") or "")[:160])
                return {"price": price, "node_id": node_id, "buyer_price": None, "buyer_price_str": "", "methods": []}
            data = r.json()
        except Exception as e:
            log.warning("lots/calc failed (%s, %.2f): %s", node_id, price, e)
            return {"price": price, "node_id": node_id, "buyer_price": None, "buyer_price_str": "", "methods": []}

        raw_methods = data.get("methods") or []
        raw_methods.sort(key=lambda m: m.get("pos", 999))
        methods_out = []
        rub_prices = []
        for m in raw_methods:
            name = str(m.get("name") or "").strip()
            unit = re.sub(r"<[^>]+>", "", str(m.get("unit") or "")).strip()
            p_raw = m.get("price")
            p_num = _extract_float(str(p_raw or ""))
            if name and p_raw is not None:
                methods_out.append({"name": name, "price": str(p_raw), "unit": unit or "₽", "price_num": p_num})
            u_low = unit.lower()
            if p_num is not None and ("₽" in unit or u_low in ("", "rub", "руб", "руб.", "р", "р.")):
                rub_prices.append((name, p_num))

        buyer_price = min((p for _, p in rub_prices), default=None)
        buyer_str = f"{buyer_price:.2f} ₽" if buyer_price is not None else ""
        return {
            "price": price,
            "node_id": node_id,
            "buyer_price": buyer_price,
            "buyer_price_str": buyer_str,
            "methods": methods_out[:6],
        }

    async def _api_lot_form(self, node_id: int, offer_id: int) -> dict:
        acc = self._acc()
        if offer_id <= 0 and node_id <= 0:
            raise ValueError("Укажите node_id для нового лота или offer_id для редактирования")
        ep = f"lots/offerEdit?node={node_id}&offer={offer_id}" if node_id else f"lots/offerEdit?offer={offer_id}"
        r = await asyncio.to_thread(acc.method, "get", ep, {}, {}, False, True)
        return parse_offer_form_html(r.content.decode("utf-8", "replace"), node_id, offer_id)

    async def _api_lot_save(self, body: dict) -> dict:
        acc = self._acc()
        node_id = int(body.get("node_id") or 0)
        offer_id = int(body.get("offer_id") or 0)
        deleted = bool(body.get("deleted"))
        if deleted and not body.get("confirm"):
            raise ValueError("Для удаления лота требуется confirm=true")

        # Сначала грузим свежую форму ради csrf_token и всех скрытых полей
        ep = f"lots/offerEdit?node={node_id}&offer={offer_id}" if node_id else f"lots/offerEdit?offer={offer_id}"
        r = await asyncio.to_thread(acc.method, "get", ep, {}, {}, False, True)
        soup = BeautifulSoup(r.content.decode("utf-8", "replace"), "html.parser")
        form = soup.select_one("form.form-offer-editor") or soup.select_one("form")
        if not form:
            raise RuntimeError("Не удалось загрузить форму лота для сохранения")

        payload: dict[str, str] = {}
        for el in form.select("input, textarea, select"):
            name = el.get("name")
            if not name:
                continue
            itype = (el.get("type") or "").lower()
            if el.name == "input" and itype == "checkbox":
                if el.has_attr("checked"):
                    payload[name] = el.get("value") or "on"
            elif el.name == "select":
                sel = el.select_one("option[selected]")
                payload[name] = (sel.get("value") or "") if sel else ""
            elif el.name == "textarea":
                payload[name] = el.get_text() or ""
            else:
                payload[name] = el.get("value") or ""

        if deleted:
            payload["deleted"] = "1"
        else:
            payload.pop("deleted", None)
            if "summary_ru" in body:
                payload["fields[summary][ru]"] = str(body["summary_ru"])
            if "summary_en" in body:
                payload["fields[summary][en]"] = str(body["summary_en"])
            if "desc_ru" in body:
                payload["fields[desc][ru]"] = str(body["desc_ru"])
            if "desc_en" in body:
                payload["fields[desc][en]"] = str(body["desc_en"])
            if "price" in body and body["price"] != "":
                payload["price"] = str(body["price"]).replace(",", ".")
            if "amount" in body and body["amount"] != "":
                payload["amount"] = str(body["amount"])
            if "active" in body:
                if body["active"]:
                    payload["active"] = "on"
                else:
                    payload.pop("active", None)
            if "auto_delivery" in body:
                if body["auto_delivery"]:
                    payload["auto_delivery"] = "on"
                else:
                    payload.pop("auto_delivery", None)
            if "secrets" in body:
                payload["secrets"] = str(body["secrets"])
            for k, v in (body.get("extra_fields") or {}).items():
                if isinstance(v, bool):
                    if v:
                        payload[str(k)] = "on"
                    else:
                        payload.pop(str(k), None)
                else:
                    payload[str(k)] = str(v)

        hdrs = {
            "x-requested-with": "XMLHttpRequest",
            "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
            "referer": f"https://funpay.com/{ep}",
        }
        r2 = await asyncio.to_thread(acc.method, "post", "lots/offerSave", hdrs, payload, False, True)
        try:
            j = r2.json()
        except Exception:
            raise RuntimeError(f"FunPay вернул не-JSON (HTTP {r2.status_code})")
        if j.get("error"):
            err_msg = j.get("msg") or json.dumps(j.get("errors") or j, ensure_ascii=False)
            raise RuntimeError(f"Ошибка сохранения лота: {err_msg}")
        self._invalidate("all_lots_full")
        self._invalidate("all_lots_br")
        inv_find = self.ctx.get("_invalidate_find_cache")
        if callable(inv_find):
            inv_find(lots=True)
        return {"saved": True, "deleted": deleted, "offer_id": offer_id, "response": j}

    async def _api_lots_raise(self) -> dict:
        fn = self.ctx.get("raise_all_lots")
        raised, on_cd, total = await asyncio.to_thread(fn)
        return {"raised": raised, "on_cooldown": on_cd, "total": total}

    async def _api_lots_bulk_price(self, body: dict) -> dict:
        lot_ids = [int(x) for x in (body.get("lot_ids") or []) if str(x).isdigit()]
        price = float(str(body.get("price") or "0").replace(",", "."))
        if not lot_ids or price <= 0:
            raise ValueError("Укажите список lot_ids и цену > 0")
        apply_fn = self.ctx.get("apply_prices")
        job_id = f"bp_{int(time.time() * 1000)}"
        job = {"id": job_id, "status": "running", "done": 0, "total": len(lot_ids), "ok": [], "errors": []}
        self._jobs[job_id] = job

        async def _runner():
            try:
                ok_ids, errs, mis = await asyncio.to_thread(
                    apply_fn, lot_ids, price, lambda d, t: job.update({"done": d, "total": t})
                )
                job["ok"] = ok_ids
                job["errors"] = [f"#{lid}: {e}" for lid, e in (errs or [])] + [f"#{lid}: цена {p}" for lid, p in (mis or [])]
                job["status"] = "done"
                self._invalidate("all_lots_full")
                self._invalidate("all_lots_br")
            except Exception as e:
                job["status"] = "error"
                job["errors"].append(str(e))

        asyncio.create_task(_runner())
        return {"job_id": job_id, "total": len(lot_ids)}

    # ---- Support Tickets ----

    async def _api_tickets_list(self, force: bool) -> dict:
        async def _load():
            r, _, _ = await self._support_get("https://support.funpay.com/tickets")
            return await asyncio.to_thread(parse_tickets_list_html, r.content.decode("utf-8", "replace"))
        tickets = await self._cached_swr("tickets_list", 10.0, 600.0, _load, force=force)
        rd_meta: dict[int, dict[str, str]] = {}
        get_rd = self.ctx.get("get_review_disputes_store")
        if callable(get_rd):
            try:
                rd_store = get_rd() or {}
                if isinstance(rd_store, dict):
                    for d_oid, d_rec in rd_store.items():
                        if not isinstance(d_rec, dict):
                            continue
                        oid_u = str(d_rec.get("oid") or d_oid or "").strip().lstrip("#").upper()
                        tids = set()
                        if d_rec.get("ticket_id"):
                            tids.add(int(d_rec["ticket_id"]))
                        for ht in (d_rec.get("ticket_history") or []):
                            if ht:
                                tids.add(int(ht))
                        s_txt = " ".join(
                            x for x in (
                                f"#{oid_u}" if oid_u else "",
                                str(d_rec.get("buyer") or ""),
                                str(d_rec.get("review_text") or "")[:120],
                            ) if x
                        )
                        for tid_i in tids:
                            rd_meta[tid_i] = {"order_id": oid_u, "search_text": s_txt}
            except Exception:
                pass
        enriched = []
        for t in (tickets or []):
            row = dict(t)
            tid_i = int(row.get("id") or 0)
            m_cached = self._ticket_search_meta.get(tid_i) or {}
            m_rd = rd_meta.get(tid_i) or {}
            oid_val = m_cached.get("order_id") or m_rd.get("order_id") or ""
            stxt = " ".join(x for x in (m_cached.get("search_text", ""), m_rd.get("search_text", "")) if x).strip()
            if oid_val:
                row["order_id"] = oid_val
            if stxt:
                row["search_text"] = stxt[:260]
            enriched.append(row)
        return {"tickets": enriched}

    async def _api_ticket_detail(self, ticket_id: int) -> dict:
        r, _, _ = await self._support_get(f"https://support.funpay.com/tickets/{ticket_id}")
        detail = await asyncio.to_thread(parse_ticket_detail_html, ticket_id, r.content.decode("utf-8", "replace"))
        try:
            oid_val = str(detail.get("order_id") or "").strip().lstrip("#").upper()
            cm_txt = " ".join(str(c.get("text") or "")[:120] for c in (detail.get("comments") or [])[-2:])
            auth_txt = " ".join(str(c.get("author") or "") for c in (detail.get("comments") or []))
            if len(self._ticket_search_meta) >= 80:
                self._ticket_search_meta.clear()
            self._ticket_search_meta[int(ticket_id)] = {
                "order_id": oid_val,
                "search_text": " ".join(x for x in (oid_val, auth_txt, cm_txt) if x)[:260],
            }
        except Exception:
            pass
        return detail

    async def _api_ticket_attachment(self, url: str) -> dict:
        """Безопасный прокси вложений тикетов support.funpay.com для показа скринов в Mini App."""
        raw_url = str(url or "").strip()
        if raw_url.startswith("/"):
            raw_url = "https://support.funpay.com" + raw_url
        sp = urllib.parse.urlsplit(raw_url)
        if sp.scheme != "https" or sp.netloc.lower() != "support.funpay.com" or not sp.path.startswith("/attachment"):
            raise ValueError("Недопустимый URL вложения поддержки")
        r, _, _ = await self._support_get(raw_url)
        if r.status_code != 200:
            raise RuntimeError(f"Не удалось загрузить вложение (HTTP {r.status_code})")
        raw = r.content or b""
        if len(raw) > 5 * 1024 * 1024:
            raise ValueError("Файл вложения слишком большой (> 5 МБ)")
        mime = str((r.headers or {}).get("Content-Type") or "image/jpeg").split(";", 1)[0].strip()
        b64 = base64.b64encode(raw).decode("ascii")
        return {"mime": mime, "data_url": f"data:{mime};base64,{b64}"}

    async def _upload_support_attachments(self, s, isolate, page_html: str, attachments: list[dict]) -> list[str]:
        """Загружает вложения на https://support.funpay.com/attachment/upload и возвращает ID."""
        if not attachments:
            return []
        csrf = ""
        m_cfg = re.search(r'data-app-config="([^"]+)"', page_html)
        if m_cfg:
            try:
                cfg = json.loads(m_cfg.group(1).replace("&quot;", '"'))
                csrf = str(cfg.get("csrfToken") or "")
            except Exception:
                pass
        ids: list[str] = []
        for att in attachments[:5]:
            b64 = str(att.get("base64") or "").strip()
            if not b64:
                continue
            if "," in b64 and b64.startswith("data:"):
                b64 = b64.split(",", 1)[1]
            raw = base64.b64decode(b64)
            if len(raw) > 4 * 1024 * 1024:
                raise ValueError("Файл вложения > 4 МБ")
            fname = str(att.get("filename") or "screenshot.jpg")
            mime = str(att.get("mime") or "image/jpeg")
            isolate("support.funpay.com")
            hdrs = {"x-requested-with": "XMLHttpRequest"}
            if csrf:
                hdrs["x-csrf-token"] = csrf
            ru = await asyncio.to_thread(
                s.post,
                "https://support.funpay.com/attachment/upload",
                files={"file": (fname, raw, mime)},
                headers=hdrs,
                timeout=20,
            )
            if ru.status_code not in (200, 201):
                raise RuntimeError(f"Ошибка загрузки файла в поддержку (HTTP {ru.status_code})")
            try:
                rj = ru.json()
            except Exception:
                raise RuntimeError("Некорректный ответ загрузки файла поддержки")
            att_id = rj.get("id") or (rj.get("attachment") or {}).get("id") or rj.get("token")
            if att_id:
                ids.append(str(att_id))
        return ids

    async def _api_ticket_reply(self, ticket_id: int, body: dict) -> dict:
        message = str(body.get("message") or "").strip()
        attachments = body.get("attachments") or []
        if not message and not attachments:
            raise ValueError("Введите текст ответа или приложите скриншот")
        sess_fn = self.ctx.get("_support_session")
        esc_basic = self.ctx.get("html_escape_basic", lambda x: str(x).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"))
        s, isolate = await asyncio.to_thread(sess_fn)
        isolate("support.funpay.com")
        r = await asyncio.to_thread(s.get, f"https://support.funpay.com/tickets/{ticket_id}", timeout=15)
        th = r.content.decode("utf-8", "replace")
        m_tok = re.search(r'name="add_comment\[_token\]"[^>]*value="([^"]+)"', th)
        if not m_tok:
            raise RuntimeError(f"Тикет #{ticket_id} закрыт или недоступен для ответа")
        att_ids = await self._upload_support_attachments(s, isolate, th, attachments)
        data = {
            "add_comment[comment][body_html]": esc_basic(message).replace("\n", "<br>"),
            "add_comment[_token]": m_tok.group(1),
        }
        if att_ids:
            data["add_comment[comment][attachments]"] = json.dumps(att_ids)
        s.headers["referer"] = f"https://support.funpay.com/tickets/{ticket_id}"
        isolate("support.funpay.com")
        r2 = await asyncio.to_thread(
            s.post, f"https://support.funpay.com/tickets/{ticket_id}/comments/create", data=data, timeout=15
        )
        if r2.status_code not in (200, 302, 303):
            raise RuntimeError(f"Ошибка отправки ответа в тикет #{ticket_id} (HTTP {r2.status_code})")
        self._invalidate("tickets_list")
        return {"replied": True, "ticket_id": ticket_id, "attachments_uploaded": len(att_ids)}

    async def _api_ticket_create(self, body: dict) -> dict:
        mode = str(body.get("mode") or "custom")
        acc = self._acc()
        sess_fn = self.ctx.get("_support_session")
        esc_basic = self.ctx.get("html_escape_basic", lambda x: str(x).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"))

        if mode == "unconfirmed":
            oids = [str(x).strip().lstrip("#").upper() for x in (body.get("order_ids") or []) if str(x).strip()]
            if not oids:
                raise ValueError("Укажите хотя бы один номер заказа")
            buyer = str(body.get("buyer") or "покупатель")
            send_t = self.ctx.get("send_support_ticket")
            tid = await asyncio.to_thread(send_t, [(oid, buyer) for oid in oids], [])
            self._invalidate("tickets_list")
            return {"created": True, "ticket_id": tid}

        # Custom ticket (topic 201/202/203, order_ids, message, optional attachments)
        topic = str(body.get("topic_id") or "202")
        order_ids = str(body.get("order_id") or "").strip().lstrip("#").upper()
        message = str(body.get("message") or "").strip()
        attachments = body.get("attachments") or []
        if not message:
            raise ValueError("Введите текст обращения")

        s, isolate = await asyncio.to_thread(sess_fn)
        old_ids_fn = self.ctx.get("_ticket_list_ids")
        old_ids = await asyncio.to_thread(old_ids_fn, s, isolate) if callable(old_ids_fn) else set()

        isolate("support.funpay.com")
        r = await asyncio.to_thread(s.get, "https://support.funpay.com/tickets/new/1", timeout=15)
        th = r.content.decode("utf-8", "replace")
        m_tok = re.search(r'name="ticket\[_token\]"[^>]*value="([^"]+)"', th)
        if not m_tok:
            raise RuntimeError("Не найден CSRF-токен формы создания заявки")
        att_ids = await self._upload_support_attachments(s, isolate, th, attachments)

        form_user = getattr(acc, "username", "") or ""
        if not form_user:
            m_u = re.search(r'name="ticket\[fields\]\[1\]"[^>]*value="([^"]*)"', th)
            if m_u:
                form_user = m_u.group(1).strip()

        role = str(body.get("role") or "2")  # 2 = продавец, 1 = покупатель
        data = {
            "ticket[fields][1]": form_user,
            "ticket[fields][2]": order_ids,
            "ticket[fields][3]": role,
            "ticket[comment][body_html]": esc_basic(message).replace("\n", "<br>"),
            "ticket[comment][attachments]": json.dumps(att_ids) if att_ids else "",
            "ticket[_token]": m_tok.group(1),
        }
        if role == "1":
            data["ticket[fields][4]"] = topic if topic in ("101", "102") else "102"
        else:
            data["ticket[fields][5]"] = topic if topic in ("201", "202", "203") else "202"

        s.headers["referer"] = "https://support.funpay.com/tickets/new/1"
        s.headers["origin"] = "https://support.funpay.com"
        isolate("support.funpay.com")
        r2 = await asyncio.to_thread(
            s.post,
            "https://support.funpay.com/tickets/create/1",
            data=data,
            timeout=15,
        )
        r2_txt = r2.content.decode("utf-8", "replace")
        if r2.status_code not in (200, 201, 302, 303):
            raise RuntimeError(f"Заявка не создана (HTTP {r2.status_code})")
        try:
            j_err = json.loads(r2_txt).get("error") or json.loads(r2_txt).get("errors")
        except ValueError:
            j_err = None
        if j_err:
            raise RuntimeError(f"Поддержка отклонила заявку: {j_err}")
        soup_err = BeautifulSoup(r2_txt, "html.parser")
        html_errs = [
            " ".join(el.get_text(" ", strip=True).split())
            for sel in (".alert-danger", ".invalid-feedback", ".form-error-message", ".alert-warning")
            for el in soup_err.select(sel)
            if el.get_text(strip=True)
        ]
        if html_errs:
            raise RuntimeError(f"Поддержка отклонила заявку: {'; '.join(html_errs)[:300]}")
        m_tid_url = re.search(r"/tickets/(\d+)(?:[/?#]|$)", str(getattr(r2, "url", "") or ""))
        tid = int(m_tid_url.group(1)) if m_tid_url else None
        if not tid:
            try:
                j_ok = json.loads(r2_txt)
                if isinstance(j_ok, dict):
                    act = j_ok.get("action") if isinstance(j_ok.get("action"), dict) else {}
                    for cand_u in (j_ok.get("redirect"), j_ok.get("url"), act.get("redirect"), act.get("url")):
                        m_ju = re.search(r"/tickets/(\d+)", str(cand_u or ""))
                        if m_ju:
                            tid = int(m_ju.group(1))
                            break
                    if not tid:
                        m_jm = re.search(r"#(\d{5,})", str(act.get("message") or j_ok.get("message") or ""))
                        if m_jm:
                            tid = int(m_jm.group(1))
            except ValueError:
                pass
        if not tid:
            new_ids = await asyncio.to_thread(old_ids_fn, s, isolate) if callable(old_ids_fn) else set()
            created = new_ids - old_ids
            tid = max(created) if created else None
        self._invalidate("tickets_list")
        return {"created": True, "ticket_id": tid}

    async def _api_review_ai_ticket_draft(self, order_id: str, body: dict) -> dict:
        fn = self.ctx.get("generate_review_ticket_draft")
        if not callable(fn):
            raise RuntimeError("ИИ-анализатор отзывов не подключён")
        hint = str((body or {}).get("hint") or "").strip()
        return await asyncio.to_thread(fn, order_id.strip().lstrip("#").upper(), hint)

    async def _api_review_ai_ticket_submit(self, order_id: str, body: dict) -> dict:
        fn = self.ctx.get("submit_review_ticket")
        if not callable(fn):
            raise RuntimeError("ИИ-отправка тикета на отзыв не подключена")
        ticket_body = str((body or {}).get("ticket_body") or "").strip()
        hint = str((body or {}).get("hint") or "").strip()
        res = await asyncio.to_thread(
            fn,
            order_id.strip().lstrip("#").upper(),
            ticket_body,
            hint,
            True,
        )
        self._invalidate("tickets_list", "profile")
        return res

    # ---- Profile, Finance & Bot Controls ----

    def _balance_unhealthy(self, bal: dict[str, Any] | None) -> bool:
        return (
            not isinstance(bal, dict)
            or bool(bal.get("stale"))
            or not bal.get("ok")
            or (not self._bal_has_value(bal) and not bal.get("confirmed_zero"))
        )

    def _resolve_html_balance_fallback(self, bal: dict[str, Any] | None, html_text: str) -> dict[str, Any]:
        if self._balance_unhealthy(bal):
            fallback_bal = self._balance_from_html_safe(html_text)
            if fallback_bal is not None and (self._bal_has_value(fallback_bal) or not self._bal_has_value(bal)):
                bal = fallback_bal
                if not self._balance_unhealthy(bal):
                    self._cache["balance"] = (time.time(), bal)
        return bal if isinstance(bal, dict) else {"rub": 0.0, "usd": 0.0, "eur": 0.0, "ok": False, "stale": True}

    async def _build_profile_payload(self, force: bool) -> dict:
        acc = self._acc()
        st_fn = self.ctx.get("collect_stats")
        top_fn = self.ctx.get("collect_top")
        # Статистика и топ серверов шарят _raw_sells_cache: даём реальный бюджет,
        # чтобы холодный старт не кэшировал нули при таймауте
        stats_budget = 26.0 if force else 20.0

        async def _safe_stats():
            try:
                if not callable(st_fn):
                    return {}
                return await asyncio.wait_for(asyncio.to_thread(st_fn), timeout=stats_budget)
            except asyncio.TimeoutError:
                log.debug("profile collect_stats deferred (budget %.1fs)", stats_budget)
                return {}
            except Exception as e:
                log.debug("profile collect_stats failed: %s", e)
                return {}

        async def _safe_top():
            try:
                if not callable(top_fn):
                    return []
                return await asyncio.wait_for(asyncio.to_thread(top_fn, 30), timeout=12.0)
            except asyncio.TimeoutError:
                log.debug("profile collect_top deferred")
                return []
            except Exception as e:
                log.debug("profile collect_top failed: %s", e)
                return []

        async def _safe_bad_reviews() -> list[dict]:
            items: list[dict] = []
            seen: set[str] = set()
            rev_store = {}
            rev_fn = self.ctx.get("get_review_disputes_store")
            if callable(rev_fn):
                try:
                    rev_store = rev_fn() or {}
                except Exception:
                    rev_store = {}

            def _fetch_filtered(star_flt: str) -> tuple[bool, list[dict]]:
                try:
                    rf = acc.method(
                        "post",
                        "https://funpay.com/users/reviews",
                        {"x-requested-with": "XMLHttpRequest"},
                        {"user_id": str(acc.id), "continue": "", "filter": star_flt},
                    )
                    if rf.status_code == 200 and rf.content is not None:
                        return True, parse_profile_reviews_html(rf.content.decode("utf-8", "replace")).get("reviews") or []
                except Exception:
                    pass
                return False, []

            all_live_ok = False
            try:
                res1, res2, res3 = await asyncio.gather(
                    asyncio.to_thread(_fetch_filtered, "1"),
                    asyncio.to_thread(_fetch_filtered, "2"),
                    asyncio.to_thread(_fetch_filtered, "3"),
                )
                all_live_ok = bool(res1[0] and res2[0] and res3[0])
                for ok_f, batch in (res1, res2, res3):
                    if not ok_f:
                        continue
                    for rv in batch:
                        oid_u = str(rv.get("order_id") or "").upper()
                        if oid_u and oid_u in seen:
                            continue
                        if oid_u:
                            seen.add(oid_u)
                        rec = rev_store.get(oid_u) if oid_u else None
                        t_hist = list((rec or {}).get("ticket_history") or []) if isinstance(rec, dict) else []
                        if isinstance(rec, dict) and rec.get("ticket_id") and rec["ticket_id"] not in t_hist:
                            t_hist.append(rec["ticket_id"])
                        items.append({**rv, "ticket_history": [int(x) for x in t_hist if x]})
            except Exception as e:
                log.debug("profile bad_reviews load failed: %s", e)

            # Если живой запрос к FunPay прошёл успешно — скрытые/удалённые отзывы НЕ воскрешаем из кэша
            if not all_live_ok:
                for oid_k, rec in sorted(
                    (rev_store or {}).items(),
                    key=lambda kv: float((kv[1] or {}).get("updated_at") or 0),
                    reverse=True,
                ):
                    if not isinstance(rec, dict) or oid_k in seen:
                        continue
                    st_v = int(rec.get("stars") or 1)
                    if st_v <= 3 and rec.get("status") != "resolved":
                        seen.add(oid_k)
                        t_hist = list(rec.get("ticket_history") or [])
                        if rec.get("ticket_id") and rec["ticket_id"] not in t_hist:
                            t_hist.append(rec["ticket_id"])
                        items.append({
                            "order_id": oid_k,
                            "author": str(rec.get("buyer") or "Покупатель"),
                            "date": "",
                            "detail": "",
                            "stars": st_v,
                            "text": str(rec.get("review_text") or ""),
                            "reply": "",
                            "ticket_history": [int(x) for x in t_hist if x],
                        })
            return items

        bal, stats, r_prof, bad_reviews = await asyncio.gather(
            self._load_balance_cached(10.0, 300.0, force=force),
            _safe_stats(),
            asyncio.to_thread(acc.method, "get", f"users/{acc.id}/", {}, {}, False, True),
            _safe_bad_reviews(),
        )
        # Топ серверов сразу берёт свежий _raw_sells_cache за 0.001 с, только если _safe_stats не упал по таймауту
        top = await _safe_top() if stats else []
        prof_html = r_prof.content.decode("utf-8", "replace")
        bal = self._resolve_html_balance_fallback(bal, prof_html)
        rev_info = parse_profile_reviews_html(prof_html)
        bad_by_oid = {str(x.get("order_id") or "").upper(): x for x in bad_reviews if x.get("order_id")}
        enriched_reviews = []
        for rv in rev_info["reviews"]:
            oid_u = str(rv.get("order_id") or "").upper()
            extra = bad_by_oid.get(oid_u)
            if extra and extra.get("ticket_history"):
                enriched_reviews.append({**rv, "ticket_history": extra["ticket_history"]})
            else:
                enriched_reviews.append(rv)
        return {
            "username": getattr(acc, "username", ""),
            "user_id": getattr(acc, "id", 0),
            "avatar": self._extract_avatar_url(prof_html),
            "balance": bal,
            "rating": rev_info["rating"],
            "reviews_count": rev_info["reviews_count"],
            "reviews": enriched_reviews,
            "bad_reviews": bad_reviews,
            "stats": stats,
            "top_servers": (top or [])[:15],
            "updated_at": int(time.time()),
        }

    async def _api_profile(self, force: bool) -> dict:
        if not force and "profile" in self._cache:
            c_val = self._cache["profile"][1]
            if isinstance(c_val, dict) and not (c_val.get("stats") or {}):
                self._cache.pop("profile", None)
        if force:
            inv_stats = self.ctx.get("_invalidate_stats_cache")
            if callable(inv_stats):
                inv_stats(keep_raw=True)

        res = await self._cached_swr(
            "profile",
            55.0,
            900.0,
            lambda: self._build_profile_payload(force=force),
            force=force,
        )
        # Никогда не держим в кэше профиль с пустой статистикой или временным/нулевым сбойным балансом
        if isinstance(res, dict) and (not (res.get("stats") or {}) or self._balance_unhealthy(res.get("balance"))):
            self._cache.pop("profile", None)
        return res

    async def _api_stats_history(self, force: bool) -> dict:
        fn = self.ctx.get("collect_full_stats")
        if not callable(fn):
            return {"complete": True, "total_orders": 0, "summary": {}, "days": {}, "months": [], "servers": {"all": [], "30d": [], "7d": []}, "recent_orders_by_day": {}}
        if force:
            inv_stats = self.ctx.get("_invalidate_stats_cache")
            if callable(inv_stats):
                inv_stats(keep_raw=True)
        return await self._cached_swr(
            "stats_history",
            55.0,
            900.0,
            lambda: asyncio.to_thread(fn, force),
            force=force,
        )

    async def _api_stats_day(self, day_str: str) -> dict:
        fn = self.ctx.get("get_stats_day")
        if not callable(fn):
            raise RuntimeError("Функция детальной статистики по дню не подключена")
        return await asyncio.to_thread(fn, day_str)

    async def _build_finance_payload(self, force: bool) -> dict:
        acc = self._acc()
        r, bal = await asyncio.gather(
            asyncio.to_thread(acc.method, "get", "account/balance", {}, {}, False, True),
            self._load_balance_cached(10.0, 300.0, force=force),
        )
        fin_html = r.content.decode("utf-8", "replace")
        bal = self._resolve_html_balance_fallback(bal, fin_html)
        return {
            "balance": bal,
            "transactions": parse_finance_html(fin_html),
            "updated_at": int(time.time()),
        }

    async def _api_finance(self, force: bool) -> dict:
        res = await self._cached_swr(
            "finance",
            45.0,
            900.0,
            lambda: self._build_finance_payload(force=force),
            force=force,
        )
        if isinstance(res, dict) and self._balance_unhealthy(res.get("balance")):
            self._cache.pop("finance", None)
        return res

    async def _api_bot_status(self) -> dict:
        now = time.time()
        acc = self._acc()
        get_llm = self.ctx.get("get_llm_enabled", lambda: False)
        get_purge = self.ctx.get("get_purge_enabled", lambda: True)
        chat_names = self.ctx.get("chat_names", {})
        esc_win = float(self.ctx.get("AI_ESCALATION_PAUSE", 1800))

        # RSS памяти процесса (Linux /proc/self/status)
        ram_mb = None
        try:
            with open("/proc/self/status", "r", encoding="utf-8") as f:
                for line in f:
                    if line.startswith("VmRSS:"):
                        ram_mb = round(int(line.split()[1]) / 1024.0, 1)
                        break
        except Exception:
            pass

        active_states = []
        all_cids = (
            set(self.ctx.get("_ai_escalated", {}).keys())
            | set(self.ctx.get("_ai_manual_pause_until", {}).keys())
            | set(self.ctx.get("_ai_muted_until", {}).keys())
        )
        for cid in sorted(all_cids):
            esc = (now - self.ctx.get("_ai_escalated", {}).get(cid, 0)) < esc_win
            p_sec = max(0, int(self.ctx.get("_ai_manual_pause_until", {}).get(cid, 0) - now))
            m_sec = max(0, int(self.ctx.get("_ai_muted_until", {}).get(cid, 0) - now))
            if esc or p_sec > 0 or m_sec > 0:
                active_states.append({
                    "chat_id": cid,
                    "name": chat_names.get(cid, f"Chat #{cid}"),
                    "escalated": esc,
                    "paused_sec": p_sec,
                    "muted_sec": m_sec,
                })

        bans = self.ctx.get("bans", {})
        ban_list = [
            {
                "chat_id": int(k) if str(k).isdigit() else k,
                "name": str(v.get("name") if isinstance(v, dict) else v),
            }
            for k, v in bans.items()
        ]
        return {
            "uptime_sec": int(now - self.ctx.get("_bot_start_ts", self._started_at)),
            "ram_mb": ram_mb,
            "funpay_user": getattr(acc, "username", "") if acc else "",
            "ai_enabled": bool(get_llm()),
            "purge_enabled": bool(get_purge()),
            "ai_chats": active_states,
            "bans": ban_list,
        }

    def _api_live_pulse(self) -> dict:
        """Сверхлёгкий real-time пульс из RAM: ревизии тем + размер лога + счётчики."""
        now_m = time.monotonic()
        log_file = self.ctx.get("LOG_FILE")
        if log_file and (now_m - getattr(self, "_last_log_stat_m", 0.0)) >= 4.0 and os.path.isfile(log_file):
            self._last_log_stat_m = now_m
            try:
                st = os.stat(log_file)
                sig = (int(st.st_size), round(float(st.st_mtime), 2))
                if self._last_log_sig is not None and sig != self._last_log_sig:
                    self._live_rev["bot"] += 1
                    self._live_all += 1
                self._last_log_sig = sig
            except Exception:
                pass

        unread_total = None
        c_hit = self._cache.get("chats_list")
        if c_hit and isinstance(c_hit[1], list):
            try:
                unread_total = sum(1 for c in c_hit[1] if getattr(c, "unread", False))
            except Exception:
                pass

        blru_ready = None
        mgr = self.ctx.get("blru_manager")
        if mgr is not None:
            try:
                if hasattr(mgr, "get_counts_fast"):
                    cnt = mgr.get_counts_fast()
                else:
                    cnt = (mgr.get_state_for_miniapp() or {}).get("counts") or {}
                blru_ready = int(cnt.get("eligible_ready") if "eligible_ready" in cnt else cnt.get("ready") or 0)
            except Exception:
                pass

        return {
            "boot_id": self._boot_id,
            "rev": dict(self._live_rev),
            "all": self._live_all,
            "bot_running": True,
            "unread_total": unread_total,
            "blru_ready": blru_ready,
            "ts": round(time.time(), 2),
        }

    async def _api_bot_ai_toggle(self, enabled) -> dict:
        fn = self.ctx.get("set_llm_enabled")
        val = fn(enabled) if callable(fn) else bool(enabled)
        self._bump_live("bot")
        return {"ai_enabled": bool(val)}

    async def _api_bot_ai_test(self, text: str, has_order: bool) -> dict:
        text = (text or "").strip()
        if not text:
            raise ValueError("Введите тестовую фразу покупателя")
        route_fn = self.ctx.get("_ai_route_by_rules")
        routed = route_fn(text, False, [], has_order=has_order) if callable(route_fn) else None
        if routed is not None:
            return {"source": "rule", "reason": routed[2], "escalated": routed[1], "reply": routed[0]}
        llm_fn = self.ctx.get("_llm_request")
        parse_fn = self.ctx.get("_parse_ai_reply")
        sys_p = str(self.ctx.get("AI_SYSTEM_PROMPT", ""))
        raw = await asyncio.to_thread(llm_fn, [{"role": "system", "content": sys_p}, {"role": "user", "content": text}])
        cleaned, esc = parse_fn(raw or "", False, text, has_order=has_order) if callable(parse_fn) else (raw or "", False)
        return {"source": "llm", "reason": "LLM", "escalated": esc, "reply": cleaned or "(отфильтровано)"}

    async def _api_bot_purge_toggle(self, enabled) -> dict:
        fn = self.ctx.get("set_purge_enabled")
        val = fn(enabled) if callable(fn) else bool(enabled)
        self._bump_live("bot")
        return {"purge_enabled": bool(val)}

    async def _api_bot_purge_empty(self) -> dict:
        fn = self.ctx.get("purge_empty_lots")
        res = await asyncio.to_thread(fn)
        self._invalidate("all_lots_full")
        self._invalidate("all_lots_br")
        return {"result": res}

    async def _api_bot_logs(self, lines: int) -> dict:
        log_file = self.ctx.get("LOG_FILE")
        if not log_file or not os.path.isfile(log_file):
            return {"lines": []}
        limit = max(1, min(int(lines or 100), 400))
        def _read():
            size = os.path.getsize(log_file)
            offset = max(0, size - 65536)
            with open(log_file, "rb") as f:
                if offset:
                    f.seek(offset)
                raw = f.read()
            text = raw.decode("utf-8", errors="replace")
            rows = text.splitlines()
            if offset > 0 and len(rows) > 1:
                rows = rows[1:]
            return rows[-limit:]
        return {"lines": await asyncio.to_thread(_read)}

    # ---- BlRu 24/7 Auto-Listing API ----

    def _blru_mgr(self):
        mgr = self.ctx.get("blru_manager")
        if mgr is None:
            raise RuntimeError("Модуль blru_autolist не инициализирован")
        return mgr

    async def _api_blru_sync_ping(self) -> dict:
        mgr = self._blru_mgr()
        acc = self._acc()
        settings = await asyncio.to_thread(mgr.get_settings)
        counts = await asyncio.to_thread(mgr.get_counts_fast) if hasattr(mgr, "get_counts_fast") else (await asyncio.to_thread(mgr.get_state_for_miniapp))["counts"]
        return {
            "funpay_user": getattr(acc, "username", None) if acc else None,
            "enabled": bool(settings.get("enabled")),
            "base_price": settings.get("base_price"),
            "counts": counts,
        }

    async def _api_blru_sync(self, body: dict) -> dict:
        mgr = self._blru_mgr()
        accounts = body.get("accounts")
        if not isinstance(accounts, list):
            raise ValueError("Поле accounts должно быть списком")
        known_statuses = body.get("known_statuses") if isinstance(body.get("known_statuses"), dict) else None
        res = await asyncio.to_thread(mgr.upsert_accounts_from_pc, accounts, known_statuses)
        sched = self.ctx.get("_schedule_blru_reconcile")
        if callable(sched) and mgr.is_enabled():
            sched(1.0)
        self._bump_live("blru")
        return res

    async def _api_blru_state(self) -> dict:
        mgr = self._blru_mgr()
        return await asyncio.to_thread(mgr.get_state_for_miniapp)

    async def _api_blru_account_detail(self, fp_key: str) -> dict:
        mgr = self._blru_mgr()
        if not fp_key:
            raise ValueError("Укажите fp_key")
        return await asyncio.to_thread(mgr.get_account_detail, fp_key)

    async def _api_blru_account_update(self, body: dict) -> dict:
        mgr = self._blru_mgr()
        fp_key = str(body.get("fp_key") or "").strip()
        if not fp_key:
            raise ValueError("Укажите fp_key")
        res = await asyncio.to_thread(mgr.update_account_fields, fp_key, body)
        self._bump_live("blru")
        return res

    async def _api_blru_settings(self, body: dict) -> dict:
        mgr = self._blru_mgr()
        settings = await asyncio.to_thread(mgr.update_settings, body)
        sched = self.ctx.get("_schedule_blru_reconcile")
        if callable(sched) and settings.get("enabled"):
            sched(0.5)
        self._bump_live("blru")
        counts = await asyncio.to_thread(mgr.get_counts_fast) if hasattr(mgr, "get_counts_fast") else (await asyncio.to_thread(mgr.get_state_for_miniapp))["counts"]
        return {"settings": settings, "counts": counts}

    async def _api_blru_account_price(self, body: dict) -> dict:
        mgr = self._blru_mgr()
        fp_key = str(body.get("fp_key") or "").strip()
        if not fp_key:
            raise ValueError("Укажите fp_key")
        res = await asyncio.to_thread(mgr.set_account_price, fp_key, body.get("price"))
        live_updated = False
        live_error = ""
        if body.get("apply_live") and str(res.get("offer_id") or "").isdigit():
            apply_fn = self.ctx.get("apply_prices")
            if callable(apply_fn):
                ok_ids, errs, mis = await asyncio.to_thread(apply_fn, [int(res["offer_id"])], float(res["effective_price"]))
                live_updated = bool(ok_ids)
                if not live_updated:
                    live_error = str(errs or mis or "Не удалось обновить цену на FunPay")
                else:
                    self._invalidate("all_lots_br")
                    self._invalidate("all_lots_full")
        res["live_updated"] = live_updated
        if live_error:
            res["live_error"] = live_error
        return res

    async def _api_blru_account_status(self, body: dict) -> dict:
        mgr = self._blru_mgr()
        fp_key = str(body.get("fp_key") or "").strip()
        status = str(body.get("status") or "").strip()
        if not fp_key or not status:
            raise ValueError("Укажите fp_key и status")
        res = await asyncio.to_thread(mgr.set_account_status, fp_key, status)
        sched = self.ctx.get("_schedule_blru_reconcile")
        if callable(sched) and status == "ready" and mgr.is_enabled():
            sched(1.0)
        return res

    async def _api_blru_publish(self, body: dict) -> dict:
        self._blru_mgr()
        pub_fn = self.ctx.get("_blru_publish_now")
        if not callable(pub_fn):
            raise RuntimeError("Функция публикации BlRu недоступна")
        fp_key = str(body.get("fp_key") or "").strip() or None
        custom_price = body.get("price")
        if custom_price is not None and str(custom_price).strip() != "":
            custom_price = int(round(float(str(custom_price).replace(",", "."))))
        else:
            custom_price = None
        count = max(1, min(50, int(body.get("count") or 1)))
        if body.get("async") or count > 2:
            job_id = f"blru_pub_{int(time.time() * 1000)}"
            job = {"id": job_id, "status": "running", "done": 0, "total": count, "ok": [], "errors": [], "published_count": 0}
            self._jobs[job_id] = job

            def _call_pub():
                try:
                    return pub_fn(fp_key, custom_price, count, lambda d, t: job.update({"done": d, "total": t}))
                except TypeError:
                    return pub_fn(fp_key, custom_price, count)

            async def _runner():
                try:
                    results = await asyncio.to_thread(_call_pub)
                    ok_items = [r for r in results if r.get("ok")]
                    fail_items = [r for r in results if not r.get("ok")]
                    job["ok"] = [r.get("offer_id") or r.get("nickname") for r in ok_items]
                    job["errors"] = [r.get("message") or r.get("code") for r in fail_items]
                    job["published_count"] = len(ok_items)
                    job["done"] = count
                    job["status"] = "done"
                    self._invalidate("all_lots_br")
                    self._invalidate("all_lots_full")
                except Exception as e:
                    job["status"] = "error"
                    job["errors"].append(str(e))

            asyncio.create_task(_runner())
            return {"job_id": job_id, "async": True, "total": count}

        results = await asyncio.to_thread(pub_fn, fp_key, custom_price, count)
        self._invalidate("all_lots_br")
        self._invalidate("all_lots_full")
        ok_items = [r for r in results if r.get("ok")]
        fail_items = [r for r in results if not r.get("ok")]
        return {
            "results": results,
            "published_count": len(ok_items),
            "errors": [r.get("message") or r.get("code") for r in fail_items],
            "state": await asyncio.to_thread(self._blru_mgr().get_state_for_miniapp),
        }

    async def _api_blru_reconcile(self, body: dict) -> dict:
        self._blru_mgr()
        rec_fn = self.ctx.get("_blru_reconcile_now")
        if not callable(rec_fn):
            raise RuntimeError("Функция сверки BlRu недоступна")
        force_fill = bool(body.get("fill", False))
        max_pub = max(1, min(50, int(body.get("max_publish") or 1)))
        if body.get("async"):
            job_id = f"blru_rec_{int(time.time() * 1000)}"
            job = {"id": job_id, "status": "running", "done": 0, "total": max_pub, "ok": [], "errors": [], "published_count": 0, "active_lots": 0, "funpay_total_lots": 0, "target_slots": 0, "blocked_reason": ""}
            self._jobs[job_id] = job

            async def _runner():
                try:
                    res = await asyncio.to_thread(rec_fn, force_fill, max_pub)
                    pub = res.get("published") or []
                    job["ok"] = [r.get("offer_id") or r.get("nickname") for r in pub]
                    job["published_count"] = len(pub)
                    job["active_lots"] = int(res.get("active_lots") or 0)
                    job["funpay_total_lots"] = int(res.get("funpay_total_lots") or res.get("total_trade_rows") or job["active_lots"])
                    job["target_slots"] = int(res.get("target_slots") or 0)
                    job["blocked_reason"] = str(res.get("blocked_reason") or "")
                    if res.get("last_error"):
                        job["errors"].append(str(res["last_error"]))
                    job["done"] = max_pub
                    job["status"] = "done"
                    self._invalidate("all_lots_br")
                    self._invalidate("all_lots_full")
                except Exception as e:
                    job["status"] = "error"
                    job["errors"].append(str(e))

            asyncio.create_task(_runner())
            return {"job_id": job_id, "async": True, "total": max_pub}

        res = await asyncio.to_thread(rec_fn, force_fill, max_pub)
        self._invalidate("all_lots_br")
        self._invalidate("all_lots_full")
        res["state"] = await asyncio.to_thread(self._blru_mgr().get_state_for_miniapp)
        return res

    async def _api_blru_apply_prices_live(self, body: dict) -> dict:
        mgr = self._blru_mgr()
        apply_fn = self.ctx.get("apply_prices")
        if not callable(apply_fn):
            raise RuntimeError("Функция обновления цен FunPay недоступна")
        lvl_raw = body.get("level")
        level_filter = int(lvl_raw) if lvl_raw not in (None, "", 0, "0") else None
        groups = mgr.get_on_sale_price_groups(level_filter)
        if not groups:
            return {"updated": 0, "errors": 0, "message": "Нет выставленных лотов с offer_id в базе BlRu"}
        ok_total = 0
        err_total = 0
        for price_val, offer_ids in groups.items():
            ok_ids, errs, mis = await asyncio.to_thread(apply_fn, offer_ids, float(price_val))
            ok_total += len(ok_ids or [])
            err_total += len(errs or []) + len(mis or [])
        self._invalidate("all_lots_br")
        self._invalidate("all_lots_full")
        return {"updated": ok_total, "errors": err_total}
