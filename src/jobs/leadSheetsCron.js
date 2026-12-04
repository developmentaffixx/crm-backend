const cron = require('node-cron');
const { runAll } = require('../helpers/sheetLeadImporter');

/** Every minute: import completed rows from each user's live Google Sheet. */
function startLeadSheetsCron() {
  cron.schedule('* * * * *', runAll);
  console.log('[lead-sheets] cron scheduled (every minute)');
}

module.exports = { startLeadSheetsCron };
