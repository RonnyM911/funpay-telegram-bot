# -*- coding: utf-8 -*-
"""Тесты 24/7 автовыставления BlRu, подтверждённого удаления лотов и Mini App API."""

import asyncio
import hashlib
import hmac
import json
import sys
import tempfile
import time
import unittest
import urllib.parse
from pathlib import Path
from unittest.mock import MagicMock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import blru_autolist as ba
import webapp_server as ws


def _make_resp(text="", json_data=None, status=200):
    r = MagicMock()
    r.status_code = status
    if json_data is not None:
        r.json.return_value = json_data
        text = json.dumps(json_data, ensure_ascii=False)
    else:
        r.json.side_effect = ValueError("not json")
    r.text = text
    r.content = text.encode("utf-8")
    return r


def _make_init_data(bot_token: str, user_id: int) -> str:
    auth_date = str(int(time.time()))
    user_json = json.dumps({"id": user_id, "first_name": "Owner"}, separators=(",", ":"))
    fields = {"auth_date": auth_date, "user": user_json}
    check = "\n".join(f"{k}={v}" for k, v in sorted(fields.items()))
    secret = hmac.new(b"WebAppData", bot_token.encode("utf-8"), hashlib.sha256).digest()
    sig = hmac.new(secret, check.encode("utf-8"), hashlib.sha256).hexdigest()
    return urllib.parse.urlencode({**fields, "hash": sig})


SAMPLE_FORM_HTML = """
<form class="form-offer-editor">
  <input type="hidden" name="csrf_token" value="csrf123" />
  <input type="hidden" name="form_created_at" value="1700000000" />
  <input type="hidden" name="location" value="" />
  <select name="server_id">
    <option value="8854">№17 Platinum</option>
    <option value="8841">№04 Yellow</option>
  </select>
</form>
"""


def _trade_html(rows):
    items = []
    for oid, active, amt, desc in rows:
        cls = "tc-item" if active else "tc-item warning"
        items.append(
            f'<a class="{cls}" href="https://funpay.com/lots/offerEdit?node=1442&offer={oid}">'
            f'<div class="tc-server">№17 Platinum</div>'
            f'<div class="tc-desc-text">{desc}</div>'
            f'<div class="tc-amount">{amt} шт.</div>'
            f'<div class="tc-price">30 ₽</div>'
            f"</a>"
        )
    return "<html><body>" + "".join(items) + "</body></html>"


class BlruAutoListTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "blru_accounts_db.json"
        self.mgr = ba.BlruAutoListManager(self.db_path, env_sync_token="sync-secret-123")

    def tearDown(self):
        self.tmp.cleanup()

    def test_sync_preserves_sold_and_price_override(self):
        acc1 = {
            "nickname": "Ivan_Petrov",
            "password": "Pass1",
            "server": "PLATINUM",
            "level": 3,
            "balance": 120000,
            "property": "0",
            "loot": "Gold VIP",
            "created_at": "2026-12-01 10:00:00",
        }
        acc2 = {
            "nickname": "Oleg_Smirnov",
            "password": "Pass2",
            "server": "YELLOW",
            "level": 2,
            "balance": 50000,
            "property": "0",
            "loot": "Silver VIP",
            "created_at": "2026-12-01 10:05:00",
        }
        res = self.mgr.upsert_accounts_from_pc([acc1, acc2, {"nickname": "Empty_Guy", "password": "NONE", "server": "RED", "level": 0}])
        self.assertEqual(res["added"], 2)
        self.assertEqual(res["skipped_empty"], 1)

        k1 = ba.make_account_fp_key("Ivan_Petrov", "PLATINUM")
        self.mgr.set_account_price(k1, 55)
        self.mgr.handle_order_event("ORD1", offer_id=777, nickname="Ivan_Petrov", server="PLATINUM", buyer="Buyer1")

        # Повторный пуш с ПК не должен сбрасывать статус sold и кастомную цену 55₽
        res2 = self.mgr.upsert_accounts_from_pc([acc1, acc2])
        self.assertEqual(res2["added"], 0)
        st = self.mgr.get_state_for_miniapp()
        by_key = {x["fp_key"]: x for x in st["accounts"]}
        self.assertEqual(by_key[k1]["status"], "sold")
        self.assertEqual(by_key[k1]["effective_price"], 55)
        self.assertEqual(by_key[ba.make_account_fp_key("Oleg_Smirnov", "YELLOW")]["status"], "ready")

    def test_verified_deletion_gate_blocks_relist_until_removed(self):
        self.mgr.update_settings({"enabled": True, "base_price": 35, "target_active_slots": 2})
        self.mgr.upsert_accounts_from_pc([
            {"nickname": "First_Acc", "password": "P1", "server": "PLATINUM", "level": 3, "balance": 100000, "loot": "VIP", "created_at": "2026-12-01 10:00:00"},
            {"nickname": "Second_Acc", "password": "P2", "server": "YELLOW", "level": 3, "balance": 150000, "loot": "VIP", "created_at": "2026-12-01 10:01:00"},
        ])
        # Помечаем First_Acc как выставленный под offer_id=1001, затем купленным
        st_raw = self.mgr._data["accounts"][ba.make_account_fp_key("First_Acc", "PLATINUM")]
        st_raw["status"] = "on_sale"
        st_raw["offer_id"] = "1001"
        self.mgr.handle_order_event("ORD900", offer_id=1001, nickname="First_Acc", server="PLATINUM", buyer="BuyerX")

        # Сценарий 1: лот 1001 ЕЩЁ висит на FunPay с amount=0 и удаление не подтвердилось
        acc = MagicMock()
        trade_still_there = _trade_html([(1001, False, 0, "Old Sold Lot")])
        acc.method.return_value = _make_resp(trade_still_there)

        res_blocked = self.mgr.reconcile_and_fill(
            acc,
            delete_offer_fn=lambda nid, oid: False,  # Не удалось удалить
            max_publish=1,
        )
        self.assertEqual(res_blocked["blocked_reason"], "pending_delete")
        self.assertEqual(len(res_blocked["published"]), 0)

        # Сценарий 2: удаление прошло, при повторном чтении trade 1001 исчез -> выставляется Second_Acc
        delete_calls = []

        def _fake_delete(nid, oid):
            delete_calls.append((nid, oid))
            return True

        call_seq = {"trade": 0}

        def _fake_method(method, ep, hdrs, payload, *_args):
            if ep == "lots/1442/trade":
                call_seq["trade"] += 1
                # На 1-м чтении ещё висит (пока delete не вызван), после delete исчезает!
                if call_seq["trade"] == 1 and not delete_calls:
                    return _make_resp(trade_still_there)
                return _make_resp(_trade_html([]))
            if ep.startswith("lots/offerEdit"):
                return _make_resp(SAMPLE_FORM_HTML)
            if ep == "lots/offerSave":
                self.assertEqual(payload["price"], "35")
                self.assertEqual(payload["amount"], "1")
                return _make_resp(json_data={"done": True, "offer_id": 2002})
            raise AssertionError(f"Unexpected call {method} {ep}")

        acc.method.side_effect = _fake_method
        res_ok = self.mgr.reconcile_and_fill(acc, delete_offer_fn=_fake_delete, max_publish=1)
        self.assertEqual(delete_calls, [(1442, 1001)])
        self.assertEqual(len(res_ok["published"]), 1)
        self.assertEqual(res_ok["published"][0]["offer_id"], "2002")
        self.assertFalse(self.mgr.has_blocking_pending_deletions())

    def test_webapp_api_sync_and_miniapp_routes(self):
        bot_token = "123456:TESTTOKEN"
        uid = 999888
        init_data = _make_init_data(bot_token, uid)
        mgr = self.mgr
        acc = MagicMock()
        acc.username = "TesterShop"
        srv = ws.MiniAppServer({
            "WEBAPP_PROXY_SECRET": "proxy-sec",
            "BOT_TOKEN": bot_token,
            "TG_USER_ID": uid,
            "get_acc": lambda: acc,
            "blru_manager": mgr,
            "_blru_reconcile_now": lambda fill, mp: {"ok": True, "active_lots": 0, "published": [], "counts": mgr.get_state_for_miniapp()["counts"]},
            "_blru_publish_now": lambda fp_key, price, count: [{"ok": True, "fp_key": fp_key or "ivan@platinum", "offer_id": "5001"}],
        })

        async def _run():
            # 1) Без токена sync должен резать 403
            code, _ = await srv.dispatch("GET", "/api/blru/sync/ping", {}, {}, b"")
            self.assertEqual(code, 403)

            # 2) С валидным X-Blru-Token + даже через Netlify proxy secret проходит
            code, d = await srv.dispatch(
                "POST",
                "/api/blru/sync",
                {},
                {"x-proxy-secret": "proxy-sec", "x-blru-token": "sync-secret-123"},
                json.dumps({"accounts": [{"nickname": "Test_One", "password": "Pw1", "server": "PLATINUM", "level": 3, "balance": 100000}]}).encode(),
            )
            self.assertEqual(code, 200, d)
            self.assertEqual(d["data"]["added"], 1)

            # 3) Mini App (Telegram auth) меняет базовую цену и индивидуальную цену
            tg_hdr = {"x-proxy-secret": "proxy-sec", "x-telegram-init-data": init_data}
            c_st, d_st = await srv.dispatch("GET", "/api/blru/state", {}, tg_hdr, b"")
            self.assertEqual(c_st, 200)
            self.assertEqual(d_st["data"]["counts"]["ready"], 1)

            c_cfg, _ = await srv.dispatch("POST", "/api/blru/settings", {}, tg_hdr, json.dumps({"base_price": 42, "enabled": True}).encode())
            self.assertEqual(c_cfg, 200)
            c_pr, d_pr = await srv.dispatch("POST", "/api/blru/account/price", {}, tg_hdr, json.dumps({"fp_key": ba.make_account_fp_key("Test_One", "PLATINUM"), "price": 77}).encode())
            self.assertEqual(c_pr, 200)
            self.assertEqual(d_pr["data"]["effective_price"], 77)

            # 4) Просмотр полной карточки и предпросмотра лота + обновление параметров аккаунта
            fk = ba.make_account_fp_key("Test_One", "PLATINUM")
            c_det, d_det = await srv.dispatch("GET", "/api/blru/account", {"fp_key": fk}, tg_hdr, b"")
            self.assertEqual(c_det, 200, d_det)
            self.assertEqual(d_det["data"]["password"], "Pw1")
            self.assertIn("Test One", d_det["data"]["lot_preview"]["secrets"])
            self.assertTrue(d_det["data"]["lot_preview"]["summary_ru"])

            c_upd, d_upd = await srv.dispatch("POST", "/api/blru/account/update", {}, tg_hdr, json.dumps({"fp_key": fk, "password": "PwNew2", "level": 4, "price_override": 88}).encode())
            self.assertEqual(c_upd, 200, d_upd)
            self.assertEqual(d_upd["data"]["password"], "PwNew2")
            self.assertEqual(d_upd["data"]["level"], 4)
            self.assertEqual(d_upd["data"]["effective_price"], 88)

        asyncio.run(_run())

    def test_refund_not_queued_for_relist_and_en_texts_clean(self):
        self.mgr.upsert_accounts_from_pc([
            {"nickname": "Ivan_Karpov", "password": "Pw5", "server": "SPB", "level": 4, "balance": 250000, "property": "0", "loot": "Платинум VIP"}
        ])
        self.mgr.handle_order_event("ORD_REF", nickname="Ivan_Karpov", server="SPB", buyer="B2", status_name="REFUNDED")
        st = self.mgr.get_state_for_miniapp()
        rec = st["accounts"][0]
        self.assertEqual(rec["status"], "refunded")
        self.assertFalse(self.mgr.has_blocking_pending_deletions())

        texts = ba.build_lot_texts({"nickname": "Ivan_Karpov", "password": "Pw5", "server": "СПБ", "level": 4, "balance": 250000, "loot": "Платинум VIP"})
        self.assertFalse(ba._has_cyrillic(texts["summary_en"]))
        self.assertFalse(ba._has_cyrillic(texts["desc_en"]))
        self.assertFalse(ba._has_cyrillic(texts["payment_msg_en"]))
        self.assertIsNotNone(ba.match_server_id("N.Novgorod"))
        self.assertIsNotNone(ba.match_server_id("СПБ"))

    def test_search_form_ignored_and_empty_slot_blocks_relist(self):
        # Страница только с формой поиска (без form-offer-editor / action=offerSave) не считается формой создания
        search_only = '<form action="/search"><input name="q" /><input name="csrf_token" value="x" /></form><div class="alert-warning">Лимит лотов</div>'
        parsed = ba.parse_offer_edit_create_form(search_only)
        self.assertFalse(parsed["available"])
        self.assertTrue(parsed["limit_hit"])

        # Неопознанная продажа BR блокирует автовыставление до подтверждения, что пустых (amount=0) лотов нет
        self.mgr.update_settings({"enabled": True, "base_price": 30, "target_active_slots": 2})
        self.mgr.upsert_accounts_from_pc([
            {"nickname": "Next_Queue", "password": "Pw8", "server": "PLATINUM", "level": 3, "balance": 100000, "loot": "VIP"}
        ])
        self.mgr.handle_order_event("ORD_UNK", is_black_russia=True)
        acc = MagicMock()
        # На trade остаётся пустой лот (amount=0) и удаление возвращает False
        acc.method.return_value = _make_resp(_trade_html([(9999, False, 0, "Leftover 0 qty")]))
        res = self.mgr.reconcile_and_fill(acc, delete_offer_fn=lambda nid, oid: False, max_publish=1)
        self.assertIn(res["blocked_reason"], ("pending_delete", "empty_lots_remaining"))
        self.assertEqual(len(res["published"]), 0)

    def test_trade_desc_suffix_matches_offer_id(self):
        # Реальный FunPay в /lots/1442/trade дописывает к краткому описанию характеристики:
        # " , 3 уровень, валюты на балансе 133 к, стоимость имущества 422 к"
        self.mgr.upsert_accounts_from_pc([
            {"nickname": "Real_Match", "password": "Pw9", "server": "PLATINUM", "level": 3, "balance": 133000, "property": "422000", "loot": "VIP"}
        ])
        texts = ba.build_lot_texts({"nickname": "Real_Match", "password": "Pw9", "server": "PLATINUM", "level": 3, "balance": 133000, "property": "422000", "loot": "VIP"})
        funpay_rendered_desc = f"{texts['summary_ru']} , 3 уровень, валюты на балансе 133 к, стоимость имущества 422 к"
        acc = MagicMock()
        saved = {"done": False}

        def _fake_method(method, ep, hdrs, payload, *_args):
            if "offerEdit" in ep:
                return _make_resp(SAMPLE_FORM_HTML)
            if ep == "lots/offerSave":
                saved["done"] = True
                return _make_resp(json_data={"done": True})
            if ep == "lots/1442/trade":
                if saved["done"]:
                    return _make_resp(_trade_html([(889911, True, 1, funpay_rendered_desc)]))
                return _make_resp(_trade_html([]))
            raise AssertionError(f"Unexpected endpoint: {ep}")

        acc.method.side_effect = _fake_method
        res = self.mgr.publish_account_to_funpay(acc)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["offer_id"], "889911")

    def test_level_filter_and_per_level_prices(self):
        self.mgr.upsert_accounts_from_pc([
            {"nickname": "Lvl3_Acc", "password": "P3", "server": "PLATINUM", "level": 3, "balance": 100000, "loot": "VIP", "created_at": "2026-12-01 10:00:00"},
            {"nickname": "Lvl4_Acc", "password": "P4", "server": "YELLOW", "level": 4, "balance": 200000, "loot": "VIP", "created_at": "2026-12-01 10:01:00"},
            {"nickname": "Lvl5_Acc", "password": "P5", "server": "PLATINUM", "level": 5, "balance": 300000, "loot": "VIP", "created_at": "2026-12-01 10:02:00"},
        ])
        self.mgr.update_settings({
            "base_price": 30,
            "allowed_levels": [4, 5],
            "level_prices": {"3": 21, "4": 45, "5": 80},
            "queue_order": "level_desc",
        })
        st = self.mgr.get_state_for_miniapp()
        by_n = {a["nickname"]: a for a in st["accounts"]}
        self.assertEqual(by_n["Lvl3_Acc"]["effective_price"], 21)
        self.assertFalse(by_n["Lvl3_Acc"]["eligible"])
        self.assertEqual(by_n["Lvl4_Acc"]["effective_price"], 45)
        self.assertTrue(by_n["Lvl4_Acc"]["eligible"])
        self.assertEqual(by_n["Lvl5_Acc"]["effective_price"], 80)
        self.assertEqual(st["counts"]["eligible_ready"], 2)

        # Индивидуальная цена главнее уровневой
        self.mgr.set_account_price(by_n["Lvl5_Acc"]["fp_key"], 99)
        st2 = self.mgr.get_state_for_miniapp()
        by_n2 = {a["nickname"]: a for a in st2["accounts"]}
        self.assertEqual(by_n2["Lvl5_Acc"]["effective_price"], 99)
        self.assertEqual(by_n2["Lvl5_Acc"]["price_source"], "custom")

        # С учётом allowed_levels=[4, 5] и queue_order="level_desc" первым выставится Lvl5_Acc (за 99₽)
        acc = MagicMock()
        def _fake_method(method, ep, hdrs, payload, *_args):
            if "offerEdit" in ep:
                return _make_resp(SAMPLE_FORM_HTML)
            if ep == "lots/offerSave":
                return _make_resp(json_data={"done": True, "offer_id": 555001})
            if ep == "lots/1442/trade":
                return _make_resp(_trade_html([]))
            raise AssertionError(ep)
        acc.method.side_effect = _fake_method
        pub = self.mgr.publish_account_to_funpay(acc)
        self.assertTrue(pub["ok"], pub)
        self.assertEqual(pub["nickname"], "Lvl5_Acc")
        self.assertEqual(pub["price"], 99)

        groups = self.mgr.get_on_sale_price_groups()
        self.assertEqual(groups, {99: [555001]})

    def _publish_env(self, accounts, save_fn, **settings):
        """Общее окружение публикации: включённый 24/7, пустая trade-страница, save_fn решает ответ offerSave."""
        self.mgr.update_settings({"enabled": True, "base_price": 30, "target_active_slots": 5, "min_interval_sec": 2, **settings})
        self.mgr.upsert_accounts_from_pc(accounts)
        self.saves = []

        def _fake_method(method, ep, hdrs, payload, *_args):
            if ep == "lots/1442/trade":
                return _make_resp(_trade_html([]))
            if ep.startswith("lots/offerEdit"):
                return _make_resp(SAMPLE_FORM_HTML)
            if ep == "lots/offerSave":
                self.saves.append(payload)
                return save_fn(payload)
            raise AssertionError(f"Unexpected call {method} {ep}")

        acc = MagicMock()
        acc.method.side_effect = _fake_method
        return acc

    def test_lot_number_never_sends_bare_zero(self):
        # FunPay на PHP отклоняет и "0", и "0.0" с «Заполните это поле.» — минимум "1"
        self.assertEqual(ba.lot_number(0), "1")
        self.assertEqual(ba.lot_number(None), "1")
        self.assertEqual(ba.lot_number(-3), "1")
        self.assertEqual(ba.lot_number("abc"), "1")
        self.assertEqual(ba.lot_number(105), "105")
        self.assertEqual(ba.lot_number(105.0), "105")
        self.assertEqual(ba.lot_number(0.5), "1")        # меньше тысячи — минимум 1
        self.assertEqual(ba.lot_number(1.25), "1")       # дробные тысячи — целое, как и раньше
        self.assertEqual(ba.lot_number("43"), "43")

    def test_format_funpay_save_error_variants(self):
        f = ba.format_funpay_save_error
        self.assertEqual(
            f({"error": [["fields[property]", "Заполните это поле."]]}),
            "FunPay: Стоимость имущества (к) — Заполните это поле.",
        )
        self.assertEqual(
            f({"error": True, "errors": [{"fields[level]": "Заполните это поле."}]}),
            "FunPay: Уровень — Заполните это поле.",
        )
        self.assertEqual(
            f({"error": {"fields[currency]": ["Заполните это поле."]}}),
            "FunPay: Валюты на балансе (к) — Заполните это поле.",
        )
        self.assertEqual(
            f({"error": True, "msg": "Неверный CSRF токен"}),
            "FunPay: Неверный CSRF токен",
        )
        # Прочие формы, в которых FunPay присылает ошибки формы
        self.assertEqual(f({"error": "Заполните это поле."}), "FunPay: Заполните это поле.")
        self.assertEqual(f({"error": ["Заполните это поле."]}), "FunPay: Заполните это поле.")
        self.assertEqual(
            f({"errors": {"field": "property", "msg": "Заполните это поле."}}),
            "FunPay: Стоимость имущества (к) — Заполните это поле.",
        )
        self.assertEqual(
            f({"errors": [{"0": "fields[level]", "1": "Укажите уровень"}]}),
            "FunPay: Уровень — Укажите уровень",
        )
        self.assertEqual(
            f({"error": True, "errors": {"fields[summary]": {"ru": "Слишком длинное"}}}),
            "FunPay: Краткое описание (RU) — Слишком длинное",
        )
        self.assertEqual(
            f({"errors": '[["fields[property]", "Заполните это поле."]]'}),
            "FunPay: Стоимость имущества (к) — Заполните это поле.",
        )
        self.assertEqual(
            f({"error": [["fields[summary][ru]", "Слишком длинное"], ["price", "Некорректная цена"]]}),
            "FunPay: Краткое описание (RU) — Слишком длинное; Цена — Некорректная цена",
        )
        self.assertEqual(f({"error": True}), 'FunPay: {"error": true}')

        fields = ba.funpay_save_error_fields
        self.assertEqual(fields({"error": [["fields[property]", "Заполните это поле."]]}), {"fields[property]"})
        self.assertEqual(fields({"errors": {"field": "level", "msg": "x"}}), {"fields[level]"})
        self.assertEqual(fields({"errors": {"server": "Выберите сервер"}}), {"server_id"})
        self.assertEqual(fields({"error": [["fields[summary][ru]", "x"]]}), {"fields[summary][ru]"})
        self.assertEqual(fields({"error": True, "msg": "x"}), set())
        self.assertEqual(fields({"error": "Заполните это поле."}), set())

    def test_publish_zero_property_and_unknown_level_pass_funpay_validation(self):
        acc = self._publish_env(
            [
                {"nickname": "Zero_Prop", "password": "P1", "server": "PLATINUM", "level": 2, "balance": 43000, "property": "NONE", "loot": "x2 на 7 дней", "created_at": "2026-12-01 10:00:00"},
                {"nickname": "No_Lvl", "password": "P2", "server": "YELLOW", "level": 0, "balance": 1000, "property": "1052115 (БАЗ 2115)", "loot": "VIP PLATINUM 3 ДН", "created_at": "2026-12-01 10:01:00"},
            ],
            lambda payload: _make_resp(json_data={"done": True, "offer_id": 3001}),
        )
        res = self.mgr.reconcile_and_fill(acc, max_publish=1)
        self.assertEqual(len(res["published"]), 1, res)
        p = self.saves[0]
        self.assertEqual(p["fields[property]"], "1")    # имущество отсутствует — минимум 1 для FunPay
        self.assertEqual(p["fields[level]"], "2")
        self.assertEqual(p["fields[currency]"], "43")

        self.mgr._last_publish_ts = 0.0  # пауза между лотами в тесте не нужна
        res2 = self.mgr.reconcile_and_fill(acc, max_publish=1)
        self.assertEqual(len(res2["published"]), 1, res2)
        p2 = self.saves[1]
        self.assertEqual(p2["fields[level]"], "1")      # уровень не распознан — минимум 1 для FunPay
        self.assertEqual(p2["fields[property]"], "1052")

    def _cycle(self, acc):
        """Очередной цикл автовыставления без ожидания пауз между лотами."""
        self.mgr._limit_cooldown_until = 0.0
        self.mgr._last_publish_ts = 0.0
        return self.mgr.reconcile_and_fill(acc, max_publish=1)

    def _acc(self, nick, created, balance=90000):
        return {"nickname": nick, "password": "P", "server": "PLATINUM", "level": 3, "balance": balance, "property": "90000 (Гараж)", "loot": "x2", "created_at": created}

    def test_unrecognized_funpay_error_blames_account_only_if_other_publishes(self):
        # Имя поля в ответе не распознано — виноватого ищем сравнением с другим аккаунтом
        broken = self._acc("Broken_A", "2026-12-01 10:00:00", 90000)
        ok1 = self._acc("Steady_B", "2026-12-01 10:01:00", 80000)
        ok2 = self._acc("Steady_C", "2026-12-01 10:02:00", 70000)

        def _save(payload):
            if payload["fields[currency]"] == "90":
                return _make_resp(json_data={"error": "Не удалось сохранить лот"})
            return _make_resp(json_data={"done": True, "offer_id": 6001})

        acc = self._publish_env([broken, ok1, ok2], _save)
        res = self._cycle(acc)
        self.assertEqual([r["nickname"] for r in res["published"]], ["Steady_B"], res)
        self.assertEqual(res["blocked_reason"], "funpay_error")
        self.assertEqual(res["skipped_errors"], 0)
        by_n = {a["nickname"]: a for a in self.mgr.get_state_for_miniapp()["accounts"]}
        self.assertEqual(by_n["Broken_A"]["status"], "ready")  # один провал — ещё не приговор

        res = self._cycle(acc)
        self.assertEqual([r["nickname"] for r in res["published"]], ["Steady_C"], res)
        self.assertEqual(res["skipped_errors"], 1)
        by_n = {a["nickname"]: a for a in self.mgr.get_state_for_miniapp()["accounts"]}
        self.assertEqual(by_n["Broken_A"]["status"], "error")  # падает повторно, пока другие выставляются
        self.assertEqual(by_n["Broken_A"]["last_error"], "FunPay: Не удалось сохранить лот")

    def test_shared_funpay_error_does_not_touch_accounts(self):
        acc = self._publish_env(
            [self._acc("Twin_A", "2026-12-01 10:00:00"), self._acc("Twin_B", "2026-12-01 10:01:00")],
            lambda payload: _make_resp(json_data={"error": True, "msg": "Неверный CSRF токен"}),
        )
        for _ in range(4):
            res = self._cycle(acc)
            self.assertEqual(res["published"], [])
            self.assertEqual(res["blocked_reason"], "funpay_error")
            self.assertEqual(res["skipped_errors"], 0)
        by_n = {a["nickname"]: a for a in self.mgr.get_state_for_miniapp()["accounts"]}
        self.assertEqual((by_n["Twin_A"]["status"], by_n["Twin_B"]["status"]), ("ready", "ready"))
        self.assertEqual(len(self.saves), 2 * 4)  # за цикл пробуются не больше двух аккаунтов

    def test_lone_account_with_persistent_unknown_error_is_dropped_after_three_tries(self):
        acc = self._publish_env(
            [self._acc("Lone_A", "2026-12-01 10:00:00")],
            lambda payload: _make_resp(json_data={"error": "Не удалось сохранить лот"}),
        )
        for _ in range(2):
            res = self._cycle(acc)
            self.assertEqual(res["skipped_errors"], 0)
            self.assertEqual(self.mgr.get_state_for_miniapp()["accounts"][0]["status"], "ready")
        res = self._cycle(acc)
        self.assertEqual(res["skipped_errors"], 1)
        row = self.mgr.get_state_for_miniapp()["accounts"][0]
        self.assertEqual(row["status"], "error")
        self.assertEqual(row["last_error"], "FunPay: Не удалось сохранить лот")

        # Ручной возврат в очередь сбрасывает счётчик — у аккаунта снова три попытки
        self.mgr.set_account_status(row["fp_key"], "ready")
        res = self._cycle(acc)
        self.assertEqual(res["skipped_errors"], 0)
        self.assertEqual(self.mgr.get_state_for_miniapp()["accounts"][0]["status"], "ready")

    def test_account_data_error_marks_account_and_queue_proceeds(self):
        bad = {"nickname": "Bad_Acc", "password": "P1", "server": "PLATINUM", "level": 3, "balance": 90000, "property": "90000 (Гараж)", "loot": "x2", "created_at": "2026-12-01 10:00:00"}
        good = {"nickname": "Good_Acc", "password": "P2", "server": "YELLOW", "level": 3, "balance": 90000, "property": "90000 (Гараж)", "loot": "x2", "created_at": "2026-12-01 10:01:00"}

        def _save(payload):
            if len(self.saves) == 1:
                return _make_resp(json_data={"error": [["fields[property]", "Заполните это поле."]]})
            return _make_resp(json_data={"done": True, "offer_id": 4002})

        acc = self._publish_env([bad, good], _save)
        res = self.mgr.reconcile_and_fill(acc, max_publish=1)

        # Раньше первый аккаунт с ошибкой оставался первым в FIFO и блокировал всю очередь
        self.assertEqual(len(res["published"]), 1, res)
        self.assertEqual(res["skipped_errors"], 1)
        self.assertEqual(len(self.saves), 2)
        st = self.mgr.get_state_for_miniapp()
        by_n = {a["nickname"]: a for a in st["accounts"]}
        self.assertEqual(by_n["Bad_Acc"]["status"], "error")
        self.assertEqual(by_n["Bad_Acc"]["last_error"], "FunPay: Стоимость имущества (к) — Заполните это поле.")
        self.assertEqual(by_n["Good_Acc"]["status"], "on_sale")
        self.assertTrue(any("Bad_Acc" in ev["text"] and "убран из очереди" in ev["text"] for ev in st["events"]))

        # Синхронизация с ПК без изменения данных НЕ возвращает ошибочный аккаунт в очередь
        self.mgr.upsert_accounts_from_pc([bad, good])
        by_n = {a["nickname"]: a for a in self.mgr.get_state_for_miniapp()["accounts"]}
        self.assertEqual(by_n["Bad_Acc"]["status"], "error")

        # А если данные на ПК изменились — аккаунт получает второй шанс
        self.mgr.upsert_accounts_from_pc([dict(bad, password="NewPass"), good])
        by_n = {a["nickname"]: a for a in self.mgr.get_state_for_miniapp()["accounts"]}
        self.assertEqual(by_n["Bad_Acc"]["status"], "ready")
        self.assertEqual(by_n["Bad_Acc"]["last_error"], "")

    def test_non_account_funpay_error_keeps_account_ready(self):
        acc = self._publish_env(
            [{"nickname": "Tmpl_Acc", "password": "P1", "server": "PLATINUM", "level": 3, "balance": 90000, "property": "90000 (Гараж)", "loot": "x2", "created_at": "2026-12-01 10:00:00"}],
            lambda payload: _make_resp(json_data={"error": [["fields[summary][ru]", "Слишком длинное описание"]]}),
        )
        res = self.mgr.reconcile_and_fill(acc, max_publish=1)
        self.assertEqual(res["blocked_reason"], "funpay_error")
        self.assertEqual(res["skipped_errors"], 0)
        row = self.mgr.get_state_for_miniapp()["accounts"][0]
        self.assertEqual(row["status"], "ready")  # виноват шаблон лота, а не аккаунт
        self.assertTrue(self.mgr._limit_cooldown_until > time.time())

    def test_unknown_level_can_be_included_in_filter(self):
        self.mgr.update_settings({"allowed_levels": [2, 3]})
        self.mgr.upsert_accounts_from_pc([
            {"nickname": "No_Lvl", "password": "P1", "server": "PLATINUM", "level": 0, "balance": 1000, "property": "105000 (БАЗ 2115)", "loot": "VIP PLATINUM 3 ДН", "created_at": "2026-12-01 10:00:00"},
        ])
        st = self.mgr.get_state_for_miniapp()
        self.assertEqual(st["accounts"][0]["level"], 0)
        self.assertFalse(st["accounts"][0]["eligible"])
        self.assertEqual(st["counts"]["ready"], 1)
        self.assertEqual(st["counts"]["eligible_ready"], 0)

        self.mgr.update_settings({"allowed_levels": [0, 2, 3]})
        self.assertEqual(self.mgr.get_settings()["allowed_levels"], [0, 2, 3])
        self.assertTrue(self.mgr.get_state_for_miniapp()["accounts"][0]["eligible"])
        self.assertEqual(self.mgr.get_state_for_miniapp()["counts"]["eligible_ready"], 1)

    def test_interval_cooldown_reports_retry_in(self):
        acc = self._publish_env(
            [{"nickname": "Fast_A", "password": "P1", "server": "PLATINUM", "level": 3, "balance": 90000, "property": "90000 (Гараж)", "loot": "x2", "created_at": "2026-12-01 10:00:00"},
             {"nickname": "Fast_B", "password": "P2", "server": "YELLOW", "level": 3, "balance": 90000, "property": "90000 (Гараж)", "loot": "x2", "created_at": "2026-12-01 10:01:00"}],
            lambda payload: _make_resp(json_data={"done": True, "offer_id": 5001}),
            min_interval_sec=30,
        )
        self.assertEqual(len(self.mgr.reconcile_and_fill(acc, max_publish=1)["published"]), 1)
        res = self.mgr.reconcile_and_fill(acc, max_publish=1)
        self.assertEqual(res["blocked_reason"], "interval_cooldown")
        self.assertGreater(res["retry_in"], 0)
        self.assertLessEqual(res["retry_in"], 30)

    def test_lead_limit_notice_and_slots_full_diagnostics(self):
        # Реальный FunPay при переполнении раздела отдаёт ограничение в <p class="lead">
        lead_html = '<div class="page-content"><p class="lead">Много предложений в разделе «Аккаунты», удалите ненужные (1).</p></div>'
        parsed = ba.parse_offer_edit_create_form(lead_html)
        self.assertFalse(parsed["available"])
        self.assertTrue(parsed["limit_hit"])
        self.assertIn("Много предложений", parsed["error"])

        # Сервер №93 Minsk распознаётся без обращения к живому FunPay
        self.assertEqual(ba.match_server_id("MINSK"), "13244")
        self.assertEqual(ba.match_server_id("Минск"), "13244")

        # При 2/2 лотов на FunPay (даже если on_sale в БД = 0) reconcile фиксирует slots_full и funpay_total_lots
        self.mgr.update_settings({"enabled": True, "target_active_slots": 2})
        self.mgr.upsert_accounts_from_pc([self._acc("Wait_One", "2026-12-01 10:00:00")])
        acc = MagicMock()
        acc.method.return_value = _make_resp(_trade_html([(7001, True, 1, "Ext 1"), (7002, True, 1, "Ext 2")]))
        res = self.mgr.reconcile_and_fill(acc, max_publish=1)
        self.assertEqual(res["blocked_reason"], "slots_full")
        self.assertEqual(res["funpay_total_lots"], 2)
        st = self.mgr.get_state_for_miniapp()
        self.assertEqual(st["sync"]["funpay_total_lots"], 2)
        self.assertEqual(st["sync"]["last_autolist_status"], "slots_full")

        # Аккаунты с устаревшей ошибкой «Заполните это поле.» автоматически возвращаются в очередь
        self.mgr._mark_account_error("wait one@platinum", "FunPay: Стоимость имущества (к) — Заполните это поле.")
        mgr_reloaded = ba.BlruAutoListManager(self.db_path, env_sync_token="sync-secret-123")
        reloaded_rec = {a["fp_key"]: a for a in mgr_reloaded.get_state_for_miniapp()["accounts"]}["wait one@platinum"]
        self.assertEqual(reloaded_rec["status"], "ready")
        self.assertEqual(reloaded_rec["last_error"], "")

    def test_zero_property_and_already_listed_leave_ready_queue_until_completed(self):
        acc_incomplete = {"nickname": "Zero_Guy", "password": "P1", "server": "PLATINUM", "level": 3, "balance": 55000, "property": "NONE", "loot": "x2"}
        k = ba.make_account_fp_key("Zero_Guy", "PLATINUM")
        # Даже если раньше он попал в ready без known_statuses, новый синк с zero_property убирает из очереди
        self.mgr.upsert_accounts_from_pc([acc_incomplete])
        self.assertEqual(self.mgr.get_state_for_miniapp()["counts"]["eligible_ready"], 1)

        self.mgr.upsert_accounts_from_pc([acc_incomplete], known_statuses={k: {"status": "zero_property"}})
        st = self.mgr.get_state_for_miniapp()
        self.assertEqual(st["counts"]["eligible_ready"], 0)
        self.assertEqual(st["accounts"][0]["status"], "paused")

        # Когда ПК дофармил имущество и прислал без zero_property -> снова в очередь
        acc_done = {**acc_incomplete, "property": "210000 (ВАЗ 2115)"}
        self.mgr.upsert_accounts_from_pc([acc_done], known_statuses={})
        st2 = self.mgr.get_state_for_miniapp()
        self.assertEqual(st2["counts"]["eligible_ready"], 1)
        self.assertEqual(st2["accounts"][0]["status"], "ready")

        # dead_checker убирает в paused и НЕ разблокируется сам даже при пустом known_statuses
        self.mgr.upsert_accounts_from_pc(
            [acc_done],
            known_statuses={k: {"status": "zero_property", "reason": "dead_checker"}},
        )
        st3 = self.mgr.get_state_for_miniapp()
        self.assertEqual(st3["counts"]["eligible_ready"], 0)
        self.assertEqual(st3["accounts"][0]["last_error"], "dead_checker")

        self.mgr.upsert_accounts_from_pc([acc_done], known_statuses={})
        st4 = self.mgr.get_state_for_miniapp()
        self.assertEqual(st4["counts"]["eligible_ready"], 0)
        self.assertEqual(st4["accounts"][0]["status"], "paused")

    def test_wealth_pricing_total_and_balance_modes(self):
        self.mgr.upsert_accounts_from_pc([
            {"nickname": "Poor_Guy", "password": "P1", "server": "PLATINUM", "level": 3, "balance": 200, "property": "NONE", "loot": "VIP"},
            {"nickname": "Mid_Guy", "password": "P2", "server": "PLATINUM", "level": 3, "balance": 55000, "property": "150000 (ВАЗ 2110)", "loot": "VIP"},
            {"nickname": "Good_Guy", "password": "P3", "server": "PLATINUM", "level": 3, "balance": 200, "property": "355000 (ВАЗ 2115)", "loot": "VIP"},
            {"nickname": "Rich_Guy", "password": "P4", "server": "PLATINUM", "level": 3, "balance": 200000, "property": "400000 (Golf GTI)", "loot": "VIP"},
            {"nickname": "Four_Lvl", "password": "P5", "server": "YELLOW", "level": 4, "balance": 25000, "property": "NONE", "loot": "VIP"},
        ])
        self.mgr.update_settings({
            "base_price": 21,
            "level_prices": {"3": 21, "4": 32},
            "wealth_pricing": {
                "enabled": True,
                "metric": "total",
                "levels": [3],
                "tiers": [
                    {"min_k": 0, "price": 19},
                    {"min_k": 100, "price": 21},
                    {"min_k": 350, "price": 22},
                    {"min_k": 550, "price": 24},
                ],
            },
        })
        st = self.mgr.get_state_for_miniapp()
        by_n = {a["nickname"]: a for a in st["accounts"]}
        self.assertEqual((by_n["Poor_Guy"]["effective_price"], by_n["Poor_Guy"]["price_source"], by_n["Poor_Guy"]["wealth_k"]), (19, "wealth", 0))
        self.assertEqual((by_n["Mid_Guy"]["effective_price"], by_n["Mid_Guy"]["price_source"], by_n["Mid_Guy"]["wealth_k"]), (21, "wealth", 205))
        self.assertEqual((by_n["Good_Guy"]["effective_price"], by_n["Good_Guy"]["price_source"], by_n["Good_Guy"]["wealth_k"]), (22, "wealth", 355))
        self.assertEqual((by_n["Rich_Guy"]["effective_price"], by_n["Rich_Guy"]["price_source"], by_n["Rich_Guy"]["wealth_k"]), (24, "wealth", 600))
        self.assertEqual((by_n["Four_Lvl"]["effective_price"], by_n["Four_Lvl"]["price_source"]), (32, "level"))

        # Индивидуальная цена важнее правила капитала
        self.mgr.set_account_price(by_n["Rich_Guy"]["fp_key"], 29)
        by_n_ov = {a["nickname"]: a for a in self.mgr.get_state_for_miniapp()["accounts"]}
        self.assertEqual((by_n_ov["Rich_Guy"]["effective_price"], by_n_ov["Rich_Guy"]["price_source"]), (29, "custom"))

        # Переключение в режим «только баланс» игнорирует имущество
        self.mgr.set_account_price(by_n["Rich_Guy"]["fp_key"], None)
        self.mgr.update_settings({
            "wealth_pricing": {
                "enabled": True,
                "metric": "balance",
                "levels": [3],
                "tiers": [{"min_k": 0, "price": 19}, {"min_k": 100, "price": 22}],
            }
        })
        by_n_bal = {a["nickname"]: a for a in self.mgr.get_state_for_miniapp()["accounts"]}
        self.assertEqual((by_n_bal["Good_Guy"]["effective_price"], by_n_bal["Good_Guy"]["wealth_k"]), (19, 0))
        self.assertEqual((by_n_bal["Rich_Guy"]["effective_price"], by_n_bal["Rich_Guy"]["wealth_k"]), (22, 200))

        # Если ни один порог не подошёл (min_k начинается с 500), падает обратно на level_prices
        self.mgr.update_settings({
            "wealth_pricing": {
                "enabled": True,
                "metric": "total",
                "levels": [3],
                "tiers": [{"min_k": 500, "price": 25}],
            }
        })
        by_n_fb = {a["nickname"]: a for a in self.mgr.get_state_for_miniapp()["accounts"]}
        self.assertEqual((by_n_fb["Poor_Guy"]["effective_price"], by_n_fb["Poor_Guy"]["price_source"]), (21, "level"))
        self.assertEqual((by_n_fb["Rich_Guy"]["effective_price"], by_n_fb["Rich_Guy"]["price_source"]), (25, "wealth"))

    def test_wealth_pricing_separate_tiers_by_level(self):
        self.mgr.upsert_accounts_from_pc([
            {"nickname": "L3_Poor", "password": "P1", "server": "PLATINUM", "level": 3, "balance": 200, "property": "NONE", "loot": "VIP"},
            {"nickname": "L3_Rich", "password": "P2", "server": "PLATINUM", "level": 3, "balance": 600000, "property": "NONE", "loot": "VIP"},
            {"nickname": "L4_Poor", "password": "P3", "server": "YELLOW", "level": 4, "balance": 20000, "property": "NONE", "loot": "VIP"},
            {"nickname": "L4_Rich", "password": "P4", "server": "YELLOW", "level": 4, "balance": 600000, "property": "150000", "loot": "VIP"},
            {"nickname": "L5_Base", "password": "P5", "server": "RED", "level": 5, "balance": 900000, "property": "NONE", "loot": "VIP"},
        ])
        self.mgr.update_settings({
            "base_price": 21,
            "level_prices": {"3": 21, "4": 32, "5": 60},
            "wealth_pricing": {
                "enabled": True,
                "metric": "total",
                "levels": [3, 4],
                "tiers": [{"min_k": 0, "price": 19}],
                "tiers_by_level": {
                    "3": [{"min_k": 0, "price": 19}, {"min_k": 550, "price": 24}],
                    "4": [{"min_k": 0, "price": 32}, {"min_k": 550, "price": 37}],
                },
            },
        })
        st = self.mgr.get_state_for_miniapp()
        by_n = {a["nickname"]: a for a in st["accounts"]}
        self.assertEqual((by_n["L3_Poor"]["effective_price"], by_n["L3_Poor"]["price_source"]), (19, "wealth"))
        self.assertEqual((by_n["L3_Rich"]["effective_price"], by_n["L3_Rich"]["price_source"]), (24, "wealth"))
        self.assertEqual((by_n["L4_Poor"]["effective_price"], by_n["L4_Poor"]["price_source"]), (32, "wealth"))
        self.assertEqual((by_n["L4_Rich"]["effective_price"], by_n["L4_Rich"]["price_source"]), (37, "wealth"))
        # 5 LVL не включён в levels -> использует level_prices["5"] = 60
        self.assertEqual((by_n["L5_Base"]["effective_price"], by_n["L5_Base"]["price_source"]), (60, "level"))

    def test_unique_server_priority_and_false_sold_recovery(self):
        # Два аккаунта на PLATINUM (новее!) и один на YELLOW (старше).
        # При этом на витрине уже висит активный лот №17 Platinum — бот обязан предпочесть YELLOW!
        self.mgr.update_settings({
            "enabled": True,
            "target_active_slots": 4,
            "queue_order": "newest",
            "min_interval_sec": 2.0,
        })
        self.mgr.upsert_accounts_from_pc([
            {"nickname": "Yellow_Older", "password": "P1", "server": "YELLOW", "level": 3, "balance": 55000, "property": "150000", "loot": "x2", "created_at": "2026-12-01 10:00:00"},
            {"nickname": "Plat_Existing", "password": "P2", "server": "PLATINUM", "level": 3, "balance": 55000, "property": "150000", "loot": "x2", "created_at": "2026-12-01 11:00:00"},
            {"nickname": "Plat_Newer", "password": "P3", "server": "PLATINUM", "level": 3, "balance": 55000, "property": "150000", "loot": "x2", "created_at": "2026-12-01 12:00:00"},
        ])
        # Имитируем ложно-помеченный sold без order_id (#9100), который реально активен на FunPay
        k_exist = ba.make_account_fp_key("Plat_Existing", "PLATINUM")
        with self.mgr._lock:
            self.mgr._data["accounts"][k_exist]["status"] = "sold"
            self.mgr._data["accounts"][k_exist]["offer_id"] = "9100"
            self.mgr._data["accounts"][k_exist]["order_id"] = ""
            self.mgr._data["pending_price_sync"] = True
            self.mgr._save_locked()

        self.assertTrue(self.mgr.has_pending_price_sync())
        mgr_reloaded = ba.BlruAutoListManager(self.db_path, env_sync_token="sync-secret-123")
        self.assertTrue(mgr_reloaded.has_pending_price_sync())

        saved_payloads = []
        acc = MagicMock()

        def _fake_method(verb, ep, hdrs, data, *a, **kw):
            if "trade" in ep:
                return _make_resp(_trade_html([(9100, True, 1, "Plat Existing active")]))
            if "offerEdit" in ep:
                return _make_resp(SAMPLE_FORM_HTML)
            if "offerSave" in ep:
                saved_payloads.append(dict(data))
                return _make_resp(json_data={"done": True, "offer_id": 9200 + len(saved_payloads)})
            return _make_resp("ok")

        acc.method.side_effect = _fake_method
        res = mgr_reloaded.reconcile_and_fill(acc, force_fill=True, max_publish=2)
        pub_servers = [p["server"] for p in res["published"]]
        # Первым публикуется YELLOW (0 лотов на сервере), хотя Plat_Newer новее, и только вторым PLATINUM!
        self.assertEqual(pub_servers, ["YELLOW", "PLATINUM"])

        st = mgr_reloaded.get_state_for_miniapp()
        by_k = {a["fp_key"]: a for a in st["accounts"]}
        self.assertEqual(by_k[k_exist]["status"], "on_sale")

        mgr_reloaded.clear_pending_price_sync(synced_count=2)
        self.assertFalse(mgr_reloaded.has_pending_price_sync())

        # Страница логина вместо /trade вызывает ошибку, а не массовый sold
        acc_login = MagicMock()
        acc_login.method.return_value = _make_resp('<form><input name="login"></form>')
        with self.assertRaises(RuntimeError):
            ba.BlruAutoListManager._fetch_trade_rows(acc_login)


if __name__ == "__main__":
    unittest.main()
