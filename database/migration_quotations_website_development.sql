-- Add 'website_development' to quotations.service_type
ALTER TABLE quotations
  MODIFY COLUMN service_type ENUM('smm','performance_marketing','seo','personal_branding','website_development','custom') DEFAULT 'smm';
