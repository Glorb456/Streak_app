from app import store

PDF = b"%PDF-1.7\n" + b"x" * 100


def items(client):
    return client.get("/api/send/items").json()["items"]


def send(client, text):
    return client.post("/api/send/text", json={"text": text}).json()


# --------------------------------------------------------------- retention

def test_seven_days_by_default(client):
    assert client.get("/api/send/settings").json() == {"retention_days": 7}
    assert client.get("/api/send/items").json()["retention_days"] == 7


def test_an_item_is_gone_once_it_is_older_than_the_retention(client, clock, root):
    send(client, "old")
    clock.advance(days=3)
    send(client, "newer")
    clock.advance(days=4, seconds=1)
    assert [i["text"] for i in items(client)] == ["newer"]
    # Deleted from disk, not just hidden from the list.
    assert len(list((root / store.ITEMS_NAME).iterdir())) == 1


def test_an_expired_file_is_deleted_from_disk(client, clock, upload, files_on_disk):
    upload(PDF, name="a.pdf")
    clock.advance(days=8)
    store.prune()
    assert [f for f in files_on_disk() if f.startswith(store.ITEMS_NAME)] == []


def test_changing_the_retention_is_kept(client):
    r = client.put("/api/send/settings", json={"retention_days": 30})
    assert r.status_code == 200
    assert r.json()["retention_days"] == 30
    assert client.get("/api/send/settings").json() == {"retention_days": 30}


def test_shortening_it_deletes_older_items_straight_away(client, clock):
    send(client, "two days old")
    clock.advance(days=2)
    send(client, "fresh")
    r = client.put("/api/send/settings", json={"retention_days": 1}).json()
    assert r == {"retention_days": 1, "removed": 1}
    assert [i["text"] for i in items(client)] == ["fresh"]


def test_lengthening_it_keeps_items_a_shorter_one_would_have_dropped(client, clock):
    client.put("/api/send/settings", json={"retention_days": 30})
    send(client, "kept")
    clock.advance(days=20)
    assert [i["text"] for i in items(client)] == ["kept"]


def test_the_retention_is_bounded(client):
    for days in (0, -1, 366, "a week"):
        assert client.put("/api/send/settings", json={"retention_days": days}).status_code == 422
    assert client.get("/api/send/settings").json() == {"retention_days": 7}


def test_a_damaged_settings_file_falls_back_to_the_default(client, root):
    for junk in ("not json", '{"retention_days": 0}', '{"retention_days": "x"}', "[]"):
        (root / store.SETTINGS_NAME).write_text(junk)
        assert client.get("/api/send/settings").json() == {"retention_days": 7}, junk


def test_abandoned_staging_is_swept_after_a_day(client, clock, root):
    up = store.Upload("stuck.bin", None)
    up.write(b"x")
    up.fh.close()
    import os
    staged = root / store.TMP_NAME / up.id
    os.utime(staged, (clock.t, clock.t))
    clock.advance(seconds=store.STALE_TMP_SECONDS - 60)
    store.prune()
    assert staged.exists()
    clock.advance(seconds=120)
    store.prune()
    assert not staged.exists()


# ------------------------------------------------------------------- clear

def test_clear_history_deletes_every_file_but_the_settings(client, upload, root, files_on_disk):
    client.put("/api/send/settings", json={"retention_days": 14})
    send(client, "short")
    send(client, "long " * 100)
    upload(PDF, name="a.pdf")
    # Debris of every kind the store could have left lying around.
    store.Upload("in-flight.bin", None).write(b"partial")
    (root / "stray.txt").write_text("x")

    r = client.delete("/api/send/items")
    assert r.status_code == 200
    assert r.json() == {"removed": 3}
    assert files_on_disk() == [store.SETTINGS_NAME]
    assert [p.name for p in root.iterdir()] == [store.SETTINGS_NAME]
    assert items(client) == []
    # The retention is a preference, not history.
    assert client.get("/api/send/settings").json() == {"retention_days": 14}


def test_clear_on_an_empty_store_is_fine(client):
    assert client.delete("/api/send/items").json() == {"removed": 0}


def test_the_chat_works_again_after_a_clear(client):
    send(client, "before")
    client.delete("/api/send/items")
    send(client, "after")
    assert [i["text"] for i in items(client)] == ["after"]


def test_a_cleared_file_is_no_longer_served(client, upload):
    item = upload(PDF, name="a.pdf").json()
    client.delete("/api/send/items")
    assert client.get(f"/api/send/items/{item['id']}/file").status_code == 404
