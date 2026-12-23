-- Archway CRM v1.9.0: Allow sealed IMAP/SMTP/CalDAV credentials in crm_oauth_sealed_bindings
-- Preserves FORCE ROW LEVEL SECURITY and zero-plaintext AES-256-GCM envelope storage.

ALTER TABLE public.crm_oauth_sealed_bindings
  DROP CONSTRAINT IF EXISTS crm_oauth_sealed_bindings_provider_check;

ALTER TABLE public.crm_oauth_sealed_bindings
  ADD CONSTRAINT crm_oauth_sealed_bindings_provider_check
  CHECK (provider IN ('google', 'microsoft', 'imap_smtp'));
