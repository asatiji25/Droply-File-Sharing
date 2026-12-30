# Droply — Temporary File Sharing

Droply is a full-stack file-sharing app with account-based uploads, resumable chunk transfer, temporary sharing codes, revocation and transfer history.

## Features
- Email/password registration and login (bcrypt password hashes; PostgreSQL-backed sessions).
- Files up to 500 MB, uploaded in 5 MB chunks.
- Per-chunk persistence and status endpoint so interrupted uploads can resume without re-sending accepted chunks.
- Random temporary sharing codes, expiry and sender revocation.
- Download access checks and SHA-256 integrity hash recorded at completion.
- Transfer history and download history storage.

## Requirements
- Node.js 20+
- PostgreSQL database (Neon works)
- Persistent writable disk for uploaded files

## Local setup
1. Create a PostgreSQL database.
2. Run `schema.sql` in the database SQL editor.
3. Copy `.env.example` to `.env`.
4. Set `DATABASE_URL` and a long random `SESSION_SECRET`.
5. Run:
   ```bash
   npm install
   npm start
   ```
6. Open http://localhost:3000

## Environment
- `DATABASE_URL`: PostgreSQL connection string.
- `SESSION_SECRET`: long random secret; do not commit it.
- `STORAGE_DIR`: persistent file directory (defaults to `./storage`).
- `SHARE_TTL_HOURS`: sharing-code lifetime, 1–168 hours (default 24).
- `MAX_FILE_SIZE_MB`: maximum file size (default 500).

## Technical decisions
- Uploads are divided into 5 MiB chunks. Each accepted chunk is written to disk and its index is stored in PostgreSQL. On reconnect, the client asks for upload status and skips accepted chunks.
- A random code is generated only after every chunk is present and the assembled file is hashed with SHA-256.
- File metadata and ownership live in PostgreSQL; file bytes live on disk. This avoids putting large binary files in the relational database.
- Passwords are bcrypt-hashed. Sessions are stored in PostgreSQL. Files are never served from a public static directory.
- Sharing codes are temporary and can be revoked by the owner.

## Important deployment note
The included local-disk storage adapter is suitable for local development and for a host with a persistent mounted disk. Many free web-hosting instances have ephemeral filesystems; deploying this unchanged to an ephemeral instance can lose uploaded files after restart or redeploy. For production-grade deployment, replace the local storage adapter with S3-compatible object storage and use multipart uploads (initiate, upload parts, complete, abort), or attach a persistent volume. The database can remain PostgreSQL.

## Edge cases and limitations
- The server rejects files over the configured maximum, invalid chunk indices and chunks with unexpected sizes.
- Repeated chunk requests are idempotent at the API level: already-recorded chunk indexes are accepted without appending them twice.
- Interrupted uploads retain completed chunks and can resume by querying the upload status.
- Codes fail when expired or revoked; only the owner can revoke a file.
- Simultaneous users have separate upload IDs and ownership checks.
- A sender must keep the same selected local file available to resume an interrupted upload in the current browser session. The server retains accepted chunks.
- For production hardening, add rate limiting, malware scanning, per-user quotas, CSRF protection, cleanup jobs for expired uploads and orphaned chunk files, and an S3-compatible storage adapter.
- Download history is recorded. The current UI shows upload history and access management; download-history analytics can be extended from the `downloads` table.

## API overview
- `POST /api/register`, `POST /api/login`, `POST /api/logout`
- `POST /api/uploads/init`
- `GET /api/uploads/:id/status`
- `PUT /api/uploads/:id/chunks/:index`
- `POST /api/uploads/:id/complete`
- `GET /api/files/mine`
- `POST /api/files/:id/revoke`
- `GET /api/retrieve/:code`
- `GET /api/retrieve/:code/download`

## Security
Never commit `.env`, database credentials or session secrets. Use HTTPS in deployment. The current implementation is a functional academic prototype; before public production use, implement the hardening items above and use persistent/object storage.
