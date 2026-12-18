"""Owner-only Android Web Push for the configured view-only LÜYS account."""
from datetime import datetime, timedelta, timezone
import base64
import json
import re
import time

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from flask import jsonify, request, session
from py_vapid import Vapid
from pywebpush import WebPushException, webpush
from requests import Session
from sqlalchemy import text

FCM_ENDPOINT = re.compile(r"https://fcm\.googleapis\.com/(?:fcm/send|wp)/[A-Za-z0-9_:.%~-]{10,1800}")
ISTANBUL = timezone(timedelta(hours=3))
QUIET_SECONDS = 120
REOPEN_DEBOUNCE_SECONDS = 20


def _encode(value):
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def _decode(value, size):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", value):
        raise ValueError("bad key")
    result = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    if len(result) != size:
        raise ValueError("bad key length")
    return result


def _subscription(data):
    endpoint = data["endpoint"]
    if not isinstance(endpoint, str) or not FCM_ENDPOINT.fullmatch(endpoint):
        raise ValueError("unsupported browser push service")
    keys = data["keys"]
    public = _decode(keys["p256dh"], 65)
    ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), public)
    _decode(keys["auth"], 16)
    return {"endpoint": endpoint, "keys": {"p256dh": keys["p256dh"], "auth": keys["auth"]}}


class _NoRedirectSession(Session):
    def post(self, url, **kwargs):
        return super().post(url, allow_redirects=False, **kwargs)


def install(app, engine, viewer_user, enabled):
    def initialize(c):
        c.execute(text("""CREATE TABLE IF NOT EXISTS luys_viewer_notice (
            id INTEGER PRIMARY KEY, private_key TEXT, subscription TEXT,
            last_seen BIGINT NOT NULL DEFAULT 0, last_open BIGINT NOT NULL DEFAULT 0
        )"""))
        c.execute(text("INSERT INTO luys_viewer_notice (id) VALUES (1) ON CONFLICT (id) DO NOTHING"))

    def initialize_history(c):
        c.execute(text("""CREATE TABLE IF NOT EXISTS luys_viewer_open_history (
            opened_at BIGINT PRIMARY KEY, push_status TEXT NOT NULL
        )"""))
        # Preserve the one timestamp stored by the first release, if any.
        c.execute(text("""INSERT INTO luys_viewer_open_history (opened_at, push_status)
            SELECT last_open, 'legacy' FROM luys_viewer_notice
            WHERE id=1 AND last_open>0
            ON CONFLICT (opened_at) DO NOTHING"""))

    def send(cached_subscription, private_key, body):
        if not cached_subscription or not private_key:
            return False
        try:
            target = _subscription(json.loads(cached_subscription))
            with _NoRedirectSession() as outbound:
                response = webpush(
                    subscription_info=target,
                    data=json.dumps({"title": "LÜYS", "body": body}, ensure_ascii=False),
                    vapid_private_key=Vapid.from_raw(private_key.encode("ascii")),
                    vapid_claims={"sub": "https://luys-cloud.onrender.com"},
                    ttl=3600, timeout=4, requests_session=outbound,
                )
            return 200 <= response.status_code < 300
        except WebPushException as error:
            if error.response is not None and error.response.status_code in (404, 410):
                with engine.begin() as c:
                    c.execute(text("UPDATE luys_viewer_notice SET subscription=NULL WHERE id=1 AND subscription=:old"),
                              {"old": cached_subscription})
            return False
        except Exception:
            # Do not log the subscription or private key.
            app.logger.warning("LÜYS push delivery failed")
            return False

    def json_response(payload, status=200):
        response = jsonify(payload)
        response.status_code = status
        response.headers["Cache-Control"] = "private, no-store"
        return response

    def admin_only():
        if not enabled:
            return json_response({"error": "unavailable"}, 503)
        if session.get("luys_role") != "admin":
            return json_response({"error": "forbidden"}, 403)
        if request.method != "GET" and request.headers.get("X-LUYS-Notice") != "1":
            return json_response({"error": "invalid"}, 400)
        return None

    @app.route("/api/owner-notices", methods=["GET", "PUT", "DELETE"])
    def owner_notices():
        denied = admin_only()
        if denied is not None:
            return denied
        if request.method == "PUT":
            if not request.content_length or request.content_length > 4096:
                return json_response({"error": "invalid"}, 400)
            try:
                subscription = json.dumps(_subscription(request.get_json(silent=True)))
            except (TypeError, KeyError, ValueError):
                return json_response({"error": "unsupported_browser"}, 400)
        with engine.begin() as c:
            initialize(c)
            if request.method == "PUT":
                c.execute(text("UPDATE luys_viewer_notice SET subscription=:s WHERE id=1"), {"s": subscription})
                return json_response({"ok": True})
            if request.method == "DELETE":
                c.execute(text("UPDATE luys_viewer_notice SET subscription=NULL WHERE id=1"))
                return json_response({"ok": True})
            candidate = ec.generate_private_key(ec.SECP256R1())
            encoded = _encode(candidate.private_numbers().private_value.to_bytes(32, "big"))
            c.execute(text("UPDATE luys_viewer_notice SET private_key=:k WHERE id=1 AND private_key IS NULL"), {"k": encoded})
            row = c.execute(text("SELECT private_key, subscription, last_open FROM luys_viewer_notice WHERE id=1")).one()
        public_key = Vapid.from_raw(row.private_key.encode("ascii")).public_key.public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        return json_response({"key": _encode(public_key), "enabled": bool(row.subscription), "lastOpen": row.last_open})

    @app.get("/api/owner-notices/history")
    def notice_history():
        denied = admin_only()
        if denied is not None:
            return denied
        month = request.args.get("month", "")
        if not re.fullmatch(r"20[0-9]{2}-(?:0[1-9]|1[0-2])", month):
            return json_response({"error": "invalid_month"}, 400)
        year, number = map(int, month.split("-"))
        start = datetime(year, number, 1, tzinfo=ISTANBUL)
        end = datetime(year + (number == 12), 1 if number == 12 else number + 1, 1, tzinfo=ISTANBUL)
        with engine.begin() as c:
            initialize(c)
            initialize_history(c)
            rows = c.execute(text("""SELECT opened_at, push_status FROM luys_viewer_open_history
                WHERE opened_at>=:start AND opened_at<:end ORDER BY opened_at DESC"""),
                {"start": int(start.timestamp()), "end": int(end.timestamp())}).all()
        return json_response({"entries": [{"at": row.opened_at, "push": row.push_status} for row in rows]})

    @app.post("/api/owner-notices/test")
    def test_notice():
        denied = admin_only()
        if denied is not None:
            return denied
        with engine.begin() as c:
            initialize(c)
            row = c.execute(text("SELECT private_key, subscription FROM luys_viewer_notice WHERE id=1")).one()
        ok = send(row.subscription, row.private_key, "Deneme bildirimi")
        return json_response({"ok": ok}, 200 if ok else 409)

    @app.post("/api/view-presence")
    def view_presence():
        if (not enabled or session.get("luys_role") != "viewer"
                or session.get("luys_username") != viewer_user
                or request.headers.get("X-LUYS-Notice") != "1"):
            return "", 204
        now = int(time.time())
        new_open = request.headers.get("X-LUYS-Open") == "1"
        with engine.begin() as c:
            initialize(c)
            initialize_history(c)
            # Only the first concurrent request can mark an opening.
            changed = c.execute(text("""UPDATE luys_viewer_notice SET last_open=:now, last_seen=:now
                WHERE id=1 AND last_open<=:dedupe
                AND (last_seen<=:quiet OR :new_open=1)"""),
                {"now": now, "dedupe": now - REOPEN_DEBOUNCE_SECONDS,
                 "quiet": now - QUIET_SECONDS, "new_open": int(new_open)}).rowcount
            c.execute(text("""UPDATE luys_viewer_notice SET last_seen=:now
                WHERE id=1 AND last_seen<:now"""), {"now": now})
            row = (c.execute(text("SELECT private_key, subscription FROM luys_viewer_notice WHERE id=1")).one()
                   if changed else None)
            if row:
                c.execute(text("""INSERT INTO luys_viewer_open_history (opened_at, push_status)
                    VALUES (:opened, :status) ON CONFLICT (opened_at) DO NOTHING"""),
                    {"opened": now, "status": "pending" if row.subscription else "off"})
        if row and row.subscription:
            accepted = send(row.subscription, row.private_key, "Görüntüleme hesabı LÜYS’ü açtı.")
            with engine.begin() as c:
                c.execute(text("""UPDATE luys_viewer_open_history SET push_status=:status
                    WHERE opened_at=:opened AND push_status='pending'"""),
                    {"opened": now, "status": "sent" if accepted else "failed"})
        return "", 204
