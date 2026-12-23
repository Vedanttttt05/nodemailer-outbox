-- A database made by the published nodemailer-outbox 0.1.0, one email for every situation (see their keys).
-- Real workers of that version filled it, against the fake mail server. Then: pg_dump --column-inserts.
-- For test/migrate.test.ts. Only two things were changed: the path of the attachment, and
-- "SET transaction_timeout" was removed, because Postgres 16 and older don't know it.
-- Don't edit it: it stands for databases that exist.

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

CREATE SCHEMA nodemailer_outbox;

SET default_tablespace = '';

SET default_table_access_method = heap;

CREATE TABLE nodemailer_outbox.alerts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    email_id uuid,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    due_at timestamp with time zone DEFAULT now() NOT NULL,
    tries integer DEFAULT 0 NOT NULL,
    handled_at timestamp with time zone,
    CONSTRAINT alerts_kind_check CHECK ((kind = ANY (ARRAY['unknown'::text, 'failed'::text, 'duplicate'::text, 'paused'::text])))
);

CREATE TABLE nodemailer_outbox.attempts (
    email_id uuid NOT NULL,
    attempt integer NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    outcome text,
    detail text,
    sent_copies integer DEFAULT 0 NOT NULL,
    CONSTRAINT attempts_outcome_check CHECK ((outcome = ANY (ARRAY['accepted'::text, 'not-accepted'::text, 'unclear'::text])))
);

COMMENT ON COLUMN nodemailer_outbox.attempts.finished_at IS 'When the worker reported a result. Stays NULL if it never did, for example because it crashed.';

CREATE TABLE nodemailer_outbox.control (
    only_row boolean DEFAULT true NOT NULL,
    schema_version integer DEFAULT 1 NOT NULL,
    paused_at timestamp with time zone,
    pause_reason text,
    pause_detail text,
    CONSTRAINT control_only_row_check CHECK (only_row),
    CONSTRAINT control_pause_reason_check CHECK ((pause_reason = ANY (ARRAY['login'::text, 'limit'::text, 'blocked'::text])))
);

CREATE TABLE nodemailer_outbox.emails (
    id uuid NOT NULL,
    key text NOT NULL,
    message_id text NOT NULL,
    from_address text NOT NULL,
    to_address text NOT NULL,
    subject text NOT NULL,
    html text,
    text text,
    in_reply_to text,
    reference_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    attachments jsonb DEFAULT '[]'::jsonb NOT NULL,
    state text DEFAULT 'queued'::text NOT NULL,
    attempt integer DEFAULT 0 NOT NULL,
    failures integer DEFAULT 0 NOT NULL,
    due_at timestamp with time zone DEFAULT now(),
    lease_until timestamp with time zone,
    last_error text,
    sent_at timestamp with time zone,
    confirmed_by text,
    unknown_since timestamp with time zone,
    checks_started_at timestamp with time zone,
    checks_done integer DEFAULT 0 NOT NULL,
    check_errors integer DEFAULT 0 NOT NULL,
    next_check_at timestamp with time zone,
    last_check_at timestamp with time zone,
    last_check_result text,
    last_check_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT emails_confirmed_by_check CHECK ((confirmed_by = ANY (ARRAY['smtp'::text, 'sent-folder'::text, 'owner'::text]))),
    CONSTRAINT emails_last_check_result_check CHECK ((last_check_result = ANY (ARRAY['found'::text, 'not-found'::text, 'error'::text]))),
    CONSTRAINT emails_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'sending'::text, 'sent'::text, 'failed'::text, 'unknown'::text])))
);

COMMENT ON COLUMN nodemailer_outbox.emails.due_at IS 'When a queued or failed email is next due. NULL on a failed email means no automatic retry.';

INSERT INTO nodemailer_outbox.alerts (id, kind, email_id, details, created_at, due_at, tries, handled_at) VALUES ('f670e85d-2467-4672-ad4c-6b79366cbb87', 'failed', 'a3914946-a198-4917-b51a-9aed4aac50f5', '{}', '2026-12-23 16:42:23.866938+00', '2026-12-23 16:42:23.866938+00', 0, NULL);
INSERT INTO nodemailer_outbox.alerts (id, kind, email_id, details, created_at, due_at, tries, handled_at) VALUES ('897b008a-b012-45e7-8e43-30fda5b307b9', 'unknown', '36af6141-44fb-4c23-909d-2a0a395bc9f5', '{"attempt": 1}', '2026-12-23 16:42:24.101682+00', '2026-12-23 16:42:24.101682+00', 0, NULL);
INSERT INTO nodemailer_outbox.alerts (id, kind, email_id, details, created_at, due_at, tries, handled_at) VALUES ('78195ef9-c8bb-45f2-924f-ab9779b50f7f', 'paused', NULL, '{"since": "2026-12-23T16:42:24.533Z", "detail": "EAUTH: Invalid login: 535 5.7.8 Username and Password not accepted", "reason": "login"}', '2026-12-23 16:42:24.533986+00', '2026-12-23 16:42:24.533986+00', 0, NULL);
INSERT INTO nodemailer_outbox.alerts (id, kind, email_id, details, created_at, due_at, tries, handled_at) VALUES ('ca4b7767-f8b4-4339-8bae-b032c60c56dd', 'unknown', 'bd3b55ac-c064-453c-940f-56516d494457', '{"attempt": 1}', '2026-12-23 16:42:24.62484+00', '2026-12-23 16:42:24.62484+00', 0, '2026-12-23 16:42:24.64255+00');

INSERT INTO nodemailer_outbox.attempts (email_id, attempt, started_at, finished_at, outcome, detail, sent_copies) VALUES ('c5c35b41-e996-4038-8f01-06e9c7e85e1d', 1, '2026-12-23 16:42:23.499782+00', '2026-12-23 16:42:23.574778+00', 'accepted', '250 2.0.0 OK fake', 0);
INSERT INTO nodemailer_outbox.attempts (email_id, attempt, started_at, finished_at, outcome, detail, sent_copies) VALUES ('72bdc560-247a-4c24-94e2-bd956875c6ff', 1, '2026-12-23 16:42:23.62723+00', '2026-12-23 16:42:23.647957+00', 'unclear', 'ECONNECTION: Connection closed unexpectedly', 1);
INSERT INTO nodemailer_outbox.attempts (email_id, attempt, started_at, finished_at, outcome, detail, sent_copies) VALUES ('b6341866-0646-4364-830e-ae613099211c', 1, '2026-12-23 16:42:23.807517+00', '2026-12-23 16:42:23.821624+00', 'unclear', 'ECONNECTION: Connection closed unexpectedly', 0);
INSERT INTO nodemailer_outbox.attempts (email_id, attempt, started_at, finished_at, outcome, detail, sent_copies) VALUES ('a3914946-a198-4917-b51a-9aed4aac50f5', 1, '2026-12-23 16:42:23.849997+00', '2026-12-23 16:42:23.866938+00', 'not-accepted', 'EENVELOPE: Can''t send mail - all recipients were rejected: 550 5.1.1 No such user', 0);
INSERT INTO nodemailer_outbox.attempts (email_id, attempt, started_at, finished_at, outcome, detail, sent_copies) VALUES ('717d6fc4-3723-486f-a66d-36dbb4fe454a', 1, '2026-12-23 16:42:23.901202+00', '2026-12-23 16:42:23.915092+00', 'not-accepted', 'EENVELOPE: Can''t send mail - all recipients were rejected: 450 4.2.1 Try later', 0);
INSERT INTO nodemailer_outbox.attempts (email_id, attempt, started_at, finished_at, outcome, detail, sent_copies) VALUES ('65aa08a7-50ee-4627-b9c5-799de890ba54', 1, '2026-12-23 16:42:23.934542+00', '2026-12-23 16:42:23.950555+00', 'unclear', 'ECONNECTION: Connection closed unexpectedly', 0);
INSERT INTO nodemailer_outbox.attempts (email_id, attempt, started_at, finished_at, outcome, detail, sent_copies) VALUES ('36af6141-44fb-4c23-909d-2a0a395bc9f5', 1, '2026-12-23 16:42:24.002961+00', '2026-12-23 16:42:24.016266+00', 'unclear', 'ECONNECTION: Connection closed unexpectedly', 0);
INSERT INTO nodemailer_outbox.attempts (email_id, attempt, started_at, finished_at, outcome, detail, sent_copies) VALUES ('bd3b55ac-c064-453c-940f-56516d494457', 1, '2026-12-23 16:42:24.140598+00', '2026-12-23 16:42:24.154342+00', 'unclear', 'ECONNECTION: Connection closed unexpectedly', 0);
INSERT INTO nodemailer_outbox.attempts (email_id, attempt, started_at, finished_at, outcome, detail, sent_copies) VALUES ('8e15a0f4-6767-41f3-b1d0-851f521b9c24', 1, '2026-12-23 16:42:24.183581+00', NULL, NULL, NULL, 0);
INSERT INTO nodemailer_outbox.attempts (email_id, attempt, started_at, finished_at, outcome, detail, sent_copies) VALUES ('03572f10-96ea-44fb-b7c1-3a21ca667842', 1, '2026-12-23 16:42:24.522787+00', '2026-12-23 16:42:24.533986+00', 'not-accepted', 'EAUTH: Invalid login: 535 5.7.8 Username and Password not accepted', 0);

INSERT INTO nodemailer_outbox.control (only_row, schema_version, paused_at, pause_reason, pause_detail) VALUES (true, 1, '2026-12-23 16:42:24.533986+00', 'login', 'EAUTH: Invalid login: 535 5.7.8 Username and Password not accepted');

INSERT INTO nodemailer_outbox.emails (id, key, message_id, from_address, to_address, subject, html, text, in_reply_to, reference_ids, attachments, state, attempt, failures, due_at, lease_until, last_error, sent_at, confirmed_by, unknown_since, checks_started_at, checks_done, check_errors, next_check_at, last_check_at, last_check_result, last_check_error, created_at) VALUES ('c5c35b41-e996-4038-8f01-06e9c7e85e1d', 'sent', '<c7d47995-e431-4347-a275-58be1423c370@example.test>', 'Shop <shop@example.test>', 'customer@example.test', 'Email "sent"', '<p>Hello</p>', 'Hello', '<b@example.test>', '["<a@example.test>", "<b@example.test>"]', '[{"cid": null, "path": "/data/invoices/1042.pdf", "size": 16, "sha256": "1d89e1c618418f7bafaa924f0cb9315c9c50ca9e7fe1b3055541e5a062f1b72c", "filename": "invoice.pdf", "contentType": "application/pdf"}]', 'sent', 1, 0, NULL, NULL, NULL, '2026-12-23 16:42:23.574778+00', 'smtp', NULL, '2026-12-23 16:42:23.574778+00', 0, 0, NULL, NULL, NULL, NULL, '2026-12-23 16:42:23.484235+00');
INSERT INTO nodemailer_outbox.emails (id, key, message_id, from_address, to_address, subject, html, text, in_reply_to, reference_ids, attachments, state, attempt, failures, due_at, lease_until, last_error, sent_at, confirmed_by, unknown_since, checks_started_at, checks_done, check_errors, next_check_at, last_check_at, last_check_result, last_check_error, created_at) VALUES ('72bdc560-247a-4c24-94e2-bd956875c6ff', 'sent, found in Sent', '<f2df1940-1963-46d1-a3fb-ab5642f8ce81@example.test>', 'Shop <shop@example.test>', 'customer@example.test', 'Email "sent, found in Sent"', NULL, 'Hello', NULL, '[]', '[]', 'sent', 1, 0, NULL, NULL, NULL, '2026-12-23 16:42:23.750526+00', 'sent-folder', '2026-12-23 16:42:23.647957+00', '2026-12-23 16:42:23.750526+00', 0, 0, NULL, '2026-12-23 16:42:23.750526+00', 'found', NULL, '2026-12-23 16:42:23.623538+00');
INSERT INTO nodemailer_outbox.emails (id, key, message_id, from_address, to_address, subject, html, text, in_reply_to, reference_ids, attachments, state, attempt, failures, due_at, lease_until, last_error, sent_at, confirmed_by, unknown_since, checks_started_at, checks_done, check_errors, next_check_at, last_check_at, last_check_result, last_check_error, created_at) VALUES ('b6341866-0646-4364-830e-ae613099211c', 'sent, says the owner', '<01d4e9b1-fc4a-41a3-b30b-0b84986a26ab@example.test>', 'Shop <shop@example.test>', 'customer@example.test', 'Email "sent, says the owner"', NULL, 'Hello', NULL, '[]', '[]', 'sent', 1, 0, NULL, NULL, NULL, '2026-12-23 16:42:23.836186+00', 'owner', '2026-12-23 16:42:23.821624+00', '2026-12-23 16:42:23.836186+00', 0, 0, NULL, NULL, NULL, NULL, '2026-12-23 16:42:23.804855+00');
INSERT INTO nodemailer_outbox.emails (id, key, message_id, from_address, to_address, subject, html, text, in_reply_to, reference_ids, attachments, state, attempt, failures, due_at, lease_until, last_error, sent_at, confirmed_by, unknown_since, checks_started_at, checks_done, check_errors, next_check_at, last_check_at, last_check_result, last_check_error, created_at) VALUES ('a3914946-a198-4917-b51a-9aed4aac50f5', 'failed for good', '<b9581e8d-cfce-49e2-bd2e-f988cb13e353@example.test>', 'Shop <shop@example.test>', 'customer@example.test', 'Email "failed for good"', NULL, 'Hello', NULL, '[]', '[]', 'failed', 1, 1, NULL, NULL, 'EENVELOPE: Can''t send mail - all recipients were rejected: 550 5.1.1 No such user', NULL, NULL, NULL, NULL, 0, 0, NULL, NULL, NULL, NULL, '2026-12-23 16:42:23.846977+00');
INSERT INTO nodemailer_outbox.emails (id, key, message_id, from_address, to_address, subject, html, text, in_reply_to, reference_ids, attachments, state, attempt, failures, due_at, lease_until, last_error, sent_at, confirmed_by, unknown_since, checks_started_at, checks_done, check_errors, next_check_at, last_check_at, last_check_result, last_check_error, created_at) VALUES ('717d6fc4-3723-486f-a66d-36dbb4fe454a', 'failed, retried later', '<08d67094-7575-4b42-a8b2-f6e44e49e789@example.test>', 'Shop <shop@example.test>', 'customer@example.test', 'Email "failed, retried later"', NULL, 'Hello', NULL, '[]', '[]', 'failed', 1, 1, '2026-12-23 17:46:56.748991+00', NULL, 'EENVELOPE: Can''t send mail - all recipients were rejected: 450 4.2.1 Try later', NULL, NULL, NULL, NULL, 0, 0, NULL, NULL, NULL, NULL, '2026-12-23 16:42:23.898313+00');
INSERT INTO nodemailer_outbox.emails (id, key, message_id, from_address, to_address, subject, html, text, in_reply_to, reference_ids, attachments, state, attempt, failures, due_at, lease_until, last_error, sent_at, confirmed_by, unknown_since, checks_started_at, checks_done, check_errors, next_check_at, last_check_at, last_check_result, last_check_error, created_at) VALUES ('65aa08a7-50ee-4627-b9c5-799de890ba54', 'unknown, still checking', '<707a6d10-2ddb-4b11-ad45-6f8a45a0907c@example.test>', 'Shop <shop@example.test>', 'customer@example.test', 'Email "unknown, still checking"', NULL, 'Hello', NULL, '[]', '[]', 'unknown', 1, 0, NULL, '2026-12-23 16:45:23.934542+00', 'ECONNECTION: Connection closed unexpectedly', NULL, NULL, '2026-12-23 16:42:23.950555+00', '2026-12-23 16:42:23.950555+00', 0, 0, '2026-12-23 17:42:23.950555+00', NULL, NULL, NULL, '2026-12-23 16:42:23.931413+00');
INSERT INTO nodemailer_outbox.emails (id, key, message_id, from_address, to_address, subject, html, text, in_reply_to, reference_ids, attachments, state, attempt, failures, due_at, lease_until, last_error, sent_at, confirmed_by, unknown_since, checks_started_at, checks_done, check_errors, next_check_at, last_check_at, last_check_result, last_check_error, created_at) VALUES ('e820a5dd-8bdc-4c81-99bc-ec690d891f5b', 'queued', '<6c178ebc-b561-4498-bc63-ea6332c9569c@example.test>', 'Shop <shop@example.test>', 'customer@example.test', 'Email "queued"', NULL, 'Hello', NULL, '[]', '[]', 'queued', 0, 0, '2026-12-23 16:42:24.655262+00', NULL, NULL, NULL, NULL, NULL, NULL, 0, 0, NULL, NULL, NULL, NULL, '2026-12-23 16:42:24.655262+00');
INSERT INTO nodemailer_outbox.emails (id, key, message_id, from_address, to_address, subject, html, text, in_reply_to, reference_ids, attachments, state, attempt, failures, due_at, lease_until, last_error, sent_at, confirmed_by, unknown_since, checks_started_at, checks_done, check_errors, next_check_at, last_check_at, last_check_result, last_check_error, created_at) VALUES ('36af6141-44fb-4c23-909d-2a0a395bc9f5', 'unknown, owner not told yet', '<a42fc557-ee29-4c52-8aa6-4e342e64cce3@example.test>', 'Shop <shop@example.test>', 'customer@example.test', 'Email "unknown, owner not told yet"', NULL, 'Hello', NULL, '[]', '[]', 'unknown', 1, 0, NULL, '2026-12-23 16:45:24.002961+00', 'ECONNECTION: Connection closed unexpectedly', NULL, NULL, '2026-12-23 16:42:24.016266+00', '2026-12-23 16:42:24.016266+00', 2, 0, NULL, '2026-12-23 16:42:24.101682+00', 'not-found', NULL, '2026-12-23 16:42:24.000613+00');
INSERT INTO nodemailer_outbox.emails (id, key, message_id, from_address, to_address, subject, html, text, in_reply_to, reference_ids, attachments, state, attempt, failures, due_at, lease_until, last_error, sent_at, confirmed_by, unknown_since, checks_started_at, checks_done, check_errors, next_check_at, last_check_at, last_check_result, last_check_error, created_at) VALUES ('8e15a0f4-6767-41f3-b1d0-851f521b9c24', 'sending', '<dbdf2ce7-8abe-419f-aff0-9d0a4fb5d363@example.test>', 'Shop <shop@example.test>', 'customer@example.test', 'Email "sending"', NULL, 'Hello', NULL, '[]', '[]', 'sending', 1, 0, NULL, '2026-12-23 16:45:24.183581+00', NULL, NULL, NULL, NULL, NULL, 0, 0, NULL, NULL, NULL, NULL, '2026-12-23 16:42:24.181198+00');
INSERT INTO nodemailer_outbox.emails (id, key, message_id, from_address, to_address, subject, html, text, in_reply_to, reference_ids, attachments, state, attempt, failures, due_at, lease_until, last_error, sent_at, confirmed_by, unknown_since, checks_started_at, checks_done, check_errors, next_check_at, last_check_at, last_check_result, last_check_error, created_at) VALUES ('03572f10-96ea-44fb-b7c1-3a21ca667842', 'queued after a refused login', '<9a406087-c8b8-40b4-ab6c-2afffe89e0b1@example.test>', 'Shop <shop@example.test>', 'customer@example.test', 'Email "queued after a refused login"', NULL, 'Hello', NULL, '[]', '[]', 'queued', 1, 0, '2026-12-23 16:42:24.533986+00', NULL, 'EAUTH: Invalid login: 535 5.7.8 Username and Password not accepted', NULL, NULL, NULL, NULL, 0, 0, NULL, NULL, NULL, NULL, '2026-12-23 16:42:24.520261+00');
INSERT INTO nodemailer_outbox.emails (id, key, message_id, from_address, to_address, subject, html, text, in_reply_to, reference_ids, attachments, state, attempt, failures, due_at, lease_until, last_error, sent_at, confirmed_by, unknown_since, checks_started_at, checks_done, check_errors, next_check_at, last_check_at, last_check_result, last_check_error, created_at) VALUES ('bd3b55ac-c064-453c-940f-56516d494457', 'queued, a resend', '<bc0a5b0c-ade2-417e-8ef4-d88844814a32@example.test>', 'Shop <shop@example.test>', 'customer@example.test', 'Email "queued, a resend"', NULL, 'Hello', NULL, '[]', '[]', 'queued', 1, 0, '2026-12-23 16:42:24.64255+00', NULL, 'ECONNECTION: Connection closed unexpectedly', NULL, NULL, '2026-12-23 16:42:24.154342+00', '2026-12-23 16:42:24.154342+00', 1, 0, NULL, '2026-12-23 16:42:24.62484+00', 'not-found', NULL, '2026-12-23 16:42:24.138084+00');

ALTER TABLE ONLY nodemailer_outbox.alerts
    ADD CONSTRAINT alerts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY nodemailer_outbox.attempts
    ADD CONSTRAINT attempts_pkey PRIMARY KEY (email_id, attempt);

ALTER TABLE ONLY nodemailer_outbox.control
    ADD CONSTRAINT control_pkey PRIMARY KEY (only_row);

ALTER TABLE ONLY nodemailer_outbox.emails
    ADD CONSTRAINT emails_key_key UNIQUE (key);

ALTER TABLE ONLY nodemailer_outbox.emails
    ADD CONSTRAINT emails_pkey PRIMARY KEY (id);

CREATE INDEX alerts_due ON nodemailer_outbox.alerts USING btree (due_at) WHERE (handled_at IS NULL);

CREATE INDEX alerts_email ON nodemailer_outbox.alerts USING btree (email_id);

CREATE INDEX emails_check ON nodemailer_outbox.emails USING btree (next_check_at) WHERE (next_check_at IS NOT NULL);

CREATE INDEX emails_due ON nodemailer_outbox.emails USING btree (due_at) WHERE (state = ANY (ARRAY['queued'::text, 'failed'::text]));

CREATE INDEX emails_lease ON nodemailer_outbox.emails USING btree (lease_until) WHERE (state = 'sending'::text);

ALTER TABLE ONLY nodemailer_outbox.alerts
    ADD CONSTRAINT alerts_email_id_fkey FOREIGN KEY (email_id) REFERENCES nodemailer_outbox.emails(id) ON DELETE CASCADE;

ALTER TABLE ONLY nodemailer_outbox.attempts
    ADD CONSTRAINT attempts_email_id_fkey FOREIGN KEY (email_id) REFERENCES nodemailer_outbox.emails(id) ON DELETE CASCADE;

