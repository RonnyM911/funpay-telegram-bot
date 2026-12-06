# -*- coding: utf-8 -*-
"""Тесты напоминаний о подтверждении: одно сообщение на чат, спорным чатам не шлём."""
import asyncio
import os
import sys
import time
from types import SimpleNamespace
from unittest import mock

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import unittest

import bot as b
from FunPayAPI import enums

MY_ID = 1000
NOW = time.time()


def _ts_html(minutes_ago: float) -> str:
    # формат атрибута title у .chat-msg-date на FunPay: «04.12.2026, 21:30»
    t = NOW - minutes_ago * 60
    return time.strftime("%d.%m.%Y, %H:%M", time.localtime(t))


def _msg(author_id, text="", minutes_ago=60.0, image=None):
    return SimpleNamespace(
        type=enums.MessageTypes.NON_SYSTEM,
        author_id=author_id,
        text=text,
        image_link=image,
        html="",
        raw_html=f'<div class="chat-msg-date" title="{_ts_html(minutes_ago)}">{_ts_html(minutes_ago)}</div>',
    )


def _order(oid, buyer, paid_hours_ago):
    o = SimpleNamespace(id=oid, buyer_username=buyer, html="", date=None)
    return o


class ReminderTests(unittest.TestCase):
    def setUp(self):
        b.reminders_last.clear()
        b._ai_nonai_bot_sent.clear()
        self.sent = []
        self.acc = mock.MagicMock()
        self.acc.id = MY_ID
        b.acc = self.acc
        self._patchers = [
            mock.patch.object(b, "send_funpay_message", side_effect=lambda cid, text, *a, **k: self.sent.append((cid, text))),
            mock.patch.object(b, "_save_reminders", lambda: None),
            mock.patch.object(b, "_order_paid_ts", lambda o: NOW - float(str(o.id).split("-")[1]) * 3600),
        ]
        for p in self._patchers:
            p.start()

    def tearDown(self):
        for p in self._patchers:
            p.stop()

    def _chat(self, name, cid, msgs):
        chat = SimpleNamespace(id=cid, name=name)
        self.acc.get_chat_by_name.side_effect = None
        self.acc.get_chat_by_name.return_value = chat

        def _hist(chat_id, chat_name=None):
            return msgs

        self.acc.get_chat_history_full.side_effect = _hist

    def test_block_reason(self):
        f = b._reminder_block_reason
        # чистый диалог: только наша выдача и автоответы
        self.assertEqual(f([_msg(MY_ID, "🔥 Данные от твоего аккаунта", 300), _msg(5, "ок", 200)], MY_ID), "")
        # открытая проблема
        self.assertTrue(f([_msg(5, "неверный пароль", 30)], MY_ID))
        self.assertTrue(f([_msg(5, "сделайте возврат", 30)], MY_ID))
        self.assertTrue(f([_msg(5, "Возрат не там акк взял", 30)], MY_ID))  # реальная жалоба с опечаткой
        self.assertTrue(f([_msg(5, "Возрат сделай", 30)], MY_ID))
        # вопрос до покупки — не претензия
        self.assertEqual(f([_msg(MY_ID, "да, без бана", 300), _msg(5, "без бана?", 310)], MY_ID), "")
        # проблема была, но покупатель поблагодарил после — можно напоминать
        self.assertEqual(f([_msg(5, "неверный пароль", 300), _msg(MY_ID, "Ник: X Пароль: Y", 280), _msg(5, "спасибо, зашёл", 120)], MY_ID), "")
        # скриншот без ответа — не напоминаем
        self.assertTrue(f([_msg(5, None, 20, image="/img/1.png")], MY_ID))
        # старая претензия (больше 5 суток) не блокирует
        self.assertEqual(f([_msg(5, "неверный пароль", 6 * 24 * 60), _msg(5, "привет", 30)], MY_ID), "")

    def test_one_message_per_chat_for_many_orders(self):
        self.acc.get_sells.return_value = ([], [_order("111-5", "Buyer_A", 5), _order("222-6", "buyer_a", 6)])
        self._chat("Buyer_A", 501, [_msg(MY_ID, "данные", 300), _msg(5, "ок", 200)])
        sent, total = b.remind_unconfirmed()
        self.assertEqual(total, 2)
        self.assertEqual(len(self.sent), 1, self.sent)  # раньше было бы 2 подряд
        self.assertEqual(self.sent[0][0], 501)
        self.assertIn("2", self.sent[0][1])
        self.assertEqual(b.reminders_last["111-5:rem_count"], 1)
        self.assertEqual(b.reminders_last["222-6:rem_count"], 1)

        # повторный цикл сразу после — интервал ещё не вышел
        self.assertEqual(b.remind_unconfirmed()[0], 0)
        self.assertEqual(len(self.sent), 1)

    def test_single_order_uses_plain_text(self):
        self.acc.get_sells.return_value = ([], [_order("333-7", "Buyer_B", 7)])
        self._chat("Buyer_B", 502, [])
        self.assertEqual(b.remind_unconfirmed()[0], 1)
        self.assertEqual(self.sent, [(502, b.REMINDER_TEXT)])

    def test_dispute_chat_is_skipped_and_not_counted(self):
        self.acc.get_sells.return_value = ([], [_order("444-8", "Buyer_C", 8)])
        self._chat("Buyer_C", 503, [_msg(MY_ID, "данные", 400), _msg(5, "аккаунт в бане, верните деньги", 60)])
        self.assertEqual(b.remind_unconfirmed()[0], 0)
        self.assertEqual(self.sent, [])
        self.assertNotIn("444:rem_count", b.reminders_last)

    def test_two_buyers_get_one_message_each(self):
        self.acc.get_sells.return_value = ([], [_order("555-9", "Buyer_D", 9), _order("666-9", "Buyer_E", 9), _order("777-9", "Buyer_E", 9)])
        chats = {"buyer_d": (SimpleNamespace(id=504, name="Buyer_D"), [_msg(5, "ок", 100)]),
                 "buyer_e": (SimpleNamespace(id=505, name="Buyer_E"), [])}

        def _get(name, *_a, **_k):
            return chats[name.lower()][0]

        self.acc.get_chat_by_name.side_effect = _get
        self.acc.get_chat_history_full.side_effect = lambda cid, cname=None: chats[cname.lower()][1]
        self.assertEqual(b.remind_unconfirmed()[0], 2)
        self.assertEqual(sorted(c for c, _t in self.sent), [504, 505])


class NotifyDedupeTests(unittest.TestCase):
    """Одно сообщение покупателя — одно уведомление в Telegram, каким бы путём оно ни пришло."""

    def setUp(self):
        self.prev_acc = b.acc
        b.acc = SimpleNamespace(id=MY_ID)
        b._sweep_notified.clear()
        b._recent_sent_texts.clear()
        b.banned_users.clear()

    def tearDown(self):
        b.acc = self.prev_acc
        b._sweep_notified.clear()

    @staticmethod
    def _event(mid, text, chat_id=9001):
        m = SimpleNamespace(
            id=mid, chat_id=chat_id, text=text, author_id=5, author="Buyer_X", chat_name="Buyer_X",
            type=enums.MessageTypes.NON_SYSTEM, html="", raw_html="", image_link=None, badge=None, by_bot=False,
        )
        return SimpleNamespace(type=enums.EventTypes.NEW_MESSAGE, message=m)

    def _handle(self, ev):
        calls, scheduled = [], []
        pats = [
            mock.patch.object(b, "notify", mock.AsyncMock(side_effect=lambda t, btns=None: calls.append(t))),
            mock.patch.object(b, "_ai_schedule", lambda cid, *a, **k: scheduled.append((cid, a[0] if a else ""))),
            mock.patch.object(b, "_build_chat_buttons", lambda *a, **k: []),
        ]
        for p in pats:
            p.start()
        try:
            asyncio.run(b.handle_event(ev))
        finally:
            for p in pats:
                p.stop()
        return calls, scheduled

    def test_runner_skips_text_already_sent_by_sweep(self):
        b._sweep_notified[9001] = (b._norm("где мой товар?"), time.time())
        calls, scheduled = self._handle(self._event(70001, "где мой товар?"))
        self.assertEqual(calls, [])                            # дубль не отправлен
        self.assertEqual(scheduled, [(9001, "где мой товар?")])  # но AI отвечает
        self.assertNotIn(9001, b._sweep_notified)

    def test_runner_notifies_when_sweep_did_not(self):
        calls, _ = self._handle(self._event(70002, "где мой товар?"))
        self.assertEqual(len(calls), 1)
        self.assertIn("где мой товар?", calls[0])
        # запись обходчика устарела — не мешает
        b._sweep_notified[9001] = (b._norm("где мой товар?"), time.time() - 600)
        calls, _ = self._handle(self._event(70003, "где мой товар?"))
        self.assertEqual(len(calls), 1)
        # обходчик уведомил о другом тексте
        b._sweep_notified[9001] = (b._norm("другой текст"), time.time())
        calls, _ = self._handle(self._event(70004, "где мой товар?"))
        self.assertEqual(len(calls), 1)

    def test_notify_does_not_resend_if_actually_delivered(self):
        tg = mock.MagicMock()
        tg.send_message = mock.AsyncMock(side_effect=[ConnectionError("timeout"), "ok"])
        with mock.patch.object(b, "tg", tg), mock.patch.object(b, "_tg_already_sent", mock.AsyncMock(return_value=True)):
            asyncio.run(b.notify("💬 <b>Новое сообщение на FunPay</b>\nпривет"))
        self.assertEqual(tg.send_message.await_count, 1)  # повтор после сбоя не ушёл — сообщение уже в чате

        tg2 = mock.MagicMock()
        tg2.send_message = mock.AsyncMock(side_effect=[ConnectionError("timeout"), "ok"])
        with mock.patch.object(b, "tg", tg2), mock.patch.object(b, "_tg_already_sent", mock.AsyncMock(return_value=False)), \
                mock.patch.object(b.asyncio, "sleep", mock.AsyncMock(return_value=None)):
            b._recent_sent_texts.clear()
            asyncio.run(b.notify("💬 <b>Новое сообщение на FunPay</b>\nпривет2"))
        self.assertEqual(tg2.send_message.await_count, 2)  # не доставлено — повторяем

    def test_after_payment_hint_once_per_order_and_only_for_black_russia(self):
        b.reminders_last.clear()
        b._after_payment_inflight.clear()
        created = []

        async def _nothing():
            return None

        def fake_task(coro, *a, **k):
            created.append(coro)
            return None

        o = SimpleNamespace(id="ABC123", buyer_username="Buyer_X", subcategory=SimpleNamespace(id=1442), description="Аккаунт")
        with mock.patch.object(b.asyncio, "create_task", fake_task):
            b._schedule_after_payment_hint(o)   # оплата
            b._schedule_after_payment_hint(o)   # то же событие пришло повторно — дубля нет
            other = SimpleNamespace(id="ZZZ999", buyer_username="Buyer_Y", subcategory=None, description="Другой товар")
            b._schedule_after_payment_hint(other)  # не Black Russia — подсказка не нужна
            b._schedule_after_payment_hint(SimpleNamespace(id="QQQ111", buyer_username="Buyer_Z", subcategory=None,
                                                           subcategory_name="Black Russia (Аккаунты)", description="Аккаунт"))
        self.assertEqual(len(created), 2)
        for c in created:
            c.close()
        b._after_payment_inflight.clear()
        # уже отправленная подсказка переживает повторное событие
        b.reminders_last["ABC123:hint"] = time.time()
        with mock.patch.object(b.asyncio, "create_task", fake_task):
            b._schedule_after_payment_hint(o)
        self.assertEqual(len(created), 2)
        # это авто-сообщение бота, а не ручной ответ продавца
        self.assertEqual(b._classify_own_msg(b.AFTER_PAYMENT_TEXT), "auto")
        self.assertIn("добыче", b.AFTER_PAYMENT_TEXT)


class ChatNotesTests(unittest.TestCase):
    """Заметки/метки продавца: хэштеги, хранение и то, что видит ИИ."""

    def setUp(self):
        b.chat_notes.clear()
        b.chat_names.clear()
        b.orders_acc_cache.clear()
        self.p = mock.patch.object(b, "_save_notes", lambda: None)
        self.p.start()

    def tearDown(self):
        self.p.stop()
        b.chat_notes.clear()

    def test_hashtag_parsing(self):
        f = b.parse_note_tags
        self.assertEqual(f("ждём видео с покупки #видео"), ("ждём видео с покупки", "video"))
        self.assertEqual(f("выдал замену #готово"), ("выдал замену", "done"))
        self.assertEqual(f("просто текст"), ("просто текст", ""))
        self.assertEqual(f("#спор"), ("", "dispute"))
        self.assertEqual(f("обычный #хэштег"), ("обычный #хэштег", ""))  # не метка — остаётся в тексте
        self.assertEqual(f("покупатель просит вернуть деньги #возврат"), ("покупатель просит вернуть деньги", "refund"))

    def test_note_context_for_ai(self):
        b.chat_names[9001] = "Buyer_N"
        b.orders_acc_cache["ORD1"] = {"buyer": "buyer_n", "title": "x"}
        b.orders_acc_cache["ORD2"] = {"buyer": "other", "title": "y"}
        b.set_note("chat:9001", "Buyer_N", "замена выдана вчера", "done")
        b.set_note("order:ORD1", "", "проверить добычу", "check")
        lines = b._note_context_lines(9001)
        self.assertEqual(len(lines), 2)
        self.assertTrue(any("МЕТКА:" in x and "РЕШЕНО" in x and "замена выдана вчера" in x for x in lines), lines)
        self.assertTrue(any("#ORD1" in x and "ПРОВЕРИТЬ" in x for x in lines), lines)
        self.assertEqual(b._chat_order_ids(9001), ["ORD1"])
        self.assertIn("_NOTE_TAG_RULES", dir(b))
        self.assertIn("СПОР", b._NOTE_TAG_RULES["dispute"])

        # пустая заметка без метки удаляет запись
        b.set_note("chat:9001", "Buyer_N", "", "")
        self.assertIsNone(b.get_note("chat:9001"))
        self.assertEqual(len(b._note_context_lines(9001)), 1)
        self.assertEqual(b.note_line("chat:9001"), "")
        # одна метка без текста — тоже заметка
        b.set_note("chat:9001", "Buyer_N", "", "dispute")
        self.assertIn("Спор", b.note_line("chat:9001"))
        self.assertIn("dispute", b.OPEN_NOTE_TAGS)
        self.assertNotIn("done", b.OPEN_NOTE_TAGS)
        # неизвестная метка не сохраняется как метка
        self.assertEqual(b.set_note("chat:9002", "X", "текст", "novaya")["tag"], "")


if __name__ == "__main__":
    unittest.main()
