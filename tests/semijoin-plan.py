"""Compare correlated and independent SQLite membership on a ranked sample set."""
import sqlite3
import time

db = sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE samples(k INTEGER NOT NULL, v INTEGER NOT NULL);
WITH RECURSIVE ids(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM ids WHERE i<637086)
INSERT INTO samples SELECT i%300, i%11 FROM ids;
""")
rank = "SELECT k FROM samples GROUP BY k ORDER BY avg(v) DESC, k LIMIT 5"
for length in [4, 637086]:
    for op in ["semi", "anti"]:
        prefix = f"SELECT count(*) FROM samples l WHERE l.rowid <= {length} AND "
        old = prefix + ("NOT " if op == "anti" else "") + f"EXISTS (SELECT 1 FROM ({rank}) r WHERE l.k=r.k)"
        new = prefix + "l.k " + ("NOT " if op == "anti" else "") + f"IN (SELECT r.k FROM ({rank}) r)"
        def plan(sql):
            return " ".join(row[3] for row in db.execute("EXPLAIN QUERY PLAN " + sql))
        assert "CORRELATED" not in plan(new)
        winners = {row[0] for row in db.execute(rank)}
        expected = sum((i % 300 in winners) == (op == "semi") for i in range(1, length+1))
        if length == 4:
            start = time.monotonic()
            assert db.execute(old).fetchone()[0] == expected
            print(length, op, "correlated", round(time.monotonic()-start, 3))
        start = time.monotonic()
        assert db.execute(new).fetchone()[0] == expected
        print(length, op, "independent", round(time.monotonic()-start, 3), "old plan", plan(old))
