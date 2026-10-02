from app import store

PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
    b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)
JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF" + b"\x00" * 40
GIF = b"GIF89a" + b"\x00" * 20
WEBP = b"RIFF\x24\x00\x00\x00WEBPVP8 " + b"\x00" * 20
AVIF = b"\x00\x00\x00\x1cftypavif" + b"\x00" * 20
HEIC = b"\x00\x00\x00\x18ftypheic" + b"\x00" * 20
PDF = b"%PDF-1.7\n" + b"x" * 100


def items(client):
    return client.get("/api/send/items").json()["items"]


# ------------------------------------------------------------------ text

def test_a_short_text_is_a_bubble(client):
    r = client.post("/api/send/text", json={"text": "hello there"})
    assert r.status_code == 200
    assert r.json()["kind"] == "text"
    assert r.json()["text"] == "hello there"
    assert [i["text"] for i in items(client)] == ["hello there"]


def test_exactly_200_characters_is_still_a_bubble(client):
    r = client.post("/api/send/text", json={"text": "a" * 200})
    assert r.json()["kind"] == "text"


def test_over_200_characters_becomes_a_downloadable_txt(client):
    text = "Meeting notes for Thursday the third of October " + "x" * 200
    item = client.post("/api/send/text", json={"text": text}).json()
    assert item["kind"] == "file"
    assert item["name"].endswith(".txt")
    assert item["name"].startswith("Meeting notes for Thursday")
    assert "text" not in item
    r = client.get(f"/api/send/items/{item['id']}/file")
    assert r.status_code == 200
    assert r.content.decode() == text
    assert r.headers["content-disposition"].startswith("attachment")


def test_characters_not_bytes_decide_the_limit(client):
    # 200 emoji are 800 bytes of UTF-8, and still a 200-character message.
    assert client.post("/api/send/text", json={"text": "é" * 200}).json()["kind"] == "text"


def test_a_long_text_is_named_after_its_opening_words(client):
    cases = {
        "Hello world, this is a long message that keeps going " + "x" * 200:
            "Hello world, this is a long message that.txt",
        "\n\n   " + "y" * 300: "y" * 40 + ".txt",
        "../../etc/passwd " + "z" * 300: "etcpasswd.txt",
        "/// \\\\ " * 50: "message.txt",
    }
    for text, expected in cases.items():
        assert client.post("/api/send/text", json={"text": text}).json()["name"] == expected


def test_blank_text_is_refused(client):
    for text in ("", "   ", "\n\n"):
        assert client.post("/api/send/text", json={"text": text}).status_code in (400, 422)
    assert items(client) == []


def test_surrounding_blank_lines_are_trimmed_but_indentation_is_kept(client):
    item = client.post("/api/send/text", json={"text": "\n    indented\n"}).json()
    assert item["text"] == "    indented"


# ----------------------------------------------------------------- files

def test_every_inline_image_format_is_recognised_by_its_bytes(upload):
    for data, mime in ((PNG, "image/png"), (JPEG, "image/jpeg"), (GIF, "image/gif"),
                       (WEBP, "image/webp"), (AVIF, "image/avif")):
        item = upload(data, name="whatever.bin").json()
        assert item["kind"] == "image", mime
        assert item["type"] == mime


def test_a_lying_name_does_not_make_an_image(upload):
    """An HTML page called photo.png must stay a download, never be drawn."""
    item = upload(b"<html><script>alert(1)</script>", name="photo.png").json()
    assert item["kind"] == "file"


def test_svg_and_heic_are_downloads(upload):
    assert upload(b"<svg xmlns='http://www.w3.org/2000/svg'/>", name="x.svg").json()["kind"] == "file"
    assert upload(HEIC, name="IMG_1.heic").json()["kind"] == "file"


def test_a_file_keeps_its_name_size_and_type(upload):
    item = upload(PDF, name="Report Q3.pdf").json()
    assert item["kind"] == "file"
    assert item["name"] == "Report Q3.pdf"
    assert item["size"] == len(PDF)
    assert item["type"] == "application/pdf"


def test_download_is_an_attachment_with_the_original_bytes(client, upload):
    item = upload(PDF, name="Report Q3.pdf").json()
    r = client.get(f"/api/send/items/{item['id']}/file")
    assert r.content == PDF
    assert r.headers["content-disposition"] == "attachment; filename*=utf-8''Report%20Q3.pdf"
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["content-security-policy"] == "sandbox"
    assert "no-store" in r.headers["cache-control"]


def test_a_unicode_name_downloads_under_that_name(client, upload):
    item = upload(PDF, name="résumé 履歴書.pdf").json()
    assert item["name"] == "résumé 履歴書.pdf"
    r = client.get(f"/api/send/items/{item['id']}/file")
    assert "filename*=utf-8''r%C3%A9sum%C3%A9" in r.headers["content-disposition"]


def test_only_an_image_is_served_inline(client, upload):
    img = upload(PNG, name="a.png").json()
    r = client.get(f"/api/send/items/{img['id']}/file", params={"inline": 1})
    assert r.headers["content-type"] == "image/png"
    assert r.headers["content-disposition"].startswith("inline")
    assert "immutable" in r.headers["cache-control"]

    page = upload(b"<html></html>", name="page.html").json()
    r = client.get(f"/api/send/items/{page['id']}/file", params={"inline": 1})
    assert r.headers["content-disposition"].startswith("attachment")


def test_image_dimensions_are_kept_when_plausible(upload):
    sized = upload(PNG, name="a.png", w=1200, h=800).json()
    assert (sized["width"], sized["height"]) == (1200, 800)
    weird = upload(PNG, name="b.png", w="-5", h="lots").json()
    assert "width" not in weird and "height" not in weird
    # A layout hint for images only.
    assert "width" not in upload(PDF, name="c.pdf", w=10, h=10).json()


def test_names_are_reduced_to_a_safe_last_component(upload):
    cases = {
        "../../etc/passwd": "passwd",
        "C:\\Users\\me\\notes.txt": "notes.txt",
        "a\x00b\x07c.txt": "abc.txt",
        'what?"*<>|.txt': "what.txt",
        "": "file",
        "..": "file",
        ".bashrc": ".bashrc",
    }
    for raw, expected in cases.items():
        assert upload(b"data", name=raw).json()["name"] == expected, raw


def test_a_long_name_is_cut_but_keeps_its_extension(upload):
    name = upload(b"data", name="n" * 300 + ".tar.gz").json()["name"]
    assert len(name) == store.MAX_NAME
    assert name.endswith(".gz")


def test_an_empty_file_is_refused_and_leaves_nothing(upload, files_on_disk):
    assert upload(b"", name="empty.txt").status_code == 400
    assert files_on_disk() == []


def test_an_oversized_file_is_refused_and_leaves_nothing(upload, files_on_disk, monkeypatch):
    monkeypatch.setattr(store, "MAX_FILE_BYTES", 10)
    r = upload(b"x" * 11, name="big.bin")
    assert r.status_code == 413
    assert files_on_disk() == []


def test_an_oversized_stream_is_cut_off_while_it_arrives(client, files_on_disk, monkeypatch):
    """No Content-Length to judge up front: the store counts as it writes."""
    monkeypatch.setattr(store, "MAX_FILE_BYTES", 10)

    def chunks():
        for _ in range(5):
            yield b"xxxx"

    r = client.post("/api/send/files", params={"name": "big.bin"}, content=chunks())
    assert r.status_code == 413
    assert files_on_disk() == []


def test_a_nearly_full_disk_refuses_the_upload(upload, files_on_disk, monkeypatch):
    monkeypatch.setattr(store, "MIN_FREE_BYTES", 10 ** 18)
    r = upload(PDF, name="a.pdf")
    assert r.status_code == 507
    assert files_on_disk() == []


def test_a_clear_during_an_upload_does_not_resurrect_it(client, root):
    up = store.Upload("late.bin", None)
    up.write(b"half")
    store.clear()
    try:
        up.finish()
        raise AssertionError("expected a 409")
    except store.StoreError as e:
        assert e.status == 409
    assert items(client) == []


# ----------------------------------------------------------------- lookups

def test_items_come_back_oldest_first(client, clock, upload):
    client.post("/api/send/text", json={"text": "first"})
    clock.advance(seconds=5)
    upload(PDF, name="second.pdf")
    clock.advance(seconds=5)
    client.post("/api/send/text", json={"text": "third"})
    got = items(client)
    assert [i.get("text") or i.get("name") for i in got] == ["first", "second.pdf", "third"]
    assert got[0]["created_at"] < got[1]["created_at"] < got[2]["created_at"]


def test_unknown_and_malformed_ids_are_404(client, upload):
    text = client.post("/api/send/text", json={"text": "no file here"}).json()
    for item_id in ("0" * 21, "..", "../settings.json", "abc", text["id"]):
        assert client.get(f"/api/send/items/{item_id}/file").status_code == 404, item_id


def test_a_half_written_item_is_never_listed(client, root):
    up = store.Upload("pending.bin", None)
    up.write(b"some")
    assert items(client) == []
    up.finish()
    assert [i["name"] for i in items(client)] == ["pending.bin"]


def test_boot_sweeps_staging_left_by_a_crash(root):
    up = store.Upload("orphan.bin", None)
    up.write(b"x")
    up.fh.close()
    from fastapi.testclient import TestClient
    from app.main import app
    with TestClient(app):
        assert not (root / store.TMP_NAME).exists() or not any((root / store.TMP_NAME).iterdir())
