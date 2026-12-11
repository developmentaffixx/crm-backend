-- Onboarding B: industry / service based forms
-- form_type  : clothing | education | hospitality | real_estate | restaurant | personal_branding | general
-- extra_data : JSON object with the answers that do not have a dedicated column
-- (the server also applies this on startup via src/config/ensureOnboardingBColumns.js)

ALTER TABLE client_onboarding_b ADD COLUMN IF NOT EXISTS form_type VARCHAR(40) NULL;
ALTER TABLE client_onboarding_b ADD COLUMN IF NOT EXISTS extra_data LONGTEXT NULL;

-- Service-based form shown in the Onboarding A "Industry" dropdown
INSERT INTO pitch_deck_industries (name, slug, sort_order, is_active)
SELECT 'Personal Branding', 'personal-branding', 0, 1 FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM pitch_deck_industries WHERE slug = 'personal-branding');
