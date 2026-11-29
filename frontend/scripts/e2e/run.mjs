const scenarioName = (process.argv[2] || 'E2E-01').toLowerCase();
const scenarios = new Map([
  ['e2e-01', './scenarios/e2e-01-registration.mjs'],
  ['e2e-02', './scenarios/e2e-02-studio-preparation.mjs'],
  ['e2e-03', './scenarios/e2e-03-repair-audition-download.mjs'],
  ['e2e-04', './scenarios/e2e-04-workbench-separation.mjs'],
  ['e2e-05', './scenarios/e2e-05-asset-splitter.mjs'],
  ['e2e-06', './scenarios/e2e-06-admin-management.mjs'],
  ['e2e-07', './scenarios/e2e-07-admin-transactions.mjs'],
  ['e2e-08', './scenarios/e2e-08-account-settings.mjs'],
  ['e2e-09', './scenarios/e2e-09-wallet-daily-claim.mjs'],
  ['e2e-10', './scenarios/e2e-10-payment-checkout-pending.mjs']
]);

const scenarioPath = scenarios.get(scenarioName);
if (!scenarioPath) {
  console.error(`Unknown live E2E scenario: ${scenarioName}`);
  console.error(`Available scenarios: ${[...scenarios.keys()].join(', ')}`);
  process.exitCode = 2;
} else {
  await import(scenarioPath);
}
