"""查找聊天记录: the words in any of the user's chats, newest first, cards and helpers' work left out."""

import unittest

from _loader import chat_store, load, temp_dir

from muse.db import MuseDB


class ChatSearchTest(unittest.TestCase):
    def setUp(self):
        _, (self.search,) = load("chat_search")
        self.store = chat_store(temp_dir("companion-search-"))
        self.main, self.side, self.helper = self.store.create(), self.store.create(), self.store.create()
        self.store.set_title(self.side, "买电脑")
        index = self.store._read_index()
        index[self.helper]["helper"] = "研究员"
        self.store._write_index(index)

    def add(self, chat, event, text, at, **extra):
        self.store.append(chat, {"event": event, "chat_id": chat, "text": text, "turn_id": f"t{at}", "created_at_ms": at, **extra})

    def test_words_are_found_in_every_chat_newest_first(self):
        self.add(self.main, "user_message", "记住：我不吃香菜", 1000)
        self.add(self.main, "message", "好，以后推荐菜都避开**香菜**。", 2000)
        self.add(self.side, "user_message", "1w预算，MacBook Air 高配还是 Pro 低配", 3000)
        self.add(self.helper, "message", "香菜的资料", 4000)  # a helper's working chat
        self.add(self.main, "message", "", 5000, kind="tool_hint")
        self.add(self.main, "message", "已记住", 6000, source={"kind": "notice"})
        found = self.search.search(self.store, " 香菜 ", main_chat=self.main)
        self.assertEqual([(h["role"], h["chat_title"]) for h in found["hits"]], [("assistant", "主要聊天"), ("user", "主要聊天")])
        self.assertEqual(found["hits"][0]["text"], "好，以后推荐菜都避开香菜。")
        mac = self.search.search(self.store, "macbook", main_chat=self.main)["hits"]
        self.assertEqual((mac[0]["chat_id"], mac[0]["chat_title"]), (self.side, "买电脑"))
        self.assertEqual(self.search.search(self.store, "  ")["hits"], [])

    def test_cards_are_not_searched_and_long_text_is_cut_around_the_match(self):
        card = '看这里：\n```ui\n<div class="香菜">x</div>\n```'
        self.add(self.main, "message", card, 1000)
        self.assertEqual(self.search.search(self.store, "香菜")["hits"], [])
        self.add(self.main, "message", "开头" * 40 + "关键词" + "结尾" * 40, 2000)
        text = self.search.search(self.store, "关键词")["hits"][0]["text"]
        self.assertTrue(text.startswith("…") and text.endswith("…") and "关键词" in text)
        self.assertLess(len(text), 70)

    def test_multi_keyword_matching_and_markdown_image_stripping(self):
        self.add(
            self.main,
            "message",
            "周六去西湖骑车，看 ![活动海报](https://cdn.example.com/poster-secret.png) 和 [路线说明](https://example.com/map)",
            3000,
        )
        # Non-adjacent multi-word query matches when all tokens appear in the message.
        hits = self.search.search(self.store, "周六 西湖 路线", main_chat=self.main)["hits"]
        self.assertEqual(len(hits), 1)
        self.assertNotIn("poster-secret.png", hits[0]["text"])
        self.assertNotIn("![", hits[0]["text"])
        self.assertIn("路线说明", hits[0]["text"])
        # Image URL itself is stripped from searchable plain text so internal CDN tokens don't false-match.
        self.assertEqual(self.search.search(self.store, "poster-secret")["hits"], [])
        # Missing any token does not match.
        self.assertEqual(self.search.search(self.store, "周六 灵隐寺")["hits"], [])

    def test_indexed_search_applies_chat_scope_before_the_limit(self):
        text = "预算清单"
        with MuseDB(temp_dir("companion-search-db-") / "muse.db") as db:
            side_session = db.create_session(self.side)
            main_session = db.create_session(self.main)
            helper_session = db.create_session(self.helper)
            db.append_message(side_session, self.side, "user", text, created_at=1)
            db.append_message(main_session, self.main, "user", text, created_at=2)
            # Fill the candidate batch with newer hits from the helper chat.
            for created_at in range(3, 63):
                db.append_message(helper_session, self.helper, "user", text, created_at=created_at)

            scopes = (
                ("all", self.main, True),
                ("main", self.main, False),
                ("sides", self.side, False),
                ("helpers", self.helper, True),
            )
            for query in ("预算清单", "预算"):
                for scope, expected_chat, expected_more in scopes:
                    with self.subTest(query=query, scope=scope):
                        found = self.search.search(
                            self.store, query, main_chat=self.main, scope=scope, limit=1, db=db,
                        )
                        self.assertEqual([hit["chat_id"] for hit in found["hits"]], [expected_chat])
                        self.assertEqual(found["more"], expected_more)


if __name__ == "__main__":
    unittest.main()
