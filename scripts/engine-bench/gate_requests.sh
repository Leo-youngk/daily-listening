#!/bin/bash
# DO requests per namespace in the last N minutes (default 15).
source /root/.dl-secrets.env
SINCE=$(date -u -d "-${1:-15} min" +%Y-%m-%dT%H:%M:%SZ)
Q='{"query":"query($a:String!,$s:Time!){viewer{accounts(filter:{accountTag:$a}){durableObjectsInvocationsAdaptiveGroups(limit:50,filter:{datetime_geq:$s}){sum{requests errors} dimensions{namespaceId status}}}}}","variables":{"a":"'$CLOUDFLARE_ACCOUNT_ID'","s":"'$SINCE'"}}'
curl -s https://api.cloudflare.com/client/v4/graphql -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" -d "$Q" | python3 -c "
import sys,json
d=json.load(sys.stdin)
if d.get('errors'): print(d['errors']); sys.exit()
names={'71a23054000f416f8ac75de4ca51da87':'EpisodeEngine','f57b2737a2e14e518013b7b64547d8e5':'ProviderGate'}
for x in d['data']['viewer']['accounts'][0]['durableObjectsInvocationsAdaptiveGroups']:
  print(names.get(x['dimensions']['namespaceId'], x['dimensions']['namespaceId'][:8]), x['dimensions']['status'], x['sum'])
"
