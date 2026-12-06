import json, subprocess
from pathlib import Path
cases = [
 ('mapped-private-ip', 'app/functions/_lib/cf-ai.ts', 'if (mapped) {', 'if (false && mapped) {', 'P07 '),
 ('redirect-validation', 'app/functions/_lib/cf-ai.ts', 'url = assertPublicHttpUrl(new URL(location, url).toString())', 'url = new URL(location, url)', 'P09 '),
 ('cancel-before-fetch', 'app/src/lib/http.ts', "  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')\n", '', 'P17 '),
 ('full-vocabulary-cache-identity', 'app/src/lib/ai.ts', "contentCacheKey('vocab-v2', { ...req, knownWords:", "contentCacheKey('vocab-v2', { ...req, text: req.text.slice(0,120), knownWords:", 'P16 '),
 ('partial-audio-range-guard', 'app/src/lib/audio-cache.ts', '    if (range.start >= firstOffset + length) return null\n', '', 'P12 '),
 ('memory-cache-expiration', 'app/src/lib/ai.ts', 'if (memory && memory.expiresAt > Date.now())', 'if (memory)', 'P32 '),
 ('context-aware-explanation-cache', 'app/functions/api/ai/explain-sentence.ts', 'JSON.stringify([sentence, surroundingContext, bookTitle])', 'JSON.stringify([sentence])', 'P39 '),
 ('whitespace-caption-retention', 'app/src/lib/podcasts.ts', 'zh: sentence.zh?.trim() ? sentence.zh :', 'zh: sentence.zh ? sentence.zh :', 'P21 '),
]
results = []
for name, file, old, new, test in cases:
 p = Path(file); original = p.read_text()
 if old not in original: raise AssertionError(name)
 try:
  p.write_text(original.replace(old,new,1))
  result = subprocess.run(['npm','run','test','--workspace=app','--','--reporter=dot','-t',test],text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
  # Reject syntax/import failures: the selected generated predicate must actually fail.
  killed = result.returncode != 0 and 'Property failed after' in result.stdout and 'Caused by: AssertionError' in result.stdout
  results.append({'mutation':name, 'test':test.strip(), 'killed_by_property':killed})
  print(name, killed, flush=True)
  if not killed: Path('/tmp/mutation-error.log').write_text(result.stdout); raise AssertionError(name)
 finally: p.write_text(original)
Path('verification/mutation-results.json').write_text(json.dumps({'scope':'8 targeted mutations, not a whole-repository mutation score','results':results},indent=2)+'\n')
