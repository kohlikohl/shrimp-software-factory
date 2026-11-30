-- Durable issue-to-PR execution results. Completion requires a persisted PR.
ALTER TABLE runs ADD COLUMN pr_url TEXT;
ALTER TABLE runs ADD COLUMN branch TEXT;
ALTER TABLE runs ADD COLUMN base TEXT;
ALTER TABLE runs ADD COLUMN outcome TEXT;
INSERT OR IGNORE INTO runtime_schema(version) VALUES (2);
