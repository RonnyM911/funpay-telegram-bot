# -*- coding: utf-8 -*-
import os
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bot
import webapp_server as ws


SAMPLE_LIST_HTML = """
<div class="list-group">
  <a class="list-group-item" href="/tickets/16592574">
    <span class="ticket-title">Заявка #16592574</span> -
    <span class="ticket-date">вчера, 23:30 (14 часов назад)</span>
    <span class="badge">Открыта</span>
    <span class="ticket-subj">Покупатель не подтверждает заказ</span>
  </a>
  <a class="list-group-item" href="/tickets/16589800">
    <span class="ticket-title">Заявка #16589800</span> -
    <span class="ticket-date">вчера, 20:55 (16 часов назад)</span>
    <span class="badge">В ожидании</span>
    <span class="ticket-subj">Спор по заказу</span>
  </a>
  <a class="list-group-item" href="/tickets/16549874">
    <span class="ticket-title">Заявка #16549874</span> -
    <span class="ticket-date">29 ноября, 17:07 (3 дня назад)</span>
    <span class="badge">Решена</span>
    <span class="ticket-subj">Покупатель забыл подтвердить заказ</span>
  </a>
  <a class="list-group-item" href="/tickets/16553858">
    <span class="ticket-title">Заявка #16553858</span> -
    <span class="ticket-date">29 ноября, 20:23 (3 дня назад)</span>
    <span class="badge">Закрыта</span>
    <span class="ticket-subj">У меня есть проблема с покупателем в заказе</span>
  </a>
</div>
"""


def _detail_html(tid: int, status: str, comments: list[tuple[str, str]]) -> str:
    blocks = []
    for author, text in comments:
        blocks.append(
            f'<div class="ticket-comment">'
            f'<div class="comment-author">{author} 29 ноября, 20:32 (3 дня назад)</div>'
            f'<div class="comment-body">{text}</div>'
            f'</div>'
        )
    return f"<html><body><h1>Заявка #{tid}</h1><div>Статус {status}</div>{''.join(blocks)}</body></html>"


class _FakeResp:
    def __init__(self, html: str):
        self.content = html.encode("utf-8")


class _FakeSession:
    def __init__(self, pages: dict[str, str]):
        self.pages = pages
        self.requested: list[str] = []

    def get(self, url: str, timeout: int = 15):
        self.requested.append(url)
        return _FakeResp(self.pages[url])


class TestSupportTicketsParserAndAlerts(unittest.TestCase):
    def test_parse_tickets_list_list_group_isolation(self):
        parsed = ws.parse_tickets_list_html(SAMPLE_LIST_HTML)
        by_id = {x["id"]: x for x in parsed}
        self.assertEqual(len(by_id), 4)
        self.assertEqual(by_id[16592574]["status"], "Открыта")
        self.assertEqual(by_id[16589800]["status"], "В ожидании")
        self.assertEqual(by_id[16549874]["status"], "Решена")
        self.assertEqual(by_id[16553858]["status"], "Закрыта")
        self.assertIn("29 ноября, 17:07", by_id[16549874]["updated"])
        self.assertIn("29 ноября, 20:23", by_id[16553858]["updated"])
        self.assertNotEqual(by_id[16549874]["updated"], by_id[16592574]["updated"])

    def test_parse_tickets_table_row_fallback(self):
        html = """
        <table class="ticket-table">
          <tr class="ticket-row"><td><a href="/tickets/101">Заявка #101</a></td><td>Решён</td><td>1 дек, 10:00 (2 дня назад)</td><td>Старый тикет</td></tr>
          <tr class="ticket-row"><td><a href="/tickets/102">Заявка #102</a></td><td>Открыта</td><td>сегодня, 12:00 (5 минут назад)</td><td>Новый тикет</td></tr>
        </table>
        """
        parsed = ws.parse_tickets_list_html(html)
        by_id = {x["id"]: x for x in parsed}
        self.assertEqual(by_id[101]["status"], "Решён")
        self.assertEqual(by_id[102]["status"], "Открыта")

    def test_inbox_alerts_no_false_positives_and_real_reply(self):
        pages = {
            "https://support.funpay.com/tickets": SAMPLE_LIST_HTML,
            "https://support.funpay.com/tickets/16592574": _detail_html(
                16592574, "Открыта", [("Salomen3000", "Мой вопрос без ответа")]
            ),
            "https://support.funpay.com/tickets/16589800": _detail_html(
                16589800, "В ожидании", [("Salomen3000", "Спор"), ("SupportAgent", "Ожидаем данные")]
            ),
        }
        sess = _FakeSession(pages)

        orig_reminders = dict(bot.reminders_last)
        orig_acc = bot.acc
        try:
            bot.acc = SimpleNamespace(username="Salomen3000")
            # Старое отравленное v1 состояние (как было на сервере): миграция должна пройти тихо
            bot.reminders_last.clear()
            bot.reminders_last["__support_inbox__"] = {
                "16549874": {"status": "Открыта", "updated": "вчера, 23:30 (14 часов назад)", "comments": 2},
                "16592574": {"status": "Открыта", "updated": "вчера, 23:30 (14 часов назад)", "comments": 0},
            }

            with patch.object(bot, "_support_session", return_value=(sess, lambda _: None)), \
                 patch.object(bot, "_save_reminders", lambda: None):
                # 1. Миграция в v2 -> 0 алертов
                alerts1 = bot._check_support_inbox_alerts()
                self.assertEqual(alerts1, [])
                self.assertEqual(bot.reminders_last["__support_inbox__"]["__v"], 2)
                self.assertEqual(bot.reminders_last["__support_inbox__"]["16592574"]["comments"], 1)

                # 2. Тикнул относительный счётчик "(15 часов назад)" и сменился статус без ответа -> 0 алертов
                pages["https://support.funpay.com/tickets"] = (
                    SAMPLE_LIST_HTML
                    .replace("(14 часов назад)", "(15 часов назад)")
                    .replace("(16 часов назад)", "(17 часов назад)")
                    .replace("вчера, 23:30", "1 дек, 23:30")
                    .replace(">Открыта<", ">В ожидании<")
                )
                alerts2 = bot._check_support_inbox_alerts()
                self.assertEqual(alerts2, [])

                # 3. Сам продавец дописал коммент или открыл новый тикет без ответа поддержки -> 0 алертов
                pages["https://support.funpay.com/tickets/16592574"] = _detail_html(
                    16592574, "В ожидании",
                    [("Salomen3000", "Мой вопрос без ответа"), ("Salomen3000", "Уточнение от продавца")]
                )
                pages["https://support.funpay.com/tickets"] = pages["https://support.funpay.com/tickets"].replace(
                    '<a class="list-group-item" href="/tickets/16592574">',
                    '<a class="list-group-item" href="/tickets/16600001">'
                    '<span class="ticket-title">Заявка #16600001</span> - '
                    '<span class="ticket-date">сегодня, 14:00 (только что)</span> '
                    '<span class="badge">Открыта</span> '
                    '<span class="ticket-subj">Новая жалоба продавца</span></a>\n'
                    '<a class="list-group-item" href="/tickets/16592574">'
                ).replace("1 дек, 23:30", "1 дек, 23:35")
                pages["https://support.funpay.com/tickets/16600001"] = _detail_html(
                    16600001, "Открыта", [("Salomen3000", "Сам создал тикет")]
                )
                alerts3 = bot._check_support_inbox_alerts()
                self.assertEqual(alerts3, [])

                # 4. Поддержка реально ответила в #16592574 -> 1 алерт!
                pages["https://support.funpay.com/tickets"] = pages["https://support.funpay.com/tickets"].replace(
                    "1 дек, 23:35", "сегодня, 14:10"
                )
                pages["https://support.funpay.com/tickets/16592574"] = _detail_html(
                    16592574, "В ожидании",
                    [
                        ("Salomen3000", "Мой вопрос без ответа"),
                        ("Salomen3000", "Уточнение от продавца"),
                        ("Yelizaveta", "Здравствуйте! Заказ закрыт."),
                    ],
                )
                alerts4 = bot._check_support_inbox_alerts()
                self.assertEqual(len(alerts4), 1)
                self.assertEqual(alerts4[0][0], 16592574)
                self.assertIn("Заказ закрыт", alerts4[0][1])

                # 5. Повторный цикл без изменений -> 0 повторных алертов
                alerts5 = bot._check_support_inbox_alerts()
                self.assertEqual(alerts5, [])

                # 6. Новый тикет, открытый не продавцом (от поддержки/арбитража) -> 1 алерт
                pages["https://support.funpay.com/tickets"] = (
                    '<div class="list-group">'
                    '<a class="list-group-item" href="/tickets/16600002">'
                    '<span>Заявка #16600002</span> - <span>сегодня, 14:15</span> '
                    '<span>Открыта</span> <span>Арбитраж по заказу</span></a>'
                    + pages["https://support.funpay.com/tickets"].split('<div class="list-group">', 1)[1]
                )
                pages["https://support.funpay.com/tickets/16600002"] = _detail_html(
                    16600002, "Открыта", [("Арбитр FunPay", "Ожидаем ваш комментарий")]
                )
                alerts6 = bot._check_support_inbox_alerts()
                self.assertEqual(len(alerts6), 1)
                self.assertEqual(alerts6[0][0], 16600002)
                self.assertIn("Новая заявка в поддержке #16600002", alerts6[0][1])
        finally:
            bot.reminders_last.clear()
            bot.reminders_last.update(orig_reminders)
            bot.acc = orig_acc

    def test_cautious_promo_and_bindings_reply(self):
        for q in (
            "ютуб промо вводил?",
            "промокоды не использовались?",
            "привязки есть на аккаунте?",
        ):
            res = bot._ai_route_by_rules(q, has_order=False)
            self.assertIsNotNone(res)
            reply, esc_flag, _ = res
            self.assertFalse(esc_flag)
            self.assertNotIn("промокоды (включая YouTube) не вводились и привязок на аккаунте нет", reply)
            self.assertIn("зависит от конкретного", reply.lower())

        res_cond = bot._ai_route_by_rules("если промо уже вводили то замена будет?", has_order=False)
        self.assertIsNotNone(res_cond)
        self.assertNotIn("привязок на аккаунтах нет", res_cond[0].lower())
        self.assertIn("зависит от конкретного", res_cond[0].lower())

        res_post = bot._ai_route_by_rules("тут промо уже юзаный!", has_order=True)
        self.assertIsNotNone(res_post)
        self.assertTrue(res_post[1])

        self.assertIn("НИКОГДА не отвечай категорично", bot.AI_SYSTEM_PROMPT)


class TestAiContextAndManualHandoff(unittest.TestCase):
    @staticmethod
    def _msg(author_id, text, mtype=None, author_name=None, html="", image_link=None):
        return SimpleNamespace(
            author_id=author_id,
            text=text,
            type=mtype or bot.enums.MessageTypes.NON_SYSTEM,
            author_name=author_name,
            html=html,
            image_link=image_link,
        )

    def test_classify_own_msg(self):
        self.assertEqual(bot._classify_own_msg(f"{bot.AI_TAG_RU} Подскажите, какой лот?"), "ai")
        self.assertEqual(
            bot._classify_own_msg("🙏 Незабудь подтвердить и оставить отзыв пожалуйста 🥺❤️\nhttps://funpay.com"),
            "auto",
        )
        self.assertEqual(
            bot._classify_own_msg("🔥 Данные от твоего аккаунта:\nНик: Test\nПароль: 123"),
            "auto",
        )
        self.assertEqual(bot._classify_own_msg("Старую регистрацию включите"), "seller")
        self.assertEqual(bot._classify_own_msg("Ник: NewOne Пароль: 999 — пробуй этот"), "seller")

    def test_manual_seller_handoff_and_order_reset(self):
        acc_id = 100
        now_ts = 1_700_000_000.0
        # 1. Только автовыдача + напоминалка -> НЕ считается ручным перехватом продавца
        msgs_auto_only = [
            self._msg(0, "Покупатель оплатил заказ #ORD111", bot.enums.MessageTypes.ORDER_PURCHASED),
            self._msg(acc_id, "🔥 Данные от твоего аккаунта:\nНик: n\nПароль: p"),
            self._msg(acc_id, "🙏 Незабудь подтвердить и оставить отзыв"),
            self._msg(200, "неверный пароль", author_name="Buyer"),
        ]
        skip, manual, _ = bot._check_manual_seller_handoff(msgs_auto_only, acc_id, now_ts=now_ts)
        self.assertFalse(skip)
        self.assertFalse(manual)

        # 2. Продавец лично ответил (без html-времени, свежий диалог) -> AI замолкает
        msgs_manual = msgs_auto_only + [
            self._msg(acc_id, "Старую регистрацию включите"),
            self._msg(200, "Так старую ставил", author_name="Buyer"),
        ]
        skip2, manual2, _ = bot._check_manual_seller_handoff(msgs_manual, acc_id, now_ts=now_ts)
        self.assertTrue(skip2)
        self.assertTrue(manual2)

        # 3. Новый оплаченный заказ от того же покупателя сбрасывает прошлый ручной handoff
        msgs_new_order = msgs_manual + [
            self._msg(0, "Покупатель оплатил заказ #ORD222", bot.enums.MessageTypes.ORDER_PURCHASED),
            self._msg(acc_id, "🔥 Данные от твоего аккаунта:\nНик: n2\nПароль: p2"),
            self._msg(200, "ошибка входа", author_name="Buyer"),
        ]
        skip3, manual3, _ = bot._check_manual_seller_handoff(msgs_new_order, acc_id, now_ts=now_ts)
        self.assertFalse(skip3)
        self.assertFalse(manual3)

    def test_history_builder_preserves_order_and_seller_notes_without_promo_false_positive(self):
        acc_id = 100
        long_order = (
            "Покупатель Kochkentik2026 оплатил заказ #P9VXYN85. "
            "АККАУНТ НА 31 УРОВНЕ + ТРАМПЛИН + ЛОДКА + 31 УР | СЕРВЕР 39 | БЕЗ ПРИВЯЗОК | МОМЕНТАЛЬНАЯ ВЫДАЧА"
        )
        msgs = [
            self._msg(0, long_order, bot.enums.MessageTypes.ORDER_PURCHASED),
            self._msg(acc_id, "🔥 Данные от твоего аккаунта:\nНик: test\nПароль: 123"),
            self._msg(acc_id, "🙏 Незабудь подтвердить и оставить отзыв пожалуйста"),
            self._msg(acc_id, "Снимите видео с момента покупки, пожалуйста"),
            self._msg(200, "Доков нет", author_name="Kochkentik2026"),
            self._msg(200, "уважаемый можно вернуть аккаунт?", author_name="Kochkentik2026"),
        ]
        hist, orders, seller_notes = bot._build_ai_history_and_context(msgs, acc_id, "Kochkentik2026", max_items=20)
        self.assertEqual(len(orders), 1)
        self.assertIn("СЕРВЕР 39 | БЕЗ ПРИВЯЗОК", orders[0])
        self.assertIn("Снимите видео с момента покупки, пожалуйста", seller_notes)
        self.assertTrue(any("[ПРОДАВЕЦ ЛИЧНО]:" in h["content"] for h in hist))
        # Старый спам-напоминалка удалён из середины истории
        self.assertFalse(any("Незабудь подтвердить" in h["content"] for h in hist))
        # «БЕЗ ПРИВЯЗОК» в названии заказа не должно ставить was_promo=True
        no_rec, _, _, was_promo = bot._recent_ctx_flags(hist)
        self.assertTrue(no_rec)
        self.assertFalse(was_promo)

    def test_rules_respect_manual_handoff_and_no_repeat_new_auth(self):
        # 1. Если продавец в треде (has_manual_seller=True) — шаблоны #3-#11 уступают место LLM,
        # но правило #1 (контакты/мессенджеры) продолжает работать.
        self.assertIsNone(bot._ai_route_by_rules("Доков нет", has_order=True, has_manual_seller=True))
        offsite = bot._ai_route_by_rules("напиши мне в тг @user123", has_order=True, has_manual_seller=True)
        self.assertIsNotNone(offsite)
        self.assertIn("запрещено обмениваться контактами", offsite[0])

        # 2. Если уже советовали старую регистрацию / Новую авторизацию — правило #8 не зацикливается
        hist_tried = [
            {"role": "assistant", "content": "[ПРОДАВЕЦ ЛИЧНО]: Старую регистрацию включите"},
            {"role": "user", "content": "Buyer: Так старую ставил"},
        ]
        self.assertIsNone(bot._ai_route_by_rules("такого аккаунта нету", recent_msgs=hist_tried, has_order=True))

        # И при «Доков нет» после старой авторизации правило #7 не просит её выключать заново
        res_no_doc = bot._ai_route_by_rules("Доков нет", recent_msgs=hist_tried, has_order=True)
        self.assertIsNotNone(res_no_doc)
        self.assertNotIn("Новую авторизацию", res_no_doc[0])
        self.assertNotIn("Новая авторизация", res_no_doc[0])

        # 3. Приветствие при активном заказе не спрашивает «какой лот интересует»
        greet_order = bot._ai_route_by_rules("привет", has_order=True)
        self.assertIsNotNone(greet_order)
        self.assertIn("по вашему заказу", greet_order[0])


if __name__ == "__main__":
    unittest.main()
