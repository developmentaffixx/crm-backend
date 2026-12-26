-- Allow multiple service types (comma separated) on quotations
ALTER TABLE quotations MODIFY COLUMN service_type VARCHAR(255) NOT NULL DEFAULT 'smm';
