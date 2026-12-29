"""Per-provider trays and per-message reactions. One tray per engine."""
import json
import sqlite3
from contextlib import closing


def clean(items):
    if not isinstance(items, list) or len(items) > 120:
        raise ValueError("表情數量錯誤")
    result = []
    for item in items:
        if not isinstance(item, str) or not 1 <= len(item) <= 32 or not all(
            0x1F000 <= ord(c) <= 0x1FAFF or 0x2000 <= ord(c) <= 0x32FF
            or c in "0123456789#*©®\ufe0f\ufe0e" or 0xE0020 <= ord(c) <= 0xE007F
            for c in item
        ):
            raise ValueError("表情格式錯誤")
        if item not in result:
            result.append(item)
    return result


class EmojiStore:
    def __init__(self, root, imported=None):
        self.defaults = (imported or {}).get("trays", {})
        self.path = root / "emojis.sqlite3"

    def connect(self):
        db = sqlite3.connect(self.path)
        db.execute("CREATE TABLE IF NOT EXISTS entries (scope TEXT, fp TEXT, symbols TEXT, PRIMARY KEY(scope,fp))")
        return db

    def tray(self, db, provider):
        row = db.execute("SELECT symbols FROM entries WHERE scope=? AND fp=''", (provider,)).fetchone()
        return json.loads(row[0]) if row else self.defaults.get(provider, ["👍", "❤️", "😂", "👀", "🎉", "💡", "❓"])

    def read(self, key):
        with closing(self.connect()) as db:
            reactions = {fp: json.loads(value) for fp, value in db.execute(
                "SELECT fp,symbols FROM entries WHERE scope=?", (key,))}
            return dict(ok=True, emojis=self.tray(db, key.split(":")[0]), reactions=reactions)

    def forget(self, key):
        with closing(self.connect()) as db, db:
            db.execute("DELETE FROM entries WHERE scope=?", (key,))

    def change(self, key, body):
        action = body.get("action")
        items = clean(body.get("items"))
        provider = key.split(":")[0]
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            current = self.tray(db, provider)
            if action == "react":
                fp = body.get("fp")
                if not isinstance(fp, str) or not 1 <= len(fp) <= 512 or len(items) > 12:
                    raise ValueError("反應格式錯誤")
                db.execute("INSERT OR REPLACE INTO entries VALUES(?,?,?)", (key, fp, json.dumps(items)))
            else:
                if action == "seed":
                    db.execute("INSERT OR IGNORE INTO entries VALUES(?,?,?)", (provider, "", json.dumps(items)))
                    return dict(ok=True, emojis=self.tray(db, provider))
                if action == "remove":
                    current = [x for x in current if x not in items]
                elif action in ("add", "merge"):
                    ordered = items + current if action == "add" else current + items
                    current = list(dict.fromkeys(ordered))[:120]
                else:
                    raise ValueError("未知表情操作")
                db.execute("INSERT OR REPLACE INTO entries VALUES(?,?,?)", (provider, "", json.dumps(current)))
            return dict(ok=True, emojis=current)
