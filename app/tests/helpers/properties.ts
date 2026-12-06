import fc from 'fast-check'
// Set FC_SEED, FC_PATH and select one test with -t to replay a shrunk failure.
fc.configureGlobal({ seed: Number(process.env.FC_SEED ?? 20261206),
  numRuns: Number(process.env.FC_RUNS ?? 250),
  ...(process.env.FC_PATH ? { path: process.env.FC_PATH } : {}),
})
