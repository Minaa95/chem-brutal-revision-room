-- Keep legacy V11 device-token records distinct from Cloudflare-issued devices.
-- Only token hashes are imported; raw device tokens are never transferred.
ALTER TABLE devices ADD COLUMN source TEXT NOT NULL DEFAULT 'CLOUDFLARE';
CREATE INDEX IF NOT EXISTS idx_devices_source_active ON devices(source, revoked_at);
