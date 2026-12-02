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


if __name__ == "__main__":
    unittest.main()
