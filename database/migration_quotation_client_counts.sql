-- Client counts shown in the Introduction of every quotation (Management-approved values).
-- Leave empty to hide the line from the quotation PDF.
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS existing_clients_count VARCHAR(20) NOT NULL DEFAULT '';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS previous_clients_count VARCHAR(20) NOT NULL DEFAULT '';
