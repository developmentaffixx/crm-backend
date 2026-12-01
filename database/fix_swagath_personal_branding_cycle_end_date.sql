-- ============================================================
-- Swagath - Personal Branding - Cycle 01
-- 10 Nov 2026 - 10 Dec 2026  becomes  10 Nov 2026 - 30 Nov 2026
-- (so the next cycle can start on 1 Dec 2026)
--
-- NOTE: 70 is the service_cycles.id (not the project id).
-- The service itself (10 Jul - 10 Dec) is left unchanged.
-- ============================================================

USE crm_task_module;

-- 1. PREVIEW: should return Cycle 01 of Swagath / Personal Branding
SELECT sc.id, sc.cycle_number, sc.title, p.id AS project_id, p.title AS project,
       s.name AS service, sc.start_date, sc.end_date, sc.status
FROM service_cycles sc
JOIN projects p              ON p.id = sc.project_id
LEFT JOIN project_services ps ON ps.id = sc.project_service_id
LEFT JOIN services s          ON s.id = ps.service_id
WHERE sc.id = 70;

-- 2. UPDATE
UPDATE service_cycles
SET end_date = '2026-11-30'
WHERE id = 70
  AND start_date = '2026-11-10'
  AND end_date   = '2026-12-10';

-- 3. VERIFY
SELECT id, cycle_number, title, start_date, end_date, status
FROM service_cycles
WHERE id = 70;
