const cron = require('node-cron');
const { runCheck } = require('../helpers/serviceCapacity');

/**
 * Service Capacity Monitoring: every 15 minutes the CRM compares each service's targets with
 * its real active engagements, raises / updates / resolves replacement requirements, and sends
 * reminder, deadline, overdue and escalation alerts. Changes made in Clients → Plans also trigger
 * a check within seconds (see clientPlans.controller.js), so this job is the safety net.
 * It does nothing while the feature is switched off in Settings → Service Capacity.
 */
async function runServiceCapacityChecks() {
  try {
    const out = await runCheck();
    if (out && out.created) console.log(`[service-capacity] ${out.created} requirement(s) created, ${out.resolved} resolved`);
  } catch (err) {
    console.error('[service-capacity] check failed:', err.message);
  }
}

function startServiceCapacityCron() {
  cron.schedule('*/15 * * * *', runServiceCapacityChecks);
  // First run shortly after startup, once the tables are in place
  setTimeout(runServiceCapacityChecks, 20 * 1000);
  console.log('[service-capacity] monitor scheduled (every 15 minutes)');
}

module.exports = { startServiceCapacityCron, runServiceCapacityChecks };
