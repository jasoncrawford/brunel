-- Before #1332, ForemanMessage.log stored wire payloads verbatim, so old
-- worker_hello rows hold workers' personal GitHub tokens (githubToken) and the
-- worker secret (workerSecret) in plain text. Mask them with the same value
-- redactCredentials() uses for new rows. See issue #1334.
--
-- githubAuth.token was masked from the start, but mask it here too for safety;
-- every update is idempotent.

UPDATE foreman_messages
SET payload = payload
  || CASE WHEN payload ? 'githubToken'  THEN '{"githubToken":"[token]"}'::jsonb  ELSE '{}'::jsonb END
  || CASE WHEN payload ? 'workerSecret' THEN '{"workerSecret":"[token]"}'::jsonb ELSE '{}'::jsonb END
WHERE (payload ? 'githubToken'  AND payload->>'githubToken'  IS DISTINCT FROM '[token]')
   OR (payload ? 'workerSecret' AND payload->>'workerSecret' IS DISTINCT FROM '[token]');

UPDATE foreman_messages
SET payload = jsonb_set(payload, '{githubAuth,token}', '"[token]"'::jsonb)
WHERE jsonb_typeof(payload->'githubAuth') = 'object'
  AND payload->'githubAuth'->>'token' IS DISTINCT FROM '[token]';
