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


if __name__ == "__main__":
    unittest.main()
