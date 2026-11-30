from pathlib import Path
import sqlite3

root = Path(__file__).resolve().parents[1]
db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys = ON")

migrations = sorted((root / "migrations").glob("*.sql"))
for migration in migrations:
    db.executescript(migration.read_text(encoding="utf-8"))

device_columns = {row[1]: row for row in db.execute("PRAGMA table_info(devices)")}
assert "source" in device_columns, "devices.source migration is missing"
assert device_columns["source"][4] == "'CLOUDFLARE'", "new devices must default to CLOUDFLARE source"

db.execute(
    "INSERT INTO students (matric, full_name, email, active, updated_at) VALUES (?, ?, ?, 1, ?)",
    ("MS2600000001", "Synthetic Student", "synthetic.student@example.test", "2026-11-30T00:00:00Z"),
)

# V11 explicitly permits multiple independently verified devices for one student.
for token_hash in ("legacy-hash-device-1", "legacy-hash-device-2"):
    db.execute(
        "INSERT INTO devices (token_hash, matric, email, user_agent, created_at, last_seen_at, source) "
        "VALUES (?, ?, ?, ?, ?, ?, 'V11')",
        (token_hash, "MS2600000001", "synthetic.student@example.test", "test-agent",
         "2026-11-30T00:00:00Z", "2026-11-30T00:00:00Z"),
    )

active = db.execute(
    "SELECT COUNT(*) FROM devices WHERE matric = ? AND revoked_at IS NULL",
    ("MS2600000001",),
).fetchone()[0]
assert active == 2, f"expected two active devices for one student, got {active}"

# Multiple manual sessions can coexist on the same date across different classes.
for session_id, class_code in (
    ("MANUAL|S1K3T2|2026-11-30|one", "S1K3T2"),
    ("MANUAL|S1K3T3|2026-11-30|two", "S1K3T3"),
):
    db.execute(
        "INSERT INTO sessions (id, rule_id, class_code, session_type, session_date, starts_at, ends_at, open_from, close_at, status, is_manual, created_at) "
        "VALUES (?, NULL, ?, 'LECTURE', '2026-11-30', '2026-11-30T02:00:00Z', '2026-11-30T03:00:00Z', "
        "'2026-11-30T02:00:00Z', '2026-11-30T03:00:00Z', 'OPEN', 1, '2026-11-30T02:00:00Z')",
        (session_id, class_code),
    )
assert db.execute("SELECT COUNT(*) FROM sessions WHERE is_manual = 1").fetchone()[0] == 2

# Cloudflare-issued devices must be distinguishable from imported V11 devices.
db.execute(
    "INSERT INTO devices (token_hash, matric, email, user_agent, created_at, last_seen_at) "
    "VALUES (?, ?, ?, ?, ?, ?)",
    ("cloudflare-device-hash", "MS2600000001", "synthetic.student@example.test", "test-agent",
     "2026-11-30T00:00:00Z", "2026-11-30T00:00:00Z"),
)
source = db.execute(
    "SELECT source FROM devices WHERE token_hash = ?",
    ("cloudflare-device-hash",),
).fetchone()[0]
assert source == "CLOUDFLARE", f"expected default source CLOUDFLARE, got {source}"

# A single official email must not be claimed by two different matric numbers.
try:
    db.execute(
        "INSERT INTO students (matric, full_name, email, active, updated_at) VALUES (?, ?, ?, 1, ?)",
        ("MS2600000002", "Another Synthetic Student", "synthetic.student@example.test", "2026-11-30T00:00:00Z"),
    )
except sqlite3.IntegrityError:
    pass
else:
    raise AssertionError("duplicate student email was accepted")

print(f"Production schema smoke test passed ({len(migrations)} migrations; multi-device V11 compatibility verified).")
