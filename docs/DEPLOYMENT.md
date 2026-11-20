# Deployment & Operations

**CRITICAL SAFETY RULE:** Never deploy to Pi Mainnet automatically or without explicit owner authorization, completed Pi KYB verification, and production secret rotation.

## Build & Start Commands
```bash
npm ci
npm run db:migrate
npm run build
NODE_ENV=production npm start
```

## Health Check Endpoint
`GET /api/v1/health` returns database connectivity, active Pi Network mode, and compliance gate flags.

## Reverse Proxy & HTTPS
Use `infrastructure/nginx.conf` behind TLS 1.3 termination with HSTS (`Strict-Transport-Security`), `X-Frame-Options: SAMEORIGIN`, and `X-Content-Type-Options: nosniff`.

## Rollback Procedure
1. Stop application container/process.
2. Restore pre-deployment database snapshot from backup (`docs/BACKUP_AND_RECOVERY.md`).
3. Re-deploy previous tagged container image (`docker compose up -d`).
4. Verify `GET /api/v1/health` returns `healthy`.
