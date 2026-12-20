-- Task IDs are only unique within a repo (task_id = String(issue_number)), so
-- the primary key must include repo_id. Previously, labeling issue #38 in one
-- repo would upsert onto (and hijack) another repo's task #38. See issue #1320.

ALTER TABLE tasks DROP CONSTRAINT tasks_pkey;
ALTER TABLE tasks ADD CONSTRAINT tasks_pkey PRIMARY KEY (repo_id, task_id);
