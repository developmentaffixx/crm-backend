const db = require('./db');

/**
 * Onboarding B v2 (industry / service based forms).
 * Runs on server startup; safe to run repeatedly. Nothing is dropped.
 *   form_type  : which form layout the client filled
 *   extra_data : JSON object with the answers that have no dedicated column
 * Also makes sure the service-based "Personal Branding" entry exists in the
 * industries list used by the Onboarding A dropdown.
 */
async function ensureOnboardingBColumns() {
  try {
    await db.query('ALTER TABLE client_onboarding_b ADD COLUMN IF NOT EXISTS form_type VARCHAR(40) NULL');
    await db.query('ALTER TABLE client_onboarding_b ADD COLUMN IF NOT EXISTS extra_data LONGTEXT NULL');
    await db.query(
      `INSERT INTO pitch_deck_industries (name, slug, sort_order, is_active)
       SELECT 'Personal Branding', 'personal-branding', 0, 1 FROM DUAL
       WHERE NOT EXISTS (SELECT 1 FROM pitch_deck_industries WHERE slug = 'personal-branding')`
    );
    console.log('[onboarding-b] form_type / extra_data columns verified');
  } catch (err) {
    console.error('[onboarding-b] ensureOnboardingBColumns failed (non-fatal):', err.message);
  }
}

module.exports = ensureOnboardingBColumns;
