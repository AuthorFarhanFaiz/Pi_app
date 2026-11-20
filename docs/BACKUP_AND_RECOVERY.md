# Backup and Recovery

## SQLite Online Hot Backup
Because PI TRADE CONNECT uses SQLite WAL mode, never copy the `.db` file blindly while writes occur without checkpointing or using the SQLite backup API:
```bash
sqlite3 ./data/pi-trade-connect.db ".backup './backups/ptc-$(date +%Y%m%d-%H%M%S).db'"
```

## Retention & Encryption
- Retain encrypted daily snapshots for at least 30 days (and immutable financial/audit records per applicable jurisdiction).
- Store backups off-host in encrypted object storage; never commit `.db` snapshots to Git or ZIP deliverables.

## Recovery Test
1. Restore snapshot into staging path `DATABASE_PATH=./data/restore-test.db`.
2. Verify `PRAGMA integrity_check;` returns `ok`.
3. Verify `GET /api/v1/health` and transaction ledger totals match.
