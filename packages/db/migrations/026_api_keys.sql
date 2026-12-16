-- Keys for the open API: receipts, invoices and credit notes, read by another
-- system (accounting, tax, a reporting tool).
--
-- A key is not a person and opens nothing but /api/v1. It names which kinds of
-- document it may read and, if wanted, a single branch. Only its SHA-256 digest
-- is kept, so a leaked backup contains no working key; the key itself is shown
-- once, when it is made. Keys are revoked, never deleted: "who could read our
-- sales in March" has to stay answerable.

CREATE TABLE api_key (
    id             uuid PRIMARY KEY,
    name           text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 80),
    -- The first characters, so a person can tell which key is which.
    hint           text NOT NULL,
    key_hash       text NOT NULL UNIQUE,
    scopes         text[] NOT NULL CHECK (cardinality(scopes) > 0 AND scopes <@ ARRAY['receipts', 'invoices', 'credit_notes']),
    branch_id      uuid REFERENCES branch(id),          -- NULL: every branch
    created_by     uuid NOT NULL REFERENCES person(id),
    created_at     timestamptz NOT NULL DEFAULT now(),
    expires_at     timestamptz,
    revoked_at     timestamptz,
    revoked_by     uuid REFERENCES person(id),
    last_used_at   timestamptz,
    request_count  bigint NOT NULL DEFAULT 0,
    -- The current minute's requests, for the rate limit.
    window_start   timestamptz,
    window_count   integer NOT NULL DEFAULT 0,
    CONSTRAINT api_key_revoked_by_someone CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);

-- What a key may read is fixed when it is made. Only its use is counted, and it
-- can be revoked, once. Widening a key means making a new one.
CREATE FUNCTION api_key_is_fixed() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'API keys are revoked, not deleted.';
    END IF;
    IF (NEW.id, NEW.name, NEW.hint, NEW.key_hash, NEW.scopes, NEW.created_by, NEW.created_at)
       IS DISTINCT FROM (OLD.id, OLD.name, OLD.hint, OLD.key_hash, OLD.scopes, OLD.created_by, OLD.created_at)
       OR NEW.branch_id IS DISTINCT FROM OLD.branch_id
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
       OR (OLD.revoked_at IS NOT NULL AND (NEW.revoked_at, NEW.revoked_by) IS DISTINCT FROM (OLD.revoked_at, OLD.revoked_by)) THEN
        RAISE EXCEPTION 'An API key cannot be changed, only revoked.';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER api_key_fixed BEFORE UPDATE OR DELETE ON api_key
    FOR EACH ROW EXECUTE FUNCTION api_key_is_fixed();

INSERT INTO permission (id, description) VALUES
    ('api.manage', 'Create and revoke keys that let other systems read receipts, invoices and credit notes')
ON CONFLICT (id) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id) VALUES
    ('administrator', 'api.manage')
ON CONFLICT DO NOTHING;
